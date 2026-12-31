import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { BackgroundWorkReadAdapter, type BackgroundWorkWorkspaceReadInput } from './BackgroundWorkReadAdapter'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'
const resultId = '20000000-0000-4000-8000-000000000001'
const taskRef = 'task:30000000-0000-4000-8000-000000000001'
const input: BackgroundWorkWorkspaceReadInput = { tenantId, userId, domain: 'my_background_work',
  readMode: 'detail', recordRef: `b_result:${resultId}`, answerContract: 'fact', count: 1 }

function fixture(available = true, sourceReadable = true) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  const row = { title: 'TEST handoff', original_sentence: 'TEST original\n'.repeat(500),
    source_ref: taskRef, source_label: 'TEST source', created_at: '2026-11-17T00:00:00Z',
    state: 'an_A_uebergeben', urgency: 'normal', needs_decision: false, decision_question: null,
    options: [], producer_kind: 'b', subject_object_type: 'task', subject_object_id: taskRef.slice(5),
    subjects: [{ type: 'task', ref: taskRef.slice(5) }] }
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    return { rows: available ? [row] : [] } as never
  }, streamQuery: async function* () {} })
  const db = new Kysely<Database>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const readObject = vi.fn(async (ref: string) => sourceReadable ? { ref, title: 'TEST source', href: '/tasks' } : null)
  const adapter = new BackgroundWorkReadAdapter(db, { readObject })
  return { row, queries, readObject, adapter }
}

describe('Full handoff read', () => {
  it('reads a consumed handoff completely through the owner and current source fences, without writes', async () => {
    const f = fixture()
    const result = await runWithDatabaseTenantContext({ tenantId, userId }, () => f.adapter.read(input))
    expect(result.records[0]).toMatchObject({ original_sentence: f.row.original_sentence, ref: input.recordRef, completed: false })
    expect(f.readObject).toHaveBeenCalledWith(taskRef, input)
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0]!.sql).toContain("handoff.status IN ('pending','consumed')")
    expect(f.queries[0]!.sql).toContain('result.tenant_id=')
    expect(f.queries[0]!.sql).toContain('result.user_id=')
    expect(f.queries[0]!.parameters).toEqual([tenantId, userId, resultId])
    expect(f.queries.every(query => /^\s*SELECT/.test(query.sql))).toBe(true)
  })
  it.each(['foreign_user', 'foreign_tenant'] as const)('rejects %s before querying', async kind => {
    const f = fixture()
    const other = '90000000-0000-4000-8000-000000000001'
    await expect(runWithDatabaseTenantContext({ tenantId: kind === 'foreign_tenant' ? other : tenantId,
      userId: kind === 'foreign_user' ? other : userId }, () => f.adapter.read(input))).rejects.toThrow('authenticated owner')
    expect(f.queries).toHaveLength(0)
  })
  it.each(['missing', 'source_withheld'] as const)('returns no original or title for %s', async kind => {
    const f = fixture(kind !== 'missing', kind !== 'source_withheld')
    const result = await runWithDatabaseTenantContext({ tenantId, userId }, () => f.adapter.read(input))
    expect(result.records).toEqual([])
    expect(JSON.stringify(result)).not.toContain('TEST original')
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })
})
