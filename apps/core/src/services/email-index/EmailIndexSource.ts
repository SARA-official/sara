import { emailIndexClassificationAllowed } from './EmailIndexFolderPolicy'
import { sql, type RawBuilder } from 'kysely'
import { EMAIL_GATE_LANE_A_SETTINGS_KEY } from '../../config/emailLaneRepositoryConstants'
import { EMAIL_INDEX_INQUIRY_SHA256 } from './EmailIndexInquiry'
import { emailMessageCorrespondencePredicate, emailMessageProviderFlagsSql } from '../MailIdentityService'
import { mailboxProcessingSourcePredicate } from '../MailboxReadAccess'

export const EMAIL_INDEX_REFRESH_EGRESS_BLOCKED = 'EMAIL_INDEX_REFRESH_EGRESS_BLOCKED'

export type EmailIndexScope = { tenantId: string; userId: string }
export type EmailIndexQueryScope = {tenantId:string|RawBuilder<string>;userId:string|RawBuilder<string>}
export type EmailIndexSource = {
  id: string; source_hash: string; source_revision?: string|null; sender_kind: 'own_address'|'known_contact'|'mailing_list'|'auto_generated'|'unknown'
  direction?: string|null; verdict_source_registered?: boolean
  reply_to_differs?: boolean
  verdict_facts?: {
    object_ref_id: string | null
    thread_id: string | null
    sender_hidden: boolean
    answered: boolean
    reply_to: unknown
    carrier_owned: boolean
    carrier_domain_owned: boolean
    dmarc_aligned: boolean
    bulk_band: boolean
    distribution_list?: boolean
    machine_judgment_allowed?: boolean
    dkim_pass: boolean | null
    rspamd_score: number | null
    rspamd_action: string | null
    ready_for_work?: boolean
    refresh_jev_allowed?: boolean
    importance_correction?: 'high' | 'normal' | 'low' | null
    urgency_correction?: 'high' | 'normal' | 'low' | null
  }
  sender: string|null; sender_name: string|null; subject: string|null; body_head: string
  message_at: string|null; owner_address: string|null; recipient_count: number
  has_attachments: boolean; has_list_id: boolean; is_auto_generated: boolean
  body_source?: 'body_clean_text'|'body_text'|'body_html'|'snippet'|'none'
  body_source_chars?: number
  body_part?: { start_utf16: number; end_utf16: number; full_length_utf16: number }
}

// New arrivals are classified after gate completion. Historical access uses the
// existing selected-folder policy, including mail that never entered the gate.
export function emailIndexVerdictScope(cutoff: Date | null, newOnly = false) {
  const gated = sql`(m.direction='inbound' AND m.gate_state='done' AND m.gate_processed_at IS NOT NULL)`
  if (!cutoff) return gated
  const recent = sql`(${gated} AND COALESCE(m.received_at,m.sent_at)>=${cutoff})`
  if (newOnly) return recent
  return sql`(${recent} OR (m.direction IN ('inbound','outbound')
    AND COALESCE(m.received_at,m.sent_at)<${cutoff} AND ${emailIndexClassificationAllowed('m')}))`
}

export function emailSpamPlacementOrRejection(alias: string) {
  return sql<boolean>`COALESCE(${sql.ref(`${alias}.folder_role`)}='spam', false)
    OR COALESCE(${sql.ref(`${alias}.rspamd_action`)} IN ('reject','discard'), false)`
}

/** The first triage step sent the mail to spam. */
export function emailTriagedAsSpam(alias: string) {
  return sql<boolean>`lower(COALESCE(${sql.ref(`${alias}.flags`)}->'triage_step_a'->>'route',''))='spam'`
}

/** The latest gate decision of the mail set it aside or held it back. */
export function emailGateDroppedOrQuarantined(alias: string) {
  return sql<boolean>`COALESCE((SELECT q.gate_decision FROM public.email_qualification q
    WHERE q.tenant_id=${sql.ref(`${alias}.tenant_id`)} AND q.email_id=${sql.ref(`${alias}.id`)}
    ORDER BY q.processed_at DESC, q.created_at DESC, q.id DESC LIMIT 1
  ) IN ('drop','quarantine'), false)`
}

/** Mail that a filter recognized as spam, also where it only marked the mail in its header or subject and delivered it. */
export function emailRecognizedAsSpam(alias: string) {
  return sql<boolean>`(${emailSpamPlacementOrRejection(alias)} OR ${emailTriagedAsSpam(alias)}
    OR COALESCE(${sql.ref(`${alias}.rspamd_action`)} IN ('add header','rewrite subject') AND ${sql.ref(`${alias}.direction`)}<>'outbound', false))`
}

function refreshJevAllowed(cutoff: Date | null) {
  const arrived = sql`COALESCE(m.received_at,m.sent_at)`
  return sql<boolean>`COALESCE(
    m.gate_state='done' AND m.gate_processed_at IS NOT NULL
    ${cutoff ? sql`AND ${arrived}>${cutoff}` : sql``}
    AND ${arrived}>=statement_timestamp()-LEAST(7, COALESCE((
      SELECT CASE WHEN (settings.value->>'processing_lookback_days') ~ '^[1-9][0-9]{0,3}$'
        THEN (settings.value->>'processing_lookback_days')::int END
      FROM public.user_settings settings
      WHERE settings.tenant_id=m.tenant_id AND settings.user_id=m.user_id
        AND settings.key=${EMAIL_GATE_LANE_A_SETTINGS_KEY}
    ),7))*interval '1 day'
    AND NOT (${emailSpamPlacementOrRejection('m')})
    AND NOT (${emailTriagedAsSpam('m')})
    AND NOT (${emailGateDroppedOrQuarantined('m')}),
    false)`
}

// A clean-text repair changes the source revision, not the arrival date. A prior
// decision on old or excluded mail must not reopen background classification.
// The stale verdict still fails the current-revision check for downstream work.
export function emailIndexVerdictPending(cutoff: Date | null) {
  return sql`NOT EXISTS (
    SELECT 1 FROM public.email_index_classification c
    WHERE c.tenant_id=m.tenant_id AND c.user_id=m.user_id AND c.email_message_id=m.id
      AND ((m.direction='outbound' AND c.admission='relevant' AND c.admission_reason='outbound')
        OR (m.direction='inbound' AND c.admission IS NOT NULL
          AND c.source_revision IS DISTINCT FROM m.email_index_source_revision
          AND NOT ${refreshJevAllowed(cutoff)})
        OR (m.direction='inbound' AND c.source_revision IS NOT DISTINCT FROM m.email_index_source_revision
          AND ((c.admission IS NOT NULL AND c.stage_facts->'ready_for_work' IS DISTINCT FROM 'false'::jsonb)
            OR (c.class IS NULL AND c.next_retry_at>clock_timestamp())
            OR (c.stage_facts->'refresh_egress_blocked'='true'::jsonb AND NOT ${refreshJevAllowed(cutoff)}))))
  )`
}

export function emailIndexAiUsable(alias: string) {
  const m = (column: string) => sql.ref(`${alias}.${column}`)
  return sql<boolean>`(${emailMessageCorrespondencePredicate(alias)}
    AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id=${m('tenant_id')}
        AND policy.object_type='email_message' AND policy.object_id=${m('id')}
        AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL OR policy.visibility_scope NOT IN ('tenant','scope')))
    AND COALESCE(${m('flags')}->>'sensitivity',${m('provider_flags')}->>'sensitivity',${m('raw')}->>'sensitivity','normal')
      NOT IN ('private','confidential')
    AND NOT (COALESCE(${m('provider_flags')},'{}'::jsonb) @> '{"private":true}'::jsonb
      OR COALESCE(${m('provider_flags')},'{}'::jsonb) @> '{"is_private":true}'::jsonb
      OR COALESCE(${m('provider_flags')},'{}'::jsonb) @> '{"no_ai_usage":true}'::jsonb)
    AND NOT (COALESCE(${m('flags')},'{}'::jsonb) @> '{"private":true}'::jsonb
      OR COALESCE(${m('flags')},'{}'::jsonb) @> '{"is_private":true}'::jsonb
      OR COALESCE(${m('flags')},'{}'::jsonb) @> '{"no_ai_usage":true}'::jsonb))`
}

function emailIndexContactAiUsable() {
  return sql<boolean>`person.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id=person.tenant_id
      AND ref.object_type='contact' AND ref.object_id=person.id
      AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL OR ref.visibility_scope NOT IN ('tenant','scope')))`
}

export function emailIndexKnownAddresses(tenantId: EmailIndexQueryScope['tenantId']) {
  return sql<{ address: string | null }>`
    SELECT lower(btrim(point.value_norm)) AS address FROM public.contact_channel_link link
      JOIN public.contact_point point ON point.tenant_id=link.tenant_id AND point.id=link.contact_point_id
      JOIN public.person person ON person.tenant_id=link.tenant_id AND person.id=link.person_id
      WHERE link.tenant_id=${tenantId}::uuid AND link.type='email' AND link.valid_to IS NULL AND ${emailIndexContactAiUsable()}
    UNION SELECT lower(btrim(person.contacts->>'email')) FROM public.person person
      WHERE person.tenant_id=${tenantId}::uuid AND ${emailIndexContactAiUsable()}
    UNION SELECT lower(btrim(CASE WHEN jsonb_typeof(entry.value)='object' THEN
      COALESCE(entry.value->>'email',entry.value->>'value',entry.value->>'address') ELSE entry.value#>>'{}' END))
      FROM public.person person CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(person.contacts->'emails')='array' THEN person.contacts->'emails' ELSE '[]'::jsonb END) entry(value)
      WHERE person.tenant_id=${tenantId}::uuid AND ${emailIndexContactAiUsable()}`
}

export function emailIndexSenderHidden() {
  return sql`(EXISTS (SELECT 1 FROM public.email_sender_policy policy WHERE policy.tenant_id=m.tenant_id AND policy.user_id=m.user_id
    AND policy.is_active AND policy.action='deny' AND policy.sender_email_norm=m.from_email_norm)
    OR EXISTS (SELECT 1 FROM public.email_sender_domain_policy policy WHERE policy.tenant_id=m.tenant_id AND policy.user_id=m.user_id
      AND policy.is_active AND policy.action='deny' AND policy.domain_norm=split_part(m.from_email_norm,'@',2)
      AND NOT EXISTS (SELECT 1 FROM public.email_sender_policy exact_policy WHERE exact_policy.tenant_id=m.tenant_id AND exact_policy.user_id=m.user_id
        AND exact_policy.is_active AND exact_policy.sender_email_norm=m.from_email_norm)))`
}

/** Scope + current policy are checked again immediately before egress and before storing a result. */
export function emailIndexSources(scope: EmailIndexQueryScope, cutoff: Date | null, options: {ids?: (string|RawBuilder<string>)[]; limit?: number; pendingOnly?: boolean;classificationOnly?:boolean; verdict?: boolean; refreshAdmission?: boolean} = {}) {
  const headers=sql`CASE WHEN m.raw_headers IS NOT NULL AND m.raw_headers NOT IN ('{}'::jsonb,'[]'::jsonb)
    THEN m.raw_headers ELSE m.raw->'internetMessageHeaders' END`
  const listId=sql`CASE WHEN jsonb_typeof(${headers})='array' THEN EXISTS (
    SELECT 1 FROM jsonb_array_elements(${headers}) h WHERE lower(h->>'name')='list-id')
    WHEN jsonb_typeof(${headers})='object' THEN EXISTS (
      SELECT 1 FROM jsonb_each(${headers}) h WHERE lower(h.key)='list-id') ELSE false END`
  // Keep the complete canonical representation. HTML is available when plain/clean text is not;
  // snippet/none are explicit incomplete-source fallbacks, never an unmarked full body.
  const body=sql`CASE WHEN NULLIF(btrim(m.body_clean_text),'') IS NOT NULL THEN m.body_clean_text
    WHEN NULLIF(btrim(m.body_text),'') IS NOT NULL THEN m.body_text
    WHEN NULLIF(btrim(m.body_html),'') IS NOT NULL THEN m.body_html
    ELSE COALESCE(m.snippet,'') END`
  const bodySource=sql`CASE WHEN NULLIF(btrim(m.body_clean_text),'') IS NOT NULL THEN 'body_clean_text'
    WHEN NULLIF(btrim(m.body_text),'') IS NOT NULL THEN 'body_text'
    WHEN NULLIF(btrim(m.body_html),'') IS NOT NULL THEN 'body_html'
    WHEN NULLIF(btrim(m.snippet),'') IS NOT NULL THEN 'snippet' ELSE 'none' END`
  const senderKind=sql`CASE WHEN EXISTS (SELECT 1 FROM own_addresses own WHERE own.address=lower(btrim(m.from_email_norm))) THEN 'own_address'
        WHEN EXISTS (SELECT 1 FROM known_addresses known WHERE known.address=lower(btrim(m.from_email_norm))) THEN 'known_contact'
        WHEN ${listId} THEN 'mailing_list' WHEN m.is_auto_generated THEN 'auto_generated' ELSE 'unknown' END`
  const normalVerdictScope = emailIndexVerdictScope(cutoff)
  const verdictFacts = options.verdict ? sql`,
      jsonb_build_object(
        'object_ref_id', (SELECT o.id FROM public.object_ref o WHERE o.tenant_id=m.tenant_id
          AND o.object_type='email_message' AND o.object_id=m.id AND o.deleted_at IS NULL),
        'thread_id', m.thread_id,
        'sender_hidden', ${emailIndexSenderHidden()},
        'answered', (${emailMessageProviderFlagsSql('m')}->>'answered')='true',
        'reply_to', m.reply_to_addrs,
        'carrier_owned', EXISTS (SELECT 1 FROM own_addresses own WHERE own.address=lower(btrim(m.from_email_norm))),
        'carrier_domain_owned', EXISTS (SELECT 1 FROM (
          SELECT entry.value->>'state' AS state
          FROM public.tenant_settings settings
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(settings.value->'entries')='array'
            THEN settings.value->'entries' ELSE '[]'::jsonb END) WITH ORDINALITY entry(value,position)
          WHERE settings.tenant_id=m.tenant_id AND settings.key='workspace_own_identity'
            AND entry.value->>'kind'='domain' AND entry.value->>'state' IN ('own','not_own')
            AND jsonb_typeof(entry.value->'changed_at')='string'
            AND lower(btrim(entry.value->>'value'))=split_part(m.from_email_norm,'@',2)
          ORDER BY entry.position DESC LIMIT 1
        ) domain_role WHERE domain_role.state='own')
        AND NOT EXISTS (SELECT 1 FROM manual_roles role WHERE role.address=m.from_email_norm
          AND role.state IN ('not_own','test_sender')),
        'dmarc_aligned', COALESCE(qualification.auth_summary_json->'dmarc_aligned'='true'::jsonb,
          m.rspamd_symbols ? 'DMARC_POLICY_ALLOW', false),
        'bulk_band', CASE WHEN qualification.mailbox_context_json IS NULL THEN ${listId}
          ELSE COALESCE(qualification.mailbox_context_json->>'bulk_band'='bulk', false) END,
        -- IMAP intake stores parsed List-* headers as '[object Object]'. Rspamd read the original mail.
        'distribution_list', ${listId} OR COALESCE(m.rspamd_symbols ? 'MAILLIST', false),
        'machine_judgment_allowed', ${refreshJevAllowed(cutoff)},
        'dkim_pass', COALESCE((qualification.auth_summary_json->'dkim_pass') = 'true'::jsonb,
          CASE WHEN m.rspamd_symbols ? 'R_DKIM_ALLOW' THEN true END),
        'rspamd_score', m.rspamd_score,
        'rspamd_action', m.rspamd_action,
        'ready_for_work', COALESCE(${normalVerdictScope}, false),
        ${options.refreshAdmission ? sql`'refresh_jev_allowed', ${refreshJevAllowed(cutoff)},` : sql``}
        'importance_correction', correction.fields->>'importance',
        'urgency_correction', correction.fields->>'urgency'
      ) AS verdict_facts` : sql``
  // One id: let PostgreSQL push the sender condition into known_addresses instead of reading the
  // tenant's whole address book per call. Many ids or none keep the MATERIALIZED single evaluation.
  const knownAddressesMaterialization = options.ids?.length===1 ? sql`NOT MATERIALIZED` : sql`MATERIALIZED`
  // The one-id form is measured (generic plan: same row, blocks within 30 %) and goes out
  // as a named plan; forms with several or no ids are unmeasured and keep a plan per call.
  const marker = options.ids?.length===1 ? sql`/* named_plan:email_index_sources_v1 */` : sql`/* email_index_sources_v1 */`
  return sql<EmailIndexSource>`${marker} WITH manual_roles AS MATERIALIZED (
    SELECT DISTINCT ON (lower(btrim(entry.value->>'value'))) lower(btrim(entry.value->>'value')) AS address,entry.value->>'state' AS state
    FROM public.tenant_settings settings CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(settings.value->'entries')='array' THEN settings.value->'entries' ELSE '[]'::jsonb END)
      WITH ORDINALITY entry(value,position)
    WHERE settings.tenant_id=${scope.tenantId}::uuid AND settings.key='workspace_own_identity'
      AND entry.value->>'kind'='address' AND entry.value->>'state' IN ('own','not_own','test_sender')
      AND jsonb_typeof(entry.value->'changed_at')='string'
      AND (entry.value->>'user_id' IS NULL OR entry.value->>'user_id'=${scope.userId}::text)
    ORDER BY lower(btrim(entry.value->>'value')),entry.position DESC
  ), own_addresses AS MATERIALIZED (
    SELECT DISTINCT address FROM (
      SELECT lower(btrim(account_email)) AS address FROM public.integration_account
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND deleted_at IS NULL
      UNION SELECT lower(btrim(identity.identity_email_norm)) FROM public.mailbox_identity_profile identity
        JOIN public.integration_account account ON account.tenant_id=identity.tenant_id AND account.id=identity.source_account_id
        WHERE identity.tenant_id=${scope.tenantId}::uuid AND account.user_id=${scope.userId}::uuid
          AND account.deleted_at IS NULL AND identity.is_owned_reply_identity
      UNION SELECT lower(btrim(email)) FROM public.user_profiles WHERE tenant_id=${scope.tenantId}::uuid
        AND user_id=${scope.userId}::uuid AND is_active IS NOT FALSE
      UNION SELECT address FROM manual_roles WHERE state='own'
    ) identities WHERE address IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM manual_roles role WHERE role.address=identities.address AND role.state IN ('not_own','test_sender'))
  ), known_addresses AS ${knownAddressesMaterialization} (
    ${emailIndexKnownAddresses(scope.tenantId)}
  ), eligible AS MATERIALIZED (
    SELECT m.id,m.tenant_id,m.user_id,m.direction,m.from_email_norm AS sender,m.from_name AS sender_name,
      CASE WHEN m.direction='outbound' THEN EXISTS (SELECT 1 FROM public.object_ref o WHERE o.tenant_id=m.tenant_id
        AND o.object_type='email_message' AND o.object_id=m.id) ELSE false END AS verdict_source_registered,
      m.subject,COALESCE(m.received_at,m.sent_at)::text AS message_at,account.account_email AS owner_address,
      ${body} AS body_head,${bodySource} AS body_source,length(${body}) AS body_source_chars,
      CASE WHEN jsonb_typeof(m.to_addrs)='array' THEN jsonb_array_length(m.to_addrs) ELSE 0 END AS recipient_count,
      m.has_attachments,m.is_auto_generated,${listId} AS has_list_id,
      ${senderKind} AS sender_kind,m.email_index_source_revision AS source_revision,
      encode(sha256(convert_to(jsonb_build_array('email-index-v3-full-body-coverage',${EMAIL_INDEX_INQUIRY_SHA256}::text,m.subject,m.from_email_norm,m.from_name,m.to_addrs,m.has_attachments,
        COALESCE(m.received_at,m.sent_at),m.body_clean_text,m.body_text,m.body_html,m.snippet,m.is_auto_generated,${headers})::text,'UTF8')),'hex') AS hash_input${verdictFacts}
    FROM public.email_message m JOIN public.integration_account account
      ON account.tenant_id=m.tenant_id AND account.user_id=m.user_id AND account.id=m.source_account_id
    ${options.verdict ? sql`LEFT JOIN LATERAL (
      SELECT q.auth_summary_json, q.mailbox_context_json FROM public.email_qualification q
      WHERE q.tenant_id=m.tenant_id AND q.email_id=m.id
      ORDER BY q.processed_at DESC, q.created_at DESC, q.id DESC LIMIT 1
    ) qualification ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_object_agg(latest.field, latest.value) AS fields
      FROM (
        SELECT DISTINCT ON (feedback.field) feedback.field, feedback.value
        FROM public.email_classification_correction feedback
        WHERE feedback.tenant_id=m.tenant_id AND feedback.user_id=m.user_id
          AND feedback.email_id=m.id AND feedback.action='correct'
        ORDER BY feedback.field, feedback.created_at DESC, feedback.id DESC
      ) latest
    ) correction ON true` : sql``}
    WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
      AND account.deleted_at IS NULL AND account.status='active'
      AND ${options.refreshAdmission ? sql`m.direction='inbound'` :
        options.verdict ? normalVerdictScope : sql`COALESCE(m.received_at,m.sent_at)<${cutoff}`}
      AND m.deleted_at IS NULL AND ${emailIndexAiUsable('m')}
      AND ${mailboxProcessingSourcePredicate({tenantId:'m.tenant_id',ownerUserId:'m.user_id',sourceAccountId:'m.source_account_id'}, scope.userId, false)}
      ${options.verdict ? sql`AND (m.direction='inbound' OR NOT ${emailIndexSenderHidden()})`
        : sql`AND NOT ${emailIndexSenderHidden()}`}
      ${options.verdict && options.pendingOnly ? sql`AND ${emailIndexVerdictPending(cutoff)}` : sql``}
      ${!options.verdict && (options.pendingOnly??!options.ids) ? sql`AND NOT EXISTS (
        SELECT 1 FROM public.email_index_classification outbound
        WHERE outbound.tenant_id=m.tenant_id AND outbound.user_id=m.user_id
          AND outbound.email_message_id=m.id AND m.direction='outbound'
          AND outbound.admission='relevant' AND outbound.admission_reason='outbound'
      ) AND NOT EXISTS (
        SELECT 1 FROM public.email_index_classification c
        WHERE c.tenant_id=m.tenant_id AND c.user_id=m.user_id AND c.email_message_id=m.id
          AND m.email_index_source_revision IS NOT NULL
          AND c.source_revision=m.email_index_source_revision
          AND c.inquiry_version=${EMAIL_INDEX_INQUIRY_SHA256}
          AND c.sender_kind=${senderKind}
          AND c.source_owner_address IS NOT NULL AND account.account_email IS NOT NULL
          AND c.source_owner_address=account.account_email
          AND (m.direction IS DISTINCT FROM 'outbound' OR c.admission IS NOT NULL)
          AND (c.class IS NOT NULL OR c.next_retry_at>clock_timestamp())
      )` : sql``}
      ${options.classificationOnly ? sql`AND ${emailIndexClassificationAllowed('m')}` : sql``}
      ${options.ids ? sql`AND m.id IN (${sql.join(options.ids.map(id=>sql`${id}::uuid`))})` : sql``}
  ), hashed AS MATERIALIZED (
    SELECT eligible.*,encode(sha256(convert_to((hash_input||jsonb_build_array(sender_kind,owner_address))::text,'UTF8')),'hex') AS source_hash
    FROM eligible
  ) SELECT id,source_hash,source_revision,sender_kind,direction,verdict_source_registered,sender,sender_name,subject,body_head,body_source,body_source_chars,message_at,owner_address,
      recipient_count,has_attachments,has_list_id,is_auto_generated${options.verdict ? sql`,verdict_facts` : sql``} FROM hashed m
    ${!options.verdict && (options.pendingOnly??!options.ids) ? sql`WHERE NOT EXISTS (SELECT 1 FROM public.email_index_classification c
      WHERE c.tenant_id=${scope.tenantId}::uuid AND c.email_message_id=m.id AND c.user_id=${scope.userId}::uuid
        AND c.source_hash=m.source_hash AND (m.direction IS DISTINCT FROM 'outbound' OR c.admission IS NOT NULL)
        AND (c.class IS NOT NULL OR c.next_retry_at>clock_timestamp()))` : sql``}
    ORDER BY message_at,id LIMIT ${options.limit??500}`
}
