import { clamp, normalizeText } from '../db/repositories/emailMessage'
import * as emailMessageSync from '../db/repositories/emailMessage'
import { MAIL_SOURCE_PROVIDERS } from './contacts/read/scope/AuthorizedContactScope'
import { emailSearchCandidates } from './EmailWorkspaceSearch'
import { timeCandidatePhase } from '../config/candidate-phase-timings'
import {emailIsReadSql,emailUnreadSql,emailInboxSql,emailFolderRoleSql,emailHasPendingRestoreSql} from './EmailReadState'
import { readDraftProvenance } from './outbound/drafts/draftProvenance'
import { executeReadOnlyDatabaseTransaction } from '../config/database-query-access'
import { sanitizeEmailHtml } from './outbound/emailHtml'
import { mailboxReadAccountPredicate, mailAccountContentRetainedPredicate } from './MailboxReadAccess'
import { openReadCursor, sealReadCursor, readCursorBinding } from './read-adapters/ReadAdapter'
import { emailMessageRawSql, hydrateEmailMessageRaw } from './EmailMessageRawService'
import { hydrateEmailBodyHtml } from './EmailSourceObjectStore'
import { M7_CATEGORY_LABELS } from './emailTriageM7'
import { emailMessageCorrespondencePredicate, emailMessageDirectionSql, emailMessageKindSql, emailMessageProviderStateSql, emailMessageAiAllowedPredicate } from './MailIdentityService'
import { EmailReplyJudgmentService, emailReplyJudgmentSourceHash, emailReplyJudgmentSourceHashSql } from './EmailReplyJudgmentService'
import { KyselyEmailInboundGateVerdictReader } from './atomic-units/EmailInboundGateVerdictReader'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { InboundEmailIntent } from '@sara/contracts'
import { readMailVerdictIntents, refreshInboundMailAdmissions } from './email-index/EmailVerdict'
import { getDatabase, type Database } from '../config/database'
import { OperationError } from '../utils/errors'
import { mailboxReadSourcePredicate } from './MailboxReadAccess'
import { InboundEmailRulesService } from './InboundEmailRulesService'
import { emailClassificationScore, matchEmailClassificationRule } from './EmailGateLaneDService'
import {
  normalizeProcessingState,
  summarizeEmailProcessing,
  labelForSkipReason,
  type EmailProcessingState,
} from './emailProcessingState'

export type EmailWorkspaceMode = 'feed' | 'table' | 'debug'
export type EmailWorkspaceSortPreset = 'all' | 'combined' | 'urgency' | 'importance' | 'received'
export type EmailWorkspaceTimeframe =
  | 'today'
  | 'yesterday'
  | 'last_7d'
  | 'last_30d'
  | 'last_90d'
  | 'custom'
  | 'all'
export type EmailWorkspaceBand = 'low' | 'normal' | 'high'

export interface EmailGateEmailsQuery {
  tenantId: string
  userId: string
  mode?: EmailWorkspaceMode
  timeframe?: EmailWorkspaceTimeframe
  date?: string | null
  date_from?: string | null
  date_to?: string | null
  source_account_ids?: string[]
  /** Internal candidate restriction; not exposed by the human mail-list route. */
  message_ids?: string[]
  search?: string | null
  /** Compact human list projection requested by the mail route. */
  compact?: '1'
  /** Human UI opt-in: page first, exact metrics read separately. */
  defer_totals?: boolean
  limit?: number
  offset?: number
  direction?: 'inbound' | 'outbound' | 'all'
  folder?: 'inbox' | 'archive'
  lane_a_decision?: string | null
  lane_b_route?: string | null
  importance_band?: EmailWorkspaceBand | null
  urgency_band?: EmailWorkspaceBand | null
  takeover_status?: string | null
  hat_id?: string | null
  known_sender?: boolean | null
  actionable_only?: boolean
  prepared_only?: boolean
  unread?: boolean
  has_attachments?: boolean
  not_sorted_out?: boolean
  include_skipped?: boolean
  include_deleted?: boolean
  /** Filter on `email_message.ai_processing_state`. */
  processing_state?: EmailProcessingState | null
  /**
   * Filter on the derived skip reason. `'unrecorded'` selects skipped rows whose reason was never
   * written — the legacy blind spot, which has to stay selectable to be inspectable.
   */
  skip_reason?: string | null
  sort_preset?: EmailWorkspaceSortPreset
}

/** Sentinel for `skip_reason`: skipped rows that carry no recorded reason. */
export { UNRECORDED_SKIP_REASON_FILTER } from '../db/repositories/emailMessage'

type GateTableName =
  | 'email_qualification'
  | 'email_semantic'
  | 'email_lane_d_result'
type EmailWorkspaceRow = Record<string, unknown>
type EmailMessageBaseRow = Record<string, any>
type SenderContactSummary = {
  id: string
  first_name: string | null
  last_name: string | null
  display_name: string | null
  avatar_url: string | null
}









function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? (value.filter((item) => item && typeof item === 'object') as Array<Record<string, unknown>>)
    : []
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

export async function getLatestRowsForEmails(
  db: Kysely<Database>,
  tableName: GateTableName,
  tenantId: string,
  emailIds: string[]
) {
  if (emailIds.length === 0) return []
  // Leave one of the 1,000 statement parameters for the tenant fence. Every ID is read.
  const ids = [...new Set(emailIds)]
  const seen = new Set<string>()
  const latest: Array<any> = []
  for (let offset = 0; offset < ids.length; offset += 999) {
    const rows = await db
      .selectFrom(tableName)
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', 'in', ids.slice(offset, offset + 999))
      .orderBy('processed_at', 'desc')
      .orderBy('created_at', 'desc')
      .execute()
    for (const row of rows) {
      if (seen.has(row.email_id)) continue
      seen.add(row.email_id)
      latest.push(row)
    }
  }
  // Preserve the original global DESC ordering, including PostgreSQL's NULLS FIRST.
  const timestamp = (value: Date | string | null) =>
    value === null ? Number.POSITIVE_INFINITY : new Date(value).getTime()
  return latest.sort((left, right) =>
    timestamp(right.processed_at) - timestamp(left.processed_at) ||
    timestamp(right.created_at) - timestamp(left.created_at)
  )
}

export async function getHatNames(db: Kysely<Database>, tenantId: string, hatIds: string[]) {
  if (hatIds.length === 0) return new Map<string, string>()
  const rows = await db
    .selectFrom('hats')
    .select(['id', 'name'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', hatIds)
    .execute()
  return new Map(rows.map((row) => [row.id, row.name]))
}

export async function getAgentNames(db: Kysely<Database>, tenantId: string, agentIds: string[]) {
  if (agentIds.length === 0) return new Map<string, string>()
  const rows = await db
    .selectFrom('agent')
    .select(['id', 'name', 'display_name'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', agentIds)
    .execute()
  return new Map(rows.map((row) => [row.id, row.display_name || row.name || row.id]))
}

async function getSenderContactMap(
  db: Kysely<Database>,
  tenantId: string,
  baseRows: EmailMessageBaseRow[]
): Promise<Map<string, SenderContactSummary>> {
  const emailIds = baseRows.map((row) => row.id)
  if (emailIds.length === 0) return new Map()

  const rows = await db
    .selectFrom('email_contact_link as ecl')
    .innerJoin('contact as c', 'c.id', 'ecl.contact_id')
    .select([
      'ecl.email_message_id as email_message_id',
      'c.id as contact_id',
      'c.first_name as first_name',
      'c.last_name as last_name',
      'c.nickname as nickname',
      'c.avatar_url as avatar_url',
    ])
    .where('ecl.tenant_id', '=', tenantId)
    .where('c.tenant_id', '=', tenantId)
    .where('ecl.email_message_id', 'in', emailIds)
    .where('ecl.link_role', '=', 'from')
    .orderBy('ecl.created_at', 'desc')
    .execute()

  const senderContactByEmailId = new Map<string, SenderContactSummary>()
  for (const row of rows) {
    if (senderContactByEmailId.has(row.email_message_id)) continue

    const firstName = normalizeText(row.first_name)
    const lastName = normalizeText(row.last_name)
    const nickname = normalizeText(row.nickname)
    const displayName = [firstName, lastName].filter(Boolean).join(' ') || nickname || null

    senderContactByEmailId.set(row.email_message_id, {
      id: row.contact_id,
      first_name: firstName,
      last_name: lastName,
      display_name: displayName,
      avatar_url: normalizeText(row.avatar_url),
    })
  }

  const missingSenderEmails = [
    ...new Set(
      baseRows
        .filter((row) => !senderContactByEmailId.has(row.id))
        .map((row) => normalizeText(row.from_email_norm)?.toLowerCase())
        .filter(Boolean) as string[]
    ),
  ]

  if (missingSenderEmails.length === 0) return senderContactByEmailId

  const fallbackRows = await sql<{
    contact_id: string
    first_name: string | null
    last_name: string | null
    nickname: string | null
    avatar_url: string | null
    matched_email: string | null
  }>`
    select distinct on (lower(matched.email))
      c.id as contact_id,
      c.first_name as first_name,
      c.last_name as last_name,
      c.nickname as nickname,
      c.avatar_url as avatar_url,
      lower(matched.email) as matched_email
    from contact c
    cross join lateral (
      select c.contacts->>'email' as email
      union all
      select email_item->>'value' as email
      from jsonb_array_elements(coalesce(c.contacts->'emails', '[]'::jsonb)) email_item
    ) matched
    where c.tenant_id = ${tenantId}
      and matched.email is not null
      and lower(matched.email) in (${sql.join(missingSenderEmails.map((email) => sql`${email}`))})
    order by lower(matched.email), c.avatar_url is null, c.updated_at desc
  `.execute(db)

  const contactByEmail = new Map<string, SenderContactSummary>()
  for (const row of fallbackRows.rows) {
    const matchedEmail = normalizeText(row.matched_email)
    if (!matchedEmail || contactByEmail.has(matchedEmail)) continue

    const firstName = normalizeText(row.first_name)
    const lastName = normalizeText(row.last_name)
    const nickname = normalizeText(row.nickname)
    const displayName = [firstName, lastName].filter(Boolean).join(' ') || nickname || null

    contactByEmail.set(matchedEmail, {
      id: row.contact_id,
      first_name: firstName,
      last_name: lastName,
      display_name: displayName,
      avatar_url: normalizeText(row.avatar_url),
    })
  }

  for (const row of baseRows) {
    if (senderContactByEmailId.has(row.id)) continue
    const senderEmail = normalizeText(row.from_email_norm)?.toLowerCase()
    if (!senderEmail) continue
    const senderContact = contactByEmail.get(senderEmail)
    if (senderContact) senderContactByEmailId.set(row.id, senderContact)
  }

  return senderContactByEmailId
}

export function buildReasonChips(row: EmailWorkspaceRow): string[] {
  const chips: string[] = []
  const laneA = toRecord(row.lane_a)
  const laneB = toRecord(row.lane_b)
  const laneD = toRecord(row.lane_d)
  const processing = toRecord(row.processing)
  // A skipped message never reached the LLM step. That is the single most
  // load-bearing fact about the row, so it leads the chip list.
  if (processing.is_skipped === true) {
    chips.push(`skipped: ${String(processing.skip_reason_label || 'reason not recorded')}`)
  }
  if (processing.state === 'failed') chips.push('enrich failed')
  if ((toRecord(row.effective_importance).band ?? laneD.importance_band) === 'high')
    chips.push('high importance')
  if ((toRecord(row.effective_urgency).band ?? laneD.urgency_band) === 'high')
    chips.push('high urgency')
  if (laneB.route_decision === 'priority') chips.push('priority route')
  if (laneA.gate_decision === 'quarantine') chips.push('quarantine')
  if (laneB.route_decision === 'suppress') chips.push('suppressed')
  if (laneD.takeover_status === 'suggested') chips.push('takeover suggested')
  if (isKnownSender(row)) chips.push('known sender')
  if (Number(laneD.reciprocal_thread_count || 0) > 0) chips.push('reciprocal thread')
  return chips.slice(0, 6)
}

function isKnownSender(row: EmailWorkspaceRow): boolean {
  const laneD = toRecord(row.lane_d)
  return laneD.sender_known === true || Boolean(row.sender_contact)
}

export type EmailIntentPresentation = InboundEmailIntent

export async function getEmailIntentViews(
  db: Kysely<Database>,
  tenantId: string,
  baseRows: EmailMessageBaseRow[]
) {
  const verdicts = await readMailVerdictIntents(db, tenantId, baseRows.map(row => row.id))
  const byMessage = new Map(verdicts.map(row => [row.id, row]))
  return new Map(baseRows.map(row => {
    const stored = byMessage.get(row.id)
    const judgment = stored && stored.user_id === row.user_id ? stored.verdict : null
    const presentation: EmailIntentPresentation = {
      status: judgment?.status ?? 'unknown',
      intent: judgment?.intent ?? null,
      probability: judgment?.probability ?? null,
      kind: judgment?.kind ?? null,
      deal_direction: judgment?.deal_direction ?? null,
      is_inquiry: judgment?.is_inquiry ?? null,
      inquiry_confidence: judgment?.inquiry_confidence ?? null,
      excerpt_chars: null,
      excerpt_incomplete: null,
    }
    return [row.id, { judgment, presentation }] as const
  }))
}

/** Uses stored M7 evidence only; reply state remains owned by the current 8.31 judgment. */
async function getM7ClassificationViews(db: Kysely<Database>, tenantId: string, rows: EmailMessageBaseRow[]) {
  const candidates = rows.filter(row => {
    const m7 = toRecord(toRecord(toRecord(row.flags).triage_step_b).m7)
    return row.message_kind === 'received' && m7.version === 'm7.v1' && m7.preview !== true
  })
  const result = new Map<string, Record<string, unknown>>()
  if (!candidates.length) return result
  const hashes = await emailMessageSync.readWorkspaceReplyHashes(tenantId,candidates,db.isTransaction ? db as Transaction<Database> : undefined)
  const currentHashes = new Map(hashes.map(row => [row.id, row]))
  const judgments = new EmailReplyJudgmentService(db)
  await Promise.all(candidates.map(async row => {
    const current = currentHashes.get(row.id)
    // IDs only come from the authorized workspace selection; retain their exact owner.
    if (!current || current.user_id !== row.user_id) return
    const step = toRecord(toRecord(row.flags).triage_step_b)
    const m7 = toRecord(step.m7)
    // Cohort/restart markers can precede content inspection and carry no content claim.
    const fresh = typeof m7.source_hash === 'string' ? m7.source_hash === current.source_hash
      : m7.status !== 'classified'
    const classified = fresh && m7.status === 'classified'
    const category = classified && typeof m7.category === 'string'
      && Object.hasOwn(M7_CATEGORY_LABELS, m7.category) ? m7.category : null
    const judgment = classified ? await judgments.latest({ tenantId, userId: row.user_id, emailId: row.id }) : null
    const reply = judgment && !judgment.revoked_at ? judgment : null
    const status = !fresh ? 'unavailable' : classified && !category ? 'unavailable' : normalizeText(m7.status) ?? 'unavailable'
    result.set(row.id, {
      version: 'm7.v1', status, category, category_label: category ? M7_CATEGORY_LABELS[category] : null,
      next_action: category && ['reply', 'task', 'calendar', 'delegate', 'none'].includes(String(step.suggested_next_action))
        ? step.suggested_next_action : null,
      reason_codes: !fresh ? ['m7_source_changed'] : classified && !category ? ['m7_invalid_category']
        : asArray(m7.reason_codes).filter(reason => typeof reason === 'string'),
      generated_at: normalizeText(step.generated_at), t0: normalizeText(m7.t0), build_sha: normalizeText(m7.build_sha),
      source: category && ['relationship', 'model'].includes(String(m7.category_source)) ? m7.category_source : null,
      reply_obligation: { state: reply?.state ?? 'unassessed', reason: reply?.reason ?? null, source: reply?.source ?? null },
    })
  }))
  return result
}

export async function enrichWorkspaceRows(
  db: Kysely<Database>,
  tenantId: string,
  baseRows: EmailMessageBaseRow[]
): Promise<EmailWorkspaceRow[]> {
  const emailIds = baseRows.map((row) => row.id)
  const [laneARows, laneBRows, laneDRows, senderContactMap, m7Views, intentViews] = await Promise.all([
    getLatestRowsForEmails(db, 'email_qualification', tenantId, emailIds),
    getLatestRowsForEmails(db, 'email_semantic', tenantId, emailIds),
    getLatestRowsForEmails(db, 'email_lane_d_result', tenantId, emailIds),
    getSenderContactMap(db, tenantId, baseRows),
    getM7ClassificationViews(db, tenantId, baseRows),
    getEmailIntentViews(db, tenantId, baseRows),
  ])

  // Only identities from the already-authorized source rows participate in personal feedback.
  const ownerIds = [...new Set(baseRows.map((row) => String(row.user_id)))]
  const [corrections, rules] =
    emailIds.length && ownerIds.length
      ? await Promise.all([
          db
            .selectFrom('email_classification_correction')
            .selectAll()
            .distinctOn(['user_id', 'email_id', 'field'])
            .where('tenant_id', '=', tenantId)
            .where('user_id', 'in', ownerIds)
            .where('email_id', 'in', emailIds)
            .where('action', '=', 'correct')
            .orderBy('user_id')
            .orderBy('email_id')
            .orderBy('field')
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute(),
          db
            .selectFrom('email_classification_rule')
            .selectAll()
            .where('tenant_id', '=', tenantId)
            .where('user_id', 'in', ownerIds)
            .where('status', '=', 'active')
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute(),
        ])
      : [[], []]

  const bestHatIds = laneBRows.map((row) => row.best_hat_id).filter(Boolean) as string[]
  const finalHatIds = laneDRows.map((row) => row.final_hat_id).filter(Boolean) as string[]
  const recommendedAgentIds = laneDRows
    .map((row) => row.recommended_agent_id)
    .filter(Boolean) as string[]

  const [hatNameMap, agentNameMap] = await Promise.all([
    getHatNames(db, tenantId, [...new Set([...bestHatIds, ...finalHatIds])]),
    getAgentNames(db, tenantId, [...new Set(recommendedAgentIds)]),
  ])

  const laneAByEmailId = new Map(laneARows.map((row) => [row.email_id, row]))
  const laneBByEmailId = new Map(laneBRows.map((row) => [row.email_id, row]))
  const laneDByEmailId = new Map(laneDRows.map((row) => [row.email_id, row]))

  return baseRows.map((row) => {
    const laneA = laneAByEmailId.get(row.id)
    const laneB = laneBByEmailId.get(row.id)
    const laneD = laneDByEmailId.get(row.id)
    const intentView = intentViews.get(row.id)!
    const composeField = (field: 'importance' | 'urgency') => {
      const weighted =
        field === 'importance'
          ? {
              score: asNumber(laneD?.importance_score),
              band: laneD?.importance_band ?? null,
              source: 'lane_d' as const,
            }
          : {
              score: laneD?.urgency_score ?? null,
              band: laneD?.urgency_band ?? null,
              source: 'lane_d' as const,
            }
      const correction = corrections.find(
        (item) => item.user_id === row.user_id && item.email_id === row.id && item.field === field
      )
      if (correction)
        return {
          score: emailClassificationScore(correction.value, weighted.score),
          band: correction.value,
          source: 'user_correction' as const,
          correction_id: correction.id,
        }
      const rule = matchEmailClassificationRule(
        rules.filter((item) => item.user_id === row.user_id),
        normalizeText(row.from_email_norm)?.toLowerCase() ??
          normalizeText(toRecord(row.from_addr).email)?.toLowerCase() ??
          normalizeText(toRecord(row.from_addr).address)?.toLowerCase() ??
          null,
        field
      )
      if (rule)
        return {
          score: emailClassificationScore(rule.value, weighted.score),
          band: rule.value,
          source: 'user_rule' as const,
          rule_id: rule.id,
        }
      if (field === 'importance' && intentView.judgment?.importance_override === 'low')
        return { score: emailClassificationScore('low', weighted.score), band: 'low', source: 'offer_to_owner' as const, reason: 'offer_to_owner' }
      return weighted
    }
    const effectiveImportance = composeField('importance')
    const effectiveUrgency = composeField('urgency')
    const senderContact = senderContactMap.get(row.id) ?? null
    const relationshipSignals = toRecord(laneD?.relationship_signals_json)
    const decisionTrace = toRecord(laneD?.decision_trace_json)
    const normalized: EmailWorkspaceRow = {
      ...row,
      sender_contact: senderContact,
      m7_classification: m7Views.get(row.id) ?? null,
      effective_importance: effectiveImportance,
      effective_urgency: effectiveUrgency,
      intent: intentView.presentation,
      lane_e: null,
      processing: summarizeEmailProcessing(row),
      lane_a: laneA
        ? {
            gate_decision: laneA.gate_decision,
            bulk_band: (toRecord(laneA.mailbox_context_json).bulk_band as string | null) ?? null,
            trust_score: laneA.trust_score,
            trust_status: laneA.trust_status,
            relevance_hint_score: laneA.relevance_hint_score,
            priority_hint: laneA.priority_hint,
            extraction_status: laneA.extraction_status,
            dedup_status: laneA.dedup_status,
            language: laneA.language,
            salvage_candidate_flag: laneA.salvage_candidate_flag,
            rspamd_score: laneA.rspamd_score,
            rspamd_action: laneA.rspamd_action,
            processed_at: laneA.processed_at,
            config_hash: laneA.config_hash,
            reasons: laneA.reason_codes_json,
          }
        : null,
      lane_b: laneB
        ? {
            semantic_status: laneB.semantic_status,
            semantic_relevance_score: laneB.semantic_relevance_score,
            route_decision: laneB.route_decision,
            best_hat_id: laneB.best_hat_id,
            best_hat_name: laneB.best_hat_id ? (hatNameMap.get(laneB.best_hat_id) ?? null) : null,
            best_hat_score: laneB.best_hat_score,
            cluster_status: laneB.cluster_status,
            assigned_cluster_uuid: laneB.assigned_cluster_uuid,
            cluster_similarity: laneB.cluster_similarity,
            topic_model_version_id: laneB.topic_model_version_id,
            processed_at: laneB.processed_at,
            config_hash: laneB.config_hash,
            semantic_tags: laneB.semantic_tags_json,
            semantic_tags_count: Array.isArray(laneB.semantic_tags_json)
              ? laneB.semantic_tags_json.length
              : 0,
            components: laneB.semantic_relevance_components_json,
          }
        : null,
      lane_d: laneD
        ? {
            decision_status: laneD.decision_status,
            final_hat_id: laneD.final_hat_id,
            final_hat_name: laneD.final_hat_id
              ? (hatNameMap.get(laneD.final_hat_id) ?? null)
              : null,
            final_hat_score: laneD.final_hat_score,
            urgency_score: laneD.urgency_score,
            urgency_band: laneD.urgency_band,
            importance_score: laneD.importance_score,
            importance_band: laneD.importance_band,
            recommended_agent_id: laneD.recommended_agent_id,
            recommended_agent_name: laneD.recommended_agent_id
              ? (agentNameMap.get(laneD.recommended_agent_id) ?? null)
              : null,
            takeover_status: laneD.takeover_status,
            takeover_confidence: laneD.takeover_confidence,
            processed_at: laneD.processed_at,
            config_hash: laneD.config_hash,
            relationship_score: asNumber(relationshipSignals.relationship_score),
            prior_inbound_count: asNumber(relationshipSignals.prior_inbound_count),
            prior_outbound_count: asNumber(relationshipSignals.prior_outbound_count),
            sender_domain: normalizeText(relationshipSignals.sender_domain),
            domain_inbound_count: asNumber(relationshipSignals.domain_inbound_count),
            domain_outbound_count: asNumber(relationshipSignals.domain_outbound_count),
            reciprocal_thread_count: asNumber(relationshipSignals.reciprocal_thread_count),
            sender_known: asBoolean(relationshipSignals.sender_known),
            current_thread_has_prior_outbound: asBoolean(
              relationshipSignals.current_thread_has_prior_outbound
            ),
            relationship_signals: relationshipSignals,
            decision_trace: decisionTrace,
            top_hat_candidates: asArray(laneD.top_hat_candidates_json),
            takeover_reasons: asArray(laneD.takeover_reasons_json),
          }
        : null,
    }
    return {
      ...normalized,
      reason_chips: buildReasonChips(normalized),
    }
  })
}

/** One scoped population owns filtering, global counts and page selection. Decoration runs only
 * for its selected IDs. Retained E overrides have already passed the canonical input identity. */
export { workspaceListSelectionSql } from '../db/repositories/emailMessage'

export class EmailGateEmailsService {
  private readonly db: Kysely<Database>

  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db
  }

  private async classificationMessage(db: Kysely<Database>, input: {tenantId: string; userId: string; emailId: string}, lock=false) { return emailMessageSync.readClassificationOwnerMessage(input,lock,db.isTransaction ? db as Transaction<Database> : undefined) }

  private classificationSender(message: Record<string, unknown>) {
    return (
      (
        normalizeText(message.from_email_norm) ??
        normalizeText(toRecord(message.from_addr).email) ??
        normalizeText(toRecord(message.from_addr).address)
      )?.toLowerCase() ?? null
    )
  }

  async getClassification(input: {
    tenantId: string
    userId: string
    emailId: string
    limit?: number
    offset?: number
  }) {
    const message = await this.classificationMessage(this.db, input)
    const limit = Math.max(1, Math.min(100, input.limit ?? 50))
    const offset = Math.max(0, input.offset ?? 0)
    const historyQuery = this.db
      .selectFrom('email_classification_correction')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('email_id', '=', input.emailId)
    const sender = this.classificationSender(message)
    const [history, count, reasonResult, pendingQuestion] = await Promise.all([
      historyQuery
        .select([
          'id',
          'email_id',
          'field',
          'action',
          'previous_value',
          'value',
          'reason_ids',
          'free_text',
          'created_at',
        ])
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .offset(offset)
        .execute(),
      historyQuery.select(this.db.fn.countAll<string>().as('total')).executeTakeFirstOrThrow(),
      new InboundEmailRulesService({ db: this.db }).getClassificationReasons({
        ...input,
        includeArchived: true,
      }),
      sender
        ? this.db
            .selectFrom('email_classification_rule')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('user_id', '=', input.userId)
            .where('sender_email_norm', '=', sender)
            .where('status', '=', 'pending')
            .executeTakeFirst()
        : null,
    ])
    const reasonsById = new Map(reasonResult.rows.map((reason) => [reason.id, reason]))
    const total = Number(count.total)
    return {
      can_write: true,
      reasons: reasonResult.rows.filter((reason) => reason.archived_at === null),
      history: {
        rows: history.map((row) => ({
          ...row,
          reasons: row.reason_ids.map((id) => {
            const reason = reasonsById.get(id)
            return reason
              ? { id, label: reason.label, archived_at: reason.archived_at }
              : { id, label: id, archived_at: null, missing: true }
          }),
        })),
        total,
        limit,
        offset,
        has_more: offset + history.length < total,
      },
      pending_question: pendingQuestion ?? null,
    }
  }

  async saveClassification(input: {
    tenantId: string
    userId: string
    emailId: string
    action: 'correct' | 'confirm'
    field?: 'importance' | 'urgency'
    value?: EmailWorkspaceBand
    reason_ids?: string[]
    free_text?: string | null
  }) {
    await this.db.transaction().execute(async (trx) => {
      const message = await this.classificationMessage(trx, input, true)
      const sender = this.classificationSender(message)
      // Same lock idiom as canonical gate settings; serializes two distinct mails from one sender.
      if (sender)
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(
        ${`email-classification:${input.tenantId}:${input.userId}:${sender}`}, 0))`.execute(trx)
      const reasonIds = [...new Set(input.reason_ids ?? [])]
      if (reasonIds.length) {
        const reasons = await trx
          .selectFrom('email_classification_reason')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', reasonIds)
          .where('archived_at', 'is', null)
          .forShare()
          .execute()
        if (reasons.length !== reasonIds.length)
          throw new OperationError('Invalid or archived reason', 'INVALID_REASON', 400)
      }
      const [current] = await enrichWorkspaceRows(trx, input.tenantId, [message])
      const fields =
        input.action === 'confirm' ? (['importance', 'urgency'] as const) : [input.field!]
      for (const field of fields) {
        const effective = toRecord(current[`effective_${field}`])
        const previous = effective.band as EmailWorkspaceBand | null
        const value = input.action === 'confirm' ? previous : input.value!
        if (!value)
          throw new OperationError(
            'No classification to confirm yet',
            'CLASSIFICATION_UNAVAILABLE',
            409
          )
        if (input.action === 'correct' && previous === value) {
          throw new OperationError(
            'Choose a different value or confirm this classification',
            'CLASSIFICATION_UNCHANGED',
            400
          )
        }
        await trx
          .insertInto('email_classification_correction')
          .values({
            tenant_id: input.tenantId,
            email_id: message.id,
            user_id: message.user_id,
            actor_user_id: input.userId,
            field,
            action: input.action,
            previous_value: previous,
            value,
            reason_ids: reasonIds,
            free_text: normalizeText(input.free_text),
          })
          .execute()
        if (input.action !== 'correct' || !sender) continue
        // Each mail contributes only its latest actual correction; confirmations cannot train.
        const latest = await emailMessageSync.collectEmailMessagePages(after => emailMessageSync.readLatestSenderCorrectionsPage(input,field,sender,trx,after))
        latest.sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime() ||
            b.id.localeCompare(a.id)
        )
        if (latest.length >= 2 && latest[0].value === value && latest[1].value === value) {
          await trx
            .insertInto('email_classification_rule')
            .values({
              tenant_id: input.tenantId,
              user_id: message.user_id,
              actor_user_id: input.userId,
              sender_email_norm: sender,
              scope: 'sender',
              match_value: sender,
              field,
              value,
              status: 'pending',
              answered_at: null,
              revoked_at: null,
            })
            .onConflict((oc) =>
              oc.columns(['tenant_id', 'user_id', 'sender_email_norm']).doNothing()
            )
            .execute()
        }
      }
    })
    if (input.action === 'correct') {
      try {
        await refreshInboundMailAdmissions(this.db, input, { correctionOn: input.emailId })
      } catch {
        console.warn('Mail admission recalculation unavailable after classification correction', {
          tenant_id: input.tenantId, message_id: input.emailId,
        })
      }
    }
    return this.classificationWriteResponse(input)
  }

  async answerClassificationRule(input: {
    tenantId: string
    userId: string
    emailId: string
    rule_id: string
    answer: 'yes' | 'no'
    scope?: 'sender' | 'domain'
  }) {
    await this.db.transaction().execute(async (trx) => {
      const message = await this.classificationMessage(trx, input, true)
      const sender = this.classificationSender(message)
      if (!sender) throw new OperationError('Rule not found', 'NOT_FOUND', 404)
      const rule = await trx
        .selectFrom('email_classification_rule')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('id', '=', input.rule_id)
        .where('sender_email_norm', '=', sender)
        .forUpdate()
        .executeTakeFirst()
      if (!rule) throw new OperationError('Rule not found', 'NOT_FOUND', 404)
      const status = input.answer === 'yes' ? ('active' as const) : ('declined' as const)
      const scope = input.answer === 'yes' ? (input.scope ?? 'sender') : 'sender'
      if (rule.status !== 'pending') {
        if (rule.status === status && rule.scope === scope) return
        throw new OperationError(
          'This question has already been answered',
          'RULE_ALREADY_ANSWERED',
          409
        )
      }
      const domain = sender.slice(sender.lastIndexOf('@') + 1)
      if (scope === 'domain' && (!sender.includes('@') || !domain))
        throw new OperationError('Invalid sender domain', 'INVALID_DOMAIN', 400)
      await trx
        .updateTable('email_classification_rule')
        .set({
          status,
          scope,
          match_value: scope === 'domain' ? domain : sender,
          answered_at: new Date(),
          actor_user_id: input.userId,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('id', '=', rule.id)
        .execute()
    })
    return this.classificationWriteResponse(input)
  }

  private async classificationWriteResponse(input: {
    tenantId: string
    userId: string
    emailId: string
  }) {
    const [mail, classification] = await Promise.all([
      this.getDetail(input),
      this.getClassification(input),
    ])
    if (!mail) throw new OperationError('Email not found', 'NOT_FOUND', 404)
    return { mail, classification }
  }

  // Existing producers omit defer_totals and continue receiving exact numeric totals.
  async list(input: EmailGateEmailsQuery & { defer_totals?: false }): Promise<Extract<
    Awaited<ReturnType<EmailGateEmailsService['listSnapshot']>>, { meta: { total: number } }
  >>
  async list(input: EmailGateEmailsQuery): Promise<Awaited<ReturnType<EmailGateEmailsService['listSnapshot']>>>
  async list(input: EmailGateEmailsQuery) {
    return this.listSnapshot(input)
  }

  async listMetrics(input: EmailGateEmailsQuery) {
    const { meta, metrics } = await this.listSnapshot(input, 'metrics')
    return { meta, metrics }
  }

  private async listSnapshot(input: EmailGateEmailsQuery, output: 'rows' | 'metrics' = 'rows') {
    // Counts, selected IDs and their source rows must share a snapshot: a concurrent deletion
    // must not turn a selected page ID into a missing row between the two SELECTs.
    return this.db.transaction().setIsolationLevel('repeatable read').execute(async db => {
      const { next: _next, ...snapshot } = await emailMessageSync.readGateWorkspaceSnapshot(input, db, output)
      if (output === 'metrics') return { ...snapshot, rows: [] }

      const prepared = new Set(snapshot.rows.filter(row => row.prepared).map(row => row.id))
      const [rows, labels] = await timeCandidatePhase('workspace_enrich', () =>
        Promise.all([
          enrichWorkspaceRows(db, input.tenantId, snapshot.rows),
          input.compact === '1' && normalizeText(input.search)
            ? new KyselyEmailInboundGateVerdictReader(db).readMailLabels({
                tenantId: input.tenantId,
                authorizedMessageIds: snapshot.rows.map(row => row.id),
              })
            : null,
        ])
      )
      return {
        ...snapshot,
        rows: rows.map(row => ({
          ...row,
          prepared: prepared.has(String(row.id)),
          ...(labels && { mail_labels: labels.get(String(row.id)) ?? [] }),
        })),
      }
    })
  }

  /** Provider Inbox observation and stored coverage are distinct; GET never calls providers. */
  async readMailboxAccounts(input:{tenantId:string;userId:string},db:Kysely<Database>=this.db) { return emailMessageSync.collectEmailMessagePages(after => emailMessageSync.readMailboxAccountRowsPage(input,db.isTransaction ? db as Transaction<Database> : undefined,after)) }

  /** UI reads are source reads, without AI admission, enrichment or provider calls. */
  async readMailboxMessages(input: {
    tenantId: string; userId: string; accountId: string; threadId?: string; messageId?: string
    limit: number; cursor?: string; search?: string; folder?: 'inbox' | 'sent' | 'drafts' | 'spam' | 'archive' | 'other'; unread?: boolean
    date_from?: string; date_to?: string
  }) { const { next: _next, ...page } = await emailMessageSync.readMailboxMessagePage(input); return page }

  async getDetail(input: { tenantId: string; userId: string; emailId: string; includeDrafts?: boolean }) {
    const baseRow = await emailMessageSync.readWorkspaceMessageDetail(input)

    if (!baseRow) return null
    if (baseRow.raw == null) await hydrateEmailMessageRaw(this.db, input.tenantId, baseRow)
    if (baseRow.body_html == null) await hydrateEmailBodyHtml(this.db, input.tenantId, [baseRow])

    const [enrichedRows, attachments] = await Promise.all([
      enrichWorkspaceRows(this.db, input.tenantId, [baseRow]),
      this.db
        .selectFrom('email_attachment as ea')
        .leftJoin('email_attachment_source as eas', 'eas.email_attachment_id', 'ea.id')
        .select([
          'ea.id',
          'ea.email_message_id',
          'ea.filename',
          'ea.mime_type',
          'ea.size_bytes',
          'ea.asset_id',
          'ea.asset_version_id',
          'ea.dam_ingest_status',
          'ea.is_inline',
          'ea.content_id',
          'ea.disposition',
          'ea.provider_part_id',
          'ea.raw',
          'eas.provider_message_id',
          'eas.provider_attachment_id',
          'eas.fetch_hint',
        ])
        .where('ea.tenant_id', '=', input.tenantId)
        .where('ea.user_id', '=', input.userId)
        .where('ea.email_message_id', '=', input.emailId)
        .where('ea.deleted_at', 'is', null).where('ea.superseded_by_attachment_id', 'is', null)
        .orderBy('ea.is_inline', 'asc')
        .orderBy('ea.filename', 'asc')
        .execute(),
    ])

    const remoteImages = await emailMessageSync.readRemoteImagePermission(input)
    const flags = toRecord(baseRow.flags)
    const preview = toRecord(flags.mail_content_preview)
    const summaryIsCurrent = preview.source === 'summary' &&
      preview.source_hash === emailReplyJudgmentSourceHash(baseRow)
    return {
      ...enrichedRows[0],
      // Historic pseudo-summaries are provider excerpts, not SARA-authored summaries.
      ai_summary: summaryIsCurrent ? baseRow.ai_summary : null,
      preview_src: summaryIsCurrent ? 'summary' : baseRow.snippet || baseRow.body_clean_text || baseRow.body_text ? 'literal_start' : 'none',
      attachments,
      // The user's persisted per-mail choice to load this mail's remote images.
      remote_images_allowed: Boolean(remoteImages),
    }
  }

  /** Remember, for this user only, that this exact mail may load its remote images. Idempotent. */
  async allowRemoteImages(input: { tenantId: string; userId: string; emailId: string }) {
    await this.db.transaction().execute(async (trx) => {
      const message = await emailMessageSync.readRemoteImageOwnerMessage(input,trx)
      if (!message) throw new OperationError('Email not found', 'NOT_FOUND', 404)
      await emailMessageSync.insertRemoteImagePermission(input,trx)
    })
    return { remote_images_allowed: true }
  }
}

export const emailGateEmailsService = new EmailGateEmailsService()
