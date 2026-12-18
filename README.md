# Effect × AT Protocol

An Effect-first AT Protocol stack. The local demo publishes text posts from two test accounts on separate Personal Data Servers (PDSes) and shows both in one Effect UI timeline.

## Run locally

Install Bun 1.4.2 and Node.js 24 or later, then run from the workspace root.

```sh
bun install --frozen-lockfile
npm ci --prefix experiments/oauth-reference --ignore-scripts
bun run dev
```

Open the [frontend](http://127.0.0.1:3000). The development command starts two instances of the same PDS app. To enable publishing and timeline reads, provision the two accounts and configure the Relay and AppView using the [browser demo setup](apps/client/README.md#run-the-two-pds-demo).

| App                               | Local endpoint                                                               | Role in the stack                                                         |
| --------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [Frontend](apps/client/README.md) | [http://127.0.0.1:3000](http://127.0.0.1:3000)                               | Publish through the account’s PDS and read the timeline from the AppView. |
| [PDS](apps/pds/README.md)         | [PDS A](http://127.0.0.1:9001/health), [PDS B](http://127.0.0.1:9002/health) | Own account repositories and emit updates.                                |
| [Relay](apps/relay/README.md)     | [http://127.0.0.1:9003/health](http://127.0.0.1:9003/health)                 | Follow both PDS streams and publish one combined stream.                  |
| [AppView](apps/appview/README.md) | [http://127.0.0.1:9004/health](http://127.0.0.1:9004/health)                 | Index repository updates and serve a timeline.                            |

Health responses report liveness and configured upstream origins. The [PDS app](apps/pds/README.md#enable-protected-writes-and-public-repo-events) can also sign protected text-post writes and stream committed repository events for configured test accounts.

Use [the Alchemy stack](.docs/agents/alchemy.md) to provision both demo accounts, the Relay, AppView, and the frontend together. The same stack definition includes a Cloudflare staging deployment.

## Data flow

```mermaid
flowchart LR
    UI[Frontend] -->|Account-scoped writes| A[PDS A]
    UI -->|Account-scoped writes| B[PDS B]
    A -->|Repository events| Relay
    B -->|Repository events| Relay
    Relay -->|Combined stream| AppView
    UI -->|Timeline reads| AppView
```

The arrows on the stream path show data flow. The Relay opens the upstream subscriptions to the PDSes, and the AppView subscribes to the Relay. The [two-PDS proof of concept](.docs/research/atproto/two-pds-proof-of-concept.md) defines the acceptance flow and reconnect case.

[effect-atproto](packages/atproto/README.md) owns the shared protocol API. The apps own configuration, runtime composition, and state such as repositories, cursors, and the feed index. The [research bundle](.docs/research/atproto/index.md) records the design and experiments. Start with the [interactive AT Protocol lessons](.docs/research/atproto/stack-walkthrough.md) for a walkthrough of the flow.

## Checks

Install Chromium for the [full-stack browser test](apps/client/README.md#build-and-test) before running the test suite.

```sh
bun run check
bun run format:check
bun run test
bun run build
```

See the [project guides](.docs/README.md) for contributor commands. The app templates come from [Stack Effect](https://stack-effect.lloydrichards.dev/). The repository uses Bun, Effect 4.2.0, and TypeScript 7 with type-aware Effect linting.

## Prepare the first npm release

The `effect-atproto` package uses the [MIT license](packages/atproto/LICENSE). Its manifest has `private: true` until the first release is approved.

1. In the release PR, run `bun run changeset version` to write the planned `0.1.0` version and changelog. Run `bun install --lockfile-only` to update `bun.lock`.
2. Remove `private: true` from `packages/atproto/package.json` and run `bun run --cwd packages/atproto pack:check`. Review and merge the release PR.
3. Sign in to the npm maintainer account with two-factor authentication enabled. Check the name with `npm view effect-atproto version --registry=https://registry.npmjs.org`. A 404 means npm has no public package under that name at the time of the check.
4. From `packages/atproto` at the merged release commit, run `npm publish --access public`. To approve the upload separately, run `npm stage publish` and approve the staged package with 2FA. [Publishing an unscoped npm package](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/)

For later releases, configure trusted publishing for `lloydrichards/proj_effect-atproto` using the exact release workflow filename. Use a GitHub-hosted runner and npm 11.5.1 or later. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
