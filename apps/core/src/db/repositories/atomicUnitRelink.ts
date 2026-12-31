import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import type { ChatAtomicUnitAboutKind } from '../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'

export function readRelinkCandidatesPage(
  db: Kysely<Database>,
  tenantId: string,
  kind?: ChatAtomicUnitAboutKind,
  after?: string | null
) {
  const rows = sql<{
    id: string
    subject_object_ref_id: string
    value_json: unknown
    qualifier: { kind: ChatAtomicUnitAboutKind; name: string }
    actor_id: string | null
    actor_name: string | null
    quote: string | null
  }>`(
      SELECT u.id, u.subject_object_ref_id, u.value_json, u.qualifiers_json->'fields'->'subject_unresolved' AS qualifier,
        owner.object_id AS actor_id, COALESCE(NULLIF(speaker.display_name,''), speaker.full_name) AS actor_name,
        (SELECT string_agg(substring(message.content from COALESCE((e.locator_json->>'start_offset')::int,0)+1
          for COALESCE((e.locator_json->>'end_offset')::int,length(message.content))-COALESCE((e.locator_json->>'start_offset')::int,0)), ' ')
          ${readKnowledge('evidence', 'local').from} e JOIN object_ref source ON source.tenant_id=e.tenant_id AND source.id=e.evidence_object_ref_id
          JOIN chat_messages message ON message.id=source.object_id AND source.object_type='chat_message'
          WHERE e.tenant_id=u.tenant_id AND e.workspace_key=u.workspace_key AND e.unit_id=u.id
            AND NOT source.no_ai_usage AND source.deleted_at IS NULL) AS quote
      ${readKnowledge('unit', 'local').from} u JOIN object_ref owner ON owner.tenant_id=u.tenant_id AND owner.id=u.subject_object_ref_id
      LEFT JOIN user_profiles speaker ON speaker.tenant_id=u.tenant_id AND speaker.user_id=owner.object_id AND owner.object_type='user'
      WHERE u.tenant_id=${tenantId}::uuid AND u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND u.qualifiers_json->'fields'->'subject_unresolved' IS NOT NULL
        AND ${kind ? sql`u.qualifiers_json->'fields'->'subject_unresolved'->>'kind'=${kind}` : sql`TRUE`}
        AND EXISTS (SELECT 1 ${readKnowledge('head', 'local').from} h WHERE h.tenant_id=u.tenant_id AND h.workspace_key=u.workspace_key
          AND h.current_unit_id=u.id AND h.exposure_state='active')
        AND (u.tenant_id,u.workspace_key,u.id) IN (
          SELECT visible.tenant_id,visible.workspace_key,visible.unit_id
          FROM public.atomic_unit_visible_set_v1() visible)
        AND NOT owner.no_ai_usage AND owner.deleted_at IS NULL ORDER BY u.id
    )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'id',
      'subject_object_ref_id',
      'value_json',
      'qualifier',
      'actor_id',
      'actor_name',
      'quote',
    ])
  return keysetPage({ query, key: 'id', after })
}

export function countRetractedRelinkCandidates(db: Kysely<Database>, tenantId: string) {
  return sql<{ count: number }>`SELECT count(*)::int AS count ${readKnowledge('unit', 'local').from} u
      WHERE u.tenant_id=${tenantId}::uuid AND u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND u.qualifiers_json->'fields'->'subject_unresolved' IS NOT NULL
        AND EXISTS (SELECT 1 ${readKnowledge('transition', 'local').from} t WHERE t.tenant_id=u.tenant_id AND t.workspace_key=u.workspace_key
          AND t.unit_id=u.id AND t.transition_type='user_retract')`.execute(
    connection(db, tenantId)
  )
}

export function readMergeRelinkTargetsPage(
  db: Kysely<Database>,
  tenantId: string,
  targetContactId: string,
  sourceContactIds: readonly string[],
  after?: string | null
) {
  const rows = sql<{ unit_id: string; target_id: string }>`(
      SELECT DISTINCT u.id AS unit_id, target.id AS target_id FROM object_ref source
      ${readKnowledge('unit', 'local').join} u ON u.tenant_id=source.tenant_id AND u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND (u.subject_object_ref_id=source.id OR EXISTS (SELECT 1 ${readKnowledge('link', 'local').from} l
          WHERE l.tenant_id=u.tenant_id AND l.workspace_key=u.workspace_key AND l.unit_id=u.id AND l.object_ref_id=source.id))
      JOIN object_ref target ON target.tenant_id=u.tenant_id AND target.object_type='contact' AND target.object_id=${targetContactId}::uuid
      WHERE source.tenant_id=${tenantId}::uuid AND source.object_type='contact' AND source.object_id=ANY(${[...sourceContactIds]}::uuid[])
        AND NOT source.no_ai_usage AND NOT target.no_ai_usage AND target.deleted_at IS NULL
        AND EXISTS (SELECT 1 ${readKnowledge('head', 'local').from} h WHERE h.tenant_id=u.tenant_id AND h.workspace_key=u.workspace_key
          AND h.current_unit_id=u.id AND h.exposure_state='active')
        AND public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id)
    )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select(['unit_id', 'target_id'])
  return keysetPage({ query, key: ['unit_id', 'target_id'], after })
}
