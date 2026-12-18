import { Secp256k1Keypair } from "@atproto/crypto";
import { BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { layerD1 } from "@repo/storage/Database";
import { Identity, Syntax } from "effect-atproto";
import {
  Array as Arr,
  Config,
  Data,
  Effect,
  Layer,
  Option,
  Predicate,
  Record as Rec,
  Redacted,
  Schema,
  String as Text,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { SqlClient, SqlError } from "effect/sql";
import { localSession } from "./pds/LocalSession.js";
import { localIdentity, localOAuth } from "./pds/LocalOAuth.js";
import { PdsRepository } from "./pds/Repository.js";
import { PdsRoutes } from "./pds/Routes.js";

const PdsConfig = Config.all({
  hostname: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.Port("PORT").pipe(Config.withDefault(9001)),
  instance: Config.String("PDS_INSTANCE").pipe(Config.withDefault("a")),
  clientOrigin: Config.String("CLIENT_ORIGIN").pipe(
    Config.withDefault("http://127.0.0.1:3000"),
  ),
});

const RepositoryConfig = Config.all({
  database: Config.option(Config.String("PDS_DB")),
  databaseUrl: Config.option(Config.NonEmptyString("ATPROTO_D1_URL")),
  did: Config.option(Config.String("PDS_DID")),
  signingKey: Config.option(Config.Redacted("PDS_SIGNING_KEY")),
  writeToken: Config.option(Config.Redacted("PDS_WRITE_TOKEN")),
  oauthPort: Config.option(Config.Port("PDS_OAUTH_PORT")),
  password: Config.option(Config.Redacted("PDS_PASSWORD")),
  handle: Config.option(Config.String("PDS_HANDLE")),
  publicOrigin: Config.option(Config.String("PDS_PUBLIC_ORIGIN")),
});

class PdsConfigError extends Data.TaggedError("PdsConfigError")<{
  readonly message: string;
}> {}

const isHandle = Schema.is(Identity.Handle);
const isDid = Schema.is(Identity.Did);
const isAtUri = Schema.is(Syntax.AtUri);

const protocolRoutes = Effect.fn("Pds.protocolRoutes")(function* (
  hostname: string,
  port: number,
  clientOrigin: string,
) {
  const settings = yield* RepositoryConfig;

  const persistOAuth = yield* Config.Boolean("PDS_OAUTH_PERSIST").pipe(
    Config.withDefault(false),
  );

  if (
    Arr.every(Rec.values(settings), (value) =>
      Predicate.isTagged(value, "None"),
    )
  ) {
    return Layer.empty;
  }

  const filename = Option.getOrUndefined(settings.database);
  const url = Option.getOrUndefined(settings.databaseUrl);

  const signingKey = Option.getOrUndefined(settings.signingKey);
  const localStorage = filename ? SqliteClient.layer({ filename }) : undefined;

  const storage:
    | Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>
    | undefined = url ? layerD1(url) : localStorage;

  if (!storage || (filename && url) || !signingKey)
    return yield* new PdsConfigError({
      message:
        "Set either PDS_DB or ATPROTO_D1_URL, and set PDS_SIGNING_KEY to enable a repository.",
    });

  const publicOrigin = Option.getOrUndefined(settings.publicOrigin);

  const publicIdentity = publicOrigin
    ? Identity.parseWebDid(`did:web:${URL.parse(publicOrigin)?.hostname ?? ""}`)
    : undefined;

  if (publicOrigin && publicIdentity?.url.origin !== publicOrigin)
    return yield* new PdsConfigError({
      message: "Set PDS_PUBLIC_ORIGIN to a canonical HTTPS origin.",
    });

  const proxiedIdentity = publicIdentity
    ? { did: publicIdentity.did, origin: publicIdentity.url.origin }
    : undefined;

  if (
    hostname !== "127.0.0.1" &&
    hostname !== "::1" &&
    hostname !== "localhost" &&
    !proxiedIdentity
  )
    return yield* new PdsConfigError({
      message: "Test-account writes require a loopback HOST.",
    });

  const key = yield* Effect.tryPromise({
    try: () => Secp256k1Keypair.import(Redacted.value(signingKey)),
    catch: () =>
      new PdsConfigError({
        message: "PDS_SIGNING_KEY must be a hex secp256k1 private key.",
      }),
  });

  const oauthEnabled =
    Option.isSome(settings.oauthPort) ||
    Option.isSome(settings.handle) ||
    Option.isSome(settings.password);

  const identity = proxiedIdentity ?? localIdentity(port);
  const did = oauthEnabled ? identity.did : Option.getOrUndefined(settings.did);

  if (!isDid(did) || !isAtUri(`at://${did}`))
    return yield* new PdsConfigError({
      message:
        "PDS_DID must be an account DID that can form a repository AT URI.",
    });

  const handle = settings.handle.pipe(Option.map(Text.toLowerCase));

  const repository = PdsRepository.layer({
    did,
    key,
    handle: Option.getOrUndefined(handle),
  }).pipe(Layer.provide(storage));

  yield* Effect.logInfo("Provisioned local PDS").pipe(
    Effect.annotateLogs({ did, signingKeyDid: key.did() }),
  );

  if (oauthEnabled) {
    const options = Option.all({
      issuerPort: settings.oauthPort,
      handle,
      password: settings.password,
    });

    if (
      Option.isNone(options) ||
      !isHandle(options.value.handle) ||
      Redacted.value(options.value.password).length < 8 ||
      options.value.issuerPort === port ||
      options.value.issuerPort === 0 ||
      port === 0 ||
      Option.isSome(settings.writeToken) ||
      (Option.isSome(settings.did) && settings.did.value !== did)
    )
      return yield* new PdsConfigError({
        message:
          "OAuth needs PDS_HANDLE, PDS_PASSWORD (8 or more characters), and a distinct PDS_OAUTH_PORT. The account DID is derived from PORT. Leave PDS_WRITE_TOKEN unset.",
      });

    const sql = yield* Layer.build(storage);

    const auth = yield* localOAuth({
      ...options.value,
      handle: options.value.handle,
      identity,
      issuer:
        proxiedIdentity?.origin ??
        `http://localhost:${options.value.issuerPort}`,
      hostname,
      sharedOrigin: proxiedIdentity !== undefined,
      persistOAuth,
      clientOrigin,
      signingKey: key.did(),
    }).pipe(Effect.provideContext(sql));

    return Layer.merge(
      auth.routes,
      PdsRoutes.pipe(Layer.provide([repository, auth.verifier])),
    );
  }

  const token = settings.writeToken;

  if (
    Option.isNone(token) ||
    !/^[a-fA-F0-9]{64}$/.test(Redacted.value(token.value))
  )
    return yield* new PdsConfigError({
      message: "PDS_WRITE_TOKEN must contain 32 random bytes in hex.",
    });

  return PdsRoutes.pipe(
    Layer.provide([repository, localSession(did, token.value)]),
  );
});

const main = Effect.gen(function* () {
  const {
    hostname,
    port,
    instance,
    clientOrigin: configuredClientOrigin,
  } = yield* PdsConfig;

  const clientPort = yield* Config.option(Config.Port("CLIENT_PORT"));

  const clientOrigin = Option.match(clientPort, {
    onNone: () => configuredClientOrigin,
    onSome: (value) => `http://127.0.0.1:${value}`,
  });

  const Health = HttpRouter.add(
    "GET",
    "/health",
    HttpServerResponse.jsonUnsafe({ service: "pds", instance }),
  );

  const Protocol = yield* protocolRoutes(hostname, port, clientOrigin);

  const Cors = HttpRouter.cors({
    allowedOrigins: [clientOrigin],
    allowedMethods: ["GET", "POST"],
    allowedHeaders: ["authorization", "content-type", "dpop"],
    exposedHeaders: ["dpop-nonce", "www-authenticate"],
  });

  return HttpRouter.serve(Layer.mergeAll(Health, Protocol, Cors)).pipe(
    Layer.provide(
      BunHttpServer.layer({
        hostname,
        port,
        websocket: { closeOnBackpressureLimit: true },
      }),
    ),
  );
}).pipe(Layer.unwrap, Layer.launch);

BunRuntime.runMain(main);
