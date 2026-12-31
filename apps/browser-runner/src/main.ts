import { createHash } from 'node:crypto'

import { defaultChromiumSandbox, loadChromium } from './browse'
import { EgressPolicy } from './egress-policy'
import { BROWSER_RUNNER_READY_LINE } from './protocol'
import { startBrowserRunnerServer } from './server'

/**
 * Browser runner process entry. Spawned and supervised by Core (BrowserRunnerSupervisor) with a
 * minimal environment: no database URL, no provider keys, no Supabase credentials. The only
 * credential is this process's own service token, which is hashed and removed from the
 * environment before Chromium (or anything else) is started.
 */
async function main(): Promise<void> {
  const socketPath = process.env.SARA_BROWSER_RUNNER_SOCKET
  const token = process.env.SARA_BROWSER_RUNNER_TOKEN
  delete process.env.SARA_BROWSER_RUNNER_TOKEN
  // Never let an inherited variable re-enable the loopback proxy bypass.
  delete process.env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK
  if (!socketPath || !token || token.length < 43) {
    process.stderr.write('browser-runner: socket path and service token are required\n')
    process.exit(78)
  }
  const blockedHostnames = (process.env.SARA_BROWSER_RUNNER_BLOCKED_HOSTNAMES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  const server = await startBrowserRunnerServer({
    socketPath,
    tokenSha256: createHash('sha256').update(token, 'utf8').digest(),
    deps: {
      chromium: loadChromium(),
      policy: new EgressPolicy({ blockedHostnames }),
      chromiumSandbox: defaultChromiumSandbox(),
    },
  })

  const shutdown = (): void => {
    void server.close().finally(() => process.exit(0))
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  // Core holds our stdin open; when Core goes away (crash, restart), the runner goes with it.
  process.stdin.on('end', shutdown)
  process.stdin.on('close', shutdown)
  process.stdin.resume()

  process.stdout.write(`${BROWSER_RUNNER_READY_LINE}\n`)
}

main().catch((error: unknown) => {
  process.stderr.write(
    `browser-runner: failed to start: ${error instanceof Error ? error.message : 'unknown'}\n`
  )
  process.exit(1)
})
