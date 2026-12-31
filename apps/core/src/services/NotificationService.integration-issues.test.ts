import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService, type OpenIntegrationIssueDTO } from './NotificationService'

const scope = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '84485db2-0c69-411a-bb35-39eeb31349f1' }
function issue(id: string, account: string | null, updated = '2026-11-09T10:00:00.000Z') {
  return { id, entity_id: account, metadata: account ? { account_id: account, provider: 'imap', account_email: 'test@example.test', error_class: 'sync_stopped' } : {},
    href: account ? '/settings/integrations' : null, read_at: null, created_at: new Date('2026-11-08T10:00:00.000Z'), updated_at: new Date(updated) }
}
function fixture(rows: ReturnType<typeof issue>[] = [], accounts: Array<Record<string, unknown>> = []) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    if (q.sql.includes('from "integration_account"')) return { rows: accounts }
    if (q.sql.startsWith('with "bell_recipient_notifications"')) {
      return { rows: [{ unread_count: '2', new_count: '2', test_count: '2', active_issue_count: '2', toast_pending_count: '2' }] }
    }
    if (q.sql.includes('from "user_notification"')) return { rows }
    return { rows: [] }
  } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, service: new NotificationService(db) }
}

describe('stored open integration issue facts', () => {
  it('reads only the existing owner-scoped issue/account sources and preserves the bell policy', async () => {
    const f = fixture([issue('notice', 'account')], [{ id: 'account', last_delta_sync_at: null, last_full_sync_at: null }])
    const resolve = vi.spyOn(f.service, 'resolveFinishedConditions')
    const recover = vi.spyOn(f.service, 'resolveRecoveredProviderIssues')
    const result = await f.service.readOpenIntegrationIssues(scope)
    expect(resolve).not.toHaveBeenCalled()
    expect(recover).not.toHaveBeenCalled()
    expect(f.queries).toHaveLength(2)
    expect(f.queries.every(q => /^select /i.test(q.sql))).toBe(true)
    const notifications = f.queries[0]!
    expect(notifications.parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.userId, 'integration.issue', 25]))
    expect(notifications.sql).toContain('"tenant_id" =')
    expect(notifications.sql).toContain('"user_id" =')
    expect(notifications.sql).toContain('"dismissed_at" is null')
    expect(notifications.sql).toContain('"resolved_at" is null')
    expect(notifications.sql).toContain("metadata->>'origin' IS DISTINCT FROM 'acceptance'")
    expect(notifications.sql).toContain("metadata->>'legacy_test' IS DISTINCT FROM 'true'")
    expect(notifications.sql).toContain('order by "updated_at" desc limit')
    expect(f.queries[1]!.parameters).toEqual([scope.tenantId, 'account'])
    expect(f.queries[1]!.sql).toContain('"last_delta_sync_at", "last_full_sync_at"')
    expect(result).toEqual([{ id: 'notice', account_id: 'account', provider: 'imap', account_email: 'test@example.test',
      error_class: 'sync_stopped', href: '/settings/integrations', read_at: null, created_at: '2026-11-08T10:00:00.000Z' }])
    await f.db.destroy()
  })
  it('keeps the newest account issue once and excludes later successful syncs using the same proof', async () => {
    const f = fixture([issue('old-a', 'a', '2026-11-09T09:00:00Z'), issue('new-a', 'a'), issue('recovered-b', 'b'),
      issue('same-time-c', 'c')], [
      { id: 'a', last_delta_sync_at: '2026-11-09T09:30:00Z', last_full_sync_at: null },
      { id: 'b', last_delta_sync_at: null, last_full_sync_at: '2026-11-09T10:01:00Z' },
      { id: 'c', last_delta_sync_at: '2026-11-09T10:00:00Z', last_full_sync_at: null },
    ])
    const result = await f.service.readOpenIntegrationIssues(scope)
    expect(result.map(x => x.id)).toEqual(['new-a', 'same-time-c'])
    await f.db.destroy()
  })
  it('retains the existing five-item badge boundary and leaves missing facts null', async () => {
    const f = fixture([issue('no-account', null), ...Array.from({ length: 6 }, (_, n) => issue(`notice-${n}`, `account-${n}`))])
    const result = await f.service.readOpenIntegrationIssues(scope)
    expect(result).toHaveLength(5)
    expect(result[0]).toEqual({ id: 'no-account', account_id: null, provider: null, account_email: null, error_class: null,
      href: null, read_at: null, created_at: '2026-11-08T10:00:00.000Z' })
    await f.db.destroy()
  })
  it('skips account reads for an empty stored issue set', async () => {
    const f = fixture()
    expect(await f.service.readOpenIntegrationIssues(scope)).toEqual([])
    expect(f.queries).toHaveLength(1)
    await f.db.destroy()
  })
  it('reads the same five bell counters without invoking any reconciler or performing a write', async () => {
    const f = fixture()
    const resolve = vi.spyOn(f.service, 'resolveFinishedConditions')
    const recover = vi.spyOn(f.service, 'resolveRecoveredProviderIssues')
    const result = await f.service.readStoredSummary(scope)
    expect(resolve).not.toHaveBeenCalled()
    expect(recover).not.toHaveBeenCalled()
    expect(result).toEqual({ unread_count: 2, new_count: 2, test_count: 2, active_issue_count: 2, toast_pending_count: 2,
      open_integration_issues: [] })
    expect(f.queries).toHaveLength(2)
    const counts = f.queries.find(q => q.sql.startsWith('with "bell_recipient_notifications"'))!
    const issues = f.queries.find(q => q !== counts)!
    expect(counts.sql).toMatch(/^with "bell_recipient_notifications" as materialized \(select /)
    expect(counts.sql.match(/count\(\*\) filter\(where /g)).toHaveLength(5)
    expect(issues.sql).toMatch(/^select /i)
    expect(f.queries.every(q => !/\b(insert|update|delete)\b/i.test(q.sql))).toBe(true)
    expect(f.queries.every(q => q.parameters.includes(scope.tenantId) && q.parameters.includes(scope.userId))).toBe(true)
    await f.db.destroy()
  })
  it('makes the existing summary reconcile first, then delegate the exact stored facts unchanged', async () => {
    const f = fixture()
    const calls: string[] = []
    vi.spyOn(f.service, 'resolveFinishedConditions').mockImplementation(async () => { calls.push('finished') })
    vi.spyOn(f.service, 'resolveRecoveredProviderIssues').mockImplementation(async () => { calls.push('recovered') })
    const facts = { unread_count: 7, new_count: 2, test_count: 3, active_issue_count: 5, toast_pending_count: 4,
      open_integration_issues: [] }
    vi.spyOn(f.service, 'readStoredSummary').mockImplementation(async input => {
      calls.push('read')
      expect(input).toEqual(scope)
      return facts
    })
    expect(await f.service.getSummary(scope)).toBe(facts)
    expect(calls).toEqual(['finished', 'recovered', 'read'])
    expect(f.queries).toHaveLength(0)
    await f.db.destroy()
  })
  it('makes getSummary reuse the extracted facts while retaining its resolver and count behavior', async () => {
    const f = fixture()
    const facts: OpenIntegrationIssueDTO[] = [{ id: 'issue', account_id: null, provider: null, account_email: null, error_class: null,
      href: null, read_at: null, created_at: '2026-11-08T10:00:00.000Z' }]
    const resolve = vi.spyOn(f.service, 'resolveFinishedConditions').mockResolvedValue()
    const recover = vi.spyOn(f.service, 'resolveRecoveredProviderIssues').mockResolvedValue()
    const read = vi.spyOn(f.service, 'readOpenIntegrationIssues').mockResolvedValue(facts)
    const result = await f.service.getSummary(scope)
    expect(resolve).toHaveBeenCalledWith(scope.tenantId, scope.userId)
    expect(recover).toHaveBeenCalledWith(scope.tenantId)
    expect(read).toHaveBeenCalledWith(scope)
    expect(result).toEqual({ unread_count: 2, new_count: 2, test_count: 2, active_issue_count: 2, toast_pending_count: 2,
      open_integration_issues: facts })
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0]!.sql.match(/count\(\*\) filter\(where /g)).toHaveLength(5)
    await f.db.destroy()
  })
})
