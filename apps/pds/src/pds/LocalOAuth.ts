import { OAuthError } from "@atproto/oauth-provider/errors";
import { oauthMiddleware } from "@atproto/oauth-provider/middleware";
import {
  AccessTokenMode,
  JoseKey,
  OAuthProvider,
} from "@atproto/oauth-provider/provider";
import { atprotoLoopbackClientMetadata } from "@atproto/oauth-types";
import {
  AccountChallenge,
  AccountVerifier,
  AccountVerifierUnavailable,
  XrpcGroup,
  XrpcServer,
  type AccountRequest,
  type Identity,
} from "effect-atproto";
import { resolveHandle } from "@repo/domain/Identity";
import { CreatePostScope, PostWriteScope } from "@repo/domain/Post";
import {
  Array as Arr,
  Data,
  Effect,
  Layer,
  Redacted,
  String as Text,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { createServer } from "node:http";
import { localOAuthStore } from "./OAuthStore.js";
import { persistentOAuth } from "./PersistentOAuth.js";

const IdentityApi = XrpcGroup.make("local-identity", resolveHandle);

interface OAuthConfig {
  readonly identity: {
    readonly did: `did:web:${string}`;
    readonly origin: string;
  };
  readonly issuerPort: number;
  readonly issuer: string;
  readonly hostname: string;
  readonly sharedOrigin: boolean;
  readonly persistOAuth: boolean;
  readonly clientOrigin: string;
  readonly handle: Identity.Handle;
  readonly password: Redacted.Redacted;
  readonly signingKey: string;
}

class LocalOAuthError extends Data.TaggedError("LocalOAuthError")<{
  readonly cause: unknown;
}> {}

/**
 * Derive the identity for a loopback PDS that hosts exactly one test account.
 */
export const localIdentity = (port: number) => ({
  did: `did:web:localhost%3A${port}` as const,
  origin: `http://localhost:${port}`,
});

/**
 * Start the issuer in the PDS scope and supply identity routes and a verifier.
 */
export const localOAuth = Effect.fn("Pds.localOAuth")(function* (
  config: OAuthConfig,
) {
  const { did, origin } = config.identity;
  const { issuer } = config;
  const allowHttp = new URL(issuer).protocol === "http:";
  const clientMetadataUrl = `${config.clientOrigin}/oauth-client-metadata.json`;

  const account = {
    did,
    pds: did,
    handle: config.handle,
    deactivated: false,
  };

  const passwordHash = yield* Effect.tryPromise({
    try: () => Bun.password.hash(Redacted.value(config.password)),
    catch: (cause) => new LocalOAuthError({ cause }),
  });

  const { key, store } = config.persistOAuth
    ? yield* persistentOAuth(account, passwordHash)
    : {
        key: yield* Effect.promise(() =>
          JoseKey.generate(["ES256"], "local-oauth"),
        ),
        store: localOAuthStore(account, passwordHash),
      };

  const requireAllowedEndpoint = (input: string | URL) => {
    const target = new URL(input);

    if (
      target.origin !== origin &&
      target.origin !== issuer &&
      (allowHttp || target.href !== clientMetadataUrl)
    )
      throw new Error(
        "The issuer can fetch only its own endpoints and the configured client metadata.",
      );
  };

  const safeFetch: typeof fetch = Object.assign(
    (input: string | Request | URL, init?: RequestInit) => {
      requireAllowedEndpoint(input instanceof Request ? input.url : input);

      return fetch(input, { ...init, redirect: "error" });
    },
    {
      preconnect: ((url, options) => {
        requireAllowedEndpoint(url);
        fetch.preconnect(url, options);
      }) satisfies typeof fetch.preconnect,
    },
  );

  const provider = new OAuthProvider({
    issuer,
    keyset: [key],
    store,
    allowHttp,
    safeFetch,
    accessTokenMode: AccessTokenMode.stateful,
    metadata: { protected_resources: [origin] },
    cookie: { age: null },
    loopbackMetadata: (id) => {
      if (!allowHttp)
        throw new OAuthError(
          "invalid_client",
          "Expected the hosted demo client.",
          400,
        );

      const metadata = atprotoLoopbackClientMetadata(id);

      if (
        metadata.redirect_uris.length !== 1 ||
        metadata.redirect_uris[0] !== config.clientOrigin + "/" ||
        (metadata.scope !== "atproto " + PostWriteScope &&
          metadata.scope !== "atproto " + CreatePostScope)
      )
        throw new OAuthError(
          "invalid_client",
          "Expected the local demo client.",
          400,
        );

      return metadata;
    },
  });

  const middleware = oauthMiddleware(provider);
  const cookiePrefix = "pds-" + new URL(issuer).port + "-";
  const deviceCookie = /^(dev-id|ses-id)=/;

  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, LocalOAuthError>(
      (resume) => {
        const listener = createServer((req, res) => {
          // Browsers share cookies across localhost ports. Give each issuer
          // its own device cookies while keeping the provider's internal names.
          const cookies = req.headers.cookie;

          if (!allowHttp) return middleware(req, res);

          if (cookies) {
            req.headers.cookie = Arr.join(
              Arr.flatMap(Text.split(cookies, ";"), (raw) => {
                const cookie = Text.trim(raw);

                if (Text.startsWith(cookie, cookiePrefix))
                  return [Text.slice(cookie, cookiePrefix.length)];

                return deviceCookie.test(cookie) ? [] : [cookie];
              }),
              "; ",
            );
          }

          const setHeader = res.setHeader.bind(res);

          res.setHeader = (name, value) => {
            if (Text.toLowerCase(name) !== "set-cookie")
              return setHeader(name, value);

            const cookies = Arr.isArray(value) ? value : [String(value)];

            return setHeader(
              name,
              Arr.map(cookies, (value) => {
                const cookie = String(value);

                return deviceCookie.test(cookie)
                  ? cookiePrefix + cookie
                  : cookie;
              }),
            );
          };

          return middleware(req, res);
        });

        const onError = (cause: Error) =>
          resume(Effect.fail(new LocalOAuthError({ cause })));

        listener.once("error", onError);
        listener.listen(
          config.issuerPort,
          config.sharedOrigin ? config.hostname : "127.0.0.1",
          () => {
            listener.removeListener("error", onError);
            resume(Effect.succeed(listener));
          },
        );
      },
    ),
    (listener) =>
      Effect.callback<void>((resume) => {
        listener.close(() => resume(Effect.void));
        listener.closeAllConnections();
      }),
  );

  yield* Effect.logInfo("Local OAuth issuer started").pipe(
    Effect.annotateLogs({
      issuer,
      port: server.address(),
      handle: config.handle,
    }),
  );

  const handlers = XrpcServer.handlers(IdentityApi, (builder) =>
    builder.handle(
      resolveHandle,
      ({ params }) =>
        Text.toLowerCase(params.handle) === config.handle
          ? Effect.succeed({ did })
          : Effect.fail(XrpcServer.error("HandleNotFound")),
      { errorStatus: { HandleNotFound: 400 } },
    ),
  );

  const routes = Layer.mergeAll(
    XrpcServer.layer(IdentityApi).pipe(Layer.provide(handlers)),
    HttpRouter.add(
      "GET",
      "/.well-known/atproto-did",
      HttpServerResponse.text(did),
    ),
    HttpRouter.add(
      "GET",
      "/.well-known/did.json",
      HttpServerResponse.jsonUnsafe({
        "@context": [
          "https://www.w3.org/ns/did/v1",
          "https://w3id.org/security/multikey/v1",
        ],
        id: did,
        alsoKnownAs: ["at://" + config.handle],
        verificationMethod: [
          {
            id: did + "#atproto",
            type: "Multikey",
            controller: did,
            publicKeyMultibase: Text.slice(
              config.signingKey,
              "did:key:".length,
            ),
          },
        ],
        service: [
          {
            id: "#atproto_pds",
            type: "AtprotoPersonalDataServer",
            serviceEndpoint: origin,
          },
        ],
      }),
    ),
    HttpRouter.add(
      "GET",
      "/.well-known/oauth-protected-resource",
      HttpServerResponse.jsonUnsafe({
        resource: origin,
        authorization_servers: [issuer],
        scopes_supported: ["atproto", CreatePostScope, PostWriteScope],
        bearer_methods_supported: ["header"],
      }),
    ),
  );

  const verifier = Layer.succeed(AccountVerifier, {
    verify: Effect.fn("Pds.verifyOAuth")(function* ({
      method,
      target,
      headers,
    }: AccountRequest) {
      const nonce = provider.nextDpopNonce();

      if (!nonce) return yield* new AccountVerifierUnavailable({});

      const authorization = headers["authorization"];

      if (!authorization)
        return yield* new AccountChallenge({
          reason: "MissingCredentials",
          nonce,
        });

      if (!Text.startsWith(authorization, "DPoP "))
        return yield* new AccountChallenge({ reason: "InvalidToken", nonce });

      const token = yield* Effect.tryPromise({
        try: () => {
          const url = new URL(target, origin);

          if (url.origin !== origin)
            throw new Error("Request target differs from the configured PDS.");

          return provider.authenticateRequest(
            method,
            url,
            { ...headers },
            {
              audience: [did],
              scope: ["atproto"],
            },
          );
        },
        catch: (cause) =>
          cause instanceof OAuthError
            ? new AccountChallenge({
                reason:
                  cause.error === "use_dpop_nonce"
                    ? "NonceRequired"
                    : "InvalidToken",
                nonce,
              })
            : new AccountVerifierUnavailable({ nonce, cause }),
      });

      if (token.sub !== did)
        return yield* new AccountChallenge({ reason: "InvalidToken", nonce });

      const scopes = token.scope
        ? Text.split(token.scope, " ")
        : Arr.empty<string>();

      return { account: { did, scopes }, nonce };
    }),
  });

  return { routes, verifier };
});
