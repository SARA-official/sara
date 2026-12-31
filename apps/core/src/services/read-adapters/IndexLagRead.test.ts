import { describe, expect, it, vi } from 'vitest'
import { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { EmailReadAdapter } from './EmailReadAdapter'
import { KnowledgeReadAdapter } from './KnowledgeReadAdapter'
import { buildReadAdapterResult } from './ReadAdapter'
import { discloseIndexLag, type ReadIndexLag } from './indexLag'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { makeToolResultMessage } from '../../ai-employees/canonical/runtime/loopToolSupport'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '84485db2-0c69-411a-bb35-39eeb31349f1'
const ref = 'email_message:11111111-1111-4111-8111-111111111111'
const lag: ReadIndexLag = { source: 'email', scope: 'authorized_mailboxes', status: 'pending',
  pending_job_count: 3, pending_index_job_count: 2, pending_preparation_job_count: 1,
  source_count: 1, oldest_pending_at: '2026-10-23T16:30:00.000Z' }
const native = (body = 'fresh source') => buildReadAdapterResult({
  records: [{ ref, subject: 'TEST fresh mail', body }], sourceRefs: [ref], examinedCount: 1,
  hasMore: false, predicateExhausted: true, negativeClaimsAllowed: true,
  authority: { entity: 'email_message', source_of_truth: 'canonical-email-retrieval-gateway',
    tenant_scoped: true, read_path: 'canonical_domain_service' }, queryShape: 'email.message_detail',
  answerContract: 'research', limitations: [],
})

describe('3.14 index lag and original mail', () => {
  it('starts the direct reader while index progress is still pending', async () => {
    let release!: (value: ReadIndexLag) => void
    const progress = new Promise<ReadIndexLag>(resolve => { release = resolve })
    const adapter = new EmailReadAdapter({ indexLag: () => progress } as never)
    const direct = vi.spyOn(adapter as any, 'readCanonical').mockResolvedValue(native())
    const result = adapter.read({ domain: 'email', tenantId, userId, count: 20,
      answerContract: 'research', readMode: 'detail', recordRef: ref })
    expect(direct).toHaveBeenCalledTimes(1)
    release(lag)
    expect((await result).meta.index_lag?.pending_job_count).toBe(3)
  })

  it('starts the historical index reader while index progress is still pending', async () => {
    let release!: (value: ReadIndexLag) => void
    const progress = new Promise<ReadIndexLag>(resolve => { release = resolve })
    const searchHistorical = vi.fn(async () => ({ records: [], total: 0, revision: 'one' }))
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { retrieval: { searchHistorical } as never,
      mailIndexProgress: { indexLag: () => progress } })
    const result = adapter.read({ domain: 'knowledge', tenantId, userId, readMode: 'search',
      question: 'Find the new test mail', answerContract: 'research' } as never)
    expect(searchHistorical).toHaveBeenCalledTimes(1)
    release(lag)
    expect((await result).meta.index_lag?.pending_job_count).toBe(3)
  })

  it('returns the fresh direct source with the actual backlog instead of an empty index conclusion', async () => {
    const indexLag = vi.fn(async () => lag)
    const adapter = new EmailReadAdapter({ indexLag } as never)
    const direct = vi.spyOn(adapter as any, 'readCanonical').mockResolvedValue(native())
    const result = await adapter.read({ domain: 'email', tenantId, userId, count: 20,
      answerContract: 'research', readMode: 'detail', recordRef: ref, question: 'Find the new test mail' })
    expect(result.records[0].ref).toBe(ref)
    expect(direct).toHaveBeenCalledTimes(1)
    expect(indexLag).toHaveBeenCalledWith({ tenantId, userId, recordRefs: [ref], signal: undefined })
    expect(result.meta.index_lag).toMatchObject({ pending_job_count: 3, source_count: 1, direct_read_performed: true })
    expect(result.meta.limitations.join(' ')).toContain('The application displays measured index progress separately')
    expect(result.meta.limitations.join(' ')).toContain('(3 open jobs, oldest queued at')
    expect(result.meta.limitations.join(' ')).toContain('Word search finds them')
    expect(result.meta.limitations.join(' ')).not.toContain('Mention the measured mail-index backlog')
    expect(result.meta.read_outcome).toBeUndefined()
  })

  it('makes an empty historical result require original mail, preserving the original question', async () => {
    const searchHistorical = vi.fn(async (_input: any) => ({ records: [], total: 0, revision: 'history-v1' }))
    const indexLag = vi.fn(async () => lag)
    const adapter = new KnowledgeReadAdapter({} as never, {} as never,
      { retrieval: { searchHistorical } as never, mailIndexProgress: { indexLag } })
    const result = await adapter.read({ domain: 'knowledge', tenantId, userId, count: 20,
      answerContract: 'research', readMode: 'search', question: 'Find the new test mail' })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.read_outcome).toMatchObject({ status: 'index_lag', required_next_domain: 'email' })
    expect(searchHistorical.mock.calls[0][0]).toMatchObject({ query: 'Find the new test mail', tenantId, userId })
    const tool = makeToolResultMessage('read-1', 'workspace_read', { domain: 'knowledge', read_mode: 'search' },
      JSON.stringify({ result: { records: result.records, read_adapter_meta: result.meta } }), 'chat')
    expect(tool.content).toContain('authorized original MAIL read')
    expect(tool.content).toContain('Do not repeat the historical index read')
  })

  it('does not advertise a current complete index when no open jobs were measured', () => {
    const result = discloseIndexLag(native(), { ...lag, status: 'no_pending_jobs', pending_job_count: 0,
      pending_index_job_count: 0, pending_preparation_job_count: 0, source_count: 0, oldest_pending_at: null }, true)
    expect(result.meta.index_lag?.status).toBe('no_pending_jobs')
    expect(result.meta.read_outcome).toBeUndefined()
    expect(result.meta.limitations).toEqual([])
  })

  it('retains a stricter directive and the actual timeout when backlog and timeout coexist', () => {
    const result = native()
    result.meta.answerability.directive = 'INSUFFICIENT: read original evidence.'
    result.meta.limitations = [result.meta.answerability.directive]
    result.meta.read_outcome = { status: 'timed_out', retryable: true, required_next_domain: 'email' }
    discloseIndexLag(result, lag, false)
    expect(result.meta.limitations[0]).toBe('INSUFFICIENT: read original evidence.')
    expect(result.meta.read_outcome.status).toBe('timed_out')
  })

  it('allows original JSON continuation after the background job finishes', async () => {
    const adapter = new EmailReadAdapter({ indexLag: vi.fn().mockResolvedValueOnce(lag)
      .mockResolvedValueOnce({ ...lag, status: 'no_pending_jobs', pending_job_count: 0, pending_index_job_count: 0, pending_preparation_job_count: 0, source_count: 0, oldest_pending_at: null }) } as never)
    vi.spyOn(adapter as any, 'readCanonical').mockImplementation(async () => native('é'.repeat(90_000)))
    const input = { domain: 'email' as const, tenantId, userId, count: 20, answerContract: 'research' as const,
      readMode: 'detail' as const, recordRef: ref }
    const first = await adapter.read(input)
    expect(first.meta.continuation.token).toBeTruthy()
    const second = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    expect(second.records.length).toBeGreaterThan(0)
    expect(second.meta.index_lag?.status).toBe('no_pending_jobs')
    for (const result of [first, second]) {
      const warnings = result.meta.limitations.map(message => ({ code: 'READ_ADAPTER_LIMITATION', message }))
      expect(Buffer.byteLength(JSON.stringify({ result: { records: result.records,
        read_adapter_meta: result.meta, warnings, provenance: { source_refs: result.meta.source_refs } } }, null, 2)) + 4096)
        .toBeLessThanOrEqual(65536)
    }
  })

  function gatewayProbe(error?: Error) {
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(), createIntrospector: db => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler() } })
    const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
    vi.spyOn(db, 'transaction').mockReturnValue({
      setIsolationLevel() { return this }, setAccessMode() { return this }, execute: (work: any) => work(db),
    } as never)
    db.getExecutor().executeQuery = async (query: any) => {
      queries.push(query)
      if (error) throw error
      return { rows: [{ pending_jobs: '3', index_jobs: '2', preparation_jobs: '1', sources: '1',
        oldest: '2026-10-23T16:30:00.000Z' }] } as never
    }
    const gateway = new EmailRetrievalGatewayService(db as never)
    vi.spyOn(gateway as any, 'applyEmailSearchTransactionSettings').mockResolvedValue(undefined)
    const resolve = vi.spyOn(gateway as any, 'resolveMailboxScope').mockResolvedValue({
      owner: { userId, accountIds: ['22222222-2222-4222-8222-222222222222'] }, facts: {}, readable: true })
    return { db, gateway, queries, resolve }
  }

  it('reuses progress for 30 seconds after checking live mailbox scope, and isolates changed scope', async () => {
    const { db, gateway, queries, resolve } = gatewayProbe()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    try {
      const first = await gateway.indexLag({ tenantId, userId })
      expect(first.status).toBe('pending')
      clock.mockReturnValue(129_999)
      expect(await gateway.indexLag({ tenantId, userId })).toEqual(first)
      expect(queries).toHaveLength(1)
      expect(resolve).toHaveBeenCalledTimes(2)
      clock.mockReturnValue(130_000)
      await gateway.indexLag({ tenantId, userId })
      expect(queries).toHaveLength(2)
      resolve.mockResolvedValue({ owner: { userId, accountIds: ['33333333-3333-4333-8333-333333333333'] },
        readable: true, facts: {} })
      await gateway.indexLag({ tenantId, userId })
      expect(queries).toHaveLength(3)
      resolve.mockResolvedValue({ owner: null, readable: false, facts: {} })
      expect(await gateway.indexLag({ tenantId, userId })).toMatchObject({ status: 'no_pending_jobs', pending_job_count: 0 })
      expect(queries).toHaveLength(3)
    } finally { clock.mockRestore(); await db.destroy() }
  })

  it('uses the caller snapshot without nesting or changing its statement settings', async () => {
    const { db, gateway, queries } = gatewayProbe()
    Object.defineProperty(db, 'isTransaction', { value: true })
    try {
      expect(await gateway.indexLag({ tenantId, userId })).toMatchObject({ status: 'pending', pending_job_count: 3 })
      expect(db.transaction).not.toHaveBeenCalled()
      expect((gateway as any).applyEmailSearchTransactionSettings).not.toHaveBeenCalled()
      expect(queries).toHaveLength(1)
    } finally { await db.destroy() }
  })

  it('uses the canonical mailbox authority and only open current-source jobs', async () => {
    const { db, gateway, queries } = gatewayProbe()
    try {
      const result = await gateway.indexLag({ tenantId, userId, recordRefs: [ref] })
      expect(result).toMatchObject({ ...lag, scope: 'selected_messages' })
      expect(queries).toHaveLength(1)
      const query = queries[0]
      expect(query.sql).toContain("job.status IN ('pending','running','retry_scheduled')")
      expect(query.sql).toContain('ref.source_hash=job.source_hash')
      expect(query.sql).toContain('job.source_version=ref.source_version')
      expect(query.sql).toContain('ia.user_id = em.user_id')
      // S-02 admission also correlates the source owner's account; both columns must survive this projection.
      expect(query.sql).toContain('em.id,em.tenant_id,em.user_id,em.source_account_id,em.received_at,em.sent_at')
      expect(query.sql).toContain('mr.no_ai_usage = TRUE')
      expect(query.parameters).toContain(tenantId)
      expect(query.parameters).toContain(ref.slice('email_message:'.length))
    } finally { await db.destroy() }
  })

  it('does not count any jobs when the actor has no readable mailbox', async () => {
    const { db, gateway, resolve, queries } = gatewayProbe()
    resolve.mockResolvedValue({ owner: null, facts: {}, readable: false })
    try {
      expect(await gateway.indexLag({ tenantId, userId })).toMatchObject({ pending_job_count: 0, source_count: 0 })
      expect(queries).toHaveLength(0)
    } finally { await db.destroy() }
  })

  it('reports unknown progress on a probe failure and keeps the original-source path usable', async () => {
    const { db, gateway } = gatewayProbe(Object.assign(new Error('test missing column'), { code: '42703' }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await gateway.indexLag({ tenantId, userId })).toMatchObject({ status: 'unavailable', pending_job_count: null })
      expect(log).toHaveBeenCalledWith('[email-index-progress] unavailable', expect.objectContaining({ code: '42703' }))
    } finally { log.mockRestore(); await db.destroy() }
  })
})
