/**
 * Request and response codecs for the private Worker-to-D1 bridge.
 */
import { Schema } from "effect";

/**
 * SQL scalar or a base64-encoded BLOB.
 */
export const Value = Schema.Union([
  Schema.Null,
  Schema.Finite,
  Schema.String,
  Schema.Struct({ binary: Schema.Uint8ArrayFromBase64 }),
]);

/**
 * An ordered group of parameterized SQLite statements.
 */
export const Queries = Schema.Array(
  Schema.Struct({
    sql: Schema.String,
    args: Schema.Array(Value),
  }),
);

/**
 * Result rows for each statement in request order.
 */
export const Results = Schema.Array(
  Schema.Array(Schema.Record(Schema.String, Value)),
);
