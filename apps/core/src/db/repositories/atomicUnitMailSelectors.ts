import { readKnowledge } from './knowledgeRead'
import { sql, type RawBuilder } from 'kysely'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

export function mailAssessmentKnowledgeCount(
  tenantId: RawBuilder<unknown>,
  messageId: RawBuilder<unknown>
) {
  return sql<number>`(SELECT count(DISTINCT ev.unit_id) ${readKnowledge('evidence', 'local').from} ev
          JOIN object_ref evidence_ref ON evidence_ref.tenant_id=ev.tenant_id AND evidence_ref.id=ev.evidence_object_ref_id
          WHERE ev.tenant_id=${tenantId} AND evidence_ref.object_type='email_message' AND evidence_ref.object_id=${messageId}
          AND ev.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
          AND ev.visibility_scope IN ('tenant','scope') AND evidence_ref.visibility_scope IN ('tenant','scope')
          AND evidence_ref.deleted_at IS NULL AND NOT evidence_ref.no_ai_usage
          AND NOT EXISTS(SELECT 1 ${readKnowledge('trash', 'local').from} trash WHERE trash.tenant_id=ev.tenant_id
            AND trash.workspace_key=ev.workspace_key AND trash.unit_id=ev.unit_id AND trash.deleted_at IS NOT NULL))`
}
