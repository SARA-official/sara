import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import type { AtomicUnitProjectionRequest } from '../../services/atomic-units/AtomicUnitProjectionService'
import type { AtomicUnitProjectionDatabase } from '../../services/atomic-units/AtomicUnitProjectionSelectionStore'

export function readProjectionSelectionPage(
  db: Kysely<AtomicUnitProjectionDatabase>,
  request: AtomicUnitProjectionRequest,
  after?: string | null
) {
  const rows = sql<
    { unit_id: string } & Record<
      | 'semantic_fingerprint'
      | 'source_set_hash'
      | 'evidence_set_hash'
      | 'source_origin'
      | 'label_key'
      | 'label_schema_version'
      | 'unit_type'
      | 'lifecycle_state'
      | 'contradiction_group_id'
      | 'value_json'
      | 'sensitivity'
      | 'stale_after',
      unknown
    >
  >`(
    WITH selected_unit AS (
      SELECT head_record.current_unit_id AS unit_id,
             head_record.current_assessment_id AS assessment_id,
             'active'::text AS lifecycle_state,
             NULL::uuid AS contradiction_group_id
      ${readKnowledge('head').from} AS head_record
      WHERE head_record.tenant_id = ${request.tenantId}::uuid
        AND head_record.workspace_key = ${request.workspaceKey}::uuid
        AND (head_record.subject_object_ref_id = ${request.objectRefId}::uuid
          OR head_record.primary_scope_object_ref_id = ${request.objectRefId}::uuid)
        AND head_record.exposure_state = 'active'
      UNION ALL
      SELECT latest_transition.unit_id, latest_assessment.id,
             'contradicted'::text, head_record.contradiction_group_id
      ${readKnowledge('head').from} AS head_record
      JOIN LATERAL (
        SELECT DISTINCT ON (transition_record.unit_id)
          transition_record.unit_id, transition_record.next_state
        ${readKnowledge('transition').from} AS transition_record
        WHERE transition_record.tenant_id = head_record.tenant_id
          AND transition_record.workspace_key = head_record.workspace_key
          AND transition_record.contradiction_group_id = head_record.contradiction_group_id
        ORDER BY transition_record.unit_id, transition_record.unit_sequence DESC
      ) AS latest_transition ON latest_transition.next_state = 'contradicted'
      JOIN LATERAL (
        SELECT assessment_record.id
        ${readKnowledge('assessment').from} AS assessment_record
        WHERE assessment_record.tenant_id = head_record.tenant_id
          AND assessment_record.workspace_key = head_record.workspace_key
          AND assessment_record.unit_id = latest_transition.unit_id
        ORDER BY assessment_record.created_at DESC, assessment_record.id DESC LIMIT 1
      ) AS latest_assessment ON TRUE
      WHERE head_record.tenant_id = ${request.tenantId}::uuid
        AND head_record.workspace_key = ${request.workspaceKey}::uuid
        AND (head_record.subject_object_ref_id = ${request.objectRefId}::uuid
          OR head_record.primary_scope_object_ref_id = ${request.objectRefId}::uuid)
        AND head_record.exposure_state = 'contested'
    )
    SELECT DISTINCT ON (unit_record.id)
      unit_record.id::text AS unit_id,
      encode(unit_record.semantic_fingerprint, 'hex') AS semantic_fingerprint,
      encode(assessment_record.source_set_hash, 'hex') AS source_set_hash,
      encode(assessment_record.evidence_set_hash, 'hex') AS evidence_set_hash,
      CASE WHEN unit_record.creation_origin_kind = 'canonical_source'
        THEN 'canonical_source' ELSE 'current_typed_evidence' END AS source_origin,
      unit_record.label_key, unit_record.label_schema_version,
      unit_record.unit_type, selected_unit.lifecycle_state,
      selected_unit.contradiction_group_id::text,
      CASE WHEN unit_record.value_type = 'object_ref' THEN jsonb_build_object(
        'type', 'object_ref', 'value', jsonb_build_object(
          'tenant_id', value_ref.tenant_id, 'object_type', value_ref.object_type,
          'object_id', value_ref.object_id
        )
      ) ELSE unit_record.value_json END AS value_json,
      unit_record.sensitivity, unit_record.valid_until AS stale_after
    FROM selected_unit
    ${readKnowledge('unit').join} AS unit_record ON unit_record.tenant_id = ${request.tenantId}::uuid
      AND unit_record.workspace_key = ${request.workspaceKey}::uuid
      AND unit_record.id = selected_unit.unit_id
    ${readKnowledge('assessment').join} AS assessment_record
      ON assessment_record.tenant_id = unit_record.tenant_id
      AND assessment_record.workspace_key = unit_record.workspace_key
      AND assessment_record.unit_id = unit_record.id
      AND assessment_record.id = selected_unit.assessment_id
    LEFT JOIN public.object_ref AS value_ref ON value_ref.tenant_id = unit_record.tenant_id
      AND value_ref.id = unit_record.value_object_ref_id
    WHERE public.atomic_unit_visible_v1(
      unit_record.tenant_id, unit_record.workspace_key, unit_record.id
    )
    ORDER BY unit_record.id
  )`
  const query = connection(db as unknown as Kysely<Database>, request.tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'unit_id',
      'semantic_fingerprint',
      'source_set_hash',
      'evidence_set_hash',
      'source_origin',
      'label_key',
      'label_schema_version',
      'unit_type',
      'lifecycle_state',
      'contradiction_group_id',
      'value_json',
      'sensitivity',
      'stale_after',
    ])
  return keysetPage({ query, key: 'unit_id', after })
}

export function lockProjectionHeads(
  db: Kysely<AtomicUnitProjectionDatabase>,
  request: AtomicUnitProjectionRequest
) {
  return sql<unknown>`
    SELECT head_key_hash, head_version
    FROM public.atomic_unit_projection_lock_heads_v1(
      ${request.tenantId}::uuid,
      ${request.workspaceKey}::uuid,
      ${request.objectRefId}::uuid
    )
  `.execute(connection(db as unknown as Kysely<Database>, request.tenantId))
}
