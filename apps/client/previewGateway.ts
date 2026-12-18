import {
  Array as Arr,
  Data,
  Effect,
  pipe,
  Predicate,
  Record as Rec,
  Schema,
  String as Text,
} from "effect";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import type { Plugin } from "vite";

const assetsPrefix = "/@atproto/oauth-provider/~assets/";
const apiPrefix = "/@atproto/oauth-provider/~api";
const authorizePath = "/oauth/authorize";
const redirectPath = authorizePath + "/redirect";
const site = "http://localhost";
const maxBodyBytes = 64 * 1024;

const pdsRoutes = new Map([
  ["/xrpc/com.atproto.identity.resolveHandle", "GET"],
  ["/.well-known/did.json", "GET"],
  ["/.well-known/oauth-protected-resource", "GET"],
  ["/xrpc/com.atproto.repo.createRecord", "POST"],
  ["/xrpc/com.atproto.repo.putRecord", "POST"],
  ["/xrpc/com.atproto.repo.deleteRecord", "POST"],
]);

const issuerRoutes = new Map([
  ["/.well-known/oauth-authorization-server", "GET"],
  ["/oauth/par", "POST"],
  ["/oauth/token", "POST"],
  ["/oauth/revoke", "POST"],
]);

const wireRoutes = new Map([
  ["appview", new Map([["/xrpc/com.example.appview.getTimeline", "GET"]])],
  ["pds-a", pdsRoutes],
  ["pds-b", pdsRoutes],
  ["issuer-a", issuerRoutes],
  ["issuer-b", issuerRoutes],
]);

const issuerApi = new Map([
  ["/sign-in", "POST"],
  ["/consent", "POST"],
  ["/reject", "POST"],
  ["/device-sessions", "GET"],
  ["/consent-terms", "POST"],
]);

const ConsentRedirect = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String }),
);

const requestHeaders = [
  "accept",
  "authorization",
  "content-type",
  "dpop",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "user-agent",
  "x-csrf-token",
];

const excludedHeaders = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "location",
  "set-cookie",
  "transfer-encoding",
]);

type Issuer = "issuer-a" | "issuer-b";

interface Route {
  readonly origin: string;
  readonly path: string;
  readonly issuer?: Issuer;
  readonly referrer?: URL | undefined;
}

const issuerFrom = (url: URL) => {
  const issuer = url.searchParams.get("preview_issuer");

  return issuer === "issuer-a" || issuer === "issuer-b" ? issuer : undefined;
};

function loopbackOrigin(value: string | undefined) {
  if (!value || !URL.canParse(value)) return undefined;

  const url = new URL(value);

  return (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
    url.protocol === "http:" &&
    url.href === url.origin + "/"
    ? url.origin
    : undefined;
}

function selectUiRoute(
  req: IncomingMessage,
  url: URL,
  origins: Readonly<Record<Issuer, string>>,
  callback: string,
): Route | undefined {
  const pathname = url.pathname;

  const referrer =
    req.headers.referer && URL.canParse(req.headers.referer)
      ? new URL(req.headers.referer)
      : undefined;

  const trustedReferrer =
    req.headers["sec-fetch-site"] === "same-origin" &&
    referrer?.pathname === authorizePath &&
    (referrer.protocol === "https:" ||
      loopbackOrigin(referrer.origin) !== undefined) &&
    (req.headers.origin === undefined || req.headers.origin === referrer.origin)
      ? referrer
      : undefined;

  if (Text.startsWith(pathname, assetsPrefix) && req.method === "GET")
    return { origin: origins["issuer-a"], path: pathname };

  const isApi = Text.startsWith(pathname, apiPrefix);

  if (isApi && !trustedReferrer) return undefined;

  const issuer = issuerFrom(isApi ? (trustedReferrer ?? url) : url);

  if (!issuer) return undefined;

  if (pathname === redirectPath) {
    if (
      !trustedReferrer ||
      issuerFrom(trustedReferrer) !== issuer ||
      url.searchParams.get("redirect_uri") !== callback
    )
      return undefined;
  }

  const method = isApi
    ? issuerApi.get(Text.slice(pathname, apiPrefix.length))
    : "GET";

  if (!method || req.method !== method) return undefined;

  url.searchParams.delete("preview_issuer");

  trustedReferrer?.searchParams.delete("preview_issuer");

  return {
    origin: origins[issuer],
    path: url.pathname + url.search,
    issuer,
    referrer: trustedReferrer,
  };
}

function selectWireRoute(
  url: URL,
  method: string | undefined,
  origins: Readonly<Record<string, string>>,
): Route | undefined {
  const [, , target = "", ...path] = Text.split(url.pathname, "/");
  const pathname = "/" + Arr.join(path, "/");
  const allowed = wireRoutes.get(target)?.get(pathname);

  if (!allowed || allowed !== method) return undefined;

  const origin = origins[target];

  return origin ? { origin, path: pathname + url.search } : undefined;
}

function authorizationLocation(value: string, route: Route, callback: string) {
  const target = new URL(value, route.origin);

  if (target.origin + target.pathname === callback)
    return target.pathname + target.hash;

  if (
    target.origin !== route.origin ||
    !route.issuer ||
    (target.pathname !== authorizePath && target.pathname !== redirectPath)
  )
    throw new Error("The issuer returned a redirect outside the preview.");

  target.searchParams.set("preview_issuer", route.issuer);

  return target.pathname + target.search + target.hash;
}

class RequestBodyTooLarge extends Data.TaggedError(
  "PreviewRequestBodyTooLarge",
) {}

function issuerCookies(value: string, issuer: Issuer) {
  const prefix = issuer + "-";

  return pipe(
    Text.split(value, ";"),
    Arr.map(Text.trim),
    Arr.flatMap((part) => {
      if (Text.startsWith(part, prefix))
        return [Text.slice(part, prefix.length)];

      return Text.startsWith(part, "csrf-token=") ? [part] : [];
    }),
    Arr.join("; "),
  );
}

async function readBody(req: IncomingMessage) {
  if (req.method !== "POST") return undefined;

  const chunks: Array<Buffer> = [];
  let size = 0;

  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk))
      throw new Error("Expected a raw request body.");
    size += chunk.length;

    if (size > maxBodyBytes) throw new RequestBodyTooLarge();
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function forward(
  req: IncomingMessage,
  res: ServerResponse,
  route: Route,
  callback: string,
) {
  const headers = new Headers();

  for (const name of requestHeaders) {
    const value = req.headers[name];

    if (Predicate.isString(value)) headers.set(name, value);
  }

  if (route.issuer) {
    const cookie = req.headers.cookie;

    if (cookie) headers.set("cookie", issuerCookies(cookie, route.issuer));
  }

  if (route.referrer) {
    const referrer = new URL(
      route.referrer.pathname + route.referrer.search,
      route.origin,
    );

    headers.set("referer", referrer.href);

    if (req.headers.origin) headers.set("origin", route.origin);
  }

  const body = await readBody(req);

  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    // The provider validates the browser's navigation mode. Node fetch replaces
    // Sec-Fetch-Mode with its own mode, so preserve it at the HTTP boundary.
    const upstream = request(
      route.origin + route.path,
      {
        method: req.method ?? "GET",
        headers: Rec.fromEntries(headers),
        signal: AbortSignal.timeout(10000),
      },
      resolve,
    );

    upstream.once("error", reject);
    upstream.end(body);
  });

  const status = response.statusCode ?? 502;
  const location = response.headers.location;
  const output = new Map<string, string | Array<string>>();

  if (location)
    output.set("location", authorizationLocation(location, route, callback));

  for (const [name, value] of Rec.toEntries(response.headers))
    if (!excludedHeaders.has(name) && value !== undefined)
      output.set(name, value);

  const cookies = response.headers["set-cookie"];

  if (route.issuer && cookies)
    output.set(
      "set-cookie",
      Arr.map(cookies, (cookie) =>
        Text.startsWith(cookie, "csrf-token=")
          ? cookie
          : route.issuer + "-" + cookie,
      ),
    );

  const payload = await buffer(response);

  if (
    route.referrer &&
    status === 200 &&
    (route.path === apiPrefix + "/consent" ||
      route.path === apiPrefix + "/reject")
  ) {
    const result = await Effect.runPromise(
      Schema.decodeEffect(ConsentRedirect)(payload.toString()),
    );

    const redirect = authorizationLocation(result.url, route, callback);
    const url = new URL(redirect, route.referrer.origin);

    const encoded = await Effect.runPromise(
      Schema.encodeEffect(ConsentRedirect)({ url: url.href }),
    );

    res.writeHead(status, Rec.fromEntries(output)).end(encoded);

    return;
  }

  res.writeHead(status, Rec.fromEntries(output)).end(payload);
}

/**
 * Proxy only the two demo issuers, two PDSes and AppView through Vite dev.
 */
export function previewGateway(env: Readonly<Record<string, string>>): Plugin {
  const origin = (name: string) => {
    const value = loopbackOrigin(env[name]);

    if (!value) throw new Error("Expected a loopback origin in " + name);

    return value;
  };

  const callback = origin("VITE_PREVIEW_CALLBACK") + "/";

  const issuers = {
    "issuer-a": origin("VITE_PREVIEW_ISSUER_A"),
    "issuer-b": origin("VITE_PREVIEW_ISSUER_B"),
  };

  const origins = {
    ...issuers,
    "pds-a": origin("VITE_PDS_A_ORIGIN"),
    "pds-b": origin("VITE_PDS_B_ORIGIN"),
    appview: origin("VITE_APPVIEW_ORIGIN"),
  };

  return {
    name: "atproto-local-preview",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", site);
        const pathname = url.pathname;
        const isWire = Text.startsWith(pathname, "/__preview/");

        const isIssuer =
          pathname === authorizePath ||
          pathname === redirectPath ||
          Text.startsWith(pathname, apiPrefix) ||
          Text.startsWith(pathname, assetsPrefix);

        if (!isWire && !isIssuer) return next();

        const route = isWire
          ? selectWireRoute(url, req.method, origins)
          : selectUiRoute(req, url, issuers, callback);

        if (!route) {
          res.writeHead(404).end();

          return;
        }

        void forward(req, res, route, callback).catch((error) => {
          if (res.headersSent) {
            res.destroy();

            return;
          }

          res
            .writeHead(error instanceof RequestBodyTooLarge ? 413 : 502, {
              "content-type": "text/plain",
              "cache-control": "no-store",
            })
            .end("The demo service could not complete the request.");
        });
      });
    },
  };
}
