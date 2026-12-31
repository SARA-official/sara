import { randomBytes, randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql as fencingMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_fencing_v1'
import { migrationSql as lifecycleMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_lifecycle_v1'
import { migrationSql as securityMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_security_v1'
import { migrationSql as storageMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_storage_v1'
import { migrationSql as writerFreezeFenceMigration } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_writer_freeze_fence_v2'
import { AuthenticatedJsonPayloadCipher } from '../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../security/VersionedKeyRing'
import { AtomicUnitCompatibilityProjectionService } from './AtomicUnitCompatibilityProjectionService'
import { KyselyAtomicUnitCurrentProjectionProvider } from './AtomicUnitCurrentProjectionStore'
import { AtomicUnitProjectionPayloadAdapter } from './AtomicUnitProjectionPayloadAdapter'
import type { AtomicUnitProjectionDatabase } from './AtomicUnitProjectionSelectionStore'
import { AtomicUnitProjectionRenderer } from './AtomicUnitProjectionRenderer'
import { KyselyAtomicUnitProjectionWriterControlReader } from './AtomicUnitProjectionWriterControl'
import {
  AtomicUnitProjectionService,
  type AtomicUnitProjectionPersistInput,
  type AtomicUnitProjectionPersistence,
  type AtomicUnitProjectionRequest,
  type AtomicUnitProjectionTransaction,
} from './AtomicUnitProjectionService'
import { KyselyAtomicUnitProjectionPersistence } from './AtomicUnitProjectionStore'
import {
  configureRuntimePool,
  projectionRehearsalIds,
  seedProjectionRehearsal,
  WORKSPACE_KEY,
} from './__tests__/AtomicUnitProjectionStore.integration.fixtures'

const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const runtimeDatabaseUrl = process.env.SARA_ATOMIC_UNITS_RUNTIME_DATABASE_URL ?? databaseUrl
const rehearsal = databaseUrl && runtimeDatabaseUrl ? describe.sequential : describe.skip
const ids = projectionRehearsalIds()
const legacyBaselineTenantId = randomUUID()
const legacyBaselineRecordId = randomUUID()
const PRIVATE_TITLE = 'private projection title fixture'
const PRIVATE_VALUE = 'private projection value fixture'
const PRIVATE_LIMITATION = 'private projection limitation fixture'
const PRIVATE_OMISSION = 'private projection omission fixture'
const PRIVATE_CONTINUATION = 'private://projection-continuation'
const PRIVATE_CONTRADICTION = 'private projection contradiction fixture'
const PRIVATE_STALENESS = 'private projection staleness fixture'
const { Pool } = pg
let adminPool: pg.Pool
let runtimeDbA: Kysely<AtomicUnitProjectionDatabase>
let runtimeDbB: Kysely<AtomicUnitProjectionDatabase>
let service: AtomicUnitProjectionService

function projectionKeyRing(): VersionedKeyRing {
  const key = 'atomic-unit-projection-store-test-key-material'
  return {
    domain: 'general',
    activeVersion: 'general-projection-v1',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'general-projection-v1') throw new Error('key unavailable')
      return key
    },
  }
}

function projectionPayloadAdapter(): AtomicUnitProjectionPayloadAdapter {
  return new AtomicUnitProjectionPayloadAdapter(
    new AuthenticatedJsonPayloadCipher({ keyRing: projectionKeyRing() })
  )
}

function projectionFixture() {
  const projection = new AtomicUnitCompatibilityProjectionService(
    'projection-content-row-codec-fixture-key'
  ).build(
    new AtomicUnitProjectionRenderer().render({
      tenant_scope_hash: 'd2'.repeat(32),
      record_type: 'initiative_context',
      object_family: 'initiative',
      primary_entity_id_hash: 'd1'.repeat(32),
      projection_contract_version: '1.0.0',
      selection_revision: 'd3'.repeat(32),
      language: 'en',
      label_registry_version: '1.0.0',
      renderer_version: '1.0.0',
      model: null,
      prompt_version: null,
      title: PRIVATE_TITLE,
      coverage: { status: 'partial', limitations: [PRIVATE_LIMITATION] },
      omissions: {
        count: 1,
        reasons: [PRIVATE_OMISSION],
        continuation_ref: PRIVATE_CONTINUATION,
      },
      selected_units: [
        {
          unit_id: ids.unitA,
          semantic_fingerprint: 'a1'.repeat(32),
          source_set_hash: 'a2'.repeat(32),
          evidence_set_hash: 'a3'.repeat(32),
          source_origin: 'current_typed_evidence',
          label_key: 'initiative.private',
          label_schema_version: '1',
          unit_type: 'fact',
          lifecycle_state: 'active',
          contradiction_group_id: null,
          value_json: { type: 'string', value: PRIVATE_VALUE },
          sensitivity: 'internal',
          stale_after: null,
        },
      ],
      legacy_fallback_record_id: null,
    })
  )
  return {
    ...projection,
    contradictions: [
      {
        contradiction_group_id: '55555555-5555-4555-8555-555555555555',
        unit_ids: [ids.unitA],
        sides: [PRIVATE_CONTRADICTION],
      },
    ],
    staleness: {
      ...projection.staleness,
      reason: PRIVATE_STALENESS,
    },
  }
}

function selectedUnit(
  sensitivity: 'public' | 'internal' | 'confidential' | 'sensitive' | 'restricted'
) {
  return {
    unit_id: ids.unitA,
    semantic_fingerprint: 'a1'.repeat(32),
    source_set_hash: 'a2'.repeat(32),
    evidence_set_hash: 'a3'.repeat(32),
    source_origin: 'current_typed_evidence' as const,
    label_key: 'initiative.private',
    label_schema_version: '1',
    unit_type: 'fact' as const,
    lifecycle_state: 'active' as const,
    contradiction_group_id: null,
    value_json: { type: 'string' as const, value: PRIVATE_VALUE },
    sensitivity,
    stale_after: null,
  }
}

function protectedPersistInput(
  sensitivity: 'sensitive' | 'restricted' = 'sensitive'
): AtomicUnitProjectionPersistInput {
  return {
    id: randomUUID(),
    persistenceIdentityHash: randomBytes(32).toString('hex'),
    request: request(),
    projection: projectionFixture(),
    selectedUnits: [selectedUnit(sensitivity)],
  }
}

class InjectedProjectionFailure extends Error {
  constructor() {
    super('Injected failure after projection lineage persistence.')
    this.name = 'InjectedProjectionFailure'
  }
}

class FailingProjectionPersistence implements AtomicUnitProjectionPersistence {
  constructor(private readonly delegate: AtomicUnitProjectionPersistence) {}

  transaction<T>(work: (transaction: AtomicUnitProjectionTransaction) => Promise<T>): Promise<T> {
    return this.delegate.transaction((transaction) =>
      work({
        lockProjection: (headKey) => transaction.lockProjection(headKey),
        lockWriterControl: (request) => transaction.lockWriterControl(request),
        lockCurrentSelection: (request) => transaction.lockCurrentSelection(request),
        findProjection: (request, identity) => transaction.findProjection(request, identity),
        insertProjection: (input) => transaction.insertProjection(input),
        insertProjectionUnits: async (input: AtomicUnitProjectionPersistInput) => {
          await transaction.insertProjectionUnits(input)
          throw new InjectedProjectionFailure()
        },
        lockProjectionHead: (headKey) => transaction.lockProjectionHead(headKey),
        commitProjectionHead: (input) => transaction.commitProjectionHead(input),
      })
    )
  }
}

function request(operationId = randomUUID()): AtomicUnitProjectionRequest {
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
    operationId,
  }
}

async function projectionCounts(): Promise<readonly number[]> {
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
  return row
    ? [Number(row.projections), Number(row.lineage), Number(row.transitions), Number(row.heads)]
    : []
}

async function insertLegacyRecord(
  pool: pg.Pool | pg.PoolClient,
  tenantId: string,
  objectFamily: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
  recordId = randomUUID()
): Promise<pg.QueryResult> {
  return pool.query(
    `INSERT INTO public.ai_knowledge_record (
       id, tenant_id, record_type, generation_mode, primary_entity_type,
       primary_entity_id, metadata_json
     ) VALUES ($1::uuid, $2::uuid, 'initiative_context', 'auto', $3, $4, $5::jsonb)`,
    [recordId, tenantId, objectFamily, entityId, JSON.stringify(metadata)]
  )
}

async function provisionWriterControl(
  pool: pg.Pool,
  tenantId: string,
  objectFamily: string,
  decisionId = randomUUID()
): Promise<void> {
  await pool.query(
    `INSERT INTO public.atomic_unit_projection_writer_control (
       tenant_id, object_family, capability_id, capability_version, stage,
       decision_id, decision_revision, reason
     ) VALUES ($1::uuid, $2, $3, '1.0.0', 'legacy_primary', $4::uuid, '1',
       'AU6_EXPLICIT_PROVISIONING')`,
    [tenantId, objectFamily, `atomic-units.compatibility.${objectFamily}`, decisionId]
  )
}

rehearsal('AU6 projection persistence on forced-RLS PostgreSQL', () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 4 })
    await adminPool.query(
      `DROP TRIGGER IF EXISTS atomic_unit_compatibility_record_fence_v2
         ON public.ai_knowledge_record;
       DROP FUNCTION IF EXISTS public.atomic_unit_compatibility_record_fence_v2()`
    )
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
      await adminPool.query(`INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2)`, [
        legacyBaselineTenantId,
        `AU6 legacy baseline ${legacyBaselineTenantId}`,
      ])
      await adminPool.query(
        `INSERT INTO public.ai_knowledge_record (
           id, tenant_id, record_type, generation_mode, primary_entity_type,
           primary_entity_id, metadata_json
         ) VALUES (
           $1::uuid, $2::uuid, 'legacy_baseline_context', 'auto',
           'legacy_baseline', $3, '{}'::jsonb
         )`,
        [legacyBaselineRecordId, legacyBaselineTenantId, legacyBaselineRecordId]
      )
      await adminPool.query(writerFreezeFenceMigration)
      await adminPool.query('COMMIT')
    } catch (error) {
      await adminPool.query('ROLLBACK')
      throw error
    }
    await seedProjectionRehearsal(adminPool, ids)

    const poolA = new Pool({ connectionString: runtimeDatabaseUrl, max: 2 })
    const poolB = new Pool({ connectionString: runtimeDatabaseUrl, max: 1 })
    await configureRuntimePool(poolA, ids.tenantA, 2)
    await configureRuntimePool(poolB, ids.tenantB, 1)
    runtimeDbA = new Kysely({ dialect: new PostgresDialect({ pool: poolA }) })
    runtimeDbB = new Kysely({ dialect: new PostgresDialect({ pool: poolB }) })
    service = new AtomicUnitProjectionService(
      new KyselyAtomicUnitProjectionPersistence(runtimeDbA),
      new AtomicUnitProjectionRenderer(),
      'au6-rehearsal-projection-hash-key'
    )
  }, 30_000)

  afterAll(async () => {
    await runtimeDbA?.destroy()
    await runtimeDbB?.destroy()
    if (adminPool) {
      await adminPool.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
        [ids.tenantA, ids.tenantB, legacyBaselineTenantId],
      ])
      expect(await projectionCounts()).toEqual([0, 0, 0, 0])
      await adminPool.end()
    }
  }, 30_000)

  it('forces RLS and hides tenant A from a tenant B runtime session', async () => {
    const relations = await adminPool.query<{
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE relname = ANY($1::text[])`,
      [
        [
          'object_projection',
          'object_projection_unit',
          'object_projection_transition',
          'object_projection_head',
          'atomic_unit_projection_writer_control',
        ],
      ]
    )
    const tenantBControls = await sql<{ tenant_id: string }>`
      SELECT tenant_id::text FROM public.atomic_unit_projection_writer_control
    `.execute(runtimeDbB)
    const fenceIdentity = await adminPool.query<{
      function_identity: string | null
      trigger_identity: string | null
    }>(`
      SELECT
        to_regprocedure('public.atomic_unit_compatibility_record_fence_v2()')::text
          AS function_identity,
        (
          SELECT trigger_record.tgname
          FROM pg_catalog.pg_trigger AS trigger_record
          WHERE trigger_record.tgrelid = 'public.ai_knowledge_record'::regclass
            AND trigger_record.tgname = 'atomic_unit_compatibility_record_fence_v2'
            AND NOT trigger_record.tgisinternal
        ) AS trigger_identity
    `)

    expect(relations.rows).toHaveLength(5)
    expect(relations.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true)
    expect(tenantBControls.rows).toEqual([{ tenant_id: ids.tenantB }])
    expect(fenceIdentity.rows).toEqual([
      {
        function_identity: 'atomic_unit_compatibility_record_fence_v2()',
        trigger_identity: 'atomic_unit_compatibility_record_fence_v2',
      },
    ])
  })

  it('backfills existing knowledge families as legacy-primary before enabling the fence', async () => {
    const control = await adminPool.query<{
      stage: string
      reason: string
      decision_revision: string
    }>(
      `SELECT stage, reason, decision_revision
       FROM public.atomic_unit_projection_writer_control
       WHERE tenant_id = $1::uuid AND object_family = 'legacy_baseline'`,
      [legacyBaselineTenantId]
    )

    expect(control.rows).toEqual([
      {
        stage: 'legacy_primary',
        reason: 'AU6_EXISTING_KNOWLEDGE_BASELINE',
        decision_revision: 'legacy-baseline-1',
      },
    ])
  })

  it('fails closed for an absent family row until explicit legacy provisioning', async () => {
    const objectFamily = `unprovisioned_${ids.tenantA.slice(0, 8)}`
    const entityId = randomUUID()

    await expect(
      insertLegacyRecord(adminPool, ids.tenantA, objectFamily, entityId)
    ).rejects.toMatchObject({ code: '55000' })

    const controls = new KyselyAtomicUnitProjectionWriterControlReader(runtimeDbA)
    await expect(controls.getControl(ids.tenantA, objectFamily)).rejects.toMatchObject({
      code: 'WRITER_CONTROL_UNPROVISIONED',
    })

    await provisionWriterControl(adminPool, ids.tenantA, objectFamily)
    await expect(
      insertLegacyRecord(adminPool, ids.tenantA, objectFamily, entityId)
    ).resolves.toMatchObject({ rowCount: 1 })
    await adminPool.query(
      `DELETE FROM public.ai_knowledge_record
       WHERE tenant_id = $1::uuid AND primary_entity_type = $2`,
      [ids.tenantA, objectFamily]
    )
  })

  it('rejects stale decision and selection revisions without database writes', async () => {
    await expect(
      service.materialize({
        ...request(),
        expectedDecisionRevision: '1',
      })
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_PROJECTION_STALE_DECISION' })
    await expect(
      service.materialize({
        ...request(),
        expectedSelectionRevision: 'ff'.repeat(32),
      })
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_PROJECTION_STALE_SELECTION' })

    expect(await projectionCounts()).toEqual([0, 0, 0, 0])
  })

  it('rolls back projection and lineage rows after a transaction failure', async () => {
    const failing = new AtomicUnitProjectionService(
      new FailingProjectionPersistence(new KyselyAtomicUnitProjectionPersistence(runtimeDbA)),
      new AtomicUnitProjectionRenderer(),
      'au6-rehearsal-projection-hash-key'
    )

    await expect(failing.materialize(request())).rejects.toBeInstanceOf(InjectedProjectionFailure)
    expect(await projectionCounts()).toEqual([0, 0, 0, 0])
  })

  it('serializes concurrent writers and deduplicates exact retries', async () => {
    const [first, second] = await Promise.all([
      service.materialize(request()),
      service.materialize(request()),
    ])
    const retry = await service.materialize(request())
    const current = await new KyselyAtomicUnitCurrentProjectionProvider(runtimeDbA).loadCurrent({
      tenantId: ids.tenantA,
      objectFamily: 'initiative',
      recordType: 'initiative_context',
      primaryEntityId: ids.entityA,
      capabilityId: 'atomic-units.compatibility.initiative',
      capabilityVersion: '1.0.0',
      expectedDecisionId: ids.decisionA,
      expectedDecisionRevision: '2',
    })

    expect(first.projectionId).toBe(second.projectionId)
    expect(retry.projectionId).toBe(first.projectionId)
    expect(await projectionCounts()).toEqual([1, 1, 1, 1])
    expect(current?.includedUnitIds).toEqual([ids.unitA])
    expect(current?.evidence).toEqual([])

    const borrowedCurrent = await runtimeDbA.transaction().execute(async trx => {
      await sql`SELECT set_config('app.knowledge_projection_id', ${ids.unitA}, true),
        set_config('app.atomic_unit_visibility_mode', 'point', true),
        set_config('app.knowledge_candidate_ids', ${`{${ids.unitA}}`}, true),
        set_config('app.knowledge_edge_scope', 'search', true)`.execute(trx)
      const readSettings = () => sql`SELECT current_setting('app.knowledge_projection_id', true) AS id,
        current_setting('app.atomic_unit_visibility_mode', true) AS mode,
        current_setting('app.knowledge_candidate_ids', true) AS ids,
        current_setting('app.knowledge_edge_scope', true) AS edges`.execute(trx)
      const before = await readSettings()
      const loaded = await new KyselyAtomicUnitCurrentProjectionProvider(trx).loadCurrent({
        tenantId: ids.tenantA,
        objectFamily: 'initiative',
        recordType: 'initiative_context',
        primaryEntityId: ids.entityA,
        capabilityId: 'atomic-units.compatibility.initiative',
        capabilityVersion: '1.0.0',
        expectedDecisionId: ids.decisionA,
        expectedDecisionRevision: '2',
      })
      expect(await readSettings()).toEqual(before)
      return loaded
    })
    expect(borrowedCurrent).toEqual(current)
  })

  it('fences current compatibility records against the family decision transactionally', async () => {
    await adminPool.query(
      `UPDATE public.atomic_unit_projection_writer_control
       SET stage = 'compatibility_primary', control_version = 3,
           reason = 'AU6_REHEARSAL_COMPATIBILITY'
       WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
      [ids.tenantA]
    )
    const projection = await adminPool.query<{
      id: string
      included_unit_ids: unknown
    }>(
      `SELECT projection_record.id::text,
              projection_record.content_json #> '{lineage,included_unit_ids}' AS included_unit_ids
       FROM public.object_projection_head AS head_record
       JOIN public.object_projection AS projection_record
         ON projection_record.id = head_record.current_projection_id
        AND projection_record.tenant_id = head_record.tenant_id
       WHERE head_record.tenant_id = $1::uuid AND head_record.exposure_state = 'current'`,
      [ids.tenantA]
    )
    const projectionRow = projection.rows[0]
    if (!projectionRow) throw new Error('Expected a current projection for compatibility fencing.')
    const metadata = {
      projection_origin: 'atomic_units',
      object_projection_id: projectionRow.id,
      included_unit_ids: projectionRow.included_unit_ids,
      writer_decision_id: ids.decisionA,
      writer_decision_revision: '2',
    }
    const insert = (recordId: string) =>
      adminPool.query(
        `INSERT INTO public.ai_knowledge_record (
         id, tenant_id, record_type, generation_mode, primary_entity_type,
         primary_entity_id, metadata_json
       ) VALUES ($1::uuid, $2::uuid, 'initiative_context', 'auto', 'initiative',
         $3, $4::jsonb)`,
        [recordId, ids.tenantA, ids.entityA, JSON.stringify(metadata)]
      )

    await expect(insert(randomUUID())).resolves.toBeDefined()
    await adminPool.query(
      `UPDATE public.atomic_unit_projection_writer_control
       SET stage = 'legacy_primary', decision_revision = '3', control_version = 4,
           reason = 'AU6_REHEARSAL_ROLLBACK'
       WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
      [ids.tenantA]
    )
    await expect(insert(randomUUID())).rejects.toMatchObject({ code: '40001' })
    const records = await adminPool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.ai_knowledge_record
       WHERE tenant_id = $1::uuid AND metadata_json->>'projection_origin' = 'atomic_units'`,
      [ids.tenantA]
    )
    expect(records.rows).toEqual([{ count: '1' }])
    await adminPool.query(`DELETE FROM public.ai_knowledge_record WHERE tenant_id = $1::uuid`, [
      ids.tenantA,
    ])
  })

  it('serializes legacy writes with family freeze and restores ownership in one step', async () => {
    const projectionBefore = await projectionCounts()
    await provisionWriterControl(adminPool, ids.tenantA, 'company')
    await adminPool.query(
      `UPDATE public.atomic_unit_projection_writer_control
       SET stage = 'shadow', decision_revision = '2', control_version = 5,
           reason = 'AU6_WRITER_RACE_SHADOW'
       WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
      [ids.tenantA]
    )

    const legacyClient = await adminPool.connect()
    const controlClient = await adminPool.connect()
    const legacyRecordId = randomUUID()
    const transitionPidResult = await controlClient.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid'
    )
    const transitionPid = transitionPidResult.rows[0]?.pid
    if (!transitionPid)
      throw new Error('Expected a PostgreSQL backend pid for the transition client.')
    try {
      await legacyClient.query('BEGIN')
      await insertLegacyRecord(
        legacyClient,
        ids.tenantA,
        'initiative',
        ids.entityA,
        {},
        legacyRecordId
      )

      const controlTransition = controlClient.query(
        `UPDATE public.atomic_unit_projection_writer_control
         SET stage = 'compatibility_primary', control_version = 6,
             reason = 'AU6_WRITER_RACE_COMPATIBILITY'
         WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
        [ids.tenantA]
      )

      let blockingPids: number[] = []
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const blocked = await adminPool.query<{ blockers: number[] }>(
          `SELECT pg_blocking_pids($1::int) AS blockers`,
          [transitionPid]
        )
        blockingPids = blocked.rows[0]?.blockers ?? []
        if (blockingPids.length > 0) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(blockingPids.length).toBeGreaterThan(0)

      await legacyClient.query('COMMIT')
      await expect(controlTransition).resolves.toMatchObject({ rowCount: 1 })
    } catch (error) {
      await legacyClient.query('ROLLBACK')
      throw error
    } finally {
      legacyClient.release()
      controlClient.release()
    }

    await adminPool.query(
      `UPDATE public.atomic_unit_projection_writer_control
       SET stage = 'writer_freeze', control_version = 7,
           reason = 'AU6_WRITER_RACE_FREEZE'
       WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
      [ids.tenantA]
    )

    const insertLegacy = (tenantId: string, objectFamily: string, entityId: string) =>
      insertLegacyRecord(adminPool, tenantId, objectFamily, entityId)

    await expect(insertLegacy(ids.tenantA, 'initiative', randomUUID())).rejects.toMatchObject({
      code: '42501',
    })
    await expect(insertLegacy(ids.tenantB, 'initiative', randomUUID())).resolves.toBeDefined()
    await expect(insertLegacy(ids.tenantA, 'company', randomUUID())).resolves.toBeDefined()

    await adminPool.query(
      `UPDATE public.ai_knowledge_record
       SET is_current = false, invalidated_at = NOW(), updated_at = NOW()
       WHERE id = $1::uuid`,
      [legacyRecordId]
    )
    const invalidated = await adminPool.query<{
      is_current: boolean
      invalidated_at: string | null
    }>(
      `SELECT is_current, invalidated_at::text
       FROM public.ai_knowledge_record WHERE id = $1::uuid`,
      [legacyRecordId]
    )
    expect(invalidated.rows).toHaveLength(1)
    expect(invalidated.rows[0]).toMatchObject({ is_current: false })
    expect(invalidated.rows[0]?.invalidated_at).not.toBeNull()
    const projection = await adminPool.query<{
      id: string
      included_unit_ids: unknown
    }>(
      `SELECT projection_record.id::text,
              projection_record.content_json #> '{lineage,included_unit_ids}' AS included_unit_ids
       FROM public.object_projection_head AS head_record
       JOIN public.object_projection AS projection_record
         ON projection_record.id = head_record.current_projection_id
        AND projection_record.tenant_id = head_record.tenant_id
       WHERE head_record.tenant_id = $1::uuid AND head_record.exposure_state = 'current'`,
      [ids.tenantA]
    )
    const projectionRow = projection.rows[0]
    if (!projectionRow) throw new Error('Expected current compatibility projection in race test.')
    const compatibilityRecordId = randomUUID()
    await expect(
      adminPool.query(
        `INSERT INTO public.ai_knowledge_record (
           id, tenant_id, record_type, generation_mode, primary_entity_type,
           primary_entity_id, metadata_json
         ) VALUES ($1::uuid, $2::uuid, 'initiative_context', 'auto', 'initiative',
           $3, $4::jsonb)`,
        [
          compatibilityRecordId,
          ids.tenantA,
          ids.entityA,
          JSON.stringify({
            projection_origin: 'atomic_units',
            object_projection_id: projectionRow.id,
            included_unit_ids: projectionRow.included_unit_ids,
            writer_decision_id: ids.decisionA,
            writer_decision_revision: '2',
          }),
        ]
      )
    ).resolves.toBeDefined()

    await adminPool.query(
      `UPDATE public.atomic_unit_projection_writer_control
       SET stage = 'legacy_primary', control_version = 8,
           reason = 'AU6_WRITER_RACE_RESTORE'
       WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
      [ids.tenantA]
    )
    await adminPool.query(
      `UPDATE public.ai_knowledge_record
       SET is_current = false, invalidated_at = NOW(), updated_at = NOW()
       WHERE id = $1::uuid`,
      [compatibilityRecordId]
    )
    await expect(insertLegacy(ids.tenantA, 'initiative', ids.entityA)).resolves.toBeDefined()

    await adminPool.query(
      `DELETE FROM public.ai_knowledge_record WHERE tenant_id = ANY($1::uuid[])`,
      [[ids.tenantA, ids.tenantB]]
    )
    expect(await projectionCounts()).toEqual(projectionBefore)
  }, 30_000)

  it('invalidates a dependent projection in the atomic-head transaction exactly once', async () => {
    const operationId = randomUUID()
    const tenantClient = await adminPool.connect()
    let retry: pg.QueryResult<{ count: number }>
    try {
      await tenantClient.query('BEGIN')
      await tenantClient.query(
        `SELECT set_config('app.tenant_id', $1, true),
                set_config('app.tenant_role', 'admin', true),
                set_config('app.is_platform_admin', 'false', true)`,
        [ids.tenantA]
      )
      await tenantClient.query(
        `INSERT INTO public.atomic_unit_transition (
           tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
           transition_type, reason_code, actor_type, affected_head_key,
           prior_head_unit_id, prior_head_assessment_id, prior_head_exposure_state,
           new_head_exposure_state, expected_head_version, resulting_head_version,
           transition_operation_id, effective_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 3, 'active', 'invalidated',
           'source_deleted', 'SOURCE_DELETED', 'deterministic_lifecycle', decode($4, 'hex'),
           $3::uuid, $5::uuid, 'active', 'hidden', 1, 2, $6::uuid, NOW()
         )`,
        [ids.tenantA, WORKSPACE_KEY, ids.unitA, ids.atomicHeadKeyA, ids.assessmentA, operationId]
      )
      await tenantClient.query(
        `UPDATE public.atomic_unit_head SET current_unit_id = NULL,
           current_assessment_id = NULL, exposure_state = 'hidden', head_version = 2,
           winning_operation_id = $1::uuid, updated_at = NOW()
         WHERE tenant_id = $2::uuid AND head_key_hash = decode($3, 'hex')`,
        [operationId, ids.tenantA, ids.atomicHeadKeyA]
      )
      retry = await tenantClient.query<{ count: number }>(
        `SELECT public.object_projection_invalidate_unit_v1(
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, $4::uuid, $5::uuid
         ) AS count`,
        [ids.tenantA, WORKSPACE_KEY, ids.unitA, ids.objectA, operationId]
      )
      await tenantClient.query('COMMIT')
    } catch (error) {
      await tenantClient.query('ROLLBACK')
      throw error
    } finally {
      tenantClient.release()
    }
    const head = await adminPool.query<{ exposure_state: string; head_version: string }>(
      `SELECT exposure_state, head_version::text FROM public.object_projection_head
       WHERE tenant_id = $1::uuid`,
      [ids.tenantA]
    )
    expect(retry.rows[0]?.count).toBe(0)
    expect(head.rows).toEqual([{ exposure_state: 'stale', head_version: '2' }])
    expect(await projectionCounts()).toEqual([1, 1, 2, 1])
  })

  it.each(['sensitive', 'restricted'] as const)(
    'encrypts, redacts, hydrates, and idempotently resolves %s projection content',
    async (sensitivity) => {
      const input = protectedPersistInput(sensitivity)
      const persistence = new KyselyAtomicUnitProjectionPersistence(
        runtimeDbA,
        projectionPayloadAdapter()
      )
      const [first, second] = await persistence.transaction(async (transaction) => {
        await transaction.insertProjection(input)
        return [
          await transaction.findProjection(input.request, input.persistenceIdentityHash),
          await transaction.findProjection(input.request, input.persistenceIdentityHash),
        ] as const
      })
      const row = await adminPool.query<{
        record_type: string
        content_schema: string
        content_json: unknown
        content_ciphertext: Buffer | null
        content_nonce: Buffer | null
        content_tag: Buffer | null
        content_key_version: string | null
        sensitivity: string
        schema_version: number
        coverage_json: unknown
        omissions_json: unknown
        contradictions_json: unknown
        staleness_json: unknown
        source_lineage_json: unknown
      }>(
        `SELECT record_type, content_schema, content_json, content_ciphertext,
                content_nonce, content_tag, content_key_version, sensitivity,
                schema_version, coverage_json, omissions_json, contradictions_json,
                staleness_json, source_lineage_json
         FROM public.object_projection
         WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [ids.tenantA, input.id]
      )
      const stored = row.rows[0]
      if (!stored) throw new Error('Expected protected projection row.')

      expect(first?.projection).toEqual(input.projection)
      expect(second?.projection).toEqual(input.projection)
      expect(first?.id).toBe(input.id)
      expect(second?.id).toBe(input.id)
      expect(stored).toMatchObject({
        record_type: input.projection.record_type,
        content_schema: input.projection.schema,
        content_json: null,
        content_key_version: 'general-projection-v1',
        sensitivity,
        schema_version: 1,
        coverage_json: { status: 'partial', limitation_count: 1 },
        omissions_json: { count: 1, reason_count: 1, has_continuation: true },
        contradictions_json: [
          {
            contradiction_group_id: '55555555-5555-4555-8555-555555555555',
            unit_ids: [ids.unitA],
            side_count: 1,
          },
        ],
        staleness_json: { state: 'current', has_stale_after: false },
      })
      expect(stored.content_ciphertext).toBeInstanceOf(Buffer)
      expect(stored.content_nonce).toHaveLength(12)
      expect(stored.content_tag).toHaveLength(16)
      expect(stored.source_lineage_json).toEqual([
        {
          unit_id: ids.unitA,
          source_set_hash: 'a2'.repeat(32),
          evidence_set_hash: 'a3'.repeat(32),
        },
      ])
      for (const protectedText of [
        PRIVATE_TITLE,
        PRIVATE_VALUE,
        PRIVATE_LIMITATION,
        PRIVATE_OMISSION,
        PRIVATE_CONTINUATION,
        PRIVATE_CONTRADICTION,
        PRIVATE_STALENESS,
      ]) {
        expect(JSON.stringify(stored)).not.toContain(protectedText)
      }
    }
  )

  it('fails closed for protected persistence reads and writes without the adapter', async () => {
    const input = protectedPersistInput()
    const withoutAdapter = new KyselyAtomicUnitProjectionPersistence(runtimeDbA)
    const withAdapter = new KyselyAtomicUnitProjectionPersistence(
      runtimeDbA,
      projectionPayloadAdapter()
    )
    await expect(
      withoutAdapter.transaction((transaction) => transaction.insertProjection(input))
    ).rejects.toMatchObject({ code: 'AU_PROJECTION_CONTENT_ADAPTER_REQUIRED' })

    await withAdapter.transaction((transaction) => transaction.insertProjection(input))
    await expect(
      withoutAdapter.transaction((transaction) =>
        transaction.findProjection(input.request, input.persistenceIdentityHash)
      )
    ).rejects.toMatchObject({ code: 'AU_PROJECTION_CONTENT_ADAPTER_REQUIRED' })
  })
})
