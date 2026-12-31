import { randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  migrationSql as fencingMigration,
  rollbackSql as fencingRollback,
} from './20260714_atomic_unit_projection_fencing_v1'
import {
  migrationSql as lifecycleMigration,
  rollbackSql as lifecycleRollback,
} from './20260714_atomic_unit_projection_lifecycle_v1'
import {
  migrationSql as securityMigration,
  rollbackSql as securityRollback,
} from './20260714_atomic_unit_projection_security_v1'
import {
  migrationSql as storageMigration,
  rollbackSql as storageRollback,
} from './20260714_atomic_unit_projection_storage_v1'
import {
  migrationSql as writerFreezeFenceMigration,
  rollbackSql as writerFreezeFenceRollback,
} from './20260714_atomic_unit_projection_writer_freeze_fence_v2'
import type { AtomicUnitProjectionDatabase } from '../services/atomic-units/AtomicUnitProjectionSelectionStore'
import { AtomicUnitProjectionRenderer } from '../services/atomic-units/AtomicUnitProjectionRenderer'
import {
  AtomicUnitProjectionService,
  type AtomicUnitProjectionRequest,
} from '../services/atomic-units/AtomicUnitProjectionService'
import { KyselyAtomicUnitProjectionPersistence } from '../services/atomic-units/AtomicUnitProjectionStore'
import {
  configureRuntimePool,
  projectionRehearsalIds,
  seedProjectionRehearsal,
  WORKSPACE_KEY,
} from '../services/atomic-units/__tests__/AtomicUnitProjectionStore.integration.fixtures'

const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const runtimeDatabaseUrl = process.env.SARA_ATOMIC_UNITS_RUNTIME_DATABASE_URL ?? databaseUrl
const rehearsal = databaseUrl && runtimeDatabaseUrl ? describe.sequential : describe.skip
const ids = projectionRehearsalIds()
const { Pool } = pg

let adminPool: pg.Pool
let runtimePool: pg.Pool
let runtimeDb: Kysely<AtomicUnitProjectionDatabase>

function request(): AtomicUnitProjectionRequest {
  return {
    tenantId: ids.tenantA,
    workspaceKey: WORKSPACE_KEY,
    objectRefId: ids.objectA,
    objectFamily: 'initiative',
    recordType: 'initiative_context',
    primaryEntityIdHash: 'd1'.repeat(32),
    tenantScopeHash: 'd2'.repeat(32),
    projectionType: 'knowledge_compatibility',
    projectionContractVersion: '1.0.0',
    language: 'en',
    labelRegistryVersion: '1.0.0',
    rendererVersion: '1.0.0',
    model: null,
    promptVersion: null,
    title: 'Initiative context',
    coverage: { status: 'complete', limitations: [] },
    omissions: { count: 0, reasons: [], continuationRef: null },
    legacyFallbackRecordId: null,
    capabilityId: 'atomic-units.compatibility.initiative',
    capabilityVersion: '1.0.0',
    expectedDecisionId: ids.decisionA,
    expectedDecisionRevision: '2',
    expectedSelectionRevision: null,
    mode: 'shadow',
    operationId: randomUUID(),
  }
}

async function historyCounts(): Promise<readonly string[]> {
  const result = await adminPool.query<{
    projections: string
    lineage: string
    transitions: string
    heads: string
  }>(
    `SELECT
    (SELECT count(*) FROM public.object_projection WHERE tenant_id = $1)::text AS projections,
    (SELECT count(*) FROM public.object_projection_unit WHERE tenant_id = $1)::text AS lineage,
    (SELECT count(*) FROM public.object_projection_transition WHERE tenant_id = $1)::text AS transitions,
    (SELECT count(*) FROM public.object_projection_head WHERE tenant_id = $1)::text AS heads`,
    [ids.tenantA]
  )
  const row = result.rows[0]
  return row ? [row.projections, row.lineage, row.transitions, row.heads] : []
}

rehearsal('AU6 additive projection rollback preservation', () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 1 })
    const installed = await adminPool.query<{ present: boolean }>(
      `SELECT to_regclass('public.object_projection') IS NOT NULL AS present`
    )
    if (!installed.rows[0]?.present) {
      await adminPool.query('BEGIN')
      try {
        for (const migration of [
          storageMigration,
          fencingMigration,
          securityMigration,
          lifecycleMigration,
        ]) {
          await adminPool.query(migration)
        }
        await adminPool.query('COMMIT')
      } catch (error) {
        await adminPool.query('ROLLBACK')
        throw error
      }
    }
    await adminPool.query(writerFreezeFenceMigration)

    await seedProjectionRehearsal(adminPool, ids)
    runtimePool = new Pool({ connectionString: runtimeDatabaseUrl, max: 1 })
    await configureRuntimePool(runtimePool, ids.tenantA, 1)
    runtimeDb = new Kysely({ dialect: new PostgresDialect({ pool: runtimePool }) })
    await new AtomicUnitProjectionService(
      new KyselyAtomicUnitProjectionPersistence(runtimeDb),
      new AtomicUnitProjectionRenderer(),
      'au6-rollback-rehearsal-hash-key-v1'
    ).materialize(request())
  }, 30_000)

  afterAll(async () => {
    await runtimeDb?.destroy()
    if (adminPool) {
      await adminPool.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
        [ids.tenantA, ids.tenantB],
      ])
      await adminPool.end()
    }
  }, 30_000)

  it('logically disables AU6 while preserving history and lifecycle fences', async () => {
    const before = await historyCounts()
    expect(before).toEqual(['1', '1', '1', '1'])

    for (const rollback of [
      writerFreezeFenceRollback,
      lifecycleRollback,
      securityRollback,
      fencingRollback,
      storageRollback,
    ]) {
      await adminPool.query(rollback)
    }

    expect(await historyCounts()).toEqual(before)
    const control = await adminPool.query<{ stage: string }>(
      `SELECT stage FROM public.atomic_unit_projection_writer_control
       WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
      [ids.tenantA]
    )
    expect(control.rows).toEqual([{ stage: 'legacy_primary' }])

    const triggers = await adminPool.query<{ name: string; enabled: string }>(
      `
      SELECT tgname AS name, tgenabled AS enabled
      FROM pg_catalog.pg_trigger
      WHERE tgname = ANY($1::text[])
      ORDER BY tgname
    `,
      [
        [
          'atomic_unit_projection_lifecycle_v1',
          'atomic_unit_projection_writer_control_fence_v1',
          'object_projection_head_fence_v1',
          'object_projection_immutable_v1',
          'object_projection_transition_immutable_v1',
          'object_projection_unit_immutable_v1',
        ],
      ]
    )
    expect(triggers.rows).toHaveLength(6)
    expect(triggers.rows.every((trigger) => trigger.enabled !== 'D')).toBe(true)

    await expect(
      adminPool.query(
        `UPDATE public.object_projection SET selection_revision = 'mutated'
       WHERE tenant_id = $1::uuid`,
        [ids.tenantA]
      )
    ).rejects.toMatchObject({ code: '42501' })
    await expect(
      runtimePool.query(`SELECT id FROM public.object_projection WHERE tenant_id = $1::uuid`, [
        ids.tenantA,
      ])
    ).rejects.toMatchObject({ code: '42501' })
  })
})
