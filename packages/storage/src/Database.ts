/**
 * Effect SQL composition for the demo's Bun SQLite and Cloudflare D1 stores.
 */
import {
  Array as Arr,
  Effect,
  Layer,
  Predicate,
  Record as Rec,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError, Statement } from "effect/sql";
import type { Connection } from "effect/sql/SqlConnection";
import { Queries, Results, type Value } from "./D1Protocol.js";

const Parameters = Schema.Array(
  Schema.Union([
    Schema.Null,
    Schema.Finite,
    Schema.String,
    Schema.Uint8Array,
    Schema.instanceOf(ArrayBuffer),
  ]),
);

const decodeParameters = Schema.decodeUnknownEffect(Parameters);
const decodeResults = HttpClientResponse.schemaBodyJson(Results);

/**
 * Run compiled statements in one SQLite transaction across both drivers.
 */
export const atomic = <
  const S extends ReadonlyArray<Statement.Statement<unknown>>,
>(
  sql: SqlClient.SqlClient,
  statements: S,
): Effect.Effect<
  { readonly [K in keyof S]: Effect.Success<S[K]> },
  SqlError.SqlError
> =>
  sql.driver === "d1-bridge"
    ? sql.batch(statements)
    : sql.withTransaction(sql.batch(statements));

const encodeArgument = (
  value: (typeof Parameters.Type)[number],
): typeof Value.Type => {
  if (value instanceof ArrayBuffer) return { binary: new Uint8Array(value) };

  if (value instanceof Uint8Array) return { binary: value };

  return value;
};

const decodeValue = (value: typeof Value.Type) =>
  Predicate.isObject(value) ? value.binary : value;

const sqlFailure = (cause: unknown) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      message: "D1 bridge query failed.",
      operation: "execute",
    }),
  });

const compileQuery = ([sql, params]: readonly [
  string,
  ReadonlyArray<unknown>,
]) =>
  Effect.map(decodeParameters(params), (values) => ({
    sql,
    args: Arr.map(values, encodeArgument),
  }));

const query = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  url: string,
  statements: ReadonlyArray<readonly [string, ReadonlyArray<unknown>]>,
) {
  const queries = yield* Effect.forEach(statements, compileQuery);

  const response = yield* HttpClientRequest.post(url).pipe(
    HttpClientRequest.schemaBodyJson(Queries)(queries),
    Effect.flatMap(client.execute),
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(decodeResults),
  );

  return Arr.map(
    response,
    Arr.map((row) => Rec.map(row, decodeValue)),
  );
}, Effect.mapError(sqlFailure));

/**
 * Provide an Effect SQL client backed by the private D1 gateway.
 */
export const layerD1 = (url: string): Layer.Layer<SqlClient.SqlClient> =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;

      const rows = (sql: string, params: ReadonlyArray<unknown>) =>
        query(client, url, [[sql, params]]).pipe(
          Effect.map(([result]) => result ?? []),
        );

      const execute: Connection["execute"] = (sql, params, transform) =>
        transform
          ? Effect.map(rows(sql, params), transform)
          : rows(sql, params);

      const values: Connection["executeValues"] = (sql, params) =>
        rows(sql, params).pipe(Effect.map(Arr.map(Rec.values)));

      const connection: Connection = {
        execute,
        executeUnprepared: execute,
        executeRaw: rows,
        executeValues: values,
        executeValuesUnprepared: values,
        executeStream: (sql, params, transform) =>
          Stream.fromEffect(execute(sql, params, transform)).pipe(
            Stream.flatMap(Stream.fromIterable),
          ),
        executeBatch: (statements) => query(client, url, statements),
      };

      return yield* SqlClient.make({
        driver: "d1-bridge",
        compiler: Statement.makeCompilerSqlite(),
        acquirer: Effect.succeed(connection),
        spanAttributes: [["db.system.name", "sqlite"]],
        begin: () => Effect.fail(sqlFailure("Use an atomic D1 batch.")),
      });
    }),
  ).pipe(Layer.provide([FetchHttpClient.layer, Reactivity.layer]));
