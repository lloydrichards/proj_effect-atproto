/**
 * Specializes generated AT Protocol repository endpoints with caller-supplied
 * record codecs. Use {@link streamRecords} to follow collection pages.
 */
import { Data, Effect, Option, Schema, Stream, String as Text } from "effect";
import { XrpcClient } from "./XrpcClient.js";
import type { ParamsInput } from "./XrpcTypes.js";
import { endpoints } from "./RepoLexicons.js";
import { AtUri, Nsid } from "./Syntax.js";
import * as XrpcBody from "./XrpcBody.js";

const get = endpoints["com.atproto.repo.getRecord"];
const list = endpoints["com.atproto.repo.listRecords"];
const create = endpoints["com.atproto.repo.createRecord"];
const put = endpoints["com.atproto.repo.putRecord"];

const recordUri = AtUri.check(
  Schema.makeFilter((uri) => Text.split(uri, "/").length === 5, {
    description: "an AT URI addressing a repository record",
  }),
);

const isNsid = Schema.is(Nsid);

const writeRecord = create.input.schema.fields.record.check(
  Schema.makeFilter((value) => isNsid(value["$type"]), {
    description: "an AT Protocol record with a collection NSID as $type",
  }),
);

/**
 * Describe a public read of one record from its PDS. Supply its Lexicon's
 * schema to decode `value`. Omit `cid` to read the latest version.
 *
 * **Example** (Read a profile record)
 *
 * ```ts
 * import { Repo } from "effect-atproto";
 * import { Schema } from "effect";
 *
 * const profile = Repo.getRecord(Schema.Struct({
 *   $type: Schema.Literal("app.bsky.actor.profile"),
 *   displayName: Schema.optionalKey(Schema.String),
 * }));
 * // Pass profile to xrpc.query with the account's PDS origin and
 * // params { repo: "bsky.app", collection: "app.bsky.actor.profile", rkey: "self" }.
 * ```
 */
export const getRecord = <S extends Schema.Top>(record: S) => ({
  ...get,
  output: XrpcBody.json(
    get.output.schema.mapFields((fields) => ({
      ...fields,
      uri: recordUri,
      value: fields.value.pipe(Schema.decodeTo(record)),
    })),
  ),
});

/**
 * Describe a public, paginated collection read. Reuse a returned `cursor`
 * with the same repo, collection, and ordering to fetch the next page.
 * The request sends a page size of 50 when `limit` is omitted.
 */
export const listRecords = <S extends Schema.Top>(record: S) => ({
  ...list,
  output: XrpcBody.json(
    list.output.schema.mapFields((fields) => ({
      ...fields,
      records: Schema.Array(
        fields.records.value.mapFields((entry) => ({
          ...entry,
          uri: recordUri,
          value: entry.value.pipe(Schema.decodeTo(record)),
        })),
      ),
    })),
  ),
});

/**
 * A list response repeated a continuation cursor already used by this stream.
 * The cursor identifies the loop in the server's pagination.
 */
export class RepeatedCursor extends Data.TaggedError("RepoRepeatedCursor")<{
  readonly cursor: string;
}> {}

/**
 * Stream a collection's decoded records in the order returned by its PDS.
 * Provide `XrpcClient` and any services required by the record codec.
 *
 * **Details**
 *
 * Each run starts at the supplied cursor, or at the first page when omitted.
 * It fetches pages on demand, including through empty pages with a cursor,
 * and fails with {@link RepeatedCursor} if the server cycles through cursors.
 */
export const streamRecords = <S extends Schema.Top>(
  record: S,
  options: {
    readonly origin: string;
    readonly params: ParamsInput<typeof list>;
  },
) => {
  const endpoint = listRecords(record);
  const { origin, params } = options;

  return Stream.suspend(() => {
    const seen = new Set<string>();

    return Stream.paginate(
      params.cursor,
      Effect.fnUntraced(function* (cursor: string | undefined) {
        if (cursor !== undefined) seen.add(cursor);

        const client = yield* XrpcClient;

        const page = yield* client.query(endpoint, {
          origin,
          params: cursor === undefined ? params : { ...params, cursor },
        });

        if (page.cursor !== undefined && seen.has(page.cursor))
          return yield* new RepeatedCursor({ cursor: page.cursor });

        return [page.records, Option.fromNullishOr(page.cursor)] as const;
      }),
    );
  });
};

/**
 * Describe an authenticated write to an account's PDS. Supply a schema that
 * encodes a JSON object with `$type`. For binary fields or CID links, the
 * schema encodes the JSON `$bytes` or `$link` object. The caller supplies
 * authorization for the account and collection. `swapCommit` sets a commit
 * precondition.
 */
export const createRecord = <S extends Schema.Top>(record: S) => ({
  ...create,
  input: XrpcBody.json(
    create.input.schema.mapFields((fields) => ({
      ...fields,
      record: writeRecord.pipe(Schema.decodeTo(record)),
    })),
  ),
  output: XrpcBody.json(
    create.output.schema.mapFields((fields) => ({ ...fields, uri: recordUri })),
  ),
});

/**
 * Describe an authenticated upsert at a fixed record key. Pass the current
 * CID as `swapRecord` to update only that version, or null to require an
 * unused key. Supply a codec that encodes an object with a collection `$type`.
 */
export const putRecord = <S extends Schema.Top>(record: S) => ({
  ...put,
  input: XrpcBody.json(
    put.input.schema.mapFields((fields) => ({
      ...fields,
      record: writeRecord.pipe(Schema.decodeTo(record)),
    })),
  ),
  output: XrpcBody.json(
    put.output.schema.mapFields((fields) => ({ ...fields, uri: recordUri })),
  ),
});

/**
 * Describe an authenticated deletion by repository, collection, and record
 * key. Supply `swapRecord` to require a particular CID before deleting.
 * A response may omit `commit` when the record was already absent.
 */
export const deleteRecord = endpoints["com.atproto.repo.deleteRecord"];
