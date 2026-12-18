# effect-atproto

Define AT Protocol clients and servers with shared Effect Schema descriptors. Use the bundled `Repo` and `Sync` endpoints to work with records, event streams, and CAR snapshots.

## Install

Use Node.js 24 or later. The first npm release is pending. To try the package now, [build the workspace example](#develop).

When the package is available on npm, install it with its Effect 4.2.0 peer.

```sh
npm install effect-atproto effect@4.2.0
```

## Read a public profile

Define a query with the response fields you want to use. This example reads the public profile for `bsky.app` through the Bluesky AppView.

```ts
import { Xrpc, XrpcBody, XrpcClient } from "effect-atproto";
import { Console, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

const getProfile = Xrpc.query("app.bsky.actor.getProfile", {
  params: Schema.Struct({ actor: Schema.String }),
  output: XrpcBody.json(
    Schema.Struct({
      did: Schema.String,
      handle: Schema.String,
      displayName: Schema.optionalKey(Schema.String),
    }),
  ),
});

const layer = XrpcClient.layer.pipe(Layer.provide(FetchHttpClient.layer));

const program = Effect.gen(function* () {
  const xrpc = yield* XrpcClient;
  const profile = yield* xrpc.query(getProfile, {
    origin: "https://public.api.bsky.app",
    params: { actor: "bsky.app" },
  });
  yield* Console.log(profile);
});

await Effect.runPromise(program.pipe(Effect.provide(layer)));
```

The example prints the account DID, handle, and display name when present. Use `Effect.catchTag` to handle an invalid request (`XrpcRequestError`), transport failure (`XrpcTransportError`), remote XRPC error (`XrpcRemoteError`), or invalid response (`XrpcResponseError`). Remote errors include the HTTP status and any `Retry-After` header. Inspect `XrpcRemoteError.reason` to identify a declared error code.

Provide an Effect `HttpClient` that returns responses for error statuses so XRPC can decode them. Pass an explicit HTTP or HTTPS origin on every call. Use `Xrpc.procedure` for POST. Omit its output descriptor when success has no body.

## Read a repository record

To read a record directly from its Personal Data Server (PDS), find the PDS in the account's DID document. Pass your record schema to `Repo.getRecord`.

```ts
import { Identity, Repo, XrpcClient } from "effect-atproto";
import { Console, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

const getProfileRecord = Repo.getRecord(
  Schema.Struct({
    $type: Schema.Literal("app.bsky.actor.profile"),
    displayName: Schema.optionalKey(Schema.String),
  }),
);

const layer = Layer.merge(Identity.Resolver.layer(), XrpcClient.layer).pipe(
  Layer.provide(FetchHttpClient.layer),
);

const program = Effect.gen(function* () {
  const identity = yield* Identity.Resolver;
  const did = "did:plc:z72i7hdynmk6r22z27h6tvur";
  const document = yield* identity.resolveDidDocument(did);
  const origin = Identity.pdsOrigin(document);

  if (origin === undefined)
    return yield* Effect.fail("The account has no PDS origin.");

  const xrpc = yield* XrpcClient;
  const { value } = yield* xrpc.query(getProfileRecord, {
    origin,
    params: { repo: did, collection: "app.bsky.actor.profile", rkey: "self" },
  });
  yield* Console.log(value);
});

await Effect.runPromise(program.pipe(Effect.provide(layer)));
```

Pass a record schema to `Repo.listRecords` to read a collection or to `Repo.createRecord` to write through an authenticated client. `Identity.Resolver` supports `did:plc` and hostname-level `did:web`. Use `resolveHandle` or `resolveDid` when you also need to verify the handle binding.

Use `Repo.streamRecords(recordSchema, { origin, params })` to follow the collection's pages as an Effect Stream. Supply the same repo, collection, and optional page size and direction you would pass to `Repo.listRecords`. For example, `Stream.take(10)` stops requesting pages once it has ten records. The stream reports a repeated cursor as `Repo.RepeatedCursor`. [XRPC cursors and pagination](https://atproto.com/specs/xrpc#cursors-and-pagination)

Use `Repo.putRecord(recordSchema)` to write at a fixed record key and `Repo.deleteRecord` to remove the record. Pass the version's CID as `swapRecord` to reject a stale edit or delete. For `putRecord`, a null `swapRecord` requires the key to be unused. [Put record Lexicon](https://github.com/bluesky-social/atproto/blob/main/lexicons/com/atproto/repo/putRecord.json) · [Delete record Lexicon](https://github.com/bluesky-social/atproto/blob/main/lexicons/com/atproto/repo/deleteRecord.json)

## Work with signed repository snapshots

Install the optional backend in the application that provides `SignedRepo.Repository.layer`.

```sh
npm install @atproto/repo@0.12.2
```

Provide `SignedRepo.Repository.layer` to open a committed CAR by account DID. A PDS can call `snapshot.stageCreate`, `snapshot.stageUpdate`, or `snapshot.stageDelete` with its signing key and the repository path. Persist the resulting full CAR and public diff together. A Relay can call `repository.verify` with the trusted signing DID, its last committed snapshot, and the incoming diff. Commit the returned CAR with the Relay checkpoint after verification succeeds.

The service checks CAR block hashes and continuity with the last verified head. The reference backend handles commit signing, signature verification, and MST changes. Both views use buffered CARs. The caller supplies durable storage and controls when a staged update becomes visible. [Repository specification](https://atproto.com/specs/repository) · [Independent CAR verification probe](https://github.com/lloydrichards/proj_effect-atproto/blob/main/experiments/signed-repo/README.md)

## Subscribe to repository events and fetch a snapshot

Pass `Sync.subscribeRepos` to `XrpcClient.subscribe` with the PDS or Relay origin. The decoded messages have `_tag` values `#commit`, `#sync`, `#identity`, `#account`, and `#info`. Supply a saved `cursor` to replay events, or omit it to follow new events. The demo specializes the generated contract for repository commits and informational messages. [AT Protocol event stream](https://atproto.com/specs/event-stream)

Query `Sync.getRepo` with the account DID and omit `since` to fetch a full repository CAR. To recover a missed range of commits, call `SignedRepo.Repository.recover` with the previous snapshot and the fetched snapshot. The resulting diff describes the net creates, updates, and deletes between those heads. Match the recovered commit CID and revision against the upstream stream before saving its cursor. Use `Identity.signingKeys` to find account-controlled signing key candidates in the DID document. [AT Protocol sync](https://atproto.com/specs/sync) · [AT Protocol DID documents](https://atproto.com/specs/did#did-documents)

The [reference PDS experiment](https://github.com/lloydrichards/proj_effect-atproto/blob/main/experiments/oauth-reference/README.md) exercises both generated endpoints against the published Bluesky PDS.

## Stream an HTTP body

Use `XrpcBody.bytes("application/vnd.ipld.car")` for a fixed type or `XrpcBody.bytes("image/*")` to accept any image type. An upload takes `input: { body }` with a `Stream` of `Uint8Array` chunks. For a wildcard, add a concrete `contentType` such as `"image/png"`. You can also pass `contentLength` if known. The transport controls whether that header goes on the wire.

Open a download inside `Effect.scoped` to inspect its `contentType` and optional `contentLength` before reading. Consume the body once within that scope. The HTTP attempt closes when reading stops or the owning scope closes.

```ts
import { Sync, XrpcClient, type Identity } from "effect-atproto";
import { Effect, Stream } from "effect";

const downloadRepo = (
  origin: string,
  did: Identity.Did,
  writeChunk: (chunk: Uint8Array) => Effect.Effect<void>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const xrpc = yield* XrpcClient;
      const download = yield* xrpc.query(Sync.getRepo, {
        origin,
        params: { did },
      });
      yield* Stream.runForEach(download.body, writeChunk);
    }),
  );
```

## Serve a group

Call `XrpcGroup.make` with the shared descriptors. Use `XrpcServer.handlers(group, builder => ...)` to register each handler with `.handle(endpoint, fn)`. A handler receives decoded `params` and `input` where declared. Use `Effect.fail(XrpcServer.error(code))` for a declared failure, and supply its HTTP status in the binding's `errorStatus` map. Provide the handler Layer to `XrpcServer.layer(group)`. The application supplies the Effect router and platform HTTP server.

The compiled example runs a query through those layers using Effect's in-process Web handler.

## Subscribe to an event stream

Supply a `Socket.WebSocketConstructor` such as Effect's global WebSocket Layer alongside the client. Each run opens one socket and closes it when reading stops.

```ts
import { Xrpc, XrpcClient } from "effect-atproto";
import { Console, Effect, Layer, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { Socket } from "effect/socket";

const events = Xrpc.subscription("com.example.repos.events", {
  params: Schema.Struct({ cursor: Schema.optionalKey(Schema.Int) }),
  message: {
    "#commit": Schema.Struct({ seq: Schema.Int, blocks: Schema.Uint8Array }),
    "#info": Schema.Struct({ name: Schema.String }),
  },
  errors: ["FutureCursor"],
});

const layer = Layer.merge(
  XrpcClient.layer.pipe(Layer.provide(FetchHttpClient.layer)),
  Socket.layerWebSocketConstructorGlobal,
);

const preview = (origin: string) =>
  Effect.gen(function* () {
    const xrpc = yield* XrpcClient;
    const stream = xrpc.subscribe(events, { origin, params: { cursor: 42 } });
    yield* stream.pipe(Stream.take(10), Stream.runForEach(Console.log));
  }).pipe(Effect.provide(layer));
```

Run `preview(origin)` with `Effect.runPromise` to read up to ten messages from your stream server. Each message has a `_tag` and `payload`. For a sequenced feed, save the sequence after processing the event and send it as the next cursor. The source may replay the saved sequence after a reconnect.

To serve a public subscription, register the shared descriptor with `.handle(endpoint, fn)` and return a typed `Stream` from `fn`. A declared error ends the stream with a WebSocket error frame. Run the route on an Effect HTTP adapter that supports WebSocket upgrades.

## Send authenticated requests

Pass your OAuth session's verified PDS origin and DPoP transport to `XrpcSession.client`. Use the bound client for JSON or bodyless XRPC calls. The client requires a `DPoP-Nonce` response header. Your OAuth transport owns sign-in, token refresh, and replay. [OAuth integration notes](https://github.com/lloydrichards/proj_effect-atproto/blob/main/.docs/research/atproto/effect/oauth-reuse-audit.md)

## Protect a server endpoint

Attach `RequireAccount` with `group.middleware(endpoint, RequireAccount)`. Provide `RequireAccount.layer` with your `AccountVerifier` alongside the handlers.

```ts
const Auth = RequireAccount.layer.pipe(Layer.provide(AccountVerifierLive));
const Routes = XrpcServer.layer(ProtectedApi).pipe(
  Layer.provide([Handlers, Auth]),
);
```

The verifier uses the deployment's public origin and audience to authenticate the request metadata. The middleware stops on a challenge before decoding the body, and supplies `CurrentAccount` to handlers on verified requests. Check the account's grants before performing the requested operation. The built-in middleware owns challenge responses and adds the verifier's DPoP nonce to the protected route's rendered response.

## Generate XRPC descriptors

The [checked-in Lexicons](https://github.com/lloydrichards/proj_effect-atproto/tree/main/packages/atproto/lexicons) are structural snapshots of the upstream `createRecord`, `putRecord`, `deleteRecord`, `getRecord`, `listRecords`, shared `defs`, `getRepo`, and `subscribeRepos` documents. They omit descriptive prose. The generator emits Effect Schema values and XRPC descriptors into `src/RepoLexicons.ts`. `Repo` adapts those descriptors to caller-supplied codecs. `Sync` exports the snapshot query and subscription. [Upstream repository Lexicons](https://github.com/bluesky-social/atproto/tree/main/lexicons/com/atproto/repo) · [Upstream sync Lexicons](https://github.com/bluesky-social/atproto/tree/main/lexicons/com/atproto/sync)

After editing the local Lexicons, run these commands from the workspace root.

```sh
bun run --cwd packages/atproto lexicon:generate
bun run --cwd packages/atproto lexicon:check
```

The package type check detects stale output. The build compiles the checked-in TypeScript.

The generator covers Lexicon v1 queries and procedures with JSON object or media-only byte bodies, and subscriptions whose message union references local object definitions. Subscription payloads preserve CBOR bytes and CID links. The XRPC client uses the frame header to select a payload schema and skips unfamiliar message tags. Optional and nullable fields are independent. Optional query defaults go on the wire, so an omitted `listRecords` limit sends `50`. `knownValues` keeps a field open to other strings. The generator reports unsupported reachable definitions with their location, including record declarations, nested unions, recursive references, and JSON field defaults. [Lexicon specification](https://atproto.com/specs/lexicon) · [Event stream framing](https://atproto.com/specs/event-stream#framing)

## Develop

Install the workspace dependencies using the [repository setup instructions](https://github.com/lloydrichards/proj_effect-atproto/blob/main/README.md#run-locally). Run these commands from `packages/atproto`.

```sh
bun run example       # build and exercise the compiled client and server
bun run dev           # watch and compile src/ into dist/
bun run type-check
bun run test
bun run build
bun run pack:check    # install and check the tarball in a clean npm project
```

Build the package before importing it from another workspace. The root `bun run dev` rebuilds the package when its source changes.

Place future public APIs in `src/` and export them from `src/index.ts`. Keep implementation details in `src/internal/` when needed. Use `.js` extensions for relative imports in compiled library code.

Place package tests in `test/`. For source-level tests, import the public entry through `../src/index.js`. Use the package name to check the compiled entry. See the [testing skill](https://github.com/lloydrichards/proj_effect-atproto/blob/main/.agents/skills/atproto-testing/SKILL.md).

See the [XRPC API design](https://github.com/lloydrichards/proj_effect-atproto/blob/main/.docs/research/atproto/effect/xrpc-api-design.md) for the public contract and [AT Protocol for frontend engineers](https://github.com/lloydrichards/proj_effect-atproto/blob/main/.docs/research/atproto/getting-started.md) for the protocol background.

## License

[MIT](https://github.com/lloydrichards/proj_effect-atproto/blob/main/packages/atproto/LICENSE).
