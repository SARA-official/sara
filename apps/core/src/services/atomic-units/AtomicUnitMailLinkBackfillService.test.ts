import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import {
  AtomicUnitMailLinkBackfillService,
  assertMailLinkBackfillTenant,
} from './AtomicUnitMailLinkBackfillService'
import type { AtomicUnitObjectLinkInput } from './AtomicUnitObjectLinkStore'

const tenantId = '00000000-0000-4000-8000-000000000001'
const unitId = '10000000-0000-4000-8000-000000000001'
const workspaceKey = '00000000-0000-0000-0000-000000000000'
const messageId = '20000000-0000-4000-8000-000000000001'
const threadRef = '30000000-0000-4000-8000-000000000001'
const unit = {
  unit_id: unitId,
  workspace_key: workspaceKey,
  subject_object_ref_id: null,
  subject_address_norm: null,
  evidence_objects: [{ tenant_id: tenantId, object_type: 'email_message', object_id: messageId }],
  eligible: true,
}
const planned: AtomicUnitObjectLinkInput[] = [
  { tenantId, workspaceKey, unitId, role: 'thread', objectRefId: threadRef },
  {
    tenantId,
    workspaceKey,
    unitId,
    role: 'author',
    participantEmailNorm: 'author@example.invalid',
  },
]
function recordingDb(
  units = [unit],
  stored: {
    role: string
    object_ref_id: string | null
    participant_email_norm: string | null
  }[] = []
) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: query.sql.includes('FROM public.atomic_unit unit') ? units : stored }
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

describe('1.28 mail link backfill', () => {
  it('requires an explicit valid tenant and denies Winfred before any read or write', async () => {
    const { db, queries } = recordingDb()
    const service = new AtomicUnitMailLinkBackfillService(db)
    expect(() => assertMailLinkBackfillTenant('')).toThrow('--tenant UUID is required')
    await expect(
      service.run('C830922A-2CB2-41DA-AB54-719F8D09BC07', { apply: true })
    ).rejects.toThrow('WINFRED_TENANT_DENIED')
    expect(queries).toHaveLength(0)
    await db.destroy()
  })
  it('dry-run emits each grouped unit once, counts every role and never writes', async () => {
    const { db, queries } = recordingDb()
    const plan = vi.fn(async () => planned)
    const link = vi.fn(async () => ({ inserted: 2, existing: 0 }))
    const report = await new AtomicUnitMailLinkBackfillService(db, { plan, link }).run(tenantId)
    expect(report).toMatchObject({
      mode: 'dry-run',
      units: 1,
      inserted: 0,
      existing: 0,
      countsByRole: { thread: 1, author: 1 },
      missingByRole: { thread: 1, author: 1 },
    })
    expect(report.decisions).toHaveLength(1)
    expect(report.decisions[0]).toMatchObject({ unitId, reason: 'planned' })
    expect(plan).toHaveBeenCalledWith(
      expect.objectContaining({ unitId, evidenceObjects: unit.evidence_objects })
    )
    expect(link).not.toHaveBeenCalled()
    const source = queries[0]!.sql.replace(/\s+/g, ' ')
    expect(source).toContain('GROUP BY unit.id')
    expect(source).not.toMatch(/ORDER BY unit\.id LIMIT/iu)
    expect(source).toContain('historical_label.label_key=unit.label_key')
    expect(source).toContain('historical_label.label_version=unit.label_schema_version')
    expect(source).toContain('public.atomic_unit_derivation_source')
    expect(source).toContain("('superseded','invalidated','expired','archived')")
    expect(source).toContain('evidence.tenant_id=unit.tenant_id')
    expect(source).toContain('source.tenant_id=evidence.tenant_id')
    expect(source).toContain('atomic_unit_visible_v1')
    expect(queries[0]!.parameters).toContain(tenantId)
    expect(queries.every((query) => !/\b(?:INSERT|UPDATE|DELETE)\b/iu.test(query.sql))).toBe(true)
    await db.destroy()
  })
  it('second apply inserts zero through the existing idempotent store contract', async () => {
    const stored: {
      role: string
      object_ref_id: string | null
      participant_email_norm: string | null
    }[] = []
    const { db } = recordingDb([unit], stored)
    const link = vi.fn(async (rows: readonly AtomicUnitObjectLinkInput[]) => {
      const inserted = rows.filter(
        (row) =>
          !stored.some(
            (value) =>
              value.role === row.role &&
              value.object_ref_id === (row.objectRefId ?? null) &&
              value.participant_email_norm === (row.participantEmailNorm ?? null)
          )
      )
      stored.push(
        ...inserted.map((row) => ({
          role: row.role,
          object_ref_id: row.objectRefId ?? null,
          participant_email_norm: row.participantEmailNorm ?? null,
        }))
      )
      return { inserted: inserted.length, existing: rows.length - inserted.length }
    })
    const service = new AtomicUnitMailLinkBackfillService(db, { plan: async () => planned, link })
    expect((await service.run(tenantId, { apply: true })).inserted).toBe(2)
    const second = await service.run(tenantId, { apply: true })
    expect(second).toMatchObject({ inserted: 0, existing: 2, missingByRole: {} })
    expect(second.decisions[0]?.reason).toBe('already_linked')
    expect(link).toHaveBeenCalledWith(planned, { origin: 'backfill' })
    await db.destroy()
  })
  it('reports inactive, excluded and unavailable units rather than hiding them', async () => {
    const otherId = '10000000-0000-4000-8000-000000000002'
    const excludedId = '10000000-0000-4000-8000-000000000003'
    const { db } = recordingDb([
      unit,
      { ...unit, unit_id: otherId, eligible: false },
      { ...unit, unit_id: excludedId },
    ])
    const link = vi.fn(async () => ({ inserted: 0, existing: 0 }))
    const plan = vi.fn(async () => {
      throw new Error('EMAIL_ATOMIC_UNIT_LINK_SOURCE_UNAVAILABLE')
    })
    const report = await new AtomicUnitMailLinkBackfillService(db, { plan, link }).run(tenantId, {
      excludeUnitIds: [excludedId],
    })
    expect(report.decisions.map((value) => [value.unitId, value.reason])).toEqual([
      [unitId, 'source_unavailable'],
      [otherId, 'inactive_or_invisible'],
      [excludedId, 'excluded'],
    ])
    expect(report.units).toBe(3)
    expect(plan).toHaveBeenCalledOnce()
    expect(link).not.toHaveBeenCalled()
    await db.destroy()
  })
})
