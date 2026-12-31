import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  migrationSql,
  objectRefCompositeIndexPreflightSql,
  rollbackSql,
} from '../migrations/20260712_atomic_units_shadow_foundation_v1'

const rehearsalDatabaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = rehearsalDatabaseUrl ? describe : describe.skip
const zeroWorkspace = '00000000-0000-0000-0000-000000000000'
const hash = (octet: string) => Buffer.from(octet.repeat(32), 'hex')

function planUsesIndex(plan: unknown, indexName: string): boolean {
  if (Array.isArray(plan)) return plan.some((entry) => planUsesIndex(entry, indexName))
  if (!plan || typeof plan !== 'object') return false
  const record = plan as Record<string, unknown>
  if (record['Index Name'] === indexName) return true
  return Object.values(record).some((value) => planUsesIndex(value, indexName))
}

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  objectA: randomUUID(),
  scopeA: randomUUID(),
  sourceA: randomUUID(),
  evidenceA: randomUUID(),
  objectB: randomUUID(),
  candidateA: randomUUID(),
  unitA: randomUUID(),
  assessmentA: randomUUID(),
  transitionA: randomUUID(),
  runtimeUser: randomUUID(),
}

let pool: pg.Pool
let client: pg.PoolClient
let candidateCreatedAt: Date

async function expectSqlError(
  savepoint: string,
  statement: string,
  parameters: unknown[],
  code: string
): Promise<void> {
  await client.query(`SAVEPOINT ${savepoint}`)
  let sqlError: unknown
  try {
    await client.query(statement, parameters)
  } catch (error) {
    sqlError = error
  }
  await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
  expect(sqlError).toMatchObject({ code })
}

async function setTenant(tenantId: string): Promise<void> {
  await client.query('SET LOCAL ROLE sara_app')
  await client.query(
    `SELECT
       set_config('app.tenant_id', $1, true),
       set_config('app.user_id', $2, true),
       set_config('app.tenant_role', 'admin', true),
       set_config('app.is_platform_admin', 'false', true)`,
    [tenantId, ids.runtimeUser]
  )
}

async function resetRole(): Promise<void> {
  await client.query('RESET ROLE')
  await client.query(
    `SELECT
       set_config('app.tenant_id', '', true),
       set_config('app.user_id', '', true),
       set_config('app.tenant_role', '', true),
       set_config('app.is_platform_admin', 'false', true)`
  )
}

async function insertCandidate(input: {
  id: string
  tenantId: string
  subjectId: string
  scopeId: string
  workspaceKey?: string
}): Promise<Date> {
  const timestamp = await client.query<{ created_at: Date }>(
    `SELECT transaction_timestamp() AS created_at`
  )
  const createdAt = timestamp.rows[0].created_at
  await client.query(
    `INSERT INTO public.atomic_unit_candidate (
       id, tenant_id, workspace_key, subject_object_ref_id,
       primary_scope_object_ref_id, unit_type, label_key,
       label_schema_version, value_type, value_json,
       qualifier_schema_version, qualifiers_json, extractor_kind,
       extractor_version, support_proposal, persistence_intent,
       proposal_reason_code, limitations_json, sensitivity,
       inherited_policy_json, trust_tier, semantic_fingerprint, canonical_meaning_hash,
       fingerprint_contract_version, producer_idempotency_key,
       source_set_hash, evidence_set_hash, expected_source_count,
       expected_evidence_count, created_at, expires_at
     ) VALUES (
       $1, $2, $3, $4, $5, 'fact', 'rehearsal.generic_fact',
       1, 'string', to_jsonb('value'::text), 1, '{}'::jsonb,
       'deterministic', 'v1', 'supported', 'object_scoped',
       'REHEARSAL', '{}'::jsonb, 'internal', '{}'::jsonb,
       'tenant_internal', $6, $7, 1, $8, $9, $10, 1, 1,
       $11, NOW() + INTERVAL '1 day'
     )`,
    [
      input.id,
      input.tenantId,
      input.workspaceKey || zeroWorkspace,
      input.subjectId,
      input.scopeId,
      hash('11'),
      hash('12'),
      hash('13'),
      hash('14'),
      hash('15'),
      createdAt,
    ]
  )
  await client.query(
    `INSERT INTO public.atomic_unit_candidate_source (
       tenant_id, candidate_id, candidate_created_at, source_object_ref_id,
       source_version, source_hash, source_role, observed_at,
       policy_snapshot_json, sensitivity, canonical_address_hash
     ) VALUES ($1, $2, $3, $4, 'v1', $5, 'origin', $3, '{}', 'internal', $6)`,
    [input.tenantId, input.id, createdAt, ids.sourceA, hash('16'), hash('17')]
  )
  await client.query(
    `INSERT INTO public.atomic_unit_candidate_evidence (
       tenant_id, candidate_id, candidate_created_at, evidence_object_ref_id,
       source_version, source_hash, locator_type, locator_json, evidence_role,
       visibility_scope, sensitivity, trust_tier, observed_at,
       policy_snapshot_json, canonical_address_hash
     ) VALUES (
       $1, $2, $3, $4, 'v1', $5, 'whole_object', '{}', 'supporting',
       'tenant', 'internal', 'tenant_internal', $3, '{}', $6
     )`,
    [input.tenantId, input.id, createdAt, ids.evidenceA, hash('18'), hash('19')]
  )
  await client.query(`SELECT public.atomic_unit_seal_candidate_v1($1, $2, $3, $4)`, [
    input.tenantId,
    input.workspaceKey || zeroWorkspace,
    input.id,
    createdAt,
  ])
  return createdAt
}

rehearsal('Atomic Units shadow foundation isolated database rehearsal', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: rehearsalDatabaseUrl, max: 1 })
    client = await pool.connect()
    const objectRefPreflight = await client.query<{ ready: boolean }>(`
      SELECT EXISTS (
        SELECT 1
        FROM pg_index AS index_record
        JOIN pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
        WHERE index_record.indrelid = 'public.object_ref'::regclass
          AND index_relation.relname = 'idx_object_ref_tenant_id_id_unique'
          AND index_record.indisunique
          AND index_record.indisvalid
          AND index_record.indisready
      ) AS ready
    `)
    if (!objectRefPreflight.rows[0].ready) {
      await client.query(objectRefCompositeIndexPreflightSql)
    }
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(
      `INSERT INTO public.tenant (id, name) VALUES
         ($1, $2), ($3, $4)`,
      [
        ids.tenantA,
        `Atomic rehearsal A ${ids.tenantA.slice(0, 8)}`,
        ids.tenantB,
        `Atomic rehearsal B ${ids.tenantB.slice(0, 8)}`,
      ]
    )
    await client.query(
      `INSERT INTO public.object_ref (
         id, tenant_id, object_type, object_id, source_hash
       ) VALUES
         ($1, $2, 'rehearsal_object', $3, $10),
         ($4, $2, 'rehearsal_scope', $5, $10),
         ($6, $7, 'rehearsal_object', $9, $10),
         ($8, $2, 'rehearsal_source', $11, $10),
         ($12, $2, 'rehearsal_evidence', $13, $10)`,
      [
        ids.objectA,
        ids.tenantA,
        randomUUID(),
        ids.scopeA,
        randomUUID(),
        ids.objectB,
        ids.tenantB,
        ids.sourceA,
        randomUUID(),
        'a'.repeat(64),
        randomUUID(),
        ids.evidenceA,
        randomUUID(),
      ]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_tenant_fingerprint_key (
         tenant_id, encrypted_key, wrap_nonce, wrap_tag, wrap_key_version
       ) VALUES ($1, $2, $3, $4, 'rehearsal-kek-v1')`,
      [ids.tenantA, Buffer.alloc(48, 1), Buffer.alloc(12, 2), Buffer.alloc(16, 3)]
    )
    await setTenant(ids.tenantA)
    candidateCreatedAt = await insertCandidate({
      id: ids.candidateA,
      tenantId: ids.tenantA,
      subjectId: ids.objectA,
      scopeId: ids.scopeA,
    })
    await resetRole()

    await client.query(
      `INSERT INTO public.atomic_unit (
         id, tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, observed_at,
         semantic_fingerprint, fingerprint_contract_version,
         canonical_meaning_hash,
         creation_origin_kind, creation_origin_ref, creation_operation_id,
         sensitivity, retention_class
       ) VALUES (
         $1, $2, $3, $4, 'fact', 'rehearsal.generic_fact', 1,
         'string', to_jsonb('value'::text), 1, '{}'::jsonb, NOW(),
         $5, 1, $6, 'deterministic', $7, $8, 'internal', 'object_project'
       )`,
      [
        ids.unitA,
        ids.tenantA,
        ids.objectA,
        ids.scopeA,
        hash('21'),
        hash('20'),
        randomUUID(),
        randomUUID(),
      ]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_assessment (
         id, tenant_id, unit_id, support_state, confirmation_state,
         resolved_authority_class, confidence_kind, limitations_json,
         source_set_hash, evidence_set_hash, authority_policy_version,
         label_policy_version, assessor_kind, assessor_version,
         assessment_operation_id
       ) VALUES (
         $1, $2, $3, 'supported', 'system_confirmed',
         'canonical_source', 'deterministic', '{}'::jsonb,
         $4, $5, 'authority-v1', 'label-v1', 'runtime', 'v1', $6
       )`,
      [ids.assessmentA, ids.tenantA, ids.unitA, hash('22'), hash('23'), randomUUID()]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_derivation_source (
         tenant_id, unit_id, source_object_ref_id, source_version, source_hash,
         consumption_role, observed_at, policy_snapshot_json, sensitivity, origin_operation_id
       ) VALUES ($1, $2, $3, 'v1', $4, 'origin', NOW(), '{}', 'internal', $5)`,
      [ids.tenantA, ids.unitA, ids.sourceA, hash('25'), randomUUID()]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_evidence (
         tenant_id, unit_id, evidence_object_ref_id, source_version, source_hash,
         locator_type, locator_json, evidence_role, visibility_scope, sensitivity,
         trust_tier, observed_at, policy_snapshot_json, canonical_address_hash,
         origin_operation_id
       ) VALUES (
         $1, $2, $3, 'v1', $4, 'whole_object', '{}', 'supporting', 'tenant',
         'internal', 'tenant_internal', NOW(), '{"policy_version":"v1"}', $5, $6
       )`,
      [ids.tenantA, ids.unitA, ids.evidenceA, hash('26'), hash('27'), randomUUID()]
    )
    const activationOperationId = randomUUID()
    await client.query(
      `INSERT INTO public.atomic_unit_transition (
         id, tenant_id, unit_id, unit_sequence, previous_state, next_state,
         transition_type, reason_code, actor_type, affected_head_key,
         new_head_unit_id, new_head_assessment_id, expected_head_version,
         resulting_head_version, transition_operation_id, effective_at
       ) VALUES (
         $1, $2, $3, 1, NULL, 'inactive', 'created', 'REHEARSAL',
         'system', NULL, NULL, NULL, NULL, NULL, $4, NOW()
       )`,
      [ids.transitionA, ids.tenantA, ids.unitA, randomUUID()]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_transition (
         tenant_id, unit_id, unit_sequence, previous_state, next_state,
         transition_type, reason_code, actor_type, affected_head_key,
         new_head_unit_id, new_head_assessment_id, expected_head_version,
         resulting_head_version, new_head_exposure_state,
         transition_operation_id, effective_at
       ) VALUES (
         $1, $2, 2, 'inactive', 'active', 'activated', 'REHEARSAL',
         'system', $3, $2, $4, 0, 1, 'active', $5, NOW()
       )`,
      [ids.tenantA, ids.unitA, hash('24'), ids.assessmentA, activationOperationId]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_head (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         label_key, label_semantic_major_version, cardinality_key,
         head_key_hash, current_unit_id, current_assessment_id,
         exposure_state, head_version, winning_operation_id
       ) VALUES (
         $1, $2, $3, 'rehearsal.generic_fact', 1, 'singleton',
         $4, $5, $6, 'active', 1, $7
       )`,
      [
        ids.tenantA,
        ids.objectA,
        ids.scopeA,
        hash('24'),
        ids.unitA,
        ids.assessmentA,
        activationOperationId,
      ]
    )
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      await client.query('RESET ROLE')
      client.release()
    }
    if (pool) await pool.end()
  }, 30_000)

  it('forces RLS and grants only the AU1 runtime surface', async () => {
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      public_access: boolean
      app_delete: boolean
    }>(`
      SELECT
        c.relname,
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege('public', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS public_access,
        has_table_privilege('sara_app', c.oid, 'DELETE') AS app_delete
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND c.relname IN (
          'atomic_unit_candidate', 'atomic_unit_candidate_source',
          'atomic_unit_candidate_evidence', 'atomic_unit',
          'atomic_unit_derivation_source', 'atomic_unit_evidence',
          'atomic_unit_assessment', 'atomic_unit_transition',
          'atomic_unit_head', 'atomic_unit_tenant_fingerprint_key',
          'atomic_unit_candidate_key_registry',
          'atomic_unit_materialization_operation', 'atomic_unit_outbox'
        )
      ORDER BY c.relname
    `)
    expect(tables.rows).toHaveLength(13)
    expect(
      tables.rows.every(
        (row) =>
          row.relrowsecurity && row.relforcerowsecurity && !row.public_access && !row.app_delete
      )
    ).toBe(true)

    expect(
      await client.query(
        `SELECT has_column_privilege(
           'sara_app', 'public.atomic_unit_candidate', 'value_json', 'UPDATE'
         ) AS allowed`
      )
    ).toMatchObject({ rows: [{ allowed: false }] })
  })

  it('provisions and rewraps fingerprint keys through tenant-fenced functions only', async () => {
    await setTenant(ids.tenantA)
    const existing = await client.query<{
      encrypted_key: Buffer
      wrap_nonce: Buffer
      wrap_tag: Buffer
      wrap_key_version: string
      fingerprint_key_version: number
    }>(
      `SELECT * FROM public.atomic_unit_put_fingerprint_key_if_absent_v1(
         $1, $2, $3, $4, 'ignored-kek', 1
       )`,
      [ids.tenantA, Buffer.alloc(48, 9), Buffer.alloc(12, 9), Buffer.alloc(16, 9)]
    )
    expect(existing.rows).toEqual([
      {
        encrypted_key: Buffer.alloc(48, 1),
        wrap_nonce: Buffer.alloc(12, 2),
        wrap_tag: Buffer.alloc(16, 3),
        wrap_key_version: 'rehearsal-kek-v1',
        fingerprint_key_version: 1,
      },
    ])

    const lostFence = await client.query<{ updated: boolean }>(
      `SELECT public.atomic_unit_compare_and_swap_fingerprint_key_v1(
         $1, $2, $3, $4, 'rehearsal-kek-v1', 1,
         $5, $6, $7, 'rehearsal-kek-v2'
       ) AS updated`,
      [
        ids.tenantA,
        Buffer.alloc(48, 8),
        Buffer.alloc(12, 2),
        Buffer.alloc(16, 3),
        Buffer.alloc(48, 4),
        Buffer.alloc(12, 5),
        Buffer.alloc(16, 6),
      ]
    )
    expect(lostFence.rows).toEqual([{ updated: false }])

    const rewrapped = await client.query<{ updated: boolean }>(
      `SELECT public.atomic_unit_compare_and_swap_fingerprint_key_v1(
         $1, $2, $3, $4, 'rehearsal-kek-v1', 1,
         $5, $6, $7, 'rehearsal-kek-v2'
       ) AS updated`,
      [
        ids.tenantA,
        Buffer.alloc(48, 1),
        Buffer.alloc(12, 2),
        Buffer.alloc(16, 3),
        Buffer.alloc(48, 4),
        Buffer.alloc(12, 5),
        Buffer.alloc(16, 6),
      ]
    )
    expect(rewrapped.rows).toEqual([{ updated: true }])
    const current = await client.query<{
      encrypted_key: Buffer
      wrap_nonce: Buffer
      wrap_tag: Buffer
      wrap_key_version: string
    }>(`SELECT * FROM public.atomic_unit_get_encrypted_fingerprint_key_v1($1)`, [ids.tenantA])
    expect(current.rows).toEqual([
      {
        encrypted_key: Buffer.alloc(48, 4),
        wrap_nonce: Buffer.alloc(12, 5),
        wrap_tag: Buffer.alloc(16, 6),
        wrap_key_version: 'rehearsal-kek-v2',
        fingerprint_key_version: 1,
      },
    ])
    await resetRole()

    await setTenant(ids.tenantB)
    await expectSqlError(
      'cross_tenant_fingerprint_key',
      `SELECT * FROM public.atomic_unit_get_encrypted_fingerprint_key_v1($1)`,
      [ids.tenantA],
      '42501'
    )
    await resetRole()
  })

  it('forces RLS and revokes runtime grants on dynamically created future partitions', async () => {
    await client.query(`SELECT public.atomic_unit_create_candidate_partition_v1('2026-09-01')`)
    const partitions = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      app_access: boolean
    }>(`
      SELECT
        c.relname,
        c.relrowsecurity,
        c.relforcerowsecurity,
        has_table_privilege('sara_app', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS app_access
      FROM pg_class AS c
      WHERE c.relname IN (
        'atomic_unit_candidate_2026_09',
        'atomic_unit_candidate_source_2026_09',
        'atomic_unit_candidate_evidence_2026_09'
      )
      ORDER BY c.relname
    `)
    expect(partitions.rows).toHaveLength(3)
    expect(
      partitions.rows.every(
        (row) => row.relrowsecurity && row.relforcerowsecurity && !row.app_access
      )
    ).toBe(true)
  })

  it('requires complete candidate children in the intake transaction and forbids late children', async () => {
    await setTenant(ids.tenantA)
    await expectSqlError(
      'future_candidate_seal',
      `INSERT INTO public.atomic_unit_candidate (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, extractor_kind, extractor_version,
         support_proposal, persistence_intent, proposal_reason_code, sensitivity,
         trust_tier, semantic_fingerprint, canonical_meaning_hash,
         fingerprint_contract_version, producer_idempotency_key, source_set_hash,
         evidence_set_hash, expected_source_count, expected_evidence_count,
         sealed_at, expires_at
       ) VALUES (
         $1, $2, $3, 'fact', 'rehearsal.future_seal', 1, 'string',
         to_jsonb('x'::text), 1, '{}', 'deterministic', 'v1', 'supported',
         'object_scoped', 'REHEARSAL', 'internal', 'tenant_internal',
         $4, $5, 1, $6, $7, $8, 1, 0, NOW() + INTERVAL '1 hour',
         NOW() + INTERVAL '1 day'
       )`,
      [
        ids.tenantA,
        ids.objectA,
        ids.scopeA,
        hash('51'),
        hash('52'),
        hash('53'),
        hash('54'),
        hash('55'),
      ],
      '23514'
    )

    await expectSqlError(
      'late_candidate_child',
      `INSERT INTO public.atomic_unit_candidate_source (
         tenant_id, candidate_id, candidate_created_at, source_object_ref_id,
         source_version, source_hash, source_role, observed_at,
         policy_snapshot_json, sensitivity, canonical_address_hash
       ) VALUES ($1, $2, $3, $4, 'late', $5, 'origin', NOW(), '{}', 'internal', $6)`,
      [ids.tenantA, ids.candidateA, candidateCreatedAt, ids.sourceA, hash('56'), hash('57')],
      '23514'
    )

    await client.query('SAVEPOINT partial_candidate')
    const partialId = randomUUID()
    const partialTimestamp = await client.query<{ created_at: Date }>(
      `SELECT transaction_timestamp() AS created_at`
    )
    const partialCreatedAt = partialTimestamp.rows[0].created_at
    await client.query(
      `INSERT INTO public.atomic_unit_candidate (
         id, tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, extractor_kind, extractor_version,
         support_proposal, persistence_intent, proposal_reason_code, sensitivity,
         trust_tier, semantic_fingerprint, canonical_meaning_hash,
         fingerprint_contract_version, producer_idempotency_key, source_set_hash,
         evidence_set_hash, expected_source_count, expected_evidence_count,
         created_at, expires_at
       ) VALUES (
         $1, $2, $3, $4, 'fact', 'rehearsal.partial', 1, 'string',
         to_jsonb('x'::text), 1, '{}', 'deterministic', 'v1', 'supported',
         'object_scoped', 'REHEARSAL', 'internal', 'tenant_internal',
         $5, $6, 1, $7, $8, $9, 2, 0, $10, NOW() + INTERVAL '1 day'
       )`,
      [
        partialId,
        ids.tenantA,
        ids.objectA,
        ids.scopeA,
        hash('58'),
        hash('59'),
        hash('5a'),
        hash('5b'),
        hash('5c'),
        partialCreatedAt,
      ]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_candidate_source (
         tenant_id, candidate_id, candidate_created_at, source_object_ref_id,
         source_version, source_hash, source_role, observed_at,
         policy_snapshot_json, sensitivity, canonical_address_hash
       ) VALUES ($1, $2, $3, $4, 'v1', $5, 'origin', $3, '{}', 'internal', $6)`,
      [ids.tenantA, partialId, partialCreatedAt, ids.sourceA, hash('5d'), hash('5e')]
    )
    await expect(
      client.query(`SELECT public.atomic_unit_seal_candidate_v1($1, $2, $3, $4)`, [
        ids.tenantA,
        zeroWorkspace,
        partialId,
        partialCreatedAt,
      ])
    ).rejects.toMatchObject({ code: '23514' })
    await client.query('ROLLBACK TO SAVEPOINT partial_candidate')
    await resetRole()
  })

  it('rejects plaintext sensitive candidate, unit, and locator payloads', async () => {
    await setTenant(ids.tenantA)
    await expectSqlError(
      'sensitive_candidate_plaintext',
      `INSERT INTO public.atomic_unit_candidate (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, extractor_kind, extractor_version,
         support_proposal, persistence_intent, proposal_reason_code, sensitivity,
         trust_tier, semantic_fingerprint, canonical_meaning_hash,
         fingerprint_contract_version, producer_idempotency_key, source_set_hash,
         evidence_set_hash, expected_source_count, expected_evidence_count, expires_at
       ) VALUES (
         $1, $2, $3, 'fact', 'rehearsal.sensitive', 1, 'string',
         to_jsonb('secret'::text), 1, '{}', 'deterministic', 'v1', 'supported',
         'object_scoped', 'REHEARSAL', 'sensitive', 'tenant_internal',
         $4, $5, 1, $6, $7, $8, 1, 0, NOW() + INTERVAL '1 day'
       )`,
      [
        ids.tenantA,
        ids.objectA,
        ids.scopeA,
        hash('61'),
        hash('62'),
        hash('63'),
        hash('64'),
        hash('65'),
      ],
      '23514'
    )
    await expectSqlError(
      'sensitive_unit_plaintext',
      `INSERT INTO public.atomic_unit (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, observed_at,
         semantic_fingerprint, canonical_meaning_hash, fingerprint_contract_version,
         creation_origin_kind, creation_origin_ref, creation_operation_id,
         sensitivity, retention_class
       ) VALUES (
         $1, $2, $3, 'fact', 'rehearsal.sensitive_unit', 1, 'string',
         to_jsonb('secret'::text), 1, '{}', NOW(), $4, $5, 1,
         'deterministic', $6, $7, 'restricted', 'object_project'
       )`,
      [ids.tenantA, ids.objectA, ids.scopeA, hash('68'), hash('69'), randomUUID(), randomUUID()],
      '23514'
    )
    await expectSqlError(
      'sensitive_locator_plaintext',
      `INSERT INTO public.atomic_unit_evidence (
         tenant_id, unit_id, evidence_object_ref_id, source_version, source_hash,
         locator_type, locator_json, evidence_role, visibility_scope, sensitivity,
         trust_tier, observed_at, policy_snapshot_json, canonical_address_hash,
         origin_operation_id
       ) VALUES (
         $1, $2, $3, 'v2', $4, 'whole_object', '{}', 'supporting', 'tenant',
         'restricted', 'tenant_internal', NOW(), '{}', $5, $6
       )`,
      [ids.tenantA, ids.unitA, ids.evidenceA, hash('66'), hash('67'), randomUUID()],
      '23514'
    )
    const policySnapshot = await client.query<{ policy_snapshot_json: Record<string, string> }>(
      `SELECT policy_snapshot_json
       FROM public.atomic_unit_evidence
       WHERE unit_id = $1 AND source_version = 'v1'`,
      [ids.unitA]
    )
    expect(policySnapshot.rows).toEqual([{ policy_snapshot_json: { policy_version: 'v1' } }])
    await expectSqlError(
      'oversized_evidence_policy_snapshot',
      `INSERT INTO public.atomic_unit_evidence (
         tenant_id, unit_id, evidence_object_ref_id, source_version, source_hash,
         locator_type, locator_json, evidence_role, visibility_scope, sensitivity,
         trust_tier, observed_at, policy_snapshot_json, canonical_address_hash,
         origin_operation_id
       ) VALUES (
         $1, $2, $3, 'v3', $4, 'whole_object', '{}', 'supporting', 'tenant',
         'internal', 'tenant_internal', NOW(),
         jsonb_build_object('padding', repeat('x', 33000)), $5, $6
       )`,
      [ids.tenantA, ids.unitA, ids.evidenceA, hash('6a'), hash('6b'), randomUUID()],
      '23514'
    )
    await resetRole()
  })

  it('enforces RLS plus cross-tenant and non-sentinel workspace denial', async () => {
    await setTenant(ids.tenantA)
    const visible = await client.query<{ id: string }>(
      `SELECT id::text FROM public.atomic_unit_candidate WHERE id = $1`,
      [ids.candidateA]
    )
    expect(visible.rows).toEqual([{ id: ids.candidateA }])

    await expectSqlError(
      'cross_tenant_candidate',
      `INSERT INTO public.atomic_unit_candidate (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, extractor_kind, extractor_version,
         support_proposal, persistence_intent, proposal_reason_code, sensitivity,
         trust_tier, semantic_fingerprint, canonical_meaning_hash,
         fingerprint_contract_version, producer_idempotency_key,
         source_set_hash, evidence_set_hash, expected_source_count,
         expected_evidence_count, expires_at
       ) VALUES (
         $1, $2, $2, 'fact', 'rehearsal.generic_fact', 1, 'string',
         to_jsonb('x'::text), 1, '{}'::jsonb, 'deterministic', 'v1',
         'supported', 'object_scoped', 'REHEARSAL', 'internal', 'tenant_internal',
         $3, $4, 1, $5, $6, $7, 1, 0, NOW() + INTERVAL '1 day'
       )`,
      [ids.tenantB, ids.objectB, hash('31'), hash('32'), hash('33'), hash('34'), hash('35')],
      '42501'
    )

    await expectSqlError(
      'cross_tenant_object_reference',
      `INSERT INTO public.atomic_unit_candidate (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, extractor_kind, extractor_version,
         support_proposal, persistence_intent, proposal_reason_code, sensitivity,
         trust_tier, semantic_fingerprint, canonical_meaning_hash,
         fingerprint_contract_version, producer_idempotency_key,
         source_set_hash, evidence_set_hash, expected_source_count,
         expected_evidence_count, expires_at
       ) VALUES (
         $1, $2, $3, 'fact', 'rehearsal.generic_fact', 1, 'string',
         to_jsonb('x'::text), 1, '{}'::jsonb, 'deterministic', 'v1',
         'supported', 'object_scoped', 'REHEARSAL', 'internal', 'tenant_internal',
         $4, $5, 1, $6, $7, $8, 1, 0, NOW() + INTERVAL '1 day'
       )`,
      [
        ids.tenantA,
        ids.objectB,
        ids.scopeA,
        hash('41'),
        hash('42'),
        hash('43'),
        hash('44'),
        hash('45'),
      ],
      '42501'
    )
    await expectSqlError(
      'cross_workspace_candidate',
      `INSERT INTO public.atomic_unit_candidate (
         tenant_id, workspace_key, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, extractor_kind, extractor_version,
         support_proposal, persistence_intent, proposal_reason_code, sensitivity,
         trust_tier, semantic_fingerprint, canonical_meaning_hash,
         fingerprint_contract_version, producer_idempotency_key,
         source_set_hash, evidence_set_hash, expected_source_count,
         expected_evidence_count, expires_at
       ) VALUES (
         $1, $2, $3, $4, 'fact', 'rehearsal.generic_fact', 1, 'string',
         to_jsonb('x'::text), 1, '{}'::jsonb, 'deterministic', 'v1',
         'supported', 'object_scoped', 'REHEARSAL', 'internal', 'tenant_internal',
         $5, $6, 1, $7, $8, $9, 1, 0, NOW() + INTERVAL '1 day'
       )`,
      [
        ids.tenantA,
        randomUUID(),
        ids.objectA,
        ids.scopeA,
        hash('35'),
        hash('36'),
        hash('37'),
        hash('38'),
        hash('39'),
      ],
      '23514'
    )

    await expectSqlError(
      'cross_tenant_subject_reference',
      `INSERT INTO public.atomic_unit (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         unit_type, label_key, label_schema_version, value_type, value_json,
         qualifier_schema_version, qualifiers_json, observed_at,
         semantic_fingerprint, canonical_meaning_hash, fingerprint_contract_version,
         creation_origin_kind, creation_origin_ref, creation_operation_id,
         sensitivity, retention_class
       ) VALUES (
         $1, $2, $3, 'fact', 'rehearsal.generic_fact', 1, 'string',
         to_jsonb('x'::text), 1, '{}'::jsonb, NOW(), $4, $5, 1,
         'deterministic', $6, $7, 'internal', 'object_project'
       )`,
      [ids.tenantA, ids.objectB, ids.scopeA, hash('39'), hash('40'), randomUUID(), randomUUID()],
      '42501'
    )
    await resetRole()
  })

  it('fails closed without transaction-local tenant context', async () => {
    await client.query('SET LOCAL ROLE sara_app')
    await client.query(
      `SELECT
         set_config('app.tenant_id', '', true),
         set_config('app.user_id', '', true),
         set_config('app.tenant_role', '', true),
         set_config('app.is_platform_admin', 'false', true)`
    )
    const hidden = await client.query(`SELECT id FROM public.atomic_unit_candidate`)
    expect(hidden.rowCount).toBe(0)
    await expectSqlError(
      'missing_tenant_outbox',
      `INSERT INTO public.atomic_unit_outbox (
         tenant_id, operation_id, event_type, event_hash
       ) VALUES ($1, $2, 'candidate_decided', $3)`,
      [ids.tenantA, randomUUID(), hash('71')],
      '42501'
    )
    await resetRole()
  })

  it('hides candidates, units, heads, and children when a source is blocked or deleted', async () => {
    await setTenant(ids.tenantA)
    const visible = await client.query<{
      candidates: string
      candidate_sources: string
      units: string
      derivations: string
      heads: string
    }>(
      `SELECT
         (SELECT count(*)::text FROM public.atomic_unit_candidate WHERE id = $1) AS candidates,
         (SELECT count(*)::text FROM public.atomic_unit_candidate_source
           WHERE candidate_id = $1) AS candidate_sources,
         (SELECT count(*)::text FROM public.atomic_unit WHERE id = $2) AS units,
         (SELECT count(*)::text FROM public.atomic_unit_derivation_source
           WHERE unit_id = $2) AS derivations,
         (SELECT count(*)::text FROM public.atomic_unit_head
           WHERE current_unit_id = $2) AS heads`,
      [ids.candidateA, ids.unitA]
    )
    expect(visible.rows).toEqual([
      { candidates: '1', candidate_sources: '1', units: '1', derivations: '1', heads: '1' },
    ])
    await resetRole()

    await client.query(`UPDATE public.object_ref SET no_ai_usage = TRUE WHERE id = $1`, [
      ids.sourceA,
    ])
    await setTenant(ids.tenantA)
    const blocked = await client.query<{
      candidates: string
      candidate_sources: string
      units: string
      derivations: string
      heads: string
    }>(
      `SELECT
         (SELECT count(*)::text FROM public.atomic_unit_candidate WHERE id = $1) AS candidates,
         (SELECT count(*)::text FROM public.atomic_unit_candidate_source
           WHERE candidate_id = $1) AS candidate_sources,
         (SELECT count(*)::text FROM public.atomic_unit WHERE id = $2) AS units,
         (SELECT count(*)::text FROM public.atomic_unit_derivation_source
           WHERE unit_id = $2) AS derivations,
         (SELECT count(*)::text FROM public.atomic_unit_head
           WHERE current_unit_id = $2) AS heads`,
      [ids.candidateA, ids.unitA]
    )
    expect(blocked.rows).toEqual([
      { candidates: '0', candidate_sources: '0', units: '0', derivations: '0', heads: '0' },
    ])
    await resetRole()
    await client.query(`UPDATE public.object_ref SET no_ai_usage = FALSE WHERE id = $1`, [
      ids.sourceA,
    ])

    await client.query(`UPDATE public.object_ref SET no_ai_usage = TRUE WHERE id = $1`, [
      ids.evidenceA,
    ])
    await setTenant(ids.tenantA)
    const evidenceBlocked = await client.query<{ candidates: string; units: string }>(
      `SELECT
         (SELECT count(*)::text FROM public.atomic_unit_candidate WHERE id = $1) AS candidates,
         (SELECT count(*)::text FROM public.atomic_unit WHERE id = $2) AS units`,
      [ids.candidateA, ids.unitA]
    )
    expect(evidenceBlocked.rows).toEqual([{ candidates: '0', units: '0' }])
    await resetRole()
    await client.query(`UPDATE public.object_ref SET no_ai_usage = FALSE WHERE id = $1`, [
      ids.evidenceA,
    ])

    await client.query(`UPDATE public.object_ref SET deleted_at = NOW() WHERE id = $1`, [
      ids.evidenceA,
    ])
    await setTenant(ids.tenantA)
    const deleted = await client.query<{ candidates: string; units: string }>(
      `SELECT
         (SELECT count(*)::text FROM public.atomic_unit_candidate WHERE id = $1) AS candidates,
         (SELECT count(*)::text FROM public.atomic_unit WHERE id = $2) AS units`,
      [ids.candidateA, ids.unitA]
    )
    expect(deleted.rows).toEqual([{ candidates: '0', units: '0' }])
    await resetRole()
    await client.query(`UPDATE public.object_ref SET deleted_at = NULL WHERE id = $1`, [
      ids.evidenceA,
    ])
  })

  it('prevents payload/history mutation and rejects stale candidate and head fences', async () => {
    await setTenant(ids.tenantA)
    await expectSqlError(
      'candidate_payload_update',
      `UPDATE public.atomic_unit_candidate SET value_json = to_jsonb('changed'::text)
       WHERE id = $1`,
      [ids.candidateA],
      '42501'
    )
    await expectSqlError(
      'unit_payload_update',
      `UPDATE public.atomic_unit SET value_json = to_jsonb('changed'::text) WHERE id = $1`,
      [ids.unitA],
      '42501'
    )
    await expectSqlError(
      'transition_delete',
      `DELETE FROM public.atomic_unit_transition WHERE id = $1`,
      [ids.transitionA],
      '42501'
    )
    await expectSqlError(
      'candidate_stale_fence',
      `UPDATE public.atomic_unit_candidate
       SET status = 'accepted', status_version = 2, decided_at = NOW(),
           decision_reason = 'REHEARSAL', decision_operation_id = $2
       WHERE id = $1`,
      [ids.candidateA, randomUUID()],
      '40001'
    )
    await expectSqlError(
      'head_stale_fence',
      `UPDATE public.atomic_unit_head
       SET head_version = 3, winning_operation_id = $2, updated_at = NOW()
       WHERE tenant_id = $1 AND head_key_hash = $3`,
      [ids.tenantA, randomUUID(), hash('24')],
      '40001'
    )
    await resetRole()
  })

  it('rejects transition head-version forks and mismatched prior snapshots', async () => {
    await setTenant(ids.tenantA)
    await expectSqlError(
      'transition_head_version_fork',
      `INSERT INTO public.atomic_unit_transition (
         tenant_id, unit_id, unit_sequence, previous_state, next_state,
         transition_type, reason_code, actor_type, affected_head_key,
         new_head_unit_id, new_head_assessment_id, expected_head_version,
         resulting_head_version, new_head_exposure_state,
         transition_operation_id, effective_at
       ) VALUES (
         $1, $2, 3, 'active', 'active', 'head_reaffirmed', 'REHEARSAL',
         'system', $3, $2, $4, 0, 1, 'active', $5, NOW()
       )`,
      [ids.tenantA, ids.unitA, hash('24'), ids.assessmentA, randomUUID()],
      '23505'
    )

    const mismatchedOperation = randomUUID()
    await client.query(
      `INSERT INTO public.atomic_unit_transition (
         tenant_id, unit_id, unit_sequence, previous_state, next_state,
         transition_type, reason_code, actor_type, affected_head_key,
         prior_head_exposure_state, new_head_unit_id, new_head_assessment_id,
         expected_head_version, resulting_head_version, new_head_exposure_state,
         transition_operation_id, effective_at
       ) VALUES (
         $1, $2, 3, 'active', 'active', 'head_reaffirmed', 'REHEARSAL',
         'system', $3, 'active', $2, $4, 1, 2, 'active', $5, NOW()
       )`,
      [ids.tenantA, ids.unitA, hash('24'), ids.assessmentA, mismatchedOperation]
    )
    await expectSqlError(
      'head_prior_snapshot_mismatch',
      `UPDATE public.atomic_unit_head
       SET head_version = 2, winning_operation_id = $2, updated_at = NOW()
       WHERE tenant_id = $1 AND head_key_hash = $3`,
      [ids.tenantA, mismatchedOperation, hash('24')],
      '23514'
    )
    await resetRole()
  })

  it('persists one durable materialization identity and one bounded outbox event', async () => {
    await setTenant(ids.tenantA)
    const operationId = randomUUID()
    await client.query(
      `INSERT INTO public.atomic_unit_materialization_operation (
         tenant_id, candidate_id, candidate_created_at,
         reconciliation_policy_version, target_head_key, outcome, reason_code,
         unit_id, assessment_id, operation_id, outcome_hash
       ) VALUES (
         $1, $2, $3, 'policy-v1', $4, 'activated', 'ACTIVATED', $5, $6, $7, $8
       )`,
      [
        ids.tenantA,
        ids.candidateA,
        candidateCreatedAt,
        hash('24'),
        ids.unitA,
        ids.assessmentA,
        operationId,
        hash('72'),
      ]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_outbox (
         tenant_id, operation_id, event_type, changed_head_keys,
         source_object_ref_ids, event_hash
       ) VALUES ($1, $2, 'heads_changed', ARRAY[$3]::bytea[], ARRAY[$4]::uuid[], $5)`,
      [ids.tenantA, operationId, hash('24'), ids.sourceA, hash('73')]
    )
    const persistedReason = await client.query<{ reason_code: string }>(
      `SELECT reason_code
       FROM public.atomic_unit_materialization_operation
       WHERE operation_id = $1`,
      [operationId]
    )
    expect(persistedReason.rows).toEqual([{ reason_code: 'ACTIVATED' }])
    await expectSqlError(
      'empty_materialization_reason',
      `INSERT INTO public.atomic_unit_materialization_operation (
         tenant_id, candidate_id, candidate_created_at,
         reconciliation_policy_version, target_head_key, outcome, reason_code,
         operation_id, outcome_hash
       ) VALUES ($1, $2, $3, 'policy-v1', $4, 'needs_review', '', $5, $6)`,
      [ids.tenantA, ids.candidateA, candidateCreatedAt, hash('75'), randomUUID(), hash('76')],
      '23514'
    )
    await expectSqlError(
      'duplicate_materialization_identity',
      `INSERT INTO public.atomic_unit_materialization_operation (
         tenant_id, candidate_id, candidate_created_at,
         reconciliation_policy_version, target_head_key, outcome, reason_code,
         operation_id, outcome_hash
       ) VALUES ($1, $2, $3, 'policy-v1', $4, 'no_head', 'NO_HEAD', $5, $6)`,
      [ids.tenantA, ids.candidateA, candidateCreatedAt, hash('24'), randomUUID(), hash('74')],
      '23505'
    )
    await resetRole()
  })

  it('hides the key table and returns only same-tenant encrypted material', async () => {
    await setTenant(ids.tenantA)
    await expectSqlError(
      'direct_key_read',
      'SELECT encrypted_key FROM public.atomic_unit_tenant_fingerprint_key',
      [],
      '42501'
    )
    const encrypted = await client.query<{
      encrypted_size: number
      nonce_size: number
      tag_size: number
    }>(
      `SELECT
         octet_length(encrypted_key)::int AS encrypted_size,
         octet_length(wrap_nonce)::int AS nonce_size,
         octet_length(wrap_tag)::int AS tag_size
       FROM public.atomic_unit_get_encrypted_fingerprint_key_v1($1)`,
      [ids.tenantA]
    )
    expect(encrypted.rows).toEqual([{ encrypted_size: 48, nonce_size: 12, tag_size: 16 }])
    await expectSqlError(
      'cross_tenant_key_read',
      'SELECT * FROM public.atomic_unit_get_encrypted_fingerprint_key_v1($1)',
      [ids.tenantB],
      '42501'
    )
    await resetRole()
  })

  it('uses the bounded current-context and source-fanout indexes under sara_app RLS', async () => {
    await client.query(
      `INSERT INTO public.atomic_unit_derivation_source (
         tenant_id, unit_id, source_object_ref_id, source_version, source_hash,
         consumption_role, observed_at, policy_snapshot_json, sensitivity, origin_operation_id
       )
       SELECT $1, $2, $3, 'plan-' || series.value, $4, 'context', NOW(), '{}',
              'internal', gen_random_uuid()
       FROM generate_series(1, 2000) AS series(value)`,
      [ids.tenantA, ids.unitA, ids.sourceA, hash('81')]
    )
    await client.query(
      `CREATE TEMP TABLE atomic_unit_plan_head_fixture (
         ordinal INTEGER PRIMARY KEY,
         head_key BYTEA NOT NULL,
         operation_id UUID NOT NULL
       ) ON COMMIT DROP`
    )
    await client.query(
      `INSERT INTO atomic_unit_plan_head_fixture (ordinal, head_key, operation_id)
       SELECT value, digest('atomic-unit-plan-head-' || value, 'sha256'), gen_random_uuid()
       FROM generate_series(1, 500) AS series(value)`
    )
    await client.query(
      `INSERT INTO public.atomic_unit_transition (
         tenant_id, unit_id, unit_sequence, previous_state, next_state,
         transition_type, reason_code, actor_type, affected_head_key,
         expected_head_version, resulting_head_version, new_head_exposure_state,
         transition_operation_id, effective_at
       )
       SELECT $1, $2, 1000 + fixture.ordinal, 'inactive', 'inactive',
              'head_reaffirmed', 'PLAN_REHEARSAL', 'system', fixture.head_key,
              0, 1, 'inactive', fixture.operation_id, NOW()
       FROM atomic_unit_plan_head_fixture AS fixture`,
      [ids.tenantA, ids.unitA]
    )
    await client.query(
      `INSERT INTO public.atomic_unit_head (
         tenant_id, subject_object_ref_id, primary_scope_object_ref_id,
         label_key, label_semantic_major_version, cardinality_key,
         head_key_hash, exposure_state, head_version, winning_operation_id
       )
       SELECT $1, $2, $3, 'rehearsal.plan.' || fixture.ordinal, 1,
              'singleton-' || fixture.ordinal, fixture.head_key, 'inactive', 1,
              fixture.operation_id
       FROM atomic_unit_plan_head_fixture AS fixture`,
      [ids.tenantA, ids.objectA, ids.scopeA]
    )
    await client.query('ANALYZE public.atomic_unit_head')
    await client.query('ANALYZE public.atomic_unit_derivation_source')

    await setTenant(ids.tenantA)
    const headPlan = await client.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (FORMAT JSON, COSTS OFF)
       SELECT current_unit_id, current_assessment_id
       FROM public.atomic_unit_head
       WHERE tenant_id = $1
         AND workspace_key = $2
         AND subject_object_ref_id = $3
         AND primary_scope_object_ref_id = $4
         AND exposure_state = 'active'
       ORDER BY label_key, cardinality_key
       LIMIT 100`,
      [ids.tenantA, zeroWorkspace, ids.objectA, ids.scopeA]
    )
    expect(
      planUsesIndex(headPlan.rows[0]['QUERY PLAN'], 'idx_atomic_unit_head_subject_scope_current')
    ).toBe(true)

    const fanoutPlan = await client.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (FORMAT JSON, COSTS OFF)
       SELECT unit_id
       FROM public.atomic_unit_derivation_source
       WHERE tenant_id = $1
         AND workspace_key = $2
         AND source_object_ref_id = $3
         AND source_version = 'plan-1999'
       ORDER BY unit_id
       LIMIT 1000`,
      [ids.tenantA, zeroWorkspace, ids.objectA]
    )
    expect(
      planUsesIndex(fanoutPlan.rows[0]['QUERY PLAN'], 'idx_atomic_unit_derivation_source_to_unit')
    ).toBe(true)
    await resetRole()
  })

  it('rehearses additive rollback without deleting immutable rows', async () => {
    const before = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.atomic_unit`
    )
    await client.query(rollbackSql)
    await client.query('SET LOCAL ROLE sara_app')
    await expectSqlError(
      'rollback_denies_reads',
      `SELECT id FROM public.atomic_unit WHERE tenant_id = $1`,
      [ids.tenantA],
      '42501'
    )
    await resetRole()
    const after = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.atomic_unit`
    )
    expect(after.rows).toEqual(before.rows)
  })
})
