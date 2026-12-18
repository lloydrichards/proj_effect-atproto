# Relay

The Relay verifies signed repository updates from two local PDSes and publishes one public event stream.

## Run

Run `bun run dev` here and open [http://127.0.0.1:9003/health](http://127.0.0.1:9003/health). With no repository bindings configured, the app serves the scaffold health route. Copy [.env.example](.env.example) to `.env` to change the listen address or the health route's default PDS origins.

## Enable the public repo stream

Start both [PDS instances](../pds/README.md#enable-protected-writes-and-public-repo-events) with test accounts. Set `RELAY_SOURCES` to a JSON list of two `{ origin, did, signingKey? }` entries. Pin `signingKey` to the **public** signing key DID printed by the PDS, or omit it to discover the key from the account's DID document on each connection. For the OAuth demo, use the `http://localhost:<port>` origin advertised in the DID document. Set `RELAY_DB` to a writable SQLite path and keep the same origin, account, and pin configuration across restarts. [AT Protocol DID documents](https://atproto.com/specs/did#did-documents)

With those variables set, run `bun run dev`. Connect to `ws://127.0.0.1:9003/xrpc/com.atproto.sync.subscribeRepos?cursor=0` to replay verified commits and follow new ones. Leave the cursor out to follow only new commits. Downstream clients save the Relay's cursor. The Relay separately saves one upstream cursor for each PDS.

The Relay verifies the signed CAR diff and previous repo head before publishing. During a disconnect it keeps following the other PDS. Each reconnect starts from the last committed upstream cursor and ignores an identical replay of that boundary event.

On a broken commit chain or `OutdatedCursor`, the Relay fetches the current full snapshot via `com.atproto.sync.getRepo`. It verifies the signature and complete tree, derives the net creates, updates, and deletes since the saved head, and waits for an upstream event with the same CID and revision. It then saves the snapshot, upstream cursor, and recovered event in one transaction. The AppView indexes that event through the usual stream. Recovery caps the download at 16 MiB and the emitted transition at 200 operations and a 2 MB diff. Invalid proofs stop that source at its last good cursor. [AT Protocol sync](https://atproto.com/specs/sync)

Run `bun run test` here to exercise both PDS connections, independent reconnects, replay across a Relay restart, and signature and operation validation. See the [two-PDS proof of concept](../../.docs/research/atproto/two-pds-proof-of-concept.md) for how the [AppView](../appview/README.md) will consume the combined stream.
