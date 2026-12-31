import { runPluginProbeOnce } from '../plugins/runner-host'

/**
 * Runs the MVP-light probe plugin once, without booting Core.
 *
 * The Core route (`POST /api/plugins/runner-host/invocations`) is the product path; this script is
 * the same composition with the HTTP layer removed, so the plugin platform can be exercised on a
 * checkout that has no database or auth configured.
 *
 *   pnpm -C apps/core plugins:probe
 *
 * The plugin bundle must be built first: `pnpm -C plugins/mvp-light-probe build`.
 */
const main = async (): Promise<void> => {
  const run = await runPluginProbeOnce({
    triggered_at: new Date().toISOString(),
    triggered_by: 'plugin-probe-smoke',
  })
  process.stdout.write(`${JSON.stringify(run, null, 2)}\n`)
  const completed = run.outcome.status === 'completed'
  const succeeded = completed && run.outcome.completion.attemptState === 'succeeded'
  if (!succeeded) {
    process.stdout.write('Plugin invocation did not succeed.\n')
    process.exitCode = 1
  }
}

void main().catch((error: unknown) => {
  process.stdout.write(`${error instanceof Error ? error.stack : String(error)}\n`)
  process.exitCode = 1
})
