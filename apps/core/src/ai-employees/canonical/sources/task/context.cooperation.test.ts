import { expect, it, vi } from 'vitest'
import { resolveCanonicalAgentLoopPrincipal } from '../runPrincipal'
import { canonicalAgentTaskAdapter, getTaskToolCapabilities } from './adapter'
import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '../../tools/executor'
import { loadCanonicalAgentContext } from './context'

vi.mock('../../../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../../../db/repositories/objectRef', () => ({ taskOpenToAi: () => true }))
vi.mock('../../../../db/repositories/agentSession', () => ({
  agentSessionScope: vi.fn(),
  getLatestSourceBoundSession: async () => ({ id: 'session' }),
  listTaskContextRunsPage: async () => ({ rows: [{ finished_at: new Date(5000) }], next: null }),
  listTaskHumanAuthorProofStepsPage: async () => ({ rows: [], next: null }),
}))
vi.mock('../../tools/contracts/availability', () => ({ describeResearchProbe: vi.fn() }))
vi.mock('../../tools/executor', () => ({ executeCanonicalAgentTool: vi.fn().mockResolvedValue('OK') }))
vi.mock('../../tools', () => ({
  loadCanonicalAgentAtomicContextReadGates: async () => [],
  upgradeCanonicalAgentToolErrorForAgent: (result: string) => result,
}))
vi.mock('../../tools/executor/principalMailExposure', () => ({
  LABELLED_OUTPUT_FIELDS: {}, PRINCIPAL_MAIL_REFUSAL_FOREIGN_CONTENT: 'foreign content',
  PRINCIPAL_MAIL_REFUSAL_NOT_TASK_OWNER: 'other member',
}))
vi.mock('../../../../services/SearchService', () => ({
  searchService: { getProviderReadiness: async () => ({ providers: [] }) },
}))
vi.mock('../../../../services/atomic-units/AtomicUnitProductionRollout', () => ({ createAtomicUnitProductionRollout: vi.fn() }))
vi.mock('../../../../toolbroker/runtime', () => ({ getMemoryFirewallReadiness: async () => ({ ready: true }) }))
vi.mock('../../runtime/schemaReadiness', () => ({ resolveAgentRuntimeSchemaReadiness: async () => ({ ready: false }) }))
vi.mock('../../../../coreengine/workGatesPersistencePorts', () => ({ loadCoreEngineDelegationContextProjection: vi.fn() }))
vi.mock('../../../../coreengine/registry/teamRegistry', () => ({}))
vi.mock('../../../../services/taskArtifactBridge', () => ({ attachArtifactRefViewsToResults: (rows: unknown[]) => rows }))
vi.mock('../../promptContext', () => ({ loadCanonicalPromptContext: vi.fn() }))
vi.mock('./prompt', () => ({}))
vi.mock('../chat/chatMemoryModelView', () => ({}))
vi.mock('../chat/ChatMemoryRuleContext', () => ({ projectUserConventions: vi.fn() }))
const read = vi.hoisted(() => vi.fn().mockResolvedValue({}))
vi.mock('../../../../services/atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: class { readCurrent = read },
}))
vi.mock('../../../../services/atomic-units/KnowledgeWorkingNoteService', () => ({
  KnowledgeWorkingNoteService: class { readCurrent = read },
}))

const owner = '10000000-0000-4000-8000-000000000001'
const colleague = '20000000-0000-4000-8000-000000000002'
const task = { id: 'task', created_by_user_profile_id: 'profile', creator_user_id: owner, created_at: new Date(0) }

// The real author scan sees both comments even when they predate the last finished run.
function database(authors: string[], edits: string[] = []) {
  const comments = authors.map((author_user_id, i) => ({ id: String(i), author_user_id, body: 'Shared ' + i, created_at: new Date(i) }))
  const blocks = [{ block_type: 'transcript_summary', content: 'Private prior read' }]
  return {
    selectFrom(table: string) {
      let bounded = true
      const query: any = new Proxy({}, { get: (_, key) => {
        if (key === 'clearLimit') return () => { bounded = false; return query }
        if (key === 'execute' && table === 'audit_revisions as revision') return async () =>
          (bounded ? edits.slice(0, 2001) : [...new Set(edits)]).map(actor_id => ({
            actor_id, actor_type: 'user', op: 'U', created_at: new Date(0),
          }))
        if (key === 'executeTakeFirst') return async () => table === 'task as task' ? task :
          table === 'user_profiles' ? { id: 'profile', user_id: owner } : undefined
        if (key === 'execute') return async () => table === 'task_comment as comment' ? comments :
          table === 'agent_session_context_block as block' ? blocks : []
        if (key !== 'then') return () => query
      } })
      return query
    },
  } as any
}

it.each([
  ['scheduled', undefined, null], ['mixed', null, null],
  ['creator', owner, null], ['manual', undefined, owner], ['colleague', colleague, null],
] as const)('keeps task and comments without borrowing personal reads on a %s wake', async (_, triggerActorUserId, requestedByUserId) => {
  read.mockClear()
  const context = await loadCanonicalAgentContext({ tenantId: 'tenant', taskId: task.id, triggerActorUserId, requestedByUserId }, database([owner, colleague]))
  expect(resolveCanonicalAgentLoopPrincipal({ context, requestedByUserId })).toBeNull()
  expect(canonicalAgentTaskAdapter.getRunSnapshotFields!(context)).toMatchObject({ run_principal: { user_id: null } })
  expect(getTaskToolCapabilities(context).hasActiveUser).toBe(false)
  expect(read).not.toHaveBeenCalled()
  expect(context.sessionContextBlocks).toEqual([])
  expect(context.comments.map(comment => comment.body)).toEqual(['Shared 0', 'Shared 1'])
  expect(context.task.id).toBe(task.id)
})

it('keeps owner-only scheduled reads, preferences, working notes and prior context', async () => {
  read.mockClear()
  const context = await loadCanonicalAgentContext({ tenantId: 'tenant', taskId: task.id }, database([owner]))
  expect(resolveCanonicalAgentLoopPrincipal({ context })?.authUserId).toBe(owner)
  expect(canonicalAgentTaskAdapter.getRunSnapshotFields!(context)).toMatchObject({ run_principal: { user_id: owner } })
  expect(getTaskToolCapabilities(context).hasActiveUser).toBe(true)
  expect(read).toHaveBeenCalledTimes(2)
  expect(context.sessionContextBlocks[0]?.content).toBe('Private prior read')
})

it.each([owner, colleague])('checks older editors while disclosing bounded audit details (%s)', async editor => {
  const edits = [...Array<string>(2001).fill(owner), editor]
  const context = await loadCanonicalAgentContext({ tenantId: 'tenant', taskId: task.id }, database([owner], edits))
  expect(context.historyAuthorshipBounded).toBe(true)
  expect(resolveCanonicalAgentLoopPrincipal({ context })?.authUserId ?? null).toBe(editor === owner ? owner : null)
})

it('withdraws private authority if a colleague contributes during a run and still dispatches shared comments', async () => {
  const runtime = { sessionId: 'session', runId: 'run', mailAccessCheck: vi.fn().mockResolvedValueOnce(null).mockResolvedValue('foreign content') }
  for (const [toolName, userId] of [['workspace_read', owner], ['workspace_read', null], ['task_comment_create', null]] as const) {
    const input: CanonicalAgentExecutorInput = { tenantId: 'tenant', agentId: 'agent', userId: owner, toolName, runtime, payload: {} }
    await canonicalAgentTaskAdapter.executeTool(input)
    expect(executeCanonicalAgentTool).toHaveBeenLastCalledWith(expect.objectContaining({ toolName, userId }))
  }
})
