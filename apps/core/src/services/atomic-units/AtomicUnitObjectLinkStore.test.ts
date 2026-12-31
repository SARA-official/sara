import { Kysely, PostgresDialect, type CompiledQuery, type QueryResult } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import {
  AtomicUnitObjectLinkStore,
  type AtomicUnitObjectLinkRow,
} from './AtomicUnitObjectLinkStore'

const tenantId = '11111111-1111-4111-8111-111111111111'
const workspaceKey = '00000000-0000-0000-0000-000000000000'
const objectRefId = '22222222-2222-4222-8222-222222222222'
const unitId = '33333333-3333-4333-8333-333333333333'
const row = (n: number): AtomicUnitObjectLinkRow => ({
  id: `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`,
  tenant_id: tenantId,
  workspace_key: workspaceKey,
  unit_id: `${unitId.slice(0, -3)}${String(n).padStart(3, '0')}`,
  object_ref_id: objectRefId,
  participant_email_norm: null,
  role: 'about',
  origin: 'chat',
  operation_id: null,
  created_at: new Date('2026-11-02T22:50:00Z'),
  object_active: true,
})

function harness() {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: {} as never }) })
  const queries: CompiledQuery[] = []
  const results: unknown[][] = []
  vi.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (query) => {
    queries.push(query)
    return { rows: results.shift() ?? [] } as QueryResult<never>
  })
  return { store: new AtomicUnitObjectLinkStore(db), results, queries }
}

describe('1.74 AtomicUnitObjectLinkStore', () => {
  it('appends with conflict no-op and reports inserted versus existing', async () => {
    const { store, results, queries } = harness()
    results.push([{ id: row(1).id }], [])
    const input = [{ tenantId, workspaceKey, unitId, objectRefId, role: 'about' as const }]
    expect(await store.link(input, { origin: 'chat' })).toEqual({ inserted: 1, existing: 0 })
    expect(await store.link(input, { origin: 'chat' })).toEqual({ inserted: 0, existing: 1 })
    expect(queries[0].sql).toContain('on conflict do nothing')
    expect(queries[0].sql).not.toMatch(/update|delete/iu)
  })

  it('rejects absent or simultaneous targets before issuing SQL; normalizes address targets', async () => {
    const { store, queries } = harness()
    const base = { tenantId, workspaceKey, unitId, role: 'about' as const }
    await expect(store.link([base], { origin: 'relink' })).rejects.toThrow('exactly one target')
    await expect(
      store.link([{ ...base, objectRefId, participantEmailNorm: 'a@example.invalid' }], {
        origin: 'relink',
      })
    ).rejects.toThrow('exactly one target')
    expect(queries).toHaveLength(0)
    await store.link([{ ...base, participantEmailNorm: ' A@EXAMPLE.INVALID ' }], {
      origin: 'relink',
    })
    expect(queries[0].parameters).toContain('a@example.invalid')
  })

  it('returns 250 links across three cursor pages with no hidden ceiling', async () => {
    const { store, results, queries } = harness()
    const rows = Array.from({ length: 250 }, (_, n) => row(n + 1))
    results.push(rows.slice(0, 101), rows.slice(100, 201), rows.slice(200))
    const found: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 3; page++) {
      const response = await store.unitsForObject(objectRefId, {
        tenantId,
        workspaceKey,
        roles: ['about'],
        cursor,
        limit: 100,
      })
      found.push(...response.unitIds)
      cursor = response.nextCursor
      if (page < 2) expect(cursor).not.toBeNull()
    }
    expect(cursor).toBeNull()
    expect(found).toHaveLength(250)
    expect(new Set(found).size).toBe(250)
    expect(queries[1].parameters).toContain(rows[99].id)
    expect(queries[2].parameters).toContain(rows[199].id)
  })

  it('applies original unit visibility, tenant/workspace and target deletion/no_ai policy in both directions', async () => {
    const { store, queries } = harness()
    await store.objectsForUnits({ tenantId, workspaceKey, unitIds: [unitId] })
    await store.unitsForObject(objectRefId, { tenantId, workspaceKey })
    for (const query of queries) {
      expect(query.parameters).toContain(tenantId)
      expect(query.parameters).toContain(workspaceKey)
      expect(query.sql).toContain('atomic_unit_visible_v1')
      expect(query.sql).toContain('ref.no_ai_usage = FALSE')
      expect(query.sql).toContain('ref.deleted_at IS NULL')
    }
  })

  it('allows explicit history reads while marking deleted targets inactive', async () => {
    const { store, results, queries } = harness()
    results.push([{ ...row(1), object_active: false }])
    const links = await store.objectsForUnits({
      tenantId,
      workspaceKey,
      unitIds: [unitId],
      includeInactiveObjects: true,
    })
    expect(links[0].object_active).toBe(false)
    expect(queries[0].parameters).toContain(true)
    expect(queries[0].sql).toContain('AS object_active')
  })

  it('selects requested object-link roles in SQL while retaining visibility and default complete reads', async () => {
    const { store, queries } = harness()
    await store.objectsForUnits({ tenantId, workspaceKey, unitIds: [unitId], roles: ['about', 'author'] })
    expect(queries[0].sql).toMatch(/AND link.role IN \(\$\d+, \$\d+\)/)
    expect(queries[0].parameters).toEqual(expect.arrayContaining([tenantId, workspaceKey, unitId, 'about', 'author']))
    expect(queries[0].sql).toContain('atomic_unit_visible_v1')
    expect(queries[0].sql).toContain('ref.no_ai_usage = FALSE')
    expect(queries[0].sql).toContain('ref.deleted_at IS NULL')
    await store.objectsForUnits({ tenantId, workspaceKey, unitIds: [unitId] })
    expect(queries[1].sql).not.toContain('link.role IN')
    expect(await store.objectsForUnits({ tenantId, workspaceKey, unitIds: [unitId], roles: [] })).toEqual([])
    expect(queries).toHaveLength(2)
  })

  it('omits address targets only for an explicit object-reference consumer and keeps the default complete', async () => {
    const { store, queries } = harness()
    await store.objectsForUnits({ tenantId, workspaceKey, unitIds: [unitId], objectRefsOnly: true })
    expect(queries[0].sql).toContain('AND link.object_ref_id IS NOT NULL')
    expect(queries[0].sql).toContain('atomic_unit_visible_v1')
    expect(queries[0].sql).toContain('ref.no_ai_usage = FALSE')
    await store.objectsForUnits({ tenantId, workspaceKey, unitIds: [unitId] })
    expect(queries[1].sql).not.toContain('AND link.object_ref_id IS NOT NULL')
  })
})
