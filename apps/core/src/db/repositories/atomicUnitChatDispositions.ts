import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import { mailboxReadSourcePredicate } from '../../services/MailboxReadAccess'

export function readChatKnowledgeDispositionsPage(
  db: Kysely<Database>,
  input: { tenantId: string; ownerUserId: string; messageIds: string[] },
  after?: string | null
) {
  const rows = sql<{
    source_message_ref: string
    unit_ref: string
    state: string
    replacement_unit_ref: string | null
    subject_ref: string
  }>`(
        SELECT DISTINCT 'chat_message:' || source_ref.object_id::text AS source_message_ref,
          'atomic_unit:' || unit.id::text AS unit_ref,
          CASE WHEN trash.deleted_at IS NOT NULL THEN 'retracted'
            WHEN lifecycle.next_state IN ('superseded','invalidated','expired','archived') THEN lifecycle.next_state
            WHEN EXISTS (SELECT 1 ${readKnowledge('head').from} h WHERE h.tenant_id=unit.tenant_id
              AND h.workspace_key=unit.workspace_key AND h.current_unit_id=unit.id
              AND h.exposure_state='active') THEN 'active'
            ELSE coalesce(lifecycle.next_state,'unknown') END AS state,
          CASE WHEN lifecycle.superseding_unit_id IS NOT NULL
            THEN 'atomic_unit:' || lifecycle.superseding_unit_id::text ELSE NULL END AS replacement_unit_ref,
          subject.object_type || ':' || subject.object_id::text AS subject_ref
        ${readKnowledge('source').from} source
        ${readKnowledge('unit').join} unit ON unit.tenant_id=source.tenant_id AND unit.workspace_key=source.workspace_key
          AND unit.id=source.unit_id
        JOIN public.object_ref source_ref ON source_ref.tenant_id=source.tenant_id AND source_ref.id=source.source_object_ref_id
        JOIN public.object_ref subject ON subject.tenant_id=unit.tenant_id AND subject.id=unit.subject_object_ref_id
        LEFT ${readKnowledge('trash').join} trash ON trash.tenant_id=unit.tenant_id
          AND trash.workspace_key=unit.workspace_key AND trash.unit_id=unit.id
        LEFT JOIN LATERAL (SELECT t.next_state,t.superseding_unit_id ${readKnowledge('transition').from} t
          WHERE t.tenant_id=unit.tenant_id AND t.workspace_key=unit.workspace_key AND t.unit_id=unit.id
            AND t.affected_head_key IS NULL ORDER BY t.unit_sequence DESC LIMIT 1) lifecycle ON true
        WHERE source.tenant_id=${input.tenantId}::uuid AND source_ref.object_type='chat_message'
          AND source_ref.object_id=ANY(${input.messageIds}::uuid[])
          AND source_ref.deleted_at IS NULL AND NOT source_ref.no_ai_usage
          AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage AND subject.visibility_scope IN ('tenant','scope')
          AND (subject.object_type<>'user' OR subject.object_id=${input.ownerUserId}::uuid)
          AND (subject.object_type<>'tenant' OR subject.object_id=${input.tenantId}::uuid)
          AND (subject.object_type<>'chat_thread' OR EXISTS (SELECT 1 FROM public.chat_threads t
            WHERE t.tenant_id=subject.tenant_id AND t.id=subject.object_id
              AND t.owner_user_id=${input.ownerUserId}::uuid AND t.visibility='private'))
          AND (subject.object_type<>'email_thread' OR EXISTS (SELECT 1 FROM public.email_thread mail
            WHERE mail.tenant_id=subject.tenant_id AND mail.id=subject.object_id AND
              ${mailboxReadSourcePredicate({ tenantId: 'mail.tenant_id', ownerUserId: 'mail.user_id', sourceAccountId: 'mail.source_account_id' }, input.ownerUserId)}))
        ORDER BY source_message_ref,unit_ref
      )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select(['source_message_ref', 'unit_ref', 'state', 'replacement_unit_ref', 'subject_ref'])
  return keysetPage({
    query,
    key: ['source_message_ref', 'unit_ref', 'state', 'replacement_unit_ref', 'subject_ref'],
    after,
  })
}
