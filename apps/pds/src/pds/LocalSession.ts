/**
 * Supplies a pre-provisioned account to the loopback-only PDS demo.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node crypto supplies the fixed-length constant-time comparison for local session tokens.
import { timingSafeEqual } from "node:crypto";
import {
  AccountChallenge,
  AccountVerifier,
  type AccountRequest,
} from "effect-atproto";
import { Effect, Layer, Redacted } from "effect";
import { PostWriteScope } from "./Contract.js";

const encode = new TextEncoder();
const nonce = "local-pds-session";

/** Verify the configured test token and grant text-post writes for one DID. */
export const localSession = (did: string, token: Redacted.Redacted) => {
  const expected = encode.encode(`Bearer ${Redacted.value(token)}`);

  const verify = Effect.fnUntraced(function* ({ headers }: AccountRequest) {
    const authorization = headers["authorization"];

    if (authorization === undefined)
      return yield* new AccountChallenge({
        reason: "MissingCredentials",
        nonce,
      });
    const supplied = encode.encode(authorization);

    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(expected, supplied)
    )
      return yield* new AccountChallenge({ reason: "InvalidToken", nonce });

    return { account: { did, scopes: [PostWriteScope] }, nonce };
  });

  return Layer.succeed(AccountVerifier, { verify });
};
