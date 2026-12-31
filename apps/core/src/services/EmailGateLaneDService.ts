import * as emailMessageSync from '../db/repositories/emailMessage'
import { hydrateEmailMessageRaw } from './EmailMessageRawService'
import { createHash } from 'crypto'
import { sql, type Kysely, type Selectable } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { env } from '../config/env'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { HeartbeatHealthStore } from '../heartbeat/healthStore'
import { getRuntimeHeartbeatQueueName } from '../queues/runtimeQueueNames'
import { ValidationError } from '../utils/errors'
import {
  emailGateScopeService,
  type EmailGateScopeSettings,
  type EmailGateScopeWindow,
} from './EmailGateScopeService'
import { createHeartbeatQueueMetricsService } from './HeartbeatQueueMetricsService'
import { mutateEmailGateSettings } from './EmailGateSettingsMutationService'
import { coerceBoolean, coerceNumber } from './emailGateSettingsCoercion'
import type { EmailGateQualificationResult } from './EmailGateLaneAService'
import type { EmailGateLaneBResult } from './EmailGateLaneBService'
import { emailHost, isConsumerMailDomain, registrableDomain } from './senderDomainClassification'
import { pipelineRunAllTable } from '../heartbeat/pipelineRunReadSource'

const USER_SETTINGS_KEY = 'email_gate_lane_d'
const LANE_VERSION = 'lane_d.v1'
// v3 adds incoming and company-domain correspondence, exact recipients and a configurable
// weighting cap. The config hash marks old results stale for the existing re-rating path.
const CONFIG_VERSION = 'email_gate_lane_d.v3'

type DecisionStatus = 'complete' | 'skipped' | 'unavailable'
type ScoreBand = 'low' | 'normal' | 'high'
type TakeoverStatus = 'none' | 'suggested' | 'deferred' | 'unavailable'
type EmailMessageRow = Selectable<Database['email_message']>

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  )
}

export interface EmailGateLaneDSettings {
  enabled: boolean
  preview_limit: number
  lane_a_relevance_weight: number
  lane_a_trust_weight: number
  lane_b_semantic_weight: number
  relationship_weight: number
  sent_volume_weight: number
  thread_reciprocity_weight: number
  exclusion_penalty_weight: number
  lane_a_drop_blocks: boolean
  lane_a_quarantine_blocks: boolean
  sent_reference_window: EmailGateScopeWindow
  relationship_count_cap: number
  sent_reference_max_emails: number
  sent_reference_mailbox_mode: 'scope' | 'all' | 'selected'
  sent_reference_mailbox_id: string | null
  ai_takeover_enabled: boolean
  ai_takeover_min_confidence: number
}

export interface EmailGateLaneDResult {
  lane_version: string
  config_version: string
  config_hash: string
  decision_status: DecisionStatus
  final_hat_id: string | null
  final_hat_score: number | null
  top_hat_candidates_json: Array<Record<string, unknown>>
  urgency_score: number | null
  urgency_band: ScoreBand | null
  importance_score: number | null
  importance_band: ScoreBand | null
  recommended_agent_id: string | null
  takeover_status: TakeoverStatus
  takeover_confidence: number | null
  takeover_reasons_json: Array<Record<string, unknown>>
  relationship_signals_json: Record<string, unknown>
  decision_trace_json: Record<string, unknown>
  metadata_json: Record<string, unknown>
  error_json: Record<string, unknown> | null
  processed_at: string
}

export interface EmailGateLaneDItem {
  id: string
  subject: string
  received_at: Date | null
  from_addr: unknown
  source_provider: string | null
  spam_state: string
  lane_a_decision: string | null
  lane_b_route_decision: string | null
  lane_d: Record<string, unknown> | null
}

type LaneDMetricType =
  | 'decision_status'
  | 'urgency_band'
  | 'importance_band'
  | 'takeover_status'
  | 'final_hat'

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * The bucket key one Lane D row falls into for a single metric dimension.
 *
 * `getMetrics` and `getMetricDrilldown` must both derive their keys here and nowhere else.
 * `getMetrics` produces the number the operator (and the user-facing rating surface) clicks on,
 * and the drilldown produces what comes back, so the moment the two derivations differ a bucket
 * reporting N items answers with a different count — or with zero.
 *
 * A message with **no Lane D row at all** is `'missing'` in every dimension. `getMetrics`
 * aggregates only rows that exist in `email_lane_d_result` and therefore never emits `'missing'`,
 * which is exactly why unrated mail must not be allowed to land in the `'unknown'` / `'none'`
 * buckets that `getMetrics` does emit: it would make the drilldown longer than the number clicked.
 */
function deriveLaneDMetricBucket(
  laneD: Record<string, unknown> | null | undefined,
  metricType: LaneDMetricType
): string {
  if (!laneD) return 'missing'
  if (metricType === 'decision_status') return String(laneD.decision_status || 'unknown')
  if (metricType === 'urgency_band') return String(laneD.urgency_band || 'unknown')
  if (metricType === 'importance_band') return String(laneD.importance_band || 'unknown')
  if (metricType === 'takeover_status') return String(laneD.takeover_status || 'unknown')
  const metadata = (laneD.metadata_json || {}) as Record<string, unknown>
  return (
    normalizeText(metadata.final_hat_name) ||
    normalizeText(metadata.final_hat_id) ||
    normalizeText(String(laneD.final_hat_id || '')) ||
    'none'
  )
}

function getSenderEmail(message: EmailMessageRow): string | null {
  return (
    (
      normalizeText(message.from_email_norm) ||
      normalizeText((message.from_addr as Record<string, unknown> | null)?.email) ||
      normalizeText((message.from_addr as Record<string, unknown> | null)?.address)
    )?.toLowerCase() || null
  )
}

function toBand(value: number | null): ScoreBand | null {
  if (value == null) return null
  if (value >= 70) return 'high'
  if (value >= 45) return 'normal'
  return 'low'
}

/** Same scale boundaries as weighting, preserving the score whenever it already fits. */
export function emailClassificationScore(band: ScoreBand, original: number | null): number {
  const score = original ?? 45
  return band === 'high'
    ? Math.max(score, 70)
    : band === 'low'
      ? Math.min(score, 44)
      : Math.max(45, Math.min(score, 69.99))
}

export async function getActiveEmailClassificationRules(
  db: Kysely<Database>,
  tenantId: string,
  userId: string
) {
  return db
    .selectFrom('email_classification_rule')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute()
}

export function matchEmailClassificationRule<
  T extends {
    scope: string
    match_value: string
    field: string
  },
>(rules: T[], sender: string | null, field: 'importance' | 'urgency'): T | undefined {
  if (!sender) return undefined
  const normalized = sender.trim().toLowerCase()
  const domain = normalized.slice(normalized.lastIndexOf('@') + 1)
  return (
    rules.find(
      (rule) => rule.field === field && rule.scope === 'sender' && rule.match_value === normalized
    ) ??
    rules.find(
      (rule) => rule.field === field && rule.scope === 'domain' && rule.match_value === domain
    )
  )
}

function isKeepDecision(value: unknown): boolean {
  return ['keep_low', 'keep_normal', 'keep_high'].includes(String(value || ''))
}

export class EmailGateLaneDService {
  private readonly db: Kysely<Database>

  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db
  }

  getDefaultSettings(): EmailGateLaneDSettings {
    return {
      enabled: true,
      preview_limit: 100,
      lane_a_relevance_weight: 0.35,
      lane_a_trust_weight: 0.12,
      lane_b_semantic_weight: 0.43,
      relationship_weight: 0.25,
      sent_volume_weight: 0.08,
      thread_reciprocity_weight: 0.12,
      exclusion_penalty_weight: 0.2,
      lane_a_drop_blocks: true,
      lane_a_quarantine_blocks: true,
      sent_reference_window: '90d',
      relationship_count_cap: 3,
      sent_reference_max_emails: 500,
      sent_reference_mailbox_mode: 'scope',
      sent_reference_mailbox_id: null,
      ai_takeover_enabled: true,
      ai_takeover_min_confidence: 0.68,
    }
  }

  normalizeSettings(value: unknown): EmailGateLaneDSettings {
    const defaults = this.getDefaultSettings()
    const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    const sentWindow = String(source.sent_reference_window ?? defaults.sent_reference_window)
    const sentMailboxMode = String(
      source.sent_reference_mailbox_mode ?? defaults.sent_reference_mailbox_mode
    )
    const sentReferenceMax = Number(
      source.sent_reference_max_emails ?? defaults.sent_reference_max_emails
    )
    return {
      enabled: coerceBoolean(source.enabled, defaults.enabled),
      preview_limit: Math.round(
        coerceNumber(source.preview_limit, defaults.preview_limit, 10, 500)
      ),
      lane_a_relevance_weight: coerceNumber(
        source.lane_a_relevance_weight,
        defaults.lane_a_relevance_weight,
        0,
        2
      ),
      lane_a_trust_weight: coerceNumber(
        source.lane_a_trust_weight,
        defaults.lane_a_trust_weight,
        0,
        2
      ),
      lane_b_semantic_weight: coerceNumber(
        source.lane_b_semantic_weight,
        defaults.lane_b_semantic_weight,
        0,
        2
      ),
      relationship_weight: coerceNumber(
        source.relationship_weight,
        defaults.relationship_weight,
        0,
        2
      ),
      sent_volume_weight: coerceNumber(
        source.sent_volume_weight,
        defaults.sent_volume_weight,
        0,
        1
      ),
      thread_reciprocity_weight: coerceNumber(
        source.thread_reciprocity_weight,
        defaults.thread_reciprocity_weight,
        0,
        1
      ),
      exclusion_penalty_weight: coerceNumber(
        source.exclusion_penalty_weight,
        defaults.exclusion_penalty_weight,
        0,
        1
      ),
      lane_a_drop_blocks: coerceBoolean(source.lane_a_drop_blocks, defaults.lane_a_drop_blocks),
      lane_a_quarantine_blocks: coerceBoolean(
        source.lane_a_quarantine_blocks,
        defaults.lane_a_quarantine_blocks
      ),
      sent_reference_window: ['7d', '30d', '90d', '180d', '365d', 'all'].includes(sentWindow)
        ? (sentWindow as EmailGateScopeWindow)
        : defaults.sent_reference_window,
      relationship_count_cap: Math.round(
        coerceNumber(source.relationship_count_cap, defaults.relationship_count_cap, 1, 100)
      ),
      sent_reference_max_emails: [100, 250, 500, 1000].includes(sentReferenceMax)
        ? sentReferenceMax
        : defaults.sent_reference_max_emails,
      sent_reference_mailbox_mode: ['scope', 'all', 'selected'].includes(sentMailboxMode)
        ? (sentMailboxMode as EmailGateLaneDSettings['sent_reference_mailbox_mode'])
        : defaults.sent_reference_mailbox_mode,
      sent_reference_mailbox_id: normalizeText(source.sent_reference_mailbox_id) || null,
      ai_takeover_enabled: coerceBoolean(source.ai_takeover_enabled, defaults.ai_takeover_enabled),
      ai_takeover_min_confidence: coerceNumber(
        source.ai_takeover_min_confidence,
        defaults.ai_takeover_min_confidence,
        0,
        1
      ),
    }
  }

  getEffectiveSettings(settings: EmailGateLaneDSettings): EmailGateLaneDSettings {
    return this.normalizeSettings(settings)
  }

  getConfigVersion() {
    return CONFIG_VERSION
  }

  getConfigHash(settings: EmailGateLaneDSettings) {
    return createHash('sha256')
      .update(
        JSON.stringify({ lane_version: LANE_VERSION, config_version: CONFIG_VERSION, settings })
      )
      .digest('hex')
  }

  async getSettings(input: { tenantId: string; userId: string }): Promise<EmailGateLaneDSettings> {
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
    settings: Partial<EmailGateLaneDSettings>
  }): Promise<EmailGateLaneDSettings> {
    return this.updateSettings(input)
  }

  async updateSettings(input: {
    tenantId: string
    userId: string
    settings: Partial<EmailGateLaneDSettings>
    expectedRevision?: string
  }): Promise<EmailGateLaneDSettings> {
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
      validateSettings: (settings) => this.assertValidSettings(settings),
    })
  }

  private assertValidSettings(settings: EmailGateLaneDSettings): void {
    if (
      settings.sent_reference_mailbox_mode === 'selected' &&
      !isUuid(settings.sent_reference_mailbox_id)
    ) {
      throw new ValidationError(
        'A selected sent-reference mailbox requires a valid mailbox UUID.',
        'sent_reference_mailbox_id'
      )
    }
  }

  async listActiveAgents(input: { tenantId: string }) {
    return this.db
      .selectFrom('agent')
      .select(['id', 'name', 'display_name', 'agent_key', 'status', 'hat_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'active')
      .orderBy('display_name')
      .orderBy('name')
      .execute()
  }

  private async getLatestQualificationsForEmailIds(tenantId: string, emailIds: string[]) {
    if (emailIds.length === 0) return []
    const rows = await this.db
      .selectFrom('email_qualification')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', 'in', emailIds)
      .orderBy('processed_at', 'desc')
      .execute()
    const seen = new Set<string>()
    const latest: any[] = []
    for (const row of rows) {
      if (seen.has(row.email_id)) continue
      seen.add(row.email_id)
      latest.push(row)
    }
    return latest
  }

  private async getLatestSemanticsForEmailIds(tenantId: string, emailIds: string[]) {
    if (emailIds.length === 0) return []
    const rows = await this.db
      .selectFrom('email_semantic')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', 'in', emailIds)
      .orderBy('processed_at', 'desc')
      .execute()
    const seen = new Set<string>()
    const latest: any[] = []
    for (const row of rows) {
      if (seen.has(row.email_id)) continue
      seen.add(row.email_id)
      latest.push(row)
    }
    return latest
  }

  private async getLatestLaneDForEmailIds(tenantId: string, emailIds: string[]) {
    if (emailIds.length === 0) return []
    const rows = await this.db
      .selectFrom('email_lane_d_result')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', 'in', emailIds)
      .orderBy('processed_at', 'desc')
      .execute()
    const seen = new Set<string>()
    const latest: any[] = []
    for (const row of rows) {
      if (seen.has(row.email_id)) continue
      seen.add(row.email_id)
      latest.push(row)
    }
    return latest
  }

  private async getLatestLaneDForEmailId(tenantId: string, emailId: string) {
    return this.db
      .selectFrom('email_lane_d_result')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', '=', emailId)
      .orderBy('processed_at', 'desc')
      .limit(1)
      .executeTakeFirst()
  }

  private buildSentScope(
    baseScope: EmailGateScopeSettings,
    settings: EmailGateLaneDSettings
  ): EmailGateScopeSettings {
    this.assertValidSettings(settings)
    const mailboxId =
      settings.sent_reference_mailbox_mode === 'selected'
        ? settings.sent_reference_mailbox_id!
        : settings.sent_reference_mailbox_mode === 'all'
          ? 'all'
          : baseScope.mailbox_id

    return {
      ...baseScope,
      window: settings.sent_reference_window,
      max_emails: settings.sent_reference_max_emails,
      mailbox_id: mailboxId,
      direction: 'outbound',
      spam_state: 'all',
      only_stale: false,
    }
  }

  private async getRelationshipSignals(input: {
    tenantId: string
    userId: string
    message: EmailMessageRow
    laneA: any
    scope: EmailGateScopeSettings
    settings: EmailGateLaneDSettings
  }) {
    const senderEmail = getSenderEmail(input.message)
    const sentScope = this.buildSentScope(input.scope, input.settings)
    const senderKnown = senderEmail
      ? Boolean(
          await this.db
            .selectFrom('contact_point')
            .select('id')
            .where('tenant_id', '=', input.tenantId)
            .where('type', '=', 'email')
            .where('value_norm', '=', senderEmail)
            .executeTakeFirst()
        )
      : false

    const senderHost = emailHost(senderEmail)
    const senderDomain = senderHost && !isConsumerMailDomain(senderHost)
      ? registrableDomain(senderHost)
      : null
    let priorInboundCount = 0
    let priorOutboundCount = 0
    let domainInboundCount = 0
    let domainOutboundCount = 0
    let reciprocalThreadCount = 0
    let currentThreadHasPriorOutbound = false
    let lastOutboundAt: string | null = null

    if (senderEmail) {
      const totals = await emailMessageSync.readClassificationRelationshipTotals(input, sentScope, emailGateScopeService.getScopeSince(sentScope), senderEmail, senderDomain)

      priorInboundCount = Number(totals?.inbound_count || 0)
      priorOutboundCount = Number(totals?.outbound_count || 0)
      domainInboundCount = Number(totals?.domain_inbound_count || 0)
      domainOutboundCount = Number(totals?.domain_outbound_count || 0)
      reciprocalThreadCount = Number(totals?.thread_count || 0)
      currentThreadHasPriorOutbound = Boolean(totals?.current_thread_outbound)
      const lastTimestamp = totals?.last_outbound_at
      lastOutboundAt = lastTimestamp ? new Date(lastTimestamp).toISOString() : null
    }

    const cap = input.settings.relationship_count_cap
    const addressReplyRatio = clamp(priorOutboundCount / Math.max(1, priorInboundCount), 0, 1)
    const domainReplyRatio = clamp(domainOutboundCount / Math.max(1, domainInboundCount), 0, 1)
    const addressScore = clamp(
      ((senderKnown ? 0.32 : 0) +
        Math.min(priorOutboundCount, cap) * 0.12 +
        Math.min(priorInboundCount, cap) * 0.12 +
        Math.min(reciprocalThreadCount, cap) * 0.1 +
        (currentThreadHasPriorOutbound ? 0.18 : 0)) * addressReplyRatio,
      0,
      1
    )
    const domainScore = senderDomain
      ? (Math.min(domainOutboundCount, cap) / cap) * domainReplyRatio
      : 0
    const relationshipScore = Math.max(addressScore, domainScore)

    return {
      sender_email: senderEmail,
      sender_domain: senderDomain,
      sender_known: senderKnown,
      prior_inbound_count: priorInboundCount,
      prior_outbound_count: priorOutboundCount,
      domain_inbound_count: domainInboundCount,
      domain_outbound_count: domainOutboundCount,
      address_reply_ratio: Number(addressReplyRatio.toFixed(6)),
      domain_reply_ratio: Number(domainReplyRatio.toFixed(6)),
      domain_relationship_score: Number(domainScore.toFixed(6)),
      relationship_count_cap: cap,
      reciprocal_thread_count: reciprocalThreadCount,
      current_thread_has_prior_outbound: currentThreadHasPriorOutbound,
      last_outbound_at: lastOutboundAt,
      sampled_sent_count: priorOutboundCount,
      relationship_score: Number(relationshipScore.toFixed(4)),
      sent_reference_scope: {
        window: sentScope.window,
        mailbox_id: sentScope.mailbox_id,
        provider: sentScope.provider,
        counts_complete: true,
        excludes_current_message: true,
      },
      lane_a_thread_context: Boolean((input.laneA?.relevance_components_json as any)?.thread_bonus),
    }
  }

  private async buildDecision(input: {
    tenantId: string
    userId: string
    message: EmailMessageRow
    laneA: any | null
    laneB: any | null
    scope: EmailGateScopeSettings
    settings: EmailGateLaneDSettings
  }): Promise<EmailGateLaneDResult> {
    const effective = this.getEffectiveSettings(input.settings)
    const configHash = this.getConfigHash(effective)
    const now = new Date().toISOString()

    if (!input.laneA) {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        decision_status: 'unavailable',
        final_hat_id: null,
        final_hat_score: null,
        top_hat_candidates_json: [],
        urgency_score: null,
        urgency_band: null,
        importance_score: null,
        importance_band: null,
        recommended_agent_id: null,
        takeover_status: 'unavailable',
        takeover_confidence: null,
        takeover_reasons_json: [],
        relationship_signals_json: {},
        decision_trace_json: { skip_reason: 'missing_lane_a' },
        metadata_json: {},
        error_json: { message: 'Lane A result missing' },
        processed_at: now,
      }
    }

    const laneADecision = String(input.laneA.gate_decision || '')
    if (effective.lane_a_drop_blocks && laneADecision === 'drop') {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        decision_status: 'skipped',
        final_hat_id: null,
        final_hat_score: null,
        top_hat_candidates_json: [],
        urgency_score: null,
        urgency_band: null,
        importance_score: null,
        importance_band: null,
        recommended_agent_id: null,
        takeover_status: 'none',
        takeover_confidence: null,
        takeover_reasons_json: [{ code: 'lane_a_drop_blocks', value: true }],
        relationship_signals_json: {},
        decision_trace_json: { skip_reason: 'lane_a_drop' },
        metadata_json: {},
        error_json: null,
        processed_at: now,
      }
    }
    if (effective.lane_a_quarantine_blocks && laneADecision === 'quarantine') {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        decision_status: 'skipped',
        final_hat_id: null,
        final_hat_score: null,
        top_hat_candidates_json: [],
        urgency_score: null,
        urgency_band: null,
        importance_score: null,
        importance_band: null,
        recommended_agent_id: null,
        takeover_status: 'deferred',
        takeover_confidence: null,
        takeover_reasons_json: [{ code: 'lane_a_quarantine_blocks', value: true }],
        relationship_signals_json: {},
        decision_trace_json: { skip_reason: 'lane_a_quarantine' },
        metadata_json: {},
        error_json: null,
        processed_at: now,
      }
    }
    if (!isKeepDecision(laneADecision)) {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        decision_status: 'skipped',
        final_hat_id: null,
        final_hat_score: null,
        top_hat_candidates_json: [],
        urgency_score: null,
        urgency_band: null,
        importance_score: null,
        importance_band: null,
        recommended_agent_id: null,
        takeover_status: 'none',
        takeover_confidence: null,
        takeover_reasons_json: [{ code: 'lane_a_not_keep_state', value: laneADecision }],
        relationship_signals_json: {},
        decision_trace_json: { skip_reason: 'lane_a_not_keep_state' },
        metadata_json: {},
        error_json: null,
        processed_at: now,
      }
    }
    if (!input.laneB || String(input.laneB.semantic_status || '') !== 'complete') {
      return {
        lane_version: LANE_VERSION,
        config_version: CONFIG_VERSION,
        config_hash: configHash,
        decision_status: 'skipped',
        final_hat_id: null,
        final_hat_score: null,
        top_hat_candidates_json: [],
        urgency_score: null,
        urgency_band: null,
        importance_score: null,
        importance_band: null,
        recommended_agent_id: null,
        takeover_status: 'deferred',
        takeover_confidence: null,
        takeover_reasons_json: [
          { code: 'missing_lane_b_complete', value: input.laneB?.semantic_status || null },
        ],
        relationship_signals_json: {},
        decision_trace_json: { skip_reason: 'missing_lane_b_complete' },
        metadata_json: {},
        error_json: null,
        processed_at: now,
      }
    }

    const relationshipSignals = await this.getRelationshipSignals({
      tenantId: input.tenantId,
      userId: input.userId,
      message: input.message,
      laneA: input.laneA,
      scope: input.scope,
      settings: effective,
    })

    const hatNames = new Map(
      (
        await this.db
          .selectFrom('hats')
          .select(['id', 'name'])
          .where('tenant_id', '=', input.tenantId)
          .execute()
      ).map((row) => [row.id, row.name])
    )
    const agentRows = await this.listActiveAgents({ tenantId: input.tenantId })

    const rawHatScores = Array.isArray(input.laneB.hat_scores_json)
      ? input.laneB.hat_scores_json
      : []
    const topHatCandidates = rawHatScores
      .map((item: any) => {
        const baseScore = clamp(Number(item?.score ?? 0), 0, 1)
        const laneABoost = clamp(Number(input.laneA.relevance_hint_score ?? 0) / 100, 0, 1)
        const relationshipBoost = clamp(Number(relationshipSignals.relationship_score || 0), 0, 1)
        const finalScore = clamp(
          baseScore * effective.lane_b_semantic_weight +
            laneABoost * 0.1 +
            relationshipBoost * 0.08,
          0,
          1.5
        )
        return {
          hat_id: item?.hat_id || null,
          hat_name: hatNames.get(String(item?.hat_id || '')) || item?.hat_name || 'Unknown hat',
          semantic_score: Number(baseScore.toFixed(4)),
          final_score: Number(finalScore.toFixed(4)),
        }
      })
      .filter((item: any) => item.hat_id)
      .sort((a: any, b: any) => b.final_score - a.final_score)
      .slice(0, 4)

    const primaryHat = topHatCandidates[0] || null
    const laneARelevance = clamp(Number(input.laneA.relevance_hint_score ?? 0) / 100, 0, 1)
    const laneATrust = clamp(Number(input.laneA.trust_score ?? 0) / 100, 0, 1)
    const laneBSemantic = clamp(Number(input.laneB.semantic_relevance_score ?? 0), 0, 1)
    const exclusionPenalty =
      String(input.laneB.route_decision || '') === 'suppress'
        ? effective.exclusion_penalty_weight
        : String(input.laneB.route_decision || '') === 'hold'
          ? effective.exclusion_penalty_weight * 0.5
          : 0

    const replyBonus = Array.isArray(input.laneA.reason_codes_json)
      ? input.laneA.reason_codes_json.some((item: any) => item?.code === 'reply_thread')
      : false
    const invitationBonus = Array.isArray(input.laneA.reason_codes_json)
      ? input.laneA.reason_codes_json.some((item: any) => item?.code === 'invitation_context')
      : false
    const transactionalBonus = Array.isArray(input.laneA.reason_codes_json)
      ? input.laneA.reason_codes_json.some((item: any) => item?.code === 'transactional_context')
      : false

    // The raw urgency mass is normalized by its achievable maximum so a message carrying
    // every urgency signal scores 100 regardless of the configured weights; without this,
    // the default weights cap the scale at 80.4 and the 'high' band never fires.
    const urgencyAchievableMax =
      effective.lane_a_relevance_weight * 0.5 +
      effective.lane_b_semantic_weight * 0.3 +
      effective.thread_reciprocity_weight +
      0.14 +
      0.16 +
      0.08
    const urgencyRawMass =
      laneARelevance * effective.lane_a_relevance_weight * 0.5 +
      laneBSemantic * effective.lane_b_semantic_weight * 0.3 +
      Number(
        relationshipSignals.current_thread_has_prior_outbound
          ? effective.thread_reciprocity_weight
          : 0
      ) +
      Number(replyBonus ? 0.14 : 0) +
      Number(transactionalBonus ? 0.16 : 0) +
      Number(invitationBonus ? 0.08 : 0) -
      exclusionPenalty * 0.3
    const urgencyScoreValue = clamp(
      urgencyAchievableMax > 0 ? (urgencyRawMass / urgencyAchievableMax) * 100 : 0,
      0,
      100
    )

    const importanceScoreValue = clamp(
      (laneARelevance * effective.lane_a_relevance_weight +
        laneATrust * effective.lane_a_trust_weight +
        laneBSemantic * effective.lane_b_semantic_weight +
        Number(relationshipSignals.relationship_score || 0) * effective.relationship_weight +
        // Both directions contribute within the cap: established reciprocal correspondence
        // can be important even when a short message has little semantic content.
        (Math.min(Number(relationshipSignals.prior_outbound_count || 0), effective.relationship_count_cap) +
          Math.min(Number(relationshipSignals.prior_inbound_count || 0), effective.relationship_count_cap)) *
          Number(relationshipSignals.address_reply_ratio || 0) * effective.sent_volume_weight -
        exclusionPenalty) *
        100,
      0,
      100
    )

    const urgencyBand = toBand(urgencyScoreValue)
    const importanceBand = toBand(importanceScoreValue)

    let recommendedAgentId: string | null = null
    let takeoverStatus: TakeoverStatus = 'none'
    let takeoverConfidence: number | null = null
    const takeoverReasons: Array<Record<string, unknown>> = []

    if (effective.ai_takeover_enabled) {
      const bestAgent = primaryHat
        ? agentRows.find((agent) => agent.hat_id === primaryHat.hat_id) || agentRows[0] || null
        : null
      const routeDecision = String(input.laneB.route_decision || '')
      const confidence = clamp(
        (importanceScoreValue / 100) * 0.55 +
          (urgencyScoreValue / 100) * 0.2 +
          clamp(Number(primaryHat?.final_score || 0), 0, 1) * 0.25,
        0,
        1
      )
      takeoverConfidence = Number(confidence.toFixed(4))
      if (!bestAgent) {
        takeoverStatus = 'unavailable'
        takeoverReasons.push({ code: 'no_active_agents', value: true })
      } else {
        recommendedAgentId = bestAgent.id
        takeoverReasons.push({
          code: 'matched_agent',
          value: bestAgent.display_name || bestAgent.name,
        })
        if (confidence >= effective.ai_takeover_min_confidence && routeDecision !== 'suppress') {
          takeoverStatus = 'suggested'
        } else {
          takeoverStatus = 'deferred'
        }
      }
    }

    return {
      lane_version: LANE_VERSION,
      config_version: CONFIG_VERSION,
      config_hash: configHash,
      decision_status: 'complete',
      final_hat_id: primaryHat?.hat_id || null,
      final_hat_score: primaryHat ? Number(clamp(primaryHat.final_score, 0, 1).toFixed(4)) : null,
      top_hat_candidates_json: topHatCandidates,
      urgency_score: Number(urgencyScoreValue.toFixed(2)),
      urgency_band: urgencyBand,
      importance_score: Number(importanceScoreValue.toFixed(2)),
      importance_band: importanceBand,
      recommended_agent_id: recommendedAgentId,
      takeover_status: takeoverStatus,
      takeover_confidence: takeoverConfidence,
      takeover_reasons_json: takeoverReasons,
      relationship_signals_json: relationshipSignals,
      decision_trace_json: {
        lane_a: {
          gate_decision: input.laneA.gate_decision,
          trust_score: input.laneA.trust_score,
          relevance_hint_score: input.laneA.relevance_hint_score,
        },
        lane_b: {
          route_decision: input.laneB.route_decision,
          semantic_relevance_score: input.laneB.semantic_relevance_score,
          best_hat_id: input.laneB.best_hat_id,
          best_hat_score: input.laneB.best_hat_score,
        },
        relationship: relationshipSignals,
        scoring: {
          exclusion_penalty: exclusionPenalty,
          urgency_score: Number(urgencyScoreValue.toFixed(2)),
          urgency_raw_mass: Number(urgencyRawMass.toFixed(4)),
          urgency_achievable_max: Number(urgencyAchievableMax.toFixed(4)),
          importance_score: Number(importanceScoreValue.toFixed(2)),
        },
      },
      metadata_json: {
        lane_b_route_decision: input.laneB.route_decision || null,
        lane_a_decision: input.laneA.gate_decision || null,
        top_hat_count: topHatCandidates.length,
        final_hat_name: primaryHat?.hat_name || null,
        final_hat_id: primaryHat?.hat_id || null,
      },
      error_json: null,
      processed_at: now,
    }
  }

  async previewDecision(input: {
    tenantId: string
    userId: string
    messageId: string
    settings?: EmailGateLaneDSettings
    scope?: EmailGateScopeSettings
    /** Non-persisted upstream results used by the Expert what-if pipeline. */
    laneAOverride?: EmailGateQualificationResult
    laneBOverride?: EmailGateLaneBResult
  }) {
    const settings = input.settings || (await this.getSettings(input))
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))

    const message = await emailMessageSync.readClassificationMessage(input)

    if (!message) {
      throw new Error('Email not found')
    }

    const [laneA, laneB] = await Promise.all([
      input.laneAOverride
        ? Promise.resolve(input.laneAOverride)
        : this.db
            .selectFrom('email_qualification')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('email_id', '=', input.messageId)
            .orderBy('processed_at', 'desc')
            .executeTakeFirst(),
      input.laneBOverride
        ? Promise.resolve(input.laneBOverride)
        : this.db
            .selectFrom('email_semantic')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('email_id', '=', input.messageId)
            .orderBy('processed_at', 'desc')
            .executeTakeFirst(),
    ])

    return this.buildDecision({
      tenantId: input.tenantId,
      userId: input.userId,
      message,
      laneA,
      laneB,
      scope,
      settings,
    })
  }

  async persistDecision(input: {
    tenantId: string
    userId: string
    messageId: string
    settings?: EmailGateLaneDSettings
  }) {
    const result = await this.previewDecision(input)
    // Keep original weighting scores/bands: revoking a rule must reveal those values immediately.
    // Only fresh complete classifications record rule origin; no history rescreen/config change.
    if (result.decision_status === 'complete') {
      const message = await emailMessageSync.readClassificationSender(input)
      const sender =
        (
          normalizeText(message.from_email_norm) ??
          normalizeText((message.from_addr as Record<string, unknown> | null)?.email) ??
          normalizeText((message.from_addr as Record<string, unknown> | null)?.address)
        )?.toLowerCase() ?? null
      const rules = await getActiveEmailClassificationRules(this.db, input.tenantId, input.userId)
      const appliedRules = (['importance', 'urgency'] as const).flatMap((field) => {
        const rule = matchEmailClassificationRule(rules, sender, field)
        return rule ? [{ field, value: rule.value, rule_id: rule.id, source: 'user_rule' }] : []
      })
      result.decision_trace_json.classification_rules = appliedRules
      result.metadata_json.classification_rules = appliedRules
    }
    await this.db
      .insertInto('email_lane_d_result')
      .values({
        tenant_id: input.tenantId,
        email_id: input.messageId,
        lane_version: result.lane_version,
        config_version: result.config_version,
        config_hash: result.config_hash,
        decision_status: result.decision_status as any,
        final_hat_id: result.final_hat_id,
        final_hat_score: result.final_hat_score,
        top_hat_candidates_json: JSON.stringify(result.top_hat_candidates_json) as any,
        urgency_score: result.urgency_score,
        urgency_band: result.urgency_band as any,
        importance_score: result.importance_score,
        importance_band: result.importance_band as any,
        recommended_agent_id: result.recommended_agent_id,
        takeover_status: result.takeover_status as any,
        takeover_confidence: result.takeover_confidence,
        takeover_reasons_json: JSON.stringify(result.takeover_reasons_json) as any,
        relationship_signals_json: JSON.stringify(result.relationship_signals_json) as any,
        decision_trace_json: JSON.stringify(result.decision_trace_json) as any,
        metadata_json: JSON.stringify(result.metadata_json) as any,
        error_json: result.error_json ? (JSON.stringify(result.error_json) as any) : null,
        processed_at: new Date(result.processed_at),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'email_id', 'lane_version', 'config_hash']).doUpdateSet({
          decision_status: result.decision_status as any,
          final_hat_id: result.final_hat_id,
          final_hat_score: result.final_hat_score,
          top_hat_candidates_json: JSON.stringify(result.top_hat_candidates_json) as any,
          urgency_score: result.urgency_score,
          urgency_band: result.urgency_band as any,
          importance_score: result.importance_score,
          importance_band: result.importance_band as any,
          recommended_agent_id: result.recommended_agent_id,
          takeover_status: result.takeover_status as any,
          takeover_confidence: result.takeover_confidence,
          takeover_reasons_json: JSON.stringify(result.takeover_reasons_json) as any,
          relationship_signals_json: JSON.stringify(result.relationship_signals_json) as any,
          decision_trace_json: JSON.stringify(result.decision_trace_json) as any,
          metadata_json: JSON.stringify(result.metadata_json) as any,
          error_json: result.error_json ? (JSON.stringify(result.error_json) as any) : null,
          processed_at: new Date(result.processed_at),
          updated_at: new Date(),
        })
      )
      .execute()
    return result
  }

  private mapListItems(
    messages: EmailMessageRow[],
    laneAs: any[],
    laneBs: any[],
    laneDs: any[]
  ): EmailGateLaneDItem[] {
    const laneAMap = new Map(laneAs.map((row) => [row.email_id, row]))
    const laneBMap = new Map(laneBs.map((row) => [row.email_id, row]))
    const laneDMap = new Map(laneDs.map((row) => [row.email_id, row]))
    return messages.map((message) => ({
      id: message.id,
      subject: message.subject || '(no subject)',
      received_at: message.received_at,
      from_addr: message.from_addr,
      source_provider: message.source_provider,
      spam_state: message.spam_state,
      lane_a_decision: laneAMap.get(message.id)?.gate_decision || null,
      lane_b_route_decision: laneBMap.get(message.id)?.route_decision || null,
      lane_d: laneDMap.get(message.id) || null,
    }))
  }

  async listItems(input: {
    tenantId: string
    userId: string
    limit?: number
    scope?: EmailGateScopeSettings
  }) {
    const settings = await this.getSettings({ tenantId: input.tenantId, userId: input.userId })
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope: {
        ...scope,
        max_emails: coerceNumber(
          input.limit ?? scope.max_emails ?? settings.preview_limit,
          settings.preview_limit,
          10,
          1000
        ),
      },
    })
    const ids = messages.map((m) => m.id)
    const [laneAs, laneBs, laneDs] = await Promise.all([
      this.getLatestQualificationsForEmailIds(input.tenantId, ids),
      this.getLatestSemanticsForEmailIds(input.tenantId, ids),
      this.getLatestLaneDForEmailIds(input.tenantId, ids),
    ])
    const currentHash = this.getConfigHash(this.getEffectiveSettings(settings))
    const items = this.mapListItems(messages, laneAs, laneBs, laneDs)
    if (!scope.only_stale) return items
    return items.filter((item) => {
      const row = item.lane_d as Record<string, unknown> | null
      return !row || row.config_hash !== currentHash
    })
  }

  async getItemDetail(input: { tenantId: string; userId: string; messageId: string }) {
    const message = await emailMessageSync.readClassificationDetail(input)

    if (!message) throw new Error('Email not found')
    await hydrateEmailMessageRaw(this.db, input.tenantId, message)

    const [laneA, laneB, laneD] = await Promise.all([
      this.db
        .selectFrom('email_qualification')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('email_id', '=', input.messageId)
        .orderBy('processed_at', 'desc')
        .executeTakeFirst(),
      this.db
        .selectFrom('email_semantic')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('email_id', '=', input.messageId)
        .orderBy('processed_at', 'desc')
        .executeTakeFirst(),
      this.getLatestLaneDForEmailId(input.tenantId, input.messageId),
    ])

    return { message, lane_a: laneA, lane_b: laneB, lane_d: laneD }
  }

  async getMetrics(input: { tenantId: string; userId: string; scope?: EmailGateScopeSettings }) {
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope,
    })
    const laneDs = await this.getLatestLaneDForEmailIds(
      input.tenantId,
      messages.map((m) => m.id)
    )
    const finalHatCounts: Record<string, number> = {}
    const urgencyBands: Record<string, number> = {}
    const importanceBands: Record<string, number> = {}
    const takeoverCounts: Record<string, number> = {}
    const decisionStatus: Record<string, number> = {}

    const tally = (counts: Record<string, number>, key: string) => {
      counts[key] = (counts[key] || 0) + 1
    }

    for (const row of laneDs as Array<Record<string, unknown>>) {
      tally(decisionStatus, deriveLaneDMetricBucket(row, 'decision_status'))
      tally(urgencyBands, deriveLaneDMetricBucket(row, 'urgency_band'))
      tally(importanceBands, deriveLaneDMetricBucket(row, 'importance_band'))
      tally(takeoverCounts, deriveLaneDMetricBucket(row, 'takeover_status'))
      tally(finalHatCounts, deriveLaneDMetricBucket(row, 'final_hat'))
    }

    return {
      total: messages.length,
      decision_status: decisionStatus,
      urgency_band: urgencyBands,
      importance_band: importanceBands,
      takeover_status: takeoverCounts,
      final_hat: finalHatCounts,
    }
  }

  async getMetricDrilldown(input: {
    tenantId: string
    userId: string
    metricType: LaneDMetricType
    metricValue: string
    limit?: number
    scope?: EmailGateScopeSettings
  }) {
    const settings = await this.getSettings({ tenantId: input.tenantId, userId: input.userId })
    const scope =
      input.scope ||
      (await emailGateScopeService.getScope({ tenantId: input.tenantId, userId: input.userId }))
    const messages = await emailGateScopeService.getScopedMessages({
      tenantId: input.tenantId,
      userId: input.userId,
      scope: {
        ...scope,
        max_emails: coerceNumber(
          scope.max_emails || settings.preview_limit,
          settings.preview_limit,
          10,
          1000
        ),
      },
    })
    const ids = messages.map((m) => m.id)
    const [laneAs, laneBs, laneDs] = await Promise.all([
      this.getLatestQualificationsForEmailIds(input.tenantId, ids),
      this.getLatestSemanticsForEmailIds(input.tenantId, ids),
      this.getLatestLaneDForEmailIds(input.tenantId, ids),
    ])
    const items = this.mapListItems(messages, laneAs, laneBs, laneDs).filter(
      (item) => deriveLaneDMetricBucket(item.lane_d, input.metricType) === input.metricValue
    )

    return {
      metric_type: input.metricType,
      metric_value: input.metricValue,
      total: items.length,
      items: items.slice(0, coerceNumber(input.limit, 200, 10, 500)),
    }
  }

  async getRuntime(input: { tenantId: string; userId: string }) {
    const settings = this.getEffectiveSettings(await this.getSettings(input))
    const configHash = this.getConfigHash(settings)
    const gateQueueName = getRuntimeHeartbeatQueueName('gate', getCapturedRuntimeEnvironment())
    const [activeAgents, sentMailboxes, queueMetrics, latestTick, stuckLeases, recentRuns, counts] =
      await Promise.all([
        this.listActiveAgents({ tenantId: input.tenantId }),
        emailGateScopeService.listMailboxes({
          tenantId: input.tenantId,
          userId: input.userId,
          provider: 'all',
        }),
        createHeartbeatQueueMetricsService().getQueueDepthMetrics(),
        new HeartbeatHealthStore(this.db).getLatestTick(),
        new HeartbeatHealthStore(this.db).getStuckLeaseCounts(),
        this.db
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
          .execute(),
        Promise.all([
          emailMessageSync.countClassificationPending(input),
          emailMessageSync.countClassificationProcessing(input),
          emailMessageSync.countClassificationError(input),
          emailMessageSync.countClassificationDone(input),
          this.db
            .selectFrom('email_qualification')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('tenant_id', '=', input.tenantId)
            .executeTakeFirst(),
          this.db
            .selectFrom('email_semantic')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('tenant_id', '=', input.tenantId)
            .where('semantic_status', '=', 'complete' as any)
            .executeTakeFirst(),
          this.db
            .selectFrom('email_lane_d_result')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('tenant_id', '=', input.tenantId)
            .where('decision_status', '=', 'complete' as any)
            .executeTakeFirst(),
          this.db
            .selectFrom('email_lane_d_result')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('tenant_id', '=', input.tenantId)
            .where('decision_status', '=', 'skipped' as any)
            .executeTakeFirst(),
          this.db
            .selectFrom('email_lane_d_result')
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .where('tenant_id', '=', input.tenantId)
            .where('decision_status', '=', 'unavailable' as any)
            .executeTakeFirst(),
        ]),
      ])

    const gateQueue = queueMetrics.find((item) => item.queue === gateQueueName) || null
    const lastSuccessfulRun = recentRuns.find((run) => run.status === 'success') || null
    const lastErroredRun = recentRuns.find((run) => run.status === 'error') || null

    return {
      enabled: settings.enabled,
      env_heartbeat_enabled: env.HEARTBEAT_ENABLED,
      config_hash: configHash,
      queue_name: gateQueueName,
      active_agent_count: activeAgents.length,
      queue: gateQueue,
      counts: {
        pending: Number(counts[0]?.count || 0),
        processing: Number(counts[1]?.count || 0),
        error: Number(counts[2]?.count || 0),
        done: Number(counts[3]?.count || 0),
      },
      coverage: {
        lane_a_rows: Number(counts[4]?.count || 0),
        lane_b_complete_rows: Number(counts[5]?.count || 0),
        lane_d_complete_rows: Number(counts[6]?.count || 0),
        lane_d_skipped_rows: Number(counts[7]?.count || 0),
        lane_d_unavailable_rows: Number(counts[8]?.count || 0),
      },
      freshness: {
        latest_tick_at: latestTick?.finished_at?.toISOString?.() || null,
        latest_tick_status: latestTick?.status || null,
        tick_duration_ms: latestTick?.duration_ms || null,
        last_success_at: lastSuccessfulRun?.last_finished_at?.toISOString?.() || null,
        last_error_at: lastErroredRun?.last_finished_at?.toISOString?.() || null,
        oldest_waiting_age_ms: gateQueue?.oldest_waiting_age_ms ?? null,
        stuck_gate_leases: stuckLeases.email_gate,
      },
      recent_pipeline_runs: recentRuns,
      sent_reference_defaults: {
        window: settings.sent_reference_window,
        max_emails: settings.sent_reference_max_emails,
        mailbox_mode: settings.sent_reference_mailbox_mode,
        mailbox_id: settings.sent_reference_mailbox_id,
      },
      active_agents: activeAgents,
      sent_mailboxes: sentMailboxes,
    }
  }
}

export const emailGateLaneDService = new EmailGateLaneDService()
