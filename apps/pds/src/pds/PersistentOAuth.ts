import { atomic } from "@repo/storage/Database";
import { OAuthError } from "@atproto/oauth-provider/errors";
import { JoseKey } from "@atproto/oauth-provider/provider";
import type { Account } from "@atproto/oauth-provider/store";
import { Clock, Data, Effect, Predicate, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { deserialize, serialize } from "node:v8";
import { emptyOAuthState, localOAuthStore } from "./OAuthStore.js";

type Store = ReturnType<typeof localOAuthStore>;

type State = ReturnType<typeof emptyOAuthState>;

const State = Schema.declare(
  (value: unknown): value is State =>
    Predicate.isObject(value) &&
    "clients" in value &&
    value["clients"] instanceof Map &&
    "devices" in value &&
    value["devices"] instanceof Map &&
    "signedIn" in value &&
    value["signedIn"] instanceof Map &&
    "requests" in value &&
    value["requests"] instanceof Map &&
    "tokens" in value &&
    value["tokens"] instanceof Map,
);

const decodeState = Schema.decodeUnknownEffect(State);

class OAuthStorageError extends Data.TaggedError("OAuthStorageError")<{
  readonly cause: unknown;
}> {}

/** @internal */
export const persistentOAuth = Effect.fnUntraced(function* (
  account: Account,
  passwordHash: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const run = Effect.runPromiseWith(yield* Effect.context());

  yield* sql`CREATE TABLE IF NOT EXISTS pds_oauth_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    jwk TEXT NOT NULL,
    session BLOB NOT NULL
  ) STRICT`;
  yield* sql`CREATE TABLE IF NOT EXISTS pds_oauth_replay (
    namespace TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires INTEGER NOT NULL,
    PRIMARY KEY (namespace, nonce)
  ) STRICT`;

  const readKey = sql<{
    jwk: string;
  }>`SELECT jwk FROM pds_oauth_state WHERE id = 1`;

  const key = yield* Effect.gen(function* () {
    const [saved] = yield* readKey;

    if (saved) return yield* Effect.promise(() => JoseKey.fromJWK(saved.jwk));

    const generated = yield* Effect.promise(() =>
      JoseKey.generate(["ES256"], "pds-oauth"),
    );

    const jwk = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(generated.jwk);

    const [installed] = yield* sql<{ jwk: string }>`
      INSERT INTO pds_oauth_state (id, jwk, session)
      VALUES (1, ${jwk}, ${serialize(emptyOAuthState())})
      ON CONFLICT (id) DO UPDATE SET jwk = pds_oauth_state.jwk RETURNING jwk
    `;

    if (!installed)
      return yield* new OAuthStorageError({
        cause: new Error("OAuth key is missing."),
      });

    return yield* Effect.promise(() => JoseKey.fromJWK(installed.jwk));
  });

  const state = Effect.gen(function* () {
    const [row] = yield* sql<{ session: Uint8Array | ArrayBuffer }>`
      SELECT session FROM pds_oauth_state WHERE id = 1
    `;

    if (!row)
      return yield* new OAuthStorageError({
        cause: new Error("OAuth state is missing."),
      });

    return new Uint8Array(row.session);
  });

  function operation<Args extends ReadonlyArray<unknown>, A>(
    select: (store: Store) => (...args: Args) => A,
    writes: boolean,
  ) {
    return (...args: Args) => {
      return run(
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 8; attempt++) {
            const previous = yield* state;
            const current = yield* decodeState(deserialize(previous));
            const store = localOAuthStore(account, passwordHash, current);

            const result = yield* Effect.tryPromise({
              try: () => Promise.resolve(select(store)(...args)),
              catch: (cause) =>
                cause instanceof OAuthError
                  ? cause
                  : new OAuthStorageError({ cause }),
            });

            if (!writes) return result;

            const updated =
              yield* sql`UPDATE pds_oauth_state SET session = ${serialize(current)}
            WHERE id = 1 AND session = ${previous} RETURNING id`;

            if (updated.length) return result;
          }

          return yield* new OAuthStorageError({
            cause: new Error("OAuth state kept changing."),
          });
        }),
      );
    };
  }

  const store = {
    ...localOAuthStore(account, passwordHash),
    unique: (namespace: string, nonce: string, duration: number) =>
      run(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;

          const [, inserted] = yield* atomic(sql, [
            sql`DELETE FROM pds_oauth_replay WHERE expires < ${now}`,
            sql`INSERT INTO pds_oauth_replay (namespace, nonce, expires)
              VALUES (${namespace}, ${nonce}, ${now + duration})
              ON CONFLICT DO NOTHING RETURNING expires`,
          ]);

          return inserted.length > 0;
        }),
      ),
    setAuthorizedClient: operation((store) => store.setAuthorizedClient, true),
    getAccount: operation((store) => store.getAccount, false),
    upsertDeviceAccount: operation((store) => store.upsertDeviceAccount, true),
    getDeviceAccount: operation((store) => store.getDeviceAccount, false),
    removeDeviceAccount: operation((store) => store.removeDeviceAccount, true),
    listDeviceAccounts: operation((store) => store.listDeviceAccounts, false),
    createDevice: operation((store) => store.createDevice, true),
    readDevice: operation((store) => store.readDevice, false),
    updateDevice: operation((store) => store.updateDevice, true),
    deleteDevice: operation((store) => store.deleteDevice, true),
    createRequest: operation((store) => store.createRequest, true),
    readRequest: operation((store) => store.readRequest, false),
    updateRequest: operation((store) => store.updateRequest, true),
    deleteRequest: operation((store) => store.deleteRequest, true),
    consumeRequestCode: operation((store) => store.consumeRequestCode, true),
    createToken: operation((store) => store.createToken, true),
    readToken: operation((store) => store.readToken, false),
    deleteToken: operation((store) => store.deleteToken, true),
    rotateToken: operation((store) => store.rotateToken, true),
    findTokenByRefreshToken: operation(
      (store) => store.findTokenByRefreshToken,
      false,
    ),
    findTokenByCode: operation((store) => store.findTokenByCode, false),
    listAccountTokens: operation((store) => store.listAccountTokens, false),
  };

  return { key, store };
});
