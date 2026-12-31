import * as emailMessageSync from '../db/repositories/emailMessage'
import { institutionImpersonationSignal } from './mail/institutionSenderDomains'
import { AuthorityDeliveryPolicyService, isAuthorityDeliverySender } from './AuthorityDeliveryPolicyService'
import { emailMessageRawSql, hydrateEmailMessageRaw } from './EmailMessageRawService'
import { emailMessageCorrespondencePredicate, emailMessageDirectionSql } from './MailIdentityService'
import { createHash } from 'crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { env } from '../config/env'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { getRuntimeHeartbeatQueueName } from '../queues/runtimeQueueNames'
import { emailSenderPolicyService, type SenderPolicyAction } from './EmailSenderPolicyService'
import { emailTriageService } from './EmailTriageService'
import { createHeartbeatQueueMetricsService } from './HeartbeatQueueMetricsService'
import { createPipelineRunStore } from '../heartbeat/pipelineRunStore'
import { emailGateLaneAParsingService } from './EmailGateLaneAParsingService'
import { emailGateScopeService, type EmailGateScopeSettings } from './EmailGateScopeService'
import { mutateEmailGateSettings } from './EmailGateSettingsMutationService'
import { coerceBoolean, coerceNumber } from './emailGateSettingsCoercion'
import { pipelineRunAllTable } from '../heartbeat/pipelineRunReadSource'

const USER_SETTINGS_KEY = 'email_gate_lane_a'
/** The `user_settings.key` the gate lane's discovery query reads the lookback back out of. */
import { EMAIL_GATE_LANE_A_SETTINGS_KEY } from '../config/emailLaneRepositoryConstants'
export { EMAIL_GATE_LANE_A_SETTINGS_KEY }
/** Upper bound for `processing_lookback_days` (10 years); `0` means unlimited. */
export const PROCESSING_LOOKBACK_MAX_DAYS = 3650
/** Upper bound for `abandoned_lease_recovery_days` (10 years); `0` means unlimited. */
export const ABANDONED_LEASE_RECOVERY_MAX_DAYS = 3650
/**
 * Default recency window for reclaiming abandoned gate leases, in days.
 *
 * 60 days fences the defect — a worker interrupted today, this week, or last month is recovered —
 * while leaving historical cohorts where they are. That split is the whole point: releasing a
 * years-old backlog is an operator decision with a row count and a rollback, not something a
 * background sweep should do on its own the moment it deploys.
 */
import { DEFAULT_ABANDONED_LEASE_RECOVERY_DAYS } from '../config/emailLaneRepositoryConstants'
export { DEFAULT_ABANDONED_LEASE_RECOVERY_DAYS }
const LANE_VERSION = 'lane_a.v1'
const CONFIG_VERSION = 'email_gate_lane_a.v1'

export interface EmailGateLaneASettings {
  enabled: boolean
  trust_drop_threshold: number
  trust_quarantine_threshold: number
  relevance_keep_high_threshold: number
  relevance_keep_normal_threshold: number
  salvage_min_relevance: number
  rspamd_score_multiplier: number
  rspamd_soft_reject_penalty: number
  rspamd_add_header_penalty: number
  rspamd_reject_penalty: number
  known_correspondent_trust_bonus: number
  reply_thread_relevance_bonus: number
  allow_salvage: boolean
  include_auto_generated: boolean
  bulk_band_enabled: boolean
  sender_policy_deny_decisive: boolean
  /**
   * Processing lookback in days, `0` = unlimited (the shipped default).
   *
   * This bounds which already-imported mail the processing lanes are allowed to *discover*:
   * `email.gate` discovery skips messages whose `received_at` is older than the window, so nothing
   * downstream of the gate (Lane A/B/D, enrichment) ever sees them. It is a discovery filter only —
   * excluded mail keeps its raw state, stays fully visible, and is never stamped or deleted.
   *
   * It is NOT a sync window. `range_mode` / `months_back` in the integration sync profile decide
   * how far back mail is *fetched* from the provider; this setting decides how far back the fetched
   * mail is *processed*. Raising it makes older, already-imported mail eligible again.
   *
   * The stored value is read back by the gate lane's discovery SQL, which is why it is rounded to a
   * whole number here: `0` (or any junk) means unlimited, `>= 1` means a real window.
   */
  processing_lookback_days: number
  /**
   * How far back the abandoned-lease sweep reclaims gate rows stranded in `processing`, in days.
   *
   * The sweep exists to stop an interrupted worker stranding mail permanently. Its
   * first deployment showed why it also needs a bound: it cannot tell a row abandoned two minutes
   * ago from one abandoned in April, so it began draining an 8,567-row historical cohort
   * continuously and unattended — performing, as a side effect of shipping, a data release that was
   * deliberately reserved as a reviewable operator step.
   *
   * The window separates the two. Inside it, the recovery fence; outside it, nothing moves without
   * a decision.
   *
   * `0` means unlimited and WILL release historical cohorts — deliberately kept as the owner-visible
   * lever for exactly that, rather than leaving "release everything" to a code change.
   */
  abandoned_lease_recovery_days: number
  preview_limit: number
}

export interface EmailGateQualificationResult {
  lane_version: string
  config_version: string
  config_hash: string
  extraction_status: 'complete' | 'partial' | 'headers_only' | 'unavailable' | 'error'
  dedup_fingerprint: string | null
  dedup_status: 'unique' | 'duplicate' | 'near_duplicate' | 'unknown'
  trust_score: number
  trust_status: 'trusted' | 'caution' | 'untrusted' | 'unknown'
  relevance_hint_score: number
  salvage_candidate_flag: boolean
  gate_decision:
    | 'drop'
    | 'quarantine'
    | 'keep_low'
    | 'keep_normal'
    | 'keep_high'
    | 'review_fallback'
  priority_hint: 'low' | 'normal' | 'high'
  rspamd_score: number | null
  rspamd_action: string | null
  auth_summary_json: Record<string, unknown>
  reason_codes_json: Array<Record<string, unknown>>
  trust_components_json: Record<string, unknown>
  relevance_components_json: Record<string, unknown>
  mailbox_context_json: Record<string, unknown>
  body_new_only: string | null
  body_excerpt: string | null
  language: string | null
  error_json: Record<string, unknown> | null
}

export interface EmailGateLaneAListItem {
  id: string
  thread_id: string | null
  subject: string
  from_addr: unknown
  received_at: Date | null
  direction: 'inbound' | 'outbound' | null
  source_provider: string | null
  source_account_id: string | null
  spam_state: string
  gate_state: string
  rspamd_score: number | null
  rspamd_action: string | null
  qualification: Record<string, unknown> | null
  legacy_triage: Record<string, unknown>
}

export interface EmailGateLaneAMetricDrilldown {
  metric_type: 'gate_decision' | 'extraction_status' | 'dedup_status' | 'language'
  metric_value: string
  total: number
  items: EmailGateLaneAListItem[]
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function getSenderEmail(message: Database['email_message']): string | null {
  return (
    normalizeText(message.from_email_norm) ||
    normalizeText((message.from_addr as Record<string, unknown> | null)?.email) ||
    normalizeText((message.from_addr as Record<string, unknown> | null)?.address)
  )
}

function isReplyLike(message: Database['email_message']): boolean {
  return /^(re:|aw:|wg:)/i.test(normalizeText(message.subject) || '')
}

/**
 * Bulk-band classification (findings/triage-quality-2026-08-10.md, Candidate 1).
 *
 * The predicates below are ports of the measured proxy definitions from that report
 * (`p_header`, `p_local`, reply carve-out). Keep them in sync with the report if they
 * change — the measured guarantee (0 non-bulk mail and 0 replies reclassified) only
 * holds for these exact predicates.
 */
const BULK_LOCAL_PART_PATTERN =
  /(^|[._-])(no-?reply|donotreply|do-not-reply|noreply|newsletter|newsletters|news|mailer|mailer-daemon|bounce[sd]?|postmaster|notification[s]?|notify|alert[s]?|updates?|mailing|campaign|marketing|promo|promotions?|offers?|deals?|digest|info|automated|auto|system|robot|bot|donotrespond|reply)([._-]|$)/

const REPLY_OR_FORWARD_SUBJECT_PATTERN = /^\s*(re|aw|wg|fw|fwd|sv)[:[]/i

const BULK_PRECEDENCE_PATTERN = /(bulk|list|junk)/
const BULK_AUTO_SUBMITTED_PATTERN = /(auto-generated|auto-replied|auto-notified)/

function getRawHeaderValues(rawHeaders: unknown, name: string): string[] {
  if (!Array.isArray(rawHeaders)) return []
  const target = name.toLowerCase()
  const values: string[] = []
  for (const entry of rawHeaders) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.name === 'string' && record.name.toLowerCase() === target) {
      values.push(typeof record.value === 'string' ? record.value : '')
    }
  }
  return values
}

export type BulkBandSignal =
  | 'list_unsubscribe'
  | 'list_id'
  | 'feedback_id'
  | 'precedence_bulk'
  | 'auto_submitted'
  | 'bulk_local_part'

export type BulkBandVeto = 'in_reply_to' | 'reply_subject' | 'sender_policy_allow' | 'disabled' | 'authority_delivery_sender'

export interface BulkBandClassification {
  band: 'bulk' | null
  signals: BulkBandSignal[]
  vetoes: BulkBandVeto[]
}

/**
 * Pure bulk classifier: header + local-part signals with a reply carve-out and a
 * sender-policy-allow veto. Emits a band, never a drop — bulk mail stays KEEP and
 * fully visible; the band only reorders presentation and gates LLM enrichment.
 */
export function classifyBulkBand(input: {
  rawHeaders: unknown
  fromEmailNorm: string | null
  subject: string | null
  inReplyTo: string | null
  senderPolicyAction: string | null
  enabled: boolean
  authorityDeliverySender?: boolean
}): BulkBandClassification {
  const signals: BulkBandSignal[] = []
  if (getRawHeaderValues(input.rawHeaders, 'list-unsubscribe').length > 0) {
    signals.push('list_unsubscribe')
  }
  if (getRawHeaderValues(input.rawHeaders, 'list-id').length > 0) {
    signals.push('list_id')
  }
  if (getRawHeaderValues(input.rawHeaders, 'feedback-id').length > 0) {
    signals.push('feedback_id')
  }
  if (
    getRawHeaderValues(input.rawHeaders, 'precedence').some((value) =>
      BULK_PRECEDENCE_PATTERN.test(value.toLowerCase())
    )
  ) {
    signals.push('precedence_bulk')
  }
  if (
    getRawHeaderValues(input.rawHeaders, 'auto-submitted').some((value) =>
      BULK_AUTO_SUBMITTED_PATTERN.test(value.toLowerCase())
    )
  ) {
    signals.push('auto_submitted')
  }
  const localPart = (input.fromEmailNorm || '').toLowerCase().split('@')[0] ?? ''
  if (localPart && BULK_LOCAL_PART_PATTERN.test(localPart)) {
    signals.push('bulk_local_part')
  }

  const vetoes: BulkBandVeto[] = []
  if (input.authorityDeliverySender) vetoes.push('authority_delivery_sender')
  if (!input.enabled) vetoes.push('disabled')
  if (normalizeText(input.inReplyTo)) vetoes.push('in_reply_to')
  if (REPLY_OR_FORWARD_SUBJECT_PATTERN.test(normalizeText(input.subject) || '')) {
    vetoes.push('reply_subject')
  }
  if (input.senderPolicyAction === 'allow') vetoes.push('sender_policy_allow')

  return {
    band: signals.length > 0 && vetoes.length === 0 ? 'bulk' : null,
    signals,
    vetoes,
  }
}

export interface GateDecisionInput {
  extraction_status: EmailGateQualificationResult['extraction_status']
  trust_score: number
  relevance_hint_score: number
  salvage_candidate_flag: boolean
  quarantine_conflict_flag: boolean
  sender_policy_action: SenderPolicyAction | null
  deny_decisive_enabled: boolean
  trust_drop_threshold: number
  trust_quarantine_threshold: number
  relevance_keep_high_threshold: number
  relevance_keep_normal_threshold: number
}

export interface GateDecisionOutcome {
  decision: EmailGateQualificationResult['gate_decision']
  /** True when the decision was forced by an active `sender_policy.action = 'deny'`. */
  deny_decisive: boolean
}

/**
 * The single canonical Lane A decision ladder, extracted as a pure function so the rung order can
 * be pinned by tests without a database.
 *
 * Candidate 4 of docs/email-inbound/findings/triage-quality-2026-08-10.md: before this,
 * `sender_policy.action = 'deny'` was only a -30 trust nudge, and all 2,938 measured messages from
 * actively denied senders still came out KEEP. Deny is now the FIRST rung, above every other one:
 *
 * - It outranks `extraction_status` fallback. A denied sender whose body failed to extract is still
 *   a sender the owner explicitly denied; sending it to `review_fallback` would put it back in
 *   front of a human, which is exactly what the deny statement says not to do.
 * - It deliberately bypasses the quarantine-conflict machinery. Those keep-signals
 *   (known_correspondent, reply_thread, attachments, salvage, …) exist to
 *   stop the *scorer* from silently dropping mail it is not confident about. A deny row is not the
 *   scorer being unsure — it is an explicit owner statement about this sender, so a conflicting
 *   heuristic must not rescue it. The signals that were overridden are still recorded on the
 *   `sender_policy_deny_decisive` reason code, so the audit trail shows what was outranked.
 *
 * Reversible: with `sender_policy_deny_decisive = false` the rung disappears entirely and deny
 * falls back to the -30 trust nudge, i.e. the pre-Candidate-4 behavior.
 */
export function resolveGateDecision(input: GateDecisionInput): GateDecisionOutcome {
  if (input.deny_decisive_enabled && input.sender_policy_action === 'deny') {
    return { decision: 'drop', deny_decisive: true }
  }
  if (input.extraction_status === 'error' || input.extraction_status === 'unavailable') {
    return { decision: 'review_fallback', deny_decisive: false }
  }
  if (input.trust_score < input.trust_drop_threshold) {
    return { decision: 'drop', deny_decisive: false }
  }
  if (input.trust_score < input.trust_quarantine_threshold) {
    return {
      decision: input.quarantine_conflict_flag ? 'quarantine' : 'drop',
      deny_decisive: false,
    }
  }
  if (input.relevance_hint_score >= input.relevance_keep_high_threshold) {
    return { decision: 'keep_high', deny_decisive: false }
  }
  if (
    input.relevance_hint_score >= input.relevance_keep_normal_threshold ||
    input.salvage_candidate_flag
  ) {
    return { decision: 'keep_normal', deny_decisive: false }
  }
  return { decision: 'keep_low', deny_decisive: false }
}

function formatAddressLike(value: unknown): string | null {
  if (!value) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const email =
      typeof record.email === 'string'
        ? record.email.trim()
        : typeof record.address === 'string'
          ? record.address.trim()
          : ''
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name && email) return `${name} <${email}>`
    if (email) return email
    if (name) return name
  }
  return null
}

export class EmailGateLaneAService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async getLatestQualificationsForEmailIds(tenantId: string, emailIds: string[]) {
    if (emailIds.length === 0) return []
    return this.db
      .selectFrom('email_qualification as eq')
      .selectAll('eq')
      .where('eq.tenant_id', '=', tenantId)
      .where('eq.email_id', 'in', emailIds)
      .where(
        'eq.processed_at',
        '=',
        sql<Date>`(
          SELECT MAX(eq2.processed_at)
          FROM email_qualification eq2
          WHERE eq2.tenant_id = eq.tenant_id AND eq2.email_id = eq.email_id
        )`
      )
      .execute()
  }

  private async getThreadContext(tenantId: string, message: Database['email_message']) {
    if (!message.thread_id || !message.received_at) {
      return {
        threadMessageCount: 0,
        priorMessageCount: 0,
        priorOutboundCount: 0,
        priorOtherSenderCount: 0,
      }
    }

    const rows = await emailMessageSync.collectEmailMessagePages(after => emailMessageSync.readGateThreadContextPage(tenantId,message,after))

    const currentSender = normalizeText(message.from_email_norm)?.toLowerCase() || null
    const priorRows = rows.filter(
      (row) =>
        row.id !== message.id &&
        row.received_at &&
        new Date(row.received_at).getTime() < new Date(message.received_at as Date).getTime()
    )

    return {
      threadMessageCount: rows.length,
      priorMessageCount: priorRows.length,
      priorOutboundCount: priorRows.filter((row) => row.direction === 'outbound').length,
      priorOtherSenderCount: priorRows.filter((row) => {
        const rowSender = normalizeText(row.from_email_norm)?.toLowerCase() || null
        return Boolean(rowSender && currentSender && rowSender !== currentSender)
      }).length,
    }
  }

  private mapListItems(
    messages: Database['email_message'][],
    qualifications: any[]
  ): EmailGateLaneAListItem[] {
    const byEmail = new Map(qualifications.map((row) => [row.email_id, row]))
    return messages.map((message) => ({
      id: message.id,
      thread_id: message.thread_id,
      subject: message.subject,
      from_addr: message.from_addr,
      received_at: message.received_at,
      direction: message.direction,
      source_provider: message.source_provider,
      source_account_id: message.source_account_id,
      spam_state: message.spam_state,
      gate_state: message.gate_state,
      rspamd_score: message.rspamd_score,
      rspamd_action: message.rspamd_action,
      qualification: byEmail.get(message.id) || null,
      legacy_triage: {
        ai_processing_state: message.ai_processing_state,
        ai_summary: message.ai_summary,
        triage_step_status:
          (message.flags as Record<string, any> | null)?.triage_step_status ?? null,
        triage_step_b: (message.flags as Record<string, any> | null)?.triage_step_b ?? null,
      },
    }))
  }

  getDefaultSettings(): EmailGateLaneASettings {
    return {
      enabled: true,
      trust_drop_threshold: 15,
      trust_quarantine_threshold: 30,
      relevance_keep_high_threshold: 70,
      relevance_keep_normal_threshold: 35,
      salvage_min_relevance: 45,
      rspamd_score_multiplier: 1,
      rspamd_soft_reject_penalty: 5,
      rspamd_add_header_penalty: 8,
      rspamd_reject_penalty: 20,
      known_correspondent_trust_bonus: 12,
      reply_thread_relevance_bonus: 25,
      allow_salvage: true,
      include_auto_generated: true,
      bulk_band_enabled: true,
      sender_policy_deny_decisive: true,
      processing_lookback_days: 0,
      abandoned_lease_recovery_days: DEFAULT_ABANDONED_LEASE_RECOVERY_DAYS,
      preview_limit: 50,
    }
  }

  normalizeSettings(raw: unknown): EmailGateLaneASettings {
    const defaults = this.getDefaultSettings()
    const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return {
      enabled: coerceBoolean(value.enabled, defaults.enabled),
      trust_drop_threshold: coerceNumber(
        value.trust_drop_threshold,
        defaults.trust_drop_threshold,
        0,
        100
      ),
      trust_quarantine_threshold: coerceNumber(
        value.trust_quarantine_threshold,
        defaults.trust_quarantine_threshold,
        0,
        100
      ),
      relevance_keep_high_threshold: coerceNumber(
        value.relevance_keep_high_threshold,
        defaults.relevance_keep_high_threshold,
        0,
        100
      ),
      relevance_keep_normal_threshold: coerceNumber(
        value.relevance_keep_normal_threshold,
        defaults.relevance_keep_normal_threshold,
        0,
        100
      ),
      salvage_min_relevance: coerceNumber(
        value.salvage_min_relevance,
        defaults.salvage_min_relevance,
        0,
        100
      ),
      rspamd_score_multiplier: coerceNumber(
        value.rspamd_score_multiplier,
        defaults.rspamd_score_multiplier,
        0,
        5
      ),
      rspamd_soft_reject_penalty: coerceNumber(
        value.rspamd_soft_reject_penalty,
        defaults.rspamd_soft_reject_penalty,
        0,
        50
      ),
      rspamd_add_header_penalty: coerceNumber(
        value.rspamd_add_header_penalty,
        defaults.rspamd_add_header_penalty,
        0,
        50
      ),
      rspamd_reject_penalty: coerceNumber(
        value.rspamd_reject_penalty,
        defaults.rspamd_reject_penalty,
        0,
        50
      ),
      known_correspondent_trust_bonus: coerceNumber(
        value.known_correspondent_trust_bonus,
        defaults.known_correspondent_trust_bonus,
        0,
        50
      ),
      reply_thread_relevance_bonus: coerceNumber(
        value.reply_thread_relevance_bonus,
        defaults.reply_thread_relevance_bonus,
        0,
        50
      ),
      allow_salvage: coerceBoolean(value.allow_salvage, defaults.allow_salvage),
      include_auto_generated: coerceBoolean(
        value.include_auto_generated,
        defaults.include_auto_generated
      ),
      bulk_band_enabled: coerceBoolean(value.bulk_band_enabled, defaults.bulk_band_enabled),
      sender_policy_deny_decisive: coerceBoolean(
        value.sender_policy_deny_decisive,
        defaults.sender_policy_deny_decisive
      ),
      // Rounded because the discovery SQL reads this stored value back as an integer number of
      // days; a fractional value would not match its digits-only guard and would silently read as
      // "unlimited". 0 stays the unlimited sentinel.
      processing_lookback_days: Math.round(
        coerceNumber(
          value.processing_lookback_days,
          defaults.processing_lookback_days,
          0,
          PROCESSING_LOOKBACK_MAX_DAYS
        )
      ),
      // Rounded for the same reason as processing_lookback_days: the sweep reads this stored value
      // back as an integer number of days. Unlike that setting, the default here is NOT the
      // unlimited sentinel — an unbounded default is what caused the unattended cohort release.
      abandoned_lease_recovery_days: Math.round(
        coerceNumber(
          value.abandoned_lease_recovery_days,
          defaults.abandoned_lease_recovery_days,
          0,
          ABANDONED_LEASE_RECOVERY_MAX_DAYS
        )
      ),
      preview_limit: Math.round(coerceNumber(value.preview_limit, defaults.preview_limit, 10, 200)),
    }
  }

  async getSettings(input: { tenantId: string; userId: string }): Promise<EmailGateLaneASettings> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()

    return this.normalizeSettings(row?.value)
  }

  async saveSettings(input: {
    tenantId: string
    userId: string
    settings: Partial<EmailGateLaneASettings>
  }): Promise<EmailGateLaneASettings> {
    return this.updateSettings(input)
  }

  async updateSettings(input: {
    tenantId: string
    userId: string
    settings: Partial<EmailGateLaneASettings>
    expectedRevision?: string
  }): Promise<EmailGateLaneASettings> {
    return mutateEmailGateSettings({
      db: this.db,
      tenantId: input.tenantId,
      userId: input.userId,
      settingsKey: USER_SETTINGS_KEY,
      settings: input.settings,
      expectedRevision: input.expectedRevision,
      normalizeSettings: (value) => this.normalizeSettings(value),
      getEffectiveSettings: (settings) => this.getEffectiveSettings(settings),
      getConfigHash: (settings) => this.getConfigHash(settings),
    })
  }

  getEffectiveSettings(settings: EmailGateLaneASettings): EmailGateLaneASettings {
    return {
      ...settings,
      enabled: settings.enabled,
    }
  }

  getConfigVersion(): string {
    return CONFIG_VERSION
  }

  getConfigHash(settings: EmailGateLaneASettings): string {
    return createHash('sha256')
      .update(JSON.stringify(this.normalizeSettings(settings)))
      .digest('hex')
  }

  private buildDedupFingerprint(message: Database['email_message']): string | null {
    const sender =
      normalizeText(message.from_email_norm) || formatAddressLike(message.from_addr) || 'unknown'
    const subject =
      normalizeText(message.subject_normalized) || normalizeText(message.subject) || '(no-subject)'
    const bodyHash = normalizeText(message.body_hash)
    if (!bodyHash && !subject) return null
    return createHash('sha256')
      .update(`${sender}::${subject}::${bodyHash || ''}`)
      .digest('hex')
  }

  async qualifyMessage(input: {
    tenantId: string
    userId: string
    messageId: string
    settings?: EmailGateLaneASettings
    onStage?: (stage: string) => void | Promise<void>
  }): Promise<EmailGateQualificationResult> {
    const message = await emailMessageSync.readGateQualificationMessage(input)

    if (!message) {
      throw new Error(`Email message not found: ${input.messageId}`)
    }
    if (message.raw == null) await hydrateEmailMessageRaw(this.db, input.tenantId, message)

    await input.onStage?.('parsing')
    const settings = this.getEffectiveSettings(
      input.settings ?? (await this.getSettings({ tenantId: input.tenantId, userId: input.userId }))
    )
    const configHash = this.getConfigHash(settings)
    const parsedArtifacts = await emailGateLaneAParsingService.extractArtifacts(message)
    const authSummary = parsedArtifacts.authSummary
    const senderPolicy = await emailSenderPolicyService.resolvePolicyForSender({
      tenantId: input.tenantId,
      userId: message.user_id,
      fromAddr: message.from_addr,
    })
    const triage = await emailTriageService.evaluateMessage(
      {
        tenant_id: input.tenantId,
        user_id: input.userId,
        email_message_id: message.id,
        subject: message.subject,
        snippet: message.snippet,
        body_text: parsedArtifacts.bodyNewOnly ?? message.body_clean_text ?? message.body_text,
        from_addr: message.from_addr,
        flags: (message.flags ?? {}) as Record<string, any>,
      },
      emailTriageService.getDefaultSettings()
    )

    const reasonCodes: Array<Record<string, unknown>> = []
    const trustComponents: Record<string, unknown> = {}
    const relevanceComponents: Record<string, unknown> = {}
    const senderEmail = getSenderEmail(message)
    const threadContext = await this.getThreadContext(input.tenantId, message)

    await input.onStage?.('trust scoring')
    let trustScore = 50
    const rspamdScore = typeof message.rspamd_score === 'number' ? message.rspamd_score : null
    const rspamdAction = normalizeText(message.rspamd_action)
    if (rspamdScore != null) {
      const rspamdPenalty = clamp(Math.round(rspamdScore * settings.rspamd_score_multiplier), 0, 60)
      trustScore -= rspamdPenalty
      trustComponents.rspamd_penalty = rspamdPenalty
      reasonCodes.push({ code: 'rspamd_score', weight: -rspamdPenalty, value: rspamdScore })
    }
    const rspamdActionPenalty =
      rspamdAction === 'reject'
        ? settings.rspamd_reject_penalty
        : rspamdAction === 'add header'
          ? settings.rspamd_add_header_penalty
          : rspamdAction === 'soft reject'
            ? settings.rspamd_soft_reject_penalty
            : 0
    if (rspamdActionPenalty > 0 && rspamdAction) {
      trustScore -= rspamdActionPenalty
      trustComponents.rspamd_action_penalty = rspamdActionPenalty
      reasonCodes.push({ code: 'rspamd_action', weight: -rspamdActionPenalty, value: rspamdAction })
    }

    if (senderPolicy.action === 'allow') {
      trustScore += 20
      trustComponents.sender_policy_allow = 20
      reasonCodes.push({
        code: 'sender_policy_allow',
        weight: 20,
        value: senderPolicy.policy_selector || true,
      })
    } else if (senderPolicy.action === 'deny') {
      trustScore -= 30
      trustComponents.sender_policy_deny = 30
      reasonCodes.push({
        code: 'sender_policy_deny',
        weight: -30,
        value: senderPolicy.policy_selector || true,
      })
    } else if (senderPolicy.action === 'review') {
      trustScore -= 10
      trustComponents.sender_policy_review = 10
      reasonCodes.push({
        code: 'sender_policy_review',
        weight: -10,
        value: senderPolicy.policy_selector || true,
      })
    }

    if (message.is_auto_generated) {
      trustScore += settings.include_auto_generated ? -5 : -15
      trustComponents.auto_generated_penalty = settings.include_auto_generated ? 5 : 15
      reasonCodes.push({
        code: 'auto_generated',
        weight: settings.include_auto_generated ? -5 : -15,
        value: true,
      })
    }

    if (authSummary.spf_pass) trustScore += 8
    if (authSummary.dkim_pass) trustScore += 8
    if (authSummary.dmarc_pass) trustScore += 8
    if (authSummary.spf_pass || authSummary.dkim_pass || authSummary.dmarc_pass) {
      trustComponents.auth_bonus =
        [authSummary.spf_pass, authSummary.dkim_pass, authSummary.dmarc_pass].filter(Boolean)
          .length * 8
      reasonCodes.push({
        code: 'auth_pass',
        weight: trustComponents.auth_bonus,
        value: {
          spf_pass: Boolean(authSummary.spf_pass),
          dkim_pass: Boolean(authSummary.dkim_pass),
          dmarc_pass: Boolean(authSummary.dmarc_pass),
          source: authSummary.source || 'unknown',
          note: 'Authenticated sender infrastructure. This is not a legitimacy or desirability verdict.',
        },
      })
    }

    const impersonation = institutionImpersonationSignal({
      senderName: normalizeText((message.from_addr as Record<string, unknown> | null)?.name),
      subject: message.subject,
      fromDomain: typeof authSummary.from_domain === 'string' ? authSummary.from_domain : null,
      verdict: authSummary.verdict,
    })
    if (impersonation) reasonCodes.push(impersonation)

    if (senderEmail) {
      const knownCorrespondent = await this.db
        .selectFrom('contact_point')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('type', '=', 'email')
        .where('value_norm', '=', senderEmail.toLowerCase())
        .executeTakeFirst()

      if (knownCorrespondent) {
        trustScore += settings.known_correspondent_trust_bonus
        trustComponents.known_correspondent_bonus = settings.known_correspondent_trust_bonus
        reasonCodes.push({
          code: 'known_correspondent',
          weight: settings.known_correspondent_trust_bonus,
          value: senderEmail,
        })
      }
    }

    trustScore = clamp(trustScore, 0, 100)

    await input.onStage?.('relevance scoring')
    let relevanceHintScore = clamp(
      Math.round(
        triage.keyword_score * 0.4 + triage.important_score * 0.35 + triage.urgent_score * 0.25
      ),
      0,
      100
    )
    relevanceComponents.keyword_score = triage.keyword_score
    relevanceComponents.important_score = triage.important_score
    relevanceComponents.urgent_score = triage.urgent_score

    const attachmentBonus = message.has_attachments ? 8 : 0
    if (attachmentBonus > 0) {
      relevanceHintScore = clamp(relevanceHintScore + attachmentBonus, 0, 100)
      relevanceComponents.attachment_bonus = attachmentBonus
      reasonCodes.push({ code: 'attachments_present', weight: attachmentBonus, value: true })
    }

    const threadBonus = threadContext.threadMessageCount > 1 ? 6 : 0
    if (threadBonus > 0) {
      relevanceHintScore = clamp(relevanceHintScore + threadBonus, 0, 100)
      relevanceComponents.thread_bonus = threadBonus
      reasonCodes.push({
        code: 'thread_context',
        weight: threadBonus,
        value: {
          thread_id: message.thread_id,
          thread_message_count: threadContext.threadMessageCount,
          prior_message_count: threadContext.priorMessageCount,
          source: 'persisted_thread_membership',
          note: 'This means the email belongs to a persisted thread. It does not mean the thread is legitimate or wanted.',
        },
      })
    }

    const hasLegitReplyContext =
      threadContext.priorOutboundCount > 0 || threadContext.priorOtherSenderCount > 0
    if (isReplyLike(message) && hasLegitReplyContext) {
      relevanceHintScore = clamp(relevanceHintScore + settings.reply_thread_relevance_bonus, 0, 100)
      relevanceComponents.reply_thread_bonus = settings.reply_thread_relevance_bonus
      reasonCodes.push({
        code: 'reply_thread',
        weight: settings.reply_thread_relevance_bonus,
        value: {
          subject_prefix: normalizeText(message.subject)?.slice(0, 32) || null,
          thread_id: message.thread_id,
          prior_message_count: threadContext.priorMessageCount,
          prior_outbound_count: threadContext.priorOutboundCount,
          prior_other_sender_count: threadContext.priorOtherSenderCount,
          source: 'reply_prefix_plus_prior_thread_context',
          note: 'This bonus only applies when `Re:`/`AW:`/`WG:` is backed by an actual prior thread context, not by the prefix alone.',
        },
      })
    }

    const extractionStatus: EmailGateQualificationResult['extraction_status'] =
      parsedArtifacts.extractionStatus

    await input.onStage?.('dedup detection')
    const dedupFingerprint = this.buildDedupFingerprint(message)
    let dedupStatus: EmailGateQualificationResult['dedup_status'] = dedupFingerprint
      ? 'unique'
      : 'unknown'
    if (
      dedupFingerprint &&
      message.from_email_norm &&
      (message.subject_normalized || message.subject)
    ) {
      const duplicateRow = await emailMessageSync.countGateDuplicates(input, message)
      const duplicateCount = Number(duplicateRow?.count ?? 0)
      dedupStatus = duplicateCount > 1 ? 'duplicate' : 'unique'
      reasonCodes.push({ code: 'dedup_status', weight: 0, value: dedupStatus })
    } else if (dedupFingerprint) {
      dedupStatus = 'unknown'
    }

    const authoritySettings = await new AuthorityDeliveryPolicyService(this.db).getSettings({ tenantId: input.tenantId, userId: input.userId })
    const authoritySender = isAuthorityDeliverySender(message.from_email_norm, authoritySettings)
    const bulkBand = classifyBulkBand({
      authorityDeliverySender: authoritySender,
      rawHeaders: message.raw_headers,
      fromEmailNorm: message.from_email_norm,
      subject: message.subject,
      inReplyTo: message.in_reply_to,
      senderPolicyAction: senderPolicy.action,
      enabled: settings.bulk_band_enabled,
    })
    if (bulkBand.signals.length > 0) {
      reasonCodes.push({
        code: 'bulk_band',
        weight: 0,
        value: {
          band: bulkBand.band,
          signals: bulkBand.signals,
          vetoes: bulkBand.vetoes,
          note: 'Bulk band is presentational and gates LLM enrichment only; it never drops mail.',
        },
      })
    }

    await input.onStage?.('decision')
    const salvageCandidateFlag =
      settings.allow_salvage &&
      trustScore < settings.trust_quarantine_threshold &&
      relevanceHintScore >= settings.salvage_min_relevance

    const quarantineConflictSignals: string[] = []
    const hasReasonCode = (code: string): boolean => reasonCodes.some((item) => item?.code === code)

    if (hasReasonCode('known_correspondent')) {
      quarantineConflictSignals.push('known_correspondent')
    }
    if (hasReasonCode('reply_thread')) {
      quarantineConflictSignals.push('reply_thread')
    }
    if (hasReasonCode('attachments_present')) {
      quarantineConflictSignals.push('attachments_present')
    }
    if (salvageCandidateFlag) {
      quarantineConflictSignals.push('salvage_min_relevance')
    }
    const quarantineConflictFlag = quarantineConflictSignals.length > 0

    const decisionOutcome = resolveGateDecision({
      extraction_status: extractionStatus,
      trust_score: trustScore,
      relevance_hint_score: relevanceHintScore,
      salvage_candidate_flag: salvageCandidateFlag,
      quarantine_conflict_flag: quarantineConflictFlag,
      sender_policy_action: senderPolicy.action,
      deny_decisive_enabled: settings.sender_policy_deny_decisive,
      trust_drop_threshold: settings.trust_drop_threshold,
      trust_quarantine_threshold: settings.trust_quarantine_threshold,
      relevance_keep_high_threshold: settings.relevance_keep_high_threshold,
      relevance_keep_normal_threshold: settings.relevance_keep_normal_threshold,
    })
    const gateDecision = decisionOutcome.decision

    if (decisionOutcome.deny_decisive) {
      // Audit trail for a terminal decision the scorer did not make: record the exact policy row
      // that forced it and the keep-signals it outranked, so the drop is never unexplained.
      reasonCodes.push({
        code: 'sender_policy_deny_decisive',
        weight: 0,
        value: {
          policy_selector: senderPolicy.policy_selector,
          policy_scope: senderPolicy.policy_scope,
          policy_id: senderPolicy.policy_id,
          policy_source: senderPolicy.source,
          policy_reason: senderPolicy.reason,
          trust_score: trustScore,
          relevance_hint_score: relevanceHintScore,
          overridden_conflict_signals: quarantineConflictSignals,
          note: 'An active sender_policy deny is an explicit owner statement, so it terminates the ladder before extraction fallback, trust thresholds and the quarantine-conflict rescue. The message stays fully visible in the gate surfaces with this reason code.',
        },
      })
    }

    if (gateDecision === 'quarantine') {
      reasonCodes.push({
        code: 'quarantine_conflict',
        weight: 0,
        value: {
          low_trust_threshold: settings.trust_quarantine_threshold,
          trust_score: trustScore,
          conflict_signals: quarantineConflictSignals,
          note: 'Lane A only quarantines low-trust mail when conflicting keep-signals make outright drop unsafe.',
        },
      })
    }

    const priorityHint: EmailGateQualificationResult['priority_hint'] =
      gateDecision === 'keep_high'
        ? 'high'
        : gateDecision === 'keep_low' || gateDecision === 'drop'
          ? 'low'
          : 'normal'

    const trustStatus: EmailGateQualificationResult['trust_status'] =
      trustScore >= 70
        ? 'trusted'
        : trustScore >= 40
          ? 'caution'
          : trustScore >= 0
            ? 'untrusted'
            : 'unknown'

    const bodyNewOnly = parsedArtifacts.bodyNewOnly
    const bodyExcerpt = parsedArtifacts.bodyExcerpt

    return {
      lane_version: LANE_VERSION,
      config_version: CONFIG_VERSION,
      config_hash: configHash,
      extraction_status: extractionStatus,
      dedup_fingerprint: dedupFingerprint,
      dedup_status: dedupStatus,
      trust_score: trustScore,
      trust_status: trustStatus,
      relevance_hint_score: relevanceHintScore,
      salvage_candidate_flag: salvageCandidateFlag,
      gate_decision: gateDecision,
      priority_hint: priorityHint,
      rspamd_score: rspamdScore,
      rspamd_action: rspamdAction,
      auth_summary_json: authSummary,
      reason_codes_json: reasonCodes,
      trust_components_json: trustComponents,
      relevance_components_json: relevanceComponents,
      mailbox_context_json: {
        source_provider: message.source_provider,
        source_account_id: message.source_account_id,
        direction: message.direction,
        thread_id: message.thread_id,
        thread_context: threadContext,
        language_analysis: parsedArtifacts.languageAnalysis,
        signature_removed: parsedArtifacts.cleanup.signatureRemoved,
        quoted_text_removed: parsedArtifacts.cleanup.quotedTextRemoved,
        ...(authoritySender ? { authority_delivery_sender: true } : {}),
        bulk_band: bulkBand.band,
        bulk_signals: bulkBand.signals,
        bulk_vetoes: bulkBand.vetoes,
      },
      body_new_only: bodyNewOnly,
      body_excerpt: bodyExcerpt,
      language: parsedArtifacts.language,
      error_json: null,
    }
  }

  async persistQualification(input: {
    tenantId: string
    userId: string
    messageId: string
    settings?: EmailGateLaneASettings
    onStage?: (stage: string) => void | Promise<void>
  }) {
    const qualification = await this.qualifyMessage(input)
    const authSummaryJson = JSON.stringify(qualification.auth_summary_json ?? {})
    const reasonCodesJson = JSON.stringify(qualification.reason_codes_json ?? [])
    const trustComponentsJson = JSON.stringify(qualification.trust_components_json ?? {})
    const relevanceComponentsJson = JSON.stringify(qualification.relevance_components_json ?? {})
    const mailboxContextJson = JSON.stringify(qualification.mailbox_context_json ?? {})
    const errorJson =
      qualification.error_json == null ? null : JSON.stringify(qualification.error_json)
    const message = await emailMessageSync.readGateMessageSource(input)

    await input.onStage?.('persisting qualification')
    await this.db
      .insertInto('email_qualification')
      .values({
        tenant_id: input.tenantId,
        email_id: input.messageId,
        lane_version: qualification.lane_version,
        config_version: qualification.config_version,
        config_hash: qualification.config_hash,
        source_provider: message.source_provider,
        source_account_id: message.source_account_id,
        language: qualification.language,
        extraction_status: qualification.extraction_status,
        dedup_fingerprint: qualification.dedup_fingerprint,
        dedup_status: qualification.dedup_status,
        trust_score: qualification.trust_score,
        trust_status: qualification.trust_status,
        relevance_hint_score: qualification.relevance_hint_score,
        salvage_candidate_flag: qualification.salvage_candidate_flag,
        gate_decision: qualification.gate_decision,
        priority_hint: qualification.priority_hint,
        rspamd_score: qualification.rspamd_score,
        rspamd_action: qualification.rspamd_action,
        auth_summary_json: authSummaryJson as any,
        reason_codes_json: reasonCodesJson as any,
        trust_components_json: trustComponentsJson as any,
        relevance_components_json: relevanceComponentsJson as any,
        mailbox_context_json: mailboxContextJson as any,
        body_new_only: qualification.body_new_only,
        body_excerpt: qualification.body_excerpt,
        processed_at: new Date(),
        error_json: errorJson as any,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'email_id', 'lane_version', 'config_hash']).doUpdateSet({
          config_version: qualification.config_version,
          source_provider: message.source_provider,
          source_account_id: message.source_account_id,
          language: qualification.language,
          extraction_status: qualification.extraction_status,
          dedup_fingerprint: qualification.dedup_fingerprint,
          dedup_status: qualification.dedup_status,
          trust_score: qualification.trust_score,
          trust_status: qualification.trust_status,
          relevance_hint_score: qualification.relevance_hint_score,
          salvage_candidate_flag: qualification.salvage_candidate_flag,
          gate_decision: qualification.gate_decision,
          priority_hint: qualification.priority_hint,
          rspamd_score: qualification.rspamd_score,
          rspamd_action: qualification.rspamd_action,
          auth_summary_json: authSummaryJson as any,
          reason_codes_json: reasonCodesJson as any,
          trust_components_json: trustComponentsJson as any,
          relevance_components_json: relevanceComponentsJson as any,
          mailbox_context_json: mailboxContextJson as any,
          body_new_only: qualification.body_new_only,
          body_excerpt: qualification.body_excerpt,
          processed_at: new Date(),
          error_json: errorJson as any,
          updated_at: new Date(),
        })
      )
      .execute()

    return qualification
  }

  async replaySpamCheck(input: { tenantId: string; userId: string; messageId: string }) {
    const updated = await emailMessageSync.replayGateSpamCheck(input)

    if (!updated) {
      throw new Error('Email not found')
    }

    return updated
  }

  async listItems(input: {
    tenantId: string
    userId: string
    limit?: number
    scope?: EmailGateScopeSettings
  }): Promise<EmailGateLaneAListItem[]> {
    const settings = await this.getSettings({ tenantId: input.tenantId, userId: input.userId })
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const scopedMessages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope: {
        ...scope,
        max_emails: clamp(
          Number(input.limit ?? scope.max_emails ?? settings.preview_limit),
          10,
          1000
        ),
      },
    })

    const ids = scopedMessages.map((m) => m.id)
    const qualifications = await this.getLatestQualificationsForEmailIds(input.tenantId, ids)
    const currentConfigHash = this.getConfigHash(this.getEffectiveSettings(settings))
    const items = this.mapListItems(scopedMessages, qualifications)
    if (!scope.only_stale) return items
    return items.filter((item) => {
      const qualification = item.qualification as Record<string, unknown> | null
      return !qualification || qualification.config_hash !== currentConfigHash
    })
  }

  async getMetricDrilldown(input: {
    tenantId: string
    userId: string
    metricType: 'gate_decision' | 'extraction_status' | 'dedup_status' | 'language'
    metricValue: string
    days?: number
    limit?: number
    scope?: EmailGateScopeSettings
  }): Promise<EmailGateLaneAMetricDrilldown> {
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope: { ...scope, max_emails: clamp(Number(input.limit ?? scope.max_emails), 10, 1000) },
    })
    const qualifications = await this.getLatestQualificationsForEmailIds(
      input.tenantId,
      messages.map((row) => row.id)
    )
    const filteredQualifications = qualifications.filter(
      (row) => String((row as any)[input.metricType] ?? 'unknown') === input.metricValue
    )
    const emailIds = [...new Set(filteredQualifications.map((row: any) => row.email_id))]
    if (emailIds.length === 0) {
      return {
        metric_type: input.metricType,
        metric_value: input.metricValue,
        total: 0,
        items: [],
      }
    }

    const filteredMessages = messages.filter((row) => emailIds.includes(row.id))

    return {
      metric_type: input.metricType,
      metric_value: input.metricValue,
      total: emailIds.length,
      items: this.mapListItems(filteredMessages, qualifications),
    }
  }

  async getItemDetail(input: { tenantId: string; userId: string; messageId: string }) {
    const message = await emailMessageSync.readGateItemDetail(input)

    if (!message) {
      throw new Error('Email not found')
    }
    if (message.raw == null) await hydrateEmailMessageRaw(this.db, input.tenantId, message)

    const qualification = await this.db
      .selectFrom('email_qualification')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('email_id', '=', input.messageId)
      .orderBy('processed_at', 'desc')
      .executeTakeFirst()

    const pipelineRuns = await createPipelineRunStore(this.db).getByObject(
      'email_message',
      input.messageId
    )

    return {
      message,
      qualification,
      pipeline_runs: pipelineRuns,
      legacy_triage: {
        ai_processing_state: message.ai_processing_state,
        ai_summary: message.ai_summary,
        ai_action_items: message.ai_action_items,
        flags: message.flags,
      },
    }
  }

  async getMetrics(input: {
    tenantId: string
    userId: string
    days?: number
    scope?: EmailGateScopeSettings
  }) {
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope,
    })
    const rows = await this.getLatestQualificationsForEmailIds(
      input.tenantId,
      messages.map((row) => row.id)
    )

    const decisionCounts: Record<string, number> = {}
    const extractionCounts: Record<string, number> = {}
    const dedupCounts: Record<string, number> = {}
    const languageCounts: Record<string, number> = {}
    const trustCounts: Record<string, number> = {}
    let salvageCount = 0

    for (const row of rows) {
      decisionCounts[row.gate_decision] = (decisionCounts[row.gate_decision] || 0) + 1
      extractionCounts[row.extraction_status] = (extractionCounts[row.extraction_status] || 0) + 1
      dedupCounts[row.dedup_status] = (dedupCounts[row.dedup_status] || 0) + 1
      languageCounts[row.language || 'unknown'] =
        (languageCounts[row.language || 'unknown'] || 0) + 1
      trustCounts[row.trust_status] = (trustCounts[row.trust_status] || 0) + 1
      if (row.salvage_candidate_flag) salvageCount += 1
    }

    const matrixCounts = new Map<string, number>()
    for (const row of rows as any[]) {
      const trustBucket =
        row.trust_score >= 70 ? 'trusted' : row.trust_score >= 40 ? 'caution' : 'untrusted'
      const relevanceBucket =
        row.relevance_hint_score >= 75 ? 'high' : row.relevance_hint_score >= 45 ? 'normal' : 'low'
      const key = `${trustBucket}::${relevanceBucket}`
      matrixCounts.set(key, (matrixCounts.get(key) || 0) + 1)
    }
    const matrix = [...matrixCounts.entries()].map(([key, count]) => {
      const [trust_bucket, relevance_bucket] = key.split('::')
      return { trust_bucket, relevance_bucket, count }
    })

    return {
      days: input.days ?? 30,
      total: rows.length,
      gate_decision: decisionCounts,
      extraction_status: extractionCounts,
      dedup_status: dedupCounts,
      language: languageCounts,
      trust_status: trustCounts,
      salvage_count: salvageCount,
      semantic_status: null,
      best_hat_score: null,
      cluster_status: null,
      bootstrap_readiness: rows.length > 0 ? 'lane_a_active' : 'empty',
      trust_relevance_matrix: matrix,
    }
  }

  async getRuntime(input: { tenantId: string; userId: string }) {
    const queueMetrics = await createHeartbeatQueueMetricsService().getQueueDepthMetrics()
    const gateQueueName = getRuntimeHeartbeatQueueName('gate', getCapturedRuntimeEnvironment())
    const latestRuns = await this.db
      .selectFrom(pipelineRunAllTable())
      .select([
        'id',
        'lane',
        'status',
        'object_id',
        'last_started_at',
        'last_finished_at',
        'last_error_code',
        'last_error_message',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('lane', '=', 'email.gate')
      .orderBy('updated_at', 'desc')
      .limit(20)
      .execute()

    const gateQueue = queueMetrics.find((item) => item.queue === gateQueueName) || null
    const [pending, processing, errored, done] = await Promise.all([
      emailMessageSync.countGatePending(input),
      emailMessageSync.countGateProcessing(input),
      emailMessageSync.countGateError(input),
      emailMessageSync.countGateDone(input),
    ])

    return {
      enabled: true,
      env_heartbeat_enabled: env.HEARTBEAT_ENABLED,
      queue_name: gateQueueName,
      queue: gateQueue,
      counts: {
        pending: Number(pending?.count || 0),
        processing: Number(processing?.count || 0),
        error: Number(errored?.count || 0),
        done: Number(done?.count || 0),
      },
      recent_pipeline_runs: latestRuns,
    }
  }
}

export const emailGateLaneAService = new EmailGateLaneAService()
