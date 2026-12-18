# Alchemy stack

The root [Alchemy stack](../../alchemy.run.ts) provisions two PDSes, the Relay, AppView, and the frontend. Each server has its own Cloudflare D1 database. The PDSes persist repositories, issuer keys, sessions, and replay protection in D1.

## Run locally

Install the workspace dependencies and run these commands from the workspace root. Alchemy starts the Bun servers locally and uses workerd for the D1 bindings.

```sh
bun run stack:dev
bun run --cwd apps/client playwright install chromium
```

Open [the frontend](http://127.0.0.1:13000). The launcher generates the Alice and Bob passwords and repository signing keys in `.alchemy/local.env` on first use. Use the passwords from that file on the two sign-in pages. Keep the file and the local Alchemy state to reopen the repositories after a restart.

The frontend starts at port 13000. The PDSes, Relay, and AppView use ports 13001 through 13004. The PDS OAuth issuers use ports 13005 and 13006, and a Worker on port 13010 exposes the D1 bindings to the Bun apps over loopback. Set `STACK_PORT` to a different base and pass `--stage dev_<name>` to run an independent copy. Use the same stage and ports on restart because Relay and AppView bind saved checkpoints to their upstream addresses.

From a second terminal, run the browser smoke test against the running stack.

```sh
bun run stack:test
```

If you override `STACK_PORT`, pass the same value to both commands. Chromium signs into both PDSes, publishes a unique post from each account, and checks the combined timeline.

## Cloudflare staging

Use an active Cloudflare zone in a Workers Paid account with Containers enabled. Set `STACK_ZONE` to the zone name, such as `example.com`. The staging client uses `atproto-staging.example.com`. The PDSes and their issuers use the `-a` and `-b` hostnames, and the Relay and AppView use `-relay` and `-appview`. The PDS hostnames also serve their handle and DID records.

Configure [Cloudflare authentication](https://alchemy.run/cloudflare/setup/) for Alchemy and start Docker with BuildKit available. Supply `PDS_A_SIGNING_KEY`, `PDS_B_SIGNING_KEY`, `PDS_A_PASSWORD`, and `PDS_B_PASSWORD` through your shell or CI secrets. Generate separate signing keys and passwords for staging. The [PDS guide](../../apps/pds/README.md#enable-browser-oauth-and-public-repo-events) shows how to generate a repository key.

The stack uses the dedicated `effect-atproto-state` Worker for Alchemy deployment state. On the first deployment, allow Alchemy to provision this Worker when prompted.

```sh
bun run stack:plan
bun run stack:deploy
```

Cloudflare serves the built frontend and its public OAuth client metadata. Worker proxies forward HTTP and WebSockets to the Bun containers and provide access to D1 through private outbound bindings. After a Worker update, the proxy replaces its running container on the next request. Relay and AppView receive a scheduled health request every minute so ingestion restarts when a container stops. The first staging deployment starts with four empty D1 databases. Each app creates its own tables on startup.

To run the browser smoke against staging, export `STACK_CLIENT_ORIGIN`, `STACK_PDS_A_ORIGIN`, `STACK_PDS_B_ORIGIN`, and the two staging passwords, then run the test.

```sh
EFFECT_ATPROTO_STACK_TEST=1 bun run --cwd apps/client test:integration
```
