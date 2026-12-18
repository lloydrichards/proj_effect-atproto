import { parseDidKey } from "@atproto/crypto";
import { BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { layerD1 } from "@repo/storage/Database";
import { Identity, XrpcClient } from "effect-atproto";
import {
  Array as Arr,
  Config,
  Data,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import type { SqlClient, SqlError } from "effect/sql";
import { Socket } from "effect/socket";
import { ingestion, RelayRoutes } from "./Relay.js";
import { RelayStore } from "./Store.js";

const RelayConfig = Config.all({
  hostname: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.Port("PORT").pipe(Config.withDefault(9003)),
  pdsOrigins: Config.Array(Schema.Trim, "PDS_ORIGINS").pipe(
    Config.withDefault(["http://127.0.0.1:9001", "http://127.0.0.1:9002"]),
  ),
  sources: Config.option(Config.String("RELAY_SOURCES")),
});

const Source = Schema.Struct({
  origin: Schema.String,
  did: Identity.Did,
  signingKey: Schema.optionalKey(Schema.String),
});

const decodeSources = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Tuple([Source, Source])),
);

class RelayConfigError extends Data.TaggedError("RelayConfigError")<{
  readonly message: string;
}> {}

const normalizeSource = Effect.fn("Relay.normalizeSource")(function* (
  source: typeof Source.Type,
) {
  const url = yield* Effect.try({
    try: () => new URL(source.origin),
    catch: () =>
      new RelayConfigError({
        message: "Each PDS needs an absolute HTTP(S) origin.",
      }),
  });

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.href !== url.origin + "/"
  )
    return yield* new RelayConfigError({
      message:
        "PDS origins must have no path, credentials, query, or fragment.",
    });

  const signingKey = source.signingKey;

  if (signingKey !== undefined)
    yield* Effect.try({
      try: () => parseDidKey(signingKey),
      catch: () =>
        new RelayConfigError({
          message: "Pinned public signing keys must be valid key DIDs.",
        }),
    });

  return { ...source, origin: url.origin };
});

const health = (pdsOrigins: ReadonlyArray<string>) =>
  HttpRouter.add(
    "GET",
    "/health",
    HttpServerResponse.jsonUnsafe({ service: "relay", pdsOrigins }),
  );

const main = Effect.gen(function* () {
  const config = yield* RelayConfig;

  const server = BunHttpServer.layer({
    hostname: config.hostname,
    port: config.port,
    websocket: { closeOnBackpressureLimit: true },
  });

  if (Option.isNone(config.sources)) {
    return HttpRouter.serve(health(config.pdsOrigins)).pipe(
      Layer.provide(server),
    );
  }

  const decoded = yield* decodeSources(config.sources.value);

  const [a, b] = yield* Effect.all([
    normalizeSource(decoded[0]),
    normalizeSource(decoded[1]),
  ]);

  if (a.origin === b.origin || a.did === b.did)
    return yield* new RelayConfigError({
      message: "The Relay requires distinct origins and account DIDs.",
    });

  const databaseUrl = yield* Config.option(
    Config.NonEmptyString("ATPROTO_D1_URL"),
  );

  const storage: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError> =
    Option.isSome(databaseUrl)
      ? layerD1(databaseUrl.value)
      : SqliteClient.layer({
          filename: yield* Config.NonEmptyString("RELAY_DB"),
        });

  const sources = [a, b];

  const store = RelayStore.layer(sources).pipe(Layer.provide(storage));

  const upstream = ingestion(sources).pipe(
    Layer.provide(XrpcClient.layer.pipe(Layer.provide(FetchHttpClient.layer))),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
  );

  const routes = Layer.merge(
    health(Arr.map(sources, (source) => source.origin)),
    RelayRoutes,
  ).pipe(Layer.provide(upstream), Layer.provide(store));

  return HttpRouter.serve(routes).pipe(Layer.provide(server));
}).pipe(Layer.unwrap, Layer.launch);

BunRuntime.runMain(main);
