import { describe, expect, it, vi } from 'vitest'
import { resetTerminalChatSessionForNextRun } from './ChatSessionRecoveryService'
import { createHash } from 'node:crypto'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const { ensurePreparedRetrievalArrival } = vi.hoisted(() => ({
  ensurePreparedRetrievalArrival: vi.fn().mockResolvedValue({ outcome: 'queued', preparedJobId: 'job' }),
}))
vi.mock('../prepared-work/PreparedRetrievalPipelineService', () => ({
  ensurePreparedRetrievalArrival,
}))

vi.mock('../../config/env', () => ({
  env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }),
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))

vi.mock('../../ai-employees/canonical/runtime/emitRuntimeEvent', async importOriginal => ({
  ...(await importOriginal<typeof import('../../ai-employees/canonical/runtime/emitRuntimeEvent')>()),
  emitRuntimeEvents: vi.fn().mockResolvedValue([]),
}))

vi.mock('../../ai-employees/canonical/runtime/loopLifecycle', () => ({
  assertChatRunCommitLease: vi.fn().mockResolvedValue(undefined),
  emitChatWorkingStateEvent: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../ai-employees/canonical/runtime/stepRecovery', () => ({
  settleStepRecordInTransaction: vi.fn().mockResolvedValue(undefined),
  hasExactAuthoritySettledStep: vi.fn().mockResolvedValue(true),
}))
vi.mock('../../ai-employees/canonical/runtime/runTerminalGuards', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../ai-employees/canonical/runtime/runTerminalGuards')
  >()),
  writeRunTerminalState: vi.fn().mockResolvedValue(undefined),
}))

import { assertChatRunCommitLease } from '../../ai-employees/canonical/runtime/loopLifecycle'
import { settleStepRecordInTransaction } from '../../ai-employees/canonical/runtime/stepRecovery'
import { writeRunTerminalState } from '../../ai-employees/canonical/runtime/runTerminalGuards'
import { timeStepAwait, withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'
import { emitRuntimeEvents, runtimeEventDedupId } from '../../ai-employees/canonical/runtime/emitRuntimeEvent'
import {
  ChatTurnLifecycleService,
  chatTurnLifecycleInternals,
  claimChatInterjection,
  readCompletedWriteRefusal,
  type ChatTurnAssistantReplyInput,
  type ChatTurnFinalizationResult,
} from './ChatTurnLifecycleService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '22222222-2222-4222-8222-222222222222'
const USER_MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const TURN_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const FINAL_MESSAGE_ID = '77777777-7777-4777-8777-777777777777'

describe('waiting human Chat turns', () => {
  it.each([true, false])('withdraws the exact waiting turn without starting a run (%s)', async stillWaiting => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const row = { id: TURN_ID, agent_session_id: SESSION_ID }
        return { rows: query.sql.startsWith('select') && stillWaiting ? [row] : [] }
      },
      streamQuery: async function* () { throw new Error('unused') },
    }) as never
    const db = new Kysely<any>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })

    const service = new ChatTurnLifecycleService(db)
    await expect(service.withdrawWaitingHumanTurn({
      tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID, reason: 'cancelled_by_user',
    })).resolves.toBe(stillWaiting)

    const [lock, ...writes] = queries
    expect(lock?.parameters).toEqual([TENANT_ID, THREAD_ID, 'user', 'queued', 'dispatching', TURN_ID])
    expect(lock?.sql).toContain('"turn"."active_run_id" is null')
    expect(lock?.sql).toContain('for no key update of "turn"')
    if (!stillWaiting) {
      expect(writes).toEqual([])
      return
    }
    const [withdraw, settleIntent, settleThread] = writes
    expect(writes).toHaveLength(3)
    expect(withdraw?.parameters).toEqual([
      'cancelled', 'cancelled_by_user', expect.any(Date), expect.any(Date), expect.any(Date), TENANT_ID, TURN_ID,
    ])
    expect(settleIntent?.parameters).toContain(JSON.stringify({ chat_turn_id: TURN_ID }))
    expect(settleThread?.sql).toContain('not exists')
    expect(writes.every(query => /^update /u.test(query.sql))).toBe(true)
  })
})

describe('chat interjection claim', () => {
  it.each([true, false])('uses the exact pending turn and message to claim content (updated: %s)', async updated => {
    const queries: CompiledQuery[] = []
    const payload = { chat_turn_id: TURN_ID, message_id: USER_MESSAGE_ID }
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: query.sql.startsWith('select') ? [{
          content: 'Queued message', message_id: USER_MESSAGE_ID, created_at: new Date(), event_payload: payload,
        }] : updated ? [{ id: TURN_ID }] : [] }
      },
      streamQuery: async function* () { throw new Error('unused') },
    }) as never
    const db = new Kysely<any>({ dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })

    const content = await claimChatInterjection(db, {
      tenantId: TENANT_ID, sessionId: SESSION_ID, runId: RUN_ID, pendingId: TURN_ID,
    })

    expect(content).toBe(updated ? 'Queued message' : null)
    const [read, claim] = queries
    expect(read!.sql).toContain('"turn"."id" = "event"."id"')
    expect(read!.sql).toMatch(/and \(event\.event_payload->>'applied_run_id' IS NULL OR event\.event_payload->>'applied_run_id' = \$\d+\) and/)
    expect(claim!.sql).toMatch(/event_payload->>'chat_turn_id' = \$4 and event_payload->>'message_id' = \$5/)
    expect(claim!.parameters).toEqual([{ ...payload, applied_run_id: RUN_ID }, TENANT_ID, TURN_ID, TURN_ID, USER_MESSAGE_ID])
  })
})

describe('completed reply coverage source admission', () => {
  const input = { tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID,
    userMessageId: USER_MESSAGE_ID, userId: 'owner', agentId: 'agent', sessionId: SESSION_ID, runId: RUN_ID }
  function fixture(denyAt = 0) {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const index = queries.length
        return { rows: denyAt === index ? [] : index === 1 ? [{
          id: TURN_ID, tenant_id: TENANT_ID, thread_id: THREAD_ID, user_message_id: USER_MESSAGE_ID,
          requested_by_user_id: 'owner', agent_id: 'agent', agent_session_id: SESSION_ID,
          status: 'completed', final_message_id: FINAL_MESSAGE_ID,
        }] : index === 2 ? [{ content: 'Current owner question' }]
          : [{ id: FINAL_MESSAGE_ID, content: 'Actual committed answer' }] }
      }, streamQuery: async function* () { throw new Error('unused') },
    }) as never
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler() } })
    return { db, queries }
  }
  it('reuses the fresh canonical role/source gate and binds the final reply to the exact turn/run', async () => {
    const { db, queries } = fixture()
    expect(await new ChatTurnLifecycleService(db).readCompletedReplyForCoverage(input)).toEqual({
      question: 'Current owner question', reply: 'Actual committed answer', messageId: FINAL_MESSAGE_ID,
    })
    expect(queries).toHaveLength(3)
    expect(queries[0]!.parameters).toEqual([TENANT_ID, TURN_ID, THREAD_ID, USER_MESSAGE_ID, 'owner', 'agent', SESSION_ID, 'completed'])
    const source = queries[1]!.sql
    for (const fence of ['user_roles', "membership.role IN ('admin', 'user')", 'message.ai_context_enabled',
      'cancel_requested_at IS NULL', 'superseded_by_message_id IS NULL', 'NOT thread.is_archived',
      'thread.owner_user_id', 'ref.no_ai_usage OR ref.deleted_at IS NOT NULL']) expect(source).toContain(fence)
    expect(queries[2]!.parameters).toEqual(expect.arrayContaining([TENANT_ID, THREAD_ID, FINAL_MESSAGE_ID, SESSION_ID, RUN_ID, TURN_ID]))
    expect(queries[2]!.sql).toContain('"message"."ai_context_enabled"')
    expect(queries[2]!.sql).toContain('ref.no_ai_usage OR ref.deleted_at IS NOT NULL')
    expect(queries.every(query => /^\s*select/i.test(query.sql))).toBe(true)
  })
  it.each([1, 2, 3])('returns no source on failed turn/current-source/final-message admission %s', async denied => {
    const { db, queries } = fixture(denied)
    expect(await new ChatTurnLifecycleService(db).readCompletedReplyForCoverage(input)).toBeNull()
    expect(queries).toHaveLength(denied)
  })
})

function dispatchDatabase(options: {
  finished?: boolean
  background?: boolean
  backgroundReason?: string
  missingRun?: boolean
  missingSession?: boolean
  releaseLost?: boolean
  sessionStatus?: string
  reservedOwner?: boolean
  noActiveRun?: boolean
  orphanReservation?: boolean
  runDecision?: string
  unfinalizedStatus?: 'running' | 'dispatching'
} = {}) {
  const queries: CompiledQuery[] = []
  const finishedAt = options.finished === false ? null : new Date()
  const session = {
    id: SESSION_ID,
    active_run_id: options.noActiveRun ? null : RUN_ID as string | null,
    status: options.sessionStatus ?? 'completed',
    decision_state: 'done_candidate',
    session_version: 7,
  }
  const turn = { ...createdFinalization().turn!, status: options.orphanReservation ? 'dispatching' : 'queued', final_message_id: null, updated_at: new Date(Date.now() - 120_000), queue_job_id: null, active_run_id: null }
  const backgroundTurn = { ...createdFinalization().turn!, id: 'background-turn',
    status: 'background', user_message_id: 'old-user-message', final_message_id: null, active_run_id: RUN_ID,
    terminal_reason: options.backgroundReason ?? 'waiting_for_background_dependency' }
  const inserts: CompiledQuery[] = []
  let pendingResult = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const statement = query.sql
      if (statement.startsWith('select') && statement.includes('from "agent_session"')) {
        return { rows: options.missingSession ? [] : [session] }
      }
      if (statement.startsWith('select') && statement.includes('from "agent_session_run"')) {
        if (query.parameters.includes(TURN_ID)) return { rows: [] }
        return { rows: options.missingRun ? [] : [{
          finished_at: finishedAt,
          decision_state_after: options.runDecision ?? 'done_candidate', stop_reason: 'chat_message_create',
        }] }
      }
      if (statement.startsWith('select') && statement.includes('from "chat_turn"')) {
        if (statement.startsWith('select "id"') && query.parameters.includes(TURN_ID)) {
          return { rows: /for (no key )?update/.test(statement) ? [turn] : [] }
        }
        if (query.parameters.includes('background-turn') && !query.parameters.includes('dispatching')) return { rows: [backgroundTurn] }
        return { rows: query.parameters.includes('background')
          ? (options.unfinalizedStatus && query.parameters.includes(options.unfinalizedStatus) ? [{ ...backgroundTurn, status: options.unfinalizedStatus }] : options.background ? [backgroundTurn] : [])
          : query.parameters.includes('dispatching')
            ? (options.orphanReservation ? [turn] : options.reservedOwner ? [{ id: 'reserved-turn', status: 'dispatching', updated_at: new Date() }] : []) : backgroundTurn.status === 'queued' ? [backgroundTurn] : [turn] }
      }
      if (statement.startsWith('select') && statement.includes('from "agent_session_pending_event"')) {
        return { rows: pendingResult ? [{ id: 'background-event' }] : [] }
      }
      if (statement.startsWith('select') && statement.includes('from "agent_session_context_block"')) {
        return { rows: pendingResult ? [{ id: 'background-block' }] : [] }
      }
      if (statement.startsWith('insert')) {
        inserts.push(query)
        if (statement.includes('into "agent_session_pending_event"')) pendingResult = true
        return { rows: [] }
      }
      if (statement.startsWith('update "agent_session"')) {
        if (options.releaseLost) return { rows: [] }
        session.active_run_id = null
        return { rows: [{ id: SESSION_ID }] }
      }
      if (statement.startsWith('update "chat_turn"')) {
        if (query.parameters.includes('background-turn')) {
          Object.assign(backgroundTurn, query.parameters.includes('dispatching') ? { status: 'dispatching' }
            : { status: 'queued', active_run_id: null, terminal_reason: 'background_dependency_ready' })
          return { rows: [backgroundTurn] }
        }
        turn.status = query.parameters.includes('queued') && !query.sql.includes('returning') ? 'queued' : 'dispatching'
        return { rows: [turn] }
      }
      return { rows: [] }
    },
    streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries, session, turn, backgroundTurn, inserts, finishedAt }
}

describe('Chat dispatch after automatic completion', () => {
  const params = { tenantId: TENANT_ID, threadId: THREAD_ID, sessionId: SESSION_ID }

  it.each(['running', 'dispatching'] as const)('keeps the finished run pointer until its %s turn is finalized', async status => {
    const fixture = dispatchDatabase({ sessionStatus: 'failed', unfinalizedStatus: status })
    await expect((new ChatTurnLifecycleService(fixture.db) as any).reserveNextDispatch(params)).resolves.toBeNull()
    expect(fixture.session.active_run_id).toBe(RUN_ID)
    expect(fixture.queries.every(query => query.sql.startsWith('select'))).toBe(true)
  })

  it('reserves the saved queued message after clearing only its exact finished session owner', async () => {
    const fixture = dispatchDatabase()
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect((service as any).reserveNextDispatch(params)).resolves.toMatchObject({
      id: TURN_ID, status: 'dispatching', user_message_id: USER_MESSAGE_ID,
    })
    expect(fixture.session.active_run_id).toBeNull()
    const [lockedSession, finishedRun, backgroundTurn, release] = fixture.queries
    expect(lockedSession!.sql).toContain('for no key update')
    expect(lockedSession!.parameters).toEqual([TENANT_ID, SESSION_ID, 'chat', 'chat_thread', THREAD_ID])
    expect(finishedRun!.parameters).toEqual([TENANT_ID, SESSION_ID, RUN_ID])
    expect(backgroundTurn!.parameters).toEqual([TENANT_ID, THREAD_ID, SESSION_ID, RUN_ID, 'dispatching', 'running', 'background'])
    expect(release!.sql).toContain('"active_run_id" =')
    expect(release!.parameters.slice(-3)).toEqual([TENANT_ID, SESSION_ID, RUN_ID])
    expect(fixture.queries.at(-1)!.parameters).toContain('queued')
  })

  it.each([
    { sessionStatus: 'active' },
    { sessionStatus: 'completed', runDecision: 'cancelled' },
  ])('dispatches the next turn after clearing a dangling finished run in a $sessionStatus session', async options => {
    const fixture = dispatchDatabase(options)
    const service = new ChatTurnLifecycleService(fixture.db, null, undefined, null, true)
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      await expect(service.dispatchNext(params)).resolves.toMatchObject({
        turn: { id: TURN_ID, status: 'dispatching' },
        queueJobId: `ai_employee_chat_turn_${TURN_ID}`,
        jobData: { agent_session_id: SESSION_ID, chat_turn_id: TURN_ID },
      })
      expect(fixture.session.active_run_id).toBeNull()
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[Chat stale active run cleared]', {
        tenant_id: TENANT_ID,
        session_id: SESSION_ID,
        run_id: RUN_ID,
        finished_at: fixture.finishedAt,
      })
    } finally {
      log.mockRestore()
    }
  })

  it('admits the next user turn while retaining the old dependency turn and run binding', async () => {
    const fixture = dispatchDatabase({ background: true, sessionStatus: 'yielding', runDecision: 'waiting_for_ai' })
    const originalBackground = { ...fixture.backgroundTurn }
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect((service as any).reserveNextDispatch(params)).resolves.toMatchObject({
      id: TURN_ID, status: 'dispatching', user_message_id: USER_MESSAGE_ID,
    })
    expect(fixture.session.active_run_id).toBeNull()
    expect(fixture.backgroundTurn).toEqual(originalBackground)
    const turnWrites = fixture.queries.filter(query => query.sql.startsWith('update "chat_turn"'))
    expect(turnWrites).toHaveLength(1)
    expect(turnWrites[0]!.parameters).toContain(TURN_ID)
    expect(turnWrites[0]!.parameters).not.toContain('background-turn')
    const release = fixture.queries.find(query => query.sql.startsWith('update "agent_session"'))!
    expect(release.parameters.slice(-3)).toEqual([TENANT_ID, SESSION_ID, RUN_ID])
    expect(fixture.queries.some(query => query.sql.startsWith('delete'))).toBe(false)
    const queued = fixture.queries.find(query => query.sql.includes('order by "created_at" asc'))!
    expect(queued.sql).toContain('"id" asc')
  })

  it.each(['active', 'reserved'])('queues an original background continuation once while a successor is %s', async (ownership) => {
    const fixture = dispatchDatabase({ background: true, reservedOwner: ownership === 'reserved' })
    const successorRunId = '88888888-8888-4888-8888-888888888888'
    fixture.session.active_run_id = ownership === 'active' ? successorRunId : null
    const successor = { ...fixture.session }
    const service = new ChatTurnLifecycleService(fixture.db)
    const dispatch = vi.spyOn(service, 'dispatchNext').mockResolvedValue(null)
    const input = { tenantId: TENANT_ID, turnId: 'background-turn', sessionId: SESSION_ID,
      originRunId: RUN_ID, dependencyType: 'workplanner' as const,
      dependencyRunId: 'planner-1', brokerRunId: 'broker-1', dependencyStatus: 'completed',
      safeResult: { status: 'completed', answer: 'The complete retained result.' } }

    await expect(service.resumeBackgroundDependency(input)).resolves.toMatchObject({ kind: 'queued',
      turn: { id: 'background-turn', status: 'queued', terminal_reason: 'background_dependency_ready' } })
    await expect(service.resumeBackgroundDependency(input)).resolves.toMatchObject({ kind: 'queued' })
    expect(fixture.session).toEqual(successor)
    expect(fixture.inserts).toHaveLength(2)
    const event = fixture.inserts.find(query => query.sql.includes('agent_session_pending_event'))!
    expect(event.parameters).toContain('background:workplanner:planner-1:ready')
    expect(event.parameters).toContainEqual(expect.objectContaining({ chat_turn_id: 'background-turn' }))
    expect(fixture.queries.some(query => query.sql.startsWith('update "agent_session"'))).toBe(false)
    expect(fixture.queries.some(query => query.sql.startsWith('update "chat_threads"'))).toBe(false)
    expect(dispatch).toHaveBeenCalledTimes(2)

    // Once the genuine foreground successor releases its slot, FIFO selects the retained old turn.
    dispatch.mockRestore()
    fixture.session.active_run_id = null
    // Run-entry restoration is covered for the active-owner case after it completes.
    if (ownership === 'reserved') return
    await expect((service as any).reserveNextDispatch(params)).resolves.toMatchObject({
      id: 'background-turn', status: 'dispatching', user_message_id: 'old-user-message' })
    const resumeState = fixture.queries.find(query => query.sql.startsWith('update "agent_session"') &&
      query.parameters.includes('background_result_ready'))!
    expect(resumeState.sql).toContain('"active_run_id" is null')
    expect(resumeState.parameters).toContain(TENANT_ID)
    expect(resumeState.parameters).toContain(SESSION_ID)
  })

  it.each(['failed', 'escalated', 'yielding'])('releases an exact finished pointer in a %s session', async (status) => {
    const fixture = dispatchDatabase({ sessionStatus: status, runDecision: 'blocked' })
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect((service as any).reserveNextDispatch(params)).resolves.toMatchObject({ id: TURN_ID })
    expect(fixture.session.active_run_id).toBeNull()
  })

  it('recovers an abandoned dispatching reservation only after sixty seconds without a job or run', async () => {
    const fixture = dispatchDatabase({ noActiveRun: true, orphanReservation: true })
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect((service as any).reserveNextDispatch(params)).resolves.toMatchObject({ id: TURN_ID, status: 'dispatching' })
    const lock = fixture.queries.find((query) => query.sql.includes('skip locked') && query.parameters.includes('dispatching'))!
    expect(lock.sql).toContain('"queue_job_id" is null')
    expect(lock.sql).toContain('"active_run_id" is null')
    const liveRun = fixture.queries.find((query) => query.sql.includes('"chat_turn_id"'))!
    expect(liveRun.parameters).toEqual([TENANT_ID, SESSION_ID, TURN_ID])
    expect(liveRun.sql).toContain('"finished_at" is null')
    expect(fixture.queries.some((query) => query.sql.startsWith('update "chat_turn"') && query.parameters.includes('queued'))).toBe(true)
  })

  it('does not reserve a second turn before the first queued job claims the session', async () => {
    const fixture = dispatchDatabase({ noActiveRun: true, reservedOwner: true })
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect((service as any).reserveNextDispatch(params)).resolves.toBeNull()
    expect(fixture.turn.status).toBe('queued')
    const busyRead = fixture.queries.at(-1)!
    expect(busyRead.parameters).toEqual([TENANT_ID, THREAD_ID, SESSION_ID, 'dispatching', 'running'])
  })

  it.each([
    ['unfinished active run', { finished: false }],
    ['unfinished failed session owner', { finished: false, sessionStatus: 'failed' }],
    ['unfinished escalated session owner', { finished: false, sessionStatus: 'escalated' }],
    ['unfinished yielding session owner', { finished: false, sessionStatus: 'yielding' }],
    ['other background ownership', { background: true, backgroundReason: 'other_background_owner' }],
    ['unfinished background handoff', { background: true, finished: false }],
  ])('preserves ownership and leaves the follow-up queued behind an %s', async (_label, options) => {
    const fixture = dispatchDatabase(options)
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect((service as any).reserveNextDispatch(params)).resolves.toBeNull()
    expect(fixture.session.active_run_id).toBe(RUN_ID)
    expect(fixture.turn.status).toBe('queued')
    expect(fixture.queries.every((query) => query.sql.startsWith('select'))).toBe(true)
  })

  it.each([
    ['missing tenant-bound session', { missingSession: true }, 'CHAT_DISPATCH_SESSION_MISSING'],
    ['missing tenant/session-bound run', { missingRun: true }, 'CHAT_DISPATCH_ACTIVE_RUN_MISSING'],
    ['lost current-run release CAS', { releaseLost: true }, 'CHAT_DISPATCH_SESSION_RELEASE_FAILED'],
  ])('surfaces %s instead of silently accepting an unowned turn', async (_label, options, error) => {
    const fixture = dispatchDatabase(options)
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect(service.dispatchNext(params)).rejects.toThrow(error)
    expect(fixture.turn.status).toBe('queued')
    expect(fixture.session.active_run_id).toBe(RUN_ID)
  })
})

function replyInput(): ChatTurnAssistantReplyInput {
  return {
    tenantId: TENANT_ID,
    turnId: TURN_ID,
    sessionId: SESSION_ID,
    runId: RUN_ID,
    content: 'Done.',
    atomicUnitShadowPayload: { schema: 'test.structured.v1' },
  }
}

function createdFinalization(
  kind: ChatTurnFinalizationResult['kind'] = 'created'
): ChatTurnFinalizationResult {
  const completedAt = new Date('2026-07-12T12:00:00.000Z')
  return {
    kind,
    message: {
      id: FINAL_MESSAGE_ID,
      thread_id: THREAD_ID,
      role: 'assistant',
      content: 'Done.',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      // The semantic-message columns, added to `chat_messages` on 2026-08-13 by the semantic
      // emitters. This is an ordinary assistant reply, so it is `plain`: it carries its own
      // prose rather than a catalogue key, and nothing supersedes it. A handoff placeholder
      // would instead be `background_handoff` with `superseded_by_message_id` set once the
      // real reply lands.
      semantic_type: 'plain',
      message_key: null,
      message_params: {},
      superseded_by_message_id: null,
      agent_session_id: SESSION_ID,
      agent_session_run_id: RUN_ID,
      chat_turn_id: TURN_ID,
      ai_context_enabled: true,
      ai_context_toggled_at: null,
      ai_context_toggled_by: null,
      created_at: completedAt,
    },
    turn: {
      id: TURN_ID,
      tenant_id: TENANT_ID,
      ingress_environment: null,
      ingress_release_sha: null,
      last_worker_environment: null,
      last_worker_release_sha: null,
      thread_id: THREAD_ID,
      user_message_id: USER_MESSAGE_ID,
      requested_by_user_id: '99999999-9999-4999-8999-999999999999',
      agent_id: '88888888-8888-4888-8888-888888888888',
      agent_loop_version: 'e',
      agent_session_id: SESSION_ID,
      active_run_id: null,
      queue_job_id: null,
      final_message_id: FINAL_MESSAGE_ID,
      status: 'completed',
      terminal_reason: 'assistant_reply_persisted',
      cancel_requested_at: null,
      completed_at: completedAt,
      created_at: completedAt,
      updated_at: completedAt,
    },
  }
}

function successfulRegistration() {
  return {
    register: vi.fn().mockResolvedValue({
      ok: true,
      delivery: {
        kind: 'terminal_artifact_committed',
        fence: {
          tenant_id: TENANT_ID,
          thread_id: THREAD_ID,
          message_id: FINAL_MESSAGE_ID,
          turn_id: TURN_ID,
          run_id: RUN_ID,
          terminal_artifact_id: TURN_ID,
          state: 'completed',
          exactly_once: true,
          current: true,
          superseded: false,
          invalidated: false,
          terminal_sequence: 1,
          cancellation_version: 0,
          ownership_epoch: Date.parse('2026-07-12T12:00:00.000Z'),
          context_inclusion: { enabled: true, toggled_at: null, toggled_by: null },
        },
        eligible_user_message_ids: [USER_MESSAGE_ID],
      },
    }),
  }
}

function terminalFinalizationDatabase(input: {
  replySteps?: Array<Record<string, unknown>>
  interjections?: Array<Record<string, unknown>>
  rearm?: { enabled: boolean; ordinary?: boolean }
  writeRefusal?: Record<string, unknown>
  refusalFence?: 'missing_run' | 'changed_marker' | 'changed_owner' | 'blocked' | 'open_step' | 'open_ask'
  artifactCard?: boolean
  artifactReceiptState?: string
  artifactOutputState?: string
  artifactOutputFormat?: string
  artifactExtraOutputState?: string
  artifactCardDenied?: boolean
  settledActionCount: number
  successfulReply?: boolean
  activeSessionRunId?: string
  providerAggregate: {
    attempt_count: number
    outcome_count: number
    input_token_count: number
    output_token_count: number
    prompt_tokens: string | null
    completion_tokens: string | null
  }
}) {
  const turn = {
    ...createdFinalization().turn!,
    final_message_id: null,
    status: 'running' as const,
    terminal_reason: null,
    active_run_id: RUN_ID,
    completed_at: null,
  }
  const recoverySession: any = { id: SESSION_ID, status: 'failed', decision_state: 'worker_failed',
    active_run_id: RUN_ID, next_recheck_at: null }
  const message = {
    ...createdFinalization().message!,
    content: input.successfulReply ? 'Done.' : 'The reply could not be completed.',
    semantic_type: 'error_notice' as const,
    message_key: 'chat.notice.runFailed',
    message_params: { reason: 'chat_reply_persistence_failed' },
  }
  const patches: Array<{ table: string; patch: Record<string, unknown>; wheres: unknown[][] }> = []
  const selects: Array<{
    table: string
    wheres: unknown[][]
    forUpdate: boolean
  }> = []

  const insertions: string[] = []
  const insertedValues: Array<{ table: string; value: Record<string, unknown> }> = []
  const rawSql = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const db: any = {
    // pg_notify is SQL in the same authority transaction; keep this fixture offline.
    getExecutor: () => rawSql.getExecutor(),
    transaction: () => ({
      execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
    }),
    selectFrom: (table: string) => {
      const observation = { table, wheres: [] as unknown[][], forUpdate: false }
      selects.push(observation)
      const builder: any = {
        select: () => builder,
        selectAll: () => builder,
        leftJoin: () => builder,
        innerJoin: () => builder,
        where: (...args: unknown[]) => {
          observation.wheres.push(args)
          return builder
        },
        forUpdate: () => {
          observation.forUpdate = true
          return builder
        },
        forNoKeyUpdate: () => {
          observation.forUpdate = true
          return builder
        },
        orderBy: () => builder,
        execute: async () =>
          table === 'agent_session_step'
            ? input.replySteps ?? (input.writeRefusal ? [{ tool_key: 'task_create', status: 'completed', result_status: 'success', result_json: { tool_result: JSON.stringify({ task: { title: 'Confirmed test task' }, task_create_postconditions: { created: true } }) } }] : input.artifactCard ? [{ id: '88888888-8888-4888-8888-888888888888', result_json: {
              tool_result: JSON.stringify({ schema: 'sara.artifact-receipt.v1', receipt: {
                artifact_ref: 'art_test', revision_ref: '99999999-9999-4999-8999-999999999999',
                operation_ref: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                state: input.artifactReceiptState ?? 'ready', outputs: [
                  { format: input.artifactOutputFormat ?? 'pdf', state: input.artifactOutputState ?? 'ready', output_ref: 'output-id' },
                  ...(input.artifactExtraOutputState ? [{ format: 'docx', state: input.artifactExtraOutputState, output_ref: 'docx-output-id' }] : []),
                ],
              } }),
            } }] : [{ id: 'reply-step', step_index: 5, started_at: new Date() }])
            : table === 'agent_session_pending_event' ? input.interjections ?? [] : [],
        executeTakeFirst: async () => {
          if (table === 'chat_turn') {
            const status = observation.wheres.find(where => where[0] === 'status')
            if (input.rearm && status && (status[1] === 'in'
              ? !(status[2] as string[]).includes(turn.status) : status[2] !== turn.status)) return undefined
            return turn
          }
          if (input.rearm && table === 'agent_session') return recoverySession
          if (input.rearm && table === 'user_settings') return input.rearm.ordinary ? undefined : {
            user_id: turn.requested_by_user_id, value: { enabled: input.rearm.enabled, interval_minutes: 30,
              session_id: SESSION_ID, thread_id: THREAD_ID, agent_id: turn.agent_id } }
          if (input.rearm && table === 'agent_session as session') return { id: SESSION_ID }
          if (table === 'chat_messages as card') return input.artifactCardDenied ? undefined : {
            ...message, role: 'system', content: null, semantic_type: 'artifact_revision',
            message_key: 'chat.artifact.card', message_params: {},
          }
          if (input.writeRefusal) {
            if (table === 'agent_session') return { id: SESSION_ID, active_run_id: input.refusalFence === 'changed_owner' ? 'successor' : RUN_ID,
              decision_state: input.refusalFence === 'blocked' ? 'recovery_blocked_continuation' : 'running',
              status: 'active', source_entity_type: 'chat_thread', source_entity_id: THREAD_ID }
            if (table === 'agent_session_run') return input.refusalFence === 'missing_run' ? undefined : {
              id: RUN_ID, finished_at: null, error_json: { completed_write_refusal: {
                ...input.writeRefusal, ...(input.refusalFence === 'changed_marker' ? { replacementRunId: 'changed' } : {}) } } }
            if (table === 'agent_session_step' && observation.wheres.some(where => typeof where[0] === 'function'))
              return input.refusalFence === 'open_step' ? { id: 'uncertain-step' } : undefined
            if (table === 'agent_session_ask') return input.refusalFence === 'open_ask' ? { id: 'open-ask' } : undefined
          }
          if (table === 'agent_session' && input.successfulReply)
            return {
              id: SESSION_ID,
              active_run_id: input.activeSessionRunId ?? RUN_ID,
              next_recheck_at: null,
            }
          if (table === 'action_log' && input.successfulReply)
            return { id: 'action-log', source: 'chat', idempotency_key: 'reply-key' }
          if (table === 'agent_session_run') return { id: RUN_ID, ...(input.rearm ? { finished_at: new Date() } : {}) }
          return undefined
        },
        executeTakeFirstOrThrow: async () => {
          if (table === 'agent_session_step') {
            return { executed_action_count: input.settledActionCount }
          }
          if (table === 'ai_provider_attempt as attempt') return input.providerAggregate
          throw new Error(`Unexpected required select from ${table}`)
        },
      }
      return builder
    },
    insertInto: (table: string) => {
      insertions.push(table)
      const builder: any = {
        values: (value: Record<string, unknown>) => { insertedValues.push({ table, value }); return builder },
        returningAll: () => builder,
        execute: async () => [],
        executeTakeFirstOrThrow: async () => {
          if (table === 'chat_messages') return message
          throw new Error(`Unexpected insert into ${table}`)
        },
      }
      return builder
    },
    updateTable: (table: string) => {
      let patch: Record<string, unknown> = {}
      const wheres: unknown[][] = []
      const builder: any = {
        set: (value: Record<string, unknown>) => {
          patch = value
          patches.push({ table, patch, wheres })
          return builder
        },
        where: (...args: unknown[]) => {
          wheres.push(args)
          return builder
        },
        returning: () => builder,
        returningAll: () => builder,
        execute: async () => [],
        executeTakeFirst: async () => {
          if (input.rearm && table === 'agent_session') {
            const owner = wheres.find(where => where[0] === 'active_run_id')
            if (owner && recoverySession.active_run_id !== owner[2]) return undefined
            Object.assign(recoverySession, patch)
            return recoverySession
          }
          return table === 'chat_turn' ? { ...turn, ...patch } : { id: 'updated' }
        },
        executeTakeFirstOrThrow: async () =>
          table === 'chat_turn'
            ? {
                ...turn,
                ...patch,
                final_message_id: FINAL_MESSAGE_ID,
              }
            : { id: 'updated' },
      }
      return builder
    },
  }

  return { db, patches, selects, turn, insertions, insertedValues, rawSql, recoverySession }
}

function chatTurnReplayClaimDatabase(
  overrides: {
    turn?: Record<string, unknown>
    session?: Record<string, unknown>
    previousRun?: Record<string, unknown>
    replacementRun?: Record<string, unknown>
    steps?: Array<Record<string, unknown>>
    assistantMessages?: Array<Record<string, unknown>>
  } = {}
) {
  const turn: any = {
    ...createdFinalization().turn!,
    status: 'running',
    terminal_reason: null,
    active_run_id: RUN_ID,
    final_message_id: null,
    completed_at: null,
    queue_job_id: `ai_employee_chat_turn_${TURN_ID}`,
    ...overrides.turn,
  }
  const session: any = {
    id: SESSION_ID,
    tenant_id: TENANT_ID,
    session_type: 'chat',
    source_entity_type: 'chat_thread',
    source_entity_id: THREAD_ID,
    status: 'active',
    lock_status: 'processing',
    active_run_id: RUN_ID,
    session_version: 7,
    ...overrides.session,
  }
  const previousRun: any = {
    tenant_id: TENANT_ID,
    id: RUN_ID,
    session_id: SESSION_ID,
    chat_turn_id: TURN_ID,
    finished_at: null,
    lease_owner: 'old-owner',
    lease_expires_at: new Date('2026-10-07T22:57:50.000Z'),
    lease_generation: 1,
    lease_expired: true,
    lease_live: false,
    ...overrides.previousRun,
  }
  const replacementRunId = '88888888-8888-4888-8888-888888888888'
  const replacementRun: any = {
    tenant_id: TENANT_ID,
    id: replacementRunId,
    session_id: SESSION_ID,
    chat_turn_id: TURN_ID,
    finished_at: null,
    lease_owner: 'replacement-owner',
    lease_expires_at: new Date('2026-10-07T23:30:00.000Z'),
    lease_generation: 1,
    lease_expired: false,
    lease_live: true,
    ...overrides.replacementRun,
  }
  const state = {
    turn,
    session,
    runs: [previousRun, replacementRun],
    steps: overrides.steps ?? [],
    assistantMessages: overrides.assistantMessages ?? [],
    inserts: 0,
    updates: [] as Array<{ table: string; patch: Record<string, unknown> }>,
  }

  function conditionValue(table: string, wheres: unknown[][], field: string) {
    return wheres.find((where) => where[0] === field && where[1] === '=')?.[2]
  }

  function selectedRows(table: string, wheres: unknown[][]): any[] {
    if (table === 'chat_turn') return [state.turn]
    if (table === 'agent_session') return [state.session]
    if (table === 'agent_session_run') {
      const ids = wheres.find((where) => where[0] === 'id' && where[1] === 'in')?.[2] as
        | string[]
        | undefined
      return ids ? state.runs.filter((run) => ids.includes(run.id)) : []
    }
    if (table === 'agent_session_step') {
      const runId = conditionValue(table, wheres, 'run_id')
      return state.steps.filter((step) => step.run_id === runId)
    }
    if (table === 'chat_messages') {
      const runId = conditionValue(table, wheres, 'agent_session_run_id')
      const turnId = conditionValue(table, wheres, 'chat_turn_id')
      return state.assistantMessages.filter(
        (message) =>
          message.thread_id === conditionValue(table, wheres, 'thread_id') &&
          message.role === conditionValue(table, wheres, 'role') &&
          ((runId !== undefined && message.agent_session_run_id === runId) ||
            (turnId !== undefined && message.chat_turn_id === turnId))
      )
    }
    return []
  }

  const db: any = {
    transaction: () => ({
      execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
    }),
    selectFrom: (table: string) => {
      const wheres: unknown[][] = []
      const builder: any = {
        select: () => builder,
        selectAll: () => builder,
        where: (...args: unknown[]) => {
          wheres.push(args)
          return builder
        },
        orderBy: () => builder,
        forUpdate: () => builder,
        forNoKeyUpdate: () => builder,
        execute: async () => selectedRows(table, wheres),
        executeTakeFirst: async () => selectedRows(table, wheres)[0],
      }
      return builder
    },
    updateTable: (table: string) => {
      const wheres: unknown[][] = []
      let patch: Record<string, unknown> = {}
      const builder: any = {
        set: (value: Record<string, unknown>) => {
          patch = value
          state.updates.push({ table, patch })
          return builder
        },
        where: (...args: unknown[]) => {
          wheres.push(args)
          return builder
        },
        returning: () => builder,
        returningAll: () => builder,
        execute: async () => [],
        executeTakeFirst: async () => {
          if (table === 'agent_session_run') {
            const id = conditionValue(table, wheres, 'id')
            const run = state.runs.find((candidate) => candidate.id === id)
            if (!run) return undefined
            if (id === RUN_ID) {
              run.finished_at = new Date('2026-10-08T00:00:00.000Z')
              run.stop_reason = patch.stop_reason
              run.decision_state_after = patch.decision_state_after
              run.lease_owner = null
              run.lease_generation = 2
            }
            return { id }
          }
          if (table === 'chat_turn') {
            Object.assign(state.turn, patch)
            return state.turn
          }
          if (table === 'agent_session') {
            Object.assign(state.session, patch)
            return { session_version: state.session.session_version }
          }
          return { id: 'updated' }
        },
        executeTakeFirstOrThrow: async () => ({ id: 'updated' }),
      }
      return builder
    },
    insertInto: (table: string) => {
      const builder: any = {
        values: () => builder,
        returningAll: () => builder,
        executeTakeFirstOrThrow: async () => {
          state.inserts += 1
          return table === 'chat_messages' ? createdFinalization().message : { id: 'inserted' }
        },
      }
      return builder
    },
  }

  return { db, state, replacementRunId }
}

describe('ChatTurnLifecycleService invariants', () => {
  it.each([{ enabled: true }, { enabled: false }, { enabled: true, ordinary: true }])(
    'does not let an early terminal reset steal worker-failure finalization and its B timer (%j)', async rearm => {
      const fixture = terminalFinalizationDatabase({ rearm, settledActionCount: 0, providerAggregate: {
        attempt_count: 0, outcome_count: 0, input_token_count: 0, output_token_count: 0,
        prompt_tokens: null, completion_tokens: null } })
      const session = fixture.recoverySession
      // The worker has finished its run but its owned turn still awaits failure finalization.
      expect(await resetTerminalChatSessionForNextRun({ db: fixture.db, tenantId: TENANT_ID, session })).toBe(session)
      const earlyResetWrites = fixture.patches.length
      const service = new ChatTurnLifecycleService(fixture.db)
      const result = await service.finalizeFailure({ tenantId: TENANT_ID, threadId: THREAD_ID,
        turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID, reason: 'worker_failed', message: 'Worker failed.' })
      expect(result?.kind).toBe('created')
      expect(session.active_run_id).toBeNull()
      if (rearm.enabled && !rearm.ordinary) {
        expect(session.next_recheck_at).toEqual(new Date(result!.turn!.completed_at!.getTime() + 30 * 60_000))
        expect(session.status).toBe('yielding')
        const terminalWrites = fixture.patches.length
        expect(await resetTerminalChatSessionForNextRun({ db: fixture.db, tenantId: TENANT_ID, session })).toBe(session)
        expect(fixture.patches).toHaveLength(terminalWrites)
      } else expect(session.next_recheck_at).toBeNull()
      expect(earlyResetWrites).toBe(0)
    })

  it('persists validated assistant reply choices in the reserved scalar message param', () => {
    const choices = [
      { label: 'Transkript verwenden', value: 'transcript=reuse' },
      { label: 'Neu transkribieren', value: 'transcript=fresh' },
    ]

    expect(chatTurnLifecycleInternals.assistantReplyMessageParams(choices)).toEqual({
      response_choices: JSON.stringify(choices),
    })
    expect(chatTurnLifecycleInternals.assistantReplyMessageParams()).toEqual({})
  })

  it('retains pending wake schedules across non-abortive terminal chat writes', () => {
    const pendingWakeAt = new Date('2026-09-28T12:00:00.000Z')
    const earlierLegacySchedule = new Date('2026-09-28T11:30:00.000Z')

    expect(
      chatTurnLifecycleInternals.retainPendingWakeInTerminalSessionPatch(
        { status: 'completed', decision_state: 'done_candidate', next_recheck_at: null },
        {
          targetStatus: 'completed',
          currentNextRecheckAt: null,
          requestedNextRecheckAt: null,
          pendingWakeAt,
        }
      )
    ).toMatchObject({
      status: 'completed',
      decision_state: 'done_candidate',
      next_recheck_at: pendingWakeAt,
    })
    expect(
      chatTurnLifecycleInternals.retainPendingWakeInTerminalSessionPatch(
        { status: 'failed', decision_state: 'blocked', next_recheck_at: null },
        {
          targetStatus: 'failed',
          currentNextRecheckAt: earlierLegacySchedule,
          requestedNextRecheckAt: null,
          pendingWakeAt,
        }
      )
    ).toMatchObject({
      status: 'yielding',
      decision_state: 'wake_successor_pending',
      next_recheck_at: earlierLegacySchedule,
    })
    expect(
      chatTurnLifecycleInternals.retainPendingWakeInTerminalSessionPatch(
        { status: 'cancelled', decision_state: 'cancelled_by_user', next_recheck_at: null },
        {
          targetStatus: 'cancelled',
          currentNextRecheckAt: null,
          requestedNextRecheckAt: null,
          pendingWakeAt,
        }
      )
    ).toEqual({
      status: 'cancelled',
      decision_state: 'cancelled_by_user',
      next_recheck_at: null,
    })
  })

  it('recognizes only completed, failed, and cancelled turns as terminal', () => {
    expect(chatTurnLifecycleInternals.isTerminal('completed')).toBe(true)
    expect(chatTurnLifecycleInternals.isTerminal('failed')).toBe(true)
    expect(chatTurnLifecycleInternals.isTerminal('cancelled')).toBe(true)
    expect(chatTurnLifecycleInternals.isTerminal('queued')).toBe(false)
    expect(chatTurnLifecycleInternals.isTerminal('dispatching')).toBe(false)
    expect(chatTurnLifecycleInternals.isTerminal('running')).toBe(false)
    expect(chatTurnLifecycleInternals.isTerminal('background')).toBe(false)
  })

  it('keeps internal run and turn identifiers out of model-facing background results', () => {
    const payload = chatTurnLifecycleInternals.backgroundDependencyModelPayload({
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      originRunId: RUN_ID,
      dependencyType: 'workplanner',
      dependencyRunId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      brokerRunId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      dependencyStatus: 'failed',
      safeResult: {
        schema: 'sara.evidence-research.background-failure.v1',
        stage: 'dossier_reduction',
      },
    })

    expect(payload).toEqual({
      schema: 'sara.chat.background-result.v1',
      dependency_type: 'workplanner',
      status: 'failed',
      result: {
        schema: 'sara.evidence-research.background-failure.v1',
        stage: 'dossier_reduction',
      },
    })
    expect(JSON.stringify(payload)).not.toContain(TURN_ID)
    expect(JSON.stringify(payload)).not.toContain(RUN_ID)
    expect(JSON.stringify(payload)).not.toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    expect(JSON.stringify(payload)).not.toContain('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
  })

  it('allows only queued and dispatching turns to be claimed for execution', () => {
    expect(chatTurnLifecycleInternals.isTurnQueueable('queued')).toBe(true)
    expect(chatTurnLifecycleInternals.isTurnQueueable('dispatching')).toBe(true)
    expect(chatTurnLifecycleInternals.isTurnQueueable('running')).toBe(false)
    expect(chatTurnLifecycleInternals.isTurnQueueable('completed')).toBe(false)
  })

  it('rejects a finalizer when another active run or session owns the turn', () => {
    const turn = {
      active_run_id: '11111111-1111-4111-8111-111111111111',
      agent_session_id: '22222222-2222-4222-8222-222222222222',
    }

    expect(
      chatTurnLifecycleInternals.hasConflictingActiveOwner(turn, {
        runId: '33333333-3333-4333-8333-333333333333',
        sessionId: turn.agent_session_id,
      })
    ).toBe(true)
    expect(
      chatTurnLifecycleInternals.hasConflictingActiveOwner(turn, {
        runId: turn.active_run_id,
        sessionId: '44444444-4444-4444-8444-444444444444',
      })
    ).toBe(true)
    expect(
      chatTurnLifecycleInternals.hasConflictingActiveOwner(turn, {
        runId: turn.active_run_id,
        sessionId: turn.agent_session_id,
      })
    ).toBe(false)
  })

  it('recognizes PostgreSQL JSON binding failures for tracked metadata recovery', () => {
    expect(
      chatTurnLifecycleInternals.isInvalidJsonInputError({
        code: '22P02',
        message: 'invalid input syntax for type json',
      })
    ).toBe(true)
    expect(
      chatTurnLifecycleInternals.isInvalidJsonInputError(
        new Error('invalid input syntax for type json')
      )
    ).toBe(true)
    expect(chatTurnLifecycleInternals.isInvalidJsonInputError(new Error('connection reset'))).toBe(
      false
    )
  })

  it('seals a claimed interjection with the same final reply', async () => {
    const nextTurn = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const eventId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const fixture = terminalFinalizationDatabase({ successfulReply: true, settledActionCount: 4,
      providerAggregate: { attempt_count: 0, outcome_count: 0, input_token_count: 0,
        output_token_count: 0, prompt_tokens: null, completion_tokens: null },
      interjections: [{ id: eventId, event_payload: { thread_id: THREAD_ID, chat_turn_id: nextTurn,
        applied_run_id: RUN_ID } }],
    })
    const service = new ChatTurnLifecycleService(fixture.db)
    await (service as any).finalizeAssistantReplyAttempt(replyInput(), false)
    expect(fixture.patches).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: 'chat_turn', patch: expect.objectContaining({
        status: 'completed', final_message_id: FINAL_MESSAGE_ID, terminal_reason: 'answered_in_running_turn',
      }), wheres: expect.arrayContaining([['id', '=', nextTurn], ['status', '=', 'queued']]) }),
      expect.objectContaining({ table: 'agent_session_pending_event', patch: expect.objectContaining({
        disposition: 'consumed', processed_at: expect.any(Date),
      }), wheres: expect.arrayContaining([['id', '=', eventId]]) }),
    ]))
  })

  it('moves a dispatch reservation to durable failure when queue dispatch throws', async () => {
    const reserved = {
      ...createdFinalization().turn!,
      status: 'dispatching' as const,
      final_message_id: null,
      completed_at: null,
    }
    const query = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockRejectedValue(new Error('redis unavailable')),
    }
    const db = { selectFrom: vi.fn(() => query) }
    const service = new ChatTurnLifecycleService(db as never)
    vi.spyOn(service as any, 'reserveNextDispatch').mockResolvedValue(reserved)
    const fail = vi.spyOn(service as any, 'failDispatchReservation').mockResolvedValue(undefined)

    await expect(
      service.dispatchNext({ tenantId: TENANT_ID, threadId: THREAD_ID, sessionId: SESSION_ID })
    ).rejects.toThrow('redis unavailable')
    expect(fail).toHaveBeenCalledWith(TENANT_ID, reserved)
  })

  it('requeues only a durable worker dispatch failure for same-key recovery', async () => {
    const executeTakeFirst = vi.fn().mockResolvedValue({
      ...createdFinalization().turn!,
      status: 'queued',
      terminal_reason: null,
      completed_at: null,
    })
    const query = {
      set: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      returningAll: vi.fn().mockReturnThis(),
      executeTakeFirst,
    }
    const db = { updateTable: vi.fn(() => query) }
    const service = new ChatTurnLifecycleService(db as never)

    await expect(
      service.retryDispatchFailure({ tenantId: TENANT_ID, turnId: TURN_ID })
    ).resolves.toMatchObject({ status: 'queued', terminal_reason: null })
    expect(query.where).toHaveBeenCalledWith('status', '=', 'failed')
    expect(query.where).toHaveBeenCalledWith('terminal_reason', '=', 'worker_failed')
  })

  it('records trusted worker provenance while preserving first-ingress expressions', async () => {
    let patch: Record<string, unknown> = {}
    const executeTakeFirst = vi.fn().mockResolvedValue({
      ...createdFinalization().turn!,
      status: 'running',
      ingress_environment: 'dev',
      ingress_release_sha: 'a'.repeat(40),
      last_worker_environment: 'dev',
      last_worker_release_sha: 'b'.repeat(40),
    })
    const query: any = {
      set: vi.fn((value: Record<string, unknown>): any => {
        patch = value
        return query
      }),
      where: vi.fn().mockReturnThis(),
      returningAll: vi.fn().mockReturnThis(),
      executeTakeFirst,
    }
    const db = { updateTable: vi.fn(() => query) }
    const service = new ChatTurnLifecycleService(db as never)

    await expect(
      service.recordRuntimeProvenance({
        tenantId: TENANT_ID,
        turnId: TURN_ID,
        ingressEnvironment: 'dev',
        ingressReleaseSha: 'a'.repeat(40),
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      })
    ).resolves.toMatchObject({
      ingress_environment: 'dev',
      last_worker_environment: 'dev',
    })

    expect(db.updateTable).toHaveBeenCalledWith('chat_turn')
    expect(patch.ingress_environment).toBeDefined()
    expect(patch.ingress_release_sha).toBeDefined()
    expect(patch.last_worker_environment).toBe('dev')
    expect(patch.last_worker_release_sha).toBe('b'.repeat(40))
    expect(query.where).toHaveBeenCalledWith('tenant_id', '=', TENANT_ID)
    expect(query.where).toHaveBeenCalledWith('id', '=', TURN_ID)
    expect(query.where).toHaveBeenCalledWith('status', 'in', [
      'queued',
      'dispatching',
      'running',
      'background',
    ])
  })

  it('rejects untrusted chat-turn provenance before touching the database', async () => {
    const db = { updateTable: vi.fn() }
    const service = new ChatTurnLifecycleService(db as never)

    await expect(
      service.recordRuntimeProvenance({
        tenantId: TENANT_ID,
        turnId: TURN_ID,
        ingressEnvironment: 'dev',
        ingressReleaseSha: 'forged',
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      })
    ).rejects.toThrow('ingress provenance is incomplete or invalid')
    expect(db.updateTable).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'complete multi-request and retry usage',
      attempts: 3,
      outcomes: 3,
      inputs: 3,
      outputs: 3,
      expected: { cumulative_prompt_tokens: 219836, cumulative_completion_tokens: 1446 },
    },
    {
      label: 'an unresolved attempt',
      attempts: 3,
      outcomes: 2,
      inputs: 2,
      outputs: 2,
      expected: {},
    },
    {
      label: 'no persisted attempts',
      attempts: 0,
      outcomes: 0,
      inputs: 0,
      outputs: 0,
      expected: {},
    },
    {
      label: 'an unknown input dimension',
      attempts: 3,
      outcomes: 3,
      inputs: 2,
      outputs: 3,
      expected: { cumulative_completion_tokens: 1446 },
    },
  ])(
    'uses the successful run ledger for $label rather than the final provider turn',
    async ({ attempts, outcomes, inputs, outputs, expected }) => {
      const fixture = terminalFinalizationDatabase({
        successfulReply: true,
        settledActionCount: 4,
        providerAggregate: {
          attempt_count: attempts,
          outcome_count: outcomes,
          input_token_count: inputs,
          output_token_count: outputs,
          prompt_tokens: '219836',
          completion_tokens: '1446',
        },
      })
      const service = new ChatTurnLifecycleService(fixture.db)
      const input = {
        ...replyInput(),
        actionLogId: 'action-log',
        idempotencyKey: 'reply-key',
        commitAuthority: {
          tenantId: TENANT_ID,
          turnId: TURN_ID,
          sessionId: SESSION_ID,
          runId: RUN_ID,
          toolCallId: 'reply-call',
          leaseOwner: 'test-owner',
          leaseGeneration: 1,
          providerTurnUsage: { prompt_tokens: 74193, completion_tokens: 800 },
        },
      }
      vi.mocked(emitRuntimeEvents).mockClear()
      vi.mocked(settleStepRecordInTransaction).mockClear()
      vi.mocked(writeRunTerminalState).mockClear()
      const finalize = () => (service as any).finalizeAssistantReplyAttempt(input, false)
      const phases = { 'turn.main.dispatch_entered_offset_ms': 25 }
      await expect(withStepTimings(phases, () => timeStepAwait('turn.execution_ms', () =>
        withStepTimings({ 'executor_entered_offset_ms': 4 }, finalize))))
        .resolves.toMatchObject({ kind: 'created' })
      expect(settleStepRecordInTransaction).toHaveBeenCalledWith(expect.objectContaining({
        resultJson: expect.objectContaining({
          runtime_authority: { step_id: 'reply-step', step_settled: true },
          runtime_timings: expect.objectContaining({
            'turn.main.dispatch_entered_offset_ms': 25,
            'executor_entered_offset_ms': 4,
          }),
        }),
      }))
      expect(writeRunTerminalState).toHaveBeenCalledWith(expect.objectContaining({
        runId: RUN_ID,
        runtimeTimings: expect.objectContaining({ 'turn.utility.feedback_wait_ms': 0 }),
      }))
      expect(emitRuntimeEvents).toHaveBeenCalledOnce()
      const [drafts, options] = vi.mocked(emitRuntimeEvents).mock.calls[0]!
      expect(options?.db).toBe(fixture.db)
      expect(drafts.map(draft => ({ type: draft.type, eventId: draft.event_id }))).toEqual([
        { type: 'tool.progress', eventId: runtimeEventDedupId('tool', 'reply-step', 'progress', 'chat.tools.chatReplyDelivered') },
        { type: 'tool.completed', eventId: runtimeEventDedupId('tool', 'reply-step', 'completed') },
        { type: 'step.completed', eventId: runtimeEventDedupId('step', 'reply-step', 'completed') },
      ])
      const runPatch = fixture.patches.find(({ table }) => table === 'agent_session_run')!.patch
      expect(runPatch).toMatchObject({ executed_action_count: 5, ...expected })
      const sessionPatch = fixture.patches.find(({ table }) => table === 'agent_session')!.patch
      expect(sessionPatch).toMatchObject(expected)
      expect(fixture.patches.find(({ table }) => table === 'agent_session')!.wheres).toEqual(
        expect.arrayContaining([
          ['tenant_id', '=', TENANT_ID],
          ['id', '=', SESSION_ID],
          ['active_run_id', '=', RUN_ID],
        ])
      )
      for (const dimension of ['cumulative_prompt_tokens', 'cumulative_completion_tokens']) {
        if (!(dimension in expected)) {
          expect(runPatch).not.toHaveProperty(dimension)
          expect(sessionPatch).not.toHaveProperty(dimension)
        }
      }
      expect(
        fixture.selects.find(({ table }) => table === 'ai_provider_attempt as attempt')?.wheres
      ).toEqual(
        expect.arrayContaining([
          ['attempt.tenant_id', '=', TENANT_ID],
          ['attempt.run_id', '=', RUN_ID],
        ])
      )
      // Replay exits before aggregating or writing any counters.
      const aggregateReads = fixture.selects.filter(
        ({ table }) => table === 'ai_provider_attempt as attempt'
      ).length
      const writes = fixture.patches.length
      Object.assign(fixture.turn, createdFinalization().turn)
      await expect(
        (service as any).finalizeAssistantReplyAttempt(
          { ...input, commitAuthority: undefined },
          false
        )
      ).resolves.toMatchObject({ kind: 'already_finalized' })
      expect(fixture.patches).toHaveLength(writes)
      expect(emitRuntimeEvents).toHaveBeenCalledOnce()
      expect(
        fixture.selects.filter(({ table }) => table === 'ai_provider_attempt as attempt')
      ).toHaveLength(aggregateReads)
    }
  )

  it.each(['cancelled', 'expired_lease'] as const)('does not emit reply success after %s', async state => {
    const fixture = terminalFinalizationDatabase({ successfulReply: true, settledActionCount: 4,
      providerAggregate: { attempt_count: 1, outcome_count: 1, input_token_count: 1,
        output_token_count: 1, prompt_tokens: '10', completion_tokens: '5' } })
    vi.mocked(emitRuntimeEvents).mockClear()
    if (state === 'cancelled') Object.assign(fixture.turn, { status: 'cancelled' })
    else vi.mocked(assertChatRunCommitLease).mockRejectedValueOnce(new Error('lease expired'))
    const service = new ChatTurnLifecycleService(fixture.db)
    const pending = (service as any).finalizeAssistantReplyAttempt({ ...replyInput(),
      actionLogId: 'action-log', idempotencyKey: 'reply-key', commitAuthority: {
        tenantId: TENANT_ID, turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID,
        toolCallId: 'reply-call', leaseOwner: 'test-owner', leaseGeneration: 1,
      } }, false)
    if (state === 'cancelled') await expect(pending).resolves.toMatchObject({ kind: 'cancelled' })
    else await expect(pending).rejects.toThrow('lease expired')
    expect(emitRuntimeEvents).not.toHaveBeenCalled()
    expect(fixture.patches).toHaveLength(0)
  })

  it('commits the one reply before display followups and keeps it committed if a followup fails', async () => {
    const fixture = terminalFinalizationDatabase({ successfulReply: true, settledActionCount: 4,
      providerAggregate: { attempt_count: 1, outcome_count: 1, input_token_count: 1,
        output_token_count: 1, prompt_tokens: '10', completion_tokens: '5' } })
    const events = vi.mocked(emitRuntimeEvents)
    events.mockClear()
    vi.mocked(settleStepRecordInTransaction).mockClear()
    vi.mocked(writeRunTerminalState).mockClear()
    let committed = false, aborted = false
    fixture.db.transaction = () => ({ execute: async (work: (trx: any) => Promise<unknown>) => {
      try { const result = await work(fixture.db); committed = true; return result }
      catch (error) { aborted = true; throw error }
    } })
    let ready!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { ready = resolve })
    const tail = new Promise<void>(resolve => { release = resolve })
    events.mockImplementationOnce(async () => {
      expect(committed).toBe(true)
      ready()
      await tail
      throw Object.assign(new Error('SQL contains api_key=must-not-log'), { code: '42703' })
    })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const service = new ChatTurnLifecycleService(fixture.db)
    const notification = vi.spyOn(service as any, 'notifyDeliveredChatResult').mockImplementation(async () => {
      expect(committed).toBe(true)
    })
    try {
      const pending = withStepTimings({}, () => (service as any).finalizeAssistantReplyAttempt({ ...replyInput(),
        actionLogId: 'action-log', idempotencyKey: 'reply-key', commitAuthority: {
          tenantId: TENANT_ID, turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID,
          toolCallId: 'reply-call', leaseOwner: 'test-owner', leaseGeneration: 1,
        } }, false))
      await Promise.race([started, pending.then(() => { throw new Error('No post-commit event group started') })])
      expect(committed).toBe(true)
      expect(aborted).toBe(false)
      expect(settleStepRecordInTransaction).toHaveBeenCalled()
      const persistedTimings = vi.mocked(settleStepRecordInTransaction).mock.calls[0][0].resultJson.runtime_timings as Record<string, number>
      for (const phase of ['writer.finalize.turn_lock_ms', 'writer.finalize.session_lock_ms',
        'writer.finalize.lease_guard_ms', 'writer.finalize.step_lock_ms',
        'writer.finalize.action_log_guard_ms', 'writer.finalize.mail_preview_receipts_ms',
        'writer.finalize.insert_ms', 'writer.finalize.insert_completed_offset_ms',
        'writer.finalize.counters_ms', 'writer.finalize.terminal_state_ms']) {
        expect(Number.isFinite(persistedTimings[phase])).toBe(true)
      }
      expect(writeRunTerminalState).toHaveBeenCalled()
      release()
      await expect(pending).resolves.toMatchObject({ kind: 'created',
        runtimeAuthority: { step_id: 'reply-step', step_settled: true } })
      expect(events).toHaveBeenCalledOnce()
      expect(notification).toHaveBeenCalledOnce()
      expect(warning).toHaveBeenCalledWith('[Chat reply after commit]', expect.objectContaining({
        phase: 'runtime_events', code: '42703', message_id: FINAL_MESSAGE_ID,
      }))
      expect(JSON.stringify(warning.mock.calls)).not.toContain('must-not-log')
    } finally { release(); warning.mockRestore(); notification.mockRestore() }
  })

  it('still aborts the reply if authoritative run terminalization fails, before any followup', async () => {
    const fixture = terminalFinalizationDatabase({ successfulReply: true, settledActionCount: 4,
      providerAggregate: { attempt_count: 1, outcome_count: 1, input_token_count: 1,
        output_token_count: 1, prompt_tokens: '10', completion_tokens: '5' } })
    vi.mocked(emitRuntimeEvents).mockClear()
    vi.mocked(writeRunTerminalState).mockRejectedValueOnce(new Error('authoritative terminal write failed'))
    let committed = false, aborted = false
    fixture.db.transaction = () => ({ execute: async (work: (trx: any) => Promise<unknown>) => {
      try { const result = await work(fixture.db); committed = true; return result }
      catch (error) { aborted = true; throw error }
    } })
    const service = new ChatTurnLifecycleService(fixture.db)
    await expect((service as any).finalizeAssistantReplyAttempt({ ...replyInput(),
      actionLogId: 'action-log', idempotencyKey: 'reply-key', commitAuthority: {
        tenantId: TENANT_ID, turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID,
        toolCallId: 'reply-call', leaseOwner: 'test-owner', leaseGeneration: 1,
      } }, false)).rejects.toThrow('authoritative terminal write failed')
    expect(aborted).toBe(true)
    expect(committed).toBe(false)
    expect(emitRuntimeEvents).not.toHaveBeenCalled()
  })

  it('refuses an old reply before it can replace a successor session usage checkpoint', async () => {
    const fixture = terminalFinalizationDatabase({
      successfulReply: true,
      activeSessionRunId: 'successor-run',
      settledActionCount: 4,
      providerAggregate: {
        attempt_count: 3,
        outcome_count: 3,
        input_token_count: 3,
        output_token_count: 3,
        prompt_tokens: '219836',
        completion_tokens: '1446',
      },
    })
    const service = new ChatTurnLifecycleService(fixture.db)
    vi.mocked(emitRuntimeEvents).mockClear()
    await expect(
      (service as any).finalizeAssistantReplyAttempt(
        {
          ...replyInput(),
          actionLogId: 'action-log',
          idempotencyKey: 'reply-key',
          commitAuthority: {
            tenantId: TENANT_ID,
            turnId: TURN_ID,
            sessionId: SESSION_ID,
            runId: RUN_ID,
            toolCallId: 'reply-call',
            leaseOwner: 'test-owner',
            leaseGeneration: 1,
          },
        },
        false
      )
    ).rejects.toThrow('CHAT_RUN_COMMIT_SESSION_MISMATCH')
    expect(emitRuntimeEvents).not.toHaveBeenCalled()
    expect(fixture.patches).toHaveLength(0)
    expect(fixture.selects.some(({ table }) => table === 'ai_provider_attempt as attempt')).toBe(
      false
    )
  })

  it.each([
    { receipt: true, verified: true, writes: false },
    { receipt: true, verified: false, writes: false },
    { receipt: false, verified: false, writes: true },
  ])(
    'preserves authoritative usage after post-commit closure (receipt=$receipt, verified=$verified)',
    async ({ receipt, verified, writes }) => {
      const { hasExactAuthoritySettledStep } =
        await import('../../ai-employees/canonical/runtime/stepRecovery')
      vi.mocked(hasExactAuthoritySettledStep).mockResolvedValue(verified)
      const predicates: unknown[][] = []
      const updates: Record<string, unknown>[] = []
      const current = {
        session_id: SESSION_ID,
        finished_at: new Date(),
        stop_reason: 'chat_message_create',
        decision_state_after: 'done_candidate',
        cumulative_prompt_tokens: 219836,
        cumulative_completion_tokens: 1446,
        executed_action_count: 5,
      }
      const db: any = {
        selectFrom: (table: string) => {
          const builder: any = {
            select: () => builder,
            where: (...args: unknown[]) => {
              if (table === 'agent_session_step as step') predicates.push(args)
              return builder
            },
            executeTakeFirst: async () => current,
            execute: async () =>
              receipt ? [{ id: 'reply-step', tool_call_id: 'reply-call' }] : [],
          }
          return builder
        },
        updateTable: () => {
          const builder: any = {
            set: (patch: Record<string, unknown>) => {
              updates.push(patch)
              return builder
            },
            where: () => builder,
            execute: async () => [],
          }
          return builder
        },
      }
      const service = new ChatTurnLifecycleService(db)
      for (const usage of [
        { promptTokens: 74193, completionTokens: 800 },
        { promptTokens: 1, completionTokens: 1 },
        { promptTokens: 999999, completionTokens: 9999 },
        {},
      ]) {
        const closure = service.updateReplyUsage({ tenantId: TENANT_ID, runId: RUN_ID, ...usage })
        await expect(closure).resolves.toBeUndefined()
      }
      expect(updates).toHaveLength(writes ? 3 : 0)
      if (writes)
        expect(updates[0]).toMatchObject({
          cumulative_prompt_tokens: 74193,
          cumulative_completion_tokens: 800,
        })
      expect(predicates).toEqual(
        expect.arrayContaining([
          ['step.tenant_id', '=', TENANT_ID],
          ['step.session_id', '=', SESSION_ID],
          ['step.run_id', '=', RUN_ID],
          ['step.tool_key', '=', 'chat_message_create'],
          ['step.status', '=', 'completed'],
          ['step.result_status', '=', 'success'],
        ])
      )
      if (receipt)
        expect(hasExactAuthoritySettledStep).toHaveBeenCalledWith({
          db,
          tenantId: TENANT_ID,
          runId: RUN_ID,
          stepId: 'reply-step',
          toolCallId: 'reply-call',
          toolResult: '',
        })
      vi.mocked(hasExactAuthoritySettledStep).mockResolvedValue(true)
    }
  )

  it('stores only the canonical unavailable notice and keeps the turn failed after explicit reply refusal', async () => {
    const fixture = terminalFinalizationDatabase({ settledActionCount: 1,
      providerAggregate: { attempt_count: 1, outcome_count: 1, input_token_count: 1,
        output_token_count: 1, prompt_tokens: '100', completion_tokens: '20' },
      replySteps: [{ tool_key: 'chat_message_create', result_status: 'error',
        normalized_input_json: { content: 'Inbox: 0 new messages.', details: 'Rejected details.' },
        result_json: { tool_result: JSON.stringify({ schema: 'canonical_agent_tool_error.v1',
          error_code: 'SCHEMA_VALIDATION_FAILED', detected: {
            core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM', unavailable_sources: ['mail'],
          } }) } }],
    })
    const result = await new ChatTurnLifecycleService(fixture.db).finalizeFailure({
      tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID,
      reason: 'chat_reply_persistence_failed', message: 'The reply could not be completed.',
    })
    const message = fixture.insertedValues.find(row => row.table === 'chat_messages')!.value
    expect(message.content).toMatch(/cannot show this answer|kann diese Antwort gerade nicht anzeigen/u)
    expect(message.content).not.toContain('Posteingang konnte nicht geprüft werden.')
    expect(message.content).not.toContain('Inbox: 0 new messages.')
    // A sentence of the server alone is a line of the system, never a message of the assistant.
    expect(message).toMatchObject({ role: 'system', semantic_type: 'error_notice', message_key: 'chat.notice.runFailed',
      message_params: { note: 'access_unconfirmed', source_status_notice: JSON.stringify({ lines: ['Posteingang konnte nicht geprüft werden.'] }) } })
    expect(fixture.insertions.filter(table => table === 'chat_messages')).toHaveLength(1)
    expect(result).toMatchObject({ kind: 'created', turn: { status: 'failed', final_message_id: FINAL_MESSAGE_ID } })
    expect(fixture.patches.find(row => row.table === 'chat_turn')?.patch).toMatchObject({
      status: 'failed', terminal_reason: 'chat_reply_persistence_failed',
    })
    await fixture.rawSql.destroy()
  })

  it('closes a failed run with the five durable actions and complete provider-ledger tokens', async () => {
    const fixture = terminalFinalizationDatabase({
      settledActionCount: 5,
      providerAggregate: {
        attempt_count: 5,
        outcome_count: 5,
        input_token_count: 5,
        output_token_count: 5,
        prompt_tokens: '166581',
        completion_tokens: '781',
      },
    })
    const service = new ChatTurnLifecycleService(fixture.db)

    await expect(
      service.finalizeFailure({
        tenantId: TENANT_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        sessionId: SESSION_ID,
        runId: RUN_ID,
        reason: 'chat_reply_persistence_failed',
        message: 'The reply could not be completed.',
      })
    ).resolves.toMatchObject({ kind: 'created' })

    const runPatch = fixture.patches.find(({ table }) => table === 'agent_session_run')?.patch
    expect(runPatch).toMatchObject({
      executed_action_count: 5,
      cumulative_prompt_tokens: 166581,
      cumulative_completion_tokens: 781,
    })
    expect(fixture.selects.find(({ table }) => table === 'agent_session_run')).toMatchObject({
      forUpdate: true,
      wheres: expect.arrayContaining([
        ['tenant_id', '=', TENANT_ID],
        ['id', '=', RUN_ID],
        ['finished_at', 'is', null],
      ]),
    })
    expect(fixture.selects.find(({ table }) => table === 'agent_session_step')?.wheres).toEqual(
      expect.arrayContaining([
        ['tenant_id', '=', TENANT_ID],
        ['run_id', '=', RUN_ID],
        ['result_status', '!=', 'running'],
      ])
    )
    expect(
      fixture.selects.find(({ table }) => table === 'ai_provider_attempt as attempt')?.wheres
    ).toEqual(
      expect.arrayContaining([
        ['attempt.tenant_id', '=', TENANT_ID],
        ['attempt.run_id', '=', RUN_ID],
      ])
    )
  })

  it.each([{ artifactReceiptState: 'ready' }, { artifactReceiptState: 'rendering' },
    { artifactReceiptState: 'rendering', artifactExtraOutputState: 'rendering' },
    { artifactReceiptState: 'rendering', artifactOutputFormat: 'docx' }])('retains the exact verified ready card and records failure without a new message (%j receipt)', async receipt => {
    const fixture = terminalFinalizationDatabase({ artifactCard: true, ...receipt, settledActionCount: 1,
      providerAggregate: { attempt_count: 1, outcome_count: 1, input_token_count: 1,
        output_token_count: 1, prompt_tokens: '100', completion_tokens: '20' } })
    const result = await new ChatTurnLifecycleService(fixture.db).finalizeFailure({
      tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID,
      reason: 'worker_failed', message: 'The artifact closing reply failed.',
      runtimeFailure: { original_error: { code: 'CHAT_ARTIFACT_REPLY_OUTPUT_UNUSABLE' } },
    })
    expect(result).toMatchObject({ kind: 'created', message: { role: 'system', content: null },
      turn: { status: 'failed', final_message_id: FINAL_MESSAGE_ID } })
    expect(fixture.insertions).not.toContain('chat_messages')
    expect(fixture.patches.find(patch => patch.table === 'agent_session_run')?.patch.error_json)
      .toMatchObject({ cause: { original_error: { code: 'CHAT_ARTIFACT_REPLY_OUTPUT_UNUSABLE' } } })
    const cardRead = fixture.selects.find(select => select.table === 'chat_messages as card')!
    expect(cardRead.wheres).toEqual(expect.arrayContaining([
      ['card.thread_id', '=', THREAD_ID], ['card.chat_turn_id', '=', TURN_ID],
      ['card.semantic_type', '=', 'artifact_revision'], ['card.deleted_at', 'is', null],
    ]))
    const verified = cardRead.wheres.filter(args => typeof (args[0] as any)?.compile === 'function')
      .map(args => (args[0] as any).compile(fixture.rawSql))
    const sql = verified.map(value => value.sql).join(' ')
    for (const fence of ['revision.tenant_id', 'revision.causative_session_id', 'revision.causative_run_id',
      'revision.causative_step_id', 'artifact.owner_user_id', 'artifact.deleted_at IS NULL',
      "output.state = 'ready'", "operation.state = 'succeeded'"]) expect(sql).toContain(fence)
    expect(verified.flatMap(value => value.parameters)).toEqual(expect.arrayContaining([TENANT_ID, SESSION_ID, RUN_ID]))
    // The existing live-byte count must match exactly the required slots; an unfinished
    // secondary export must neither block a sealed PDF nor substitute for an unready PDF.
    expect(verified.flatMap(value => value.parameters)).toContainEqual(['output-id'])
  })

  it.each([{ artifactReceiptState: 'queued' }, { artifactCardDenied: true },
    { artifactReceiptState: 'rendering', artifactOutputState: 'pending' },
    { artifactReceiptState: 'rendering', artifactOutputState: 'pending', artifactExtraOutputState: 'ready' },
    { artifactReceiptState: 'rendering', artifactOutputFormat: 'docx', artifactOutputState: 'pending' },
    { artifactReceiptState: 'rendering', artifactExtraOutputState: 'rendering', artifactCardDenied: true },
    { artifactReceiptState: 'rendering', artifactCardDenied: true }, { artifactReceiptState: 'cancelled' }])(
    'keeps ordinary failure handling when no authorized ready card is verified: %j', async denied => {
      const fixture = terminalFinalizationDatabase({ artifactCard: true, ...denied, settledActionCount: 1,
        providerAggregate: { attempt_count: 0, outcome_count: 0, input_token_count: 0,
          output_token_count: 0, prompt_tokens: null, completion_tokens: null } })
      const result = await new ChatTurnLifecycleService(fixture.db).finalizeFailure({
        tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID,
        reason: 'worker_failed', message: 'The reply could not be completed.',
      })
      expect(result?.message?.semantic_type).toBe('error_notice')
      expect(fixture.insertions).toContain('chat_messages')
    }
  )

  it('keeps a genuinely actionless and providerless failed run at zero', async () => {
    const fixture = terminalFinalizationDatabase({
      settledActionCount: 0,
      providerAggregate: {
        attempt_count: 0,
        outcome_count: 0,
        input_token_count: 0,
        output_token_count: 0,
        prompt_tokens: null,
        completion_tokens: null,
      },
    })
    const service = new ChatTurnLifecycleService(fixture.db)

    await service.finalizeFailure({
      tenantId: TENANT_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
      reason: 'runtime_timeout',
      message: 'The run timed out.',
    })

    expect(fixture.patches.find(({ table }) => table === 'agent_session_run')?.patch).toMatchObject(
      {
        executed_action_count: 0,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
      }
    )
  })

  it('does not present partial provider-ledger token sums as complete counters', async () => {
    const fixture = terminalFinalizationDatabase({
      settledActionCount: 2,
      providerAggregate: {
        attempt_count: 2,
        outcome_count: 1,
        input_token_count: 1,
        output_token_count: 1,
        prompt_tokens: '100',
        completion_tokens: '25',
      },
    })
    const service = new ChatTurnLifecycleService(fixture.db)

    await service.finalizeFailure({
      tenantId: TENANT_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
      reason: 'worker_failed',
      message: 'The worker failed.',
    })

    const runPatch = fixture.patches.find(({ table }) => table === 'agent_session_run')?.patch
    expect(runPatch).toMatchObject({ executed_action_count: 2 })
    expect(runPatch).not.toHaveProperty('cumulative_prompt_tokens')
    expect(runPatch).not.toHaveProperty('cumulative_completion_tokens')
  })

  it('terminally cancels a linked background dependency without creating a final reply', async () => {
    const turn = {
      ...createdFinalization().turn!,
      final_message_id: null,
      status: 'background' as const,
      terminal_reason: 'waiting_for_background_dependency',
      active_run_id: RUN_ID,
      completed_at: null,
    }
    const patches: Array<{ table: string; patch: Record<string, unknown> }> = []
    const db: any = {
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
      }),
      selectFrom: (table: string) => {
        const builder: any = {
          select: () => builder,
          selectAll: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          executeTakeFirst: async () => (table === 'chat_turn' ? turn : undefined),
        }
        return builder
      },
      updateTable: (table: string) => {
        let patch: Record<string, unknown> = {}
        const builder: any = {
          set: (value: Record<string, unknown>) => {
            patch = value
            patches.push({ table, patch })
            return builder
          },
          where: () => builder,
          returning: () => builder,
          returningAll: () => builder,
          execute: async () => [],
          executeTakeFirst: async () =>
            table === 'chat_turn' ? { ...turn, ...patch } : { id: 'updated' },
        }
        return builder
      },
    }
    const service = new ChatTurnLifecycleService(db)

    await expect(
      service.cancelBackgroundDependency({
        tenantId: TENANT_ID,
        turnId: TURN_ID,
        sessionId: SESSION_ID,
        originRunId: RUN_ID,
        dependencyType: 'workplanner',
        dependencyRunId: 'planner-1',
        brokerRunId: 'broker-1',
      })
    ).resolves.toMatchObject({
      kind: 'cancelled',
      turn: {
        status: 'cancelled',
        final_message_id: null,
        active_run_id: null,
        terminal_reason: 'background_dependency_cancelled',
      },
    })
    expect(patches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'agent_session_run',
          patch: expect.objectContaining({
            decision_state_after: 'cancelled',
            stop_reason: 'cancelled_by_user',
          }),
        }),
        expect.objectContaining({
          table: 'agent_session',
          patch: expect.objectContaining({
            status: 'cancelled',
            active_run_id: null,
            lock_status: 'idle',
          }),
        }),
        expect.objectContaining({
          table: 'chat_threads',
          patch: expect.objectContaining({ agent_status: 'idle' }),
        }),
      ])
    )
  })

  it.each(['running', 'background'] as const)('delivers a completed result to its %s turn without releasing a foreground successor', async (status) => {
    const turn = {
      ...createdFinalization().turn!,
      final_message_id: null,
      status,
      terminal_reason: 'background_dependency_ready',
      active_run_id: RUN_ID,
      completed_at: null,
    }
    const patches: Array<{ table: string; patch: Record<string, unknown>; wheres: unknown[][] }> = []
    const insertedValues: Record<string, unknown>[] = []
    const successorRunId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const foregroundSession = { id: SESSION_ID, active_run_id: successorRunId, status: 'active', next_recheck_at: null }
    const insertedMessage = {
      ...createdFinalization().message!,
      id: FINAL_MESSAGE_ID,
      content: 'The persisted dossier is ready.',
      agent_session_run_id: RUN_ID,
    }
    const db: any = {
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
      }),
      selectFrom: (table: string) => {
        const builder: any = {
          select: () => builder,
          selectAll: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          orderBy: () => builder,
          execute: async () => [],
          executeTakeFirst: async () =>
            table === 'chat_turn'
              ? turn
              : table === 'chat_messages' ? insertedMessage
              : table === 'agent_session' ? foregroundSession
              : table === 'agent_session_run'
                ? {
                    id: RUN_ID,
                    session_id: SESSION_ID,
                    chat_turn_id: TURN_ID,
                    decision_state_before: 'background_result_ready',
                  }
                : undefined,
        }
        return builder
      },
      insertInto: (table: string) => {
        const builder: any = {
          values: (value: Record<string, unknown>) => {
            if (table === 'chat_messages') insertedValues.push(value)
            return builder
          },
          returningAll: () => builder,
          onConflict: () => builder,
          execute: async () => [],
          executeTakeFirstOrThrow: async () =>
            table === 'chat_messages' ? insertedMessage : { id: 'inserted' },
        }
        return builder
      },
      updateTable: (table: string) => {
        let patch: Record<string, unknown> = {}
        const wheres: unknown[][] = []
        const builder: any = {
          set: (value: Record<string, unknown>) => {
            patch = value
            patches.push({ table, patch, wheres })
            return builder
          },
          where: (...args: unknown[]) => { wheres.push(args); return builder },
          returning: () => builder,
          returningAll: () => builder,
          execute: async () => [],
          executeTakeFirst: async () => {
            if (table === 'chat_turn') { Object.assign(turn, patch); return turn }
            if (table === 'agent_session') {
              const expectedOwner = wheres.find(where => where[0] === 'active_run_id')?.[2]
              if (foregroundSession.active_run_id !== expectedOwner) return undefined
              Object.assign(foregroundSession, patch)
            }
            return table === 'chat_threads' ? undefined : { id: 'updated' }
          },
        }
        return builder
      },
    }
    const service = new ChatTurnLifecycleService(db)

    const deliveryInput = {
        tenantId: TENANT_ID,
        turnId: TURN_ID,
        sessionId: SESSION_ID,
        originRunId: status === 'background' ? RUN_ID : '88888888-8888-4888-8888-888888888888',
        dependencyType: 'workplanner' as const,
        dependencyRunId: 'planner-1',
        brokerRunId: 'broker-1',
        content: 'The persisted dossier is ready.',
        evidenceResearchRunId: '99999999-9999-4999-8999-999999999999',
      }
    await expect(
      service.finalizeBackgroundDependencyResult(deliveryInput)
    ).resolves.toMatchObject({
      kind: 'created',
      message: { content: 'The persisted dossier is ready.' },
      turn: {
        status: 'completed',
        active_run_id: null,
        final_message_id: FINAL_MESSAGE_ID,
      },
    })
    await expect(service.finalizeBackgroundDependencyResult(deliveryInput)).resolves.toMatchObject({
      kind: 'already_finalized', message: { id: FINAL_MESSAGE_ID } })
    expect(insertedValues).toHaveLength(1)
    expect(patches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'agent_session_run',
          patch: expect.objectContaining({
            decision_state_after: 'done_candidate',
            stop_reason: 'background_result_delivered',
          }),
        }),
        expect.objectContaining({
          table: 'agent_session',
          patch: expect.objectContaining({
            status: 'completed',
            active_run_id: null,
            lock_status: 'idle',
          }),
        }),
        expect.objectContaining({
          table: 'chat_threads',
          patch: expect.objectContaining({ agent_status: 'idle' }),
        }),
      ])
    )
    expect(foregroundSession).toMatchObject({ active_run_id: successorRunId, status: 'active' })
    expect(insertedValues).toContainEqual(expect.objectContaining({
      chat_turn_id: TURN_ID, agent_session_run_id: RUN_ID, agent_session_id: SESSION_ID,
    }))
    for (const table of ['agent_session', 'chat_threads']) {
      const write = patches.find(patch => patch.table === table)!
      expect(write.wheres).toContainEqual([table === 'agent_session' ? 'active_run_id' : 'last_agent_run_id', '=', RUN_ID])
      expect(write.wheres.flat()).not.toContain(successorRunId)
    }
  })

  it('persists an interim research report once without settling its original background turn', async () => {
    const turn = {
      ...createdFinalization().turn!,
      final_message_id: null,
      status: 'background' as const,
      terminal_reason: 'waiting_for_background_dependency',
      active_run_id: RUN_ID,
      completed_at: null,
    }
    const research = {
      id: 'research-1', tenant_id: TENANT_ID, thread_id: THREAD_ID,
      source_message_id: USER_MESSAGE_ID, chat_turn_id: TURN_ID,
      user_id: turn.requested_by_user_id, workplanner_run_id: 'planner-1',
      tool_broker_run_id: 'broker-1',
    }
    const insertedValues: Record<string, unknown>[] = []
    let reportMessage: Record<string, any> | undefined
    const db: any = {
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
      }),
      selectFrom: (table: string) => {
        const builder: any = {
          select: () => builder,
          selectAll: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          executeTakeFirst: async () => table === 'chat_turn' ? turn
            : table === 'evidence_research_run' ? research
              : table === 'agent_session_run' ? { id: RUN_ID, session_id: SESSION_ID, chat_turn_id: TURN_ID }
                : table === 'chat_messages' ? reportMessage : undefined,
        }
        return builder
      },
      insertInto: (table: string) => {
        let values: Record<string, unknown> = {}
        const builder: any = {
          values: (next: Record<string, unknown>) => {
            values = next
            if (table === 'chat_messages') insertedValues.push(next)
            return builder
          },
          returningAll: () => builder,
          onConflict: () => builder,
          execute: async () => [],
          executeTakeFirstOrThrow: async () => {
            if (table === 'chat_messages') {
              reportMessage = { ...createdFinalization().message, ...values }
              return reportMessage
            }
            return { id: 'inserted' }
          },
        }
        return builder
      },
      updateTable: () => { throw new Error('interim reports must not settle turn/session/thread state') },
    }
    const service = new ChatTurnLifecycleService(db)
    const notify = vi.spyOn(service as any, 'notifyDeliveredChatResult').mockResolvedValue(undefined)
    const revalidateDisclosure = vi.fn().mockResolvedValue(true)
    const deliveryInput = {
      tenantId: TENANT_ID, turnId: TURN_ID, sessionId: SESSION_ID, originRunId: RUN_ID,
      dependencyType: 'workplanner' as const, dependencyRunId: 'planner-1', brokerRunId: 'broker-1',
      content: 'Partial research report.', sources: [], evidenceResearchRunId: 'research-1',
      researchReport: { runId: 'research-1', kind: 'interim' as const, revision: 2 },
      revalidateDisclosure,
    }
    const messageId = runtimeEventDedupId('chat-research-report', TENANT_ID, TURN_ID, 'research-1', 'interim', '2')

    const ownerId = research.user_id
    research.user_id = 'another-owner'
    await expect(service.finalizeBackgroundDependencyResult(deliveryInput)).resolves.toMatchObject({ kind: 'stale' })
    expect(insertedValues).toHaveLength(0)
    research.user_id = ownerId
    research.tenant_id = 'another-tenant'
    await expect(service.finalizeBackgroundDependencyResult(deliveryInput)).resolves.toMatchObject({ kind: 'stale' })
    expect(insertedValues).toHaveLength(0)
    research.tenant_id = TENANT_ID
    revalidateDisclosure.mockResolvedValueOnce(false)
    await expect(service.finalizeBackgroundDependencyResult(deliveryInput)).resolves.toMatchObject({ kind: 'stale' })
    expect(insertedValues).toHaveLength(0)
    revalidateDisclosure.mockClear()

    await expect(service.finalizeBackgroundDependencyResult(deliveryInput)).resolves.toMatchObject({
      kind: 'created',
      message: {
        id: messageId, chat_turn_id: null, agent_session_run_id: RUN_ID,
        message_params: {
          research_report_kind: 'interim', research_report_run_id: 'research-1',
          research_report_revision: 2, incomplete: true,
        },
      },
      turn: { status: 'background', active_run_id: RUN_ID, final_message_id: null },
    })
    await expect(service.finalizeBackgroundDependencyResult(deliveryInput)).resolves.toMatchObject({
      kind: 'already_finalized', message: { id: messageId },
    })
    expect(insertedValues).toHaveLength(1)
    expect(revalidateDisclosure).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(turn).toMatchObject({ status: 'background', active_run_id: RUN_ID, final_message_id: null })
  })

  it('drains the next queued turn after an atomic reply commit even without the loop completion callback', async () => {
    const service = new ChatTurnLifecycleService({} as never)
    const finalized = { ...createdFinalization(), runtimeAuthority: { step_id: 'step-1', step_settled: true as const } }
    vi.spyOn(service as any, 'finalizeAssistantReplyAttempt').mockResolvedValue(finalized)
    const dispatch = vi.spyOn(service, 'dispatchNext').mockResolvedValue(null)
    await expect(service.finalizeAssistantReply(replyInput())).resolves.toBe(finalized)
    expect(dispatch).toHaveBeenCalledWith({ tenantId: TENANT_ID, threadId: THREAD_ID, sessionId: SESSION_ID })
  })

  it('calls the AU2 terminal hook once for a newly committed exactly-once reply', async () => {
    const hook = {
      dispatch: vi.fn().mockResolvedValue({
        status: 'completed',
        processed: 1,
        accepted: 1,
        rejected: 0,
        issues: [],
      }),
    }
    const registration = successfulRegistration()
    const service = new ChatTurnLifecycleService({} as never, hook, registration)
    const attempt = vi
      .spyOn(service as never, 'finalizeAssistantReplyAttempt' as never)
      .mockResolvedValueOnce(createdFinalization())
      .mockResolvedValueOnce(createdFinalization('already_finalized'))

    await expect(service.finalizeAssistantReply(replyInput())).resolves.toMatchObject({
      kind: 'created',
    })
    await expect(service.finalizeAssistantReply(replyInput())).resolves.toMatchObject({
      kind: 'already_finalized',
    })

    expect(attempt).toHaveBeenCalledTimes(2)
    expect(registration.register).toHaveBeenCalledTimes(1)
    expect(hook.dispatch).toHaveBeenCalledTimes(1)
    expect(hook.dispatch).toHaveBeenCalledWith({
      delivery: expect.objectContaining({
        kind: 'terminal_artifact_committed',
        eligible_user_message_ids: [USER_MESSAGE_ID],
        fence: expect.objectContaining({
          tenant_id: TENANT_ID,
          thread_id: THREAD_ID,
          turn_id: TURN_ID,
          run_id: RUN_ID,
          terminal_artifact_id: TURN_ID,
          state: 'completed',
          exactly_once: true,
        }),
      }),
      payload: { schema: 'test.structured.v1' },
    })
  })

  it.each(['cancelled', 'stale', 'missing'] as const)(
    'does not call the AU2 hook when finalization is %s',
    async (kind) => {
      const hook = { dispatch: vi.fn() }
      const service = new ChatTurnLifecycleService({} as never, hook as never)
      vi.spyOn(service as never, 'finalizeAssistantReplyAttempt' as never).mockResolvedValue({
        kind,
        message: null,
        turn: null,
      })

      await service.finalizeAssistantReply(replyInput())
      expect(hook.dispatch).not.toHaveBeenCalled()
    }
  )

  it('keeps a shadow-hook failure isolated from the committed primary reply', async () => {
    const hook = { dispatch: vi.fn().mockRejectedValue(new Error('shadow unavailable')) }
    const service = new ChatTurnLifecycleService(
      {} as never,
      hook as never,
      successfulRegistration()
    )
    vi.spyOn(service as never, 'finalizeAssistantReplyAttempt' as never).mockResolvedValue(
      createdFinalization()
    )

    await expect(service.finalizeAssistantReply(replyInput())).resolves.toMatchObject({
      kind: 'created',
      message: { id: FINAL_MESSAGE_ID },
    })
  })

  it('keeps source-registration failure isolated and does not dispatch shadow work', async () => {
    const hook = { dispatch: vi.fn() }
    const registration = {
      register: vi.fn().mockRejectedValue(new Error('object refs unavailable')),
    }
    const service = new ChatTurnLifecycleService({} as never, hook as never, registration)
    vi.spyOn(service as never, 'finalizeAssistantReplyAttempt' as never).mockResolvedValue(
      createdFinalization()
    )

    await expect(service.finalizeAssistantReply(replyInput())).resolves.toMatchObject({
      kind: 'created',
      message: { id: FINAL_MESSAGE_ID },
    })
    expect(hook.dispatch).not.toHaveBeenCalled()
  })

  it('queues production materialization after a terminal reply without model shadow payloads', async () => {
    const trigger = { dispatch: vi.fn().mockResolvedValue({ status: 'queued' }) }
    const service = new ChatTurnLifecycleService(
      {} as never,
      null,
      successfulRegistration(),
      trigger
    )
    vi.spyOn(service as never, 'finalizeAssistantReplyAttempt' as never).mockResolvedValue(
      createdFinalization()
    )

    await expect(service.finalizeAssistantReply(replyInput())).resolves.toMatchObject({
      kind: 'created',
    })
    expect(trigger.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        userMessageId: USER_MESSAGE_ID,
        requestedByUserId: '99999999-9999-4999-8999-999999999999',
      })
    )
  })

  it('schedules both committed original messages before the optional atomic trigger gate', async () => {
    ensurePreparedRetrievalArrival.mockClear()
    const service = new ChatTurnLifecycleService({} as never)
    vi.spyOn(service as never, 'finalizeAssistantReplyAttempt' as never).mockResolvedValue(
      createdFinalization()
    )

    await expect(service.finalizeAssistantReply(replyInput())).resolves.toMatchObject({
      kind: 'created',
    })
    expect(ensurePreparedRetrievalArrival).toHaveBeenCalledTimes(2)
    expect(ensurePreparedRetrievalArrival).toHaveBeenNthCalledWith(1, {
      tenantId: TENANT_ID, userId: '99999999-9999-4999-8999-999999999999',
      objectType: 'chat_message', objectId: USER_MESSAGE_ID,
    })
    expect(ensurePreparedRetrievalArrival).toHaveBeenNthCalledWith(2, {
      tenantId: TENANT_ID, userId: '99999999-9999-4999-8999-999999999999',
      objectType: 'chat_message', objectId: FINAL_MESSAGE_ID,
    })
  })

  it('keeps the two post-commit arrivals independent when one queue call fails', async () => {
    ensurePreparedRetrievalArrival.mockClear()
    ensurePreparedRetrievalArrival.mockRejectedValueOnce(new Error('user arrival unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const service = new ChatTurnLifecycleService({} as never)
    vi.spyOn(service as never, 'finalizeAssistantReplyAttempt' as never).mockResolvedValue(
      createdFinalization()
    )

    await expect(service.finalizeAssistantReply(replyInput())).resolves.toMatchObject({ kind: 'created' })
    expect(ensurePreparedRetrievalArrival).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith(
      '[chat-turn] Retrieval arrival failed after committed terminal reply',
      expect.objectContaining({ messageId: USER_MESSAGE_ID, turnId: TURN_ID })
    )
    warn.mockRestore()
  })

  it.each(['stale', 'cancelled', 'already_finalized'] as const)(
    'does not schedule retrieval arrival for a %s finalization', async (kind) => {
      ensurePreparedRetrievalArrival.mockClear()
      const service = new ChatTurnLifecycleService({} as never)
      vi.spyOn(service as never, 'finalizeAssistantReplyAttempt' as never).mockResolvedValue({
        ...createdFinalization(), kind,
      })

      await service.finalizeAssistantReply(replyInput())
      expect(ensurePreparedRetrievalArrival).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['live previous lease', { previousRun: { lease_expired: false } }, undefined],
    [
      'any persisted step status',
      {},
      [{ id: 'step-1', run_id: RUN_ID, status: 'completed', result_status: 'success' }],
    ],
    ...[
      ['completed write', { tool_key: 'task_create', status: 'completed', result_status: 'success' }],
      ['unknown tool', { tool_key: 'unknown_tool', status: 'completed', result_status: 'success' }],
      ['running read', { tool_key: 'workspace_read', status: 'running', result_status: null }],
      ['failed read', { tool_key: 'workspace_read', status: 'failed', result_status: 'error' }],
      ['unconfirmed read result', { tool_key: 'workspace_read', status: 'completed', result_status: null }],
    ].map(([name, step]) => [name, {}, [
      { id: 'safe-read', run_id: RUN_ID, tool_key: 'workspace_read', status: 'completed', result_status: 'success' },
      { id: 'unsafe-step', run_id: RUN_ID, ...step as Record<string, unknown> },
    ]] as const),
    ['wrong previous turn binding', { previousRun: { chat_turn_id: 'other-turn' } }, undefined],
    ['wrong previous tenant binding', { previousRun: { tenant_id: 'other-tenant' } }, undefined],
    ['wrong previous session binding', { previousRun: { session_id: 'other-session' } }, undefined],
    ['existing final message', { turn: { final_message_id: FINAL_MESSAGE_ID } }, undefined],
    [
      'assistant row attributed to the old run while the final pointer is null',
      {
        assistantMessages: [
          {
            id: FINAL_MESSAGE_ID,
            thread_id: THREAD_ID,
            role: 'assistant',
            agent_session_run_id: RUN_ID,
            chat_turn_id: null,
          },
        ],
      },
      undefined,
    ],
    [
      'assistant row attributed to the turn while the final pointer is null',
      {
        assistantMessages: [
          {
            id: FINAL_MESSAGE_ID,
            thread_id: THREAD_ID,
            role: 'assistant',
            agent_session_run_id: null,
            chat_turn_id: TURN_ID,
          },
        ],
      },
      undefined,
    ],
    [
      'wrong replacement session binding',
      { replacementRun: { session_id: 'other-session' } },
      undefined,
    ],
    ['expired replacement lease', { replacementRun: { lease_live: false } }, undefined],
  ] as const)('does not take over a run with %s', async (_name, overrides, steps) => {
    const fixture = chatTurnReplayClaimDatabase({
      ...overrides,
      ...(steps ? { steps } : {}),
    })
    const service = new ChatTurnLifecycleService(fixture.db)

    await expect(
      (service as any).claimRunTransaction({
        tenantId: TENANT_ID,
        turnId: TURN_ID,
        sessionId: SESSION_ID,
        runId: fixture.replacementRunId,
      })
    ).resolves.toMatchObject({ kind: 'busy' })
    if (_name === 'completed write') {
      expect(fixture.state.updates).toHaveLength(1)
      expect(fixture.state.updates[0].table).toBe('agent_session_run')
      expect(Object.keys(fixture.state.updates[0].patch)).toEqual(['error_json'])
    } else expect(fixture.state.updates).toEqual([])
  })

  it.each([
    { steps: [] },
    { steps: [{ id: 'read-1', run_id: RUN_ID, tool_key: 'workspace_read', status: 'completed', result_status: 'success' }] },
    { steps: [
      { id: 'read-1', run_id: RUN_ID, tool_key: 'workspace_read', status: 'completed', result_status: 'success' },
      { id: 'read-2', run_id: RUN_ID, tool_key: 'connected_system_read', status: 'completed', result_status: 'success' },
    ] },
  ])('takes over an exact expired run with only completed reads and fences its stale finalizer (%#)', async ({ steps }) => {
    const fixture = chatTurnReplayClaimDatabase({ steps })
    const service = new ChatTurnLifecycleService(fixture.db)
    vi.spyOn(service as any, 'deliverDueSubprocessResultsForClaimedRun').mockResolvedValue(
      undefined
    )

    await expect(
      service.claimRun({
        tenantId: TENANT_ID,
        turnId: TURN_ID,
        sessionId: SESSION_ID,
        runId: fixture.replacementRunId,
      })
    ).resolves.toMatchObject({
      kind: 'claimed',
      turn: { active_run_id: fixture.replacementRunId, final_message_id: null },
      sessionVersion: 8,
    })
    expect(fixture.state.session.active_run_id).toBe(fixture.replacementRunId)
    expect(fixture.state.runs[0]).toMatchObject({
      finished_at: expect.any(Date),
      stop_reason: 'chat_turn_replayed',
      decision_state_after: 'cancelled',
      lease_owner: null,
      lease_generation: 2,
    })
    expect(
      fixture.state.updates
        .filter(({ table }) => table === 'chat_turn' || table === 'agent_session')
        .every(({ patch }) => patch.active_run_id !== null)
    ).toBe(true)

    await expect(
      service.finalizeFailure({
        tenantId: TENANT_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        sessionId: SESSION_ID,
        runId: RUN_ID,
        reason: 'worker_failed',
        message: 'A stale old-run failure must not replace the replay reply.',
      })
    ).resolves.toMatchObject({ kind: 'stale', message: null })
    expect(fixture.state.inserts).toBe(0)
  })
})


describe('Jev source scope while Utility is pending', () => {
  const question = 'LKV und ASMÖ'
  const owner = 'Owner settings'
  const hash = (s: string) => createHash('sha256').update(s).digest('hex')
  const turn = { id: TURN_ID, tenant_id: TENANT_ID, thread_id: THREAD_ID,
    user_message_id: USER_MESSAGE_ID, requested_by_user_id: 'owner', agent_id: 'agent', agent_session_id: SESSION_ID } as never
  function fixture(tamper?: (receipt: any) => void, denySource = false) {
    const scope = { turn_id: TURN_ID, tenant_id: TENANT_ID, thread_id: THREAD_ID,
      message_id: USER_MESSAGE_ID, actor_id: 'owner', agent_id: 'agent', session_id: SESSION_ID }
    const read_bundle = { purpose: 'open_work', targets: [{ kind: 'topic', name: 'LKV' }, { kind: 'topic', name: 'ASMÖ' }] }
    const receipt: any = { schema: 'sara.chat-feedback.v1', state: 'running', scope,
      decision: { schema: 'sara.chat-feedback-decision.v1', scope: { ...scope },
        source_hash: hash(question), owner_prefix_hash: hash(owner),
        feedback: { kind: 'full', read_bundle_required: true, read_bundle } } }
    tamper?.(receipt)
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: queries.length === 1 ? [{ event_payload: { chat_feedback: receipt } }]
        : denySource ? [] : [{ content: question }] }
    }, streamQuery: async function* () { throw new Error('unused') } }) as never
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler() } })
    return { db, queries, read_bundle }
  }
  it('reads only the exact source-bound decision, with no Utility completion or wake listener', async () => {
    const { db, queries, read_bundle } = fixture()
    expect(await new ChatTurnLifecycleService(db).readCommittedTurnReadScope(turn, owner)).toEqual({ kind: 'full', read_bundle })
    expect(queries).toHaveLength(2)
    expect(queries[0]!.parameters).toContain(TENANT_ID)
    for (const fence of ['user_roles', 'cancel_requested_at IS NULL', 'superseded_by_message_id IS NULL', 'no_ai_usage']) {
      expect(queries[1]!.sql).toContain(fence)
    }
  })
  it.each(['actor', 'source', 'prefix', 'scope-schema', 'missing-target'])(
    'rejects a changed %s without using unrelated Utility metadata', async reason => {
      const { db } = fixture(r => {
        if (reason === 'actor') r.decision.scope.actor_id = 'another-owner'
        if (reason === 'source') r.decision.source_hash = hash('another request')
        if (reason === 'prefix') r.decision.owner_prefix_hash = hash('changed owner settings')
        if (reason === 'scope-schema') r.decision.feedback.read_bundle.targets = [{ kind: 'company', name: 'LKV' }]
        if (reason === 'missing-target') delete r.decision.feedback.read_bundle
      })
      expect(await new ChatTurnLifecycleService(db).readCommittedTurnReadScope(turn, owner)).toEqual({ kind: 'unavailable' })
    })
  it('keeps denial/cancellation/NoAI from the fresh canonical source gate', async () => {
    const { db } = fixture(undefined, true)
    expect(await new ChatTurnLifecycleService(db).readCommittedTurnReadScope(turn, owner)).toEqual({ kind: 'unavailable' })
  })
  it.each(['running', 'complete'] as const)('reads a source-bound early Lean candidate while receipt is %s', async state => {
    const candidate = { kind: 'lean_ready', conversation_hash: '1'.repeat(64), research_requested: false, comparison_requested: false }
    const { db, queries } = fixture(receipt => {
      receipt.state = state
      receipt.decision.feedback = candidate
      if (state === 'complete') receipt.feedback = candidate
    })
    expect(await new ChatTurnLifecycleService(db).readCommittedTurnLeanCandidate(turn, owner)).toEqual(candidate)
    expect(queries).toHaveLength(2)
    expect(queries[1]!.sql).toContain("turn.final_message_id IS NULL AND turn.status IN ('queued', 'dispatching', 'running')")
    expect(queries[1]!.sql).toContain('no_ai_usage')
  })
  it.each(['source', 'actor', 'prefix', 'schema', 'final-unavailable', 'fresh-denied'] as const)(
    'withholds an early Lean candidate when %s changes', async failure => {
      const { db } = fixture(receipt => {
        receipt.decision.feedback = { kind: 'lean_ready', conversation_hash: '1'.repeat(64), research_requested: false, comparison_requested: false }
        if (failure === 'source') receipt.decision.source_hash = hash('changed')
        if (failure === 'actor') receipt.decision.scope.actor_id = 'another-owner'
        if (failure === 'prefix') receipt.decision.owner_prefix_hash = hash('changed')
        if (failure === 'schema') receipt.decision.schema = 'untrusted'
        if (failure === 'final-unavailable') { receipt.state = 'complete'; receipt.feedback = { kind: 'unavailable' } }
      }, failure === 'fresh-denied')
      expect(await new ChatTurnLifecycleService(db).readCommittedTurnLeanCandidate(turn, owner)).toEqual({ kind: 'unavailable' })
    })
  it('does not expose a pending Utility as completed feedback', async () => {
    const { db, queries } = fixture()
    expect(await new ChatTurnLifecycleService(db).readCommittedTurnFeedback(turn, owner)).toEqual({ kind: 'unavailable' })
    expect(queries).toHaveLength(1)
  })
})


describe('delivered result original-turn origin', () => {
  it.each(['acceptance', 'lane_test', undefined])('reads the original user message with tenant and thread scope (%s)', async origin => {
    const { createRecordingKysely } = await import('../../tests/recording-kysely')
    const { NotificationService } = await import('../NotificationService')
    const f = createRecordingKysely(() => [{ message_params: origin ? { origin } : {} }])
    const notify = vi.spyOn(NotificationService.prototype, 'notifyResultReady').mockResolvedValue(undefined)
    try {
      await (new ChatTurnLifecycleService(f.db) as any).notifyDeliveredChatResult(f.db, {
        tenantId: TENANT_ID, userId: 'owner', threadId: THREAD_ID,
        message: { id: FINAL_MESSAGE_ID, chat_turn_id: TURN_ID, role: 'assistant', semantic_type: 'plain',
          content: 'Ergebnis', message_params: { origin: 'wrong-assistant-origin' } },
      })
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ origin }))
      expect(f.queries).toHaveLength(1)
      expect(f.queries[0].parameters).toEqual([TENANT_ID, TURN_ID, THREAD_ID, THREAD_ID, 'user'])
      expect(f.queries[0].sql).toContain('"source"."id" = "turn"."user_message_id"')
    } finally { notify.mockRestore() }
  })

  it('stamps a completed-write refusal under the old lease fence and delivers in the same claim call', async () => {
    const fixture = chatTurnReplayClaimDatabase({ steps: [{ id: 'write-1', run_id: RUN_ID,
      tool_key: 'task_create', status: 'completed', result_status: 'success' }] })
    const service = new ChatTurnLifecycleService(fixture.db)
    const deliver = vi.spyOn(service, 'finalizeCompletedWriteRefusal').mockResolvedValue(true)
    const result = await service.claimRun({ tenantId: TENANT_ID, turnId: TURN_ID,
      sessionId: SESSION_ID, runId: fixture.replacementRunId })
    expect(result).toMatchObject({ kind: 'busy', completedWriteRefusal: {
      runId: RUN_ID, turnId: TURN_ID, sessionId: SESSION_ID,
      leaseOwner: 'old-owner', leaseGeneration: 1, replacementRunId: fixture.replacementRunId,
    } })
    expect(deliver).toHaveBeenCalledOnce()
    expect(deliver).toHaveBeenCalledWith({ tenantId: TENANT_ID, threadId: THREAD_ID,
      turnId: TURN_ID, sessionId: SESSION_ID, runId: RUN_ID })
    expect(fixture.state.updates.every(update => !('active_run_id' in update.patch))).toBe(true)
  })

  it('retains the durable refusal when immediate delivery fails, without replaying the write', async () => {
    const fixture = chatTurnReplayClaimDatabase({ steps: [{ id: 'write-1', run_id: RUN_ID,
      tool_key: 'task_create', status: 'completed', result_status: 'success' }] })
    const service = new ChatTurnLifecycleService(fixture.db)
    vi.spyOn(service, 'finalizeCompletedWriteRefusal').mockRejectedValue(new Error('database unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const result = await service.claimRun({ tenantId: TENANT_ID, turnId: TURN_ID,
        sessionId: SESSION_ID, runId: fixture.replacementRunId })
      expect(result).toMatchObject({ kind: 'busy', completedWriteRefusal: { runId: RUN_ID } })
      expect(fixture.state.updates).toHaveLength(1)
      expect(Object.keys(fixture.state.updates[0].patch)).toEqual(['error_json'])
    } finally { warn.mockRestore() }
  })

  it.each(['running', 'unknown'])('keeps unconfirmed %s steps fenced even after a completed write', async status => {
    const fixture = chatTurnReplayClaimDatabase({ steps: [
      { id: 'write-1', run_id: RUN_ID, tool_key: 'task_create', status: 'completed', result_status: 'success' },
      { id: 'unconfirmed', run_id: RUN_ID, tool_key: 'workspace_read', status, result_status: null },
    ] })
    const service = new ChatTurnLifecycleService(fixture.db)
    const deliver = vi.spyOn(service, 'finalizeCompletedWriteRefusal').mockResolvedValue(true)
    expect(await service.claimRun({ tenantId: TENANT_ID, turnId: TURN_ID,
      sessionId: SESSION_ID, runId: fixture.replacementRunId })).toMatchObject({ kind: 'busy' })
    expect(deliver).not.toHaveBeenCalled()
    expect(fixture.state.updates).toEqual([])
  })

})


describe('completed-write refusal finalization fences', () => {
  const proof = { schema: 'sara.chat.completed-write-refusal.v1' as const, runId: RUN_ID,
    turnId: TURN_ID, sessionId: SESSION_ID, replacementRunId: 'replacement',
    leaseOwner: 'expired-owner', leaseGeneration: 7, refusedAt: '2026-11-01T06:00:00.000Z' }
  const options = { settledActionCount: 1, writeRefusal: proof, providerAggregate: {
    attempt_count: 1, outcome_count: 0, input_token_count: 1, output_token_count: 0,
    prompt_tokens: '12', completion_tokens: null } }
  const input = { tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID,
    sessionId: SESSION_ID, runId: RUN_ID, reason: 'worker_failed' as const,
    message: 'Interrupted.', requireCompletedWriteRefusal: proof }

  it('finalizes the exact expired write despite an unresolved dead provider attempt', async () => {
    const fixture = terminalFinalizationDatabase(options)
    const result = await new ChatTurnLifecycleService(fixture.db).finalizeFailure(input)
    expect(result?.kind).toBe('created')
    expect(fixture.insertions.filter(table => table === 'chat_messages')).toHaveLength(1)
    expect(fixture.insertedValues.find(row => row.table === 'chat_messages')?.value).toMatchObject({
      semantic_type: 'error_notice', message_key: 'chat.notice.writeInterruptedTask',
      message_params: expect.objectContaining({ names: '"Confirmed test task"' }),
    })
    const lockedRun = fixture.selects.find(row => row.table === 'agent_session_run' && row.forUpdate)!
    expect(lockedRun.wheres).toEqual(expect.arrayContaining([
      ['tenant_id', '=', TENANT_ID], ['id', '=', RUN_ID], ['session_id', '=', SESSION_ID],
      ['chat_turn_id', '=', TURN_ID], ['lease_owner', '=', 'expired-owner'], ['lease_generation', '=', 7],
      ['finished_at', 'is', null],
    ]))
    expect(lockedRun.wheres.some(where => (JSON.stringify((where[0] as any)?.toOperationNode?.()) ?? '').includes('lease_expires_at'))).toBe(true)
    expect(fixture.patches.find(row => row.table === 'agent_session_run')?.patch.error_json)
      .toMatchObject({ completed_write_refusal: proof })
  })

  it.each(['missing_run', 'changed_marker', 'changed_owner', 'blocked', 'open_step', 'open_ask'] as const)(
    'does not finalize when the exact authority is lost: %s', async refusalFence => {
      const fixture = terminalFinalizationDatabase({ ...options, refusalFence })
      const result = await new ChatTurnLifecycleService(fixture.db).finalizeFailure(input)
      expect(result?.kind).toBe('stale')
      expect(fixture.insertions).toEqual([])
      expect(fixture.patches).toEqual([])
    })

  it.each([null, {}, { completed_write_refusal: { ...proof, leaseGeneration: 0 } },
    { completed_write_refusal: { ...proof, refusedAt: 'invalid' } },
    { completed_write_refusal: { ...proof, schema: 'other' } }])('rejects malformed refusal proof (%j)', error => {
      expect(readCompletedWriteRefusal(error)).toBeNull()
    })
})
