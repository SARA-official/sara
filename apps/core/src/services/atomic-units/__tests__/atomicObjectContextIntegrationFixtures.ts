import { randomBytes, randomUUID } from 'node:crypto'

import { sql, type Insertable, type Kysely } from 'kysely'

import type { Database, PreparedObjectRequirementTable } from '../../../config/database'
import { PreparedObjectMetadataService } from '../../prepared-metadata/PreparedObjectMetadataService'

/**
 * Shared seeding for the AU4.object-context (C4) integration suites.
 *
 * Teardown is explicit rather than a tenant cascade: every Atomic Unit table references
 * `object_ref(tenant_id, id)` with ON DELETE RESTRICT, so deleting the tenant row alone is not a
 * reliable order-independent teardown for these fixtures.
 */

export function hex(): string {
  return randomBytes(32).toString('hex')
}

export function bytes(): Buffer {
  return randomBytes(32)
}

export const emptyJsonObject = sql`'{}'::jsonb`
export const emptyJsonArray = sql`'[]'::jsonb`

/** jsonb columns need an explicit cast; a bare string parameter is sent as text and rejected. */
export function jsonText(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

export interface SeededObjectRef {
  readonly objectRefId: string
  readonly sourceHash: string
}

export async function seedObjectRef(
  db: Kysely<Database>,
  input: { tenantId: string; objectType?: string; revision?: number }
): Promise<SeededObjectRef> {
  const objectRef = await new PreparedObjectMetadataService(db).registerObjectRef({
    tenantId: input.tenantId,
    objectType: input.objectType ?? 'initiative',
    objectId: randomUUID(),
    sourceKind: 'provider_synced',
    sourceProvider: 'au4-object-context-fixture',
    sourcePayload: { revision: input.revision ?? 1 },
  })
  return { objectRefId: objectRef.id, sourceHash: objectRef.source_hash }
}

export function requirementRow(
  input: {
    tenantId: string
    objectRefId: string
    sourceHash: string
  },
  overrides: Partial<Insertable<PreparedObjectRequirementTable>> & { requirement_key: string }
): Insertable<PreparedObjectRequirementTable> {
  const now = new Date()
  return {
    id: randomUUID(),
    tenant_id: input.tenantId,
    object_ref_id: input.objectRefId,
    profile_key: 'base',
    lane_id: 'object.enrich',
    lane_variant: 'deterministic',
    lane_version: 'v1',
    registry_version: 'au4-integration-v1',
    registry_hash: hex(),
    source_hash: input.sourceHash,
    source_version: 1,
    processing_revision: null,
    admission_policy_revision: null,
    admission_policy_hash: null,
    dependency_fingerprint: hex(),
    policy_fingerprint: hex(),
    config_fingerprint: hex(),
    model_fingerprint: hex(),
    input_fingerprint: hex(),
    generation_number: 1,
    is_current: true,
    state: 'satisfied',
    freshness_status: 'current',
    dependency_status: 'ready',
    policy_status: 'allowed',
    retry_status: 'not_applicable',
    readiness_status: 'ready',
    priority_class: 'p3',
    cost_class: 'metadata',
    estimated_cost_units: '0',
    actual_cost_units: '0',
    provider_key: null,
    model_key: null,
    token_usage_json: emptyJsonObject as never,
    dependency_keys: [],
    reason: null,
    blocker_code: null,
    failure_code: null,
    failure_class: null,
    failure_retryable: null,
    state_details_json: emptyJsonObject as never,
    output_fingerprint: null,
    output_verified_at: null,
    fresh_until: null,
    evaluated_at: now,
    satisfied_at: now,
    invalidated_at: null,
    superseded_at: null,
    tombstoned_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

export async function insertAtomicUnit(
  db: Kysely<Database>,
  input: { tenantId: string; objectRefId: string; observedAt?: Date; validUntil?: Date; labelKey?: string; qualifiers?: Record<string, unknown> }
): Promise<string> {
  const unitId = randomUUID()
  await db
    .insertInto('atomic_unit')
    .values({
      id: unitId,
      tenant_id: input.tenantId,
      subject_object_ref_id: input.objectRefId,
      primary_scope_object_ref_id: input.objectRefId,
      unit_type: 'observation',
      label_key: input.labelKey ?? 'initiative.integration_probe',
      label_schema_version: 1,
      value_type: 'string',
      value_json: jsonText('object context integration probe') as never,
      qualifier_schema_version: 1,
      qualifiers_json: (input.qualifiers ? jsonText(input.qualifiers) : emptyJsonObject) as never,
      observed_at: input.observedAt ?? new Date(Date.now() - 60_000),
      valid_until: input.validUntil,
      semantic_fingerprint: bytes(),
      canonical_meaning_hash: bytes(),
      fingerprint_contract_version: 1,
      creation_origin_kind: 'candidate',
      creation_origin_ref: randomUUID(),
      creation_operation_id: randomUUID(),
      sensitivity: 'internal',
      retention_class: 'object_project',
    })
    .execute()
  return unitId
}

export async function insertAtomicUnitAssessment(
  db: Kysely<Database>,
  input: { tenantId: string; unitId: string }
): Promise<string> {
  const assessmentId = randomUUID()
  await db
    .insertInto('atomic_unit_assessment')
    .values({
      id: assessmentId,
      tenant_id: input.tenantId,
      unit_id: input.unitId,
      support_state: 'supported',
      confirmation_state: 'system_confirmed',
      resolved_authority_class: 'source_explicit',
      // calibrated_score must stay NULL for every kind except calibrated_probability.
      confidence_kind: 'deterministic',
      source_set_hash: bytes(),
      evidence_set_hash: bytes(),
      authority_policy_version: 'authority-v1',
      label_policy_version: 'label-v1',
      assessor_kind: 'deterministic_runtime',
      assessor_version: 'au4-integration-v1',
      assessment_operation_id: randomUUID(),
    })
    .execute()
  return assessmentId
}

export type SeededHeadExposureState = 'active' | 'contested' | 'inactive' | 'hidden'

/**
 * `atomic_unit_fence_head_v1` refuses any head write that is not backed by a matching immutable
 * transition, so a head can only be seeded the way the store writes it: the transition first, in
 * the same transaction, carrying the head key, the version fence and the exact pointer snapshot
 * the head row will hold. The previous_state values are the ones
 * `atomic_unit_transition_legal_state_check` permits for each target exposure.
 */
const HEAD_TRANSITION: Record<
  SeededHeadExposureState,
  { previousState: string | null; nextState: string; transitionType: string }
> = {
  active: { previousState: 'inactive', nextState: 'active', transitionType: 'head_activated' },
  contested: {
    previousState: 'inactive',
    nextState: 'contradicted',
    transitionType: 'head_contested',
  },
  inactive: { previousState: null, nextState: 'inactive', transitionType: 'head_initialized' },
  hidden: { previousState: 'inactive', nextState: 'invalidated', transitionType: 'head_hidden' },
}

export interface SeededHead {
  readonly unitId: string
  readonly assessmentId: string | null
  readonly contradictionGroupId: string | null
}

export async function insertFencedHead(
  db: Kysely<Database>,
  input: {
    tenantId: string
    objectRefId: string
    exposureState: SeededHeadExposureState
    cardinalityKey: string
    labelKey?: string
    validUntil?: Date
  }
): Promise<SeededHead> {
  const unitId = await insertAtomicUnit(db, {
    tenantId: input.tenantId,
    objectRefId: input.objectRefId,
    labelKey: input.labelKey,
    validUntil: input.validUntil,
  })
  const assessmentId =
    input.exposureState === 'active'
      ? await insertAtomicUnitAssessment(db, { tenantId: input.tenantId, unitId })
      : null
  const contradictionGroupId = input.exposureState === 'contested' ? randomUUID() : null
  const headKeyHash = bytes()
  const operationId = randomUUID()
  const shape = HEAD_TRANSITION[input.exposureState]

  const write = async (trx: Kysely<Database>) => {
    await trx
      .insertInto('atomic_unit_transition')
      .values({
        tenant_id: input.tenantId,
        unit_id: unitId,
        unit_sequence: 1,
        previous_state: shape.previousState as never,
        next_state: shape.nextState as never,
        transition_type: shape.transitionType,
        reason_code: 'AU4_OBJECT_CONTEXT_FIXTURE',
        actor_type: 'system',
        transition_operation_id: operationId,
        affected_head_key: headKeyHash,
        expected_head_version: 0,
        resulting_head_version: 1,
        new_head_unit_id: assessmentId ? unitId : null,
        new_head_assessment_id: assessmentId,
        new_head_contradiction_group_id: contradictionGroupId,
        new_head_exposure_state: input.exposureState,
        effective_at: new Date(),
      })
      .execute()
    await trx
      .insertInto('atomic_unit_head')
      .values({
        tenant_id: input.tenantId,
        subject_object_ref_id: input.objectRefId,
        primary_scope_object_ref_id: input.objectRefId,
        label_key: input.labelKey ?? 'initiative.integration_probe',
        label_semantic_major_version: 1,
        cardinality_key: input.cardinalityKey,
        head_key_hash: headKeyHash,
        current_unit_id: assessmentId ? unitId : null,
        current_assessment_id: assessmentId,
        contradiction_group_id: contradictionGroupId,
        exposure_state: input.exposureState,
        head_version: 1,
        winning_operation_id: operationId,
        owning_run_id: null,
        owning_terminal_sequence: null,
        owning_epoch: null,
      })
      .execute()
  }
  await (db.isTransaction ? write(db) : db.transaction().execute(write))

  return { unitId, assessmentId, contradictionGroupId }
}

export async function cleanupAtomicObjectContextFixture(
  db: Kysely<Database>,
  tenantId: string
): Promise<void> {
  await db
    .deleteFrom('prepared_object_relation_candidate')
    .where('tenant_id', '=', tenantId)
    .execute()
  await db.deleteFrom('prepared_retrieval_index_state').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_job').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_object_requirement').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit_head').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit_transition').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit_evidence').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit_derivation_source').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit_assessment').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit').where('tenant_id', '=', tenantId).execute()
  // Candidate children reference the candidate ON DELETE RESTRICT, so they go first.
  await db.deleteFrom('atomic_unit_candidate_evidence').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit_candidate_source').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('atomic_unit_candidate').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
}
