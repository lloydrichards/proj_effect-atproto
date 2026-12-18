import {
  Array as Arr,
  Effect,
  Predicate,
  Record as Rec,
  Schema,
  String as Text,
} from "effect";
import { Queries, Results } from "@repo/storage/D1Protocol";

const decodeQueries = Schema.decodeUnknownEffect(Queries);
const encodeResults = Schema.encodeEffect(Results);

type Column = string | number | null | Array<number> | ArrayBuffer;

export const databaseRequest = (request: Request, database: D1Database) => {
  if (
    request.method !== "POST" ||
    request.headers.has("origin") ||
    Text.split(request.headers.get("content-type") ?? "", ";")[0] !==
      "application/json"
  )
    return new Response("Expected a private database request.", {
      status: 400,
    });

  return Effect.runPromise(
    Effect.gen(function* () {
      const body = yield* Effect.promise(() => request.json());
      const queries = yield* decodeQueries(body);

      if (queries.length === 0) return Response.json([]);

      const statements = Arr.map(queries, ({ sql, args }) =>
        database
          .prepare(sql)
          .bind(
            ...Arr.map(args, (value) =>
              Predicate.isObject(value) ? value.binary : value,
            ),
          ),
      );

      const results = yield* Effect.promise(() =>
        database.batch<Record<string, Column>>(statements),
      );

      const response = yield* encodeResults(
        Arr.map(results, (result) =>
          Arr.map(result.results, (row) =>
            Rec.map(row, (value) => {
              if (value instanceof ArrayBuffer)
                return { binary: new Uint8Array(value) };

              if (Arr.isArray(value)) return { binary: Uint8Array.from(value) };

              return value;
            }),
          ),
        ),
      );

      return Response.json(response);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Private D1 query failed", cause).pipe(
          Effect.as(new Response("Database request failed.", { status: 502 })),
        ),
      ),
    ),
  );
};
