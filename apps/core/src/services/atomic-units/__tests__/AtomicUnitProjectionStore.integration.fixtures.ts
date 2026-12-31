import { randomUUID } from 'node:crypto'

import type pg from 'pg'

export const WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'

export interface ProjectionRehearsalIds {
  readonly tenantA: string
  readonly tenantB: string
  readonly objectA: string
  readonly objectB: string
  readonly entityA: string
  readonly entityB: string
  readonly unitA: string
  readonly assessmentA: string
  readonly atomicHeadKeyA: string
  readonly atomicHeadOperationA: string
  readonly decisionA: string
}

export function projectionRehearsalIds(): ProjectionRehearsalIds {
  return {
    tenantA: randomUUID(),
    tenantB: randomUUID(),
    objectA: randomUUID(),
    objectB: randomUUID(),
    entityA: randomUUID(),
    entityB: randomUUID(),
    unitA: randomUUID(),
    assessmentA: randomUUID(),
    atomicHeadKeyA: 'a1'.repeat(32),
    atomicHeadOperationA: randomUUID(),
    decisionA: randomUUID(),
  }
}

export async function configureRuntimePool(
  pool: pg.Pool,
  tenantId: string,
  connectionCount: number
): Promise<void> {
  const clients: pg.PoolClient[] = []
  try {
    for (let index = 0; index < connectionCount; index += 1) {
      clients.push(await pool.connect())
    }
    await Promise.all(
      clients.map(async (client) => {
        await client.query('SET ROLE sara_app')
        await client.query(
          `SELECT set_config('app.tenant_id', $1, false),
                set_config('app.tenant_role', 'admin', false),
                set_config('app.is_platform_admin', 'false', false)`,
          [tenantId]
        )
      })
    )
  } finally {
    clients.forEach((client) => client.release())
  }
}

export async function seedProjectionRehearsal(
  pool: pg.Pool,
  ids: ProjectionRehearsalIds
): Promise<void> {
  await pool.query(
    `INSERT INTO public.tenant (id, name) VALUES
       ($1::uuid, $2), ($3::uuid, $4)`,
    [ids.tenantA, `AU6 A ${ids.tenantA}`, ids.tenantB, `AU6 B ${ids.tenantB}`]
  )
  await pool.query(
    `INSERT INTO public.object_ref (
       id, tenant_id, object_type, object_id, source_kind, source_hash,
       source_version, visibility_scope, no_ai_usage
     ) VALUES
       ($1::uuid, $2::uuid, 'initiative', $3::uuid, 'system_created', $4, 1, 'tenant', false),
       ($5::uuid, $6::uuid, 'initiative', $7::uuid, 'system_created', $8, 1, 'tenant', false)`,
    [
      ids.objectA,
      ids.tenantA,
      ids.entityA,
      'a'.repeat(64),
      ids.objectB,
      ids.tenantB,
      ids.entityB,
      'b'.repeat(64),
    ]
  )
  await pool.query(
    `INSERT INTO public.atomic_unit (
       id, tenant_id, workspace_key, subject_object_ref_id,
       primary_scope_object_ref_id, unit_type, label_key, label_schema_version,
       value_type, value_json, qualifier_schema_version, qualifiers_json,
       observed_at, semantic_fingerprint, canonical_meaning_hash,
       fingerprint_contract_version, creation_origin_kind, creation_origin_ref,
       creation_operation_id, sensitivity, retention_class
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, $4::uuid, 'decision',
       'initiative.decision', 1, 'string', $5::jsonb, 1, '{}'::jsonb,
       NOW(), decode($6, 'hex'), decode($7, 'hex'), 1, 'canonical_source',
       $8::uuid, $9::uuid, 'internal', 'object_project'
     )`,
    [
      ids.unitA,
      ids.tenantA,
      WORKSPACE_KEY,
      ids.objectA,
      JSON.stringify({ type: 'string', value: 'Persist only the selected Atomic Unit.' }),
      'c1'.repeat(32),
      'c2'.repeat(32),
      randomUUID(),
      randomUUID(),
    ]
  )
  await pool.query(
    `INSERT INTO public.atomic_unit_assessment (
       id, tenant_id, workspace_key, unit_id, support_state, confirmation_state,
       resolved_authority_class, confidence_kind, limitations_json,
       source_set_hash, evidence_set_hash, authority_policy_version,
       label_policy_version, assessor_kind, assessor_version,
       assessment_operation_id
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'supported', 'system_confirmed',
       'canonical_source', 'deterministic', '{}'::jsonb, decode($5, 'hex'),
       decode($6, 'hex'), 'authority-v1', 'label-v1', 'rehearsal', '1', $7::uuid
     )`,
    [
      ids.assessmentA,
      ids.tenantA,
      WORKSPACE_KEY,
      ids.unitA,
      'c3'.repeat(32),
      'c4'.repeat(32),
      randomUUID(),
    ]
  )
  await seedAtomicHead(pool, ids)
  await seedWriterControls(pool, ids)
}

async function seedAtomicHead(pool: pg.Pool, ids: ProjectionRehearsalIds): Promise<void> {
  await pool.query(
    `INSERT INTO public.atomic_unit_transition (
       tenant_id, workspace_key, unit_id, unit_sequence, previous_state,
       next_state, transition_type, reason_code, actor_type,
       transition_operation_id, effective_at, affected_head_key,
       new_head_unit_id, new_head_assessment_id, new_head_exposure_state,
       expected_head_version, resulting_head_version
     ) VALUES
       ($1::uuid, $2::uuid, $3::uuid, 1, NULL, 'inactive', 'created',
        'REHEARSAL', 'deterministic_materializer', $4::uuid, NOW(),
        NULL, NULL, NULL, NULL, NULL, NULL),
       ($1::uuid, $2::uuid, $3::uuid, 2, 'inactive', 'active', 'activated',
        'REHEARSAL', 'deterministic_materializer', $5::uuid, NOW(),
        decode($6, 'hex'), $3::uuid, $7::uuid, 'active', 0, 1)`,
    [
      ids.tenantA,
      WORKSPACE_KEY,
      ids.unitA,
      randomUUID(),
      ids.atomicHeadOperationA,
      ids.atomicHeadKeyA,
      ids.assessmentA,
    ]
  )
  await pool.query(
    `INSERT INTO public.atomic_unit_head (
       tenant_id, workspace_key, subject_object_ref_id, primary_scope_object_ref_id,
       label_key, label_semantic_major_version, cardinality_key, head_key_hash,
       current_unit_id, current_assessment_id, exposure_state, head_version,
       winning_operation_id
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $3::uuid, 'initiative.decision', 1,
       'singleton', decode($4, 'hex'), $5::uuid, $6::uuid, 'active', 1, $7::uuid
     )`,
    [
      ids.tenantA,
      WORKSPACE_KEY,
      ids.objectA,
      ids.atomicHeadKeyA,
      ids.unitA,
      ids.assessmentA,
      ids.atomicHeadOperationA,
    ]
  )
}

async function seedWriterControls(pool: pg.Pool, ids: ProjectionRehearsalIds): Promise<void> {
  for (const [tenantId, decisionId] of [
    [ids.tenantA, ids.decisionA],
    [ids.tenantB, randomUUID()],
  ] as const) {
    await pool.query(
      `INSERT INTO public.atomic_unit_projection_writer_control (
         tenant_id, object_family, capability_id, capability_version, stage,
         decision_id, decision_revision, reason
       ) VALUES ($1::uuid, 'initiative', 'atomic-units.compatibility.initiative',
         '1.0.0', 'legacy_primary', $2::uuid, '1', 'AU6_REHEARSAL')`,
      [tenantId, decisionId]
    )
    await pool.query(
      `UPDATE public.atomic_unit_projection_writer_control
       SET stage = 'shadow', decision_revision = '2', control_version = 2,
           reason = 'AU6_REHEARSAL_SHADOW'
       WHERE tenant_id = $1::uuid AND object_family = 'initiative'`,
      [tenantId]
    )
  }
}
