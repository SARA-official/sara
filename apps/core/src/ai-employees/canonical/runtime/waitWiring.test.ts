import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { buildChoreOriginSessionWakePatch } from './loopLifecycle'

const loopSource = readFileSync(resolve(__dirname, 'loop.ts'), 'utf8')
const triggerSource = readFileSync(resolve(__dirname, '../../agentTrigger.ts'), 'utf8')
const waitRuntimeSource = readFileSync(resolve(__dirname, 'WaitRequestRuntime.ts'), 'utf8')
const loopLifecycleSource = readFileSync(resolve(__dirname, 'loopLifecycle.ts'), 'utf8')
const runtimeAuthoritySource = readFileSync(
  resolve(__dirname, '../../../coreengine/runtimeAuthority.ts'),
  'utf8'
)
const replayRouteSource = readFileSync(
  resolve(__dirname, '../../../routes/agent-session-events.ts'),
  'utf8'
)

describe('P07 productive wiring contracts', () => {
  it('routes scheduled timers through runtime mechanics and model-selected waits through CoreEngine', () => {
    const calls = loopSource.match(/await parkCanonicalSessionForWait\(\{/g) ?? []
    expect(calls).toHaveLength(2)
    // Counted against code only. The generic canonical timer path stays singular; the one new
    // dependency path is exact-opt-in Research child routing, not a model-selected wait.
    const loopCode = loopSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    expect(loopCode.match(/kind: 'human_question'/g) ?? []).toHaveLength(0)
    // The only runtime producer is the server-bound Evidence Research child. User-selected
    // `task_wait` remains on its existing CoreEngine authority path below.
    expect(loopCode.match(/kind: 'dependency'/g) ?? []).toHaveLength(1)
    expect(loopCode.match(/kind: 'timer'/g)).toHaveLength(1)
    expect(loopSource).toContain("toolCall.name === 'person_question_ask'")
    expect(loopSource).toContain("toolCall.name === 'task_wait'")
    expect(runtimeAuthoritySource).toContain("kind: 'human_question'")
    expect(runtimeAuthoritySource).toContain("kind: 'dependency'")
    expect(loopSource).toContain('CoreEngine authority already committed')
    expect(loopSource).toContain('typed CoreEngine authority owns the durable stop transaction')
  })

  it('parks only the exact opted-in Research child on its bound WorkPlanner dependency', () => {
    const loopCode = loopSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    const parkStart = loopCode.indexOf('const parkEvidenceResearchChildForWorkPlanner')
    const parkEnd = loopCode.indexOf('const {', parkStart)
    const childPark = loopCode.slice(parkStart, parkEnd)
    const optedInStart = loopCode.indexOf('const isEvidenceResearchChildOptedIn')
    const optedInEnd = loopCode.indexOf('const parseEvidenceResearchChildHandoff', optedInStart)
    const optedIn = loopCode.slice(optedInStart, optedInEnd)
    const userWaitStart = loopCode.indexOf(
      "if (!toolResultIsError && toolCall.name === 'task_wait')"
    )
    const userWaitEnd = loopCode.indexOf('if (', userWaitStart + 8)
    const userWait = loopCode.slice(userWaitStart, userWaitEnd)

    expect(parkStart).toBeGreaterThan(-1)
    expect(childPark).toContain("kind: 'dependency'")
    expect(childPark).toContain('workplannerDependencyFence')
    expect(childPark).toContain('sara.agent-session-wait.workplanner-dependency.v1')
    expect(childPark).toContain('child_session_id: state.session.id')
    expect(childPark).toContain('child_run_id: state.run.id')
    expect(optedIn).toContain("sourceRuntime.sourceType !== 'research'")
    expect(optedIn).toContain("sourceRuntime.sourceEntityType !== 'agent_subprocess_dispatch'")
    expect(optedIn).toContain('dispatch.allowed_tools_json.includes')
    expect(optedIn).toContain('selectors.length === 1')
    expect(userWait).not.toContain('parkCanonicalSessionForWait')

    const park = loopLifecycleSource.slice(
      loopLifecycleSource.indexOf('export async function parkCanonicalSessionForWait'),
      loopLifecycleSource.indexOf('async function resolveDurableWait')
    )
    expect(park.indexOf("selectFrom('workplanner_run')")).toBeGreaterThan(-1)
    expect(park.indexOf("selectFrom('workplanner_run')")).toBeLessThan(
      park.indexOf("selectFrom('agent_session')")
    )
    expect(park).toContain("outcome: 'already_terminal'")
  })

  it('does not yield or park when ask/wait authority execution failed', () => {
    for (const toolName of ['person_question_ask', 'task_wait']) {
      expect(loopSource).toContain(
        `!execution.toolResultIsError &&\n            execution.toolCall.name === '${toolName}'`
      )
      expect(loopSource).toContain(`!toolResultIsError && toolCall.name === '${toolName}'`)
    }
  })

  it('terminalizes a run at most once, on applied columns', () => {
    // Was: "only while the exact generation lease is still live". The durable run lease was
    // withdrawn because `lease_owner` / `lease_generation` / `lease_expires_at` exist only in
    // `supabase/migrations/DRAFT_*.sql`, so this pin had been describing code that no longer
    // existed and was red on `dev`. What the terminal write must still do — refuse a second
    // terminalization via `finished_at is null` plus a zero-row check — is unchanged and now lives
    // in `runTerminalGuards.ts`, where it is exercised behaviourally in `runTerminalGuards.test.ts`.
    //
    // Repointed by L1 (plan item 4.4): `updateRunStopState` and `updateSessionState` moved out of
    // `loop.ts` into `run/sessionRunState.ts` with unchanged bodies. The pin asserts the same
    // three things about the same writer; only the file moved. A/B-verified against the new file:
    // replacing the `writeRunTerminalState` call with a direct `updateTable('agent_session_run')`
    // turns both the positive and the negative assertion red.
    const sessionRunStateSource = readFileSync(resolve(__dirname, 'run/sessionRunState.ts'), 'utf8')
    const stopWriter = sessionRunStateSource.slice(
      sessionRunStateSource.indexOf('export async function updateRunStopState'),
      sessionRunStateSource.indexOf('export async function updateSessionState')
    )
    expect(stopWriter).toContain('writeRunTerminalState({')
    // No SQL predicate on an unapplied column. (The surrounding prose names those columns on
    // purpose, to explain the withdrawal, so this matches the statement form rather than the text.)
    expect(stopWriter).not.toMatch(/\.where\('lease_(owner|generation|expires_at)'/)
    expect(stopWriter).not.toContain("updateTable('agent_session_run')")
  })

  it('recovers interrupted steps, consumes due waits, then runs the normal dispatcher', () => {
    const recovery = triggerSource.indexOf('await recoverInterruptedAgentRunSteps')
    const sweep = triggerSource.indexOf('await processDueAgentSessionWaits')
    const dispatch = triggerSource.indexOf('await processAiEmployeeHeartbeatPage(input)', sweep)
    expect(recovery).toBeGreaterThan(-1)
    expect(sweep).toBeGreaterThan(recovery)
    expect(dispatch).toBeGreaterThan(sweep)
    expect(triggerSource).toContain("skippedReason: 'session_wait_open'")
    // Two dispatch-key constructions: the retired-task-aware wake path builds its key conditionally
    // (issue 1961), the normal dispatcher assigns it directly. The pin counts call sites, not a spelling.
    expect(triggerSource.match(/buildRuntimeDispatchKey\(\{/g)).toHaveLength(2)
  })

  it('orders P06 recovery before P07 wait transitions and P08 post-commit ordered replay', () => {
    const recovery = triggerSource.indexOf('await recoverInterruptedAgentRunSteps')
    const sweep = triggerSource.indexOf('await processDueAgentSessionWaits')
    const heartbeat = triggerSource.indexOf('await processAiEmployeeHeartbeatPage(input)', sweep)
    const transition = waitRuntimeSource.indexOf('await service.resolveWait')
    const durableEvent = waitRuntimeSource.indexOf('await persistEvent(', transition)
    const transactionReturn = waitRuntimeSource.indexOf('return { result, events }', durableEvent)
    const postCommitFanout = waitRuntimeSource.indexOf(
      'await fanoutRuntimeEvent',
      transactionReturn
    )

    expect(recovery).toBeGreaterThan(-1)
    expect(sweep).toBeGreaterThan(recovery)
    expect(heartbeat).toBeGreaterThan(sweep)
    expect(transition).toBeGreaterThan(-1)
    expect(durableEvent).toBeGreaterThan(transition)
    expect(transactionReturn).toBeGreaterThan(durableEvent)
    expect(postCommitFanout).toBeGreaterThan(transactionReturn)
    expect(replayRouteSource).toContain(".where('sequence', 'is not', null)")
    expect(replayRouteSource).toContain(".orderBy('sequence', 'asc')")
  })

  it('locks the parked session before its run and pending wake cause', () => {
    const parkStart = loopLifecycleSource.indexOf(
      'export async function parkCanonicalSessionForWait'
    )
    const parkEnd = loopLifecycleSource.indexOf('async function resolveDurableWait', parkStart)
    const park = loopLifecycleSource.slice(parkStart, parkEnd)
    const sessionLock = park.indexOf(".selectFrom('agent_session')")
    const forUpdate = park.indexOf('.forUpdate()', sessionLock)
    const runWrite = park.indexOf('await updateRunStopState', forUpdate)
    const causeWrite = park.indexOf(".insertInto('agent_session_pending_event')", runWrite)

    expect(sessionLock).toBeGreaterThan(-1)
    expect(forUpdate).toBeGreaterThan(sessionLock)
    expect(runWrite).toBeGreaterThan(forUpdate)
    expect(causeWrite).toBeGreaterThan(runWrite)
    expect(park).toContain('lockedSession.next_recheck_at')
    expect(park).not.toContain('params.state.session.next_recheck_at')
  })

  it('terminalizes chores and schedules their origin wake in one canonical lock order', () => {
    const finalizeStart = loopLifecycleSource.indexOf('export async function finalizeChoreState')
    const finalizeEnd = loopLifecycleSource.indexOf(
      'export async function markChoreInProgress',
      finalizeStart
    )
    const finalize = loopLifecycleSource.slice(finalizeStart, finalizeEnd)
    const transaction = finalize.indexOf('params.db.transaction().execute')
    const sessionLock = finalize.indexOf(".selectFrom('agent_session')", transaction)
    const choreLock = finalize.indexOf(".selectFrom('ai_chore')", sessionLock)
    const choreWrite = finalize.indexOf(".updateTable('ai_chore')", choreLock)
    const causeLookup = finalize.indexOf(".selectFrom('agent_session_pending_event')", choreWrite)
    const causeWrite = finalize.indexOf(".insertInto('agent_session_pending_event')", causeLookup)
    const scheduleWrite = finalize.indexOf(".updateTable('agent_session')", causeWrite)

    expect(transaction).toBeGreaterThan(-1)
    expect(sessionLock).toBeGreaterThan(transaction)
    expect(choreLock).toBeGreaterThan(sessionLock)
    expect(choreWrite).toBeGreaterThan(choreLock)
    expect(causeLookup).toBeGreaterThan(choreWrite)
    expect(causeWrite).toBeGreaterThan(causeLookup)
    expect(scheduleWrite).toBeGreaterThan(causeWrite)
    expect(finalize).toContain('const dedupeKey = `ai_chore:${params.chore.id}:${params.outcome}`')
    expect(finalize).toContain('if (existingCause) return')
    expect(finalize).not.toContain(".where('processed_at', 'is', null)")
  })

  it.each([
    ['done', 'yielding', true],
    ['failed', 'yielding', true],
    ['escalated', 'yielding', true],
    ['completed', undefined, true],
    ['cancelled', undefined, false],
    ['paused', undefined, false],
  ] as const)('keeps a Chore-origin wake reachable after %s', (status, successor, scheduled) => {
    const now = new Date('2026-09-28T12:00:00.000Z')
    const patch = buildChoreOriginSessionWakePatch({
      status,
      nextRecheckAt: null,
      activeRunId: null,
      lockStatus: 'idle',
      now,
    })
    expect(patch.next_recheck_at).toEqual(scheduled ? now : null)
    expect(patch.status).toBe(successor)
    if (successor) expect(patch.decision_state).toBe('wake_successor_pending')
  })

  it('preserves an earlier origin schedule and processing lock while a run is active', () => {
    const earlier = new Date('2026-09-28T11:00:00.000Z')
    const patch = buildChoreOriginSessionWakePatch({
      status: 'active',
      nextRecheckAt: earlier,
      activeRunId: 'active-run',
      lockStatus: 'processing',
      now: new Date('2026-09-28T12:00:00.000Z'),
    })
    expect(patch).toMatchObject({ next_recheck_at: earlier, lock_status: 'processing' })
  })
})
