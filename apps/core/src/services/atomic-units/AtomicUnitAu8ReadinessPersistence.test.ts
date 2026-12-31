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
import type { AtomicUnitAu7Scope } from './AtomicUnitAu7Governance'
import type { AtomicUnitLegacyRetirementRecord } from './AtomicUnitLegacyRetirementService'
import { KyselyAtomicUnitLegacyRetirementStore } from './AtomicUnitAu7Persistence'
import { KyselyAtomicUnitAu8ReadinessStore } from './AtomicUnitAu8ReadinessPersistence'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const actorId = '33333333-3333-4333-8333-333333333333'
const id = '44444444-4444-4444-8444-444444444444'
const observedAt = new Date('2026-10-04T07:00:00.000Z')
const retiredAt = new Date('2026-09-01T07:00:00.000Z')

function scope(tenant = tenantId): AtomicUnitAu7Scope {
  return {
    tenantId: tenant,
    consumerId: 'operator',
    objectFamily: 'contact',
    profileId: 'default',
    labelKey: 'contact.role',
    sourceClass: 'canonical_source',
    capabilityId: 'atomic-unit-governed-actions',
    capabilityVersion: '1',
  }
}

function retirement(state: 'logically_retired' | 'restored' = 'logically_retired', revision = 3) {
  return {
    scope: scope(),
    state,
    revision,
    retiredAt,
    physicalDeletionPerformed: false,
  } as AtomicUnitLegacyRetirementRecord
}

function snapshotRow(revision = 3) {
  return {
    id,
    retirement_revision: revision,
    request_id: 'request-1',
    actor_id: actorId,
    source_status: 'unknown',
    evidence_json: {
      sourceStatus: 'unknown',
      observedAt: observedAt.toISOString(),
      retiredAt: retiredAt.toISOString(),
      backupVerifiedAt: null,
      restoreRehearsedAt: null,
    },
    result_json: {
      ready: false,
      reasons: ['readiness_evidence_incomplete'],
      unknownChecks: ['backup_retention_below_35_days'],
    },
    result_hash: 'a'.repeat(64),
    recorded_at: observedAt,
  }
}

function harness(current: AtomicUnitLegacyRetirementRecord | null, prior = false) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('INSERT INTO public.atomic_unit_au8_readiness')) {
          return { rows: [snapshotRow()] }
        }
        if (query.sql.includes('FROM public.atomic_unit_au8_readiness')) {
          return {
            rows: prior || query.sql.includes('ORDER BY recorded_at') ? [snapshotRow()] : [],
          }
        }
        return { rows: [] }
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const get = vi.fn().mockResolvedValue(current)
  const retirementStore = { get } as unknown as KyselyAtomicUnitLegacyRetirementStore
  return {
    db,
    queries,
    get,
    store: new KyselyAtomicUnitAu8ReadinessStore(db, retirementStore, () => observedAt),
  }
}

describe('KyselyAtomicUnitAu8ReadinessStore', () => {
  it('uses the current retirement revision and tenant scope and persists unknown source evidence', async () => {
    const h = harness(retirement())
    const result = await h.store.recordUnverified({
      scope: scope(),
      expectedRevision: 3,
      requestId: 'request-1',
      actorId,
    })
    expect(result.exactRetry).toBe(false)
    const insert = h.queries.find((query) =>
      query.sql.includes('INSERT INTO public.atomic_unit_au8_readiness')
    )
    expect(insert?.parameters).toContain(tenantId)
    expect(insert?.parameters).toContain(3)
    expect(
      insert?.parameters.some((value) => String(value).includes('"backupVerifiedAt":null'))
    ).toBe(true)
    expect(insert?.parameters.some((value) => String(value).includes('"ready":false'))).toBe(true)
    expect(h.get).toHaveBeenCalledWith(scope(), expect.anything())
    await h.db.destroy()
  })

  it('rejects stale and restored revisions before appending', async () => {
    for (const [current, expectedCode] of [
      [retirement('logically_retired', 4), 'retirement_revision_mismatch'],
      [retirement('restored', 4), 'legacy_not_logically_retired'],
    ] as const) {
      const h = harness(current)
      await expect(
        h.store.recordUnverified({
          scope: scope(),
          expectedRevision: 3,
          requestId: 'request-1',
          actorId,
        })
      ).rejects.toMatchObject({ code: expectedCode, statusCode: 409 })
      expect(
        h.queries.some((query) =>
          query.sql.includes('INSERT INTO public.atomic_unit_au8_readiness')
        )
      ).toBe(false)
      await h.db.destroy()
    }
  })

  it('returns an exact retry without appending another snapshot', async () => {
    const h = harness(retirement(), true)
    const result = await h.store.recordUnverified({
      scope: scope(),
      expectedRevision: 3,
      requestId: 'request-1',
      actorId,
    })
    expect(result.exactRetry).toBe(true)
    expect(
      h.queries.some((query) => query.sql.includes('INSERT INTO public.atomic_unit_au8_readiness'))
    ).toBe(false)
    await h.db.destroy()
  })

  it('retains history while suppressing current eligibility after restore or revision change', async () => {
    for (const current of [retirement('restored', 4), retirement('logically_retired', 5)]) {
      const h = harness(current)
      const result = await h.store.read(scope(otherTenantId))
      expect(result.snapshots).toHaveLength(1)
      expect(result.currentReadinessId).toBeNull()
      const history = h.queries.find((query) => query.sql.includes('ORDER BY recorded_at'))
      expect(history?.parameters).toContain(otherTenantId)
      expect(h.get).toHaveBeenCalledWith(scope(otherTenantId), expect.anything())
      await h.db.destroy()
    }
  })
})
