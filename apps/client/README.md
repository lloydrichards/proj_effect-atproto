# Frontend

Use the Effect UI composer to publish as either local test account. The browser sends the write to that account's PDS and reads both accounts' posts from the AppView as it indexes the Relay stream.

## Run the two-PDS demo

1. [Start both PDSes with browser OAuth enabled](../pds/README.md#enable-browser-oauth-and-public-repo-events). Keep each disposable account password handy.
2. [Start the Relay with both PDS bindings](../relay/README.md#enable-the-public-repo-stream), then [start the AppView with a database](../appview/README.md#run).
3. Run `bun run --cwd apps/client dev` from the workspace root and open [the frontend](http://127.0.0.1:3000). Choose **alice.test**, select **Sign in**, and enter Alice's password on her issuer's page. Approve access, then publish a post. Repeat for **bob.test**.

The composer confirms when the PDS accepts a write. The timeline refreshes automatically and shows a post after the Relay verifies it and the AppView indexes it. Select **Load older posts** to extend the view with the next page. Use **Edit post** or **Delete post** on a post by the signed-in account. Editing preserves its creation time. If the PDS reports that the post changed since you opened it, cancel and reopen it from the refreshed timeline. Sign in again to grant write access if your saved session only permits publishing.

The browser uses the configured local handle lookup endpoints to discover DIDs and follows the DID document to the account's PDS and its OAuth metadata. The defaults use PDS ports 9001 and 9002, handles `alice.test` and `bob.test`, and AppView port 9004. To override these public settings, copy [.env.example](.env.example) to `.env` and restart Vite. Use the frontend's IP-based address, `http://127.0.0.1:3000`. If you change that port, also set `CLIENT_ORIGIN` on both PDSes and the AppView.

The browser OAuth client saves sessions in IndexedDB so you can switch back to an account without entering its password again. The loopback issuers keep their authorization state in memory. Sign in again after an issuer restart. Keep passwords and signing keys in the PDS environment. Vite's `VITE_*` settings are public.

## Run through a forwarded preview

For a Codex preview, forward only the Vite dev server. Set `VITE_PREVIEW_CALLBACK` to the issuer-registered frontend origin on the workspace host, such as `http://127.0.0.1:3000`. Set `VITE_PREVIEW_ISSUER_A` and `VITE_PREVIEW_ISSUER_B` to the two loopback issuer origins, alongside the existing PDS and AppView origins. Start Vite with those settings and open the forwarded link.

The browser uses the preview's HTTP loopback or hosted HTTPS origin for both issuer pages, OAuth exchanges, PDS writes, and timeline reads. Vite forwards those requests to the configured loopback services. OAuth still uses the registered loopback callback URI and the PDS-specific DPoP proof. This mode runs with Vite dev and the two local demo issuers.

## Build and test

Run `bun run --cwd apps/client build` to prerender the page into `apps/client/dist/`, or `bun run --cwd apps/client preview` to serve that build.

Install the pinned Chromium version with `bun run --cwd apps/client playwright install chromium`. Have `openssl` on your path for the HTTPS fixture. Then run `bun run --cwd apps/client test` from the root. Chromium signs into both issuers, publishes with DPoP, and sees both posts from the AppView. The HTTP and HTTPS forwarded cases check that all browser requests stay on the preview origin.

See the [two-PDS proof of concept](../../.docs/research/atproto/two-pds-proof-of-concept.md#browser-implementation-slice) for the complete write and read paths.
