import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { RUNNER_RPC_ROUTES } from '@sara/plugin-contracts'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { pluginRunnerInternalRoutes } from '../../routes/plugins-runner-internal'
import { sha256OfServiceToken } from '../internal-service/service-token'
import { MVP_LIGHT_PROBE_PLUGIN } from '../runner-host/release-bundle'

import { createRunnerServiceComposition, type RunnerServiceComposition } from './composition'
import { enqueueDevelopmentPluginRun, type EnqueuedDevelopmentRun } from './development-work'
import type { RunnerServiceEvent } from './rpc-service'

/**
 * TD-046 S3: the plugin runner as its OWN PROCESS, against Core's runner RPC on a real socket.
 *
 * The runner is the production artifact -- `apps/plugin-runner/dist/main.cjs`, built here by the
 * package's own `build-service.mjs` -- started with an explicit, filtered environment exactly like
 * PM2 starts it. It runs the real MVP-light probe in a real child process; `hold_ms` keeps that
 * child running long enough to act on it. What is proven:
 *
 * - SIGTERM drains: a running attempt finishes and commits, then the process exits 0;
 * - SIGTERM past the drain window cancels the attempt with `system_shutdown` and commits that;
 * - SIGKILL of the runner mid-invocation: Core settles the claim `lost` once the lease runs out
 *   (Core's lease sweep -- a dead runner never calls again);
 * - a Core restart mid-invocation: the runner kills the child, retries its outcome commit until the
 *   new Core answers, which refuses the forgotten claim (`lost`, nothing committed twice), and then
 *   the same runner process serves new work;
 * - a commit whose answer is lost on the wire is retried and Core replays its first answer
 *   (`commit_replayed`), settling the work exactly once.
 */
const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const RUNNER_ID = '00000000-0000-4000-8000-00000000d0aa'
const TOKEN = randomBytes(32).toString('base64url')
// Timing: every bound below is derived from the runner's configured lease/renewal/drain values plus
// SLACK_MS, and waits poll for the event with a ceiling instead of asserting a tight elapsed time.
// Measured 2026-09-28: on a loaded host the lease-expiry bound `elapsed > LEASE_MS - 600` failed at
// 2302 ms because the last renewal Core accepted was ~700 ms before the kill. The semantic check now
// reads the lease Core actually granted and asserts the loss never precedes it.
const LEASE_MS = 3_000
const RENEWAL_MS = 500
const DRAIN_MS = 10_000
const CANCEL_GRACE_MS = 5_000
const CORE_TIMEOUT_MS = 2_000
/** Scheduling slack for a load-saturated CI host. */
const SLACK_MS = 10_000
/** Ceiling for a step that is immediate on an idle host (claim, start, audit, child spawn). */
const STEP_CEILING_MS = 5_000 + SLACK_MS
/** A SIGTERM'd runner drains, then cancels, then exits: its commit lands inside this bound. */
const SHUTDOWN_CEILING_MS = DRAIN_MS + CANCEL_GRACE_MS + SLACK_MS
/**
 * A probe that must still be running when the test acts on it (the test acts right after the child
 * is observed running): the probe plugin's maximum `hold_ms`, inside the 30 s invocation deadline.
 */
const LONG_HOLD_MS = 20_000
const TEST_TIMEOUT_MS = 120_000

let buildDirectory = ''
let runnerBundle = ''
let scratchRoot = ''

beforeAll(async () => {
  await execFileAsync(process.execPath, ['build-bundle.mjs'], {
    cwd: resolve(REPOSITORY_ROOT, 'plugins', MVP_LIGHT_PROBE_PLUGIN.slug),
  })
  buildDirectory = await mkdtemp(join(tmpdir(), 'sara-runner-service-build-'))
  scratchRoot = await mkdtemp(join(tmpdir(), 'sara-runner-service-scratch-'))
  await execFileAsync(process.execPath, [
    resolve(REPOSITORY_ROOT, 'apps/plugin-runner/scripts/build-service.mjs'),
    buildDirectory,
  ])
  runnerBundle = join(buildDirectory, 'main.cjs')
}, 120_000)

afterAll(async () => {
  await rm(buildDirectory, { recursive: true, force: true })
  await rm(scratchRoot, { recursive: true, force: true })
})

interface CoreUnderTest {
  readonly app: FastifyInstance
  readonly composition: RunnerServiceComposition
  readonly events: RunnerServiceEvent[]
  readonly port: number
  close(): Promise<void>
}

const startCore = async (port = 0): Promise<CoreUnderTest> => {
  const events: RunnerServiceEvent[] = []
  const composition = createRunnerServiceComposition({
    sweepIntervalMs: 100,
    audit: { record: (event) => events.push(event) },
  })
  const app = Fastify({ logger: false })
  await app.register(pluginRunnerInternalRoutes, {
    service: composition.service,
    serviceTokenSha256: sha256OfServiceToken(TOKEN),
  })
  await app.listen({ host: '127.0.0.1', port })
  return {
    app,
    composition,
    events,
    port: (app.server.address() as AddressInfo).port,
    close: async () => {
      composition.close()
      await app.close()
    },
  }
}

interface RunnerUnderTest {
  readonly child: ChildProcess
  readonly lines: string[]
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

const startRunner = (port: number, overrides: Record<string, string> = {}): RunnerUnderTest => {
  // The complete environment, as PM2 hands it over with filter_env: nothing inherited.
  const child = spawn(process.execPath, [runnerBundle], {
    env: {
      NODE_ENV: 'production',
      PLUGIN_RUNNER_ID: RUNNER_ID,
      PLUGIN_RUNNER_CORE_BASE_URL: `http://127.0.0.1:${port}`,
      PLUGIN_RUNNER_CORE_TOKEN: TOKEN,
      PLUGIN_RUNNER_BUNDLE_ROOT: resolve(REPOSITORY_ROOT, 'plugins'),
      PLUGIN_RUNNER_SCRATCH_ROOT: scratchRoot,
      PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS: '1',
      PLUGIN_RUNNER_IDLE_POLL_MS: '100',
      PLUGIN_RUNNER_CORE_TIMEOUT_MS: String(CORE_TIMEOUT_MS),
      PLUGIN_RUNNER_LEASE_DURATION_MS: String(LEASE_MS),
      PLUGIN_RUNNER_LEASE_RENEWAL_MS: String(RENEWAL_MS),
      PLUGIN_RUNNER_DRAIN_TIMEOUT_MS: String(DRAIN_MS),
      PLUGIN_RUNNER_CANCEL_GRACE_MS: String(CANCEL_GRACE_MS),
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const lines: string[] = []
  let buffered = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8')
    const parts = buffered.split('\n')
    buffered = parts.pop() ?? ''
    lines.push(...parts.filter((line) => line !== ''))
  })
  child.stderr?.resume()
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once('exit', (code, signal) => done({ code, signal }))
  )
  runners.push(child)
  return { child, lines, exited }
}

const runners: ChildProcess[] = []
const cores: CoreUnderTest[] = []
const orphans: number[] = []

afterEach(async () => {
  for (const child of runners.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  for (const pid of orphans.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  for (const core of cores.splice(0)) await core.close().catch(() => undefined)
})

const waitFor = async <T>(
  probe: () => T | null | undefined | false,
  timeoutMs: number,
  what: string
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== null && value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

const childrenOf = async (pid: number): Promise<number[]> => {
  const text = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '')
  return text
    .split(/\s+/u)
    .filter((value) => value !== '')
    .map(Number)
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Enqueues a probe run holding for `holdMs` and waits until its child process runs. */
const runningProbe = async (
  core: CoreUnderTest,
  runner: RunnerUnderTest,
  holdMs: number
): Promise<{ enqueued: EnqueuedDevelopmentRun; attemptId: string; childPid: number }> => {
  const enqueued = await enqueueDevelopmentPluginRun(
    core.composition.queue,
    MVP_LIGHT_PROBE_PLUGIN,
    { hold_ms: holdMs }
  )
  const issued = await waitFor(
    () => core.events.find((event) => event.type === 'runner_rpc.claim_issued'),
    STEP_CEILING_MS,
    'the runner to claim'
  )
  const { attemptId } = issued as { attemptId: string }
  await waitFor(
    () => core.composition.service.registry.get(attemptId)?.state === 'running',
    STEP_CEILING_MS,
    'the attempt to run'
  )
  // The supervisor awaits its `attempt.started` audit before it commits; a Core that vanished
  // while that call was in flight would end the attempt as a runner failure, not a commit.
  await waitFor(
    () =>
      core.events.some(
        (event) =>
          event.type === 'runner.audit' &&
          event.attemptId === attemptId &&
          event.event === 'attempt.started'
      ),
    STEP_CEILING_MS,
    'the started audit to reach Core'
  )
  const runnerPid = runner.child.pid as number
  const pid = await (async () => {
    const deadline = Date.now() + STEP_CEILING_MS
    for (;;) {
      const children = await childrenOf(runnerPid)
      if (children.length > 0) return children[0] as number
      if (Date.now() > deadline) throw new Error('Timed out waiting for the plugin child.')
      await new Promise((r) => setTimeout(r, 25))
    }
  })()
  orphans.push(pid)
  return { enqueued, attemptId, childPid: pid }
}

const settledWithin = <T>(promise: Promise<T>, timeoutMs: number): Promise<T | 'timeout'> =>
  Promise.race([promise, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), timeoutMs))])

describe('plugin runner as its own process (TD-046 S3)', () => {
  it(
    'SIGTERM drains a running attempt, commits it and exits 0',
    async () => {
      const core = await startCore()
      cores.push(core)
      const runner = startRunner(core.port)
      const { enqueued } = await runningProbe(core, runner, 1_500)
      runner.child.kill('SIGTERM')
      const settled = await settledWithin(enqueued.settled, SHUTDOWN_CEILING_MS)
      expect(settled).not.toBe('timeout')
      if (settled === 'timeout' || settled.status !== 'committed') throw new Error('not committed')
      expect(settled.runnerId).toBe(RUNNER_ID)
      expect(settled.completion.attemptState).toBe('succeeded')
      expect(settled.completion.result).toMatchObject({ echoed_input: { hold_ms: 1_500 } })
      expect(await runner.exited).toEqual({ code: 0, signal: null })
      const stopped = runner.lines
        .map((line) => JSON.parse(line))
        .find((l) => l.event === 'runner_stopped')
      expect(stopped).toMatchObject({ drained: true, cancelled: false, forced: false })
      expect(runner.lines.some((line) => line.includes('runner_identity_gap'))).toBe(true)
    },
    TEST_TIMEOUT_MS
  )

  it(
    'SIGTERM past the drain window cancels the attempt with system_shutdown and commits that',
    async () => {
      const core = await startCore()
      cores.push(core)
      const runner = startRunner(core.port, { PLUGIN_RUNNER_DRAIN_TIMEOUT_MS: '300' })
      const { enqueued, childPid } = await runningProbe(core, runner, LONG_HOLD_MS)
      runner.child.kill('SIGTERM')
      const settled = await settledWithin(enqueued.settled, 300 + CANCEL_GRACE_MS + SLACK_MS)
      if (settled === 'timeout' || settled.status !== 'committed') throw new Error('not committed')
      expect(settled.completion.attemptState).toBe('cancelled')
      expect(settled.completion.cancellationReason).toBe('system_shutdown')
      expect(await runner.exited).toEqual({ code: 0, signal: null })
      await waitFor(() => !alive(childPid), STEP_CEILING_MS, 'the plugin child to be gone')
    },
    TEST_TIMEOUT_MS
  )

  it(
    'SIGKILL of the runner mid-invocation: Core reports the claim lost once the lease ran out',
    async () => {
      const core = await startCore()
      cores.push(core)
      const runner = startRunner(core.port)
      const { enqueued, attemptId } = await runningProbe(core, runner, LONG_HOLD_MS)
      const entry = core.composition.service.registry.get(attemptId)
      if (entry === null) throw new Error('no claim entry')
      const killedAt = Date.now()
      runner.child.kill('SIGKILL')
      expect((await runner.exited).signal).toBe('SIGKILL')
      // The runner is dead, so the lease Core granted last is final from here on. A renewal still in
      // flight at the kill may have landed after it, hence the renewal/Core-timeout allowance.
      const grantedUntil = entry.leaseExpiresAt.getTime()
      expect(grantedUntil).toBeGreaterThan(killedAt)
      expect(grantedUntil).toBeLessThanOrEqual(killedAt + LEASE_MS + CORE_TIMEOUT_MS + SLACK_MS)
      // Ordering, not elapsed time: poll until Core reports the claim lost, and fail the moment it
      // is lost while the granted lease has not yet run out.
      let lostEarly = false
      await waitFor(
        () => {
          const lost = entry.state === 'lost'
          if (lost && Date.now() < grantedUntil) lostEarly = true
          return lost
        },
        grantedUntil - Date.now() + SLACK_MS,
        'Core to report the claim lost'
      )
      expect(lostEarly).toBe(false)
      expect(Date.now()).toBeGreaterThanOrEqual(grantedUntil)
      const settled = await settledWithin(enqueued.settled, STEP_CEILING_MS)
      expect(settled).toEqual({ status: 'lost', attemptId, runnerId: RUNNER_ID })
      expect(core.composition.service.registry.get(attemptId)?.state).toBe('lost')
      expect(core.events).toContainEqual(
        expect.objectContaining({ type: 'runner_rpc.claim_settled', attemptId, state: 'lost' })
      )
    },
    TEST_TIMEOUT_MS
  )

  it(
    'a Core restart mid-invocation kills the child, the retried commit is refused as lost, and the runner serves new work',
    async () => {
      const first = await startCore()
      const port = first.port
      const runner = startRunner(port)
      const { attemptId, childPid } = await runningProbe(first, runner, LONG_HOLD_MS)
      await first.close()
      // Down for longer than a renewal interval. Under load the renewal may also land on the new
      // Core instead; both paths end in the same refusal and the same lost claim.
      await new Promise((r) => setTimeout(r, RENEWAL_MS * 2 + 200))
      const second = await startCore(port)
      cores.push(second)
      await waitFor(
        () => !alive(childPid),
        LEASE_MS + CANCEL_GRACE_MS + SLACK_MS,
        'the plugin child to be killed'
      )
      await waitFor(
        () => runner.lines.some((line) => line.includes('"runner_claim_lost"')),
        LEASE_MS + CORE_TIMEOUT_MS * 2 + SLACK_MS,
        'the runner to report the claim lost'
      ).catch((error: Error) => {
        throw new Error(`${error.message}\n${runner.lines.join('\n')}`)
      })
      // The commit was retried until the new Core answered, and the new Core -- which never issued
      // this claim -- refused it instead of committing anything.
      expect(second.events).toContainEqual({
        type: 'runner_rpc.claim_rejected',
        route: 'commitOutcome',
        attemptId,
        reason: 'unknown_attempt',
      })
      expect(second.events.some((event) => event.type === 'runner_rpc.claim_settled')).toBe(false)

      const next = await enqueueDevelopmentPluginRun(
        second.composition.queue,
        MVP_LIGHT_PROBE_PLUGIN,
        { after_restart: true }
      )
      const settled = await settledWithin(next.settled, STEP_CEILING_MS + SLACK_MS)
      if (settled === 'timeout' || settled.status !== 'committed') throw new Error('not committed')
      expect(settled.completion.attemptState).toBe('succeeded')
      runner.child.kill('SIGTERM')
      expect(await runner.exited).toEqual({ code: 0, signal: null })
    },
    TEST_TIMEOUT_MS
  )

  it(
    'a commit whose answer is lost is retried and replayed: the work settles exactly once',
    async () => {
      const core = await startCore()
      cores.push(core)
      // A loopback relay that drops the connection after Core has answered the FIRST commit.
      let droppedCommits = 0
      const relay: Server = createServer((incoming, outgoing) => {
        const forward = httpRequest(
          {
            host: '127.0.0.1',
            port: core.port,
            path: incoming.url,
            method: incoming.method,
            headers: incoming.headers,
            agent: false,
          },
          (answer) => {
            const chunks: Buffer[] = []
            answer.on('data', (chunk: Buffer) => chunks.push(chunk))
            answer.on('end', () => {
              if (incoming.url === RUNNER_RPC_ROUTES.commitOutcome && droppedCommits === 0) {
                droppedCommits += 1
                incoming.socket.destroy()
                return
              }
              outgoing.writeHead(answer.statusCode ?? 502, answer.headers)
              outgoing.end(Buffer.concat(chunks))
            })
          }
        )
        incoming.pipe(forward)
      })
      await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r))
      try {
        const runner = startRunner((relay.address() as AddressInfo).port)
        const enqueued = await enqueueDevelopmentPluginRun(
          core.composition.queue,
          MVP_LIGHT_PROBE_PLUGIN,
          { replay: true }
        )
        const settled = await settledWithin(enqueued.settled, STEP_CEILING_MS + SLACK_MS)
        if (settled === 'timeout' || settled.status !== 'committed')
          throw new Error('not committed')
        expect(settled.completion.attemptState).toBe('succeeded')
        // Core settled on the first delivery; the runner only learns of it through the retry.
        await waitFor(
          () => runner.lines.some((line) => line.includes('"runner_attempt_committed"')),
          STEP_CEILING_MS,
          'the runner to see its commit'
        )
        expect(droppedCommits).toBe(1)
        expect(core.events.filter((e) => e.type === 'runner_rpc.commit_replayed')).toHaveLength(1)
        expect(core.events.filter((e) => e.type === 'runner_rpc.claim_settled')).toHaveLength(1)
        runner.child.kill('SIGTERM')
        expect((await runner.exited).code).toBe(0)
      } finally {
        await new Promise((r) => relay.close(r))
      }
    },
    TEST_TIMEOUT_MS
  )
})
