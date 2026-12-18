import {
  InvalidCredentialsError,
  InvalidGrantError,
  InvalidRequestError,
} from "@atproto/oauth-provider/errors";
import type {
  Account,
  AuthorizedClientData,
  ClientId,
  DeviceData,
  DeviceId,
  RequestData,
  RequestId,
  RefreshToken,
  TokenId,
  TokenInfo,
} from "@atproto/oauth-provider/store";
import type { OAuthStore } from "@atproto/oauth-provider/provider";
import { Array as Arr, DateTime, Predicate } from "effect";

const unavailable = (): never => {
  throw new InvalidRequestError(
    "This issuer only supports pre-provisioned accounts.",
  );
};

/** @internal */
export const emptyOAuthState = () => ({
  clients: new Map<ClientId, AuthorizedClientData>(),
  devices: new Map<DeviceId, DeviceData>(),
  signedIn: new Map<DeviceId, { createdAt: Date; updatedAt: Date }>(),
  requests: new Map<RequestId, RequestData>(),
  tokens: new Map<
    TokenId,
    TokenInfo & { pastRefreshTokens: ReadonlySet<RefreshToken> }
  >(),
});

/**
 * Hold the issuer state for one pre-provisioned account.
 */
export function localOAuthStore(
  account: Account,
  passwordHash: string,
  { clients, devices, signedIn, requests, tokens } = emptyOAuthState(),
) {
  const getDeviceAccount = (deviceId: DeviceId) => {
    const deviceData = devices.get(deviceId);
    const signedInAt = signedIn.get(deviceId);

    return deviceData && signedInAt
      ? {
          ...signedInAt,
          deviceId,
          deviceData,
          account,
          authorizedClients: new Map(clients),
        }
      : null;
  };

  return {
    createAccount: unavailable,
    authenticateAccount({ identifier, password }) {
      if (identifier !== account.handle && identifier !== account.did)
        throw new InvalidCredentialsError(null);

      return Bun.password.verify(password, passwordHash).then((valid) => {
        if (!valid) throw new InvalidCredentialsError(account.did);

        return account;
      });
    },
    setAuthorizedClient(this: void, did, client, data) {
      if (did !== account.did) return unavailable();
      clients.set(client, data);
    },
    getAccount(this: void, identifier) {
      return identifier === account.did || identifier === account.handle
        ? { account, authorizedClients: new Map(clients) }
        : null;
    },
    upsertDeviceAccount(this: void, deviceId, did) {
      if (did !== account.did || !devices.has(deviceId)) return unavailable();
      const now = DateTime.toDate(DateTime.nowUnsafe());

      signedIn.set(deviceId, {
        createdAt: signedIn.get(deviceId)?.createdAt ?? now,
        updatedAt: now,
      });
    },
    getDeviceAccount(this: void, deviceId, did) {
      return did === account.did ? getDeviceAccount(deviceId) : null;
    },
    removeDeviceAccount(this: void, deviceId, did) {
      if (did === account.did) signedIn.delete(deviceId);
    },
    listDeviceAccounts(this: void, filter) {
      if ("deviceId" in filter) {
        const entry = getDeviceAccount(filter.deviceId);

        return entry ? [entry] : [];
      }

      return filter.did === account.did
        ? Arr.filter(
            Arr.map(Arr.fromIterable(signedIn.keys()), getDeviceAccount),
            Predicate.isNotNull,
          )
        : [];
    },
    resetPasswordRequest: unavailable,
    resetPasswordConfirm: unavailable,
    updateEmailRequest: unavailable,
    updateEmailConfirm: unavailable,
    verifyEmailRequest: unavailable,
    verifyEmailConfirm: unavailable,
    enableEmailAuthFactor: unavailable,
    disableEmailAuthFactor: unavailable,
    verifyHandleAvailability: unavailable,
    updateHandle: unavailable,
    deactivateAccount: unavailable,
    reactivateAccount: unavailable,
    deleteAccountRequest: unavailable,
    deleteAccountConfirm: unavailable,

    createDevice(this: void, id, data) {
      devices.set(id, data);
    },
    readDevice(this: void, id) {
      return devices.get(id) ?? null;
    },
    updateDevice(this: void, id, update) {
      const device = devices.get(id);

      if (device) devices.set(id, { ...device, ...update });
    },
    deleteDevice(this: void, id) {
      devices.delete(id);
      signedIn.delete(id);
    },

    findLexicon: () => null,
    storeLexicon: unavailable,
    deleteLexicon: unavailable,

    createRequest(this: void, id, data) {
      const now = DateTime.toEpochMillis(DateTime.nowUnsafe());

      for (const [key, request] of requests) {
        if (request.expiresAt.getTime() <= now) requests.delete(key);
      }

      requests.set(id, data);
    },
    readRequest(this: void, id) {
      return requests.get(id) ?? null;
    },
    updateRequest(this: void, id, update) {
      const request = requests.get(id);

      if (!request)
        throw new InvalidGrantError(
          "Authorization request is no longer pending.",
        );
      requests.set(id, { ...request, ...update });
    },
    deleteRequest(this: void, id) {
      requests.delete(id);
    },
    consumeRequestCode(this: void, code) {
      for (const [requestId, data] of requests) {
        if (data.code !== code) continue;
        requests.delete(requestId);

        return { requestId, data };
      }

      return null;
    },

    createToken(this: void, id, data, refreshToken) {
      tokens.set(id, {
        id,
        data,
        account,
        currentRefreshToken: refreshToken ?? null,
        pastRefreshTokens: new Set(),
      });
    },
    readToken(this: void, id) {
      return tokens.get(id) ?? null;
    },
    deleteToken(this: void, id) {
      tokens.delete(id);
    },
    rotateToken(this: void, id, nextId, refreshToken, update) {
      const previous = tokens.get(id);

      if (!previous)
        throw new InvalidGrantError(
          "The token has already rotated or been revoked.",
        );
      const pastRefreshTokens = new Set(previous.pastRefreshTokens);

      if (previous.currentRefreshToken)
        pastRefreshTokens.add(previous.currentRefreshToken);
      tokens.delete(id);
      tokens.set(nextId, {
        id: nextId,
        account,
        data: { ...previous.data, ...update },
        currentRefreshToken: refreshToken,
        pastRefreshTokens,
      });
    },
    findTokenByRefreshToken(this: void, refreshToken) {
      for (const token of tokens.values()) {
        if (
          token.currentRefreshToken === refreshToken ||
          token.pastRefreshTokens.has(refreshToken)
        )
          return token;
      }

      return null;
    },
    findTokenByCode(this: void, code) {
      for (const token of tokens.values()) {
        if (token.data.code === code) return token;
      }

      return null;
    },
    listAccountTokens(this: void, did) {
      return did === account.did ? Arr.fromIterable(tokens.values()) : [];
    },
  } satisfies Omit<OAuthStore, "findClient" | "unique">;
}
