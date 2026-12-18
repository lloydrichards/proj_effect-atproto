/**
 * Stores per-PDS checkpoints and the Relay's independently sequenced event log.
 */
import { atomic } from "@repo/storage/Database";
import { LexCbor } from "effect-atproto";
import { Commit } from "@repo/domain/RepoStream";
import {
  Array as Arr,
  Context,
  Data,
  Effect,
  Layer,
  Schema,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import type { RelaySource } from "./Verify.js";

class StoreError extends Data.TaggedError("RelayStoreError")<{
  readonly cause: unknown;
}> {}

class FutureCursor extends Data.TaggedError("RelayFutureCursor") {}

interface Checkpoint {
  readonly cursor: number;
  readonly snapshot: Uint8Array | null;
  readonly body: Uint8Array | null;
}

interface AcceptedEvent {
  readonly cursor: number;
  readonly snapshot: Uint8Array;
  readonly body: Uint8Array;
  readonly upstreamBody?: Uint8Array | undefined;
}

const snapshotChunkSize = 1024 * 1024;

const decodeCommit = Schema.decodeEffect(LexCbor.from(Commit));
const toStoreError = (cause: unknown) => new StoreError({ cause });

/** Read or advance an upstream checkpoint and replay committed Relay events. */
export class RelayStore extends Context.Service<
  RelayStore,
  {
    readonly checkpoint: (
      origin: string,
    ) => Effect.Effect<Checkpoint, StoreError>;
    readonly append: (
      origin: string,
      expected: number,
      event: AcceptedEvent,
    ) => Effect.Effect<void, StoreError>;
    readonly events: (
      cursor: number | undefined,
    ) => Stream.Stream<Commit, FutureCursor | StoreError>;
  }
>()("@repo/relay/Store") {
  /** Open the Relay state for fixed origin, account, and key bindings. */
  static readonly layer = (sources: ReadonlyArray<RelaySource>) =>
    Layer.effect(
      RelayStore,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE IF NOT EXISTS relay_source (
          origin TEXT PRIMARY KEY,
          did TEXT NOT NULL UNIQUE,
          signing_key TEXT NOT NULL,
          cursor INTEGER NOT NULL DEFAULT 0,
          snapshot BLOB
        ) STRICT`;
        yield* sql`CREATE TABLE IF NOT EXISTS relay_event (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          origin TEXT NOT NULL,
          upstream_seq INTEGER NOT NULL,
          body BLOB NOT NULL,
          upstream_body BLOB,
          UNIQUE (origin, upstream_seq)
        ) STRICT`;

        yield* sql`CREATE TABLE IF NOT EXISTS relay_source_snapshot (
          origin TEXT NOT NULL,
          part INTEGER NOT NULL,
          body BLOB NOT NULL,
          PRIMARY KEY (origin, part)
        ) STRICT`;

        yield* sql`CREATE TABLE IF NOT EXISTS relay_event_chunk (
          origin TEXT NOT NULL,
          upstream_seq INTEGER NOT NULL,
          upstream INTEGER NOT NULL,
          part INTEGER NOT NULL,
          body BLOB NOT NULL,
          PRIMARY KEY (origin, upstream_seq, upstream, part)
        ) STRICT`;

        const columns = yield* sql<{
          name: string;
        }>`PRAGMA table_info(relay_event)`;

        if (!Arr.some(columns, ({ name }) => name === "upstream_body"))
          yield* sql`ALTER TABLE relay_event ADD COLUMN upstream_body BLOB`;

        const requested = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(
          Arr.map(sources, (source) => ({
            ...source,
            signingKey: source.signingKey ?? "",
          })),
        );

        const [, configured] = yield* atomic(sql, [
          sql`WITH requested AS (
            SELECT value ->> 'origin' AS origin,
              value ->> 'did' AS did, value ->> 'signingKey' AS signing_key
            FROM json_each(${requested})
          )
          INSERT INTO relay_source (origin, did, signing_key)
          SELECT origin, did, signing_key FROM requested
          WHERE NOT EXISTS (
            SELECT 1 FROM relay_source AS saved
            WHERE NOT EXISTS (
              SELECT 1 FROM requested AS candidate
              WHERE candidate.origin = saved.origin AND candidate.did = saved.did
                AND candidate.signing_key = saved.signing_key
            )
          )
          ON CONFLICT (origin) DO NOTHING`,
          sql<{ origin: string; did: string; signingKey: string }>`
            SELECT origin, did, signing_key AS signingKey FROM relay_source
          `,
        ]);

        if (
          !Arr.every(configured, (saved) =>
            Arr.some(
              sources,
              (source) =>
                saved.origin === source.origin &&
                saved.did === source.did &&
                saved.signingKey === (source.signingKey ?? ""),
            ),
          )
        )
          return yield* new StoreError({
            cause: new Error(
              "The database belongs to a different set of upstreams.",
            ),
          });

        const readEvent = Effect.fnUntraced(function* (
          origin: string,
          cursor: number,
          upstream: boolean,
        ) {
          const chunks: Array<Uint8Array> = [];

          for (let part = 0; ; part++) {
            const [row] = yield* sql<{ body: Uint8Array | ArrayBuffer | null }>`
              SELECT COALESCE(chunk.body, substr(
                CASE WHEN ${upstream ? 1 : 0} = 1 THEN event.upstream_body ELSE event.body END,
                ${part * snapshotChunkSize + 1}, ${snapshotChunkSize}
              )) AS body
              FROM relay_event AS event
              LEFT JOIN relay_event_chunk AS chunk
                ON chunk.origin = event.origin AND chunk.upstream_seq = event.upstream_seq
                AND chunk.upstream = ${upstream ? 1 : 0} AND chunk.part = ${part}
              WHERE event.origin = ${origin} AND event.upstream_seq = ${cursor}
            `;

            if (!row?.body?.byteLength) break;

            chunks.push(
              row.body instanceof ArrayBuffer
                ? new Uint8Array(row.body)
                : row.body,
            );
          }

          return chunks.length ? Buffer.concat(chunks) : null;
        });

        const checkpoint = Effect.fn("RelayStore.checkpoint")(function* (
          origin: string,
        ) {
          for (let attempt = 0; attempt < 8; attempt++) {
            const [row] = yield* sql<{ cursor: number }>`
                SELECT cursor FROM relay_source WHERE origin = ${origin}
              `;

            if (!row)
              return yield* new StoreError({
                cause: new Error("The upstream is not configured."),
              });

            const chunks: Array<Uint8Array> = [];

            for (let part = 0; ; part++) {
              const [chunk] = yield* sql<{
                body: Uint8Array | ArrayBuffer | null;
              }>`
                  SELECT COALESCE(chunk.body, substr(source.snapshot, ${part * snapshotChunkSize + 1}, ${snapshotChunkSize})) AS body
                  FROM relay_source AS source
                  LEFT JOIN relay_source_snapshot AS chunk ON chunk.origin = source.origin AND chunk.part = ${part}
                  WHERE source.origin = ${origin} AND source.cursor = ${row.cursor}
                `;

              if (!chunk?.body?.byteLength) break;

              chunks.push(
                chunk.body instanceof ArrayBuffer
                  ? new Uint8Array(chunk.body)
                  : chunk.body,
              );
            }

            const [unchanged] = yield* sql`SELECT 1 FROM relay_source
                WHERE origin = ${origin} AND cursor = ${row.cursor}`;

            if (!unchanged) continue;

            const upstream = yield* readEvent(origin, row.cursor, true);

            const body =
              upstream ?? (yield* readEvent(origin, row.cursor, false));

            return {
              cursor: row.cursor,
              snapshot: chunks.length ? Buffer.concat(chunks) : null,
              body,
            };
          }

          return yield* new StoreError({
            cause: new Error("The upstream checkpoint kept changing."),
          });
        }, Effect.mapError(toStoreError));

        const append = Effect.fn("RelayStore.append")(function* (
          origin: string,
          expected: number,
          event: AcceptedEvent,
        ) {
          const guard = sql`EXISTS (SELECT 1 FROM relay_source WHERE origin = ${origin} AND cursor = ${expected})`;
          const chunks = [];

          for (
            let offset = 0;
            offset < event.snapshot.byteLength;
            offset += snapshotChunkSize
          ) {
            const chunk = event.snapshot.subarray(
              offset,
              offset + snapshotChunkSize,
            );

            chunks.push(sql`INSERT INTO relay_source_snapshot (origin, part, body)
                SELECT ${origin}, ${offset / snapshotChunkSize}, ${chunk} WHERE ${guard}`);
          }

          const payload = (body: Uint8Array, upstream: number) => {
            const statements = [];

            for (
              let offset = 0;
              offset < body.byteLength;
              offset += snapshotChunkSize
            ) {
              const chunk = body.subarray(offset, offset + snapshotChunkSize);

              statements.push(sql`INSERT INTO relay_event_chunk (origin, upstream_seq, upstream, part, body)
                  SELECT ${origin}, ${event.cursor}, ${upstream}, ${offset / snapshotChunkSize}, ${chunk} WHERE ${guard}`);
            }

            return statements;
          };

          const updated = yield* atomic(sql, [
            sql`DELETE FROM relay_source_snapshot WHERE origin = ${origin} AND ${guard}`,
            ...chunks,
            sql`INSERT INTO relay_event (origin, upstream_seq, body)
                SELECT ${origin}, ${event.cursor}, X'' WHERE ${guard}`,
            ...payload(event.body, 0),
            ...(event.upstreamBody ? payload(event.upstreamBody, 1) : []),
            sql`UPDATE relay_source SET cursor = ${event.cursor}, snapshot = NULL
                WHERE origin = ${origin} AND cursor = ${expected} RETURNING cursor`,
          ]);

          if (updated.at(-1)?.length === 0)
            return yield* new StoreError({
              cause: new Error(
                "The upstream checkpoint changed during verification.",
              ),
            });
        }, Effect.mapError(toStoreError));

        const next = Effect.fn("RelayStore.next")(function* (after: number) {
          while (true) {
            const [row] = yield* sql<{
              seq: number;
              origin: string;
              cursor: number;
            }>`
              SELECT seq, origin, upstream_seq AS cursor FROM relay_event WHERE seq > ${after} ORDER BY seq LIMIT 1
            `;

            if (row !== undefined) {
              const body = yield* readEvent(row.origin, row.cursor, false);

              if (!body)
                return yield* new StoreError({
                  cause: new Error("A Relay event has no payload."),
                });

              const event = yield* decodeCommit(body);

              return { ...event, seq: row.seq };
            }

            yield* Effect.sleep("100 millis");
          }
        }, Effect.mapError(toStoreError));

        const events = (cursor: number | undefined) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const [row] = yield* sql<{
                seq: number;
              }>`SELECT COALESCE(MAX(seq), 0) AS seq FROM relay_event`.pipe(
                Effect.mapError(toStoreError),
              );

              const tip = row?.seq ?? 0;

              if (cursor !== undefined && cursor > tip)
                return yield* new FutureCursor();

              const after =
                cursor === undefined ? tip : Math.max(0, cursor - 1);

              return Stream.unfold(after, (seq) =>
                next(seq).pipe(
                  Effect.map((event) => [event, event.seq] as const),
                ),
              );
            }),
          );

        return RelayStore.of({ checkpoint, append, events });
      }),
    );
}
