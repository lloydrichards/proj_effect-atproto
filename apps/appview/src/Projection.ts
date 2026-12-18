import { Car, LexCbor } from "effect-atproto";
import { PostCollection, TextPost } from "@repo/domain/Post";
import type { Commit } from "@repo/domain/RepoStream";
import type { TimelinePost } from "@repo/domain/Timeline";
import {
  Array as Arr,
  Data,
  Effect,
  Option,
  Schema,
  String as Text,
} from "effect";

export class InvalidCommit extends Data.TaggedError("AppViewInvalidCommit")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const decodePost = Schema.decodeEffect(LexCbor.from(TextPost));

/**
 * Project text-post upserts and removals from a commit verified by the Relay.
 */
export const projectPosts = Effect.fn("AppView.projectPosts")(function* (
  event: Commit,
) {
  const ops = Arr.filter(event.ops, (op) =>
    Text.startsWith(op.path, `${PostCollection}/`),
  );

  if (ops.length === 0) return { posts: [], deleted: [] };

  const archive = yield* Car.read(event.blocks, { cborOnly: true }).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidCommit({ message: "Could not read the Relay CAR.", cause }),
    ),
  );

  const [root] = archive.roots;

  if (!root?.equals(event.commit))
    return yield* new InvalidCommit({
      message: "The first CAR root differs from the event's commit CID.",
    });

  const posts: Array<TimelinePost> = [];
  const deleted: Array<string> = [];

  for (const op of ops) {
    const uri = `at://${event.repo}/${op.path}`;

    if (op.action === "delete") {
      deleted.push(uri);
      continue;
    }

    const block = archive.get(op.cid);

    if (Option.isNone(block))
      return yield* new InvalidCommit({
        message: "The CAR is missing the written post's block.",
      });

    const { text, createdAt } = yield* decodePost(block.value, {
      onExcessProperty: "error",
    });

    posts.push({
      uri,
      cid: op.cid.toString(),
      author: event.repo,
      text,
      createdAt,
    });
  }

  return { posts, deleted };
});
