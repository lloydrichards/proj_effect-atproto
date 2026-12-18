/**
 * Defines the demo's text-only post and shared repository endpoints.
 */
import { Repo, Tid, Xrpc, XrpcBody } from "effect-atproto";
import { Array as Arr, Schema } from "effect";
import { RepoTimestamp } from "./RepoStream.js";

/**
 * The Bluesky post collection stored in each account's repository.
 */
export const PostCollection = "app.bsky.feed.post";

/**
 * The OAuth permission to create records in {@link PostCollection}.
 */
export const CreatePostScope = "repo:app.bsky.feed.post?action=create";

/**
 * The OAuth permission to create, update, or delete text posts.
 */
export const PostWriteScope = "repo:app.bsky.feed.post";

const encoder = new TextEncoder();
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const Text = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      encoder.encode(value).length <= 3000 &&
      Arr.fromIterable(graphemes.segment(value)).length <= 300,
    { description: "text of at most 300 graphemes and 3000 UTF-8 bytes" },
  ),
);

/**
 * Validates a post with a timezone-bearing creation time and text up to
 * 300 graphemes and 3000 UTF-8 bytes.
 */
export const TextPost = Schema.Struct({
  $type: Schema.Literal(PostCollection),
  text: Text,
  createdAt: RepoTimestamp,
});

/**
 * A decoded {@link TextPost} from a repository record.
 */
export type TextPost = typeof TextPost.Type;

const CoreGetRecord = Repo.getRecord(TextPost);

/**
 * Read a public text post from its demo PDS by record key. Supplying a CID
 * requires the current record to match it.
 */
export const getRecord = {
  ...CoreGetRecord,
  errors: [...CoreGetRecord.errors, "InvalidRequest", "InternalServerError"],
} as const;

/**
 * Read a public page of text posts in descending record-key order by default.
 * Pass `reverse: true` for ascending order. Reuse a returned cursor with the
 * same repository, collection, and ordering.
 */
export const listRecords = {
  ...Repo.listRecords(TextPost),
  errors: ["InvalidRequest", "InternalServerError"],
} as const;

const CoreCreateRecord = Repo.createRecord(Schema.Unknown);

const PostCreated = CoreCreateRecord.output.schema.mapFields((fields) => ({
  ...fields,
  commit: fields.commit.schema,
  validationStatus: Schema.Literal("valid"),
}));

/**
 * A committed post with its AT URI, record CID, and repository commit.
 */
export type PostCreated = typeof PostCreated.Type;

/**
 * Create a text post on the selected test account's PDS. Supply the account
 * DID as `repo`. Use DPoP with {@link CreatePostScope} for browser OAuth, or
 * the disposable bearer token configured on a PDS in direct test mode.
 * The demo PDS requires validation and rejects `validate: false`.
 */
export const createRecord = Xrpc.procedure(CoreCreateRecord.nsid, {
  input: XrpcBody.json(
    // The PDS checks the account and collection before validating record data.
    CoreCreateRecord.input.schema.mapFields((fields) => ({
      ...fields,
      repo: Schema.String,
      collection: Schema.String,
      record: Schema.Unknown,
      rkey: Schema.optionalKey(Tid.Tid),
      swapCommit: Schema.optionalKey(Schema.String),
    })),
  ),
  output: XrpcBody.json(PostCreated),
  errors: [
    "Forbidden",
    "InvalidRequest",
    ...CoreCreateRecord.errors,
    "RecordAlreadyExists",
    "RepoBusy",
    "InternalServerError",
  ],
});

const writeErrors = [
  "Forbidden",
  "InvalidRequest",
  "RepoBusy",
  "InternalServerError",
] as const;

const CorePutRecord = Repo.putRecord(Schema.Unknown);

/**
 * Write a text post at a fixed key. Use a record CID as `swapRecord` to
 * edit the version that was read. The server requires {@link PostWriteScope}.
 */
export const putRecord = Xrpc.procedure(CorePutRecord.nsid, {
  input: XrpcBody.json(
    CorePutRecord.input.schema.mapFields((fields) => ({
      ...fields,
      record: Schema.Unknown,
    })),
  ),
  output: XrpcBody.json(PostCreated),
  errors: [...CorePutRecord.errors, ...writeErrors],
});

/**
 * Remove a post from the signer's repository, optionally pinning the CID.
 * The server requires {@link PostWriteScope}.
 */
export const deleteRecord = {
  ...Repo.deleteRecord,
  errors: [...Repo.deleteRecord.errors, ...writeErrors],
} as const;
