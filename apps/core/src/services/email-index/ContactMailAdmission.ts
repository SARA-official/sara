import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { mailboxProcessingSourcePredicate } from '../MailboxReadAccess'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { emailIndexAiUsable, emailIndexKnownAddresses, emailIndexVerdictScope, type EmailIndexScope } from './EmailIndexSource'
import { classifyInboundMail, emailIndexErrorCode, emailIndexStillWithheld, recordWithheldMail } from './EmailIndexSweeper'

/** Mails after the cutoff whose stored verdict says that the sender is no contact, although he is one now.
 * Each condition finds its own candidates over an index. Only these are checked. */
export function contactMailCandidates(scope: EmailIndexScope, cutoff: Date, policyIdentity: string, limit: number) {
  const mailbox = mailboxProcessingSourcePredicate({
    tenantId: 'm.tenant_id', ownerUserId: 'm.user_id', sourceAccountId: 'm.source_account_id',
  }, scope.userId, false)
  const notYetContact = sql`v.stage_facts->'sender_contact'='false'::jsonb`
  return sql<{ id: string }>`/* contact_mail_candidates_v1 */ WITH known AS MATERIALIZED (
      ${emailIndexKnownAddresses(scope.tenantId)}
    ), candidate AS MATERIALIZED (
      SELECT mail.id FROM known CROSS JOIN LATERAL (
          SELECT m.id FROM public.email_message m
          WHERE m.tenant_id=${scope.tenantId}::uuid AND m.from_email_norm=known.address AND m.deleted_at IS NULL
            AND COALESCE(m.received_at,m.sent_at,m.ingested_at)>=${cutoff} OFFSET 0
        ) mail
        JOIN public.email_index_classification v ON v.tenant_id=${scope.tenantId}::uuid AND v.email_message_id=mail.id
        WHERE v.relay_sender IS NULL AND ${notYetContact}
      UNION
      SELECT m.id FROM public.email_message m
        JOIN public.email_index_classification v ON v.tenant_id=m.tenant_id AND v.email_message_id=m.id
        JOIN known ON known.address=v.relay_sender
        WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid AND m.is_auto_generated
          AND (m.received_at>=${cutoff} OR (m.received_at IS NULL AND m.sent_at>=${cutoff}))
          AND v.source_revision IS NOT DISTINCT FROM m.email_index_source_revision AND ${notYetContact}
    )
    SELECT m.id FROM candidate JOIN public.email_message m ON m.tenant_id=${scope.tenantId}::uuid AND m.id=candidate.id
    WHERE m.user_id=${scope.userId}::uuid AND m.direction='inbound' AND m.deleted_at IS NULL
      AND ${emailIndexVerdictScope(cutoff, true)} AND ${emailIndexAiUsable('m')} AND ${mailbox}
      AND NOT ${emailIndexStillWithheld(scope.tenantId, policyIdentity)}
    ORDER BY m.id LIMIT ${limit}`
}

/** A saved contact changes how his mails are judged. The stored rows are the work list, so nothing is lost when a
 * process ends, and a mail leaves the list with its new verdict. A contact decides without a model: a mail that
 * would still need one is left to the regular sweep. */
export async function refreshContactMailAdmissions(
  db: Kysely<Database>, scope: EmailIndexScope, cutoff: Date, options: { signal?: AbortSignal; limit?: number } = {},
) {
  const policyIdentity = (await createSemanticSourceAdmissionService(db)
    .readEmailMessagePolicyIdentity({ tenantId: scope.tenantId })).hash
  const { rows } = await contactMailCandidates(scope, cutoff, policyIdentity, options.limit ?? 500).execute(db)
  let refreshed = 0
  for (const { id } of rows) {
    if (options.signal?.aborted) break
    try {
      if (await db.transaction().execute(trx => classifyInboundMail(trx, scope, id, cutoff, {
        refreshAdmission: true, signal: options.signal, pause: async () => true,
        onRefused: (mail, reason) => recordWithheldMail(trx, scope, policyIdentity, mail, reason),
      })) === 'classified') refreshed++
    } catch (error) {
      console.warn('Mail admission recalculation failed', { tenant_id: scope.tenantId, message_id: id, code: emailIndexErrorCode(error) })
    }
  }
  return { selected: rows.length, refreshed }
}
