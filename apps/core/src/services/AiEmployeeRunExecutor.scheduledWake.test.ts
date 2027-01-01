import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { withSessionWakeCause } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import { currentStepTimingsSnapshot, withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'

const mocks = vi.hoisted(() => ({
  db: undefined as any,
  execute: vi.fn(),
  contexts: [] as any[],
}))

vi.mock('../ai-employees/registry', () => ({
  getAgentLoopStrategy: () => ({ execute: mocks.execute }),
  resolveRunnableAgentLoopVersionId: (versionId: string) => versionId,
}))
vi.mock('../config/database', () => ({ getDatabase: () => mocks.db }))
vi.mock('./DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (context: unknown, run: () => unknown) => { mocks.contexts.push(context); return run() },
}))

import type { AiEmployeeRunJobData } from '../queues'
import { ChatTimerRequesterUnavailableError, StaleScheduledWakeClaimError } from '../ai-employees/types'
import {
  executeAiEmployeeRunJob,
  isScheduledWakeClaimCurrent,
  resolveAiEmployeeRunSource,
  resolvePresentationScheduledRequester,
} from './AiEmployeeRunExecutor'

const tenantId = 'tenant-1'
const sessionId = 'session-1'
const dispatchId = 'dispatch-1'
const agentId = 'agent-1'
const causeId = 'cause-1'
const dueAt = new Date(Date.now() - 60_000)
const updatedAt = new Date(Date.now() - 120_000)
const queueJobId = `ai_employee_session_${sessionId}_cause_${causeId}`

const session = {
  id: sessionId,
  tenant_id: tenantId,
  session_type: 'research',
  source_entity_type: 'agent_subprocess_dispatch',
  source_entity_id: dispatchId,
  agent_id: agentId,
  agent_loop_version: 'canonical',
  status: 'yielding',
  lock_status: 'processing',
  next_recheck_at: dueAt,
  session_version: 7,
  updated_at: updatedAt,
  active_run_id: null,
}

const claim = {
  sessionId,
  causeId,
  nextRecheckAt: dueAt.toISOString(),
  sessionVersion: 7,
  updatedAt: updatedAt.toISOString(),
}

const jobData: AiEmployeeRunJobData = {
  tenant_id: tenantId,
  task_id: null,
  session_type: 'research',
  source_type: 'research',
  source_entity_type: 'agent_subprocess_dispatch',
  source_entity_id: dispatchId,
  agent_id: agentId,
  version_id: 'canonical',
  source: 'heartbeat',
  requested_by_user_id: null,
  trigger_id: sessionId,
  reason: 'scheduled_recheck',
  override_version_id: null,
  queue_job_id: queueJobId,
  scheduled_wake_claim: claim,
}

function database(options: {
  currentSession?: typeof session | null
  pendingCause?: boolean
  activeRun?: boolean
  task?: Record<string, unknown> | null
}) {
  const mutations: string[] = []
  const reads: string[] = []
  const db = {
    selectFrom(table: string) {
      const query: any = {
        selectAll: () => query,
        select: () => query,
        where: () => query,
        orderBy: () => query,
        limit: () => query,
        forUpdate: () => query,
        forNoKeyUpdate: () => query,
        executeTakeFirst: async () => {
          reads.push(table)
          if (table === 'agent_session') return options.currentSession ?? session
          if (table === 'agent_session_pending_event') {
            return options.pendingCause === false ? undefined : { id: causeId }
          }
          if (table === 'agent_session_run') {
            return options.activeRun ? { id: 'run-1' } : undefined
          }
          if (table === 'task') return options.task ?? undefined
          return undefined
        },
        executeTakeFirstOrThrow: async () => {
          reads.push(table)
          const row = table === 'agent_session' ? (options.currentSession ?? session) : undefined
          if (!row) throw new Error(`Missing ${table} fixture`)
          return row
        },
        execute: async () => [],
      }
      return query
    },
    updateTable(table: string) {
      mutations.push(`update:${table}`)
      throw new Error('scheduled wake admission must not mutate database state')
    },
    insertInto(table: string) {
      mutations.push(`insert:${table}`)
      throw new Error('scheduled wake admission must not mutate database state')
    },
    deleteFrom(table: string) {
      mutations.push(`delete:${table}`)
      throw new Error('scheduled wake admission must not mutate database state')
    },
  }
  return { db, mutations, reads }
}

const provenance = {
  ingressEnvironment: null,
  ingressReleaseSha: null,
  workerEnvironment: 'dev',
  workerReleaseSha: 'a'.repeat(40),
} as const

describe('scheduled wake worker admission', () => {
  beforeEach(() => {
    mocks.execute.mockReset()
    mocks.db = undefined
  })

  it('allows the exact current due session generation and pending cause', async () => {
    const { db, reads } = database({})
    const source = resolveAiEmployeeRunSource(jobData)

    await expect(
      isScheduledWakeClaimCurrent(db as never, jobData, source, 'canonical')
    ).resolves.toBe(true)
    expect(reads).toContain('agent_session')
    expect(reads).toContain('agent_session_pending_event')
  })

  it.each([
    [
      'session generation',
      (current: typeof session) => {
        current.session_version += 1
      },
      undefined,
    ],
    [
      'source identity',
      (current: typeof session) => {
        current.source_entity_id = 'changed-dispatch'
      },
      undefined,
    ],
    [
      'assigned agent',
      (current: typeof session) => {
        current.agent_id = 'agent-2'
      },
      undefined,
    ],
    [
      'terminal or paused status',
      (current: typeof session) => {
        current.status = 'paused'
      },
      undefined,
    ],
    [
      'future schedule',
      (current: typeof session) => {
        const futureAt = new Date(Date.now() + 60_000)
        current.next_recheck_at = futureAt
        jobData.scheduled_wake_claim = { ...claim, nextRecheckAt: futureAt.toISOString() }
      },
      undefined,
    ],
    ['consumed durable cause', () => undefined, { pendingCause: false }],
  ])('denies a stale scheduled wake when %s changed', async (_name, change, dbOptions) => {
    const current = { ...session }
    jobData.scheduled_wake_claim = claim
    change(current)
    const { db } = database({ currentSession: current, ...(dbOptions as object) })

    await expect(
      isScheduledWakeClaimCurrent(
        db as never,
        jobData,
        resolveAiEmployeeRunSource(jobData),
        'canonical'
      )
    ).resolves.toBe(false)
  })

  it('rejects a task wake after its authoritative assignment changes', async () => {
    const taskJob: AiEmployeeRunJobData = {
      ...jobData,
      task_id: 'task-1',
      session_type: 'task',
      source_type: 'task',
      source_entity_type: 'task',
      source_entity_id: 'task-1',
      agent_id: agentId,
      queue_job_id: `ai_employee_session_${sessionId}_cause_${causeId}`,
    }
    const taskSession = {
      ...session,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: 'task-1',
    }
    const { db } = database({
      currentSession: taskSession,
      task: {
        assigned_agent_id: 'agent-2',
        agent_loop_version: 'canonical',
        status: 'in_progress',
        control_state: 'active',
        deleted_at: null,
      },
    })

    await expect(
      isScheduledWakeClaimCurrent(
        db as never,
        taskJob,
        resolveAiEmployeeRunSource(taskJob),
        'canonical'
      )
    ).resolves.toBe(false)
  })

  it('rejects a task-specific ID that disagrees with the canonical source ID', async () => {
    const taskJob: AiEmployeeRunJobData = {
      ...jobData,
      task_id: 'different-task',
      session_type: 'task',
      source_type: 'task',
      source_entity_type: 'task',
      source_entity_id: 'task-1',
    }
    const { db, reads } = database({})

    await expect(
      isScheduledWakeClaimCurrent(
        db as never,
        taskJob,
        resolveAiEmployeeRunSource(taskJob),
        'canonical'
      )
    ).resolves.toBe(false)
    expect(reads).toEqual([])
  })

  it('completes a stale queue job as a no-op without invoking the strategy or mutating state', async () => {
    const { db, mutations } = database({ currentSession: { ...session, session_version: 8 } })
    mocks.db = db
    const updateProgress = vi.fn()
    const log = vi.fn()

    const result = await executeAiEmployeeRunJob(jobData, provenance, { updateProgress, log })

    expect(result).toMatchObject({ sessionId, runId: '', status: 'completed', actionLogId: null })
    expect(mocks.execute).not.toHaveBeenCalled()
    expect(updateProgress).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('STALE_SCHEDULED_WAKE_SKIPPED'))
    expect(mutations).toEqual([])
  })

  it('passes a current scheduled wake claim through to the runtime strategy', async () => {
    const { db } = database({})
    mocks.db = db
    const result = {
      sessionId,
      runId: 'run-1',
      versionId: 'canonical',
      status: 'completed' as const,
      actionLogId: null,
    }
    mocks.execute.mockResolvedValue(result)

    await expect(executeAiEmployeeRunJob(jobData, provenance)).resolves.toEqual(result)

    expect(mocks.execute).toHaveBeenCalledOnce()
    expect(mocks.execute.mock.calls[0]?.[0]).toMatchObject({ scheduledWakeClaim: claim })
  })

  it('marks worker pre-turn strategy dispatch before the pending runtime completes', async () => {
    const { db, mutations } = database({})
    mocks.db = db
    const result = { sessionId, runId: 'run-1', versionId: 'canonical',
      status: 'completed' as const, actionLogId: null }
    let release!: () => void, entered!: () => void
    const runtimePending = new Promise<void>(resolve => { release = resolve })
    const strategyEntered = new Promise<void>(resolve => { entered = resolve })
    const timings: Record<string, number> = {
      'worker.pre_turn.origin_monotonic_ms': performance.now(),
    }
    mocks.execute.mockImplementationOnce(async () => {
      const snapshot = currentStepTimingsSnapshot()
      expect(snapshot['worker.pre_turn.executor_prepare_ms']).toBeGreaterThanOrEqual(0)
      expect(snapshot['worker.pre_turn.strategy_dispatch_started_monotonic_ms']).toBeGreaterThanOrEqual(
        timings['worker.pre_turn.origin_monotonic_ms'])
      expect(snapshot).not.toHaveProperty('worker.pre_turn.strategy_dispatch_ms')
      entered()
      await runtimePending
      return result
    })
    let finished = false
    const pending = withStepTimings(timings, () => executeAiEmployeeRunJob(jobData, provenance))
      .finally(() => { finished = true })
    await strategyEntered
    expect(finished).toBe(false)
    expect(mocks.execute).toHaveBeenCalledOnce()
    expect(mocks.execute.mock.calls[0]?.[0]).toMatchObject({ scheduledWakeClaim: claim })
    expect(mutations).toEqual([])
    release()
    await expect(pending).resolves.toBe(result)
  })

  it('treats a claim lost at the atomic session-start CAS as a transport no-op', async () => {
    const { db } = database({})
    mocks.db = db
    mocks.execute.mockRejectedValue(new StaleScheduledWakeClaimError())
    const log = vi.fn()

    await expect(executeAiEmployeeRunJob(jobData, provenance, { log })).resolves.toMatchObject({
      sessionId,
      runId: '',
      status: 'completed',
    })
    expect(mocks.execute).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('STALE_SCHEDULED_WAKE_SKIPPED'))
  })
})


describe('presentation-only originating Chat scheduled requester', () => {
  const userId = 'original-auth-user'
  const threadId = 'original-thread'
  const sourceRunId = 'original-run'
  const presentationJobId = 'presentation-job'
  const origin = { kind: 'chat', session_id: sessionId, run_id: sourceRunId, conversation_id: threadId }
  const chatSession = { ...session, session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: threadId }
  const chatJob: AiEmployeeRunJobData = { ...jobData, session_type: 'chat', source_type: 'chat',
    source_entity_type: 'chat_thread', source_entity_id: threadId, chat_thread_id: threadId, scheduled_wake_claim: claim }
  const cause = { id: causeId, event_type: 'session.presentation_finished', created_at: dueAt,
    event_payload: withSessionWakeCause({ job_id: presentationJobId, outcome: 'partial', thread_id: threadId,
      source_run_id: sourceRunId, requested_by_user_id: userId, result: { incomplete: ['all notices'] } },
      { causeId, tenantId, sessionId, sourceRunId, reason: 'presentation.finished', availableAt: dueAt }) }

  function presentationDb(options: { causes?: any[]; origin?: any; source?: any; membership?: boolean; sessionStatus?: string } = {}) {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const sql = query.sql
      if (sql.includes('from "agent_session_pending_event"')) return { rows: options.causes ?? [cause] }
      if (sql.includes('from "agent_session"')) return { rows: [{ ...chatSession, status: options.sessionStatus ?? chatSession.status }] }
      if (sql.includes('from "ai_knowledge_job"')) return { rows: [{ user_id: userId, status: 'partial',
        metadata_json: JSON.stringify({ schema: 'audio-presentation-job.v1', origin: options.origin ?? origin }) }] }
      if (sql.includes('from "agent_session_run" as "run"')) return { rows: [{
        id: sessionId, status: 'yielding', session_type: 'chat', source_entity_type: 'chat_thread',
        agent_id: agentId, turn_agent_id: agentId, active_run_id: null,
        requested_by_user_id: userId, agent_session_id: sessionId, thread_id: threadId,
        turn_status: 'completed', cancel_requested_at: null, owner_user_id: userId, visibility: 'private', ...options.source,
      }] }
      if (sql.includes('from "chat_turn"')) return { rows: [{ requested_by_user_id: 'other-user', thread_id: threadId, agent_session_id: sessionId, user_message_id: 'other-message' }] }
      if (sql.includes('from "user_roles"')) return { rows: options.membership === false ? [] : [{ tenant_id: tenantId, role: 'user' }] }
      return { rows: [] }
    }, streamQuery: async function* () { throw new Error('unused') } }) as never
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
    return { db, queries }
  }

  it('runs the existing Chat strategy for the verified original requester and exact claimed session', async () => {
    const { db, queries } = presentationDb()
    mocks.db = db
    mocks.execute.mockReset()
    mocks.contexts.length = 0
    mocks.execute.mockResolvedValue({ sessionId, runId: 'successor', versionId: 'canonical', status: 'completed', actionLogId: null })
    await executeAiEmployeeRunJob(chatJob, provenance)
    expect(mocks.execute).toHaveBeenCalledOnce()
    expect(mocks.execute.mock.calls[0]![0]).toMatchObject({ requestedByUserId: userId, agentSessionId: sessionId,
      chatThreadId: threadId, chatTurnId: null, reason: 'scheduled_recheck', scheduledWakeClaim: claim })
    expect(mocks.contexts).toContainEqual({ tenantId, userId, tenantRole: 'worker', isPlatformAdmin: false })
    expect(queries.filter((q) => q.sql.startsWith('insert ') || q.sql.startsWith('update '))).toHaveLength(0)
  })

  it('admits the existing completed Chat session with a due presentation successor', async () => {
    const { db } = presentationDb({ sessionStatus: 'completed' })
    await expect(isScheduledWakeClaimCurrent(db as never, chatJob,
      resolveAiEmployeeRunSource(chatJob), 'canonical')).resolves.toBe(true)
  })

  it('progresses through the same claimed session when an earlier timer precedes the presentation', async () => {
    const timerId = 'earlier-timer'
    const timer = { id: timerId, event_type: 'session.timer_wake', created_at: updatedAt,
      event_payload: withSessionWakeCause({}, { causeId: timerId, tenantId, sessionId,
        sourceRunId, reason: 'timer.recheck', availableAt: updatedAt }) }
    const { db } = presentationDb({ causes: [timer, cause] })
    mocks.db = db
    mocks.execute.mockReset()
    mocks.execute.mockResolvedValue({ sessionId, runId: 'successor', versionId: 'canonical', status: 'completed', actionLogId: null })
    const timerJob = { ...chatJob, scheduled_wake_claim: { ...claim, causeId: timerId },
      queue_job_id: `ai_employee_session_${sessionId}_cause_${timerId}` }
    await executeAiEmployeeRunJob(timerJob, provenance)
    expect(mocks.execute).toHaveBeenCalledOnce()
    expect(mocks.execute.mock.calls[0]![0]).toMatchObject({ requestedByUserId: userId,
      agentSessionId: sessionId, scheduledWakeClaim: { causeId: timerId } })
  })

  it.each([
    ['wrong durable session', { origin: { ...origin, session_id: 'different-session' } }],
    ['wrong durable source run', { origin: { ...origin, run_id: 'different-run' } }],
    ['wrong durable thread', { origin: { ...origin, conversation_id: 'different-thread' } }],
    ['source turn actor changed', { source: { requested_by_user_id: 'other-user' } }],
    ['thread became inaccessible', { source: { owner_user_id: 'other-user' } }],
    ['tenant membership disappeared', { membership: false }],
    ['source was cancelled', { source: { turn_status: 'cancelled' } }],
    ['another requester has pending input', { causes: [cause, { id: 'other-input', event_type: 'chat.message.created', created_at: dueAt,
      event_payload: { requested_by_user_id: 'other-user', chat_turn_id: 'other-turn', thread_id: threadId, message_id: 'other-message' } }] }],
  ])('keeps pending and does not invoke a model when %s', async (_label, options) => {
    const { db, queries } = presentationDb(options)
    mocks.db = db
    mocks.execute.mockReset()
    await expect(executeAiEmployeeRunJob(chatJob, provenance)).rejects.toThrow(/PRESENTATION_CHAT|tenant is not available/)
    expect(mocks.execute).not.toHaveBeenCalled()
    expect(queries.filter((q) => q.sql.startsWith('insert ') || q.sql.startsWith('update '))).toHaveLength(0)
  })

  it('leaves unrelated scheduled Chat wakes without a fabricated requester', async () => {
    const { db } = presentationDb({ causes: [] })
    await expect(resolvePresentationScheduledRequester(db as never, chatJob)).resolves.toBeNull()
  })

  it('rejects an unowned Chat timer before context/model preparation without borrowing the trigger actor', async () => {
    const timer = { id: causeId, event_type: 'session.timer_wake', created_at: updatedAt,
      event_payload: withSessionWakeCause({}, { causeId, tenantId, sessionId,
        sourceRunId, reason: 'timer.recheck', availableAt: dueAt }) }
    const { db } = presentationDb({ causes: [timer] })
    mocks.db = db
    mocks.execute.mockReset()
    await expect(executeAiEmployeeRunJob({ ...chatJob, trigger_actor_user_id: userId }, provenance))
      .rejects.toBeInstanceOf(ChatTimerRequesterUnavailableError)
    expect(mocks.execute).not.toHaveBeenCalled()
  })

  it('retains the verified requester for a knowledge continuation', async () => {
    const service = await import('./chat/ChatTurnLifecycleService')
    const read = vi.spyOn(service, 'readChatKnowledgeContinuation').mockResolvedValueOnce({
      scope: { state: 'ready', thread_id: threadId, requested_by_user_id: userId, user_message_id: 'source-message' },
      marker: { session_id: sessionId }, turn: { id: 'source-turn' },
    } as any)
    const timer = { id: causeId, event_type: 'chat.knowledge.pending', created_at: updatedAt,
      event_payload: withSessionWakeCause({}, { causeId, tenantId, sessionId,
        sourceRunId, reason: 'knowledge.ready', availableAt: dueAt }) }
    const { db } = presentationDb({ causes: [timer] })
    mocks.db = db
    mocks.execute.mockReset().mockResolvedValue({ sessionId, runId: 'successor', versionId: 'canonical', status: 'completed', actionLogId: null })
    try {
      await executeAiEmployeeRunJob(chatJob, provenance)
      expect(mocks.execute).toHaveBeenCalledOnce()
      expect(mocks.execute.mock.calls[0][0]).toMatchObject({ requestedByUserId: userId, chatSourceMessageId: 'source-message' })
    } finally { read.mockRestore() }
  })
})
