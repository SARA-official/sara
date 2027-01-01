import { afterEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const cutoff = vi.hoisted(() => ({ configured: false, epochMs: null as number | null }))
const queues = vi.hoisted(() => ({ getAiEmployeeRunQueue: vi.fn() }))
vi.mock('../ai-employees/agentTrigger', () => ({ runtimeReentryCutoff: () => cutoff }))
vi.mock('../queues', () => ({
  ...queues,
  getAiEmployeeRunQueues: () => [queues.getAiEmployeeRunQueue()],
}))
import { AiEmployeeChatRunRecoveryService, isChatContextCapacityFailure } from './AiEmployeeChatRunRecoveryService'
import { getAiEmployeeChatRuntimeLimits } from '../config/chatRuntimeLimits'
import { CanonicalAgentContextDeliveryManifestError } from '../toolbroker/harness/CanonicalAgentContextBuilder'
import { ProviderCallError } from '../ai-runtime/gateway/ProviderClientDispatcher'
import * as proactivePolicy from './ProactivePolicy'
import { ChatTurnLifecycleService, chatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import * as chatSemanticMessages from './chat/chatSemanticMessages'
import * as agentSessionRepository from '../db/repositories/agentSession'
import * as tenantWork from '../db/repositories/tenantWork'
import * as connection from '../db/connection'
import * as sharedVoice from '../ai-employees/canonical/sharedVoice'
import * as chatMemoryPassWire from '../ai-employees/canonical/runtime/chatMemoryPassWire'
import { SESSION_WAKE_CAUSE_SCHEMA, sessionWakeCausesFromRows, withSessionWakeCause } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import { ChatService } from './ChatService'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { TenantAccessService } from './TenantAccessService'

const failedChatJob = (input: { turnId?: string | null }) => ({
  data: {
    tenant_id: 'tenant-a',
    session_type: 'chat',
    chat_thread_id: 'thread-a',
    chat_turn_id: input.turnId,
    agent_session_id: 'session-a',
    agent_id: 'agent-a',
    version_id: 'version-a',
    source: 'system',
    requested_by_user_id: 'user-a',
    trigger_id: null,
    reason: 'scheduled_wake',
    override_version_id: null,
    queue_job_id: 'job-a',
  },
})

type QueryRows = Array<Record<string, unknown>>

function database(pages: QueryRows[] | ((query: CompiledQuery) => QueryRows), tenants = ['tenant-a']) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: typeof pages === 'function' ? pages(query) : pages.shift() ?? [] }
    },
    streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.spyOn(connection, 'resolveTenantConnection').mockReturnValue(db)
  vi.spyOn(tenantWork, 'listTenantsWithWork').mockResolvedValue([...tenants])
  return { db, queries }
}

afterEach(() => vi.restoreAllMocks())

describe('chat queue waiting recovery', () => {
  it.each(['human', 'proactive', 'other', 'prewarm'] as const)('handles a %s job after a 20-minute gap', async kind => {
    const job = {
      ...failedChatJob({ turnId: kind === 'prewarm' ? null : 'turn-a' }),
      timestamp: Date.now() - 20 * 60_000,
      remove: vi.fn().mockResolvedValue(undefined),
    }
    queues.getAiEmployeeRunQueue.mockReturnValue({
      getJobs: vi.fn(async (states: string[]) => states.includes('waiting') ? [job] : []),
    })
    if (kind === 'other' || kind === 'prewarm') job.data.agent_session_id = ''
    if (kind === 'prewarm') job.data.reason = 'chat_context_prewarm'
    const fixture = database([
      [], // terminal knowledge intents
      [], // yielding knowledge intents
      ...(kind === 'prewarm' ? [] : [[]]), // external turn
      ...(job.data.agent_session_id ? [[]] : []), // external session
      ...(kind === 'prewarm' ? [] : [kind === 'human' ? [{ id: 'turn-a' }] : []]),
    ])
    vi.spyOn(agentSessionRepository, 'listRecoveryOrphanActiveSessionsPage')
      .mockResolvedValue({ rows: [], next: null })
    const proactive = vi.spyOn(agentSessionRepository, 'readProactiveRunPolicyBinding')
      .mockResolvedValue(kind === 'proactive' ? { user_id: 'user-a', value: {
        schema: 'sara.proactive.settings.v2', thread_id: 'thread-a', agent_id: 'agent-a', session_id: 'session-a',
      } } : undefined)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    vi.spyOn(service, 'recoverTerminalPresentationCompletions').mockResolvedValue(undefined)
    vi.spyOn(service, 'recoverOrphanedQueuedTurns').mockResolvedValue({ scanned: 0, dispatched: 0, errors: 0 })

    const expires = kind === 'other' || kind === 'prewarm'
    await expect(service.recoverStuckChatRuns(getAiEmployeeChatRuntimeLimits({}))).resolves.toMatchObject({
      scanned_waiting: 1, recovered_waiting: expires ? 1 : 0, errors: 0,
    })
    const humanSource = fixture.queries.find(query => query.sql.includes('inner join "chat_messages" as "source"'))
    expect(humanSource?.parameters).toEqual(kind === 'prewarm' ? undefined : ['tenant-a', 'thread-a', 'turn-a', 'user'])
    expect(proactive).toHaveBeenCalledTimes(kind === 'human' ? 0 : 1)
    expect(finalize).toHaveBeenCalledTimes(kind === 'other' ? 1 : 0)
    expect(job.remove).toHaveBeenCalledTimes(expires ? 1 : 0)
    if (kind === 'other') expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ reason: 'queue_wait_timeout' }))
  })
})

describe('orphan queued Chat turn heartbeat pickup', () => {
  it('pages every eligible conversation and dispatches in its own tenant, continuing after one failure', async () => {
    const first = Array.from({ length: 101 }, (_, i) => ({
      tenant_id: 'tenant-a', session_id: `session-${String(i).padStart(3, '0')}`, thread_id: `thread-${i}`,
      __sara_keyset_cursor: JSON.stringify([`session-${String(i).padStart(3, '0')}`]),
    }))
    const last = { tenant_id: 'tenant-b', session_id: 'session-b', thread_id: 'thread-b' }
    const fixture = database([[], first, first.slice(100), [], [last]], ['tenant-a', 'tenant-b'])
    const seen: string[] = []
    const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockImplementation(async (params) => {
      expect(getDatabaseTenantContext()?.tenantId).toBe(params.tenantId)
      seen.push(params.threadId)
      if (params.threadId === 'thread-0') throw new Error('one unavailable queue dispatch')
      return { turn: {} } as any
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const now = new Date('2026-10-12T18:40:00Z')
      await expect(new AiEmployeeChatRunRecoveryService(fixture.db).recoverOrphanedQueuedTurns(now))
        .resolves.toEqual({ scanned: 102, dispatched: 101, errors: 1 })
      expect(seen).toHaveLength(102)
      expect(seen.at(-1)).toBe('thread-b')
      const query = fixture.queries[1]!
      expect(query.sql).toContain('"session"."tenant_id" = "turn"."tenant_id"')
      expect(query.sql).toContain('"session"."active_run_id" is null')
      expect(query.sql).toContain('"turn"."queue_job_id" is null')
      expect(query.sql).toContain('"turn"."active_run_id" is null')
      expect(query.sql).toContain('"turn"."created_at" <')
      expect(query.parameters).toContainEqual(new Date('2026-10-12T18:39:00Z'))
      expect(query.parameters).toContain('queued')
      expect(query.parameters).toContain('cancelled')
      expect(fixture.queries[2]!.parameters).toContain('session-099')
      expect(fixture.queries[4]!.parameters).toContain('tenant-b')
      expect(dispatch).toHaveBeenLastCalledWith({
        tenantId: 'tenant-b', threadId: 'thread-b', sessionId: 'session-b', startRequestExecution: true,
      })
    } finally { dispatch.mockRestore(); log.mockRestore() }
  })

  it('retains canonical human-activity cutoff eligibility and refuses an invalid cutoff', async () => {
    cutoff.configured = true
    cutoff.epochMs = Date.parse('2026-10-12T12:00:00Z')
    const fixture = database([[], []])
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await new AiEmployeeChatRunRecoveryService(fixture.db).recoverOrphanedQueuedTurns()
      expect(fixture.queries[1]!.sql).toContain('exists (select')
      expect(fixture.queries[1]!.sql).toContain('"human"."thread_id" = "session"."source_entity_id"')
      expect(fixture.queries[1]!.parameters).toContainEqual(new Date(cutoff.epochMs))
      cutoff.epochMs = null
      await expect(new AiEmployeeChatRunRecoveryService(fixture.db).recoverOrphanedQueuedTurns())
        .resolves.toEqual({ scanned: 0, dispatched: 0, errors: 1 })
      expect(fixture.queries).toHaveLength(2)
    } finally { cutoff.configured = false; cutoff.epochMs = null; log.mockRestore() }
  })

  it('treats a concurrent run or reservation as owned when the canonical dispatcher refuses pickup', async () => {
    const fixture = database([[], [{ tenant_id: 'tenant-a', session_id: 'session-1', thread_id: 'thread-1' }]])
    const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockResolvedValue(null)
    try {
      await expect(new AiEmployeeChatRunRecoveryService(fixture.db).recoverOrphanedQueuedTurns())
        .resolves.toEqual({ scanned: 1, dispatched: 0, errors: 0 })
    } finally { dispatch.mockRestore() }
  })
})

describe('running Chat turns with finished runs', () => {
  const now = new Date('2026-12-01T22:45:00Z')
  const finishedBefore = new Date('2026-12-01T22:44:00Z')
  const recovery = {
    tenantId: 'tenant-a', threadId: 'thread-a', sessionId: 'session-a', turnId: 'turn-a', runId: 'run-a',
    reason: 'run_interrupted' as const, message: 'SARA was interrupted. Your message is saved.',
    requireTerminalRunBefore: finishedBefore,
  }
  const turn = {
    id: 'turn-a', tenant_id: 'tenant-a', thread_id: 'thread-a', agent_session_id: 'session-a',
    active_run_id: 'run-a', status: 'running', user_message_id: 'user-message-a',
    requested_by_user_id: 'user-a', final_message_id: null, cancel_requested_at: null,
  }

  it('recovers the exact finished owner before the queued pickup runs', async () => {
    const fixture = database([
      [{ turn_id: 'turn-a', thread_id: 'thread-a', session_id: 'session-a', run_id: 'run-a' }],
      [{ tenant_id: 'tenant-a', session_id: 'session-a', thread_id: 'thread-a' }],
    ])
    const finalize = vi.spyOn(chatTurnLifecycleService, 'finalizeFailure').mockImplementation(async () => {
      expect(getDatabaseTenantContext()?.tenantId).toBe('tenant-a')
      expect(getDatabaseTenantContext()?.isPlatformAdmin).toBe(false)
      return null
    })
    const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockResolvedValue({} as never)
    await expect(new AiEmployeeChatRunRecoveryService(fixture.db).recoverOrphanedQueuedTurns(now))
      .resolves.toEqual({ scanned: 1, dispatched: 1, errors: 0 })
    expect(finalize).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledWith(recovery)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({
      tenantId: 'tenant-a', threadId: 'thread-a', sessionId: 'session-a', startRequestExecution: true,
    })
    expect(finalize.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!)
    const discovery = fixture.queries[0]!
    expect(discovery.sql).toContain('"run"."tenant_id" = "turn"."tenant_id"')
    expect(discovery.sql).toContain('"run"."id" = "turn"."active_run_id"')
    expect(discovery.sql).toContain('"run"."finished_at" <=')
    expect(discovery.sql).toContain('"turn"."final_message_id" is null')
    expect(discovery.sql).toContain('"successor"."finished_at" is null')
    expect(discovery.parameters).toContainEqual(finishedBefore)
    expect(discovery.parameters).toContain('running')
  })

  it('settles only mismatched interjections during terminal recovery and delivers the draft before queued pickup', async () => {
    const wake = (id: string, markerId: string, tenantId = 'tenant-a', sessionId = 'session-a') => ({
      id, tenant_id: tenantId, session_id: sessionId, created_at: finishedBefore, processed_at: null as Date | null,
      event_type: 'chat.user_message.interject', event_payload: withSessionWakeCause({}, {
        causeId: markerId, tenantId, sessionId, availableAt: finishedBefore,
        sourceRunId: 'run-a', reason: 'chat.user_message.interject',
      }),
    })
    const bad = wake('incorrect', 'foreign-marker')
    const valid = wake('valid', 'valid')
    const foreign = [wake('other-session', 'foreign-marker', 'tenant-a', 'session-b'),
      wake('other-tenant', 'foreign-marker', 'tenant-b')]
    const wakes = [bad, valid, ...foreign]
    const pending = () => wakes.filter(row => row.tenant_id === recovery.tenantId &&
      row.session_id === recovery.sessionId && !row.processed_at)
    expect(() => sessionWakeCausesFromRows(pending(), recovery)).toThrow('mismatched authority fields')

    const session = { id: 'session-a', active_run_id: 'run-a' as string | null, next_recheck_at: null }
    let reply: Record<string, unknown> | undefined
    const fixture = database(({ sql, parameters }) => {
      if (sql.includes('as "candidate"')) return [{ turn_id: turn.id, thread_id: turn.thread_id, session_id: session.id, run_id: 'run-a' }]
      if (sql.includes('"run"."finished_at" <=')) return [{ id: 'run-a' }]
      if (sql.includes('"refused"."stop_reason"')) return session.active_run_id ? [] : [{
        tenant_id: turn.tenant_id, session_id: session.id, thread_id: turn.thread_id,
      }]
      if (sql.includes('from "chat_turn"')) return [turn]
      if (sql.includes('from "agent_session_run"') && !sql.includes('for no key update')) {
        return [{ id: 'run-a', tenant_id: turn.tenant_id, session_id: session.id, chat_turn_id: turn.id }]
      }
      if (sql.includes('from "agent_session"') && sql.includes('for no key update')) return [session]
      if (sql.startsWith('update "agent_session_pending_event"') && sql.includes('as "marker_id"')) {
        expect(sql).toContain('set "processed_at" = $1, "disposition" = $2 where "tenant_id" = $3 and "session_id" = $4 and "event_type" = $5 and "processed_at" is null and (')
        expect(parameters).toEqual([expect.any(Date), 'session_ended', 'tenant-a', 'session-a', 'chat.user_message.interject'])
        expect(sql).toContain("event_payload -> 'session_wake_cause' ->> 'cause_id' <> id::text")
        expect(sql).toContain("OR event_payload -> 'session_wake_cause' ->> 'tenant_id' <> tenant_id::text")
        expect(sql).toContain("OR event_payload -> 'session_wake_cause' ->> 'session_id' <> session_id::text")
        bad.processed_at = parameters[0] as Date
        return [{ id: bad.id, marker_id: 'foreign-marker' }]
      }
      if (sql.includes('from "agent_session_pending_event"') && parameters.includes(SESSION_WAKE_CAUSE_SCHEMA)) return pending()
      if (sql.startsWith('insert into "chat_messages"')) {
        reply = { id: parameters[0], content: parameters[3] }
        return [reply]
      }
      if (sql.startsWith('update "chat_turn"')) return [{ ...turn, final_message_id: parameters[0], status: parameters[1] }]
      if (sql.startsWith('update "agent_session"')) {
        const activeRunParameter = sql.match(/"active_run_id" = \$(\d+)/)?.[1]
        expect(parameters[Number(activeRunParameter) - 1]).toBeNull()
        session.active_run_id = null
        return [{ id: session.id }]
      }
      return []
    })
    vi.spyOn(agentSessionRepository, 'listStoppedChatStepsPage').mockResolvedValue({ rows: [{
      id: 'draft-a', tenant_id: turn.tenant_id, run_id: 'run-a', session_id: session.id,
      tool_key: 'chat_message_create', result_status: 'success', result_json: null,
      normalized_input_json: { content: 'Die fertige Antwort.', response_language: 'de' },
    } as never], next: null })
    vi.spyOn(sharedVoice, 'loadSourceTurnOwnerPrompt').mockResolvedValue({ ownerPrefix: '', sourceMessage: 'Bitte antworte.',
      sourceRef: 'context_block:source-a', sourceMessageId: turn.user_message_id, turnId: turn.id })
    vi.spyOn(chatMemoryPassWire, 'readChatMemoryPassLogicalCheckpoint')
      .mockRejectedValue(new Error('MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE'))
    vi.spyOn(TenantAccessService.prototype, 'resolveTenantContextFresh').mockResolvedValue({} as never)
    vi.spyOn(ChatService.prototype, 'getThreadById').mockResolvedValue({ id: turn.thread_id } as never)
    const lifecycle = new ChatTurnLifecycleService(fixture.db)
    const finalize = vi.spyOn(chatTurnLifecycleService, 'finalizeFailure').mockImplementation(input => lifecycle.finalizeFailure(input))
    const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockResolvedValue({} as never)
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(new AiEmployeeChatRunRecoveryService(fixture.db).recoverOrphanedQueuedTurns(now))
      .resolves.toEqual({ scanned: 1, dispatched: 1, errors: 0 })
    expect(reply?.content).toBe('Die fertige Antwort.\n\nUnvollständig gespeichert: Der Lauf endete vor der Zustellung der Antwort.')
    await expect(finalize.mock.results[0]?.value).resolves.toMatchObject({ kind: 'created', turn: { status: 'completed', final_message_id: reply?.id } })
    expect(finalize.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({ tenantId: 'tenant-a', threadId: 'thread-a', sessionId: 'session-a', startRequestExecution: true })
    expect(sessionWakeCausesFromRows(pending(), recovery)).toMatchObject([{ causeId: valid.id }])
    expect(foreign.every(row => row.processed_at === null)).toBe(true)
    expect(log).toHaveBeenCalledWith('[Chat recovery] Settling mismatched interjection incorrect, marker "foreign-marker"')
    await fixture.db.destroy()
  })

  it('rechecks the run and its successors under the canonical locks before writing', async () => {
    const fixture = database([[turn], [turn], [{ id: 'session-a' }], []])
    const draft = vi.spyOn(chatSemanticMessages, 'collectStoppedChatReply').mockResolvedValue(null)
    await expect(new ChatTurnLifecycleService(fixture.db).finalizeFailure(recovery))
      .resolves.toMatchObject({ kind: 'stale', turn })
    expect(draft.mock.calls[0]?.[6]).toMatchObject({ finishedDraftOnly: true })
    expect(fixture.queries[1]?.sql).toContain('for no key update')
    expect(fixture.queries[2]?.sql).toContain('for no key update')
    expect(fixture.queries[3]?.sql).toContain('"run"."finished_at" <=')
    expect(fixture.queries[3]?.parameters).toContain('run-a')
    expect(fixture.queries.some(query => /^(update|insert)/i.test(query.sql))).toBe(false)
  })

  it('returns an existing final answer without writing a second message', async () => {
    const settled = { ...turn, status: 'completed', final_message_id: 'answer-a', active_run_id: null }
    const answer = { id: 'answer-a', thread_id: 'thread-a', chat_turn_id: 'turn-a' }
    const fixture = database([[settled], [settled], [answer]])
    await expect(new ChatTurnLifecycleService(fixture.db).finalizeFailure(recovery))
      .resolves.toMatchObject({ kind: 'already_finalized', message: answer })
    expect(fixture.queries.some(query => /^(update|insert)/i.test(query.sql))).toBe(false)
  })
})

describe('failed Chat job recovery ownership', () => {
  it.each([false, true])('keeps an honest capacity notice without asking either user Chat or bound B to start over (B=%s)', async background => {
    const fixture = database([[{ id: 'session-a', active_run_id: 'run-a', decision_state: null }]])
    const binding = vi.spyOn(proactivePolicy, 'readProactiveBinding').mockResolvedValue(background
      ? { settings: { session_id: 'session-a' }, userId: 'user-a' } as never : null)
    const finalize = vi.spyOn(chatTurnLifecycleService, 'finalizeFailure').mockResolvedValue({ kind: 'stale' } as never)
    try {
      await new AiEmployeeChatRunRecoveryService(fixture.db).finalizeChatRun({
        tenantId: 'tenant-a', threadId: 'thread-a', sessionId: 'session-a', runId: 'run-a',
        turnId: 'turn-a', reason: 'worker_failed', semanticFailureReason: 'context_capacity',
      })
      const input = finalize.mock.calls[0]![0]
      expect(input.semanticFailureReason).toBe(background ? undefined : 'context_capacity')
      expect(input.message).not.toMatch(/neuen Chat|neues Gespräch|new chat|new conversation/i)
      if (!background) expect(input.message).toContain('Deine bisherigen Nachrichten bleiben erhalten.')
    } finally { binding.mockRestore(); finalize.mockRestore(); await fixture.db.destroy() }
  })

  it.each([
    'CONTEXT_DELIVERY_MANIFEST_ITEM_OVERFLOW', 'CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW',
    'CONTEXT_DELIVERY_RECEIPT_BYTE_OVERFLOW', 'CONTEXT_DELIVERY_RECEIPT_ROW_OVERFLOW',
    'CONTEXT_DELIVERY_REF_OVERFLOW',
  ])('keeps a pre-loop %s failure on its exact turn with the honest capacity notice', async (code) => {
    const service = new AiEmployeeChatRunRecoveryService({} as never)
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    await expect(service.finalizeChatJobFailure(failedChatJob({ turnId: 'turn-a' }) as never,
      new CanonicalAgentContextDeliveryManifestError(code))).resolves.toBe(true)
    expect(finalize).toHaveBeenCalledWith({ tenantId: 'tenant-a', threadId: 'thread-a',
      reason: 'worker_failed', semanticFailureReason: 'context_capacity', turnId: 'turn-a', sessionId: 'session-a',
      runtimeFailure: expect.objectContaining({ original_error: expect.objectContaining({ code }) }) })
  })

  it('shares strict capacity classification without relabelling integrity, privacy, or generic400 failures', () => {
    const capacity = Object.assign(new ProviderCallError('PROVIDER_HTTP_ERROR', 'Rejected input', 400),
      { providerDetail: { errorStatus: 'context_length_exceeded', message: 'input too long' } })
    expect(isChatContextCapacityFailure(capacity)).toBe(true)
    for (const other of [
      new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_PRIOR_MANIFEST_INVALID'),
      new CanonicalAgentContextDeliveryManifestError('SOURCE_ACCESS_DENIED'),
      Object.assign(new Error('not a typed manifest error'), { code: 'CONTEXT_DELIVERY_RECEIPT_BYTE_OVERFLOW' }),
      Object.assign(new ProviderCallError('PROVIDER_HTTP_ERROR', 'Malformed request', 400),
        { providerDetail: { errorStatus: 'invalid_request_error', message: 'Invalid model option' } }),
    ]) expect(isChatContextCapacityFailure(other)).toBe(false)
  })

  it('does not terminalize a newer turn for a failed session-only wake', async () => {
    const service = new AiEmployeeChatRunRecoveryService({} as never)
    const finalize = vi.spyOn(service, 'finalizeChatRun')

    await expect(
      service.finalizeChatJobFailure(failedChatJob({ turnId: null }) as never, new Error('wake failed'))
    ).resolves.toBe(false)
    expect(finalize).not.toHaveBeenCalled()
  })

  it('terminalizes the exact turn owned by a failed Chat job', async () => {
    const service = new AiEmployeeChatRunRecoveryService({} as never)
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    await expect(
      service.finalizeChatJobFailure(failedChatJob({ turnId: 'turn-a' }) as never, new Error('run failed'))
    ).resolves.toBe(true)
    expect(finalize).toHaveBeenCalledOnce()
    expect(finalize).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      threadId: 'thread-a',
      reason: 'worker_failed',
      errorMessage: expect.stringContaining('SARA could not finish this reply'),
      turnId: 'turn-a',
      sessionId: 'session-a',
    })
  })
})
