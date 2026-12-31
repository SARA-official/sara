import { isWorkerDrainRequested } from '../workers/workerDrainControl'
import * as emailMessageSync from '../db/repositories/emailMessage'
import { CalDavClient, CalDavError } from './CalDavClient'
import { CalDavCalendarSync, type CalDavSyncResult } from './CalDavCalendarSync'
import { CardDavContactSync, type CardDavSyncResult } from './CardDavContactSync'
import { cardDavClient } from './CardDavClient'
import { OAUTH_RECONNECT_REQUIRED } from './OAuthReconnectRequired'
import { upsertEmailAttachmentIdentity } from './EmailAttachmentIdentityService'
import { ImapSyncPhaseTimings } from './ImapSyncPhaseTimings'
import { emailMessageRawSql, offloadEmailMessageRaw, hydrateEmailMessageRaw } from './EmailMessageRawService'
import { captureEmailMessageEml, releaseEmailMessageRaw } from './EmailSourceObjectStore'
import { readGoogleCalendarPages, readGoogleCalendarChanges, readGoogleCalendarSeries, googleCalendarRowInWindow } from './googleCalendarSeries'
import { microsoftCalendarIdType, microsoftCalendarPreferHeader, microsoftCalendarIdsToTranslate, translateMicrosoftCalendarIds, convertMicrosoftCalendarIdentityRows, immutableMicrosoftCalendarCursor, type MicrosoftCalendarIdType } from './microsoftCalendarIdentity'
import { MicrosoftSeriesInventory, readMicrosoftCalendarSeries } from './microsoftCalendarSeries'
import { createHeartbeatConfig } from '../heartbeat/config'
import { classifyProviderEmail, emailProviderUnchanged, microsoftMailEvidence, providerEmailFlags, syncValueEqual, calendarDay, type EmailFolderRole } from './externalSyncChanges'
import { createMicrosoftGraphClient, createProtectedMicrosoftMailClient, resolveMicrosoftGraphSyncAttemptTimeoutMs } from './MicrosoftEmailService'
import { prepareMicrosoftFolderInventory, type MicrosoftFolderInventoryMetrics } from './mail/microsoft/folderInventory'
import { createHash, randomUUID } from 'crypto'
import { simpleParser } from 'mailparser'
import type { FetchMessageObject } from 'imapflow'
import { redactSensitiveErrorMessage } from './logging/SensitiveLogRedaction'
import { resolveMicrosoftIsAllDay } from './calendarAllDayInheritance'
import { OAuth2Client } from 'google-auth-library'
import { google } from 'googleapis'
import { ResponseType, type Client } from '@microsoft/microsoft-graph-client'
import { sql } from 'kysely'
import { env } from '../config/env'
import { getDatabase } from '../config/database'
import { IntegrationAccountRecord, integrationAccountService, type SyncItemBatch } from './IntegrationAccountService'
import { assetService } from './AssetService'
import { emailMessageNormalizationService } from './EmailMessageNormalizationService'
import { emailMessageSpeakerViewService, emailSpeakerSourceHashSql, emailSpeakerViewInsertSql, emailSpeakerSegmentsInsertSql } from './EmailMessageSpeakerViewService'
import { emailThreadingService } from './EmailThreadingService'
import { emailSenderPolicyService } from './EmailSenderPolicyService'
import { emailMessageCorrespondencePredicate } from './MailIdentityService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import {
  CALENDAR_PROCESSING_CUTOFF_POLICY,
  isAfterBackgroundProcessingCutoff,
  isCalendarEventAfterBackgroundProcessingCutoff,
} from '../workers/processingCutoff'
import { devControlEmailReportHook } from '../plugins/dev-control-email-report'
import { decodeHtmlEntities } from '../utils/decodeHtmlEntities'
import { CALENDAR_SYNC_FORWARD_MONTHS, integrationSyncProfileService, type SyncTrigger } from './IntegrationSyncProfileService'
import {
  buildContactsCursorAfterRun,
  shouldSkipLimitedContactsHeartbeat,
} from './contactsSyncLimitCursor'
import {
  imapMailboxService,
  resolveFolderRoles,
  normalizeParsedRfc822Message,
  type ImapFolderCursor,
  type ImapInvitationInventory,
  type ImapInvitationLocator,
  type ImapFolderDescriptor,
  type ImapFolderMode,
  type ImapFolderRole,
} from './ImapMailboxService'

interface ProductSyncResult {
  paused_for_worker_drain?: boolean
  acquisition?: {
    scope: 'exact_message'
    enumeration: 'complete' | 'incomplete'
    content: 'metadata_only' | 'scheduled_or_size_skipped' | 'unavailable'
  }
  success: boolean
  synced_count: number
  created: number
  updated: number
  deleted: number
  skipped: number
  errors: string[]
}

interface ProviderSyncResult {
  success: boolean
  calendar?: ProductSyncResult
  contacts?: ProductSyncResult
  email?: ProductSyncResult
  errors: string[]
}

type MailSyncWindow = '6m' | '1y' | '2y' | '3y' | 'all'

/** A contacts product that had nothing to do this tick: no sync_run, nothing fetched. */
function emptyContactsResult(): ProductSyncResult {
  return {
    success: true,
    synced_count: 0,
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: [],
  }
}

interface SyncExecutionContext {
  trigger?: SyncTrigger
  requestProfile?: Record<string, any> | null
}

type ThreadRefreshMode = 'inline' | 'defer'

function isSourceAfterProcessingCutoff(sourceTimestamp: Date | null): boolean {
  return isAfterBackgroundProcessingCutoff(
    sourceTimestamp,
    env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  )
}

/** Calendar variant of the cutoff: current and upcoming events pass, see the helper's docs. */
function isCalendarEventAfterProcessingCutoff(event: {
  createdAt: Date | string | null
  lastModifiedAt: Date | string | null
  occursAt: Date | string | null
  openRecurrence: boolean
}): boolean {
  return isCalendarEventAfterBackgroundProcessingCutoff(
    event,
    env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  )
}

/**
 * Whether a stored calendar delta cursor may be resumed under the active cutoff rule. Without a
 * cutoff nothing was ever skipped; with one, a cursor written under another rule may already sit
 * past events that rule skipped, so it is re-baselined once.
 */
function calendarCursorMatchesCutoffPolicy(policy: unknown): boolean {
  if (!env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC) return true
  return policy === CALENDAR_PROCESSING_CUTOFF_POLICY
}

/** Reserved key next to the per-calendar Google sync tokens; calendar ids never start with `__`. */
const GOOGLE_CALENDAR_CUTOFF_POLICY_KEY = '__cutoff_policy'

/** A Google RRULE series without an UNTIL on or before the cutoff (COUNT counts as open). */
function isGoogleRecurrenceOpenAfterCutoff(recurrence: unknown): boolean {
  if (!Array.isArray(recurrence)) return false
  const rules = recurrence.filter(
    (line): line is string => typeof line === 'string' && line.startsWith('RRULE:')
  )
  if (rules.length === 0) return false
  return rules.some((rule) => {
    const until = /UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?/.exec(rule)
    if (!until) return true
    const [, y, mo, d, h = '23', mi = '59', sec = '59'] = until
    return isAfterBackgroundProcessingCutoff(
      `${y}-${mo}-${d}T${h}:${mi}:${sec}Z`,
      env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    )
  })
}

/** A Microsoft recurring series whose range is not known to end on or before the cutoff. */
function isMicrosoftRecurrenceOpenAfterCutoff(recurrence: any): boolean {
  if (!recurrence || typeof recurrence !== 'object') return false
  const range = recurrence.range || {}
  if (range.type !== 'endDate') return true
  return isAfterBackgroundProcessingCutoff(
    range.endDate || null,
    env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  )
}

interface AttachmentSyncResult {
  metadataCount: number
  ingestQueued: number
  skippedFiles: number
  failedFiles: number
}

interface AttachmentRepairResult {
  attempted: number
  queued: number
  skippedFiles: number
  failedFiles: number
}

interface GmailThrottleEvent {
  reason: string
  retryAfterMs: number
  statusCode: number | null
}

interface CalendarEventProjection {
  tenantId: string
  userId: string
  provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'caldav'
  sourceAccountId: string
  sourceObjectId: string
  calendarContainerId: string | null
  icalUid: string | null
  title: string | null
  description: string | null
  location: string | null
  startDateTime: string | null
  endDateTime: string | null
  startDate: string | null
  endDate: string | null
  status: string | null
  visibility: string | null
  recurrenceRule: string | null
  recurrenceRaw: any
  seriesMasterSourceObjectId: string | null
  recurrenceId: string | null
  originalStartTime: string | null
  conference: any
  sourceEtag: string | null
  sourceLastModifiedAt: string | null
  deleted: boolean
  raw: any
  preserveExistingWhenMissing?: boolean
}

interface CalendarEventExistingRow {
  calendar_container_id: string | null
  sync_state: string
  deleted_at: Date | null
  id: string
  title: string | null
  ical_uid: string | null
  description: string | null
  location: string | null
  is_all_day: boolean | null
  start_time: Date | null
  end_time: Date | null
  start_date: string | null
  end_date: string | null
  status: string | null
  visibility: string | null
  recurrence_rule: string | null
  recurrence_raw: any
  series_master_source_object_id: string | null
  recurrence_id: string | null
  original_start_time: Date | null
  conference: any
  source_etag: string | null
  source_last_modified_at: Date | null
  raw: any
}

interface MicrosoftSeriesMasterFallback {
  id: string
  title: string | null
  description: string | null
  location: string | null
  status: string | null
  visibility: string | null
  recurrence_rule: string | null
  recurrence_raw: any
  conference: any
  ical_uid: string | null
  source_etag: string | null
  source_last_modified_at: Date | null
  /** Graph delta occurrences omit `isAllDay`; the series master carries it. */
  is_all_day: boolean
  attendees: Array<{
    name: string | null
    email: string | null
    role: string | null
    responseStatus: string | null
    isOrganizer: boolean
    isSelf: boolean
  }>
}

function normalizeEmailAddress(raw: string | undefined | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.toLowerCase()
}

function normalizeImapMessageId(raw: string | undefined | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/^<|>$/g, '').toLowerCase()
  return trimmed || null
}

function normalizeSubject(subject?: string | null): string | null {
  if (!subject) return null
  return (
    subject
      .replace(/^\s*(re|fw|fwd):\s*/i, '')
      .trim()
      .toLowerCase() || null
  )
}

function tryDate(value: any): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

function resolveGmailImportConcurrency(): number {
  const raw = Number(process.env.GMAIL_IMPORT_CONCURRENCY || 8)
  if (!Number.isFinite(raw)) return 8
  return Math.max(1, Math.min(10, Math.floor(raw)))
}

function parseRetryAfterMs(error: any): number | null {
  const headers = error?.response?.headers || error?.headers || {}
  const retryAfter =
    headers?.['retry-after'] ||
    headers?.['Retry-After'] ||
    (typeof headers?.get === 'function' ? headers.get('retry-after') : null)
  if (!retryAfter) return null
  const seconds = Number(retryAfter)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const retryDate = new Date(String(retryAfter))
  if (!Number.isNaN(retryDate.getTime())) return Math.max(0, retryDate.getTime() - Date.now())
  return null
}

function gmailRetryEvent(error: any, attempt: number): GmailThrottleEvent | null {
  const statusCode = Number(error?.code || error?.response?.status || error?.status || 0) || null
  const reason =
    error?.errors?.[0]?.reason ||
    error?.response?.data?.error?.errors?.[0]?.reason ||
    error?.response?.data?.error?.status ||
    error?.response?.data?.error ||
    error?.message ||
    'gmail_error'
  const reasonText = String(reason)
  const retryable =
    statusCode === 429 ||
    statusCode === 500 ||
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504 ||
    (statusCode === 403 &&
      ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'].includes(reasonText))
  if (!retryable) return null
  const retryAfterMs = parseRetryAfterMs(error)
  return {
    reason: reasonText,
    statusCode,
    retryAfterMs:
      retryAfterMs ?? Math.min(60_000, Math.round(1000 * Math.pow(2, Math.max(0, attempt - 1)))),
  }
}

function isGoogleAuthError(error: any): boolean {
  const statusCode = Number(error?.code || error?.response?.status || error?.status || 0) || null
  const reason = String(
    error?.errors?.[0]?.reason ||
      error?.response?.data?.error?.errors?.[0]?.reason ||
      error?.response?.data?.error?.status ||
      error?.response?.data?.error_description ||
      error?.response?.data?.error ||
      error?.message ||
      ''
  ).toLowerCase()

  return (
    statusCode === 401 ||
    reason.includes('unauthorized') ||
    reason.includes('unauthenticated') ||
    reason.includes('invalid authentication credentials') ||
    reason.includes('invalid credentials')
  )
}

/**
 * Whether a per-message fetch failure means the message no longer exists at the provider.
 *
 * Gmail answers `messages.get` for a message deleted at the provider with HTTP 404
 * "Requested entity was not found." The enumeration step (history or list) can still name that
 * id, so the id is rediscovered and re-fetched on every run and fails identically every time.
 * Counted as an error, a handful of such ids make every run `partial` forever — measured on live
 * 2026-08-17: 11,102 `partial` mail runs against 4,794 `success` over ten days, the partials
 * carrying the same few ids. That destroys the status field's meaning: a genuine partial is
 * indistinguishable from the standing noise.
 *
 * This is a *permanent* absence, not a transient failure, so the honest classification is
 * "skipped, the provider no longer has it" rather than "this run failed". Deliberately narrow:
 * only a 404 whose reason names a not-found entity qualifies. A 403, a rate limit, a 5xx or a
 * network error stays an error, because those may succeed on the next run.
 */
export function isGoogleMessageGoneError(error: any): boolean {
  const statusCode = Number(error?.code || error?.response?.status || error?.status || 0) || null
  if (statusCode !== 404) return false

  const reason = String(
    error?.errors?.[0]?.reason ||
      error?.response?.data?.error?.errors?.[0]?.reason ||
      error?.response?.data?.error?.status ||
      error?.response?.data?.error?.message ||
      error?.message ||
      ''
  ).toLowerCase()

  return (
    reason.includes('requested entity was not found') ||
    reason.includes('not found') ||
    reason.includes('notfound')
  )
}

function asRecord(value: unknown): Record<string, any> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, any>
  }
  return {}
}

function normalizeCalendarText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed || null
}

function normalizeMeaningfulCalendarTitle(value: unknown): string | null {
  const normalized = normalizeCalendarText(value)
  if (!normalized) return null
  const lower = normalized.toLowerCase()
  if (lower === 'untitled' || lower === 'untitled event' || lower === 'ohne titel') return null
  return normalized
}

function firstMeaningfulCalendarTitle(...values: unknown[]): string | null {
  for (const value of values) {
    const normalized = normalizeMeaningfulCalendarTitle(value)
    if (normalized) return normalized
  }
  return null
}

function firstCalendarText(...values: unknown[]): string | null {
  for (const value of values) {
    const normalized = normalizeCalendarText(value)
    if (normalized) return normalized
  }
  return null
}

function hasOwn(value: Record<string, any>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function mergeRawObjects(existingRaw: unknown, incomingRaw: unknown): unknown {
  const existing = asRecord(existingRaw)
  const incoming = asRecord(incomingRaw)
  if (!Object.keys(existing).length) return Object.keys(incoming).length ? incoming : null
  if (!Object.keys(incoming).length) return existing
  return {
    ...existing,
    ...incoming,
  }
}

function isMicrosoftPartialCalendarPayload(event: unknown): boolean {
  const raw = asRecord(event)
  if (!Object.keys(raw).length) return false
  return (
    !hasOwn(raw, 'subject') ||
    !hasOwn(raw, 'body') ||
    !hasOwn(raw, 'bodyPreview') ||
    !hasOwn(raw, 'location') ||
    !hasOwn(raw, 'attendees') ||
    !hasOwn(raw, 'showAs') ||
    !hasOwn(raw, 'sensitivity') ||
    !hasOwn(raw, 'lastModifiedDateTime')
  )
}

function parseHeaderAddressList(
  headerValue: string | undefined
): Array<{ name: string | null; email: string | null }> {
  if (!headerValue) return []
  return headerValue
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = entry.match(/^(.*)<([^>]+)>$/)
      if (match) {
        return {
          name: match[1].trim().replace(/^"|"$/g, '') || null,
          email: normalizeEmailAddress(match[2]),
        }
      }
      return {
        name: null,
        email: normalizeEmailAddress(entry.replace(/^"|"$/g, '')),
      }
    })
    .filter((item) => item.email)
}

function extractGmailHeader(headers: any[] | undefined, name: string): string | undefined {
  if (!headers) return undefined
  const found = headers.find((h) => String(h?.name || '').toLowerCase() === name.toLowerCase())
  return found?.value
}

function decodeBase64Url(value?: string): string {
  if (!value) return ''
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
    return Buffer.from(normalized, 'base64').toString('utf-8')
  } catch {
    return ''
  }
}

function extractGmailBody(payload: any): { text: string | null; html: string | null } {
  const result = {
    text: null as string | null,
    html: null as string | null,
  }

  const walk = (part: any): void => {
    if (!part) return

    const mimeType = String(part.mimeType || '').toLowerCase()
    const data = part?.body?.data

    if (!result.text && mimeType === 'text/plain' && data) {
      result.text = decodeBase64Url(data) || null
    }

    if (!result.html && mimeType === 'text/html' && data) {
      result.html = decodeBase64Url(data) || null
    }

    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child)
      }
    }
  }

  walk(payload)

  return result
}

function collectGmailAttachments(payload: any, acc: any[] = [], parentPartId?: string): any[] {
  if (!payload) return acc

  const partId = payload.partId || parentPartId || null
  const filename = payload.filename || null
  const body = payload.body || {}
  const attachmentId = body.attachmentId || null

  if (filename || attachmentId) {
    acc.push({
      filename,
      mimeType: payload.mimeType || null,
      size: Number.isFinite(body.size) ? Number(body.size) : null,
      attachmentId,
      partId,
      isInline: Boolean(
        payload.headers?.some((h: any) => String(h?.name || '').toLowerCase() === 'content-id')
      ),
      contentId: (() => {
        const raw = payload.headers?.find(
          (h: any) => String(h?.name || '').toLowerCase() === 'content-id'
        )?.value
        if (!raw) return null
        return String(raw).replace(/[<>]/g, '')
      })(),
      disposition: (() => {
        const raw = payload.headers?.find(
          (h: any) => String(h?.name || '').toLowerCase() === 'content-disposition'
        )?.value
        if (!raw) return null
        const lower = String(raw).toLowerCase()
        if (lower.includes('inline')) return 'inline'
        if (lower.includes('attachment')) return 'attachment'
        return null
      })(),
    })
  }

  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      collectGmailAttachments(part, acc, partId || undefined)
    }
  }

  return acc
}

function msGraphClient(
  accessToken: string,
  exactRead?: {
    tenantId: string
    messageId: string
    deadlineAt: number
  }
): Client {
  if (exactRead)
    return createProtectedMicrosoftMailClient({
      accessToken,
      ...exactRead,
      maxBytes: 4 * 1024 * 1024,
    })
  // Every non-exact caller is a background sync read: per-attempt deadline from the visible runtime setting.
  return createMicrosoftGraphClient(accessToken, { deadlineMs: resolveMicrosoftGraphSyncAttemptTimeoutMs() })
}


function hasExplicitTimezoneOffset(value: string): boolean {
  return /(?:[zZ]|[+-]\d{2}:\d{2})$/.test(value)
}

function normalizeMicrosoftDateTimeInput(
  dateTime: string | null | undefined,
  timeZone: string | null | undefined
): string | null {
  const trimmed = typeof dateTime === 'string' ? dateTime.trim() : ''
  if (!trimmed) return null

  if (hasExplicitTimezoneOffset(trimmed)) {
    return trimmed
  }

  const normalizedZone = typeof timeZone === 'string' ? timeZone.trim().toUpperCase() : ''
  if (
    !normalizedZone ||
    normalizedZone === 'UTC' ||
    normalizedZone === 'ETC/UTC' ||
    normalizedZone === 'GMT'
  ) {
    return `${trimmed}Z`
  }

  // Calendar sync requests Microsoft event times in UTC via Prefer header.
  // If a naive value still comes back without an offset, treat it as UTC so the
  // parse result does not silently depend on the server's local timezone.
  return `${trimmed}Z`
}

function toIsoDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function shiftIsoDateOnly(dateOnly: string, days: number): string | null {
  const parsed = new Date(`${dateOnly}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime())) return null
  parsed.setUTCDate(parsed.getUTCDate() + days)
  return toIsoDateOnly(parsed)
}

function deriveMicrosoftAllDayDate(
  dateTime: string | null | undefined,
  timeZone: string | null | undefined
): string | null {
  const normalized = normalizeMicrosoftDateTimeInput(dateTime, timeZone)
  if (!normalized) return null
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : toIsoDateOnly(parsed)
}

function deriveInclusiveAllDayEndDate(
  startDate: string | null | undefined,
  exclusiveEndDate: string | null | undefined
): string | null {
  if (!startDate) return null
  if (!exclusiveEndDate) return startDate

  const inclusiveEndDate = shiftIsoDateOnly(exclusiveEndDate, -1)
  if (!inclusiveEndDate || inclusiveEndDate < startDate) {
    return startDate
  }
  return inclusiveEndDate
}

function asJsonb(value: unknown) {
  try {
    const encoded = JSON.stringify(value === undefined ? null : value) ?? 'null'
    return sql`${encoded}::jsonb`
  } catch {
    return sql`${'null'}::jsonb`
  }
}

function runAsTenantWorker<T>(tenantId: string, userId: string, fn: () => T): T {
  return runWithDatabaseTenantContext(
    {
      tenantId,
      userId,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    fn
  )
}

/**
 * Wall-clock budget for a single Microsoft calendar delta sync attempt.
 *
 * Microsoft `calendarView/delta` expands recurring series into occurrences, so a single
 * attempt can page for hours. The heartbeat connector lease is 120 s
 * (`HEARTBEAT_LEASE_SECONDS`), so an attempt that outlives the lease is re-dispatched while
 * still running: duplicate concurrent runs contend on the same rows, the delta cursor is never
 * committed, and no run ever terminates. The budget keeps an attempt inside the lease and turns
 * an unbounded run into a resumable partial one. The default leaves room for the mail product
 * that runs after calendar in the same connector job. Override with
 * `MICROSOFT_CALENDAR_SYNC_BUDGET_MS`.
 */
const DEFAULT_MICROSOFT_CALENDAR_SYNC_BUDGET_MS = 60_000
const MIN_MICROSOFT_CALENDAR_SYNC_BUDGET_MS = 5_000
const MAX_MICROSOFT_CALENDAR_SYNC_BUDGET_MS = 600_000

/**
 * Honest terminal status for a sync run. Single owner of the rule for every product lane
 * (mail, calendar, contacts) of this service — the name is historical, the rule is not
 * mail-specific.
 *
 * `partial` is a claim of partial PROGRESS, not a euphemism for failure: a run that
 * recorded errors and moved nothing is an `error`. Measured 2026-08-13 before this rule:
 * ~1,950 google mail runs/day reported `partial` with `upserted: 0` while every item
 * failed on the same defect, which made a fully broken lane look alive.
 *
 * `resumableStop` is the one input that survives that rule with zero progress. A wall-clock
 * budget stop or a result cap (`budget_exhausted`, `result_cap_reached`) truncates the attempt
 * *by design*, so the range was never fully attempted and "moved nothing" says nothing about
 * the lane's health. Classifying those as `error` would raise an integration issue against a
 * sync that is working exactly as designed, so a truncated attempt is always `partial` — the
 * same reasoning as an operator cancel, which is also a stop rather than a verdict.
 *
 * `progressCount` is deliberately the caller's definition of "moved", so both finalizers of a
 * lane share one definition instead of drifting apart. Microsoft mail counts real row movement
 * only — its `processed` counter increments before the per-message try/catch and therefore
 * counts failed imports. IMAP still counts walked-past items (`fetched`).
 */
export function resolveMailSyncRunStatus(input: {
  cancelRequested: boolean
  errorCount: number
  progressCount: number
  resumableStop?: boolean
}): 'success' | 'partial' | 'error' {
  if (input.cancelRequested) return 'partial'
  if (input.resumableStop) return 'partial'
  if (input.errorCount === 0) return 'success'
  return input.progressCount > 0 ? 'partial' : 'error'
}

export function resolveMicrosoftCalendarSyncBudgetMs(env?: {
  MICROSOFT_CALENDAR_SYNC_BUDGET_MS?: string
}): number {
  const raw = (env ?? (process.env as { MICROSOFT_CALENDAR_SYNC_BUDGET_MS?: string }))
    .MICROSOFT_CALENDAR_SYNC_BUDGET_MS
  const parsed = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_MICROSOFT_CALENDAR_SYNC_BUDGET_MS
  }
  return Math.max(
    MIN_MICROSOFT_CALENDAR_SYNC_BUDGET_MS,
    Math.min(MAX_MICROSOFT_CALENDAR_SYNC_BUDGET_MS, parsed)
  )
}

/**
 * Wall-clock budget for a single Microsoft mail sync attempt.
 *
 * Mail was the last unbounded Microsoft sync path: `/me/messages` is paged until Graph stops
 * offering an `@odata.nextLink`, which for a first import of a large mailbox runs far past the
 * 120 s heartbeat connector lease (`HEARTBEAT_LEASE_SECONDS`) and therefore gets re-dispatched
 * while still running. The default is lower than the calendar budget because mail runs *after*
 * calendar in the same connector job, so both attempts plus a margin have to fit inside one
 * lease. Override with `MICROSOFT_MAIL_SYNC_BUDGET_MS`.
 */
const DEFAULT_MICROSOFT_MAIL_SYNC_BUDGET_MS = 45_000
const MIN_MICROSOFT_MAIL_SYNC_BUDGET_MS = 5_000
const MAX_MICROSOFT_MAIL_SYNC_BUDGET_MS = 600_000

export function resolveMicrosoftMailSyncBudgetMs(env?: {
  MICROSOFT_MAIL_SYNC_BUDGET_MS?: string
}): number {
  const raw = (env ?? (process.env as { MICROSOFT_MAIL_SYNC_BUDGET_MS?: string }))
    .MICROSOFT_MAIL_SYNC_BUDGET_MS
  const parsed = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_MICROSOFT_MAIL_SYNC_BUDGET_MS
  }
  return Math.max(
    MIN_MICROSOFT_MAIL_SYNC_BUDGET_MS,
    Math.min(MAX_MICROSOFT_MAIL_SYNC_BUDGET_MS, parsed)
  )
}

/**
 * Microsoft mail uses two cursors, not one.
 *
 * The incremental watermark is derived from a `lastModifiedDateTime desc` walk, so the newest
 * value is known after the *first* page while the oldest messages of the range are still
 * unfetched. Committing that value early would raise the `$filter` floor above mail that was
 * never imported, and because the floor only ever rises, those messages would be skipped
 * permanently. So the two roles are separated:
 *
 * - `last_modified_since` is the **frontier**: the committed floor of everything already
 *   imported. It advances only when a walk has covered its whole range.
 * - `walk` is the **tail cursor**: the position of an in-progress walk. It exists purely so a
 *   budget-stopped attempt resumes where it stopped instead of restarting from the top.
 *
 * The invariant that makes this safe: correctness lives entirely in the frontier. Losing,
 * ignoring, or invalidating the tail cursor costs a re-walk from the frontier and never a skip,
 * because the frontier still describes exactly the range that has been fully covered.
 */
export const MICROSOFT_MAIL_CURSOR_STRATEGY = 'watermark_v2'

/**
 * A stored walk older than this is discarded and restarted from the frontier: Graph skip tokens
 * are not durable, and a walk that has not advanced in a day is holding the frontier back.
 */
const MICROSOFT_MAIL_WALK_MAX_AGE_MS = 24 * 60 * 60 * 1000

export type MicrosoftMailWalkState = {
  next_link: string
  frontier: string | null
  filter_since: string | null
  pending_high: string | null
  used_filter: boolean
  started_at: string
  processed: number
  attempts: number
}

export function readMicrosoftMailWalkState(
  raw: unknown,
  now: number = Date.now()
): MicrosoftMailWalkState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>

  const nextLink = typeof value.next_link === 'string' ? value.next_link.trim() : ''
  if (!nextLink) return null

  const startedAt = typeof value.started_at === 'string' ? value.started_at : ''
  const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN
  if (!Number.isFinite(startedAtMs)) return null
  if (now - startedAtMs > MICROSOFT_MAIL_WALK_MAX_AGE_MS) return null

  const asIso = (candidate: unknown): string | null =>
    typeof candidate === 'string' && candidate.length > 0 ? candidate : null
  const asCount = (candidate: unknown): number => {
    const parsed = Number(candidate)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
  }

  return {
    next_link: nextLink,
    frontier: asIso(value.frontier),
    filter_since: asIso(value.filter_since),
    pending_high: asIso(value.pending_high),
    used_filter: value.used_filter === true,
    started_at: startedAt,
    processed: asCount(value.processed),
    attempts: asCount(value.attempts),
  }
}

/**
 * Build the `delta_cursor.mail` payload for one finished attempt.
 *
 * `walkComplete` is the single switch between the two shapes: a covered range commits the
 * frontier and clears the tail, an interrupted one keeps the frontier exactly where it was and
 * records the tail.
 */
export function buildMicrosoftMailDeltaCursor(input: {
  walkComplete: boolean
  nowIso: string
  storedWatermark: string | null
  frontier: string | null
  pendingHigh: string | null
  usedFilter: boolean
  tailLink: string | null
  filterSince: string | null
  walkStartedAt: string
  walkProcessed: number
  walkAttempt: number
}): Record<string, any> {
  if (input.walkComplete) {
    return {
      strategy: MICROSOFT_MAIL_CURSOR_STRATEGY,
      last_sync_at: input.nowIso,
      last_modified_since: input.pendingHigh || input.nowIso,
      used_filter: input.usedFilter,
      walk: null,
    }
  }

  return {
    strategy: MICROSOFT_MAIL_CURSOR_STRATEGY,
    last_sync_at: input.nowIso,
    // Frontier held: the range below the interruption point is still unfetched, and the floor
    // only ever rises, so advancing it here would skip that mail for good.
    last_modified_since: input.storedWatermark,
    used_filter: input.usedFilter,
    walk: input.tailLink
      ? {
          next_link: input.tailLink,
          frontier: input.frontier,
          filter_since: input.filterSince,
          pending_high: input.pendingHigh,
          used_filter: input.usedFilter,
          started_at: input.walkStartedAt,
          processed: input.walkProcessed,
          attempts: input.walkAttempt,
        }
      : null,
  }
}

function resolveSinceForWindow(window?: MailSyncWindow): Date | null {
  if (!window || window === 'all') return null
  const now = new Date()
  const since = new Date(now)
  if (window === '6m') since.setMonth(since.getMonth() - 6)
  else if (window === '1y') since.setFullYear(since.getFullYear() - 1)
  else if (window === '2y') since.setFullYear(since.getFullYear() - 2)
  else if (window === '3y') since.setFullYear(since.getFullYear() - 3)
  return since
}

function resolveSinceForRangeMode(
  rangeMode?: 'months' | 'all' | 'future',
  monthsBack?: number
): Date | null {
  if (!rangeMode || rangeMode === 'all') return null
  const now = new Date()
  if (rangeMode === 'future') {
    return now
  }

  const since = new Date(now)
  since.setMonth(since.getMonth() - Math.max(1, Math.min(120, monthsBack || 6)))
  return since
}

export class ExternalSyncService {
  private db = getDatabase()

  /** Archive input shares the live mail writers; it never connects to a mailbox. */
  async ingestRfc822Message(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    folder: string,
    rfc822: Buffer,
    flags: string[],
    options: { threadRefresh?: ThreadRefreshMode; touchedThreadIds?: Set<string> } = {},
  ): Promise<{ messageId: string; created: boolean; emlStored: true }> {
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== tenantId || context?.userId !== userId) {
      throw new Error('MAIL_IMPORT_OWNER_DENIED')
    }
    const ownedAccount = await this.db.selectFrom('integration_account').selectAll()
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('id', '=', account.id).where('provider', '=', 'mail_import')
      .where('status', '=', 'active').where('deleted_at', 'is', null).executeTakeFirst()
    const capabilities = ownedAccount?.capabilities as Record<string, any> | undefined
    if (!ownedAccount || !(ownedAccount.enabled_products as any)?.mail || capabilities?.mail?.read !== true ||
        capabilities.mail.send !== false || capabilities.mail.draft !== false) {
      throw new Error('MAIL_IMPORT_ACCOUNT_UNAVAILABLE')
    }
    const parsed = await simpleParser(rfc822)
    const addressList = (value: any) => (Array.isArray(value) ? value : value ? [value] : [])
      .flatMap((item: any) => item.value || []).map((item: any) => ({
        name: item.name || '', address: item.address || '',
      }))
    const envelope = {
      from: addressList(parsed.from), to: addressList(parsed.to), cc: addressList(parsed.cc),
      bcc: addressList(parsed.bcc), replyTo: addressList(parsed.replyTo),
      subject: parsed.subject, date: parsed.date, messageId: parsed.messageId,
      inReplyTo: parsed.inReplyTo,
    }
    const descriptor: ImapFolderDescriptor = {
      source_id: folder, path: folder, name: folder.split('/').pop() || ownedAccount.account_label || folder,
      delimiter: '/', selectable: true, special_use: null, role: 'other', role_source: null,
      messages: null, uid_next: null, uid_validity: null, flags: [],
    }
    const sourceMessage = {
      uid: 1, seq: 1, source: rfc822, envelope, flags: new Set(flags),
      internalDate: parsed.date || undefined, size: rfc822.length,
    } as unknown as FetchMessageObject
    const parts = parsed.attachments.map((part, index) => ({
      filename: part.filename || null, mime_type: part.contentType || null,
      size_bytes: part.size, is_inline: part.contentDisposition === 'inline',
      content_id: part.contentId || null, part_id: String(index), provider_attachment_id: String(index),
    }))
    const { rfc822: _source, ...message } = normalizeParsedRfc822Message(
      descriptor, { uidValidity: 1n }, sourceMessage, parsed, parts,
    )
    const roles: Record<string, EmailFolderRole> = {
      'posteingang': 'inbox', 'inbox': 'inbox', 'gesendete elemente': 'sent', 'sent items': 'sent',
      'entwürfe': 'drafts', 'drafts': 'drafts', 'gelöschte elemente': 'trash', 'deleted items': 'trash',
      'junk-e-mail': 'spam', 'junk email': 'spam', 'archiv': 'archive', 'archive': 'archive',
    }
    const role = roles[descriptor.name.trim().toLowerCase()] || 'other'
    const normalizedId = normalizeImapMessageId(message.message_id_header)
    const sourceObjectId = normalizedId ? `message-id:${normalizedId}`
      : `rfc822-sha256:${createHash('sha256').update(rfc822).digest('hex')}`
    const existing = await this.db.selectFrom('email_message').select('id')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('source_provider', '=', 'mail_import').where('source_account_id', '=', ownedAccount.id)
      .where('source_object_id', '=', sourceObjectId).executeTakeFirst()
    const containerId = await this.ensureExternalContainer({
      tenantId, userId, provider: 'mail_import', sourceAccountId: ownedAccount.id,
      product: 'mail', containerType: 'folder', sourceContainerId: folder, name: descriptor.name,
      attributes: { role },
    })
    const fromEmail = normalizeEmailAddress(message.from?.email)
    const receivedAt = tryDate(message.received_at || message.sent_at)
    const participants = [fromEmail, ...message.to.map(item => item.email),
      ...message.cc.map(item => item.email), ...message.bcc.map(item => item.email)]
      .map(value => normalizeEmailAddress(value)).filter(Boolean) as string[]
    const thread = await this.ensureEmailThread({
      tenantId, userId, provider: 'mail_import', sourceAccountId: ownedAccount.id,
      sourceObjectId: message.thread_key || sourceObjectId,
      providerThreadId: null, internetMessageId: message.message_id_header,
      inReplyTo: message.in_reply_to, references: message.references,
      participantEmails: participants, subjectNorm: normalizeSubject(message.subject),
      lastMessageAt: receivedAt || new Date(0),
    })
    // Track before persistence: later source/attachment failures still leave a touched thread.
    options.touchedThreadIds?.add(thread.id)
    const immediateArrivals: string[] = []
    const messageId = await this.upsertEmailMessage({
      threadRefresh: options.threadRefresh,
      immediateArrivals, tenantId, userId, threadId: thread.id, provider: 'mail_import',
      sourceAccountId: ownedAccount.id, sourceObjectId, messageIdHeader: message.message_id_header,
      providerThreadId: null, inReplyTo: message.in_reply_to, references: message.references,
      fromAddr: message.from, toAddrs: message.to, ccAddrs: message.cc,
      bccAddrs: message.bcc, replyToAddrs: message.reply_to,
      subject: message.subject, snippet: message.snippet, bodyText: message.body_text,
      bodyHtml: message.body_html, sentAt: tryDate(message.sent_at), receivedAt,
      direction: this.resolveDirection(fromEmail, ownedAccount.account_email), folderRole: role,
      flags: { ...message.flags, has_attachments: parts.length > 0 }, rawHeaders: message.headers,
      sourceEtag: null, sourceLastModifiedAt: null, deleted: false, raw: message,
    })
    // Capture also on replay: a prior attempt may have saved the mail but failed its source upload.
    await captureEmailMessageEml(this.db, tenantId, messageId, async () => rfc822)
    const stored = await sql<{ eml_status: string | null }>`
      SELECT eml_status FROM public.email_message_raw
      WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid
    `.execute(this.db)
    if (stored.rows[0]?.eml_status !== 'stored') {
      const status = stored.rows[0]?.eml_status
      throw new Error(status === 'fetch_failed' ? 'MAIL_IMPORT_EML_FETCH_FAILED'
        : status === 'upload_failed' ? 'MAIL_IMPORT_EML_UPLOAD_FAILED'
        : status === 'verify_failed' ? 'MAIL_IMPORT_EML_VERIFY_FAILED' : 'MAIL_IMPORT_EML_NOT_STORED')
    }
    await emailMessageSync.addSyncedMessageContainers(tenantId, userId, messageId, [containerId])
    const attachments = await this.syncEmailAttachments({
      tenantId, userId, provider: 'mail_import', sourceAccountId: ownedAccount.id,
      emailMessageId: messageId, providerMessageId: sourceObjectId, sourceArrivedAt: receivedAt,
      attachments: parts.map((part, index) => ({
        sourceObjectId: `${sourceObjectId}::raw-eml:${index}`, filename: part.filename,
        mimeType: part.mime_type, sizeBytes: part.size_bytes, isInline: part.is_inline,
        contentId: part.content_id, disposition: part.is_inline ? 'inline' : 'attachment',
        providerPartId: String(index), providerAttachmentId: String(index),
        fetchHint: { raw_eml_part: index }, raw: { raw_eml_part: index },
      })),
    })
    if (attachments.failedFiles) throw new Error('MAIL_IMPORT_ATTACHMENT_INGEST_FAILED')
    if (immediateArrivals.length) await this.dispatchMailArrivals(tenantId, userId, immediateArrivals, 1)
    return { messageId, created: !existing, emlStored: true }
  }

  /** CalDAV calendar sync; the existing run and projection owners stay canonical. */
  async syncCalDav(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    options: { syncContext?: SyncExecutionContext } = {}
  ): Promise<ProviderSyncResult> {
    if (account.tenant_id !== tenantId || account.user_id !== userId || account.provider !== 'caldav')
      throw new CalDavError('CALDAV_ACCOUNT_SCOPE_INVALID')
    return this.db.connection().execute(async connection => {
      const lockKey = `caldav-calendar:${tenantId}:${account.id}`
      const locked = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) as acquired`.execute(connection)
      if (!locked.rows[0]?.acquired) throw new CalDavError('CALDAV_SYNC_ALREADY_RUNNING')
      try {
        // Re-read the stored scope and cursor under sync ownership before decrypting or egress.
        const stored = await this.db.selectFrom('integration_account').selectAll()
          .where('id', '=', account.id).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('provider', '=', 'caldav').where('status', '=', 'active').where('deleted_at', 'is', null)
          .executeTakeFirst()
        if (!stored || !(stored.enabled_products as any)?.calendar)
          throw new CalDavError('CALDAV_ACCOUNT_SCOPE_INVALID')
        const current = { ...account, ...stored, delta_cursor: stored.delta_cursor || {} } as IntegrationAccountRecord
        const syncRunId = await integrationAccountService.startSyncRun(tenantId, userId, account.id,
          'calendar', 'delta', { runTrigger: options.syncContext?.trigger,
            requestProfile: { forward_months: CALENDAR_SYNC_FORWARD_MONTHS,
              ...(['acceptance', 'lane_test'].includes(options.syncContext?.requestProfile?.origin)
                ? { origin: options.syncContext?.requestProfile?.origin } : {}) } })
        const startedAt = new Date()
        let result: CalDavSyncResult = { success: false, synced_count: 0, created: 0, updated: 0,
          deleted: 0, skipped: 0, errors: [], fetched: 0, windows: [] }
        try {
          const client = new CalDavClient(await integrationAccountService.getCalendarCredentials(current, options.syncContext?.trigger))
          const base = { tenantId, userId, provider: 'caldav' as const, sourceAccountId: current.id }
          const sync = new CalDavCalendarSync({
            ensureContainer: input => this.ensureExternalContainer({ ...base, ...input,
              product: 'calendar', containerType: 'calendar' }),
            upsertEvent: async (containerId, event, syncItems) => {
              const { attendees, ...fields } = event
              // Only a fresh positive provider snapshot can restore our provider tombstones.
              // A local deletion without provider provenance remains protected by the upsert contract.
              await this.db.updateTable('calendar_event').set({ deleted_at: null, sync_state: 'active', updated_at: new Date() })
                .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
                .where('source_provider', '=', 'caldav').where('source_account_id', '=', current.id)
                .where('calendar_container_id', '=', containerId).where('source_object_id', '=', fields.sourceObjectId)
                .where('deleted_at', 'is not', null).where(sql<boolean>`raw ? 'sara_provider_deletion'`).execute()
              const upsert = await this.upsertCalendarEvent({ ...base, ...fields, calendarContainerId: containerId })
              if (upsert.type !== 'unchanged') {
                await this.replaceCalendarAttendees(tenantId, upsert.eventId, attendees)
                await preparedObjectRegistrationService.registerCalendarEventById(tenantId, upsert.eventId)
                syncItems.add('calendar_event', fields.sourceObjectId, 'upsert')
              }
              return upsert.type
            },
            tombstone: (containerId, sourceObjectId, expectedWindowRow, syncItems) => this.tombstoneCalendarEvent({
              tenantId, userId, sourceAccountId: current.id, calendarContainerId: containerId,
              sourceObjectId, series: false, syncItems, provider: 'caldav', expectedWindowRow,
            }),
          })
          result = await sync.sync({ tenantId, userId, account: current, syncRunId, client })
        } catch (error) {
          result.success = false
          result.code = error instanceof CalDavError ? error.code : 'CALDAV_SYNC_FAILED'
          result.errors.push(result.code)
        }
        const code = result.code || (result.success ? undefined : 'CALDAV_SYNC_FAILED')
        const reconnect = code === 'CALDAV_CREDENTIAL_MISSING' ||
          code === 'CALDAV_AUTH_FAILED' && await this.davLoginRejected(current, 'calendar', options.syncContext?.trigger)
        const error = result.success ? null : {
          code: reconnect ? OAUTH_RECONNECT_REQUIRED : code,
          provider_code: code,
          message: reconnect ? 'Authentication rejected; reconnect this integration.' : 'CalDAV calendar synchronization failed.',
          errors: result.errors,
        }
        if (error) await this.db.updateTable('integration_account').set({
          ...(reconnect ? { status: 'error' as const } : {}), last_heartbeat_error: error, updated_at: new Date(),
        }).where('id', '=', current.id).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('provider', '=', 'caldav').execute()
        await integrationAccountService.completeSyncRun(syncRunId, result.success ? 'success' : 'error', {
          calendar_reconciliation_complete: result.success, calendar_windows: result.windows,
          fetched: result.fetched, upserted: result.created + result.updated, deleted: result.deleted,
          skipped: result.skipped, errors: result.errors.length, duration_ms: Date.now() - startedAt.getTime(),
          sync_interval_seconds: current.capabilities?.sync_interval_seconds ?? 300, previous_sync_at: current.last_delta_sync_at,
          sync_gap_ms: current.last_delta_sync_at ? startedAt.getTime() - new Date(current.last_delta_sync_at).getTime() : null,
        }, error)
        return { success: result.success, calendar: result, errors: result.errors }
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(connection)
      }
    })
  }

  /** Calendar and contacts share one login but fail on their own: reconnect only if the other is refused too. */
  private async davLoginRejected(account: IntegrationAccountRecord, failed: 'calendar' | 'contacts', trigger?: string): Promise<boolean> {
    const other = failed === 'calendar' ? 'contacts' : 'calendar'
    if (!(account.enabled_products as any)?.[other]) return true
    try {
      const credentials = await integrationAccountService.getCalendarCredentials(account, trigger)
      await (other === 'calendar' ? new CalDavClient(credentials) : cardDavClient(credentials)).verifyCredentials()
      return false
    } catch (error) {
      return error instanceof CalDavError && error.code === 'CALDAV_AUTH_FAILED'
    }
  }

  /** CardDAV contacts of the same account, written like Google and Microsoft contacts. */
  async syncCardDav(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    options: { syncContext?: SyncExecutionContext } = {}
  ): Promise<{ success: boolean; contacts: CardDavSyncResult; errors: string[] }> {
    if (account.tenant_id !== tenantId || account.user_id !== userId || account.provider !== 'caldav')
      throw new CalDavError('CALDAV_ACCOUNT_SCOPE_INVALID')
    return this.db.connection().execute(async connection => {
      const lockKey = `carddav-contacts:${tenantId}:${account.id}`
      const locked = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) as acquired`.execute(connection)
      if (!locked.rows[0]?.acquired) throw new CalDavError('CALDAV_SYNC_ALREADY_RUNNING')
      try {
        const stored = await this.db.selectFrom('integration_account').selectAll()
          .where('id', '=', account.id).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('provider', '=', 'caldav').where('status', '=', 'active').where('deleted_at', 'is', null)
          .executeTakeFirst()
        if (!stored || !(stored.enabled_products as any)?.contacts)
          throw new CalDavError('CALDAV_ACCOUNT_SCOPE_INVALID')
        const current = { ...account, ...stored, delta_cursor: stored.delta_cursor || {} } as IntegrationAccountRecord
        const syncRunId = await integrationAccountService.startSyncRun(tenantId, userId, account.id,
          'contacts', 'delta', { runTrigger: options.syncContext?.trigger,
            requestProfile: options.syncContext?.requestProfile || null })
        let result: CardDavSyncResult = { success: false, synced_count: 0, created: 0, updated: 0,
          deleted: 0, skipped: 0, errors: [], fetched: 0 }
        try {
          const client = cardDavClient(await integrationAccountService.getCalendarCredentials(current, options.syncContext?.trigger))
          const sync = new CardDavContactSync({
            upsert: async ({ sourceObjectId, etag, contact, raw }) => {
              const change = await this.upsertExternalContact({
                tenantId, userId, provider: 'caldav', sourceAccountId: current.id, sourceObjectId,
                displayName: contact.displayName, givenName: contact.givenName, familyName: contact.familyName,
                orgName: contact.orgName, jobTitle: contact.jobTitle, emails: contact.emails,
                phones: contact.phones, addresses: contact.addresses, sourceEtag: etag,
                sourceLastModifiedAt: contact.lastModifiedAt, deleted: false, raw,
              })
              await this.syncContactPoints(tenantId, change.contactId, contact.emails, contact.phones)
              return change.type
            },
          })
          result = await sync.sync({ tenantId, userId, account: current, syncRunId, client })
        } catch (error) {
          result.success = false
          result.code = error instanceof CalDavError ? error.code : 'CARDDAV_CONTACT_SYNC_FAILED'
          result.errors.push(result.code)
        }
        const code = result.code || (result.success ? undefined : 'CARDDAV_CONTACT_SYNC_FAILED')
        const reconnect = code === 'CALDAV_CREDENTIAL_MISSING' ||
          code === 'CALDAV_AUTH_FAILED' && await this.davLoginRejected(current, 'contacts', options.syncContext?.trigger)
        const error = result.success ? null : {
          code: reconnect ? OAUTH_RECONNECT_REQUIRED : code,
          provider_code: code,
          message: reconnect ? 'Authentication rejected; reconnect this integration.' : 'CardDAV contacts synchronization failed.',
          errors: result.errors.slice(0, 10),
        }
        if (error) await this.db.updateTable('integration_account').set({
          ...(reconnect ? { status: 'error' as const } : {}), last_heartbeat_error: error, updated_at: new Date(),
        }).where('id', '=', current.id).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('provider', '=', 'caldav').execute()
        await integrationAccountService.completeSyncRun(syncRunId,
          result.success ? 'success' : result.synced_count > 0 ? 'partial' : 'error', {
            fetched: result.fetched, upserted: result.created + result.updated, deleted: result.deleted,
            skipped: result.skipped, errors: result.errors.length,
          }, error)
        return { success: result.success, contacts: result, errors: result.errors }
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(connection)
      }
    })
  }

  async syncGoogle(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    type: 'calendar' | 'contacts' | 'email' | 'all',
    options: {
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      contactsLimit?: number
      maxMailResults?: number
      window?: MailSyncWindow
      emailRangeMode?: 'months' | 'all' | 'future'
      emailMonthsBack?: number
      emailResumeMode?: 'continue' | 'restart'
      downloadAttachments?: boolean
      maxAttachmentBytes?: number | null
      threadRefresh?: ThreadRefreshMode
      syncContext?: SyncExecutionContext
    } = {}
  ): Promise<ProviderSyncResult> {
    const response: ProviderSyncResult = {
      success: true,
      errors: [],
    }

    if (type === 'calendar' || type === 'all') {
      response.calendar = await this.syncGoogleCalendar(tenantId, userId, account, accessToken, {
        rangeMode: options.rangeMode,
        monthsBack: options.monthsBack,
        syncContext: options.syncContext,
      })
      if (!response.calendar.success) {
        response.success = false
        response.errors.push(...response.calendar.errors)
      }
    }

    if (type === 'contacts' || type === 'all') {
      response.contacts = await this.syncGoogleContacts(tenantId, userId, account, accessToken, {
        limit: options.contactsLimit,
        syncContext: options.syncContext,
      })
      if (!response.contacts.success) {
        response.success = false
        response.errors.push(...response.contacts.errors)
      }
    }

    if (type === 'email' || type === 'all') {
      response.email = await this.syncGoogleMail(tenantId, userId, account, accessToken, {
        maxResults: options.maxMailResults,
        window: options.window,
        rangeMode: options.emailRangeMode,
        monthsBack: options.emailMonthsBack,
        resumeMode: options.emailResumeMode,
        downloadAttachments: options.downloadAttachments,
        maxAttachmentBytes: options.maxAttachmentBytes,
        threadRefresh: options.threadRefresh,
        syncContext: options.syncContext,
      })
      if (!response.email.success) {
        response.success = false
        response.errors.push(...response.email.errors)
      }
    }

    return response
  }

  async syncMicrosoft(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    type: 'calendar' | 'contacts' | 'email' | 'all',
    options: {
      maxMailResults?: number
      window?: MailSyncWindow
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      contactsLimit?: number
      emailRangeMode?: 'months' | 'all' | 'future'
      emailMonthsBack?: number
      exactMessage?: { messageId: string; sourceObjectId: string }
      downloadAttachments?: boolean
      maxAttachmentBytes?: number
      syncContext?: SyncExecutionContext
    } = {}
  ): Promise<ProviderSyncResult> {
    const response: ProviderSyncResult = {
      success: true,
      errors: [],
    }

    if (type === 'calendar' || type === 'all') {
      response.calendar = await this.syncMicrosoftCalendar(tenantId, userId, account, accessToken, {
        rangeMode: options.rangeMode,
        monthsBack: options.monthsBack,
        syncContext: options.syncContext,
      })
      if (!response.calendar.success) {
        response.success = false
        response.errors.push(...response.calendar.errors)
      }
    }

    if (type === 'contacts' || type === 'all') {
      response.contacts = await this.syncMicrosoftContacts(tenantId, userId, account, accessToken, {
        limit: options.contactsLimit,
        syncContext: options.syncContext,
      })
      if (!response.contacts.success) {
        response.success = false
        response.errors.push(...response.contacts.errors)
      }
    }

    if (type === 'email' || type === 'all') {
      response.email = await this.syncMicrosoftMail(tenantId, userId, account, accessToken, {
        exactMessage: options.exactMessage,
        downloadAttachments: options.downloadAttachments,
        maxAttachmentBytes: options.maxAttachmentBytes,
        maxResults: options.maxMailResults,
        window: options.window,
        rangeMode: options.emailRangeMode,
        monthsBack: options.emailMonthsBack,
        syncContext: options.syncContext,
      })
      if (!response.email.success) {
        response.success = false
        response.errors.push(...response.email.errors)
      }
    }

    return response
  }

  async syncImapMail(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    options: {
      maxResults?: number
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      folderMode?: ImapFolderMode
      selectedFolderSourceIds?: string[]
      includeSent?: boolean
      includeExcludedFolderRoles?: Array<'trash' | 'junk' | 'drafts'>
      resumeMode?: 'continue' | 'restart'
      downloadAttachments?: boolean
      maxAttachmentBytes?: number | null
      syncContext?: SyncExecutionContext
    } = {}
  ): Promise<ProductSyncResult> {
    // An IMAP account is a mailbox by itself: older rows carry enabled_products.mail = false (see isMailEnabled).
    if (account.tenant_id !== tenantId || account.user_id !== userId || account.provider !== 'imap' ||
        account.status !== 'active') throw new Error('Invalid IMAP account scope')
    const timings = new ImapSyncPhaseTimings()
    const endConnectionWait = timings.begin('waits')
    return this.db.connection().execute(async (connection) => {
      endConnectionWait()
      const lockKey = `imap-import:${tenantId}:${account.id}`
      const locked = await timings.measure('waits', () => sql<{ acquired: boolean }>`select pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) as acquired`.execute(connection))
      if (!locked.rows[0]?.acquired) throw Object.assign(new Error('IMAP_IMPORT_ALREADY_RUNNING: another import owns this mailbox; retry after it finishes'), { code: 'IMAP_IMPORT_ALREADY_RUNNING' })
      try {
        const jobId = options.syncContext?.requestProfile?.background_job_id
        if (typeof jobId === 'string') {
          const interrupted = await this.db.selectFrom('sync_run')
            .select(['id', 'counters', 'finished_at']).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
            .where('integration_account_id', '=', account.id).where('product', '=', 'mail')
            .where(sql<boolean>`request_profile ->> 'background_job_id' = ${jobId}`)
            .execute()
          for (const run of interrupted) {
            if (run.finished_at) continue
            await integrationAccountService.completeSyncRun(run.id,
              Number((run.counters as any)?.fetched || 0) > 0 ? 'partial' : 'error',
              run.counters as Record<string, any>, {
              code: 'IMAP_IMPORT_WORKER_INTERRUPTED',
              message: 'The durable IMAP job resumed after its previous execution stopped; saved cursors and counters were preserved.',
            })
          }
          if (interrupted.length) options = { ...options, resumeMode: 'continue' }
        }
        return await this.syncImapMailUnlocked(tenantId, userId, account, options, timings)
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(connection)
      }
    })
  }

  private async syncImapMailUnlocked(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    options: {
      maxResults?: number
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      folderMode?: ImapFolderMode
      selectedFolderSourceIds?: string[]
      includeSent?: boolean
      includeExcludedFolderRoles?: Array<'trash' | 'junk' | 'drafts'>
      resumeMode?: 'continue' | 'restart'
      downloadAttachments?: boolean
      maxAttachmentBytes?: number | null
      syncContext?: SyncExecutionContext
    } = {},
    timings = new ImapSyncPhaseTimings()
  ): Promise<ProductSyncResult> {
    let endRunPhase = timings.begin('waits')
    if (options.rangeMode === undefined) {
      const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'imap')
      options = { ...options, rangeMode: profile.email_preferences.range_mode,
        monthsBack: options.monthsBack ?? profile.email_preferences.months_back ?? undefined }
    }
    // An old zero-result delta may only have anchored future UIDs. It is not an initial import.
    // Count even deleted source rows: a deliberately deleted imported mail must not reset bootstrap.
    const hasImportedMail = account.last_full_sync_at || options.rangeMode === 'future'
      ? true
      : Boolean(await emailMessageSync.readImapAccountMessage(tenantId,userId,account))
    const initialImport = options.rangeMode !== 'future' && !hasImportedMail
    const syncMode = initialImport ? 'full' : 'delta'
    const syncRunId = await integrationAccountService.startSyncRun(
      tenantId,
      userId,
      account.id,
      'mail',
      syncMode,
      {
        runTrigger: options.syncContext?.trigger,
        requestProfile: options.syncContext?.requestProfile || null,
      }
    )

    const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
    const pageCursors: Array<{uid:number; persist:() => Promise<unknown>}> = []
    const immediateArrivals: string[] = []
    const result: ProductSyncResult = {
      success: true,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }
    let fetched = 0
    let expectedTotal = 0
    let currentFolder: string | null = null
    /**
     * What "the run moved something" means for IMAP: a fetched message counts even when it was
     * skipped (no container, no uid, older than the range floor), because the folder walk and its
     * `external_container_state` bookmark still advanced. This is the rule the error path already
     * used (`fetched > 0 || created + updated > 0`, all counters non-negative), now single-sourced
     * so both finalizers of this lane cannot drift apart.
     */
    const progressCount = () => fetched + result.created + result.updated
    const completedFolders = new Set<string>()
    const folderTotals: Record<string, number> = {}
    const folderProgress: Record<string, number> = {}
    const selectedFolderRoles: Record<string, ImapFolderRole> = {}
    const completedDraftFolders = new Map<string, string>()
    const seenDraftSources = new Map<string, Set<string>>()
    const currentImapSentSources = new Set<string>()
    let stoppedByRevocation = false
    let cancelRequested = false
    let pausedForWorkerDrain = false

    try {
      const imapSecret = await integrationAccountService.getImapSecret(account.id)
      const secretMeta = imapSecret.metadata || {}
      const persistProgress = async () => {
        try {
          await timings.measure('waits', () => integrationAccountService.updateSyncRunProgress(syncRunId, timings.withCounters({
            fetched,
            upserted: result.created + result.updated,
            deleted: result.deleted,
            skipped: result.skipped,
            errors: result.errors.length,
            expected_total: expectedTotal,
            current_folder: currentFolder,
            completed_folders: Array.from(completedFolders),
            folder_totals: folderTotals,
            folder_progress: folderProgress,
            folder_roles: selectedFolderRoles,
            progress_percent:
              expectedTotal > 0 ? Math.min(100, Math.round((fetched / expectedTotal) * 100)) : 0,
            resumable: true,
          })))
        } catch (progressError) {
          console.warn('[ExternalSyncService] Failed to update IMAP sync progress', {
            syncRunId,
            accountId: account.id,
            error: progressError instanceof Error ? progressError.message : String(progressError),
          })
        }
      }
      const discoveredFolders = this.normalizeImapFolderCapabilities(account.capabilities?.folders)
      const folders =
        discoveredFolders.length > 0
          ? discoveredFolders
          : await imapMailboxService.discoverAccountFolders({
              account,
              password: imapSecret.password,
              metadata: secretMeta,
            })
      await this.upsertImapFolderContainers(tenantId, userId, account, folders, secretMeta)

      const isHistoryImport = typeof options.syncContext?.requestProfile?.background_job_id === 'string' && options.rangeMode !== 'future'
      const selectedFolders = imapMailboxService.selectFolders(folders, {
        folderMode: options.folderMode || 'default',
        selectedFolderSourceIds: options.selectedFolderSourceIds || [],
        includeSent: options.includeSent !== false,
        mirrorDrafts: true,
        includeExcludedFolderRoles: options.includeExcludedFolderRoles || [],
      })
      if (isHistoryImport) {
        // Sent must still precede drafts for identical message IDs.
        const priority = (role: ImapFolderRole) => role === 'inbox' ? 0 : role === 'junk' ? 1 : role === 'sent' ? 2 : role === 'drafts' ? 3 : 4
        selectedFolders.sort((a, b) => priority(a.role) - priority(b.role))
      }
      for (const folder of selectedFolders) {
        selectedFolderRoles[folder.path] = folder.role
      }

      const containerByFolder = new Map<string, string>()
      for (const folder of selectedFolders) {
        const folderName = folder.path
        const containerId = await this.ensureExternalContainer({
          tenantId,
          userId,
          provider: 'imap',
          sourceAccountId: account.id,
          product: 'mail',
          containerType: 'folder',
          sourceContainerId: folder.source_id,
          name: folder.name || folderName,
          attributes: {
            host: secretMeta.host || null,
            port: secretMeta.port || null,
            secure: Boolean(secretMeta.secure),
            username: secretMeta.username || account.account_email || null,
            delimiter: folder.delimiter,
            special_use: folder.special_use,
            role: folder.role,
            role_source: folder.role_source,
            selectable: folder.selectable,
            flags: folder.flags,
          },
        })
        containerByFolder.set(folderName, containerId)

        await this.db
          .insertInto('external_container_state')
          .values({
            external_container_id: containerId,
            uidvalidity: null,
            last_uid: null,
            last_modseq: null,
            last_seen_internaldate: null,
            last_sync_at: new Date(),
          })
          .onConflict(oc => oc.column('external_container_id').doNothing())
          .execute()
      }

      const since =
        options.rangeMode === 'future'
          ? null
          : resolveSinceForRangeMode(options.rangeMode, options.monthsBack)
      if (isHistoryImport && options.resumeMode !== 'continue') {
        await this.db.updateTable('integration_account').set({
          delta_cursor: sql`coalesce(nullif(delta_cursor, 'null'::jsonb), '{}'::jsonb) - 'imap_history'` as any,
        }).where('id', '=', account.id).where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
      }
      const cursorByFolder =
        options.rangeMode === 'future'
          ? await this.prepareImapFutureCursors({
              tenantId,
              userId,
              account,
              password: imapSecret.password,
              metadata: secretMeta,
              selectedFolders,
              containerByFolder,
            })
          : options.resumeMode === 'continue'
            ? isHistoryImport
              ? await this.loadDedicatedImapHistoryCursors(tenantId, userId, account.id, selectedFolders)
              : await this.loadImapHistoryCursors({ selectedFolders, containerByFolder, confirmedOnly: initialImport })
            : undefined
      const preview = await imapMailboxService.previewCounts({
        account,
        password: imapSecret.password,
        metadata: secretMeta,
        folders: selectedFolders,
        since,
        rangeMode: options.rangeMode,
        resumeMode: options.resumeMode || 'restart',
        cursorByFolder,
        maxResults: options.maxResults,
      })
      expectedTotal = preview.total
      for (const folder of preview.folders) {
        folderTotals[folder.folder.path] = folder.count
        folderProgress[folder.folder.path] = 0
      }
      await persistProgress()
      endRunPhase()
      // Reuse existing IMAP folder observations, including folders with no new messages.
      const imapActions: { move?: boolean; permanentKeywords?: boolean } = {}
      const inventories = new Map<string,ImapInvitationInventory>()
      const inventoryStarted = new Date()
      for await (const sourceMessage of imapMailboxService.fetchMessages({
        invitationSources: isHistoryImport ? undefined : async () => {
          const sources = await sql<ImapInvitationLocator>`
            SELECT s.id AS source, s.fetch_hint->>'folder_path' AS folder,
              s.fetch_hint->>'uidvalidity' AS validity, (s.fetch_hint->>'uid')::float8 AS uid,
              m.message_id_header AS "messageId", s.fetch_hint->>'imap_invitation_state' AS "previousState"
            FROM public.email_attachment att
            JOIN public.email_message m ON m.tenant_id=att.tenant_id AND m.user_id=att.user_id
              AND m.id=att.email_message_id AND m.source_account_id=att.source_account_id
              AND m.source_provider='imap' AND m.deleted_at IS NULL AND m.sync_state='active'
            JOIN public.email_attachment_source s ON s.email_attachment_id=att.id AND s.tenant_id=att.tenant_id
              AND s.user_id=att.user_id AND s.source_account_id=att.source_account_id AND s.source_provider='imap'
            WHERE att.tenant_id=${tenantId}::uuid AND att.user_id=${userId}::uuid
              AND att.source_account_id=${account.id}::uuid AND att.source_provider='imap'
              AND att.deleted_at IS NULL AND att.superseded_at IS NULL
              AND (lower(split_part(att.mime_type,';',1)) IN ('text/calendar','application/ics') OR att.filename ILIKE '%.ics')
              AND s.fetch_hint->>'uid' ~ '^[1-9][0-9]{0,9}$' AND s.fetch_hint->>'uidvalidity' ~ '^[1-9][0-9]{0,9}$'
              AND s.fetch_hint->>'folder_path'=ANY(${selectedFolders.map(f=>f.path)}::text[])
          `.execute(this.db)
          return sources.rows
        },
        onFolderOpen: evidence => {
          imapActions.move = evidence.move
          // Account-level support means at least one folder permits keywords.
          // The command must check the exact source mailbox at dispatch.
          if (evidence.permanentKeywords !== undefined)
            imapActions.permanentKeywords ||= evidence.permanentKeywords
        },
        timings,
        account,
        password: imapSecret.password,
        metadata: secretMeta,
        folders: selectedFolders,
        since,
        rangeMode: options.rangeMode,
        maxResults: options.maxResults,
        cursorByFolder,
        resumeMode: options.resumeMode || 'restart',
        onFolderStart: (folder) => {
          currentFolder = folder.path
          if (folderProgress[folder.path] == null) folderProgress[folder.path] = 0
        },
        onFolderComplete: (folder, _count, inventory) => {
          if (inventory && !isHistoryImport) inventories.set(folder.path,inventory)
          completedFolders.add(folder.path)
          if (folder.role === 'drafts' && folder.uid_validity) completedDraftFolders.set(folder.path, folder.uid_validity)
          if (currentFolder === folder.path) currentFolder = null
        },
        onFetchPageEnd: async () => {
          await timings.measure('per_message_jobs', syncItems.flush)
          if (pageCursors.length) await pageCursors.reduce((a,b) => a.uid > b.uid ? a : b).persist()
          pageCursors.length = 0
        },
      })) {
        cancelRequested = await runAsTenantWorker(tenantId, userId, () =>
          integrationAccountService.isSyncRunCancelRequested(syncRunId))
        if (cancelRequested) break
        if (isHistoryImport && isWorkerDrainRequested()) {
          pausedForWorkerDrain = true
          break
        }
        // RFC822 is transient binary data, never part of the provider JSON snapshot.
        const { rfc822, ...message } = sourceMessage
        // The account was loaded once at the start. A disconnect (status 'revoked', secret deleted)
        // or soft delete while this import runs must stop it: re-read the status every 10 messages.
        // Breaking out closes the IMAP generator (logout). Imported mail is left untouched.
        if (fetched % 10 === 0 && !(await this.isImapAccountStillActive(tenantId, userId, account.id))) {
          stoppedByRevocation = true
          break
        }
        fetched += 1
        const folder = message.folder
        const endMessage = timings.begin('normalise_attachments', `${folder}:${message?.uid}`)
        try {
        folderProgress[folder] = Number(folderProgress[folder] || 0) + 1
        const containerId = containerByFolder.get(folder)
        const uid = Number(message.uid)
        const uidvalidity = message.uidvalidity
        if (!containerId || !Number.isSafeInteger(uid) || uid < 1 || !/^[1-9]\d*$/.test(uidvalidity))
          throw new Error('Invalid IMAP message identity')

        const normalizedMessageId = normalizeImapMessageId(message?.message_id_header)
        const calendarPart = message.attachments?.some(part =>
          ['text/calendar','application/ics'].includes((part.mime_type || '').toLowerCase().split(';')[0]) ||
          /\.ics$/i.test(part.filename || ''))
        let sourceObjectId = normalizedMessageId
          ? `message-id:${normalizedMessageId}`
          : `${containerId}::${uidvalidity}::${uid}`
        if (calendarPart && normalizedMessageId && rfc822) {
          const digest = createHash('sha256').update(rfc822).digest('hex')
          const prior = await this.db.selectFrom('email_message as m')
            .innerJoin('email_message_raw as r', j => j.onRef('r.email_message_id','=','m.id').onRef('r.tenant_id','=','m.tenant_id'))
            .select(sql<string | null>`r.eml_sha256`.as('digest'))
            .where('m.tenant_id','=',tenantId).where('m.user_id','=',userId).where('m.source_account_id','=',account.id)
            .where('m.source_provider','=','imap').where('m.source_object_id','=',sourceObjectId).executeTakeFirst()
          // Distinct invitation versions can reuse Message-ID. Preserve both originals.
          if (prior?.digest && prior.digest !== digest) sourceObjectId += '::' + digest
        }
        if (selectedFolderRoles[folder] === 'drafts') {
          const seen = seenDraftSources.get(folder) || new Set<string>()
          seen.add(sourceObjectId)
          seenDraftSources.set(folder, seen)
        }
        const subject = String(message?.subject || '(no subject)')
        const fromEmail = normalizeEmailAddress(message?.from?.email || message?.from || null)
        const toEmail = normalizeEmailAddress(
          Array.isArray(message?.to) && message.to.length > 0
            ? message.to[0]?.email || message.to[0]
            : null
        )
        const sourceReceivedAt = tryDate(message?.received_at || message?.internaldate)
        // Excluded mail still advances the UID. Publish the page's confirmed UIDs only after its audit is durable.
        const confirmCursor = () => {
          const confirmedAt = new Date()
          timings.markMessage('waits', `${folder}:${uid}`)
          pageCursors.push({uid, persist:() => timings.measure('waits', () => isHistoryImport
            ? this.db.updateTable('integration_account').set({
              delta_cursor: sql`jsonb_set(coalesce(nullif(delta_cursor, 'null'::jsonb), '{}'::jsonb), '{imap_history}',
                coalesce(delta_cursor->'imap_history', '{}'::jsonb) || jsonb_build_object(${folder}::text, jsonb_build_object('uidvalidity', ${uidvalidity}::text, 'lastUid', ${uid}::bigint)))` as any,
            }).where('id', '=', account.id).where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
            : this.db.updateTable('external_container_state').set({
              last_modseq: sql`case when uidvalidity = ${uidvalidity}::bigint then last_modseq else null end`,
              uidvalidity, last_uid: options.resumeMode === 'continue' || options.rangeMode === 'future'
                ? sql`case when uidvalidity = ${uidvalidity}::bigint then greatest(last_uid,${uid}::bigint) else ${uid}::bigint end`
                : uid,
              last_seen_internaldate: sourceReceivedAt, updated_at: confirmedAt,
            }).where('external_container_id', '=', containerId).execute())})
        }
        const receivedAt = sourceReceivedAt || new Date()
        if (selectedFolderRoles[folder] !== 'drafts' && since && receivedAt.getTime() < since.getTime() &&
            !(calendarPart && normalizedMessageId && await emailMessageSync.readImapSourceMessage(tenantId,userId,account,sourceObjectId))) {
          result.skipped += 1
          confirmCursor()
          if (fetched % 25 === 0) await persistProgress()
          continue
        }

        const existing = await timings.measure('waits', () => emailMessageSync.readImapSourceMessage(tenantId,userId,account,sourceObjectId))

        if (selectedFolderRoles[folder] === 'sent') currentImapSentSources.add(sourceObjectId)
        // Only a concrete Sent-folder observation in THIS provider walk proves precedence.
        // Never infer it from the previous kind or a stale saved container membership.
        if (selectedFolderRoles[folder] === 'drafts' && existing
          && currentImapSentSources.has(sourceObjectId)) {
          await timings.measure('upsert', () => emailMessageSync.addSyncedMessageContainers(tenantId, userId, existing.id, [containerId]))
          result.skipped += 1
          confirmCursor()
          continue
        }

        if (existing && existing.raw == null) await hydrateEmailMessageRaw(this.db, tenantId, existing)

        // Provider payload equality does not cover roles newly recognized from cached folder flags.
        const legacyFolderRoleChanged = existing?.folder_role === 'other' && selectedFolderRoles[folder] !== 'other'
        if (!legacyFolderRoleChanged && emailProviderUnchanged(existing, 'imap', message)) {
          result.skipped += 1
          confirmCursor()
          continue
        }

        const thread = await timings.measure('upsert', () => this.ensureEmailThread({
          tenantId,
          userId,
          provider: 'imap',
          sourceAccountId: account.id,
          sourceObjectId: String(
            message?.thread_key ||
              message?.message_id_header ||
              `${subject.toLowerCase()}::${fromEmail || 'unknown'}::${toEmail || 'unknown'}`
          ),
          providerThreadId: String(message?.thread_key || message?.message_id_header || ''),
          internetMessageId: message?.message_id_header || null,
          inReplyTo: message?.in_reply_to || null,
          references: Array.isArray(message?.references) ? message.references : [],
          participantEmails: [
            fromEmail,
            ...(Array.isArray(message?.to)
              ? message.to.map((item: any) => item?.email || item)
              : []),
            ...(Array.isArray(message?.cc)
              ? message.cc.map((item: any) => item?.email || item)
              : []),
            ...(Array.isArray(message?.bcc)
              ? message.bcc.map((item: any) => item?.email || item)
              : []),
          ]
            .map((value: any) => normalizeEmailAddress(value))
            .filter(Boolean) as string[],
          subjectNorm: normalizeSubject(subject),
          lastMessageAt: receivedAt,
        }))

        const localMessageId = await timings.measure('upsert', () => this.upsertEmailMessage({
          imapTimings: timings,
          immediateArrivals,
          tenantId,
          userId,
          threadId: thread.id,
          provider: 'imap',
          sourceAccountId: account.id,
          sourceObjectId,
          messageIdHeader: message?.message_id_header || null,
          providerThreadId: String(message?.thread_key || message?.message_id_header || ''),
          inReplyTo: message?.in_reply_to || null,
          references: Array.isArray(message?.references) ? message.references : [],
          fromAddr: {
            name: message?.from?.name || null,
            email: fromEmail,
          },
          toAddrs: Array.isArray(message?.to)
            ? message.to.map((item: any) => ({
                name: item?.name || null,
                email: normalizeEmailAddress(item?.email || item),
              }))
            : [],
          ccAddrs: Array.isArray(message?.cc)
            ? message.cc.map((item: any) => ({
                name: item?.name || null,
                email: normalizeEmailAddress(item?.email || item),
              }))
            : [],
          bccAddrs: Array.isArray(message?.bcc)
            ? message.bcc.map((item: any) => ({
                name: item?.name || null,
                email: normalizeEmailAddress(item?.email || item),
              }))
            : [],
          replyToAddrs: Array.isArray(message?.reply_to)
            ? message.reply_to.map((item: any) => ({
                name: item?.name || null,
                email: normalizeEmailAddress(item?.email || item),
              }))
            : [],
          subject,
          snippet: message?.snippet || null,
          bodyText: message?.body_text || null,
          bodyHtml: message?.body_html || null,
          sentAt: tryDate(message?.sent_at),
          receivedAt: sourceReceivedAt,
          folderRole: selectedFolderRoles[folder],
          direction: this.resolveDirection(fromEmail, account.account_email),
          flags: {
            seen: Boolean(message?.flags?.seen),
            flagged: Boolean(message?.flags?.flagged),
            answered: Boolean(message?.flags?.answered),
            forwarded: Boolean(message?.flags?.forwarded),
            deleted: Boolean(message?.flags?.deleted),
            draft: Boolean(message?.flags?.draft),
            has_attachments: Array.isArray(message?.attachments) && message.attachments.length > 0,
            raw: message?.flags || {},
          },
          rawHeaders: message?.headers || null,
          sourceEtag: null,
          sourceLastModifiedAt: null,
          deleted: false,
          raw: message || null,
        }))

        if (!existing) await captureEmailMessageEml(this.db, tenantId, localMessageId, async () => {
          if (!rfc822) throw new Error('EMAIL_EML_SOURCE_UNAVAILABLE')
          return rfc822
        })

        await timings.measure('upsert', () => emailMessageSync.addSyncedMessageContainers(tenantId, userId, localMessageId, [containerId]))

        const attachments = Array.isArray(message?.attachments) ? message.attachments : []
        await this.syncEmailAttachments({
          tenantId,
          userId,
          provider: 'imap',
          sourceAccountId: account.id,
          emailMessageId: localMessageId,
          providerMessageId: sourceObjectId,
          sourceArrivedAt: sourceReceivedAt ?? tryDate(message?.sent_at),
          attachments: attachments.map((attachment: any, index: number) => ({
            sourceObjectId: `${sourceObjectId}::${attachment?.part_id || attachment?.provider_attachment_id || index + 1}`,
            filename: attachment?.filename || null,
            mimeType: attachment?.mime_type || null,
            sizeBytes: Number.isFinite(Number(attachment?.size_bytes))
              ? Number(attachment.size_bytes)
              : null,
            isInline: Boolean(attachment?.is_inline),
            contentId: attachment?.content_id || null,
            disposition: attachment?.is_inline ? 'inline' : 'attachment',
            providerPartId: attachment?.part_id || null,
            providerAttachmentId: attachment?.provider_attachment_id || attachment?.part_id || null,
            fetchHint: {
              folder_path: folder,
              folder_source_id: folder,
              uid,
              uidvalidity,
              part_id: attachment?.part_id || null,
              size_bytes: Number.isFinite(Number(attachment?.size_bytes))
                ? Number(attachment.size_bytes)
                : null,
              mime_type: attachment?.mime_type || null,
              filename: attachment?.filename || null,
              max_attachment_bytes: options.maxAttachmentBytes || 25 * 1024 * 1024,
              transfer_encoding: attachment?.transfer_encoding || null,
              imap_binary_deferred: options.downloadAttachments !== true,
            },
            raw: attachment || null,
          })),
          downloadFiles: options.downloadAttachments === true,
          maxBytes: options.maxAttachmentBytes || 25 * 1024 * 1024,
        })

        if (existing) {
          result.updated += 1
        } else {
          result.created += 1
        }

        syncItems.add('email_message', sourceObjectId, 'upsert')
        confirmCursor()
        timings.markMessage('per_message_jobs', `${folder}:${uid}`)
        if (fetched % 25 === 0) {
          await persistProgress()
        }
        } finally { endMessage() }
      }

      if (!cancelRequested) cancelRequested = await runAsTenantWorker(tenantId, userId, () =>
        integrationAccountService.isSyncRunCancelRequested(syncRunId))
      if (cancelRequested || pausedForWorkerDrain) {
        result.paused_for_worker_drain = pausedForWorkerDrain && !cancelRequested
        result.synced_count = result.created + result.updated + result.deleted
        await integrationAccountService.completeSyncRun(syncRunId, 'partial', timings.withCounters({
          fetched, upserted: result.created + result.updated, deleted: result.deleted,
          skipped: result.skipped, errors: result.errors.length, expected_total: expectedTotal,
          current_folder: currentFolder, completed_folders: Array.from(completedFolders),
          folder_totals: folderTotals, folder_progress: folderProgress, folder_roles: selectedFolderRoles,
          progress_percent: expectedTotal > 0 ? Math.min(100, Math.round(fetched / expectedTotal * 100)) : 0,
          cancel_requested: cancelRequested, stopped_by_operator: cancelRequested,
          stopped_reason: cancelRequested ? 'operator_pause' : 'worker_drain', resumable: true,
        }))
        return result
      }

      if (stoppedByRevocation) {
        // Finish the run honestly and never leave it open. No draft tombstoning, no cursor advance.
        result.success = false
        result.errors.push('IMAP_ACCOUNT_REVOKED: the mailbox was disconnected while the import was running')
        result.synced_count = result.created + result.updated + result.deleted
        await persistProgress()
        await integrationAccountService.completeSyncRun(
          syncRunId,
          resolveMailSyncRunStatus({
            cancelRequested: false,
            errorCount: result.errors.length,
            progressCount: progressCount(),
          }),
          timings.withCounters({
            fetched,
            upserted: result.created + result.updated,
            deleted: result.deleted,
            skipped: result.skipped,
            errors: result.errors.length,
            expected_total: expectedTotal,
            current_folder: currentFolder,
            completed_folders: Array.from(completedFolders),
            folder_totals: folderTotals,
            folder_progress: folderProgress,
            folder_roles: selectedFolderRoles,
            progress_percent:
              expectedTotal > 0 ? Math.min(100, Math.round((fetched / expectedTotal) * 100)) : 0,
            stopped_reason: 'account_revoked',
            resumable: false,
          }),
          { code: 'IMAP_ACCOUNT_REVOKED', message: 'The mailbox was disconnected while the import was running; already imported mail was kept.',
            provider: 'imap', account_id: account.id }
        )
        return result
      }

      endRunPhase = timings.begin('waits')
      for (const [folder, uidvalidity] of completedDraftFolders) {
        const seen = seenDraftSources.get(folder) || new Set<string>()
        const stored = await emailMessageSync.collectEmailMessagePages(after => emailMessageSync.readSyncedImapDraftsPage(tenantId,userId,account,folder,uidvalidity,after))
        for (const prior of stored) {
          if (seen.has(prior.source_object_id)) continue
          await this.tombstoneEmailMessage({ tenantId, userId, provider: 'imap',
            sourceAccountId: account.id, sourceObjectId: prior.source_object_id })
          result.deleted += 1
        }
      }
      for (const [folder,inventory] of inventories) {
        const containerId = containerByFolder.get(folder)!
        await this.db.transaction().execute(async tx => {
          const current = await tx.selectFrom('integration_account').select('id')
            .where('id','=',account.id).where('tenant_id','=',tenantId).where('user_id','=',userId)
            .where('provider','=','imap').where('status','=','active').where('deleted_at','is',null)
            .forShare().executeTakeFirstOrThrow()
          for (const {locator,state} of inventory.changes) {
            // A move may already have rebound this source to a new folder. Never invalidate that new location.
            await tx.updateTable('email_attachment_source')
              .set({fetch_hint:sql`fetch_hint || jsonb_build_object('imap_invitation_state',${state}::text)`})
              .where('tenant_id','=',tenantId).where('user_id','=',userId).where('source_account_id','=',current.id)
              .where('source_provider','=','imap').where('id','=',locator.source)
              .where(sql<boolean>`fetch_hint->>'folder_path'=${folder} AND fetch_hint->>'uidvalidity'=${locator.validity}
                AND fetch_hint->>'uid'=${String(locator.uid)}`).execute()
          }
          await tx.updateTable('external_container_state').set({
            uidvalidity:inventory.uidvalidity,last_modseq:inventory.modseq,
            last_uid:sql`case when uidvalidity=${inventory.uidvalidity}::bigint then greatest(last_uid,${inventory.highWaterUid}::bigint)
                         else ${inventory.highWaterUid}::bigint end`,
            last_sync_at:inventoryStarted,updated_at:new Date(),
          }).where('external_container_id','=',containerId).executeTakeFirstOrThrow()
        })
      }
      await persistProgress()

      await integrationAccountService.updateDeltaCursor(
        account,
        'mail',
        {
          imap_actions: imapActions,
          imap_folders: Array.from(containerByFolder.entries()).map(
            ([folderName, externalContainerId]) => ({
              folder_name: folderName,
              external_container_id: externalContainerId,
              synced_at: new Date().toISOString(),
            })
          ),
        },
        syncMode
      )

      result.synced_count = result.created + result.updated + result.deleted

      const limitReached = Boolean(options.maxResults && fetched >= options.maxResults && (fetched < expectedTotal || completedFolders.size < selectedFolders.length))
      await integrationAccountService.completeSyncRun(
        syncRunId,
        limitReached && result.errors.length === 0 ? 'partial' : resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: progressCount(),
        }),
        timings.withCounters({
          fetched,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
          expected_total: expectedTotal,
          limit_reached: limitReached,
          requested_max_results: options.maxResults ?? null,
          current_folder: null,
          completed_folders: Array.from(completedFolders),
          folder_totals: folderTotals,
          folder_progress: folderProgress,
          folder_roles: selectedFolderRoles,
          progress_percent:
            expectedTotal > 0 ? Math.min(100, Math.round((fetched / expectedTotal) * 100)) : 100,
          resumable: true,
        }),
        result.errors.length ? { errors: result.errors.slice(0, 10) } : null
      )
      return result
    } catch (error: any) {
      endRunPhase()
      const message = error?.message || String(error)
      result.success = false
      result.errors.push(message)

      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: progressCount(),
        }),
        timings.withCounters({
          fetched,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
          expected_total: expectedTotal,
          current_folder: currentFolder,
          completed_folders: Array.from(completedFolders),
          folder_totals: folderTotals,
          folder_progress: folderProgress,
          folder_roles: selectedFolderRoles,
          progress_percent:
            expectedTotal > 0 ? Math.min(100, Math.round((fetched / expectedTotal) * 100)) : 0,
          resumable: true,
        }),
        {
          message,
          provider: 'imap',
          account_id: account.id,
        }
      )

      return result
    } finally {
      endRunPhase()
      await this.dispatchMailArrivals(tenantId, userId, immediateArrivals, result.created)
    }
  }

  private async isImapAccountStillActive(tenantId: string, userId: string, accountId: string): Promise<boolean> {
    try {
      const row = await this.db.selectFrom('integration_account').select('id')
        .where('id', '=', accountId).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('status', '=', 'active').where('deleted_at', 'is', null).executeTakeFirst()
      return Boolean(row)
    } catch (error) {
      // A failed status read must not abort a healthy import; the next check retries.
      console.warn('[ExternalSyncService] Could not re-check IMAP account status', {
        accountId, error: error instanceof Error ? error.message : String(error) })
      return true
    }
  }

  async previewImapMail(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    options: {
      maxResults?: number
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      folderMode?: ImapFolderMode
      selectedFolderSourceIds?: string[]
      includeSent?: boolean
      includeExcludedFolderRoles?: Array<'trash' | 'junk' | 'drafts'>
      resumeMode?: 'continue' | 'restart'
      downloadAttachments?: boolean
      maxAttachmentBytes?: number | null
    } = {}
  ): Promise<
    ProductSyncResult & {
      dry_run: true
      folders: any[]
      total: number
      attachments?: {
        total: number
        downloadable: number
        oversized: number
        unknown_size: number
        downloadable_size_bytes: number
      }
    }
  > {
    const imapSecret = await integrationAccountService.getImapSecret(account.id)
    const secretMeta = imapSecret.metadata || {}
    const discoveredFolders = this.normalizeImapFolderCapabilities(account.capabilities?.folders)
    const folders =
      discoveredFolders.length > 0
        ? discoveredFolders
        : await imapMailboxService.discoverAccountFolders({
            account,
            password: imapSecret.password,
            metadata: secretMeta,
          })
    const selectedFolders = imapMailboxService.selectFolders(folders, {
      folderMode: options.folderMode || 'default',
      selectedFolderSourceIds: options.selectedFolderSourceIds || [],
      includeSent: options.includeSent !== false,
      mirrorDrafts: true,
      includeExcludedFolderRoles: options.includeExcludedFolderRoles || [],
    })
    await this.upsertImapFolderContainers(tenantId, userId, account, folders, secretMeta)
    const containerByFolder = new Map<string, string>()
    for (const folder of selectedFolders) {
      const container = await this.db
        .selectFrom('external_container')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('source_provider', '=', 'imap')
        .where('source_account_id', '=', account.id)
        .where('product', '=', 'mail')
        .where('container_type', '=', 'folder')
        .where('source_container_id', '=', folder.source_id)
        .executeTakeFirst()
      if (container) containerByFolder.set(folder.path, container.id)
    }
    const cursorByFolder =
      options.resumeMode === 'continue'
        ? await this.loadImapHistoryCursors({ selectedFolders, containerByFolder })
        : undefined
    const preview = await imapMailboxService.previewCounts({
      account,
      password: imapSecret.password,
      metadata: secretMeta,
      folders: selectedFolders,
      since: resolveSinceForRangeMode(options.rangeMode, options.monthsBack),
      rangeMode: options.rangeMode,
      resumeMode: options.resumeMode || 'restart',
      cursorByFolder,
      includeAttachmentSummary: options.downloadAttachments === true,
      maxAttachmentBytes: options.maxAttachmentBytes || 25 * 1024 * 1024,
      maxResults: options.maxResults,
    })
    return {
      success: true,
      dry_run: true,
      folders: preview.folders,
      total: preview.total,
      attachments: preview.attachments,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }
  }

  async anchorImapFutureSync(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    options: {
      rangeMode?: 'months' | 'all' | 'future'
      folderMode?: ImapFolderMode
      selectedFolderSourceIds?: string[]
      includeSent?: boolean
      includeExcludedFolderRoles?: Array<'trash' | 'junk' | 'drafts'>
    } = {}
  ): Promise<{ success: true; folders_anchored: number }> {
    if (options.rangeMode && options.rangeMode !== 'future')
      return { success: true, folders_anchored: 0 }
    const imapSecret = await integrationAccountService.getImapSecret(account.id)
    const secretMeta = imapSecret.metadata || {}
    const discoveredFolders = this.normalizeImapFolderCapabilities(account.capabilities?.folders)
    const folders =
      discoveredFolders.length > 0
        ? discoveredFolders
        : await imapMailboxService.discoverAccountFolders({
            account,
            password: imapSecret.password,
            metadata: secretMeta,
          })
    await this.upsertImapFolderContainers(tenantId, userId, account, folders, secretMeta)

    const selectedFolders = imapMailboxService.selectFolders(folders, {
      folderMode: options.folderMode || 'default',
      selectedFolderSourceIds: options.selectedFolderSourceIds || [],
      includeSent: options.includeSent !== false,
      mirrorDrafts: true,
      includeExcludedFolderRoles: options.includeExcludedFolderRoles || [],
    })

    const containerByFolder = new Map<string, string>()
    for (const folder of selectedFolders) {
      const container = await this.db
        .selectFrom('external_container')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('source_provider', '=', 'imap')
        .where('source_account_id', '=', account.id)
        .where('product', '=', 'mail')
        .where('container_type', '=', 'folder')
        .where('source_container_id', '=', folder.source_id)
        .executeTakeFirst()
      if (container) containerByFolder.set(folder.path, container.id)
    }

    const snapshots = await imapMailboxService.snapshotFolderCursors({
      account,
      password: imapSecret.password,
      metadata: secretMeta,
      folders: selectedFolders,
    })

    for (const snapshot of snapshots) {
      const containerId = containerByFolder.get(snapshot.folder.path)
      if (!containerId) continue
      await this.db
        .insertInto('external_container_state')
        .values({
          external_container_id: containerId,
          uidvalidity: snapshot.uidvalidity,
          last_uid: snapshot.lastUid,
          last_modseq: null,
          last_seen_internaldate: null,
          last_sync_at: new Date(),
        })
        .onConflict((oc) =>
          oc.column('external_container_id').doUpdateSet({
            uidvalidity: snapshot.uidvalidity,
            last_uid: snapshot.lastUid,
            last_modseq: null,
            last_sync_at: new Date(),
            updated_at: new Date(),
          })
        )
        .execute()
    }

    return { success: true, folders_anchored: snapshots.length }
  }

  async upsertImapFolderContainers(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    folders: ImapFolderDescriptor[],
    secretMeta: Record<string, any> = {}
  ): Promise<void> {
    for (const folder of resolveFolderRoles(folders)) {
      const containerId = await this.ensureExternalContainer({
        tenantId,
        userId,
        provider: 'imap',
        sourceAccountId: account.id,
        product: 'mail',
        containerType: 'folder',
        sourceContainerId: folder.source_id,
        name: folder.name || folder.path,
        attributes: {
          path: folder.path,
          delimiter: folder.delimiter,
          special_use: folder.special_use,
          role: folder.role,
          role_source: folder.role_source,
          selectable: folder.selectable,
          flags: folder.flags,
          host: secretMeta.host || null,
          port: secretMeta.port || null,
          secure: secretMeta.secure ?? null,
          username: secretMeta.username || account.account_email || null,
        },
      })

      if (folder.role !== 'other') {
        const container = await this.db.selectFrom('external_container')
          .select('attributes').where('id', '=', containerId)
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_account_id', '=', account.id).where('source_provider', '=', 'imap')
          .executeTakeFirstOrThrow()
        const attributes = container.attributes as Record<string, unknown> | null
        if (attributes?.role_backfill !== folder.role) {
          await this.db.updateTable('email_message')
            .set({ folder_role: folder.role === 'junk' ? 'spam' : folder.role })
            .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
            .where('source_account_id', '=', account.id).where('source_provider', '=', 'imap')
            .where('folder_role', '=', 'other')
            .where(sql<string>`raw->>'folder'`, '=', folder.path)
            .execute()
          // Persist only after the update succeeds; a retry is harmless (other-only).
          await this.db.updateTable('external_container')
            .set({ attributes: sql`coalesce(attributes, '{}'::jsonb) || ${JSON.stringify({ role_backfill: folder.role })}::jsonb` })
            .where('id', '=', containerId).where('tenant_id', '=', tenantId)
            .where('user_id', '=', userId).where('source_account_id', '=', account.id)
            .where('source_provider', '=', 'imap').execute()
        }
      }

      await this.db
        .insertInto('external_container_state')
        .values({
          external_container_id: containerId,
          uidvalidity: folder.uid_validity,
          last_uid: null,
          last_modseq: null,
          last_seen_internaldate: null,
          last_sync_at: new Date(),
        })
        // Discovery never transfers a confirmed UID/modseq into another mailbox generation.
        .onConflict(oc => oc.column('external_container_id').doNothing())
        .execute()
    }
  }

  private async prepareImapFutureCursors(input: {
    tenantId: string
    userId: string
    account: IntegrationAccountRecord
    password: string
    metadata: Record<string, any>
    selectedFolders: ImapFolderDescriptor[]
    containerByFolder: Map<string, string>
  }): Promise<Map<string, ImapFolderCursor>> {
    const cursorByFolder = new Map<string, ImapFolderCursor>()
    const snapshots = await imapMailboxService.snapshotFolderCursors({
      account: input.account,
      password: input.password,
      metadata: input.metadata,
      folders: input.selectedFolders,
    })
    const snapshotByFolder = new Map(snapshots.map((snapshot) => [snapshot.folder.path, snapshot]))

    for (const folder of input.selectedFolders) {
      const containerId = input.containerByFolder.get(folder.path)
      const snapshot = snapshotByFolder.get(folder.path)
      if (!containerId || !snapshot) continue

      const state = await this.db
        .selectFrom('external_container_state')
        .select(['uidvalidity', 'last_uid', 'last_modseq', 'last_sync_at'])
        .where('external_container_id', '=', containerId)
        .executeTakeFirst()
      const stateUidvalidity = state?.uidvalidity == null ? null : String(state.uidvalidity)
      const parsedLastUid =
        state?.last_uid == null ? null : Number.parseInt(String(state.last_uid), 10)
      const stateLastUid = Number.isFinite(parsedLastUid) ? parsedLastUid : null

      if (stateUidvalidity && stateLastUid != null && stateUidvalidity !== snapshot.uidvalidity) {
        if (!state?.last_sync_at) throw new Error('Missing IMAP generation recovery boundary')
        cursorByFolder.set(folder.path, {uidvalidity:snapshot.uidvalidity,lastUid:0,resetSince:state.last_sync_at})
        continue
      }
      if (!stateUidvalidity || stateLastUid == null) {
        await this.db
          .updateTable('external_container_state')
          .set({
            uidvalidity: snapshot.uidvalidity,
            last_uid: snapshot.lastUid,
            last_modseq:null, last_seen_internaldate: null,
            last_sync_at: new Date(),
            updated_at: new Date(),
          })
          .where('external_container_id', '=', containerId)
          .execute()
        cursorByFolder.set(folder.path,{uidvalidity:snapshot.uidvalidity,lastUid:snapshot.lastUid})
        continue
      }

      cursorByFolder.set(folder.path, {
        uidvalidity: stateUidvalidity,
        lastUid: stateLastUid,
        ...(state?.last_modseq && {lastModseq:String(state.last_modseq)}),
      })
    }

    return cursorByFolder
  }

  private async loadDedicatedImapHistoryCursors(
    tenantId: string, userId: string, accountId: string, folders: ImapFolderDescriptor[]
  ): Promise<Map<string, ImapFolderCursor>> {
    const account = await this.db.selectFrom('integration_account').select('delta_cursor')
      .where('id', '=', accountId).where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirstOrThrow()
    const history = (account.delta_cursor as Record<string, any> | null)?.imap_history || {}
    const cursors = new Map<string, ImapFolderCursor>()
    for (const folder of folders) {
      const entry = history[folder.path]
      if (entry && typeof entry.uidvalidity === 'string' && Number.isSafeInteger(entry.lastUid) && entry.lastUid > 0) {
        cursors.set(folder.path, { uidvalidity: entry.uidvalidity, lastUid: entry.lastUid })
      }
    }
    return cursors
  }

  private async loadImapHistoryCursors(input: {
    selectedFolders: ImapFolderDescriptor[]
    containerByFolder: Map<string, string>
    confirmedOnly?: boolean
  }): Promise<Map<string, ImapFolderCursor>> {
    const cursorByFolder = new Map<string, ImapFolderCursor>()

    for (const folder of input.selectedFolders) {
      const containerId = input.containerByFolder.get(folder.path)
      if (!containerId) continue
      const state = await this.db
        .selectFrom('external_container_state')
        .select(['uidvalidity', 'last_uid', 'last_seen_internaldate', 'last_modseq'])
        .where('external_container_id', '=', containerId)
        .executeTakeFirst()
      const parsedLastUid =
        state?.last_uid == null || input.confirmedOnly && state.last_seen_internaldate == null
          ? null : Number.parseInt(String(state.last_uid), 10)
      cursorByFolder.set(folder.path, {
        uidvalidity: state?.uidvalidity == null ? null : String(state.uidvalidity),
        lastUid: Number.isFinite(parsedLastUid) ? parsedLastUid : null,
        ...(state?.last_modseq && {lastModseq:String(state.last_modseq)}),
      })
    }

    return cursorByFolder
  }

  private normalizeImapFolderCapabilities(raw: unknown): ImapFolderDescriptor[] {
    if (!Array.isArray(raw)) return []
    return resolveFolderRoles(raw
      .map((folder): ImapFolderDescriptor | null => {
        if (!folder || typeof folder !== 'object') return null
        const value = folder as Record<string, any>
        const path = String(value.path || value.source_id || '').trim()
        if (!path) return null
        return {
          source_id: String(value.source_id || path),
          path,
          name: String(value.name || path),
          delimiter: value.delimiter == null ? null : String(value.delimiter),
          selectable: value.selectable !== false,
          special_use: value.special_use == null ? null : String(value.special_use),
          role: 'other',
          role_source: null,
          messages: typeof value.messages === 'number' ? value.messages : null,
          uid_next: typeof value.uid_next === 'number' ? value.uid_next : null,
          uid_validity: value.uid_validity == null ? null : String(value.uid_validity),
          flags: Array.isArray(value.flags) ? value.flags.map(String) : [],
        }
      })
      .filter((folder): folder is ImapFolderDescriptor => Boolean(folder)))
  }

  private async loadMicrosoftSeriesMasterFallback(input: {
    tenantId: string
    userId: string
    sourceAccountId: string
    seriesMasterSourceObjectId: string | null | undefined
  }): Promise<MicrosoftSeriesMasterFallback | null> {
    const sourceObjectId = normalizeCalendarText(input.seriesMasterSourceObjectId)
    if (!sourceObjectId) return null

    const master = await this.db
      .selectFrom('calendar_event')
      .select([
        'id',
        'title',
        'description',
        'location',
        'status',
        'visibility',
        'recurrence_rule',
        'recurrence_raw',
        'conference',
        'ical_uid',
        'source_etag',
        'source_last_modified_at',
        'is_all_day',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('source_provider', '=', 'microsoft')
      .where('source_account_id', '=', input.sourceAccountId)
      .where('source_object_id', '=', sourceObjectId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!master) return null

    const attendeeRows = await this.db
      .selectFrom('calendar_attendee')
      .selectAll()
      .where('calendar_event_id', '=', master.id)
      .execute()

    return {
      id: master.id,
      title: firstMeaningfulCalendarTitle(master.title),
      description: normalizeCalendarText(master.description),
      location: normalizeCalendarText(master.location),
      status: normalizeCalendarText(master.status),
      visibility: normalizeCalendarText(master.visibility),
      recurrence_rule: master.recurrence_rule ?? null,
      recurrence_raw: master.recurrence_raw ?? null,
      conference: master.conference ?? null,
      ical_uid: master.ical_uid ?? null,
      source_etag: master.source_etag ?? null,
      source_last_modified_at: master.source_last_modified_at ?? null,
      is_all_day: Boolean(master.is_all_day),
      attendees: attendeeRows
        .map((row: any) => ({
          name: normalizeCalendarText(row.name),
          email: normalizeEmailAddress(row.email),
          role: normalizeCalendarText(row.role),
          responseStatus: normalizeCalendarText(row.response_status),
          isOrganizer: Boolean(row.is_organizer),
          isSelf: Boolean(row.is_self),
        }))
        .filter((row) => row.email),
    }
  }

  // ---------------------------------------------------------------------------
  // Google Calendar
  // ---------------------------------------------------------------------------

  private async syncGoogleCalendar(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    options: {
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      syncContext?: SyncExecutionContext
    }
  ): Promise<ProductSyncResult> {
    if (account.tenant_id !== tenantId || account.user_id !== userId || account.provider !== 'google')
      throw new Error('Invalid Google calendar account scope')
    const syncRunId = await integrationAccountService.startSyncRun(
      tenantId,
      userId,
      account.id,
      'calendar',
      'delta',
      {
        runTrigger: options.syncContext?.trigger,
        requestProfile: options.syncContext?.requestProfile || null,
      }
    )

    const result: ProductSyncResult = {
      success: true,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }

    const completedWindows: Array<Record<string, any>> = []
    let firstCalendarError: string | undefined
    try {
      const auth = new OAuth2Client()
      auth.setCredentials({ access_token: accessToken })
      const calendar = google.calendar({ version: 'v3', auth })

      const readCalendar = async <T>(read: (signal?: AbortSignal) => Promise<T>): Promise<T> => {
        if (options.syncContext?.trigger !== 'heartbeat') return read()
        const signal = AbortSignal.timeout(60_000)
        try {
          return await read(signal)
        } catch (error) {
          if (signal.aborted) throw new Error('CONNECTOR_PROVIDER_TIMEOUT: Google Calendar request exceeded 60 seconds', { cause: error })
          throw error
        }
      }
      const calendars = (await readGoogleCalendarPages({ kind: 'calendar#calendarList', read: async pageToken =>
        (await readCalendar(signal => calendar.calendarList.list({ maxResults: 250, ...(pageToken ? { pageToken } : {}) }, { signal }))).data })).items
      const metadataKey = '_sara_google_series_v1'
      const storedTokenMap = ((account.delta_cursor || {}).calendar || {}) as Record<string, any>
      const tokenMap: Record<string, any> = calendarCursorMatchesCutoffPolicy(
        storedTokenMap[GOOGLE_CALENDAR_CUTOFF_POLICY_KEY]
      ) ? storedTokenMap : {}
      const metadata = asRecord(storedTokenMap[metadataKey])
      const nextTokenMap: Record<string, any> = { ...tokenMap,
        [GOOGLE_CALENDAR_CUTOFF_POLICY_KEY]: CALENDAR_PROCESSING_CUTOFF_POLICY,
        [metadataKey]: { ...metadata } }
      const day = new Date().toISOString().slice(0, 10)
      const defaultWindowEnd = new Date()
      defaultWindowEnd.setMonth(defaultWindowEnd.getMonth() + CALENDAR_SYNC_FORWARD_MONTHS)

      const rangeMode = options.rangeMode || 'months'
      const monthsBack = Math.max(1, Math.min(120, options.monthsBack || 6))
      let fallbackTimeMin: string | undefined
      if (rangeMode === 'future') {
        fallbackTimeMin = new Date().toISOString()
      } else if (rangeMode === 'months') {
        const d = new Date()
        d.setMonth(d.getMonth() - monthsBack)
        fallbackTimeMin = d.toISOString()
      }

      const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
      for (const cal of calendars) {
        if (typeof cal?.id !== 'string' || !cal.id) throw new Error('Google calendar listing contains no calendar identity')

        try {
          const containerId = await this.ensureExternalContainer({
            tenantId,
            userId,
            provider: 'google',
            sourceAccountId: account.id,
            product: 'calendar',
            containerType: 'calendar',
            sourceContainerId: cal.id,
            name: cal.summary || cal.id,
            attributes: {
              primary: Boolean(cal.primary),
              defaultReminders: Array.isArray(cal.defaultReminders) ? cal.defaultReminders : null,
              accessRole: cal.accessRole || null,
              backgroundColor: cal.backgroundColor || null,
              foregroundColor: cal.foregroundColor || null,
            },
          })

          const previous = asRecord(metadata[cal.id])
          const sameRange = previous.range_mode === rangeMode && previous.months_back === monthsBack
          const priorEnd = tryDate(previous.window_end)
          // Keep the instance horizon stable within a calendar day. Advancing it
          // only hydrates the newly exposed instances; it never resets the token.
          const window = { timeMin: sameRange ? previous.window_start || undefined : fallbackTimeMin,
            timeMax: (priorEnd && previous.last_reconciled_day === day ? priorEnd : defaultWindowEnd).toISOString(),
            timeZone: cal.timeZone }
          const snapshotStartedAt = new Date()
          let listCalls = 0
          // Read-only subscriptions can reject even a just-rebuilt sync token. Only
          // their own unfiltered events.list collection can validate an unchanged snapshot.
          const subscription = cal.accessRole === 'reader' && cal.id.endsWith('@group.v.calendar.google.com')
          const scopeChanged = previous.events_access !== undefined &&
            (previous.events_access !== (cal.accessRole ?? null) || previous.events_zone !== (cal.timeZone ?? null))
          const token = !scopeChanged && previous.initialized === true ? tokenMap[cal.id] : undefined
          const reissued = subscription && !!token && previous.events_reissued === true
          const conditional = reissued ? previous.events_etag : undefined
          const snapshot = await readGoogleCalendarChanges({ calendarId: cal.id,
            list: (request, ifNoneMatch) => {
              listCalls++
              return readCalendar(signal => calendar.events.list(request, {
                signal, ...(ifNoneMatch ? { headers: { 'If-None-Match': ifNoneMatch } } : {}),
              }))
            },
            syncToken: token, reissuedToken: reissued, collectionEtag: conditional })
          const masters = new Set<string>(snapshot.full ? [] : Array.isArray(previous.master_ids) ? previous.master_ids : [])
          const changed = new Set<string>()
          const cancelled = new Set<string>()
          const seen = new Set<string>()
          for (const event of snapshot.items) {
            if (typeof event?.id !== 'string' || !event.id || seen.has(event.id))
              throw new Error('Google calendar changes contain an invalid or duplicate provider identity')
            seen.add(event.id)
            if (event.status === 'cancelled' && !event.recurringEventId) {
              masters.delete(event.id); cancelled.add(event.id)
            } else if (Array.isArray(event.recurrence) && event.recurrence.length) {
              masters.add(event.id); changed.add(event.id)
            }
            if (event.recurringEventId) { masters.add(event.recurringEventId); changed.add(event.recurringEventId) }
          }
          for (const id of cancelled) { masters.delete(id); changed.delete(id) }
          const instances = new Map<string, any[]>()
          const instanceWindows = new Map<string, typeof window>()
          for (const seriesId of masters) {
            const fullSeries = snapshot.full || changed.has(seriesId) || !sameRange || !priorEnd
            if (!fullSeries && Date.parse(window.timeMax) <= priorEnd!.getTime()) continue
            const readWindow = fullSeries ? window : { ...window, timeMin: priorEnd!.toISOString() }
            const members = await readGoogleCalendarSeries({ calendarId: cal.id, seriesId,
              timeMin: readWindow.timeMin, timeMax: readWindow.timeMax,
              instances: request => readCalendar(signal => calendar.events.instances(request, { signal })) })
            instances.set(seriesId, members)
            instanceWindows.set(seriesId, readWindow)
            for (const member of members) seen.add(member.id)
          }
          // Only a full listing or a fully read instances window can prove absence.
          // An empty token delta has neither, so it needs no projected-row inventory.
          const stored = !snapshot.full && !instanceWindows.size ? [] : await this.db.selectFrom('calendar_event').selectAll()
            .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
            .where('source_provider', '=', 'google').where('source_account_id', '=', account.id)
            .where('calendar_container_id', '=', containerId).where('deleted_at', 'is', null)
            .$if(!snapshot.full, q => q.where(sql<boolean>`series_master_source_object_id = any(${[...instanceWindows.keys()]}::text[])`))
            .execute()
          // Complete provider reads and valid window evidence are prerequisites to all absence deletions.
          const absent = stored.filter(row => {
            if (seen.has(row.source_object_id) || cancelled.has(row.series_master_source_object_id || '')) return false
            // A full heads/one-off listing proves absence for one-off rows. For
            // occurrences, only that head's complete instances range is evidence.
            if (!row.series_master_source_object_id) return snapshot.full
            if (snapshot.full && !masters.has(row.series_master_source_object_id)) return true
            const readWindow = instanceWindows.get(row.series_master_source_object_id)
            return Boolean(readWindow && googleCalendarRowInWindow(row, readWindow))
          })
          for (const row of absent) {
            const updatedAt = tryDate(row.updated_at)
            // Retry from the old cursor rather than deleting a row that changed during this read.
            if (!updatedAt || updatedAt > snapshotStartedAt)
              throw new Error('Google calendar changed during absence reconciliation')
          }
          const projected = new Map(stored.map(row => [row.source_object_id, row]))
          for (const event of snapshot.items)
            await this.applyGoogleCalendarEvent({ tenantId, userId, account, containerId, event, syncItems, result,
              projection: snapshot.full && !event.recurringEventId ? projected.get(event.id) : undefined })
          for (const [seriesId, members] of instances) await this.withMicrosoftCalendarSeriesLock({
            tenantId, sourceAccountId: account.id, containerId, seriesId,
          }, async () => {
            for (const event of members)
              await this.applyGoogleCalendarEvent({ tenantId, userId, account, containerId, event, syncItems, result, seriesLockHeld: true })
          })
          for (const row of absent) await this.withMicrosoftCalendarSeriesLock({ tenantId,
            sourceAccountId: account.id, containerId, seriesId: row.series_master_source_object_id || row.source_object_id!,
          }, async () => {
            const deleted = await this.tombstoneCalendarEvent({ tenantId, userId, sourceAccountId: account.id,
              calendarContainerId: containerId, sourceObjectId: row.source_object_id!, series: false,
              syncItems, provider: 'google', expectedWindowRow: row })
            result.deleted += deleted
            if (!deleted) {
              const stillActive = await this.db.selectFrom('calendar_event').select('id')
                .where('id', '=', row.id).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
                .where('source_provider', '=', 'google').where('source_account_id', '=', account.id)
                .where('calendar_container_id', '=', containerId).where('deleted_at', 'is', null).executeTakeFirst()
              if (stillActive) throw new Error('Google calendar changed during absence reconciliation')
            }
          })
          // No failed page, mapper or cleanup may advance the token or instance window.
          nextTokenMap[cal.id] = snapshot.nextSyncToken
          // A complete 200 can issue the same unusable token even when the ETag changes.
          // Reconcile all members above. Resume incremental reads as soon as the token rotates.
          nextTokenMap[metadataKey][cal.id] = { initialized: true, master_ids: [...masters],
            events_access: cal.accessRole ?? null, events_zone: cal.timeZone ?? null,
            ...(subscription && snapshot.reissuedToken ? { events_reissued: true,
              ...(snapshot.collectionEtag ? { events_etag: snapshot.collectionEtag } : {}) } : {}),
            last_reconciled_day: day, window_start: window.timeMin || null, window_end: window.timeMax || null,
            range_mode: rangeMode, months_back: monthsBack, forward_months: CALENDAR_SYNC_FORWARD_MONTHS }
          completedWindows.push({ calendar_id: cal.id, window_start: window.timeMin || null, window_end: window.timeMax || null,
            full: snapshot.full, series: instances.size, complete: true, events_list_calls: listCalls,
            ...(conditional ? { events_conditional: snapshot.notModified ? 'not_modified' : 'returned_collection' } : {}),
            ...(snapshot.reset || reissued ? { replacement_token_changed: snapshot.nextSyncToken !== token } : {}),
            ...(snapshot.full ? { full_reason: snapshot.reset ?? (conditional ? 'conditional_refresh' :
              reissued ? 'reissued_token' : scopeChanged ? 'scope_changed' : previous.initialized !== true ? 'initial' :
              tokenMap === storedTokenMap ? 'missing_token' : 'cutoff_changed') } : {}) })
        } catch (error: any) {
          // A failed calendar never supplies absence proof or a new checkpoint. Other
          // calendars may still progress, as in the existing per-event sync contract.
          const message = `Google calendar ${cal.id} failed: ${error?.message || String(error)}`
          firstCalendarError ??= error?.message || String(error)
          result.errors.push(message)
          syncItems.add('calendar', cal.id, 'error', { message })
        } finally {
          await syncItems.flush()
        }
      }

      result.synced_count = result.created + result.updated + result.deleted
      result.success = result.errors.length === 0

      if (result.errors.length === 0) {
        await integrationAccountService.updateDeltaCursor(
          account,
          'calendar',
          nextTokenMap,
          'delta'
        )
      }
      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: result.created + result.updated + result.deleted + result.skipped,
        }),
        {
          calendar_reconciliation_complete: result.errors.length === 0, calendar_windows: completedWindows,
          fetched: result.synced_count + result.skipped,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
        },
        result.errors.length ? { errors: result.errors.slice(0, 10), message: firstCalendarError } : null
      )

      return result
    } catch (error: any) {
      const message = error?.message || String(error)
      result.success = false
      result.errors.push(message)

      await integrationAccountService.completeSyncRun(
        syncRunId,
        // Deliberately not routed through `resolveMailSyncRunStatus`: an aborted attempt is a
        // failed run for this lane, and `error` is the status that raises the integration issue
        // the account owner needs to see. Making it progress-based `partial` would silence that
        // notification — a product decision, not part of the status-helper migration.
        'error',
        {
          fetched: 0,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
        },
        {
          message, calendar_reconciliation_complete: false, completed_calendar_windows: completedWindows,
        }
      )

      return result
    }
  }

  private async applyGoogleCalendarEvent(input: {
    tenantId: string; userId: string; account: IntegrationAccountRecord; containerId: string;
    projection?: CalendarEventExistingRow
    event: any; syncItems: SyncItemBatch; result: ProductSyncResult; seriesLockHeld?: boolean
  }): Promise<void> {
    const { tenantId, userId, account, containerId, event, syncItems, result } = input
    const sourceObjectId = typeof event?.id === 'string' ? event.id : ''
    if (!sourceObjectId) throw new Error('Google calendar event has no provider identity')
    const seriesId = event.recurringEventId || ((Array.isArray(event.recurrence) && event.recurrence.length) || event.status === 'cancelled' ? sourceObjectId : null)
    if (seriesId && !input.seriesLockHeld) return this.withMicrosoftCalendarSeriesLock({
      tenantId, sourceAccountId: account.id, containerId, seriesId: String(seriesId),
    }, () => this.applyGoogleCalendarEvent({ ...input, seriesLockHeld: true }))
    const status = String(event.status || 'confirmed')
    const deleted = status === 'cancelled'
    if (deleted) {
      result.deleted += await this.tombstoneCalendarEvent({ tenantId, userId, sourceAccountId: account.id,
        calendarContainerId: containerId, sourceObjectId, series: !event.recurringEventId, syncItems, provider: 'google', providerEvent: event })
      return
    }
    if (Array.isArray(event.recurrence) && event.recurrence.length) {
      result.deleted += await this.tombstoneCalendarEvent({ tenantId, userId, sourceAccountId: account.id,
        calendarContainerId: containerId, sourceObjectId, series: false, syncItems, provider: 'google', providerEvent: event, representationOnly: true })
      return
    }
    if (event.recurringEventId) {
      const removedMaster = await this.db.selectFrom('calendar_event').select('id')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('source_provider', '=', 'google').where('source_account_id', '=', account.id)
        .where('calendar_container_id', '=', containerId).where('source_object_id', '=', String(event.recurringEventId))
        .where('deleted_at', 'is not', null).where(sql<boolean>`raw ? 'sara_provider_deletion'`).executeTakeFirst()
      if (removedMaster) { result.skipped += 1; return }
    }
    const sourceCreatedAt = tryDate(event.created)
    if (
      !deleted &&
      !isCalendarEventAfterProcessingCutoff({
        createdAt: sourceCreatedAt,
        lastModifiedAt: event.updated || null,
        occursAt:
          event.end?.dateTime ||
          event.end?.date ||
          event.start?.dateTime ||
          event.start?.date ||
          null,
        openRecurrence: isGoogleRecurrenceOpenAfterCutoff(event.recurrence),
      })
    ) {
      result.skipped += 1
      syncItems.add(
        'calendar_event',
        String(event.id || 'unknown'),
        'skip',
        { reason: 'before_processing_cutoff_or_source_timestamp_unavailable' }
      )
      return
    }

    const allDayStartDate =
      typeof event.start?.date === 'string' ? event.start.date : null
    const allDayExclusiveEndDate =
      typeof event.end?.date === 'string' ? event.end.date : null
    const allDayInclusiveEndDate = deriveInclusiveAllDayEndDate(
      allDayStartDate,
      allDayExclusiveEndDate
    )

    const values: CalendarEventProjection = {
      tenantId,
      userId,
      provider: 'google',
      sourceAccountId: account.id,
      sourceObjectId: String(event.id),
      calendarContainerId: containerId,
      icalUid: event.iCalUID || null,
      title: event.summary || 'Untitled',
      description: event.description || null,
      location: event.location || null,
      startDateTime: event.start?.dateTime || null,
      endDateTime: event.end?.dateTime || null,
      startDate: allDayStartDate,
      endDate: allDayInclusiveEndDate,
      status,
      visibility: event.visibility || 'default',
      recurrenceRule: Array.isArray(event.recurrence)
        ? event.recurrence[0] || null
        : null,
      recurrenceRaw: event.recurrence || null,
      seriesMasterSourceObjectId: event.recurringEventId || null,
      recurrenceId:
        event.originalStartTime?.dateTime || event.originalStartTime?.date || null,
      originalStartTime: event.originalStartTime?.dateTime || null,
      conference:
        event.conferenceData ||
        (event.hangoutLink ? { meeting_url: event.hangoutLink } : null),
      sourceEtag: event.etag || null,
      sourceLastModifiedAt: event.updated || null,
      deleted,
      raw: event,
    }
    // Google reminders can change without updated changing. Compare the whole
    // canonical projection, including the raw event, before omitting an upsert.
    if (input.projection?.sync_state === 'active' && this.calendarProjection(values,input.projection).unchanged) {
      result.skipped += 1
      return
    }
    const upsertResult = await this.upsertCalendarEvent(values)

    if (upsertResult.type === 'unchanged') {
      result.skipped += 1
      return
    }

    if (deleted) {
      result.deleted += 1
    } else if (upsertResult.type === 'created') {
      result.created += 1
    } else {
      result.updated += 1
    }

    if (!deleted) {
      const attendees = Array.isArray(event.attendees) ? event.attendees : []
      await this.replaceCalendarAttendees(
        tenantId,
        upsertResult.eventId,
        attendees.map((attendee: any) => ({
          name: attendee.displayName || null,
          email: attendee.email || null,
          role: attendee.optional ? 'optional' : 'required',
          responseStatus: attendee.responseStatus || null,
          isOrganizer: Boolean(attendee.organizer),
          isSelf: Boolean(attendee.self),
        }))
      )
      await preparedObjectRegistrationService.registerCalendarEventById(
        tenantId,
        upsertResult.eventId
      )
    }

    syncItems.add('calendar_event', String(event.id), deleted ? 'delete' : 'upsert')
  }

  // ---------------------------------------------------------------------------
  // Google Contacts
  // ---------------------------------------------------------------------------

  private async syncGoogleContacts(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    options: { limit?: number; syncContext?: SyncExecutionContext }
  ): Promise<ProductSyncResult> {
    if (
      shouldSkipLimitedContactsHeartbeat({
        trigger: options.syncContext?.trigger,
        cursor: ((account.delta_cursor || {}).contacts || {}) as Record<string, any>,
        tokenKey: 'syncToken',
        limit: options.limit,
      })
    ) {
      return emptyContactsResult()
    }

    const syncRunId = await integrationAccountService.startSyncRun(
      tenantId,
      userId,
      account.id,
      'contacts',
      'delta',
      {
        runTrigger: options.syncContext?.trigger,
        requestProfile: options.syncContext?.requestProfile || null,
      }
    )

    const result: ProductSyncResult = {
      success: true,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }

    try {
      const auth = new OAuth2Client()
      auth.setCredentials({ access_token: accessToken })
      const people = google.people({ version: 'v1', auth })
      const readContactsPage = async (request: any) => {
        if (options.syncContext?.trigger !== 'heartbeat') return people.people.connections.list(request)
        const signal = AbortSignal.timeout(60_000)
        try {
          return await people.people.connections.list(request, { signal })
        } catch (error) {
          if (signal.aborted) throw new Error('CONNECTOR_PROVIDER_TIMEOUT: Google Contacts request exceeded 60 seconds', { cause: error })
          throw error
        }
      }

      const cursor = ((account.delta_cursor || {}).contacts || {}) as Record<string, any>
      const currentSyncToken = typeof cursor.syncToken === 'string' ? cursor.syncToken : undefined

      let pageToken: string | undefined
      let fetched = 0
      let nextSyncToken: string | undefined = currentSyncToken
      let truncatedByLimit = false

      const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
      do {
        const req: any = {
          resourceName: 'people/me',
          personFields: [
            'metadata',
            'names',
            'emailAddresses',
            'phoneNumbers',
            'organizations',
            'addresses',
            'biographies',
          ].join(','),
          pageSize: 1000,
          pageToken,
        }

        if (currentSyncToken) {
          req.syncToken = currentSyncToken
        } else {
          req.requestSyncToken = true
        }

        let response: any
        try {
          response = await readContactsPage(req)
        } catch (error: any) {
          const errCode = error?.code || error?.response?.status
          if (req.syncToken && (errCode === 410 || errCode === 400)) {
            delete req.syncToken
            req.requestSyncToken = true
            response = await readContactsPage(req)
          } else {
            throw error
          }
        }

        const connections = response.data.connections || []

        for (const contact of connections) {
          if (options.limit && fetched >= options.limit) {
            truncatedByLimit = true
            break
          }

          fetched += 1
          const sourceObjectId = String(contact.resourceName || '')
          if (!sourceObjectId) {
            result.skipped += 1
            continue
          }

          try {
            const metadata = contact.metadata || {}
            const deleted = Boolean(metadata.deleted)

            const displayName = contact.names?.[0]?.displayName || null
            const givenName = contact.names?.[0]?.givenName || null
            const familyName = contact.names?.[0]?.familyName || null
            const orgName = contact.organizations?.[0]?.name || null
            const jobTitle = contact.organizations?.[0]?.title || null

            const emails = (contact.emailAddresses || []).map((e: any, idx: number) => ({
              value: e.value || null,
              label: e.type || null,
              is_primary: idx === 0,
            }))

            const phones = (contact.phoneNumbers || []).map((p: any, idx: number) => ({
              value: p.value || null,
              label: p.type || null,
              is_primary: idx === 0,
            }))

            const addresses = (contact.addresses || []).map((a: any) => ({
              label: a.type || null,
              street: a.streetAddress || null,
              city: a.city || null,
              region: a.region || null,
              postal_code: a.postalCode || null,
              country: a.country || null,
            }))

            const change = await this.upsertExternalContact({
              tenantId,
              userId,
              provider: 'google',
              sourceAccountId: account.id,
              sourceObjectId,
              displayName,
              givenName,
              familyName,
              orgName,
              jobTitle,
              emails,
              phones,
              addresses,
              sourceEtag: contact.etag || null,
              sourceLastModifiedAt: null,
              deleted,
              raw: contact,
            })

            if (deleted) {
              result.deleted += 1
            } else if (change.type === 'created') {
              result.created += 1
            } else {
              result.updated += 1
            }

            if (!deleted) {
              await this.syncContactPoints(tenantId, change.contactId, emails, phones)
            }

            syncItems.add('external_contact', sourceObjectId, deleted ? 'delete' : 'upsert')
          } catch (error: any) {
            const message = `Google contact ${sourceObjectId} failed: ${error?.message || String(error)}`
            result.errors.push(message)
            syncItems.add('external_contact', sourceObjectId, 'error', { message })
          }
        }

        await syncItems.flush()
        pageToken = response.data.nextPageToken || undefined
        if (response.data.nextSyncToken) {
          nextSyncToken = response.data.nextSyncToken
        }

        if (options.limit && fetched >= options.limit) {
          if (pageToken) truncatedByLimit = true
          break
        }
      } while (pageToken)

      result.synced_count = result.created + result.updated + result.deleted
      result.success = result.errors.length === 0

      await integrationAccountService.updateDeltaCursor(
        account,
        'contacts',
        buildContactsCursorAfterRun({
          tokenKey: 'syncToken',
          truncatedByLimit,
          limit: options.limit,
          currentToken: currentSyncToken,
          nextToken: nextSyncToken,
        }),
        'delta'
      )

      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: result.created + result.updated + result.deleted + result.skipped,
        }),
        {
          fetched,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
        },
        result.errors.length ? { errors: result.errors.slice(0, 10) } : null
      )

      return result
    } catch (error: any) {
      const message = error?.message || String(error)
      result.success = false
      result.errors.push(message)

      await integrationAccountService.completeSyncRun(
        syncRunId,
        // Deliberately not routed through `resolveMailSyncRunStatus`: an aborted attempt is a
        // failed run for this lane, and `error` is the status that raises the integration issue
        // the account owner needs to see. Making it progress-based `partial` would silence that
        // notification — a product decision, not part of the status-helper migration.
        'error',
        {
          fetched: 0,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
        },
        {
          message,
        }
      )

      return result
    }
  }

  // ---------------------------------------------------------------------------
  // Google Mail
  // ---------------------------------------------------------------------------

  private async syncGoogleMail(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    options: {
      maxResults?: number
      window?: MailSyncWindow
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      resumeMode?: 'continue' | 'restart'
      downloadAttachments?: boolean
      maxAttachmentBytes?: number | null
      threadRefresh?: ThreadRefreshMode
      syncContext?: SyncExecutionContext
    }
  ): Promise<ProductSyncResult> {
    const syncRunId = await integrationAccountService.startSyncRun(
      tenantId,
      userId,
      account.id,
      'mail',
      'delta',
      {
        runTrigger: options.syncContext?.trigger,
        requestProfile: options.syncContext?.requestProfile || null,
      }
    )

    const syncItemPages = new Map<number, SyncItemBatch>()
    const itemsForPage = (page: number) => {
      let items = syncItemPages.get(page)
      if (!items) {
        items = integrationAccountService.createSyncItemBatch(syncRunId)
        syncItemPages.set(page, items)
      }
      return items
    }
    const flushPage = async (page: number, items: SyncItemBatch) => {
      await items.flush()
      syncItemPages.delete(page)
    }
    const immediateArrivals: string[] = []
    const result: ProductSyncResult = {
      success: true,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }
    const startedAtMs = Date.now()
    let fetched = 0
    let expectedTotal = 0
    let phase = 'starting'
    let skippedExisting = 0
    // Messages the provider no longer has (permanent 404). Counted separately from
    // skipped_existing so the run's own counters distinguish "already had it" from
    // "gone at the source" instead of merging both into one opaque skipped total.
    let skippedProviderDeleted = 0
    let attachmentMetadataCount = 0
    let attachmentIngestQueued = 0
    let attachmentFilesSkipped = 0
    let attachmentFilesFailed = 0
    let attachmentRepairAttempted = 0
    let attachmentRepairQueued = 0
    let attachmentRepairSkipped = 0
    let attachmentRepairFailed = 0
    let deferredThreadTotal = 0
    let deferredThreadRefreshed = 0
    let gmailConcurrency = resolveGmailImportConcurrency()
    let throttleReason: string | null = null
    let retryAfterSeconds: number | null = null
    let throttledUntil = 0
    let cancelRequested = false
    let oauthTokenRefreshes = 0
    let oauthTokenRefreshFailed = false
    const threadRefresh: ThreadRefreshMode = options.threadRefresh || 'inline'
    const touchedThreadIds = new Set<string>()
    const persistProgress = async () => {
      const processed =
        result.created + result.updated + result.deleted + result.skipped + result.errors.length
      const elapsedMinutes = Math.max(0.01, (Date.now() - startedAtMs) / 60000)
      const remaining = expectedTotal > 0 ? Math.max(0, expectedTotal - processed) : 0
      const perSecond = processed / Math.max(1, (Date.now() - startedAtMs) / 1000)
      try {
        await runAsTenantWorker(tenantId, userId, () =>
          integrationAccountService.updateSyncRunProgress(syncRunId, {
            provider: 'google',
            account_id: account.id,
            account_label: account.account_label,
            account_email: account.account_email,
            phase,
            fetched: processed,
            discovered_total: fetched,
            upserted: result.created + result.updated,
            deleted: result.deleted,
            skipped: result.skipped,
            skipped_existing: skippedExisting,
            skipped_provider_deleted: skippedProviderDeleted,
            errors: result.errors.length,
            expected_total: expectedTotal,
            all_history_unbounded: options.rangeMode === 'all',
            max_results_cap_applied: options.rangeMode !== 'all',
            progress_percent:
              expectedTotal > 0 ? Math.min(100, Math.round((processed / expectedTotal) * 100)) : 0,
            rate_per_minute: Number((processed / elapsedMinutes).toFixed(2)),
            eta_seconds: perSecond > 0 && remaining > 0 ? Math.round(remaining / perSecond) : null,
            gmail_concurrency: gmailConcurrency,
            throttled: Date.now() < throttledUntil,
            throttle_reason: Date.now() < throttledUntil ? throttleReason : null,
            retry_after_seconds: Date.now() < throttledUntil ? retryAfterSeconds : null,
            oauth_token_refreshes: oauthTokenRefreshes,
            oauth_token_refresh_failed: oauthTokenRefreshFailed,
            attachment_metadata_count: attachmentMetadataCount,
            attachment_ingest_queued: attachmentIngestQueued,
            attachment_files_skipped: attachmentFilesSkipped,
            attachment_files_failed: attachmentFilesFailed,
            attachment_repair_attempted: attachmentRepairAttempted,
            attachment_repair_queued: attachmentRepairQueued,
            attachment_repair_skipped: attachmentRepairSkipped,
            attachment_repair_failed: attachmentRepairFailed,
            thread_refresh: threadRefresh,
            deferred_thread_total: deferredThreadTotal,
            deferred_thread_refreshed: deferredThreadRefreshed,
            ...(cancelRequested ? { cancel_requested: true } : {}),
            resumable: true,
          })
        )
      } catch (progressError) {
        console.warn('[ExternalSyncService] Failed to update Google mail sync progress', {
          syncRunId,
          accountId: account.id,
          error: progressError instanceof Error ? progressError.message : String(progressError),
        })
      }
    }
    const noteThrottle = (event: GmailThrottleEvent) => {
      gmailConcurrency = Math.max(1, Math.floor(gmailConcurrency / 2))
      throttleReason = event.reason
      retryAfterSeconds = Math.ceil(event.retryAfterMs / 1000)
      throttledUntil = Date.now() + event.retryAfterMs
    }
    const checkCancelRequested = async () => {
      if (cancelRequested) return true
      try {
        cancelRequested = await runAsTenantWorker(tenantId, userId, () =>
          integrationAccountService.isSyncRunCancelRequested(syncRunId)
        )
      } catch (cancelError) {
        console.warn('[ExternalSyncService] Failed to check Google mail cancel flag', {
          syncRunId,
          accountId: account.id,
          error: cancelError instanceof Error ? cancelError.message : String(cancelError),
        })
      }
      return cancelRequested
    }

    try {
      const auth = new OAuth2Client()
      auth.setCredentials({ access_token: accessToken })
      const gmail = google.gmail({ version: 'v1', auth })
      let oauthRefreshPromise: Promise<string> | null = null
      const refreshGoogleAccessToken = async (): Promise<string> => {
        if (!oauthRefreshPromise) {
          oauthRefreshPromise = integrationAccountService
            .getValidAccessToken(account, { forceRefresh: true })
            .then((freshAccessToken) => {
              auth.setCredentials({ access_token: freshAccessToken })
              oauthTokenRefreshes += 1
              oauthTokenRefreshFailed = false
              return freshAccessToken
            })
            .catch((refreshError) => {
              oauthTokenRefreshFailed = true
              throw refreshError
            })
            .finally(() => {
              oauthRefreshPromise = null
            })
        }
        return oauthRefreshPromise
      }
      const withGoogleAuthRetry = async <T>(operation: (signal?: AbortSignal) => Promise<T>): Promise<T> => {
        const read = async () => {
          if (options.syncContext?.trigger !== 'heartbeat') return operation()
          const signal = AbortSignal.timeout(60_000)
          try {
            return await operation(signal)
          } catch (error) {
            if (signal.aborted) throw new Error('CONNECTOR_PROVIDER_TIMEOUT: Gmail request exceeded 60 seconds', { cause: error })
            throw error
          }
        }
        try {
          return await read()
        } catch (error) {
          if (!isGoogleAuthError(error)) {
            throw error
          }
          await refreshGoogleAccessToken()
          return read()
        }
      }

      const cursor = ((account.delta_cursor || {}).mail || {}) as Record<string, any>
      const existingHistoryId =
        typeof cursor.gmail_history_id === 'string' ? cursor.gmail_history_id : null

      const labelsRes = await withGoogleAuthRetry(signal => gmail.users.labels.list({ userId: 'me' }, { signal }))
      const labels = labelsRes.data.labels || []

      const labelContainerMap = new Map<string, string>()
      for (const label of labels) {
        if (!label.id) continue
        const containerId = await this.ensureExternalContainer({
          tenantId,
          userId,
          provider: 'google',
          sourceAccountId: account.id,
          product: 'mail',
          containerType: 'label',
          sourceContainerId: label.id,
          name: label.name || label.id,
          attributes: {
            type: label.type || null,
            messageListVisibility: label.messageListVisibility || null,
            labelListVisibility: label.labelListVisibility || null,
            color: label.color || null,
          },
        })
        labelContainerMap.set(label.id, containerId)
      }

      const maxResults =
        options.rangeMode === 'all'
          ? Number.MAX_SAFE_INTEGER
          : Math.max(1, Math.min(options.maxResults || 20000, 100000))
      const resumeMode = options.resumeMode || 'continue'
      const downloadAttachments = options.downloadAttachments === true
      const maxAttachmentBytes = options.maxAttachmentBytes || 25 * 1024 * 1024
      await persistProgress()
      if (await checkCancelRequested()) {
        phase = 'cancelled'
        await persistProgress()
      }
      const since =
        resolveSinceForRangeMode(options.rangeMode, options.monthsBack) ||
        resolveSinceForWindow(options.window)
      const messageIdsToUpsert = new Map<string, number>()
      const deletedMessageIds = new Map<string, number>()
      let providerPage = 0
      const collectMessageId = (ids: Map<string, number>, id: string) => {
        if (!ids.has(id)) ids.set(id, providerPage)
      }
      let requiresFullSync =
        !existingHistoryId || resumeMode === 'restart' || options.rangeMode === 'all'
      let highestHistoryId: string | null = existingHistoryId

      if (downloadAttachments && !cancelRequested) {
        phase = 'repairing_failed_attachments'
        const repairResult = await this.retryFailedEmailAttachmentIngest({
          tenantId,
          userId,
          provider: 'google',
          sourceAccountId: account.id,
          maxBytes: maxAttachmentBytes,
          limit: 10000,
        })
        attachmentRepairAttempted += repairResult.attempted
        attachmentRepairQueued += repairResult.queued
        attachmentRepairSkipped += repairResult.skippedFiles
        attachmentRepairFailed += repairResult.failedFiles
        attachmentIngestQueued += repairResult.queued
        attachmentFilesSkipped += repairResult.skippedFiles
        attachmentFilesFailed += repairResult.failedFiles
        await persistProgress()
      }

      if (since) {
        const oldestStored = await this.getOldestStoredMailTimestamp({
          tenantId,
          userId,
          provider: 'google',
          sourceAccountId: account.id,
        })
        if (!oldestStored || oldestStored.getTime() > since.getTime()) {
          // Delta sync only fetches recent mutations; force full listing to backfill missing history.
          requiresFullSync = true
        }
      }

      if (existingHistoryId && !requiresFullSync) {
        try {
          let pageToken: string | undefined
          do {
            if (await checkCancelRequested()) break
            const historyRes = await withGoogleAuthRetry(signal =>
              gmail.users.history.list({
                userId: 'me',
                startHistoryId: existingHistoryId,
                pageToken,
                maxResults: 500,
                historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
              }, { signal })
            )

            const histories = historyRes.data.history || []
            fetched += histories.length

            if (historyRes.data.historyId) {
              const id = String(historyRes.data.historyId)
              if (!highestHistoryId || Number(id) > Number(highestHistoryId)) {
                highestHistoryId = id
              }
            }

            for (const history of histories) {
              const historyId = history.id ? String(history.id) : null
              if (
                historyId &&
                (!highestHistoryId || Number(historyId) > Number(highestHistoryId))
              ) {
                highestHistoryId = historyId
              }

              for (const added of history.messagesAdded || []) {
                const id = added.message?.id ? String(added.message.id) : null
                if (!id) continue
                deletedMessageIds.delete(id)
                collectMessageId(messageIdsToUpsert, id)
              }

              for (const changed of history.labelsAdded || []) {
                const id = changed.message?.id ? String(changed.message.id) : null
                if (!id) continue
                deletedMessageIds.delete(id)
                collectMessageId(messageIdsToUpsert, id)
              }

              for (const changed of history.labelsRemoved || []) {
                const id = changed.message?.id ? String(changed.message.id) : null
                if (!id) continue
                deletedMessageIds.delete(id)
                collectMessageId(messageIdsToUpsert, id)
              }

              for (const message of history.messages || []) {
                const id = message?.id ? String(message.id) : null
                if (!id) continue
                deletedMessageIds.delete(id)
                collectMessageId(messageIdsToUpsert, id)
              }

              for (const removed of history.messagesDeleted || []) {
                const id = removed.message?.id ? String(removed.message.id) : null
                if (!id) continue
                messageIdsToUpsert.delete(id)
                collectMessageId(deletedMessageIds, id)
              }
            }

            providerPage += 1
            pageToken = historyRes.data.nextPageToken || undefined
          } while (
            pageToken &&
            messageIdsToUpsert.size < maxResults &&
            deletedMessageIds.size < maxResults
          )
        } catch (error: any) {
          const code = Number(error?.code || error?.response?.status || 0)
          if (code === 404 || code === 400) {
            requiresFullSync = true
            messageIdsToUpsert.clear()
            deletedMessageIds.clear()
            highestHistoryId = null
          } else {
            throw error
          }
        }
      }

      if (requiresFullSync) {
        // Persist the actual import mode before item provenance is written (9.13).
        await this.db.updateTable('sync_run').set({ mode: 'full' })
          .where('id', '=', syncRunId).where('tenant_id', '=', tenantId).execute()
        phase = 'listing_messages'
        let pageToken: string | undefined
        const afterDate =
          since !== null
            ? `${since.getUTCFullYear()}/${String(since.getUTCMonth() + 1).padStart(2, '0')}/${String(since.getUTCDate()).padStart(2, '0')}`
            : null
        do {
          if (await checkCancelRequested()) break
          const listRequest: Record<string, unknown> = {
            userId: 'me',
            maxResults: Math.min(500, maxResults - messageIdsToUpsert.size),
            pageToken,
          }
          if (afterDate) {
            listRequest.q = `after:${afterDate}`
          }
          const list = await withGoogleAuthRetry(signal =>
            gmail.users.messages.list(listRequest as any, { signal })
          )

          const messages = list.data.messages || []
          fetched += messages.length
          for (const item of messages) {
            if (!item.id) continue
            collectMessageId(messageIdsToUpsert, String(item.id))
          }
          if (fetched % 250 === 0) {
            await persistProgress()
          }

          providerPage += 1
          pageToken = list.data.nextPageToken || undefined
        } while (pageToken && messageIdsToUpsert.size < maxResults)
      }

      for (const [sourceObjectId, page] of deletedMessageIds) {
        if (await checkCancelRequested()) break
        await this.tombstoneEmailMessage({
          tenantId,
          userId,
          provider: 'google',
          sourceAccountId: account.id,
          sourceObjectId,
        })
        result.deleted += 1
        itemsForPage(page).add('email_message', sourceObjectId, 'delete')
      }

      const sortedMessageIds = Array.from(messageIdsToUpsert.keys()).slice(0, maxResults)
      const existingSourceIds =
        resumeMode === 'continue'
          ? await this.loadExistingMailSourceIds({
              tenantId,
              userId,
              provider: 'google',
              sourceAccountId: account.id,
              sourceObjectIds: sortedMessageIds,
            })
          : new Set<string>()
      skippedExisting = existingSourceIds.size
      result.skipped += skippedExisting
      const messagesByPage = new Map<number, string[]>()
      for (const id of sortedMessageIds) {
        if (existingSourceIds.has(id)) continue
        const page = messageIdsToUpsert.get(id)!
        const messages = messagesByPage.get(page)
        if (messages) messages.push(id)
        else messagesByPage.set(page, [id])
      }
      for (const [page, items] of syncItemPages) {
        if (!messagesByPage.has(page)) await flushPage(page, items)
      }
      expectedTotal = sortedMessageIds.length + deletedMessageIds.size
      phase = 'importing_messages'
      await persistProgress()
      let lastProgressAt = Date.now()
      let lastProgressCount = result.created + result.updated + result.deleted + result.skipped
      for (const [page, messageIds] of messagesByPage) {
        const syncItems = itemsForPage(page)
        let nextMessageIndex = 0
        while (nextMessageIndex < messageIds.length && !(await checkCancelRequested())) {
          const batch = messageIds.slice(nextMessageIndex, nextMessageIndex + Math.max(1, gmailConcurrency))
          nextMessageIndex += batch.length
          const imports = batch.map(async (messageId) => {
            try {
              const syncResult = await this.syncGoogleMessageById({
                immediateArrivals,
                tenantId,
                userId,
                account,
                gmail,
                messageId,
                heartbeat: options.syncContext?.trigger === 'heartbeat',
                labelContainerMap,
                downloadAttachments,
                maxAttachmentBytes,
                threadRefresh,
                onThrottle: noteThrottle,
                refreshAuth: async () => {
                  await refreshGoogleAccessToken()
                },
              })

              if (syncResult.type === 'created') result.created += 1
              if (syncResult.type === 'updated') result.updated += 1
              if (syncResult.type === 'skipped' || syncResult.type === 'unchanged') result.skipped += 1
              attachmentMetadataCount += syncResult.attachments.metadataCount
              attachmentIngestQueued += syncResult.attachments.ingestQueued
              attachmentFilesSkipped += syncResult.attachments.skippedFiles
              attachmentFilesFailed += syncResult.attachments.failedFiles
              if (threadRefresh === 'defer' && syncResult.threadId) {
                touchedThreadIds.add(syncResult.threadId)
              }

              if (
                syncResult.historyId &&
                (!highestHistoryId || Number(syncResult.historyId) > Number(highestHistoryId))
              ) {
                highestHistoryId = syncResult.historyId
              }

              if (syncResult.type !== 'unchanged') syncItems.add(
                'email_message',
                messageId,
                syncResult.type === 'skipped' ? 'skip' : 'upsert',
                syncResult.type === 'skipped'
                  ? { reason: 'before_processing_cutoff_or_source_timestamp_unavailable' }
                  : undefined
              )
            } catch (error: any) {
              // A message the provider no longer has is a permanent absence, not a run failure.
              // Recording it as an error makes every subsequent run `partial` forever and hides
              // genuine partials. It is still logged per item and counted in its
              // own counter, so it stays visible rather than being silently swallowed.
              if (isGoogleMessageGoneError(error)) {
                skippedProviderDeleted += 1
                result.skipped += 1
                syncItems.add('email_message', messageId, 'skip', {
                  message: `Google mail message ${messageId} no longer exists at the provider; skipped as permanently deleted.`,
                  reason: 'provider_deleted',
                })
                return
              }

              const message = `Google mail message ${messageId} failed: ${error?.message || String(error)}`
              result.errors.push(message)
              syncItems.add('email_message', messageId, 'error', { message })
              if (isGoogleAuthError(error)) {
                throw error
              }
            }
          })
          try {
            await Promise.all(imports)
          } catch (error) {
            // In-flight imports may still add rows after a sibling rejects.
            await Promise.allSettled(imports)
            throw error
          }
          const processed =
            result.created + result.updated + result.deleted + result.skipped + result.errors.length
          if (processed - lastProgressCount >= 25 || Date.now() - lastProgressAt > 5000) {
            lastProgressCount = processed
            lastProgressAt = Date.now()
            await persistProgress()
          }
        }
        await flushPage(page, syncItems)
        if (cancelRequested) break
      }
      for (const [page, items] of syncItemPages) await flushPage(page, items)

      // Say out loud when reclassified messages were the only thing that went wrong.
      //
      // `resolveMailSyncRunStatus` returns 'success' whenever errorCount is 0, regardless of
      // progress — so a run whose failures are ENTIRELY absorbed into skipped_provider_deleted
      // reports 'success' where it previously reported 'error'. That is the intended effect, but
      // it means the status field's honesty now rests on the classifier staying narrow. If the
      // classifier were ever wrong at scale, the run would read as clean in every dashboard that
      // only looks at status. One log line per run keeps that visible without a monitoring
      // dependency; the counter is in the run's own counters for anything that wants to alert.
      if (skippedProviderDeleted > 0) {
        console.warn(
          `[ExternalSyncService] google mail sync run ${syncRunId}: ${skippedProviderDeleted} message(s) skipped as provider-deleted (permanent 404). ` +
            `Run status reflects ${result.errors.length} error(s); these skips are NOT counted as errors.`
        )
      }

      if (!cancelRequested && threadRefresh === 'defer' && touchedThreadIds.size > 0) {
        phase = 'postprocessing_threads'
        deferredThreadTotal = touchedThreadIds.size
        await persistProgress()
        for (const threadId of touchedThreadIds) {
          if (await checkCancelRequested()) break
          await emailThreadingService.refreshThreadState({ tenantId, threadId })
          deferredThreadRefreshed += 1
          if (
            deferredThreadRefreshed % 25 === 0 ||
            deferredThreadRefreshed === deferredThreadTotal
          ) {
            await persistProgress()
          }
        }
      }

      result.synced_count = result.created + result.updated + result.deleted
      result.success = result.errors.length === 0 && !cancelRequested

      if (!cancelRequested && result.errors.length === 0) {
        await integrationAccountService.updateDeltaCursor(
          account,
          'mail',
          {
            gmail_history_id: highestHistoryId || existingHistoryId || null,
          },
          'delta'
        )
      }
      phase = cancelRequested ? 'cancelled' : 'completed'

      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested,
          errorCount: result.errors.length,
          progressCount: result.created + result.updated + result.deleted + result.skipped,
        }),
        {
          fetched:
            result.created +
            result.updated +
            result.deleted +
            result.skipped +
            result.errors.length,
          discovered_total: fetched,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          skipped_existing: skippedExisting,
          skipped_provider_deleted: skippedProviderDeleted,
          errors: result.errors.length,
          expected_total: expectedTotal,
          all_history_unbounded: options.rangeMode === 'all',
          max_results_cap_applied: options.rangeMode !== 'all',
          progress_percent:
            expectedTotal > 0
              ? Math.min(
                  100,
                  Math.round(
                    ((result.created +
                      result.updated +
                      result.deleted +
                      result.skipped +
                      result.errors.length) /
                      expectedTotal) *
                      100
                  )
                )
              : 100,
          phase,
          attachment_metadata_count: attachmentMetadataCount,
          attachment_ingest_queued: attachmentIngestQueued,
          attachment_files_skipped: attachmentFilesSkipped,
          attachment_files_failed: attachmentFilesFailed,
          attachment_repair_attempted: attachmentRepairAttempted,
          attachment_repair_queued: attachmentRepairQueued,
          attachment_repair_skipped: attachmentRepairSkipped,
          attachment_repair_failed: attachmentRepairFailed,
          thread_refresh: threadRefresh,
          deferred_thread_total: deferredThreadTotal,
          deferred_thread_refreshed: deferredThreadRefreshed,
          gmail_concurrency: gmailConcurrency,
          throttled: Date.now() < throttledUntil,
          throttle_reason: Date.now() < throttledUntil ? throttleReason : null,
          retry_after_seconds: Date.now() < throttledUntil ? retryAfterSeconds : null,
          oauth_token_refreshes: oauthTokenRefreshes,
          oauth_token_refresh_failed: oauthTokenRefreshFailed,
          ...(cancelRequested ? { cancel_requested: true, stopped_by_operator: true } : {}),
          resumable: true,
        },
        cancelRequested
          ? { message: 'Stopped by operator' }
          : result.errors.length
            ? { errors: result.errors.slice(0, 10) }
            : null
      )

      return result
    } catch (error: any) {
      let message = error?.message || String(error)
      for (const [page, items] of syncItemPages) {
        try {
          await flushPage(page, items)
        } catch (syncItemError) {
          message += `. Sync item batch failed: ${redactSensitiveErrorMessage(syncItemError)}`
        }
      }
      result.success = false
      result.errors.push(message)

      phase = 'failed'
      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: result.created + result.updated + result.deleted + result.skipped,
        }),
        {
          fetched: result.created + result.updated + result.deleted + result.skipped,
          discovered_total: fetched,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          skipped_existing: skippedExisting,
          skipped_provider_deleted: skippedProviderDeleted,
          errors: result.errors.length,
          expected_total: expectedTotal,
          all_history_unbounded: options.rangeMode === 'all',
          max_results_cap_applied: options.rangeMode !== 'all',
          progress_percent:
            expectedTotal > 0
              ? Math.min(
                  99,
                  Math.round(
                    ((result.created + result.updated + result.deleted + result.skipped) /
                      expectedTotal) *
                      100
                  )
                )
              : 0,
          phase,
          attachment_metadata_count: attachmentMetadataCount,
          attachment_ingest_queued: attachmentIngestQueued,
          attachment_files_skipped: attachmentFilesSkipped,
          attachment_files_failed: attachmentFilesFailed,
          attachment_repair_attempted: attachmentRepairAttempted,
          attachment_repair_queued: attachmentRepairQueued,
          attachment_repair_skipped: attachmentRepairSkipped,
          attachment_repair_failed: attachmentRepairFailed,
          thread_refresh: threadRefresh,
          deferred_thread_total: deferredThreadTotal,
          deferred_thread_refreshed: deferredThreadRefreshed,
          gmail_concurrency: gmailConcurrency,
          throttled: Date.now() < throttledUntil,
          throttle_reason: Date.now() < throttledUntil ? throttleReason : null,
          retry_after_seconds: Date.now() < throttledUntil ? retryAfterSeconds : null,
          oauth_token_refreshes: oauthTokenRefreshes,
          oauth_token_refresh_failed: oauthTokenRefreshFailed,
          ...(cancelRequested ? { cancel_requested: true, stopped_by_operator: true } : {}),
          resumable: true,
        },
        {
          message,
        }
      )

      return result
    } finally {
      await this.dispatchMailArrivals(tenantId, userId, immediateArrivals, result.created)
    }
  }

  // ---------------------------------------------------------------------------
  // Microsoft Calendar
  // ---------------------------------------------------------------------------

  /**
   * Explicit maintenance action; never called by sync or a scheduler.
   * Preview performs provider ID translation only. Apply needs the separately authorized backup/GO
   * and an account calendar pause/drain (including governed writes) before invoking this method.
   */
  async convertMicrosoftCalendarIds(input: {
    tenantId: string; userId: string; accountId: string; apply?: boolean
  }) {
    const { tenantId, userId, accountId } = input
    const account = await this.db.selectFrom('integration_account').selectAll()
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('id', '=', accountId)
      .where('provider', '=', 'microsoft').where('status', '=', 'active').where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!account || !(account.enabled_products as any)?.calendar)
      throw new Error('Microsoft calendar conversion account is unavailable to its owner')
    if (microsoftCalendarIdType(account) === 'restImmutableEntryId')
      return { applied: false, alreadyConverted: true, events: 0, mappings: [], seriesKeys: [] }
    const rows = await this.db.selectFrom('calendar_event').selectAll()
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('source_provider', '=', 'microsoft').where('source_account_id', '=', accountId)
      .orderBy('id').execute()
    const ids = microsoftCalendarIdsToTranslate(rows)
    const client = ids.length ? msGraphClient(await integrationAccountService.getValidAccessToken(account as unknown as IntegrationAccountRecord)) : null
    const identities = await translateMicrosoftCalendarIds(ids, inputIds => client!.api('/me/translateExchangeIds').post({
      inputIds, sourceIdType: 'restId', targetIdType: 'restImmutableEntryId',
    }))
    const converted = convertMicrosoftCalendarIdentityRows(rows, identities)
    const { resolveCalendarSeriesKey } = await import('./CalendarPreparedSemanticsService')
    const seriesKeys = new Map<string, string>()
    rows.forEach((row, index) => {
      const before = resolveCalendarSeriesKey(row)?.series_key
      const after = resolveCalendarSeriesKey(converted[index]!)?.series_key
      if (before && after && before !== after) {
        if (seriesKeys.has(before) && seriesKeys.get(before) !== after)
          throw new Error('Microsoft calendar series identity conversion is ambiguous')
        seriesKeys.set(before, after)
      }
    })
    const result = { applied: false, alreadyConverted: false, events: rows.length,
      mappings: [...identities].map(([sourceId, targetId]) => ({ sourceId, targetId })),
      seriesKeys: [...seriesKeys].map(([before, after]) => ({ before, after })) }
    if (!input.apply) return result
    await this.db.transaction().execute(async trx => {
      const currentAccount = await trx.selectFrom('integration_account').selectAll()
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('id', '=', accountId)
        .where('provider', '=', 'microsoft').where('status', '=', 'active').where('deleted_at', 'is', null)
        .forUpdate().executeTakeFirst()
      if (!currentAccount || !(currentAccount.enabled_products as any)?.calendar ||
          JSON.stringify(currentAccount.delta_cursor?.calendar) !== JSON.stringify(account.delta_cursor?.calendar))
        throw new Error('Microsoft calendar account changed during conversion; no IDs or cursor were changed')
      const currentRows = await trx.selectFrom('calendar_event').selectAll()
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('source_provider', '=', 'microsoft').where('source_account_id', '=', accountId)
        .orderBy('id').forUpdate().execute()
      if (JSON.stringify(currentRows) !== JSON.stringify(rows))
        throw new Error('Microsoft calendar events changed during conversion; no IDs or cursor were changed')
      const { auditLogService } = await import('./logging/AuditLogService')
      for (const row of converted) {
        const prior = currentRows.find(existing => existing.id === row.id)!
        const updates = { source_object_id: row.source_object_id,
          series_master_source_object_id: row.series_master_source_object_id, raw: row.raw }
        await trx.updateTable('calendar_event').set(updates)
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_provider', '=', 'microsoft').where('source_account_id', '=', accountId)
          .where('id', '=', row.id).execute()
        await auditLogService.logMutation(trx, { tenantId, traceId: randomUUID(), actorType: 'system',
          actorId: '00000000-0000-0000-0000-000000000000', source: 'microsoft.calendar.immutable-id-conversion' }, {
          action: 'update', entityType: 'calendar_event', entityId: row.id,
          revisions: [{ tableName: 'calendar_event', recordPk: row.id, op: 'U',
            before: { source_object_id: prior.source_object_id, series_master_source_object_id: prior.series_master_source_object_id, raw: prior.raw }, after: updates }],
        })
      }
      // Provider-derived keys change; local event, brief and linked knowledge UUIDs do not.
      for (const [before, after] of seriesKeys) {
        await trx.updateTable('prepared_calendar_series_brief').set({ series_key: after })
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_provider', '=', 'microsoft').where('source_account_id', '=', accountId)
          .where('series_key', '=', before).execute()
        await trx.updateTable('prepared_schedule_brief').set({ series_key: after })
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_provider', '=', 'microsoft').where('source_account_id', '=', accountId)
          .where('series_key', '=', before).execute()
      }
      await trx.updateTable('integration_account').set({
        delta_cursor: { ...currentAccount.delta_cursor,
          calendar: immutableMicrosoftCalendarCursor(currentAccount.delta_cursor?.calendar || {}) },
        updated_at: new Date(),
      }).where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('id', '=', accountId).execute()
    })
    return { ...result, applied: true }
  }

  private async enqueueMicrosoftCalendarSeries(input: {
    tenantId: string; userId: string; account: IntegrationAccountRecord; containerId: string;
    calendarId: string; seriesIds: Set<string>; scanStored: boolean; syncRunId: string; windowStart: string; windowEnd: string; trigger?: SyncTrigger
  }): Promise<void> {
    const { getHeartbeatConnectorQueue } = await import('../queues')
    const { heartbeatJobOptions } = await import('../heartbeat/jobOptions')
    const stored = input.scanStored ? await this.db.selectFrom('calendar_event')
      .select('series_master_source_object_id').distinct()
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('source_provider', '=', 'microsoft').where('source_account_id', '=', input.account.id)
      .where('calendar_container_id', '=', input.containerId).where('deleted_at', 'is', null)
      .where('series_master_source_object_id', 'is not', null).execute() : []
    for (const row of stored) input.seriesIds.add(row.series_master_source_object_id!)
    for (const seriesId of input.seriesIds) {
      await getHeartbeatConnectorQueue().add('calendar.series.reconcile', {
        tenant_id: input.tenantId, user_id: input.userId, lane: 'connector.fetch',
        item_id: input.account.id, item_type: 'integration_account',
        worker_id: 'calendar-series-reconcile',
        calendar_series_reconcile: { calendarId: input.calendarId, containerId: input.containerId, seriesId, windowStart: input.windowStart, windowEnd: input.windowEnd, trigger: input.trigger, idType: microsoftCalendarIdType(input.account) },
      } as any, heartbeatJobOptions({
        // An immutable series can move between containers in one run. Reconcile both scopes.
        jobId: `calendar-series-${input.syncRunId}-${input.containerId}-${Buffer.from(seriesId).toString('base64url')}`,
        attempts: 3, backoff: { type: 'exponential', delay: 30_000 },
      }))
    }
  }

  async reconcileMicrosoftCalendarSeries(input: {
    tenantId: string; userId: string; account: IntegrationAccountRecord; accessToken: string;
    calendarId: string; containerId: string; seriesId: string; windowStart: string; windowEnd: string;
    idType?: MicrosoftCalendarIdType
  }): Promise<number> {
    const { tenantId, userId, account, calendarId, containerId, seriesId } = input
    if ((input.idType ?? 'restId') !== microsoftCalendarIdType(account))
      throw new Error('Stale Microsoft calendar series job identity format; rerun through the canonical calendar sync')
    if (account.tenant_id !== tenantId || account.user_id !== userId || account.provider !== 'microsoft')
      throw new Error('Invalid Microsoft calendar series account scope')
    const container = await this.db.selectFrom('external_container').select('id')
      .where('id', '=', containerId).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('source_account_id', '=', account.id).where('source_container_id', '=', calendarId)
      .where('source_provider', '=', 'microsoft').where('product', '=', 'calendar')
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!container) throw new Error('Microsoft series calendar is no longer available to its owner')
    return this.withMicrosoftCalendarSeriesLock({ tenantId, sourceAccountId: account.id, containerId, seriesId },
      () => this.reconcileMicrosoftCalendarSeriesUnlocked(input))
  }

  private async withMicrosoftCalendarSeriesLock<T>(input: {
    tenantId: string; sourceAccountId: string; containerId: string; seriesId: string
  }, work: () => Promise<T>): Promise<T> {
    // Same connection-affine advisory-lock pattern as IMAP imports; both delta and reconciliation use it.
    return this.db.connection().execute(async connection => {
      const key = `calendar-series:${input.tenantId}:${input.sourceAccountId}:${input.containerId}:${input.seriesId}`
      await sql`select pg_advisory_lock(hashtextextended(${key}, 0))`.execute(connection)
      try { return await work() }
      finally { await sql`select pg_advisory_unlock(hashtextextended(${key}, 0))`.execute(connection) }
    })
  }

  private async reconcileMicrosoftCalendarSeriesUnlocked(input: {
    tenantId: string; userId: string; account: IntegrationAccountRecord; accessToken: string;
    calendarId: string; containerId: string; seriesId: string; windowStart: string; windowEnd: string
  }): Promise<number> {
    const { tenantId, userId, account, calendarId, containerId, seriesId } = input
    const syncRunId = await integrationAccountService.startSyncRun(tenantId, userId, account.id, 'calendar', 'delta', {
      requestProfile: { calendar_series_reconcile: { calendarId, seriesId } },
    })
    const result: ProductSyncResult = { success: true, synced_count: 0, created: 0, updated: 0, deleted: 0, skipped: 0, errors: [] }
    const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
    try {
      const stored = await this.db.selectFrom('calendar_event').selectAll()
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
        .where('calendar_container_id', '=', containerId).where('series_master_source_object_id', '=', seriesId)
        .where('deleted_at', 'is', null).execute()
      const client = msGraphClient(input.accessToken)
      const read = (path: string) => client.api(path)
        .header('Prefer', microsoftCalendarPreferHeader(microsoftCalendarIdType(account))).get()
      const calendar = `/me/calendars/${encodeURIComponent(calendarId)}`
      const missing = async (id: string) => {
        if ((await read(calendar + '?$select=id'))?.id !== calendarId)
          throw new Error('Microsoft calendar access changed')
        try {
          const mailbox = await read(`/me/events/${encodeURIComponent(id)}`)
          return mailbox?.id === id && mailbox.isCancelled === true
        } catch (error: any) {
          if (error?.statusCode === 404) return true
          throw error
        }
      }
      const snapshot = await readMicrosoftCalendarSeries({
        calendarId, seriesId, start: input.windowStart, end: input.windowEnd, read,
      })
      if (snapshot.gone) {
        if (!await missing(seriesId)) throw new Error('Microsoft calendar master moved or remains active')
        result.deleted += await this.tombstoneMicrosoftCalendarEvent({ tenantId, userId,
          sourceAccountId: account.id, calendarContainerId: containerId, sourceObjectId: seriesId, series: true, syncItems })
      } else {
        const present = new Set(snapshot.events.map(event => event.id))
        const absent: typeof stored = []
        // Exact reads distinguish a moved exception from a cancellation, including
        // earlier overrides outside the current rolling window.
        for (const row of stored) {
          if (present.has(row.source_object_id)) continue
          const date = tryDate(row.start_time || row.start_date)
          if (asRecord(row.raw).type !== 'exception' && (!date ||
              (input.windowStart && date < new Date(input.windowStart)) || date >= new Date(input.windowEnd))) continue
          try {
            const item = await read(`${calendar}/events/${encodeURIComponent(row.source_object_id)}`)
            if (item?.id !== row.source_object_id || item.seriesMasterId !== seriesId)
              throw new Error('Microsoft occurrence changed identity')
            snapshot.events.push(item)
          } catch (error: any) {
            if (error?.statusCode !== 404) throw error
            if (await missing(row.source_object_id)) absent.push(row)
          }
        }
        const fallbackCache = new Map<string, Promise<MicrosoftSeriesMasterFallback | null>>()
        for (const event of snapshot.events) {
          const item = !event.changeKey || !Array.isArray(event.attendees) || !event.organizer ||
            typeof event.isReminderOn !== 'boolean'
            ? await read(`${calendar}/events/${encodeURIComponent(event.id)}`) : event
          if (item?.id !== event.id || item.seriesMasterId !== seriesId || !item.changeKey)
            throw new Error('Incomplete Microsoft occurrence')
          await this.applyMicrosoftCalendarEvent({ tenantId, userId, account, containerId, event:item, syncItems,
            result, seriesLockHeld: true, fallbackCache,
            readCurrentEvent: (destination, id) => read(`/me/calendars/${encodeURIComponent(destination)}/events/${encodeURIComponent(id)}`),
          })
        }
        for (const row of absent)
          result.deleted += await this.tombstoneCalendarEvent({ tenantId, userId, expectedWindowRow:row,
            sourceAccountId: account.id, calendarContainerId: containerId, sourceObjectId: row.source_object_id, series: false, syncItems })
      }
      await syncItems.flush()
      result.synced_count = result.created + result.updated + result.deleted
      await integrationAccountService.completeSyncRun(syncRunId, 'success', {
        ...result, window_start: input.windowStart || null, window_end: input.windowEnd || null, complete: true,
      })
      return result.synced_count
    } catch (error: any) {
      result.synced_count = result.created + result.updated + result.deleted
      try {
        await syncItems.flush()
      } finally {
        await integrationAccountService.completeSyncRun(syncRunId, 'error', result, { message: error?.message || String(error) })
      }
      throw error
    }
  }

  private async syncMicrosoftCalendar(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    options: {
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      syncContext?: SyncExecutionContext
    } = {}
  ): Promise<ProductSyncResult> {
    const syncRunId = await integrationAccountService.startSyncRun(
      tenantId,
      userId,
      account.id,
      'calendar',
      'delta',
      {
        runTrigger: options.syncContext?.trigger,
        requestProfile: options.syncContext?.requestProfile || null,
      }
    )

    const result: ProductSyncResult = {
      success: true,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }

    const deadlineAt = Date.now() + resolveMicrosoftCalendarSyncBudgetMs()
    let budgetExhausted = false
    let calendarsCompleted = 0

    try {
      const client = msGraphClient(accessToken)
      const calendars: any[] = []
      let calendarsLink: string | null = '/me/calendars'
      while (calendarsLink) {
        const page = await client.api(calendarsLink).header('Prefer', microsoftCalendarPreferHeader(microsoftCalendarIdType(account))).select('id,name,color,isDefaultCalendar,canEdit').top(100).get()
        if (!Array.isArray(page?.value)) throw new Error('Microsoft calendar listing is incomplete')
        calendars.push(...page.value)
        calendarsLink = page['@odata.nextLink'] || null
      }
      const cursor = ((account.delta_cursor || {}).calendar || {}) as Record<string, any>
      const nextCursor: Record<string, any> = { ...cursor }
      const now = new Date()
      const requestedRangeMode = options.rangeMode || 'months'
      const requestedMonthsBack = Math.max(1, Math.min(120, options.monthsBack || 6))
      const defaultWindowEnd = new Date(now)
      defaultWindowEnd.setMonth(defaultWindowEnd.getMonth() + CALENDAR_SYNC_FORWARD_MONTHS)

      for (const cal of calendars) {
        if (!cal.id) continue
        if (Date.now() >= deadlineAt) {
          // Leave this calendar's stored cursor untouched so the next attempt resumes it.
          budgetExhausted = true
          break
        }

        const containerId = await this.ensureExternalContainer({
          tenantId,
          userId,
          provider: 'microsoft',
          sourceAccountId: account.id,
          product: 'calendar',
          containerType: 'calendar',
          sourceContainerId: cal.id,
          name: cal.name || cal.id,
          attributes: {
            color: cal.color || null,
            isDefaultCalendar: Boolean(cal.isDefaultCalendar),
            canEdit: Boolean(cal.canEdit),
          },
        })

        const rawCalendarCursor = cursor[cal.id]
        const calendarCursor =
          typeof rawCalendarCursor === 'string'
            ? { strategy: 'events_delta', deltaLink: rawCalendarCursor }
            : asRecord(rawCalendarCursor)
        const changedSeries = new Set<string>()
        const fallbackCache = new Map<string, Promise<MicrosoftSeriesMasterFallback | null>>()
        const reconcileDay = now.toISOString().slice(0, 10)
        // Graph v1.0 supports delta on the default calendar view only. Other
        // calendars use their own paged view. All-history mode inventories heads.
        const strategy = requestedRangeMode === 'all' ? 'events_inventory' :
          cal.isDefaultCalendar === true ? 'calendar_view_delta' : 'calendar_view'
        const sameRange = calendarCursor.strategy === strategy && calendarCursor.route_version === 2 &&
          calendarCursor.range_mode === requestedRangeMode &&
          (requestedRangeMode !== 'months' || calendarCursor.months_back === requestedMonthsBack) &&
          calendarCursorMatchesCutoffPolicy(calendarCursor.cutoff_policy)
        const windowStart = (sameRange && tryDate(calendarCursor.window_start)) ||
          (requestedRangeMode === 'future' ? new Date(now.getTime() - 7 * 86400000) :
            resolveSinceForRangeMode(requestedRangeMode, requestedMonthsBack))
        const oldEnd = sameRange && tryDate(calendarCursor.window_end)
        const windowEnd = oldEnd && oldEnd.getTime() - now.getTime() > 30 * 86400000 ? oldEnd : defaultWindowEnd
        const base = `/me/calendars/${encodeURIComponent(cal.id)}`
        const view = strategy === 'calendar_view_delta' ? '/me/calendarView/delta' : base + '/calendarView'
        const initialLink = windowStart
          ? `${view}?startDateTime=${encodeURIComponent(windowStart.toISOString())}&endDateTime=${encodeURIComponent(windowEnd.toISOString())}`
          : base + '/events'
        const resume = sameRange && oldEnd === windowEnd
        const fullListing = strategy !== 'calendar_view_delta'
        const hasBaseline = resume && fullListing && calendarCursor.series_id_type === microsoftCalendarIdType(account)
        const previousSeries = hasBaseline ? asRecord(calendarCursor.series_versions) : {}
        // A pre-upgrade partial cursor lacks the observed prefix. Restart that
        // listing so the suffix alone can never become a membership baseline.
        const continuing = resume && !!calendarCursor.nextLink &&
          (!fullListing || (hasBaseline && Array.isArray(calendarCursor.pending_series)))
        let inventory = fullListing ? new MicrosoftSeriesInventory(continuing ? calendarCursor.pending_series : undefined) : null
        let nextLink: string | null = continuing ? calendarCursor.nextLink :
          (resume && !fullListing && calendarCursor.deltaLink) || initialLink
        let deltaLink: string | undefined
        let retriedFromBaseline = false
        let baseline = !resume || !calendarCursor.deltaLink
        const seenPages = new Set<string>()
        const previousErrors = result.errors.length
        const read = (path: string) => client.api(path).header('Prefer', microsoftCalendarPreferHeader(microsoftCalendarIdType(account))).get()
        const readExact = async (id: string) => {
          try {
            const item = await read(`${base}/events/${encodeURIComponent(id)}`)
            if (item?.id !== id || !item.changeKey || typeof item.isCancelled !== 'boolean')
              throw new Error('Incomplete Microsoft calendar item')
            return item
          } catch (error: any) {
            if (error?.statusCode !== 404) throw error
            // A view removal may be a move across days or calendars. Do not cascade it.
            try {
              const moved = await read(`/me/events/${encodeURIComponent(id)}`)
              if (moved?.id === id && !moved.isCancelled) return null
              if (moved?.id !== id) throw new Error('Microsoft mailbox item changed identity')
            } catch (mailboxError: any) {
              if (mailboxError?.statusCode !== 404) throw mailboxError
            }
            if ((await read(base + '?$select=id'))?.id !== cal.id) throw new Error('Microsoft calendar access changed')
            return { id, isCancelled:true }
          }
        }
        // Only one-off absences need an inventory here. Series are reconciled
        // independently by their exact masters, including earlier projections.
        const missingSingles = async () => {
          const rows = await this.db.selectFrom('calendar_event').select('source_object_id')
            .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
            .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
            .where('calendar_container_id', '=', containerId).where('series_master_source_object_id','is',null)
            .where('deleted_at','is',null)
            .$if(!!windowStart, q => q.where(sql<boolean>`coalesce(start_time,start_date::timestamptz) >= ${windowStart}
              and coalesce(start_time,start_date::timestamptz) < ${windowEnd}`)).execute()
          return new Set(rows.map(row => row.source_object_id))
        }
        let unseen = baseline ? (continuing && Array.isArray(calendarCursor.unseen)
          ? new Set<string>(calendarCursor.unseen) : await missingSingles()) : new Set<string>()

        const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
        while (nextLink) {
          if (Date.now() >= deadlineAt) {
            // `nextLink` still points at the unfetched page and is persisted below as the
            // resume link, so the next attempt continues instead of restarting.
            budgetExhausted = true
            break
          }

          if (seenPages.has(nextLink)) throw new Error('Microsoft calendar pagination repeated a page')
          seenPages.add(nextLink)
          let page: any
          try {
            page = await read(nextLink)
          } catch (error: any) {
            const code = Number(error?.statusCode || error?.response?.status)
            if (retriedFromBaseline || nextLink === initialLink || ![400,410].includes(code)) throw error
            retriedFromBaseline = true
            nextLink = initialLink
            seenPages.clear()
            if (inventory) inventory = new MicrosoftSeriesInventory()
            baseline = true
            unseen = await missingSingles()
            continue
          }
          if (!Array.isArray(page?.value)) throw new Error('Incomplete Microsoft calendar page')
          // Full listings repeat every member. Read the active, in-scope
          // projections for this page once. A changed row is always re-read
          // through the canonical path under the original series lock.
          const pageIds = inventory ? page.value.filter((e: any) => e?.id && e.type !== 'seriesMaster' &&
            !e.isCancelled && !e['@removed']).map((e: any) => e.id) : []
          const projected = new Map<string,CalendarEventExistingRow>()
          if (pageIds.length) {
            const rows = await this.db.selectFrom('calendar_event').selectAll()
              .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
              .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
              .where('calendar_container_id', '=', containerId).where('deleted_at', 'is', null)
              .where('sync_state', '=', 'active').where(sql<boolean>`source_object_id = any(${pageIds}::text[])`).execute()
            for (const row of rows) projected.set(row.source_object_id, row)
          }
          for (const candidate of page.value) {
            const id = candidate?.id
            if (typeof id !== 'string' || !id) throw new Error('Microsoft calendar item missing identity')
            unseen.delete(id)
            const event = candidate['@removed'] || !candidate.changeKey || !candidate.organizer ||
                !candidate.responseStatus || typeof candidate.isReminderOn !== 'boolean' || isMicrosoftPartialCalendarPayload(candidate)
              ? await readExact(id) : candidate
            if (!event) continue
            try {
              if (inventory) inventory.observe(event)
              else if (event.seriesMasterId) changedSeries.add(String(event.seriesMasterId))
              if (event.type === 'seriesMaster') {
                if (!inventory) changedSeries.add(event.id)
                continue
              }
              const projection = projected.get(id)
              projected.delete(id)
              await this.applyMicrosoftCalendarEvent({ tenantId, userId, account, containerId, event, syncItems, result, fallbackCache,
                projection: !event.isCancelled && !isMicrosoftPartialCalendarPayload(event) ? projection : undefined,
                readCurrentEvent: (destination, id) => client.api(`/me/calendars/${encodeURIComponent(destination)}/events/${encodeURIComponent(id)}`)
                  .header('Prefer', microsoftCalendarPreferHeader(microsoftCalendarIdType(account))).get(),
              })
            } catch (error: any) {
              const message = `Microsoft calendar event ${event?.id || 'unknown'} failed: ${error?.message || String(error)}`
              result.errors.push(message)
              syncItems.add('calendar_event', String(event?.id || 'unknown'), 'error', { message })
            }
          }

          await syncItems.flush()
          nextLink = page['@odata.nextLink'] ?? null
          deltaLink = page['@odata.deltaLink']
          if ((nextLink && deltaLink) || [nextLink,deltaLink].some(link => link != null &&
              (typeof link !== 'string' || !link || new URL(link).origin !== 'https://graph.microsoft.com')))
            throw new Error('Invalid Microsoft calendar continuation')
          if (result.errors.length !== previousErrors) break
        }
        if (result.errors.length !== previousErrors) continue
        if (!budgetExhausted) {
          if (strategy === 'calendar_view_delta' && !deltaLink) throw new Error('Microsoft calendar delta is incomplete')
          for (const id of unseen) {
            const event = await readExact(id)
            if (!event) continue
            if (event.type === 'seriesMaster') {
              if (inventory) inventory.observe(event)
              else changedSeries.add(id)
            } else await this.applyMicrosoftCalendarEvent({tenantId,userId,account,containerId,event,syncItems,result,fallbackCache})
          }
          await syncItems.flush()
        }
        const completed = !budgetExhausted && inventory ? inventory.complete(previousSeries) : null
        if (completed) for (const id of completed.changed) changedSeries.add(id)
        // The daily stored-series sweep also covers series entirely outside this
        // window. Only mark it done when that calendar has actually been traversed.
        if (!budgetExhausted || !inventory) await this.enqueueMicrosoftCalendarSeries({ tenantId, userId, account, containerId,
          calendarId: cal.id, seriesIds: changedSeries,
          scanStored: !budgetExhausted && (calendarCursor.series_reconcile_enqueued_day !== reconcileDay ||
            (fullListing && !hasBaseline)), syncRunId,
          windowStart: windowStart?.toISOString() || '', windowEnd: windowEnd.toISOString(), trigger: options.syncContext?.trigger })
        nextCursor[cal.id] = {
          series_reconcile_enqueued_day: budgetExhausted ? (fullListing && !hasBaseline ? null : calendarCursor.series_reconcile_enqueued_day) : reconcileDay,
          strategy, route_version: 2,
          ...(inventory ? { series_id_type: microsoftCalendarIdType(account), series_versions: completed?.versions ?? previousSeries,
            ...(budgetExhausted ? {pending_series: inventory.pending()} : {}) } : {}),
          deltaLink: deltaLink || (budgetExhausted && !baseline ? calendarCursor.deltaLink : null),
          nextLink: budgetExhausted ? nextLink : null,
          ...(budgetExhausted && baseline ? { unseen: [...unseen] } : {}),
          cutoff_policy: CALENDAR_PROCESSING_CUTOFF_POLICY,
          window_start: windowStart?.toISOString() || null, window_end: windowEnd.toISOString(),
          range_mode: requestedRangeMode, months_back: requestedRangeMode === 'months' ? requestedMonthsBack : null,
        }

        if (budgetExhausted) break
        calendarsCompleted += 1
      }

      result.synced_count = result.created + result.updated + result.deleted
      // A budget stop is normal, resumable progress, not a provider failure: reporting it as a
      // failure would push the account into heartbeat retry/backoff and raise an integration issue.
      result.success = result.errors.length === 0

      await integrationAccountService.updateDeltaCursor(account, 'calendar', nextCursor, 'delta')
      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: result.created + result.updated + result.deleted + result.skipped,
          // A budget stop truncates the attempt by design, so it stays a resumable `partial`
          // even when this attempt moved nothing — see `resolveMailSyncRunStatus`.
          resumableStop: budgetExhausted,
        }),
        {
          fetched: result.synced_count + result.skipped,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
          calendars_total: calendars.length,
          calendars_completed: calendarsCompleted,
          phase: budgetExhausted ? 'budget_exhausted' : 'completed',
          resumable: true,
        },
        result.errors.length ? { errors: result.errors.slice(0, 10) } : null
      )

      return result
    } catch (error: any) {
      const message = error?.message || String(error)
      result.success = false
      result.errors.push(message)

      await integrationAccountService.completeSyncRun(
        syncRunId,
        // Deliberately not routed through `resolveMailSyncRunStatus`: unlike the budget stop
        // above, an aborted attempt is a failed run, and `error` is the status that raises the
        // integration issue the account owner needs to see. Making it progress-based `partial`
        // would silence that notification — a product decision, not part of this migration.
        'error',
        {
          fetched: 0,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
          phase: 'failed',
          resumable: true,
        },
        {
          message,
        }
      )

      return result
    }
  }

  // ---------------------------------------------------------------------------
  // Microsoft Contacts
  // ---------------------------------------------------------------------------

  private async applyMicrosoftCalendarEvent(input: {
    tenantId: string; userId: string; account: IntegrationAccountRecord;
    containerId: string; event: any; syncItems: SyncItemBatch; result: ProductSyncResult; seriesLockHeld?: boolean; providerMoveRestored?: boolean; fallbackCache?: Map<string, Promise<MicrosoftSeriesMasterFallback | null>>;
    projection?: CalendarEventExistingRow
    readCurrentEvent?: (calendarId: string, eventId: string) => Promise<any>
  }): Promise<void> {
    const { tenantId, userId, account, containerId, event, syncItems, result } = input
    const removed = Boolean(event['@removed'])
    const deleted = removed || Boolean(event.isCancelled)
    const sourceObjectId = String(event.id || '')
    if (!sourceObjectId) return
    // A partial cancellation can omit type. Stored member references still identify its master.
    const knownMaster = deleted && event.type !== 'seriesMaster' && !event.seriesMasterId
      ? await this.db.selectFrom('calendar_event').select('id')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
        .where('calendar_container_id', '=', containerId)
        .where('series_master_source_object_id', '=', sourceObjectId).executeTakeFirst()
      : null
    const masterDeletion = event.type === 'seriesMaster' || Boolean(knownMaster)
    const seriesId = normalizeCalendarText(event.seriesMasterId) ||
      (masterDeletion ? sourceObjectId : null)
    if (seriesId && !input.projection && !input.seriesLockHeld) return this.withMicrosoftCalendarSeriesLock({
      tenantId, sourceAccountId: account.id, containerId, seriesId,
    }, () => this.applyMicrosoftCalendarEvent({ ...input, seriesLockHeld: true }))
    if (!input.projection && event.seriesMasterId && !event['@removed'] && !event.isCancelled) {
      const removedMaster = await this.db.selectFrom('calendar_event').select('id')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
        .where('calendar_container_id', '=', containerId).where('source_object_id', '=', String(event.seriesMasterId))
        .where('deleted_at', 'is not', null).executeTakeFirst()
      if (removedMaster) { result.skipped += 1; return }
    }
    if (deleted) {
      result.deleted += await this.tombstoneMicrosoftCalendarEvent({
        tenantId, userId, sourceAccountId: account.id, calendarContainerId: containerId,
        sourceObjectId, series: masterDeletion, syncItems, providerEvent: event,
      })
      return
    }
    const sourceCreatedAt = tryDate(event.createdDateTime)
    if (
      !deleted &&
      !isCalendarEventAfterProcessingCutoff({
        createdAt: sourceCreatedAt,
        lastModifiedAt: event.lastModifiedDateTime || null,
        occursAt: event.end?.dateTime || event.start?.dateTime || null,
        openRecurrence: isMicrosoftRecurrenceOpenAfterCutoff(event.recurrence),
      })
    ) {
      result.skipped += 1
      syncItems.add(
        'calendar_event',
        sourceObjectId,
        'skip',
        { reason: 'before_processing_cutoff_or_source_timestamp_unavailable' }
      )
      return
    }

    const partialPayload = !deleted && isMicrosoftPartialCalendarPayload(event)
    const seriesMasterSourceObjectId = normalizeCalendarText(event.seriesMasterId)
    let masterFallback: MicrosoftSeriesMasterFallback | null = null
    if (partialPayload && seriesMasterSourceObjectId) {
      let load = input.fallbackCache?.get(seriesMasterSourceObjectId)
      if (!load) {
        load = this.loadMicrosoftSeriesMasterFallback({ tenantId, userId, sourceAccountId: account.id, seriesMasterSourceObjectId })
        input.fallbackCache?.set(seriesMasterSourceObjectId, load)
      }
      masterFallback = await load
    }
    // Graph calendarView delta returns occurrences as {id,type,start,end,seriesMasterId}
    // only. Without `isAllDay` an all-day occurrence (UTC midnight to midnight) was stored
    // as a timed event and rendered across two local days east or west of UTC.
    const isAllDay = resolveMicrosoftIsAllDay(event.isAllDay, masterFallback)
    const normalizedStartDateTime = normalizeMicrosoftDateTimeInput(
      event.start?.dateTime || null,
      event.start?.timeZone || null
    )
    const normalizedEndDateTime = normalizeMicrosoftDateTimeInput(
      event.end?.dateTime || null,
      event.end?.timeZone || null
    )
    const normalizedOriginalStart = normalizeMicrosoftDateTimeInput(
      event.originalStart || null,
      event.start?.timeZone || event.end?.timeZone || null
    )
    const allDayStartDate = isAllDay
      ? deriveMicrosoftAllDayDate(
          event.start?.dateTime || null,
          event.start?.timeZone || null
        )
      : null
    const allDayExclusiveEndDate = isAllDay
      ? deriveMicrosoftAllDayDate(
          event.end?.dateTime || null,
          event.end?.timeZone || null
        )
      : null
    const allDayInclusiveEndDate = deriveInclusiveAllDayEndDate(
      allDayStartDate,
      allDayExclusiveEndDate
    )

    const existing = input.projection ?? (await this.db
      .selectFrom('calendar_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('source_provider', '=', 'microsoft')
      .where('source_account_id', '=', account.id)
      .where('source_object_id', '=', sourceObjectId)
      .executeTakeFirst()) as CalendarEventExistingRow | undefined

    if (existing) {
      const moved = await this.restoreMovedMicrosoftCalendarEvent({ tenantId, userId, account, containerId,
        sourceObjectId, existing, readCurrentEvent: input.readCurrentEvent,
        heldSeriesId: input.seriesLockHeld ? normalizeCalendarText(event.seriesMasterId) : null })
      if (moved) return this.applyMicrosoftCalendarEvent({ ...input, event: moved, providerMoveRestored: true,
        seriesLockHeld: Boolean(input.seriesLockHeld && normalizeCalendarText(event.seriesMasterId) === normalizeCalendarText(moved.seriesMasterId)) })
    }

    const title = firstMeaningfulCalendarTitle(event.subject, masterFallback?.title)
    const description = firstCalendarText(
      event.body?.content,
      event.bodyPreview,
      partialPayload ? masterFallback?.description : null
    )
    const location = firstCalendarText(
      event.location?.displayName,
      partialPayload ? masterFallback?.location : null
    )
    const status = deleted
      ? 'cancelled'
      : hasOwn(asRecord(event), 'showAs')
        ? String(event.showAs || '').toLowerCase() === 'tentative'
          ? 'tentative'
          : 'confirmed'
        : masterFallback?.status || 'confirmed'
    const visibility = (() => {
      if (!hasOwn(asRecord(event), 'sensitivity') && masterFallback?.visibility) {
        return masterFallback.visibility
      }
      const sensitivity = String(event.sensitivity || '').toLowerCase()
      if (sensitivity === 'private') return 'private'
      if (sensitivity === 'confidential') return 'confidential'
      if (sensitivity === 'public') return 'public'
      return 'default'
    })()

    const values: CalendarEventProjection = {
      tenantId,
      userId,
      provider: 'microsoft',
      sourceAccountId: account.id,
      sourceObjectId,
      calendarContainerId: containerId,
      icalUid:
        event.iCalUId || (partialPayload ? masterFallback?.ical_uid : null) || null,
      title,
      description,
      location,
      startDateTime: isAllDay ? null : normalizedStartDateTime,
      endDateTime: isAllDay ? null : normalizedEndDateTime,
      startDate: isAllDay ? allDayStartDate : event.start?.date || null,
      endDate: isAllDay ? allDayInclusiveEndDate : event.end?.date || null,
      status,
      visibility,
      recurrenceRule: null,
      recurrenceRaw:
        event.recurrence || (partialPayload ? masterFallback?.recurrence_raw : null),
      seriesMasterSourceObjectId,
      recurrenceId: event.originalStart || null,
      originalStartTime: normalizedOriginalStart,
      conference:
        event.onlineMeeting || (partialPayload ? masterFallback?.conference : null),
      sourceEtag:
        firstCalendarText(
          event.changeKey,
          event['@odata.etag'],
          partialPayload ? masterFallback?.source_etag : null
        ) || null,
      sourceLastModifiedAt:
        event.lastModifiedDateTime ||
        (partialPayload && masterFallback?.source_last_modified_at
          ? masterFallback.source_last_modified_at.toISOString()
          : null),
      deleted,
      raw: event,
      preserveExistingWhenMissing: partialPayload,
    }
    if (input.projection) {
      if (this.calendarProjection(values, input.projection).unchanged) {
        result.skipped += 1
        return
      }
      return this.applyMicrosoftCalendarEvent({ ...input, projection: undefined })
    }
    const upsertResult = await this.upsertCalendarEvent(values)

    // The explicit restore already changed the row even if its provider ETag/content did not.
    if (upsertResult.type === 'unchanged' && !input.providerMoveRestored) {
      result.skipped += 1
      return
    }

    if (deleted) {
      result.deleted += 1
    } else if (existing) {
      result.updated += 1
    } else {
      result.created += 1
    }

    if (!deleted) {
      const attendeePayload = Array.isArray(event.attendees)
        ? event.attendees.map((a: any) => ({
            name: a.emailAddress?.name || null,
            email: a.emailAddress?.address || null,
            role: a.type || null,
            responseStatus: a.status?.response || null,
            isOrganizer: false,
            isSelf: Boolean(a.status?.response === 'organizer'),
          }))
        : partialPayload && masterFallback?.attendees.length
          ? masterFallback.attendees
          : null
      if (attendeePayload) {
        await this.replaceCalendarAttendees(
          tenantId,
          upsertResult.eventId,
          attendeePayload
        )
      }
      await preparedObjectRegistrationService.registerCalendarEventById(
        tenantId,
        upsertResult.eventId
      )
    }

    syncItems.add('calendar_event', sourceObjectId, deleted ? 'delete' : 'upsert')
  }

  private async restoreMovedMicrosoftCalendarEvent(input: {
    tenantId: string; userId: string; account: IntegrationAccountRecord; containerId: string;
    sourceObjectId: string; existing: CalendarEventExistingRow; heldSeriesId?: string | null;
    readCurrentEvent?: (calendarId: string, eventId: string) => Promise<any>
  }): Promise<any | null> {
    const { tenantId, userId, account, containerId, sourceObjectId, existing } = input
    const providerDeleted = (row: Pick<CalendarEventExistingRow, 'deleted_at' | 'sync_state' | 'raw'>) => {
      const marker = asRecord(asRecord(row.raw).sara_provider_deletion)
      return row.sync_state === 'tombstoned' && Boolean(row.deleted_at) &&
        typeof marker.deleted_at === 'string' && Date.parse(marker.deleted_at) === tryDate(row.deleted_at)?.getTime()
    }
    if (microsoftCalendarIdType(account) !== 'restImmutableEntryId' ||
        !providerDeleted(existing) || existing.calendar_container_id === containerId) return null
    const destination = await this.db.selectFrom('external_container').select('source_container_id')
      .where('id', '=', containerId).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('source_account_id', '=', account.id).where('source_provider', '=', 'microsoft')
      .where('product', '=', 'calendar').where('deleted_at', 'is', null).executeTakeFirst()
    if (!destination || !input.readCurrentEvent) throw new Error('Moved calendar event has no scoped destination read proof')
    const current = await input.readCurrentEvent(destination.source_container_id, sourceObjectId)
    if (current?.id !== sourceObjectId || current.isCancelled !== false || current['@removed'])
      throw new Error('Moved calendar event is not proven active in its destination')
    const restore = async () => {
      if (current.seriesMasterId) {
        const removedMaster = await this.db.selectFrom('calendar_event').select('id')
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
          .where('calendar_container_id', '=', containerId).where('source_object_id', '=', String(current.seriesMasterId))
          .where('deleted_at', 'is not', null).executeTakeFirst()
        if (removedMaster) throw new Error('Moved calendar event belongs to a tombstoned series master')
      }
      await this.db.transaction().execute(async trx => {
        const row = await trx.selectFrom('calendar_event').selectAll()
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
          .where('id', '=', existing.id).where('source_object_id', '=', sourceObjectId)
          .where('deleted_at', '=', existing.deleted_at)
          .where('calendar_container_id', existing.calendar_container_id ? '=' : 'is', existing.calendar_container_id)
          .forUpdate().executeTakeFirst()
        if (!row || !providerDeleted(row)) throw new Error('Moved calendar event changed before restoration')
        const { sara_provider_deletion: _providerDeletion, '@removed': _removed, ...raw } = asRecord(row.raw)
        const updates = { deleted_at: null, sync_state: 'active' as const, calendar_container_id: containerId,
          status: String(current.showAs).toLowerCase() === 'tentative' ? 'tentative' as const : 'confirmed' as const,
          is_cancelled_instance: false, raw, updated_at: new Date(), last_synced_at: new Date() }
        await trx.updateTable('calendar_event').set(updates)
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_provider', '=', 'microsoft').where('source_account_id', '=', account.id)
          .where('id', '=', existing.id).where('deleted_at', '=', existing.deleted_at)
          .where('calendar_container_id', existing.calendar_container_id ? '=' : 'is', existing.calendar_container_id).execute()
        const { auditLogService } = await import('./logging/AuditLogService')
        await auditLogService.logMutation(trx, { tenantId, traceId: randomUUID(), actorType: 'system',
          actorId: '00000000-0000-0000-0000-000000000000', source: 'microsoft.calendar.provider-move-restoration' }, {
          action: 'restore', entityType: 'calendar_event', entityId: row.id,
          revisions: [{ tableName: 'calendar_event', recordPk: row.id, op: 'U',
            before: Object.fromEntries(Object.keys(updates).map(key => [key, (row as any)[key]])), after: updates }],
        })
      })
      return current
    }
    if (current.seriesMasterId && input.heldSeriesId !== String(current.seriesMasterId))
      return this.withMicrosoftCalendarSeriesLock({ tenantId, sourceAccountId: account.id, containerId,
        seriesId: String(current.seriesMasterId) }, restore)
    return restore()
  }

  private tombstoneMicrosoftCalendarEvent(input: {
    tenantId: string; userId: string; sourceAccountId: string;
    calendarContainerId: string; sourceObjectId: string; series: boolean; syncItems: SyncItemBatch; providerEvent?: Record<string, any>
  }): Promise<number> {
    return this.tombstoneCalendarEvent(input)
  }

  private async tombstoneCalendarEvent(input: {
    tenantId: string; userId: string; sourceAccountId: string;
    calendarContainerId: string; sourceObjectId: string; series: boolean; syncItems: SyncItemBatch; providerEvent?: Record<string, any>;
    provider?: 'microsoft' | 'google' | 'caldav'; representationOnly?: boolean; expectedWindowRow?: { id: string; series_master_source_object_id: string | null; start_time: any; end_time: any; start_date: any; end_date: any; updated_at?: any }
  }): Promise<number> {
    const provider = input.provider || 'microsoft'
    const deletedIds: string[] = []
    const tombstones: Array<{ sourceId: string; details: Record<string, any> }> = []
    const count = await this.db.transaction().execute(async trx => {
      let query = trx.selectFrom('calendar_event').selectAll()
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
        .where('source_provider', '=', provider)
        .where('source_account_id', '=', input.sourceAccountId)
        .where('calendar_container_id', '=', input.calendarContainerId)
        .where(eb => input.series ? eb.or([
          eb('source_object_id', '=', input.sourceObjectId),
          eb('series_master_source_object_id', '=', input.sourceObjectId),
        ]) : eb('source_object_id', '=', input.sourceObjectId))

      if (input.expectedWindowRow) {
        query = query.where('id', '=', input.expectedWindowRow.id)
          .where('series_master_source_object_id', input.expectedWindowRow.series_master_source_object_id ? '=' : 'is', input.expectedWindowRow.series_master_source_object_id)
        for (const field of ['start_time', 'end_time', 'start_date', 'end_date'] as const) {
          const value = input.expectedWindowRow[field]
          query = query.where(field, value == null ? 'is' : '=', value ?? null)
        }
        if (input.expectedWindowRow.updated_at != null)
          query = query.where('updated_at', '=', input.expectedWindowRow.updated_at)
      }
      const rows = await query.forUpdate().execute()
      const deletedAt = new Date()
      let changed = 0
      const { CalendarPreparedSemanticsService } = await import('./CalendarPreparedSemanticsService')
      const preparedCalendar = new CalendarPreparedSemanticsService(trx)
      for (const row of rows) {
        // The same canonical cleanup also repairs briefs left behind by earlier tombstones.
        await preparedCalendar.removePreparedBriefForEvent(input.tenantId, input.userId, row.id)
        deletedIds.push(row.id)
        // A projected head was hidden before provider deletion. Retain that first date but
        // attach the real cancellation proof so late instances cannot escape the cascade.
        const projectedHeadDeletion = provider === 'google' && !input.representationOnly && input.series &&
          row.source_object_id === input.sourceObjectId && asRecord(row.raw).sara_series_projection &&
          !asRecord(row.raw).sara_provider_deletion
        if (row.deleted_at && !projectedHeadDeletion) continue
        changed += 1
        const series = input.series && row.series_master_source_object_id === input.sourceObjectId
        const reason = series ? 'provider_series_deleted' : 'provider_deleted'
        const deletion = { reason: input.representationOnly ? 'series_head_projected' : reason, deleted_at: (tryDate(row.deleted_at) || deletedAt).toISOString(),
          ...(projectedHeadDeletion ? { provider_received_at: deletedAt.toISOString() } : {}), restore_until: new Date(deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString() }
        const updates = {
          deleted_at: row.deleted_at || deletedAt, sync_state: 'tombstoned' as const,
          status: input.representationOnly ? row.status : 'cancelled' as const,
          is_cancelled_instance: input.representationOnly ? row.is_cancelled_instance : Boolean(row.series_master_source_object_id),
          updated_at: deletedAt, last_synced_at: deletedAt,
          raw: { ...asRecord(row.raw),
            ...(row.source_object_id === input.sourceObjectId ? input.providerEvent : {}),
            ...(input.representationOnly ? { sara_series_projection: deletion } : { sara_provider_deletion: deletion }) },
        }
        await trx.updateTable('calendar_event').set(updates)
          .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
          .where('source_account_id', '=', input.sourceAccountId).where('id', '=', row.id).execute()
        const { auditLogService } = await import('./logging/AuditLogService')
        await auditLogService.logMutation(trx, {
          tenantId: input.tenantId, traceId: randomUUID(), actorType: 'system',
          actorId: '00000000-0000-0000-0000-000000000000', source: `${provider}.calendar.${input.representationOnly ? 'series-projection' : 'provider-deletion'}`,
        }, {
          action: 'soft_delete', entityType: 'calendar_event', entityId: row.id,
          revisions: [{ tableName: 'calendar_event', recordPk: row.id, op: 'U',
            before: Object.fromEntries(Object.keys(updates).map(key => [key, (row as any)[key]])),
            after: updates }],
        })
        tombstones.push({ sourceId: row.source_object_id!, details: {
          reason: deletion.reason, deleted_at: deletedAt.toISOString(), series_master_source_object_id: input.series ? input.sourceObjectId : row.series_master_source_object_id,
        } })
      }
      if (input.series && !input.representationOnly) {
        // Retain provider deletion identity even when no earlier master row was received.
        // This hidden, contentless tombstone prevents a late occurrence payload from reviving the series.
        await trx.insertInto('calendar_event').values({
          tenant_id: input.tenantId, user_id: input.userId, source_provider: provider,
          source_account_id: input.sourceAccountId, source_object_id: input.sourceObjectId,
          calendar_container_id: input.calendarContainerId, title: '', status: 'cancelled',
          deleted_at: deletedAt, sync_state: 'tombstoned',
          raw: { ...input.providerEvent, id: input.sourceObjectId,
            sara_provider_deletion: { reason: 'provider_series_deleted',
              deleted_at: deletedAt.toISOString(),
              restore_until: new Date(deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
              proof: input.providerEvent ? 'provider_event' : 'series_reconciliation' } },
        }).onConflict(oc => oc.columns(['tenant_id', 'user_id', 'source_provider', 'source_account_id', 'source_object_id']).doNothing()).execute()
      }
      return changed
    })
    for (const item of tombstones) input.syncItems.add('calendar_event', item.sourceId, 'delete', item.details)
    if (deletedIds.length) {
      const { getKnowledgeJobService } = await import('./KnowledgeJobService')
      for (const id of deletedIds) await getKnowledgeJobService().invalidatePrimaryEntity(input.tenantId, 'calendar_event', id)
    }
    return count
  }

  private async syncMicrosoftContacts(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    options: { limit?: number; syncContext?: SyncExecutionContext } = {}
  ): Promise<ProductSyncResult> {
    if (
      shouldSkipLimitedContactsHeartbeat({
        trigger: options.syncContext?.trigger,
        cursor: ((account.delta_cursor || {}).contacts || {}) as Record<string, any>,
        tokenKey: 'deltaLink',
        limit: options.limit,
      })
    ) {
      return emptyContactsResult()
    }

    const syncRunId = await integrationAccountService.startSyncRun(
      tenantId,
      userId,
      account.id,
      'contacts',
      'delta',
      {
        runTrigger: options.syncContext?.trigger,
        requestProfile: options.syncContext?.requestProfile || null,
      }
    )

    const result: ProductSyncResult = {
      success: true,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }

    try {
      const client = msGraphClient(accessToken)
      const cursor = ((account.delta_cursor || {}).contacts || {}) as Record<string, any>
      let nextLink =
        cursor.deltaLink ||
        '/me/contacts/delta?$select=id,displayName,givenName,surname,emailAddresses,businessPhones,mobilePhone,companyName,jobTitle,homeAddress,businessAddress,lastModifiedDateTime'
      let deltaLink: string | undefined
      let truncatedByLimit = false

      const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
      while (nextLink) {
        const page = await client.api(nextLink).get()

        for (const contact of page.value || []) {
          if (options.limit && result.created + result.updated + result.deleted >= options.limit) {
            truncatedByLimit = true
            break
          }
          const sourceObjectId = String(contact.id || '')
          if (!sourceObjectId) continue

          try {
            const removed = Boolean(contact['@removed'])

            const emails = (contact.emailAddresses || []).map((e: any, idx: number) => ({
              value: e.address || null,
              label: e.name || null,
              is_primary: idx === 0,
            }))

            const phones = [
              ...(Array.isArray(contact.businessPhones) ? contact.businessPhones : []),
              ...(contact.mobilePhone ? [contact.mobilePhone] : []),
            ].map((phone: any, idx: number) => ({
              value: phone || null,
              label: idx === 0 ? 'business' : 'mobile',
              is_primary: idx === 0,
            }))

            const addresses = [
              contact.businessAddress ? { ...contact.businessAddress, label: 'business' } : null,
              contact.homeAddress ? { ...contact.homeAddress, label: 'home' } : null,
            ]
              .filter(Boolean)
              .map((a: any) => ({
                label: a.label,
                street: a.street || null,
                city: a.city || null,
                region: a.state || null,
                postal_code: a.postalCode || null,
                country: a.countryOrRegion || null,
              }))

            const change = await this.upsertExternalContact({
              tenantId,
              userId,
              provider: 'microsoft',
              sourceAccountId: account.id,
              sourceObjectId,
              displayName: contact.displayName || null,
              givenName: contact.givenName || null,
              familyName: contact.surname || null,
              orgName: contact.companyName || null,
              jobTitle: contact.jobTitle || null,
              emails,
              phones,
              addresses,
              sourceEtag: contact.changeKey || null,
              sourceLastModifiedAt: contact.lastModifiedDateTime || null,
              deleted: removed,
              raw: contact,
            })

            if (removed) {
              result.deleted += 1
            } else if (change.type === 'created') {
              result.created += 1
            } else {
              result.updated += 1
            }

            if (!removed) {
              await this.syncContactPoints(tenantId, change.contactId, emails, phones)
            }

            syncItems.add('external_contact', sourceObjectId, removed ? 'delete' : 'upsert')
          } catch (error: any) {
            const message = `Microsoft contact ${sourceObjectId} failed: ${error?.message || String(error)}`
            result.errors.push(message)
            syncItems.add('external_contact', sourceObjectId, 'error', { message })
          }
        }

        await syncItems.flush()

        // The limit used to set `nextLink = null` inside the loop, which the line below then
        // overwrote — paging continued to the end and the final deltaLink hid every contact past
        // the limit. A truncated run stops here and never advances the cursor.
        if (truncatedByLimit) break
        nextLink = page['@odata.nextLink'] || null
        if (page['@odata.deltaLink']) {
          deltaLink = page['@odata.deltaLink']
        }
        if (
          options.limit &&
          result.created + result.updated + result.deleted >= options.limit &&
          nextLink
        ) {
          truncatedByLimit = true
          break
        }
      }

      result.synced_count = result.created + result.updated + result.deleted
      result.success = result.errors.length === 0

      await integrationAccountService.updateDeltaCursor(
        account,
        'contacts',
        buildContactsCursorAfterRun({
          tokenKey: 'deltaLink',
          truncatedByLimit,
          limit: options.limit,
          currentToken: typeof cursor.deltaLink === 'string' ? cursor.deltaLink : null,
          nextToken: deltaLink,
        }),
        'delta'
      )

      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: result.created + result.updated + result.deleted + result.skipped,
        }),
        {
          fetched: result.synced_count + result.skipped,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
        },
        result.errors.length ? { errors: result.errors.slice(0, 10) } : null
      )

      return result
    } catch (error: any) {
      const message = error?.message || String(error)
      result.success = false
      result.errors.push(message)

      await integrationAccountService.completeSyncRun(
        syncRunId,
        // Deliberately not routed through `resolveMailSyncRunStatus`: an aborted attempt is a
        // failed run for this lane, and `error` is the status that raises the integration issue
        // the account owner needs to see. Making it progress-based `partial` would silence that
        // notification — a product decision, not part of the status-helper migration.
        'error',
        {
          fetched: 0,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
        },
        {
          message,
        }
      )

      return result
    }
  }

  // ---------------------------------------------------------------------------
  // Microsoft Mail
  // ---------------------------------------------------------------------------

  private async syncMicrosoftMail(
    tenantId: string,
    userId: string,
    account: IntegrationAccountRecord,
    accessToken: string,
    options: {
      maxResults?: number
      window?: MailSyncWindow
      rangeMode?: 'months' | 'all' | 'future'
      monthsBack?: number
      exactMessage?: { messageId: string; sourceObjectId: string }
      downloadAttachments?: boolean
      maxAttachmentBytes?: number
      syncContext?: SyncExecutionContext
    }
  ): Promise<ProductSyncResult> {
    const syncRunId = await integrationAccountService.startSyncRun(
      tenantId,
      userId,
      account.id,
      'mail',
      'delta',
      {
        runTrigger: options.syncContext?.trigger,
        requestProfile: options.syncContext?.requestProfile || null,
      }
    )

    const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
    const immediateArrivals: string[] = []
    const result: ProductSyncResult = {
      success: true,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    }
    const startedAtMs = Date.now()
    const deadlineAt = startedAtMs + resolveMicrosoftMailSyncBudgetMs()
    let processed = 0
    let expectedTotal = 0
    let folderInventoryMetrics: MicrosoftFolderInventoryMetrics | undefined
    let phase = 'starting'
    // Each entry is one unresolved comparison, scoped by this account's existing mail cursor.
    const pendingDeletedIdentities = new Map<
      string,
      { message_id: string; source_object_id: string; internet_message_id: string | null }
    >()
    const pendingImportRetries = new Map<string, {
      source_object_id: string
      attempts: number
      last_error: string
      next_attempt_at: string
    }>()
    const collectExhaustedImportRetries = () => {
      for (const entry of pendingImportRetries.values()) {
        if (entry.attempts < 3) continue
        syncItems.add('email_message',
          entry.source_object_id, 'error', { code: 'mail_import_retry_exhausted', ...entry })
      }
    }
    /**
     * What "the run moved something" means for Microsoft mail: real row movement only
     * (created/updated/deleted/skipped). `processed` is deliberately NOT counted: it increments
     * before each message's try/catch, so it counts messages whose import *failed*, and feeding
     * it in as progress meant a completed walk where every single message failed reported
     * `partial` — the zero-progress→`error` honesty rule could only fire when an attempt saw no
     * messages at all. Walked-past ground is still honored where it belongs:
     * a truncated walk reaches `resolveMailSyncRunStatus` as a `resumableStop`, which is checked
     * before the error rule. Single-sourced across both finalizers of this lane.
     */
    const progressCount = () => result.created + result.updated + result.deleted + result.skipped
    /**
     * Set once the walk state exists, so the error path can persist the same resumable tail the
     * budget path persists. It reads the live `let` bindings of the walk at call time.
     */
    let captureInterruptedCursor: (() => Record<string, any>) | null = null
    const persistProgress = async () => {
      const elapsedMinutes = Math.max(0.01, (Date.now() - startedAtMs) / 60000)
      try {
        await integrationAccountService.updateSyncRunProgress(syncRunId, {
          provider: 'microsoft',
          account_id: account.id,
          account_label: account.account_label,
          account_email: account.account_email,
          phase,
          fetched: processed,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
          pending_deletion_identity_count: pendingDeletedIdentities.size,
          pending_import_retries: pendingImportRetries.size,
          expected_total: expectedTotal,
          ...(folderInventoryMetrics ? { folder_inventory: folderInventoryMetrics } : {}),
          // `expectedTotal` is never assigned in this function, so every branch
          // below fell through to a fabricated number: 0 mid-walk, and a hardcoded 99/100 at
          // completion. Microsoft Graph does not hand back a total for a delta/list walk, so there
          // is no honest denominator to compute — and a percentage with no denominator is the same
          // class of lie as 's lane that failed every item and still looked alive.
          //
          // The key is therefore OMITTED rather than set to 0 or null. Absence is the only encoding
          // consumers already read as "unknown": `DashboardMetricsPage` refuses to draw a bar
          // without a real expected total, and `MailboxSuggestionWizard` gates on
          // Number.isFinite — where `Number(null)` is 0 and finite, so a null would have drawn a
          // 0% bar, while `Number(undefined)` is NaN and correctly draws nothing.
          ...(expectedTotal > 0
            ? {
                progress_percent: Math.min(100, Math.round((processed / expectedTotal) * 100)),
              }
            : {}),
          rate_per_minute: Number((processed / elapsedMinutes).toFixed(2)),
          resumable: true,
        })
      } catch (progressError) {
        console.warn('[ExternalSyncService] Failed to update Microsoft mail sync progress', {
          syncRunId,
          accountId: account.id,
          error: progressError instanceof Error ? progressError.message : String(progressError),
        })
      }
    }

    try {
      const client = msGraphClient(
        accessToken,
        options.exactMessage
          ? {
              tenantId,
              messageId: options.exactMessage.sourceObjectId,
              deadlineAt,
            }
          : undefined
      )
      const microsoftFolderRoles = new Map<string, EmailFolderRole>()
      const importMessage = async (
        message: any,
        sourceObjectId: string,
        folderContainer: Map<string, string>,
        retryImport = false
      ) => {
        const sourceReceivedAt = tryDate(message.receivedDateTime)
        const evidence = microsoftMailEvidence(message)
        // Dispatch acceptance can precede Graph Sent indexing. Only the exact attempt header on
        // a provider-confirmed Sent item closes that pending RFC identity; time/subject never do.
        const attemptHeaders = (Array.isArray(message.internetMessageHeaders) ? message.internetMessageHeaders : [])
          .filter((header: any) => String(header?.name || '').toLowerCase() === 'x-sara-attempt-key')
        const attemptKey = attemptHeaders.length === 1 && typeof attemptHeaders[0].value === 'string'
          && /^[0-9a-f]{64}$/.test(attemptHeaders[0].value) ? attemptHeaders[0].value : null
        const nativeMessageId = typeof message.internetMessageId === 'string' ? message.internetMessageId.trim() : ''
        const messageIdToken = nativeMessageId.startsWith('<') && nativeMessageId.endsWith('>')
          ? nativeMessageId.slice(1,-1) : nativeMessageId
        const rfcMessageId = /^[^<>\s]+@[^<>\s]+$/.test(messageIdToken) ? `<${messageIdToken}>` : null
        if (attemptKey && rfcMessageId && message.isDraft === false
          && microsoftFolderRoles.get(String(message.parentFolderId)) === 'sent') {
          await sql`UPDATE public.outbound_send SET
            message_id_header=${rfcMessageId},
            provider_reference=COALESCE(provider_reference,${sourceObjectId}),
            provider_result=COALESCE(provider_result,'{}'::jsonb) || jsonb_build_object(
              'message_id_evidence','sent_item_header','message_id_header',${rfcMessageId}::text)
              || CASE WHEN jsonb_typeof(provider_result->'warnings')='array' THEN
                jsonb_build_object('warnings',COALESCE((SELECT jsonb_agg(warning) FROM
                  jsonb_array_elements(provider_result->'warnings') warning
                  WHERE warning #>> '{}' <> 'Die Mail wurde gesendet. Die Message-ID aus „Gesendete Elemente“ ist noch nicht bestätigt.'),'[]'::jsonb))
                ELSE '{}'::jsonb END,
            updated_at=now()
            WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid
              AND source_account_id=${account.id}::uuid AND provider='microsoft'
              AND send_status='sent' AND attempt_id=${attemptKey}
              AND (message_id_header IS NULL OR message_id_header=${rfcMessageId})
              AND (provider_reference IS NULL OR provider_reference=${sourceObjectId})
              AND (message_id_header IS DISTINCT FROM ${rfcMessageId}
                OR provider_reference IS NULL
                OR provider_result->>'message_id_evidence' IS DISTINCT FROM 'sent_item_header')
          `.execute(this.db)
        }
        const existing = await emailMessageSync.readMicrosoftSourceMessage(tenantId,userId,account,sourceObjectId)

        if (options.exactMessage && existing?.id !== options.exactMessage.messageId) {
          throw new Error('Exact message source identity changed or is unavailable')
        }

        if (existing && existing.raw == null) await hydrateEmailMessageRaw(this.db, tenantId, existing)
        const unchanged = emailProviderUnchanged(existing, 'microsoft', message)
        if (!options.exactMessage && !retryImport && unchanged) {
          result.skipped += 1
          return
        }

        const thread = unchanged ? { id: existing!.thread_id! } : await this.ensureEmailThread({
          tenantId,
          userId,
          provider: 'microsoft',
          sourceAccountId: account.id,
          sourceObjectId: String(message.conversationId || message.id),
          providerThreadId: String(message.conversationId || message.id || ''),
          internetMessageId: message.internetMessageId || null,
          inReplyTo: evidence.inReplyTo,
          references: evidence.references,
          participantEmails: [
            normalizeEmailAddress(message.from?.emailAddress?.address),
            ...(message.toRecipients || []).map((item: any) =>
              normalizeEmailAddress(item.emailAddress?.address)
            ),
            ...(message.ccRecipients || []).map((item: any) =>
              normalizeEmailAddress(item.emailAddress?.address)
            ),
            ...(message.bccRecipients || []).map((item: any) =>
              normalizeEmailAddress(item.emailAddress?.address)
            ),
          ].filter(Boolean) as string[],
          subjectNorm: normalizeSubject(message.subject || null),
          lastMessageAt: sourceReceivedAt || tryDate(message.sentDateTime) || new Date(),
        })

        const messageId = unchanged ? existing!.id : await this.upsertEmailMessage({
          immediateArrivals,
          tenantId,
          userId,
          threadId: thread.id,
          provider: 'microsoft',
          sourceAccountId: account.id,
          sourceObjectId,
          messageIdHeader: message.internetMessageId || null,
          providerThreadId: String(message.conversationId || message.id || ''),
          providerConversationId: String(message.conversationId || message.id || ''),
          inReplyTo: evidence.inReplyTo,
          references: evidence.references,
          fromAddr: {
            name: message.from?.emailAddress?.name || null,
            email: normalizeEmailAddress(message.from?.emailAddress?.address),
          },
          toAddrs: (message.toRecipients || []).map((item: any) => ({
            name: item.emailAddress?.name || null,
            email: normalizeEmailAddress(item.emailAddress?.address),
          })),
          ccAddrs: (message.ccRecipients || []).map((item: any) => ({
            name: item.emailAddress?.name || null,
            email: normalizeEmailAddress(item.emailAddress?.address),
          })),
          bccAddrs: (message.bccRecipients || []).map((item: any) => ({
            name: item.emailAddress?.name || null,
            email: normalizeEmailAddress(item.emailAddress?.address),
          })),
          replyToAddrs: (message.replyTo || []).map((item: any) => ({
            name: item.emailAddress?.name || null,
            email: normalizeEmailAddress(item.emailAddress?.address),
          })),
          subject: message.subject || '(no subject)',
          snippet: message.bodyPreview || null,
          bodyText: message.body?.contentType === 'text' ? message.body?.content : null,
          bodyHtml: message.body?.contentType === 'html' ? message.body?.content : null,
          sentAt: tryDate(message.sentDateTime),
          receivedAt: sourceReceivedAt,
          folderRole: microsoftFolderRoles.get(String(message.parentFolderId)) || null,
          direction: this.resolveDirection(
            normalizeEmailAddress(message.from?.emailAddress?.address),
            account.account_email
          ),
          flags: {
            isRead: Boolean(message.isRead),
            isDraft: Boolean(message.isDraft),
            last_verb_executed: evidence.lastVerbExecuted,
            categories: message.categories || [],
            importance: message.importance || null,
            has_attachments: Boolean(message.hasAttachments),
          },
          rawHeaders: message.internetMessageHeaders || null,
          sourceEtag: message.changeKey || null,
          sourceLastModifiedAt: message.lastModifiedDateTime || null,
          deleted: false,
          raw: message,
        })

        if (!existing) await captureEmailMessageEml(this.db, tenantId, messageId, async () => {
          const source = await client.api(`/me/messages/${encodeURIComponent(sourceObjectId)}/$value`)
            .responseType(ResponseType.ARRAYBUFFER).get()
          return Buffer.from(source)
        })

        if (unchanged) {
          result.skipped += 1
        } else if (existing) {
          result.updated += 1
        } else {
          result.created += 1
        }

        const containerIds: string[] = []
        if (message.parentFolderId && folderContainer.has(message.parentFolderId)) {
          containerIds.push(folderContainer.get(message.parentFolderId)!)
        }

        if (Array.isArray(message.categories)) {
          for (const category of message.categories) {
            const sourceContainerId = String(category)
            const categoryContainerId = await this.ensureExternalContainer({
              tenantId,
              userId,
              provider: 'microsoft',
              sourceAccountId: account.id,
              product: 'mail',
              containerType: 'category',
              sourceContainerId,
              name: sourceContainerId,
              attributes: {},
            })
            containerIds.push(categoryContainerId)
          }
        }

        if (!unchanged || retryImport) await emailMessageSync.replaceSyncedMessageContainers(tenantId, userId, messageId, Array.from(new Set(containerIds)))

        if (message.hasAttachments || options.exactMessage) {
          const attachmentsResponse = await client
            .api(`/me/messages/${encodeURIComponent(sourceObjectId)}/attachments`)
            // `contentId` is not valid on base `microsoft.graph.attachment` select.
            .select('id,name,contentType,size,isInline')
            .top(100)
            .get()

          const attachments: any[] = []
          let attachmentPage = attachmentsResponse
          do {
            if (Date.now() >= deadlineAt)
              throw new Error('Attachment enumeration budget exhausted; coverage incomplete')
            if (!Array.isArray(attachmentPage.value))
              throw new Error('Attachment enumeration unavailable; coverage incomplete')
            attachments.push(...attachmentPage.value)
            const continuation = attachmentPage['@odata.nextLink']
            if (continuation != null && (typeof continuation !== 'string' || !continuation)) {
              throw new Error('Attachment continuation invalid; coverage incomplete')
            }
            if (options.exactMessage && continuation) {
              const next = new URL(continuation, 'https://graph.microsoft.com/v1.0/')
              if (
                next.origin !== 'https://graph.microsoft.com' ||
                next.pathname !==
                  `/v1.0/me/messages/${encodeURIComponent(sourceObjectId)}/attachments`
              ) {
                throw new Error('Attachment continuation target changed; coverage incomplete')
              }
            }
            attachmentPage = continuation ? await client.api(continuation).get() : null
          } while (attachmentPage)

          if (options.exactMessage && message.hasAttachments && attachments.length === 0) {
            throw new Error(
              'Source declares attachments but enumeration is empty; coverage incomplete'
            )
          }
          if (options.exactMessage && attachments.some((attachment) => !attachment.id)) {
            throw new Error('Attachment source identity unavailable; coverage incomplete')
          }
          const attachmentResult = await this.syncEmailAttachments({
            tenantId,
            userId,
            provider: 'microsoft',
            sourceAccountId: account.id,
            emailMessageId: messageId,
            providerMessageId: sourceObjectId,
            sourceArrivedAt: sourceReceivedAt ?? tryDate(message.sentDateTime),
            // Honor a configured flag in both paths; an internal exact-source read stays metadata-only unless requested.
            downloadFiles: options.downloadAttachments ?? !options.exactMessage,
            maxBytes: options.maxAttachmentBytes || 25 * 1024 * 1024,
            attachments: attachments.map((attachment: any) => ({
              sourceObjectId: String(
                attachment.id || `${sourceObjectId}:${attachment.name || randomUUID()}`
              ),
              filename: attachment.name || null,
              mimeType: attachment.contentType || null,
              sizeBytes: Number.isFinite(attachment.size) ? Number(attachment.size) : null,
              isInline: Boolean(attachment.isInline),
              contentId: attachment.contentId || null,
              disposition: attachment.isInline ? 'inline' : 'attachment',
              providerPartId: String(attachment.id || ''),
              providerAttachmentId: String(attachment.id || ''),
              fetchHint: {
                size: attachment.size || null,
              },
              raw: attachment,
            })),
          })
          if (options.exactMessage && attachmentResult.failedFiles > 0) {
            throw new Error('Attachment acquisition failed; content remains unavailable')
          }
        }

        if (!unchanged) syncItems.add('email_message', sourceObjectId, 'upsert')
      }

      if (options.exactMessage) {
        // This branch owns only this authorized parent. It never reads/writes the account walk,
        // deletion frontier, stored profile, folder inventory or account-wide completion state.
        const target = options.exactMessage
        const deletedItems = await client.api('/me/mailFolders/deleteditems').select('id').get()
        if (!deletedItems?.id) throw new Error('Exact message folder authority unavailable')
        const message = await client
          .api(`/me/messages/${encodeURIComponent(target.sourceObjectId)}`)
          .select('id,conversationId,subject,from,toRecipients,ccRecipients,bccRecipients,replyTo,internetMessageId,body,bodyPreview,receivedDateTime,sentDateTime,createdDateTime,isRead,isDraft,categories,parentFolderId,importance,hasAttachments,changeKey,lastModifiedDateTime,internetMessageHeaders')
          .expand("singleValueExtendedProperties($filter=id eq 'Integer 0x1081')")
          .get()
        processed = 1
        if (
          !message?.id ||
          typeof message.hasAttachments !== 'boolean' ||
          message.id !== target.sourceObjectId ||
          !message.parentFolderId ||
          message.parentFolderId === deletedItems.id
        ) {
          throw new Error('Exact message source unavailable or deleted')
        }
        if (Date.now() >= deadlineAt) throw new Error('Exact message sync budget exhausted')
        const folder = await client
          .api(`/me/mailFolders/${encodeURIComponent(message.parentFolderId)}`)
          .select('id,displayName,parentFolderId')
          .get()
        if (folder.id !== message.parentFolderId)
          throw new Error('Exact message folder unavailable')
        const containerId = await this.ensureExternalContainer({
          tenantId,
          userId,
          provider: 'microsoft',
          sourceAccountId: account.id,
          product: 'mail',
          containerType: 'folder',
          sourceContainerId: folder.id,
          name: folder.displayName || folder.id,
          parentSourceContainerId: folder.parentFolderId || null,
          attributes: {},
        })
        await importMessage(message, target.sourceObjectId, new Map([[folder.id, containerId]]))
        await syncItems.flush()
        result.synced_count = result.created + result.updated
        result.acquisition = {
          scope: 'exact_message',
          enumeration: 'complete',
          content: options.downloadAttachments ? 'scheduled_or_size_skipped' : 'metadata_only',
        }
        await integrationAccountService.completeSyncRun(
          syncRunId,
          'success',
          {
            scope: 'exact_message',
            message_ref: `email_message:${target.messageId}`,
            account_wide_complete: false,
            fetched: processed,
            upserted: result.synced_count,
            attachment_content: options.downloadAttachments
              ? 'scheduled_or_size_skipped'
              : 'metadata_only',
          },
          null
        )
        return result
      }

      const cursor = ((account.delta_cursor || {}).mail || {}) as Record<string, any>
      for (const entry of Array.isArray(cursor.import_retries) ? cursor.import_retries : []) {
        if (typeof entry?.source_object_id !== 'string' || !entry.source_object_id) {
          throw new Error('Microsoft mail import retry identity is invalid; cursor retained')
        }
        pendingImportRetries.set(entry.source_object_id, {
          source_object_id: entry.source_object_id,
          attempts: Number.isSafeInteger(entry.attempts) && entry.attempts > 0 ? entry.attempts : 1,
          last_error: typeof entry.last_error === 'string' ? entry.last_error : 'Import failed',
          next_attempt_at: tryDate(entry.next_attempt_at)?.toISOString() || new Date().toISOString(),
        })
      }
      // Persist identities before advancing any walk state, without claiming a completed sync.
      const persistImportRetries = async () => {
        cursor.import_retries = Array.from(pendingImportRetries.values())
        await this.db.updateTable('integration_account').set({
          delta_cursor: sql`jsonb_set(coalesce(nullif(delta_cursor,'null'::jsonb),'{}'::jsonb),'{mail}',
            coalesce(nullif(delta_cursor->'mail','null'::jsonb),'{}'::jsonb) || jsonb_build_object('import_retries',${JSON.stringify(cursor.import_retries)}::jsonb))` as any,
          updated_at: new Date(),
        }).where('id', '=', account.id).where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId).where('provider', '=', 'microsoft')
          .returning('id').executeTakeFirstOrThrow()
      }
      const retainImportFailure = async (sourceObjectId: string, error: unknown) => {
        const attempts = (pendingImportRetries.get(sourceObjectId)?.attempts || 0) + 1
        const delayMinutes = [1, 4, 16, 60][Math.min(attempts - 1, 3)]
        const lastError = redactSensitiveErrorMessage(error)
        pendingImportRetries.set(sourceObjectId, {
          source_object_id: sourceObjectId,
          attempts,
          last_error: lastError,
          next_attempt_at: new Date(Date.now() + delayMinutes * 60000).toISOString(),
        })
        await persistImportRetries()
        result.errors.push(`Microsoft mail import failed: ${lastError}`)
        syncItems.add('email_message', sourceObjectId,
          'error', { code: 'mail_import_retry_pending', ...pendingImportRetries.get(sourceObjectId) })
      }
      const resolveImportRetry = async (sourceObjectId: string, reason: string) => {
        pendingImportRetries.delete(sourceObjectId)
        await persistImportRetries()
        syncItems.add('email_message', sourceObjectId,
          'skip', { code: 'mail_import_retry_resolved', reason })
      }
      let deletedItemsCursor = asRecord(cursor.deleted_items)
      for (const entry of Array.isArray(cursor.pending_deleted_identities)
        ? cursor.pending_deleted_identities
        : []) {
        if (typeof entry?.message_id === 'string' && typeof entry?.source_object_id === 'string') {
          pendingDeletedIdentities.set(JSON.stringify([entry.message_id, entry.source_object_id]), {
            message_id: entry.message_id,
            source_object_id: entry.source_object_id,
            internet_message_id:
              typeof entry.internet_message_id === 'string' ? entry.internet_message_id : null,
          })
        }
      }
      // Retry only work already pending at run start; new unresolved events wait for next run.
      const identityRetries = Array.from(pendingDeletedIdentities.entries())

      const inventory = await prepareMicrosoftFolderInventory({
        client, stored: cursor.folder_inventory, roles: microsoftFolderRoles,
        persist: async cache => {
          cursor.folder_inventory = cache
          await this.db.updateTable('integration_account').set({
            delta_cursor: sql`jsonb_set(coalesce(nullif(delta_cursor,'null'::jsonb),'{}'::jsonb),'{mail}',
              coalesce(nullif(delta_cursor->'mail','null'::jsonb),'{}'::jsonb) || jsonb_build_object('folder_inventory',${JSON.stringify(cache)}::jsonb))` as any,
            updated_at: new Date(),
          }).where('id','=',account.id).where('tenant_id','=',tenantId)
            .where('user_id','=',userId).where('provider','=','microsoft').returning('id').executeTakeFirstOrThrow()
        },
        observe: async metrics => {
          folderInventoryMetrics = metrics
          syncItems.add('mail_folder_inventory', account.id,
            metrics.reason ? 'skip' : 'upsert', { ...metrics, ...(metrics.reason ? { severity: 'warning' } : {}) })
        },
        ensureContainer: folder => this.ensureExternalContainer({
          tenantId,userId,provider:'microsoft',sourceAccountId:account.id,product:'mail',containerType:'folder',
          sourceContainerId:folder.id,name:folder.displayName || folder.id,parentSourceContainerId:folder.parentFolderId,
          attributes:{totalItemCount:folder.totalItemCount,unreadItemCount:folder.unreadItemCount},
        }),
      })
      const { deletedItemsFolderId, folderContainers: folderContainer } = inventory
      const resolveInboxSentFolders = async () => inventory.inboxSentFolders

      const reconcileDeletedMessage = async (
        message: Record<string, any>,
        retrySourceObjectId?: string
      ): Promise<number> => {
        const messageId = String(message.id || '')
        const deleted = await this.tombstoneMicrosoftDeletedMessage({
          tenantId,
          userId,
          sourceAccountId: account.id,
          client,
          message,
          deletedItemsFolderId,
          syncItems,
          retrySourceObjectId,
          proveInboxSourceAbsent: (sourceObjectId, trashMessage) =>
            this.proveMicrosoftInboxSourceAbsent({
              tenantId,
              userId,
              sourceAccountId: account.id,
              sourceObjectId,
              client,
              trashMessage,
              deletedItemsFolderId,
              resolveInboxSentFolders,
              deadlineAt,
            }),
          onResolved: (sourceObjectId) => {
            pendingDeletedIdentities.delete(JSON.stringify([messageId, sourceObjectId]))
          },
          onUnresolved: async (sourceObjectId, reason) => {
            const key = JSON.stringify([messageId, sourceObjectId])
            // Reinsert at the tail so a failed retry rotates past its neighbors, even when the
            // budget ends after this comparison. Keep prior work until this attempt completes.
            pendingDeletedIdentities.delete(key)
            pendingDeletedIdentities.set(key, {
              message_id: messageId,
              source_object_id: sourceObjectId,
              internet_message_id:
                typeof message.internetMessageId === 'string' ? message.internetMessageId : null,
            })
            syncItems.add('email_message', sourceObjectId, 'skip', {
              severity: 'warning',
              code: 'microsoft_deletion_identity_unresolved',
              reason,
              trash_source_object_id: messageId,
              pending_deletion_identity_count: pendingDeletedIdentities.size,
            })
          },
        })
        return deleted
      }

      const maxResults = Math.max(1, Math.min(options.maxResults || 20000, 100000))
      const since =
        resolveSinceForRangeMode(options.rangeMode, options.monthsBack) ||
        resolveSinceForWindow(options.window)
      let requiresBackfill = false
      if (since) {
        const oldestStored = await this.getOldestStoredMailTimestamp({
          tenantId,
          userId,
          provider: 'microsoft',
          sourceAccountId: account.id,
        })
        if (!oldestStored || oldestStored.getTime() > since.getTime()) {
          requiresBackfill = true
        }
      }
      const top = Math.min(100, Math.max(10, Math.floor(maxResults / 8)))
      const buildBaseLink = (filterFloor: string | null): string => {
        const query = new URLSearchParams({
          $select:
            'id,conversationId,subject,from,toRecipients,ccRecipients,bccRecipients,replyTo,internetMessageId,body,bodyPreview,receivedDateTime,sentDateTime,createdDateTime,isRead,isDraft,categories,parentFolderId,importance,hasAttachments,changeKey,lastModifiedDateTime,internetMessageHeaders',
          $expand: "singleValueExtendedProperties($filter=id eq 'Integer 0x1081')",
          $orderby: 'lastModifiedDateTime desc',
          $top: String(top),
        })
        if (filterFloor) {
          query.set('$filter', `lastModifiedDateTime ge ${filterFloor}`)
        }
        return `/me/messages?${query.toString()}`
      }

      const storedWatermark =
        typeof cursor.last_modified_since === 'string' && cursor.last_modified_since.length > 0
          ? cursor.last_modified_since
          : null
      // The frontier this walk starts from. A backfill deliberately ignores the stored
      // watermark, but never erases it: an interrupted backfill must not lose the incremental
      // floor it has not replaced yet.
      const frontier = requiresBackfill ? null : storedWatermark
      if (!frontier) {
        // A first or history scan is not a live delta, even for a recent message.
        await this.db.updateTable('sync_run').set({ mode: 'full' })
          .where('id', '=', syncRunId).where('tenant_id', '=', tenantId).execute()
      }
      const sinceIso = since ? since.toISOString() : null
      const filterSince = frontier || sinceIso

      // Resume the stored walk only when it describes the same range. A changed window, a
      // backfill flip, an expired walk or a corrupt payload all fall back to a fresh walk from
      // the frontier - slower, never lossy.
      const storedWalk = readMicrosoftMailWalkState(cursor.walk)
      const resumableWalk =
        storedWalk && storedWalk.filter_since === filterSince && storedWalk.frontier === frontier
          ? storedWalk
          : null

      let nextLink: string | null = resumableWalk
        ? resumableWalk.next_link
        : buildBaseLink(filterSince)
      let usedFilter = resumableWalk ? resumableWalk.used_filter : Boolean(filterSince)
      let resumingFromTail = Boolean(resumableWalk)
      // Candidate frontier: the highest `lastModifiedDateTime` this walk has seen so far,
      // carried across attempts and committed only when the walk completes.
      let highestModifiedAt: string | null = resumableWalk ? resumableWalk.pending_high : frontier
      const walkStartedAt = resumableWalk ? resumableWalk.started_at : new Date().toISOString()
      const walkProcessedBefore = resumableWalk ? resumableWalk.processed : 0
      const walkAttempt = (resumableWalk ? resumableWalk.attempts : 0) + 1

      // The page to fetch first on the next attempt. A stop between pages resumes at the
      // unfetched page; a stop inside a page resumes at that same page and re-processes it,
      // which is safe because every write is an upsert keyed by source object id.
      let resumeLink: string | null = nextLink
      let stopReason: 'range_covered' | 'budget_exhausted' | 'result_cap_reached' | null = null

      captureInterruptedCursor = () => ({
        ...buildMicrosoftMailDeltaCursor({
          walkComplete: false,
          nowIso: new Date().toISOString(),
          storedWatermark,
          frontier,
          pendingHigh: highestModifiedAt,
          usedFilter,
          tailLink: resumeLink,
          filterSince,
          walkStartedAt,
          walkProcessed: walkProcessedBefore + processed,
          walkAttempt,
        }),
        folder_inventory: cursor.folder_inventory,
        deleted_items: deletedItemsCursor,
        pending_deleted_identities: Array.from(pendingDeletedIdentities.values()),
        import_retries: Array.from(pendingImportRetries.values()),
      })

      phase = 'retrying_imports'
      // A retained identity is independent of the content watermark and range cutoff.
      for (const entry of pendingImportRetries.values()) {
        if (Date.now() >= deadlineAt) break
        if (new Date(entry.next_attempt_at).getTime() > Date.now()) continue
        let message: Record<string, any>
        try {
          message = await client.api(`/me/messages/${encodeURIComponent(entry.source_object_id)}`)
            .select('id,conversationId,subject,from,toRecipients,ccRecipients,bccRecipients,replyTo,internetMessageId,body,bodyPreview,receivedDateTime,sentDateTime,createdDateTime,isRead,isDraft,categories,parentFolderId,importance,hasAttachments,changeKey,lastModifiedDateTime,internetMessageHeaders')
            .expand("singleValueExtendedProperties($filter=id eq 'Integer 0x1081')").get()
        } catch (error: any) {
          if (Number(error?.statusCode) === 404) {
            await resolveImportRetry(entry.source_object_id, 'provider_deleted')
          } else {
            await retainImportFailure(entry.source_object_id, error)
          }
          continue
        }
        processed += 1
        try {
          if (message.id !== entry.source_object_id) throw new Error('Microsoft mail retry identity changed')
          if (message.parentFolderId === deletedItemsFolderId) {
            result.deleted += await reconcileDeletedMessage(message)
            // Trash is not a hard deletion; retain a failed import until its row is stored.
            const stored = await emailMessageSync.readMicrosoftStoredMessage(tenantId,userId,account,entry)
            if (!stored) throw new Error('Microsoft mail retry is in trash without a stored source')
          } else {
            await importMessage(message, entry.source_object_id, folderContainer, true)
          }
        } catch (error) {
          await retainImportFailure(entry.source_object_id, error)
          continue
        }
        await resolveImportRetry(entry.source_object_id, 'imported')
      }

      await syncItems.flush()

      // The content watermark can already be newer than a move to trash. A separate, metadata-
      // only folder delta discovers those deletions without reimporting mailbox history. Its
      // initial round covers current trash; subsequent rounds fetch only folder changes.
      const deletedItemsBaseLink =
        '/me/mailFolders/deleteditems/messages/delta?' +
        new URLSearchParams({ $select: 'id,parentFolderId,internetMessageId,isDraft', $top: '100' })
      // This proof also applies to already-consumed trash observations. Rebaseline only their
      // metadata once; persist the version WITH the pending page so interruptions resume it.
      const deletedItemsIdentityStrategy = 'inbox_absence_v1'
      let deletedItemsLink: string | null =
        deletedItemsCursor.folder_id === deletedItemsFolderId &&
        deletedItemsCursor.identity_strategy === deletedItemsIdentityStrategy
          ? (typeof deletedItemsCursor.next_link === 'string' && deletedItemsCursor.next_link) ||
            (typeof deletedItemsCursor.delta_link === 'string' && deletedItemsCursor.delta_link) ||
            deletedItemsBaseLink
          : deletedItemsBaseLink
      let deletedItemsComplete = false
      let deletionPagesFetched = 0
      let restartedDeletedItemsDelta = false
      phase = 'reconciling_deleted_messages'
      while (deletedItemsLink) {
        if (deletionPagesFetched > 0 && Date.now() >= deadlineAt) break
        const requestedLink: string = deletedItemsLink
        // On a processing failure replay this page, never skip its remainder.
        deletedItemsCursor = {
          folder_id: deletedItemsFolderId,
          identity_strategy: deletedItemsIdentityStrategy,
          next_link: requestedLink,
        }
        let page: Record<string, any>
        try {
          page = await client.api(requestedLink).get()
        } catch (error: any) {
          if (
            !restartedDeletedItemsDelta &&
            (Number(error?.statusCode) === 410 ||
              ['SyncStateNotFound', 'InvalidDeltaToken'].includes(String(error?.code)))
          ) {
            restartedDeletedItemsDelta = true
            deletedItemsLink = deletedItemsBaseLink
            continue
          }
          throw error
        }
        deletionPagesFetched += 1
        if (!Array.isArray(page.value)) {
          throw new Error('Microsoft Deleted Items delta response has no message collection')
        }
        // Finish the fetched page (requested with $top=100) before checking the budget again.
        // Replaying only a stable prefix, such as @removed events, cannot advance the cursor.
        for (const message of page.value) {
          // @removed also means a move OUT of this folder (including restore), not deletion.
          if (message['@removed']) continue
          result.deleted += await reconcileDeletedMessage(message)
        }
        await syncItems.flush()
        const next = page['@odata.nextLink']
        const delta = page['@odata.deltaLink']
        if (typeof next === 'string' && next) {
          deletedItemsLink = next
          deletedItemsCursor = {
            folder_id: deletedItemsFolderId,
            identity_strategy: deletedItemsIdentityStrategy,
            next_link: next,
          }
        } else if (typeof delta === 'string' && delta) {
          deletedItemsCursor = {
            folder_id: deletedItemsFolderId,
            identity_strategy: deletedItemsIdentityStrategy,
            delta_link: delta,
          }
          deletedItemsComplete = true
          deletedItemsLink = null
        } else {
          throw new Error('Microsoft Deleted Items delta response has no continuation token')
        }
        await persistProgress()
      }

      phase = resumableWalk ? 'resuming_messages' : 'importing_messages'
      while (nextLink) {
        if (Date.now() >= deadlineAt) {
          // `nextLink` is still unfetched, so persisting it resumes exactly here.
          resumeLink = nextLink
          stopReason = 'budget_exhausted'
          break
        }

        const requestedLink: string = nextLink
        let page: Record<string, any>
        try {
          page = await client.api(requestedLink).get()
        } catch (error: any) {
          const message = String(error?.message || '')
          if (resumingFromTail && resumableWalk && requestedLink === resumableWalk.next_link) {
            // Graph skip tokens are not durable. A dead resume link is not a sync failure: fall
            // back to a fresh walk from the frontier, which covers the same range from the top.
            console.warn(
              '[ExternalSyncService] Microsoft mail resume link rejected, restarting walk',
              {
                accountId: account.id,
                syncRunId,
                error: message,
              }
            )
            resumingFromTail = false
            highestModifiedAt = frontier
            nextLink = buildBaseLink(filterSince)
            usedFilter = Boolean(filterSince)
            resumeLink = nextLink
            phase = 'importing_messages'
            continue
          }
          // Some tenants reject filter/order combinations. Retry once without filter.
          if (usedFilter && (message.includes('Unsupported') || message.includes('Invalid'))) {
            nextLink = buildBaseLink(null)
            usedFilter = false
            resumeLink = nextLink
            continue
          }
          throw error
        }

        resumeLink = requestedLink

        for (const message of page.value || []) {
          if (processed >= maxResults) {
            // Not a covered range: the older tail of this page and every page below it is still
            // unfetched, so this is a resumable stop, not a finished walk.
            stopReason = 'result_cap_reached'
            break
          }

          // `processed > 0` guarantees strictly monotonic progress: an attempt whose page fetch
          // alone outlived the budget still imports one message before stopping, so a slow
          // mailbox converges instead of re-fetching the same page forever.
          if (processed > 0 && Date.now() >= deadlineAt) {
            stopReason = 'budget_exhausted'
            break
          }

          if (since) {
            const msgTs =
              tryDate(message.lastModifiedDateTime) ||
              tryDate(message.receivedDateTime) ||
              tryDate(message.sentDateTime)
            if (msgTs && msgTs.getTime() < since.getTime()) {
              // Descending order: everything below this message is outside the range, so the
              // walk has covered everything it was asked to cover.
              stopReason = 'range_covered'
              break
            }
          }

          processed += 1
          const sourceObjectId = String(message.id || '')
          if (!sourceObjectId) continue

          if (typeof message.lastModifiedDateTime === 'string') {
            if (
              !highestModifiedAt ||
              new Date(message.lastModifiedDateTime).getTime() >
                new Date(highestModifiedAt).getTime()
            ) {
              highestModifiedAt = message.lastModifiedDateTime
            }
          }

          // Retained imports run only when due, including when the current walk sees them again.
          if (pendingImportRetries.has(sourceObjectId)) continue

          // Deletion metadata applies to already stored sources even before the content cutoff.
          // Never upsert trash with deleted:false: that would resurrect its canonical tombstone.
          if (message.parentFolderId === deletedItemsFolderId) {
            result.deleted += await reconcileDeletedMessage(message)
            continue
          }

          try {
            await importMessage(message, sourceObjectId, folderContainer)
          } catch (error: any) {
            await retainImportFailure(sourceObjectId, error)
          }
          if (processed % 25 === 0) {
            await persistProgress()
          }
        }

        await syncItems.flush()

        // A stop inside the page must not be overwritten by the page's own continuation link:
        // doing so paged on past both the result cap and the range cutoff.
        if (stopReason) break

        nextLink = page['@odata.nextLink'] || null
        if (nextLink) {
          resumeLink = nextLink
        } else {
          stopReason = 'range_covered'
        }
        await persistProgress()
      }

      // Fresh deletion pages and content always run before retained identity comparisons. Each
      // retry is one candidate (one translation batch), and the remaining queue has no cap.
      for (const [key, entry] of identityRetries) {
        if (Date.now() >= deadlineAt) break
        if (!pendingDeletedIdentities.has(key)) continue
        result.deleted += await reconcileDeletedMessage(
          {
            id: entry.message_id,
            parentFolderId: deletedItemsFolderId,
            internetMessageId: entry.internet_message_id,
          },
          entry.source_object_id
        )
      }
      if (pendingDeletedIdentities.size) {
        syncItems.add('email_message', account.id, 'skip', {
          severity: 'warning',
          code: 'microsoft_deletion_identity_pending',
          pending_deletion_identity_count: pendingDeletedIdentities.size,
        })
      }

      const walkComplete = stopReason === 'range_covered'
      const walkProcessed = walkProcessedBefore + processed
      collectExhaustedImportRetries()
      await syncItems.flush()
      phase = pendingImportRetries.size
        ? 'import_retries_pending'
        : pendingDeletedIdentities.size
          ? 'deletion_identity_pending'
          : !deletedItemsComplete
            ? 'reconciling_deleted_messages'
            : walkComplete
              ? 'completed'
              : (stopReason ?? 'budget_exhausted')

      result.synced_count = result.created + result.updated + result.deleted
      // A budget or cap stop is normal resumable progress, not a provider failure. Reporting it
      // as a failure would push the account into heartbeat retry/backoff and raise an
      // integration issue for a sync that is working exactly as designed.
      result.success = result.errors.length === 0

      const nowIso = new Date().toISOString()

      await integrationAccountService.updateDeltaCursor(
        account,
        'mail',
        {
          ...buildMicrosoftMailDeltaCursor({
            walkComplete,
            nowIso,
            storedWatermark,
            frontier,
            pendingHigh: highestModifiedAt,
            usedFilter,
            tailLink: walkComplete ? null : resumeLink,
            filterSince,
            walkStartedAt,
            walkProcessed,
            walkAttempt,
          }),
          folder_inventory: cursor.folder_inventory,
          deleted_items: deletedItemsCursor,
          pending_deleted_identities: Array.from(pendingDeletedIdentities.values()),
          import_retries: Array.from(pendingImportRetries.values()),
        },
        'delta'
      )

      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: progressCount(),
          // A budget or cap stop truncates the walk by design, so an attempt that covered no
          // ground is still a resumable `partial` — see `resolveMailSyncRunStatus`.
          resumableStop: !walkComplete || !deletedItemsComplete || pendingImportRetries.size > 0,
        }),
        {
          fetched: processed,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
          pending_deletion_identity_count: pendingDeletedIdentities.size,
          pending_import_retries: pendingImportRetries.size,
          expected_total: expectedTotal,
          ...(folderInventoryMetrics ? { folder_inventory: folderInventoryMetrics } : {}),
          // See the note above: no denominator means no percentage. The previous `walkComplete ?
          // 100 : 99` was the specific value an internal task names, and the dashboard already had to
          // special-case it by name.
          ...(expectedTotal > 0
            ? {
                progress_percent: Math.min(
                  walkComplete ? 100 : 99,
                  Math.round((processed / expectedTotal) * 100)
                ),
              }
            : {}),
          walk_processed: walkProcessed,
          walk_attempt: walkAttempt,
          phase,
          resumable: true,
        },
        result.errors.length ? { errors: result.errors.slice(0, 10) } : null
      )

      return result
    } catch (error: any) {
      let message = options.exactMessage
        ? 'Exact message acquisition incomplete or unavailable; no account-wide completion claimed'
        : error?.message || String(error)
      try {
        if (!options.exactMessage) collectExhaustedImportRetries()
        await syncItems.flush()
      } catch (syncItemError) {
        message += `. Sync item batch failed: ${redactSensitiveErrorMessage(syncItemError)}`
      }
      result.success = false
      result.errors.push(message)

      if (options.exactMessage) {
        result.acquisition = {
          scope: 'exact_message',
          enumeration: 'incomplete',
          content: 'unavailable',
        }
        await integrationAccountService.completeSyncRun(
          syncRunId,
          'error',
          {
            scope: 'exact_message',
            account_wide_complete: false,
            fetched: processed,
            upserted: result.created + result.updated,
            errors: result.errors.length,
            resumable: false,
            phase: 'exact_message_incomplete',
          },
          { message }
        )
        return result
      }

      phase = 'failed'

      // Same rule as the budget path: the frontier stays where it was, and the tail is kept so
      // the next attempt resumes the walk instead of redoing it from the top.
      if (captureInterruptedCursor) {
        try {
          await integrationAccountService.updateDeltaCursor(
            account,
            'mail',
            captureInterruptedCursor(),
            'delta'
          )
        } catch (cursorError) {
          console.warn('[ExternalSyncService] Failed to persist Microsoft mail resume cursor', {
            syncRunId,
            accountId: account.id,
            error: cursorError instanceof Error ? cursorError.message : String(cursorError),
          })
        }
      }

      await integrationAccountService.completeSyncRun(
        syncRunId,
        resolveMailSyncRunStatus({
          cancelRequested: false,
          errorCount: result.errors.length,
          progressCount: progressCount(),
          resumableStop: pendingImportRetries.size > 0,
        }),
        {
          fetched: processed,
          upserted: result.created + result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors.length,
          pending_deletion_identity_count: pendingDeletedIdentities.size,
          pending_import_retries: pendingImportRetries.size,
          expected_total: expectedTotal,
          ...(folderInventoryMetrics ? { folder_inventory: folderInventoryMetrics } : {}),
          // See the note above: no denominator means no percentage.
          ...(expectedTotal > 0
            ? {
                progress_percent: Math.min(99, Math.round((processed / expectedTotal) * 100)),
              }
            : {}),
          phase,
          resumable: true,
        },
        {
          message,
        }
      )

      return result
    } finally {
      await this.dispatchMailArrivals(tenantId, userId, immediateArrivals, result.created)
    }
  }

  private async tombstoneMicrosoftDeletedMessage(input: {
    tenantId: string
    userId: string
    sourceAccountId: string
    client: Client
    message: Record<string, any>
    deletedItemsFolderId: string
    syncItems: SyncItemBatch
    retrySourceObjectId?: string
    proveInboxSourceAbsent: (
      sourceObjectId: string,
      trashMessage: Record<string, any>
    ) => Promise<boolean>
    onResolved: (sourceObjectId: string) => void
    onUnresolved: (sourceObjectId: string, reason: string) => Promise<void>
  }): Promise<number> {
    const sourceObjectId = String(input.message.id || '')
    if (!sourceObjectId) throw new Error('Microsoft Deleted Items message has no id')
    let message = input.message
    let lookupFailure = 'current_message_not_found'
    const readCurrentMessage = async () => {
      try {
        const current = await input.client
          .api(`/me/messages/${encodeURIComponent(sourceObjectId)}`)
          .select('id,parentFolderId,internetMessageId,isDraft')
          .get()
        if (
          typeof current?.id !== 'string' ||
          !current.id.trim() ||
          typeof current?.parentFolderId !== 'string' ||
          !current.parentFolderId.trim()
        ) {
          lookupFailure = 'current_message_metadata_invalid'
          return null
        }
        if (current.id !== sourceObjectId) {
          lookupFailure = 'current_message_identity_changed'
          return null
        }
        return current
      } catch (error: any) {
        // A movable id may disappear on restore/archive. Absence is NOT deletion proof.
        lookupFailure =
          Number(error?.statusCode) === 404
            ? 'current_message_not_found'
            : 'current_message_lookup_failed'
        return null
      }
    }
    // Delta updates may omit unchanged properties. Hydrate metadata instead of treating missing
    // fields as absence, or losing changed-id candidates when internetMessageId is omitted.
    let currentRead = false
    if (
      typeof message.parentFolderId !== 'string' ||
      !message.parentFolderId.trim() ||
      !message.internetMessageId
    ) {
      message = await readCurrentMessage()
      currentRead = true
    }
    const candidates: Array<{source_object_id: string}> = []
    let candidateAfter: string | null = null
    do {
      const page = await emailMessageSync.readMicrosoftTrashCandidatesPage(input, message, sourceObjectId, candidateAfter)
      candidates.push(...page.rows)
      candidateAfter = page.next
    } while (candidateAfter)

    if (!candidates.length) {
      // Only an exact scoped retry lookup proves this retained source is no longer active.
      if (input.retrySourceObjectId) input.onResolved(input.retrySourceObjectId)
      return 0
    }

    // Delta can replay an earlier trash entry after the item was restored. Confirm its current
    // folder before changing stored sources. A failed read never authorizes a tombstone.
    if (!currentRead) message = await readCurrentMessage()
    if (!message || String(message.id || '') !== sourceObjectId) {
      for (const candidate of candidates) {
        await input.onUnresolved(
          candidate.source_object_id,
          message ? 'current_message_identity_changed' : lookupFailure
        )
      }
      return 0
    }
    if (message.parentFolderId !== input.deletedItemsFolderId) {
      for (const candidate of candidates) input.onResolved(candidate.source_object_id)
      return 0
    }

    const provenIds = new Set<string>()
    if (candidates.some((candidate) => candidate.source_object_id === sourceObjectId)) {
      provenIds.add(sourceObjectId)
    }
    const movedCandidates = candidates.filter(
      (candidate) => candidate.source_object_id !== sourceObjectId
    )
    // RFC Message-ID only narrows candidates: Inbox and Sent copies can share it. Graph must
    // translate BOTH movable ids to the same immutable item identity before we delete a source.
    // Keep persisted source ids unchanged; no identity-format migration or opaque-id parsing.
    // Graph accepts at most 1000 inputs, including the current trash item's id in each batch.
    for (let offset = 0; offset < movedCandidates.length; offset += 999) {
      const batch = movedCandidates.slice(offset, offset + 999)
      const inputIds = [sourceObjectId, ...batch.map((candidate) => candidate.source_object_id)]
      let translated: Record<string, any>
      try {
        translated = await input.client.api('/me/translateExchangeIds').post({
          inputIds,
          sourceIdType: 'restId',
          targetIdType: 'restImmutableEntryId',
        })
      } catch (error: any) {
        for (const candidate of batch) {
          await input.onUnresolved(candidate.source_object_id, 'translation_request_failed')
        }
        continue
      }
      // A failed or ambiguous translation leaves that candidate unproven: its source is retained
      // and the sync continues. It never fails the whole mail sync job.
      const identities = new Map<string, string>()
      const ambiguous = new Set<string>()
      for (const converted of Array.isArray(translated?.value) ? translated.value : []) {
        if (!converted || typeof converted.sourceId !== 'string') continue
        if (
          converted.errorDetails ||
          typeof converted.targetId !== 'string' ||
          !converted.targetId ||
          identities.has(converted.sourceId)
        ) {
          ambiguous.add(converted.sourceId)
          continue
        }
        identities.set(converted.sourceId, converted.targetId)
      }
      const trashIdentity = ambiguous.has(sourceObjectId)
        ? undefined
        : identities.get(sourceObjectId)
      for (const candidate of batch) {
        const candidateIdentity = ambiguous.has(candidate.source_object_id)
          ? undefined
          : identities.get(candidate.source_object_id)
        if (!trashIdentity || !candidateIdentity) {
          // Full mailbox absence proof is deferred to retained retries, AFTER fresh content.
          if (
            input.retrySourceObjectId &&
            (await input.proveInboxSourceAbsent(candidate.source_object_id, message))
          ) {
            provenIds.add(candidate.source_object_id)
          } else {
            await input.onUnresolved(candidate.source_object_id, 'translation_missing_or_ambiguous')
          }
        } else if (candidateIdentity === trashIdentity) {
          provenIds.add(candidate.source_object_id)
        } else {
          input.onResolved(candidate.source_object_id)
        }
      }
    }

    for (const provenId of provenIds) {
      await this.tombstoneEmailMessage({
        tenantId: input.tenantId,
        userId: input.userId,
        provider: 'microsoft',
        sourceAccountId: input.sourceAccountId,
        sourceObjectId: provenId,
      })
      input.onResolved(provenId)
      input.syncItems.add('email_message', provenId, 'delete')
    }
    return provenIds.size
  }

  private async proveMicrosoftInboxSourceAbsent(input: {
    tenantId: string
    userId: string
    sourceAccountId: string
    sourceObjectId: string
    client: Client
    trashMessage: Record<string, any>
    deletedItemsFolderId: string
    resolveInboxSentFolders: () => Promise<{ inbox: string; sent: string }>
    deadlineAt: number
  }): Promise<boolean> {
    const rfcId = input.trashMessage.internetMessageId
    if (
      typeof rfcId !== 'string' ||
      !rfcId.trim() ||
      typeof input.trashMessage.id !== 'string' ||
      !input.trashMessage.id.trim() ||
      input.trashMessage.parentFolderId !== input.deletedItemsFolderId
    )
      return false
    try {
      if (Date.now() >= input.deadlineAt) return false
      const folders = await input.resolveInboxSentFolders()
      // Only a canonical Inbox origin qualifies. Sent or any other folder origin is excluded,
      // even when Inbox and Sent copies share an RFC Message-ID. Names/direction are no proof.
      const origins = await emailMessageSync.collectEmailMessagePages(after => emailMessageSync.readMicrosoftMessageOriginsPage(input,after))
      if (
        !origins.length ||
        origins.some(
          (origin) =>
            origin.source_container_id !== folders.inbox || origin.internet_message_id !== rfcId
        )
      )
        return false
      if (Date.now() >= input.deadlineAt) return false
      try {
        await input.client
          .api(`/me/messages/${encodeURIComponent(input.sourceObjectId)}`)
          .select('id')
          .get()
        return false
      } catch (error: any) {
        if (Number(error?.statusCode) !== 404) return false
      }

      const filter = `internetMessageId eq '${rfcId.replace(/'/g, "''")}'`
      let nextLink: string | null = null
      const seenLinks = new Set<string>()
      let foundCurrentTrash = false
      do {
        if (Date.now() >= input.deadlineAt) return false
        const page = nextLink
          ? await input.client.api(nextLink).get()
          : await input.client
              .api('/me/messages')
              .filter(filter)
              .select('id,parentFolderId,internetMessageId')
              .top(100)
              .get()
        if (!Array.isArray(page?.value)) return false
        for (const hit of page.value) {
          if (
            typeof hit?.id !== 'string' ||
            !hit.id.trim() ||
            typeof hit?.parentFolderId !== 'string' ||
            !hit.parentFolderId.trim() ||
            hit.internetMessageId !== rfcId ||
            hit.id === input.sourceObjectId ||
            (hit.parentFolderId !== input.deletedItemsFolderId &&
              hit.parentFolderId !== folders.sent)
          )
            return false
          if (
            hit.id === input.trashMessage.id &&
            hit.parentFolderId === input.deletedItemsFolderId
          ) {
            foundCurrentTrash = true
          }
        }
        const continuation = page['@odata.nextLink']
        if (continuation === undefined || continuation === null) {
          nextLink = null
        } else {
          if (typeof continuation !== 'string' || !continuation.trim()) return false
          const url = new URL(continuation, 'https://graph.microsoft.com/v1.0/')
          const selected = (url.searchParams.get('$select') || '')
            .split(',')
            .map((field) => field.trim())
          // An opaque token alone cannot prove query scope. Accept only a visibly exact filter
          // and metadata projection, then execute the provider's entire URL without rewriting it.
          if (
            url.protocol !== 'https:' ||
            url.host !== 'graph.microsoft.com' ||
            url.username ||
            url.password ||
            url.hash ||
            !['/v1.0/me/messages', '/me/messages'].includes(url.pathname) ||
            url.searchParams.getAll('$filter').length !== 1 ||
            url.searchParams.get('$filter') !== filter ||
            url.searchParams.getAll('$select').length !== 1 ||
            selected.length !== 3 ||
            new Set(selected).size !== 3 ||
            selected.some(
              (field) => !['id', 'parentFolderId', 'internetMessageId'].includes(field)
            ) ||
            Array.from(url.searchParams.keys()).some(
              (key) =>
                !['$filter', '$select', '$top', '$skip', '$skiptoken'].includes(key) ||
                url.searchParams.getAll(key).length !== 1
            ) ||
            (!url.searchParams.get('$skiptoken') && !url.searchParams.get('$skip')) ||
            seenLinks.has(url.href)
          )
            return false
          seenLinks.add(url.href)
          nextLink = continuation
        }
      } while (nextLink)
      return foundCurrentTrash
    } catch {
      // A partial enumeration, provider error, malformed link, or uncertain origin proves nothing.
      // The caller retains the exact comparison and records its existing pending warning.
      return false
    }
  }

  private async getOldestStoredMailTimestamp(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft'
    sourceAccountId: string
  }): Promise<Date | null> {
    const row = await emailMessageSync.readOldestAccountMessage(input)

    const value = row?.oldest_at ? new Date(row.oldest_at) : null
    if (!value || Number.isNaN(value.getTime())) return null
    return value
  }

  private async loadExistingMailSourceIds(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara'
    sourceAccountId: string
    sourceObjectIds: string[]
  }): Promise<Set<string>> {
    const existing = new Set<string>()
    const uniqueIds = Array.from(new Set(input.sourceObjectIds.filter(Boolean)))
    for (let index = 0; index < uniqueIds.length; index += 1000) {
      const chunk = uniqueIds.slice(index, index + 1000)
      if (chunk.length === 0) continue
      const rows = await emailMessageSync.collectEmailMessagePages(after => emailMessageSync.readExistingSourceMessagesPage(input,chunk,after))
      for (const row of rows) {
        existing.add(row.source_object_id)
      }
    }
    return existing
  }

  private async fetchGmailMessageDetail(input: {
    gmail: any
    messageId: string
    heartbeat?: boolean
    format?: 'full' | 'raw'
    onThrottle?: (event: GmailThrottleEvent) => void
    refreshAuth?: () => Promise<void>
  }): Promise<any> {
    const maxAttempts = 5
    let refreshedAuth = false
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const signal = input.heartbeat ? AbortSignal.timeout(60_000) : undefined
      try {
        const detail = await input.gmail.users.messages.get({
          userId: 'me',
          id: input.messageId,
          format: input.format ?? 'full',
        }, { signal })
        return detail.data
      } catch (error: any) {
        if (signal?.aborted) throw new Error('CONNECTOR_PROVIDER_TIMEOUT: Gmail message request exceeded 60 seconds', { cause: error })
        if (!refreshedAuth && input.refreshAuth && isGoogleAuthError(error)) {
          refreshedAuth = true
          await input.refreshAuth()
          continue
        }
        const retry = gmailRetryEvent(error, attempt)
        if (!retry || attempt >= maxAttempts) {
          throw error
        }
        input.onThrottle?.(retry)
        await sleep(retry.retryAfterMs)
      }
    }
    throw new Error(`Gmail message ${input.messageId} failed after ${maxAttempts} attempts`)
  }

  private async syncGoogleMessageById(input: {
    immediateArrivals: string[]
    tenantId: string
    userId: string
    account: IntegrationAccountRecord
    gmail: any
    messageId: string
    heartbeat?: boolean
    labelContainerMap: Map<string, string>
    downloadAttachments?: boolean
    maxAttachmentBytes?: number | null
    threadRefresh?: ThreadRefreshMode
    onThrottle?: (event: GmailThrottleEvent) => void
    refreshAuth?: () => Promise<void>
  }): Promise<{
    type: 'created' | 'updated' | 'skipped' | 'unchanged'
    historyId: string | null
    threadId: string | null
    attachments: AttachmentSyncResult
  }> {
    const message = await this.fetchGmailMessageDetail({
      gmail: input.gmail,
      messageId: input.messageId,
      heartbeat: input.heartbeat,
      onThrottle: input.onThrottle,
      refreshAuth: input.refreshAuth,
    })

    const sourceReceivedAt = tryDate(message.internalDate ? Number(message.internalDate) : null)

    const existingMessage = await emailMessageSync.readGoogleSourceMessage(input,message)

    if (existingMessage && existingMessage.raw == null) await hydrateEmailMessageRaw(this.db, input.tenantId, existingMessage)
    const unchanged = emailProviderUnchanged(existingMessage, 'google', message)
    if (!input.downloadAttachments && unchanged) {
      return {
        type: 'unchanged',
        historyId: message.historyId ? String(message.historyId) : null,
        threadId: null,
        attachments: { metadataCount: 0, ingestQueued: 0, skippedFiles: 0, failedFiles: 0 },
      }
    }

    const payload = message.payload || {}
    const headers = payload.headers || []
    const attachments = collectGmailAttachments(payload)

    const threadExternalId = String(message.threadId || message.id)
    const fromHeader = extractGmailHeader(headers, 'From')
    const toHeader = extractGmailHeader(headers, 'To')
    const ccHeader = extractGmailHeader(headers, 'Cc')
    const bccHeader = extractGmailHeader(headers, 'Bcc')
    const replyToHeader = extractGmailHeader(headers, 'Reply-To')
    const subjectHeader = extractGmailHeader(headers, 'Subject') || '(no subject)'
    const messageIdHeader =
      extractGmailHeader(headers, 'Message-Id') || extractGmailHeader(headers, 'Message-ID') || null
    const inReplyToHeader = extractGmailHeader(headers, 'In-Reply-To') || null
    const referencesHeader = extractGmailHeader(headers, 'References') || null
    const body = extractGmailBody(payload)

    const fromAddr = parseHeaderAddressList(fromHeader)[0] || { name: null, email: null }
    const toAddrs = parseHeaderAddressList(toHeader)
    const ccAddrs = parseHeaderAddressList(ccHeader)
    const bccAddrs = parseHeaderAddressList(bccHeader)
    const replyToAddrs = parseHeaderAddressList(replyToHeader)

    const thread = unchanged ? { id: existingMessage!.thread_id! } : await this.ensureEmailThread({
      tenantId: input.tenantId,
      userId: input.userId,
      provider: 'google',
      sourceAccountId: input.account.id,
      sourceObjectId: threadExternalId,
      providerThreadId: threadExternalId,
      internetMessageId: messageIdHeader,
      inReplyTo: inReplyToHeader,
      references: referencesHeader ? referencesHeader.split(/\s+/).filter(Boolean) : [],
      participantEmails: [
        fromAddr.email,
        ...toAddrs.map((item) => item.email),
        ...ccAddrs.map((item) => item.email),
        ...bccAddrs.map((item) => item.email),
      ].filter(Boolean) as string[],
      subjectNorm: normalizeSubject(subjectHeader),
      lastMessageAt:
        tryDate(message.internalDate ? Number(message.internalDate) : null) || new Date(),
    })

    const localMessageId = unchanged ? existingMessage!.id : await this.upsertEmailMessage({
      immediateArrivals: input.immediateArrivals,
      tenantId: input.tenantId,
      userId: input.userId,
      threadId: thread.id,
      provider: 'google',
      sourceAccountId: input.account.id,
      sourceObjectId: String(message.id),
      messageIdHeader,
      providerThreadId: threadExternalId,
      inReplyTo: inReplyToHeader,
      references: referencesHeader ? referencesHeader.split(/\s+/).filter(Boolean) : [],
      fromAddr,
      toAddrs,
      ccAddrs,
      bccAddrs,
      replyToAddrs,
      subject: subjectHeader,
      snippet: message.snippet || null,
      bodyText: body.text,
      bodyHtml: body.html,
      sentAt: tryDate(extractGmailHeader(headers, 'Date')),
      receivedAt: sourceReceivedAt,
      direction: this.resolveDirection(fromAddr.email, input.account.account_email),
      flags: {
        labels: message.labelIds || [],
        has_attachments: attachments.length > 0,
      },
      rawHeaders: headers,
      sourceEtag: (message as any).etag || null,
      sourceLastModifiedAt: null,
      deleted: Array.isArray(message.labelIds) && message.labelIds.includes('TRASH'),
      raw: message,
      threadRefresh: input.threadRefresh || 'inline',
    })

    if (!existingMessage) await captureEmailMessageEml(this.db, input.tenantId, localMessageId, async () => {
      const source = await this.fetchGmailMessageDetail({
        gmail: input.gmail, messageId: input.messageId, format: 'raw',
        heartbeat: input.heartbeat,
        onThrottle: input.onThrottle, refreshAuth: input.refreshAuth,
      })
      if (typeof source?.raw !== 'string' || !source.raw || !/^[A-Za-z0-9_-]+={0,2}$/.test(source.raw)) {
        throw new Error('EMAIL_EML_SOURCE_UNAVAILABLE')
      }
      return Buffer.from(source.raw, 'base64url')
    })

    const labelIds = message.labelIds || []
    const containerIds = labelIds
      .map((labelId: string) => input.labelContainerMap.get(labelId))
      .filter((id: string | undefined): id is string => Boolean(id))

    if (!unchanged) await emailMessageSync.replaceSyncedMessageContainers(input.tenantId, input.userId, localMessageId, containerIds)

    const attachmentResult = await this.syncEmailAttachments({
      tenantId: input.tenantId,
      userId: input.userId,
      provider: 'google',
      sourceAccountId: input.account.id,
      emailMessageId: localMessageId,
      providerMessageId: String(message.id),
      sourceArrivedAt: sourceReceivedAt ?? tryDate(extractGmailHeader(headers, 'Date')),
      downloadFiles: input.downloadAttachments === true,
      maxBytes: input.maxAttachmentBytes || 25 * 1024 * 1024,
      attachments: attachments.map((attachment) => ({
        sourceObjectId: `${message.id}::${attachment.partId || attachment.attachmentId || randomUUID()}`,
        filename: attachment.filename || null,
        mimeType: attachment.mimeType || null,
        sizeBytes: attachment.size || null,
        isInline: Boolean(attachment.isInline),
        contentId: attachment.contentId || null,
        disposition: attachment.disposition || null,
        providerPartId: attachment.partId || null,
        providerAttachmentId: attachment.attachmentId || attachment.partId || null,
        fetchHint: {
          mimeType: attachment.mimeType || null,
          size: attachment.size || null,
        },
        raw: attachment,
      })),
    })

    return {
      type: unchanged ? 'unchanged' : existingMessage ? 'updated' : 'created',
      historyId: message.historyId ? String(message.historyId) : null,
      threadId: thread.id,
      attachments: attachmentResult,
    }
  }

  private async tombstoneEmailMessage(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
    sourceAccountId: string
    sourceObjectId: string
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await emailMessageSync.lockTombstoneSourceMessage(input,trx)

      if (!row) {
        return
      }

      const deletedAt = row.deleted_at ?? new Date()
      // Retain the attachment-to-asset link and its authorized original-mail provenance together.
      // A repeated provider tombstone must not append another marker or change its first date.
      await sql`
      UPDATE assets AS asset
      SET deleted_mail_sources = COALESCE(asset.deleted_mail_sources, '[]'::jsonb) ||
        jsonb_build_array(jsonb_build_object(
          'email_message_id', ${row.id}::text,
          'mailbox_account_id', ${input.sourceAccountId}::text,
          'subject', ${row.subject}::text,
          'deleted_at', ${deletedAt.toISOString()}::text
        ))
      WHERE asset.tenant_id = ${input.tenantId}::uuid
        AND EXISTS (
          SELECT 1 FROM email_attachment AS attachment
          WHERE attachment.asset_id = asset.id
            AND attachment.tenant_id = ${input.tenantId}::uuid
            AND attachment.user_id = ${input.userId}::uuid
            AND attachment.source_account_id = ${input.sourceAccountId}::uuid
            AND attachment.email_message_id = ${row.id}::uuid
        )
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            COALESCE(asset.deleted_mail_sources, '[]'::jsonb)
          ) AS prior(entry)
          WHERE prior.entry->>'email_message_id' = ${row.id}::text
            AND prior.entry->>'mailbox_account_id' = ${input.sourceAccountId}::text
        )
    `.execute(trx)

      await emailMessageSync.tombstoneSourceMessage(input,row,deletedAt,trx)

      if (row.thread_id) {
        await emailMessageSync.refreshTombstonedThreadCount(input,row,trx)
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Shared upsert helpers
  // ---------------------------------------------------------------------------

  private async ensureExternalContainer(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import' | 'caldav'
    sourceAccountId: string
    product: 'mail' | 'contacts' | 'calendar'
    containerType: 'folder' | 'label' | 'category' | 'calendar' | 'group'
    sourceContainerId: string
    name: string
    parentSourceContainerId?: string | null
    attributes?: Record<string, any>
  }): Promise<string> {
    const nextAttributes = input.provider === 'imap'
      ? sql`coalesce(external_container.attributes, '{}'::jsonb) || EXCLUDED.attributes`
      : sql`EXCLUDED.attributes`
    const row = await this.db
      .insertInto('external_container')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        source_provider: input.provider,
        source_account_id: input.sourceAccountId,
        product: input.product,
        container_type: input.containerType,
        source_container_id: input.sourceContainerId,
        name: input.name,
        parent_source_container_id: input.parentSourceContainerId || null,
        attributes: input.attributes || {},
        deleted_at: null,
        sync_state: 'active',
      })
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'user_id',
            'source_provider',
            'source_account_id',
            'product',
            'source_container_id',
          ])
          .doUpdateSet({
            name: input.name,
            parent_source_container_id: input.parentSourceContainerId || null,
            attributes: nextAttributes,
            deleted_at: null,
            sync_state: input.provider === 'caldav'
              ? sql`case when external_container.sync_state = 'error' then external_container.sync_state else EXCLUDED.sync_state end`
              : 'active',
            updated_at: new Date(),
          })
          .where(sql<boolean>`(
            external_container.name, external_container.parent_source_container_id,
            external_container.attributes, external_container.deleted_at, external_container.sync_state
          ) IS DISTINCT FROM (
            EXCLUDED.name, EXCLUDED.parent_source_container_id,
            ${nextAttributes}, EXCLUDED.deleted_at, EXCLUDED.sync_state
          )`)
      )
      .returning('id')
      .executeTakeFirst()

    if (row) return row.id

    // A conflict without a change produces no RETURNING row.
    const existing = await this.db
      .selectFrom('external_container')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('source_provider', '=', input.provider)
      .where('source_account_id', '=', input.sourceAccountId)
      .where('product', '=', input.product)
      .where('source_container_id', '=', input.sourceContainerId)
      .executeTakeFirstOrThrow()
    return existing.id
  }

  private calendarProjection(input: CalendarEventProjection, existing?: CalendarEventExistingRow) {
    const status = String(input.status || 'confirmed').toLowerCase()
    const visibility = String(input.visibility || 'default').toLowerCase()
    const preserveMissing = Boolean(input.preserveExistingWhenMissing && existing && !input.deleted)
    const title =
      firstMeaningfulCalendarTitle(input.title, preserveMissing ? existing?.title : null) ||
      'Untitled'
    const startTime = input.startDateTime
      ? new Date(input.startDateTime)
      : preserveMissing
        ? (existing?.start_time ?? null)
        : null
    const endTime = input.endDateTime
      ? new Date(input.endDateTime)
      : preserveMissing
        ? (existing?.end_time ?? null)
        : null
    const sourceLastModifiedAt = input.sourceLastModifiedAt
      ? new Date(input.sourceLastModifiedAt)
      : preserveMissing
        ? (existing?.source_last_modified_at ?? null)
        : null

    const eventValues: any = {
      tenant_id: input.tenantId,
      user_id: input.userId,
      source_provider: input.provider,
      source_account_id: input.sourceAccountId,
      source_object_id: input.sourceObjectId,
      ical_uid: input.icalUid || (preserveMissing ? existing?.ical_uid : null) || null,
      calendar_container_id: input.calendarContainerId,
      title,
      description: input.description ?? (preserveMissing ? (existing?.description ?? null) : null),
      location: input.location ?? (preserveMissing ? (existing?.location ?? null) : null),
      is_all_day:
        input.startDate || input.startDateTime
          ? Boolean(input.startDate && !input.startDateTime)
          : preserveMissing
            ? Boolean(existing?.is_all_day)
            : false,
      start_time: startTime,
      end_time: endTime,
      start_date: input.startDate || (preserveMissing ? (existing?.start_date ?? null) : null),
      end_date: input.endDate || (preserveMissing ? (existing?.end_date ?? null) : null),
      status:
        status === 'tentative' ? 'tentative' : status === 'cancelled' ? 'cancelled' : 'confirmed',
      visibility:
        visibility === 'public'
          ? 'public'
          : visibility === 'private'
            ? 'private'
            : visibility === 'confidential'
              ? 'confidential'
              : 'default',
      recurrence_rule:
        input.recurrenceRule ?? (preserveMissing ? (existing?.recurrence_rule ?? null) : null),
      recurrence_raw: input.recurrenceRaw || (preserveMissing ? existing?.recurrence_raw : null),
      series_master_source_object_id:
        input.seriesMasterSourceObjectId ||
        (preserveMissing ? (existing?.series_master_source_object_id ?? null) : null),
      recurrence_id:
        input.recurrenceId || (preserveMissing ? (existing?.recurrence_id ?? null) : null),
      original_start_time: input.originalStartTime
        ? new Date(input.originalStartTime)
        : preserveMissing
          ? (existing?.original_start_time ?? null)
          : null,
      exdates: null,
      is_cancelled_instance: status === 'cancelled' && Boolean(input.seriesMasterSourceObjectId),
      conference: input.conference || (preserveMissing ? existing?.conference : null),
      source_etag: input.sourceEtag || (preserveMissing ? (existing?.source_etag ?? null) : null),
      source_last_modified_at: sourceLastModifiedAt,
      ingested_at: new Date(),
      last_synced_at: new Date(),
      updated_at: new Date(),
      deleted_at: input.deleted ? new Date() : null,
      sync_state: input.deleted ? 'tombstoned' : 'active',
      raw: preserveMissing ? mergeRawObjects(existing?.raw, input.raw) : input.raw || null,
    }

    const unchanged = !!existing && Object.entries(eventValues).every(([key, value]) => {
      if (['ingested_at', 'last_synced_at', 'updated_at', 'sync_state'].includes(key)) return true
      if (key === 'deleted_at') return Boolean(existing.deleted_at) === input.deleted || !input.deleted
      // DATE columns come back as Date objects while providers send day strings.
      if (key === 'start_date' || key === 'end_date')
        return calendarDay((existing as any)[key]) === calendarDay(value as Date | string | null)
      return syncValueEqual((existing as any)[key], value)
    })
    return { eventValues, unchanged }
  }

  private async upsertCalendarEvent(input: CalendarEventProjection): Promise<{ eventId: string; type: 'created' | 'updated' | 'unchanged' }> {
    const existing = (await this.db
      .selectFrom('calendar_event')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('source_provider', '=', input.provider)
      .where('source_account_id', '=', input.sourceAccountId)
      .where('source_object_id', '=', input.sourceObjectId)
      .executeTakeFirst()) as CalendarEventExistingRow | undefined

    const { eventValues, unchanged } = this.calendarProjection(input, existing)
    if (existing && unchanged) return { eventId: existing.id, type: 'unchanged' }

    // pg encodes JS arrays as PostgreSQL arrays, not JSON. Keep the decoded value for
    // unchanged comparison above, then bind the same JSON representation for insert/update.
    const persistedEventValues = {
      ...eventValues,
      recurrence_raw: eventValues.recurrence_raw == null ? null : JSON.stringify(eventValues.recurrence_raw),
    }
    const { ingested_at: _ingested, deleted_at: _deleted, sync_state: _syncState, ...eventUpdates } = persistedEventValues
    // Provider cancellation is an explicit deletion; ordinary upserts never restore a tombstone.
    if (existing && input.deleted) {
      await this.db.updateTable('calendar_event')
        .set({ ...eventUpdates, deleted_at: existing.deleted_at ?? new Date(), sync_state: 'tombstoned' })
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
        .where('source_account_id', '=', input.sourceAccountId).where('id', '=', existing.id).execute()
      return { eventId: existing.id, type: 'updated' }
    }

    const row = await this.db
      .insertInto('calendar_event')
      .values(persistedEventValues)
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'user_id',
            'source_provider',
            'source_account_id',
            'source_object_id',
          ])
          .doUpdateSet(eventUpdates)
      )
      .returning('id')
      .executeTakeFirstOrThrow()

    return {
      eventId: row.id,
      type: existing ? 'updated' : 'created',
    }
  }

  private async replaceCalendarAttendees(
    tenantId: string,
    calendarEventId: string,
    attendees: Array<{
      name: string | null
      email: string | null
      role: string | null
      responseStatus: string | null
      isOrganizer: boolean
      isSelf: boolean
    }>
  ): Promise<void> {
    await this.db
      .deleteFrom('calendar_attendee')
      .where('calendar_event_id', '=', calendarEventId)
      .execute()

    if (attendees.length === 0) {
      return
    }

    for (const attendee of attendees) {
      await this.db
        .insertInto('calendar_attendee')
        .values({
          id: randomUUID(),
          calendar_event_id: calendarEventId,
          name: attendee.name,
          email: attendee.email,
          role: attendee.role,
          response_status: attendee.responseStatus,
          is_organizer: attendee.isOrganizer,
          is_self: attendee.isSelf,
        })
        .onConflict((oc) =>
          oc.columns(['calendar_event_id', 'email']).doUpdateSet({
            name: attendee.name,
            role: attendee.role,
            response_status: attendee.responseStatus,
            is_organizer: attendee.isOrganizer,
            is_self: attendee.isSelf,
          })
        )
        .execute()
    }
  }

  private async upsertExternalContact(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'caldav'
    sourceAccountId: string
    sourceObjectId: string
    displayName: string | null
    givenName: string | null
    familyName: string | null
    orgName: string | null
    jobTitle: string | null
    emails: any[]
    phones: any[]
    addresses: any[]
    sourceEtag: string | null
    sourceLastModifiedAt: string | null
    deleted: boolean
    raw: any
  }): Promise<{ contactId: string; type: 'created' | 'updated' }> {
    const existing = await this.db
      .selectFrom('external_contact')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('source_provider', '=', input.provider)
      .where('source_account_id', '=', input.sourceAccountId)
      .where('source_object_id', '=', input.sourceObjectId)
      .executeTakeFirst()

    const values: any = {
      tenant_id: input.tenantId,
      user_id: input.userId,
      source_provider: input.provider,
      source_account_id: input.sourceAccountId,
      source_object_id: input.sourceObjectId,
      display_name: input.displayName,
      given_name: input.givenName,
      family_name: input.familyName,
      org_name: input.orgName,
      job_title: input.jobTitle,
      emails: asJsonb(input.emails || []),
      phones: asJsonb(input.phones || []),
      addresses: asJsonb(input.addresses || []),
      raw: asJsonb(input.raw || null),
      source_etag: input.sourceEtag,
      source_last_modified_at: input.sourceLastModifiedAt
        ? new Date(input.sourceLastModifiedAt)
        : null,
      ingested_at: new Date(),
      updated_at: new Date(),
      deleted_at: input.deleted ? new Date() : null,
      sync_state: input.deleted ? 'tombstoned' : 'active',
    }

    const row = await this.db
      .insertInto('external_contact')
      .values(values)
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'user_id',
            'source_provider',
            'source_account_id',
            'source_object_id',
          ])
          .doUpdateSet(values)
      )
      .returning('id')
      .executeTakeFirstOrThrow()

    return {
      contactId: row.id,
      type: existing ? 'updated' : 'created',
    }
  }

  private async syncContactPoints(
    tenantId: string,
    externalContactId: string,
    emails: any[],
    phones: any[]
  ): Promise<void> {
    await this.db
      .deleteFrom('external_contact_point_link')
      .where('external_contact_id', '=', externalContactId)
      .execute()

    const points = [
      ...emails
        .filter((e) => e?.value)
        .map((e) => ({
          type: 'email' as const,
          valueRaw: String(e.value),
          valueNorm: String(e.value).trim().toLowerCase(),
          isPrimary: Boolean(e.is_primary),
        })),
      ...phones
        .filter((p) => p?.value)
        .map((p) => ({
          type: 'phone' as const,
          valueRaw: String(p.value),
          valueNorm: String(p.value).replace(/\s+/g, ''),
          isPrimary: Boolean(p.is_primary),
        })),
    ]

    for (const point of points) {
      const cp = await this.db
        .insertInto('contact_point')
        .values({
          tenant_id: tenantId,
          type: point.type,
          value_norm: point.valueNorm,
          value_raw: point.valueRaw,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'type', 'value_norm']).doUpdateSet({
            value_raw: point.valueRaw,
          })
        )
        .returning('id')
        .executeTakeFirstOrThrow()

      await this.db
        .insertInto('external_contact_point_link')
        .values({
          external_contact_id: externalContactId,
          contact_point_id: cp.id,
          is_primary: point.isPrimary,
        })
        .onConflict((oc) =>
          oc.columns(['external_contact_id', 'contact_point_id']).doUpdateSet({
            is_primary: point.isPrimary,
          })
        )
        .execute()
    }
  }

  private async ensureEmailThread(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
    sourceAccountId: string
    sourceObjectId: string
    providerThreadId: string | null
    internetMessageId: string | null
    inReplyTo: string | null
    references: string[]
    participantEmails: string[]
    subjectNorm: string | null
    lastMessageAt: Date
  }): Promise<{ id: string }> {
    return emailThreadingService.resolveThread({
      tenantId: input.tenantId,
      userId: input.userId,
      provider: input.provider,
      sourceAccountId: input.sourceAccountId,
      legacySourceObjectId: input.sourceObjectId,
      providerThreadId: input.providerThreadId,
      internetMessageId: input.internetMessageId,
      inReplyTo: input.inReplyTo,
      references: input.references,
      subjectNormalized: input.subjectNorm,
      participantEmails: input.participantEmails,
      lastMessageAt: input.lastMessageAt,
    })
  }

  private async dispatchMailArrivals(
    tenantId: string, userId: string, messageIds: string[], _newRows: number,
  ): Promise<void> {
    if (messageIds.length === 0) return
    const threshold = createHeartbeatConfig(process.env as any).batchSizes.spam
    if (messageIds.length > threshold) return // Historical imports must not postpone fresh eligible arrivals.
    for (const messageId of messageIds) {
      try {
        const { dispatchImmediateEmail } = await import('../heartbeat/immediateEmailDispatch')
        await runAsTenantWorker(tenantId, userId, () => dispatchImmediateEmail({
          db: this.db, tenantId, messageId, lane: 'email.spam_scan',
        }))
      } catch {
        console.warn('[external-sync] immediate spam handoff unavailable; heartbeat will recover')
      }
    }
  }

  private async upsertEmailMessage(input: {
    imapTimings?: ImapSyncPhaseTimings
    immediateArrivals: string[]
    tenantId: string
    userId: string
    threadId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
    sourceAccountId: string
    sourceObjectId: string
    messageIdHeader: string | null
    providerThreadId?: string | null
    providerConversationId?: string | null
    inReplyTo: string | null
    references: string[]
    fromAddr: any
    toAddrs: any[]
    ccAddrs: any[]
    bccAddrs: any[]
    replyToAddrs: any[]
    subject: string
    snippet: string | null
    bodyText: string | null
    bodyHtml: string | null
    sentAt: Date | null
    receivedAt: Date | null
    direction: 'inbound' | 'outbound'
    folderRole?: string | null
    flags: Record<string, any>
    rawHeaders: any
    sourceEtag: string | null
    sourceLastModifiedAt: string | null
    deleted: boolean
    raw: any
    threadRefresh?: ThreadRefreshMode
  }): Promise<string> {
    let endPhase = input.imapTimings?.begin('normalise_attachments')
    try {
    const mailState = classifyProviderEmail(input)
    // SARA origin is an exact provider receipt, never inferred from a sender or mail content.
    if (mailState.messageKind === 'draft' && (input.provider === 'google' || input.provider === 'microsoft')) {
      const ownCopy = await sql<{ found: boolean }>`SELECT EXISTS (
        SELECT 1 FROM public.outbound_draft_request receipt
        WHERE receipt.tenant_id=${input.tenantId}::uuid AND receipt.user_id=${input.userId}::uuid
          AND receipt.result_snapshot->'mailbox_draft'->>'state'='created'
          AND receipt.result_snapshot->'mailbox_draft'->>'provider'=${input.provider}
          AND receipt.result_snapshot->'mailbox_draft'->>'account_id'=${input.sourceAccountId}
          AND CASE WHEN ${input.provider}='google'
            THEN receipt.result_snapshot->'mailbox_draft'->>'provider_version'=${input.sourceObjectId}
            ELSE receipt.result_snapshot->'mailbox_draft'->>'id'=${input.sourceObjectId} END
      ) AS found`.execute(this.db)
      if (ownCopy.rows[0]?.found) mailState.messageKind = 'sara_draft'
    }
    const isCorrespondence = mailState.messageKind === 'received' || mailState.messageKind === 'sent'
    const deleted = input.deleted || mailState.providerState === 'deleted'
    const direction = mailState.messageKind === 'received' ? 'inbound' : 'outbound'
    const subject = decodeHtmlEntities(input.subject)
    const snippet = input.snippet === null ? null : decodeHtmlEntities(input.snippet)
    const bodyText = input.bodyText === null ? null : decodeHtmlEntities(input.bodyText)
    // Import is independent of AI eligibility. A fresh save never makes historical mail new.
    const allowAiProcessing = isSourceAfterProcessingCutoff(input.receivedAt ?? input.sentAt)
    // Use the same current policy as the spam/enrichment workers, before arrival can enqueue AI work.
    const senderPolicy = mailState.messageKind === 'received'
      ? await runAsTenantWorker(input.tenantId, input.userId, () =>
          emailSenderPolicyService.resolvePolicyForSender({
            tenantId: input.tenantId,
            userId: input.userId,
            fromAddr: input.fromAddr,
          })
        )
      : null
    const hiddenForSara = senderPolicy?.action === 'deny'
    const flags = hiddenForSara && senderPolicy
      ? {
          ...input.flags,
          sender_policy: {
            action: senderPolicy.action,
            source: senderPolicy.source,
            reason: senderPolicy.reason,
            sender_email_norm: senderPolicy.sender_email_norm,
            domain_norm: senderPolicy.domain_norm,
            policy_id: senderPolicy.policy_id,
            policy_scope: senderPolicy.policy_scope,
            policy_selector: senderPolicy.policy_selector,
            checked_at: new Date().toISOString(),
          },
        }
      : input.flags
    const speakerContext = await emailMessageSpeakerViewService.loadOriginals({
      tenantId: input.tenantId, userId: input.userId, sourceAccountId: input.sourceAccountId,
      provider: input.provider, sourceObjectId: input.sourceObjectId, threadId: input.threadId,
      inReplyTo: input.inReplyTo, references: input.references, sentAt: input.sentAt, receivedAt: input.receivedAt,
      ingestedAt: !input.sentAt && !input.receivedAt ? new Date() : null,
    })
    const normalized = emailMessageNormalizationService.normalize({
      providerMessageId: input.sourceObjectId,
      providerThreadId: input.providerThreadId ?? null,
      providerConversationId: input.providerConversationId ?? null,
      internetMessageId: input.messageIdHeader,
      subject: input.subject,
      fromAddr: input.fromAddr,
      toAddrs: input.toAddrs,
      ccAddrs: input.ccAddrs,
      bccAddrs: input.bccAddrs,
      bodyText,
      bodyHtml: input.bodyHtml,
      sentAt: input.sentAt?.toISOString() ?? input.receivedAt?.toISOString() ?? null,
      originals: speakerContext.originals,
      rawHeaders: input.rawHeaders,
      flags: input.flags,
      importance: input.flags?.importance || null,
      hasAttachments: Boolean(input.flags?.has_attachments),
    })

    const speakerView = await emailMessageSpeakerViewService.project(
      input.tenantId, normalized.segmentation, speakerContext.addressRoles,
    )

    const values: any = {
      tenant_id: input.tenantId,
      user_id: input.userId,
      thread_id: input.threadId,
      source_provider: input.provider,
      source_account_id: input.sourceAccountId,
      source_object_id: input.sourceObjectId,
      provider_message_id: normalized.providerMessageId,
      provider_thread_id: normalized.providerThreadId,
      provider_conversation_id: normalized.providerConversationId,
      internet_message_id: normalized.internetMessageId,
      message_id_header: input.messageIdHeader,
      in_reply_to: input.inReplyTo,
      references: input.references,
      from_addr: asJsonb(input.fromAddr || null),
      from_email_norm: normalized.fromEmailNorm,
      from_name: normalized.fromName,
      to_addrs: asJsonb(input.toAddrs || []),
      to_emails_norm: asJsonb(normalized.toEmailsNorm),
      cc_addrs: asJsonb(input.ccAddrs || []),
      cc_emails_norm: asJsonb(normalized.ccEmailsNorm),
      bcc_addrs: asJsonb(input.bccAddrs || []),
      bcc_emails_norm: asJsonb(normalized.bccEmailsNorm),
      reply_to_addrs: asJsonb(input.replyToAddrs || []),
      subject_raw: normalized.subjectRaw,
      subject_normalized:
        normalized.subjectNormalized === null
          ? null
          : decodeHtmlEntities(normalized.subjectNormalized),
      subject,
      snippet,
      body_text: bodyText,
      body_html: input.bodyHtml,
      body_clean_text: normalized.bodyCleanText,
      body_hash: normalized.bodyHash,
      has_attachments: normalized.hasAttachments,
      importance: normalized.importance,
      is_auto_generated: normalized.isAutoGenerated,
      signature_removed: normalized.signatureRemoved,
      quoted_text_removed: normalized.quotedTextRemoved,
      language: normalized.language,
      sent_at: input.sentAt,
      received_at: input.receivedAt,
      direction,
      message_kind: mailState.messageKind,
      provider_state: deleted ? 'deleted' : mailState.providerState,
      folder_role: mailState.folderRole,
      provider_flags: asJsonb(providerEmailFlags(input.flags)),
      flags: asJsonb(flags || {}),
      raw_headers: asJsonb(input.rawHeaders || null),
      source_etag: input.sourceEtag,
      source_last_modified_at: input.sourceLastModifiedAt
        ? new Date(input.sourceLastModifiedAt)
        : null,
      ingested_at: new Date(),
      last_synced_at: new Date(),
      updated_at: new Date(),
      deleted_at: deleted ? new Date() : null,
      sync_state: deleted ? 'tombstoned' : 'active',
      raw: input.raw,
    }

    endPhase?.()
    endPhase = input.imapTimings?.begin('upsert')
    const row = await emailMessageSync.persistSyncedEmailMessage(input.tenantId, values, input.raw, input.flags, mailState.messageKind, speakerView)

    try {
      if (await offloadEmailMessageRaw(this.db, input.tenantId, row.id)) {
        await releaseEmailMessageRaw(this.db, input.tenantId, row.id)
      }
    } catch (error) {
      // The committed cold payload remains intact unless upload and read-back both succeeded.
      console.warn('email.raw_offload_failed', {
        tenantId: input.tenantId,
        emailMessageId: row.id,
        error: error instanceof Error && error.message.startsWith('EMAIL_RAW_')
          ? error.message : 'EMAIL_RAW_OFFLOAD_FAILED',
      })
    }

    if (deleted) await this.tombstoneEmailMessage({
      tenantId: input.tenantId, userId: input.userId, provider: input.provider,
      sourceAccountId: input.sourceAccountId, sourceObjectId: input.sourceObjectId,
    })

    // A sent provider row is definitive only for a matching RFC Message-ID in this same mailbox.
    // Draft rows remain as reversible provenance, excluded everywhere by the shared predicate.
    if (mailState.messageKind === 'sent' && input.messageIdHeader && !deleted) {
      await emailMessageSync.supersedeDraftCopies(input,row)
    }

    if (['draft','sara_draft'].includes(mailState.messageKind) && input.messageIdHeader && !deleted) {
      const sent = await emailMessageSync.readSentDraftSuccessor(input,row)
      if (sent) await emailMessageSync.supersedeSyncedDraft(input,row,sent)
    }

    if (row.inserted === true && mailState.messageKind === 'received' && !deleted && !hiddenForSara && allowAiProcessing) {
      input.immediateArrivals.push(row.id)
    }

    endPhase?.()
    endPhase = input.imapTimings?.begin('per_message_jobs')
    // PLG-L04: a newly inserted inbound message may report a website problem (fire and forget).
    try {
      if (isCorrespondence && !hiddenForSara && allowAiProcessing) devControlEmailReportHook().notify({
        tenantId: input.tenantId,
        emailMessageId: row.id,
        inserted: row.inserted === true,
        direction,
        deleted,
        receivedAt: input.receivedAt,
        bodyText: input.bodyText,
        bodyHtml: input.bodyHtml,
      })
    } catch (error) {
      console.warn('[dev-control-email-report] hook unavailable', {
        error: error instanceof Error ? error.name : 'unknown',
      })
    }

    await this.db
      .updateTable('email_thread')
      .set({ updated_at: new Date() })
      .where('id', '=', input.threadId)
      .execute()

    if (input.threadRefresh !== 'defer') {
      await emailThreadingService.refreshThreadState({
        tenantId: input.tenantId,
        threadId: input.threadId,
      })
    }

    if (
      row.inserted === true &&
      isCorrespondence &&
      !deleted &&
      !hiddenForSara &&
      allowAiProcessing
    ) {
      try {
        // Lazy import avoids adding a module-initialization cycle through AssetService.
        const { ensurePreparedRetrievalArrival } =
          await import('./prepared-work/PreparedRetrievalPipelineService')
        await runAsTenantWorker(input.tenantId, input.userId, () =>
          ensurePreparedRetrievalArrival({
            tenantId: input.tenantId,
            userId: input.userId,
            objectType: 'email_message',
            objectId: row.id,
          })
        )
      } catch {
        // Mail persistence is authoritative; an unavailable retrieval producer must not repeat sync.
        console.warn('[external-sync] retrieval arrival unavailable', {
          code: 'RETRIEVAL_ARRIVAL_UNAVAILABLE',
        })
      }
    }

    if (direction === 'outbound' && isCorrespondence && !deleted && !hiddenForSara && allowAiProcessing) {
      try {
        const { recordOutboundMailVerdict } = await import('./email-index/EmailVerdict')
        await runAsTenantWorker(input.tenantId, input.userId, () => recordOutboundMailVerdict(this.db, {
          tenantId: input.tenantId, userId: input.userId, messageId: row.id,
        }, { refreshThread: true }))
      } catch {
        console.warn('[external-sync] outbound email verdict unavailable')
      }
    }

    return row.id
    } finally { endPhase?.() }
  }

  private async syncEmailAttachments(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
    sourceAccountId: string
    emailMessageId: string
    providerMessageId: string
    sourceArrivedAt: Date | null
    downloadFiles?: boolean
    maxBytes?: number | null
    attachments: Array<{
      sourceObjectId: string
      filename: string | null
      mimeType: string | null
      sizeBytes: number | null
      isInline: boolean
      contentId: string | null
      disposition: string | null
      providerPartId: string | null
      providerAttachmentId: string | null
      fetchHint: Record<string, any>
      raw: any
    }>
  }): Promise<AttachmentSyncResult> {
    const correspondence = input.attachments.length === 0 ? null : await emailMessageSync.readAttachmentMessageIdentity(input)
    const allowAiProcessing = isSourceAfterProcessingCutoff(input.sourceArrivedAt)
    const shouldDownloadFiles = input.downloadFiles !== false
    const result: AttachmentSyncResult = {
      metadataCount: input.attachments.length,
      ingestQueued: 0,
      skippedFiles: 0,
      failedFiles: 0,
    }
    const syncAttachment = async (attachment: typeof input.attachments[number]) => {
      const oversized =
        shouldDownloadFiles &&
        input.maxBytes &&
        attachment.sizeBytes != null &&
        attachment.sizeBytes > input.maxBytes
      const skipReason = !correspondence
        ? 'Keine Korrespondenz: Für Entwürfe und gelöschte Mails werden nur Anhang-Metadaten gespiegelt.'
        : !shouldDownloadFiles
        ? 'Attachment file download disabled for this import; metadata was imported only.'
        : oversized
          ? `Attachment size ${attachment.sizeBytes} exceeds configured limit ${input.maxBytes}.`
          : null
      const ingestStatus = skipReason ? 'skipped' : 'pending'
      if (skipReason) {
        result.skippedFiles += 1
      }
      const row = await upsertEmailAttachmentIdentity(this.db, {
        tenant_id: input.tenantId,
        user_id: input.userId,
        email_message_id: input.emailMessageId,
        source_provider: input.provider,
        source_account_id: input.sourceAccountId,
        source_object_id: attachment.sourceObjectId,
        filename: attachment.filename,
        mime_type: attachment.mimeType,
        size_bytes: attachment.sizeBytes,
        dam_ingest_status: ingestStatus,
        dam_error: skipReason ? asJsonb({ message: skipReason }) : null,
        is_inline: attachment.isInline,
        content_id: attachment.contentId,
        disposition:
          attachment.disposition === 'inline'
            ? 'inline'
            : attachment.disposition === 'attachment'
              ? 'attachment'
              : null,
        provider_part_id: attachment.providerPartId,
        sync_state: 'active',
        raw: asJsonb(attachment.raw || null),
      })

      await this.db
        .insertInto('email_attachment_source')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          email_attachment_id: row.id,
          source_provider: input.provider,
          source_account_id: input.sourceAccountId,
          provider_message_id: input.providerMessageId,
          provider_attachment_id:
            attachment.providerAttachmentId ||
            attachment.providerPartId ||
            attachment.sourceObjectId,
          fetch_hint: asJsonb(attachment.fetchHint || {}),
        })
        .onConflict((oc) =>
          oc.columns(['email_attachment_id']).doUpdateSet({
            provider_message_id: input.providerMessageId,
            provider_attachment_id:
              attachment.providerAttachmentId ||
              attachment.providerPartId ||
              attachment.sourceObjectId,
            fetch_hint: asJsonb(attachment.fetchHint || {}),
          })
        )
        .execute()

      if (skipReason) {
        return
      }

      try {
        const ingest = await runAsTenantWorker(input.tenantId, input.userId, () =>
          assetService.prepareEmailAttachmentIngest({
            tenant_id: input.tenantId,
            user_id: input.userId,
            email_attachment_id: row.id,
            email_message_id: input.emailMessageId,
            filename: attachment.filename,
            mime: attachment.mimeType,
            size_bytes: attachment.sizeBytes,
            source_provider: input.provider,
            source_account_id: input.sourceAccountId,
            source_object_id: attachment.sourceObjectId,
            provider_message_id: input.providerMessageId,
            provider_attachment_id:
              attachment.providerAttachmentId ||
              attachment.providerPartId ||
              attachment.sourceObjectId,
          })
        )
        if (allowAiProcessing) await runAsTenantWorker(input.tenantId, input.userId, () =>
          preparedObjectRegistrationService.registerEmailDerivedAssetById(
            input.tenantId,
            ingest.asset_id
          )
        )
        result.ingestQueued += 1
      } catch (error: any) {
        result.failedFiles += 1
        await this.db
          .updateTable('email_attachment')
          .set({
            dam_ingest_status: 'failed',
            dam_error: {
              message: error?.message || String(error),
            },
            updated_at: new Date(),
          })
          .where('id', '=', row.id)
          .execute()
      }
    }
    // Drain each batch before propagating a failure or advancing to the next mail.
    const concurrency = input.provider === 'mail_import' ? 3 : 1
    for (let offset = 0; offset < input.attachments.length; offset += concurrency) {
      const batch = await Promise.allSettled(
        input.attachments.slice(offset, offset + concurrency).map(syncAttachment),
      )
      for (const outcome of batch) {
        if (outcome.status === 'rejected') throw outcome.reason
      }
    }
    return result
  }

  private async retryFailedEmailAttachmentIngest(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara'
    sourceAccountId: string
    maxBytes?: number | null
    limit?: number
  }): Promise<AttachmentRepairResult> {
    const result: AttachmentRepairResult = {
      attempted: 0,
      queued: 0,
      skippedFiles: 0,
      failedFiles: 0,
    }
    const maxBytes = input.maxBytes || 25 * 1024 * 1024
    const rows: Array<Awaited<ReturnType<typeof emailMessageSync.readFailedAttachmentMessagesPage>>['rows'][number]> = []
    let after: string | null = null
    const limit = Math.max(1, Math.min(input.limit || 10000, 10000))
    do {
      const page = await emailMessageSync.readFailedAttachmentMessagesPage(input, after, Math.min(500, limit - rows.length))
      rows.push(...page.rows)
      after = page.next
    } while (after && rows.length < limit)

    for (const row of rows) {
      result.attempted += 1
      if (row.size_bytes != null && row.size_bytes > maxBytes) {
        result.skippedFiles += 1
        await this.db
          .updateTable('email_attachment')
          .set({
            dam_ingest_status: 'skipped',
            dam_error: asJsonb({
              message: `Attachment size ${row.size_bytes} exceeds configured limit ${maxBytes}.`,
            }),
            updated_at: new Date(),
          })
          .where('id', '=', row.email_attachment_id)
          .execute()
        continue
      }

      try {
        const ingest = await runAsTenantWorker(input.tenantId, input.userId, () =>
          assetService.prepareEmailAttachmentIngest({
            tenant_id: input.tenantId,
            user_id: input.userId,
            email_attachment_id: row.email_attachment_id,
            email_message_id: row.email_message_id,
            filename: row.filename,
            mime: row.mime_type,
            size_bytes: row.size_bytes,
            source_provider: row.source_provider,
            source_account_id: row.source_account_id,
            source_object_id: row.source_object_id,
            provider_message_id: row.provider_message_id,
            provider_attachment_id: row.provider_attachment_id,
          })
        )
        await runAsTenantWorker(input.tenantId, input.userId, () =>
          preparedObjectRegistrationService.registerEmailDerivedAssetById(
            input.tenantId,
            ingest.asset_id
          )
        )
        result.queued += 1
      } catch (error: any) {
        result.failedFiles += 1
        await this.db
          .updateTable('email_attachment')
          .set({
            dam_ingest_status: 'failed',
            dam_error: asJsonb({
              message: error?.message || String(error),
            }),
            updated_at: new Date(),
          })
          .where('id', '=', row.email_attachment_id)
          .execute()
      }
    }

    return result
  }

  private resolveDirection(
    fromEmail: string | null,
    accountEmail: string | null
  ): 'inbound' | 'outbound' {
    if (!fromEmail || !accountEmail) {
      return 'inbound'
    }

    return fromEmail.toLowerCase() === accountEmail.toLowerCase() ? 'outbound' : 'inbound'
  }
}

export const externalSyncService = new ExternalSyncService()
