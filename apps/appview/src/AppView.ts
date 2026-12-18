import {
  XrpcClient,
  XrpcGroup,
  XrpcServer,
  XrpcSubscriptionError,
} from "effect-atproto";
import { subscribeRepos } from "@repo/domain/RepoStream";
import { getTimeline } from "@repo/domain/Timeline";
import { Effect, Layer, Predicate, Schedule, Stream } from "effect";
import { InvalidCommit, projectPosts } from "./Projection.js";
import { AppViewStore } from "./Store.js";

const follow = Effect.fn("AppView.follow")(function* (origin: string) {
  const store = yield* AppViewStore;
  const client = yield* XrpcClient;

  const attempt = Effect.gen(function* () {
    const checkpoint = yield* store.checkpoint;
    let cursor = checkpoint.seq;
    let needsBoundary = cursor > 0;

    if (needsBoundary && checkpoint.commitCid === null)
      return yield* new InvalidCommit({
        message:
          "The index predates commit checkpoints. Start with a fresh index database.",
      });

    yield* client
      .subscribe(subscribeRepos, { origin, params: { cursor } })
      .pipe(
        Stream.runForEach(
          Effect.fn("AppView.ingest")(function* (message) {
            if (Predicate.isTagged(message, "#info")) {
              if (message.payload.name === "OutdatedCursor")
                return yield* new InvalidCommit({
                  message: "The Relay no longer retains the requested cursor.",
                });

              return;
            }

            const event = message.payload;
            const commitCid = event.commit.toString();

            if (needsBoundary) {
              if (event.seq !== cursor || commitCid !== checkpoint.commitCid)
                return yield* new InvalidCommit({
                  message:
                    "The Relay no longer matches the saved commit checkpoint.",
                });

              needsBoundary = false;

              return;
            }

            if (event.seq <= cursor)
              return yield* new InvalidCommit({
                message: "The Relay sequence repeated or moved backwards.",
              });

            const { posts, deleted } = yield* projectPosts(event);
            yield* store.apply(
              cursor,
              { seq: event.seq, commitCid },
              posts,
              deleted,
            );
            cursor = event.seq;
          }),
        ),
      );
  });

  yield* attempt.pipe(
    Effect.retry({
      schedule: Schedule.spaced("250 millis"),
      while: (failure) =>
        failure instanceof XrpcSubscriptionError &&
        (Predicate.isTagged(failure.reason, "Open") ||
          Predicate.isTagged(failure.reason, "Closed") ||
          Predicate.isTagged(failure.reason, "Read")),
    }),
    Effect.catch((failure) =>
      Effect.logError(
        "AppView ingestion stopped at its last indexed cursor",
        failure,
      ).pipe(Effect.annotateLogs({ origin })),
    ),
  );
});

/**
 * Follow the Relay in a scoped worker and resume from the last indexed event.
 */
export const ingestion = (origin: string) =>
  Layer.effectDiscard(Effect.forkScoped(follow(origin)));

const Timeline = XrpcGroup.make("timeline", getTimeline);

const Handlers = XrpcServer.handlers(Timeline, (builder) =>
  builder.handle(
    getTimeline,
    Effect.fn("AppView.getTimeline")(function* ({ params }) {
      const store = yield* AppViewStore;

      return yield* store
        .timeline(params.limit, params.cursor)
        .pipe(
          Effect.mapError((cause) =>
            XrpcServer.error(
              Predicate.isTagged(cause, "InvalidTimelineCursor")
                ? "InvalidCursor"
                : "InternalServerError",
            ),
          ),
        );
    }),
    { errorStatus: { InvalidCursor: 400, InternalServerError: 500 } },
  ),
);

/**
 * Serve the public timeline from the committed index.
 */
export const AppViewRoutes = XrpcServer.layer(Timeline).pipe(
  Layer.provide(Handlers),
);
