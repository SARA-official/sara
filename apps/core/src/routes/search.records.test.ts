import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const state = vi.hoisted(() => ({ db: null as any, rows: [] as any[], principal: true, tenant: 'server-tenant', web: vi.fn() }))
vi.mock('../services/SearchService', () => ({ searchService: { search: state.web }, SearchError: class extends Error {} }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('../middleware/auth', () => ({ requireAuth: async (request: any) => {
  request.tenantId = state.tenant; request.user = state.principal ? { id: 'server-user' } : undefined
} }))
import { searchRoutes } from './search'

let queries: CompiledQuery[]
beforeEach(() => {
  queries = []; state.rows = []; state.principal = true; state.tenant = 'server-tenant'; state.web.mockReset()
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q); return { rows: state.rows }
  }, streamQuery: async function* () {} })
  state.db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
})
async function get(query = '') {
  const app = Fastify(); await app.register(searchRoutes)
  try { const r = await app.inject({ method: 'GET', url: '/api/search/records'+query }); return { status: r.statusCode, body: r.json() } }
  finally { await app.close(); await state.db.destroy() }
}
const hit = (type = 'contact', n = 0) => ({ type, id: `id-${n}`, name: `Lea Probst ${n}`, extra: type === 'contact' ? 'qa@example.test' : 'active' })

describe('record picker search', () => {
  it('returns all five types, canonical refs and one extra without executing web search', async () => {
    state.rows = ['contact', 'company', 'project', 'initiative', 'task'].map((type, n) => hit(type, n))
    const r = await get('?q=Probst')
    expect(r.status).toBe(200); expect(r.body.items).toHaveLength(5)
    expect(r.body.items[0]).toEqual({ ...hit(), ref: 'person:id-0' })
    expect(r.body.items[1].ref).toBe('company:id-1')
    expect(r.body.has_more).toBe(false); expect(r.body.next_offset).toBeNull()
    expect(state.web).not.toHaveBeenCalled()
  })
  it('returns at most20 and advertises the next page rather than silently losing matches', async () => {
    state.rows = Array.from({ length: 21 }, (_, i) => hit('task', i))
    const r = await get('?q=Probst&limit=20&offset=20')
    expect(r.body.items).toHaveLength(20); expect(r.body.has_more).toBe(true); expect(r.body.next_offset).toBe(40)
    expect(queries[0].parameters.slice(-2)).toEqual([21, 20])
  })
  it('keeps a null distinguishing value and strips undeclared record data at the wire boundary', async () => {
    state.rows = [{ ...hit(), extra: null, notes: 'not part of picker', contacts: { password: 'not exposed' } }]
    const r = await get()
    expect(r.body.items[0]).toEqual({ ...hit(), extra: null, ref: 'person:id-0' })
    expect(JSON.stringify(r.body)).not.toContain('not exposed')
  })
  it.each(['?limit=21', '?limit=0', '?offset=-1', '?types=mail', '?types=contact,invalid'])('rejects invalid picker parameters %s before querying', async query => {
    expect((await get(query)).status).toBe(400); expect(queries).toEqual([])
  })
  it('only searches the requested type subset and keeps a deterministic order', async () => {
    await get('?types=company,task&q=Probst')
    const q = queries[0]
    expect(q.sql).toContain('FROM public.company'); expect(q.sql).toContain('FROM public.task')
    expect(q.sql).not.toContain('FROM public.contact c'); expect(q.sql).not.toContain('FROM public.initiative')
    expect(q.sql).toContain('ORDER BY CASE WHEN lower(name)=lower(')
    expect(q.sql).toContain('lower(name), type, id')
    expect(q.parameters).toContain('Probst%')
  })
  it('uses server tenant scope on every branch and relation, lifecycle predicates and literal name matching', async () => {
    await get('?q=25%25_&tenant_id=foreign-tenant')
    expect(queries).toHaveLength(1)
    const q = queries[0]
    expect(q.parameters.filter(v => v === 'server-tenant')).toHaveLength(5)
    expect(q.parameters).not.toContain('foreign-tenant')
    expect(q.parameters).toContain('%25\\%\\_%')
    for (const part of ['c.deleted_at', 'contact_merge_redirect', 'company.deleted_at IS NULL',
      'i.archived_at IS NULL', 't.deleted_at IS NULL', 'company.tenant_id=cc.tenant_id',
      'cc.tenant_id=c.tenant_id', 'channel.tenant_id=c.tenant_id', 'company.tenant_id=p.tenant_id', 'project.tenant_id=t.tenant_id']) {
      expect(q.sql).toContain(part)
    }
    expect(q.sql).not.toContain('p.deleted_at') // column absent in Schema V1 project
    expect(q.sql).not.toMatch(/security definer|set role|set_config/i)
  })
  it.each(['principal', 'tenant'])('refuses missing %s before touching the database', async missing => {
    if (missing === 'principal') state.principal = false; else state.tenant = ''
    expect((await get()).status).toBe(401); expect(queries).toEqual([])
  })
})
