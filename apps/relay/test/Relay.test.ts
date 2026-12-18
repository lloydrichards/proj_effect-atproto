import { Secp256k1Keypair } from "@atproto/crypto";
import { BunFileSystem, BunHttpServer } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import {
  Identity,
  SignedRepo,
  XrpcClient,
  XrpcGroup,
  XrpcServer,
} from "effect-atproto";
import { subscribeRepos, type Commit } from "@repo/domain/RepoStream";
import {
  Array as Arr,
  Context,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  Redacted,
  Stream,
  String as Text,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { Socket } from "effect/socket";
import { SqlClient } from "effect/sql";
import { expect, it, vi } from "vitest";
import {
  createRecord,
  deleteRecord,
  PostCollection,
  putRecord,
} from "../../pds/src/pds/Contract.js";
import { localSession } from "../../pds/src/pds/LocalSession.js";
import { PdsRepository } from "../../pds/src/pds/Repository.js";
import { PdsRoutes } from "../../pds/src/pds/Routes.js";
import { ingestion, RelayRoutes } from "../src/Relay.js";
import { RelayStore } from "../src/Store.js";
import {
  resolveSource,
  verifyCommit,
  type RelaySource,
} from "../src/Verify.js";

const token = Text.repeat("c", 64);
const Core = XrpcClient.layer.pipe(Layer.provide(FetchHttpClient.layer));
const Client = Layer.merge(Core, Socket.layerWebSocketConstructorGlobal);

function launch<A, E, R>(routes: Layer.Layer<A, E, R>) {
  return Layer.build(
    HttpRouter.serve(routes, {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(
        BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }),
      ),
    ),
  ).pipe(
    Effect.map((context) =>
      HttpServer.formatAddress(
        Context.get(context, HttpServer.HttpServer).address,
      ),
    ),
  );
}

const startPds = Effect.fn("Test.startPds")(function* (
  directory: string,
  label: "a" | "b",
) {
  const did = `did:plc:${Text.repeat(label, 24)}` as const;
  const key = yield* Effect.promise(() => Secp256k1Keypair.create());

  const repo = PdsRepository.layer({ did, key }).pipe(
    Layer.provide(
      SqliteClient.layer({ filename: `${directory}/pds-${label}.sqlite` }),
    ),
  );

  const origin = yield* launch(
    PdsRoutes.pipe(
      Layer.provide([repo, localSession(did, Redacted.make(token))]),
    ),
  );

  return { origin, did, signingKey: key.did() };
});

class Connections {
  private readonly blocked = new Set<string>();
  private readonly sockets = new Map<string, WebSocket>();
  private readonly cursors = new Map<string, Array<string>>();

  readonly connect = (url: string) => {
    const target = new URL(url);
    target.protocol = target.protocol === "wss:" ? "https:" : "http:";
    const origin = target.origin;

    if (this.blocked.has(origin)) throw new Error("Simulated upstream outage");
    const socket = new WebSocket(url);
    this.sockets.set(origin, socket);
    const history = this.cursors.get(origin) ?? [];
    history.push(target.searchParams.get("cursor") ?? "");
    this.cursors.set(origin, history);

    return socket;
  };

  pause(origin: string) {
    return Effect.callback<void>((resume) => {
      this.blocked.add(origin);
      const socket = this.sockets.get(origin);

      if (!socket || socket.readyState >= WebSocket.CLOSED) {
        resume(Effect.void);

        return;
      }

      const closed = () => resume(Effect.void);
      socket.addEventListener("close", closed, { once: true });
      socket.close(1000, "Test disconnect");

      return Effect.sync(() => socket.removeEventListener("close", closed));
    });
  }

  resume(origin: string) {
    this.blocked.delete(origin);
  }

  attempts(origin: string): ReadonlyArray<string> {
    return this.cursors.get(origin) ?? [];
  }
}

const startRelay = Effect.fn("Test.startRelay")(function* (
  database: string,
  sources: ReadonlyArray<RelaySource>,
  connections: Connections,
) {
  const store = RelayStore.layer(sources).pipe(
    Layer.provide(SqliteClient.layer({ filename: database })),
  );

  const workers = ingestion(sources).pipe(
    Layer.provide(Core),
    Layer.provide(
      Layer.succeed(Socket.WebSocketConstructor, connections.connect),
    ),
  );

  return yield* launch(
    RelayRoutes.pipe(Layer.provide(workers), Layer.provide(store)),
  );
});

const post = Effect.fn("Test.post")(function* (
  source: RelaySource,
  text: string,
) {
  const xrpc = yield* XrpcClient;

  return yield* xrpc
    .procedure(createRecord, {
      origin: source.origin,
      input: {
        repo: source.did,
        collection: PostCollection,
        record: {
          $type: PostCollection,
          text,
          createdAt: "2026-12-17T00:00:00Z",
        },
      },
    })
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
});

const replay = Effect.fn("Test.replay")(function* (
  origin: string,
  count: number,
  cursor = 0,
) {
  const xrpc = yield* XrpcClient;

  return yield* xrpc
    .subscribe(subscribeRepos, { origin, params: { cursor } })
    .pipe(
      Stream.filter(
        (message): message is Extract<typeof message, { _tag: "#commit" }> =>
          Predicate.isTagged(message, "#commit"),
      ),
      Stream.map((message) => message.payload),
      Stream.take(count),
      Stream.runCollect,
    );
});

function run<A, E>(
  program: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Socket.WebSocketConstructor
    | XrpcClient
    | SignedRepo.Repository
  >,
) {
  return Effect.runPromise(
    program.pipe(
      Effect.provide([
        Client,
        BunFileSystem.layer,
        SignedRepo.Repository.layer,
      ]),
      Effect.timeout("15 seconds"),
    ),
  );
}

it("resumes each PDS independently and replays a single Relay sequence after restart", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const a = yield* startPds(directory, "a");
        const b = yield* startPds(directory, "b");
        const database = directory + "/relay.sqlite";

        const beforeRestart = yield* Effect.scoped(
          Effect.gen(function* () {
            const sockets = new Connections();
            const relay = yield* startRelay(database, [a, b], sockets);
            const a1 = yield* post(a, "A1");
            const a2 = yield* post(a, "A2");
            expect(
              Arr.map(yield* replay(relay, 2), (value) => String(value.commit)),
            ).toEqual([a1.commit.cid, a2.commit.cid]);
            const b1 = yield* post(b, "B1");
            yield* replay(relay, 3);

            yield* sockets.pause(a.origin);
            const a3 = yield* post(a, "A3 while A is disconnected");
            const b2 = yield* post(b, "B2 while A is disconnected");
            const whileAIsDown = yield* replay(relay, 4);
            expect(String(whileAIsDown[3]?.commit)).toBe(b2.commit.cid);
            expect(sockets.attempts(b.origin)).toEqual(["0"]);

            sockets.resume(a.origin);
            const afterAResumes = yield* replay(relay, 5);
            expect(String(afterAResumes[4]?.commit)).toBe(a3.commit.cid);
            expect(sockets.attempts(a.origin)).toEqual(["0", "2"]);

            yield* sockets.pause(b.origin);
            const b3 = yield* post(b, "B3 while B is disconnected");
            const a4 = yield* post(a, "A4 while B is disconnected");
            const whileBIsDown = yield* replay(relay, 6);
            expect(String(whileBIsDown[5]?.commit)).toBe(a4.commit.cid);
            expect(sockets.attempts(a.origin)).toEqual(["0", "2"]);

            sockets.resume(b.origin);
            const complete = yield* replay(relay, 7);
            expect(sockets.attempts(b.origin)).toEqual(["0", "2"]);
            expect(
              Arr.map(complete, (event) => [event.seq, String(event.commit)]),
            ).toEqual([
              [1, a1.commit.cid],
              [2, a2.commit.cid],
              [3, b1.commit.cid],
              [4, b2.commit.cid],
              [5, a3.commit.cid],
              [6, a4.commit.cid],
              [7, b3.commit.cid],
            ]);

            return complete;
          }),
        );

        const sockets = new Connections();
        const relay = yield* startRelay(database, [a, b], sockets);
        const replayed = yield* replay(relay, 3, 5);
        expect(replayed).toEqual(Arr.drop(beforeRestart, 4));

        const a5 = yield* post(a, "A5 after Relay restart");
        const firstNew = yield* replay(relay, 2, 7);
        expect(String(firstNew[1]?.commit)).toBe(a5.commit.cid);
        const b4 = yield* post(b, "B4 after Relay restart");
        const secondNew = yield* replay(relay, 2, 8);
        expect(String(secondNew[1]?.commit)).toBe(b4.commit.cid);
        expect(sockets.attempts(a.origin)).toEqual(["4"]);
        expect(sockets.attempts(b.origin)).toEqual(["3"]);
      }),
    ),
  ));

it("backfills edits and deletes across a pruned gap and resumes from the matched head", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* FileSystem.FileSystem.use((fs) =>
          fs.makeTempDirectoryScoped(),
        );

        const source = yield* startPds(directory, "a");
        const database = directory + "/relay.sqlite";
        const first = yield* post(source, "First retained update");
        const doomed = yield* post(source, "To be deleted");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const relay = yield* startRelay(
              database,
              [source],
              new Connections(),
            );

            const events = yield* replay(relay, 2);

            expect(events[1]?.commit.toString()).toBe(doomed.commit.cid);
          }),
        );

        const xrpc = yield* XrpcClient;
        const prefixLength = `at://${source.did}/${PostCollection}/`.length;

        const authorized = Effect.provideService(FetchHttpClient.RequestInit, {
          headers: { authorization: `Bearer ${token}` },
        });

        const edited = yield* xrpc
          .procedure(putRecord, {
            origin: source.origin,
            input: {
              repo: source.did,
              collection: PostCollection,
              rkey: Text.slice(first.uri, prefixLength),
              swapRecord: first.cid,
              record: {
                $type: PostCollection,
                text: "Pruned edit",
                createdAt: "2026-12-17T00:00:00Z",
              },
            },
          })
          .pipe(authorized);

        yield* xrpc
          .procedure(deleteRecord, {
            origin: source.origin,
            input: {
              repo: source.did,
              collection: PostCollection,
              rkey: Text.slice(doomed.uri, prefixLength),
              swapRecord: doomed.cid,
            },
          })
          .pipe(authorized);

        const tip = yield* post(source, "Current snapshot head");

        const upstreamDb = yield* Layer.build(
          SqliteClient.layer({ filename: directory + "/pds-a.sqlite" }),
        );

        const sql = Context.get(upstreamDb, SqlClient.SqlClient);

        yield* sql`DELETE FROM pds_repo_event WHERE seq = 3`;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const sockets = new Connections();
            const relay = yield* startRelay(database, [source], sockets);
            const [, , recovered] = yield* replay(relay, 3);

            if (recovered === undefined)
              return yield* Effect.die("Expected a recovered update.");

            expect(sockets.attempts(source.origin)).toEqual(["2"]);
            expect(recovered.commit.toString()).toBe(tip.commit.cid);
            expect(recovered.since).toBe(doomed.commit.rev);
            expect(
              new Set(
                Arr.map(
                  recovered.ops,
                  (op) => `${op.action}:${String(op.cid)}`,
                ),
              ),
            ).toEqual(
              new Set([
                `update:${edited.cid}`,
                "delete:null",
                `create:${tip.cid}`,
              ]),
            );
          }),
        );

        const sockets = new Connections();
        const relay = yield* startRelay(database, [source], sockets);
        const next = yield* post(source, "New update after recovery");
        const events = yield* replay(relay, 4);

        expect(sockets.attempts(source.origin)).toEqual(["5"]);
        expect(Arr.map(events, ({ commit }) => commit.toString())).toEqual([
          first.commit.cid,
          doomed.commit.cid,
          tip.commit.cid,
          next.commit.cid,
        ]);
      }),
    ),
  ));

it("discovers a controlled Multikey only when the DID document binds the configured PDS", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const origin = "http://localhost:9001";
      const did = "did:web:localhost%3A9001";
      const key = yield* Effect.promise(() => Secp256k1Keypair.create());
      const signingKey = key.did();

      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
        Promise.resolve(
          Response.json({
            id: did,
            verificationMethod: [
              {
                id: "#atproto",
                controller: did,
                type: "Multikey",
                publicKeyMultibase: "z1234",
              },
              {
                id: did + "#atproto",
                controller: did,
                type: "Multikey",
                publicKeyMultibase: Text.slice(signingKey, "did:key:".length),
              },
            ],
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: origin,
              },
            ],
          }),
        ),
      );

      const resolve = (configuredOrigin: string) =>
        resolveSource({ origin: configuredOrigin, did }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );

      const resolved = yield* resolve(origin);

      expect(resolved.signingKey).toBe(signingKey);

      const wrongOrigin = yield* Effect.flip(resolve(origin + "0"));

      expect(wrongOrigin.message).toContain("different PDS");
      expect(fetch).toHaveBeenCalledTimes(2);
    }).pipe(
      Effect.provide(
        Identity.Resolver.layer({ allowDevelopment: true }).pipe(
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
    ),
  ));

it("resolves an unpinned signing key after transient DID lookup failures", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* FileSystem.FileSystem.use((fs) =>
          fs.makeTempDirectoryScoped(),
        );

        const source = yield* startPds(directory, "a");
        const origin = Text.replace(source.origin, "127.0.0.1", "localhost");
        const postResult = yield* post(source, "Waiting for identity lookup");

        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockRejectedValueOnce(new TypeError("Temporary network outage"))
          .mockResolvedValueOnce(new Response(null, { status: 503 }))
          .mockImplementation(() =>
            Promise.resolve(
              Response.json({
                id: source.did,
                verificationMethod: [
                  {
                    id: "#atproto",
                    controller: source.did,
                    type: "Multikey",
                    publicKeyMultibase: Text.slice(
                      source.signingKey,
                      "did:key:".length,
                    ),
                  },
                ],
                service: [
                  {
                    id: "#atproto_pds",
                    type: "AtprotoPersonalDataServer",
                    serviceEndpoint: origin,
                  },
                ],
              }),
            ),
          );

        const relay = yield* startRelay(
          directory + "/relay.sqlite",
          [{ did: source.did, origin }],
          new Connections(),
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));

        const [event] = yield* replay(relay, 1).pipe(
          Effect.timeout("3 seconds"),
        );

        expect(event?.commit.toString()).toBe(postResult.commit.cid);
        expect(fetch).toHaveBeenCalledTimes(3);
      }),
    ),
  ));

function startTransientUpstream(pdsOrigin: string) {
  const upstream = XrpcGroup.make("transient-upstream", subscribeRepos);

  const handlers = XrpcServer.handlers(upstream, (builder) =>
    builder.handle(subscribeRepos, ({ params }) =>
      Stream.unwrap(
        XrpcClient.use((client) => {
          const events = client
            .subscribe(subscribeRepos, {
              origin: pdsOrigin,
              params,
            })
            .pipe(
              Stream.mapError(() => XrpcServer.error("InternalServerError")),
            );

          return Effect.succeed(
            params.cursor === 0
              ? events.pipe(
                  Stream.take(1),
                  Stream.concat(
                    Stream.fail(XrpcServer.error("InternalServerError")),
                  ),
                )
              : events,
          );
        }),
      ),
    ),
  );

  return launch(
    XrpcServer.layer(upstream).pipe(
      Layer.provide(handlers),
      Layer.provide(Client),
    ),
  );
}

it("resumes from the committed cursor after a transient upstream error frame", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const a = yield* startPds(directory, "a");
        const b = yield* startPds(directory, "b");
        const origin = yield* startTransientUpstream(a.origin);
        const sockets = new Connections();

        const relay = yield* startRelay(
          directory + "/relay.sqlite",
          [{ ...a, origin }, b],
          sockets,
        );

        const first = yield* post(a, "Before the upstream error");
        const second = yield* post(a, "After the upstream error");
        const events = yield* replay(relay, 2);

        expect(Arr.map(events, (event) => String(event.commit))).toEqual([
          first.commit.cid,
          second.commit.cid,
        ]);
        expect(sockets.attempts(origin)).toEqual(["0", "1"]);
      }),
    ),
  ));

it("rejects a wrong signing key and record operations that differ from the signed repo diff", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const source = yield* startPds(directory, "a");
        const written = yield* post(source, "Signed at the PDS");
        const events = yield* replay(source.origin, 1);
        const [event] = events;

        if (event === undefined)
          return yield* Effect.die(new Error("Expected a signed event"));
        const wrongKey = yield* Effect.promise(() => Secp256k1Keypair.create());

        const wrongSigner = yield* Effect.flip(
          verifyCommit(
            {
              ...source,
              signingKey: wrongKey.did(),
            },
            null,
            event,
          ),
        );

        expect(Predicate.isTagged(wrongSigner, "RelayRejectedCommit")).toBe(
          true,
        );

        const tampered: Commit = {
          ...event,
          ops: Arr.map(event.ops, (op) => ({
            ...op,
            path: PostCollection + "/3jui7kd2z2y2e",
          })),
        };

        expect(
          yield* Effect.flip(verifyCommit(source, null, tampered)),
        ).toMatchObject({
          message: "The event operations do not match the verified repo diff.",
        });

        const relay = yield* startRelay(
          directory + "/relay.sqlite",
          [source],
          new Connections(),
        );

        const [relayed] = yield* replay(relay, 1);
        expect(String(relayed?.commit)).toBe(written.commit.cid);
      }),
    ),
  ));
