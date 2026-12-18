/**
 * Defines the local AppView's public {@link getTimeline} query.
 */
import { Xrpc, XrpcBody } from "effect-atproto";
import { Effect, Schema } from "effect";
import { RepoTimestamp } from "./RepoStream.js";

/**
 * Validates a timeline entry with the record's AT URI, CID, and author DID.
 */
export const TimelinePost = Schema.Struct({
  uri: Schema.String,
  cid: Schema.String,
  author: Schema.String,
  text: Schema.String,
  createdAt: RepoTimestamp,
});

/**
 * A decoded {@link TimelinePost} from the AppView index.
 */
export type TimelinePost = typeof TimelinePost.Type;

const defaultLimit = Effect.succeed(30);

/**
 * Read the latest indexed posts across both PDSes. Request 1 through 100
 * posts or omit the limit to receive up to 30. Equal creation times are
 * ordered by AT URI. Send the response cursor with the same limit for the next
 * page. The final page omits the cursor.
 */
export const getTimeline = Xrpc.query("com.example.appview.getTimeline", {
  params: Schema.Struct({
    limit: Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: 100 }),
    ).pipe(
      Schema.withDecodingDefaultKey(defaultLimit),
      Schema.withConstructorDefault(defaultLimit),
    ),
    cursor: Schema.optionalKey(Schema.String),
  }),
  output: XrpcBody.json(
    Schema.Struct({
      posts: Schema.Array(TimelinePost),
      cursor: Schema.optionalKey(Schema.String),
    }),
  ),
  errors: ["InvalidCursor", "InternalServerError"],
});
