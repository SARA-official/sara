import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: null as any }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('./CommunicationCohortService', () => ({ communicationCohortService: {} }))
vi.mock('./CommunicationSummaryService', () => ({ communicationSummaryService: {} }))
vi.mock('./ParticipantGraphService', () => ({ participantGraphService: {} }))
vi.mock('./ThreadParticipantService', () => ({ threadParticipantService: {} }))
vi.mock('./WorkstreamDetectionService', () => ({ workstreamDetectionService: {} }))
import { EmailThreadingService } from './EmailThreadingService'

function database(results: any[]) {
  const queries: any[] = []
  const db = { selectFrom: vi.fn((table: string) => {
    const result = results.shift()
    const q: any = { table, wheres: [], orders: [], pageLimit: null }
    q.select = q.innerJoin = () => q
    q.where = (...args: any[]) => { q.wheres.push(args); return q }
    q.orderBy = (...args: any[]) => { q.orders.push(args); return q }
    q.limit = (n: number) => { q.pageLimit = n; return q }
    q.execute = async () => result
    q.executeTakeFirst = async () => result
    queries.push(q)
    return q
  }) }
  state.db = db
  return queries
}
const input = { tenantId: 'tenant', userId: 'actor', provider: 'imap' as const,
  sourceAccountId: 'account-A', legacySourceObjectId: 'message', providerThreadId: null,
  internetMessageId: '<message@example.test>', inReplyTo: null, references: [],
  subjectNormalized: 'topic', participantEmails: ['person@example.test'], lastMessageAt: new Date() }

describe('account-bound email threading and complete rebuild pagination', () => {
  beforeEach(() => { state.db = null })

  it('matches a header only inside the actor/account and matching thread account', async () => {
    const queries = database([{ thread_id: 'same-account-thread' }])
    expect(await new EmailThreadingService().resolveThread(input)).toMatchObject({
      id: 'same-account-thread', threadConfidence: 'header',
    })
    expect(queries[0].wheres).toEqual(expect.arrayContaining([
      ['email_message.tenant_id', '=', 'tenant'], ['email_message.user_id', '=', 'actor'],
      ['email_message.source_account_id', '=', 'account-A'],
      ['email_message.source_provider', '=', 'imap'],
      ['candidate_thread.source_account_id', '=', 'account-A'],
      ['candidate_thread.tenant_id', '=', 'tenant'],
      ['candidate_thread.deleted_at', 'is', null],
    ]))
  })

  it('keeps heuristic candidates inside the source account/provider', async () => {
    const queries = database([undefined, { id: 'heuristic-thread' }])
    expect(await new EmailThreadingService().resolveThread(input)).toMatchObject({
      id: 'heuristic-thread', threadConfidence: 'heuristic',
    })
    expect(queries[1].wheres).toEqual(expect.arrayContaining([
      ['source_account_id', '=', 'account-A'], ['source_provider', '=', 'imap'],
      ['tenant_id', '=', 'tenant'], ['user_id', '=', 'actor'], ['deleted_at', 'is', null],
    ]))
  })

  it('returns a continuation and defers mixed-account threads without changing their IDs', async () => {
    const queries = database([
      [{ id: 'thread-1', source_account_id: 'account-A' },
        { id: 'thread-2', source_account_id: 'account-A' },
        { id: 'thread-3', source_account_id: 'account-A' }],
      undefined, { id: 'foreign-account-message' },
    ])
    const service = new EmailThreadingService()
    const refresh = vi.spyOn(service, 'refreshThreadState').mockResolvedValue()
    expect(await service.rebuildTenantThreads({ tenantId: 'tenant', limit: 2 })).toEqual({
      processed: 1, threading_version: 2, has_more: true, next_cursor: 'thread-2',
      pending_mixed_account_thread_ids: ['thread-2'],
    })
    expect(queries[0].pageLimit).toBe(3)
    expect(queries[0].orders).toEqual([['id', 'asc']])
    expect(queries[1].wheres).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant'], ['thread_id', '=', 'thread-1'],
      ['source_account_id', '!=', 'account-A'],
    ]))
    expect(refresh).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledWith({ tenantId: 'tenant', threadId: 'thread-1' })
  })

  it('continues strictly after the cursor and exposes completion only at the end', async () => {
    const queries = database([[{ id: 'thread-3', source_account_id: 'account-A' }], undefined])
    const service = new EmailThreadingService()
    vi.spyOn(service, 'refreshThreadState').mockResolvedValue()
    expect(await service.rebuildTenantThreads({ tenantId: 'tenant', limit: 2,
      afterThreadId: 'thread-2' })).toEqual({ processed: 1, threading_version: 2,
      has_more: false, next_cursor: null, pending_mixed_account_thread_ids: [] })
    expect(queries[0].wheres).toContainEqual(['id', '>', 'thread-2'])
  })

  it('rejects invalid page sizes before any database operation', async () => {
    const queries = database([])
    await expect(new EmailThreadingService().rebuildTenantThreads({
      tenantId: 'tenant', limit: Number.NaN,
    })).rejects.toThrow('positive integer')
    expect(queries).toEqual([])
  })
})
