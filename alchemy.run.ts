import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Command from "alchemy/Command";
import * as Output from "alchemy/Output";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  Config,
  Effect,
  Layer,
  Redacted,
  Schema,
  String as Text,
} from "effect";
import type { App } from "./infra/ContainerWorker.ts";

type AppVariable = Alchemy.Input<string | Redacted.Redacted> | undefined;

const configuration = Effect.gen(function* () {
  const { dev } = yield* AlchemyContext;

  if (dev) {
    const base = yield* Config.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65520 })),
      "STACK_PORT",
    ).pipe(Config.withDefault(13000));

    return {
      local: true,
      clientOrigin: `http://127.0.0.1:${base}`,
      a: `http://localhost:${base + 1}`,
      b: `http://localhost:${base + 2}`,
      relay: `http://localhost:${base + 3}`,
      appview: `http://localhost:${base + 4}`,
      base,
    } as const;
  }

  const stage = yield* Alchemy.Stage;

  const zone = yield* Config.schema(
    Schema.String.check(Schema.isPattern(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)),
    "STACK_ZONE",
  );

  const host = `atproto-${stage}`;

  return {
    local: false,
    clientOrigin: `https://${host}.${zone}`,
    a: `https://${host}-a.${zone}`,
    b: `https://${host}-b.${zone}`,
    relay: `https://${host}-relay.${zone}`,
    appview: `https://${host}-appview.${zone}`,
  } as const;
});

const service = (
  id: string,
  app: "pds" | "relay" | "appview",
  origin: string,
  env: Record<string, AppVariable>,
  db: Cloudflare.D1.Database,
  localBridge?: Alchemy.Output<string>,
) => {
  const url = new URL(origin);

  if (localBridge)
    return Command.Dev(id, {
      command: `bun --watch run apps/${app}/src/index.ts`,
      port: Number(url.port),
      env: {
        ...env,
        HOST: "127.0.0.1",
        ATPROTO_D1_URL: Output.map(localBridge, (url) => url + "/" + id),
      },
    }).pipe(Effect.asVoid);

  return Cloudflare.Worker(id, {
    main: "./infra/ContainerWorker.ts",
    domain: url.hostname,
    workersDev: false,
    crons: app === "pds" ? [] : ["* * * * *"],
    env: {
      App: Cloudflare.DurableObject<App>("App", {
        containers: [
          Cloudflare.Container("BunApp", {
            context: ".",
            dockerfile: "infra/Dockerfile",
            schedulingPolicy: "durable_object",
          }),
        ],
      }),
      APP: app,
      CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata(),
      DB: db,
      ATPROTO_D1_URL: "http://atproto-db.internal",
      ...env,
    },
  }).pipe(Effect.asVoid);
};

const account = Effect.fnUntraced(function* (
  name: "A" | "B",
  origin: string,
  local: boolean,
  issuerPort: number,
) {
  const signingKey = yield* Config.Redacted(`PDS_${name}_SIGNING_KEY`);
  const password = yield* Config.Redacted(`PDS_${name}_PASSWORD`);

  const key = yield* Effect.promise(() =>
    Secp256k1Keypair.import(Redacted.value(signingKey)),
  );

  const url = new URL(origin);
  const localHandle = name === "A" ? "alice.test" : "bob.test";
  const handle = local ? localHandle : url.hostname;

  return {
    did: local ? `did:web:localhost%3A${url.port}` : `did:web:${url.hostname}`,
    origin,
    signingKey: key.did(),
    handle,
    env: {
      PDS_INSTANCE: Text.toLowerCase(name),
      PDS_HANDLE: handle,
      PDS_PASSWORD: password,
      PDS_SIGNING_KEY: signingKey,
      PDS_OAUTH_PORT: String(issuerPort),
      PDS_OAUTH_PERSIST: "true",
      PDS_PUBLIC_ORIGIN: local ? undefined : origin,
    },
  };
});

export default Alchemy.Stack(
  "EffectAtproto",
  {
    providers: Cloudflare.providers(),
    state: Layer.unwrap(
      Effect.map(AlchemyContext, ({ dev }) =>
        dev
          ? Alchemy.localState()
          : Cloudflare.state({ workerName: "effect-atproto-state" }),
      ),
    ),
  },
  Effect.gen(function* () {
    const settings = yield* configuration;

    const a = yield* account(
      "A",
      settings.a,
      settings.local,
      settings.local ? settings.base + 5 : 8081,
    );

    const b = yield* account(
      "B",
      settings.b,
      settings.local,
      settings.local ? settings.base + 6 : 8081,
    );

    const clientEnv = settings.local
      ? { CLIENT_PORT: String(settings.base) }
      : { CLIENT_ORIGIN: settings.clientOrigin };

    const dbA = yield* Cloudflare.D1.Database("PdsADb");
    const dbB = yield* Cloudflare.D1.Database("PdsBDb");
    const dbRelay = yield* Cloudflare.D1.Database("RelayDb");
    const dbAppView = yield* Cloudflare.D1.Database("AppViewDb");

    const localBridge = settings.local
      ? (yield* Cloudflare.Worker("LocalD1Bridge", {
          main: "./infra/LocalD1Worker.ts",
          dev: {
            host: "127.0.0.1",
            port: settings.base + 10,
            strictPort: true,
          },
          env: { PdsA: dbA, PdsB: dbB, Relay: dbRelay, AppView: dbAppView },
        })).url.as<string>()
      : undefined;

    yield* service(
      "PdsA",
      "pds",
      settings.a,
      {
        ...clientEnv,
        ...a.env,
      },
      dbA,
      localBridge,
    );
    yield* service(
      "PdsB",
      "pds",
      settings.b,
      {
        ...clientEnv,
        ...b.env,
      },
      dbB,
      localBridge,
    );
    yield* service(
      "Relay",
      "relay",
      settings.relay,
      {
        RELAY_SOURCES: yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )([
          { origin: a.origin, did: a.did, signingKey: a.signingKey },
          { origin: b.origin, did: b.did, signingKey: b.signingKey },
        ]).pipe(Effect.orDie),
      },
      dbRelay,
      localBridge,
    );
    yield* service(
      "AppView",
      "appview",
      settings.appview,
      {
        ...clientEnv,
        RELAY_ORIGIN: settings.relay,
      },
      dbAppView,
      localBridge,
    );
    yield* Cloudflare.Website.StaticSite("Client", {
      cwd: "apps/client",
      command: "bun run build && bun scripts/OAuthMetadata.ts",
      outdir: "dist",
      memo: {
        include: ["**/*", "../../packages/{atproto,domain}/src/**"],
        lockfile: true,
      },
      ...(settings.local
        ? {
            dev: {
              command: `bun run vite --bypass-lock --strictPort --port ${settings.base}`,
              url: settings.clientOrigin,
            },
          }
        : {
            domain: new URL(settings.clientOrigin).hostname,
            workersDev: false,
          }),
      env: {
        VITE_PDS_A_HANDLE: a.handle,
        VITE_PDS_A_ORIGIN: settings.a,
        VITE_PDS_B_HANDLE: b.handle,
        VITE_PDS_B_ORIGIN: settings.b,
        VITE_APPVIEW_ORIGIN: settings.appview,
        VITE_OAUTH_ORIGIN: settings.local ? "" : settings.clientOrigin,
      },
    });

    return {
      client: settings.clientOrigin,
      pdsA: settings.a,
      pdsB: settings.b,
      relay: settings.relay,
      appview: settings.appview,
    };
  }),
);
