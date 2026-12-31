import { sql } from 'kysely'
import { emailMessageCorrespondencePredicate, emailMessageProviderStateSql } from '../../services/MailIdentityService'
import { mailboxReadAccountPredicate } from '../../services/MailboxReadAccess'
import { mailAttachmentAssetPredicate, ownedMailAttachmentAssetPredicate } from '../../services/atomic-units/AtomicContextService'
import type { SearchActor } from './knowledgeOriginals'

// The native mail rows supply admission facts only. No subject, body, raw message or credential leaves the database.
export function originalRights({ tenantId, userId }: SearchActor) {
  const attachment = mailAttachmentAssetPredicate(sql`asset.id`, tenantId)
  const owned = ownedMailAttachmentAssetPredicate(sql`f.asset_id`, tenantId, userId, sql`ARRAY(SELECT id FROM mailboxes)`)
  return sql`
    refs AS MATERIALIZED (
      SELECT ref.tenant_id, ref.id, ref.object_type, ref.object_id, ref.source_version, ref.source_hash,
        ref.visibility_scope, ref.deleted_at, ref.no_ai_usage, ref.owner_user_id, ref.source_provider,
        ref.source_account_id, ref.updated_at, ref.creator_user_id, ref.source_external_id, ref.source_kind,
        ref.privacy_flags ->> 'ai_context_enabled' AS ai_context_enabled, ref.work_capture_owner_id
      FROM (
        SELECT subject AS id FROM selected UNION SELECT scope FROM selected
        UNION SELECT (source->>'ref')::uuid FROM selected CROSS JOIN LATERAL jsonb_array_elements(sources) source
      ) requested
      JOIN public.object_ref ref ON ref.tenant_id = ${tenantId}::uuid AND ref.id = requested.id
      WHERE NOT ref.no_ai_usage AND ref.deleted_at IS NULL AND ref.visibility_scope IN ('tenant','scope')
    ), mailboxes AS MATERIALIZED (
      SELECT a.id, a.user_id, a.status, a.account_email FROM public.integration_account a
      WHERE a.tenant_id = ${tenantId}::uuid AND ${mailboxReadAccountPredicate('a', userId, false)}
    ), mail_access AS MATERIALIZED (
      SELECT r.id, m.source_account_id, m.id AS message_id, NULL::uuid AS thread_id,
        NULL::uuid AS attachment_id, NULL::text AS mime, NULL::bigint AS bytes, false AS removed
      FROM refs r JOIN public.email_message m ON m.tenant_id = r.tenant_id AND m.id = r.object_id
        AND m.user_id = ${userId}::uuid WHERE r.object_type = 'email_message'
      UNION ALL
      SELECT r.id, t.source_account_id, NULL, t.id, NULL, NULL, NULL, false
      FROM refs r JOIN public.email_thread t ON t.tenant_id = r.tenant_id AND t.id = r.object_id
        AND t.user_id = ${userId}::uuid WHERE r.object_type = 'email_thread'
      UNION ALL
      SELECT r.id, a.source_account_id, a.email_message_id, NULL, a.id, lower(btrim(a.mime_type)), a.size_bytes,
        (a.deleted_at IS NOT NULL OR a.sync_state = 'tombstoned')
      FROM refs r JOIN public.email_attachment a ON a.tenant_id = r.tenant_id AND a.id = r.object_id
        AND a.user_id = ${userId}::uuid WHERE r.object_type = 'email_attachment'
    ), mail AS MATERIALIZED (
      SELECT access.id, jsonb_build_object(
        'tenantId', ${tenantId}::uuid, 'sourceObjectRefId', access.id, 'sourceAccountId', account.id,
        'sourceFamily', CASE WHEN access.thread_id IS NOT NULL THEN 'email_thread'
          WHEN access.attachment_id IS NOT NULL THEN 'email_attachment' ELSE 'email_message' END,
        'accountStatus', account.status, 'accountOwnerUserId', account.user_id, 'accountGone', false,
        'mailboxOwnedEmailNorms', ARRAY[account.account_email] || ARRAY(
          SELECT i.identity_email_norm FROM public.mailbox_identity_profile i
          WHERE i.tenant_id = ${tenantId}::uuid AND i.source_account_id = account.id AND i.is_owned_reply_identity),
        'externalContainerIds', ARRAY(
          SELECT DISTINCT c.id
          FROM (
            SELECT access.message_id AS id WHERE access.message_id IS NOT NULL
            UNION ALL
            SELECT tm.id FROM public.email_message tm
            WHERE tm.tenant_id = ${tenantId}::uuid AND tm.thread_id = access.thread_id AND tm.source_account_id = account.id
          ) messages
          JOIN public.email_message_container link ON link.email_message_id = messages.id
          JOIN public.external_container c ON c.tenant_id = ${tenantId}::uuid AND c.id = link.external_container_id
            AND c.source_account_id = account.id AND c.product = 'mail' AND c.deleted_at IS NULL),
        'direction', CASE WHEN t.id IS NOT NULL THEN t.last_direction ELSE m.direction END,
        'occurredAt', coalesce(t.last_message_at, m.sent_at, m.received_at, m.ingested_at),
        'senderEmailNorms', CASE WHEN t.id IS NULL THEN jsonb_build_array(m.from_email_norm)
          ELSE to_jsonb(ARRAY[t.last_sender] || ARRAY(SELECT p.email_norm FROM public.thread_participant p
            WHERE p.thread_id = t.id AND p.role = 'sender')) END,
        'recipientEmailNorms', CASE WHEN t.id IS NULL THEN coalesce(m.to_emails_norm,'[]'::jsonb)
          || coalesce(m.cc_emails_norm,'[]'::jsonb) || coalesce(m.bcc_emails_norm,'[]'::jsonb)
          ELSE to_jsonb(ARRAY(SELECT p.email_norm FROM public.thread_participant p
            WHERE p.thread_id = t.id AND p.role IS DISTINCT FROM 'sender')) END,
        'sourceDeleted', CASE WHEN t.id IS NOT NULL THEN t.deleted_at IS NOT NULL OR t.sync_state = 'tombstoned'
          ELSE m.deleted_at IS NOT NULL OR ${emailMessageProviderStateSql('m')} = 'deleted'
            OR m.sync_state = 'tombstoned' OR parent.deleted_at IS NOT NULL OR access.removed END,
        'sourceNoAiUsage', coalesce(parent.no_ai_usage, false),
        'excludedFromLiveCorrespondence', CASE WHEN m.id IS NULL THEN false ELSE
          (${emailMessageCorrespondencePredicate('m', { includeDeleted: true })}) IS NOT TRUE OR
          ${emailMessageProviderStateSql('m')} = 'deleted' END,
        'contentUnavailable', (access.message_id IS NOT NULL AND m.id IS NULL) OR (access.thread_id IS NOT NULL AND t.id IS NULL),
        'attachment', CASE WHEN access.attachment_id IS NOT NULL THEN jsonb_build_object(
          'parentMessageId', access.message_id, 'parentMessageObjectRefId', parent.id,
          'mimeType', nullif(access.mime,''), 'sizeBytes', access.bytes) END
      ) AS email
      FROM mail_access access JOIN mailboxes account ON account.id = access.source_account_id
      LEFT JOIN public.email_message m ON m.tenant_id = ${tenantId}::uuid AND m.id = access.message_id
        AND m.source_account_id = access.source_account_id
      LEFT JOIN public.email_thread t ON t.tenant_id = ${tenantId}::uuid AND t.id = access.thread_id
        AND t.source_account_id = access.source_account_id
      LEFT JOIN public.object_ref parent ON access.attachment_id IS NOT NULL AND parent.tenant_id = m.tenant_id
        AND parent.object_type = 'email_message' AND parent.object_id = m.id
    ), files AS MATERIALIZED (
      SELECT ref.id, asset.id AS asset_id, ${attachment} AS attached
      FROM refs ref
      LEFT JOIN public.asset_versions v ON ref.object_type = 'asset_version' AND v.id = ref.object_id
      JOIN public.assets asset ON asset.tenant_id = ref.tenant_id
        AND asset.id = CASE ref.object_type WHEN 'asset' THEN ref.object_id ELSE v.asset_id END
      WHERE ref.object_type IN ('asset', 'asset_version')
    ), file_access AS (
      SELECT f.id, f.attached, (NOT f.attached OR ${owned}) AS allowed
      FROM files f
    ), objects AS (
      SELECT ref.*, (thread.visibility = 'tenant' OR file.attached) AS opened,
        (mail.id IS NOT NULL OR file.allowed IS TRUE) AS mail_access, mail.email,
        thread.owner_user_id AS thread_owner, to_jsonb(form) AS form,
        CASE WHEN message.id IS NOT NULL AND thread.id IS NOT NULL THEN jsonb_build_object(
          'role', message.role, 'aiContextEnabled', message.ai_context_enabled, 'occurredAt', message.created_at,
          'ownerUserId', thread.owner_user_id, 'deleted', message.deleted_at IS NOT NULL) END AS chat
      FROM refs ref
      LEFT JOIN mail ON mail.id = ref.id
      LEFT JOIN file_access file ON file.id = ref.id
      LEFT JOIN public.chat_messages message ON ref.object_type = 'chat_message' AND message.id = ref.object_id
      LEFT JOIN public.agent_session_run run ON ref.object_type = 'chat_run' AND run.tenant_id = ref.tenant_id AND run.id = ref.object_id
      LEFT JOIN public.chat_turn turn ON turn.tenant_id = ref.tenant_id
        AND turn.id = CASE ref.object_type WHEN 'chat_turn' THEN ref.object_id WHEN 'chat_run' THEN run.chat_turn_id END
      LEFT JOIN public.chat_threads thread ON thread.tenant_id = ref.tenant_id AND thread.id =
        CASE ref.object_type WHEN 'chat_thread' THEN ref.object_id WHEN 'chat_message' THEN message.thread_id ELSE turn.thread_id END
      LEFT JOIN public.source_text_segment form ON ref.object_type = 'owner_form_input'
        AND ref.owner_user_id = ${userId}::uuid AND ref.creator_user_id = ${userId}::uuid
        AND form.tenant_id = ref.tenant_id AND form.id = ref.object_id AND form.object_ref_id = ref.id
    )`
}
