import { beforeEach, describe, expect, it, vi } from 'vitest'
const ports = vi.hoisted(() => ({ lease: vi.fn(), access: vi.fn(), checkpoint: vi.fn() }))
vi.mock('../../prepared-work/PreparedWorkLedgerService', () => ({ PreparedWorkLedgerService: class { hasActiveLease = ports.lease } }))
vi.mock('../../TenantAccessService', () => ({ TenantAccessService: class { resolveTenantContextFresh = ports.access } }))
vi.mock('./ChatMemoryPassBackground', () => ({ readMemoryPassBackgroundCheckpoint: ports.checkpoint,
  validMemoryPassCheckpointMode: (s: any) => !s.backgroundCheckpointId || s.replyMessageId === s.backgroundCheckpointId && !s.compactionId && !s.recoveryAttempt }))
vi.mock('./ChatMemoryPassTrigger', () => ({ readChatMemoryPassFlags: async () => ({ enabled: true, dry_run: false, catalog_variant: true }),
  chatMemoryPassSourceRunId: (source: { turnId: string; backgroundCheckpointId: string }) =>
    `${source.turnId}:background:${source.backgroundCheckpointId}` }))
import { requireChatMemoryPassAuthority, readMemoryPassOwnerSource } from './ChatMemoryPassAuthority'

const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
const source = { tenantId: id(1), requestedByUserId: id(2), threadId: id(3), sessionId: id(4),
  turnId: id(5), sourceRunId: id(6), userMessageId: id(7), replyMessageId: id(8), backgroundCheckpointId: id(8) }
const authority = { source, preparedJobId: id(9), workerId: 'TEST background pass', leaseGeneration: 3 }
function database(change: Record<string, unknown> = {}) {
  const rows: any = {
    prepared_job: { source_job_id: source.turnId, job_version: 'chat_memory_pass', metrics_json: { memory_pass: {
      source_run_id: source.sourceRunId, background_checkpoint_id: source.backgroundCheckpointId } } },
    chat_turn: { status: 'background', terminal_reason: 'waiting_for_background_dependency', cancel_requested_at: null,
      final_message_id: null, user_message_id: source.userMessageId, requested_by_user_id: source.requestedByUserId,
      thread_id: source.threadId, agent_session_id: source.sessionId },
    chat_threads: { owner_user_id: source.requestedByUserId, is_archived: false },
    agent_session_run: { finished_at: null, session_id: source.sessionId, chat_turn_id: source.turnId,
      tool_scope_snapshot_json: { kind: 'chat_memory_pass', prepared_job_id: authority.preparedJobId,
        background_checkpoint_id: source.backgroundCheckpointId } }, ...change,
  }
  const where = vi.fn()
  const db: any = { isTransaction: true, selectFrom: vi.fn((table: string) => {
    const query: any = { select: () => query, selectAll: () => query,
      where: (...args: unknown[]) => { where(...args); return query }, executeTakeFirst: async () => rows[table] }
    return query
  }), selectNoFrom: vi.fn(() => ({
    executeTakeFirstOrThrow: async () => ({
      job: rows.prepared_job, turn: rows.chat_turn, thread: rows.chat_threads, external_runs: [],
    }),
  })) }
  return { db, rows, where }
}
beforeEach(() => {
  vi.clearAllMocks()
  ports.lease.mockResolvedValue(true)
  ports.checkpoint.mockResolvedValue({ id: source.backgroundCheckpointId })
  ports.access.mockResolvedValue({ tenantId: source.tenantId, memberships: [{ tenant_id: source.tenantId, role: 'user' }] })
})

describe('claimed early background memory authority', () => {
  it('accepts an actual pending handoff without manufacturing final_message_id or a completed turn', async () => {
    const f = database()
    await expect(requireChatMemoryPassAuthority(f.db, authority)).resolves.toMatchObject({ turn: {
      status: 'background', final_message_id: null } })
    expect(ports.checkpoint).toHaveBeenCalledWith(f.db, source)
    expect(f.where).toHaveBeenCalledWith('id', '=', `${source.turnId}:background:${source.backgroundCheckpointId}`)
    expect(ports.access).toHaveBeenCalledWith({ requestedTenantId: source.tenantId, userId: source.requestedByUserId })
  })
  it('permits completion while the early pass runs only when the exact original checkpoint still verifies', async () => {
    const f = database(); f.rows.chat_turn = { ...f.rows.chat_turn, status: 'completed',
      terminal_reason: 'assistant_reply_persisted', final_message_id: id(10) }
    await expect(requireChatMemoryPassAuthority(f.db, authority)).resolves.toBeDefined()
    ports.checkpoint.mockResolvedValue(null)
    await expect(requireChatMemoryPassAuthority(f.db, authority)).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
  })
  it('does not admit an assistant or machine checkpoint quote as owner knowledge', async () => {
    const f = database()
    expect(await readMemoryPassOwnerSource(f.db, authority, source.replyMessageId, 'machine handoff', undefined, undefined, 'assistant')).toBeNull()
    expect(f.db.selectFrom.mock.calls.some(([table]: string[]) => table === 'chat_messages')).toBe(false)
  })
  it('denies cancellation, different owner, archived thread and another checkpoint', async () => {
    const cancelled = database(); cancelled.rows.chat_turn.cancel_requested_at = new Date()
    await expect(requireChatMemoryPassAuthority(cancelled.db, authority)).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
    const foreign = database(); foreign.rows.chat_threads.owner_user_id = id(11)
    await expect(requireChatMemoryPassAuthority(foreign.db, authority)).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
    const archived = database(); archived.rows.chat_threads.is_archived = true
    await expect(requireChatMemoryPassAuthority(archived.db, authority)).rejects.toThrow('MEMORY_PASS_THREAD_ARCHIVED')
    const mismatched = database(); mismatched.rows.prepared_job.metrics_json.memory_pass.background_checkpoint_id = id(12)
    await expect(requireChatMemoryPassAuthority(mismatched.db, authority)).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
  })
  it('keeps current lease generation and fresh role admission mandatory', async () => {
    ports.lease.mockResolvedValue(false)
    const f = database()
    await expect(requireChatMemoryPassAuthority(f.db, authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
    expect(f.db.selectFrom).not.toHaveBeenCalled()
    expect(f.db.selectNoFrom).not.toHaveBeenCalled()
    ports.lease.mockResolvedValue(true)
    ports.access.mockResolvedValue({ tenantId: source.tenantId, memberships: [{ tenant_id: source.tenantId, role: 'viewer' }] })
    await expect(requireChatMemoryPassAuthority(database().db, authority)).rejects.toThrow('MEMORY_PASS_ACCESS_DENIED')
  })
})
