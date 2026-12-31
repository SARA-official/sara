import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../../tests/recording-kysely'

const ports = vi.hoisted(() => ({ lease: vi.fn(), access: vi.fn(), flags: vi.fn() }))
vi.mock('../../prepared-work/PreparedWorkLedgerService', () => ({
  PreparedWorkLedgerService: class { hasActiveLease = ports.lease },
}))
vi.mock('../../TenantAccessService', () => ({
  TenantAccessService: class { resolveTenantContextFresh = ports.access },
}))
vi.mock('./ChatMemoryPassTrigger', async importOriginal => ({
  ...await importOriginal<typeof import('./ChatMemoryPassTrigger')>(),
  readChatMemoryPassFlags: ports.flags,
  chatMemoryPassSourceRunId: (source: { turnId: string }) => `${source.turnId}:pass`,
}))
import { readMemoryPassOwnerSource, requireChatMemoryPassAuthority } from './ChatMemoryPassAuthority'

const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
const source = { tenantId: id(1), requestedByUserId: id(2), threadId: id(3), sessionId: id(4),
  turnId: id(5), sourceRunId: id(6), userMessageId: id(7), replyMessageId: id(8) }
const authority = { source, preparedJobId: id(9), workerId: 'TEST memory pass', leaseGeneration: 3 }
const startedAt = new Date('2026-11-10T10:00:00Z').getTime()

function fixture() {
  const lease = { tenantId: source.tenantId, preparedJobId: authority.preparedJobId,
    workerId: authority.workerId, leaseGeneration: authority.leaseGeneration,
    status: 'running', sourceAllowed: true, until: startedAt + 30_000 }
  const rows: Record<string, any> = {
    prepared_job: { source_job_id: source.turnId, job_version: 'chat_memory_pass',
      metrics_json: { memory_pass: { source_run_id: source.sourceRunId } } },
    chat_turn: { status: 'completed', terminal_reason: 'assistant_reply_persisted', created_at: new Date(startedAt).toISOString(),
      completed_at: new Date(startedAt).toISOString(),
      cancel_requested_at: null, final_message_id: source.replyMessageId, user_message_id: source.userMessageId,
      requested_by_user_id: source.requestedByUserId, thread_id: source.threadId, agent_session_id: source.sessionId },
    chat_threads: { owner_user_id: source.requestedByUserId, is_archived: false, updated_at: new Date(startedAt).toISOString() },
    agent_session_run: { finished_at: null, started_at: new Date(startedAt), session_id: source.sessionId, chat_turn_id: source.turnId,
      tool_scope_snapshot_json: { kind: 'chat_memory_pass', prepared_job_id: authority.preparedJobId } },
  }
  const db: any = { isTransaction: true, selectFrom: vi.fn((table: string) => {
    const query: any = { select: () => query, selectAll: () => query, where: () => query,
      executeTakeFirst: async () => rows[table] }
    return query
  }), selectNoFrom: vi.fn(() => ({ executeTakeFirstOrThrow: async () => snapshot() })) }
  const snapshot = (externalRuns: readonly unknown[] = []) => ({
    job: rows.prepared_job, turn: rows.chat_turn, thread: rows.chat_threads, external_runs: externalRuns,
  })
  let beforeFirstLock: (() => void) | undefined
  let queried = false
  // Mirror the ledger's clock capture before awaiting its row lock. Only the
  // clock is anchored by admission; identity, status and source predicates stay live.
  ports.lease.mockImplementation(async input => {
    const now = input.now ?? new Date()
    if (!queried) { queried = true; beforeFirstLock?.() }
    return input.tenantId === lease.tenantId && input.preparedJobId === lease.preparedJobId &&
      input.workerId === lease.workerId && input.leaseGeneration === lease.leaseGeneration &&
      lease.status === 'running' && lease.sourceAllowed && lease.until > now.getTime()
  })
  return { db, lease, rows, snapshot, beforeFirstLock: (wait: () => void) => { beforeFirstLock = wait } }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(startedAt)
  ports.flags.mockResolvedValue({ enabled: true, dry_run: false, catalog_variant: true })
  ports.access.mockResolvedValue({ tenantId: source.tenantId,
    memberships: [{ tenant_id: source.tenantId, role: 'user' }] })
})
afterEach(() => { vi.useRealTimers() })

describe('memory-pass lease admission while its writer holds FOR UPDATE', () => {
  it('keeps an admitted SQL writer valid after 45s without hiding fresh fence checks', async () => {
    const f = fixture()
    f.beforeFirstLock(() => vi.setSystemTime(startedAt + 5_000))
    await requireChatMemoryPassAuthority(f.db, authority)
    vi.setSystemTime(startedAt + 45_000)
    await expect(requireChatMemoryPassAuthority(f.db, authority)).resolves.toBeDefined()
    expect(ports.lease).toHaveBeenCalledTimes(3)
    expect(ports.lease.mock.calls.map(([input]) => input.now?.getTime())).toEqual([
      undefined, startedAt + 5_000, startedAt + 5_000,
    ])
    for (const [input] of ports.lease.mock.calls) {
      expect(input).toMatchObject({ executor: f.db, lockForPersistence: true,
        tenantId: source.tenantId, preparedJobId: authority.preparedJobId,
        workerId: authority.workerId, leaseGeneration: authority.leaseGeneration })
    }
    expect(ports.access).toHaveBeenCalledTimes(2)
    expect(f.db.selectNoFrom).toHaveBeenCalledTimes(2)
  })

  it('denies a lease that expires while the first FOR UPDATE waits', async () => {
    const f = fixture()
    f.beforeFirstLock(() => vi.setSystemTime(startedAt + 45_000))
    await expect(requireChatMemoryPassAuthority(f.db, authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
    expect(ports.lease).toHaveBeenCalledTimes(2)
    expect(ports.lease.mock.calls[1]![0].now.getTime()).toBe(startedAt + 45_000)
    expect(f.db.selectFrom).not.toHaveBeenCalled()
    expect(f.db.selectNoFrom).not.toHaveBeenCalled()
  })

  it('denies an already expired first admission', async () => {
    const f = fixture()
    vi.setSystemTime(startedAt + 45_000)
    await expect(requireChatMemoryPassAuthority(f.db, authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
    expect(ports.lease).toHaveBeenCalledOnce()
    expect(f.db.selectFrom).not.toHaveBeenCalled()
    expect(f.db.selectNoFrom).not.toHaveBeenCalled()
  })

  it('never carries a held transaction admission into the next transaction or an unlocked reader', async () => {
    const f = fixture()
    await requireChatMemoryPassAuthority(f.db, authority)
    vi.setSystemTime(startedAt + 45_000)
    await expect(requireChatMemoryPassAuthority({ ...f.db }, authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
    await expect(requireChatMemoryPassAuthority({ ...f.db, isTransaction: false }, authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
    expect(ports.lease.mock.calls.at(-1)![0]).toMatchObject({ lockForPersistence: false })
    expect(ports.lease.mock.calls.at(-1)![0].now).toBeUndefined()
  })

  it.each(['tenantId', 'preparedJobId', 'workerId', 'leaseGeneration'] as const)(
    'requires fresh admission when %s changes even on the same transaction', async field => {
      const f = fixture()
      await requireChatMemoryPassAuthority(f.db, authority)
      vi.setSystemTime(startedAt + 45_000)
      const changed = field === 'tenantId' ? { ...authority, source: { ...source, tenantId: id(10) } }
        : { ...authority, [field]: field === 'leaseGeneration' ? 4 : field === 'preparedJobId' ? id(10) : 'different worker' }
      Object.assign(f.lease, { [field]: field === 'tenantId' ? id(10) : changed[field as keyof typeof authority] })
      await expect(requireChatMemoryPassAuthority(f.db, changed)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
      expect(ports.lease.mock.calls.at(-1)![0].now).toBeUndefined()
    })

  it.each(['status', 'sourceAllowed'] as const)('still denies a changed ledger %s after admission', async field => {
    const f = fixture()
    await requireChatMemoryPassAuthority(f.db, authority)
    vi.setSystemTime(startedAt + 45_000)
    Object.assign(f.lease, { [field]: field === 'status' ? 'cancelled' : false })
    await expect(requireChatMemoryPassAuthority(f.db, authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
  })

  it.each(['workerId', 'leaseGeneration'] as const)('still denies lost %s ownership after admission', async field => {
    const f = fixture()
    await requireChatMemoryPassAuthority(f.db, authority)
    vi.setSystemTime(startedAt + 45_000)
    Object.assign(f.lease, { [field]: field === 'workerId' ? 'another worker' : 4 })
    await expect(requireChatMemoryPassAuthority(f.db, authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
  })

  it.each(['archive', 'owner', 'cancel', 'source', 'role', 'flags'] as const)(
    'keeps the current %s authority gate live inside an admitted transaction', async change => {
      const f = fixture()
      await requireChatMemoryPassAuthority(f.db, authority)
      vi.setSystemTime(startedAt + 45_000)
      if (change === 'archive') f.rows.chat_threads.is_archived = true
      if (change === 'owner') f.rows.chat_threads.owner_user_id = id(10)
      if (change === 'cancel') f.rows.chat_turn.cancel_requested_at = new Date()
      if (change === 'source') f.rows.prepared_job.metrics_json.memory_pass.source_run_id = id(10)
      if (change === 'role') ports.access.mockResolvedValue({ tenantId: source.tenantId,
        memberships: [{ tenant_id: source.tenantId, role: 'viewer' }] })
      if (change === 'flags') ports.flags.mockResolvedValue({ enabled: false, dry_run: false, catalog_variant: true })
      const code = change === 'archive' ? 'MEMORY_PASS_THREAD_ARCHIVED' : change === 'role'
        ? 'MEMORY_PASS_ACCESS_DENIED' : change === 'flags' ? 'MEMORY_PASS_WRITE_DISABLED' : 'MEMORY_PASS_SOURCE_FENCE_INVALID'
      await expect(requireChatMemoryPassAuthority(f.db, authority)).rejects.toThrow(code)
    })
})

describe('fresh authority and source reads', () => {
  const externalRun = {
    id: id(10), session_id: source.sessionId, chat_turn_id: source.turnId, finished_at: null,
    started_at: new Date(startedAt).toISOString(),
    tool_scope_snapshot_json: { kind: 'external_commit', prepared_job_id: authority.preparedJobId },
  }
  const message = {
    id: source.userMessageId, role: 'user', content: 'TEST source', created_at: new Date(startedAt),
    message_params: { sender: { class: 'agent' } },
  }

  it('uses the same tenant and lease keys in one external authority statement', async () => {
    const f = fixture()
    const { db, queries } = createRecordingKysely(() => [f.snapshot([externalRun])])
    await expect(requireChatMemoryPassAuthority(db, authority)).resolves.toMatchObject({
      run: { id: externalRun.id, started_at: new Date(startedAt) },
      turn: { completed_at: new Date(startedAt) },
    })
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('"session_type" =')
    expect(queries[0]!.sql).toContain('"lease_owner" =')
    expect(queries[0]!.sql).toContain('"lease_generation" =')
    expect(queries[0]!.sql).toContain('"finished_at" is null')
    expect(queries[0]!.sql.match(/"tenant_id" =/g)).toHaveLength(5)
    expect(queries[0]!.parameters).toEqual(expect.arrayContaining([
      source.tenantId, source.turnId, source.threadId, source.sessionId,
      authority.preparedJobId, authority.workerId, authority.leaseGeneration, 'external', 'system',
    ]))
  })

  it('denies multiple external claims instead of picking one or using the fallback', async () => {
    const f = fixture()
    const { db, queries } = createRecordingKysely(() => [
      f.snapshot([externalRun, { ...externalRun, id: id(11) }]),
    ])
    await expect(requireChatMemoryPassAuthority(db, authority)).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
    expect(queries).toHaveLength(1)
    expect(ports.access).not.toHaveBeenCalled()
  })

  it.each([true, false])('reads a current user quote in one scoped statement (eligible=%s)', async eligible => {
    const f = fixture()
    const { db, queries } = createRecordingKysely(index =>
      index === 0 ? [f.snapshot([externalRun])] : [eligible ? message : { id: null }])
    const result = await readMemoryPassOwnerSource(db, authority, message.id, 'source')
    if (eligible) expect(result).toEqual({ message, quoteStart: 5, currentTurn: true, externalCommit: true })
    else expect(result).toBeNull()
    expect(queries).toHaveLength(2)
    expect(queries[1]!.parameters).toEqual(expect.arrayContaining([source.threadId, message.id, 'user']))
    expect(queries[1]!.sql).toContain('as materialized')
    expect(queries[1]!.sql).toContain('"admitted"."created_at" <= "clock"."created_at"')
    expect(queries[1]!.sql).toContain('"admitted"."deleted_at" is null')
    expect(queries[1]!.sql).toContain('"admitted"."superseded_by_message_id" is null')
  })

  it.each(['user', 'assistant'] as const)('keeps the existing time bound for a different %s message', async role => {
    const f = fixture()
    const selected = id(11), currentAt = new Date(startedAt), replyAt = new Date(startedAt + 1_000)
    const rows = [[f.snapshot([externalRun])], [{ created_at: currentAt }]]
    if (role === 'assistant') rows.push([{ created_at: replyAt }])
    const { db, queries } = createRecordingKysely(index => rows[index] ?? [])
    await expect(readMemoryPassOwnerSource(db, authority, selected, 'TEST', undefined, undefined, role)).resolves.toBeNull()
    expect(queries).toHaveLength(role === 'user' ? 3 : 4)
    expect(queries[1]!.parameters).toEqual([source.threadId, source.userMessageId])
    if (role === 'assistant') expect(queries[2]!.parameters).toEqual([source.threadId, source.replyMessageId])
    expect(queries.at(-1)!.parameters).toEqual(expect.arrayContaining([
      source.threadId, selected, role === 'user' ? currentAt : replyAt,
    ]))
  })
})
