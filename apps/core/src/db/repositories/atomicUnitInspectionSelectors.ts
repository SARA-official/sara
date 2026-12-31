import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { chatObjectThread } from './chatObjectThread'
import type { Database } from '../../config/database'
import { ATOMIC_UNIT_SUBJECT_LINK_ROLES } from '../../config/database'

const chatTypes = sql`('chat_thread', 'chat_message', 'chat_turn', 'chat_run')`

function readableChatRef(actor: RawBuilder<unknown>) {
  return sql`ref.object_type IN ${chatTypes}
    AND NOT ref.no_ai_usage AND ref.deleted_at IS NULL AND ref.visibility_scope IN ('tenant', 'scope')
    AND (ref.object_type <> 'chat_message' OR (message.ai_context_enabled AND message.deleted_at IS NULL))
    AND (thread.owner_user_id = ${actor} OR thread.visibility = 'tenant')`
}

// Sharing may make a previously empty page nonempty. The existing tenant/visibility/update
// index also covers this check when there is no saved row on which to keep source references.
export const inspectionChatOpened = sql`EXISTS (
  SELECT 1 FROM public.chat_threads changed
  WHERE changed.tenant_id = cache.tenant_id AND changed.visibility = 'tenant'
    AND changed.updated_at > cache.computed_at AND changed.owner_user_id <> cache.user_id
)`

export function inspectionCacheReadable(column: 'objects' | 'object_types') {
  const refs = sql`${sql.ref('cache.' + column)}->0->'_chat_refs'`
  return sql`CASE WHEN ${refs} IS NULL THEN
    NOT EXISTS (SELECT 1 FROM public.object_ref ref
      WHERE ref.tenant_id = cache.tenant_id AND ref.object_type IN ${chatTypes})
    ELSE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(${refs}) saved(id)
      WHERE NOT EXISTS (SELECT 1 FROM public.object_ref ref
        ${chatObjectThread}
        WHERE ref.tenant_id = cache.tenant_id AND ref.id = saved.id::uuid
          AND ${readableChatRef(sql`cache.user_id`)})
    ) END`
}

function inspectionHeads(tenantId: string) {
  return sql`
    SELECT au.id, au.tenant_id, au.workspace_key, au.subject_object_ref_id, au.observed_at, au.label_key
    ${readKnowledge('head').from} head
    ${readKnowledge('unit').join} au ON au.tenant_id = head.tenant_id
      AND au.workspace_key = head.workspace_key AND au.id = head.current_unit_id
    WHERE head.tenant_id = ${tenantId}::uuid AND head.exposure_state = 'active'
      AND au.label_key <> 'sara.chat_note'`
}

const unitLineage = sql`
  SELECT source.source_object_ref_id AS ref_id ${readKnowledge('source').from} source
  WHERE source.tenant_id = au.tenant_id AND source.workspace_key = au.workspace_key AND source.unit_id = au.id
  UNION ALL
  SELECT evidence.evidence_object_ref_id ${readKnowledge('evidence').from} evidence
  WHERE evidence.tenant_id = au.tenant_id AND evidence.workspace_key = au.workspace_key AND evidence.unit_id = au.id`

/** Resolve only the source and evidence refs behind this inspection's active subjects. */
export async function inspectionChatSources(
  db: Kysely<Database>, tenantId: string, userId: string, objectTypes: readonly string[]
) {
  const candidates = sql`AND EXISTS (
    SELECT 1 FROM (
      SELECT au.subject_object_ref_id AS object_ref_id
      UNION ALL
      SELECT link.object_ref_id ${readKnowledge('link').from} link
      WHERE link.tenant_id = au.tenant_id AND link.workspace_key = au.workspace_key AND link.unit_id = au.id
        AND link.role IN (${sql.join(ATOMIC_UNIT_SUBJECT_LINK_ROLES)})
        AND ${linkHasNoForeignPersonalSubject(userId)}
    ) subject
    JOIN public.object_ref candidate ON candidate.tenant_id = au.tenant_id AND candidate.id = subject.object_ref_id
    WHERE candidate.object_type IN (${sql.join(objectTypes)}) AND NOT candidate.no_ai_usage AND candidate.deleted_at IS NULL
      AND (candidate.object_type <> 'user' OR candidate.object_id = ${userId}::uuid)
      AND (candidate.object_type <> 'tenant' OR candidate.object_id = ${tenantId}::uuid)
  )`
  const { rows } = await sql<{ id: string }>`
    WITH candidates AS MATERIALIZED (${inspectionHeads(tenantId)} ${candidates}),
      refs AS (
        SELECT DISTINCT au.tenant_id, lineage.ref_id
        FROM candidates au CROSS JOIN LATERAL (${unitLineage}) lineage
      )
    SELECT ref.id FROM refs
    JOIN public.object_ref ref ON ref.tenant_id = refs.tenant_id AND ref.id = refs.ref_id
    ${chatObjectThread}
    WHERE ${readableChatRef(sql`${userId}::uuid`)}
  `.execute(db)
  return rows.map(row => row.id)
}

function activeInspectionUnits(tenantId: string, chatRefs: string[]) {
  return sql`${inspectionHeads(tenantId)}
      AND NOT EXISTS (
        SELECT 1 FROM (${unitLineage}) lineage
        JOIN public.object_ref ref ON ref.tenant_id = au.tenant_id AND ref.id = lineage.ref_id
        WHERE ref.object_type IN ${chatTypes}
          AND ref.id <> ALL(${chatRefs.length ? sql`${chatRefs}::uuid[]` : sql`ARRAY[]::uuid[]`})
      )`
}

const inspectionObjectLinks = sql`${readKnowledge('link').join} object_link
  ON object_link.tenant_id = au.tenant_id AND object_link.workspace_key = au.workspace_key
  AND object_link.unit_id = au.id AND object_link.role IN (${sql.join(ATOMIC_UNIT_SUBJECT_LINK_ROLES)})`

function linkHasNoForeignPersonalSubject(userId: string) {
  return sql`NOT EXISTS (SELECT 1 FROM public.object_ref personal_subject
    WHERE personal_subject.tenant_id = au.tenant_id AND personal_subject.id = au.subject_object_ref_id
      AND personal_subject.object_type = 'user' AND personal_subject.object_id <> ${userId}::uuid)`
}

export function memoryInspectionSubjects(tenantId: string, userId: string, chatRefs: string[]) {
  return sql`WITH hu AS MATERIALIZED (${activeInspectionUnits(tenantId, chatRefs)}), subjects AS (
    SELECT au.id AS unit_id, au.subject_object_ref_id AS object_ref_id FROM hu au
    UNION ALL
    SELECT au.id AS unit_id, object_link.object_ref_id FROM hu au
    ${inspectionObjectLinks}
    WHERE ${linkHasNoForeignPersonalSubject(userId)}
  )`
}

export function memoryInspectionContactMatches(
  tenantId: string,
  userId: string,
  chatRefs: string[],
  readableContact: RawBuilder<boolean>
) {
  return sql`WITH eligible AS MATERIALIZED (
    SELECT o.id, o.tenant_id, o.object_id
    FROM public.object_ref o
    WHERE o.tenant_id = ${tenantId}::uuid AND o.deleted_at IS NULL
      AND o.object_type = 'contact' AND ${readableContact}
  ), hu AS MATERIALIZED (${activeInspectionUnits(tenantId, chatRefs)}), matched AS MATERIALIZED (
    SELECT au.id AS unit_id, eligible.id AS object_ref_id, eligible.object_id, au.observed_at, au.label_key
    FROM hu au
    JOIN eligible ON eligible.tenant_id = au.tenant_id AND eligible.id = au.subject_object_ref_id
    UNION ALL
    SELECT au.id AS unit_id, eligible.id AS object_ref_id, eligible.object_id, au.observed_at, au.label_key
    FROM hu au
    ${inspectionObjectLinks}
    JOIN eligible ON eligible.tenant_id = object_link.tenant_id AND eligible.id = object_link.object_ref_id
    WHERE ${linkHasNoForeignPersonalSubject(userId)}
  )`
}
