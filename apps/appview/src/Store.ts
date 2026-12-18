import { Syntax } from "effect-atproto";
import { atomic } from "@repo/storage/Database";
import type { TimelinePost } from "@repo/domain/Timeline";
import { Array as Arr, Context, Data, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

class StoreError extends Data.TaggedError("AppViewStoreError")<{
  readonly cause: unknown;
}> {}

const toStoreError = (cause: unknown) => new StoreError({ cause });

/** An invalid continuation token for the public timeline. */
export class InvalidCursor extends Data.TaggedError("InvalidTimelineCursor") {}

const Cursor = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Tuple([
        Schema.Int,
        Schema.String.check(Schema.isPattern(/^[0-9]*$/)),
        Syntax.AtUri,
      ]),
    ),
  ),
);

const decodeCursor = Schema.decodeEffect(Cursor);
const encodeCursor = Schema.encodeEffect(Cursor);

interface TimelinePage {
  readonly posts: ReadonlyArray<TimelinePost>;
  readonly cursor?: string;
}

interface Checkpoint {
  readonly seq: number;
  readonly commitCid: string | null;
}

/**
 * Store a Relay checkpoint and its timeline projection in the same database.
 */
export class AppViewStore extends Context.Service<
  AppViewStore,
  {
    readonly checkpoint: Effect.Effect<Checkpoint, StoreError>;
    readonly apply: (
      expected: number,
      next: Checkpoint,
      posts: ReadonlyArray<TimelinePost>,
      deleted?: ReadonlyArray<string>,
    ) => Effect.Effect<void, StoreError>;
    readonly timeline: (
      limit: number,
      cursor?: string,
    ) => Effect.Effect<TimelinePage, StoreError | InvalidCursor>;
  }
>()("@repo/appview/Store") {
  /**
   * Open an index bound to one Relay origin.
   */
  static readonly layer = (origin: string) =>
    Layer.effect(
      AppViewStore,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`CREATE TABLE IF NOT EXISTS appview_checkpoint (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          relay_origin TEXT NOT NULL,
          seq INTEGER NOT NULL DEFAULT 0,
          commit_cid TEXT
        ) STRICT`;

        const columns = yield* sql<{
          name: string;
        }>`PRAGMA table_info(appview_checkpoint)`;

        if (!Arr.some(columns, ({ name }) => name === "commit_cid"))
          yield* sql`ALTER TABLE appview_checkpoint ADD COLUMN commit_cid TEXT`;

        yield* sql`INSERT INTO appview_checkpoint (id, relay_origin)
          VALUES (1, ${origin}) ON CONFLICT (id) DO NOTHING`;

        const [saved] = yield* sql<{ relay_origin: string }>`
          SELECT relay_origin FROM appview_checkpoint WHERE id = 1
        `;

        if (saved?.relay_origin !== origin)
          return yield* new StoreError({
            cause: new Error(
              "The index database belongs to a different Relay origin.",
            ),
          });

        yield* sql`CREATE TABLE IF NOT EXISTS appview_post (
          uri TEXT PRIMARY KEY,
          cid TEXT NOT NULL,
          author TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        ) STRICT`;
        yield* sql`CREATE INDEX IF NOT EXISTS appview_post_timeline
          ON appview_post (created_at_ms DESC, uri ASC)`;

        const checkpoint = Effect.gen(function* () {
          const [row] = yield* sql<Checkpoint>`
            SELECT seq, commit_cid AS commitCid FROM appview_checkpoint WHERE id = 1
          `;

          if (row === undefined)
            return yield* new StoreError({
              cause: new Error("The Relay checkpoint is missing."),
            });

          return row;
        }).pipe(Effect.mapError(toStoreError));

        const apply = Effect.fn("AppViewStore.apply")(function* (
          expected: number,
          next: Checkpoint,
          posts: ReadonlyArray<TimelinePost>,
          deleted: ReadonlyArray<string> = [],
        ) {
          const atCheckpoint = sql`EXISTS (SELECT 1 FROM appview_checkpoint
            WHERE id = 1 AND seq = ${expected} AND seq < ${next.seq})`;

          const writePosts = Arr.map(
            posts,
            (post) =>
              sql`INSERT INTO appview_post (uri, cid, author, text, created_at, created_at_ms)
                SELECT ${post.uri}, ${post.cid}, ${post.author}, ${post.text}, ${post.createdAt}, ${Date.parse(post.createdAt)}
                WHERE ${atCheckpoint}
                ON CONFLICT (uri) DO UPDATE SET
                  cid = excluded.cid,
                  author = excluded.author,
                  text = excluded.text,
                  created_at = excluded.created_at,
                  created_at_ms = excluded.created_at_ms`,
          );

          const updated = yield* atomic(sql, [
            ...Arr.map(
              deleted,
              (uri) =>
                sql`DELETE FROM appview_post WHERE uri = ${uri} AND ${atCheckpoint}`,
            ),
            ...writePosts,
            sql`UPDATE appview_checkpoint SET seq = ${next.seq}, commit_cid = ${next.commitCid}
                WHERE id = 1 AND seq = ${expected} AND seq < ${next.seq} RETURNING seq`,
          ]);

          if (updated.at(-1)?.length === 0)
            return yield* new StoreError({
              cause: new Error("The Relay checkpoint changed during indexing."),
            });
        }, Effect.mapError(toStoreError));

        const timeline = Effect.fn("AppViewStore.timeline")(function* (
          limit: number,
          cursor?: string,
        ) {
          const after = yield* cursor === undefined
            ? Effect.undefined
            : decodeCursor(cursor).pipe(
                Effect.mapError(() => new InvalidCursor()),
              );

          const bound =
            after === undefined
              ? sql``
              : sql`WHERE created_at_ms < ${after[0]}
                OR (created_at_ms = ${after[0]} AND (
                  fraction < ${after[1]} OR (fraction = ${after[1]} AND uri > ${after[2]})
                ))`;

          const rows = yield* sql<
            TimelinePost & {
              readonly created_at_ms: number;
              readonly fraction: string;
            }
          >`
            WITH ranked AS (
              SELECT *, CASE WHEN substr(created_at, 20, 1) = '.' THEN
                rtrim(substr(created_at, 21, length(created_at) - 20 -
                  CASE WHEN substr(created_at, -1) = 'Z' THEN 1 ELSE 6 END), '0')
              ELSE '' END AS fraction FROM appview_post
            )
            SELECT uri, cid, author, text, created_at AS createdAt, created_at_ms, fraction
            FROM ranked ${bound}
            ORDER BY created_at_ms DESC, fraction DESC, uri ASC LIMIT ${limit + 1}
          `.pipe(Effect.mapError(toStoreError));

          const posts = Arr.map(
            Arr.take(rows, limit),
            ({ uri, cid, author, text, createdAt }) => ({
              uri,
              cid,
              author,
              text,
              createdAt,
            }),
          );

          const last = rows[limit - 1];

          if (last === undefined || rows.length <= limit) return { posts };

          const next = yield* encodeCursor([
            last.created_at_ms,
            last.fraction,
            last.uri,
          ]).pipe(Effect.mapError(toStoreError));

          return { posts, cursor: next };
        });

        return AppViewStore.of({ checkpoint, apply, timeline });
      }),
    );
}
