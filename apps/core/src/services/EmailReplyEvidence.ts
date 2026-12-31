import { sql, type RawBuilder } from 'kysely'
import {
  emailMessageOwnedReplySenderPredicate,
  emailMessageKindSql,
  emailMessageProviderStateSql,
  emailMessageProviderFlagsSql,
  emailMessageInReplyToSql,
  emailMessageReferencesSql,
} from './MailIdentityService'

/** One evidence vocabulary for live reads, prepared metadata and thread/workstream state. */
export type EmailReplyEvidenceState =
  | 'confirmed'
  | 'probable'
  | 'forwarded'
  | 'resolved'
  | 'not_assessed'
  | 'no_evidence'
  | 'not_applicable'

export interface EmailReplyEvidence {
  state: EmailReplyEvidenceState
  display_state:string|null
  reason: string
  /** An RFC Message-ID, never a provider API id or SARA row id. */
  reply_ref: string | null
  reply_message_ref: string | null
  replied_at: string | null
  forwarded_to: unknown
  judgment_state: 'required' | 'resolved' | 'unassessed' | null
  judgment_reason: 'thanks' | 'absence' | 'bulk' | null
  judgment_ref: string | null
  coverage: { scope: 'currently_authorized_stored_correspondence'; complete: boolean }
}

/**
 * The same "sent and not deleted" as the kind and state above, written exactly like the partial index of
 * sent mails (idx_email_message_sent_reply_candidates_v1). In any other form PostgreSQL read every mail of
 * the period, once per mailbox.
 */
function storedSentMail(alias: string) {
  const m = (column: string) => sql.ref(`${alias}.${column}`)
  const kind = sql`public.email_message_effective_kind_v1(${m('message_kind')},${m('direction')},${m('flags')},${m('raw')},${m('folder_role')},
    CASE ${m('source_provider')} WHEN 'sara'::public.provider_enum THEN 'sara'::text WHEN 'google'::public.provider_enum THEN 'google'::text
      WHEN 'microsoft'::public.provider_enum THEN 'microsoft'::text WHEN 'imap'::public.provider_enum THEN 'imap'::text ELSE NULL::text END)`
  return sql<boolean>`(${kind}='sent' AND public.email_message_effective_provider_state_v1(${m('provider_state')},${m('deleted_at')},
    ${m('flags')},${m('raw')},${m('folder_role')},${kind})<>'deleted')`
}

/** Canonical reply inputs decoded once for a multi-message read, without retaining bodies/raw. */
export function emailReplyCandidateProjectionSql(authorizedMessages: RawBuilder<unknown>, asOf: Date,
  earliestReplyAt?: RawBuilder<unknown>, baseMessages?: RawBuilder<unknown>): RawBuilder<unknown> {
  // Restrict the rich projection to a conservative superset of replies relevant to this page.
  // The exact matcher below still decides chain/recipient/time/owner evidence. Both valid base
  // RFC ids stay eligible here, so the filter cannot lose a cross-account RFC reply.
  const candidates = baseMessages ? sql`WITH reply_page_keys AS MATERIALIZED (
      SELECT base.source_account_id,base.thread_id,
        CASE WHEN btrim(COALESCE(base.message_id_header,''),' <>') ~ '^[^[:space:]<>]+@[^[:space:]<>]+$'
          THEN btrim(base.message_id_header,' <>') END AS header_id,
        CASE WHEN btrim(COALESCE(base.internet_message_id,''),' <>') ~ '^[^[:space:]<>]+@[^[:space:]<>]+$'
          THEN btrim(base.internet_message_id,' <>') END AS internet_id
      FROM (${baseMessages}) base
    ), reply_page_rfc_ids AS MATERIALIZED (
      SELECT header_id AS rfc_id FROM reply_page_keys WHERE header_id IS NOT NULL
      UNION SELECT internet_id AS rfc_id FROM reply_page_keys WHERE internet_id IS NOT NULL
    )
    SELECT candidate.* FROM (${authorizedMessages}) candidate
    WHERE candidate.sent_at > ${earliestReplyAt??sql`'-infinity'::timestamptz`}
      AND ${emailMessageKindSql('candidate')}='sent' AND candidate.sent_at<=${asOf}::timestamptz
      AND ${storedSentMail('candidate')}
      AND ((candidate.source_account_id,candidate.thread_id) IN (
        SELECT source_account_id,thread_id FROM reply_page_keys)
        OR btrim(COALESCE(${emailMessageInReplyToSql('candidate')},''),' <>') IN (SELECT rfc_id FROM reply_page_rfc_ids)
        OR EXISTS (SELECT 1 FROM unnest(COALESCE(${emailMessageReferencesSql('candidate')},'{}'::text[])) header(value)
          WHERE btrim(header.value,' <>') IN (SELECT rfc_id FROM reply_page_rfc_ids)))
    OFFSET 0` : authorizedMessages
  return sql`SELECT candidate.id,candidate.tenant_id,candidate.user_id,candidate.source_account_id,
    candidate.thread_id,candidate.sent_at,candidate.message_id_header,candidate.internet_message_id,
    candidate.to_emails_norm,candidate.to_addrs,candidate.deleted_at,candidate.superseded_by_message_id,
    ${emailMessageKindSql('candidate')} AS reply_kind,
    ${emailMessageProviderStateSql('candidate')} AS reply_provider_state,
    ${emailMessageInReplyToSql('candidate')} AS reply_in_reply_to,
    ${emailMessageReferencesSql('candidate')} AS reply_references,
    ${emailMessageOwnedReplySenderPredicate('candidate')} AS reply_owned_sender
    FROM (${candidates}) candidate
    WHERE candidate.sent_at > ${earliestReplyAt??sql`'-infinity'::timestamptz`}
      AND ${emailMessageKindSql('candidate')}='sent' AND candidate.sent_at<=${asOf}::timestamptz`
}

/**
 * `authorizedMessages` is supplied by the existing caller's mailbox/tenant/AI policy read. The
 * builder adds provenance and kind checks but never broadens that authority. Confirmed RFC
 * chains can cross a user's accounts; thread/time/recipient similarity stays merely probable.
 * Missing sync/assessment evidence never creates an obligation to reply. Non-applicable base
 * kinds skip candidate/judgment work rather than computing evidence that cannot apply.
 */
export function emailReplyEvidenceSql(input: {
  messageAlias: string
  authorizedMessages: RawBuilder<unknown>
  asOf?: Date
  coverageComplete?: boolean
  /** The caller checked the complete authorized stored reply population for these delivered
   * messages. No observed reply is local evidence only, not provider-wide absence or an
   * obligation to answer. Other readers retain the existing unassessed default. */
  assessStoredCorrespondence?: boolean
  /** Only for the canonical projection above, materialized once by a multi-message caller. */
  normalizedReplyColumns?: boolean
  /** Canonical per-page base decoding may be materialized once by the same caller. */
  baseMetadata?: { kind: RawBuilder<unknown>; providerFlags: RawBuilder<unknown> }
  /** Explicit inverse proof for 'has the counterpart replied to my sent message?'. */
  replyDirection?: 'owner' | 'counterparty'
}): RawBuilder<EmailReplyEvidence> {
  const inverse=input.replyDirection==='counterparty'
  const baseKind=inverse?'sent':'received', replyKind=inverse?'received':'sent'
  const m = (column: string) => column==='message_kind'
    ? (input.normalizedReplyColumns ? sql`reply_base.kind` : emailMessageKindSql(input.messageAlias))
    :column==='provider_flags'
      ? (input.normalizedReplyColumns ? sql`reply_base.provider_flags` : emailMessageProviderFlagsSql(input.messageAlias))
    :sql.ref(`${input.messageAlias}.${column}`)
  const rfcId = (header:RawBuilder<unknown>,fallback:RawBuilder<unknown>) => sql`COALESCE(
    CASE WHEN btrim(COALESCE(${header},''),' <>') ~ '^[^[:space:]<>]+@[^[:space:]<>]+$'
      THEN btrim(${header},' <>') END,
    CASE WHEN btrim(COALESCE(${fallback},''),' <>') ~ '^[^[:space:]<>]+@[^[:space:]<>]+$'
      THEN btrim(${fallback},' <>') END)`
  const messageId = rfcId(m('message_id_header'),m('internet_message_id'))
  const sentId = rfcId(sql`reply.message_id_header`,sql`reply.internet_message_id`)
  const answered = inverse?sql<boolean>`FALSE`:sql<boolean>`(COALESCE(${m('provider_flags')}->>'answered','false')='true'
    OR COALESCE(${m('provider_flags')}->>'last_verb_executed','') IN ('102','103')
    OR COALESCE(${m('flags')}->>'answered','false')='true'
    OR COALESCE(${m('flags')}->>'isAnswered','false')='true')`
  const forwarded = inverse?sql<boolean>`FALSE`:sql<boolean>`(COALESCE(${m('provider_flags')}->>'forwarded','false')='true'
    OR COALESCE(${m('provider_flags')}->>'last_verb_executed','')='104')`
  const chain = sql<boolean>`(${messageId} ~ '^[^[:space:]<>]+@[^[:space:]<>]+$' AND (
    btrim(COALESCE(${input.normalizedReplyColumns?sql`reply.reply_in_reply_to`:emailMessageInReplyToSql('reply')}, ''), ' <>') = ${messageId}
    OR (NOT ${forwarded} AND EXISTS (SELECT 1 FROM unnest(COALESCE(${input.normalizedReplyColumns?sql`reply.reply_references`:emailMessageReferencesSql('reply')}, '{}'::text[])) header(value)
      WHERE btrim(header.value, ' <>') = ${messageId}))))`
  const recipient = sql<boolean>`(EXISTS (SELECT 1 FROM jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(reply.to_emails_norm)='array' THEN reply.to_emails_norm ELSE '[]'::jsonb END
    ) recipient(value) WHERE lower(recipient.value) = lower(${m('from_email_norm')}))
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(reply.to_addrs)='array' THEN reply.to_addrs ELSE '[]'::jsonb END
    ) recipient(value) WHERE lower(recipient.value->>'email')=lower(${m('from_email_norm')})))`
  const probable = sql<boolean>`(reply.source_account_id=${m('source_account_id')}
    AND reply.thread_id=${m('thread_id')} AND ${recipient})`
  const judgmentBodyHash=sql`md5(COALESCE(NULLIF(${m('body_clean_text')},''),${m('body_text')},'')
    || chr(10) || COALESCE(${m('subject')},''))`
  const coverage = sql`jsonb_build_object('scope','currently_authorized_stored_correspondence',
    'complete',${input.coverageComplete === true}::boolean)`
  // An explicit unassessed/revoked judgment remains unassessed. The opt-in absence result
  // applies only when no judgment exists and this caller actually searched stored replies.
  const noObservedReply = sql`(${inverse && input.coverageComplete === true} OR
    (${!inverse && input.assessStoredCorrespondence === true} AND judgment.id IS NULL))`
  return sql<EmailReplyEvidence>`(SELECT jsonb_build_object(
    'state', CASE WHEN ${m('message_kind')} IS DISTINCT FROM ${baseKind} THEN 'not_applicable'
      WHEN candidate.is_chain THEN 'confirmed' WHEN ${answered} THEN 'confirmed'
      WHEN ${forwarded} THEN 'forwarded' WHEN candidate.id IS NOT NULL THEN 'probable'
      WHEN judgment.revoked_at IS NOT NULL THEN 'not_assessed'
      WHEN judgment.state='resolved' THEN 'resolved' WHEN judgment.state='required' THEN 'no_evidence'
      WHEN ${noObservedReply} THEN 'no_evidence' ELSE 'not_assessed' END,
    'display_state',CASE WHEN ${m('message_kind')} IS DISTINCT FROM ${baseKind} THEN NULL
      WHEN candidate.is_chain OR ${answered} THEN 'beantwortet' WHEN ${forwarded} THEN 'weitergeleitet'
      WHEN candidate.id IS NOT NULL THEN 'wahrscheinlich beantwortet'
      WHEN judgment.revoked_at IS NOT NULL THEN 'noch nicht bewertet'
      WHEN judgment.state='resolved' THEN CASE judgment.reason WHEN 'thanks' THEN 'erledigt: Dank'
        WHEN 'absence' THEN 'erledigt: Abwesenheit' WHEN 'bulk' THEN 'erledigt: Rundmail' ELSE 'erledigt' END
      WHEN judgment.state='required' THEN 'Antwort nötig'
      WHEN ${noObservedReply} THEN 'kein Antwortbeleg' ELSE 'noch nicht bewertet' END,
    'reason', CASE WHEN ${m('message_kind')} IS DISTINCT FROM ${baseKind} THEN 'not_applicable_correspondence_direction'
      WHEN candidate.is_chain THEN 'rfc_message_id_chain' WHEN ${answered} THEN 'provider_answered_flag'
      WHEN ${forwarded} THEN 'provider_forwarded_flag' WHEN candidate.id IS NOT NULL THEN ${inverse?'same_account_thread_later_received_from_counterpart':'same_account_thread_later_sent_to_sender'}
      WHEN judgment.revoked_at IS NOT NULL THEN 'reply_judgment_revoked'
      WHEN judgment.state='resolved' THEN 'resolved_by_stored_judgment'
      WHEN judgment.state='required' THEN 'reply_required_by_stored_judgment'
      WHEN ${noObservedReply} THEN 'no_reply_in_observed_correspondence'
      ELSE 'reply_assessment_or_provider_coverage_missing' END,
    'reply_ref',CASE WHEN candidate.is_chain THEN candidate.rfc_id ELSE NULL END,
    'reply_message_ref',CASE WHEN candidate.id IS NOT NULL AND (candidate.is_chain OR (NOT ${answered} AND NOT ${forwarded}))
      THEN 'email_message:' || candidate.id::text ELSE NULL END,
    'replied_at',CASE WHEN candidate.id IS NOT NULL AND (candidate.is_chain OR (NOT ${answered} AND NOT ${forwarded})) THEN candidate.sent_at ELSE NULL END,
    'forwarded_to',NULL,
    'judgment_state',CASE WHEN judgment.revoked_at IS NOT NULL THEN 'unassessed' ELSE judgment.state END,
    'judgment_reason',CASE WHEN judgment.revoked_at IS NULL THEN judgment.reason END,
    'judgment_ref',CASE WHEN judgment.id IS NOT NULL THEN 'email_reply_judgment:'||judgment.id::text END,
    'coverage',${coverage})
    FROM ${input.normalizedReplyColumns
      ? sql`(SELECT ${input.baseMetadata?.kind ?? emailMessageKindSql(input.messageAlias)} AS kind,
          ${input.baseMetadata?.providerFlags ?? emailMessageProviderFlagsSql(input.messageAlias)} AS provider_flags OFFSET 0) reply_base`
      : sql`(SELECT 1) seed`} LEFT JOIN LATERAL (
      SELECT reply.id, reply.sent_at, ${chain} AS is_chain,
        CASE WHEN ${sentId} ~ '^[^[:space:]<>]+@[^[:space:]<>]+$' THEN '<' || ${sentId} || '>' ELSE NULL END AS rfc_id
      FROM (${input.authorizedMessages}) reply
      WHERE ${m('message_kind')}=${baseKind}
        AND reply.tenant_id=${m('tenant_id')} AND reply.user_id=${m('user_id')}
        AND ${input.normalizedReplyColumns?sql`reply.reply_kind`:emailMessageKindSql('reply')}=${replyKind}
        AND ${input.normalizedReplyColumns?sql`reply.reply_provider_state`:emailMessageProviderStateSql('reply')} IS DISTINCT FROM 'deleted'
        AND ${inverse?sql`TRUE`:input.normalizedReplyColumns?sql`reply.reply_owned_sender`:emailMessageOwnedReplySenderPredicate('reply')} AND reply.deleted_at IS NULL AND reply.superseded_by_message_id IS NULL
        AND reply.id<>${m('id')} AND reply.sent_at>${inverse?sql`COALESCE(${m('sent_at')},${m('received_at')})`:sql`COALESCE(${m('received_at')},${m('sent_at')})`}
        AND reply.sent_at<=${input.asOf ?? new Date()}::timestamptz
        AND (${chain} OR ${probable})
      ORDER BY (${chain}) DESC,reply.sent_at ASC,reply.id ASC LIMIT 1
    ) candidate ON TRUE
    LEFT JOIN LATERAL (
      SELECT decision.id,decision.state,decision.reason,decision.revoked_at
      FROM public.email_reply_judgment decision
      WHERE ${!inverse} AND ${m('message_kind')}=${baseKind}
        AND decision.tenant_id=${m('tenant_id')} AND decision.user_id=${m('user_id')}
        AND decision.email_id=${m('id')} AND (
          (decision.source='model' AND decision.source_hash=${judgmentBodyHash})
          OR (decision.source='provider_header' AND decision.evidence->>'content_hash'=${judgmentBodyHash}
            AND decision.evidence->'raw_headers' IS NOT DISTINCT FROM COALESCE(${m('raw_headers')},'null'::jsonb)))
      ORDER BY decision.created_at DESC,decision.id DESC LIMIT 1
    ) judgment ON TRUE)`
}

/** Compatibility projection; probable evidence must never masquerade as a confirmed reply. */
export function emailReplyLegacyStateSql(evidence: RawBuilder<unknown>): RawBuilder<string> {
  return sql<string>`CASE ${evidence}->>'state' WHEN 'confirmed' THEN 'replied_after_confirmed'
    WHEN 'no_evidence' THEN 'no_reply_detected' WHEN 'not_applicable' THEN 'not_applicable'
    ELSE 'unknown_insufficient_coverage' END`
}
