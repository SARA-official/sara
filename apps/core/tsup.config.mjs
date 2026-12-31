import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'workers/cli': 'src/workers/cli.ts',
    'runtime-contract-smoke': 'scripts/runtime-contract-smoke.mjs',
    'playground-js-worker': 'src/playground/javascript.worker.ts',
    'calendar-recurrence': 'src/services/calendarRecurrence.ts',
    // sara.web.browse@1: the browser runner child Core spawns (BrowserRunnerSupervisor looks for
    // dist/browser-runner.js next to dist/index.js). Its only runtime dependency, playwright-core,
    // stays external and is resolved from Core's own dependency at spawn time.
    'browser-runner': '../browser-runner/src/main.ts',
  },
  clean: true,
  format: ['cjs'],
  // tsup strips `node:` by default. Modules that exist only with the prefix (node:sqlite) are then not found.
  removeNodeProtocol: false,
  external: [/^chromium-bidi\//, 'playwright-core'],
  // Every entry here is a workspace package whose entry point is TypeScript. tsup externalises
  // `dependencies` by default, and an external dependency is resolved at runtime by plain Node in
  // the release, which cannot load `.ts`. Bundling is what makes them work — see
  // `scripts/validation/check-workspace.ts`, which fails when a value-imported workspace dependency
  // with a TypeScript entry point is missing from this list.
  noExternal: ['@sara/contracts', '@sara/plugin-contracts', '@sara/plugin-runner'],
})
