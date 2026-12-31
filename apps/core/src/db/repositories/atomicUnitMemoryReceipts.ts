import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function readAutomaticMemoryTransitionsPage(
  db: Kysely<Database>,
  scope: { tenantId: string; turnId: string },
  after?: string | null
) {
  const rows = sql<{
    unit_id: string
    activated: boolean
    pass: boolean
    scope_reinterpreted: boolean
    scope: 'user' | 'thread' | null
    kind: string | null
    withdrawn_at: Date | null
    purge_at: Date | null
    withdrawn_by: string | null
  }>`(
    select t.unit_id,bool_or(t.new_head_exposure_state='active') activated,
      bool_or(r.scope_kind='chat_memory_pass') pass,
      bool_or(t.reason_code like 'CHAT_RULE_SCOPE_REINTERPRETATION_V1:%') scope_reinterpreted,
      max(case when t.reason_code='CHAT_RULE_SCOPE_REINTERPRETATION_V1:user' then 'user'
        when t.reason_code='CHAT_RULE_SCOPE_REINTERPRETATION_V1:thread' then 'thread' end) scope,
      case when max(u.label_key)='sara.chat_note' then 'chat_note' else max(u.unit_type) end kind,
      max(tr.deleted_at) withdrawn_at, max(tr.purge_at) purge_at, max(tr.deleted_by::text) withdrawn_by
    ${readKnowledge('transition', 'local').from} t left join agent_session_run r on r.id=t.origin_run_id and r.tenant_id=t.tenant_id
    left ${readKnowledge('unit', 'local').join} u on u.tenant_id=t.tenant_id and u.workspace_key=t.workspace_key and u.id=t.unit_id
    left ${readKnowledge('trash', 'local').join} tr on tr.tenant_id=t.tenant_id and tr.workspace_key=t.workspace_key
      and tr.unit_id=t.unit_id and tr.deleted_at is not null
    where t.tenant_id=${scope.tenantId}::uuid and t.origin_turn_id=${scope.turnId}::uuid
      and (u.id is not null or tr.unit_id is null)
      and (t.transition_type in ('created','activated') or
        (t.transition_type='reassessed' and t.reason_code like 'CHAT_RULE_SCOPE_REINTERPRETATION_V1:%'))
      and not exists(select 1 ${readKnowledge('transition', 'local').from} replaced where replaced.tenant_id=t.tenant_id
        and replaced.workspace_key=t.workspace_key and replaced.unit_id=t.unit_id
        and replaced.reason_code='CHAT_RULE_SCOPE_REINTERPRETATION_V1:user' and replaced.next_state='archived')
      group by t.unit_id
  )`
  const query = connection(db, scope.tenantId)
    .selectFrom(rows.as('memory_rows'))
    .select(['unit_id', 'activated', 'pass', 'scope_reinterpreted', 'scope', 'kind', 'withdrawn_at', 'purge_at', 'withdrawn_by'])
  return keysetPage({ query, key: 'unit_id', after })
}

/** Recheck the native message before disclosing a quote from already-admitted AU4 evidence. */
export function readChatMemoryEvidenceQuote(
  db: Kysely<Database>,
  scope: { tenantId: string; userId: string; unitId: string; evidenceAddressHashes: string[] }
) {
  return readKnowledge('evidence').selectAs(connection(db, scope.tenantId), 'evidence')
    .innerJoin('object_ref as ref', join => join.onRef('ref.tenant_id', '=', 'evidence.tenant_id')
      .onRef('ref.id', '=', 'evidence.evidence_object_ref_id').on('ref.object_type', '=', 'chat_message'))
    .innerJoin('chat_messages as message', 'message.id', 'ref.object_id')
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'message.thread_id')
      .onRef('thread.tenant_id', '=', 'evidence.tenant_id'))
    .select(['message.id as source_message_id', 'thread.id as thread_id', 'evidence.quote_text as source_quote'])
    .where('evidence.tenant_id', '=', scope.tenantId).where('evidence.unit_id', '=', scope.unitId)
    .where(sql<boolean>`evidence.canonical_address_hash IN (${sql.join(scope.evidenceAddressHashes.map(hash => sql`decode(${hash}, 'hex')`))})`)
    .where('message.semantic_type', '=', 'plain').where('message.ai_context_enabled', '=', true)
    .where('message.deleted_at', 'is', null).where('message.superseded_by_message_id', 'is', null)
    .where(eb => eb.or([eb('thread.owner_user_id', '=', scope.userId), eb('thread.visibility', '=', 'tenant')]))
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM object_ref withheld WHERE withheld.tenant_id = thread.tenant_id
        AND ((withheld.object_type = 'chat_thread' AND withheld.object_id = thread.id)
          OR (withheld.object_type = 'chat_turn' AND withheld.object_id = message.chat_turn_id)
          OR (withheld.object_type = 'chat_message' AND withheld.object_id = message.id))
        AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL OR withheld.visibility_scope IN ('restricted', 'audit_only'))
    )`)
    .where(sql<boolean>`length(trim(evidence.quote_text)) > 0 AND position(evidence.quote_text in message.content) > 0`)
    .orderBy(sql`CASE evidence.evidence_role WHEN 'supporting' THEN 0 WHEN 'independent_confirmation' THEN 1 ELSE 2 END`)
    .orderBy('evidence.observed_at').orderBy('evidence.id').limit(1).executeTakeFirst()
}

export function readMemoryNeighborPairsPage(
  db: Kysely<Database>,
  tenantId: string,
  ids: string[],
  admitted: string[],
  after?: string | null,
  acrossSubjects = false
) {
  const duplicate = sql<boolean>`ou.subject_object_ref_id=nu.subject_object_ref_id
    and ou.primary_scope_object_ref_id=nu.primary_scope_object_ref_id
    and ou.label_key=nu.label_key and ou.label_schema_version=nu.label_schema_version`
  const rows = sql<{ unit_id: string; other_id: string; cosine: number; duplicate_candidate: boolean }>`(
    select distinct n.owner_atomic_unit_id unit_id,o.owner_atomic_unit_id other_id,
      1-(nv.vector_data <=> ov.vector_data) cosine, (${duplicate}) duplicate_candidate
    from atomic_unit_representation_binding n join prepared_chunk_embedding nv
      on nv.tenant_id=n.tenant_id and nv.rag_chunk_id=n.artifact_rag_chunk_id
    join atomic_unit_representation_binding o on o.tenant_id=n.tenant_id and o.owner_kind='stored_unit'
      and o.owner_atomic_unit_id<>n.owner_atomic_unit_id and o.embedding_provider=n.embedding_provider
      and o.embedding_model=n.embedding_model and o.embedding_dimensions=n.embedding_dimensions
    join prepared_chunk_embedding ov on ov.tenant_id=o.tenant_id and ov.rag_chunk_id=o.artifact_rag_chunk_id
    ${readKnowledge('unit', 'local').join} nu on nu.tenant_id=n.tenant_id and nu.id=n.owner_atomic_unit_id
    ${readKnowledge('unit', 'local').join} ou on ou.tenant_id=o.tenant_id and ou.id=o.owner_atomic_unit_id
      ${acrossSubjects ? sql`` : sql`and ${duplicate}`}
    where n.tenant_id=${tenantId}::uuid and n.owner_kind='stored_unit'
      and n.owner_atomic_unit_id in (${sql.join(ids)}) and o.owner_atomic_unit_id in (${sql.join(admitted)})
      and n.exposure_state='active' and o.exposure_state='active'
      and nv.status='ready' and nv.is_current and nv.invalidated_at is null
      and ov.status='ready' and ov.is_current and ov.invalidated_at is null
      and nv.embedding_provider=ov.embedding_provider and nv.embedding_model=ov.embedding_model and nv.embedding_dim=ov.embedding_dim
      and 1-(nv.vector_data <=> ov.vector_data)>=0.88
    order by cosine desc,unit_id,other_id
  )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('memory_rows'))
    .select(['unit_id', 'other_id', 'cosine', 'duplicate_candidate'])
  return keysetPage({
    query,
    key: [{ column: 'cosine', direction: 'desc' }, 'unit_id', 'other_id'],
    after,
  })
}

export function readPendingMemoryScopeRulesPage(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; before: Date },
  reasonPrefix: string,
  after?: string | null
) {
  const rows = sql<{ unit_id: string; created_at: Date }>`(
      SELECT unit.id unit_id, unit.created_at ${readKnowledge('unit', 'local').from} unit
      JOIN object_ref subject ON subject.tenant_id=unit.tenant_id AND subject.id=unit.subject_object_ref_id
      JOIN object_ref scope ON scope.tenant_id=unit.tenant_id AND scope.id=unit.primary_scope_object_ref_id
      WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key='00000000-0000-0000-0000-000000000000'::uuid
        AND unit.label_key='chat.stable_constraint' AND unit.created_at<${input.before}
        AND subject.object_type='user' AND subject.object_id=${input.userId}::uuid AND scope.object_type='chat_thread'
        AND EXISTS(SELECT 1 ${readKnowledge('head', 'local').from} head WHERE head.tenant_id=unit.tenant_id
          AND head.workspace_key=unit.workspace_key AND head.current_unit_id=unit.id AND head.exposure_state='active')
        AND NOT EXISTS(SELECT 1 ${readKnowledge('transition', 'local').from} done WHERE done.tenant_id=unit.tenant_id
          AND done.workspace_key=unit.workspace_key AND done.unit_id=unit.id
          AND done.reason_code LIKE ${reasonPrefix + ':%'})
      ORDER BY unit.created_at,unit.id
    )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('memory_rows'))
    .select(['unit_id', 'created_at'])
  return keysetPage({ query, key: ['created_at', 'unit_id'], after })
}

export function readMemoryNeighborSourcesPage(
  db: Kysely<Database>,
  tenantId: string,
  unitIds: string[],
  after?: string | null
) {
  const query = readKnowledge('source').select(connection(db, tenantId))
    .select('source_object_ref_id')
    .distinct()
    .where('tenant_id', '=', tenantId)
    .where('unit_id', 'in', unitIds)
  return keysetPage({ query, key: 'source_object_ref_id', after })
}

export function readWithdrawnMemorySource(
  db: Kysely<Database>,
  source: { tenantId: string; turnId: string; userMessageId: string; replyMessageId: string }
) {
  return readKnowledge('trash').selectAs(connection(db, source.tenantId), 'trash')
    .select('trash.unit_id')
    .where('trash.tenant_id', '=', source.tenantId)
    .where(
      sql<boolean>`(
      exists (select 1 ${readKnowledge('transition', 'local').from} tr where tr.tenant_id=trash.tenant_id
        and tr.unit_id=trash.unit_id and tr.origin_turn_id=${source.turnId}::uuid)
      or exists (select 1 ${readKnowledge('evidence', 'local').from} e join object_ref ref
        on ref.tenant_id=e.tenant_id and ref.id=e.evidence_object_ref_id
        where e.tenant_id=trash.tenant_id and e.unit_id=trash.unit_id
          and ((ref.object_type='chat_message' and ref.object_id in (${source.userMessageId}::uuid,${source.replyMessageId}::uuid))
            or (ref.object_type='chat_turn' and ref.object_id=${source.turnId}::uuid)))
      or exists (select 1 ${readKnowledge('source', 'local').from} d join object_ref ref
        on ref.tenant_id=d.tenant_id and ref.id=d.source_object_ref_id
        where d.tenant_id=trash.tenant_id and d.unit_id=trash.unit_id
          and ((ref.object_type='chat_message' and ref.object_id in (${source.userMessageId}::uuid,${source.replyMessageId}::uuid))
            or (ref.object_type='chat_turn' and ref.object_id=${source.turnId}::uuid)))
    )`
    )
    .executeTakeFirst()
}

/** Enrich only identities admitted by the context reader. Bind each side to the original
 * message and active assessment, never to a date or authority extracted from prose. */
export async function readPredecessorEvidence(db: Kysely<Database>, source: {
  tenantId: string; requestedByUserId: string; threadId: string; userMessageId: string
}, ids: string[]) {
  if (!ids.length) return []
  const result = await sql<{
    unit_id: string; assessment_id: string; authority: string; scope_id: string; scope_type: string; scope_object_id: string
    subject_id: string; subject_type: string; subject_object_id: string; aliases: string[]; head_version: string
    actor_id: string; message_id: string; stated_at: Date; owner_message: boolean; source_quote: string | null
  }>`select distinct on (u.id) u.id unit_id, a.id assessment_id, a.resolved_authority_class authority,
    u.primary_scope_object_ref_id scope_id, scope.object_type scope_type, scope.object_id scope_object_id,
    u.subject_object_ref_id subject_id,
    subject.object_type subject_type, subject.object_id subject_object_id, actor.id actor_id,
    h.head_version::text head_version,
    array(select normalized_form from object_ref_alias alias where alias.tenant_id=u.tenant_id
      and alias.object_ref_id=u.subject_object_ref_id) aliases,
    m.id message_id, m.created_at stated_at, e.quote_text source_quote, (m.role='user' and t.owner_user_id=actor.object_id) owner_message
    ${readKnowledge('unit', 'local').from} u
    ${readKnowledge('head', 'local').join} h on h.tenant_id=u.tenant_id and h.current_unit_id=u.id and h.exposure_state='active'
    ${readKnowledge('assessment', 'local').join} a on a.tenant_id=u.tenant_id and a.id=h.current_assessment_id and a.unit_id=u.id
    join object_ref actor on actor.tenant_id=u.tenant_id and actor.object_type='user' and actor.object_id=${source.requestedByUserId}::uuid
    join object_ref subject on subject.tenant_id=u.tenant_id and subject.id=u.subject_object_ref_id
      and (subject.visibility_scope='tenant' or subject.owner_user_id=actor.object_id or subject.id=actor.id)
    join object_ref scope on scope.tenant_id=u.tenant_id and scope.id=u.primary_scope_object_ref_id
    ${readKnowledge('evidence', 'local').join} e on e.tenant_id=u.tenant_id and e.unit_id=u.id
    join object_ref r on r.tenant_id=u.tenant_id and r.id=e.evidence_object_ref_id and r.object_type='chat_message'
    join chat_messages m on m.id=r.object_id and m.deleted_at is null and m.ai_context_enabled and m.superseded_by_message_id is null
    join chat_threads t on t.tenant_id=u.tenant_id and t.id=m.thread_id
    where u.tenant_id=${source.tenantId}::uuid and u.id=any(${ids}::uuid[])
      and (t.owner_user_id=actor.object_id or t.visibility='tenant')
      and (scope.object_type<>'user' or scope.object_id=actor.object_id)
      and (scope.object_type<>'chat_thread' or scope.object_id=${source.threadId}::uuid)
      and not exists (select 1 from object_ref blocked where blocked.tenant_id=u.tenant_id and
        (blocked.id in (r.id,scope.id,actor.id,u.subject_object_ref_id)
          or (blocked.object_type='chat_thread' and blocked.object_id=t.id)
          or (blocked.object_type='chat_turn' and blocked.object_id=m.chat_turn_id))
        and (blocked.deleted_at is not null or blocked.no_ai_usage or blocked.visibility_scope in ('restricted','audit_only')))
    order by u.id, case when e.evidence_role='supporting' then 0 else 1 end, e.observed_at, e.id`
    .execute(connection(db, source.tenantId))
  return result.rows
}
