import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ db: undefined as any, enqueuePrewarm: vi.fn(), owner: false, execute: vi.fn(),
  contexts: [] as unknown[], thread: vi.fn(), warm: vi.fn(), getTurn: vi.fn(), sqlTotal: 100 }))
vi.mock('../ai-employees/registry', () => ({
  getAgentLoopStrategy: () => ({ execute: mocks.execute }),
  resolveRunnableAgentLoopVersionId: (value: string) => value,
}))
// This file exercises ordinary Chat/B completion, not scheduled-wake admission.
vi.mock('../ai-employees/agentTrigger', () => ({
  buildDueSessionQueueJobId: vi.fn(), hasUnfinishedActiveSessionRun: vi.fn(),
  isSessionWakeCausePending: vi.fn(),
}))
vi.mock('../ai-employees/canonical/runtime/SessionWakeInbox', () => ({
  dueSessionWakeCausesFromRows: vi.fn(),
}))
vi.mock('../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: () => mocks.db }))
vi.mock('./DatabaseTenantContext', async importOriginal => {
  const actual = await importOriginal<typeof import('./DatabaseTenantContext')>()
  return { ...actual, runWithDatabaseTenantContext: (context: Parameters<typeof actual.runWithDatabaseTenantContext>[0], run: () => unknown) => {
    mocks.contexts.push(context); return actual.runWithDatabaseTenantContext(context, run)
  } }
})
vi.mock('../config/db-statement-counter', async importOriginal => ({
  ...await importOriginal<typeof import('../config/db-statement-counter')>(),
  readDbStatementCounter: () => ({ total: mocks.sqlTotal }),
}))
vi.mock('./chat/ChatTurnLifecycleService', () => ({
  chatTurnLifecycleService: { get: mocks.getTurn },
  readChatKnowledgeContinuation: vi.fn(),
}))
vi.mock('./chat/PresentationCompletionDeliveryService', () => ({ recoverPresentationCompletionWakes: vi.fn() }))
vi.mock('./ChatService', () => ({ chatService: { getThreadById: mocks.thread } }))
vi.mock('./chat/ChatAdmissionService', () => ({
  chatAdmissionService: { enqueueContextPrewarm: mocks.enqueuePrewarm },
}))
vi.mock('./read-adapters/KnowledgeAtomicReadGateway', async importOriginal => ({
  ...await importOriginal<typeof import('./read-adapters/KnowledgeAtomicReadGateway')>(),
  isDevelopmentOwner: () => mocks.owner,
}))
vi.mock('../ai-employees/canonical/sources/chat/ChatUserContextPackage', () => ({
  prewarmChatUserContextPackage: mocks.warm,
}))
import { executeAiEmployeeRunJob } from './AiEmployeeRunExecutor'
import type { AiEmployeeRunJobData } from '../queues'

const job: AiEmployeeRunJobData = { tenant_id: 'tenant-a', source: 'system',
  session_type: 'chat', source_type: 'chat', source_entity_type: 'chat_thread',
  source_entity_id: 'thread-a', chat_thread_id: 'thread-a', requested_by_user_id: 'user-a',
  chat_context_prewarm: true, reason: 'chat_context_prewarm', agent_id: 'agent-a',
  version_id: 'canonical', trigger_id: null, override_version_id: null }
const provenance = { ingressEnvironment: null, ingressReleaseSha: null,
  workerEnvironment: 'demo', workerReleaseSha: 'a'.repeat(40) } as const

describe('chat context preparation in canonical queue consumer', () => {
  beforeEach(() => {
    vi.restoreAllMocks(); vi.clearAllMocks(); mocks.contexts.length = 0
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    mocks.sqlTotal = 100; mocks.owner = false
    mocks.getTurn.mockImplementation(async () => {
      mocks.sqlTotal++
      return { tenant_id: 'tenant-a', id: 'turn-a', status: 'completed', final_message_id: 'reply-a',
        thread_id: 'thread-a', requested_by_user_id: 'user-a' }
    })
    const query = { select: () => query, where: () => query,
      executeTakeFirst: async () => ({ user_id: 'user-a' }) }
    mocks.db = { selectFrom: vi.fn(() => query),
      insertInto: vi.fn(() => { throw new Error('Unexpected write') }),
      updateTable: vi.fn(() => { throw new Error('Unexpected write') }) }
    mocks.thread.mockResolvedValue({ id: 'thread-a', is_archived: false })
    mocks.warm.mockImplementation(async () => { mocks.sqlTotal += 5 })
  })

  it('warms the authorized actor without invoking the agent or creating a turn/session', async () => {
    await expect(executeAiEmployeeRunJob(job, provenance)).resolves.toMatchObject({ status: 'completed' })
    expect(mocks.contexts).toEqual([{ tenantId: 'tenant-a', userId: 'user-a',
      tenantRole: 'worker', isPlatformAdmin: false }])
    expect(mocks.thread).toHaveBeenCalledWith('thread-a', 'tenant-a', 'user-a')
    expect(mocks.warm).toHaveBeenCalledWith(mocks.db, { tenantId: 'tenant-a', userId: 'user-a' })
    expect(mocks.execute).not.toHaveBeenCalled()
    expect(mocks.db.insertInto).not.toHaveBeenCalled()
    expect(mocks.db.updateTable).not.toHaveBeenCalled()
  })

  it.each([
    { source_entity_id: 'other-thread' }, { chat_turn_id: 'turn-a' },
    { source: 'chat' }, { requested_by_user_id: null }, { chat_context_prewarm: false },
    { reason: 'other' }, { agent_session_id: 'session-a' },
  ])('rejects an invalid warm-only envelope: %j', async patch => {
    await expect(executeAiEmployeeRunJob({ ...job, ...patch } as any, provenance))
      .rejects.toThrow('CHAT_CONTEXT_PREWARM_SCOPE_INVALID')
    expect(mocks.warm).not.toHaveBeenCalled()
    expect(mocks.execute).not.toHaveBeenCalled()
  })

  it('rejects a revoked member before touching thread data or the cache', async () => {
    const query = { select: () => query, where: () => query, executeTakeFirst: async () => undefined }
    mocks.db.selectFrom.mockReturnValue(query)
    await expect(executeAiEmployeeRunJob(job, provenance)).rejects.toThrow('CHAT_CONTEXT_PREWARM_ACTOR_UNAVAILABLE')
    expect(mocks.thread).not.toHaveBeenCalled()
    expect(mocks.warm).not.toHaveBeenCalled()
  })

  it.each([null, { is_archived: true }])('rejects an inaccessible or archived thread', async thread => {
    mocks.thread.mockResolvedValue(thread)
    await expect(executeAiEmployeeRunJob(job, provenance)).rejects.toThrow('CHAT_CONTEXT_PREWARM_THREAD_UNAVAILABLE')
    expect(mocks.warm).not.toHaveBeenCalled()
    expect(mocks.execute).not.toHaveBeenCalled()
  })

  const turnJob = (reason = 'chat_message'): AiEmployeeRunJobData => ({ ...job,
    chat_context_prewarm: undefined, reason, source: 'chat', chat_turn_id: 'turn-a',
    chat_source_message_id: 'message-a' })
  const completed = { sessionId: 'session-a', runId: 'run-a', versionId: 'canonical' as const,
    status: 'completed' as const, actionLogId: null }

  it.each(['chat_message', 'proactive_wakeup'])('returns a completed %s answer without a post-turn reload', async reason => {
    mocks.execute.mockResolvedValue(completed)
    await expect(executeAiEmployeeRunJob(turnJob(reason), provenance, { recordChatTurnProvenance: false })).resolves.toBe(completed)
    expect(mocks.getTurn).not.toHaveBeenCalled()
    expect(mocks.warm).not.toHaveBeenCalled()
  })

  // Search reads knowledge_search_projection. The epoch index this job built has no reader in this chat.
  it('starts no knowledge epoch build for an owner turn', async () => {
    mocks.owner = true
    mocks.execute.mockResolvedValue(completed)
    await executeAiEmployeeRunJob(turnJob(), provenance, { recordChatTurnProvenance: false })
    await vi.dynamicImportSettled()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(mocks.enqueuePrewarm).not.toHaveBeenCalled()
  })

  it.each(['failed', 'yielded'] as const)('does not warm a %s turn', async status => {
    mocks.execute.mockResolvedValue({ ...completed, status })
    await expect(executeAiEmployeeRunJob(turnJob(), provenance, { recordChatTurnProvenance: false })).resolves.toMatchObject({ status })
    expect(mocks.getTurn).not.toHaveBeenCalled()
    expect(mocks.warm).not.toHaveBeenCalled()
  })

})
