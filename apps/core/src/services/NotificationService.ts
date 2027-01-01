import { calendarOccurrenceVisibleSql, seriesSlots } from './calendarOccurrenceRows'
import { createHash, randomUUID } from 'node:crypto'
import type { MailboxNoticeInput } from './IntegrationSyncFailureInfo'
import { lockWakeNotificationSource } from '../db/repositories/agentSessionEvents'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { readEmailPaymentResult } from './prepared-work/EmailPaymentFact'
import {
  isImportantNotificationToast,
  MAX_NOTIFICATION_CONTENT_TOASTS,
  NOTIFICATION_TOAST_IMPORTANCE,
  todayDecisionOptionsSchema,
  type TodayDecisionOption,
  type UiLocale,
} from '@sara/contracts'
import { applyTestObjectMarkers } from './TestObjectMarkerService'
import { OAUTH_RECONNECT_REQUIRED, OAUTH_RECONNECT_MESSAGE } from './OAuthReconnectRequired'
import { expressionBuilder, sql, type Expression, type Kysely, type SqlBool } from 'kysely'
import { providerCredentialIssueDedupeKey, providerFailureLabel } from '../ai-runtime/usage/providerKeyIssue'
import { LOCAL_MODEL_RECOVERED } from '../ai-runtime/usage/localModelProblem'
import { getDatabase } from '../config/database'
import type { Database, TaskTable, UserNotificationTable } from '../config/database'
import { ValidationError, NotFoundError, ConflictError } from '../utils/errors'
import { loadOpenTaskHumanQuestions } from './TaskWaitRecipient'
import { BELL_CONFIRM_PIPELINE_CODES, clearPendingFindings, gateBellError } from './NotificationConfirmation'
import { localizeStoredCoordinationSummary } from '../processes/earlyWarningFindings'

export interface PipelineFinding { code: string; key: string; title: string; body: string; severity?: NotificationSeverity; translations?: { en: { title: string; body: string } } }

export const NOTIFICATION_DELIVERY_PAUSE_KEY = 'notification_delivery_pause.v1'
export const NOTIFICATION_QUIET_HOURS_KEY = 'notification_quiet_hours.v1'
const MAX_DELIVERY_PAUSE_MS = 90 * 24 * 60 * 60 * 1000
const QUIET_HOURS_TOAST_MARKER = 'toast_deferred_by_quiet_hours'

export interface NotificationDeliveryPause {
  pause_until: string | null
  active: boolean
}

function canonicalUtcIso(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function parseStoredDeliveryPause(
  value: unknown,
  now: Date
): { valid: true; pauseUntil: string | null } | { valid: false } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { valid: false }
  const stored = value as Record<string, unknown>
  if (Object.keys(stored).length !== 1 || !Object.hasOwn(stored, 'pause_until')) {
    return { valid: false }
  }
  if (stored.pause_until === null) return { valid: true, pauseUntil: null }
  if (!canonicalUtcIso(stored.pause_until)) return { valid: false }
  const pauseTime = Date.parse(stored.pause_until)
  if (pauseTime > now.getTime() + MAX_DELIVERY_PAUSE_MS) return { valid: false }
  return { valid: true, pauseUntil: stored.pause_until }
}

export interface NotificationQuietHours {
  timezone: string
  start_local: string
  end_local: string
  /** Sunday=0 through Saturday=6. For overnight windows this selects the start day. */
  days_of_week: number[]
}

export interface NotificationQuietHoursState {
  quiet_hours: NotificationQuietHours | null
  active: boolean
  invalid: boolean
}

function parseLocalMinute(value: string): number {
  const [hour, minute] = value.split(':').map(Number)
  return hour! * 60 + minute!
}

function normalizeQuietHours(value: unknown): NotificationQuietHours {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('quiet_hours must be an object or null.', 'quiet_hours')
  }
  const input = value as Record<string, unknown>
  const expectedKeys = ['days_of_week', 'end_local', 'start_local', 'timezone']
  if (
    Object.keys(input).length !== expectedKeys.length ||
    !expectedKeys.every((key) => Object.hasOwn(input, key))
  ) {
    throw new ValidationError('quiet_hours has an invalid shape.', 'quiet_hours')
  }

  if (typeof input.timezone !== 'string' || !input.timezone.trim()) {
    throw new ValidationError('timezone must be a valid IANA time zone.', 'timezone')
  }
  let timezone: string
  try {
    timezone = new Intl.DateTimeFormat('en-US', { timeZone: input.timezone }).resolvedOptions()
      .timeZone
  } catch {
    throw new ValidationError('timezone must be a valid IANA time zone.', 'timezone')
  }

  const localTimePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/
  if (typeof input.start_local !== 'string' || !localTimePattern.test(input.start_local)) {
    throw new ValidationError('start_local must use 24-hour HH:mm format.', 'start_local')
  }
  if (typeof input.end_local !== 'string' || !localTimePattern.test(input.end_local)) {
    throw new ValidationError('end_local must use 24-hour HH:mm format.', 'end_local')
  }
  if (input.start_local === input.end_local) {
    throw new ValidationError('start_local and end_local must differ.', 'end_local')
  }

  if (
    !Array.isArray(input.days_of_week) ||
    input.days_of_week.length < 1 ||
    input.days_of_week.length > 7 ||
    !input.days_of_week.every(
      (day) => Number.isInteger(day) && Number(day) >= 0 && Number(day) <= 6
    ) ||
    new Set(input.days_of_week).size !== input.days_of_week.length
  ) {
    throw new ValidationError(
      'days_of_week must contain unique day numbers from 0 (Sunday) to 6 (Saturday).',
      'days_of_week'
    )
  }

  return {
    timezone,
    start_local: input.start_local,
    end_local: input.end_local,
    days_of_week: [...(input.days_of_week as number[])].sort((a, b) => a - b),
  }
}

function parseStoredQuietHours(
  value: unknown
): { valid: true; quietHours: NotificationQuietHours | null } | { valid: false } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { valid: false }
  const stored = value as Record<string, unknown>
  if (
    Object.keys(stored).length !== 2 ||
    stored.version !== 1 ||
    !Object.hasOwn(stored, 'quiet_hours')
  ) {
    return { valid: false }
  }
  if (stored.quiet_hours === null) return { valid: true, quietHours: null }
  try {
    return { valid: true, quietHours: normalizeQuietHours(stored.quiet_hours) }
  } catch {
    return { valid: false }
  }
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

/**
 * Evaluate the current instant as a wall-clock time in the user's zone. This avoids converting
 * recurring windows to UTC deadlines: both occurrences of a repeated fall-back time have the
 * same policy result, and a spring-forward gap simply has no local instants to evaluate.
 */
function isQuietHoursActive(policy: NotificationQuietHours, now: Date): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: policy.timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(now)
    .reduce<Record<string, string>>((result, part) => {
      if (part.type !== 'literal') result[part.type] = part.value
      return result
    }, {})
  const day = WEEKDAY_INDEX[parts.weekday || '']
  if (day === undefined) return false
  const localMinute =
    Number(parts.hour) * 60 +
    Number(parts.minute) +
    (Number(parts.second) + now.getUTCMilliseconds() / 1000) / 60
  const start = parseLocalMinute(policy.start_local)
  const end = parseLocalMinute(policy.end_local)
  const selectedDays = new Set(policy.days_of_week)

  if (start < end) {
    return selectedDays.has(day) && localMinute >= start && localMinute < end
  }

  // Overnight windows belong to the day on which they start, including after midnight.
  const previousDay = (day + 6) % 7
  return (
    (selectedDays.has(day) && localMinute >= start) ||
    (selectedDays.has(previousDay) && localMinute < end)
  )
}

export type NotificationSeverity = UserNotificationTable['severity']
export type NotificationOrigin = 'acceptance' | 'lane_test'
export type NotificationListState = 'active' | 'unread' | 'all' | 'toast_pending' | 'issues' | 'test' | 'new'

type NotificationListInput = {
  tenantId: string
  userId: string
  state?: NotificationListState
  limit?: number
  cursor?: string | null
  type?: string
  displayLocale?: UiLocale
}

/** One provenance policy for every writer; never derive origin from display text. */
function notificationDelivery(input: { origin?: NotificationOrigin; metadata?: Record<string, unknown> }) {
  const origin = input.origin ?? input.metadata?.origin
  return {
    suppressed: origin === 'lane_test',
    quiet: origin === 'acceptance',
    metadata: origin === 'acceptance' ? { ...input.metadata, origin } : (input.metadata ?? {}),
  }
}

const notificationExpr = expressionBuilder<Pick<Database, 'user_notification'>, 'user_notification'>()
const quietHoursToastKey = sql.lit(QUIET_HOURS_TOAST_MARKER)
const isDeferredQuietHoursToast = sql<SqlBool>`(metadata->${quietHoursToastKey} IS NOT DISTINCT FROM 'true'::jsonb)`

// Historical display classification, including Owner D6. Execution provenance is separate.
const isOrdinaryNotification = sql<SqlBool>`(metadata->>'origin' IS DISTINCT FROM 'acceptance'
    AND metadata->>'legacy_test' IS DISTINCT FROM 'true'
    AND left(coalesce(title,''),5) <> 'TEST '
    AND NOT EXISTS (SELECT 1 FROM public.test_object_marker marker
      WHERE marker.tenant_id=user_notification.tenant_id
        AND marker.object_ref='notification:'||user_notification.id::text))`

function isVisibleTest(ordinary: Expression<SqlBool> = isOrdinaryNotification) {
  return notificationExpr.and([notificationExpr.not(ordinary), notificationExpr('dismissed_at', 'is', null)])
}

/** Exact server-bound consumers of a single owner question. */
export interface SaraDecisionOrigin {
  session_id: string
  run_id: string
  step_id: string
  thread_id: string | null
  source_ref: string | null
}

function formatSaraDecisionReply(question: string | null, answer: string, prepared = false): string {
  if (prepared) return ['[Verified human selection. No further action authorized.]', question, answer].filter(Boolean).join('\n')
  return '[Authenticated user answer to an internal SARA question. This records the answer and grants no external action authority.]\n' +
    JSON.stringify({ ...(question ? { question } : {}), answer })
}

export interface UserNotificationDTO {
  id: string
  tenant_id: string
  user_id: string
  user_profile_id: string | null
  type: string
  severity: NotificationSeverity
  title: string
  body: string | null
  href: string | null
  entity_type: string | null
  entity_id: string | null
  metadata: Record<string, any>
  is_test?: boolean
  test_marker_reason?: string
  dedupe_key: string
  read_at: string | null
  dismissed_at: string | null
  resolved_at: string | null
  toast_shown_at: string | null
  created_at: string
  updated_at: string
}

interface RecipientProfile {
  id: string
  user_id: string
  display_name: string | null
  full_name: string | null
  email: string | null
}

function toDto(row: UserNotificationTable): UserNotificationDTO {
  return {
    ...row,
    title: row.type === 'provider.key_issue' ? row.title.replace(/: provider problem$/, ': Anbieterproblem') : row.title,
    read_at: row.read_at?.toISOString() ?? null,
    dismissed_at: row.dismissed_at?.toISOString() ?? null,
    resolved_at: row.resolved_at?.toISOString() ?? null,
    toast_shown_at: row.toast_shown_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  }
}

function normalizeBody(value: string | null | undefined, maxLength = 220): string | null {
  const trimmed = (value || '').replace(/\s+/g, ' ').trim()
  if (!trimmed) return null
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}...` : trimmed
}

function getIntegrationErrorClass(error: Record<string, any> | null | undefined): string {
  // Exhausted retries describe a stopped sync, even if the retained provider prose names auth.
  if (error?.code === 'MAX_ATTEMPTS_EXCEEDED') return 'sync_stopped'
  if (error?.code === OAUTH_RECONNECT_REQUIRED) return 'invalid_grant'
  if (error?.code === 'GOOGLE_CALENDAR_SYNC_FAILED') return 'calendar_sync'
  const raw = JSON.stringify(error || {}).toLowerCase()
  if (raw.includes('invalid_grant')) return 'invalid_grant'
  if (raw.includes('interaction_required')) return 'interaction_required'
  if (raw.includes('consent_required')) return 'consent_required'
  if (raw.includes('refresh token') || raw.includes('refresh_token')) return 'refresh_token'
  if (raw.includes('revoked')) return 'revoked'
  if (raw.includes('expired')) return 'expired'
  if (raw.includes('aadsts70008')) return 'aadsts70008'
  if (raw.includes('aadsts700082')) return 'aadsts700082'
  if (raw.includes('aadsts65001')) return 'aadsts65001'
  if (raw.includes('redirect_uri') || raw.includes('client_secret') || raw.includes('client_id')) {
    return 'oauth_config'
  }
  return 'sync_error'
}

function isActionableIntegrationError(error: Record<string, any> | null | undefined): boolean {
  const errorClass = getIntegrationErrorClass(error)
  if (errorClass !== 'sync_error') return true
  const raw = JSON.stringify(error || {}).toLowerCase()
  return raw.includes('authentication') || raw.includes('unauthorized') || raw.includes('oauth')
}

/**
 * The shape of a notification the product calls an "issue": something that is wrong and that the
 * reader has to act on.
 *
 * Deliberately wider than `type = 'integration.issue'`. The Issues tab is named for the reader's
 * question — "what is broken?" — not for one producer's type string, and the next producer to raise
 * an ongoing error from another producer must remain visible here. Completed artifact and
 * presentation outcomes are results instead (decided 2026-10-26).
 */
function isIssueShaped() {
  const eb = notificationExpr
  // A completed artifact or presentation is a result to inspect, including partial/failed output.
  // Its severity must not turn it into a permanently active infrastructure problem.
  return eb.and([
    eb('type', 'not in', ['audio_presentation.finished', 'result.ready']),
    eb.or([eb('type', '=', 'integration.issue'), eb('severity', 'in', ['error', 'warning'])]),
  ])
}

function toTime(value: unknown): number | null {
  if (!value) return null
  const time = new Date(value as string | Date).getTime()
  return Number.isFinite(time) ? time : null
}

/**
 * The integration issues Today may still state as present facts: at most one per account (the
 * newest), and none whose account has synced successfully since the issue was last raised.
 * Measured 2026-10-01: Google listed twice for one account (two error classes, two rows), and
 * both accounts still listed after a successful reconnect and sync.
 */
export function selectCurrentIntegrationIssues<
  T extends {
    entity_id?: string | null
    metadata?: any
    updated_at?: unknown
    created_at?: unknown
  },
>(
  rows: T[],
  accounts: Array<{ id: string; last_delta_sync_at?: unknown; last_full_sync_at?: unknown }>,
  limit = 5
): T[] {
  const lastSuccessByAccount = new Map<string, number>()
  for (const account of accounts) {
    const times = [toTime(account.last_delta_sync_at), toTime(account.last_full_sync_at)].filter(
      (time): time is number => time !== null
    )
    if (times.length > 0) lastSuccessByAccount.set(account.id, Math.max(...times))
  }

  const newestFirst = [...rows].sort(
    (a, b) =>
      (toTime(b.updated_at) ?? toTime(b.created_at) ?? 0) -
      (toTime(a.updated_at) ?? toTime(a.created_at) ?? 0)
  )
  const seen = new Set<string>()
  const selected: T[] = []
  for (const row of newestFirst) {
    const accountId = row.metadata?.account_id ?? row.entity_id ?? null
    if (accountId) {
      if (seen.has(accountId)) continue
      seen.add(accountId)
      const raisedAt = toTime(row.updated_at) ?? toTime(row.created_at)
      const lastSuccess = lastSuccessByAccount.get(accountId)
      if (raisedAt !== null && lastSuccess !== undefined && lastSuccess > raisedAt) continue
    }
    selected.push(row)
    if (selected.length >= limit) break
  }
  return selected
}

/** Decided 2026-10-26: current conditions only; resolved history stays in All. */
function isOpenIssue() {
  return notificationExpr.and([isIssueShaped(), notificationExpr('resolved_at', 'is', null)])
}

function isBellIssue(ordinary: Expression<SqlBool> = isOrdinaryNotification) {
  return notificationExpr.and([ordinary, notificationExpr('dismissed_at', 'is', null), isOpenIssue()])
}

function applyOpenIssueFilter(query: any) {
  return query.where(isBellIssue())
}

/** Results stay in All; reading them or waiting seven days ends their active delivery.
 * Do not rewrite read results to resolved: marking a recent result unread must still work.
 */
function isActiveResult(ordinary: Expression<SqlBool> = isOrdinaryNotification) {
  const eb = notificationExpr
  const recent = eb('created_at', '>', sql<Date>`now() - interval '7 days'`)
  return eb.and([
    ordinary,
    eb.or([eb('type', '!=', 'sara.info'), sql<boolean>`metadata->>'question_key' IS NOT NULL`,
      sql<boolean>`(entity_type = 'integration_sync_episode' AND severity IN ('warning', 'error'))`, recent]),
    eb.or([
      eb('type', 'not in', ['audio_presentation.finished', 'result.ready']),
      eb.and([eb('read_at', 'is', null), recent]),
    ]),
  ])
}

function applyActiveResultFilter(query: any) {
  return query.where(isActiveResult())
}

function isActiveNotification(ordinary: Expression<SqlBool> = isOrdinaryNotification) {
  const eb = notificationExpr
  return eb.and([isActiveResult(ordinary), eb('dismissed_at', 'is', null), eb('resolved_at', 'is', null)])
}

function isToastPending(ordinary: Expression<SqlBool> = isOrdinaryNotification) {
  return notificationExpr.and([isActiveNotification(ordinary), notificationExpr('toast_shown_at', 'is', null)])
}

/**
 * Unread = never read, not dismissed, and either unresolved or still an open issue.
 *
 * The `resolved_at` exemption is the same rule seen from the bell: an auto-resolve must not be able
 * to silently clear a red badge for a warning the reader never saw. Informational notifications
 * (`task.review_ready` and friends) keep resolving away quietly, because they are not issue-shaped.
 * Pipeline findings, provider and integration issues are exceptions: measured recovery closes the active
 * problem even when unread; the complete history remains available through state=all.
 */
function isUnreadNotification(ordinary: Expression<SqlBool> = isOrdinaryNotification) {
  const eb = notificationExpr
  return eb.and([
    isActiveResult(ordinary),
    eb('read_at', 'is', null),
    eb.or([
      eb('type', 'not in', ['pipeline.stalled', 'provider.key_issue', 'integration.issue', 'provider.fallback', 'workplanner.needs_attention', 'routine.delete_requested']),
      eb('resolved_at', 'is', null),
    ]),
    eb.or([sql<boolean>`entity_type IS DISTINCT FROM 'integration_sync_episode'`, eb('resolved_at', 'is', null)]),
    eb('dismissed_at', 'is', null),
    eb.or([eb('resolved_at', 'is', null), isIssueShaped()]),
  ])
}

/** The bell's second section is the unread set minus the exact current-issue set. */
function isNewResult(ordinary: Expression<SqlBool> = isOrdinaryNotification) {
  return notificationExpr.and([isUnreadNotification(ordinary), notificationExpr.not(isOpenIssue())])
}

/** One open integration issue, as structured facts rather than prose. */
export interface OpenIntegrationIssueDTO {
  id: string
  account_id: string | null
  provider: string | null
  account_email: string | null
  error_class: string | null
  href: string | null
  read_at: string | null
  created_at: string
}

const ROUTINE_FAILURE_REASONS = {
  missed: 'Der geplante Zyklus wurde verpasst.',
  overlapping: 'Der Zyklus wurde übersprungen, weil die Routine noch lief.',
  toolMissing: 'Ein benötigtes Werkzeug ist nicht angegeben.',
  toolFailed: 'Ein benötigtes Werkzeug konnte nicht ausgeführt werden.',
  stepUnsupported: 'Ein benötigter Arbeitsschritt kann noch nicht ausgeführt werden.',
  stepMissing: 'Ein benötigter Arbeitsschritt wurde nicht gefunden.',
  needsInput: 'Die Routine braucht deine Freigabe oder eine weitere Angabe.',
  principalMissing: 'Der Auftraggeber der Routine konnte nicht bestimmt werden.',
  limitReached: 'Die Routine hat zu viele Arbeitsschritte benötigt und wurde angehalten.',
  decisionFailed: 'Die Auswertung durch den Mitarbeiter konnte nicht abgeschlossen werden.',
  executionFailed: 'Die Routine konnte wegen eines Ausführungsfehlers nicht abgeschlossen werden.',
  agentFailed: 'The employee could not finish the routine.',
  agentStalled: 'The run did not finish.',
  cannotYet: 'A routine cannot do this yet.',
} as const

type RoutineFailureReason = keyof typeof ROUTINE_FAILURE_REASONS

/** Stable execution codes determine copy; raw error prose is never classified or displayed. */
function routineFailureReason(error: unknown): RoutineFailureReason {
  const failure = error && typeof error === 'object' && !Array.isArray(error)
    ? error as Record<string, unknown> : {}
  if (failure.cycle_status === 'verpasst') return 'missed'
  if (failure.cycle_status === 'übersprungen') return 'overlapping'
  switch (failure.code) {
    case 'WORKFLOW_NODE_INVALID': return 'toolMissing'
    case 'WORKFLOW_TOOL_EXECUTION_EXCEPTION':
    case 'WORKFLOW_TOOL_EXECUTION_FAILED':
    case 'WORKFLOW_AUTO_APPROVAL_FAILED':
    case 'WORKFLOW_AUTO_APPROVAL_EXCEPTION': return 'toolFailed'
    case 'WORKFLOW_NODE_UNSUPPORTED': return 'stepUnsupported'
    case 'WORKFLOW_NODE_NOT_FOUND': return 'stepMissing'
    case 'WORKFLOW_BLOCKED_NEEDS_INPUT': return 'needsInput'
    case 'WORKFLOW_RUN_USER_REQUIRED': return 'principalMissing'
    case 'WORKFLOW_RUNTIME_GUARD': return 'limitReached'
    case 'WORKFLOW_AI_DECIDE_FAILED': return 'decisionFailed'
    case 'WORKFLOW_AGENT_RUN_FAILED': return 'agentFailed'
    case 'WORKFLOW_AGENT_RUN_STALLED': return 'agentStalled'
    case 'WORKFLOW_AGENT_RUN_CANNOT_YET': return 'cannotYet'
    default: return 'executionFailed'
  }
}

export class NotificationService {
  constructor(private readonly db = getDatabase()) {}

  private async testMarkedDtos(tenantId: string, rows: UserNotificationTable[]): Promise<UserNotificationDTO[]> {
    const marked = await applyTestObjectMarkers(this.db,tenantId,rows,row=>`notification:${row.id}`)
    return marked.map(row => ({...toDto(row),is_test:row.is_test,
      ...(row.test_marker_reason?{test_marker_reason:row.test_marker_reason}:{}),
      metadata:{...row.metadata,is_test:row.is_test,
        ...(row.test_marker_reason?{test_marker_reason:row.test_marker_reason}:{})}}))
  }

  /** Resolve only the explicit server-owned producing run; lookup failures use each caller's notification error path. */
  async getSourceRunOrigin(input: { tenantId: string; sourceRunId?: string | null; origin?: NotificationOrigin }): Promise<NotificationOrigin | undefined> {
    if (!input.sourceRunId) return input.origin
    const run = await agentSessionRepository.readNotificationSourceRunSnapshot(agentSessionRepository.agentSessionScope(input.tenantId, this.db), input.sourceRunId)
    // An unreadable explicit producer is not evidence of an unmarked Owner run.
    if (!run) throw new Error('NOTIFICATION_SOURCE_RUN_UNAVAILABLE')
    const origin = run.tool_scope_snapshot_json?.origin
    return origin === 'acceptance' || origin === 'lane_test' ? origin : undefined
  }

  /** Existing notification keys carry one current warning, preserving dismissal/read/toast on repeats. */
  async syncPipelineFindings(input: {
    scope: 'platform' | 'workspace'
    environment: string
    tenantId?: string
    /** Server-owned recipient restriction for the private host early warnings. */
    recipientUserId?: string
    findings: PipelineFinding[]
    measuredCodes: string[]
    measuredKeys?: string[]
  }): Promise<void> {
    if (input.scope === 'workspace' && !input.tenantId) throw new Error('Pipeline workspace scope requires a tenant')
    const recipients = input.scope === 'platform'
      ? (await sql<{ id: string; tenant_id: string; user_id: string; language: string | null }>`
          SELECT DISTINCT ON (p.user_id) p.id,p.tenant_id,p.user_id,p.language FROM user_profiles p
          JOIN platform_admins a ON a.user_id=p.user_id WHERE p.tenant_id IS NOT NULL
          ORDER BY p.user_id,p.created_at,p.id`.execute(this.db)).rows
      : (await sql<{ id: string; tenant_id: string; user_id: string; language: string | null }>`
          SELECT p.id,p.tenant_id,p.user_id,p.language FROM user_profiles p
          WHERE p.tenant_id=${input.tenantId}::uuid AND p.user_id IS NOT NULL
            AND (EXISTS(SELECT 1 FROM user_roles r WHERE r.tenant_id=p.tenant_id AND r.user_id=p.user_id AND r.role='admin')
              OR (NOT EXISTS(SELECT 1 FROM user_roles r WHERE r.tenant_id=p.tenant_id AND r.user_id=p.user_id) AND p.role IN('admin','owner')))
        `.execute(this.db)).rows
    const now = new Date()
    for (const recipient of recipients.filter((row) => !input.recipientUserId || row.user_id === input.recipientUserId)) {
      for (const item of input.findings) {
        const text = recipient.language?.toLowerCase().startsWith('en') ? item.translations?.en ?? item : item
        const dedupeKey = `pipeline.stalled:${input.environment}:${input.scope}:${item.key}`
        // Confirm-before-bell: single-sample findings must persist past the wait (10 min) first.
        if (BELL_CONFIRM_PIPELINE_CODES.has(item.code) && (await gateBellError(this.db, {
          source: 'pipeline_finding', tenantId: recipient.tenant_id, userId: recipient.user_id,
          causeKey: dedupeKey, title: item.title, titleEn: item.translations?.en.title, href: '/automations',
          cond: { kind: 'finding', code: item.code, finding_key: item.key, scope: input.scope, environment: input.environment },
        })).action === 'hold') continue
        const changed = await this.db.insertInto('user_notification').values({
          id: crypto.randomUUID(), tenant_id: recipient.tenant_id, user_id: recipient.user_id,
          user_profile_id: recipient.id, type: 'pipeline.stalled', severity: item.severity ?? 'error',
          title: text.title, body: text.body, href: '/automations', entity_type: null, entity_id: null,
          dedupe_key: dedupeKey,
          metadata: { environment: input.environment, scope: input.scope, code: item.code, finding_key: item.key },
          read_at: null, dismissed_at: null, resolved_at: null, toast_shown_at: null, created_at: now, updated_at: now,
        }).onConflict((oc) => oc.columns(['tenant_id','user_id','dedupe_key']).doUpdateSet({
          title: text.title, body: text.body, severity: item.severity ?? 'error',
          // ON CONFLICT locks the existing row. Reopening raises the bell entry again;
          // a popup is new only when severity increases, never merely because it reopened.
          metadata: sql`CASE WHEN user_notification.resolved_at IS NOT NULL
            THEN user_notification.metadata || jsonb_build_object('reopened_at', ${now.toISOString()}::text)
            ELSE user_notification.metadata END || CASE WHEN
              array_position(ARRAY['info','success','warning','error'], ${item.severity ?? 'error'}::text)
                > array_position(ARRAY['info','success','warning','error'], user_notification.severity::text)
              THEN jsonb_build_object('toast_event_at', ${now.toISOString()}::text) ELSE '{}'::jsonb END`,
          read_at: sql`CASE WHEN user_notification.resolved_at IS NOT NULL THEN NULL ELSE user_notification.read_at END`,
          dismissed_at: sql`CASE WHEN user_notification.resolved_at IS NOT NULL THEN NULL ELSE user_notification.dismissed_at END`,
          toast_shown_at: sql`CASE WHEN
            array_position(ARRAY['info','success','warning','error'], ${item.severity ?? 'error'}::text)
              > array_position(ARRAY['info','success','warning','error'], user_notification.severity::text)
            THEN NULL ELSE user_notification.toast_shown_at END`,
          resolved_at: null, updated_at: now,
        }).where(sql<boolean>`(user_notification.resolved_at IS NOT NULL
          OR user_notification.title IS DISTINCT FROM excluded.title
          OR user_notification.body IS DISTINCT FROM excluded.body
          OR user_notification.severity IS DISTINCT FROM excluded.severity)`))
          .returning(['tenant_id', 'user_id']).execute()
        // An unchanged open finding is an observation, not new Today content.
        await this.markTodayDirty(changed)
      }
    }
    await clearPendingFindings(this.db, {
      scope: input.scope, environment: input.environment, tenantId: input.tenantId, recipientUserId: input.recipientUserId,
      presentKeys: new Set(input.findings.map(item => item.key)), measuredCodes: input.measuredCodes, measuredKeys: input.measuredKeys ?? [], now,
    })
    // Unknown measurements never claim recovery. A configured-off source is a measured absence.
    const measured = []
    if (input.measuredCodes.length) measured.push(sql<boolean>`metadata->>'code' IN (${sql.join(input.measuredCodes)})`)
    if (input.measuredKeys?.length) measured.push(sql<boolean>`metadata->>'finding_key' IN (${sql.join(input.measuredKeys)})`)
    if (measured.length === 0) return
    let resolved = this.db.updateTable('user_notification').set({ resolved_at: now, updated_at: now })
      .where('type', '=', 'pipeline.stalled').where('resolved_at', 'is', null)
      .where(sql<boolean>`metadata->>'scope'=${input.scope}`)
      .where(sql<boolean>`metadata->>'environment'=${input.environment}`)
      .where(sql<boolean>`(${sql.join(measured, sql` OR `)})`)
    if (input.scope === 'workspace') resolved = resolved.where('tenant_id', '=', input.tenantId!)
    if (input.recipientUserId) resolved = resolved.where('user_id', '=', input.recipientUserId)
    if (input.findings.length) resolved = resolved.where('dedupe_key', 'not in', input.findings.map((item) => `pipeline.stalled:${input.environment}:${input.scope}:${item.key}`))
    const changed = await resolved.returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  /** Reconcile existing notifications against their exact same-tenant business object.
   * Event/deadline infos expire from typed source facts or a published C `past` verdict.
   * No age/text heuristic, new model call or source write; All keeps the original result.
   */
  async resolveFinishedConditions(tenantId: string, userId?: string): Promise<void> {
    // The tenant-wide sweep can span several owners. Use only their open
    // notification references as candidates, then recheck each slot at UPDATE.
    const { rows: calendarOwners } = await sql<{ user_id: string; ids: string[] }>`
      SELECT user_id, array_agg(DISTINCT entity_id) AS ids FROM public.user_notification
      WHERE tenant_id=${tenantId}::uuid AND (${userId ?? null}::uuid IS NULL OR user_id=${userId ?? null}::uuid)
        AND type='sara.info' AND entity_type='calendar_event' AND metadata->>'question_key' IS NULL
        AND resolved_at IS NULL AND dismissed_at IS NULL AND substr(entity_id::text,15,1)='5'
      GROUP BY user_id`.execute(this.db)
    const virtual = calendarOwners.map(owner =>
      seriesSlots({ tenantId, userId: owner.user_id }, { ids: owner.ids }))
    const events = sql`(SELECT stored.* FROM public.calendar_event stored WHERE stored.tenant_id=${tenantId}::uuid
      AND ${calendarOccurrenceVisibleSql('stored')}
      ${virtual.length ? sql`UNION ALL ${sql.join(virtual, sql` UNION ALL `)}` : sql``})`
    const changed = await sql<{ tenant_id: string; user_id: string }>`
      WITH today_payload AS MATERIALIZED (
        SELECT tenant_id, user_id, payload#>'{system_c,history}' AS history, payload#>'{system_c,sections}' AS sections
        FROM public.lagebild_section
        WHERE tenant_id = ${tenantId}::uuid
          AND (${userId ?? null}::uuid IS NULL OR user_id = ${userId ?? null}::uuid)
          AND section = 'today' AND payload#>>'{system_c,version}' = '1'
      ), inactive_mailbox_receipts AS (
        SELECT notice.id FROM user_notification notice
        WHERE notice.tenant_id = ${tenantId}::uuid
          AND (${userId ?? null}::uuid IS NULL OR notice.user_id = ${userId ?? null}::uuid)
          AND notice.type = 'sara.info' AND notice.entity_type = 'integration_sync_episode'
          AND (notice.resolved_at IS NULL OR notice.metadata#>>'{brief_state,action}' = 'done')
          AND notice.metadata->>'mailbox_ended' IS DISTINCT FROM 'true'
          AND NOT EXISTS (
            SELECT 1 FROM public.integration_account mailbox
            WHERE mailbox.tenant_id = notice.tenant_id AND mailbox.user_id = notice.user_id
              AND mailbox.id::text = notice.metadata#>>'{provenance,account_id}'
              AND mailbox.status = 'active' AND mailbox.deleted_at IS NULL AND mailbox.heartbeat_sync_enabled
              AND (mailbox.provider = 'imap' OR mailbox.enabled_products->>'mail' = 'true')
          )
      )
      UPDATE user_notification AS n
      SET resolved_at = coalesce(n.resolved_at, now()), updated_at = now(),
          metadata = CASE WHEN n.id IN (SELECT id FROM inactive_mailbox_receipts)
            THEN n.metadata || '{"mailbox_ended":true}'::jsonb ELSE n.metadata END
      WHERE n.tenant_id = ${tenantId}::uuid
        AND (${userId ?? null}::uuid IS NULL OR n.user_id = ${userId ?? null}::uuid)
        AND (n.id IN (SELECT id FROM inactive_mailbox_receipts)
          OR (n.resolved_at IS NULL AND n.dismissed_at IS NULL AND (
          (n.type = 'audio_presentation.finished' AND (
            n.created_at <= now() - interval '7 days'
            OR (n.severity IN ('error', 'warning') AND EXISTS (
              SELECT 1 FROM ai_knowledge_job AS job
              WHERE job.tenant_id = n.tenant_id AND job.id::text = n.metadata->>'job_id'
                AND job.job_type = 'audio_presentation' AND job.status = 'done'
            ))
          ))
          OR (n.type = 'company.setup_finished' AND n.severity IN ('error', 'warning') AND EXISTS (
            SELECT 1 FROM task AS linked_task
            WHERE linked_task.tenant_id = n.tenant_id
              AND linked_task.id::text = n.metadata->>'task_id'
              AND linked_task.status IN ('done', 'cancelled')
          ))
          OR (n.type = 'workplanner.needs_attention' AND EXISTS (
            SELECT 1 FROM workplanner_run AS linked_run
            WHERE linked_run.tenant_id = n.tenant_id AND linked_run.id::text = n.metadata->>'workplanner_run_id'
              AND (linked_run.status IN ('completed', 'cancelled')
                OR linked_run.metrics_json #>> '{chat_handoff_recovery,state}' IS DISTINCT FROM 'needs_attention'
                OR EXISTS (SELECT 1 FROM evidence_research_run AS report
                  WHERE report.tenant_id = linked_run.tenant_id AND report.workplanner_run_id = linked_run.id
                    AND report.final_message_id IS NOT NULL))
          ))
          OR (n.type = 'sara.info' AND n.entity_type IS DISTINCT FROM 'integration_sync_episode' AND n.metadata->>'question_key' IS NULL AND (
            EXISTS (SELECT 1 FROM ${events} info_event
              LEFT JOIN public.calendar_settings info_calendar ON info_calendar.tenant_id=info_event.tenant_id
                AND info_calendar.user_id=info_event.user_id
              WHERE n.entity_type='calendar_event' AND info_event.id=n.entity_id
                AND info_event.tenant_id=n.tenant_id AND info_event.user_id=n.user_id
                AND info_event.deleted_at IS NULL
                AND ((NOT info_event.is_all_day AND info_event.end_time<=now())
                  OR (info_event.is_all_day AND coalesce(info_event.end_date,info_event.start_date)
                    < (now() AT TIME ZONE coalesce(info_calendar.timezone,'UTC'))::date)))
            OR EXISTS (SELECT 1 FROM public.task info_task
              WHERE n.entity_type='task' AND info_task.id=n.entity_id
                AND info_task.tenant_id=n.tenant_id AND info_task.deleted_at IS NULL
                AND info_task.due_date<=now())
            OR EXISTS (SELECT 1 FROM public.email_message_assessment info_assessment
              WHERE info_assessment.tenant_id=n.tenant_id AND info_assessment.user_id=n.user_id
                AND info_assessment.info_notification_id=n.id AND info_assessment.status='complete'
                AND info_assessment.due_at<=now())
            OR EXISTS (SELECT 1 FROM today_payload info_today
              CROSS JOIN LATERAL jsonb_array_elements(coalesce(info_today.history,'[]'::jsonb)) info_history
              WHERE info_today.tenant_id=n.tenant_id AND info_today.user_id=n.user_id
                AND info_history->>'reason_code'='past'
                -- Only the exact admitted notification, never an incidental linked source.
                AND info_history->'primary_refs' @> jsonb_build_array('notification:'||n.id::text)
                AND NOT EXISTS (
                  SELECT 1 FROM jsonb_each(coalesce(info_today.sections,'{}'::jsonb)) info_section
                  CROSS JOIN LATERAL jsonb_array_elements(coalesce(info_section.value->'matters','[]'::jsonb)) info_matter
                  WHERE info_matter->'primary_refs' @> jsonb_build_array('notification:'||n.id::text)))
          ))
          OR (n.type = 'result.ready' AND n.created_at <= now() - interval '7 days')
        )))
      RETURNING n.tenant_id, n.user_id
    `.execute(this.db)
    await this.markTodayDirty(changed.rows)
  }

  async listForUser(input: NotificationListInput): Promise<{ notifications: UserNotificationDTO[]; next_cursor: string | null }> {
    await this.resolveFinishedConditions(input.tenantId, input.userId)
    if (input.state === 'toast_pending') {
      const [pause, quietHours] = await Promise.all([
        this.getDeliveryPause(input.tenantId, input.userId),
        this.getQuietHours(input.tenantId, input.userId),
      ])
      if (pause.active || quietHours.active) return { notifications: [], next_cursor: null }
    }
    return this.readNotificationPage(input)
  }

  private async readNotificationPage(input: NotificationListInput, filter?: Expression<SqlBool>) {
    const limit = Math.min(Math.max(input.limit || 30, 1), 100)
    const state = input.state || 'active'
    // A repeated measurement or acknowledgement must not change the warning's position.
    // Keep creation history intact and order pipeline warnings by their latest reopening.
    // Pending toasts retain their existing creation order.
    const orderTime = state === 'toast_pending' ? sql<Date>`created_at`
      : sql<Date>`CASE WHEN type = 'pipeline.stalled'
          THEN COALESCE((metadata->>'reopened_at')::timestamptz, created_at)
          ELSE created_at END`

    let query: any = this.db
      .selectFrom('user_notification')
      .selectAll()
      .select(orderTime.as('notification_order_at'))
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)

    if (input.type) query = query.where('type', '=', input.type)
    if (filter) query = query.where(filter)

    if (state === 'active') {
      query = query.where(isActiveNotification())
    } else if (state === 'unread') {
      query = query.where(isUnreadNotification())
    } else if (state === 'toast_pending') {
      query = query.where(isToastPending())
    } else if (state === 'issues') {
      query = applyOpenIssueFilter(query)
    } else if (state === 'test') {
      query = query.where(isVisibleTest())
    } else if (state === 'new') {
      query = query.where(isNewResult())
    }

    if (input.cursor) {
      const [orderedAt, id] = input.cursor.split('|')
      if (orderedAt && id) {
        // Pending toasts are delivered oldest-first; every other list is newest-first.
        // Existing timestamp|id cursors remain timestamp boundaries; refresh page one
        // to see warnings reopened above a previously issued cursor.
        query = query.where(
          state === 'toast_pending'
            ? sql`(${orderTime}, id) > (${orderedAt}::timestamptz, ${id}::uuid)`
            : sql`(${orderTime}, id) < (${orderedAt}::timestamptz, ${id}::uuid)`
        )
      }
    }

    const rows = await query
      .orderBy(orderTime, state === 'toast_pending' ? 'asc' : 'desc')
      .orderBy('id', state === 'toast_pending' ? 'asc' : 'desc')
      .limit(limit + 1)
      .execute()

    const page = rows.slice(0, limit) as (UserNotificationTable & { notification_order_at: Date })[]
    const last = page[page.length - 1]
    const notifications=await this.testMarkedDtos(input.tenantId,page.map(({notification_order_at,...row})=>row))
    const locale = input.displayLocale
    return {
      notifications: locale ? notifications.map(row => {
        if (row.type !== 'pipeline.stalled'
          || row.dedupe_key !== 'pipeline.stalled:demo:workspace:coordination-state-age:z00'
          || row.metadata?.code !== 'coordination_state_age') return row
        const localized = localizeStoredCoordinationSummary(row.title, row.body, locale)
        return localized ? { ...row, ...localized } : row
      }) : notifications,
      next_cursor:
        rows.length > limit && last ? `${last.notification_order_at.toISOString()}|${last.id}` : null,
    }
  }

  async getDeliveryPause(tenantId: string, userId: string): Promise<NotificationDeliveryPause> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('key', '=', NOTIFICATION_DELIVERY_PAUSE_KEY)
      .executeTakeFirst()

    if (!row) return { pause_until: null, active: false }
    const parsed = parseStoredDeliveryPause(row.value, new Date())
    if (!parsed.valid) {
      // Corrupt policy is recoverable through PATCH, but must fail closed for toast delivery.
      return { pause_until: null, active: true }
    }
    return {
      pause_until: parsed.pauseUntil,
      active: parsed.pauseUntil !== null && Date.parse(parsed.pauseUntil) > Date.now(),
    }
  }

  async setDeliveryPause(
    tenantId: string,
    userId: string,
    pauseUntil: string | null
  ): Promise<NotificationDeliveryPause> {
    if (pauseUntil !== null) {
      const now = Date.now()
      if (
        !canonicalUtcIso(pauseUntil) ||
        Date.parse(pauseUntil) <= now ||
        Date.parse(pauseUntil) > now + MAX_DELIVERY_PAUSE_MS
      ) {
        throw new ValidationError(
          'pause_until must be a canonical UTC ISO timestamp within the next 90 days.',
          'pause_until'
        )
      }
    }

    const now = new Date()
    const value = { pause_until: pauseUntil }
    await this.db
      .insertInto('user_settings')
      .values({
        tenant_id: tenantId,
        user_id: userId,
        key: NOTIFICATION_DELIVERY_PAUSE_KEY,
        value,
        is_encrypted: false,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'key']).doUpdateSet({ value, updated_at: now })
      )
      .execute()

    return {
      pause_until: pauseUntil,
      active: pauseUntil !== null && Date.parse(pauseUntil) > now.getTime(),
    }
  }

  async getQuietHours(tenantId: string, userId: string, at?: Date): Promise<NotificationQuietHoursState> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('key', '=', NOTIFICATION_QUIET_HOURS_KEY)
      .executeTakeFirst()

    if (!row) return { quiet_hours: null, active: false, invalid: false }
    const parsed = parseStoredQuietHours(row.value)
    if (!parsed.valid) {
      // Corrupt recurring policy fails closed for popups, while PATCH null remains a recovery path.
      return { quiet_hours: null, active: true, invalid: true }
    }

    return {
      quiet_hours: parsed.quietHours,
      active: parsed.quietHours !== null && isQuietHoursActive(parsed.quietHours, at ?? new Date()),
      invalid: false,
    }
  }

  async setQuietHours(
    tenantId: string,
    userId: string,
    quietHours: unknown
  ): Promise<NotificationQuietHoursState> {
    const normalized = quietHours === null ? null : normalizeQuietHours(quietHours)
    const now = new Date()
    const value = { version: 1, quiet_hours: normalized }

    await this.db
      .insertInto('user_settings')
      .values({
        tenant_id: tenantId,
        user_id: userId,
        key: NOTIFICATION_QUIET_HOURS_KEY,
        value,
        is_encrypted: false,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'key']).doUpdateSet({ value, updated_at: now })
      )
      .execute()

    return {
      quiet_hours: normalized,
      active: normalized !== null && isQuietHoursActive(normalized, now),
      invalid: false,
    }
  }

  /** Complete stored human-question inventory, using the bell's current issue policy.
   * Source enrichment belongs to the background composer; this read never reconciles or writes.
   */
  async readOpenTaskNeedsYou(input: { tenantId: string; userId: string }): Promise<UserNotificationDTO[]> {
    const rows = await applyOpenIssueFilter(this.db.selectFrom('user_notification')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId))
      .where('type', '=', 'task.needs_you')
      .selectAll()
      .orderBy('created_at', 'desc').orderBy('id', 'desc')
      .execute()
    return this.testMarkedDtos(input.tenantId,rows)
  }

  /** Complete open sara.info recipient inventory for Today; this read never reconciles or writes. */
  async readOpenSaraInfos(input: { tenantId: string; userId: string }): Promise<UserNotificationDTO[]> {
    const rows = await this.db.selectFrom('user_notification')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('type', '=', 'sara.info')
      .where('dismissed_at', 'is', null)
      .where('resolved_at', 'is', null)
      .selectAll()
      .orderBy(sql<number>`case when metadata->>'urgency' = 'time_critical' then 0 else 1 end`, 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute()
    return this.testMarkedDtos(input.tenantId,rows)
  }

  /** Successful receipts for the Today inventory, including seen history; no source reconciliation. */
  async readTodayResultReady(input:{tenantId:string;userId:string;from?:string;to:string}):Promise<UserNotificationDTO[]> {
    let query=this.db.selectFrom('user_notification').selectAll()
      .where('tenant_id','=',input.tenantId).where('user_id','=',input.userId)
      .where('type','=','result.ready').where('severity','=','success')
      .where('created_at','<',new Date(input.to))
      .orderBy('created_at','desc').orderBy('id','desc')
    if(input.from)query=query.where('created_at','>=',new Date(input.from))
    const rows=await query.execute()
    return this.testMarkedDtos(input.tenantId,rows)
  }

  /** Stored issue facts only; Today background composition must not reconcile or write sources.
   * The bell retains its existing current-issue policy, account success proof and five-row badge.
   */
  async readOpenIntegrationIssues(input: { tenantId: string; userId: string }): Promise<OpenIntegrationIssueDTO[]> {
    // Unresolved only, matching the bell. Over-fetch so per-account dedupe can fill five rows.
    const openIssues = await applyOpenIssueFilter(this.db.selectFrom('user_notification')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId))
      .where('type', '=', 'integration.issue')
      .where('resolved_at', 'is', null)
      .select(['id', 'entity_id', 'metadata', 'href', 'read_at', 'created_at', 'updated_at'])
      .orderBy('updated_at', 'desc')
      .limit(25)
      .execute()

    const issueAccountIds = Array.from(
      new Set(
        (openIssues as any[])
          .map((row) => row.metadata?.account_id ?? row.entity_id ?? null)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
      )
    )
    const issueAccounts =
      issueAccountIds.length > 0
        ? await this.db
            .selectFrom('integration_account')
            .select(['id', 'last_delta_sync_at', 'last_full_sync_at'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', 'in', issueAccountIds)
            .execute()
        : []
    const currentIssues = selectCurrentIntegrationIssues(openIssues as any[], issueAccounts)

    // Reader-facing prose stays in the localized web catalogue; missing source facts stay null.
    return currentIssues.map((row): OpenIntegrationIssueDTO => ({
      id: row.id,
      account_id: row.metadata?.account_id ?? row.entity_id ?? null,
      provider: row.metadata?.provider ?? null,
      account_email: row.metadata?.account_email ?? null,
      error_class: row.metadata?.error_class ?? null,
      href: row.href ?? null,
      read_at: row.read_at?.toISOString() ?? null,
      created_at: row.created_at.toISOString(),
    }))
  }

  async getSummary(input: { tenantId: string; userId: string }) {
    await this.resolveFinishedConditions(input.tenantId, input.userId)
    // Workspaces without a legacy user_profiles row are absent from the monitor inventory.
    // Reuse its exact terminal-success proof when the workspace reads its own bell.
    await this.resolveRecoveredProviderIssues(input.tenantId)
    return this.readStoredSummary(input)
  }

  /** Exact bell facts without reconciliation; background snapshot builders call this read only. */
  async readStoredSummary(input: { tenantId: string; userId: string }) {
    const countsQuery = this.db
      // Reuse the test classification across all five filters without repeating its marker lookup.
      .with(cte => cte('bell_recipient_notifications').materialized(), db => db
        .selectFrom('user_notification')
        .select(['type', 'severity', 'entity_type', 'created_at', 'read_at', 'dismissed_at', 'resolved_at', 'toast_shown_at', 'metadata'])
        .select(isOrdinaryNotification.as('is_ordinary'))
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId))
      .selectFrom('bell_recipient_notifications')
      .select(eb => {
        const ordinary = eb.ref('is_ordinary')
        return [
          eb.fn.countAll().filterWhere(isUnreadNotification(ordinary)).as('unread_count'),
          eb.fn.countAll().filterWhere(isNewResult(ordinary)).as('new_count'),
          eb.fn.countAll().filterWhere(isVisibleTest(ordinary)).filterWhere('read_at', 'is', null).as('test_count'),
          eb.fn.countAll().filterWhere(isBellIssue(ordinary)).as('active_issue_count'),
          eb.fn.countAll().filterWhere(isToastPending(ordinary)).as('toast_pending_count'),
        ]
      })

    const [counts, openIssues] = await Promise.all([
      countsQuery.executeTakeFirst(),
      this.readOpenIntegrationIssues(input),
    ])

    return {
      unread_count: Number(counts?.unread_count ?? 0),
      new_count: Number(counts?.new_count ?? 0),
      test_count: Number(counts?.test_count ?? 0),
      active_issue_count: Number(counts?.active_issue_count ?? 0),
      toast_pending_count: Number(counts?.toast_pending_count ?? 0),
      open_integration_issues: openIssues,
    }
  }

  async markRead(tenantId: string, userId: string, id: string): Promise<void> {
    const changed = await this.db
      .updateTable('user_notification')
      .set({ read_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('id', '=', id)
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  async markUnread(tenantId: string, userId: string, id: string): Promise<void> {
    const changed = await this.db
      .updateTable('user_notification')
      .set({ read_at: null })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('id', '=', id)
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  async markAllRead(tenantId: string, userId: string): Promise<void> {
    const changed = await this.db
      .updateTable('user_notification')
      .set({ read_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('read_at', 'is', null)
      .where('dismissed_at', 'is', null)
      .where('resolved_at', 'is', null)
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  /** One persistent notification writer for Brief and bell actions; old dismiss means hide. */
  async dismiss(tenantId: string, userId: string, id: string,
    input: {action:'done'|'hide'|'defer';defer_until?:string} | {action:'reopen';undo_token:string}={action:'hide'}
  ):Promise<{notification_id:string;action:'done'|'hide'|'defer'|'reopen';defer_until:string|null;undo_token?:string}> {
    const until='defer_until' in input&&input.defer_until?new Date(input.defer_until):null
    if(input.action==='defer'&&(!until||!Number.isFinite(until.getTime())||until.getTime()<=Date.now()))
      throw new ValidationError('Choose a future time for this notification.','defer_until')
    if(input.action!=='defer'&&'defer_until' in input&&input.defer_until!==undefined)
      throw new ValidationError('Only defer accepts defer_until.','defer_until')
    const write=async(trx:typeof this.db)=>{
      const row=await trx.selectFrom('user_notification').select(['id','type','dismissed_at','resolved_at','metadata'])
        .where('tenant_id','=',tenantId).where('user_id','=',userId).where('id','=',id).forUpdate().executeTakeFirst()
      if(!row)throw new NotFoundError('Notification')
      if (row.type === 'routine.delete_requested' && input.action === 'done')
        throw new ConflictError('Decide the deletion request in the routine details.')
      const now=new Date()
      if(input.action==='reopen'){
        const brief=row.metadata?.brief_state as {action?:string;changed_at?:string;undo_token?:string;prior_state?:unknown} | undefined
        if(!brief?.undo_token&&row.metadata?.brief_reopened===input.undo_token)
          return {notification_id:id,action:input.action,defer_until:null}
        const changedAt=Date.parse(brief?.changed_at??'')
        const matches=brief?.action==='done' ? row.resolved_at?.getTime()===changedAt && !row.dismissed_at
          : brief?.action==='hide' ? row.dismissed_at?.getTime()===changedAt && !row.resolved_at
          : brief?.action==='defer' && !row.dismissed_at && !row.resolved_at
        if(brief?.undo_token!==input.undo_token||!matches)throw new ConflictError('This notification action has changed.')
        const changed=await trx.updateTable('user_notification').set({
          ...(brief.action==='done'?{resolved_at:null}:{}),
          ...(brief.action==='hide'?{dismissed_at:null}:{}),
          metadata:sql`(coalesce(metadata,'{}'::jsonb)-'brief_state')
            || jsonb_build_object('brief_reopened',${input.undo_token}::text)
            || CASE WHEN ${brief.prior_state!=null} THEN jsonb_build_object('brief_state',${JSON.stringify(brief.prior_state??null)}::jsonb) ELSE '{}'::jsonb END`,
          updated_at:now
        }).where('tenant_id','=',tenantId).where('user_id','=',userId).where('id','=',id)
          .returning(['tenant_id','user_id']).execute()
        await new NotificationService(trx).markTodayDirty(changed)
        return {notification_id:id,action:input.action,defer_until:null}
      }
      if(input.action==='defer'&&until!<=now)
        throw new ValidationError('Choose a future time for this notification.','defer_until')
      if(input.action==='defer'&&(row.dismissed_at||row.resolved_at))throw new ConflictError('This notification is already closed.')
      const undoToken=!row.dismissed_at&&!row.resolved_at?crypto.randomUUID():undefined
      const prior=row.metadata?.brief_state as {action?:string;defer_until?:string;defer_until_ms?:number;changed_at?:string} | undefined
      const priorState=prior?.action==='defer'
        ? {action:prior.action,defer_until:prior.defer_until,defer_until_ms:prior.defer_until_ms,changed_at:prior.changed_at}
        : undefined
      const state={action:input.action,defer_until:input.action==='defer'?until!.toISOString():null,
        defer_until_ms:input.action==='defer'?until!.getTime():null,changed_at:now.toISOString(),
        ...(undoToken?{undo_token:undoToken,prior_state:priorState}:{})}
      const changed=await trx.updateTable('user_notification').set({
        ...(input.action==='done'?{resolved_at:sql<Date>`coalesce(resolved_at,${now})`}:{}),
        ...(input.action==='hide'?{dismissed_at:sql<Date>`coalesce(dismissed_at,${now})`}:{}),
        metadata:sql`(coalesce(metadata,'{}'::jsonb)-'brief_reopened')||jsonb_build_object('brief_state',${JSON.stringify(state)}::jsonb)`,updated_at:now
      }).where('tenant_id','=',tenantId).where('user_id','=',userId).where('id','=',id)
        .returning(['tenant_id','user_id']).execute()
      await new NotificationService(trx).markTodayDirty(changed)
      return {notification_id:id,action:state.action,defer_until:state.defer_until,...(undoToken?{undo_token:undoToken}:{})}
    }
    return this.db.isTransaction?write(this.db):this.db.transaction().execute(write)
  }

  /** Claim before render, using the server clock for each visible visit. An eligible deferred info
   * can cross the visit boundary and is returned to only one tab.
   */
  async claimToasts(tenantId: string, userId: string, visibleSince: string | null): Promise<{
    notifications: UserNotificationDTO[]; visible_since: string; missed_count: number
  }> {
    if (visibleSince !== null && (!canonicalUtcIso(visibleSince) || Date.parse(visibleSince) > Date.now())) {
      throw new ValidationError('Invalid visible notification boundary.', 'visible_since')
    }
    return this.db.transaction().execute(async trx => {
      // Serializes opening/silent receipts with claims across tabs, including the first visit
      // where a cursor row does not exist yet. All boundaries are exact actor+tenant scoped.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`notification-visit:${tenantId}:${userId}`}, 0))`.execute(trx)
      const now = new Date()
      const boundary = visibleSince ?? now.toISOString()
      const service = new NotificationService(trx)
      await service.resolveFinishedConditions(tenantId, userId)
      await service.resolveRecoveredProviderIssues(tenantId)
      const previous = await trx.selectFrom('user_settings').select('value')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('key', '=', 'notification_last_visible.v1').executeTakeFirst()
      const lastVisible = canonicalUtcIso(previous?.value?.last_visible_at)
        ? Date.parse(previous.value.last_visible_at) : 0
      const eventTime = sql<Date>`coalesce((metadata->>'toast_event_at')::timestamptz, created_at)`
      const ordinaryToast = notificationExpr.not(isDeferredQuietHoursToast)
      // No page limit for the silent backlog; no read/dismiss/resolve state changes.
      const silent = await applyActiveResultFilter(trx.updateTable('user_notification').set({ toast_shown_at: now }))
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('toast_shown_at', 'is', null).where('dismissed_at', 'is', null)
        .where('resolved_at', 'is', null).where(ordinaryToast).where(eventTime, '<=', new Date(boundary))
        .returning(['created_at', 'metadata']).execute() as Array<{ created_at: Date; metadata: Record<string, unknown> }>
      const [pause, quiet] = await Promise.all([service.getDeliveryPause(tenantId, userId), service.getQuietHours(tenantId, userId)])
      const toastSuppressed = pause.active || quiet.active
      const missed = visibleSince === null && !toastSuppressed
        ? silent.filter(row => (toTime(row.metadata.toast_event_at) ?? row.created_at.getTime()) > lastVisible).length : 0
      await trx.insertInto('user_settings').values({
        tenant_id: tenantId, user_id: userId, key: 'notification_last_visible.v1',
        value: { last_visible_at: now.toISOString() }, is_encrypted: false,
      }).onConflict(oc => oc.columns(['tenant_id', 'user_id', 'key']).doUpdateSet({
        value: { last_visible_at: now.toISOString() }, updated_at: now,
      })).execute()
      if (toastSuppressed) return { notifications: [], visible_since: boundary, missed_count: missed }

      const pending = (await service.readNotificationPage(
        { tenantId, userId, state: 'toast_pending', limit: 10 }, ordinaryToast
      )).notifications
      const receipt = trx.updateTable('user_notification')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('toast_shown_at', 'is', null).where('dismissed_at', 'is', null)
        .where('resolved_at', 'is', null)
      const claimed = pending.length ? await receipt.set({ toast_shown_at: now })
        .where('id', 'in', pending.map(item => item.id))
        .where(ordinaryToast).where(eventTime, '>', new Date(boundary)).returningAll().execute() : []
      // The conditional UPDATE is the receipt. Only returned rows may be queued/rendered.
      const byId = new Map(claimed.map(row => [row.id, row]))
      const notifications = pending.flatMap(item => {
        const row = byId.get(item.id)
        return row ? [toDto(row)] : []
      })

      const freeSlots = MAX_NOTIFICATION_CONTENT_TOASTS - notifications.filter(isImportantNotificationToast).length
      if (freeSlots > 0) {
        const { severities, urgency, needsDecision } = NOTIFICATION_TOAST_IMPORTANCE
        // A deferred toast can outlast the ordinary bell's recent window. It still has to be open,
        // displayable and ordinary. Select under row locks so that eligibility holds at receipt.
        const deferred = await trx.selectFrom('user_notification').select('id')
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('type', '=', 'sara.info').where(isOrdinaryNotification).where(isDeferredQuietHoursToast)
          .where('toast_shown_at', 'is', null).where('dismissed_at', 'is', null).where('resolved_at', 'is', null)
          .where(eb => eb.or([
            eb('severity', 'in', severities),
            sql<SqlBool>`metadata->'urgency' = to_jsonb(${urgency}::text)`,
            sql<SqlBool>`metadata->'needs_decision' = to_jsonb(${needsDecision}::boolean)`,
          ]))
          .orderBy('created_at', 'asc').orderBy('id', 'asc').limit(freeSlots).forUpdate().execute()
        if (deferred.length) {
          const delivered = await receipt.set({
            toast_shown_at: now,
            metadata: sql`metadata - ${quietHoursToastKey}`,
          }).where('id', 'in', deferred.map(row => row.id)).returningAll().execute()
          const deliveredById = new Map(delivered.map(row => [row.id, row]))
          for (const { id } of deferred) {
            const row = deliveredById.get(id)
            if (row) notifications.push(toDto(row))
          }
        }
      }

      return { notifications, visible_since: boundary, missed_count: missed }
    })
  }

  async markToastShown(tenantId: string, userId: string, ids: string[]): Promise<void> {
    if (!ids.length) return
    await this.db
      .updateTable('user_notification')
      .set({ toast_shown_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('id', 'in', ids)
      .where('toast_shown_at', 'is', null)
      .where(notificationExpr.not(isDeferredQuietHoursToast))
      .execute()
  }

  async notifyTaskReviewReady(input: {
    tenantId: string
    task: Pick<
      TaskTable,
      'id' | 'title' | 'assignee_user_profile_id' | 'created_by_user_profile_id'
    >
    actorUserId?: string | null
    origin?: NotificationOrigin
    sourceRunId?: string | null
  }): Promise<void> {
    const origin = await this.getSourceRunOrigin(input)
    const profileIds = [
      input.task.created_by_user_profile_id,
      input.task.assignee_user_profile_id,
    ].filter(Boolean) as string[]

    const recipients = await this.resolveProfiles(input.tenantId, profileIds)
    for (const recipient of recipients) {
      if (recipient.user_id === input.actorUserId) continue
      await this.upsert({
        tenantId: input.tenantId,
        userId: recipient.user_id,
        userProfileId: recipient.id,
        type: 'task.review_ready',
        severity: 'info',
        title: 'Task ready for review',
        body: input.task.title,
        href: `/tasks?task=${input.task.id}`,
        entityType: 'task',
        entityId: input.task.id,
        dedupeKey: `task.review_ready:${input.task.id}`,
        metadata: { task_id: input.task.id },
        origin,
      })
    }
  }

  /**
   * One entry for everything of one kind that waits for this person, with its number, however many
   * objects there are. `keys` are those objects: a new one raises the entry again (unread, on top,
   * one toast under the usual rules), fewer only correct the text, none resolves it. Calls that
   * overlap wait for each other, and each reads the present state itself.
   */
  async syncWaitingSummaries(input: {
    tenantId: string
    type: string
    entries: readonly {
      recipient: { id: string; user_id: string }
      dedupeKey: string
      /** He caused the change himself, so he need not be told. */
      byRecipient: boolean
    }[]
    /** One summary per entry, in their order; null = nothing waits. `facts` stand beside the text, so a screen can say it in its own language. */
    read: (db: Kysely<Database>) => Promise<({ keys: string[]; title: string; body: string | null; href: string; facts: Record<string, unknown> } | null)[]>
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      // Every lock before the one read: whoever reads later also writes later. All callers take them in the same order.
      for (const entry of input.entries) {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${entry.dedupeKey}:${entry.recipient.user_id}`}, 0))`.execute(trx)
      }
      const now = new Date()
      const summaries = await input.read(trx)
      const service = new NotificationService(trx as unknown as ReturnType<typeof getDatabase>)
      for (const [index, entry] of input.entries.entries()) {
        const summary = summaries[index]
        const row = await trx.selectFrom('user_notification').select(['id', 'title', 'body', 'href', 'metadata', 'resolved_at'])
          .where('tenant_id', '=', input.tenantId).where('user_id', '=', entry.recipient.user_id).where('dedupe_key', '=', entry.dedupeKey)
          .executeTakeFirst()
        const changed = [{ tenant_id: input.tenantId, user_id: entry.recipient.user_id }]
        if (!summary) {
          if (!row || row.resolved_at) continue
          await trx.updateTable('user_notification').set({ resolved_at: now, read_at: sql<Date>`coalesce(read_at, ${now})`, updated_at: now })
            .where('id', '=', row.id).execute()
          await service.markTodayDirty(changed)
          continue
        }
        const { keys, facts, ...text } = summary
        const known = new Set(!row || row.resolved_at ? [] : row.metadata.keys as string[])
        const raised = keys.some((key) => !known.has(key))
        if (row && !raised && known.size === keys.length && row.title === text.title && row.body === text.body && row.href === text.href) continue
        const seen = entry.byRecipient ? now : null
        const values = {
          ...text, updated_at: now,
          ...(raised ? { created_at: now, read_at: seen, dismissed_at: null, resolved_at: null, toast_shown_at: seen } : {}),
        }
        const metadata = { ...facts, keys, count: keys.length, needs_decision: true }
        if (row) {
          await trx.updateTable('user_notification').set({ ...values, metadata: sql`${JSON.stringify(raised ? metadata : { ...row.metadata, ...metadata })}::jsonb` })
            .where('id', '=', row.id).execute()
        } else {
          await trx.insertInto('user_notification').values({
            id: crypto.randomUUID(), tenant_id: input.tenantId, user_id: entry.recipient.user_id, user_profile_id: entry.recipient.id,
            type: input.type, severity: 'info', entity_type: null, entity_id: null, dedupe_key: entry.dedupeKey, metadata,
            read_at: seen, dismissed_at: null, resolved_at: null, toast_shown_at: seen, created_at: now, ...values,
          }).execute()
        }
        await service.markTodayDirty(changed)
      }
    })
  }

  async notifyTaskNeedsYou(input: {
    tenantId: string
    task: Pick<
      TaskTable,
      'id' | 'title' | 'assignee_user_profile_id' | 'created_by_user_profile_id'
    >
    body: string
    dedupeKey: string
    origin?: NotificationOrigin
    sourceRunId?: string | null
  }): Promise<void> {
    const origin = await this.getSourceRunOrigin(input)
    const profileIds = [
      input.task.created_by_user_profile_id,
      input.task.assignee_user_profile_id,
    ].filter(Boolean) as string[]
    const recipients = await this.resolveProfiles(input.tenantId, profileIds)
    for (const recipient of recipients) {
      await this.upsert({
        tenantId: input.tenantId,
        userId: recipient.user_id,
        userProfileId: recipient.id,
        type: 'task.needs_you',
        severity: 'warning',
        title: 'Eine Aufgabe wartet auf dich',
        body: input.body,
        href: `/tasks?task=${input.task.id}`,
        entityType: 'task',
        entityId: input.task.id,
        dedupeKey: `${input.dedupeKey}:${recipient.id}`,
        metadata: { task_id: input.task.id },
        origin,
      })
    }
  }

  /** The canonical Ask and its open human wait are the authority, not caller-supplied copy. */
  async notifyTaskQuestion(input: { tenantId: string; askId: string }): Promise<void> {
    const questions = await loadOpenTaskHumanQuestions(this.db, {
      tenantId: input.tenantId,
      askIds: [input.askId],
    })
    // A replay after the answer must not recreate an already resolved question notification.
    if (questions.length === 0) return
    if (questions.length !== 1) throw new Error('TASK_QUESTION_NOTIFICATION_AMBIGUOUS')
    const question = questions[0]!
    // Old orphaned Asks remain visible to the owner, but cannot establish delivery provenance.
    // A newly authored canonical question always carries its producing run through the Wait.
    if (!question.run_id) throw new Error('TASK_QUESTION_NOTIFICATION_SOURCE_RUN_UNAVAILABLE')
    if (!question.recipient_profile_id || !question.recipient_user_id) {
      throw new Error('TASK_QUESTION_NOTIFICATION_RECIPIENT_UNAVAILABLE')
    }
    const agentName = question.agent_name?.trim() || null
    await this.upsert({
      tenantId: input.tenantId,
      userId: question.recipient_user_id,
      userProfileId: question.recipient_profile_id,
      type: 'task.needs_you',
      severity: 'warning',
      title: agentName ? `${agentName} wartet auf dich` : 'Eine Aufgabe wartet auf dich',
      body: question.question,
      href: `/tasks?task=${question.task_id}`,
      entityType: 'task',
      entityId: question.task_id,
      dedupeKey: `task.needs_you:${question.ask_id}:${question.recipient_profile_id}`,
      metadata: {
        task_id: question.task_id,
        ask_id: question.ask_id,
        agent_name: agentName,
        source_run_id: question.run_id,
      },
      origin: question.origin ?? undefined,
      preserveInteractionState: true,
    })
  }

  /** Called in the existing answer transaction; another open question on the task stays open. */
  async resolveTaskQuestionNotifications(input: {
    tenantId: string
    askId: string
  }): Promise<void> {
    const now = new Date()
    const changed = await this.db
      .updateTable('user_notification')
      .set({
        resolved_at: now,
        read_at: sql<Date>`coalesce(read_at, ${now})`,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('type', '=', 'task.needs_you')
      .where('entity_type', '=', 'task')
      .where(sql<boolean>`metadata->>'ask_id' = ${input.askId}`)
      .where('resolved_at', 'is', null)
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  async resolveTaskReviewNotifications(input: { tenantId: string; taskId: string }): Promise<void> {
    const changed = await this.db
      .updateTable('user_notification')
      .set({ resolved_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('type', '=', 'task.review_ready')
      .where('entity_type', '=', 'task')
      .where('entity_id', '=', input.taskId)
      .where('resolved_at', 'is', null)
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  async notifyCommentMentions(input: {
    tenantId: string
    taskId: string
    commentId: string
    authorUserProfileId: string | null
    mentions?: Array<{ userProfileId?: string | null; agentId?: string | null }>
  }): Promise<void> {
    const userProfileIds = Array.from(
      new Set((input.mentions || []).map((mention) => mention.userProfileId).filter(Boolean))
    ) as string[]
    if (!userProfileIds.length) return

    const [task, comment] = await Promise.all([
      this.db
        .selectFrom('task')
        .select(['id', 'title'])
        .where('id', '=', input.taskId)
        .where('tenant_id', '=', input.tenantId)
        .executeTakeFirst(),
      this.db
        .selectFrom('task_comment')
        .select(['id', 'body'])
        .where('id', '=', input.commentId)
        .where('tenant_id', '=', input.tenantId)
        .executeTakeFirst(),
    ])
    const recipients = await this.resolveProfiles(input.tenantId, userProfileIds)

    for (const recipient of recipients) {
      if (recipient.id === input.authorUserProfileId) continue
      await this.upsert({
        tenantId: input.tenantId,
        userId: recipient.user_id,
        userProfileId: recipient.id,
        type: 'task.comment_mention',
        severity: 'info',
        title: 'You were mentioned in a task comment',
        body: normalizeBody(comment?.body) || task?.title || null,
        href: `/tasks?task=${input.taskId}`,
        entityType: 'task_comment',
        entityId: input.commentId,
        dedupeKey: `task.comment_mention:${input.commentId}:${recipient.id}`,
        metadata: { task_id: input.taskId, comment_id: input.commentId },
      })
    }
  }

  /**
   * Long-running Contacts work — a file import, a bulk change, a merge — for the person who
   * started it. One entry says it is running, and the entry for its end carries the outcome
   * counts; ending the job resolves the running one, so the bell does not keep both.
   *
   * The Contacts services compose the sentence (`services/contacts/*\/job-activity.ts`); this
   * method only writes it into the same notification registry every other producer uses.
   */
  async recordContactsJobActivity(input: {
    tenantId: string
    origin?: NotificationOrigin
    sourceRunId?: string | null
    userId: string
    /** `import`, `bulk` or `merge`; part of the type and of the dedupe key. */
    job: string
    jobId: string
    phase: 'running' | 'finished'
    severity: NotificationSeverity
    title: string
    body: string | null
    href: string | null
    metadata?: Record<string, any>
  }): Promise<void> {
    const origin = await this.getSourceRunOrigin(input)
    if (notificationDelivery({ ...input, origin }).suppressed) return
    const runningKey = `contacts.${input.job}.running:${input.jobId}`
    if (input.phase === 'finished') {
      await this.db
        .updateTable('user_notification')
        .set({ resolved_at: new Date() })
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('dedupe_key', '=', runningKey)
        .where('resolved_at', 'is', null)
        .execute()
    }
    await this.upsert({
      tenantId: input.tenantId,
      userId: input.userId,
      userProfileId: null,
      type: `contacts.${input.job}.${input.phase}`,
      severity: input.severity,
      title: input.title,
      body: input.body,
      href: input.href,
      entityType: `contacts_${input.job}_job`,
      entityId: input.jobId,
      dedupeKey:
        input.phase === 'running' ? runningKey : `contacts.${input.job}.finished:${input.jobId}`,
      metadata: { ...(input.metadata ?? {}), job_id: input.jobId, job_kind: input.job },
      origin,
    })
  }

  /** One quiet, durable bell row follows a single account import across progress and retries. */
  async recordMailImportActivity(input: {
    tenantId: string
    userId: string
    accountId: string
    jobId: string
    phase: 'queued' | 'running' | 'finished' | 'partial' | 'failed'
    accountLabel?: string | null
    fetched?: number
    expectedTotal?: number | null
    imported?: number
    skipped?: number
    origin?: 'acceptance' | 'lane_test'
    /** Campaign key: all chunks of one campaign share one bell row; a chunk that ends partial stays quiet. */
    groupKey?: string
  }): Promise<void> {
    const count = (value: unknown) => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0
    const fetched = count(input.fetched), imported = count(input.imported), skipped = count(input.skipped)
    const total = input.expectedTotal == null ? null : count(input.expectedTotal)
    const terminal = ['finished', 'partial', 'failed'].includes(input.phase)
    const title = input.phase === 'failed' ? 'Mail-Import fehlgeschlagen'
      : input.phase === 'partial' ? 'Mail-Import noch nicht vollständig'
      : input.phase === 'finished' ? 'Mail-Import beendet' : 'Mail-Import läuft'
    const progress = total == null ? `${fetched} Mails geprüft` : `${fetched} von ${total} Mails geprüft`
    const body = input.phase === 'queued' ? 'Der Import wird vorbereitet.'
      : input.phase === 'failed' ? 'Bitte öffne das Konto unter Integrationen und prüfe den Importstatus.'
      : `${progress}; ${imported} gespeichert${skipped ? `, ${skipped} übersprungen` : ''}.${input.phase === 'partial' ? ' Bitte setze den Import am Konto fort.' : ''}`
    const dedupeKey = input.groupKey ? `mail.import.group:${input.accountId}:${input.groupKey}` : `mail.import:${input.jobId}`
    const quietChunk = Boolean(input.groupKey) && input.phase === 'partial'
    await this.upsert({
      tenantId: input.tenantId, userId: input.userId, userProfileId: null,
      type: 'mail.import', severity: input.phase === 'failed' ? 'error' : input.phase === 'partial' ? 'warning' : 'info',
      title: input.accountLabel ? `${title}: ${input.accountLabel}` : title,
      body, href: '/settings/integrations', entityType: 'integration_account', entityId: input.accountId,
      dedupeKey, quiet: true, preserveInteractionState: !terminal || quietChunk,
      metadata: { account_id: input.accountId, job_id: input.jobId, phase: input.phase,
        fetched, expected_total: total, imported, skipped, ...(input.groupKey ? { group_key: input.groupKey } : {}), ...(input.origin ? { origin: input.origin } : {}) },
    })
    // Progress belongs in the bell, never in a succession of popup toasts. A terminal update
    // becomes visible even if the reader opened the running row; it keeps the same row/id.
    const changed = await this.db.updateTable('user_notification').set({
      toast_shown_at: sql`coalesce(toast_shown_at, now())`,
      ...(terminal && !quietChunk ? { read_at: null } : {}),
    }).where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('dedupe_key', '=', dedupeKey).returning(['tenant_id', 'user_id']).execute()
    if (terminal) await this.markTodayDirty(changed)
  }

  async upsertIntegrationIssue(input: {
    tenantId: string
    accountId: string
    origin?: NotificationOrigin
    test_actor?: string
    error?: Record<string, any> | null
  }): Promise<void> {
    if (!isActionableIntegrationError(input.error)) return
    const errorClass = getIntegrationErrorClass(input.error)
    const stopped = errorClass === 'sync_stopped'
    if (notificationDelivery(input).suppressed) return

    const account = await this.db
      .selectFrom('integration_account')
      .select(['id', 'tenant_id', 'user_id', 'provider', 'account_email', 'account_label', 'heartbeat_sync_enabled'])
      .where('id', '=', input.accountId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst()

    if (!account?.user_id) {
      if (stopped) throw new ValidationError('Der Auftraggeber des Konto-Abgleichs konnte nicht bestimmt werden.')
      return
    }

    const readFailure = input.error?.mail_sync_failed === true && !stopped && errorClass !== 'calendar_sync'
    if (readFailure) {
      await this.notifySaraInfo({ tenantId: input.tenantId, accountId: account.id, origin: input.origin })
      const currentMailbox = await this.db.selectFrom('user_notification').select('id')
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', account.user_id)
        .where('type', '=', 'sara.info').where('entity_type', '=', 'integration_sync_episode')
        .where('resolved_at', 'is', null)
        .where(sql<boolean>`metadata->>'source_ref' = ${`integration_account:${account.id}`}
          AND metadata->>'mail_sync_failed' = 'true' AND metadata->>'origin' IS NOT DISTINCT FROM ${input.origin ?? null}`)
        .executeTakeFirst()
      if (currentMailbox) return
    }

    const providerLabel =
      account.provider === 'microsoft'
        ? 'Microsoft 365'
        : account.provider === 'google'
          ? 'Google'
          : account.provider.toUpperCase()
    const accountLabel = account.account_email || account.account_label || providerLabel
    const reason =
      input.error?.code === OAUTH_RECONNECT_REQUIRED ? 'Neu verbinden nötig. Verbinde das Konto neu, um den Abgleich fortzusetzen.' :
      errorClass === 'oauth_config'
        ? 'Review the integration settings.'
        : errorClass === 'sync_stopped'
          ? 'Der Konto-Abgleich ist wiederholt fehlgeschlagen und wurde deshalb angehalten. Du kannst ihn wieder einschalten.'
          : 'Reconnect the account to resume syncing.'

    // Confirm-before-bell: a transient sync error (measured: 100% of owner rows cleared on the next
    // sync) must persist past the wait first. Reconnect/revoked/consent/config classes and a stopped
    // sync need the owner now and are never held.
    if ((errorClass === 'sync_error' || errorClass === 'calendar_sync') && (await gateBellError(this.db, {
      source: 'integration_sync', tenantId: input.tenantId, userId: account.user_id,
      causeKey: `integration.issue:${account.id}:${errorClass}`,
      title: errorClass === 'calendar_sync' ? 'Calendar sync needs attention' : `${providerLabel} sync needs attention`,
      href: '/settings/integrations',
      cond: { kind: 'sync', account_id: account.id, product: errorClass === 'calendar_sync' ? 'calendar' : null },
    })).action === 'hold') return

    // A measured recovery/explicit restart closes the old episode. Reopen that same row once
    // for a newly stopped active account; repeated finalization never resets read/dismiss/toast.
    if ((stopped || errorClass === 'calendar_sync') && account.heartbeat_sync_enabled) {
      await this.db.updateTable('user_notification').set({
        resolved_at: null, dismissed_at: null, read_at: null,
        toast_shown_at: input.origin === 'acceptance' ? new Date() : null,
      }).where('tenant_id', '=', input.tenantId).where('user_id', '=', account.user_id)
        .where('dedupe_key', '=', `integration.issue:${account.id}:${errorClass}`)
        .where('resolved_at', 'is not', null).execute()
    }
    await this.upsert({
      tenantId: input.tenantId,
      userId: account.user_id,
      userProfileId: null,
      type: 'integration.issue',
      severity: 'error',
      title: input.error?.code === OAUTH_RECONNECT_REQUIRED ? `${OAUTH_RECONNECT_MESSAGE}: ${accountLabel}` : stopped ? `Konto-Abgleich angehalten: ${accountLabel}` : `${providerLabel} sync needs attention`,
      body: `${accountLabel}: ${reason}`,
      ...(errorClass === 'calendar_sync' ? {
        title: 'Calendar sync needs attention',
        body: 'Calendar synchronization did not complete. Mail and contacts remain enabled.',
      } : {}),
      href: '/settings/integrations',
      entityType: 'integration_account',
      entityId: account.id,
      dedupeKey: `integration.issue:${account.id}:${errorClass}`,
      origin: input.origin,
      preserveInteractionState: stopped || errorClass === 'calendar_sync',
      metadata: {
        account_id: account.id,
        provider: account.provider,
        account_email: account.account_email,
        error_class: errorClass,
        ...(readFailure ? { mail_sync_failed: true } : {}),
        account_label: account.account_label,
        ...(stopped ? { stop_reason: 'repeated_failures' } : {}),
        ...(input.test_actor ? { test_actor: input.test_actor } : {}),
      },
    })
  }

  async resolveIntegrationIssue(input: { tenantId: string; accountId: string }): Promise<void> {
    const changed = await this.db
      .updateTable('user_notification')
      .set({ resolved_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('type', '=', 'integration.issue')
      .where('entity_type', '=', 'integration_account')
      .where('entity_id', '=', input.accountId)
      .where('resolved_at', 'is', null)
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  /** Reconcile only real successful terminal responses, using the canonical accounting ledger.
   * Existing monitor cadence owns this; no probes, timers or provider requests are created.
   */
  async resolveRecoveredProviderIssues(tenantId: string): Promise<void> {
    const openIssues = await this.db
      .selectFrom('user_notification')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('type', 'in', ['provider.key_issue', 'provider.fallback'])
      .where('resolved_at', 'is', null)
      .execute()
    if (!openIssues.length) return
    const ids = openIssues.map(issue => issue.id)
    // The same choice of language as when the notice was written.
    const reader = sql<boolean>`EXISTS (SELECT 1 FROM user_profiles reader WHERE reader.tenant_id = n.tenant_id
      AND reader.user_id = n.user_id AND lower(reader.language) LIKE 'en%')`
    const changed = await sql<{ tenant_id: string; user_id: string }>`
      /* provider_issue_recovery_v3 */
      UPDATE user_notification n
      SET resolved_at = now(), updated_at = now(),
          title = CASE WHEN n.metadata->>'reason' = 'AI_RUNTIME_MODEL_NOT_CONFIGURED' THEN 'Für Urteile ist wieder ein Modell da'
            WHEN n.metadata->>'local_model' = 'true' THEN CASE WHEN ${reader} THEN ${LOCAL_MODEL_RECOVERED.en.title} ELSE ${LOCAL_MODEL_RECOVERED.de.title} END
            ELSE 'Anbieter ' || (n.metadata->>'provider') || ' wieder erreichbar' END,
          body = CASE WHEN n.metadata->>'reason' = 'AI_RUNTIME_MODEL_NOT_CONFIGURED' THEN 'Dieselbe Arbeit hat später ein Urteil bekommen.'
            WHEN n.metadata->>'local_model' = 'true' THEN CASE WHEN ${reader} THEN ${LOCAL_MODEL_RECOVERED.en.body} ELSE ${LOCAL_MODEL_RECOVERED.de.body} END
            ELSE 'Eine spätere Anfrage an diesen Anbieter war erfolgreich.' END,
          metadata = n.metadata || jsonb_build_object(
            'previous_title', n.title, 'previous_body', n.body, 'recovered_at', now())
      WHERE n.tenant_id = ${tenantId}::uuid AND (n.type = 'provider.key_issue' OR n.type = 'provider.fallback')
        AND n.id = ANY(${ids}::uuid[])
        AND n.resolved_at IS NULL
        AND EXISTS (
          SELECT 1 FROM ai_provider_attempt a
          JOIN ai_provider_attempt_outcome o ON o.tenant_id = a.tenant_id AND o.attempt_id = a.id
          WHERE a.tenant_id = n.tenant_id
            AND a.provider_key = lower(btrim(n.metadata->>'provider'))
            AND (n.type <> 'provider.fallback' OR (a.requested_model = n.metadata->>'model'
                 AND a.resolved_model = a.requested_model))
            -- A missing assignment is not an outage: only an answer through that very setting settles it.
            AND (n.metadata->>'reason' IS DISTINCT FROM 'AI_RUNTIME_MODEL_NOT_CONFIGURED'
                 OR a.runtime_key = n.metadata->>'runtime_key')
            AND (n.entity_type IS DISTINCT FROM 'tenant_api_key' OR n.entity_id IS NULL
                 OR a.credential_id::text = n.entity_id::text)
            AND a.started_at > GREATEST(n.created_at, (n.metadata->>'observed_at')::timestamptz)
            AND o.ended_at > GREATEST(n.created_at, (n.metadata->>'observed_at')::timestamptz)
            AND o.terminal_status = 'succeeded'
            AND (NOT a.stream_requested OR o.stream_completed IS TRUE)
            AND (o.http_status IS NULL OR o.http_status BETWEEN 200 AND 299)
          OFFSET 0
        )
      RETURNING n.tenant_id, n.user_id
    `.execute(this.db)
    await this.markTodayDirty(changed.rows)
    // A key that was deleted or deactivated can never prove itself again. Its open notices are
    // closed with the removal instead of staying unread between hundreds of other notices.
    const removed = await sql<{ id: string; provider: string | null }>`
      /* provider_issue_credential_removed_v1 */
      SELECT n.id::text AS id, n.metadata->>'provider' AS provider
      FROM user_notification n
      WHERE n.tenant_id = ${tenantId}::uuid
        AND n.type = 'provider.key_issue'
        AND n.entity_type = 'tenant_api_key'
        AND n.entity_id IS NOT NULL
        AND n.resolved_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM tenant_api_keys k
          WHERE k.tenant_id = n.tenant_id AND k.id = n.entity_id AND k.is_active
        )
      OFFSET 0
    `.execute(this.db)
    if (removed.rows.length) {
      const byProvider = new Map<string, string[]>()
      for (const row of removed.rows) {
        const label = providerFailureLabel(row.provider ?? '')
        byProvider.set(label, [...(byProvider.get(label) ?? []), row.id])
      }
      const closed: { tenant_id: string; user_id: string }[] = []
      for (const [label, ids] of byProvider) {
        const updated = await sql<{ tenant_id: string; user_id: string }>`
          UPDATE user_notification n
          SET resolved_at = now(), updated_at = now(),
              title = ${`${label}-Schlüssel entfernt`},
              body = 'Der Schlüssel wurde aus den Einstellungen entfernt; damit ist die Meldung erledigt.',
              metadata = n.metadata || jsonb_build_object(
                'previous_title', n.title, 'previous_body', n.body,
                'resolved_reason', 'credential_removed', 'removed_at', now())
          WHERE n.tenant_id = ${tenantId}::uuid AND n.id = ANY(${ids}::uuid[])
            AND n.resolved_at IS NULL
          RETURNING n.tenant_id, n.user_id
        `.execute(this.db)
        closed.push(...updated.rows)
      }
      await this.markTodayDirty(closed)
    }
  }

  private async resolveProfiles(
    tenantId: string,
    profileIds: string[]
  ): Promise<RecipientProfile[]> {
    const uniqueIds = Array.from(new Set(profileIds.filter(Boolean)))
    if (!uniqueIds.length) return []
    return (await (this.db as any)
      .selectFrom('user_profiles')
      .select(['id', 'user_id', 'display_name', 'full_name', 'email'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', uniqueIds)
      .where('user_id', 'is not', null)
      .execute()) as RecipientProfile[]
  }

  /**
   * A provider request blocked by its key/provider or by the workspace AI budget.
   * Credential problems use one stable key per credential/error class; other notices retain the
   * caller-owned key. Repeats preserve interaction state during the same episode. A new failure
   * after measured recovery reopens it. Recipient: the exact authorized actor, else the workspace
   * admins for an ownerless key.
   */
  async notifyProviderKeyIssue(input: {
    origin?: NotificationOrigin
    tenantId: string
    actorUserId: string | null
    credentialId: string | null
    dedupeKey: string
    severity: NotificationSeverity
    metadata: Record<string, unknown>
    text: (profile: { language: 'de' | 'en'; timeZone: string }) => { title: string; body: string }
    presentation?: 'provider_key_issue' | 'tenant_budget_issue'
    /** Where a provider notice is settled; the AI settings by default. */
    href?: string
    /** Budget exhaustion is one tenant-wide notice per UTC day, including concurrent workers. */
    oncePerTenantUtcDay?: boolean
  }, stateLocked = false): Promise<number> {
    const stateKey = input.presentation !== 'tenant_budget_issue'
      ? providerCredentialIssueDedupeKey(String(input.metadata.provider ?? ''), input.credentialId, input.metadata.reason)
      : null
    if (stateKey) input = { ...input, dedupeKey: input.origin || input.metadata.origin
      ? `${input.origin ?? input.metadata.origin}:${stateKey}` : stateKey }
    const delivery = notificationDelivery(input)
    if (delivery.suppressed) return 0
    if (stateKey && !stateLocked) return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:${input.dedupeKey}`}, 0))`.execute(trx)
      return new NotificationService(trx).notifyProviderKeyIssue(input, true)
    })
    if (input.oncePerTenantUtcDay) {
      return this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(
          ${`${input.tenantId}:${input.dedupeKey}`}, 0))`.execute(trx)
        const from = new Date(`${input.metadata.utc_day}T00:00:00.000Z`)
        if (!Number.isFinite(from.getTime())) throw new Error('Invalid budget notice UTC day')
        const until = new Date(from.getTime() + 86_400_000)
        const existing = await trx.selectFrom('user_notification').select('id')
          .where('tenant_id', '=', input.tenantId).where(eb => eb.or([
            eb('dedupe_key', '=', input.dedupeKey),
            // Honour pre-fix notices too: publishing must not add another bell today.
            eb.and([eb('type', '=', 'ai.budget_issue'),
              sql<boolean>`metadata ->> 'reason' = 'budget_exhausted'`,
              sql<boolean>`coalesce(metadata ->> 'budget_key', 'ai-cost-total') = ${input.metadata.budget_key ?? 'ai-cost-total'}`,
              eb('created_at', '>=', from), eb('created_at', '<', until)]),
          ]))
          .limit(1).executeTakeFirst()
        // A read, dismissal or recovery must never reopen today's exhaustion notice.
        if (existing) return 0
        return new NotificationService(trx).notifyProviderKeyIssue({
          ...input, oncePerTenantUtcDay: false,
        })
      })
    }
    let query = (this.db as any)
      .selectFrom('user_profiles')
      .select(['id', 'user_id', 'language', 'timezone'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', 'is not', null)
    query = input.actorUserId
      ? query.where('user_id', '=', input.actorUserId)
      : query.where('role', 'in', ['admin', 'owner'])
    if (input.presentation === 'tenant_budget_issue') query = query.orderBy('user_id').limit(1)
    const recipients = (await query.execute()) as Array<{
      id: string | null
      user_id: string
      language: string | null
      timezone: string | null
    }>
    // A platform administrator may operate in a selected tenant without owning a tenant-local
    // profile. The exact actor still has to pass the canonical tenant-access resolver; no foreign
    // profile is borrowed and no arbitrary user is selected as a fallback.
    if (input.actorUserId && recipients.length === 0) {
      const { TenantAccessError, TenantAccessService } = await import('./TenantAccessService')
      try {
        const access = await new TenantAccessService({ db: this.db }).resolveTenantContextFresh({
          userId: input.actorUserId,
          requestedTenantId: input.tenantId,
        })
        if (access.tenantId === input.tenantId) {
          recipients.push({
            id: null,
            user_id: input.actorUserId,
            language: null,
            timezone: null,
          })
        }
      } catch (error) {
        if (!(error instanceof TenantAccessError)) throw error
      }
    }
    const tenantBudget = input.presentation === 'tenant_budget_issue'
    let created = 0
    for (const recipient of recipients) {
      // Confirm-before-bell: a transient provider outage (connection/timeout/rate limit/unavailable) is
      // held until it persists past the wait; billing, quota, credentials, missing credential and budget
      // use a state key / budget presentation and are never held. One open notice per provider cause.
      if (!stateKey && !tenantBudget) {
        const copy = (language: 'de' | 'en') => input.text({ language, timeZone: recipient.timezone?.trim() || 'Europe/Vienna' })
        const gate = await gateBellError(this.db, {
          source: 'provider_outage', tenantId: input.tenantId, userId: recipient.user_id,
          causeKey: input.dedupeKey.replace(/:\d+$/, ''), title: copy('de').title, titleEn: copy('en').title, href: '/settings/ai',
          cond: { kind: 'provider', provider: String(input.metadata.provider ?? '').trim().toLowerCase(), credential_id: input.credentialId },
        })
        if (gate.action === 'hold') continue
        if (gate.action === 'refresh_open') {
          await this.db.updateTable('user_notification').set({
            metadata: sql`user_notification.metadata || jsonb_build_object('observed_at',
              greatest(user_notification.metadata->>'observed_at', ${String(input.metadata.observed_at ?? new Date().toISOString())})::text)`,
          }).where('tenant_id', '=', input.tenantId).where('id', '=', gate.openId).where('resolved_at', 'is', null).execute()
          if (input.metadata.local_model) created += await this.showHiddenLocalNotice(input.tenantId, recipient.user_id, gate.openId)
          continue
        }
      }
      const existing = await this.db
        .selectFrom('user_notification')
        .select(['id', 'resolved_at', 'dismissed_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', recipient.user_id)
        .where('dedupe_key', '=', input.dedupeKey)
        .executeTakeFirst()
      if (existing && (!existing.resolved_at || (existing.dismissed_at && !stateKey))) {
        // Recovery must follow the latest failure, not merely the episode's first occurrence.
        if (stateKey && !existing.resolved_at) await this.db.updateTable('user_notification').set({
          metadata: sql`user_notification.metadata || jsonb_build_object('observed_at',
            greatest(user_notification.metadata->>'observed_at', ${String(input.metadata.observed_at ?? new Date().toISOString())})::text)`,
        }).where('tenant_id', '=', input.tenantId).where('user_id', '=', recipient.user_id)
          .where('id', '=', existing.id).where('resolved_at', 'is', null).execute()
        if (input.metadata.local_model) created += await this.showHiddenLocalNotice(input.tenantId, recipient.user_id, existing.id)
        continue
      }
      // Close pre-10.73 bucket rows without deleting their history. The first stable row
      // inherits their delivery state: deploying this fix must not announce the same outage again.
      let legacyToasted = false
      if (!existing && stateKey) {
        const reasons: Record<string, string[]> = {
          billing: ['billing', 'PROVIDER_BILLING_REQUIRED'], quota: ['quota', 'PROVIDER_QUOTA_EXHAUSTED'],
          credentials: ['credentials', 'PROVIDER_CREDENTIAL_INVALID'], missing: ['AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'],
          model_missing: ['AI_RUNTIME_MODEL_NOT_CONFIGURED'],
        }
        let legacy = this.db.updateTable('user_notification').set({ resolved_at: new Date(), updated_at: new Date() })
          .where('tenant_id', '=', input.tenantId).where('user_id', '=', recipient.user_id)
          .where('type', '=', 'provider.key_issue').where('resolved_at', 'is', null)
          .where('dedupe_key', '!=', input.dedupeKey)
          .where(sql<boolean>`lower(metadata->>'provider') = ${String(input.metadata.provider).trim().toLowerCase()}`)
          .where(sql<boolean>`metadata->>'reason' IN (${sql.join(reasons[stateKey.split(':').at(-1)!] ?? [String(input.metadata.reason)])})`)
          .where(sql<boolean>`coalesce(metadata->>'origin', '') = ${String(input.origin ?? input.metadata.origin ?? '')}`)
        legacy = input.credentialId ? legacy.where('entity_id', '=', input.credentialId) : legacy.where('entity_id', 'is', null)
        const closed = await legacy.returning(['toast_shown_at', 'tenant_id', 'user_id']).execute()
        await this.markTodayDirty(closed)
        legacyToasted = closed.some(row => row.toast_shown_at !== null)
      }
      const text = input.text({
        language: recipient.language?.toLowerCase().startsWith('en') ? 'en' : 'de',
        timeZone: recipient.timezone?.trim() || 'Europe/Vienna',
      })
      if (existing) {
        const reopened = await this.db.updateTable('user_notification').set({
          title: text.title, body: text.body, severity: input.severity, metadata: { ...delivery.metadata, toast_event_at: new Date().toISOString() },
          resolved_at: null, dismissed_at: null, read_at: null, toast_shown_at: delivery.quiet ? new Date() : null, updated_at: new Date(),
        }).where('tenant_id', '=', input.tenantId).where('user_id', '=', recipient.user_id)
          .where('id', '=', existing.id).where('resolved_at', 'is not', null)
          .$if(!stateKey, q => q.where('dismissed_at', 'is', null)).returning('id').executeTakeFirst()
        if (reopened) {
          created += 1
          await this.markTodayDirty([{ tenant_id: input.tenantId, user_id: recipient.user_id }])
        }
        continue
      }
      // The unique tenant/recipient/key index arbitrates concurrent attempts. A duplicate must
      // never re-open a dismissed notice or re-trigger its toast via the generic upsert path.
      const inserted = await this.db.insertInto('user_notification').values({
        id: crypto.randomUUID(), tenant_id: input.tenantId, user_id: recipient.user_id,
        user_profile_id: recipient.id,
        type: tenantBudget ? 'ai.budget_issue' : 'provider.key_issue', severity: input.severity,
        title: text.title, body: text.body,
        href: tenantBudget ? input.metadata.budget_key === 'ai-cost-test'
          ? '/settings/workspace#ai-test-budget-policy' : '/settings/workspace#ai-budget-policy' : input.href ?? '/settings/ai',
        entity_type: !tenantBudget && input.credentialId ? 'tenant_api_key' : null,
        entity_id: tenantBudget ? null : input.credentialId,
        dedupe_key: input.dedupeKey, metadata: delivery.metadata,
        read_at: null, dismissed_at: null, resolved_at: null, toast_shown_at: delivery.quiet || legacyToasted ? new Date() : null,
        created_at: new Date(), updated_at: new Date(),
      }).onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'dedupe_key']).doNothing())
        .returning('id').executeTakeFirst()
      if (inserted) {
        created += 1
        await this.markTodayDirty([{ tenant_id: input.tenantId, user_id: recipient.user_id }])
      }
    }
    return created
  }

  /** Hiding a notice about the own model server settles that failure, not the next one. */
  private async showHiddenLocalNotice(tenantId: string, userId: string, id: string): Promise<number> {
    const shown = await this.db.updateTable('user_notification')
      .set({ dismissed_at: null, read_at: null, toast_shown_at: null, updated_at: new Date() })
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('id', '=', id)
      .where('resolved_at', 'is', null).where('dismissed_at', 'is not', null).returning('id').executeTakeFirst()
    if (!shown) return 0
    await this.markTodayDirty([{ tenant_id: tenantId, user_id: userId }])
    return 1
  }

  /**
   * A Company Setup run ("Einlesen") reached a terminal state. The person who started it has left
   * the page, so this is how they learn the outcome. One notification per run and outcome.
   */
  async notifyCompanySetupFinished(input: {
    tenantId: string
    origin?: NotificationOrigin
    sourceRunId?: string | null
    userId: string
    taskId: string
    companyId: string
    outcome: 'completed' | 'failed'
    metadata: Record<string, unknown>
    text: (profile: { language: 'de' | 'en' }) => { title: string; body: string | null }
  }): Promise<void> {
    const origin = await this.getSourceRunOrigin(input)
    const recipient = (await (this.db as any)
      .selectFrom('user_profiles')
      .select(['id', 'user_id', 'language'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst()) as { id: string; user_id: string; language: string | null } | undefined
    if (!recipient) return
    const dedupeKey = `company.setup_finished:${input.taskId}:${input.outcome}`
    const existing = await this.db
      .selectFrom('user_notification')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', recipient.user_id)
      .where('dedupe_key', '=', dedupeKey)
      .executeTakeFirst()
    if (existing) return
    const text = input.text({
      language: recipient.language?.toLowerCase().startsWith('en') ? 'en' : 'de',
    })
    await this.upsert({
      tenantId: input.tenantId,
      userId: recipient.user_id,
      userProfileId: recipient.id,
      type: 'company.setup_finished',
      severity: input.outcome === 'completed' ? 'success' : 'error',
      title: text.title,
      body: text.body,
      href: `/companies/${input.companyId}`,
      entityType: 'company',
      entityId: input.companyId,
      dedupeKey,
      metadata: input.metadata,
      origin,
    })
  }

  /**
   * An "Audio → Präsentation" job ended. It runs for minutes in the background, so this is how
   * the person who started it learns the outcome. One notification per job and outcome.
   */
  async notifyAudioPresentationFinished(input: {
    tenantId: string
    origin?: NotificationOrigin
    sourceRunId?: string | null
    userId: string
    jobId: string
    outcome: 'done' | 'partial' | 'failed'
    href: string
    /** The deck's revision (uuid) when one exists. */
    revisionId: string | null
    metadata: Record<string, unknown>
    text: (profile: { language: 'de' | 'en' }) => { title: string; body: string | null }
  }): Promise<void> {
    // Forward-only explicit provenance; old unmarked jobs and genuine problems stay visible.
    const origin = await this.getSourceRunOrigin(input)
    if (notificationDelivery({ ...input, origin }).suppressed) return
    if (input.outcome === 'done') {
      // A successful retry closes the old failed/partial result immediately. Keep its
      // original text and link; the newly completed outcome has its own result entry.
      const changed = await this.db.updateTable('user_notification')
        .set({ resolved_at: new Date(), updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('type', '=', 'audio_presentation.finished')
        .where('severity', 'in', ['error', 'warning'])
        .where('resolved_at', 'is', null)
        .where(sql<boolean>`metadata->>'job_id' = ${input.jobId}`)
        .where('dismissed_at', 'is', null)
        .returning(['tenant_id', 'user_id']).execute()
      await this.markTodayDirty(changed)
    }
    const recipient = (await (this.db as any)
      .selectFrom('user_profiles')
      .select(['id', 'user_id', 'language'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst()) as { id: string; user_id: string; language: string | null } | undefined
    if (!recipient) return
    const dedupeKey = `audio_presentation.finished:${input.jobId}:${input.outcome}`
    const existing = await this.db
      .selectFrom('user_notification')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', recipient.user_id)
      .where('dedupe_key', '=', dedupeKey)
      .executeTakeFirst()
    if (existing) return
    const text = input.text({
      language: recipient.language?.toLowerCase().startsWith('en') ? 'en' : 'de',
    })
    await this.upsert({
      tenantId: input.tenantId,
      userId: recipient.user_id,
      userProfileId: recipient.id,
      type: 'audio_presentation.finished',
      severity:
        input.outcome === 'done' ? 'success' : input.outcome === 'partial' ? 'warning' : 'error',
      title: text.title,
      body: text.body,
      href: input.href,
      entityType: input.revisionId ? 'artifact_revision' : null,
      entityId: input.revisionId,
      dedupeKey,
      metadata: input.metadata,
      origin,
    })
  }

  /** Publish one completed result through the existing recipient-scoped notification store. */
  async notifyWorkPlannerNeedsAttention(input: {
    tenantId: string; userId: string; runId: string
    sourceRunId: string | null; threadId: string | null
  }): Promise<void> {
    const origin = await this.getSourceRunOrigin(input)
    const recipient = await this.db.selectFrom('user_profiles').select('id')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId).executeTakeFirst()
    if (!recipient) return
    await this.upsert({
      tenantId: input.tenantId, userId: input.userId, userProfileId: recipient.id,
      type: 'workplanner.needs_attention', severity: 'warning',
      title: 'Ergebnis: braucht Eingriff',
      body: 'Die automatische Übergabe des Ergebnisses ist nach drei Versuchen gescheitert. Die bisherigen Ergebnisse bleiben erhalten.',
      href: input.threadId ? `/chat?conversation=${encodeURIComponent(input.threadId)}` : '/chat',
      entityType: 'workplanner_run', entityId: input.runId,
      dedupeKey: `workplanner.handoff.needs_attention:${input.runId}`,
      metadata: { requires_action: true, workplanner_run_id: input.runId },
      origin, preserveInteractionState: true,
    })
  }

  /** Operational cancellation, with the same origin policy as every other writer. */
  async notifyWorkPlannerCancelled(input: {
    tenantId: string; userId: string; runId: string; sourceRunId: string; threadId: string
    closingSummary?: string
    closingMessageId?: string
  }): Promise<void> {
    const origin = await this.getSourceRunOrigin(input)
    const recipient = await this.db.selectFrom('user_profiles').select('id')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId).executeTakeFirst()
    if (!recipient) return
    const dedupeKey = input.closingSummary && input.closingMessageId
      ? `workplanner.cancelled_report:${input.closingMessageId}` : `workplanner.cancelled:${input.runId}`
    // A closing report is a new result, not a refresh of the earlier cancellation.
    // Recovery must leave its read/dismiss/toast state unchanged once delivered.
    if (input.closingMessageId && await this.db.selectFrom('user_notification').select('id')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('dedupe_key', '=', dedupeKey).executeTakeFirst()) return
    await this.upsert({
      tenantId: input.tenantId, userId: input.userId, userProfileId: recipient.id,
      type: 'result.ready', severity: 'info',
      title: input.closingSummary ? 'Recherche abgebrochen – Teilergebnis verfügbar' : 'Recherche abgebrochen',
      body: input.closingSummary
        ? `Der Abschlussbericht mit den bisherigen Befunden und Lücken ist im Gespräch verfügbar. ${input.closingSummary}`
        : 'Die Recherche wurde abgebrochen. Bisherige Ergebnisse bleiben erhalten; es wird kein weiteres Rechercheergebnis geliefert.',
      href: `/chat?conversation=${encodeURIComponent(input.threadId)}`,
      entityType: 'workplanner_run', entityId: input.runId,
      dedupeKey,
      metadata: { workplanner_run_id: input.runId, status: 'cancelled',
        ...(input.closingMessageId ? { closing_message_id: input.closingMessageId } : {}) },
      origin, preserveInteractionState: true,
    })
  }

  async notifyRoutineDeletionRequested(input: {
    tenantId: string; userId: string; routineId: string; requestId: string; name: string; reason: string; runId: string
  }): Promise<void> {
    const profile = await this.db.selectFrom('user_profiles').select('id')
      .where('user_id', '=', input.userId).executeTakeFirst()
    const now = new Date()
    const changed = await this.db.insertInto('user_notification').values({
      id: input.requestId, tenant_id: input.tenantId, user_id: input.userId, user_profile_id: profile?.id ?? null,
      type: 'routine.delete_requested', severity: 'warning',
      title: 'Routine marked for deletion', body: input.reason,
      href: `/work?routine=${encodeURIComponent(input.routineId)}`, entity_type: 'automation', entity_id: input.routineId,
      dedupe_key: `routine.delete_requested:${input.requestId}`,
      metadata: { routine_name: input.name, agent_session_run_id: input.runId },
      read_at: null, dismissed_at: null, resolved_at: null, toast_shown_at: null, created_at: now, updated_at: now,
    }).returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  async resolveRoutineDeletionRequest(input: {
    tenantId: string; userId: string; routineId: string; requestId: string
  }): Promise<void> {
    const now = new Date()
    const changed = await this.db.updateTable('user_notification').set({ resolved_at: now, updated_at: now })
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('id', '=', input.requestId).where('entity_id', '=', input.routineId)
      .where('type', '=', 'routine.delete_requested').where('resolved_at', 'is', null)
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  /** Called only as a run ends; publishing never scans or reports historical failures. */
  async notifyRoutineRunFailed(input: { tenantId: string; runId: string }): Promise<void> {
    const run = await this.db.selectFrom('automation_run as r')
      .innerJoin('automation as a', 'a.id', 'r.automation_id')
      .innerJoin('automation_trigger as t', 't.automation_id', 'a.id')
      .select(['r.id', 'r.automation_id', 'r.status', 'r.error', 'r.inputs_snapshot',
        'a.name', 'a.created_by', 'a.origin', 'a.report_failures'])
      .where('r.tenant_id', '=', input.tenantId)
      .where('a.tenant_id', '=', input.tenantId)
      .where('r.id', '=', input.runId)
      .where('t.trigger_type', '=', 'schedule')
      .where('t.cadence', 'is not', null)
      .executeTakeFirst()
    if (!run || !run.report_failures || (run.status !== 'failed' && run.status !== 'blocked')) return
    const snapshot = run.inputs_snapshot && typeof run.inputs_snapshot === 'object' && !Array.isArray(run.inputs_snapshot)
      ? run.inputs_snapshot as Record<string, unknown> : {}
    const origin = snapshot.origin === 'acceptance' || snapshot.origin === 'lane_test'
      ? snapshot.origin : run.origin === 'acceptance' || run.origin === 'lane_test' ? run.origin : undefined
    const reason = routineFailureReason(run.error)
    const delivery = notificationDelivery({ origin, metadata: {
      routine_name: run.name, automation_id: run.automation_id, automation_run_id: run.id,
      reason, test_actor: snapshot.test_actor,
      ...(reason === 'cannotYet' ? { detail: (run.error as { message?: unknown } | null)?.message } : {}),
    } })
    if (delivery.suppressed) return
    const userId = run.created_by
    if (!userId) throw new ValidationError('Der Auftraggeber der Routine konnte nicht bestimmt werden.')
    const recipient = (await sql<{ id: string; user_id: string }>`select p.id,p.user_id from user_profiles p
      where p.user_id=${userId}::uuid and exists (
        select 1 from user_roles r where r.tenant_id=${input.tenantId}::uuid
          and r.user_id=p.user_id
      )`.execute(this.db)).rows[0]
    if (!recipient) throw new ValidationError('Der Auftraggeber der Routine gehört nicht zu diesem Arbeitsbereich.')
    const now = new Date()
    // The unique recipient/key index handles concurrent finalization without reopening a dismissed
    // notice or issuing another toast. Acceptance stays in the existing Testdaten bell group.
    const changed = await this.db.insertInto('user_notification').values({
      id: crypto.randomUUID(), tenant_id: input.tenantId, user_id: recipient.user_id,
      user_profile_id: recipient.id, type: 'routine.failed', severity: 'error',
      title: `Routine ‚${run.name}' ist gescheitert`, body: ROUTINE_FAILURE_REASONS[reason],
      href: `/work?routine=${encodeURIComponent(run.automation_id)}`,
      entity_type: 'automation_run', entity_id: run.id,
      dedupe_key: `routine.failed:${run.id}`, metadata: delivery.metadata,
      read_at: null, dismissed_at: null, resolved_at: null,
      toast_shown_at: delivery.quiet ? now : null, created_at: now, updated_at: now,
    }).onConflict(oc => oc.columns(['tenant_id', 'user_id', 'dedupe_key']).doNothing())
      .returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }

  async notifyCalendarPrep(input: {
    tenantId: string
    userId: string
    eventId: string
    startAt: string
    title: string
    body: string
    sourceRefs: string[]
    leadMinutes: number
    origin?: NotificationOrigin
  }): Promise<void> {
    // This writer deliberately suppresses both test origins (B30 section 4.4).
    if (input.origin === 'acceptance' || input.origin === 'lane_test') return
    const dedupeKey = `calendar.prep:${input.eventId}:${input.startAt}`
    const existing = await this.db.selectFrom('user_notification').select('id')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('dedupe_key', '=', dedupeKey).executeTakeFirst()
    if (existing) return
    // Profiles are global; membership is established afresh by the preparation service.
    const recipient = await this.db.selectFrom('user_profiles').select('id')
      .where('user_id', '=', input.userId).executeTakeFirst()
    if (!recipient) return
    await this.upsert({tenantId:input.tenantId, userId:input.userId, userProfileId:recipient.id,
      type:'calendar.prep', severity:'info', title:input.title, body:input.body,
      href:`/calendar?event=${encodeURIComponent(input.eventId)}`,
      entityType:'calendar_event', entityId:input.eventId, dedupeKey, origin:input.origin,
      metadata:{start_at:input.startAt, lead_minutes:input.leadMinutes, source_refs:input.sourceRefs}, preserveInteractionState:true,
    })
  }

  async notifyResultReady(input: {
    tenantId: string
    bResultId?: string
    origin?: NotificationOrigin
    userId: string
    entityType: string
    entityId: string
    title: string
    body: string
    href: string
    metadata?: Record<string, unknown>
  }): Promise<void> {
    let title = input.title, body = input.body
    let metadata = input.metadata
    if (input.bResultId) {
      const stored = (await sql<{ title: string; original_sentence: string }>`SELECT title,original_sentence
        FROM public.b_result WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid
          AND id=${input.bResultId}::uuid AND producer_kind='b' AND result_kind='work_product'
          AND source_ref=${input.entityType+':'+input.entityId}`.execute(this.db)).rows[0]
      if (!stored) throw new Error('B_RESULT_NOT_STORED')
      title = stored.title
      body = stored.original_sentence
      metadata = { ...input.metadata,b_result_id: input.bResultId }
    }
    const recipient = await this.db.selectFrom('user_profiles')
      .select(['id', 'user_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst()
    if (!recipient) return
    const dedupeKey = input.bResultId ? `result.ready:b_result:${input.bResultId}` : `result.ready:${input.entityType}:${input.entityId}`
    const existing = await this.db.selectFrom('user_notification').select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('dedupe_key', '=', dedupeKey)
      .executeTakeFirst()
    if (existing) return
    await this.upsert({
      tenantId: input.tenantId,
      userId: input.userId,
      userProfileId: recipient.id,
      type: 'result.ready', severity: 'success',
      title, body, href: input.href,
      entityType: input.entityType, entityId: input.entityId,
      dedupeKey, metadata, origin: input.origin,
    })
  }

  /** A rejected settings attempt, never the prompt or request body. */
  async notifyProactiveSettingsSaveFailed(input: {
    tenantId: string
    userId: string
    attemptId: string
    facts: { reason: string; field?: string; max_bytes?: number; actual_bytes?: number }
  }): Promise<boolean> {
    const recipient = await this.db.selectFrom('user_profiles').select('id')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .executeTakeFirst()
    if (!recipient) return false
    await this.upsert({
      tenantId: input.tenantId, userId: input.userId, userProfileId: recipient.id,
      type: 'proactive.settings_save_failed', severity: 'error',
      title: input.facts.reason === 'failed' ? 'Proactive save could not be confirmed' : 'Proactive settings were not saved',
      body: input.facts.reason === 'failed'
        ? 'Load the current settings before trying again. Your draft is unchanged.'
        : 'Review the save error and try again. Your draft is unchanged.',
      href: '/settings/sara/proactive', entityType: null, entityId: null,
      dedupeKey: `proactive.settings_save_failed:${input.attemptId.slice(0, 160)}`,
      metadata: input.facts,
    })
    return true
  }

  async notifyProactiveReadFailed(input: { tenantId: string; userId: string; attemptId: string }): Promise<boolean> {
    const recipient = await this.db.selectFrom('user_profiles').select('id')
      .where('user_id', '=', input.userId).executeTakeFirst()
    if (!recipient) return false
    await this.upsert({ tenantId: input.tenantId, userId: input.userId, userProfileId: recipient.id,
      type: 'proactive.read_failed', severity: 'error', title: 'Proactive is temporarily unavailable',
      body: 'The saved state is retained. Loading is retried automatically.', href: '/settings/sara/proactive',
      entityType: null, entityId: null, dedupeKey: `proactive.read_failed:${input.attemptId}`,
      metadata: {}, preserveInteractionState: true })
    return true
  }

  /** One current technical notice for the existing owned send; updates retain user interactions. */
  async syncOutboundSend(input: {
    tenantId: string
    userId: string
    sendId: string
    /** Trusted server provenance only; persisted send-receipt provenance takes precedence. */
    origin?: NotificationOrigin
  }): Promise<void> {
    const sync = async (trx: typeof this.db) => {
      const send = (await sql<{
        id: string; send_status: string; subject: string; draft_id: string | null
        contact_id: string | null; draft_state: string | null
        next_retry_at: Date | string | null; retry_eligible: boolean; run_origin: string | null
      }>`
        SELECT send.id, send.send_status::text AS send_status, send.subject, send.draft_id,
          draft.contact_id, draft.state AS draft_state, send.next_retry_at, send.retry_eligible,
          receipt.result_snapshot #>> '{run_test_provenance,run_origin}' AS run_origin
        FROM public.outbound_send AS send
        LEFT JOIN public.outbound_draft AS draft ON draft.id = send.draft_id
          AND draft.tenant_id = send.tenant_id AND draft.user_id = send.user_id
        LEFT JOIN public.outbound_draft_request AS receipt ON receipt.outbound_send_id = send.id
          AND receipt.tenant_id = send.tenant_id AND receipt.user_id = send.user_id
          AND receipt.operation = 'send'
        WHERE send.id = ${input.sendId}::uuid AND send.tenant_id = ${input.tenantId}::uuid
          AND send.user_id = ${input.userId}::uuid
        FOR SHARE OF send
      `.execute(trx)).rows[0]
      if (!send) throw new Error('OUTBOUND_NOTIFICATION_SEND_UNAVAILABLE')
      // A profile can have another home workspace. Current membership owns delivery authority.
      const recipient = (await sql<{ id: string; language: string | null }>`
        SELECT profile.id, profile.language FROM public.user_profiles AS profile
        WHERE profile.user_id = ${input.userId}::uuid AND EXISTS (
          SELECT 1 FROM public.user_roles AS member
          WHERE member.tenant_id = ${input.tenantId}::uuid AND member.user_id = profile.user_id
            AND member.role IN ('admin', 'user')
        )
      `.execute(trx)).rows[0]
      if (!recipient) throw new Error('OUTBOUND_NOTIFICATION_RECIPIENT_UNAVAILABLE')
      const dedupeKey = `outbound.send:${send.id}`
      const existing = await trx.selectFrom('user_notification').select('metadata')
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
        .where('dedupe_key', '=', dedupeKey).executeTakeFirst()
      const isOrigin = (value: unknown): value is NotificationOrigin => value === 'acceptance' || value === 'lane_test'
      const previousOrigin = existing?.metadata?.origin
      const origin = isOrigin(send.run_origin) ? send.run_origin
        : input.origin ?? (isOrigin(previousOrigin) ? previousOrigin : undefined)
      if (notificationDelivery({ origin }).suppressed) return
      const english = recipient.language?.toLowerCase().startsWith('en') === true
      const subject = send.subject || (english ? '(no subject)' : '(ohne Betreff)')
      const states: Record<string, { severity: NotificationSeverity; title: string; detail: string }> = english ? {
        queued: { severity: 'info', title: 'Email queued', detail: 'You can cancel before sending starts.' },
        sending: { severity: 'info', title: 'Sending email', detail: 'The message is being handed to the mail provider.' },
        sent: { severity: 'success', title: 'Email sent', detail: 'The mail provider accepted the message. Delivery and reading are not confirmed.' },
        cancelled: { severity: 'info', title: 'Email cancelled', detail: 'Sending was cancelled.' },
        failed: { severity: 'error', title: 'Email could not be sent', detail: send.retry_eligible
          ? 'Another sending attempt is scheduled.' : 'Review the send status before trying again.' },
        blocked: { severity: 'warning', title: 'Email sending blocked', detail: 'The message is retained. Review the send status.' },
        delivery_unknown: { severity: 'warning', title: 'Email send outcome unknown', detail: 'Provider acceptance is uncertain. Check the message before retrying.' },
      } : {
        queued: { severity: 'info', title: 'E-Mail vorgemerkt', detail: 'Du kannst abbrechen, bevor der Versand beginnt.' },
        sending: { severity: 'info', title: 'E-Mail wird gesendet', detail: 'Die Nachricht wird an den Mail-Anbieter übergeben.' },
        sent: { severity: 'success', title: 'E-Mail gesendet', detail: 'Der Mail-Anbieter hat die Nachricht angenommen. Zustellung und Lesen sind nicht bestätigt.' },
        cancelled: { severity: 'info', title: 'E-Mail-Versand abgebrochen', detail: 'Der Versand wurde abgebrochen.' },
        failed: { severity: 'error', title: 'E-Mail konnte nicht gesendet werden', detail: send.retry_eligible
          ? 'Ein weiterer Versandversuch ist vorgesehen.' : 'Prüfe den Versandstatus, bevor du es erneut versuchst.' },
        blocked: { severity: 'warning', title: 'E-Mail-Versand gesperrt', detail: 'Die Nachricht bleibt erhalten. Prüfe den Versandstatus.' },
        delivery_unknown: { severity: 'warning', title: 'Ergebnis des E-Mail-Versands unklar', detail: 'Die Annahme durch den Anbieter ist ungewiss. Prüfe die Nachricht vor einem erneuten Versuch.' },
      }
      const text = states[send.send_status]
      if (!text) throw new Error('OUTBOUND_NOTIFICATION_STATE_UNAVAILABLE')
      const { OutboundDeliveryCommands } = await import('./outbound/delivery/OutboundDeliveryCommands')
      const status = await new OutboundDeliveryCommands(trx as typeof this.db).status(
        { tenantId: input.tenantId, userId: input.userId }, send.id)
      const cancellable = status.commands.cancel.available
      const hold = send.send_status === 'queued' && send.next_retry_at !== null ? new Date(send.next_retry_at) : null
      if (hold && !Number.isFinite(hold.getTime())) throw new Error('OUTBOUND_NOTIFICATION_HOLD_INVALID')
      const statusUrl = `/api/outbound/send/${send.id}`
      await new NotificationService(trx as typeof this.db).upsert({
        tenantId: input.tenantId, userId: input.userId, userProfileId: recipient.id,
        type: 'outbound.send', severity: text.severity, title: text.title,
        body: `${subject}\n${text.detail}`, href: send.contact_id ? `/contacts/${send.contact_id}` : '/emails',
        entityType: 'outbound_send', entityId: send.id, dedupeKey, origin,
        preserveInteractionState: true,
        metadata: { presentation: 'outbound_send', send_id: send.id, draft_id: send.draft_id,
          contact_id: send.contact_id, draft_state: send.draft_state, state: send.send_status,
          status_url: statusUrl, subject: send.subject, hold_until: hold?.toISOString() ?? null,
          cancel: { method: 'POST', url: `${statusUrl}/cancel`, available: cancellable } },
      })
      // This type is never auto-resolved on provider acceptance: the sent notice stays until
      // the user dismisses it. Generic upsert already marks the existing Today carrier dirty.
    }
    if (this.db.isTransaction) await sync(this.db)
    else await this.db.transaction().execute(sync)
  }

  /** Keep the existing receipt and its interactions while either side of the same outage is open. */
  private async notifyMailboxIssue(input: MailboxNoticeInput) {
    const deliver = async (trx: typeof this.db) => {
      const none = { created: false, created_at: null, id: null }
      if (input.origin === 'lane_test') return none
      const { readMailboxNotice } = await import('./IntegrationSyncFailureInfo')
      const issue = await readMailboxNotice(trx, input)
      if (!issue) return none
      const { account, recipient, origin } = issue
      const userId = account.user_id!
      const sourceRef = `integration_account:${account.id}`
      const open = trx.selectFrom('user_notification').select(['id', 'created_at', 'entity_id', 'dedupe_key', 'severity', 'title', 'body', 'metadata'])
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', userId)
        .where('type', '=', 'sara.info').where('entity_type', '=', 'integration_sync_episode')
        .where(sql<boolean>`(resolved_at IS NULL OR metadata#>>'{brief_state,action}' = 'done')
          AND metadata->>'mailbox_ended' IS DISTINCT FROM 'true'`)
        .where(sql<boolean>`metadata->>'source_ref' = ${sourceRef}
          AND metadata->>'origin' IS NOT DISTINCT FROM ${origin ?? null}`)
      const previous = await open.orderBy('created_at', 'asc').orderBy('id', 'asc').execute()
      const current = previous.find(row => (issue.send || row.metadata?.connection_problem === 'send')
        || issue.read && (issue.readEpisode ? row.entity_id === issue.readEpisode ||
          row.metadata?.provenance?.sync_episode_id === issue.readEpisode
          : row.metadata?.provenance?.failed_since === issue.failedSince))
      const service = new NotificationService(trx)
      const obsolete = previous.filter(row => row.id !== current?.id || !issue.read && !issue.send)
      if (obsolete.length) {
        const changed = await trx.updateTable('user_notification').set({
          resolved_at: sql`coalesce(resolved_at, now())`, metadata: sql`metadata || '{"mailbox_ended":true}'::jsonb`,
        }).where('tenant_id', '=', input.tenantId).where('user_id', '=', userId)
          .where('id', 'in', obsolete.map(row => row.id)).returning(['tenant_id', 'user_id']).execute()
        await service.markTodayDirty(changed)
      }
      if (!issue.read && !issue.send) return none
      // Acknowledgements survive updates. A later outage keeps the previous receipt in history.
      const entityId = current?.entity_id ?? issue.readEpisode ?? randomUUID()
      const dedupeKey = current?.dedupe_key ?? `sara.info:integration_sync_episode:${entityId}${origin ? `:${origin}` : ''}`
      const href = `/settings/integrations?account=${account.id}`
      const metadata = {
        item_kinds: ['warning', 'task'], account_id: account.id, urgency: 'normal', needs_decision: false,
        source_ref: sourceRef, source_label: issue.label,
        ...(issue.send ? { connection_problem: 'send' } : {}),
        ...(issue.read ? { mail_sync_failed: true } : {}),
        provenance: { actor: 'integration_sync', requested_by_user_id: userId, account_id: account.id,
          episode_id: entityId, sync_episode_id: issue.readEpisode, failed_since: issue.failedSince,
          next_retry_at: issue.read ? account.next_retry_at?.toISOString() ?? null : null,
          ...(issue.reason ? { reason: issue.reason } : {}), ...(origin ? { origin } : {}) },
      }
      const sameProblem = current?.severity === 'warning' && current.title === issue.title && current.body === issue.message &&
        current.metadata?.connection_problem === metadata.connection_problem && current.metadata?.mail_sync_failed === metadata.mail_sync_failed &&
        current.metadata?.provenance?.sync_episode_id === issue.readEpisode && current.metadata?.provenance?.failed_since === issue.failedSince
      if (!sameProblem) {
        await service.upsert({ tenantId: input.tenantId, userId, userProfileId: recipient.id,
          type: 'sara.info', severity: 'warning', title: issue.title, body: issue.message, href,
          entityType: 'integration_sync_episode', entityId, dedupeKey, preserveInteractionState: true, origin, metadata })
      }
      if (issue.read && !issue.reason) {
        // A previous generic heartbeat warning for this same import is now represented by this receipt.
        const merged = await trx.updateTable('user_notification').set({ resolved_at: new Date() })
          .where('tenant_id', '=', input.tenantId).where('user_id', '=', userId)
          .where('type', '=', 'integration.issue').where('entity_type', '=', 'integration_account').where('entity_id', '=', account.id)
          .where('resolved_at', 'is', null)
          .where(sql<boolean>`metadata->>'mail_sync_failed' = 'true' AND metadata->>'origin' IS NOT DISTINCT FROM ${origin ?? null}`)
          .returning(['tenant_id', 'user_id']).execute()
        await service.markTodayDirty(merged)
      }
      const saved = current ?? await trx.selectFrom('user_notification').select(['id', 'created_at'])
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', userId).where('dedupe_key', '=', dedupeKey).executeTakeFirst()
      return { created: !current && Boolean(saved), created_at: saved?.created_at.toISOString() ?? null, id: saved?.id ?? null }
    }
    return this.db.isTransaction ? deliver(this.db) : this.db.transaction().execute(deliver)
  }

  /** Deliver SARA's source receipt. Mailbox receipts follow the observed account state. */
  async notifySaraInfo(input: MailboxNoticeInput | {
    tenantId: string; userId: string; title: string; message: string; sourceKey: string | null
    sourceLabel: string | null; entityType: string | null; entityId: string | null; href: string
    decisionOrigin?: SaraDecisionOrigin
    urgency: 'normal' | 'time_critical'; needsDecision: boolean; decisionQuestion?: string
    options?: TodayDecisionOption[] | null
    /** Server-owned persisted result identity; never a tool argument. */
    bResultId?: string
    /** Mail time for a recovered receipt that must enter history as read. */
    historicalMailDate?: Date
    factCheck?: 'nicht_belegt' | 'noch_nicht_geprueft'
    provenance: { actor: 'sara_background'; requested_by_user_id: string; session_id: string
      run_id: string; step_id: string; wake_id: string | null; [key: string]: unknown }
      | { actor: 'proactive_scheduler'; requested_by_user_id: string; session_id: string; wake_id: string }
      | { actor: 'mail_processing'; requested_by_user_id: string; operation_id: string }
  }): Promise<{ created: boolean; created_at: string | null; id: string | null }> {
    if ('accountId' in input) return this.notifyMailboxIssue(input)
    const deliver = async (trx: typeof this.db) => {
      const entityId = input.entityId || null
      const decision = input.decisionOrigin
      const questionKey = decision && input.decisionQuestion
        ? createHash('sha256').update(JSON.stringify([
          input.decisionQuestion.normalize('NFC').trim().replace(/\s+/gu, ' '), input.sourceKey,
        ])).digest('hex')
        : null
      if (decision && !questionKey) throw new Error('SARA_INFO_DECISION_QUESTION_REQUIRED')
      const payment = !decision && input.entityType === 'email_message' && entityId ? await readEmailPaymentResult(trx, {
        tenantId: input.tenantId, userId: input.userId, emailMessageId: entityId,
      }) : null
      const resultId = payment?.id ?? input.bResultId
      const sourceKey = payment ? `sara.info:payment:${payment.payment_key}` : input.sourceKey
      const dedupeKey = questionKey && decision ? `sara.info:question:${questionKey}:${decision.step_id}`
        : payment ? `sara.info:payment:${payment.payment_key}` : !entityId && input.bResultId
          ? `sara.info:b_result:${input.bResultId}` : `sara.info:${input.entityType}:${entityId}`
      const lockKey = questionKey ?? dedupeKey
      // Serialize competing deliveries of this exact source; the existing upsert may update
      // other types, but an info must leave every byte and interaction timestamp untouched.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([input.tenantId, input.userId, lockKey])}, 0))`.execute(trx)
      // Profiles have a home workspace; current membership owns delivery authority.
      // Check it before returning an old receipt too, so a revoked member gets no receipt.
      const recipient = (await sql<{ id: string }>`select p.id from user_profiles p
        where p.user_id=${input.userId}::uuid and exists (
          select 1 from user_roles r where r.tenant_id=${input.tenantId}::uuid
            and r.user_id=p.user_id and r.role in ('admin','user')
        )`.execute(trx)).rows[0]
      if (!recipient) throw new Error('SARA_INFO_RECIPIENT_UNAVAILABLE')
      if (input.provenance.actor === 'proactive_scheduler') {
        const source = input.provenance
        if (source.requested_by_user_id !== input.userId || input.entityType !== 'proactive_wake_failure' ||
            input.entityId !== source.wake_id || input.sourceKey !== `proactive.wakeup:${source.wake_id}`)
          throw new Error('SARA_INFO_SOURCE_SCOPE_MISMATCH')
        const wake = await lockWakeNotificationSource({ tenantId: input.tenantId, trx }, {
          userId: input.userId, sessionId: source.session_id, wakeId: source.wake_id,
        })
        if (!wake) throw new Error('SARA_INFO_SOURCE_SCOPE_MISMATCH')
      }
      const scoped = trx.selectFrom('user_notification').select(['id', 'created_at', 'metadata'])
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      if (questionKey && decision) {
        const previousCall = await scoped.where('type', '=', 'sara.info')
          .where(sql<boolean>`metadata->>'question_key' = ${questionKey}`)
          .where(sql<boolean>`metadata->'decision_origins' @> ${JSON.stringify([{ step_id: decision.step_id }])}::jsonb`)
          .executeTakeFirst()
        if (previousCall) return { created: false, created_at: previousCall.created_at.toISOString(), id: previousCall.id }
        const open = await scoped.where('type', '=', 'sara.info')
          .where(sql<boolean>`metadata->>'question_key' = ${questionKey}`)
          .where('dismissed_at', 'is', null).where('resolved_at', 'is', null)
          .orderBy('created_at', 'asc').orderBy('id', 'asc').forUpdate().executeTakeFirst()
        if (open) {
          await trx.updateTable('user_notification').set({
            metadata: sql`jsonb_set(metadata, '{decision_origins}', (metadata->'decision_origins') || ${JSON.stringify([decision])}::jsonb)`,
          }).where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId).where('id', '=', open.id).execute()
          return { created: false, created_at: open.created_at.toISOString(), id: open.id }
        }
      } else {
        const existing = await scoped.where(eb => {
          const currentKey = eb('dedupe_key', '=', dedupeKey)
          // Earlier deliveries may have used a result key for this same source.
          return entityId ? eb.or([currentKey, eb.and([
            eb('type', '=', 'sara.info'),
            sql<boolean>`metadata->>'question_key' IS NULL`,
            eb('entity_type', '=', input.entityType),
            eb('entity_id', '=', entityId),
          ])]) : currentKey
        }).orderBy('created_at', 'asc').orderBy('id', 'asc').limit(1).executeTakeFirst()
        if (existing) return { created: false, created_at: existing.created_at.toISOString(), id: existing.id }
      }
      const parsedOptions = todayDecisionOptionsSchema.safeParse(input.needsDecision ? input.options ?? null : null)
      if (!parsedOptions.success) throw new Error('SARA_INFO_DECISION_OPTIONS_INVALID')
      const options = parsedOptions.data?.length ? parsedOptions.data : null
      const service = new NotificationService(trx as typeof this.db)
      const origin = input.provenance.actor === 'sara_background'
        ? await service.getSourceRunOrigin({ tenantId: input.tenantId, sourceRunId: input.provenance.run_id })
        : undefined
      await service.upsert({ tenantId: input.tenantId, userId: input.userId, userProfileId: recipient.id,
        type: 'sara.info', severity: 'info', title: input.title, body: input.message, href: input.href,
        entityType: input.entityType, entityId, dedupeKey, preserveInteractionState: true, origin,
        ...(input.historicalMailDate ? { historicalMailDate: input.historicalMailDate } : {}),
        metadata: { urgency: input.urgency, needs_decision: input.needsDecision,
          decision_question: input.decisionQuestion ?? null, options, source_label: input.sourceLabel,
          source_ref: sourceKey, provenance: input.provenance,
          ...(decision ? { question_key: questionKey, decision_origins: [decision] } : {}),
          ...(resultId ? { b_result_id: resultId } : {}),
          ...(input.factCheck ? { fact_check: input.factCheck } : {}) } })
      const saved = await trx.selectFrom('user_notification').select(['id', 'created_at'])
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
        .where('dedupe_key', '=', dedupeKey).executeTakeFirst()
      return { created: Boolean(saved), created_at: saved?.created_at.toISOString() ?? null, id: saved?.id ?? null }
    }
    return this.db.isTransaction ? deliver(this.db) : this.db.transaction().execute(deliver)
  }

  /** The existing Decide comment is the authenticated answer to a SARA question. */
  async recordSaraDecisionReply(input: { tenantId: string; userId: string; notificationId: string; eventId: string; text: string; actionKind?: 'keep_as_is' | 'prepared' }) {
    const { tenantId, userId, notificationId, eventId, text } = input
    const question = await this.db.selectFrom('user_notification').select(['metadata', 'title'])
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('id', '=', notificationId)
      .where('type', '=', 'sara.info').forUpdate().executeTakeFirst()
    if (!question?.metadata?.question_key || question.metadata.decision_reply) return
    const now = new Date()
    const reply = { event_id: eventId, text, answered_at: now.toISOString(), ...(input.actionKind ? { action_kind: input.actionKind } : {}) }
    const changed = await this.db.updateTable('user_notification').set({
      metadata: sql`jsonb_set(metadata, '{decision_reply}', ${JSON.stringify(reply)}::jsonb)`,
      dismissed_at: now, updated_at: now,
    }).where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('id', '=', notificationId)
      .returning(['tenant_id', 'user_id']).execute()

    const { WaitRequestService } = await import('../ai-employees/canonical/runtime/WaitRequestService')
    const { wakeSessionForWaitInTransaction, runtimeEventDraftForWaitTransition } =
      await import('../ai-employees/canonical/runtime/WaitRequestRuntime')
    const { persistRuntimeEventInTransaction } = await import('../ai-employees/canonical/runtime/emitRuntimeEvent')
    const { readBackgroundSourceObject } = await import('./read-adapters/BackgroundWorkReadAdapter')
    const threadIds = new Set<string>()
    const origins = question.metadata.decision_origins as SaraDecisionOrigin[]
    for (const origin of [...origins].sort((a, b) => a.session_id.localeCompare(b.session_id))) {
      // A revoked source cannot travel with the reply. The authenticated owner's words
      // still resolve the question, even when the producer no longer has the source.
      const sourceReadable = !origin.source_ref || await readBackgroundSourceObject(this.db, { tenantId, userId }, origin.source_ref)
      if (origin.thread_id) {
        if (threadIds.has(origin.thread_id)) continue
        const thread = await this.db.selectFrom('chat_threads as thread')
          .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'thread.tenant_id')
            .onRef('session.source_entity_id', '=', 'thread.id'))
          .select('thread.id').where('thread.tenant_id', '=', tenantId)
          .where('thread.id', '=', origin.thread_id).where('thread.owner_user_id', '=', userId)
          .where('thread.visibility', '=', 'private').where('thread.is_archived', '=', false)
          .where('session.id', '=', origin.session_id).where('session.source_entity_type', '=', 'chat_thread')
          .forNoKeyUpdate('thread').executeTakeFirst()
        if (!thread) continue
        await this.db.insertInto('chat_messages').values({
          id: crypto.randomUUID(), thread_id: thread.id, role: 'system', semantic_type: 'system_notice',
          message_key: 'chat.runtime.saraDecisionReply', ai_context_enabled: true,
          content: formatSaraDecisionReply(sourceReadable ? question.metadata.decision_question : null, text, input.actionKind === 'prepared'),
          used_snippets: [], sources: [], agent_session_id: origin.session_id, agent_session_run_id: origin.run_id,
          created_at: now, message_params: { sara_decision_notification_id: notificationId, sender: { class: 'machine' } } as any,
        }).execute()
        threadIds.add(thread.id)
        continue
      }
      // Distinct questions can be answered concurrently. This session lock makes the last
      // reply the single wake producer for the waiting run.
      await agentSessionRepository.lockAgentSession(agentSessionRepository.agentSessionScope(tenantId, this.db), origin.session_id)
      const waits = new WaitRequestService(this.db)
      // An answer can arrive before the asking step parks. The park checks this same locked
      // notification and continues the live run with the persisted answer in that case.
      const wait = await waits.resolveWaitAsSystem({ requestId: origin.step_id, tenantId, mechanic: 'reply',
        resolution: { notification_id: notificationId, answer_event_id: eventId, replied_by_user_id: userId }, now })
      if (wait.outcome !== 'resolved') continue
      if (wait.wait.sessionId !== origin.session_id || wait.wait.runId !== origin.run_id ||
          wait.wait.payload.notification_id !== notificationId) throw new Error('SARA_DECISION_WAIT_SCOPE_MISMATCH')
      const otherWait = await this.db.selectFrom('agent_session_wait').select('request_id')
        .where('tenant_id', '=', tenantId).where('session_id', '=', origin.session_id).where('run_id', '=', origin.run_id)
        .where('kind', '=', 'human_question').where('status', '=', 'open')
        .where(sql<boolean>`payload_json ? 'notification_id'`).executeTakeFirst()
      if (otherWait) continue
      const woken = await wakeSessionForWaitInTransaction({ db: this.db, wait: wait.wait, eventType: 'wait.resolved',
        payload: { sara_decision_notification_id: notificationId, answer_event_id: eventId, requested_by_user_id: userId }, now })
      if (woken) {
        await persistRuntimeEventInTransaction(this.db, runtimeEventDraftForWaitTransition(wait.wait, 'wait.resolved', now))
      }
    }
    await this.markTodayDirty(changed)
  }

  /** The reply belongs only to a recorded producer. A reference never grants access to the source. */
  async readSaraDecisionReplies(input: { tenantId: string; userId: string; notificationIds?: string[]; sessionId: string; askingRunId: string }) {
    const questions = await this.db.selectFrom('user_notification').select(['id', 'metadata'])
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('type', '=', 'sara.info').where(sql<boolean>`metadata->>'question_key' IS NOT NULL AND metadata ? 'decision_reply'`)
      .where(sql<boolean>`metadata->'decision_origins' @> ${JSON.stringify([{
        session_id: input.sessionId, run_id: input.askingRunId,
      }])}::jsonb`)
      .$if(input.notificationIds !== undefined, query => query.where('id', 'in', input.notificationIds!))
      .orderBy('created_at').orderBy('id').execute()
    const { readBackgroundSourceObject } = await import('./read-adapters/BackgroundWorkReadAdapter')
    const replies: { notificationId: string; eventId: string; text: string }[] = []
    for (const question of questions) {
      const answer = question.metadata?.decision_reply
      if (typeof answer?.text !== 'string' || typeof answer.event_id !== 'string') continue
      const origins = question.metadata.decision_origins as SaraDecisionOrigin[]
      const matching = origins.filter(origin => origin.session_id === input.sessionId && origin.run_id === input.askingRunId)
      let questionText: string | null = question.metadata.decision_question
      for (const origin of matching) {
        if (origin.source_ref && !await readBackgroundSourceObject(this.db, input, origin.source_ref)) questionText = null
      }
      replies.push({ notificationId: question.id, eventId: answer.event_id, text: formatSaraDecisionReply(questionText, answer.text, answer.action_kind === 'prepared') })
    }
    return replies
  }

  /** Invalidate the existing saved Today carrier only after a semantic notification write.
   * Returned recipients are source authority; no section creation, context override or extra grant.
   */
  private async markTodayDirty(rows: readonly { tenant_id: string; user_id: string }[]): Promise<void> {
    const usersByTenant = new Map<string, Set<string>>()
    for (const row of rows) {
      if (!row.tenant_id || !row.user_id) continue
      const users = usersByTenant.get(row.tenant_id) ?? new Set<string>()
      users.add(row.user_id)
      usersByTenant.set(row.tenant_id, users)
    }
    for (const [tenantId, userIds] of usersByTenant) {
      const changed = await this.db.updateTable('lagebild_section').set({
        stale_since: sql`coalesce(stale_since, now())`, dirty_version: sql`dirty_version + 1`,
      }).where('tenant_id', '=', tenantId).where('user_id', 'in', [...userIds])
        .where('section', '=', 'today').returning('user_id').execute()
      for (const row of changed) console.info({ event: 'today_mark_dirty', reason: 'user_notification',
        tenant_id: tenantId, user_id: row.user_id })
    }
  }

  private async upsert(input: {
    tenantId: string
    userId: string
    userProfileId: string | null
    type: string
    severity: NotificationSeverity
    title: string
    body: string | null
    href: string | null
    entityType: string | null
    entityId: string | null
    dedupeKey: string
    metadata?: Record<string, any>
    quiet?: boolean
    origin?: NotificationOrigin
    preserveInteractionState?: boolean
    historicalMailDate?: Date
  }): Promise<void> {
    const delivery = notificationDelivery(input)
    if (delivery.suppressed) return
    const metadata = { ...delivery.metadata }
    delete metadata[QUIET_HOURS_TOAST_MARKER]
    const muted = input.quiet || delivery.quiet || input.historicalMailDate !== undefined
    // Both update paths preserve the stored deferral state. Only the insert can create the marker,
    // and a repeated SARA info keeps its original toast receipt (including intentionally muted ones).
    const now = new Date()
    const changes = {
      severity: input.severity,
      title: input.title,
      body: input.body,
      href: input.href,
      metadata: sql`${JSON.stringify(metadata)}::jsonb
        || CASE WHEN metadata ? 'brief_state' THEN jsonb_build_object('brief_state', metadata->'brief_state') ELSE '{}'::jsonb END
        || CASE WHEN metadata ? ${quietHoursToastKey} THEN jsonb_build_object(${quietHoursToastKey}, metadata->${quietHoursToastKey}) ELSE '{}'::jsonb END`,
      ...(delivery.quiet && input.type !== 'sara.info' ? { toast_shown_at: now } : {}),
      ...(input.preserveInteractionState ? {} : {
        dismissed_at: sql<Date|null>`CASE WHEN metadata#>>'{brief_state,action}'='hide' THEN dismissed_at ELSE NULL END`,
        resolved_at: sql<Date|null>`CASE WHEN metadata#>>'{brief_state,action}'='done' THEN resolved_at ELSE NULL END`,
      }),
      updated_at: now,
    }
    const updateExisting = this.db
      .updateTable('user_notification')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('dedupe_key', '=', input.dedupeKey)
    const updateResult = await updateExisting
      .set({ user_profile_id: input.userProfileId, ...changes })
      .executeTakeFirst()

    if (Number(updateResult.numUpdatedRows || 0) > 0) {
      await this.markTodayDirty([{ tenant_id: input.tenantId, user_id: input.userId }])
      return
    }

    const recordedAt = input.type === 'sara.info' ? new Date() : now
    const createdAt = input.historicalMailDate ?? recordedAt
    const insertMetadata = { ...metadata }
    if (input.type === 'sara.info' && !muted && isImportantNotificationToast({ severity: input.severity, metadata })
      && !input.title.startsWith('TEST ') && metadata.legacy_test !== true && metadata.legacy_test !== 'true') {
      const quiet = await this.getQuietHours(input.tenantId, input.userId, createdAt)
      if (quiet.active && !quiet.invalid) insertMetadata[QUIET_HOURS_TOAST_MARKER] = true
    }

    const inserted = await this.db
      .insertInto('user_notification')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        user_profile_id: input.userProfileId,
        type: input.type,
        severity: input.severity,
        title: input.title,
        body: input.body,
        href: input.href,
        entity_type: input.entityType,
        entity_id: input.entityId,
        metadata: insertMetadata,
        dedupe_key: input.dedupeKey,
        read_at: input.historicalMailDate ? recordedAt : null,
        dismissed_at: null,
        resolved_at: null,
        toast_shown_at: muted ? recordedAt : null,
        created_at: createdAt,
        updated_at: recordedAt,
      })
      .onConflict(oc => oc.columns(['tenant_id', 'user_id', 'dedupe_key']).doNothing())
      .executeTakeFirst()
    if (Number(inserted.numInsertedOrUpdatedRows ?? 0) > 0) {
      await this.markTodayDirty([{ tenant_id: input.tenantId, user_id: input.userId }])
      return
    }

    // A competing insert owns the creation marker. Handle dedupe conflicts without aborting
    // the surrounding recipient/source transaction.
    const changed = await updateExisting.set(changes).returning(['tenant_id', 'user_id']).execute()
    await this.markTodayDirty(changed)
  }
}

export const notificationService = new NotificationService()
