import { Secp256k1Keypair } from "@atproto/crypto";
import { Array as Arr, Config, Effect, Option } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const appDirectory = new URL("../../", import.meta.url).pathname;

const vite = new URL("./bin/vite.js", import.meta.resolve("vite/package.json"))
  .pathname;

const hostname = "127.0.0.1";
const origin = (port: number) => "http://" + hostname + ":" + port;

async function allocatePorts() {
  const bind = () =>
    Bun.serve({ hostname, port: 0, fetch: () => new Response() });

  const servers = [
    bind(),
    bind(),
    bind(),
    bind(),
    bind(),
    bind(),
    bind(),
    bind(),
  ] as const;

  const [a, b, relay, client, appview, issuerA, issuerB, callback] = servers;

  try {
    const portOf = (server: typeof a) => {
      if (server.port === undefined)
        throw new Error("Couldn’t allocate a test port.");

      return server.port;
    };

    return {
      a: portOf(a),
      b: portOf(b),
      relay: portOf(relay),
      client: portOf(client),
      appview: portOf(appview),
      issuerA: portOf(issuerA),
      issuerB: portOf(issuerB),
      callback: portOf(callback),
    };
  } finally {
    await Promise.all(Arr.map(servers, (server) => server.stop(true)));
  }
}

async function startPds(
  start: (
    command: Array<string>,
    vars: Record<string, string>,
    url: string,
  ) => Promise<void>,
  directory: string,
  label: "a" | "b",
  port: number,
  issuerPort: number,
  clientOrigin: string,
) {
  const did = `did:web:localhost%3A${port}`;
  const handle = label === "a" ? "alice.test" : "bob.test";
  const password = handle + "-test-password";
  const pds = `http://localhost:${port}`;
  const issuer = `http://localhost:${issuerPort}`;
  const key = await Secp256k1Keypair.create({ exportable: true });

  await start(
    ["bun", "run", "../pds/src/index.ts"],
    {
      PORT: String(port),
      CLIENT_ORIGIN: clientOrigin,
      PDS_DB: join(directory, "pds-" + label + ".sqlite"),
      PDS_INSTANCE: label,
      PDS_HANDLE: handle,
      PDS_OAUTH_PORT: String(issuerPort),
      PDS_SIGNING_KEY: Buffer.from(await key.export()).toString("hex"),
      PDS_PASSWORD: password,
    },
    origin(port) + "/health",
  );

  return {
    source: { did, origin: pds, signingKey: key.did() },
    handle,
    issuer,
    password,
  };
}

function setting(name: string) {
  return Option.getOrUndefined(
    Effect.runSync(Config.option(Config.String(name))),
  );
}

function connectToStack() {
  const base = Number(setting("STACK_PORT") ?? "13000");
  const client = setting("STACK_CLIENT_ORIGIN") ?? origin(base);

  const account = (side: "A" | "B", port: number) => {
    const pds =
      setting(`STACK_PDS_${side}_ORIGIN`) ?? `http://localhost:${port}`;

    const password = setting(`PDS_${side}_PASSWORD`);
    const url = new URL(pds);
    const local = url.protocol === "http:";
    const localHandle = side === "A" ? "alice.test" : "bob.test";

    const issuer = local ? `http://localhost:${port + 4}` : url.origin;

    if (!password)
      throw new Error(`Set PDS_${side}_PASSWORD for the running stack.`);

    return {
      source: {
        origin: url.origin,
        did: local
          ? `did:web:localhost%3A${url.port}`
          : `did:web:${url.hostname}`,
      },
      issuer,
      handle: local ? localHandle : url.hostname,
      password,
    };
  };

  return {
    client,
    preview: false,
    a: account("A", base + 1),
    b: account("B", base + 2),
    stop: async () => {},
  };
}

export async function startStack(
  mode: "direct" | "forwarded" | "https" | "alchemy",
) {
  if (mode === "alchemy") return connectToStack();

  const directory = await mkdtemp(join(tmpdir(), "effect-atproto-browser-"));
  const processes: Array<Bun.Subprocess> = [];
  const preview = mode !== "direct";
  let stopForwarder: (() => void | Promise<void>) | undefined;

  const stop = async () => {
    await stopForwarder?.();

    for (const child of processes) {
      if (child.exitCode === null) child.kill();
    }

    await Promise.all(Arr.map(processes, (child) => child.exited));
    await rm(directory, { force: true, recursive: true });
  };

  const start = async (
    command: Array<string>,
    vars: Record<string, string>,
    url: string,
  ) => {
    const child = Bun.spawn(command, {
      cwd: appDirectory,
      env: { ...process.env, HOST: hostname, ...vars },
      stdout: "ignore",
      stderr: "inherit",
    });

    processes.push(child);

    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null)
        throw new Error("App exited before serving " + url);

      const response = await fetch(url, {
        signal: AbortSignal.timeout(500),
      }).catch(() => undefined);

      if (response?.ok) {
        await response.body?.cancel();

        return;
      }

      await response?.body?.cancel();
      await Bun.sleep(50);
    }

    throw new Error("App did not start at " + url);
  };

  try {
    const ports = await allocatePorts();

    const viteOrigin = origin(ports.client);
    let client = preview ? `http://localhost:${ports.client}` : viteOrigin;

    if (mode === "https") {
      const key = join(directory, "preview-key.pem");
      const cert = join(directory, "preview-cert.pem");

      const openssl = Bun.spawn(
        [
          "openssl",
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-subj",
          "/CN=localhost",
          "-days",
          "1",
          "-keyout",
          key,
          "-out",
          cert,
        ],
        { stderr: "ignore" },
      );

      if ((await openssl.exited) !== 0)
        throw new Error("Could not create the HTTPS preview fixture.");

      const forwarder = Bun.serve({
        hostname,
        port: 0,
        tls: { key: Bun.file(key), cert: Bun.file(cert) },
        fetch(incoming) {
          const url = new URL(incoming.url);
          const headers = new Headers(incoming.headers);
          headers.delete("host");

          return fetch(viteOrigin + url.pathname + url.search, {
            body: incoming.body,
            headers,
            method: incoming.method,
            redirect: "manual",
          });
        },
      });

      client = `https://localhost:${forwarder.port}`;
      stopForwarder = () => forwarder.stop(true);
    }

    const callback = preview ? origin(ports.callback) : client;

    const a = await startPds(
      start,
      directory,
      "a",
      ports.a,
      ports.issuerA,
      callback,
    );

    const b = await startPds(
      start,
      directory,
      "b",
      ports.b,
      ports.issuerB,
      callback,
    );

    const relay = origin(ports.relay);
    const appview = origin(ports.appview);

    await start(
      ["bun", "run", "../relay/src/index.ts"],
      {
        PORT: String(ports.relay),
        RELAY_DB: join(directory, "relay.sqlite"),
        RELAY_SOURCES: JSON.stringify([a.source, b.source]),
      },
      relay + "/health",
    );

    await start(
      ["bun", "run", "../appview/src/index.ts"],
      {
        PORT: String(ports.appview),
        CLIENT_ORIGIN: client,
        RELAY_ORIGIN: relay,
        APPVIEW_DB: join(directory, "appview.sqlite"),
      },
      appview + "/health",
    );

    await start(
      ["node", vite, "--port", String(ports.client), "--bypass-lock"],
      {
        VITE_APPVIEW_ORIGIN: appview,
        VITE_PDS_A_HANDLE: a.handle,
        VITE_PDS_B_HANDLE: b.handle,
        VITE_PDS_A_ORIGIN: a.source.origin,
        VITE_PDS_B_ORIGIN: b.source.origin,
        VITE_PREVIEW_CALLBACK: preview ? callback : "",
        VITE_PREVIEW_ISSUER_A: a.issuer,
        VITE_PREVIEW_ISSUER_B: b.issuer,
      },
      viteOrigin,
    );

    return { a, b, appview, client, preview, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
