import { Secp256k1Keypair } from "@atproto/crypto";
import { BunFileSystem, BunHttpServer } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { XrpcClient } from "effect-atproto";
import {
  deleteRecord,
  getRecord,
  PostCollection,
  putRecord,
} from "@repo/domain/Post";
import { subscribeRepos } from "@repo/domain/RepoStream";
import { getTimeline } from "@repo/domain/Timeline";
import {
  Array as Arr,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Stream,
  String as Text,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { Socket } from "effect/socket";
import { SqlClient } from "effect/sql";
import { expect, it } from "vitest";
import { createRecord } from "../../pds/src/pds/Contract.js";
import { localSession } from "../../pds/src/pds/LocalSession.js";
import { PdsRepository } from "../../pds/src/pds/Repository.js";
import { PdsRoutes } from "../../pds/src/pds/Routes.js";
import {
  ingestion as relayIngestion,
  RelayRoutes,
} from "../../relay/src/Relay.js";
import { RelayStore } from "../../relay/src/Store.js";
import { AppViewRoutes, ingestion } from "../src/AppView.js";
import { AppViewStore } from "../src/Store.js";

const token = Text.repeat("c", 64);
const Core = XrpcClient.layer.pipe(Layer.provide(FetchHttpClient.layer));

const authorized = Effect.provideService(FetchHttpClient.RequestInit, {
  headers: { authorization: `Bearer ${token}` },
});

const timestamp = "2026-12-17T12:00:00Z";
const later = "2026-12-17T07:30:00-05:00";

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

function startAppView(
  database: string,
  relayOrigin: string,
  cursors: Array<string | null>,
  sockets?: Array<WebSocket>,
) {
  const store = AppViewStore.layer(relayOrigin).pipe(
    Layer.provide(SqliteClient.layer({ filename: database })),
  );

  const workers = ingestion(relayOrigin).pipe(
    Layer.provide(Core),
    Layer.provide(
      Layer.succeed(Socket.WebSocketConstructor, (url) => {
        cursors.push(new URL(url).searchParams.get("cursor"));
        const socket = new WebSocket(url);
        sockets?.push(socket);

        return socket;
      }),
    ),
  );

  return launch(
    AppViewRoutes.pipe(Layer.provide(workers), Layer.provide(store)),
  );
}

const post = Effect.fn("Test.post")(function* (
  source: { readonly did: string; readonly origin: string },
  text: string,
  createdAt: string,
) {
  const xrpc = yield* XrpcClient;

  const result = yield* xrpc
    .procedure(createRecord, {
      origin: source.origin,
      input: {
        repo: source.did,
        collection: PostCollection,
        record: { $type: PostCollection, text, createdAt },
      },
    })
    .pipe(authorized);

  return {
    uri: result.uri,
    cid: result.cid,
    author: source.did,
    text,
    createdAt,
  };
});

const readTimeline = (
  origin: string,
  params: { readonly limit?: number; readonly cursor?: string } = {},
) =>
  XrpcClient.use((client) =>
    client.query(getTimeline, {
      origin,
      params,
    }),
  );

const waitForPosts = Effect.fn("Test.waitForPosts")(function* (
  origin: string,
  count: number,
) {
  let timeline = yield* readTimeline(origin);

  while (timeline.posts.length < count) {
    yield* Effect.sleep("25 millis");
    timeline = yield* readTimeline(origin);
  }

  return timeline.posts;
});

it(
  "replays creates, edits, and deletes from both PDSes across restarts and a fresh index",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const a = yield* startPds(directory, "a");
        const b = yield* startPds(directory, "b");
        const sources = [a, b];

        const relayStore = RelayStore.layer(sources).pipe(
          Layer.provide(
            SqliteClient.layer({ filename: directory + "/relay.sqlite" }),
          ),
        );

        const workers = relayIngestion(sources).pipe(
          Layer.provide(Core),
          Layer.provide(Socket.layerWebSocketConstructorGlobal),
        );

        const relay = yield* launch(
          RelayRoutes.pipe(Layer.provide(workers), Layer.provide(relayStore)),
        );

        const database = directory + "/appview.sqlite";
        const cursors: Array<string | null> = [];

        const { first, second } = yield* Effect.scoped(
          Effect.gen(function* () {
            const appview = yield* startAppView(database, relay, cursors);
            const first = yield* post(a, "First from A", timestamp);
            const second = yield* post(b, "First from B", later);
            expect(yield* waitForPosts(appview, 2)).toEqual([second, first]);
            expect(cursors).toEqual(["0"]);

            return { first, second };
          }),
        );

        const third = yield* post(
          b,
          "Published while the AppView is down",
          timestamp,
        );

        const replay = yield* XrpcClient.use((client) =>
          client
            .subscribe(subscribeRepos, { origin: relay, params: { cursor: 2 } })
            .pipe(
              Stream.take(2),
              Stream.map((message) =>
                Predicate.isTagged(message, "#commit")
                  ? message.payload.seq
                  : undefined,
              ),
              Stream.runCollect,
            ),
        ).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal));

        expect(replay).toEqual([2, 3]);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const restarted = yield* startAppView(database, relay, cursors);
            expect(yield* waitForPosts(restarted, 3)).toEqual([
              second,
              first,
              third,
            ]);
            const page = yield* readTimeline(restarted, { limit: 1 });

            expect(page.posts).toEqual([second]);
            expect(page.cursor).toEqual(expect.any(String));
          }),
        );
        expect(cursors).toEqual(["0", "2"]);

        const client = yield* XrpcClient;

        const firstTarget = {
          repo: a.did,
          collection: PostCollection,
          rkey: Text.slice(
            first.uri,
            `at://${a.did}/${PostCollection}/`.length,
          ),
          swapRecord: first.cid,
        };

        const thirdTarget = {
          repo: b.did,
          collection: PostCollection,
          rkey: Text.slice(
            third.uri,
            `at://${b.did}/${PostCollection}/`.length,
          ),
          swapRecord: third.cid,
        };

        const text = "Edited while AppView was down";

        const edit = yield* client
          .procedure(putRecord, {
            origin: a.origin,
            input: {
              ...firstTarget,
              record: {
                $type: PostCollection,
                text,
                createdAt: first.createdAt,
              },
            },
          })
          .pipe(authorized);

        const stale = yield* client
          .procedure(deleteRecord, { origin: a.origin, input: firstTarget })
          .pipe(authorized, Effect.flip);

        expect(stale).toHaveProperty("reason.code", "InvalidSwap");

        const foreign = yield* client
          .procedure(deleteRecord, { origin: a.origin, input: thirdTarget })
          .pipe(authorized, Effect.flip);

        expect(foreign).toHaveProperty("reason.code", "Forbidden");

        yield* client
          .procedure(deleteRecord, { origin: b.origin, input: thirdTarget })
          .pipe(authorized);

        const absent = yield* client
          .query(getRecord, {
            origin: b.origin,
            params: {
              repo: thirdTarget.repo,
              collection: thirdTarget.collection,
              rkey: thirdTarget.rkey,
            },
          })
          .pipe(Effect.flip);

        expect(absent).toHaveProperty("reason.code", "RecordNotFound");

        const expected = [second, { ...first, cid: edit.cid, text }];

        for (const path of [database, directory + "/rebuilt.sqlite"]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const view = yield* startAppView(path, relay, []);
              let page = yield* readTimeline(view);

              while (
                page.posts.length !== expected.length ||
                !Arr.some(page.posts, (post) => post.cid === edit.cid)
              ) {
                yield* Effect.sleep("25 millis");
                page = yield* readTimeline(view);
              }

              expect(page.posts).toEqual(expected);
            }),
          );
        }

        // Keep the saved sequence but give it the identity of another log's commit.
        yield* SqlClient.SqlClient.use(
          (sql) =>
            sql`UPDATE appview_checkpoint SET commit_cid = 'replacement'`,
        ).pipe(Effect.provide(SqliteClient.layer({ filename: database })));
        yield* post(a, "Published after the checkpoint changed", later);

        const sockets: Array<WebSocket> = [];

        const unchanged = yield* startAppView(
          database,
          relay,
          cursors,
          sockets,
        );

        let socket = Arr.head(sockets);

        while (Option.isNone(socket)) {
          yield* Effect.sleep("25 millis");
          socket = Arr.head(sockets);
        }

        const connection = socket.value;

        if (connection.readyState !== WebSocket.CLOSED)
          yield* Effect.callback<void>((resume) => {
            connection.addEventListener("close", () => resume(Effect.void), {
              once: true,
            });
          });

        expect(yield* readTimeline(unchanged)).toEqual({ posts: expected });
      }).pipe(
        Effect.scoped,
        Effect.provide([Core, BunFileSystem.layer]),
        Effect.timeout("15 seconds"),
      ),
    ),
  20_000,
);

it("paginates by exact creation time and URI across concurrent inserts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const origin = yield* launch(AppViewRoutes);
      const store = yield* AppViewStore;
      const did = "did:plc:" + Text.repeat("a", 24);

      const entry = (key: string, createdAt: string) => ({
        uri: `at://${did}/${PostCollection}/${key}`,
        cid: key,
        author: did,
        text: key,
        createdAt,
      });

      const first = entry("a", "2026-12-17T12:00:00.0009Z");
      const second = entry("b", "2026-12-17T07:00:00.00090-05:00");
      const third = entry("c", "2026-12-17T12:00:00.0008Z");

      yield* store.apply(0, { seq: 1, commitCid: "one" }, [
        third,
        second,
        first,
      ]);

      const page = yield* readTimeline(origin, { limit: 1 });

      expect(page.posts).toEqual([first]);

      if (page.cursor === undefined)
        return yield* Effect.die("Expected a cursor");

      const newer = entry("new", "2026-12-17T12:00:01Z");

      yield* store.apply(1, { seq: 2, commitCid: "two" }, [newer]);

      const next = yield* readTimeline(origin, {
        limit: 1,
        cursor: page.cursor,
      });

      expect(next.posts).toEqual([second]);

      if (next.cursor === undefined)
        return yield* Effect.die("Expected a cursor");

      expect(
        yield* readTimeline(origin, { limit: 1, cursor: next.cursor }),
      ).toEqual({
        posts: [third],
      });
      expect(yield* readTimeline(origin)).toEqual({
        posts: [newer, first, second, third],
      });

      const error = yield* readTimeline(origin, { cursor: "invalid!" }).pipe(
        Effect.flip,
      );

      expect(error._tag).toBe("XrpcRemoteError");
      expect(error).toHaveProperty("status", 400);
      expect(error).toHaveProperty("reason._tag", "Declared");
      expect(error).toHaveProperty("reason.code", "InvalidCursor");
    }).pipe(
      Effect.scoped,
      Effect.provide([
        Core,
        AppViewStore.layer("http://relay.example").pipe(
          Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
        ),
      ]),
      Effect.timeout("5 seconds"),
    ),
  ));

it("indexes posts that the Relay recovered from a pruned upstream stream", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const directory = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped(),
      );

      const source = yield* startPds(directory, "a");

      const missing = yield* post(
        source,
        "Pruned from the firehose",
        timestamp,
      );

      const tip = yield* post(source, "Current upstream head", later);

      yield* SqlClient.SqlClient.use(
        (sql) => sql`DELETE FROM pds_repo_event WHERE seq = 1`,
      ).pipe(
        Effect.provide(
          SqliteClient.layer({ filename: directory + "/pds-a.sqlite" }),
        ),
      );

      const store = RelayStore.layer([source]).pipe(
        Layer.provide(
          SqliteClient.layer({ filename: directory + "/relay.sqlite" }),
        ),
      );

      const worker = relayIngestion([source]).pipe(
        Layer.provide([Core, Socket.layerWebSocketConstructorGlobal]),
      );

      const relay = yield* launch(
        RelayRoutes.pipe(Layer.provide(worker), Layer.provide(store)),
      );

      const events = yield* XrpcClient.use((client) =>
        client
          .subscribe(subscribeRepos, { origin: relay, params: { cursor: 0 } })
          .pipe(Stream.take(1), Stream.runCollect),
      ).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal));

      const [recovered] = events;

      if (!Predicate.isTagged(recovered, "#commit"))
        return yield* Effect.die("Expected a recovered commit.");

      expect(recovered.payload.since).toBeNull();
      expect(recovered.payload).not.toHaveProperty("prevData");

      const appview = yield* startAppView(
        directory + "/appview.sqlite",
        relay,
        [],
      );

      expect(yield* waitForPosts(appview, 2)).toEqual([tip, missing]);
    }).pipe(
      Effect.scoped,
      Effect.provide([Core, BunFileSystem.layer]),
      Effect.timeout("8 seconds"),
    ),
  ));

it("rolls back both the posts and Relay cursor when a commit fails partway through indexing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* AppViewStore;
      const sql = yield* SqlClient.SqlClient;
      const author = "did:plc:" + Text.repeat("a", 24);

      const first = {
        uri: `at://${author}/${PostCollection}/first`,
        cid: "first",
        author,
        text: "first",
        createdAt: timestamp,
      };

      const second = {
        ...first,
        uri: `at://${author}/${PostCollection}/second`,
        text: "second",
        createdAt: "2026-12-17T07:00:00.0009-05:00",
      };

      const old = { ...first, uri: `at://${author}/${PostCollection}/old` };
      const current = { seq: 1, commitCid: "current" };
      const next = { seq: 2, commitCid: "commit" };

      yield* store.apply(0, current, [old]);

      yield* sql`CREATE TRIGGER test_insert_failure BEFORE INSERT ON appview_post
        WHEN NEW.text = 'second' BEGIN SELECT RAISE(ABORT, 'test insert failure'); END`;

      const failure = yield* Effect.flip(
        store.apply(1, next, [first, second], [old.uri]),
      );

      expect(failure._tag).toBe("AppViewStoreError");
      expect(yield* store.checkpoint).toEqual(current);
      expect(yield* store.timeline(30)).toEqual({ posts: [old] });

      yield* sql`DROP TRIGGER test_insert_failure`;
      yield* store.apply(1, next, [first, second], [old.uri]);
      expect(yield* store.checkpoint).toEqual(next);
      expect(yield* store.timeline(30)).toEqual({ posts: [second, first] });
    }).pipe(
      Effect.provide(
        AppViewStore.layer("http://relay.test").pipe(
          Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  ));
