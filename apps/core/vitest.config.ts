import path from 'node:path'
import { realpathSync } from 'node:fs'

import { defineConfig } from 'vitest/config'

/*
 * `@sara/plugin-contracts` resolves to THIS tree's source, exactly what the pnpm workspace link
 * points at (`packages/plugin-contracts/package.json` "main": "src/index.ts"). Without it, a
 * worktree whose node_modules are symlinked from the shared checkout (the standing practice here)
 * tests this tree's code against the shared checkout's OLDER contracts and reports failures that
 * do not exist on the merged tree (and hides ones that do). Exact-match only: the package has no
 * subpath exports.
 */
const PLUGIN_CONTRACTS_SOURCE = path.resolve(
  __dirname,
  '../../packages/plugin-contracts/src/index.ts'
)

export default defineConfig({
  resolve: {
    alias: [
      { find: /^kysely$/u, replacement: realpathSync(path.resolve(__dirname, 'node_modules/kysely/dist/esm/index.js')) },
      { find: /^@sara\/plugin-contracts$/u, replacement: PLUGIN_CONTRACTS_SOURCE },
      {
        find: /^@sara\/contracts$/u,
        replacement: path.resolve(__dirname, '../../packages/contracts/src/index.ts'),
      },
      {
        // Preserve AJV's real CJS file location so its relative `./core` import resolves.
        find: /^ajv\/dist\/2020$/u,
        replacement: realpathSync(path.resolve(__dirname, 'node_modules/ajv/dist/2020.js')),
      },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./test/unit-guard.ts'],
    /*
     * Eight workers, and the number lives here alone.
     *
     * It was 2, set identically in this file and as `--maxWorkers=2` on four package.json scripts.
     * Two is exactly the vCPU count of a GitHub-hosted standard runner, which is the machine this
     * suite used to run on. The project moved to its own CI host on 2026-09-16 -- 12 vCPUs,
     * 47 GiB -- and the number came along unchanged and uncommented, so the suite kept using two
     * cores of twelve.
     *
     * That is not a missed optimisation, it is what broke deployment. `core-tests` reported
     * `timed_out` after 900037 ms, which failed `Common impacted validation`, which made `dev`
     * itself red; CD requires `workflow_run.conclusion == 'success'`, so it skipped, and dev-preview
     * stayed frozen on an older release while every open PR inherited a red base. The job's own step
     * timings rule out the usual suspects: tool acquisition was 83 s of 1483 s, and `setup-node`
     * resolved in one second because #1074 already disabled its WAN cache restore here.
     *
     * Eight rather than twelve leaves room for a second job without oversubscribing. Measured on the
     * CI host while a job was actually running (2026-09-17): twelve cores between 3 % and 24 %, load
     * average 1.82, and 1.93 GiB of 47 GiB memory in use with zero swap. Nothing is contending for
     * that machine, so the constraint this number used to respect no longer exists. No per-runner
     * CPU cap is in place, deliberately: capping would re-impose exactly the limit being lifted here.
     *
     * The CLI flags are gone from every script on purpose. A flag overrides this file, so the two
     * could disagree silently and editing only this file would have changed nothing.
     */
    maxWorkers: 8,
    minWorkers: 1,
    /*
     * The per-test and per-hook budgets, raised together with the worker count above, because the
     * worker count is what invalidated the ones this file was silently inheriting.
     *
     * Vitest's defaults are 5 s per test and 10 s per hook. This file never named them, so the
     * suite ran on them while two files at a time had the machine to themselves. Three of its
     * ~8770 tests are not unit tests in the timing sense; they are whole-repository scans and one
     * heavy module load, and their wall clock is a function of how much of the machine is free:
     *
     *   - `settings/paretoRegistry.adoption.test.ts` reads every non-test `.ts`/`.tsx` under
     *     `apps/core/src` -- 1609 files, 22 MB -- plus 1111 more under `apps/web/src`, and runs a
     *     backtracking `[\s\S]{0,500}?` regex across all of it.
     *   - `tests/security/settings-control-plane-guards.spec.ts` walks `routes/`, `services/` and
     *     `settings/` and applies a case-insensitive DDL regex to every production module.
     *   - `tests/uconnector/setup-assistant.spec.ts` imports the 2607-line setup assistant, and
     *     with it the AI gateway, the connector service and the database config, inside `beforeAll`.
     *
     * Measured on an otherwise-busy dev host (2026-09-17): 2038 ms, 1011 ms and a 5647 ms file
     * against budgets of 5000, 5000 and 10000. At two workers that margin held. At eight it does
     * not, and the three CI failures that kept this branch red were exactly these: two `Test timed
     * out in 5000ms` and one `Failed Suite` -- a `beforeAll` that ran out of hook budget, which is
     * why the run reported three FAIL lines but only two failed tests and left 15 tests uncounted.
     * (`dev` itself was red for an unrelated reason on the same day: three TypeScript lanes losing
     * a five-second `flock` wait, which is what the rest of this branch fixes.)
     *
     * Nothing here weakens an assertion. A timeout is the harness refusing to wait, not a contract
     * returning a verdict: every one of these tests still executes in full and still has to pass.
     * What changed is only how long a contended machine is allowed to take to answer. 30 s is ~15x
     * the idle cost of the slowest of them, and still an order of magnitude under the 60 s this
     * package already allows itself in `vitest.integration.config.ts`; `packages/contracts`,
     * `packages/plugin-sdk` and `apps/plugin-runner` likewise name their own rather than inherit.
     */
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxConcurrency: 3,
    include: ['eval/**/*.test.ts', 'src/**/*.test.ts', 'src/**/*.spec.ts'],
    exclude: [
      'eval/**/*.integration.test.ts',
      'src/**/*.integration.test.ts',
      'src/**/*.integration.spec.ts',
      'src/tests/chat-api-contract.test.ts',
    ],
  },
})
