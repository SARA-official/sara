import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '84485db2-0c69-411a-bb35-39eeb31349f1'
function row(id: string, canonical = true) {
  return { id, tenant_id: tenantId, user_id: userId, user_profile_id: 'profile', type: 'task.needs_you', severity: 'warning',
    title: canonical ? 'Florence wartet auf dich' : 'Eine Aufgabe wartet auf dich', body: 'TEST 10.78 1350 Frage',
    href: '/tasks?task=task', entity_type: 'task', entity_id: 'task', metadata: canonical ? { task_id: 'task', ask_id: `ask-${id}` } : { task_id: 'task' },
    dedupe_key: `task.needs_you:${id}`, read_at: new Date('2026-11-09T12:00:00Z'), dismissed_at: null, resolved_at: null,
    toast_shown_at: new Date('2026-11-09T11:00:00Z'), created_at: new Date('2026-11-09T10:00:00Z'), updated_at: new Date('2026-11-09T10:00:00Z') }
}
function fixture(rows: Array<Record<string, unknown>> = []) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    if (!q.sql.startsWith('select ') || !q.sql.includes('from "user_notification"')) throw new Error('unexpected source or mutation')
    return { rows }
  } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, service: new NotificationService(db) }
}

describe('complete stored task.needs_you read', () => {
  it('retains the exact recipient/tenant and bell issue filters, without requiring unread or looking up other sources', async () => {
    const f = fixture([row('one')])
    const resolve = vi.spyOn(f.service, 'resolveFinishedConditions')
    const recover = vi.spyOn(f.service, 'resolveRecoveredProviderIssues')
    const result = await f.service.readOpenTaskNeedsYou({ tenantId, userId })
    expect(f.queries).toHaveLength(1)
    const q = f.queries[0]!
    expect(q.sql).toContain('"tenant_id" =')
    expect(q.sql).toContain('"user_id" =')
    expect(q.parameters).toEqual(expect.arrayContaining([tenantId, userId, 'task.needs_you', 'error', 'warning']))
    expect(q.sql).toContain("metadata->>'origin' IS DISTINCT FROM 'acceptance'")
    expect(q.sql).toContain("metadata->>'legacy_test' IS DISTINCT FROM 'true'")
    expect(q.sql).toContain('"dismissed_at" is null')
    expect(q.sql).toContain('"resolved_at" is null')
    expect(q.sql).not.toContain('"read_at" is null')
    expect(q.sql).toContain('order by "created_at" desc, "id" desc')
    expect(q.sql).not.toMatch(/\blimit\b|\boffset\b/i)
    expect(resolve).not.toHaveBeenCalled()
    expect(recover).not.toHaveBeenCalled()
    expect(result[0]!.read_at).toBe('2026-11-09T12:00:00.000Z')
    expect(result[0]!.toast_shown_at).toBe('2026-11-09T11:00:00.000Z')
    expect(result[0]!.created_at).toBe('2026-11-09T10:00:00.000Z')
    await f.db.destroy()
  })
  it('returns the entire selected inventory without slicing at an unrelated notification page size', async () => {
    const rows = Array.from({ length: 61 }, (_, n) => row(`notice-${n}`))
    const f = fixture(rows)
    const result = await f.service.readOpenTaskNeedsYou({ tenantId, userId })
    expect(result.map(x => x.id)).toEqual(rows.map(x => x.id))
    expect(result).toHaveLength(61)
    await f.db.destroy()
  })
  it('preserves legacy notification copy and metadata without inventing an Ask or a source label', async () => {
    const source = { ...row('legacy', false), body: null, href: null }
    const f = fixture([source])
    const [result] = await f.service.readOpenTaskNeedsYou({ tenantId, userId })
    expect(result).toMatchObject({ id: 'legacy', title: source.title, body: null, href: null, metadata: { task_id: 'task' } })
    expect(result!.metadata).not.toHaveProperty('ask_id')
    await f.db.destroy()
  })
  it('returns an empty inventory with one stored read and no writes or source joins', async () => {
    const f = fixture()
    expect(await f.service.readOpenTaskNeedsYou({ tenantId, userId })).toEqual([])
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0]!.sql).not.toMatch(/\bjoin\b/i)
    await f.db.destroy()
  })
})
