import { readKnowledge } from './knowledgeRead'
import { sql, type RawBuilder } from 'kysely'

// Schema V1's atomic_unit workspace CHECK; keep these metadata-only predicates runtime-free.
const TENANT_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'

export const ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION =
  'prepared.atomic-correction-representation.v1'

/** A selector is never authority: prove the persisted human correction and its current head. */
export function currentExplicitCorrection(
  tenant: RawBuilder<unknown>,
  unitId: RawBuilder<unknown>,
  cutoff?: Date
) {
  return sql<boolean>`EXISTS (
    SELECT 1 ${readKnowledge('unit').from} AS corrected
    JOIN public.user_profiles AS actor ON actor.tenant_id=corrected.tenant_id
      AND actor.user_id=corrected.creation_origin_ref
    ${readKnowledge('transition').join} AS correction
      ON correction.tenant_id=corrected.tenant_id AND correction.workspace_key=corrected.workspace_key
      AND correction.unit_id=corrected.id
    WHERE corrected.tenant_id=${tenant} AND corrected.id::text=${unitId}
      AND corrected.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
      AND corrected.creation_origin_kind='user'
      AND correction.transition_type='user_correct' AND correction.actor_type='human_user'
      AND correction.next_state='active' AND correction.new_head_unit_id=corrected.id
      ${cutoff ? sql`AND correction.effective_at>${cutoff}` : sql``}
      AND EXISTS (SELECT 1 FROM public.atomic_unit_governed_action AS action
        WHERE action.tenant_id=corrected.tenant_id AND action.action='correct'
          AND action.target_kind='unit' AND action.target_id=correction.prior_head_unit_id
          AND action.actor_user_id=actor.user_id
          AND action.expected_head_versions ->> encode(correction.affected_head_key,'hex')
            = correction.expected_head_version::text)
      AND (SELECT lifecycle.next_state ${readKnowledge('transition').from} AS lifecycle
        WHERE lifecycle.tenant_id=corrected.tenant_id AND lifecycle.workspace_key=corrected.workspace_key
          AND lifecycle.unit_id=corrected.id ORDER BY lifecycle.unit_sequence DESC LIMIT 1)='active'
      AND EXISTS (SELECT 1 ${readKnowledge('head').from} AS current_head
        WHERE current_head.tenant_id=corrected.tenant_id AND current_head.workspace_key=corrected.workspace_key
          AND current_head.current_unit_id=corrected.id AND current_head.exposure_state='active')
  )`
}

/** Shared by discovery, claim and lease recovery; arbitrary job metrics grant no exemption. */
export function preparedExplicitCorrection(jobAlias = 'prepared_job', cutoff?: Date) {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  const unitId = sql<string>`${job('metrics_json')}->>'atomic_correction_unit_id'`
  return sql<boolean>`(
    ${job('lane')}='prepared.embedding'
    AND ${job('job_version')}=${ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION}
    AND ${job('requirement_id')} IS NULL
    AND ${currentExplicitCorrection(job('tenant_id'), unitId, cutoff)}
    AND ${currentCorrectionSource(job('tenant_id'), unitId, job('object_ref_id'), job('source_hash'))}
  )`
}

export function currentCorrectionSource(
  tenant: RawBuilder<unknown>,
  unitId: RawBuilder<unknown>,
  objectRefId: RawBuilder<unknown>,
  sourceHash: RawBuilder<unknown>
) {
  return sql<boolean>`EXISTS (SELECT 1 ${readKnowledge('source').from} AS lineage
      JOIN public.object_ref AS source ON source.tenant_id=lineage.tenant_id
        AND source.id=lineage.source_object_ref_id
      WHERE lineage.tenant_id=${tenant} AND lineage.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND lineage.unit_id::text=${unitId} AND lineage.source_object_ref_id=${objectRefId}
        AND encode(lineage.source_hash,'hex')=${sourceHash} AND encode(lineage.source_hash,'hex')=source.source_hash
        AND lineage.source_version=source.source_version::text
        AND source.deleted_at IS NULL AND NOT source.no_ai_usage)
  `
}
