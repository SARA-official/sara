import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import { withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'

const mocks = vi.hoisted(() => {
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  process.env.BUILD_COMMIT = 'a'.repeat(40)
  return {
    getAiEmployeeRunQueue: vi.fn(),
  }
})

vi.mock('../../queues', () => ({
  getAiEmployeeRunQueue: mocks.getAiEmployeeRunQueue,
  resolveAiEmployeeRunQueueForJob: async () => mocks.getAiEmployeeRunQueue(),
}))

const feedbackMocks = vi.hoisted(() => {
  const waits = new Set<() => void>()
  const wait = vi.fn((_version: number, _timeout: number) => new Promise<void>(resolve => { waits.add(resolve) }))
  return { generate: vi.fn(), request: vi.fn(), wait, close: vi.fn(), ready: true,
    wakeAll: () => { for (const resolve of waits) resolve(); waits.clear() } }
})
const progressMocks = vi.hoisted(() => ({ emit: vi.fn() }))
vi.mock('../../ai-employees/canonical/runtime/loopLifecycle', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-employees/canonical/runtime/loopLifecycle')>(),
  emitChatWorkingStateEvent: progressMocks.emit,
}))

vi.mock('./chatSemanticMessages', async importOriginal => ({
  ...await importOriginal<typeof import('./chatSemanticMessages')>(),
  generateChatTurnFeedback: feedbackMocks.generate,
  loadChatTurnUtilityRequest: feedbackMocks.request,
}))
vi.mock('./ChatMessageWakeListener', async importOriginal => ({
  ...await importOriginal<typeof import('./ChatMessageWakeListener')>(),
  listenForChatMessageWake: vi.fn(async () => ({ get ready() { return feedbackMocks.ready }, version: 0, wait: feedbackMocks.wait, close: feedbackMocks.close })),
}))

import { ChatTurnLifecycleService, readChatTurnModel } from './ChatTurnLifecycleService'

const turn = {
  id: '44444444-4444-4444-8444-444444444444',
  tenant_id: '11111111-1111-4111-8111-111111111111',
  thread_id: '22222222-2222-4222-8222-222222222222',
  user_message_id: '33333333-3333-4333-8333-333333333333',
  requested_by_user_id: '99999999-9999-4999-8999-999999999999',
  agent_id: '88888888-8888-4888-8888-888888888888',
  agent_loop_version: 'canonical',
  agent_session_id: '55555555-5555-4555-8555-555555555555',
  active_run_id: null,
  queue_job_id: null,
  final_message_id: null,
  status: 'dispatching' as const,
  terminal_reason: null,
  cancel_requested_at: null,
  completed_at: null,
  created_at: new Date('2026-08-23T08:19:12.000Z'),
  updated_at: new Date('2026-08-23T08:19:14.000Z'),
  ingress_environment: null,
  ingress_release_sha: null,
  last_worker_environment: null,
  last_worker_release_sha: null,
}

function fakeDatabase() {
  const select: any = {
    select: vi.fn(() => select),
    where: vi.fn(() => select),
    executeTakeFirst: vi.fn().mockResolvedValue(undefined),
  }
  const insert: any = {
    values: vi.fn(() => insert),
    execute: vi.fn().mockResolvedValue([]),
  }
  return {
    selectFrom: vi.fn(() => select),
    insertInto: vi.fn(() => insert),
  }
}

function serviceWithMode(requestExecutionEnabled: boolean) {
  const db = fakeDatabase()
  const service = new ChatTurnLifecycleService(
    db as never,
    null,
    { register: vi.fn() } as never,
    null,
    requestExecutionEnabled
  )
  vi.spyOn(service as any, 'reserveNextDispatch').mockResolvedValue(turn)
  vi.spyOn(service as any, 'markQueueJob').mockResolvedValue(undefined)
  vi.spyOn(service as any, 'markThreadProcessing').mockResolvedValue(undefined)
  vi.spyOn(service as any, 'recordQueueBacklogWait').mockResolvedValue(undefined)
  return { service, db }
}

beforeEach(() => {
  mocks.getAiEmployeeRunQueue.mockReset()
})

describe('ChatTurnLifecycleService Demo request dispatch', () => {
  it('stores the chosen model with the exact tenant turn atomically and preserves it on duplicate admission', async () => {
    const events: unknown[] = []
    let persisted: typeof turn | undefined
    const tx: any = {
      insertInto: vi.fn((table: string) => {
        let values: any
        const query: any = {
          values: (next: unknown) => {
            values = next
            return query
          },
          onConflict: () => query,
          returningAll: () => query,
          executeTakeFirst: async () => {
            if (persisted) return undefined
            persisted = { ...turn, ...values }
            return persisted
          },
          execute: async () => {
            if (table === 'agent_session_pending_event') events.push(values)
            return []
          },
        }
        return query
      }),
      selectFrom: (table: string) => {
        const query: any = {
          innerJoin: () => query,
          select: () => query,
          forKeyShare: () => query,
          selectAll: () => query,
          where: () => query,
          executeTakeFirst: async () => table === 'chat_messages' ? { id: turn.user_message_id } : persisted,
        }
        return query
      },
    }
    const executeTransaction = vi.fn(async (run: (executor: any) => unknown) => run(tx))
    const db = { transaction: () => ({ execute: executeTransaction }) }
    const service = new ChatTurnLifecycleService(db as never, null, { register: vi.fn() } as never)
    const input = {
      tenantId: turn.tenant_id,
      threadId: turn.thread_id,
      userMessageId: turn.user_message_id,
      requestedByUserId: turn.requested_by_user_id,
      agentId: turn.agent_id,
      agentLoopVersion: turn.agent_loop_version,
      agentSessionId: turn.agent_session_id,
      model: 'selected-model',
    }
    await service.createOrGet(input)
    await service.createOrGet({ ...input, model: 'different-model' })
    expect(executeTransaction).toHaveBeenCalledTimes(2)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      tenant_id: turn.tenant_id,
      session_id: turn.agent_session_id,
      dedupe_key: `chat:user_message:${turn.thread_id}:${turn.user_message_id}`,
      event_type: 'chat.message.created',
      merge_key: 'chat.message.created',
      event_payload: { chat_model: 'selected-model', chat_turn_id: persisted?.id },
    })
    await expect(service.createOrGet({ ...input, agentSessionId: null })).rejects.toThrow(
      'requires a durable agent session'
    )
    expect(executeTransaction).toHaveBeenCalledTimes(2)
  })

  it('reads only the exact tenant and message choice, including already-consumed events', async () => {
    const query: any = {
      select: vi.fn(() => query),
      where: vi.fn(() => query),
      executeTakeFirst: vi
        .fn()
        .mockResolvedValue({ event_payload: { chat_model: 'chosen-model' } }),
    }
    const db = { selectFrom: vi.fn(() => query) }
    expect(
      await readChatTurnModel(db as never, turn.tenant_id, turn.thread_id, turn.user_message_id)
    ).toBe('chosen-model')
    expect(query.where).toHaveBeenCalledWith('tenant_id', '=', turn.tenant_id)
    expect(query.where).toHaveBeenCalledWith(
      'dedupe_key',
      '=',
      `chat:user_message:${turn.thread_id}:${turn.user_message_id}`
    )
    expect(query.where).not.toHaveBeenCalledWith('processed_at', 'is', null)
    expect(await readChatTurnModel(db as never, turn.tenant_id, turn.thread_id, null)).toBeNull()
  })
  it('returns a provenance-stamped canonical job without instantiating BullMQ', async () => {
    const { service, db } = serviceWithMode(true)

    const result = await service.dispatchNext({
      tenantId: turn.tenant_id,
      threadId: turn.thread_id,
      sessionId: turn.agent_session_id,
      browserTimeZone: 'Europe/Vienna',
    })

    expect(result).toMatchObject({
      executionMode: 'request',
      queueJobId: `ai_employee_chat_turn_${turn.id}`,
      jobData: {
        tenant_id: turn.tenant_id,
        chat_turn_id: turn.id,
        browser_time_zone: 'Europe/Vienna',
        runtime_environment: 'dev',
        ingress_release_sha: 'a'.repeat(40),
      },
    })
    const pendingInsert = db.insertInto.mock.results[0]?.value
    expect(pendingInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        event_payload: expect.objectContaining({ browser_time_zone: 'Europe/Vienna' }),
      })
    )
    expect(mocks.getAiEmployeeRunQueue).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'reuses the selected-model event without a duplicate wake (request=%s)',
    async (requestMode) => {
      const queue = {
        getJob: vi.fn().mockResolvedValue(undefined),
        add: vi.fn(async (_name, data) => ({ id: `ai_employee_chat_turn_${turn.id}`, data })),
      }
      mocks.getAiEmployeeRunQueue.mockReturnValue(queue)
      const { service, db } = serviceWithMode(requestMode)
      const event = {
        id: 'original-message-event',
        event_payload: { chat_model: 'selected-model' },
      }
      const query = db.selectFrom('agent_session_pending_event')
      query.executeTakeFirst.mockResolvedValue(event)
      const result = await service.dispatchNext({
        tenantId: turn.tenant_id,
        threadId: turn.thread_id,
        sessionId: turn.agent_session_id,
      })
      expect(db.insertInto).not.toHaveBeenCalled()
      expect(result?.jobData).toMatchObject({
        chat_source_message_id: turn.user_message_id,
        agent_session_id: turn.agent_session_id,
        trigger_id: event.id,
      })
      expect(
        await readChatTurnModel(
          db as never,
          turn.tenant_id,
          turn.thread_id,
          result?.jobData.chat_source_message_id
        )
      ).toBe('selected-model')
    }
  )

  it('keeps the default queue producer path unchanged when the bridge is disabled', async () => {
    const queue = {
      getJob: vi.fn().mockResolvedValue(undefined),
      add: vi.fn(async (_name, data) => ({ id: `ai_employee_chat_turn_${turn.id}`, data })),
    }
    mocks.getAiEmployeeRunQueue.mockReturnValue(queue)
    const { service } = serviceWithMode(false)

    const result = await service.dispatchNext({
      tenantId: turn.tenant_id,
      threadId: turn.thread_id,
      sessionId: turn.agent_session_id,
    })

    expect(result?.executionMode).toBe('queue')
    expect(mocks.getAiEmployeeRunQueue).toHaveBeenCalledTimes(1)
    expect(queue.add).toHaveBeenCalledWith(
      'process-run',
      expect.objectContaining({ chat_turn_id: turn.id }),
      expect.objectContaining({ jobId: `ai_employee_chat_turn_${turn.id}` })
    )
  })
})

/** Real SQL compilation, in-memory rows only: exercises the cross-process CAS/receipt contract. */
function feedbackDatabase() {
  const state = {
    receipt: undefined as any, sourceAllowed: true, content: 'Prüfe meine Unterlagen.',
    insertedLines: 0, failPublication: false, notifications: [] as any[], sql: [] as string[],
    failDiagnostics: false, diagnosticsAfterCommit: [] as boolean[], understandingRevoked: false, admissionGate: undefined as Promise<void> | undefined,
  }
  let snapshot: any
  let pendingNotifications: any[] = []
  const client = {
    release: vi.fn(),
    query: vi.fn(async (text: string, values: any[] = []) => {
      state.sql.push(text)
      if (text === 'begin') { snapshot = { receipt: structuredClone(state.receipt), insertedLines: state.insertedLines }; pendingNotifications = [] }
      if (text === 'rollback') { Object.assign(state, snapshot); pendingNotifications = [] }
      if (text === 'commit') {
        for (const payload of pendingNotifications) state.notifications.push({ payload, receipt: structuredClone(state.receipt), lines: state.insertedLines })
        pendingNotifications = []
        feedbackMocks.wakeAll()
      }
      if (text.includes('WITH source AS (')) {
        await state.admissionGate
        if (!state.sourceAllowed) return { rows: [] }
        const event_payload = { thread_id: turn.thread_id, message_id: turn.user_message_id, chat_turn_id: turn.id,
          requested_by_user_id: turn.requested_by_user_id, ...(state.receipt ? { chat_feedback: structuredClone(state.receipt) } : {}) }
        const claimed = !state.receipt
        if (claimed) state.receipt = JSON.parse(values.find(value => typeof value === 'string' && value.startsWith('{')))
        return { rows: [{ id: '66666666-6666-4666-8666-666666666666', event_payload,
          content: state.content, created_at: turn.created_at, has_context_references: false, awaiting_input: false, personality_profile_id: null, claimed }] }
      }
      if (text.includes('SELECT message.content, message.created_at'))
        return { rows: state.sourceAllowed && !(state.understandingRevoked && text.includes('understanding.ai_context_toggled_at'))
          ? [{ content: state.content, created_at: turn.created_at, has_context_references: false, awaiting_input: false }] : [] }
      if (text.includes('AS needs_author')) return { rows: state.sourceAllowed ? [{ needs_author: false }] : [] }
      if (text.startsWith('select') && text.includes('"agent_session_pending_event"'))
        return { rows: [{ id: '66666666-6666-4666-8666-666666666666', event_payload: {
          thread_id: turn.thread_id, message_id: turn.user_message_id, chat_turn_id: turn.id,
          requested_by_user_id: turn.requested_by_user_id, ...(state.receipt ? { chat_feedback: state.receipt } : {}),
        } }] }
      if (text.startsWith('update "agent_session_pending_event"')) {
        const receipt = JSON.parse(values.find(value => typeof value === 'string' && value.startsWith('{')))
        if (text.includes("'{chat_feedback,decision}'")) {
          if (!values.includes(state.receipt?.claim_token)) return { rows: [] }
          state.receipt.decision = receipt
          return { rows: [{ id: '66666666-6666-4666-8666-666666666666' }] }
        }
        if (text.includes("'{chat_feedback,runtime_timings}'")) {
          state.diagnosticsAfterCommit.push(state.notifications.length > 0 && state.receipt?.state === 'complete')
          if (state.failDiagnostics) throw new Error('diagnostics unavailable')
          if (values.includes(state.receipt?.claim_token)) state.receipt.runtime_timings = receipt
          return { rows: [] }
        }
        if (text.includes("NOT (event_payload ? 'chat_feedback')")) {
          if (state.receipt) return { rows: [] }
          state.receipt = receipt
          return { rows: [{ id: '66666666-6666-4666-8666-666666666666' }] }
        }
        if (state.receipt?.claim_token !== receipt.claim_token) return { rows: [] }
        state.receipt = receipt
        return { rows: [{ id: '66666666-6666-4666-8666-666666666666' }] }
      }
      if (text.startsWith('select') && text.includes('"chat_turn"')) return { rows: [turn] }
      if (text.startsWith('select') && text.includes('"chat_messages"')) return { rows: [] }
      if (text.startsWith('insert into "chat_messages"')) {
        if (state.failPublication) throw new Error('line unavailable')
        state.insertedLines++
      }
      if (text.includes('pg_notify')) {
        const payload = JSON.parse(values[1])
        pendingNotifications.push(payload)
      }
      return { rows: [] }
    }),
  }
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } as never }) })
  const service = () => new ChatTurnLifecycleService(db, null, { register: vi.fn() } as never, null, false)
  return { state, db, service }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const actionFeedback = { kind: 'action' as const, text: 'Ich prüfe deine Unterlagen.', research_requested: true, comparison_requested: true }
const feedbackOptions = { ownerSystemPromptPrefix: '<owner>unverändert</owner>' }

describe('ChatTurnLifecycleService durable early feedback owner', () => {
  afterEach(() => vi.unstubAllEnvs())
  beforeEach(() => {
    progressMocks.emit.mockReset().mockResolvedValue(undefined)
    feedbackMocks.generate.mockReset().mockImplementation(async (_db, input) => {
      await input.beforeDispatch({ content: 'Prüfe meine Unterlagen.' })
      return actionFeedback
    })
    feedbackMocks.request.mockReset().mockResolvedValue({ content: 'Prüfe meine Unterlagen.' })
    feedbackMocks.ready = true
    feedbackMocks.wait.mockClear()
    feedbackMocks.close.mockClear()
  })

  it('does not hold MAIN while the routing-fallback status is still publishing', async () => {
    const { service } = feedbackDatabase()
    const display = deferred<void>()
    progressMocks.emit.mockReturnValue(display.promise)
    let notification!: Promise<void>
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      notification = input.onDecisionUnavailable('timeout')
      return { kind: 'unavailable' }
    })
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    await vi.waitFor(() => expect(progressMocks.emit).toHaveBeenCalledOnce())
    expect(progressMocks.emit).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: turn.tenant_id, sessionId: turn.agent_session_id, chatTurnId: turn.id,
      sourceMessageId: turn.user_message_id, toolName: 'chat_routing_fallback',
      progressKey: `${turn.id}:chat_routing_fallback`, presentationScope: 'primary',
    }))
    display.resolve()
    await notification
  })

  it('suppresses a late routing-fallback status after source revocation', async () => {
    const { service, state } = feedbackDatabase()
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      state.sourceAllowed = false
      await input.onDecisionUnavailable('provider_error')
      return { kind: 'unavailable' }
    })
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(progressMocks.emit).not.toHaveBeenCalled()
  })

  it('keeps the ordinary decision when routing-status persistence fails', async () => {
    const { service } = feedbackDatabase()
    progressMocks.emit.mockRejectedValue(new Error('display unavailable'))
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      await input.onDecisionUnavailable('provider_error')
      return { kind: 'unavailable' }
    })
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(progressMocks.emit).toHaveBeenCalledOnce()
  })

  it.each(['true', 'false'])('waits for the durable Jev decision with workspace V2 %s', async workspaceV2 => {
    vi.stubEnv('SARA_AGENT_WORKSPACE_V2', workspaceV2)
    const { service, state } = feedbackDatabase()
    const admitted = deferred<void>(), utility = deferred<typeof actionFeedback>()
    state.admissionGate = admitted.promise
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      await input.beforeDispatch({ content: state.content })
      await input.onDecision({ kind: 'full' })
      return utility.promise
    })
    const completion = service().runTurnFeedback(turn, feedbackOptions)
    const decision = service().waitTurnFeedbackDecision(turn, feedbackOptions)
    let done = false; void decision.then(() => { done = true })
    await vi.waitFor(() => expect(feedbackMocks.wait).toHaveBeenCalled())
    expect(done).toBe(false); expect(feedbackMocks.generate).not.toHaveBeenCalled()
    admitted.resolve()
    await expect(decision).resolves.toEqual({ kind: 'full' })
    expect(state.receipt.state).toBe('running'); expect(state.insertedLines).toBe(0)
    utility.resolve(actionFeedback)
    await expect(completion).resolves.toEqual(actionFeedback)
    expect(feedbackMocks.generate).toHaveBeenCalledOnce()
    expect(state.receipt.decision.feedback).toEqual({ kind: 'full' })
  })

  it('keeps a complete-receipt observer pending across a decision-only wake', async () => {
    const { service, state } = feedbackDatabase()
    const entered = deferred<void>(), jev = deferred<void>(), decided = deferred<void>(), utility = deferred<typeof actionFeedback>()
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      await input.beforeDispatch({ content: state.content }); entered.resolve()
      await jev.promise; await input.onDecision({ kind: 'full' }); decided.resolve()
      return utility.promise
    })
    const core = service().runTurnFeedback(turn, feedbackOptions)
    await entered.promise
    const worker = service().runTurnFeedback(turn, feedbackOptions)
    let complete = false; void worker.then(() => { complete = true })
    await vi.waitFor(() => expect(feedbackMocks.wait).toHaveBeenCalledTimes(1))
    jev.resolve(); await decided.promise
    await vi.waitFor(() => expect(feedbackMocks.wait).toHaveBeenCalledTimes(2))
    expect(complete).toBe(false); expect(state.receipt.state).toBe('running')
    utility.resolve(actionFeedback)
    await expect(Promise.all([core, worker])).resolves.toEqual([actionFeedback, actionFeedback])
    expect(feedbackMocks.generate).toHaveBeenCalledOnce()
  })

  it.each(['actor', 'source', 'owner', 'fresh-denied'] as const)('rejects a tampered or revoked partial decision (%s)', async denied => {
    const { service, state } = feedbackDatabase()
    const { createHash } = await import('node:crypto')
    const hash = (value: string) => createHash('sha256').update(value).digest('hex')
    const scope = { tenant_id: turn.tenant_id, thread_id: turn.thread_id, turn_id: turn.id,
      message_id: turn.user_message_id, actor_id: turn.requested_by_user_id, session_id: turn.agent_session_id, agent_id: turn.agent_id }
    const decision = { schema: 'sara.chat-feedback-decision.v1', scope: { ...scope }, feedback: { kind: 'full' },
      source_hash: hash(state.content), owner_prefix_hash: hash(feedbackOptions.ownerSystemPromptPrefix) }
    state.receipt = { schema: 'sara.chat-feedback.v1', state: 'running', scope, deadline_at: Date.now() + 60000, decision }
    if (denied === 'actor') decision.scope.actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    if (denied === 'source') decision.source_hash = hash('changed')
    if (denied === 'owner') decision.owner_prefix_hash = hash('wrong owner voice')
    if (denied === 'fresh-denied') state.sourceAllowed = false
    await expect(service().waitTurnFeedbackDecision(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(feedbackMocks.generate).not.toHaveBeenCalled()
    expect(state.insertedLines).toBe(0)
  })

  it('replays the dedicated late receipt despite default understanding context=false, but withholds an explicit later toggle', async () => {
    const { service, state } = feedbackDatabase()
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual(actionFeedback)
    const completed = { ...turn, status: 'completed' as const, final_message_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    await expect(service().readCommittedTurnFeedback(completed, feedbackOptions.ownerSystemPromptPrefix)).resolves.toEqual(actionFeedback)
    const replay = state.sql.filter(query => query.includes('understanding.ai_context_toggled_at')).at(-1)!
    expect(replay).toContain("turn.status = 'completed' OR")
    expect(replay).toContain('understanding.ai_context_enabled = false AND understanding.ai_context_toggled_at IS NOT NULL')
    expect(replay).toContain('hidden.no_ai_usage OR hidden.deleted_at IS NOT NULL')
    state.understandingRevoked = true
    await expect(service().readCommittedTurnFeedback(completed, feedbackOptions.ownerSystemPromptPrefix)).resolves.toEqual({ kind: 'unavailable' })
    expect(feedbackMocks.generate).toHaveBeenCalledOnce()
  })

  it('revalidates an active receipt with the original source gates and no claim, provider or publication', async () => {
    const { service, state } = feedbackDatabase()
    await service().runTurnFeedback(turn, feedbackOptions)
    state.sql.length = 0
    await expect(service().readCommittedTurnFeedback(turn, feedbackOptions.ownerSystemPromptPrefix,
      { allowCompleted: false })).resolves.toEqual(actionFeedback)
    expect(state.sql).toHaveLength(2)
    const source = state.sql.find(query => query.includes('SELECT message.content, message.created_at'))!
    expect(source).toContain("turn.final_message_id IS NULL AND turn.status IN ('queued', 'dispatching', 'running')")
    expect(source).not.toContain("turn.status = 'completed' OR")
    expect(source).toContain('turn.cancel_requested_at IS NULL')
    expect(source).toContain('message.ai_context_enabled')
    expect(source).toContain('message.superseded_by_message_id IS NULL')
    expect(source).toContain('thread.owner_user_id')
    expect(source).toContain('public.user_roles')
    expect(source).toContain('ref.no_ai_usage OR ref.deleted_at IS NOT NULL')
    expect(state.sql.every(query => query.startsWith('select') || query.trimStart().startsWith('SELECT'))).toBe(true)
    expect(state.insertedLines).toBe(1)
    expect(feedbackMocks.generate).toHaveBeenCalledOnce()
  })

  it.each(['denied', 'changed-source', 'wrong-owner', 'wrong-scope', 'incomplete', 'missing', 'invalid-feedback'] as const)(
    'rejects an unusable active-only receipt without another claim or provider call: %s', async failure => {
      const { service, state } = feedbackDatabase()
      await service().runTurnFeedback(turn, feedbackOptions)
      if (failure === 'denied') state.sourceAllowed = false
      if (failure === 'changed-source') state.content = 'Source changed after the receipt.'
      if (failure === 'wrong-owner') state.receipt.owner_prefix_hash = 'wrong-owner'
      if (failure === 'wrong-scope') state.receipt.scope.actor_id = 'another-actor'
      if (failure === 'incomplete') state.receipt.state = 'running'
      if (failure === 'missing') state.receipt = undefined
      if (failure === 'invalid-feedback') state.receipt.feedback = { kind: 'made-up-kind' }
      state.sql.length = 0
      await expect(service().readCommittedTurnFeedback(turn, feedbackOptions.ownerSystemPromptPrefix,
        { allowCompleted: false })).resolves.toEqual({ kind: 'unavailable' })
      expect(state.sql.every(query => query.startsWith('select') || query.trimStart().startsWith('SELECT'))).toBe(true)
      expect(feedbackMocks.generate).toHaveBeenCalledOnce()
    })

  it.each([false, true])('records Core phases only after the line commits; diagnostic failure=%s does not replace feedback', async failDiagnostics => {
    const { service, state } = feedbackDatabase()
    state.failDiagnostics = failDiagnostics
    const runtimeTimings = { 'core.ingress.origin_unix_ms': Date.now() } as Record<string, number>
    await expect(withStepTimings(runtimeTimings, () => service().runTurnFeedback(turn, {
      ...feedbackOptions, runtimeTimings,
    }))).resolves.toEqual(actionFeedback)
    expect(state.insertedLines).toBe(1)
    expect(state.receipt.feedback).toEqual(actionFeedback)
    expect(state.diagnosticsAfterCommit).toEqual([true])
    expect(state.notifications.at(-1)?.receipt.runtime_timings).toBeUndefined()
    if (!failDiagnostics) {
      expect(state.receipt.runtime_timings).toMatchObject({
        'turn.utility.publication_committed': 1,
        'turn.utility.publication_transaction_ms': expect.any(Number),
        'turn.utility.publish_insert_ms': expect.any(Number),
      })
      expect(Object.values(state.receipt.runtime_timings).every(value => typeof value === 'number' && Number.isFinite(value))).toBe(true)
    }
  })

  it('one Core/worker race owns the provider; the observer consumes the committed line and receipt', async () => {
    const { service, state } = feedbackDatabase()
    const provider = deferred<typeof actionFeedback>()
    const entered = deferred<void>()
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      await input.beforeDispatch({ content: state.content })
      entered.resolve()
      return provider.promise
    })
    const core = service().runTurnFeedback(turn, feedbackOptions)
    await entered.promise
    const worker = service().runTurnFeedback(turn, feedbackOptions)
    await vi.waitFor(() => expect(feedbackMocks.wait).toHaveBeenCalledTimes(1))
    provider.resolve(actionFeedback)
    await expect(Promise.all([core, worker])).resolves.toEqual([actionFeedback, actionFeedback])
    expect(feedbackMocks.generate).toHaveBeenCalledTimes(1)
    expect(state.insertedLines).toBe(1)
    expect(state.receipt.feedback).toEqual(actionFeedback)
    expect(state.notifications.at(-1)).toMatchObject({ payload: { message_id: turn.user_message_id }, lines: 1, receipt: { state: 'complete' } })
    expect(feedbackMocks.close).toHaveBeenCalledTimes(1)
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual(actionFeedback)
    expect(feedbackMocks.generate).toHaveBeenCalledTimes(1)
  })

  it.each(['cancelled', 'hidden', 'changed'] as const)('fresh %s source denies provider egress and retains an unavailable receipt', async reason => {
    const { service, state } = feedbackDatabase()
    const egress = vi.fn()
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      if (reason === 'changed') state.content = 'Geänderte Frage.'
      else state.sourceAllowed = false
      await input.beforeDispatch({ content: 'Prüfe meine Unterlagen.' })
      egress()
      return actionFeedback
    })
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(egress).not.toHaveBeenCalled()
    expect(state.insertedLines).toBe(0)
    expect(state.receipt.feedback).toEqual({ kind: 'unavailable' })
  })

  it('leaves a queued turn behind an active head unclaimed for the later worker', async () => {
    const { service, state } = feedbackDatabase()
    state.sourceAllowed = false
    await expect(service().runTurnFeedback({ ...turn, status: 'queued' }, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(state.receipt).toBeUndefined()
    expect(feedbackMocks.generate).not.toHaveBeenCalled()
    expect(state.sql[0]).toContain('prior.created_at, prior.id')
    expect(state.sql[0]).toContain('active.finished_at IS NULL')
    expect(state.sql[0]).toContain('ref.no_ai_usage')
  })

  it('releases the decision reader immediately when the source is denied and there is no receipt', async () => {
    const { service, state } = feedbackDatabase()
    state.sourceAllowed = false

    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    await expect(service().waitTurnFeedbackDecision(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(feedbackMocks.generate).not.toHaveBeenCalled()
    expect(feedbackMocks.wait).not.toHaveBeenCalled()
    expect(state.receipt).toBeUndefined()
  })

  it('late cancellation suppresses the action line and semantic authority after the provider completes', async () => {
    const { service, state } = feedbackDatabase()
    feedbackMocks.generate.mockImplementation(async (_db, input) => {
      await input.beforeDispatch({ content: state.content })
      state.sourceAllowed = false
      return actionFeedback
    })
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(state.insertedLines).toBe(0)
    expect(state.receipt.feedback).toEqual({ kind: 'unavailable' })
  })

  it('publication failure preserves the valid verdict in a receipt-only transaction without a second provider call', async () => {
    const { service, state } = feedbackDatabase()
    state.failPublication = true
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual(actionFeedback)
      expect(state.receipt.feedback).toEqual(actionFeedback)
      expect(state.insertedLines).toBe(0)
      expect(feedbackMocks.generate).toHaveBeenCalledTimes(1)
      expect(warning).toHaveBeenCalledOnce()
    } finally { warning.mockRestore() }
  })

  it.each([{ kind: 'skip', research_requested: false, comparison_requested: false }, { kind: 'social', text: 'Hallo!', research_requested: false, comparison_requested: false }, { kind: 'unavailable' }])('notifies completion for $kind without a visible action line', async feedback => {
    const { service, state } = feedbackDatabase()
    feedbackMocks.generate.mockResolvedValue(feedback)
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual(feedback)
    expect(state.insertedLines).toBe(0)
    expect(state.notifications.at(-1)?.payload.message_id).toBe(turn.user_message_id)
  })

  it('an expired other-process claim becomes unavailable without takeover or a second provider call', async () => {
    const { service, state } = feedbackDatabase()
    await service().runTurnFeedback(turn, feedbackOptions)
    state.receipt = { ...state.receipt, state: 'running', deadline_at: Date.now() - 1 }
    feedbackMocks.generate.mockClear()
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(feedbackMocks.generate).not.toHaveBeenCalled()
    expect(feedbackMocks.wait).not.toHaveBeenCalled()
  })

  it('fails closed immediately when LISTEN failed, without blind wait or provider takeover', async () => {
    const { service, state } = feedbackDatabase()
    await service().runTurnFeedback(turn, feedbackOptions)
    state.receipt = { ...state.receipt, state: 'running', deadline_at: Date.now() + 45000 }
    feedbackMocks.ready = false
    feedbackMocks.generate.mockClear()
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(feedbackMocks.wait).not.toHaveBeenCalled()
    expect(feedbackMocks.generate).not.toHaveBeenCalled()
    expect(feedbackMocks.close).toHaveBeenCalledOnce()
  })

  it('rejects a completed receipt for another actor and changed source content', async () => {
    const { service, state } = feedbackDatabase()
    await service().runTurnFeedback(turn, feedbackOptions)
    state.receipt.scope.actor_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    state.receipt.scope.actor_id = turn.requested_by_user_id
    state.content = 'Geänderte Frage.'
    await expect(service().runTurnFeedback(turn, feedbackOptions)).resolves.toEqual({ kind: 'unavailable' })
    expect(feedbackMocks.generate).toHaveBeenCalledTimes(1)
  })
})
