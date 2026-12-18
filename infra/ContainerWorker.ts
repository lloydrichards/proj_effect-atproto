import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { String as Text } from "effect";
import { databaseRequest } from "./D1Gateway.js";

interface Env {
  readonly App: DurableObjectNamespace<App>;
  readonly CF_VERSION_METADATA: WorkerVersionMetadata;
  readonly DB: D1Database;
  readonly ATPROTO_D1_URL: string;
  readonly APP: "pds" | "relay" | "appview";
  readonly CLIENT_PORT?: string;
  readonly CLIENT_ORIGIN?: string;
  readonly PDS_INSTANCE?: string;
  readonly PDS_HANDLE?: string;
  readonly PDS_PASSWORD?: string;
  readonly PDS_SIGNING_KEY?: string;
  readonly PDS_OAUTH_PORT?: string;
  readonly PDS_OAUTH_PERSIST?: string;
  readonly PDS_PUBLIC_ORIGIN?: string;
  readonly RELAY_ORIGIN?: string;
  readonly RELAY_SOURCES?: string;
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: { App: typeof App; D1Gateway: typeof D1Gateway };
      durableNamespaces: "App";
    }
  }
}

export class D1Gateway extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return databaseRequest(request, this.env.DB);
  }
}

const appPort = 8080;
const issuerPort = 8081;
const inactivityMs = 5 * 60 * 1000;

export class App extends DurableObject<Env> {
  private starting: Promise<void> | undefined;

  override async fetch(request: Request): Promise<Response> {
    await this.ready();

    const incoming = new URL(request.url);
    const path = incoming.pathname;

    const issuer =
      this.env.APP === "pds" &&
      (Text.startsWith(path, "/oauth/") ||
        Text.startsWith(path, "/@atproto/oauth-provider/") ||
        path === "/.well-known/oauth-authorization-server" ||
        path === "/.well-known/change-password" ||
        path === "/account" ||
        Text.startsWith(path, "/account/"));

    const forwarded = new Request(
      `http://container${path}${incoming.search}`,
      request,
    );

    forwarded.headers.delete("host");

    return this.container()
      .getTcpPort(issuer ? issuerPort : appPort)
      .fetch(forwarded);
  }

  private container() {
    const container = this.ctx.container;

    if (!container)
      throw new Error("The Bun container binding is unavailable.");

    return container;
  }

  private ready() {
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });

    return this.starting;
  }

  private async start() {
    const container = this.container();
    const version = this.env.CF_VERSION_METADATA.id;

    if (
      container.running &&
      (await this.ctx.storage.get<string>("container-version")) !== version
    )
      await container.destroy();

    if (!container.running) {
      const image = container.images["BunApp"];

      if (!image) throw new Error("The Bun container image is unavailable.");

      const {
        App: _app,
        CF_VERSION_METADATA: _version,
        DB: _db,
        ...env
      } = this.env;

      await container.interceptOutboundHttp(
        "atproto-db.internal",
        this.ctx.exports.D1Gateway,
      );
      container.start({ image, instance: "lite", enableInternet: true, env });
      await this.ctx.storage.put("container-version", version);
    }

    await container.setInactivityTimeout(inactivityMs);

    const port = container.getTcpPort(appPort);

    for (let attempt = 0; attempt < 80; attempt++) {
      const response = await port
        .fetch("http://container/health", {
          signal: AbortSignal.timeout(1000),
        })
        .catch(() => undefined);

      await response?.body?.cancel();

      if (response?.ok) return;
      await scheduler.wait(250);
    }

    throw new Error("The app did not become ready.");
  }
}

export default {
  fetch(request, env) {
    return env.App.getByName("app").fetch(request);
  },
  async scheduled(_event, env) {
    const response = await env.App.getByName("app").fetch(
      "http://container/health",
    );

    await response.body?.cancel();

    if (!response.ok)
      throw new Error(`Container health returned ${response.status}.`);
  },
} satisfies ExportedHandler<Env>;
