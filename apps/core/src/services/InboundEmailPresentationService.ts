import { findInboundPresentationDetail } from '../db/repositories/emailMessage'
import { sql, type Kysely } from 'kysely'
import {
  INBOUND_EMAIL_MESSAGES_SCHEMA,
  INBOUND_EMAIL_MESSAGE_DETAIL_SCHEMA,
  INBOUND_EMAIL_SUMMARY_SCHEMA,
  type InboundEmailAbsence,
  type InboundEmailAbsenceReason,
  type InboundEmailAuthResult,
  type InboundEmailBand,
  type InboundEmailConfidence,
  type InboundEmailFactor,
  type InboundEmailListItem,
  type InboundEmailMessageDetail,
  type InboundEmailMessages,
  type InboundEmailNamedRef,
  type InboundEmailPart,
  type InboundEmailResolvedWindow,
  type InboundEmailSummary,
  type InboundEmailTrustLevel,
  type InboundEmailVerdict,
  type InboundEmailWindow,
} from '@sara/contracts'
import { getDatabase, type Database } from '../config/database'
import { getAgentNames, getHatNames, getLatestRowsForEmails, getEmailIntentViews } from './EmailGateEmailsService'
import type { EmailGateLaneASettings } from './EmailGateLaneAService'
import type { EmailGateLaneBSettings } from './EmailGateLaneBService'
import type { EmailGateLaneDSettings } from './EmailGateLaneDService'

/**
 * Presentation layer for the canonical inbound email rating surface
 * (`docs/email-inbound/specs/ui/inbound-email-rating.md`, §7).
 *
 * This service **reads stored rows and translates them**. It applies no threshold, recomputes no
 * score, and infers no verdict from anything other than `email_qualification.gate_decision`.
 * Where a stage produced nothing, the payload carries `null` plus an absence reason — never a
 * substituted value from a neighbouring stage. That is D4 invariant 2 expressed at the API
 * boundary (spec §5, `docs/email-inbound/agents/enrichment-feed.md`).
 *
 * Internal lane names never cross this boundary: intake = Lane A / `email_qualification`,
 * topic = Lane B / `email_semantic`, rating = Lane D / `email_lane_d_result`.
 */

/* ------------------------------------------------------------------------------------------- *
 * Errors
 * ------------------------------------------------------------------------------------------- */

/**
 * Thrown when a client-supplied keyset cursor cannot be trusted. The route maps this to 400.
 * A malformed cursor is never silently reset to page one: that would silently re-serve a page the
 * caller believes it has already consumed.
 */
export class InboundEmailCursorError extends Error {
  readonly code = 'INBOUND_EMAIL_INVALID_CURSOR'
  readonly statusCode = 400

  constructor(message = 'The pagination cursor is not valid') {
    super(message)
    this.name = 'InboundEmailCursorError'
  }
}

/* ------------------------------------------------------------------------------------------- *
 * Inputs
 * ------------------------------------------------------------------------------------------- */

export interface InboundEmailSummaryInput {
  tenantId: string
  userId: string
  window: InboundEmailWindow
}

export interface InboundEmailListInput {
  tenantId: string
  userId: string
  window: InboundEmailWindow
  verdict?: InboundEmailVerdict
  limit: number
  cursor?: string
}

export interface InboundEmailDetailInput {
  tenantId: string
  userId: string
  emailId: string
}

/**
 * The user's effective stage settings. Injected so the presentation service never reads
 * `user_settings` itself (§6.4: the runtime resolves rules from the mailbox owner, and the lane
 * services own that resolution). The default implementation delegates to the shipped singletons.
 */
export interface InboundEmailSettingsSource {
  getTriagePartSettings?(input: { tenantId: string; userId: string }): Promise<{
    rspamd_enabled: boolean
    ai_step_enabled: boolean
  }>
  getIntakeSettings(input: { tenantId: string; userId: string }): Promise<EmailGateLaneASettings>
  getTopicSettings(input: { tenantId: string; userId: string }): Promise<EmailGateLaneBSettings>
  getRatingSettings(input: { tenantId: string; userId: string }): Promise<EmailGateLaneDSettings>
  /**
   * The hash a stage would stamp on a row written with these settings right now, so a stored row
   * can be told apart from the rules in force. Each call is delegated to the lane service that
   * owns the stage: the three do not hash the same thing — Lane D hashes
   * `{ lane_version, config_version, settings }`, Lane A and Lane B hash the normalised settings
   * alone — and comparing against the wrong recipe would report every message as changed, which is
   * the same lie in the other direction.
   */
  getIntakeConfigHash(settings: EmailGateLaneASettings): Promise<string>
  getTopicConfigHash(settings: EmailGateLaneBSettings): Promise<string>
  getRatingConfigHash(settings: EmailGateLaneDSettings): Promise<string>
}

/**
 * The lane services pull in the whole gate runtime (embedding client, heartbeat stores, pipeline
 * run store). Importing them eagerly costs ~45s of module resolution in a scoped vitest run and
 * opens a database pool at import time. They are therefore loaded on first use — the same pattern
 * `AutomationService` uses for `WorkflowRuntimeService`.
 */
export function createDefaultInboundEmailSettingsSource(): InboundEmailSettingsSource {
  const laneA = async () => (await import('./EmailGateLaneAService')).emailGateLaneAService
  const laneB = async () => (await import('./EmailGateLaneBService')).emailGateLaneBService
  const laneD = async () => (await import('./EmailGateLaneDService')).emailGateLaneDService

  return {
    async getTriagePartSettings(input) {
      const { emailTriageService } = await import('./EmailTriageService')
      const settings = await emailTriageService.getEffectiveSettings(input)
      return { rspamd_enabled: settings.rspamd_enabled, ai_step_enabled: settings.ai_step_enabled }
    },
    async getIntakeSettings(input) {
      const service = await laneA()
      return service.getEffectiveSettings(await service.getSettings(input))
    },
    async getTopicSettings(input) {
      const service = await laneB()
      return service.getEffectiveSettings(await service.getSettings(input))
    },
    async getRatingSettings(input) {
      const service = await laneD()
      return service.getEffectiveSettings(await service.getSettings(input))
    },
    async getIntakeConfigHash(settings) {
      return (await laneA()).getConfigHash(settings)
    },
    async getTopicConfigHash(settings) {
      return (await laneB()).getConfigHash(settings)
    },
    async getRatingConfigHash(settings) {
      return (await laneD()).getConfigHash(settings)
    },
  }
}

/* ------------------------------------------------------------------------------------------- *
 * Vocabulary translation (spec §3). Every map below is a lookup, never a computation.
 * ------------------------------------------------------------------------------------------- */

const WINDOW_DAYS: Record<InboundEmailWindow, number> = { '7d': 7, '30d': 30, '90d': 90 }
const DAY_MS = 24 * 60 * 60 * 1000

/** `email_qualification.gate_decision` -> one verdict plus at most one qualifier. */
const VERDICT_BY_GATE_DECISION: Record<
  string,
  { verdict: InboundEmailVerdict; confidence: InboundEmailConfidence | null }
> = {
  keep_high: { verdict: 'accepted', confidence: 'high' },
  keep_normal: { verdict: 'accepted', confidence: 'normal' },
  keep_low: { verdict: 'accepted', confidence: 'low' },
  drop: { verdict: 'blocked', confidence: null },
  quarantine: { verdict: 'held_back', confidence: null },
  review_fallback: { verdict: 'needs_review', confidence: null },
}

/** Which stored `gate_decision` values a verdict filter selects. `unrated` has no row at all. */
const GATE_DECISIONS_BY_VERDICT: Record<Exclude<InboundEmailVerdict, 'unrated'>, string[]> = {
  accepted: ['keep_high', 'keep_normal', 'keep_low'],
  blocked: ['drop'],
  held_back: ['quarantine'],
  needs_review: ['review_fallback'],
}

/**
 * `trust_status` is stored as trusted|caution|untrusted|unknown; the product word for `caution`
 * is "mixed" (spec §3). Anything unrecognised reads as `unknown` rather than being invented.
 */
const TRUST_LEVEL_BY_STATUS: Record<string, InboundEmailTrustLevel> = {
  trusted: 'trusted',
  caution: 'mixed',
  mixed: 'mixed',
  untrusted: 'untrusted',
  unknown: 'unknown',
}

const BANDS: readonly string[] = ['high', 'normal', 'low']
const TAKEOVER_STATUSES: readonly string[] = ['none', 'suggested', 'deferred', 'unavailable']

function toVerdict(gateDecision: unknown): {
  verdict: InboundEmailVerdict
  confidence: InboundEmailConfidence | null
} {
  if (typeof gateDecision !== 'string') return { verdict: 'unrated', confidence: null }
  // An unrecognised stored value is reported as `unrated` rather than guessed into a verdict.
  return VERDICT_BY_GATE_DECISION[gateDecision] ?? { verdict: 'unrated', confidence: null }
}

function toTrustLevel(trustStatus: unknown): InboundEmailTrustLevel {
  return typeof trustStatus === 'string'
    ? (TRUST_LEVEL_BY_STATUS[trustStatus] ?? 'unknown')
    : 'unknown'
}

function toBand(value: unknown): InboundEmailBand | null {
  return typeof value === 'string' && BANDS.includes(value) ? (value as InboundEmailBand) : null
}

/* ------------------------------------------------------------------------------------------- *
 * Value helpers
 * ------------------------------------------------------------------------------------------- */

type GateRow = Record<string, any>

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }
  return null
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asObjectArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? (value.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) as Array<
        Record<string, unknown>
      >)
    : []
}

/** True when the stage recorded an error payload with any content. */
function hasError(row: GateRow | undefined): boolean {
  if (!row) return false
  const error = row.error_json
  if (error === null || error === undefined) return false
  if (typeof error === 'string') return error.trim().length > 0 && error.trim() !== '{}'
  if (Array.isArray(error)) return error.length > 0
  if (typeof error === 'object') return Object.keys(error as object).length > 0
  return true
}

/**
 * `reason_codes_json` / `trust_components_json` / `relevance_components_json` are rendered as
 * named factors (spec §5.3). Lane A writes reason codes as an array of `{ code, weight, value }`
 * and the component maps as flat records; both shapes are accepted so a schema change on either
 * side degrades to "fewer factors", never to a crash.
 */
function toFactors(value: unknown): InboundEmailFactor[] {
  if (Array.isArray(value)) {
    return asObjectArray(value)
      .map((item) => {
        const code = asText(item.code) ?? asText(item.name) ?? asText(item.key)
        if (!code) return null
        return { code, value: asNumber(item.weight) ?? asNumber(item.value) }
      })
      .filter((item): item is InboundEmailFactor => item !== null)
  }
  return Object.entries(asObject(value)).map(([code, raw]) => ({ code, value: asNumber(raw) }))
}

/** `reason_codes_json`, flattened to codes only. */
function toReasonCodes(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? asText(item) : asText(asObject(item).code)))
      .filter((code): code is string => code !== null)
  }
  return Object.keys(asObject(value))
}

/* ------------------------------------------------------------------------------------------- *
 * Name resolution (§7: the client never maps an id to a human label)
 * ------------------------------------------------------------------------------------------- */

/**
 * Resolution order for a hat reference:
 *   1. the live `hats.name` for this tenant,
 *   2. the display name snapshotted onto the stored row at decision time
 *      (`hat_scores_json[].hat_name`, `top_hat_candidates_json[].hat_name`),
 *   3. `null`.
 *
 * A raw uuid is never returned in a `name` field. Step 2 is the "alternative" that keeps a
 * deleted hat readable; step 3 is reached only when nothing ever recorded a name, and the caller
 * then renders the block without a role rather than with an opaque id. Candidates that reach
 * step 3 are dropped from the candidate list entirely.
 */
function resolveHat(
  hatId: unknown,
  liveNames: Map<string, string>,
  snapshotNames: Map<string, string>
): InboundEmailNamedRef | null {
  const id = asText(hatId)
  if (!id) return null
  const name = liveNames.get(id) ?? snapshotNames.get(id) ?? null
  return name ? { id, name } : null
}

function resolveAgent(
  agentId: unknown,
  liveNames: Map<string, string>
): InboundEmailNamedRef | null {
  const id = asText(agentId)
  if (!id) return null
  const name = liveNames.get(id) ?? null
  return name ? { id, name } : null
}

/** Collects the `{ hat_id, hat_name }` pairs the pipeline stamped onto its own rows. */
function collectHatNameSnapshots(rows: GateRow[], ...keys: string[]): Map<string, string> {
  const snapshots = new Map<string, string>()
  for (const row of rows) {
    for (const key of keys) {
      for (const entry of asObjectArray(row?.[key])) {
        const id = asText(entry.hat_id)
        const name = asText(entry.hat_name)
        // 'Unknown hat' is the pipeline's own placeholder; it is not a display name.
        if (!id || !name || name === 'Unknown hat' || snapshots.has(id)) continue
        snapshots.set(id, name)
      }
    }
  }
  return snapshots
}

/* ------------------------------------------------------------------------------------------- *
 * Absence (spec §5: absence is displayed, never filled in)
 * ------------------------------------------------------------------------------------------- */

function absence(reason: InboundEmailAbsenceReason, sourceStatus: string | null) {
  return { reason, source_status: sourceStatus } satisfies InboundEmailAbsence
}

/**
 * Derives why a stage block is absent, or `null` when the block is present.
 *
 * `isPartial` is asked only after the stage reported completion: a row that says "complete" but
 * carries none of the values the block exists to show is reported as `incomplete`, not rendered
 * as an empty but present block.
 */
function deriveAbsence(input: {
  row: GateRow | undefined
  status: string | null
  stageEnabled: boolean
  isPartial: (row: GateRow) => boolean
}): InboundEmailAbsence | null {
  const { row, status, stageEnabled, isPartial } = input
  if (!row) return absence(stageEnabled ? 'not_processed' : 'disabled', null)
  if (hasError(row)) return absence('failed', status)
  if (status === 'skipped') return absence('skipped', status)
  if (status === 'unavailable') return absence('unavailable', status)
  if (status !== 'complete') return absence('incomplete', status)
  if (isPartial(row)) return absence('incomplete', status)
  return null
}

/**
 * Whether the configuration a stage stamped on its row is still the one in force.
 *
 * `null` when the row carries no hash: the stage recorded nothing to compare, so the question has
 * no answer. Reporting `true` there would substitute a claim for a missing value, which is exactly
 * what the rest of this service refuses to do.
 */
function toMatchesCurrent(storedHash: string | null, currentHash: string): boolean | null {
  return storedHash === null ? null : storedHash === currentHash
}

/* ------------------------------------------------------------------------------------------- *
 * Window and cursor
 * ------------------------------------------------------------------------------------------- */

export function resolveInboundEmailWindow(
  key: InboundEmailWindow,
  now: Date = new Date()
): InboundEmailResolvedWindow {
  return {
    key,
    from: new Date(now.getTime() - WINDOW_DAYS[key] * DAY_MS).toISOString(),
    to: now.toISOString(),
  }
}

interface KeysetCursor {
  receivedAt: Date
  id: string
}

/** Opaque to the client: base64url of a versioned `(received_at, id)` tuple. */
export function encodeInboundEmailCursor(receivedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, r: receivedAt.toISOString(), i: id }), 'utf8').toString(
    'base64url'
  )
}

export function decodeInboundEmailCursor(raw: string): KeysetCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new InboundEmailCursorError()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InboundEmailCursorError()
  }
  const record = parsed as Record<string, unknown>
  if (record.v !== 1) throw new InboundEmailCursorError()
  const id = asText(record.i)
  const iso = asText(record.r)
  if (!id || !iso) throw new InboundEmailCursorError()
  const receivedAt = new Date(iso)
  if (Number.isNaN(receivedAt.getTime())) throw new InboundEmailCursorError()
  return { receivedAt, id }
}

/* ------------------------------------------------------------------------------------------- *
 * Service
 * ------------------------------------------------------------------------------------------- */

interface MessageBaseRow {
  id: string
  received_at: Date | null
  from_addr: unknown
  from_email_norm: string | null
  from_name: string | null
  subject: string | null
}

interface MailboxState {
  connected: boolean
  count: number
}

export class InboundEmailPresentationService {
  private readonly db: Kysely<Database>
  private readonly settings: InboundEmailSettingsSource

  constructor(
    db: Kysely<Database> = getDatabase(),
    settings: InboundEmailSettingsSource = createDefaultInboundEmailSettingsSource()
  ) {
    this.db = db
    this.settings = settings
  }

  /* ----------------------------------------------------------------------------------------- *
   * GET /summary
   * ----------------------------------------------------------------------------------------- */

  async getSummary(input: InboundEmailSummaryInput): Promise<InboundEmailSummary> {
    const window = resolveInboundEmailWindow(input.window)

    const [ids, mailbox, parts] = await Promise.all([
      this.listWindowMessageIds(input.tenantId, input.userId, window),
      this.getMailboxState(input.tenantId, input.userId),
      this.getParts(input),
    ])

    const intakeRows = await getLatestRowsForEmails(
      this.db,
      'email_qualification',
      input.tenantId,
      ids
    )
    const decisionByEmailId = new Map<string, unknown>(
      intakeRows.map((row: GateRow) => [row.email_id as string, row.gate_decision])
    )

    const counts = { accepted: 0, blocked: 0, held_back: 0, needs_review: 0, unrated: 0 }
    for (const id of ids) {
      counts[toVerdict(decisionByEmailId.get(id)).verdict] += 1
    }

    return {
      schema: INBOUND_EMAIL_SUMMARY_SCHEMA,
      window,
      total: ids.length,
      counts,
      mailbox,
      parts,
      generated_at: new Date().toISOString(),
    }
  }

  /** Configuration facts only; these do not assert worker health or successful execution. */
  private async getParts(input: { tenantId: string; userId: string }): Promise<InboundEmailPart[]> {
    const [intakeRead, topicRead, ratingRead, triageRead] = await Promise.allSettled([
      this.settings.getIntakeSettings(input),
      this.settings.getTopicSettings(input),
      this.settings.getRatingSettings(input),
      this.settings.getTriagePartSettings?.(input) ?? Promise.resolve(null),
    ])
    for (const [source, result] of [
      ['intake', intakeRead], ['topic', topicRead], ['rating', ratingRead], ['triage', triageRead],
    ] as const) {
      if (result.status === 'rejected') {
        console.warn('[Inbound email presentation]', {
          event: 'part_configuration_unavailable', source,
        })
      }
    }
    const intake = intakeRead.status === 'fulfilled' ? intakeRead.value : null
    const topic = topicRead.status === 'fulfilled' ? topicRead.value : null
    const rating = ratingRead.status === 'fulfilled' ? ratingRead.value : null
    const triage = triageRead.status === 'fulfilled' ? triageRead.value : null
    const state = (enabled: boolean | undefined): InboundEmailPart['state'] =>
      enabled === undefined ? 'unknown' : enabled ? 'on' : 'off'
    return [
      { id: 'security', state: state(triage?.rspamd_enabled), cost_kind: 'no_provider_call',
        settings_href: '/settings/inbound-email/rules', configuration: 'available' },
      { id: 'intake', state: state(intake?.enabled), cost_kind: 'no_provider_call',
        settings_href: '/settings/inbound-email/expert', configuration: 'available' },
      { id: 'sender_visibility',
        state: state(intake ? intake.enabled && intake.sender_policy_deny_decisive : undefined),
        cost_kind: 'no_provider_call', settings_href: null, configuration: 'with_sender_visibility' },
      { id: 'topic', state: state(topic?.enabled),
        // Local embeddings still use a model; this surface has no measured per-mail price.
        cost_kind: 'unknown',
        settings_href: '/settings/inbound-email/expert', configuration: 'available' },
      { id: 'rating', state: state(rating?.enabled), cost_kind: 'no_provider_call',
        settings_href: '/settings/inbound-email/expert', configuration: 'available' },
      // The production owner attempts intent after a keep decision. Its per-message eligibility
      // and provider failures remain separate from this configured trigger; no worker health claim.
      { id: 'intent', state: state(intake?.enabled), cost_kind: 'usage_based',
        settings_href: null, configuration: 'with_intent_provider' },
      { id: 'classification', state: state(triage?.ai_step_enabled), cost_kind: 'usage_based',
        settings_href: null, configuration: 'with_classification' },
    ]
  }

  /* ----------------------------------------------------------------------------------------- *
   * GET /messages
   * ----------------------------------------------------------------------------------------- */

  async listMessages(input: InboundEmailListInput): Promise<InboundEmailMessages> {
    const window = resolveInboundEmailWindow(input.window)
    // Decoded before any query runs, so a malformed cursor never reaches the database and never
    // degrades into "page one".
    const cursor = input.cursor ? decodeInboundEmailCursor(input.cursor) : null

    const baseRows = await this.selectMessagePage(input, window, cursor)
    const hasMore = baseRows.length > input.limit
    const page = baseRows.slice(0, input.limit)
    const emailIds = page.map((row) => row.id)

    // One batched read per stage plus one batched name lookup, regardless of page size.
    const [intakeRows, ratingRows, ratingSettings, mailbox] = await Promise.all([
      getLatestRowsForEmails(this.db, 'email_qualification', input.tenantId, emailIds),
      getLatestRowsForEmails(this.db, 'email_lane_d_result', input.tenantId, emailIds),
      this.settings.getRatingSettings({ tenantId: input.tenantId, userId: input.userId }),
      this.getMailboxState(input.tenantId, input.userId),
    ])

    const intakeByEmailId = indexByEmailId(intakeRows)
    const ratingByEmailId = indexByEmailId(ratingRows)
    const intentViews = await getEmailIntentViews(
      this.db,
      input.tenantId,
      page.map((row) => ({ ...row, user_id: input.userId }))
    )

    const hatIds = unique(ratingRows.map((row: GateRow) => asText(row.final_hat_id)))
    const hatNames = await getHatNames(this.db, input.tenantId, hatIds)
    const hatSnapshots = collectHatNameSnapshots(ratingRows, 'top_hat_candidates_json')

    const items: InboundEmailListItem[] = page.map((row) => {
      const intake = intakeByEmailId.get(row.id)
      const rating = ratingByEmailId.get(row.id)
      const { verdict, confidence } = toVerdict(intake?.gate_decision)

      const ratingAbsence = deriveAbsence({
        row: rating,
        status: asText(rating?.decision_status),
        stageEnabled: ratingSettings.enabled,
        isPartial: isRatingPartial,
      })

      return {
        id: row.id,
        received_at: asIso(row.received_at),
        sender: toSender(row),
        subject: asText(row.subject),
        verdict,
        confidence,
        // Never a fallback to intake values: no rating means `null` plus a reason.
        rating: ratingAbsence
          ? null
          : {
              importance: toBand(rating?.importance_band),
              urgency: toBand(rating?.urgency_band),
              handled_by: resolveHat(rating?.final_hat_id, hatNames, hatSnapshots),
            },
        rating_absence: ratingAbsence,
        intent: intentViews.get(row.id)?.presentation,
      }
    })

    const last = page[page.length - 1]
    const nextCursor =
      hasMore && last?.received_at instanceof Date
        ? encodeInboundEmailCursor(last.received_at, last.id)
        : null

    return {
      schema: INBOUND_EMAIL_MESSAGES_SCHEMA,
      window,
      items,
      next_cursor: nextCursor,
      mailbox,
    }
  }

  /* ----------------------------------------------------------------------------------------- *
   * GET /messages/:id
   * ----------------------------------------------------------------------------------------- */

  async getMessageDetail(
    input: InboundEmailDetailInput
  ): Promise<InboundEmailMessageDetail | null> {
    const baseRow = await findInboundPresentationDetail(this.db, {
      tenantId: input.tenantId,
      userId: input.userId,
      emailId: input.emailId,
    })

    // The route turns `null` into 404. Scoped to tenant, user *and* direction — the same
    // predicates the list uses — so another tenant's message, and an outbound message this
    // surface could never list, are indistinguishable from one that does not exist.
    if (!baseRow) return null

    const emailIds = [input.emailId]
    const [intakeRows, topicRows, ratingRows, intakeSettings, topicSettings, ratingSettings] =
      await Promise.all([
        getLatestRowsForEmails(this.db, 'email_qualification', input.tenantId, emailIds),
        getLatestRowsForEmails(this.db, 'email_semantic', input.tenantId, emailIds),
        getLatestRowsForEmails(this.db, 'email_lane_d_result', input.tenantId, emailIds),
        this.settings.getIntakeSettings({ tenantId: input.tenantId, userId: input.userId }),
        this.settings.getTopicSettings({ tenantId: input.tenantId, userId: input.userId }),
        this.settings.getRatingSettings({ tenantId: input.tenantId, userId: input.userId }),
      ])

    const intake: GateRow | undefined = intakeRows[0]
    const topic: GateRow | undefined = topicRows[0]
    const rating: GateRow | undefined = ratingRows[0]

    // The hashes the three stages would stamp today. `effective_values` below are these settings,
    // so this is the only thing that can tell the reader whether they are also the settings that
    // produced the stored outcome.
    const [currentIntakeHash, currentTopicHash, currentRatingHash] = await Promise.all([
      this.settings.getIntakeConfigHash(intakeSettings),
      this.settings.getTopicConfigHash(topicSettings),
      this.settings.getRatingConfigHash(ratingSettings),
    ])

    const hatIds = unique([
      asText(topic?.best_hat_id),
      asText(rating?.final_hat_id),
      ...asObjectArray(topic?.hat_scores_json).map((entry) => asText(entry.hat_id)),
    ])
    const agentIds = unique([asText(rating?.recommended_agent_id)])

    const [hatNames, agentNames] = await Promise.all([
      getHatNames(this.db, input.tenantId, hatIds),
      getAgentNames(this.db, input.tenantId, agentIds),
    ])
    const hatSnapshots = collectHatNameSnapshots(
      [topic, rating].filter(Boolean) as GateRow[],
      'hat_scores_json',
      'top_hat_candidates_json'
    )

    const { verdict, confidence } = toVerdict(intake?.gate_decision)

    const intakeAbsence = deriveAbsence({
      row: intake,
      // `email_qualification` has no lifecycle status column; `extraction_status` is the status
      // the row was written under and is what `source_status` reports.
      status: asText(intake?.extraction_status),
      stageEnabled: intakeSettings.enabled,
      // A qualification row always carries `gate_decision`, so it is never "complete but empty".
      isPartial: () => false,
    })
    const topicAbsence = deriveAbsence({
      row: topic,
      status: asText(topic?.semantic_status),
      stageEnabled: topicSettings.enabled,
      isPartial: isTopicPartial,
    })
    const ratingAbsence = deriveAbsence({
      row: rating,
      status: asText(rating?.decision_status),
      stageEnabled: ratingSettings.enabled,
      isPartial: isRatingPartial,
    })

    return {
      schema: INBOUND_EMAIL_MESSAGE_DETAIL_SCHEMA,
      message: {
        id: baseRow.id,
        received_at: asIso(baseRow.received_at),
        sender: toSender(baseRow),
        subject: asText(baseRow.subject),
        excerpt: toExcerpt(baseRow.snippet, intake?.body_excerpt),
      },
      verdict,
      confidence,
      security: {
        checked: baseRow.spam_state === 'done',
        score: asNumber(baseRow.rspamd_score) ?? asNumber(intake?.rspamd_score),
        action: asText(baseRow.rspamd_action) ?? asText(intake?.rspamd_action),
        authentication: toAuthentication(intake?.auth_summary_json),
      },
      intake:
        intakeAbsence || !intake
          ? null
          : {
              verdict,
              confidence,
              trust: {
                level: toTrustLevel(intake.trust_status),
                score: asNumber(intake.trust_score),
                factors: toFactors(intake.trust_components_json),
              },
              relevance: {
                score: asNumber(intake.relevance_hint_score),
                factors: toFactors(intake.relevance_components_json),
              },
              reasons: toReasonCodes(intake.reason_codes_json),
              processed_at: asIso(intake.processed_at),
            },
      intake_absence: intakeAbsence,
      topic:
        topicAbsence || !topic
          ? null
          : {
              best_match: resolveHat(topic.best_hat_id, hatNames, hatSnapshots),
              score: asNumber(topic.best_hat_score),
              candidates: asObjectArray(topic.hat_scores_json)
                .map((entry) => {
                  const hat = resolveHat(entry.hat_id, hatNames, hatSnapshots)
                  // A candidate whose name cannot be resolved is dropped rather than shown as an
                  // opaque id; the best match is still reported above.
                  return hat ? { hat, score: asNumber(entry.score) } : null
                })
                .filter(
                  (entry): entry is { hat: InboundEmailNamedRef; score: number | null } =>
                    entry !== null
                ),
              route_decision: asText(topic.route_decision),
              processed_at: asIso(topic.processed_at),
            },
      topic_absence: topicAbsence,
      rating:
        ratingAbsence || !rating
          ? null
          : {
              importance: {
                band: toBand(rating.importance_band),
                score: asNumber(rating.importance_score),
              },
              urgency: {
                band: toBand(rating.urgency_band),
                score: asNumber(rating.urgency_score),
              },
              handled_by: resolveHat(rating.final_hat_id, hatNames, hatSnapshots),
              handled_by_score: asNumber(rating.final_hat_score),
              takeover: toTakeover(rating, agentNames),
              processed_at: asIso(rating.processed_at),
            },
      rating_absence: ratingAbsence,
      advanced: {
        effective_values: toEffectiveValues(intakeSettings, topicSettings, ratingSettings),
        configuration: [
          {
            stage: 'intake',
            config_hash: asText(intake?.config_hash),
            config_version: asText(intake?.config_version),
            lane_version: asText(intake?.lane_version),
            matches_current: toMatchesCurrent(asText(intake?.config_hash), currentIntakeHash),
          },
          {
            stage: 'topic',
            config_hash: asText(topic?.config_hash),
            config_version: asText(topic?.config_version),
            lane_version: asText(topic?.lane_version),
            matches_current: toMatchesCurrent(asText(topic?.config_hash), currentTopicHash),
          },
          {
            stage: 'rating',
            config_hash: asText(rating?.config_hash),
            config_version: asText(rating?.config_version),
            lane_version: asText(rating?.lane_version),
            matches_current: toMatchesCurrent(asText(rating?.config_hash), currentRatingHash),
          },
        ],
        timestamps: {
          received_at: asIso(baseRow.received_at),
          intake_processed_at: asIso(intake?.processed_at),
          topic_processed_at: asIso(topic?.processed_at),
          rating_processed_at: asIso(rating?.processed_at),
        },
      },
    }
  }

  /* ----------------------------------------------------------------------------------------- *
   * Queries
   * ----------------------------------------------------------------------------------------- */

  /**
   * Ids of the inbound messages received in the window. The summary counts every message that
   * arrived, "regardless of how far it got", so the id set — not the qualification table — is the
   * denominator.
   */
  private async listWindowMessageIds(
    tenantId: string,
    userId: string,
    window: InboundEmailResolvedWindow
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom('email_message as em')
      .select(['em.id'])
      .where('em.tenant_id', '=', tenantId)
      .where('em.user_id', '=', userId)
      .where('em.deleted_at', 'is', null)
      .where('em.direction', '=', 'inbound')
      .where('em.received_at', '>=', new Date(window.from))
      .where('em.received_at', '<=', new Date(window.to))
      .execute()
    return rows.map((row) => row.id)
  }

  private async selectMessagePage(
    input: InboundEmailListInput,
    window: InboundEmailResolvedWindow,
    cursor: KeysetCursor | null
  ): Promise<MessageBaseRow[]> {
    let query = this.db
      .selectFrom('email_message as em')
      .select([
        'em.id',
        'em.received_at',
        'em.from_addr',
        'em.from_email_norm',
        'em.from_name',
        'em.subject',
      ])
      .where('em.tenant_id', '=', input.tenantId)
      .where('em.user_id', '=', input.userId)
      .where('em.deleted_at', 'is', null)
      .where('em.direction', '=', 'inbound')
      .where('em.received_at', '>=', new Date(window.from))
      .where('em.received_at', '<=', new Date(window.to))

    if (cursor) {
      // Keyset over the same `(received_at, id)` tuple the result is ordered by.
      query = query.where((eb) =>
        eb.or([
          eb('em.received_at', '<', cursor.receivedAt),
          eb.and([eb('em.received_at', '=', cursor.receivedAt), eb('em.id', '<', cursor.id)]),
        ])
      )
    }

    if (input.verdict) {
      const tenantId = input.tenantId
      // The verdict filter runs in SQL so a page is never returned short. `unrated` is the
      // absence of a qualification row; every other verdict is a set of stored `gate_decision`
      // values on the latest row, matching how the verdict is read back below.
      const latestQualification = (eb: any) =>
        eb
          .selectFrom('email_qualification as eq')
          .select('eq.id')
          .whereRef('eq.email_id', '=', 'em.id')
          .where('eq.tenant_id', '=', tenantId)

      if (input.verdict === 'unrated') {
        query = query.where((eb) => eb.not(eb.exists(latestQualification(eb))))
      } else {
        const decisions = GATE_DECISIONS_BY_VERDICT[input.verdict]
        query = query.where((eb) =>
          eb.exists(
            latestQualification(eb)
              .where('eq.gate_decision', 'in', decisions)
              .where(
                'eq.processed_at',
                '=',
                sql<Date>`(
                  SELECT MAX(eq2.processed_at)
                  FROM email_qualification eq2
                  WHERE eq2.tenant_id = eq.tenant_id AND eq2.email_id = eq.email_id
                )`
              )
          )
        )
      }
    }

    const rows = await query
      .orderBy('em.received_at', 'desc')
      .orderBy('em.id', 'desc')
      .limit(input.limit + 1)
      .execute()
    return rows as unknown as MessageBaseRow[]
  }

  /**
   * Drives the empty state (§8): a user without a connected mailbox is not an error.
   *
   * This mirrors `EmailGateScopeService.listMailboxes` exactly rather than calling it: that
   * service binds `getDatabase()` at construction, so calling it would bypass the connection this
   * service was handed. Only the count is read, not the account rows.
   */
  private async getMailboxState(tenantId: string, userId: string): Promise<MailboxState> {
    const rows = await this.db
      .selectFrom('integration_account')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('status', '=', 'active')
      .where('provider', 'in', ['google', 'microsoft'] as any)
      .execute()
    return { connected: rows.length > 0, count: rows.length }
  }
}

/* ------------------------------------------------------------------------------------------- *
 * Row translation helpers
 * ------------------------------------------------------------------------------------------- */

function indexByEmailId(rows: GateRow[]): Map<string, GateRow> {
  return new Map(rows.map((row) => [row.email_id as string, row]))
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))]
}

function toSender(row: {
  from_addr?: unknown
  from_email_norm?: string | null
  from_name?: string | null
}) {
  const fromAddr = asObject(row.from_addr)
  return {
    address:
      asText(row.from_email_norm) ?? asText(fromAddr.email) ?? asText(fromAddr.address) ?? null,
    // Never invented: only a header display name is used here. Contact resolution is a different
    // surface and would substitute a name the message did not carry.
    name: asText(row.from_name) ?? asText(fromAddr.name) ?? null,
  }
}

const EXCERPT_MAX_LENGTH = 400

function toExcerpt(snippet: unknown, bodyExcerpt: unknown): string | null {
  const value = asText(snippet) ?? asText(bodyExcerpt)
  if (!value) return null
  return value.length > EXCERPT_MAX_LENGTH ? `${value.slice(0, EXCERPT_MAX_LENGTH)}…` : value
}

const AUTH_MECHANISMS = ['spf', 'dkim', 'dmarc'] as const

/**
 * Translates `auth_summary_json` into the security block's plain statement.
 *
 * This is a translation of stored per-mechanism results, not a security judgement: the overall
 * result is `verified` only when every mechanism the message carries passed, `failed` when none
 * did, `partial` in between, and `unknown` when nothing was recorded.
 */
function toAuthentication(authSummary: unknown): {
  result: InboundEmailAuthResult
  mechanisms: Array<{ name: string; result: string }>
} {
  const summary = asObject(authSummary)
  const mechanisms: Array<{ name: string; result: string }> = []
  for (const name of AUTH_MECHANISMS) {
    const result = asText(summary[`${name}_result`])
    if (result) mechanisms.push({ name, result })
  }

  if (mechanisms.length === 0) return { result: 'unknown', mechanisms: [] }

  const decisive = mechanisms.filter(
    (entry) => entry.result !== 'none' && entry.result !== 'unknown'
  )
  if (decisive.length === 0) return { result: 'unknown', mechanisms }

  const passed = decisive.filter((entry) => entry.result === 'pass')
  const result: InboundEmailAuthResult =
    passed.length === decisive.length ? 'verified' : passed.length === 0 ? 'failed' : 'partial'
  return { result, mechanisms }
}

/** A rating row that completed but carries no importance, urgency or role has nothing to show. */
function isRatingPartial(row: GateRow): boolean {
  return (
    toBand(row.importance_band) === null &&
    toBand(row.urgency_band) === null &&
    asNumber(row.importance_score) === null &&
    asNumber(row.urgency_score) === null &&
    asText(row.final_hat_id) === null
  )
}

/** A topic row that completed with neither a match nor a routing outcome has nothing to show. */
function isTopicPartial(row: GateRow): boolean {
  return (
    asText(row.best_hat_id) === null &&
    asText(row.route_decision) === null &&
    asObjectArray(row.hat_scores_json).length === 0
  )
}

function toTakeover(rating: GateRow, agentNames: Map<string, string>) {
  const status = asText(rating.takeover_status)
  if (!status || !TAKEOVER_STATUSES.includes(status)) return null
  return {
    status: status as 'none' | 'suggested' | 'deferred' | 'unavailable',
    confidence: asNumber(rating.takeover_confidence),
    agent: resolveAgent(rating.recommended_agent_id, agentNames),
    reasons: toReasonCodes(rating.takeover_reasons_json),
  }
}

/**
 * The advanced disclosure's effective values, grouped exactly as the rules contract groups them
 * so the same keys appear in both places.
 *
 * `preview_limit` and `enabled` exist on all three stages, so those keys are stage-prefixed in
 * `read_only`. The contract types `read_only` as an open record, so this is a naming choice, not
 * a contract deviation — but it is a choice the rules endpoint must make the same way.
 */
function toEffectiveValues(
  intake: EmailGateLaneASettings,
  topic: EmailGateLaneBSettings,
  rating: EmailGateLaneDSettings
) {
  return {
    blocking: {
      trust_drop_threshold: intake.trust_drop_threshold,
      trust_quarantine_threshold: intake.trust_quarantine_threshold,
      rspamd_score_multiplier: intake.rspamd_score_multiplier,
      rspamd_soft_reject_penalty: intake.rspamd_soft_reject_penalty,
      rspamd_add_header_penalty: intake.rspamd_add_header_penalty,
      rspamd_reject_penalty: intake.rspamd_reject_penalty,
    },
    importance: {
      relevance_keep_high_threshold: intake.relevance_keep_high_threshold,
      relevance_keep_normal_threshold: intake.relevance_keep_normal_threshold,
    },
    relevance: {
      reply_thread_relevance_bonus: intake.reply_thread_relevance_bonus,
      known_correspondent_trust_bonus: intake.known_correspondent_trust_bonus,
    },
    routing: {
      route_priority_threshold: topic.route_priority_threshold,
      route_normal_threshold: topic.route_normal_threshold,
      route_hold_threshold: topic.route_hold_threshold,
    },
    autonomy: {
      ai_takeover_enabled: rating.ai_takeover_enabled,
      ai_takeover_min_confidence: rating.ai_takeover_min_confidence,
    },
    lean: {
      lane_a_trust_weight: rating.lane_a_trust_weight,
      lane_a_relevance_weight: rating.lane_a_relevance_weight,
      lane_b_semantic_weight: rating.lane_b_semantic_weight,
      relationship_weight: rating.relationship_weight,
      sent_volume_weight: rating.sent_volume_weight,
      thread_reciprocity_weight: rating.thread_reciprocity_weight,
    },
    read_only: {
      intake_enabled: intake.enabled,
      topic_enabled: topic.enabled,
      rating_enabled: rating.enabled,
      intake_preview_limit: intake.preview_limit,
      topic_preview_limit: topic.preview_limit,
      rating_preview_limit: rating.preview_limit,
      salvage_min_relevance: intake.salvage_min_relevance,
      allow_salvage: intake.allow_salvage,
      include_auto_generated: intake.include_auto_generated,
      embedding_provider: topic.embedding_provider,
      embedding_model: topic.embedding_model,
      embedding_version: topic.embedding_version,
      top_hat_count: topic.top_hat_count,
      cluster_margin_threshold: topic.cluster_margin_threshold,
      high_similarity_threshold: topic.high_similarity_threshold,
      high_similarity_cluster_bonus: topic.high_similarity_cluster_bonus,
      assigned_cluster_bonus: topic.assigned_cluster_bonus,
      cold_outreach_penalty: topic.cold_outreach_penalty,
      newsletter_penalty: topic.newsletter_penalty,
      low_confidence_lane_a_penalty: topic.low_confidence_lane_a_penalty,
      exclusion_penalty_weight: rating.exclusion_penalty_weight,
      sent_reference_window: rating.sent_reference_window,
      sent_reference_max_emails: rating.sent_reference_max_emails,
      sent_reference_mailbox_mode: rating.sent_reference_mailbox_mode,
      sent_reference_mailbox_id: rating.sent_reference_mailbox_id,
    },
  }
}

export const inboundEmailPresentationService = new InboundEmailPresentationService()
