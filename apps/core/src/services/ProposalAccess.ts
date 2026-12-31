import { sql, type RawBuilder } from 'kysely'
import { calendarEventActiveSql } from './CalendarOwnerSettings'
import { emailMessageAiUsablePredicate } from './MailIdentityService'
import { mailboxSourcePredicate } from './MailboxReadAccess'
import { chatThreadReadableBy } from './ProactivePrivacy'

// Source keys in older proposal JSON are text. Never cast a non-UUID reference or scan IDs as text.
export function proposalSourceId(value: RawBuilder<unknown>) {
  return sql`CASE WHEN (${value}) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (${value})::uuid END`
}

export function proposalChatReadable(
  tenantId: RawBuilder<unknown>, type: RawBuilder<unknown>, id: RawBuilder<unknown>,
  userId: string | null | undefined
) {
  const threadAccess = userId
    ? chatThreadReadableBy('proposal_thread', userId)
    : sql`proposal_thread.visibility = 'tenant'`
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.chat_threads proposal_thread
    WHERE proposal_thread.tenant_id = ${tenantId}
      AND proposal_thread.id = CASE WHEN ${type} = 'chat_message' THEN (
        SELECT msg.thread_id FROM public.chat_messages msg
        WHERE msg.id = ${id} AND msg.deleted_at IS NULL AND msg.ai_context_enabled
          AND msg.superseded_by_message_id IS NULL
      ) ELSE ${id} END
      AND ${threadAccess}
      AND NOT EXISTS (SELECT 1 FROM public.object_ref hidden
        WHERE hidden.tenant_id = proposal_thread.tenant_id
          AND ((hidden.object_type = 'chat_thread' AND hidden.object_id = proposal_thread.id)
            OR (hidden.object_type = 'chat_message' AND hidden.object_id = ${id}))
          AND (hidden.no_ai_usage OR hidden.deleted_at IS NOT NULL))
  )`
}

/** Shared proposals stay shared. Check both persisted source representations in the same statement. */
export function proposalSourceAccess(
  userId: string | null | undefined, options: { write?: boolean; sharedChat?: boolean } = {}
) {
  const actor = userId ?? null
  const canReadMail = actor && !options.sharedChat
    ? mailboxSourcePredicate(options.write ? 'processing' : 'reading', {
        tenantId: 'proposal_mail.tenant_id', ownerUserId: 'proposal_mail.user_id',
        sourceAccountId: 'proposal_mail.source_account_id',
      }, actor, !options.write)
    : sql`FALSE`
  const key = proposalSourceId(sql`origin.key`)
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM (VALUES
      (ai_proposal.performance_metrics->>'source_entity_type',
       ai_proposal.performance_metrics->>'source_entity_id',
       ai_proposal.performance_metrics->>'source_feature',
       ai_proposal.performance_metrics->>'source_route',
       ai_proposal.performance_metrics->>'source_user_id'),
      (coalesce(ai_proposal.plan #>> '{source,source_entity_type}', ai_proposal.plan #>> '{source,source_type}'),
       coalesce(ai_proposal.plan #>> '{source,source_entity_id}', ai_proposal.plan #>> '{source,source_id}'),
       ai_proposal.plan #>> '{source,source_feature}', ai_proposal.plan #>> '{source,source_route}',
       ai_proposal.plan #>> '{source,user_id}')
    ) AS origin(kind, key, feature, route, producer)
    WHERE (CASE
      WHEN origin.kind IN ('mail','email','email_message','email_thread','email_attachment')
        OR origin.feature = 'mails' THEN EXISTS (
        SELECT 1 FROM public.email_message proposal_mail
        WHERE proposal_mail.tenant_id = ai_proposal.tenant_id
          AND ((origin.kind = 'email_thread' AND proposal_mail.thread_id = ${key})
            OR (origin.kind IS DISTINCT FROM 'email_thread' AND proposal_mail.id =
              CASE WHEN origin.kind = 'email_attachment' THEN (
                SELECT attachment.email_message_id FROM public.email_attachment attachment
                WHERE attachment.tenant_id = ai_proposal.tenant_id AND attachment.id = ${key}
                  AND attachment.deleted_at IS NULL)
              ELSE ${key} END))
          AND ${emailMessageAiUsablePredicate('proposal_mail')} AND ${canReadMail}
          AND (origin.route IS DISTINCT FROM '/feed' OR proposal_mail.user_id = ${actor}::uuid)
      )
      WHEN origin.kind IN ('chat_thread','chat_message','chat') OR origin.feature = 'chat'
        THEN ${proposalChatReadable(sql`ai_proposal.tenant_id`, sql`origin.kind`, key, actor)}
      WHEN origin.kind = 'calendar_event' THEN EXISTS (
        SELECT 1 FROM public.calendar_event proposal_event
        WHERE proposal_event.tenant_id = ai_proposal.tenant_id AND proposal_event.id = ${key}
          AND proposal_event.user_id = ${actor}::uuid AND proposal_event.deleted_at IS NULL
          AND ${calendarEventActiveSql('proposal_event')}
      )
      ELSE TRUE END) IS NOT TRUE
      OR ((origin.feature = 'autonomy' OR origin.route = '/feed') AND (
        (origin.producer IS NOT NULL AND origin.producer IS DISTINCT FROM ${actor}::text)
        OR (origin.producer IS NULL AND coalesce(origin.kind, '') NOT IN ('email_message','calendar_event')
          AND NOT EXISTS (SELECT 1 FROM public.prepared_feed_item item
          WHERE item.tenant_id = ai_proposal.tenant_id AND item.user_id = ${actor}::uuid
            AND item.hat_id = ai_proposal.hat_id AND item.source_type = origin.kind
            AND item.source_id = ${key}))))
  )`
}
