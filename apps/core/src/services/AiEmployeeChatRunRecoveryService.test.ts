import { afterEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
import { AiEmployeeChatRunRecoveryService } from './AiEmployeeChatRunRecoveryService'
import { chatTurnLifecycleService, ChatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import * as presentationDelivery from './chat/PresentationCompletionDeliveryService'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import * as connection from '../db/connection'
import * as agentSessions from '../db/repositories/agentSession'
import * as tenantWork from '../db/repositories/tenantWork'
import { RunLeaseService } from '../ai-employees/canonical/runtime/RunLeaseService'
import { renewRuntimeLease } from '../ai-employees/canonical/runtime/loopRunLease'
import { getAiEmployeeRunQueue } from '../queues'

vi.mock('../queues', () => ({
  getAiEmployeeRunQueue: vi.fn(),
  getAiEmployeeRunQueues: () => [getAiEmployeeRunQueue()],
}))

const now = new Date('2026-12-03T03:00:00Z')
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000)
const expiresAt = new Date(now.getTime() + 50_000)
const ref = { tenantId: 'tenant-a', threadId: 'thread-a', sessionId: 'session-a', runId: 'run-a' }
const lease = { owner: 'worker-a', generation: 1 }

function fixture(execute: (query: CompiledQuery) => { rows: Record<string, unknown>[]; numAffectedRows?: bigint }) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return execute(query)
    },
    streamQuery: async function* () { throw new Error('unexpected stream') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.spyOn(connection, 'resolveTenantConnection').mockReturnValue(db)
  return { db, queries }
}

function activity(
  overrides: Partial<NonNullable<Awaited<ReturnType<typeof agentSessions.recoveryReadStalledChatRun>>>> = {},
) {
  return {
    started_at: minutesAgo(61), chat_turn_id: 'turn-a', lease_expires_at: expiresAt, completed_at: null,
    may_finalize: true, last_step_at: null, last_provider_attempt_at: null, ...overrides,
  }
}

function serveActivity(row: ReturnType<typeof activity>) {
  return (query: CompiledQuery) => {
    if (!query.sql.includes(' as "may_finalize"')) return { rows: [] }
    expect(getDatabaseTenantContext()).toMatchObject({ tenantId: ref.tenantId, isPlatformAdmin: false })
    expect(query.parameters.slice(0, 6)).toEqual([
      ref.tenantId, ref.runId, ref.sessionId, ref.threadId, lease.owner, lease.generation,
    ])
    expect(query.sql).toContain('"run"."finished_at" is null')
    expect(query.sql).toContain('session.active_run_id = "run"."id"')
    expect(query.sql).toContain('step.run_id = "run"."id"')
    expect(query.sql).toContain('step.created_at >')
    expect(query.sql).toContain('attempt.run_id = "run"."id"::text')
    expect(query.sql).toContain('attempt.started_at >')
    expect(query.sql).toContain('outcome.attempt_id IS NULL')
    const cutoff = query.parameters.find((parameter): parameter is Date => parameter instanceof Date)
    expect(cutoff).toEqual(minutesAgo(60))
    const lastActivity = Math.max(row.started_at.getTime(),
      row.last_step_at?.getTime() ?? 0, row.last_provider_attempt_at?.getTime() ?? 0)
    return { rows: row.completed_at || lastActivity <= cutoff!.getTime() ? [row] : [] }
  }
}

afterEach(() => vi.restoreAllMocks())

describe('stalled Chat run recovery', () => {
  it.each([
    { title: '61 minutes without progress', row: activity(), recovered: true },
    { title: 'a step 59 minutes ago', row: activity({ last_step_at: minutesAgo(59) }), recovered: false },
    { title: 'a provider attempt 59 minutes ago', row: activity({ last_provider_attempt_at: minutesAgo(59) }), recovered: false },
  ])('checks a valid lease with $title even without a queue job', async ({ row, recovered }) => {
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime())
    const { db } = fixture(serveActivity(row))
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue({ getJobs: async () => [] } as never)
    vi.spyOn(tenantWork, 'listTenantsWithWork').mockResolvedValue([ref.tenantId])
    vi.spyOn(agentSessions, 'listRecoveryOrphanActiveSessionsPage').mockResolvedValue({ rows: [{
      tenant_id: ref.tenantId, source_entity_id: ref.threadId, session_id: ref.sessionId,
      active_run_id: ref.runId, turn_id: row.chat_turn_id, started_at: row.started_at,
      lease_owner: lease.owner, lease_generation: lease.generation, lease_expires_at: expiresAt,
      finished_at: null, stop_reason: null, decision_state_after: null, error_json: null,
    }], next: null })
    const service = new AiEmployeeChatRunRecoveryService(db)
    vi.spyOn(service, 'recoverTerminalPresentationCompletions').mockResolvedValue(undefined)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies')
      .mockResolvedValue({ scanned: 0, released: 0, cancel_requested: 0, errors: 0 })
    vi.spyOn(service, 'recoverOrphanedQueuedTurns').mockResolvedValue({ scanned: 0, dispatched: 0, errors: 0 })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)

    await expect(service.recoverStuckChatRuns()).resolves.toMatchObject({
      recovered_orphaned_active: recovered ? 1 : 0, errors: 0,
    })
    expect(finalize).toHaveBeenCalledTimes(recovered ? 1 : 0)
    if (recovered) {
      expect(finalize).toHaveBeenCalledWith({
        ...ref, turnId: 'turn-a', reason: 'runtime_stalled',
        stallFence: { ...lease, staleBefore: minutesAgo(60) },
        runtimeFailure: {
          checked_at: now, started_at: row.started_at, last_step_at: null,
          last_provider_attempt_at: null, turn_completed_at: null, lease_expires_at: expiresAt,
        },
      })
      expect(log).toHaveBeenCalledWith('[Chat stalled run recovered]', expect.objectContaining({ run_id: ref.runId }))
    }
  })

  it.each([
    { title: 'terminal turn', runtime: 'chat', outcome: 'recovered', row: activity({ completed_at: now }) },
    { title: 'P06 step still owned', runtime: 'chat', outcome: 'stop', row: activity({ may_finalize: false }) },
    { title: 'more recent provider attempt', runtime: 'chat', outcome: 'renewed', row: activity({ last_provider_attempt_at: minutesAgo(59) }) },
    { title: 'non-Chat lease', runtime: 'task', outcome: 'renewed', row: activity() },
  ])('checks before renewal for a $title', async ({ runtime, outcome, row }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    try {
      const { db, queries } = fixture(serveActivity(row))
      const read = vi.spyOn(agentSessions, 'recoveryReadStalledChatRun')
      const finalize = vi.spyOn(AiEmployeeChatRunRecoveryService.prototype, 'finalizeChatRun').mockResolvedValue(true)
      vi.spyOn(console, 'info').mockImplementation(() => undefined)
      const renew = vi.spyOn(RunLeaseService.prototype, 'renew').mockResolvedValue({ runId: ref.runId, ...lease, expiresAt })
      const ctx = {
        db, normalizedInput: { tenantId: ref.tenantId },
        sourceRuntime: { sourceType: runtime, sourceEntityId: ref.threadId },
        sessionBootstrap: { session: { id: ref.sessionId } },
        run: { id: ref.runId, lease_owner: lease.owner, lease_generation: lease.generation, lease_expires_at: expiresAt },
      } as unknown as Parameters<typeof renewRuntimeLease>[0]
      await expect(renewRuntimeLease(ctx)).resolves.toBe(outcome)

      expect(read).toHaveBeenCalledTimes(runtime === 'chat' ? 1 : 0)
      if (runtime === 'chat') expect(queries[0]!.sql).toContain('"run"."lease_expires_at" > statement_timestamp()')
      expect(renew).toHaveBeenCalledTimes(outcome === 'renewed' ? 1 : 0)
      expect(finalize).toHaveBeenCalledTimes(outcome === 'recovered' ? 1 : 0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes the old run for an already terminal turn without writing a second reply', async () => {
    const turn = { id: 'turn-a', tenant_id: ref.tenantId, thread_id: ref.threadId,
      agent_session_id: ref.sessionId, status: 'completed', final_message_id: 'reply-a' }
    const { db, queries } = fixture(query => {
      if (query.sql.startsWith('select') && query.sql.includes('from "chat_turn"')) return { rows: [turn] }
      if (query.sql.startsWith('select') && query.sql.includes('from "agent_session"')) {
        return { rows: [{ id: ref.sessionId, active_run_id: 'successor-run' }] }
      }
      if (query.sql.startsWith('update "agent_session_run"')) return { rows: [], numAffectedRows: 1n }
      return { rows: [] }
    })
    const lifecycle = new ChatTurnLifecycleService(db)
    await expect(lifecycle.finalizeFailure({
      ...ref, turnId: turn.id, reason: 'runtime_stalled', message: 'The run stalled.',
      stallFence: { ...lease, staleBefore: minutesAgo(60) },
    })).resolves.toMatchObject({ kind: 'already_finalized', turn: { final_message_id: 'reply-a' } })
    expect(queries.some(query => query.sql.startsWith('insert'))).toBe(false)
    expect(queries.find(query => query.sql.startsWith('update "agent_session_run"'))?.sql)
      .toContain('turn.status IN (\'completed\', \'failed\', \'cancelled\')')
    const release = queries.find(query => query.sql.startsWith('update "agent_session"'))
    expect(release?.sql).toContain('"active_run_id" =')
    expect(release?.parameters.at(-1)).toBe(ref.runId)
  })

  it.each([true, false])('keeps waiting messages out of turnless stall recovery (still turnless: %s)', async (stillTurnless) => {
    const { db, queries } = fixture(query => {
      if (query.sql.startsWith('select') && query.sql.includes('from "agent_session"')) {
        expect(query.sql).toMatch(/and "id" = \$\d+/)
        expect(query.parameters.at(-1)).toBe(ref.sessionId)
        return { rows: [{ id: ref.sessionId, active_run_id: ref.runId }] }
      }
      if (query.sql.startsWith('update "agent_session_run"')) {
        expect(query.sql).toContain('"chat_turn_id" is null')
        return { rows: stillTurnless ? [{ id: ref.runId }] : [] }
      }
      if (query.sql.startsWith('update "agent_session"')) return { rows: [{ id: ref.sessionId }] }
      if (query.sql.startsWith('update "chat_threads"')) return { rows: [{ id: ref.threadId }] }
      return { rows: [] }
    })
    const finishTurn = vi.spyOn(chatTurnLifecycleService, 'finalizeFailure').mockResolvedValue(null)
    const dispatch = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockResolvedValue(null)
    vi.spyOn(presentationDelivery, 'recoverPresentationCompletionWakes').mockResolvedValue(false)

    const service = new AiEmployeeChatRunRecoveryService(db)
    await expect(service.finalizeChatRun({
      ...ref, turnId: null, reason: 'runtime_stalled',
      stallFence: { ...lease, staleBefore: minutesAgo(60) },
    })).resolves.toBe(stillTurnless)

    expect(finishTurn).not.toHaveBeenCalled()
    expect(queries.some(query => query.sql.startsWith('update "agent_session_pending_event"'))).toBe(false)
    // The language of the notice is read from the message. Nothing may be written there.
    expect(queries.some(query => /^(?:insert into|update|delete from) "chat_messages"/.test(query.sql))).toBe(false)
    const sessionUpdate = queries.find(query => query.sql.startsWith('update "agent_session"'))
    const threadUpdate = queries.find(query => query.sql.startsWith('update "chat_threads"'))
    if (stillTurnless) {
      expect(sessionUpdate?.sql).not.toContain('"next_recheck_at"')
      expect(sessionUpdate?.parameters.at(-1)).toBe(ref.runId)
      expect(threadUpdate?.sql).not.toContain('"last_processed_user_message_id"')
      expect(threadUpdate?.parameters.at(-1)).toBe(ref.runId)
      expect(dispatch).toHaveBeenCalledWith({ tenantId: ref.tenantId, threadId: ref.threadId, sessionId: ref.sessionId })
    } else {
      expect(sessionUpdate).toBeUndefined()
      expect(threadUpdate).toBeUndefined()
      expect(dispatch).not.toHaveBeenCalled()
    }
  })
})

describe('failure notice language', () => {
  it.each([
    ['Hello SARA, please tell me what is on my list.', 'A technical error interrupted the reply.'],
    ['Hallo SARA, was ist auf meiner Liste und bitte kurz.', 'Ein technischer Fehler hat die Antwort unterbrochen.'],
  ])('answers %s in the language of the message', async (content, notice) => {
    const { db } = fixture(query => query.sql.includes('"source"."content"')
      ? { rows: [{ content, requested_by_user_id: 'user-a' }] } : { rows: [] })
    const finalize = vi.spyOn(chatTurnLifecycleService, 'finalizeFailure')
      .mockResolvedValue({ kind: 'cancelled', message: null, turn: null })
    await new AiEmployeeChatRunRecoveryService(db).finalizeChatRun({ ...ref, turnId: 'turn-a', reason: 'worker_failed' })
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ message: notice }))
  })
})
