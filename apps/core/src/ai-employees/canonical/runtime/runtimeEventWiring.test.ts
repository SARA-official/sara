import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import {
  createRuntimeEventFanoutErrorReporter,
  createTerminalRuntimeEventWriter,
  fanoutRuntimeEvent,
} from './emitRuntimeEvent'
import type { AnyRuntimeEventDraft, RuntimeEventEnvelope } from './runtimeEvents'

const fanoutState = vi.hoisted(() => ({
  activities: [] as Record<string, unknown>[],
  realtime: [] as Record<string, unknown>[],
}))

vi.mock('../../../services/ActivityEventService', () => ({
  activityEventService: {
    emitActivityEventBestEffort: async (event: Record<string, unknown>) => {
      fanoutState.activities.push(event)
    },
  },
}))

vi.mock('../../../services/TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: (event: Record<string, unknown>) => {
    fanoutState.realtime.push(event)
  },
}))

import {
  createRuntimeEventDualWriteFanout,
  RUNTIME_EVENT_DUAL_WRITE_REMOVAL_GATE,
  RUNTIME_EVENT_LEGACY_QUARANTINE,
} from './runtimeEventDualWrite'

function fakeDb(sourceEntityType = 'task'): Kysely<Database> {
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.where = () => chain
  chain.executeTakeFirst = async () => ({
    source_entity_type: sourceEntityType,
    source_entity_id: 'source-1',
  })
  return { selectFrom: () => chain } as unknown as Kysely<Database>
}

function toolEvent(): RuntimeEventEnvelope<'tool.completed'> {
  return {
    event_id: 'event-1',
    tenant_id: 'tenant-1',
    session_id: 'session-1',
    run_id: 'run-1',
    step_id: 'step-1',
    sequence: '7',
    expected_next_within_ms: 45_000,
    type: 'tool.completed',
    occurred_at: '2026-08-14T12:00:00.000Z',
    payload_json: {
      status_key: 'completed',
      tool_key: 'task_update',
      tool_call_id: 'call-1',
      duration_ms: 125,
    },
  }
}

describe('P08 dual-write and lifecycle wiring contracts', () => {
  beforeEach(() => {
    fanoutState.activities = []
    fanoutState.realtime = []
  })

  it('dual-writes one persisted envelope through the canonical mapping without payload leakage', async () => {
    const fanout = createRuntimeEventDualWriteFanout(fakeDb(), {
      sourceType: 'task',
      userId: 'user-1',
      hatId: 'hat-1',
      isExternalSideEffect: () => true,
    })
    const event = toolEvent()

    await fanout.publishRealtime?.(event)
    await fanout.recordActivity?.(event)

    expect(fanoutState.realtime).toHaveLength(1)
    expect(fanoutState.realtime[0]).toMatchObject({
      kind: 'task.runtime.changed',
      source: 'agent.runtime.event.dual_write',
      payload: {
        event_id: 'event-1',
        sequence: '7',
        event_type: 'tool.completed',
        expected_next_within_ms: 45_000,
      },
    })
    expect(fanoutState.activities).toHaveLength(1)
    expect(fanoutState.activities[0]).toMatchObject({
      eventType: 'tool.execution.completed',
      sessionId: 'session-1',
      metadata: {
        runtime_event_id: 'event-1',
        runtime_event_sequence: '7',
        tool_name: 'task_update',
      },
    })
    const serialized = JSON.stringify([fanoutState.realtime, fanoutState.activities])
    expect(serialized).not.toMatch(/prompt|credential|full_result|raw_result/i)
  })

  it('starts both fanout stages independently and reports deferred rejection on its original envelope', async () => {
    let rejectRealtime!: (error: Error) => void
    let releaseActivity!: () => void
    const realtime = new Promise<void>((_resolve, reject) => { rejectRealtime = reject })
    const activity = new Promise<void>((resolve) => { releaseActivity = resolve })
    const event = toolEvent()
    const seen: RuntimeEventEnvelope[] = []
    const report = vi.fn()
    const pending = fanoutRuntimeEvent(event, {
      fanout: {
        publishRealtime: (committed) => { seen.push(committed); return realtime },
        recordActivity: (committed) => { seen.push(committed); return activity },
      },
      onFanoutError: report,
    })

    // Neither transport has finished, but both have received the exact committed envelope.
    expect(seen).toEqual([event, event])
    expect(seen.every((delivered) => delivered === event)).toBe(true)
    rejectRealtime(new Error('deferred transport failure'))
    releaseActivity()
    await pending
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(expect.any(Error), {
      stage: 'publishRealtime', eventId: event.event_id,
    })
  })

  it('leaves non-task consumers unchanged by skipping the task realtime channel', async () => {
    const fanout = createRuntimeEventDualWriteFanout(fakeDb('chore'))
    await fanout.publishRealtime?.(toolEvent())

    expect(fanoutState.realtime).toEqual([])
  })

  // Repointed by L1 (plan item 4.4): `emitRunTerminal` moved out of `loop.ts` into
  // `run/terminalEvents.ts` unchanged, and the closure's captures became named parameters
  // (`sourceRuntime.sourceType` -> `params.sourceType`, `state.session.id` -> `params.sessionId`).
  // The pin asserts the same three things about the same code; only the file and the identifiers
  // moved. Each assertion was A/B-verified against the new file: reordering the two drafts,
  // deleting the non-chat condition, and dropping `params.runId` from the dedup id each turn it
  // red on its own.
  it('emits a truly terminal non-chat session event after its run with run-scoped dedup', () => {
    const terminalSource = readFileSync(resolve(__dirname, 'run/terminalEvents.ts'), 'utf8')
    // Repointed by plan item 7.4: the per-status draft construction moved out of
    // `emitRunTerminal` into the `runTerminalDraft` helper directly above it, so slicing from
    // `const emitRunTerminal` no longer covers the drafts this pin is about. The slice now starts
    // at the helper.
    //
    // Re-verified by mutation rather than assumed inert, and one of those mutations corrected this
    // comment: deleting the non-chat condition turns this red, but changing the session draft from
    // `push` to `unshift` did **not** -- this pin reads source *text*, and `unshift` leaves the two
    // literals in the same textual order while reversing the emitted order. The `push` assertion
    // below closes that hole. The ordering invariant still has no behavioural test; the harness in
    // `replyFinalization.characterization.test.ts` drives chat runs only, and `session.completed`
    // is emitted for non-chat runs, so nothing there can reach it.
    const terminalHelper = terminalSource.slice(terminalSource.indexOf('const runTerminalDraft'))
    const runCompleted = terminalHelper.indexOf("type: 'run.completed'")
    const sessionCompleted = terminalHelper.indexOf("type: 'session.completed'")

    expect(runCompleted).toBeGreaterThan(-1)
    expect(sessionCompleted).toBeGreaterThan(runCompleted)
    expect(terminalHelper).toContain("params.sourceType !== 'chat'")
    expect(terminalHelper).toMatch(
      /runtimeEventDedupId\([\s\S]*?'session',[\s\S]*?params\.sessionId,[\s\S]*?'completed',[\s\S]*?params\.runId[\s\S]*?\)/u
    )
    expect(terminalHelper.slice(sessionCompleted).match(/type: '[a-z]+\.[a-z]+'/g)).toEqual([
      "type: 'session.completed'",
    ])
    // Textual order is not emitted order: the session draft must be *appended* to the array. See
    // the note above -- without this, a `push` -> `unshift` swap passes every other assertion here.
    expect(terminalHelper).toContain('terminalDrafts.push({')
    expect(terminalHelper).not.toContain('terminalDrafts.unshift(')
  })

  it('does not mark terminal persistence complete after an injected failure and corrects in order', async () => {
    const attempted: string[] = []
    let failOnce = true
    const writer = createTerminalRuntimeEventWriter(async (draft) => {
      attempted.push(draft.type)
      if (draft.type === 'run.completed' && failOnce) {
        failOnce = false
        throw new Error('injected terminal persistence failure')
      }
    })
    const drafts = [
      {
        event_id: '11111111-1111-4111-8111-111111111111',
        tenant_id: 'tenant-1',
        session_id: 'session-1',
        run_id: 'run-1',
        type: 'run.completed',
        payload_json: { status_key: 'completed', state: 'completed', produced: [] },
      },
      {
        event_id: '22222222-2222-4222-8222-222222222222',
        tenant_id: 'tenant-1',
        session_id: 'session-1',
        run_id: 'run-1',
        type: 'session.completed',
        payload_json: { status_key: 'completed', produced: [] },
      },
    ] satisfies AnyRuntimeEventDraft[]

    await expect(writer(drafts)).rejects.toThrow('injected terminal persistence failure')
    await writer(drafts)
    await writer(drafts)

    expect(attempted).toEqual(['run.completed', 'run.completed', 'session.completed'])
  })

  it('keeps a committed terminal business outcome out of the generic failure rewrite path', () => {
    const loopSource = readFileSync(resolve(__dirname, 'loop.ts'), 'utf8')
    const catchSource = loopSource.slice(loopSource.lastIndexOf('} catch (error) {'))
    const persistenceGuard = catchSource.indexOf(
      'error instanceof CommittedTerminalRuntimeEventPersistenceError'
    )
    const genericFailureWrite = catchSource.indexOf("stopReason: 'failed'")
    expect(persistenceGuard).toBeGreaterThan(-1)
    expect(genericFailureWrite).toBeGreaterThan(persistenceGuard)

    // Same pin, new home: the flag and the write that guards it moved together into
    // `run/terminalEvents.ts`, so the ordering is now asserted where both live. Swapping the two
    // statements there turns this red.
    const terminalSource = readFileSync(resolve(__dirname, 'run/terminalEvents.ts'), 'utf8')
    const emitBody = terminalSource.slice(terminalSource.indexOf('const emitRunTerminal'))
    expect(emitBody.indexOf('await persistCommittedTerminalEvents')).toBeLessThan(
      emitBody.indexOf('runTerminalEmitted = true')
    )
  })

  it('reports production dual-write failures with measurable caller and stage telemetry', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const report = createRuntimeEventFanoutErrorReporter('test_wait_reply')
    report(new Error('secret transport text'), {
      stage: 'publishRealtime',
      eventId: 'event-sensitive-id',
    })
    expect(warning).toHaveBeenCalledWith(
      '[Canonical agent runtime] Runtime event fanout failed',
      expect.objectContaining({
        event: 'canonical_agent_runtime_event_fanout_failed',
        caller: 'test_wait_reply',
        stage: 'publishRealtime',
        error_name: 'Error',
      })
    )
    expect(JSON.stringify(warning.mock.calls)).not.toContain('event-sensitive-id')
    expect(JSON.stringify(warning.mock.calls)).not.toContain('secret transport text')
    warning.mockRestore()

    const callers = [
      ['loop lifecycle/wait', 'loopLifecycle.ts'],
      ['wait reply', '../../../services/AgentSessionService.ts'],
      ['runtime reentry', '../../agentTrigger.ts'],
    ] as const
    for (const [owner, path] of callers) {
      const source = readFileSync(resolve(__dirname, path), 'utf8')
      expect(source, owner).toContain('createRuntimeEventFanoutErrorReporter(')
    }
  })

  it('makes every P06/P07/P08 draft applier require canonical isolated-test identity', () => {
    const draftAppliers = [
      'WaitRequestService.integration.test.ts',
      'WaitRequestRuntime.integration.test.ts',
      'emitRuntimeEvent.integration.test.ts',
      'stepRecovery.integration.test.ts',
      '../tools/executor/taskAskRoundTrip.integration.test.ts',
    ]
    for (const path of draftAppliers) {
      const source = readFileSync(resolve(__dirname, path), 'utf8')
      expect(source, path).toContain('requireDraftMigrationTestDatabaseUrl()')
      expect(source, path).not.toMatch(
        /process\.env\.(?:SARA_TEST_ADMIN_DATABASE_URL|SARA_MIGRATION_DATABASE_URL|ADMIN_DATABASE_URL)/u
      )
    }
  })

  it('audits every canonical null-sequence writer and quarantines uncorrelated legacy engines', () => {
    const sources = [
      ['AgentSessionService', '../../../services/AgentSessionService.ts', 3],
      [
        'KyselyAgentSessionRuntimeDiagnosticEventAdapter',
        '../../../ai-runtime/usage/RuntimeFailureDiagnostics.ts',
        1,
      ],
      ['ChatTurnLifecycleService', '../../../services/chat/ChatTurnLifecycleService.ts', 3],
      ['AgentLoopVersionCutoverService', '../../../services/AgentLoopVersionCutoverService.ts', 1],
    ] as const

    for (const [owner, path, expectedWrites] of sources) {
      const source = readFileSync(resolve(__dirname, path), 'utf8')
      const writes =
        (source.match(/insertInto\('agent_session_event'\)/g) ?? []).length +
        (source.match(/insert into public\.agent_session_event/g) ?? []).length
      expect(writes, owner).toBe(expectedWrites)
    }

    expect(RUNTIME_EVENT_LEGACY_QUARANTINE.map((entry) => entry.owner)).toEqual([
      'AgentSessionService.appendEvent/session.compacted',
      'AgentSessionService.step_recovery.confirmed',
      'KyselyAgentSessionRuntimeDiagnosticEventAdapter',
      'ChatTurnLifecycleService',
      'AgentLoopVersionCutoverService',
      'ToolBrokerSessionService',
      'AgenticEngineService',
    ])
    expect(RUNTIME_EVENT_DUAL_WRITE_REMOVAL_GATE).toMatchObject({
      observation_window_starts_after: 'envelope_reconnect_consumer_deployment',
      minimum_consecutive_days: 30,
    })
  })

  it('keeps human approval schema-only and reserved lifecycle families non-emittable', () => {
    const loopSource = readFileSync(resolve(__dirname, 'loop.ts'), 'utf8')
    const loopLifecycleSource = readFileSync(resolve(__dirname, 'loopLifecycle.ts'), 'utf8')
    const waitSource = readFileSync(resolve(__dirname, 'WaitRequestRuntime.ts'), 'utf8')
    const sessionServiceSource = readFileSync(
      resolve(__dirname, '../../../services/AgentSessionService.ts'),
      'utf8'
    )
    const producerSource = `${loopSource}\n${loopLifecycleSource}\n${waitSource}\n${sessionServiceSource}`

    expect(producerSource).not.toContain("kind: 'human_approval'")
    expect(producerSource).not.toMatch(/type: '(?:subprocess|team|compaction)\.[a-z_.]+'/)
  })
})
