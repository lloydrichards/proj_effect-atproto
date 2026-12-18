# Project guides

For installation and package locations, see the [project README](../README.md).

For version-matched Effect APIs and coding conventions, see [Effect guidance](agents/effect-guidance.md).

## Commands

Run commands from the project root unless noted. For package-specific commands, see each workspace README.

| Command              | Purpose                                               |
| -------------------- | ----------------------------------------------------- |
| `bun run check`      | Check workspace types and run the configured linter   |
| `bun run build`      | Build workspaces that define a `build` script         |
| `bun run type-check` | Check workspace TypeScript                            |
| `bun run lint`       | Lint source files                                     |
| `bun run format`     | Format files                                          |
| `bun run test`       | Run tests from a package that defines a `test` script |

## Research

Start with the [interactive AT Protocol lessons](research/atproto/stack-walkthrough.md).
[AT Protocol for frontend engineers](research/atproto/getting-started.md) explains the roles in the Effect stack.

[Effect AT Protocol stack research](research/atproto/index.md) is an Open
Knowledge Format bundle. The [two-PDS proof of concept](research/atproto/two-pds-proof-of-concept.md)
maps the first demo. Use the repository's `$okf` skill to update the bundle and
`$okf-validate` to check it.

From the workspace root:

```sh
bunx okf-graph validate .docs/research/atproto --json
bunx okf-graph graph path .docs/research/atproto two-pds-proof-of-concept research-questions
```

## Guides

Run `rg --files .docs` from the workspace root to find project guides. You can edit the link labels and descriptions. Keep the Guides heading and link destinations so `stack-effect add` can find the entries.

- [Testing](agents/testing.md) — Set up and run Vitest tests in a package.
- [Alchemy stack](agents/alchemy.md) — Run the complete demo locally and plan a Cloudflare staging deployment.
- [Lint policy and evaluation](agents/linting.md) — Strict Effect linting, workshop comparison, and qualified generator gaps.
