// Semantic email ranking only. The caller binds speaker_mail to the current source
// and passes the relevant chunk metadata. Keep all original-message checks here.
import { sql, type RawBuilder } from 'kysely'
import { emailMessageAiUsablePredicate } from '../MailIdentityService'
import { mailboxReadSourcePredicate } from '../MailboxReadAccess'

/**
 * Every quoted original must still be readable and unchanged. PostgreSQL accepts
 * noncanonical UUID spellings, while stored references use exact text identity.
 * Guard the cast, retain that text comparison, and keep the inner lookup correlated
 * with OFFSET 0 so an empty dependency list never triggers a mailbox-wide scan.
 */
export function speakerOriginalsAreCurrent(metadata: RawBuilder<unknown>, userId: string) {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(
      ${metadata}->'speaker_original_dependencies','[]'::jsonb)) dependency
    WHERE NOT EXISTS (
      SELECT 1 FROM public.email_message original_mail
      WHERE original_mail.tenant_id=speaker_mail.tenant_id AND original_mail.user_id=speaker_mail.user_id
        AND original_mail.source_account_id=speaker_mail.source_account_id
        AND original_mail.source_provider=speaker_mail.source_provider
        AND original_mail.id=CASE
          WHEN (dependency->>'id') COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (dependency->>'id')::uuid END
        AND original_mail.id::text=dependency->>'id' AND original_mail.deleted_at IS NULL
        AND ${emailMessageAiUsablePredicate('original_mail')}
        AND ${mailboxReadSourcePredicate({
          tenantId: 'original_mail.tenant_id',
          ownerUserId: 'original_mail.user_id',
          sourceAccountId: 'original_mail.source_account_id',
        }, userId)}
        AND encode(sha256(convert_to(COALESCE(original_mail.body_html,''),'UTF8')),'hex')=dependency->>'html_hash'
        AND encode(sha256(convert_to(COALESCE(original_mail.body_text,''),'UTF8')),'hex')=dependency->>'text_hash'
        AND original_mail.from_email_norm IS NOT DISTINCT FROM (dependency->>'author_email')
        AND original_mail.from_name IS NOT DISTINCT FROM (dependency->>'author_name')
        AND date_trunc('milliseconds',original_mail.sent_at) IS NOT DISTINCT FROM (dependency->>'sent_at')::timestamptz
        AND NOT EXISTS (SELECT 1 FROM public.email_thread original_thread
          WHERE original_thread.tenant_id=original_mail.tenant_id AND original_thread.id=original_mail.thread_id
            AND original_thread.deleted_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM public.object_ref original_thread_policy
          WHERE original_thread_policy.tenant_id=original_mail.tenant_id
            AND original_thread_policy.object_type='email_thread' AND original_thread_policy.object_id=original_mail.thread_id
            AND (original_thread_policy.no_ai_usage OR original_thread_policy.deleted_at IS NOT NULL))
      OFFSET 0
    )
  )`
}
