import { BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { layerD1 } from "@repo/storage/Database";
import { XrpcClient } from "effect-atproto";
import { Config, Data, Effect, Layer, Option } from "effect";
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import type { SqlClient, SqlError } from "effect/sql";
import { Socket } from "effect/socket";
import { AppViewRoutes, ingestion } from "./AppView.js";
import { AppViewStore } from "./Store.js";

const AppViewConfig = Config.all({
  hostname: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.Port("PORT").pipe(Config.withDefault(9004)),
  relayOrigin: Config.String("RELAY_ORIGIN").pipe(
    Config.withDefault("http://127.0.0.1:9003"),
  ),
  database: Config.option(Config.NonEmptyString("APPVIEW_DB")),
  databaseUrl: Config.option(Config.NonEmptyString("ATPROTO_D1_URL")),
  clientPort: Config.option(Config.Port("CLIENT_PORT")),
  clientOrigin: Config.String("CLIENT_ORIGIN").pipe(
    Config.withDefault("http://127.0.0.1:3000"),
  ),
});

class InvalidRelayOrigin extends Data.TaggedError("AppViewInvalidRelayOrigin")<{
  readonly message: string;
}> {}

const invalidOrigin = () =>
  new InvalidRelayOrigin({
    message:
      "RELAY_ORIGIN must be an absolute HTTP(S) origin without credentials, path, query, or fragment.",
  });

const main = Effect.gen(function* () {
  const {
    hostname,
    port,
    relayOrigin,
    database,
    databaseUrl,
    clientOrigin,
    clientPort,
  } = yield* AppViewConfig;

  const Health = HttpRouter.add(
    "GET",
    "/health",
    HttpServerResponse.jsonUnsafe({ service: "appview", relayOrigin }),
  );

  const server = BunHttpServer.layer({ hostname, port });

  const localStorage = Option.map(database, (filename) =>
    SqliteClient.layer({ filename }),
  );

  const storage:
    | Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>
    | undefined = Option.isSome(databaseUrl)
    ? layerD1(databaseUrl.value)
    : Option.getOrUndefined(localStorage);

  if (!storage) return HttpRouter.serve(Health).pipe(Layer.provide(server));

  const url = yield* Effect.try({
    try: () => new URL(relayOrigin),
    catch: invalidOrigin,
  });

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.href !== url.origin + "/"
  )
    return yield* invalidOrigin();

  const store = AppViewStore.layer(url.origin).pipe(Layer.provide(storage));

  const worker = ingestion(url.origin).pipe(
    Layer.provide(XrpcClient.layer.pipe(Layer.provide(FetchHttpClient.layer))),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
  );

  const Cors = HttpRouter.cors({
    allowedOrigins: [
      Option.match(clientPort, {
        onNone: () => clientOrigin,
        onSome: (value) => `http://127.0.0.1:${value}`,
      }),
    ],
    allowedMethods: ["GET"],
  });

  const routes = Layer.mergeAll(Health, AppViewRoutes, Cors).pipe(
    Layer.provide(worker),
    Layer.provide(store),
  );

  return HttpRouter.serve(routes).pipe(Layer.provide(server));
}).pipe(Layer.unwrap, Layer.launch);

BunRuntime.runMain(main);
