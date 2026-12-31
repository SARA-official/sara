import { proposalSourceAccess } from './ProposalAccess'
import * as emailMessageRepository from '../db/repositories/emailMessage'
import { calendarEventActiveSql, calendarStoredEventActiveSql } from './CalendarOwnerSettings'
import { emailMessageCorrespondencePredicate } from './MailIdentityService'
import { getDatabase, type Database } from '../config/database'
import { sql, type Kysely } from 'kysely'
import { getLatestRowsForEmails } from './EmailGateEmailsService'

type SourceType = 'email_message' | 'calendar_event' | 'task' | 'notes'
type UserState = 'new' | 'seen' | 'pinned' | 'snoozed' | 'done' | 'ignored'
type StepBNextAction = 'reply' | 'task' | 'calendar' | 'delegate' | 'none'
type FeedSortBy = 'initial' | 'priority' | 'rank' | 'urgency' | 'importance' | 'trust'
type FeedSortDir = 'asc' | 'desc'
type FeedbackKind = 'override' | 'thumbs_up' | 'thumbs_down' | 'note' | 'reset'
type PolicySource = 'base_model' | 'learning_profile' | 'manual_override'


function isSourceType(value: string): value is SourceType {
  return ['email_message', 'calendar_event', 'task', 'notes'].includes(value)
}

interface ScoreDimensions {
  rank: number
  urgency: number
  importance: number
  trust: number
}

interface ScoreWeights {
  rank: number
  urgency: number
  importance: number
  trust: number
}

const DEFAULT_SCORE_WEIGHTS: ScoreWeights = {
  rank: 1,
  urgency: 1,
  importance: 1,
  trust: 1,
}

interface ScoreBreakdown {
  model_scores: ScoreDimensions
  profile_scores: ScoreDimensions
  override_scores: {
    rank: number | null
    urgency: number | null
    importance: number | null
    trust: number | null
  }
  effective_scores: ScoreDimensions & { priority: number }
  profile_version: number | null
  weights_used: ScoreWeights
  policy_source: PolicySource
  score_contributions: {
    rank: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
    urgency: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
    importance: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
    trust: {
      base: number
      profile_delta: number
      profile: number
      override: number | null
      effective: number
    }
  }
}

export interface FeedItemFeedbackHistoryEntry {
  id: string
  feedback_kind: FeedbackKind
  rank_override: number | null
  urgency_override: number | null
  importance_override: number | null
  trust_override: number | null
  note: string | null
  context_json: Record<string, unknown>
  user_id: string
  created_at: Date
}

export interface FeedFeedbackWriteResult {
  success: true
  feedback_id: string
  learning_event_id: string
  effective_scores: ScoreDimensions & { priority: number }
}

export interface FeedLearningProfile {
  id: string
  tenant_id: string
  hat_id: string
  profile_type: 'feed_ranking'
  version: number
  status: 'draft' | 'active' | 'archived'
  source_event_count: number
  weights_json: Record<string, unknown>
  calibration_json: Record<string, unknown>
  metrics_json: Record<string, unknown>
  trained_at: Date
  activated_at: Date | null
  created_by_user_id: string | null
  created_at: Date
}

export interface FeedDiagnostics {
  total_items: number
  state_counts: Record<string, number>
  user_state_counts: Record<string, number>
  visible_counts: {
    ready: number
    stale: number
    total: number
  }
  top_stale_reasons: Array<{
    key: string
    value: string
    count: number
  }>
  reason_facets: Array<{
    key: string
    value: string
    count: number
  }>
}

function toNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function toNullableScore(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return null
  return clamp(parsed, 0, 100)
}

function toWeight(value: unknown, fallback = 1): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return clamp(parsed, 0.5, 1.5)
}

function parseScoreWeights(value: unknown): ScoreWeights {
  const obj = asObject(value)
  return {
    rank: toWeight(obj.rank, DEFAULT_SCORE_WEIGHTS.rank),
    urgency: toWeight(obj.urgency, DEFAULT_SCORE_WEIGHTS.urgency),
    importance: toWeight(obj.importance, DEFAULT_SCORE_WEIGHTS.importance),
    trust: toWeight(obj.trust, DEFAULT_SCORE_WEIGHTS.trust),
  }
}

function applyWeight(baseScore: number, weight: number): number {
  return clamp(baseScore * weight, 0, 100)
}

function hasAnyOverride(override: {
  rank: number | null
  urgency: number | null
  importance: number | null
  trust: number | null
}): boolean {
  return (
    override.rank !== null ||
    override.urgency !== null ||
    override.importance !== null ||
    override.trust !== null
  )
}

function scorePriority(scores: ScoreDimensions): number {
  return scores.rank + scores.urgency + scores.importance + scores.trust
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  return fallback
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function toDate(value: unknown): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isFinite(date.getTime()) ? date : null
}

function parseEmailSender(value: unknown): { name: string | null; email: string | null } {
  if (!value) return { name: null, email: null }
  const obj = Array.isArray(value) ? asObject(value[0]) : asObject(value)
  return {
    name: asString(obj.name) ?? asString(obj.display_name) ?? null,
    email: asString(obj.email) ?? asString(obj.address) ?? null,
  }
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value)} AS jsonb)`
}

function parseReasons(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.filter((item) => item && typeof item === 'object') as Array<Record<string, unknown>>
}

function parseTriageFromReasons(value: unknown): {
  route: string | null
  spam_score: number
  urgent_score: number
  important_score: number
  reasons: Array<Record<string, unknown>>
} {
  if (!value || typeof value !== 'object') {
    return { route: null, spam_score: 0, urgent_score: 0, important_score: 0, reasons: [] }
  }
  const root = value as Record<string, unknown>
  const triage =
    root.triage && typeof root.triage === 'object' ? (root.triage as Record<string, unknown>) : {}
  return {
    route: typeof triage.route === 'string' ? triage.route : null,
    spam_score: clamp(toNumber(triage.spam_score, 0), 0, 100),
    urgent_score: clamp(toNumber(triage.urgent_score, 0), 0, 100),
    important_score: clamp(toNumber(triage.important_score, 0), 0, 100),
    reasons: parseReasons(triage.reasons),
  }
}

function extractTriageTransparencyReasons(
  reasons: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return reasons
    .filter((reason) => {
      const key = asString(reason.key) ?? asString(reason.signal) ?? ''
      return key.startsWith('sender_policy') || key.startsWith('lexical_')
    })
    .slice(0, 16)
}

function parseStepB(value: unknown): {
  exists: boolean
  category: string | null
  intent: string | null
  suggested_next_action: StepBNextAction
  confidence: number
  urgent_score: number
  important_score: number
  reasoning: string | null
} {
  if (!value || typeof value !== 'object') {
    return {
      exists: false,
      category: null,
      intent: null,
      suggested_next_action: 'none',
      confidence: 0,
      urgent_score: 0,
      important_score: 0,
      reasoning: null,
    }
  }
  const root = value as Record<string, unknown>
  const nextRaw = String(root.suggested_next_action ?? '').toLowerCase()
  const nextAction: StepBNextAction = ['reply', 'task', 'calendar', 'delegate', 'none'].includes(
    nextRaw
  )
    ? (nextRaw as StepBNextAction)
    : 'none'
  return {
    exists: true,
    category: asString(root.category)?.toLowerCase() ?? null,
    intent: asString(root.intent)?.toLowerCase() ?? null,
    suggested_next_action: nextAction,
    confidence: clamp(toNumber(root.confidence, 0), 0, 1),
    urgent_score: clamp(toNumber(root.urgent_score, 0), 0, 100),
    important_score: clamp(toNumber(root.important_score, 0), 0, 100),
    reasoning: asString(root.reasoning),
  }
}

function isNegativeStepB(stepB: ReturnType<typeof parseStepB>): {
  negative: boolean
  reason: string
} {
  if (!stepB.exists) return { negative: true, reason: 'step_b_missing' }

  const category = stepB.category ?? ''
  const intent = stepB.intent ?? ''
  const negativeCategories = new Set([
    'spam',
    'promotional',
    'newsletter',
    'marketing',
    'advertisement',
    'ads',
    'social',
  ])
  const negativeIntents = new Set(['spam', 'promotional', 'newsletter', 'marketing', 'ads'])

  if (negativeCategories.has(category)) {
    return { negative: true, reason: `step_b_category_${category}` }
  }
  if (negativeIntents.has(intent)) {
    return { negative: true, reason: `step_b_intent_${intent}` }
  }

  if (stepB.suggested_next_action === 'none') {
    if (stepB.urgent_score <= 25 && stepB.important_score <= 25) {
      return { negative: true, reason: 'step_b_none_low_priority' }
    }
    return { negative: true, reason: 'step_b_none_no_action' }
  }

  return { negative: false, reason: 'step_b_positive' }
}

/* --------------------------------------------------------------------------------------------- *
 * Canonical Lane-D decision (D4 invariant 2)
 *
 * D4 invariant 2, verbatim from `docs/email-inbound/specs/agents/enrichment-feed.md`:
 * "the feed **consumes** the canonical Lane-D result — `importance_band`, `urgency_band`,
 * `final_hat_id`, `decision_status` — and **must not make a second routing decision**."
 *
 * Everything below reads `email_lane_d_result` and copies. It never re-scores, never re-routes and
 * never falls back to the legacy Step A/B triage values when the canonical decision is absent.
 * --------------------------------------------------------------------------------------------- */

/** Same vocabulary the inbound presentation layer uses to report a missing stage result. */
type CanonicalAbsenceReason = 'not_processed' | 'skipped' | 'unavailable' | 'incomplete'

interface CanonicalDecisionPresent {
  present: true
  decision_status: 'complete'
  final_hat_id: string
  urgency_score: number
  importance_score: number
  urgency_band: string | null
  importance_band: string | null
}

interface CanonicalDecisionAbsent {
  present: false
  /** The stored `decision_status`, or `null` when Lane D produced no row at all. */
  decision_status: string | null
  absence_reason: CanonicalAbsenceReason
}

type CanonicalDecision = CanonicalDecisionPresent | CanonicalDecisionAbsent

const CANONICAL_DECISION_NOT_PROCESSED: CanonicalDecisionAbsent = {
  present: false,
  decision_status: null,
  absence_reason: 'not_processed',
}

/**
 * Reads a score that is going to be copied, not derived.
 *
 * Deliberately unclamped: Lane D already emits a 0-100 score, and clamping a copied value would be
 * a transform of the canonical decision.
 */
function toCopiedScore(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Classifies the latest `email_lane_d_result` row for one message.
 *
 * A row that says `complete` but carries no hat or no scores is reported as `incomplete` rather
 * than half-copied: filling one half from Lane D and the other half from the legacy triage is
 * exactly the second decision D4 invariant 2 forbids.
 */
function toCanonicalDecision(row: Record<string, unknown> | undefined): CanonicalDecision {
  if (!row) return CANONICAL_DECISION_NOT_PROCESSED

  const status = asString(row.decision_status)
  if (status === 'skipped' || status === 'unavailable') {
    return { present: false, decision_status: status, absence_reason: status }
  }
  if (status !== 'complete') {
    return { present: false, decision_status: status, absence_reason: 'incomplete' }
  }

  const finalHatId = asString(row.final_hat_id)
  const urgencyScore = toCopiedScore(row.urgency_score)
  const importanceScore = toCopiedScore(row.importance_score)
  if (finalHatId === null || urgencyScore === null || importanceScore === null) {
    return { present: false, decision_status: status, absence_reason: 'incomplete' }
  }

  return {
    present: true,
    decision_status: 'complete',
    final_hat_id: finalHatId,
    urgency_score: urgencyScore,
    importance_score: importanceScore,
    urgency_band: asString(row.urgency_band),
    importance_band: asString(row.importance_band),
  }
}

/**
 * The canonical block of a feed item's `reasons`.
 *
 * `type: 'canonical'` separates these entries from the legacy `type: 'triage'` ones, so a consumer
 * can tell what the runtime decided from what the legacy triage merely observed. Absence is stated
 * as an entry, never as a missing entry.
 */
function buildCanonicalReasons(decision: CanonicalDecision): Array<Record<string, unknown>> {
  if (decision.present) {
    return [
      { type: 'canonical', key: 'source', value: 'email_lane_d_result' },
      { type: 'canonical', key: 'decision_status', value: decision.decision_status },
      { type: 'canonical', key: 'final_hat_id', value: decision.final_hat_id },
      { type: 'canonical', key: 'urgency_band', value: decision.urgency_band },
      { type: 'canonical', key: 'importance_band', value: decision.importance_band },
    ]
  }
  return [
    { type: 'canonical', key: 'source', value: 'email_lane_d_result' },
    { type: 'canonical', key: 'decision_status', value: decision.decision_status },
    { type: 'canonical', key: 'decision_absent', value: decision.absence_reason },
    // `urgency_score` / `importance_score` are NOT NULL with a 0 default, so "absent" cannot be
    // written as SQL NULL. It is written as 0 and declared here: a consumer must read this marker,
    // not the zeros, to learn that the item carries no canonical scores. The item is also left in
    // state 'stale' so no ready-feed consumer treats it as decided.
    { type: 'canonical', key: 'scores_absent', value: true },
  ]
}

/* --------------------------------------------------------------------------------------------- *
 * Duplicate collapse (decided 2026-08-13, "Candidate 3")
 *
 * Lane A already computes `email_qualification.dedup_fingerprint` (sender + normalized subject +
 * body hash) and `dedup_status` on every qualification, and measured on dev 2026-08-10 36.7% of
 * KEEP mail carries `dedup_status = 'duplicate'` — consumed by nothing
 * (`docs/email-inbound/findings/triage-quality-2026-08-10.md` §Candidate 3).
 *
 * This collapses those occurrences into ONE feed object with multiple sources. Three boundaries
 * make it safe to do here:
 *
 * 1. **Presentation only.** Every occurrence is still materialized as its own
 *    `prepared_feed_item` row with its own canonical scores and state. Collapse adds `type:'dedup'`
 *    reasons and changes nothing else — no schema change (the v2 slot is occupied), no row removal.
 * 2. **Canonical membership stays Lane D's** (D4 invariant 2). A non-primary occurrence keeps the
 *    exact `state` its own canonical decision earned; it is *marked* `collapsed_into`, never
 *    demoted to 'stale' and never dropped. Folding is the UI's job, and the data trail behind the
 *    fold stays complete — the same "present and marked, never silently absent" rule the
 *    canonical-membership block above records for gate-blocked mail (product decision 2026-08-10).
 * 3. **Grouping is per tenant + fingerprint, never per account.** The same message arriving on a
 *    google *and* a microsoft account is exactly the multiple-sources case the owner asked for, so
 *    `source_provider` / `source_account_id` are carried as occurrence detail, never as group key.
 *
 * A fingerprint that is null or empty never groups (each such mail is its own object), and
 * `dedup_status = 'unknown'` never groups — Lane A writes 'unknown' precisely when it could not
 * establish the verdict, so it is not evidence of a duplicate. Any other status groups: Lane A
 * stamps the first arrival 'unique' and only later copies 'duplicate', so requiring 'duplicate' on
 * every member would leave the original ungrouped and split the pair.
 * --------------------------------------------------------------------------------------------- */

/** Lane A's verdict for "I could not establish a dedup verdict" — never evidence of a duplicate. */
const DEDUP_STATUS_NEVER_GROUPS = 'unknown'

/** One occurrence of a fingerprint group, in the order the primary's payload lists them. */
interface DedupOccurrence {
  email_id: string
  received_at: string | null
  source_provider: string | null
  source_account_id: string | null
}

interface DedupCollapse {
  fingerprint: string
  /** Occurrences in the group, primary included. Only groups of 2 or more are built at all. */
  count: number
  /** The newest occurrence. Ties break on `email_id` so the choice is stable across compiles. */
  primary_email_id: string
  /** Distinct non-null providers, sorted — the "multiple sources" the collapsed card shows. */
  sources: string[]
  occurrences: DedupOccurrence[]
}

interface DedupQualification {
  fingerprint: string | null
  status: string | null
  source_provider: string | null
  source_account_id: string | null
}

function toIsoOrNull(value: unknown): string | null {
  const date = toDate(value)
  return date ? date.toISOString() : null
}

function toDedupQualification(row: Record<string, unknown>): DedupQualification {
  return {
    fingerprint: asString(row.dedup_fingerprint),
    status: asString(row.dedup_status),
    source_provider: asString(row.source_provider),
    source_account_id: asString(row.source_account_id),
  }
}

/**
 * Groups one compile page's briefs by dedup fingerprint.
 *
 * Returns a lookup from every member's email id to the shared group. Singletons are absent from
 * the map entirely, so a mail with a unique fingerprint — or with none — is left untouched.
 */
function buildDedupCollapseMap(
  briefs: Array<Record<string, unknown>>,
  qualifications: Map<string, DedupQualification>
): Map<string, DedupCollapse> {
  const groups = new Map<string, DedupOccurrence[]>()

  for (const brief of briefs) {
    const emailId = String(brief.email_message_id)
    const qualification = qualifications.get(emailId)
    if (!qualification) continue

    const fingerprint = qualification.fingerprint
    if (fingerprint === null) continue
    if (qualification.status === DEDUP_STATUS_NEVER_GROUPS) continue

    const occurrences = groups.get(fingerprint) ?? []
    occurrences.push({
      email_id: emailId,
      received_at: toIsoOrNull(brief.received_at),
      source_provider: asString(brief.source_provider) ?? qualification.source_provider,
      source_account_id: asString(brief.source_account_id) ?? qualification.source_account_id,
    })
    groups.set(fingerprint, occurrences)
  }

  const byEmailId = new Map<string, DedupCollapse>()
  for (const [fingerprint, occurrences] of groups) {
    if (occurrences.length < 2) continue

    // Newest first. `received_at` may be absent on either side; a missing timestamp sorts last so
    // it can never win the primary slot away from a dated occurrence.
    const ordered = [...occurrences].sort((a, b) => {
      const left = a.received_at ? Date.parse(a.received_at) : Number.NEGATIVE_INFINITY
      const right = b.received_at ? Date.parse(b.received_at) : Number.NEGATIVE_INFINITY
      if (left !== right) return right - left
      return a.email_id.localeCompare(b.email_id)
    })

    const collapse: DedupCollapse = {
      fingerprint,
      count: ordered.length,
      primary_email_id: ordered[0].email_id,
      sources: [
        ...new Set(
          ordered
            .map((occurrence) => occurrence.source_provider)
            .filter((provider): provider is string => provider !== null)
        ),
      ].sort(),
      occurrences: ordered,
    }

    for (const occurrence of ordered) {
      byEmailId.set(occurrence.email_id, collapse)
    }
  }

  return byEmailId
}

/**
 * The dedup block of a feed item's `reasons`.
 *
 * `type: 'dedup'` keeps these separable from the canonical and legacy-triage entries. The primary
 * carries the whole group (count, sources, per-occurrence references); a non-primary carries the
 * back-reference that lets the UI fold it under the primary without losing it.
 */
function buildDedupReasons(
  collapse: DedupCollapse | undefined,
  emailId: string
): Array<Record<string, unknown>> {
  if (!collapse) return []

  const isPrimary = collapse.primary_email_id === emailId
  const shared = [
    { type: 'dedup', key: 'fingerprint', value: collapse.fingerprint },
    { type: 'dedup', key: 'duplicate_count', value: collapse.count },
    { type: 'dedup', key: 'role', value: isPrimary ? 'primary' : 'collapsed_into' },
  ]

  if (isPrimary) {
    return [
      ...shared,
      { type: 'dedup', key: 'sources', value: collapse.sources },
      { type: 'dedup', key: 'occurrences', value: collapse.occurrences },
    ]
  }

  return [...shared, { type: 'dedup', key: 'collapsed_into', value: collapse.primary_email_id }]
}

export class PreparedFeedService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * Batched canonical-decision read for one compile page.
   *
   * One query for the whole page — `getLatestRowsForEmails` is the same latest-row helper Lane B/D
   * and the gate workspace already use — never one query per feed row.
   */
  private async loadCanonicalDecisions(
    tenantId: string,
    emailIds: string[]
  ): Promise<Map<string, CanonicalDecision>> {
    const rows = await getLatestRowsForEmails(this.db, 'email_lane_d_result', tenantId, emailIds)
    const byEmailId = new Map<string, CanonicalDecision>()
    for (const row of rows) {
      byEmailId.set(String(row.email_id), toCanonicalDecision(row as Record<string, unknown>))
    }
    return byEmailId
  }

  /**
   * Batched Lane-A dedup read for one compile page.
   *
   * Same latest-row helper as the canonical read — one `email_qualification` query for the whole
   * page, never one per feed row.
   */
  private async loadDedupCollapses(
    tenantId: string,
    briefs: Array<Record<string, unknown>>
  ): Promise<Map<string, DedupCollapse>> {
    const rows = await getLatestRowsForEmails(
      this.db,
      'email_qualification',
      tenantId,
      briefs.map((row) => String(row.email_message_id))
    )
    const qualifications = new Map<string, DedupQualification>()
    for (const row of rows) {
      qualifications.set(String(row.email_id), toDedupQualification(row as Record<string, unknown>))
    }
    return buildDedupCollapseMap(briefs, qualifications)
  }

  private async backfillPreparedBriefsFromSource(input: {
    tenantId: string
    userId: string
    limit: number
  }): Promise<{ emails: number; schedules: number }> {
    let emails = 0
    let schedules = 0
    const now = new Date()
    let emailError: Error | null = null
    let scheduleError: Error | null = null

    try {
      const emailRows = (await emailMessageRepository.readPreparedBriefSourcesPage({ tenantId: input.tenantId }, input)).rows

      for (const row of emailRows) {
        const flags = asObject(row.flags)
        const stepA = asObject(flags.triage_step_a)
        const route = (typeof stepA.route === 'string' ? stepA.route : null) ?? 'needs_ai'
        const spamScore = clamp(toNumber(stepA.spam_score ?? flags.spam_score ?? 0), 0, 100)
        const urgentScore = clamp(toNumber(stepA.urgent_score ?? flags.urgent_score ?? 0), 0, 100)
        const importantScore = clamp(
          toNumber(stepA.important_score ?? flags.important_score ?? 0),
          0,
          100
        )
        const triageScore = clamp(
          toNumber(stepA.triage_score ?? (urgentScore + importantScore) / 2),
          0,
          100
        )
        const priorityScore = route === 'spam' || route === 'ignore' ? 0 : triageScore
        const receivedAt = toDate(row.received_at) ?? toDate(row.sent_at) ?? now

        await this.db
          .insertInto('prepared_email_brief')
          .values({
            tenant_id: input.tenantId,
            user_id: input.userId,
            email_message_id: row.id,
            thread_id: row.thread_id,
            subject_display: row.subject || '(No subject)',
            snippet: row.snippet,
            received_at: receivedAt,
            priority_score: priorityScore,
            priority_reasons: {
              source: 'autonomy_backfill',
              triage: {
                route,
                spam_score: spamScore,
                urgent_score: urgentScore,
                important_score: importantScore,
                reasons: [],
              },
            } as any,
            source_provider: row.source_provider,
            source_account_id: row.source_account_id,
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'user_id', 'email_message_id']).doUpdateSet({
              thread_id: row.thread_id,
              subject_display: row.subject || '(No subject)',
              snippet: row.snippet,
              received_at: receivedAt,
              priority_score: priorityScore,
              priority_reasons: {
                source: 'autonomy_backfill',
                triage: {
                  route,
                  spam_score: spamScore,
                  urgent_score: urgentScore,
                  important_score: importantScore,
                  reasons: [],
                },
              } as any,
              source_provider: row.source_provider,
              source_account_id: row.source_account_id,
              updated_at: now,
            })
          )
          .execute()
        emails += 1
      }
    } catch (error) {
      emailError = error instanceof Error ? error : new Error(String(error))
    }

    try {
      const scheduleRows = await this.db
        .selectFrom('calendar_event')
        .where(calendarEventActiveSql('calendar_event'))
        .select([
          'id',
          'title',
          'start_time',
          'end_time',
          'is_all_day',
          'status',
          'source_provider',
          'source_account_id',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('deleted_at', 'is', null)
        .where('start_time', 'is not', null)
        .where('status', '!=', 'cancelled')
        .orderBy('start_time', 'asc')
        .limit(input.limit)
        .execute()

      for (const row of scheduleRows) {
        const startAt = toDate(row.start_time)
        if (!startAt) continue
        const endAt = toDate(row.end_time)
        const hoursUntil = (startAt.getTime() - now.getTime()) / 36e5
        const priority =
          hoursUntil <= 0
            ? 100
            : hoursUntil <= 4
              ? 90
              : hoursUntil <= 24
                ? 70
                : hoursUntil <= 72
                  ? 45
                  : 20

        await this.db
          .insertInto('prepared_schedule_brief')
          .values({
            tenant_id: input.tenantId,
            user_id: input.userId,
            calendar_event_id: row.id,
            title_display: row.title || '(Untitled event)',
            start_at: startAt,
            end_at: endAt,
            is_all_day: asBoolean(row.is_all_day, false),
            status: row.status,
            priority_score: priority,
            priority_reasons: {
              source: 'autonomy_backfill',
              schedule: {
                start_at: startAt.toISOString(),
                status: row.status,
              },
            } as any,
            source_provider: row.source_provider,
            source_account_id: row.source_account_id,
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'user_id', 'calendar_event_id']).doUpdateSet({
              title_display: row.title || '(Untitled event)',
              start_at: startAt,
              end_at: endAt,
              is_all_day: asBoolean(row.is_all_day, false),
              status: row.status,
              priority_score: priority,
              priority_reasons: {
                source: 'autonomy_backfill',
                schedule: {
                  start_at: startAt.toISOString(),
                  status: row.status,
                },
              } as any,
              source_provider: row.source_provider,
              source_account_id: row.source_account_id,
              updated_at: now,
            })
          )
          .execute()
        schedules += 1
      }
    } catch (error) {
      scheduleError = error instanceof Error ? error : new Error(String(error))
    }

    if (emails === 0 && schedules === 0 && (emailError || scheduleError)) {
      const parts: string[] = []
      if (emailError) parts.push(`email_backfill_failed: ${emailError.message}`)
      if (scheduleError) parts.push(`schedule_backfill_failed: ${scheduleError.message}`)
      throw new Error(parts.join(' | '))
    }

    return { emails, schedules }
  }

  async compile(input: {
    tenantId: string
    userId: string
    hatId: string
    limit?: number
  }): Promise<{ compiled: number }> {
    const limit = clamp(Number(input.limit ?? 120), 10, 500)
    const now = new Date()
    let compiled = 0

    let [emails, schedules] = await Promise.all([
      emailMessageRepository.readPreparedBriefCandidatesPage({ tenantId: input.tenantId }, { ...input, limit }).then(page => page.rows),
      this.db
        .selectFrom('prepared_schedule_brief')
          .where(calendarStoredEventActiveSql('prepared_schedule_brief', 'calendar_event_id'))
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .orderBy('start_at', 'asc')
        .limit(limit)
        .execute(),
    ])

    if (emails.length === 0 && schedules.length === 0) {
      await this.backfillPreparedBriefsFromSource({
        tenantId: input.tenantId,
        userId: input.userId,
        limit,
      })
      ;[emails, schedules] = await Promise.all([
        emailMessageRepository.readPreparedBriefCandidatesPage({ tenantId: input.tenantId }, { ...input, limit }).then(page => page.rows),
        this.db
          .selectFrom('prepared_schedule_brief')
          .where(calendarStoredEventActiveSql('prepared_schedule_brief', 'calendar_event_id'))
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .orderBy('start_at', 'asc')
          .limit(limit)
          .execute(),
      ])
    } else if (emails.length < limit) {
      // Top up prepared briefs from raw source when the projection contains only a slice.
      await this.backfillPreparedBriefsFromSource({
        tenantId: input.tenantId,
        userId: input.userId,
        limit,
      })
      emails = (await emailMessageRepository.readPreparedBriefCandidatesPage({ tenantId: input.tenantId }, { ...input, limit })).rows
    }

    // One batched read of the canonical Lane-D decision and one of the Lane-A dedup verdict, both
    // for the whole page.
    const [canonicalDecisions, dedupCollapses] = await Promise.all([
      this.loadCanonicalDecisions(
        input.tenantId,
        emails.map((row) => String(row.email_message_id))
      ),
      this.loadDedupCollapses(input.tenantId, emails as Array<Record<string, unknown>>),
    ])

    for (const row of emails) {
      const emailId = String(row.email_message_id)
      const canonical = canonicalDecisions.get(emailId) ?? CANONICAL_DECISION_NOT_PROCESSED
      const canonicalReasons = buildCanonicalReasons(canonical)
      // Presentation-only: this never participates in membership or in the canonical scores below.
      const dedupReasons = buildDedupReasons(dedupCollapses.get(emailId), emailId)
      // The canonical decision owns the hat. Without one the item stays on the compile hat:
      // `prepared_feed_item.hat_id` is part of the primary key and cannot be null.
      const targetHatId = canonical.present ? canonical.final_hat_id : input.hatId

      const flags = asObject((row as Record<string, unknown>).message_flags)
      const stepStatus = asObject(flags.triage_step_status)
      const stepA = asObject(flags.triage_step_a)
      const stepB = parseStepB(flags.triage_step_b)
      const stepBDecision = isNegativeStepB(stepB)
      const triage = parseTriageFromReasons(row.priority_reasons)
      const route = asString(stepA.route) ?? 'ignore'
      const stepADone = asBoolean(stepStatus.step_a_done, false)
      const stepBDone = asBoolean(stepStatus.step_b_done, false)

      // ENFORCEMENT POINT — membership. The canonical Lane-D decision decides whether a message
      // is ready for the feed; the legacy Step A/B gate no longer does. Measured on dev
      // 2026-08-10: every message with a complete canonical decision carried a legacy route of
      // 'ignore', 'spam' or none at all, so a legacy membership gate silently emptied the feed of
      // exactly the mail the runtime decided to keep. A message without a canonical decision is
      // materialized as a visible 'stale' row with explicit reasons — absence is shown, not
      // dropped (product decision 2026-08-10: gate-blocked mail is present and marked, not
      // absent). The legacy gate facts stay as annotation.
      if (!canonical.present) {
        const transparencyReasons = extractTriageTransparencyReasons(triage.reasons)
        const staleReasons = [
          { type: 'triage_gate', key: 'step_a_done', value: stepADone },
          { type: 'triage_gate', key: 'step_b_done', value: stepBDone },
          { type: 'triage_gate', key: 'route', value: route },
          { type: 'triage_gate', key: 'step_b', value: stepBDecision.reason },
          ...transparencyReasons,
          ...canonicalReasons,
          ...dedupReasons,
        ]
        const staleSummary =
          asString((row as Record<string, unknown>).ai_summary) ??
          asString(stepB.reasoning) ??
          row.snippet ??
          ''
        const spamPenaltyStale = clamp(triage.spam_score, 0, 100)
        await this.db
          .insertInto('prepared_feed_item')
          .values({
            tenant_id: input.tenantId,
            user_id: input.userId,
            hat_id: input.hatId,
            source_type: 'email_message',
            source_id: row.email_message_id,
            title: row.subject_display || '(No subject)',
            summary: staleSummary,
            rank_score: 0,
            urgency_score: 0,
            importance_score: 0,
            trust_score: clamp(100 - spamPenaltyStale, 0, 100),
            reasons: jsonb(staleReasons) as any,
            suggested_actions: jsonb([]) as any,
            prepared_at: now,
            expires_at: null,
            state: 'stale',
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'user_id', 'hat_id', 'source_type', 'source_id']).doUpdateSet({
              state: 'stale',
              rank_score: 0,
              urgency_score: 0,
              importance_score: 0,
              reasons: jsonb(staleReasons) as any,
              prepared_at: now,
            })
          )
          .execute()
        compiled += 1
        continue
      }

      // ENFORCEMENT POINT — D4 invariant 2: "the feed **consumes** the canonical Lane-D result —
      // `importance_band`, `urgency_band`, `final_hat_id`, `decision_status` — and **must not make
      // a second routing decision**."
      //
      // `urgency_score` and `importance_score` are copied out of `email_lane_d_result` and are
      // written from nowhere else. The legacy Step A/B triage scores
      // (`stepB.urgent_score`, `stepA.urgent_score`, `triage.urgent_score`, and their importance
      // counterparts) used to be re-derived here; they are deliberately no longer read, because
      // re-deriving them is independently recreating the routing decision Lane D already made.
      //
      // No canonical decision means the canonical values stay absent (0 + an explicit
      // `scores_absent` reason + state 'stale'), never substituted, never re-scored.
      const urgencyScore = canonical.present ? canonical.urgency_score : 0
      const importanceScore = canonical.present ? canonical.importance_score : 0

      // `trust_score` and `rank_score` have no Lane-D counterpart. `trust_score` stays the
      // deterministic spam signal; `rank_score` stays the feed's own presentation ordering, derived
      // only from values the item already carries — it is an ordering, not a routing decision, and
      // it is 0 whenever there is no canonical decision to order by.
      const spamPenalty = clamp(triage.spam_score, 0, 100)
      const trustScore = clamp(100 - spamPenalty, 0, 100)
      const rank = canonical.present
        ? clamp(
            Math.round(
              (urgencyScore * 0.35 + importanceScore * 0.65 + Number(row.priority_score ?? 0)) / 2
            ),
            0,
            100
          )
        : 0
      const feedState = canonical.present ? 'ready' : 'stale'

      const suggestedActions: Array<Record<string, unknown>> = []
      if (stepB.suggested_next_action !== 'none') {
        suggestedActions.push({
          tool: 'task.create',
          intent: 'tasks.create',
          payload_preview: {
            title: `Follow up: ${row.subject_display || 'Email'}`.slice(0, 120),
            description:
              asString(stepB.reasoning) ??
              asString((row as Record<string, unknown>).ai_summary) ??
              row.snippet ??
              '',
            status: 'todo',
            source_hint: stepB.suggested_next_action,
          },
          requires_approval: false,
          user_editable: true,
        })
      }

      const reasons = [
        ...triage.reasons,
        { type: 'triage', key: 'step_b_category', value: stepB.category ?? 'general' },
        { type: 'triage', key: 'step_b_intent', value: stepB.intent ?? 'triage' },
        { type: 'triage', key: 'step_b_confidence', value: stepB.confidence },
        { type: 'triage', key: 'route', value: triage.route ?? 'unknown' },
        { type: 'triage', key: 'spam_score', value: triage.spam_score },
        ...canonicalReasons,
        ...dedupReasons,
      ]

      await this.db
        .insertInto('prepared_feed_item')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          hat_id: targetHatId,
          source_type: 'email_message',
          source_id: row.email_message_id,
          title: row.subject_display || '(No subject)',
          summary:
            asString((row as Record<string, unknown>).ai_summary) ??
            asString(stepB.reasoning) ??
            row.snippet ??
            '',
          rank_score: rank,
          urgency_score: urgencyScore,
          importance_score: importanceScore,
          trust_score: trustScore,
          reasons: jsonb(reasons) as any,
          suggested_actions: jsonb(suggestedActions) as any,
          prepared_at: now,
          expires_at: null,
          state: feedState,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'user_id', 'hat_id', 'source_type', 'source_id']).doUpdateSet({
            title: row.subject_display || '(No subject)',
            summary:
              asString((row as Record<string, unknown>).ai_summary) ??
              asString(stepB.reasoning) ??
              row.snippet ??
              '',
            rank_score: rank,
            urgency_score: urgencyScore,
            importance_score: importanceScore,
            trust_score: trustScore,
            reasons: jsonb(reasons) as any,
            suggested_actions: jsonb(suggestedActions) as any,
            prepared_at: now,
            state: feedState,
          })
        )
        .execute()

      if (targetHatId !== input.hatId) {
        // The item now lives on the hat the canonical decision chose. Retire the row left behind on
        // the compile hat with a reason instead of leaving a duplicate that still presents the
        // pre-canonical scores.
        await this.db
          .updateTable('prepared_feed_item')
          .set({
            state: 'stale',
            rank_score: 0,
            urgency_score: 0,
            importance_score: 0,
            reasons: jsonb([
              { type: 'canonical', key: 'source', value: 'email_lane_d_result' },
              { type: 'canonical', key: 'decision_status', value: canonical.decision_status },
              { type: 'canonical', key: 'reassigned_to_hat_id', value: targetHatId },
              { type: 'canonical', key: 'scores_absent', value: true },
            ]) as any,
            prepared_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('hat_id', '=', input.hatId)
          .where('source_type', '=', 'email_message')
          .where('source_id', '=', row.email_message_id)
          .execute()
      }

      compiled += 1
    }

    for (const row of schedules) {
      const startsAt = row.start_at instanceof Date ? row.start_at : new Date(row.start_at as any)
      const hoursUntil = (startsAt.getTime() - Date.now()) / 36e5
      const urgency =
        hoursUntil <= 0
          ? 100
          : hoursUntil <= 4
            ? 90
            : hoursUntil <= 24
              ? 70
              : hoursUntil <= 72
                ? 45
                : 20
      const importance = clamp(Number(row.priority_score ?? 0), 0, 100)

      const suggestedActions: Array<Record<string, unknown>> = [
        {
          tool: 'task.create',
          intent: 'tasks.create',
          payload_preview: {
            title: `Prepare: ${row.title_display || 'Event'}`.slice(0, 120),
            description: `Calendar event starts at ${startsAt.toISOString()}`,
            status: 'todo',
          },
          requires_approval: false,
          user_editable: true,
        },
      ]

      await this.db
        .insertInto('prepared_feed_item')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          hat_id: input.hatId,
          source_type: 'calendar_event',
          source_id: row.calendar_event_id,
          title: row.title_display || '(Untitled event)',
          summary: `Starts ${startsAt.toISOString()}`,
          rank_score: clamp(Number(row.priority_score ?? 0), 0, 100),
          urgency_score: urgency,
          importance_score: importance,
          trust_score: 100,
          reasons: jsonb([
            { type: 'schedule', key: 'start_at', value: startsAt.toISOString() },
            { type: 'schedule', key: 'priority_score', value: row.priority_score },
          ]) as any,
          suggested_actions: jsonb(suggestedActions) as any,
          prepared_at: now,
          expires_at: null,
          state: 'ready',
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'user_id', 'hat_id', 'source_type', 'source_id']).doUpdateSet({
            title: row.title_display || '(Untitled event)',
            summary: `Starts ${startsAt.toISOString()}`,
            rank_score: clamp(Number(row.priority_score ?? 0), 0, 100),
            urgency_score: urgency,
            importance_score: importance,
            trust_score: 100,
            reasons: jsonb([
              { type: 'schedule', key: 'start_at', value: startsAt.toISOString() },
              { type: 'schedule', key: 'priority_score', value: row.priority_score },
            ]) as any,
            suggested_actions: jsonb(suggestedActions) as any,
            prepared_at: now,
            state: 'ready',
          })
        )
        .execute()
      compiled += 1
    }

    return { compiled }
  }

  private buildScoreBreakdown(row: Record<string, unknown>): ScoreBreakdown {
    const model_scores: ScoreDimensions = {
      rank: clamp(toNumber(row.rank_score, 0), 0, 100),
      urgency: clamp(toNumber(row.urgency_score, 0), 0, 100),
      importance: clamp(toNumber(row.importance_score, 0), 0, 100),
      trust: clamp(toNumber(row.trust_score, 0), 0, 100),
    }
    const weights_used = parseScoreWeights(row.profile_weights_json)
    const profile_scores: ScoreDimensions = {
      rank: applyWeight(model_scores.rank, weights_used.rank),
      urgency: applyWeight(model_scores.urgency, weights_used.urgency),
      importance: applyWeight(model_scores.importance, weights_used.importance),
      trust: applyWeight(model_scores.trust, weights_used.trust),
    }
    const override_scores = {
      rank: toNullableScore(row.rank_override),
      urgency: toNullableScore(row.urgency_override),
      importance: toNullableScore(row.importance_override),
      trust: toNullableScore(row.trust_override),
    }
    const effective_scores: ScoreDimensions & { priority: number } = {
      rank: override_scores.rank ?? profile_scores.rank,
      urgency: override_scores.urgency ?? profile_scores.urgency,
      importance: override_scores.importance ?? profile_scores.importance,
      trust: override_scores.trust ?? profile_scores.trust,
      priority: 0,
    }
    effective_scores.priority = scorePriority(effective_scores)
    const profile_version_raw = Number(row.profile_version)
    const profile_version =
      Number.isFinite(profile_version_raw) && profile_version_raw > 0 ? profile_version_raw : null
    const policy_source: PolicySource = hasAnyOverride(override_scores)
      ? 'manual_override'
      : profile_version
        ? 'learning_profile'
        : 'base_model'

    return {
      model_scores,
      profile_scores,
      override_scores,
      effective_scores,
      profile_version,
      weights_used,
      policy_source,
      score_contributions: {
        rank: {
          base: model_scores.rank,
          profile_delta: profile_scores.rank - model_scores.rank,
          profile: profile_scores.rank,
          override: override_scores.rank,
          effective: effective_scores.rank,
        },
        urgency: {
          base: model_scores.urgency,
          profile_delta: profile_scores.urgency - model_scores.urgency,
          profile: profile_scores.urgency,
          override: override_scores.urgency,
          effective: effective_scores.urgency,
        },
        importance: {
          base: model_scores.importance,
          profile_delta: profile_scores.importance - model_scores.importance,
          profile: profile_scores.importance,
          override: override_scores.importance,
          effective: effective_scores.importance,
        },
        trust: {
          base: model_scores.trust,
          profile_delta: profile_scores.trust - model_scores.trust,
          profile: profile_scores.trust,
          override: override_scores.trust,
          effective: effective_scores.trust,
        },
      },
    }
  }

  async list(input: {
    tenantId: string
    userId: string
    hatId?: string
    includeStale?: boolean
    feedState?: 'ready' | 'stale'
    sourceType?: SourceType
    startAtFrom?: Date
    startAtTo?: Date
    sortBy?: FeedSortBy
    sortDir?: FeedSortDir
    reasonFilters?: Array<{ key: string; value?: string }>
    reasonMatch?: 'any' | 'all'
    limit?: number
  }): Promise<Array<Record<string, unknown>>> {
    const limit = clamp(Number(input.limit ?? 50), 1, 200)
    let query = this.db
      .selectFrom('prepared_feed_item as f')
      .where(emailMessageRepository.currentFeedMailPredicate('f'))
      .leftJoin('prepared_item_user_state as s', (join) =>
        join
          .onRef('s.tenant_id', '=', 'f.tenant_id')
          .onRef('s.user_id', '=', 'f.user_id')
          .onRef('s.hat_id', '=', 'f.hat_id')
          .onRef('s.source_type', '=', 'f.source_type')
          .onRef('s.source_id', '=', 'f.source_id')
      )
      .leftJoin('feed_item_score_override as o', (join) =>
        join
          .onRef('o.tenant_id', '=', 'f.tenant_id')
          .onRef('o.user_id', '=', 'f.user_id')
          .onRef('o.hat_id', '=', 'f.hat_id')
          .onRef('o.source_type', '=', 'f.source_type')
          .onRef('o.source_id', '=', 'f.source_id')
      )
      .leftJoin('feed_learning_profile as p', (join) =>
        join
          .onRef('p.tenant_id', '=', 'f.tenant_id')
          .onRef('p.hat_id', '=', 'f.hat_id')
          .on(sql<boolean>`p.profile_type = 'feed_ranking'`)
          .on(sql<boolean>`p.status = 'active'`)
      )
      .leftJoin('feed_item_feedback as fb', 'fb.id', 'o.updated_from_feedback_id')
      .select([
        'f.tenant_id',
        'f.user_id',
        'f.hat_id',
        'f.source_type',
        'f.source_id',
        'f.title',
        'f.summary',
        'f.rank_score',
        'f.urgency_score',
        'f.importance_score',
        'f.trust_score',
        'f.reasons',
        'f.suggested_actions',
        'f.prepared_at',
        'f.state as feed_state',
        's.state as user_state',
        's.snooze_until',
        's.last_seen_at',
        'o.rank_override',
        'o.urgency_override',
        'o.importance_override',
        'o.trust_override',
        'o.updated_at as override_updated_at',
        'o.updated_by_user_id as override_updated_by_user_id',
        'o.updated_from_feedback_id',
        'fb.feedback_kind as last_feedback_kind',
        'fb.note as last_feedback_note',
        'fb.created_at as last_feedback_at',
        'p.version as profile_version',
        'p.weights_json as profile_weights_json',
      ])
      .where('f.tenant_id', '=', input.tenantId)
      .where('f.user_id', '=', input.userId)
      .where((eb) =>
        eb.and([
          eb.or([
            eb('s.state', 'is', null),
            eb('s.state', 'not in', ['done', 'ignored', 'snoozed']),
          ]),
          eb.or([eb('s.snooze_until', 'is', null), eb('s.snooze_until', '<=', new Date())]),
        ])
      )
      .limit(limit)

    if (input.feedState) {
      query = query.where('f.state', '=', input.feedState)
    } else {
      query = query.where('f.state', 'in', input.includeStale ? ['ready', 'stale'] : ['ready'])
    }

    if (input.hatId) {
      query = query.where('f.hat_id', '=', input.hatId)
    }
    if (input.sourceType) {
      query = query.where('f.source_type', '=', input.sourceType)
    }
    if (input.startAtFrom) {
      query = query.where(sql<boolean>`
        exists (
          select 1
          from jsonb_array_elements(coalesce(f.reasons, '[]'::jsonb)) as r(reason)
          where COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') = 'start_at'
            and (
              case
                when COALESCE(r.reason->>'value', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                  then (r.reason->>'value')::timestamptz
                else null
              end
            ) >= ${input.startAtFrom}
        )
      `)
    }
    if (input.startAtTo) {
      query = query.where(sql<boolean>`
        exists (
          select 1
          from jsonb_array_elements(coalesce(f.reasons, '[]'::jsonb)) as r(reason)
          where COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') = 'start_at'
            and (
              case
                when COALESCE(r.reason->>'value', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                  then (r.reason->>'value')::timestamptz
                else null
              end
            ) <= ${input.startAtTo}
        )
      `)
    }
    const reasonFilters = (input.reasonFilters || []).filter((facet) => facet.key.trim().length > 0)
    if (reasonFilters.length > 0) {
      const predicates = reasonFilters.map((facet) => {
        const key = facet.key.trim()
        const hasValue = Object.prototype.hasOwnProperty.call(facet, 'value')
        const value = hasValue ? String(facet.value ?? '') : ''
        if (hasValue) {
          return sql<boolean>`
            exists (
              select 1
              from jsonb_array_elements(coalesce(f.reasons, '[]'::jsonb)) as r(reason)
              where COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') = ${key}
                and COALESCE(r.reason->>'value', '') = ${value}
            )
          `
        }
        return sql<boolean>`
          exists (
            select 1
            from jsonb_array_elements(coalesce(f.reasons, '[]'::jsonb)) as r(reason)
            where COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') = ${key}
          )
        `
      })

      if ((input.reasonMatch || 'any') === 'all') {
        for (const predicate of predicates) {
          query = query.where(predicate)
        }
      } else {
        query = query.where(sql<boolean>`(${sql.join(predicates, sql` OR `)})`)
      }
    }

    const weightedRankExpr = sql<number>`greatest(0, least(100, f.rank_score * coalesce((p.weights_json->>'rank')::double precision, 1)))`
    const weightedUrgencyExpr = sql<number>`greatest(0, least(100, f.urgency_score * coalesce((p.weights_json->>'urgency')::double precision, 1)))`
    const weightedImportanceExpr = sql<number>`greatest(0, least(100, f.importance_score * coalesce((p.weights_json->>'importance')::double precision, 1)))`
    const weightedTrustExpr = sql<number>`greatest(0, least(100, f.trust_score * coalesce((p.weights_json->>'trust')::double precision, 1)))`
    const effectiveRankExpr = sql<number>`coalesce(o.rank_override, ${weightedRankExpr})`
    const effectiveUrgencyExpr = sql<number>`coalesce(o.urgency_override, ${weightedUrgencyExpr})`
    const effectiveImportanceExpr = sql<number>`coalesce(o.importance_override, ${weightedImportanceExpr})`
    const effectiveTrustExpr = sql<number>`coalesce(o.trust_override, ${weightedTrustExpr})`
    const effectivePriorityExpr = sql<number>`${effectiveRankExpr} + ${effectiveUrgencyExpr} + ${effectiveImportanceExpr} + ${effectiveTrustExpr}`
    const sortDir = input.sortDir || 'desc'
    switch (input.sortBy || 'initial') {
      case 'initial':
        query = query.orderBy(effectiveRankExpr, 'desc')
        break
      case 'rank':
        query = query.orderBy(effectiveRankExpr, sortDir)
        break
      case 'urgency':
        query = query.orderBy(effectiveUrgencyExpr, sortDir)
        break
      case 'importance':
        query = query.orderBy(effectiveImportanceExpr, sortDir)
        break
      case 'trust':
        query = query.orderBy(effectiveTrustExpr, sortDir)
        break
      case 'priority':
        query = query.orderBy(effectivePriorityExpr, sortDir)
        break
      default:
        query = query.orderBy(effectiveRankExpr, 'desc')
        break
    }
    query = query.orderBy('f.prepared_at', 'desc')

    const rows = await query.execute()

    return rows.map((row) => {
      const scoreBreakdown = this.buildScoreBreakdown(row as unknown as Record<string, unknown>)
      return {
        ...row,
        rank_score: scoreBreakdown.effective_scores.rank,
        urgency_score: scoreBreakdown.effective_scores.urgency,
        importance_score: scoreBreakdown.effective_scores.importance,
        trust_score: scoreBreakdown.effective_scores.trust,
        model_scores: scoreBreakdown.model_scores,
        profile_scores: scoreBreakdown.profile_scores,
        override_scores: scoreBreakdown.override_scores,
        effective_scores: scoreBreakdown.effective_scores,
        profile_version: scoreBreakdown.profile_version,
        weights_used: scoreBreakdown.weights_used,
        policy_source: scoreBreakdown.policy_source,
        score_contributions: scoreBreakdown.score_contributions,
        last_feedback:
          row.override_updated_at || row.last_feedback_kind
            ? {
                feedback_id: row.updated_from_feedback_id,
                kind: row.last_feedback_kind,
                note: row.last_feedback_note,
                created_at: row.last_feedback_at,
                override_updated_at: row.override_updated_at,
                override_updated_by_user_id: row.override_updated_by_user_id,
              }
            : null,
        state: row.user_state ?? (row.feed_state === 'stale' ? 'stale' : 'new'),
      }
    })
  }

  async diagnostics(input: {
    tenantId: string
    userId: string
    hatId?: string
    sourceType?: SourceType
  }): Promise<FeedDiagnostics> {
    let stateQuery = this.db
      .selectFrom('prepared_feed_item as f')
      .where(emailMessageRepository.currentFeedMailPredicate('f'))
      .select(['f.state as state', sql<number>`count(*)`.as('count')])
      .where('f.tenant_id', '=', input.tenantId)
      .where('f.user_id', '=', input.userId)
      .groupBy('f.state')

    let userStateQuery = this.db
      .selectFrom('prepared_feed_item as f')
      .where(emailMessageRepository.currentFeedMailPredicate('f'))
      .leftJoin('prepared_item_user_state as s', (join) =>
        join
          .onRef('s.tenant_id', '=', 'f.tenant_id')
          .onRef('s.user_id', '=', 'f.user_id')
          .onRef('s.hat_id', '=', 'f.hat_id')
          .onRef('s.source_type', '=', 'f.source_type')
          .onRef('s.source_id', '=', 'f.source_id')
      )
      .select(['s.state', sql<number>`count(*)`.as('count')])
      .where('f.tenant_id', '=', input.tenantId)
      .where('f.user_id', '=', input.userId)
      .groupBy('s.state')

    let visibleQuery = this.db
      .selectFrom('prepared_feed_item as f')
      .where(emailMessageRepository.currentFeedMailPredicate('f'))
      .leftJoin('prepared_item_user_state as s', (join) =>
        join
          .onRef('s.tenant_id', '=', 'f.tenant_id')
          .onRef('s.user_id', '=', 'f.user_id')
          .onRef('s.hat_id', '=', 'f.hat_id')
          .onRef('s.source_type', '=', 'f.source_type')
          .onRef('s.source_id', '=', 'f.source_id')
      )
      .select(['f.state', sql<number>`count(*)`.as('count')])
      .where('f.tenant_id', '=', input.tenantId)
      .where('f.user_id', '=', input.userId)
      .where('f.state', 'in', ['ready', 'stale'])
      .where((eb) =>
        eb.and([
          eb.or([
            eb('s.state', 'is', null),
            eb('s.state', 'not in', ['done', 'ignored', 'snoozed']),
          ]),
          eb.or([eb('s.snooze_until', 'is', null), eb('s.snooze_until', '<=', new Date())]),
        ])
      )
      .groupBy('f.state')

    if (input.hatId) {
      stateQuery = stateQuery.where('f.hat_id', '=', input.hatId)
      userStateQuery = userStateQuery.where('f.hat_id', '=', input.hatId)
      visibleQuery = visibleQuery.where('f.hat_id', '=', input.hatId)
    }
    if (input.sourceType) {
      stateQuery = stateQuery.where('f.source_type', '=', input.sourceType)
      userStateQuery = userStateQuery.where('f.source_type', '=', input.sourceType)
      visibleQuery = visibleQuery.where('f.source_type', '=', input.sourceType)
    }

    const [stateRows, userStateRows, visibleRows] = await Promise.all([
      stateQuery.execute(),
      userStateQuery.execute(),
      visibleQuery.execute(),
    ])

    const stateCounts = Object.fromEntries(
      stateRows.map((row) => [row.state, Number(row.count || 0)])
    ) as Record<string, number>
    const userStateCounts = Object.fromEntries(
      userStateRows.map((row) => [row.state, Number(row.count || 0)])
    ) as Record<string, number>
    const visibleCountsByState = Object.fromEntries(
      visibleRows.map((row) => [row.state, Number(row.count || 0)])
    ) as Record<string, number>

    const [reasonFacetRows, staleReasonRows] = input.hatId
      ? await Promise.all([
          sql<{ key: string; value: string; count: number }>`
            SELECT
              COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') AS key,
              COALESCE(r.reason->>'value', '') AS value,
              COUNT(*)::int AS count
            FROM prepared_feed_item f
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(f.reasons, '[]'::jsonb)) AS r(reason)
            WHERE ${emailMessageRepository.currentFeedMailPredicate('f')} AND f.tenant_id = ${input.tenantId}
              AND f.user_id = ${input.userId}
              AND f.hat_id = ${input.hatId}
              ${input.sourceType ? sql`AND f.source_type = ${input.sourceType}` : sql``}
              AND f.state IN ('ready', 'stale')
            GROUP BY 1, 2
            ORDER BY count DESC
            LIMIT 2000
          `.execute(this.db),
          sql<{ key: string; value: string; count: number }>`
            SELECT
              COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') AS key,
              COALESCE(r.reason->>'value', '') AS value,
              COUNT(*)::int AS count
            FROM prepared_feed_item f
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(f.reasons, '[]'::jsonb)) AS r(reason)
            WHERE ${emailMessageRepository.currentFeedMailPredicate('f')} AND f.tenant_id = ${input.tenantId}
              AND f.user_id = ${input.userId}
              AND f.hat_id = ${input.hatId}
              ${input.sourceType ? sql`AND f.source_type = ${input.sourceType}` : sql``}
              AND f.state = 'stale'
            GROUP BY 1, 2
            ORDER BY count DESC
            LIMIT 2000
          `.execute(this.db),
        ])
      : await Promise.all([
          sql<{ key: string; value: string; count: number }>`
            SELECT
              COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') AS key,
              COALESCE(r.reason->>'value', '') AS value,
              COUNT(*)::int AS count
            FROM prepared_feed_item f
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(f.reasons, '[]'::jsonb)) AS r(reason)
            WHERE ${emailMessageRepository.currentFeedMailPredicate('f')} AND f.tenant_id = ${input.tenantId}
              AND f.user_id = ${input.userId}
              ${input.sourceType ? sql`AND f.source_type = ${input.sourceType}` : sql``}
              AND f.state IN ('ready', 'stale')
            GROUP BY 1, 2
            ORDER BY count DESC
            LIMIT 2000
          `.execute(this.db),
          sql<{ key: string; value: string; count: number }>`
            SELECT
              COALESCE(r.reason->>'key', r.reason->>'signal', r.reason->>'type', 'reason') AS key,
              COALESCE(r.reason->>'value', '') AS value,
              COUNT(*)::int AS count
            FROM prepared_feed_item f
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(f.reasons, '[]'::jsonb)) AS r(reason)
            WHERE ${emailMessageRepository.currentFeedMailPredicate('f')} AND f.tenant_id = ${input.tenantId}
              AND f.user_id = ${input.userId}
              ${input.sourceType ? sql`AND f.source_type = ${input.sourceType}` : sql``}
              AND f.state = 'stale'
            GROUP BY 1, 2
            ORDER BY count DESC
            LIMIT 2000
          `.execute(this.db),
        ])

    const totalItems = Object.values(stateCounts).reduce((sum, count) => sum + count, 0)
    const visibleReady = Number(visibleCountsByState.ready || 0)
    const visibleStale = Number(visibleCountsByState.stale || 0)

    const reasonFacets = reasonFacetRows.rows.map((row) => ({
      key: row.key,
      value: row.value,
      count: Number(row.count || 0),
    }))
    const topStaleReasons = staleReasonRows.rows.map((row) => ({
      key: row.key,
      value: row.value,
      count: Number(row.count || 0),
    }))

    return {
      total_items: totalItems,
      state_counts: stateCounts,
      user_state_counts: userStateCounts,
      visible_counts: {
        ready: visibleReady,
        stale: visibleStale,
        total: visibleReady + visibleStale,
      },
      top_stale_reasons: topStaleReasons.slice(0, 8),
      reason_facets: reasonFacets,
    }
  }

  private async resolveScoreBreakdown(input: {
    tenantId: string
    userId: string
    hatId: string
    sourceType: SourceType
    sourceId: string
  }): Promise<ScoreBreakdown> {
    const row = await this.db
      .selectFrom('prepared_feed_item as f')
      .where(emailMessageRepository.currentFeedMailPredicate('f'))
      .leftJoin('feed_item_score_override as o', (join) =>
        join
          .onRef('o.tenant_id', '=', 'f.tenant_id')
          .onRef('o.user_id', '=', 'f.user_id')
          .onRef('o.hat_id', '=', 'f.hat_id')
          .onRef('o.source_type', '=', 'f.source_type')
          .onRef('o.source_id', '=', 'f.source_id')
      )
      .leftJoin('feed_learning_profile as p', (join) =>
        join
          .onRef('p.tenant_id', '=', 'f.tenant_id')
          .onRef('p.hat_id', '=', 'f.hat_id')
          .on(sql<boolean>`p.profile_type = 'feed_ranking'`)
          .on(sql<boolean>`p.status = 'active'`)
      )
      .select([
        'f.rank_score',
        'f.urgency_score',
        'f.importance_score',
        'f.trust_score',
        'o.rank_override',
        'o.urgency_override',
        'o.importance_override',
        'o.trust_override',
        'p.version as profile_version',
        'p.weights_json as profile_weights_json',
      ])
      .where('f.tenant_id', '=', input.tenantId)
      .where('f.user_id', '=', input.userId)
      .where('f.hat_id', '=', input.hatId)
      .where('f.source_type', '=', input.sourceType)
      .where('f.source_id', '=', input.sourceId)
      .executeTakeFirst()

    if (!row) {
      throw new Error('Feed item not found')
    }

    return this.buildScoreBreakdown(row as unknown as Record<string, unknown>)
  }

  async writeFeedback(input: {
    tenantId: string
    userId: string
    hatId: string
    sourceType: SourceType
    sourceId: string
    feedbackKind: FeedbackKind
    overrides?: Partial<ScoreDimensions> | null
    note?: string | null
    contextJson?: Record<string, unknown> | null
  }): Promise<FeedFeedbackWriteResult> {
    const now = new Date()
    const beforeScoreBreakdown = await this.resolveScoreBreakdown({
      tenantId: input.tenantId,
      userId: input.userId,
      hatId: input.hatId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
    })
    const currentOverride = await this.db
      .selectFrom('feed_item_score_override')
      .select(['rank_override', 'urgency_override', 'importance_override', 'trust_override'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('source_type', '=', input.sourceType)
      .where('source_id', '=', input.sourceId)
      .executeTakeFirst()

    const requested = input.overrides || {}
    const nextOverride = (() => {
      if (input.feedbackKind === 'reset') {
        return {
          rank: null,
          urgency: null,
          importance: null,
          trust: null,
        }
      }
      if (input.feedbackKind === 'override') {
        return {
          rank:
            requested.rank !== undefined
              ? toNullableScore(requested.rank)
              : toNullableScore(currentOverride?.rank_override),
          urgency:
            requested.urgency !== undefined
              ? toNullableScore(requested.urgency)
              : toNullableScore(currentOverride?.urgency_override),
          importance:
            requested.importance !== undefined
              ? toNullableScore(requested.importance)
              : toNullableScore(currentOverride?.importance_override),
          trust:
            requested.trust !== undefined
              ? toNullableScore(requested.trust)
              : toNullableScore(currentOverride?.trust_override),
        }
      }
      return {
        rank: toNullableScore(currentOverride?.rank_override),
        urgency: toNullableScore(currentOverride?.urgency_override),
        importance: toNullableScore(currentOverride?.importance_override),
        trust: toNullableScore(currentOverride?.trust_override),
      }
    })()

    const feedback = await this.db
      .insertInto('feed_item_feedback')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        hat_id: input.hatId,
        source_type: input.sourceType,
        source_id: input.sourceId,
        feedback_kind: input.feedbackKind,
        rank_override: nextOverride.rank,
        urgency_override: nextOverride.urgency,
        importance_override: nextOverride.importance,
        trust_override: nextOverride.trust,
        note: asString(input.note ?? null),
        context_json: jsonb(asObject(input.contextJson ?? {})) as any,
        created_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    if (input.feedbackKind === 'override' || input.feedbackKind === 'reset') {
      await this.db
        .insertInto('feed_item_score_override')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          hat_id: input.hatId,
          source_type: input.sourceType,
          source_id: input.sourceId,
          rank_override: nextOverride.rank,
          urgency_override: nextOverride.urgency,
          importance_override: nextOverride.importance,
          trust_override: nextOverride.trust,
          updated_from_feedback_id: feedback.id,
          updated_by_user_id: input.userId,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'user_id', 'hat_id', 'source_type', 'source_id']).doUpdateSet({
            rank_override: nextOverride.rank,
            urgency_override: nextOverride.urgency,
            importance_override: nextOverride.importance,
            trust_override: nextOverride.trust,
            updated_from_feedback_id: feedback.id,
            updated_by_user_id: input.userId,
            updated_at: now,
          })
        )
        .execute()
    }

    const scoreBreakdown = await this.resolveScoreBreakdown({
      tenantId: input.tenantId,
      userId: input.userId,
      hatId: input.hatId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
    })

    const learningEvent = await this.db
      .insertInto('learning_event')
      .values({
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        event_family: 'feed_feedback',
        event_type: input.feedbackKind,
        target_type: 'feed_item',
        target_id: input.sourceId,
        label_json: jsonb({
          feedback_kind: input.feedbackKind,
          note: asString(input.note ?? null),
          previous_overrides: {
            rank: toNullableScore(currentOverride?.rank_override),
            urgency: toNullableScore(currentOverride?.urgency_override),
            importance: toNullableScore(currentOverride?.importance_override),
            trust: toNullableScore(currentOverride?.trust_override),
          },
          overrides: {
            rank: nextOverride.rank,
            urgency: nextOverride.urgency,
            importance: nextOverride.importance,
            trust: nextOverride.trust,
          },
        }) as any,
        features_json: jsonb({
          source_type: input.sourceType,
          before_scores: {
            model_scores: beforeScoreBreakdown.model_scores,
            profile_scores: beforeScoreBreakdown.profile_scores,
            override_scores: beforeScoreBreakdown.override_scores,
            effective_scores: beforeScoreBreakdown.effective_scores,
          },
          after_scores: {
            model_scores: scoreBreakdown.model_scores,
            profile_scores: scoreBreakdown.profile_scores,
            override_scores: scoreBreakdown.override_scores,
            effective_scores: scoreBreakdown.effective_scores,
          },
          model_scores: scoreBreakdown.model_scores,
          profile_scores: scoreBreakdown.profile_scores,
          effective_scores: scoreBreakdown.effective_scores,
          profile_version: scoreBreakdown.profile_version,
          weights_used: scoreBreakdown.weights_used,
          policy_source: scoreBreakdown.policy_source,
        }) as any,
        actor_user_id: input.userId,
        created_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    return {
      success: true,
      feedback_id: feedback.id,
      learning_event_id: learningEvent.id,
      effective_scores: scoreBreakdown.effective_scores,
    }
  }

  async listFeedbackHistory(input: {
    tenantId: string
    userId: string
    hatId: string
    sourceType: SourceType
    sourceId: string
    limit?: number
  }): Promise<FeedItemFeedbackHistoryEntry[]> {
    const limit = clamp(Number(input.limit ?? 50), 1, 200)
    const rows = await this.db
      .selectFrom('feed_item_feedback')
      .select([
        'id',
        'feedback_kind',
        'rank_override',
        'urgency_override',
        'importance_override',
        'trust_override',
        'note',
        'context_json',
        'user_id',
        'created_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('hat_id', '=', input.hatId)
      .where('source_type', '=', input.sourceType)
      .where('source_id', '=', input.sourceId)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute()

    return rows.map((row) => ({
      id: row.id,
      feedback_kind: row.feedback_kind as FeedbackKind,
      rank_override: toNullableScore(row.rank_override),
      urgency_override: toNullableScore(row.urgency_override),
      importance_override: toNullableScore(row.importance_override),
      trust_override: toNullableScore(row.trust_override),
      note: row.note,
      context_json: asObject(row.context_json),
      user_id: row.user_id,
      created_at: row.created_at,
    }))
  }

  async listLearningEvents(input: {
    tenantId: string
    userId?: string
    hatId?: string
    eventFamily?: string
    limit?: number
    page?: number
  }): Promise<{
    items: Array<Record<string, unknown>>
    total: number
    page: number
    limit: number
    has_more: boolean
  }> {
    const limit = clamp(Number(input.limit ?? 20), 1, 100)
    const page = clamp(Number(input.page ?? 1), 1, 100000)
    const offset = (page - 1) * limit
    let baseQuery = this.db.selectFrom('learning_event').where('tenant_id', '=', input.tenantId)
      .where(sql<boolean>`(learning_event.target_type <> 'proposal' OR EXISTS (
        SELECT 1 FROM public.ai_proposal
        WHERE ai_proposal.tenant_id = learning_event.tenant_id AND ai_proposal.id = learning_event.target_id
          AND ${proposalSourceAccess(input.userId)}
      ))`)
    if (input.hatId) {
      baseQuery = baseQuery.where('hat_id', '=', input.hatId)
    }
    if (input.eventFamily) {
      baseQuery = baseQuery.where('event_family', '=', input.eventFamily)
    }

    const [totalRow, rows] = await Promise.all([
      baseQuery.select(sql<number>`count(*)`.as('count')).executeTakeFirst(),
      baseQuery.selectAll().orderBy('created_at', 'desc').offset(offset).limit(limit).execute(),
    ])

    const total = Number(totalRow?.count || 0)
    const feedRows = rows.filter((row) => row.target_type === 'feed_item')
    const proposalRows = rows.filter((row) => row.target_type === 'proposal')

    const feedKeys = new Map<string, { source_type: SourceType; source_id: string }>()
    const emailIds = new Set<string>()
    for (const row of feedRows) {
      const features = asObject(row.features_json)
      const sourceTypeRaw = asString(features.source_type)
      if (!sourceTypeRaw) continue
      if (!isSourceType(sourceTypeRaw)) continue
      const sourceType = sourceTypeRaw
      const sourceId = String(row.target_id)
      feedKeys.set(`${sourceType}:${sourceId}`, { source_type: sourceType, source_id: sourceId })
      if (sourceType === 'email_message') {
        emailIds.add(sourceId)
      }
    }

    const proposalIds = Array.from(
      new Set(proposalRows.map((row) => String(row.target_id)).filter((id) => id.length > 0))
    )
    const feedKeyList = Array.from(feedKeys.values())
    const sourceIds = Array.from(new Set(feedKeyList.map((item) => item.source_id)))
    const sourceTypes = Array.from(new Set(feedKeyList.map((item) => item.source_type)))

    const [preparedRows, emailRows, proposalDetails] = await Promise.all([
      sourceIds.length > 0
        ? this.db
            .selectFrom('prepared_feed_item')
            .where(sql<boolean>`(prepared_feed_item.source_type <> 'calendar_event' OR ${calendarStoredEventActiveSql('prepared_feed_item', 'source_id')})`)
            .select(['source_type', 'source_id', 'title', 'summary', 'prepared_at'])
            .where('tenant_id', '=', input.tenantId)
            .where('source_id', 'in', sourceIds)
            .where('source_type', 'in', sourceTypes as SourceType[])
            .orderBy('prepared_at', 'desc')
            .execute()
        : Promise.resolve([]),
      emailIds.size > 0
        ? emailMessageRepository.readPreparedFeedMessageHeaders({ tenantId: input.tenantId }, Array.from(emailIds))
        : Promise.resolve([]),
      proposalIds.length > 0
        ? this.db
            .selectFrom('ai_proposal')
            .select(['id', 'title', 'summary', 'type', 'status', 'created_at'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', 'in', proposalIds)
            .where(proposalSourceAccess(input.userId))
            .execute()
        : Promise.resolve([]),
    ])

    const preparedByKey = new Map<string, Record<string, unknown>>()
    for (const row of preparedRows) {
      const key = `${row.source_type}:${row.source_id}`
      if (!preparedByKey.has(key)) {
        preparedByKey.set(key, row as unknown as Record<string, unknown>)
      }
    }
    const emailById = new Map(emailRows.map((row) => [row.id, row]))
    const proposalById = new Map(proposalDetails.map((row) => [row.id, row]))

    const items = rows.map((row) => {
      const base = row as unknown as Record<string, unknown>
      if (row.target_type === 'feed_item') {
        const features = asObject(row.features_json)
        const sourceTypeRaw = asString(features.source_type)
        const sourceType = sourceTypeRaw && isSourceType(sourceTypeRaw) ? sourceTypeRaw : null
        const sourceId = String(row.target_id)
        const prepared = sourceType ? preparedByKey.get(`${sourceType}:${sourceId}`) : undefined
        const email = sourceType === 'email_message' ? emailById.get(sourceId) : undefined
        const sender = parseEmailSender(email?.from_addr)
        return {
          ...base,
          target_details: {
            source_type: sourceType,
            source_id: sourceId,
            title: prepared ? asString(prepared.title) : null,
            summary: prepared ? asString(prepared.summary) : null,
            subject: email?.subject ?? null,
            sender_name: sender.name,
            sender_email: sender.email,
            snippet: email?.snippet ?? null,
            received_at: email?.received_at ?? null,
          },
        }
      }
      if (row.target_type === 'proposal') {
        const proposal = proposalById.get(String(row.target_id))
        return {
          ...base,
          target_details: proposal
            ? {
                title: proposal.title,
                summary: proposal.summary,
                proposal_type: proposal.type,
                proposal_status: proposal.status,
                created_at: proposal.created_at,
              }
            : null,
        }
      }
      return base
    })

    return {
      items,
      total,
      page,
      limit,
      has_more: offset + items.length < total,
    }
  }

  private mapLearningProfileRow(row: Record<string, unknown>): FeedLearningProfile {
    return {
      id: String(row.id),
      tenant_id: String(row.tenant_id),
      hat_id: String(row.hat_id),
      profile_type: 'feed_ranking',
      version: Number(row.version || 1),
      status: String(row.status || 'draft') as FeedLearningProfile['status'],
      source_event_count: Number(row.source_event_count || 0),
      weights_json: asObject(row.weights_json),
      calibration_json: asObject(row.calibration_json),
      metrics_json: asObject(row.metrics_json),
      trained_at: toDate(row.trained_at) || new Date(0),
      activated_at: toDate(row.activated_at),
      created_by_user_id: asString(row.created_by_user_id),
      created_at: toDate(row.created_at) || new Date(0),
    }
  }

  async getActiveLearningProfile(input: {
    tenantId: string
    hatId: string
  }): Promise<FeedLearningProfile | null> {
    const row = await this.db
      .selectFrom('feed_learning_profile')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .where('profile_type', '=', 'feed_ranking')
      .where('status', '=', 'active')
      .orderBy('version', 'desc')
      .executeTakeFirst()
    return row ? this.mapLearningProfileRow(row as unknown as Record<string, unknown>) : null
  }

  async listLearningProfiles(input: {
    tenantId: string
    hatId: string
    limit?: number
  }): Promise<FeedLearningProfile[]> {
    const limit = clamp(Number(input.limit ?? 20), 1, 100)
    const rows = await this.db
      .selectFrom('feed_learning_profile')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .where('profile_type', '=', 'feed_ranking')
      .orderBy('version', 'desc')
      .limit(limit)
      .execute()
    return rows.map((row) => this.mapLearningProfileRow(row as unknown as Record<string, unknown>))
  }

  async retrainLearningProfile(input: {
    tenantId: string
    userId: string
    hatId: string
    minEvents?: number
    lookbackDays?: number
    autoActivate?: boolean
  }): Promise<{
    profile: FeedLearningProfile
    activated: boolean
    source_event_count: number
    event_counts: {
      feed_feedback: number
      proposal_outcome: number
      proposal_positive: number
      proposal_negative: number
    }
  }> {
    const minEvents = clamp(Number(input.minEvents ?? 5), 1, 1000)
    const lookbackDays = clamp(Number(input.lookbackDays ?? 90), 1, 365)
    const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000)

    const events = await this.db
      .selectFrom('learning_event')
      .select(['event_family', 'event_type', 'label_json', 'features_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .where('created_at', '>=', since)
      .where('event_family', 'in', ['feed_feedback', 'proposal_outcome'])
      .execute()

    const feedbackEvents = events.filter((row) => row.event_family === 'feed_feedback')
    const proposalEvents = events.filter((row) => row.event_family === 'proposal_outcome')
    const positiveProposalEvents = proposalEvents.filter((row) =>
      ['proposal.accepted', 'proposal.executed'].includes(String(row.event_type || ''))
    )
    const negativeProposalEvents = proposalEvents.filter(
      (row) => String(row.event_type || '') === 'proposal.rejected'
    )

    const sourceEventCount = feedbackEvents.length + proposalEvents.length
    if (sourceEventCount < minEvents) {
      throw new Error(
        `Not enough learning signals for retrain (have ${sourceEventCount}, need ${minEvents})`
      )
    }

    const deltaTotals: ScoreDimensions = {
      rank: 0,
      urgency: 0,
      importance: 0,
      trust: 0,
    }
    const deltaCounts: ScoreDimensions = {
      rank: 0,
      urgency: 0,
      importance: 0,
      trust: 0,
    }
    const keys: Array<keyof ScoreDimensions> = ['rank', 'urgency', 'importance', 'trust']

    for (const row of feedbackEvents) {
      const label = asObject(row.label_json)
      const features = asObject(row.features_json)
      const overrides = asObject(label.overrides)
      const modelScores = asObject(features.model_scores)
      for (const key of keys) {
        const overrideValue = toNullableScore(overrides[key])
        const modelValue = toNullableScore(modelScores[key])
        if (overrideValue === null || modelValue === null) continue
        deltaTotals[key] += overrideValue - modelValue
        deltaCounts[key] += 1
      }
    }

    const avgDeltas: ScoreDimensions = {
      rank: deltaCounts.rank > 0 ? deltaTotals.rank / deltaCounts.rank : 0,
      urgency: deltaCounts.urgency > 0 ? deltaTotals.urgency / deltaCounts.urgency : 0,
      importance: deltaCounts.importance > 0 ? deltaTotals.importance / deltaCounts.importance : 0,
      trust: deltaCounts.trust > 0 ? deltaTotals.trust / deltaCounts.trust : 0,
    }

    const proposalTotal = positiveProposalEvents.length + negativeProposalEvents.length
    const proposalAcceptance =
      proposalTotal > 0 ? positiveProposalEvents.length / proposalTotal : 0.5
    const proposalTrustBias = (proposalAcceptance - 0.5) * 0.2
    const toLearningWeight = (avgDelta: number) => clamp(1 + (avgDelta / 100) * 0.5, 0.5, 1.5)

    const weights: ScoreWeights = {
      rank: toLearningWeight(avgDeltas.rank),
      urgency: toLearningWeight(avgDeltas.urgency),
      importance: toLearningWeight(avgDeltas.importance),
      trust: clamp(toLearningWeight(avgDeltas.trust) + proposalTrustBias, 0.5, 1.5),
    }

    const profileRow = await this.db.transaction().execute(async (trx) => {
      const maxVersionRow = await trx
        .selectFrom('feed_learning_profile')
        .select(sql<number>`coalesce(max(version), 0)`.as('max_version'))
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .where('profile_type', '=', 'feed_ranking')
        .executeTakeFirst()
      const nextVersion = Number(maxVersionRow?.max_version || 0) + 1

      const created = await trx
        .insertInto('feed_learning_profile')
        .values({
          tenant_id: input.tenantId,
          hat_id: input.hatId,
          profile_type: 'feed_ranking',
          version: nextVersion,
          status: input.autoActivate ? 'active' : 'draft',
          source_event_count: sourceEventCount,
          weights_json: jsonb(weights) as any,
          calibration_json: jsonb({
            avg_deltas: avgDeltas,
            delta_counts: deltaCounts,
            lookback_days: lookbackDays,
            min_events: minEvents,
          }) as any,
          metrics_json: jsonb({
            proposal_acceptance: proposalAcceptance,
            proposal_positive: positiveProposalEvents.length,
            proposal_negative: negativeProposalEvents.length,
          }) as any,
          trained_at: new Date(),
          activated_at: input.autoActivate ? new Date() : null,
          created_by_user_id: input.userId,
          created_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      if (input.autoActivate) {
        await trx
          .updateTable('feed_learning_profile')
          .set({ status: 'archived' })
          .where('tenant_id', '=', input.tenantId)
          .where('hat_id', '=', input.hatId)
          .where('profile_type', '=', 'feed_ranking')
          .where('status', '=', 'active')
          .where('id', '!=', created.id)
          .execute()
      }

      return created
    })

    return {
      profile: this.mapLearningProfileRow(profileRow as unknown as Record<string, unknown>),
      activated: Boolean(input.autoActivate),
      source_event_count: sourceEventCount,
      event_counts: {
        feed_feedback: feedbackEvents.length,
        proposal_outcome: proposalEvents.length,
        proposal_positive: positiveProposalEvents.length,
        proposal_negative: negativeProposalEvents.length,
      },
    }
  }

  async activateLearningProfile(input: {
    tenantId: string
    hatId: string
    profileId: string
  }): Promise<FeedLearningProfile> {
    const profile = await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('feed_learning_profile')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .where('profile_type', '=', 'feed_ranking')
        .where('id', '=', input.profileId)
        .executeTakeFirst()

      if (!existing) {
        throw new Error('Learning profile not found')
      }

      await trx
        .updateTable('feed_learning_profile')
        .set({ status: 'archived' })
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .where('profile_type', '=', 'feed_ranking')
        .where('status', '=', 'active')
        .where('id', '!=', input.profileId)
        .execute()

      return trx
        .updateTable('feed_learning_profile')
        .set({
          status: 'active',
          activated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .where('profile_type', '=', 'feed_ranking')
        .where('id', '=', input.profileId)
        .returningAll()
        .executeTakeFirstOrThrow()
    })

    return this.mapLearningProfileRow(profile as unknown as Record<string, unknown>)
  }

  async setUserState(input: {
    tenantId: string
    userId: string
    hatId: string
    sourceType: SourceType
    sourceId: string
    state: UserState
    snoozeUntil?: Date | null
  }): Promise<void> {
    const now = new Date()
    await this.db
      .insertInto('prepared_item_user_state')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        hat_id: input.hatId,
        source_type: input.sourceType,
        source_id: input.sourceId,
        state: input.state,
        snooze_until: input.state === 'snoozed' ? (input.snoozeUntil ?? null) : null,
        last_seen_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'hat_id', 'source_type', 'source_id']).doUpdateSet({
          state: input.state,
          snooze_until: input.state === 'snoozed' ? (input.snoozeUntil ?? null) : null,
          last_seen_at: now,
          updated_at: now,
        })
      )
      .execute()
  }
}

export const preparedFeedService = new PreparedFeedService()
