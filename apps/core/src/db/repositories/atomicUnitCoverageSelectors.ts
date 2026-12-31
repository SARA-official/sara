import { readKnowledge } from './knowledgeRead'
import { sql } from 'kysely'
export function mailHasAtomicEvidence(tenantId: string) {
  return sql<boolean>`EXISTS (
              SELECT 1 ${readKnowledge('evidence', 'local').from} evidence
              ${readKnowledge('unit', 'local').join} unit ON unit.id = evidence.unit_id AND unit.tenant_id = evidence.tenant_id
              WHERE evidence.tenant_id = ${tenantId}
                AND evidence.evidence_object_ref_id = mail.source_ref_id
                AND evidence.source_hash = decode(mail.source_hash, 'hex')
                AND evidence.source_version = mail.source_version::text
            )`
}
export function lastMailProcessedAt(tenantId: string) {
  return sql<Date | null>`(SELECT max(outcome.created_at) FROM semantic_source_outcome outcome
            WHERE outcome.tenant_id = ${tenantId}
              AND outcome.source_family = 'email_message'
              AND outcome.outcome_kind = 'processed')`
}
