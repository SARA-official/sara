import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const mocks = vi.hoisted(() => ({ queue: { getJob: vi.fn(), add: vi.fn() }, resolveQueue: vi.fn(), wake: vi.fn(), binding: vi.fn().mockResolvedValue(null) }))
vi.mock('../../queues', () => ({ resolveAiEmployeeRunQueueForJob: mocks.resolveQueue }))
vi.mock('../ProactivePolicy', async importOriginal => ({
  ...await importOriginal<typeof import('../ProactivePolicy')>(), verifiedProactiveWake: mocks.wake, readProactiveBinding: mocks.binding,
}))
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'

const turn = { id: 'turn-a', tenant_id: 'tenant-a', thread_id: 'thread-a', user_message_id: 'message-a',
  requested_by_user_id: 'user-a', agent_id: 'agent-a', agent_loop_version: 'canonical',
  agent_session_id: 'session-a', queue_job_id: null, created_at: new Date() }

function service(reserve = true) {
  const select = { select: () => select, where: () => select, executeTakeFirst: async () => undefined }
  const insert = { values: () => insert, execute: async () => [] }
  const result = new ChatTurnLifecycleService({ selectFrom: () => select, insertInto: () => insert } as any,
    null, { register: vi.fn() } as any, null, false)
  if (reserve) vi.spyOn(result as any, 'reserveNextDispatch').mockResolvedValue(turn)
  vi.spyOn(result as any, 'markQueueJob').mockResolvedValue(undefined)
  vi.spyOn(result as any, 'markThreadProcessing').mockResolvedValue(undefined)
  vi.spyOn(result as any, 'recordQueueBacklogWait').mockResolvedValue(undefined)
  return result
}

describe('verified proactive wake queue admission', () => {
  beforeEach(() => {
    mocks.wake.mockReset().mockResolvedValue(null)
    mocks.queue.getJob.mockReset().mockResolvedValue(undefined)
    mocks.queue.add.mockReset().mockImplementation(async (_name, data, options) => ({ id: options.jobId, data }))
    mocks.resolveQueue.mockReset().mockResolvedValue(mocks.queue)
  })

  it.each([false, true])('selects the proactive input only for a verified wake (%s)', async wake => {
    if (wake) mocks.wake.mockResolvedValueOnce({ event: { id: 'verified-wake',
      event_payload: { session_wake_cause: { reason: 'proactive.interval' } } } })
    const result = await service().dispatchNext({ tenantId: turn.tenant_id,
      threadId: turn.thread_id, sessionId: turn.agent_session_id })
    expect(mocks.resolveQueue).toHaveBeenCalledWith('chat', `ai_employee_chat_turn_${turn.id}`,
      wake ? 'proactive' : undefined)
    expect(mocks.wake).toHaveBeenCalledWith(expect.anything(), turn.tenant_id,
      turn.thread_id, turn.user_message_id, turn.requested_by_user_id)
    expect(result?.jobData).toMatchObject({ reason: wake ? 'proactive_wakeup' : 'chat_message_created',
      source: wake ? 'heartbeat' : 'manual', source_type: 'chat',
      requested_by_user_id: turn.requested_by_user_id, queue_job_id: `ai_employee_chat_turn_${turn.id}` })
    expect(mocks.queue.add).toHaveBeenCalledWith('process-run', result?.jobData,
      expect.objectContaining({ jobId: `ai_employee_chat_turn_${turn.id}`, attempts: 1 }))
  })
})


describe('9.8 W1 confirmation republishes only an unclaimed verified B turn', () => {
  it.each([true, false])('reuses the dispatching turn with an existing queue job only if verified (%s)', async verified => {
    const queries: Array<{ table: string; filters: unknown[][] }> = []
    const reserved = { ...turn, status: 'dispatching', active_run_id: null, queue_job_id: 'existing-job' }
    const db: any = { transaction: () => ({ execute: (fn: any) => fn(db) }), selectFrom: (table: string) => {
      const filters: unknown[][] = []; queries.push({ table, filters })
      let full = false
      const query: any = new Proxy({}, { get: (_target, key) => {
        if (key === 'selectAll') return () => { full = true; return query }
        if (key === 'where') return (...args: unknown[]) => { filters.push(args); return query }
        if (key === 'executeTakeFirst') return async () => table === 'agent_session'
          ? { id: turn.agent_session_id, active_run_id: null, status: 'active' }
          : full ? reserved : { id: turn.id, status: 'dispatching', active_run_id: null, queue_job_id: 'existing-job' }
        if (key === 'then') return undefined
        return () => query
      } })
      return query
    } }
    mocks.wake.mockResolvedValue(verified ? { event: { id: 'verified-wake' } } : null)
    const lifecycle = new ChatTurnLifecycleService(db, null, { register: vi.fn() } as any, null, false)
    const result = await (lifecycle as any).reserveNextDispatch({ tenantId: turn.tenant_id,
      threadId: turn.thread_id, sessionId: turn.agent_session_id })
    expect(result).toEqual(verified ? reserved : null)
    const candidate = queries.filter(q => q.table === 'chat_turn').at(-1)!
    expect(candidate.filters).toContainEqual(['tenant_id', '=', turn.tenant_id])
    expect(candidate.filters).toContainEqual(['thread_id', '=', turn.thread_id])
    expect(candidate.filters).toContainEqual(['agent_session_id', '=', turn.agent_session_id])
    expect(candidate.filters).toContainEqual(['active_run_id', 'is', null])
  })
  it('keeps an existing waiting job rather than adding a second job on a confirmation tick', async () => {
    mocks.wake.mockResolvedValue({ event: { id: 'verified-wake', event_payload: { session_wake_cause: { reason: 'proactive.interval' } } } })
    mocks.queue.getJob.mockResolvedValue({ id: 'existing-job', getState: async () => 'waiting', data: { exact: true } })
    mocks.queue.add.mockClear()
    const result = await service().dispatchNext({ tenantId: turn.tenant_id,
      threadId: turn.thread_id, sessionId: turn.agent_session_id })
    expect(result?.queueJobId).toBe('existing-job')
    expect(mocks.queue.add).not.toHaveBeenCalled()
  })
})


describe('9.8 W1 actual lifecycle wake outcome', () => {
  it.each([
    { status: 'failed', decision: 'done_candidate', expected: 'failed' },
    { status: 'completed', decision: 'blocked', expected: 'completed' },
    { status: 'cancelled', decision: 'done_candidate', expected: 'cancelled' },
  ])('persists turn=$status despite decision=$decision', async ({ status, decision, expected }) => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query); return { rows: [], numAffectedRows: 1n }
    }, streamQuery: async function* () { yield { rows: [] } } }) as never
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
    mocks.binding.mockResolvedValue({ userId: turn.requested_by_user_id,
      settings: { enabled: true, interval_minutes: 30, session_id: turn.agent_session_id } })
    mocks.wake.mockResolvedValue({ event: { id: 'wake', event_payload: {} } })
    try {
      const lifecycle = new ChatTurnLifecycleService(db, null, { register: vi.fn() } as any, null, false)
      await (lifecycle as any).completeTerminalState(db, { tenantId: turn.tenant_id, turn: { ...turn, status },
        sessionId: null, runId: null, decisionState: decision, stopReason: 'worker_failed', errorJson: null,
        processedUserMessageId: turn.user_message_id, threadStatus: 'idle', completedAt: new Date() })
      const wake = queries.find(query => query.sql.startsWith('update "agent_session_pending_event"'))!
      expect(wake.parameters).toContain(expected)
      expect(wake.sql).toContain("'outcome'")
    } finally { mocks.binding.mockResolvedValue(null); await db.destroy() }
  })
})
