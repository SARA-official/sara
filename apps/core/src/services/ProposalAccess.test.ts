import { Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { ProposalService } from './ProposalService'
import { MemoryFirewallService } from './memory/MemoryFirewallService'
import { executeCanonicalAgentSourceDetailTool } from '../ai-employees/canonical/tools/executor/sourceDetailTools'

// Keep unrelated provider clients, workers and connection bootstrapping out of these SQL probes.
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('./NoteService', () => ({ noteService: {} }))
vi.mock('./CompanyService', () => ({ companyService: {} }))
vi.mock('./ActivityEventService', () => ({ activityEventService: {} }))
vi.mock('./prepared-metadata', () => ({ PreparedObjectRegistrationService: class {} }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('../db/repositories/agentSession', () => ({}))
vi.mock('./ProactivePolicy', () => ({}))
vi.mock('../db/repositories/emailMessage', () => ({}))
vi.mock('../ai-employees/canonical/tools/executor/shared', () => ({
  notFoundError: () => 'NOT_FOUND', isChatThreadTenantVisible: async () => false,
}))
vi.mock('../ai-employees/canonical/tools/executor/companySetupReadContext', () => ({}))
vi.mock('./CompanyAssigneeService', () => ({}))
vi.mock('./DecisionObservationService', () => ({}))

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const proposalId = '00000000-0000-4000-8000-000000000003'

/** Compile the actual service and tool statements, without a database connection. */
function fixture() {
  const calls: { sql: string; args: readonly unknown[] }[] = []
  const client = {
    query: async (sql: string, args: readonly unknown[]) => {
      calls.push({ sql, args })
      return { rows: [], rowCount: 0, command: sql.startsWith('delete') ? 'DELETE' : 'SELECT' }
    },
    release() {},
  }
  const pool = { connect: async () => client, end: async () => {} }
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as never }) })
  return { db, calls, service: new ProposalService(db, { registerAIProposalById: vi.fn() }) }
}

describe('proposal source authority', () => {
  it('scopes detail, list and the canonical tool to the authenticated reader, including the feed and shared chats', async () => {
    const { db, service, calls } = fixture()
    await service.list({ tenantId, userId })
    await service.getByIdForTenant(proposalId, tenantId, userId)
    await executeCanonicalAgentSourceDetailTool({
      db, input: { toolName: 'ai_proposal_lookup_one', tenantId, userId },
      parsed: { data: { proposal_id: proposalId } },
    } as never)
    expect(calls).toHaveLength(3)
    for (const { sql, args } of calls) {
      expect(args).toContain(userId)
      expect(sql).toContain('prepared_feed_item')
      expect(sql).toContain('chat_threads')
      expect(sql).toContain('visibility')
      expect(sql).toContain('email_message')
      expect(sql).toContain('no_ai_usage')
    }
    await db.destroy()
  })

  it('scopes PATCH and deletion in the shared command service, with no mutation when the source is unreadable', async () => {
    const { db, service, calls } = fixture()
    expect(await service.update(proposalId, { status: 'accepted' }, userId, tenantId)).toBeNull()
    await expect(service.delete(proposalId, tenantId, userId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(calls).toHaveLength(2)
    for (const { sql, args } of calls) {
      expect(args).toContain(tenantId)
      expect(args).toContain(userId)
      expect(sql).toContain('email_message')
      expect(sql).toContain('prepared_feed_item')
      expect(sql).toContain('chat_threads')
    }
    await db.destroy()
  })

  it('checks evidence, both relation ends and all memory sources before paging the agent queue', async () => {
    const { db, calls } = fixture()
    const service = new MemoryFirewallService(db)
    vi.spyOn(service, 'invalidateStaleCandidates').mockResolvedValue({} as never)
    await service.listReviewQueue({ tenantId, userId, audience: 'agent' })
    const candidates = calls.filter(({ sql }) => sql.includes('candidate_status'))
    expect(candidates).toHaveLength(2)
    for (const { sql, args } of candidates) {
      expect(args).toContain(userId)
      expect(sql).toContain('evidence_refs')
      expect(sql).toContain('chat_threads')
      expect(sql).toContain('no_ai_usage')
      expect(sql).toContain(sql.includes('prepared_memory_candidate') ? 'source_refs' : 'target_object_ref_id')
    }
    await db.destroy()
  })
})
