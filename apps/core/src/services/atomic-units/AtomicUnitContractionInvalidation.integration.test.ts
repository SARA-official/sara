import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { migrationSql } from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260712_atomic_units_shadow_foundation_v1'
import { AtomicUnitContractionInvalidationService } from './AtomicUnitContractionInvalidationService'
import { AtomicUnitLifecycleEvaluator } from './AtomicUnitLifecycleEvaluator'
import { AtomicUnitLifecycleService } from './AtomicUnitLifecycleService'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from './AtomicUnitSourceAdmissionCheckpointContract'
import { AtomicUnitStore, KyselyAtomicUnitPersistenceAdapter } from './AtomicUnitStore'
import { ensureSemanticPayloadEncryptionScope } from './__tests__/semanticPayloadEncryptionScope'

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error('Contraction invalidation rehearsal requires the managed isolated test database')
}

const tenantId = randomUUID()
const unitId = randomUUID()
const sourceObjectRefId = randomUUID()
const subjectObjectRefId = randomUUID()
const labelKey = 'initiative.proposed_target_date'
const policyHash = 'b'.repeat(64)
const policyRevision = `rules.sha256:${'a'.repeat(64)}`

function bytes(seed: string): Buffer {
  return Buffer.from(seed.repeat(64).slice(0, 64), 'hex')
}

describe('policy contraction drives durable Atomic Unit reassessment', () => {
  let pool: pg.Pool
  let db: Kysely<Database>
  let service: AtomicUnitContractionInvalidationService
  let checkpointId: string

  function forwardMigration(fileName: string): string {
    return readFileSync(
      resolve(process.cwd(), '../..', 'database/forward/migrations', fileName),
      'utf8'
    )
  }

  /**
   * Database-v0 chain segments are applied the way the canonical runner applies a forward
   * migration: one transaction, owned by `sara_migration_admin`, so every object this suite adds
   * carries the same ownership the production chain produced.
   */
  async function applyAsMigrationAdmin(migration: string): Promise<void> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(migration)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async function applyIfColumnAbsent(
    table: string,
    column: string,
    fileName: string
  ): Promise<void> {
    const present = await sql<{ present: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
      ) AS present
    `.execute(db)
    if (present.rows[0]?.present) return
    await applyAsMigrationAdmin(forwardMigration(fileName))
  }

  async function countRows(table: string, where: string): Promise<number> {
    const result = await sql<{ count: string }>`${sql.raw(
      `SELECT count(*)::text AS count FROM public.${table} WHERE ${where}`
    )}`.execute(db)
    return Number(result.rows[0]?.count ?? 0)
  }

  beforeAll(async () => {
    // Tenant context is pinned on the connection string so every pooled connection carries it.
    // `decodeUnit` resolves subject and scope through a SECURITY DEFINER resolver that compares
    // app_current_tenant_id() to the row's tenant, so a session without it cannot read the unit at
    // all. Production carries the same context from the pooled runtime client.
    pool = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      max: 2,
      options: `-c app.tenant_id=${tenantId}`,
    })
    db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })

    // A canonical baseline already carries the Atomic Units schema through the captured
    // application schema, so this fallback only covers a database built some other way. It matches
    // `AtomicUnitStore.integration.test.ts`: the provenance migration is not a forward-manifest
    // entry.
    const atomicUnitsPresent = await sql<{ present: boolean }>`
      SELECT to_regclass('public.atomic_unit') IS NOT NULL AS present
    `.execute(db)
    if (!atomicUnitsPresent.rows[0]?.present) {
      const client = await pool.connect()
      try {
        await client.query(migrationSql)
      } finally {
        client.release()
      }
    }
    // Chain order: the payload-encryption scope precedes the checkpoint extension. Without its
    // definer policies `atomic_unit_resolve_object_ref_v1` returns no rows on a baseline database
    // and `decodeUnit` cannot load the Unit's subject; the first test asserts that boundary.
    await ensureSemanticPayloadEncryptionScope(pool)
    await applyIfColumnAbsent(
      'semantic_source_admission_checkpoint',
      'workspace_key',
      '20260802010000_semantic_source_admission_checkpoint_v1.sql'
    )

    await sql`
      INSERT INTO public.tenant (id, name, status, settings)
      VALUES (${tenantId}::uuid, 'Contraction Tenant', 'active', '{}'::jsonb)
    `.execute(db)
    for (const [id, objectId] of [
      [sourceObjectRefId, randomUUID()],
      [subjectObjectRefId, randomUUID()],
    ] as const) {
      await sql`
        INSERT INTO public.object_ref (
          id, tenant_id, object_type, object_id, source_hash, source_version
        ) VALUES (
          ${id}::uuid, ${tenantId}::uuid,
          ${id === sourceObjectRefId ? 'chat_message' : 'initiative'},
          ${objectId}, ${'a'.repeat(64)}, 1
        )
      `.execute(db)
    }

    await sql`
      INSERT INTO public.atomic_unit (
        id, tenant_id, subject_object_ref_id, primary_scope_object_ref_id, unit_type,
        label_key, label_schema_version, value_type, value_json, qualifier_schema_version,
        qualifiers_json, observed_at, semantic_fingerprint, canonical_meaning_hash,
        fingerprint_contract_version, creation_origin_kind, creation_origin_ref,
        creation_operation_id, sensitivity, retention_class
      ) VALUES (
        ${unitId}::uuid, ${tenantId}::uuid, ${subjectObjectRefId}::uuid,
        ${subjectObjectRefId}::uuid, 'state', ${labelKey}, 1, 'date',
        ${JSON.stringify({ type: 'date', value: '2026-09-01' })}::jsonb, 1,
        ${JSON.stringify({ schema_id: 'proposal.v1', schema_version: 1, fields: {} })}::jsonb,
        NOW(), ${bytes('11')}, ${bytes('22')}, 1, 'deterministic',
        ${subjectObjectRefId}::uuid, ${randomUUID()}::uuid, 'internal', 'object_project'
      )
    `.execute(db)

    await sql`
      INSERT INTO public.atomic_unit_derivation_source (
        id, tenant_id, unit_id, source_object_ref_id, source_version, source_hash,
        canonical_address_hash, consumption_role, observed_at, sensitivity, origin_operation_id
      ) VALUES (
        ${randomUUID()}::uuid, ${tenantId}::uuid, ${unitId}::uuid, ${sourceObjectRefId}::uuid,
        '1', ${bytes('aa')}, ${bytes('33')}, 'derivation', NOW(), 'internal', ${randomUUID()}::uuid
      )
    `.execute(db)

    await sql`
      INSERT INTO public.atomic_unit_assessment (
        id, tenant_id, unit_id, support_state, confirmation_state, resolved_authority_class,
        confidence_kind, limitations_json, source_set_hash, evidence_set_hash,
        authority_policy_version, label_policy_version, assessor_kind, assessor_version,
        assessment_operation_id
      ) VALUES (
        ${randomUUID()}::uuid, ${tenantId}::uuid, ${unitId}::uuid, 'supported', 'user_confirmed',
        'user_explicit', 'deterministic', ${JSON.stringify({ items: [] })}::jsonb,
        ${bytes('44')}, ${bytes('55')}, 'seed@1', 'seed@1', 'deterministic_lifecycle', 'v1',
        ${randomUUID()}::uuid
      )
    `.execute(db)

    await sql`
      INSERT INTO public.atomic_unit_transition (
        id, tenant_id, unit_id, unit_sequence, previous_state, next_state, transition_type,
        reason_code, actor_type, transition_operation_id, effective_at
      ) VALUES (
        ${randomUUID()}::uuid, ${tenantId}::uuid, ${unitId}::uuid, 1, 'inactive', 'active',
        'activated', 'SEEDED', 'deterministic_lifecycle', ${randomUUID()}::uuid, NOW()
      )
    `.execute(db)

    const checkpoint = await sql<{ id: string }>`
      INSERT INTO public.semantic_source_admission_checkpoint (
        tenant_id, workspace_key, scope_kind, owner_user_id, source_family,
        source_account_id, external_container_id, admission_policy_revision,
        admission_policy_hash, scan_floor_at, last_successful_discovery_at, coverage_state,
        policy_change_kind, control_state, gap_count, gap_codes
      ) VALUES (
        ${tenantId}::uuid, ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}::uuid, 'tenant', NULL, 'chat',
        NULL, NULL, ${policyRevision}, ${policyHash}, NOW(), NOW(), 'partial', 'contraction',
        'active', 1, ARRAY['durable_au_invalidation_pending']::text[]
      )
      RETURNING id::text
    `.execute(db)
    checkpointId = checkpoint.rows[0]!.id

    const store = new AtomicUnitStore(
      new KyselyAtomicUnitPersistenceAdapter(db as never, {
        readSourcePolicy: async ({ db: handle, tenantId: tenant, source }) => {
          const row = await sql<{
            source_version: number
            source_hash: string
            deleted_at: Date | null
            no_ai_usage: boolean
          }>`
            SELECT source_version, source_hash, deleted_at, no_ai_usage
            FROM public.object_ref
            WHERE tenant_id = ${tenant}::uuid AND id = ${source.object.objectRefId}::uuid
          `.execute(handle as never)
          const found = row.rows[0]
          return found
            ? {
                exists: true,
                visible: found.deleted_at === null && !found.no_ai_usage,
                noAiUsage: found.no_ai_usage,
                deleted: found.deleted_at !== null,
                sourceVersion: String(found.source_version),
                sourceHash: found.source_hash.toLowerCase(),
                policyVersion: 1,
              }
            : undefined
        },
        readOriginFence: async () => undefined,
      })
    )
    const lifecycle = new AtomicUnitLifecycleService(
      store,
      new AtomicUnitLifecycleEvaluator({
        lineageAddressSetHash: async (_tenant, kind, entries) => ({
          value:
            `${kind === 'derivation' ? 'd' : 'e'}`.repeat(62).slice(0, 62) +
            String(entries.length).padStart(2, '0'),
        }),
      })
    )
    // The source is no longer admitted under the contracted rules; that is the whole premise.
    service = new AtomicUnitContractionInvalidationService(db, lifecycle, async () => false)
  })

  afterAll(async () => {
    if (db) await db.destroy()
  })

  // The precondition every later assertion depends on, asserted as its own fact: session tenant
  // context reaches the pooled connection, and the SECURITY DEFINER resolver can actually read
  // through forced RLS. Without the definer policy applied above, `resolved` is 0 while `ref_rows`
  // is still 1, and every reassessment below fails as "object reference is unavailable" instead.
  it('carries tenant context and resolves an object reference through forced RLS', async () => {
    const visibility = await sql<{
      guc: string | null
      current_tenant: string | null
      ref_rows: string
      resolved: string
    }>`
      SELECT
        current_setting('app.tenant_id', true) AS guc,
        public.app_current_tenant_id()::text AS current_tenant,
        (SELECT count(*)::text FROM public.object_ref
          WHERE id = ${subjectObjectRefId}::uuid AND deleted_at IS NULL AND no_ai_usage = FALSE
        ) AS ref_rows,
        (SELECT count(*)::text FROM public.atomic_unit_resolve_object_ref_v1(
          ${tenantId}::uuid, ${subjectObjectRefId}::uuid)) AS resolved
    `.execute(db)
    expect(visibility.rows[0]).toMatchObject({
      guc: tenantId,
      current_tenant: tenantId,
      ref_rows: '1',
      resolved: '1',
    })
  })

  it('reassesses durable knowledge, clears the gap, and publishes one outbox event', async () => {
    const result = await service.runPending({ tenantIds: [tenantId] })

    expect(result).toMatchObject({
      checkpointsExamined: 1,
      checkpointsCleared: 1,
      sourcesExamined: 1,
      sourcesInvalidated: 1,
    })
    expect(result.unitsChanged).toBe(1)

    // Append-only: the seeded assessment survives and a new one records the reassessment.
    expect(await countRows('atomic_unit_assessment', `unit_id = '${unitId}'`)).toBe(2)
    const assessed = await sql<{ support_state: string; confirmation_state: string }>`
      SELECT support_state, confirmation_state
      FROM public.atomic_unit_assessment
      WHERE unit_id = ${unitId}::uuid
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `.execute(db)
    expect(assessed.rows[0]?.support_state).toBe('not_supported')
    // Carried forward, not recomputed.
    expect(assessed.rows[0]?.confirmation_state).toBe('user_confirmed')

    // Reversible: an equal-state `reassessed` audit event, and the unit is still active.
    const transition = await sql<{
      previous_state: string
      next_state: string
      transition_type: string
      reason_code: string
    }>`
      SELECT previous_state, next_state, transition_type, reason_code
      FROM public.atomic_unit_transition
      WHERE unit_id = ${unitId}::uuid
      ORDER BY unit_sequence DESC
      LIMIT 1
    `.execute(db)
    expect(transition.rows[0]).toMatchObject({
      previous_state: 'active',
      next_state: 'active',
      transition_type: 'reassessed',
      reason_code: 'SOURCE_ADMISSION_CONTRACTED',
    })

    // The gap the policy owner parked is closed, and coverage may finally claim to be current.
    const checkpoint = await sql<{
      coverage_state: string
      gap_count: string
      gap_codes: string[]
    }>`
      SELECT coverage_state, gap_count::text, gap_codes
      FROM public.semantic_source_admission_checkpoint
      WHERE id = ${checkpointId}::uuid
    `.execute(db)
    expect(checkpoint.rows[0]).toMatchObject({ coverage_state: 'current', gap_count: '0' })
    expect(checkpoint.rows[0]?.gap_codes).toEqual([])

    // AU0 §10 step 2.
    const outbox = await sql<{ event_type: string; source_object_ref_ids: string[] }>`
      SELECT event_type, source_object_ref_ids::text[]
      FROM public.atomic_unit_outbox
      WHERE tenant_id = ${tenantId}::uuid
    `.execute(db)
    expect(outbox.rows).toHaveLength(1)
    expect(outbox.rows[0]?.event_type).toBe('source_invalidated')
    expect(outbox.rows[0]?.source_object_ref_ids).toEqual([sourceObjectRefId])
  })

  it('is an exact replay: a second run appends no history and clears nothing twice', async () => {
    const assessments = await countRows('atomic_unit_assessment', `unit_id = '${unitId}'`)
    const transitions = await countRows('atomic_unit_transition', `unit_id = '${unitId}'`)

    const result = await service.runPending({ tenantIds: [tenantId] })

    // The checkpoint is no longer parked, so there is nothing to examine at all.
    expect(result.checkpointsExamined).toBe(0)
    expect(result.checkpointsCleared).toBe(0)
    expect(await countRows('atomic_unit_assessment', `unit_id = '${unitId}'`)).toBe(assessments)
    expect(await countRows('atomic_unit_transition', `unit_id = '${unitId}'`)).toBe(transitions)
  })
})
