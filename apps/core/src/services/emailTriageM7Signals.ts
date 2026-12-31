import { hydrateEmailMessageRaw } from './EmailMessageRawService'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { connectorContactAiVisibilityPredicate } from '../connectors/ConnectorSourceAuthorization'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { readMailVerdictIntents } from './email-index/EmailVerdict'
import { emailSenderPolicyService } from './EmailSenderPolicyService'
import { emailMessageAiUsablePredicate, emailMessageKindSql, emailMessageOwnedReplySenderPredicate } from './MailIdentityService'
import { mailboxProcessingSourcePredicate } from './MailboxReadAccess'
import { extractContactAddresses, normalizeContactEmailAddress } from './retrieval/contactAddresses'
import { isConsumerMailDomain } from './senderDomainClassification'
import { emailReplyJudgmentSourceHash } from './EmailReplyJudgmentService'

export interface EmailM7Signals {
  sender_email: string | null
  contact_found: boolean
  prior_outbound: boolean
  non_bulk: boolean | null
  spam_score: number | null
  intent: string | null
  importance_score: number | null
  hidden: boolean
  fixed_relationship: string | null
  relationship_conflict: boolean
  relationship_evidence: unknown
  source_refs: string[]
  facts: Record<string, unknown>
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const relationship = (value: unknown): string | null =>
  typeof value === 'string' && ['customer', 'supplier', 'partner', 'private'].includes(value) ? value : null

function websiteHost(value: string | null): string | null {
  if (!value) return null
  try { return new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase() }
  catch { return null }
}

// The primary message, its thread, and all correspondence evidence retain live AI policy.
function readableMail(userId: string) {
  return sql<boolean>`${emailMessageAiUsablePredicate('em')}
    AND ${mailboxProcessingSourcePredicate({ tenantId: 'em.tenant_id', ownerUserId: 'em.user_id', sourceAccountId: 'em.source_account_id' }, userId, true)}
    AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked_thread
      WHERE blocked_thread.tenant_id=em.tenant_id AND blocked_thread.object_type='email_thread'
        AND blocked_thread.object_id=em.thread_id
        AND (blocked_thread.no_ai_usage OR blocked_thread.deleted_at IS NOT NULL))`
}

/** Persisted signals only. Caller supplies the already-authorized tenant and mailbox owner. */
export async function loadEmailM7Signals(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; emailId: string }
): Promise<EmailM7Signals> {
  const actor = getDatabaseTenantContext()
  if ((actor?.tenantId && actor.tenantId !== input.tenantId) || (actor?.userId && actor.userId !== input.userId)) {
    throw new Error('EMAIL_M7_ACTOR_MISMATCH')
  }
  const message = await db.selectFrom('email_message as em').selectAll('em')
    .where('em.tenant_id', '=', input.tenantId).where('em.user_id', '=', input.userId)
    .where('em.id', '=', input.emailId).where(readableMail(input.userId))
    .where(sql<boolean>`${emailMessageKindSql('em')}='received'`).executeTakeFirst()
  if (!message) throw new Error('EMAIL_M7_MESSAGE_NOT_READABLE')
  const senderPolicy = await emailSenderPolicyService.resolvePolicyForSender({ tenantId: input.tenantId, userId: message.user_id, fromAddr: message.from_addr })
  if (senderPolicy.action === 'deny') throw new Error('EMAIL_M7_SENDER_EXCLUDED')
  await hydrateEmailMessageRaw(db, input.tenantId, message)

  const normalizedSender = normalizeContactEmailAddress(message.from_email_norm)
  const sender = normalizedSender
    ?? await emailSenderPolicyService.resolveSenderEmail(message.from_addr)
  const [storedA, laneD, verdictRows] = await Promise.all([
    db.selectFrom('email_qualification').selectAll().where('tenant_id', '=', input.tenantId)
      .where('email_id', '=', input.emailId).orderBy('processed_at', 'desc').orderBy('created_at', 'desc').executeTakeFirst(),
    db.selectFrom('email_lane_d_result').selectAll().where('tenant_id', '=', input.tenantId)
      .where('email_id', '=', input.emailId).orderBy('processed_at', 'desc').orderBy('created_at', 'desc').limit(1).executeTakeFirst(),
    readMailVerdictIntents(db, input.tenantId, [input.emailId]),
  ])
  // A persisted result from an earlier gate run must not assert today's bulk/hidden state.
  const laneA = message.gate_state === 'done' && storedA?.config_hash === message.gate_config_hash ? storedA : null
  const bulk = record(laneA?.mailbox_context_json)
  const nonBulk = bulk.bulk_band === 'bulk' ? false
    : Array.isArray(bulk.bulk_signals) && Array.isArray(bulk.bulk_vetoes) && !bulk.bulk_vetoes.includes('disabled') ? true : null
  const storedVerdict = verdictRows[0]
  const verdict = storedVerdict?.user_id === input.userId ? storedVerdict.verdict : null

  // EXISTS is a lifetime proof, not a sample or a draft/direction heuristic. Match whole
  // normalized addresses and whole JSON address entries, across To/Cc/Bcc.
  const sent = sender ? await sql<{ id: string }>`
    SELECT em.id FROM public.email_message em
    WHERE em.tenant_id=${input.tenantId}::uuid AND em.user_id=${input.userId}::uuid
      AND em.id<>${input.emailId}::uuid AND ${readableMail(input.userId)}
      AND ${emailMessageKindSql('em')}='sent' AND ${emailMessageOwnedReplySenderPredicate('em')}
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(em.to_emails_norm)='array' THEN em.to_emails_norm ELSE '[]'::jsonb END ||
          CASE WHEN jsonb_typeof(em.cc_emails_norm)='array' THEN em.cc_emails_norm ELSE '[]'::jsonb END ||
          CASE WHEN jsonb_typeof(em.bcc_emails_norm)='array' THEN em.bcc_emails_norm ELSE '[]'::jsonb END ||
          CASE WHEN jsonb_typeof(em.to_addrs)='array' THEN em.to_addrs ELSE '[]'::jsonb END ||
          CASE WHEN jsonb_typeof(em.cc_addrs)='array' THEN em.cc_addrs ELSE '[]'::jsonb END ||
          CASE WHEN jsonb_typeof(em.bcc_addrs)='array' THEN em.bcc_addrs ELSE '[]'::jsonb END
        ) recipient(value)
        WHERE lower(btrim(COALESCE(recipient.value->>'email', recipient.value->>'address',
          CASE WHEN jsonb_typeof(recipient.value)='string' THEN recipient.value #>> '{}' END, '')))=${sender}
      ) LIMIT 1
  `.execute(db) : null

  type RelationshipRow = {
    contact_id: string; business_relationship: string | null; company_id: string | null
    relationship_type: string | null; website: string | null; contacts: unknown; employment_email: string | null
  }
  const contacts = sender ? await sql<RelationshipRow>`
    SELECT c.id AS contact_id, c.business_relationship, co.id AS company_id,
      co.relationship_type, co.website, co.contacts, cc.email AS employment_email
    FROM public.contact c
    LEFT JOIN public.contact_company cc ON cc.tenant_id=c.tenant_id AND cc.contact_id=c.id
      AND cc.is_current AND cc.ended_at IS NULL
    LEFT JOIN public.company co ON co.tenant_id=cc.tenant_id AND co.id=cc.company_id AND co.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.object_ref cr WHERE cr.tenant_id=co.tenant_id
        AND cr.object_type='company' AND cr.object_id=co.id AND (cr.no_ai_usage OR cr.deleted_at IS NOT NULL))
    WHERE c.tenant_id=${input.tenantId}::uuid AND c.deleted_at IS NULL
      AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'c.tenant_id', contactIdColumn: 'c.id' })}
      AND NOT EXISTS (SELECT 1 FROM public.object_ref cr WHERE cr.tenant_id=c.tenant_id
        AND cr.object_type IN ('contact','person') AND cr.object_id=c.id AND (cr.no_ai_usage OR cr.deleted_at IS NOT NULL))
      AND (EXISTS (SELECT 1 FROM public.contact_channel_link channel
        JOIN public.contact_point point ON point.tenant_id=channel.tenant_id AND point.id=channel.contact_point_id
        WHERE channel.tenant_id=c.tenant_id AND channel.person_id=c.id AND channel.type='email'
          AND channel.valid_to IS NULL AND NOT channel.ambiguous AND point.type='email' AND point.value_norm=${sender})
        OR lower(btrim(c.contacts->>'email'))=${sender}
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.contacts->'emails')='array'
          THEN c.contacts->'emails' ELSE '[]'::jsonb END) address(value)
          WHERE lower(btrim(COALESCE(address.value->>'value',address.value->>'email',address.value->>'address',
            CASE WHEN jsonb_typeof(address.value)='string' THEN address.value #>> '{}' END)))=${sender}))
  `.execute(db) : null

  const rows = contacts?.rows ?? []
  const senderHost = sender?.split('@')[1] ?? null
  const evidence = [...new Set(rows.map(row => row.contact_id))].map(contactId => {
    const contactRows = rows.filter(row => row.contact_id === contactId)
    const companies = contactRows.filter(row => row.company_id).map(row => {
      const hosts = [websiteHost(row.website), ...extractContactAddresses(row.contacts).map(address => address.split('@')[1])]
      const matches = Boolean(senderHost && !isConsumerMailDomain(senderHost) && hosts.some(host => host
        && (senderHost === host || senderHost.endsWith(`.${host}`))))
        || Boolean(sender && normalizeContactEmailAddress(row.employment_email) === sender)
      return { company_id: row.company_id!, relationship_type: row.relationship_type, domain_match: matches }
    })
    const matching = companies.filter(company => company.domain_match)
    const selected = matching.length ? matching : companies.length === 1 ? companies : []
    return { contact_id: contactId, business_relationship: contactRows[0].business_relationship,
      companies, selected_company_ids: selected.map(company => company.company_id),
      company_selection: matching.length ? 'sender_domain_or_employment_address' : companies.length === 1 ? 'sole_current_company' : 'no_unambiguous_company',
      relationships: [relationship(contactRows[0].business_relationship), ...selected.map(company => relationship(company.relationship_type))]
        .filter((value): value is string => value !== null) }
  })
  const relationships = [...new Set(evidence.flatMap(item => item.relationships))]
  const conflict = relationships.length > 1
  const refs = new Set([`email_message:${message.id}`])
  if (sent?.rows[0]) refs.add(`email_message:${sent.rows[0].id}`)
  for (const item of evidence) {
    refs.add(`contact:${item.contact_id}`)
    for (const company of item.companies) refs.add(`company:${company.company_id}`)
  }
  return {
    sender_email: sender, contact_found: evidence.length > 0, prior_outbound: Boolean(sent?.rows.length),
    non_bulk: nonBulk,
    spam_score: message.spam_state === 'done' ? finite(message.rspamd_score) : null,
    intent: verdict?.status === 'complete' ? verdict.intent : null,
    importance_score: laneD?.decision_status === 'complete' ? finite(laneD.importance_score) : null,
    hidden: laneA?.gate_decision === 'drop' || laneA?.gate_decision === 'quarantine',
    fixed_relationship: !conflict && relationships.length === 1 ? relationships[0] : null,
    relationship_conflict: conflict, relationship_evidence: evidence, source_refs: [...refs],
    facts: {
      source_hash: emailReplyJudgmentSourceHash(message),
      sender_policy: senderPolicy,
      source_provider: message.source_provider, source_account_id: message.source_account_id,
      source_user_id: message.user_id, sender_source: normalizedSender ? 'from_email_norm' : sender ? 'resolved_from_addr' : 'not_available',
      spam: { state: message.spam_state, score: message.rspamd_score, scanned_at: message.rspamd_scanned_at, source: 'email_message.rspamd_score' },
      gate: laneA ?? null, gate_result_current: Boolean(laneA), bulk_evidence: bulk,
      lane_d: laneD ?? null, mail_verdict: verdict,
      importance_source: laneD?.decision_status === 'complete' ? 'email_lane_d_result.importance_score' : 'not_available',
      importance_scope: 'latest_persisted_lane_d; no_current_configuration_or_full_mail_claim',
      intent_scope: verdict?.intent ? 'current_mail_verdict' : 'no_current_semantic_verdict',
      prior_outbound_scope: { window: 'lifetime', message_kind: 'sent', owned_sender: true,
        exact_recipient: true, matching_message_id: sent?.rows[0]?.id ?? null,
        source: 'email_message', sender_available: Boolean(sender) },
      relationship_source: 'contact.business_relationship/company.relationship_type',
      relationship_unknown_reason: relationships.length ? null : 'no_unambiguous_recorded_relationship',
      bulk_unknown_reason: nonBulk === null ? 'no_current_enabled_persisted_bulk_assessment' : null,
      hidden_unknown: !laneA,
    },
  }
}
