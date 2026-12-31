import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import type { EvidenceRow } from '../../services/semantic-memory/wiki/evidence-peek/WikiEvidencePeekReader'
import { mailboxReadAccountPredicate } from '../../services/MailboxReadAccess'

export function readMailEvidenceDetailPage(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; unitIds: readonly string[]; sourceId: string },
  reviewUnitIds: readonly string[] | undefined,
  after?: string | null
) {
  const rows = sql<
    EvidenceRow & {
      unit_id: string
      evidence_priority: number
      evidence_created_at: Date
      evidence_id: string
    }
  >`(
      select e.id AS evidence_id, e.created_at AS evidence_created_at, case e.evidence_role when 'supporting' then 0 when 'independent_confirmation' then 1 else 2 end AS evidence_priority, e.unit_id, e.source_version, encode(e.source_hash, 'hex') as source_hash,
        source.source_version as current_version, source.source_hash as current_hash,
        e.evidence_role,
        coalesce(message.sent_at, message.received_at, message.ingested_at) as observed_at,
        message.subject as source_context, e.locator_json, message.body_clean_text,
        message.body_hash, segment.id::text as segment_id, segment.text as segment_text,
        segment.text_hash as segment_text_hash, segment.start_char as segment_start_char,
        segment.end_char as segment_end_char
      ${readKnowledge('evidence').from} e
      join public.object_ref source on source.id = e.evidence_object_ref_id
        and source.tenant_id = e.tenant_id
      join public.email_message message on message.id = source.object_id
        and message.tenant_id = source.tenant_id
        and message.user_id = ${input.userId}::uuid
        and message.deleted_at is null
      join public.integration_account account on account.id = message.source_account_id
        and account.tenant_id = source.tenant_id and account.user_id = ${input.userId}::uuid
        and ${mailboxReadAccountPredicate('account', input.userId, false)}
      left join public.source_text_segment segment on segment.tenant_id = source.tenant_id
        and segment.object_ref_id = source.id and segment.source_text_id = message.id
        and segment.id::text = (e.locator_json #>> '{segment_ref,object_id}')
        and segment.source_text_table = 'email_message_clean_body'
        and segment.extraction_method = 'email_message_clean_body'
        and segment.quality_state in ('usable', 'weak')
      where e.tenant_id = ${input.tenantId}::uuid
        and e.unit_id in (${sql.join((reviewUnitIds ?? input.unitIds).map((id) => sql`${id}::uuid`))})
        and source.object_id = ${input.sourceId}::uuid
        and source.object_type = 'email_message'
        and source.deleted_at is null and source.no_ai_usage = false
        and (source.visibility_scope = 'tenant' or
          (source.visibility_scope = 'scope' and source.owner_user_id = ${input.userId}::uuid))
      order by case e.evidence_role when 'supporting' then 0
        when 'independent_confirmation' then 1 else 2 end, e.created_at, e.id
      limit ${reviewUnitIds ? null : 1}
    )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'unit_id',
      'source_version',
      'source_hash',
      'current_version',
      'current_hash',
      'evidence_role',
      'observed_at',
      'source_context',
      'locator_json',
      'body_clean_text',
      'body_hash',
      'segment_id',
      'segment_text',
      'segment_text_hash',
      'segment_start_char',
      'segment_end_char',
      'evidence_priority',
      'evidence_created_at',
      'evidence_id',
    ])
  return keysetPage({
    query,
    key: ['evidence_priority', 'evidence_created_at', 'evidence_id'],
    after,
  }).then((page) => ({
    rows: page.rows.map(
      ({ evidence_priority: _priority, evidence_created_at: _at, evidence_id: _id, ...row }) => row
    ) as Array<EvidenceRow & { unit_id: string }>,
    next: page.next,
  }))
}

export function readChatEvidenceDetail(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; unitIds: readonly string[]; sourceId: string }
) {
  return sql<EvidenceRow>`
      select e.source_version, encode(e.source_hash, 'hex') as source_hash,
        source.source_version as current_version, source.source_hash as current_hash,
        e.evidence_role, message.created_at as observed_at, thread.title as source_context,
        e.locator_json, message.content as body_clean_text,
        null::text as body_hash, null::text as segment_id, null::text as segment_text,
        null::text as segment_text_hash, null::int as segment_start_char,
        null::int as segment_end_char, message.id::text as message_id,
        message.thread_id::text as message_thread_id, message.role as message_role,
        message.content as message_content, message.reasoning_content as message_reasoning_content,
        message.agent_session_id::text as message_agent_session_id,
        message.agent_session_run_id::text as message_agent_session_run_id,
        message.chat_turn_id::text as message_chat_turn_id,
        message.ai_context_enabled as message_ai_context_enabled,
        message.ai_context_toggled_at as message_ai_context_toggled_at,
        message.ai_context_toggled_by::text as message_ai_context_toggled_by,
        message.created_at as message_created_at
      ${readKnowledge('evidence').from} e
      join public.object_ref source on source.id = e.evidence_object_ref_id
        and source.tenant_id = e.tenant_id
      join public.chat_messages message on message.id = source.object_id
        and message.role in ('user', 'assistant')
        and message.deleted_at is null
        and message.superseded_by_message_id is null
        and message.semantic_type = 'plain'
        and message.ai_context_enabled = true
      join public.chat_threads thread on thread.id = message.thread_id
        and thread.tenant_id = source.tenant_id
        and thread.owner_user_id = ${input.userId}::uuid
        and thread.visibility = 'private'
      where e.tenant_id = ${input.tenantId}::uuid
        and e.unit_id in (${sql.join(input.unitIds.map((id) => sql`${id}::uuid`))})
        and source.object_id = ${input.sourceId}::uuid
        and source.object_type = 'chat_message'
        and source.deleted_at is null and source.no_ai_usage = false
        and source.visibility_scope = 'scope' and source.owner_user_id = ${input.userId}::uuid
        and not exists (
          select 1 from public.object_ref thread_source
          where thread_source.tenant_id = thread.tenant_id
            and thread_source.object_type = 'chat_thread'
            and thread_source.object_id = thread.id
            and (thread_source.deleted_at is not null or thread_source.no_ai_usage = true)
        )
      order by case e.evidence_role when 'supporting' then 0
        when 'independent_confirmation' then 1 else 2 end, e.created_at, e.id
      limit 1
    `.execute(connection(db, input.tenantId))
}
