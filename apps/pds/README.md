# Personal Data Server

Effect HTTP server for each test account’s repository. The two-PDS demo runs one copy of this app for each account.

## Run

Run `bun run dev` here to start both local instances. `bun run dev:a` starts [PDS A](http://127.0.0.1:9001/health). `bun run dev:b` starts [PDS B](http://127.0.0.1:9002/health). `GET /health` reports which instance answered.

For a custom instance, copy [.env.example](.env.example) to `.env`, set `HOST`, `PORT`, and `PDS_INSTANCE`, then run `bun run start`. Set a different port when running alongside the default instances.

## Enable browser OAuth and public repo events

Start Alice's PDS from `apps/pds` with a repository file, a signing key, and an issuer port. Set a disposable password of at least eight characters. Enter that password on the issuer's sign-in page.

```sh
export PDS_DB=/tmp/effect-oauth-alice.sqlite
export PDS_SIGNING_KEY="$(bun -e 'import { Secp256k1Keypair } from "@atproto/crypto"; const key = await Secp256k1Keypair.create({ exportable: true }); console.log(Buffer.from(await key.export()).toString("hex"))')"
export PDS_HANDLE=alice.test
export PDS_OAUTH_PORT=9101
export PDS_PASSWORD="$(openssl rand -hex 16)"
printf 'Alice test password %s\n' "$PDS_PASSWORD"
bun run dev:a
```

In a separate terminal repeat the setup for `bob.test` using a new database, signing key, password, issuer port `9102`, and `bun run dev:b`. Use the account DID and public signing key DID printed by the PDS to configure the Relay. Alice's account DID is `did:web:localhost%3A9001` and Bob's is `did:web:localhost%3A9002`. Keep these ports and signing keys when reopening the repository files.

The PDS serves the public handle lookup, DID document, and OAuth resource metadata on its app port. The official provider hosts sign-in and consent on the issuer port. It keeps authorization state in memory, so a restarted issuer requires a new sign-in. The browser uses HTTP loopback during this demo. Set `CLIENT_ORIGIN` on the PDS and AppView if the client runs on a different loopback port.

## Enable protected writes and public repo events

For direct HTTP tests, supply these four settings instead of the browser OAuth settings. Use a different DID, SQLite file, signing key, and write token for each instance.

```sh
export PDS_DB=/tmp/effect-pds-alice.sqlite
export PDS_DID=did:plc:aaaaaaaaaaaaaaaaaaaaaaaa
export PDS_WRITE_TOKEN="$(openssl rand -hex 32)"
export PDS_SIGNING_KEY="$(bun -e 'import { Secp256k1Keypair } from "@atproto/crypto"; const key = await Secp256k1Keypair.create({ exportable: true }); console.log(Buffer.from(await key.export()).toString("hex"))')"
bun run dev:a &
```

Use the same signing key and DID when restarting with that database. To configure the second account, use a separate terminal and run `bun run dev:b` with its own settings. The startup log includes the public signing key DID for verifying events.

```sh
curl --fail-with-body http://127.0.0.1:9001/xrpc/com.atproto.repo.createRecord \
  -H "Authorization: Bearer $PDS_WRITE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"repo\":\"$PDS_DID\",\"collection\":\"app.bsky.feed.post\",\"record\":{\"\$type\":\"app.bsky.feed.post\",\"text\":\"Hello from the local PDS\",\"createdAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"
```

An unauthenticated WebSocket to `/xrpc/com.atproto.sync.subscribeRepos?cursor=0` replays committed events and waits for new ones. Omit the cursor to follow new commits. Save resume cursors per PDS origin. Run `bun run test` here to verify writes, signed events, replay after restart, and rollback when event storage fails.

Browser writes are allowed from `http://127.0.0.1:3000` by default. Set `CLIENT_ORIGIN` to the frontend's exact origin if it runs on another host or port. See the [browser demo](../client/README.md).

## Edit and delete posts

Send authenticated `com.atproto.repo.putRecord` and `com.atproto.repo.deleteRecord` requests to the owning PDS. Both take `repo`, `collection`, and `rkey`. A put also takes the complete post record. Pass the record's current CID in `swapRecord` to detect a stale write. An unmatched precondition returns `InvalidSwap`. Without a precondition, put inserts or replaces the post and delete succeeds even when the post is already absent.

The browser requests `repo:app.bsky.feed.post` for all three write actions. Existing create-only grants still allow publishing. Each changed repository commits its snapshot and signed public event together.

## Read public records

After creating a post, use the last segment of its returned `uri` as `RECORD_KEY`. Pass your local DID as `repo`, or use the configured handle in OAuth mode. Both reads are public and return AT URIs with the account's DID.

```sh
curl --fail-with-body --get http://127.0.0.1:9001/xrpc/com.atproto.repo.getRecord \
  --data-urlencode "repo=$PDS_DID" \
  --data-urlencode 'collection=app.bsky.feed.post' \
  --data-urlencode "rkey=$RECORD_KEY"

curl --fail-with-body --get http://127.0.0.1:9001/xrpc/com.atproto.repo.listRecords \
  --data-urlencode "repo=$PDS_DID" \
  --data-urlencode 'collection=app.bsky.feed.post' \
  --data-urlencode 'limit=10'
```

Pass the record's `cid` to `getRecord` when you need to check that its current content matches the create response. `listRecords` defaults to 50 records in descending record-key order. Set `reverse=true` for ascending order. When a page returns a `cursor`, send it with the same repo, collection, and ordering to continue.

## Export a repository snapshot

The Relay uses the public `com.atproto.sync.getRepo` endpoint to recover missing updates. It serves a full CAR v1 for the configured DID once the first commit is saved.

```sh
curl --fail-with-body --get http://127.0.0.1:9001/xrpc/com.atproto.sync.getRepo \
  --data-urlencode "did=$PDS_DID" \
  --output repo.car
```

See the [two-PDS proof of concept](../../.docs/research/atproto/two-pds-proof-of-concept.md) for how the [Relay](../relay/README.md) will follow both PDS origins.
