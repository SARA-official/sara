import { mailVerdictIntentSql, mailVerdictMatchesCurrentRevision, type MailVerdictIntent } from './email-index/EmailVerdict'
import { mailAssessmentKnowledgeCount } from '../db/repositories/atomicUnitMailSelectors'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { SYNCED_MAIL_PROVIDERS, emailMessageCorrespondencePredicate } from './MailIdentityService'
import { mailboxProcessingAccountPredicate } from './MailboxReadAccess'
import { KyselyEmailInboundGateVerdictReader, type MailLabel } from './atomic-units/EmailInboundGateVerdictReader'
import { countSenderSignals, readSenderSignals, ownerSenderSummary, type SenderWeights } from './BSenderLearningService'
import { ContactCommunicationMetricsService } from './contacts/read/metrics/communicationMetrics'
import { ContactScopeError, resolveAuthorizedContactScopeForPrincipal } from './contacts/read/scope/AuthorizedContactScope'
import { normalizeContactEmailAddress } from './retrieval/contactAddresses'


export interface ProactiveMailAssessment {
  important: boolean | null
  urgent: boolean | null
  reason: string | null
  needs_decision: boolean | null
  due_at: string | null
  status: 'complete' | 'unavailable' | 'pending'
  info_sent: boolean
  owner_signals?: string
  sender_weight?: number
}
export interface ProactiveMailProcessing {
  precheck: { route: string | null; priority: string | null; trust: number | null; relevance: number | null;
    reasons: Array<{ code?: string; value?: unknown; [key: string]: unknown }>; authentication: Record<string, unknown> } | null
  spam: { score: number | null; required_score: number | null; action: string | null }
  deterministic: {
    importance_band: string | null
    importance_score: number | null
    urgency_band: string | null
    urgency_score: number | null
    relationship?: {
      sender_known?: boolean | null
      prior_inbound_count?: number | null
      prior_outbound_count?: number | null
      domain_inbound_count?: number | null
      domain_outbound_count?: number | null
      reciprocal_thread_count?: number | null
      current_thread_has_prior_outbound?: boolean | null
      last_outbound_at?: string | null
    }
  } | null
  intent: MailVerdictIntent | null
  semantic: { relevance: number | null; route: string | null } | null
  triage_priority: number | null
  feed: Record<string, unknown> | null
  knowledge_units: number
  corrections: Array<Record<string, unknown>>
  reply_judgment: Record<string, unknown> | null
  kind: string | null
  auto_generated: boolean
  own_sender: boolean
}

export interface ProactiveMailTier {
  tier: 1 | 2 | 3
  subclass: 'spam_or_precheck_drop' | 'newsletter_or_automated' | 'own_sent_copy' | 'impersonation_suspect' | null
  /** Independent of relevance: F1's presentation decision must not be inferred here. */
  hard_rejected: boolean
}

/** Stored exclusion labels keep mail out of automatic body reads; missing authentication alone never implies forgery. */
export function proactiveMailTier(row: {
  assessment?: ProactiveMailAssessment | null; processing?: ProactiveMailProcessing | null;
  direction?: 'inbound' | 'outbound' | null; mail_labels?: readonly MailLabel[]
}): ProactiveMailTier {
  const p = row.processing
  const a = row.assessment
  const assessed = a?.status === 'complete'
  const suspect = p?.precheck?.reasons.some(reason => reason.code === 'impersonation_suspect') === true
  const rejected = p?.spam.action === 'reject' || p?.spam.action === 'discard' ||
    p?.precheck?.route === 'quarantine' || row.mail_labels?.includes('quarantine') === true || suspect
  const labelled = Boolean(row.mail_labels?.length)
  const spam = labelled || rejected || p?.precheck?.route === 'drop'
  const bulk = p?.precheck?.reasons.some(reason => reason.code === 'bulk_band' &&
    typeof reason.value === 'object' && reason.value !== null && (reason.value as { band?: string }).band === 'bulk')
  // Stored intent stays a hint; only the experiment's header/bulk signals route tier 3.
  const automated = p?.auto_generated || bulk
  const own = row.direction === 'outbound' || p?.own_sender
  const subclass = suspect ? 'impersonation_suspect' : spam ? 'spam_or_precheck_drop'
    : automated ? 'newsletter_or_automated' : own && assessed ? 'own_sent_copy' : null
  const relevant = assessed && (a.important === true || a.urgent === true || a.needs_decision === true)
  // Preserve the experimentally checked normal/high-unassessed exception before bulk/own-copy.
  const precheckRelevant = !assessed && ['normal', 'high'].includes(p?.precheck?.priority ?? '')
  const tier = labelled ? 3 : relevant ? 1 : spam ? 3 : precheckRelevant ? (p?.precheck?.priority === 'high' ? 1 : 2)
    : automated || (own && assessed) ? 3 : 2
  return { tier, subclass, hard_rejected: rejected }
}

/** Stored explanations may contain role metadata; only that metadata is excluded. */
function withoutMailRoles(value: unknown): unknown {
  const excluded = /(?:^|_)(?:hat|hats|role|roles|agent|agents)(?:_|$)|recommended_agent/i
  if (Array.isArray(value)) return value.filter(item => !(item && typeof item === 'object' &&
    ['code', 'key', 'signal', 'type'].some(key => typeof item[key] === 'string' && excluded.test(item[key]))))
    .map(withoutMailRoles)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !excluded.test(key)).map(([key, entry]) => [key, withoutMailRoles(entry)]))
  return value
}

interface ProactiveMailAssessmentRow {
  id: string
  source_hash: string | null
  message_revision: string
  status: 'complete' | 'unavailable' | null
  important: boolean | null
  urgent: boolean | null
  reason: string | null
  needs_decision: boolean | null
  due_at: Date | string | null
  info_sent: boolean
  companion: boolean
  urgent_total: string | number
  sender: string | null
  owner_signals?: string
  sender_weight?: number
  header?: { sender: string; subject: string; received_at: string | null; sent_at: string | null;
    observed_at: string; direction: 'inbound' | 'outbound' | null; thread_ref: string }
  processing?: ProactiveMailProcessing
  mail_labels?: MailLabel[]
}

// Same live mailbox-grant and correspondence predicates as the canonical email reader.
// This selects header/pre-processing metadata only; body content still comes from canonical detail reads.
function proactiveMailAdmission(tenantId: string, userId: string) {
  return sql<boolean>`message.tenant_id=${tenantId}::uuid
    AND account.tenant_id=message.tenant_id AND account.id=message.source_account_id
    AND account.user_id=message.user_id AND account.deleted_at IS NULL
    AND account.provider IN (${sql.join(SYNCED_MAIL_PROVIDERS.map(provider => sql`${provider}`))})
    AND ${mailboxProcessingAccountPredicate('account', userId, true)}
    AND ${emailMessageCorrespondencePredicate('message')}
    AND NOT EXISTS (SELECT 1 FROM object_ref policy
      WHERE policy.tenant_id=message.tenant_id AND policy.object_type='email_message'
        AND policy.object_id=message.id AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))`
}

const proactiveMailOriginalAt = sql`COALESCE(message.received_at,message.sent_at,message.ingested_at)`

// Group the same stored labels as KyselyEmailInboundGateVerdictReader inside the
// existing count queries, without bringing archive message IDs into the capture.
const proactiveMailLabelJoin = sql`
  LEFT JOIN LATERAL (
    SELECT gate_decision FROM email_qualification
    WHERE tenant_id=message.tenant_id AND email_id=message.id
    ORDER BY processed_at DESC, created_at DESC LIMIT 1
  ) latest_qualification ON true
  CROSS JOIN LATERAL (
    SELECT array_remove(ARRAY[
      CASE WHEN message.folder_role='spam' OR message.flags #>> '{triage_step_a,route}'='spam'
        OR message.rspamd_action IN ('reject','discard') THEN 'spam' END,
      CASE WHEN message.gate_state='done' AND latest_qualification.gate_decision IN ('drop','quarantine')
        THEN latest_qualification.gate_decision::text END
    ]::text[], NULL) AS labels
  ) wake_labels`

type MailLabelCountRow = Partial<Record<`${MailLabel}_count`, string | number>>

function mailLabelCountColumns(scope = sql<boolean>`true`) {
  const labels: MailLabel[] = ['spam', 'drop', 'quarantine']
  return sql.join(labels.map(label => sql`
    count(*) FILTER (WHERE ${scope} AND ${label} = ANY(wake_labels.labels)) AS ${sql.ref(`${label}_count`)}
  `))
}

function mailLabelCounts(rows: readonly MailLabelCountRow[]): Record<MailLabel, number> {
  return rows.reduce((counts, row) => ({
    spam: counts.spam + Number(row.spam_count ?? 0),
    drop: counts.drop + Number(row.drop_count ?? 0),
    quarantine: counts.quarantine + Number(row.quarantine_count ?? 0),
  }), { spam: 0, drop: 0, quarantine: 0 })
}

export async function countProactiveArchiveMail(
  db: Kysely<Database>, tenantId: string, userId: string, originalFrom: string,
  windows: ReadonlyArray<{ from: string; through: string }>,
) {
  // Adjacent ingestion windows share an endpoint; count each mail in their union once.
  const inWindow = sql.join(windows.map(window => sql`(message.ingested_at > ${window.from}::timestamptz
    AND message.ingested_at <= ${window.through}::timestamptz)`), sql` OR `)
  const { rows: [archive] } = await sql<MailLabelCountRow & {
    count: string | number; earliest: Date | string | null; latest: Date | string | null;
  }>`/* proactive_mail_archive_count */
    SELECT count(*) AS count, min(${proactiveMailOriginalAt}) AS earliest, max(${proactiveMailOriginalAt}) AS latest,
      ${mailLabelCountColumns()}
    FROM email_message message JOIN integration_account account ON account.id=message.source_account_id
    ${proactiveMailLabelJoin}
    WHERE ${proactiveMailAdmission(tenantId, userId)}
      AND ${proactiveMailOriginalAt} < ${originalFrom}::timestamptz
      AND (${inWindow})
  `.execute(db)
  if (!archive) throw new Error('PROACTIVE_MAIL_ARCHIVE_COUNT_UNAVAILABLE')
  return {
    archive_count: Number(archive.count),
    archive_from: archive.earliest === null ? null : new Date(archive.earliest).toISOString(),
    archive_to: archive.latest === null ? null : new Date(archive.latest).toISOString(),
    archiveMailLabelCounts: mailLabelCounts([archive]),
  }
}

/**
 * Account for the unread part of each ingestion window, below its native keyset when present.
 * Earlier wakes already counted original dates below each window's countFrom.
 */
export async function readProactiveMailAgeCoverage(
  db: Kysely<Database>, tenantId: string, userId: string, recentFrom: string,
  windows: ReadonlyArray<{ from: string; through: string; beforeId?: string; afterId?: string; countFrom: string; sourceAccountId?: string }>,
) {
  const ranges = sql.join(windows.map((window, index) => sql`(
    ${index}::int, ${window.from}::timestamptz, ${window.through}::timestamptz,
    ${window.beforeId ?? null}::uuid, ${window.afterId ?? null}::uuid,
    ${window.countFrom}::timestamptz, ${window.sourceAccountId ?? null}::uuid)`))
  const isNewlyCountedOldMail = sql<boolean>`${proactiveMailOriginalAt} < ${recentFrom}::timestamptz
    AND ${proactiveMailOriginalAt} >= ranges.count_from
    AND (message.ingested_at > ranges.from_at OR ranges.after_id IS NOT NULL)`
  const { rows } = await sql<MailLabelCountRow & {
    index: number; old_count: string | number; has_recent: boolean;
  }>`/* proactive_mail_age_coverage */
    SELECT ranges.index, coverage.*
    FROM (VALUES ${ranges}) AS ranges(index, from_at, through_at, before_id, after_id, count_from, source_account_id)
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE ${isNewlyCountedOldMail}) AS old_count,
        COALESCE(bool_or(${proactiveMailOriginalAt} >= GREATEST(${recentFrom}::timestamptz, ranges.count_from)), false) AS has_recent,
        ${mailLabelCountColumns(isNewlyCountedOldMail)}
      FROM email_message message JOIN integration_account account ON account.id=message.source_account_id
      ${proactiveMailLabelJoin}
      WHERE ${proactiveMailAdmission(tenantId, userId)}
        AND (ranges.source_account_id IS NULL OR message.source_account_id = ranges.source_account_id)
        AND message.ingested_at >= ranges.from_at AND message.ingested_at <= ranges.through_at
        AND (ranges.before_id IS NULL OR message.ingested_at < ranges.through_at OR message.id < ranges.before_id)
        AND (ranges.after_id IS NULL OR message.ingested_at > ranges.from_at OR message.id > ranges.after_id)
    ) AS coverage
    ORDER BY ranges.index
  `.execute(db)
  if (rows.length !== windows.length) throw new Error('PROACTIVE_MAIL_AGE_COVERAGE_UNAVAILABLE')
  return {
    oldCount: rows.reduce((count, row) => count + Number(row.old_count), 0),
    oldMailLabelCounts: mailLabelCounts(rows),
    hasRecent: rows.map(row => row.has_recent),
  }
}

async function readMailAssessmentRows(
  db: Kysely<Database>, tenantId: string, userId: string, refs: string[], page?: { from: string; through: string },
  processedRefs: string[] = [], originalFrom?: string,
) {
  const ids = refs.map(ref => ref.slice('email_message:'.length))
  const processedIds = processedRefs.map(ref => ref.slice('email_message:'.length))
  const originalDateFilter = originalFrom ? sql`AND ${proactiveMailOriginalAt} >= ${originalFrom}::timestamptz` : sql``
  const rows = (await sql<ProactiveMailAssessmentRow>`/* proactive_mail_assessment_page */
    WITH assessed AS (
      SELECT message.id,current_ref.source_hash,message.from_email_norm AS sender,
        ${proactiveMailOriginalAt} AS effective_at,
        to_char(message.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS message_revision,
        assessment.status,assessment.important,assessment.urgent,assessment.reason,
        assessment.needs_decision,assessment.due_at,
        EXISTS(SELECT 1 FROM user_notification info WHERE info.tenant_id=message.tenant_id
          AND info.user_id=${userId}::uuid AND info.type='sara.info'
          AND info.dedupe_key='sara.info:email_message:'||message.id::text) AS info_sent
      FROM email_message message JOIN integration_account account ON account.id=message.source_account_id
      LEFT JOIN object_ref current_ref ON current_ref.tenant_id=message.tenant_id
        AND current_ref.object_type='email_message' AND current_ref.object_id=message.id
      LEFT JOIN email_message_assessment assessment ON assessment.tenant_id=message.tenant_id
        AND assessment.email_message_id=message.id AND assessment.user_id=message.user_id
        AND assessment.source_hash=current_ref.source_hash
      WHERE ${proactiveMailAdmission(tenantId, userId)} ${originalDateFilter} AND (
        message.id=ANY(${ids}::uuid[]) OR (${page !== undefined} AND assessment.status='complete' AND assessment.important AND assessment.urgent
          AND message.ingested_at > ${page?.from ?? null}::timestamptz
          AND message.ingested_at <= ${page?.through ?? null}::timestamptz))
    ), urgent AS (
      SELECT * FROM assessed WHERE status='complete' AND important AND urgent AND NOT(id=ANY(${ids}::uuid[]))
        AND NOT(id=ANY(${processedIds}::uuid[]))
    ), selected AS (
      SELECT assessed.*,false AS companion FROM assessed WHERE id=ANY(${ids}::uuid[])
      UNION ALL
      SELECT urgent_page.*,true AS companion FROM
        (SELECT * FROM urgent ORDER BY effective_at DESC,id DESC LIMIT 10) urgent_page
    )
    SELECT selected.*,(SELECT count(*) FROM urgent) AS urgent_total,
      jsonb_build_object('sender',COALESCE(message.from_name,message.from_email_norm,'Unknown sender'),
        'subject',message.subject,'received_at',message.received_at,'sent_at',message.sent_at,
        'observed_at',COALESCE(message.received_at,message.sent_at,message.ingested_at),
        'direction',message.direction,'thread_ref',CASE WHEN message.thread_id IS NULL THEN '' ELSE 'email_thread:'||message.thread_id END) AS header,
      jsonb_build_object(
        'precheck',(SELECT jsonb_build_object('route',q.gate_decision,'priority',q.priority_hint,
          'trust',q.trust_score,'relevance',q.relevance_hint_score,'reasons',q.reason_codes_json,'authentication',q.auth_summary_json)
          FROM email_qualification q WHERE q.tenant_id=message.tenant_id AND q.email_id=message.id ORDER BY q.created_at DESC,q.id DESC LIMIT 1),
        'spam',jsonb_build_object('score',message.rspamd_score,'required_score',message.rspamd_required_score,'action',message.rspamd_action),
        'deterministic',(SELECT jsonb_build_object('importance_band',d.importance_band,'importance_score',d.importance_score,
          'urgency_band',d.urgency_band,'urgency_score',d.urgency_score,
          'relationship',jsonb_build_object(
            'sender_known',d.relationship_signals_json->'sender_known',
            'prior_inbound_count',d.relationship_signals_json->'prior_inbound_count',
            'prior_outbound_count',d.relationship_signals_json->'prior_outbound_count',
            'domain_inbound_count',d.relationship_signals_json->'domain_inbound_count',
            'domain_outbound_count',d.relationship_signals_json->'domain_outbound_count',
            'reciprocal_thread_count',d.relationship_signals_json->'reciprocal_thread_count',
            'current_thread_has_prior_outbound',d.relationship_signals_json->'current_thread_has_prior_outbound',
            'last_outbound_at',d.relationship_signals_json->'last_outbound_at')) FROM email_lane_d_result d
          WHERE d.tenant_id=message.tenant_id AND d.email_id=message.id ORDER BY d.created_at DESC,d.id DESC LIMIT 1),
        'intent',(SELECT ${mailVerdictIntentSql('v')}
          FROM public.email_index_classification v WHERE ${mailVerdictMatchesCurrentRevision('v', 'message')}),
        'semantic',(SELECT jsonb_build_object('relevance',s.semantic_relevance_score,'route',s.route_decision)
          FROM email_semantic s WHERE s.tenant_id=message.tenant_id AND s.email_id=message.id ORDER BY s.created_at DESC,s.id DESC LIMIT 1),
        'triage_priority',(SELECT b.priority_score FROM prepared_email_brief b WHERE b.tenant_id=message.tenant_id
          AND b.user_id=${userId}::uuid AND b.email_message_id=message.id),
        'feed',(SELECT jsonb_build_object('rank',f.rank_score,'urgency',f.urgency_score,'importance',f.importance_score,
          'trust',f.trust_score,'reasons',f.reasons,'suggested_actions',f.suggested_actions,'prepared_at',f.prepared_at)
          FROM prepared_feed_item f WHERE f.tenant_id=message.tenant_id AND f.user_id=${userId}::uuid
          AND f.source_type='email_message' AND f.source_id=message.id ORDER BY f.rank_score DESC,f.prepared_at DESC LIMIT 1),
        'knowledge_units',${mailAssessmentKnowledgeCount(sql.ref('message.tenant_id'), sql.ref('message.id'))},
        'corrections',COALESCE((SELECT jsonb_agg(jsonb_build_object('field',c.field,'action',c.action,'value',c.value,'created_at',c.created_at)
          ORDER BY c.created_at,c.id) FROM email_classification_correction c WHERE c.tenant_id=message.tenant_id
          AND c.email_id=message.id AND c.user_id=${userId}::uuid AND c.actor_user_id=${userId}::uuid),'[]'::jsonb),
        'reply_judgment',(SELECT jsonb_build_object('state',j.state,'reason',j.reason,'source',j.source) FROM email_reply_judgment j
          WHERE j.tenant_id=message.tenant_id AND j.user_id=${userId}::uuid AND j.email_id=message.id
          AND j.source_hash=selected.source_hash AND j.revoked_at IS NULL ORDER BY j.created_at DESC,j.id DESC LIMIT 1),
        'kind',message.message_kind,'auto_generated',message.is_auto_generated,
        'own_sender',COALESCE(message.direction='outbound' OR message.folder_role='sent',false) OR EXISTS (
          SELECT 1 FROM integration_account own_account WHERE own_account.tenant_id=message.tenant_id
          AND own_account.user_id=${userId}::uuid AND own_account.deleted_at IS NULL
          AND lower(own_account.account_email)=lower(message.from_email_norm))) AS processing
    FROM selected JOIN email_message message ON message.id=selected.id AND message.tenant_id=${tenantId}::uuid
    ORDER BY companion,effective_at DESC,selected.id DESC
  `.execute(db)).rows
  for (const row of rows) if (row.processing)
    row.processing = withoutMailRoles(row.processing) as ProactiveMailProcessing
  const senderRows = rows.flatMap(row => {
    const sender = row.sender?.trim().toLowerCase()
    return sender ? [{ row, sender }] : []
  })
  if (senderRows.length) {
    const normalizedSenders = [...new Set(senderRows.map(({ sender }) => sender))]
    const counts = countSenderSignals(await readSenderSignals(db, { tenantId, userId, normalizedSenders }))
    const profiles = await db
      .selectFrom('feed_learning_profile')
      .select('weights_json')
      .where('tenant_id', '=', tenantId)
      .where('created_by_user_id', '=', userId)
      .where('profile_type', '=', 'b_sender_weight')
      .where('status', '=', 'active')
      .where('source_event_count', '>=', 20)
      .orderBy('activated_at', 'desc')
      .orderBy('id', 'desc')
      .execute()
    // B has no hat: take the most recently activated profile of this user across hats.
    const active = profiles[0]?.weights_json as SenderWeights | undefined
    for (const { row, sender } of senderRows) {
      const summary = ownerSenderSummary(counts.email[sender])
      if (summary) row.owner_signals = summary
      const weight =
        active?.email?.[sender]?.weight ?? active?.domain?.[sender.split('@')[1]]?.weight
      if (typeof weight === 'number' && Number.isFinite(weight)) row.sender_weight = weight
    }
  }
  return rows
}

export async function readProactiveMailAssessments(
  db: Kysely<Database>, tenantId: string, userId: string, refs: string[], page?: { from: string; through: string },
  processedRefs: string[] = [], originalFrom?: string,
) {
  const rows = await readMailAssessmentRows(db, tenantId, userId, refs, page, processedRefs, originalFrom)
  const labels = await new KyselyEmailInboundGateVerdictReader(db).readMailLabels({
    tenantId, authorizedMessageIds: rows.map(row => row.id),
  })
  for (const row of rows) row.mail_labels = labels.get(row.id) ?? []
  return { byRef: new Map(rows.map(row => [`email_message:${row.id}`, row])),
    urgentRefs: rows.filter(row => row.companion).map(row => `email_message:${row.id}`),
    urgentTotal: Number(rows[0]?.urgent_total ?? 0) }
}

export interface ProactiveContactTraffic {
  inbound: number | null
  outbound: number | null
  last_inbound_at: string | null
  last_outbound_at: string | null
  coverage: 'complete' | 'partial' | 'unknown'
  coverage_since: string | null
}

/** Resolve only the senders on admitted mail lines, then read each contact once for the wake. */
export async function readProactiveContactTraffic(
  db: Kysely<Database>, authority: { tenantId: string; userId: string },
  senders: ReadonlyMap<string, string | null>, now: Date,
): Promise<Map<string, ProactiveContactTraffic>> {
  const refsBySender = new Map<string, string[]>()
  for (const [ref, sender] of senders) {
    const email = normalizeContactEmailAddress(sender)
    if (!email) continue
    if (!refsBySender.has(email)) refsBySender.set(email, [])
    refsBySender.get(email)!.push(ref)
  }
  const trafficByRef = new Map<string, ProactiveContactTraffic>()
  if (!refsBySender.size) return trafficByRef

  const { ContactReadGatewayService, parseContactRecordRef } = await import('./retrieval/ContactReadGatewayService')
  const gateway = new ContactReadGatewayService(db)
  const refsByContact = new Map<string, string[]>()
  for (const [email, refs] of refsBySender) {
    try {
      const result = await gateway.byEmail({ ...authority, email, count: 2 })
      if (result.contacts.length !== 1 || result.resolution.outcome !== 'unambiguous' ||
        result.resolution.matched_person_count !== 1 || result.coverage.has_more) continue
      const contactId = parseContactRecordRef(result.contacts[0]!.ref)
      if (!refsByContact.has(contactId)) refsByContact.set(contactId, [])
      for (const ref of refs) refsByContact.get(contactId)!.push(ref)
    } catch (error) {
      // A failed contact lookup cannot withdraw an already admitted mail observation.
      console.warn('Proactive mail sender contact lookup failed', { error: error instanceof Error ? error.name : 'unknown' })
    }
  }

  const metricsReader = new ContactCommunicationMetricsService(db)
  const principal = { tenantId: authority.tenantId, principalId: authority.userId }
  const selection = { forAi: true }
  for (const [contactId, refs] of refsByContact) {
    let scope
    try {
      scope = await resolveAuthorizedContactScopeForPrincipal(db, principal, contactId, selection)
    } catch (error) {
      if (!(error instanceof ContactScopeError && error.code === 'not_found'))
        console.warn('Proactive mail sender contact scope could not be resolved', { error: error instanceof Error ? error.name : 'unknown' })
      continue
    }
    let result
    try {
      result = await metricsReader.read(undefined, contactId, now, selection, scope)
    } catch (error) {
      console.warn('Proactive mail contact traffic could not be read', { error: error instanceof Error ? error.name : 'unknown' })
    }
    const traffic: ProactiveContactTraffic = {
      inbound: result?.metrics?.counts.inbound ?? null,
      outbound: result?.metrics?.counts.outbound ?? null,
      last_inbound_at: result?.metrics?.lastInboundAt ?? null,
      last_outbound_at: result?.metrics?.lastOutboundAt ?? null,
      coverage: result?.coverage.quality ?? 'unknown',
      coverage_since: result?.coverage.since ?? null,
    }
    for (const ref of refs) trafficByRef.set(ref, traffic)
  }
  return trafficByRef
}

export async function currentProactiveMailAssessmentSources(db: Kysely<Database>, tenantId: string, userId: string, refs: string[]) {
  const ids = refs.map(ref => ref.slice('email_message:'.length))
  type CurrentSource = Pick<ProactiveMailAssessmentRow, 'id' | 'source_hash' | 'message_revision' | 'mail_labels'>
  if (!ids.length) return new Map<string, CurrentSource>()
  const rows = (await sql<CurrentSource>`
    /* proactive_mail_assessment_source_proof */
    SELECT message.id,current_ref.source_hash,wake_labels.labels AS mail_labels,
      to_char(message.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS message_revision
    FROM email_message message JOIN integration_account account ON account.id=message.source_account_id
    LEFT JOIN object_ref current_ref ON current_ref.tenant_id=message.tenant_id
      AND current_ref.object_type='email_message' AND current_ref.object_id=message.id
    ${proactiveMailLabelJoin}
    WHERE ${proactiveMailAdmission(tenantId, userId)} AND message.id=ANY(${ids}::uuid[])
  `.execute(db)).rows
  return new Map(rows.map(row => [`email_message:${row.id}`, row]))
}

/** The explicit idle budget is applied only after complete admission and tier classification. */
export function selectProactiveIdleMail(rows: ProactiveMailAssessmentRow[], processedRefs: ReadonlySet<string>, maxItems = 3) {
  return rows.filter(row => {
    if (!row.header || row.mail_labels?.length || processedRefs.has(`email_message:${row.id}`) || row.processing?.own_sender ||
      row.header.direction === 'outbound') return false
    const classification = proactiveMailTier({ assessment: proactiveMailAssessment(row, row),
      processing: row.processing, direction: row.header.direction })
    return classification.tier === 3 && classification.subclass === 'newsletter_or_automated' && !classification.hard_rejected
  }).sort((a, b) => Date.parse(a.header!.observed_at) - Date.parse(b.header!.observed_at) || a.id.localeCompare(b.id))
    .slice(0, maxItems)
}

export async function readProactiveIdleMail(db: Kysely<Database>, tenantId: string, userId: string,
  through: string, originalFrom: string, processedRefs: ReadonlySet<string>, maxItems = 3) {
  const from = new Date(Date.parse(through) - 7 * 86400000).toISOString()
  const candidates = (await sql<{ id: string }>`/* proactive_idle_mail_candidates */
    SELECT message.id FROM email_message message JOIN integration_account account ON account.id=message.source_account_id
    WHERE ${proactiveMailAdmission(tenantId, userId)}
      AND ${proactiveMailOriginalAt} >= GREATEST(${from}::timestamptz, ${originalFrom}::timestamptz)
      AND COALESCE(message.received_at,message.sent_at,message.ingested_at)<=${through}::timestamptz
      AND message.ingested_at<=${through}::timestamptz
      AND NOT(message.id=ANY(${[...processedRefs].map(ref => ref.slice('email_message:'.length))}::uuid[]))
    ORDER BY COALESCE(message.received_at,message.sent_at,message.ingested_at),message.id
  `.execute(db)).rows
  if (!candidates.length) return []
  const { byRef } = await readProactiveMailAssessments(db, tenantId, userId,
    candidates.map(row => `email_message:${row.id}`), undefined, [], originalFrom)
  return selectProactiveIdleMail([...byRef.values()], processedRefs, maxItems)
}

export function proactiveMailAssessment(row: ProactiveMailAssessmentRow | undefined, current: Pick<ProactiveMailAssessmentRow, 'source_hash' | 'message_revision'>): ProactiveMailAssessment {
  const fresh = row && row.source_hash === current.source_hash && row.message_revision === current.message_revision
  const status = fresh && row.status ? row.status : 'pending'
  return { status, important: status === 'complete' ? row!.important : null,
    urgent: status === 'complete' ? row!.urgent : null, reason: status === 'complete' ? row!.reason : null,
    needs_decision: status === 'complete' ? row!.needs_decision : null,
    due_at: status === 'complete' && row!.due_at ? new Date(row!.due_at).toISOString() : null,
    info_sent: row?.info_sent === true,
    ...(row?.owner_signals ? { owner_signals: row.owner_signals } : {}),
    ...(row?.sender_weight === undefined ? {} : { sender_weight: row.sender_weight }) }
}

/** Current-source assessment only; missing/stale assessment is explicit, never guessed. */
export async function readCurrentMailAssessments(db: Kysely<Database>, tenantId: string, userId: string, refs: string[]) {
  if (!refs.length) return new Map<string, ProactiveMailAssessment>()
  const rows = await readMailAssessmentRows(db, tenantId, userId, refs)
  return new Map(rows.map(row => [`email_message:${row.id}`, proactiveMailAssessment(row, row)]))
}
