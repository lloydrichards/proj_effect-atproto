# AppView

The AppView follows the [Relay](../relay/README.md), indexes text posts from both PDSes, and serves them in one public timeline.

## Run

Start the two PDSes and the Relay using the [Relay setup instructions](../relay/README.md#enable-the-public-repo-stream). From the workspace root, run:

```sh
APPVIEW_DB=/tmp/atproto-appview.sqlite bun run --cwd apps/appview start
curl 'http://127.0.0.1:9004/xrpc/com.example.appview.getTimeline?limit=10'
```

The query returns a `posts` array with each record's AT URI, CID, author DID, text, and creation time. It orders posts by creation time, newest first, with AT URI breaking ties. The default limit is 30 and the accepted range is 1 to 100. When a response includes a `cursor`, pass it as a query parameter with the same limit to read older entries. The cursor is exclusive. Use the same database path and Relay origin across restarts. The consumer inserts and updates posts by AT URI, removes deleted posts, and advances its Relay cursor in the same transaction. A fresh index reaches the same timeline by replaying the Relay log.

Copy [.env.example](.env.example) to `.env` to change the listen address or `RELAY_ORIGIN`. Start without `APPVIEW_DB` to run the [health endpoint](http://127.0.0.1:9004/health) on its own.

Browser timeline reads are allowed from `http://127.0.0.1:3000` by default. Set `CLIENT_ORIGIN` to the frontend's exact origin if it runs on another host or port.

On restart the AppView verifies that the Relay replays the same commit at its saved sequence. If the Relay log has been replaced, the AppView stops indexing and keeps serving the saved timeline. To follow the replacement log, start with a fresh `APPVIEW_DB`. Use a fresh database also if your saved checkpoint predates commit CID tracking.

Run `bun run --cwd apps/appview test` from the workspace root to exercise the two PDSes, Relay, and AppView together. See the [Relay replay instructions](../relay/README.md#enable-the-public-repo-stream) for the source of the cursor.
