import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { coreEngineRuntimeAuthority } from '../../coreengine/runtimeAuthority'
import { receiveRedirectCurrentRunCommand } from './runtime/CommandInbox'
import { RunLeaseService } from './runtime/RunLeaseService'
import { WaitRequestService } from './runtime/WaitRequestService'
import {
  AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN,
  assertAgentRuntimeDurabilityAvailable,
} from './runtime/schemaReadiness'

/**
 * The durability gate must fence durable mechanics, not the product (TD-034).
 *
 * A readiness check used to sit on `canonicalAgentLoopStrategy.execute`. `canonical` is the only
 * loop strategy and that method is the single entry for every AI-employee turn — the
 * `ai_employee_chat_turn` job, `POST /api/ai-employees/tasks/:taskId/run`, and the chore runner.
 * `AGENT_RUNTIME_DURABILITY_ENABLED` is set in no environment and in no live process, so readiness
 * was permanently `activation_disabled` and every turn threw
 * `Agent runtime durability is unavailable: activation_disabled` before doing any work. Measured on
 * dev-preview: `POST /api/ai-employees/tasks/<id>/run` answered HTTP 400 with exactly that message.
 *
 * The protection is real, so this change relocated it instead of deleting it. Both halves are
 * pinned below:
 *
 *   1. the universal entry no longer fences, and
 *   2. each durable path that still names an unapplied P06–P11 relation or column fences itself.
 *
 * ## This suite deliberately touches no database
 *
 * `resolveAgentRuntimeSchemaReadiness` short-circuits to `activation_disabled` from the environment
 * alone, before it inspects anything, so the relocated fences can be driven for real with a database
 * handle that throws on any use — which is what `explodingDb()` below is. That is on purpose and it
 * is the point of the suite: `stepRecovery.integration.test.ts` **applies the three `DRAFT_*.sql`
 * migrations in its own setup**, creating the very schema whose absence is the defect, which is why
 * its green never revealed this outage. A suite that provisions the schema it is testing the absence
 * of measures its own fixture. This one creates no schema, applies no migration, opens no
 * connection, and is a plain `*.test.ts` so it runs in the ordinary CI lane rather than the
 * `*.integration.test.ts` set that `vitest.config.ts` excludes from every lane.
 */

/**
 * The loop body is out of scope here — this suite is about whether the entry lets a turn through at
 * all — so it is stubbed. Nothing else in this file imports it, and the durable modules below are
 * exercised for real.
 */
const loopMocks = vi.hoisted(() => ({
  executeCanonicalAgentLoop: vi.fn().mockResolvedValue({ status: 'completed' }),
}))
vi.mock('./runtime/loop', () => loopMocks)
// `index.ts` also re-exports the source adapters. They are irrelevant here and pulling their real
// module graph into a unit lane is slow enough to look like a hang.
vi.mock('./sources', () => ({
  getCanonicalAgentSourceAdapter: vi.fn(),
  canonicalAgentSourceAdapters: {},
  canonicalAgentChatAdapter: {},
  canonicalAgentChoreAdapter: {},
}))
vi.mock('./sources/task/adapter', () => ({ canonicalAgentTaskAdapter: {} }))

const CANONICAL_DIR = __dirname
const RUNTIME_DIR = join(CANONICAL_DIR, 'runtime')

function readSource(...segments: string[]): string {
  return readFileSync(resolve(CANONICAL_DIR, ...segments), 'utf8')
}

/** Strips comments so prose naming a symbol cannot satisfy or break a source pin. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/**
 * A database handle that fails on any use at all.
 *
 * Every relocated fence must refuse *before* it reaches the database, so a fence that works turns
 * this into an unused object. If a fence were removed, the code behind it would reach for a query
 * builder and this proxy would throw a different, clearly identifiable error — so the assertions
 * below cannot pass vacuously.
 */
function explodingDb(): never {
  return new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(
          `durability fence did not hold: the database was used (.${String(property)})`
        )
      },
    }
  ) as never
}

const ACTIVATION_DISABLED = {
  name: 'AgentRuntimeSchemaUnavailableError',
  code: 'AGENT_RUNTIME_SCHEMA_UNAVAILABLE',
  readiness: { reason: 'activation_disabled', ready: false },
}

describe('the universal loop entry no longer fences on durability', () => {
  it('runs the canonical loop for a turn even though durability is unavailable', async () => {
    // The environment this suite runs in is the environment production runs in: the activation
    // variable is unset, so readiness would resolve to `activation_disabled` if it were consulted.
    expect(process.env.AGENT_RUNTIME_DURABILITY_ENABLED).toBeUndefined()

    const { canonicalAgentLoopStrategy } = await import('.')
    const input = { tenantId: 'tenant-1', taskId: 'task-1' }

    await expect(canonicalAgentLoopStrategy.execute(input as never)).resolves.toEqual({
      status: 'completed',
    })
    expect(loopMocks.executeCanonicalAgentLoop).toHaveBeenCalledWith(input)
  }, 30_000)

  it('does not import the readiness gate into the strategy entry at all', () => {
    // A source pin rather than a behavioural one: re-adding the check on this entry disables the
    // whole product, so the regression has to be visible in the diff, not only at runtime.
    const source = stripComments(readSource('index.ts'))

    expect(source).not.toContain('resolveAgentRuntimeSchemaReadiness')
    expect(source).not.toContain('AgentRuntimeSchemaUnavailableError')
    expect(source).not.toContain('assertAgentRuntimeDurabilityAvailable')
  })

  it('still routes queued process-run jobs through the shared executor and same strategy entry', () => {
    // The worker and the temporary Demo request bridge share one semantic executor. Pin both seams:
    // the BullMQ adapter must call that executor, and the executor must still call strategy.execute.
    const workerSource = readFileSync(resolve(CANONICAL_DIR, '../../workers/factories/aiEmployeeWorkers.ts'), 'utf8')
    const processRun = workerSource.indexOf('export async function createAiEmployeeWorker')
    const executeSharedRun = workerSource.indexOf('executeAiEmployeeRunJob(job.data', processRun)
    const executorSource = readFileSync(
      resolve(CANONICAL_DIR, '../../services/AiEmployeeRunExecutor.ts'),
      'utf8'
    )
    const resolveStrategy = executorSource.indexOf('getAgentLoopStrategy(payload.versionId)')
    const executeStrategy = executorSource.indexOf('.execute(payload)', resolveStrategy)

    expect(processRun).toBeGreaterThanOrEqual(0)
    expect(executeSharedRun).toBeGreaterThan(processRun)
    expect(resolveStrategy).toBeGreaterThanOrEqual(0)
    expect(executeStrategy).toBeGreaterThan(resolveStrategy)
  })
})

describe('each durable path fences itself instead', () => {
  it('refuses to open a wait: agent_session_wait is not an applied relation', async () => {
    const service = new WaitRequestService(explodingDb())

    await expect(
      service.openWait({
        kind: 'timer',
        refs: {
          tenantId: 'tenant-1',
          sessionId: 'session-1',
          runId: 'run-1',
          stepId: null,
          callId: null,
        },
        payload: {},
        wakeAt: new Date(),
        expectedSessionVersion: 1,
      } as never)
    ).rejects.toMatchObject({
      ...ACTIVATION_DISABLED,
      path: 'WaitRequestService.openWait',
    })
  })

  it.each([
    'resolveWait',
    'resolveWaitAsSystem',
    'expireDueWaits',
    'cancelWaits',
    'listDueWakes',
    'listOpenWaitsByKind',
    'listSubprocessWaits',
    'listOpenWaits',
  ] as const)('refuses %s as well, so no wait method is a way around the fence', async (method) => {
    const service = new WaitRequestService(explodingDb())

    await expect(
      (service[method] as (input: unknown) => Promise<unknown>)({})
    ).rejects.toMatchObject({
      ...ACTIVATION_DISABLED,
      path: `WaitRequestService.${method}`,
    })
  })

  it.each(['renew', 'claimExpired', 'release'] as const)(
    'refuses RunLeaseService.%s: the lease columns are not applied',
    async (method) => {
      const service = new RunLeaseService(explodingDb())

      await expect(
        (service[method] as (input: unknown, now: Date | undefined, tenantId: string) => Promise<unknown>)({
          runId: 'run-1',
          owner: 'owner-1',
          generation: 1,
          expiresAt: new Date(),
        }, undefined, 'tenant-1')
      ).rejects.toMatchObject({ ...ACTIVATION_DISABLED, path: `RunLeaseService.${method}` })
    }
  )

  it('still allocates an in-memory lease identity, which the loop carries unconditionally', async () => {
    // `newLease` writes nothing and must NOT be fenced: `createRunRecord` calls it on the path every
    // turn takes. Fencing it would re-create the outage one level down.
    const lease = new RunLeaseService(explodingDb()).newLease('run-1', new Date(0))

    expect(lease.runId).toBe('run-1')
    expect(lease.generation).toBe(1)
    expect(typeof lease.owner).toBe('string')
  })

  it('refuses the P09 redirect receive path, which reads a wait row', async () => {
    await expect(
      receiveRedirectCurrentRunCommand({
        db: explodingDb(),
        tenantId: 'tenant-1',
        taskId: 'task-1',
        commentId: 'comment-1',
        userId: 'user-1',
        text: 'please do this instead',
      })
    ).rejects.toMatchObject({
      ...ACTIVATION_DISABLED,
      path: 'CommandInbox.receiveRedirectCurrentRunCommand',
    })
  })

  it('refuses the CoreEngine durable wait authority', async () => {
    await expect(
      coreEngineRuntimeAuthority.execute(explodingDb(), {
        type: 'runtime.wait.authorize',
        command: {},
      } as never)
    ).rejects.toMatchObject({
      ...ACTIVATION_DISABLED,
      path: 'CoreEngineRuntimeAuthority.runtime.wait.authorize',
    })
  })

  it('names the blocked path in the error, so an operator sees which mechanic refused', async () => {
    await expect(
      assertAgentRuntimeDurabilityAvailable({ db: explodingDb(), path: 'some.durable.path' })
    ).rejects.toThrow('Agent runtime durability is unavailable: activation_disabled')
    await expect(
      assertAgentRuntimeDurabilityAvailable({ db: explodingDb(), path: 'some.durable.path' })
    ).rejects.toThrow('some.durable.path')
  })

  it('logs the refusal under a fixed token an operator can grep for blind', async () => {
    // The outage this branch ends produced no searchable signature for three days. A refusal that
    // only reads well to someone who already suspects the feature is not observability.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      assertAgentRuntimeDurabilityAvailable({
        db: explodingDb(),
        path: 'WaitRequestService.openWait',
      })
    ).rejects.toThrow()

    expect(AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN).toBe('AGENT_RUNTIME_DURABILITY_REFUSED')
    expect(consoleError).toHaveBeenCalledTimes(1)
    const [line, detail] = consoleError.mock.calls[0] as [string, Record<string, unknown>]
    expect(line).toContain(AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN)
    expect(detail).toMatchObject({
      event: AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN,
      code: 'AGENT_RUNTIME_SCHEMA_UNAVAILABLE',
      durable_path: 'WaitRequestService.openWait',
      reason: 'activation_disabled',
      activation_env: 'AGENT_RUNTIME_DURABILITY_ENABLED',
    })

    consoleError.mockRestore()
  })
})

describe('the paths every task turn takes are fenced on applied columns only', () => {
  it('gates the subprocess reads behind the fence but not the scan that precedes them', () => {
    // `agent_session_pending_event` and `agent_session_context_block` are applied and are scanned on
    // every task iteration boundary; `agent_subprocess_result` / `agent_subprocess_dispatch` are
    // not applied at all. So the fence must sit between the two, not in front of the function.
    const source = stripComments(readSource('subprocess', 'resultPendingInput.ts'))

    const scan = source.indexOf("'agent_session_pending_event'")
    const fence = source.indexOf('materializePendingRows')
    const subprocessRead = source.indexOf("'agent_subprocess_result as result'")

    expect(scan).toBeGreaterThan(-1)
    expect(subprocessRead).toBeGreaterThan(scan)
    expect(source).toContain('assertAgentRuntimeDurabilityAvailable')
    expect(fence).toBeGreaterThan(-1)
  })

  it.each(['runtime/CommandInbox.ts', 'subprocess/resultPendingInput.ts'])(
    '%s no longer fences a task-loop boundary on an unapplied lease column',
    (file) => {
      // These two run on every iteration boundary and every terminalization of a task run. While
      // they named `lease_owner` / `lease_generation` / `lease_expires_at` they raised 42703 there,
      // so removing the outer gate alone would have left the task path broken. The applied fences —
      // `finished_at`, the session OCC fence, `FOR UPDATE` — are pinned as kept below.
      const source = stripComments(readSource(...file.split('/')))

      expect(source).not.toMatch(/'lease_(owner|generation|expires_at)'/)
      expect(source).not.toMatch(/\.lease_(owner|generation|expires_at)\b/)
      expect(source).toContain("'finished_at'")
      expect(source).toContain('forUpdate()')
    }
  )
})

describe('the withdrawal did not take the applied-column run guards with it', () => {
  // The guards themselves are exercised behaviourally in `runtime/runTerminalGuards.test.ts`.
  // What is pinned here is that the loop actually routes through them — a guard nothing calls is
  // the same outage in a different place.

  // Repointed by L1 (plan item 4.4): `updateRunStopState` and `updateSessionState` moved out of
  // `loop.ts` into `runtime/run/sessionRunState.ts`, bodies unchanged. Same writer, same three
  // assertions, new file. A/B-verified: replacing the `writeRunTerminalState` call in the new file
  // with a direct `updateTable('agent_session_run')` turns this red.
  it('routes the terminal write through the at-most-once guard', () => {
    const source = stripComments(
      readFileSync(join(RUNTIME_DIR, 'run', 'sessionRunState.ts'), 'utf8')
    )
    const start = source.indexOf('export async function updateRunStopState')
    const end = source.indexOf('\nexport async function updateSessionState')

    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = source.slice(start, end)

    expect(body).toContain('writeRunTerminalState({')
    // No unfenced fallback left behind next to it, and no unapplied column reintroduced.
    expect(body).not.toContain("updateTable('agent_session_run')")
    expect(body).not.toMatch(/lease_(owner|generation|expires_at)/)
  })

  it('routes the cancellation poll through the row-not-found guard', () => {
    const source = stripComments(readFileSync(join(RUNTIME_DIR, 'loopLifecycle.ts'), 'utf8'))
    const start = source.indexOf('async function throwIfRunCancelled')
    const end = source.indexOf('\nexport async function throwIfRunStopped', start + 1)

    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = source.slice(start, end)

    expect(body).toContain('readRunCancellationState({')
    expect(body).not.toContain("selectFrom('agent_session_run')")
    expect(body).not.toMatch(/lease_(owner|generation|expires_at)/)
  })
})
