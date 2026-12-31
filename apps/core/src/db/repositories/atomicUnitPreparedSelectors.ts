import { readKnowledge } from './knowledgeRead'
import { sql } from 'kysely'
import { ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION } from './atomicUnitCorrectionSelectors'
export function atomicRepresentationJobHasHeads() {
  return sql<boolean>`EXISTS (SELECT 1 ${readKnowledge('head').from} head
            WHERE head.tenant_id=job.tenant_id AND head.workspace_key='00000000-0000-0000-0000-000000000000'::uuid
              AND head.exposure_state='active' AND head.current_unit_id IS NOT NULL
              AND (job.job_version<>${ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION}
                OR head.current_unit_id::text=job.metrics_json->>'atomic_correction_unit_id')
              AND EXISTS (SELECT 1 ${readKnowledge('source').from} lineage
                WHERE lineage.tenant_id=head.tenant_id AND lineage.workspace_key=head.workspace_key
                  AND lineage.unit_id=head.current_unit_id AND lineage.source_object_ref_id=job.object_ref_id
                  AND encode(lineage.source_hash,'hex')=job.source_hash))`
}
export function atomicRepresentationJobGeneration() {
  return sql<string>`(
            SELECT md5(COALESCE(string_agg(head.id::text || ':' || head.head_version::text || ':' || head.current_unit_id::text,
              ',' ORDER BY head.id), '')) ${readKnowledge('head').from} head
            WHERE head.tenant_id=job.tenant_id AND head.workspace_key='00000000-0000-0000-0000-000000000000'::uuid
              AND head.exposure_state='active' AND head.current_unit_id IS NOT NULL
              AND (job.job_version<>${ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION}
                OR head.current_unit_id::text=job.metrics_json->>'atomic_correction_unit_id')
              AND EXISTS (SELECT 1 ${readKnowledge('source').from} lineage
                WHERE lineage.tenant_id=head.tenant_id AND lineage.workspace_key=head.workspace_key
                  AND lineage.unit_id=head.current_unit_id AND lineage.source_object_ref_id=job.object_ref_id
                  AND encode(lineage.source_hash,'hex')=job.source_hash))`
}
