---
effect-atproto: minor
---

Read, create, update, and delete repository records, stream paginated collections, and follow repository events through Effect Schema-backed AT Protocol APIs.

`Repo.putRecord` and `Repo.deleteRecord` accept a `swapRecord` CID to protect a write against a stale record version. `Repo.streamRecords` follows `listRecords` cursors on demand. Use `Sync.getRepo` to fetch a CAR snapshot.

Install `@atproto/repo@0.12.2` in applications that provide `SignedRepo.Repository.layer`. The repository backend is now an optional peer.

Use the generated subscription descriptor with an Effect XRPC client.

```ts
import { Sync } from "effect-atproto";

const events = client.subscribe(Sync.subscribeRepos, {
  origin: "https://pds.example.org",
  params: { cursor: 0 },
});
```
