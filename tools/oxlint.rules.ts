import { defineConfig } from "oxlint";

// prettier-ignore
export default defineConfig({
  "options": {
    "typeAware": true,
    "denyWarnings": true,
    "reportUnusedDisableDirectives": "error"
  },
  "rules": {
    // Imports distinguish type-only references from runtime side effects.
    "typescript/consistent-type-imports": [
      "error",
      {
        "fixStyle": "inline-type-imports"
      }
    ],
    "typescript/no-import-type-side-effects": "error",
    "import/no-duplicates": "error",
    "import/no-self-import": "error",
    "import/no-empty-named-blocks": "error",
    "import/no-unassigned-import": [
      "error",
      {
        "allow": ["**/*.css"]
      }
    ],

    // Preserve type information and remove casts and branches the compiler proves redundant.
    "typescript/no-unnecessary-condition": [
      "error",
      { "allowConstantLoopConditions": "only-allowed-literals" }
    ],
    "typescript/no-unnecessary-type-assertion": "error",
    "typescript/no-unnecessary-type-constraint": "error",
    "typescript/no-useless-empty-export": "error",
    "typescript/no-explicit-any": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/switch-exhaustiveness-check": [
      "error",
      {
        "allowDefaultCaseForExhaustiveSwitch": true,
        "considerDefaultExhaustiveForUnions": true
      }
    ],
    "typescript/no-misused-promises": "error",
    "typescript/return-await": ["error", "error-handling-correctness-only"],

    // Keep control flow shallow and avoid patterns with surprising runtime behavior.
    "eslint/no-console": "error",
    "eslint/eqeqeq": "error",
    "eslint/prefer-const": "error",
    "eslint/no-self-compare": "error",
    "eslint/no-useless-assignment": "error",
    "eslint/array-callback-return": "error",
    "eslint/no-empty": "error",
    "eslint/no-promise-executor-return": "error",
    "eslint/no-warning-comments": ["error", { "terms": ["@nocommit"] }],
    "eslint/no-var": "error",
    "eslint/no-useless-constructor": "error",
    "unicorn/no-abusive-eslint-disable": "error",
    "eslint/no-unneeded-ternary": "error",
    "eslint/no-useless-concat": "error",
    "oxc/misrefactored-assign-op": "error",
    "unicorn/prefer-array-flat-map": "error",
    "unicorn/no-accessor-recursion": "error",
    "max-depth": ["error", 3],
    "max-nested-callbacks": ["error", 4],
    "no-nested-ternary": "error",

    // Use consistent array types and reserve underscore-prefixed names for intentional omissions.
    "typescript/array-type": [
      "error",
      {
        "default": "generic",
        "readonly": "generic"
      }
    ],
    "typescript/no-unused-vars": [
      "error",
      {
        "argsIgnorePattern": "^_",
        "varsIgnorePattern": "^_"
      }
    ],

    // TypeScript checks returns, unused symbols, and switch fallthrough.
    "typescript/consistent-return": "off",
    "eslint/no-unused-vars": "off",
    "eslint/no-fallthrough": "off",

    // Leave these style and API choices to the workspace.
    "oxc/no-map-spread": "off",
    "eslint/object-shorthand": "off",
    "eslint/no-shadow": "off",
    "eslint/require-yield": "off",
    "eslint/no-await-in-loop": "off",
    "unicorn/no-new-array": "off",
    "unicorn/consistent-function-scoping": "off",
    "unicorn/no-array-sort": "off",
    "unicorn/no-array-reverse": "off",
    "unicorn/require-post-message-target-origin": "off",
    "unicorn/prefer-add-event-listener": "off",
    "unicorn/prefer-set-has": "off",
    "no-underscore-dangle": "off",
    "typescript/no-empty-interface": "off",
    "typescript/ban-ts-comment": "off",
    "typescript/no-namespace": "off",
    "typescript/no-dynamic-delete": "off",
    "typescript/no-invalid-void-type": "off",
    "typescript/no-unsafe-function-type": "off",
    "typescript/unified-signatures": "off",
    "typescript/no-empty-object-type": "off",
    "typescript/no-confusing-non-null-assertion": "off"
  },
  "overrides": [
    {
      "files": ["{apps,packages}/*/src/**/*.{ts,tsx,mts,cts}"],
      "rules": {
        "effect/no-unused-internal": "error"
      }
    },
    {
      // Cross-file declarations in internal modules are outside the public API.
      "files": ["{apps,packages}/*/src/**/internal/**/*.{ts,tsx,mts,cts}"],
      "rules": {
        "workspace/require-internal-jsdoc": "error"
      }
    },
    {
      "files": ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      "rules": {
        "typescript/no-unsafe-argument": "error",
        "typescript/no-unsafe-assignment": "error",
        "typescript/no-unsafe-call": "error",
        "typescript/no-unsafe-member-access": "error",
        "typescript/no-unsafe-return": "error"
      }
    },
    {
      // Identity resolution and authenticated XRPC use the version-pinned HTTP client and response scope.
      "files": ["packages/atproto/src/Identity.ts", "packages/atproto/src/XrpcSession.ts"],
      "rules": {
        "effecttsgo/unstable-api-usage": "off"
      }
    },
    {
      // These transport boundaries inspect erased caller and handler values before encoding.
      "files": [
        "packages/atproto/src/XrpcClient.ts",
        "packages/atproto/src/internal/bytes.ts"
      ],
      "rules": {
        "anti-slop/no-unknown-parameters": "off"
      }
    },
    {
      // The optional peer is resolved at runtime so browser bundles can omit it.
      "files": ["packages/atproto/src/internal/signedRepo.ts"],
      "rules": {
        "typescript/no-unsafe-type-assertion": "off"
      }
    },
    {
      // The router binds checked descriptors to erased handlers and preserves request-local services.
      "files": ["packages/atproto/src/XrpcServer.ts"],
      "rules": {
        "typescript/no-unsafe-type-assertion": "off"
      }
    },
    {
      // Route.redirect takes a tagged route value from the redirect callback.
      "files": ["apps/client/src/app.ts"],
      "rules": {
        "anti-slop-effect/no-manual-tagged-construction": "off"
      }
    },
    {
      // Expected values assert the tags independently of the constructors under test.
      "files": [
        "packages/atproto/test/XrpcClient.test.ts",
        "packages/atproto/test/XrpcServer.test.ts",
        "packages/atproto/test/XrpcStreaming.test.ts",
        "packages/atproto/test/XrpcSubscription.test.ts"
      ],
      "rules": {
        "anti-slop-effect/no-manual-tagged-construction": "off"
      }
    },
    {
      // Walkthroughs and reference probes exercise existing wire and Effect APIs directly.
      "files": ["experiments/**"],
      "rules": {
        "anti-slop/no-conditional-empty-object-spread": "off",
        "anti-slop/no-known-value-widening": "off",
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-shape-in-symbol-names": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/no-unknown-returns": "off",
        "anti-slop/no-unsafe-dictionary-type": "off",
        "anti-slop/require-readable-spacing": "off",
        "anti-slop-effect/no-inline-schema-type-in-exports": "off",
        "anti-slop-effect/no-manual-tag-comparison": "off",
        "anti-slop-effect/no-manual-tagged-construction": "off",
        "anti-slop-effect/no-manual-tagged-union": "off",
        "anti-slop-effect/require-named-effect-fn": "off"
      }
    },
    {
      "files": ["experiments/oauth-reference/reference-pds.ts"],
      "rules": {
        "eslint/no-promise-executor-return": "off",
        "typescript/no-misused-promises": "off"
      }
    },
    {
      // The sync probe exercises the version-pinned HTTP and WebSocket adapters against the reference PDS.
      "files": ["experiments/oauth-reference/sync-probe.ts"],
      "rules": {
        "effecttsgo/unstable-api-usage": "off"
      }
    },
    {
      // The official issuer consumes a Node HTTP listener and a native Fetch adapter.
      "files": ["apps/pds/src/pds/LocalOAuth.ts"],
      "rules": {
        "effecttsgo/global-fetch": "off",
        "effecttsgo/node-builtin-import": "off"
      }
    },
    {
      // Cloudflare invokes native promise handlers for Worker and Durable Object events.
      "files": ["infra/ContainerWorker.ts"],
      "rules": {
        "effecttsgo/async-function": "off"
      }
    },
    {
      // The local launcher creates its secret file exclusively and relays CLI process signals.
      "files": ["infra/Dev.ts"],
      "rules": {
        "effecttsgo/async-function": "off",
        "effecttsgo/node-builtin-import": "off"
      }
    },
    {
      // Vite's preview bridge preserves native HTTP navigation headers and streams.
      "files": ["apps/client/previewGateway.ts"],
      "rules": {
        "effecttsgo/async-function": "off",
        "effecttsgo/new-promise": "off",
        "effecttsgo/node-builtin-import": "off"
      }
    },
    {
      // The browser's OAuth SDK requires a native Fetch adapter for the preview.
      "files": ["apps/client/src/PreviewTransport.ts"],
      "rules": {
        "effecttsgo/global-fetch": "off"
      }
    },
    {
      // Playwright's route callbacks and browser actions use promises.
      "files": ["apps/client/test/TwoPds.test.ts", "apps/client/test/support/stack.ts"],
      "rules": {
        "effecttsgo/async-function": "off"
      }
    },
    {
      // The browser test fixture starts subprocesses and probes their real HTTP endpoints.
      "files": ["apps/client/test/support/stack.ts"],
      "rules": {
        "effecttsgo/global-fetch": "off",
        "effecttsgo/global-json": "off",
        "effecttsgo/node-builtin-import": "off"
      }
    },
    {
      // Tests own their runtime dependencies; production code must keep them explicit.
      "files": ["**/*.test.ts", "**/*.test.tsx"],
      "rules": {
        "effecttsgo/strict-effect-provide": "off"
      }
    },
    {
      // This build entry point runs before the library exists and only removes dist/.
      "files": ["packages/atproto/scripts/clean.mjs"],
      "rules": {
        "effecttsgo/node-builtin-import": "off"
      }
    }
  ],
  "plugins": ["typescript", "import", "oxc", "eslint", "unicorn", "node", "effecttsgo"],
  "categories": {
    "correctness": "error",
    "suspicious": "error",
    "perf": "error"
  }
});
