import { readKnowledge } from './knowledgeRead'
import { sql, type RawBuilder } from 'kysely'
export function atomicSubjectHasUnits(
  tenantId: RawBuilder<unknown>,
  subjectId: RawBuilder<unknown>
) {
  return sql<boolean>`EXISTS (
          SELECT 1 ${readKnowledge('unit').from} u
          WHERE u.tenant_id = ${tenantId} AND u.subject_object_ref_id = ${subjectId}
          -- Probe this exact subject instead of authorizing an unrelated whole-unit hash scan.
          OFFSET 0
        )`
}
export function atomicSubjectLastObservedAt(
  tenantId: RawBuilder<unknown>,
  subjectId: RawBuilder<unknown>
) {
  return sql<Date | null>`(
        SELECT max(u.observed_at) ${readKnowledge('unit').from} u
        WHERE u.tenant_id = ${tenantId} AND u.subject_object_ref_id = ${subjectId}
      )`
}
