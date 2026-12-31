import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ run: {} as any, turn: {} as any, context: {} as any,
  verify: vi.fn(), fresh: vi.fn(), withheld: false, live: true }))
vi.mock('../DatabaseTenantContext', () => ({ getDatabaseTenantContext: () => state.context }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class { resolveTenantContextFresh = state.fresh } }))
vi.mock('../ProactivePolicy', () => ({ verifiedProactiveOperationPrincipal: state.verify }))
vi.mock('kysely', async (importOriginal) => ({
  ...await importOriginal<typeof import('kysely')>(),
  sql: (parts: TemplateStringsArray) => ({ execute: async () => ({ rows:
    parts.join('').includes('object_ref') ? state.withheld ? [{ id: 'blocked' }] : [] : state.live ? [{ id: 'run' }] : [] }) }),
}))
import { requireKnowledgeRunAuthority } from './KnowledgeRunAuthority'
const scope = { tenantId: 'tenant', userId: 'user', sessionId: 'session', runId: 'run',
  stepId: 'step', leaseOwner: 'lease', leaseGeneration: 1, turnId: 'turn', threadId: 'thread', sourceMessageId: 'message' }
const db = { selectFrom: (table: string) => {
  const query: any = { forNoKeyUpdate: () => query, innerJoin: () => query, select: () => query, where: () => query,
    executeTakeFirst: async () => table.startsWith('agent_session_run') ? state.run : table.startsWith('chat_turn') ? state.turn : { id: 'step' } }
  return query
} } as any
beforeEach(() => {
  state.run = { id: 'run', agent_id: 'agent', finished_at: null, chat_turn_id: 'turn', session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: 'thread',
    lease_owner: 'lease', lease_generation: 1, lease_expires_at: new Date(Date.now() + 60000) }
  state.turn = { id: 'turn', agent_id: 'agent', thread_id: 'thread', user_message_id: 'message', requested_by_user_id: 'user',
    active_run_id: 'run', status: 'running', ai_context_enabled: true, role: 'system', content: 'Wake instruction' }
  state.context = { tenantId: 'tenant', userId: 'user', canonicalAgentOperation: { ...scope, agentId: 'agent' } }
  state.verify.mockReset().mockResolvedValue(true)
  state.fresh.mockReset().mockResolvedValue({ tenantId: 'tenant', memberships: [{ tenant_id: 'tenant', role: 'user' }] })
  state.withheld = false; state.live = true
})
describe('same live run admission', () => {
  it('admits a wake solely via the existing verified principal and never exposes its system instruction as a quote', async () => {
    expect(await requireKnowledgeRunAuthority(db, scope)).toMatchObject({ origin: 'proactive_wake', userMessage: null })
    expect(state.verify).toHaveBeenCalledWith(db, 'tenant', 'agent', state.context.canonicalAgentOperation)
  })
  it('rejects an expired or invalid wake principal', async () => {
    state.verify.mockResolvedValue(false)
    state.run.lease_expires_at = new Date(Date.now() - 1000)
    await expect(requireKnowledgeRunAuthority(db, scope)).rejects.toThrow('Lease')
  })
  it('rejects cancelled and finished runs with concrete conditions', async () => {
    state.turn.cancel_requested_at = new Date()
    await expect(requireKnowledgeRunAuthority(db, scope)).rejects.toThrow('abgebrochen')
    state.run.finished_at = new Date()
    await expect(requireKnowledgeRunAuthority(db, scope)).rejects.toThrow('Lauf beendet')
  })
  it('keeps a user message in the private proactive chat in the user-turn class', async () => {
    state.turn.role = 'user'; state.turn.visibility = 'private'; state.turn.owner_user_id = 'user'
    expect(await requireKnowledgeRunAuthority(db, scope)).toMatchObject({ origin: 'chat', userMessage: 'Wake instruction' })
    expect(state.verify).not.toHaveBeenCalled()
    state.live = false
    await expect(requireKnowledgeRunAuthority(db, scope)).rejects.toThrow('Lease abgelaufen')
  })
  it('requires current membership and respects excluded source policy', async () => {
    state.fresh.mockResolvedValueOnce({ tenantId: 'tenant', memberships: [] })
    await expect(requireKnowledgeRunAuthority(db, scope)).rejects.toThrow('nicht berechtigt')
    state.withheld = true
    await expect(requireKnowledgeRunAuthority(db, scope)).rejects.toThrow('nicht zum Lernen freigegeben')
  })
  it('admits a background run only with the canonical operation identity', async () => {
    state.run.chat_turn_id = null; state.run.session_type = 'task'
    expect(await requireKnowledgeRunAuthority(db, { ...scope, turnId: null, threadId: null, sourceMessageId: null }))
      .toMatchObject({ origin: 'background_run' })
    state.context.canonicalAgentOperation = null
    await expect(requireKnowledgeRunAuthority(db, { ...scope, turnId: null, threadId: null, sourceMessageId: null }))
      .rejects.toThrow('nicht berechtigt')
  })
})
