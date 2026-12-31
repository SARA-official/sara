import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function lockResearchUnitSubject(
  db: Kysely<Database>,
  input: { tenantId: string; unitId: string }
) {
  return sql<{
    workspace_key: string
    subject_type: string
    subject_id: string
    resolved_type: string | null
    resolved_id: string | null
  }>`
        SELECT unit.workspace_key, subject.object_type AS subject_type, subject.object_id AS subject_id,
          resolved.object_type AS resolved_type, resolved.object_id AS resolved_id
        ${readKnowledge('unit').from} unit
        JOIN public.object_ref subject ON subject.tenant_id = unit.tenant_id AND subject.id = unit.subject_object_ref_id
        LEFT JOIN public.object_ref resolved ON resolved.tenant_id = unit.tenant_id
          AND resolved.id::text = unit.qualifiers_json->'fields'->>'subject_object_ref_id'
        WHERE unit.tenant_id = ${input.tenantId}::uuid AND unit.id = ${input.unitId}::uuid
          AND unit.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND public.atomic_unit_visible_v1(unit.tenant_id, unit.workspace_key, unit.id)
          AND NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} trash
            WHERE trash.tenant_id = unit.tenant_id AND trash.workspace_key = unit.workspace_key
              AND trash.unit_id = unit.id AND trash.deleted_at IS NOT NULL)
          AND COALESCE((SELECT latest.next_state NOT IN ('superseded','invalidated','expired','archived')
            ${readKnowledge('transition').from} latest WHERE latest.tenant_id = unit.tenant_id
              AND latest.workspace_key = unit.workspace_key AND latest.unit_id = unit.id
              AND latest.affected_head_key IS NULL ORDER BY latest.unit_sequence DESC LIMIT 1), TRUE)
        FOR SHARE OF subject
      `.execute(connection(db, input.tenantId))
}

export function readResearchUnitLinksPage(
  db: Kysely<Database>,
  input: { tenantId: string; unitId: string },
  workspaceKey: string,
  after?: string | null
) {
  const rows = sql<{ link_id: string; object_type: string; object_id: string }>`(
        SELECT link.id AS link_id, ref.object_type, ref.object_id ${readKnowledge('link').from} link
        JOIN public.object_ref ref ON ref.tenant_id = link.tenant_id AND ref.id = link.object_ref_id
        WHERE link.tenant_id = ${input.tenantId}::uuid AND link.workspace_key = ${workspaceKey}::uuid
          AND link.unit_id = ${input.unitId}::uuid AND link.role = 'about'
          AND ref.object_type IN ('contact','company')
        FOR SHARE OF ref
      )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select(['link_id', 'object_type', 'object_id'])
  return keysetPage({ query, key: 'link_id', after })
}
