'use client'

import { isSyntheticBrowser } from './storage'
import { createDurableActivityQueue } from './queue'
import { sanitizeActivityMetadata, sanitizeActivityRoute } from './privacy'
import {
  ActivitySessionManager,
  type ActivitySession,
  type ActivitySessionTransition,
} from './session'

export type ActivityResult =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'ignored'
  | 'accepted'
  | 'rejected'
  | 'snoozed'
  | 'unknown'

export interface TrackEventInput {
  eventType: string
  action: string
  result?: ActivityResult
  objectType?: string | null
  objectId?: string | null
  objectTitle?: string | null
  parentObjectType?: string | null
  parentObjectId?: string | null
  surface?: string | null
  route?: string | null
  destinationHref?: string | null
  visitId?: string | null
  entryPoint?: string | null
  referrerSurface?: string | null
  durationMs?: number | null
  metadata?: Record<string, unknown>
  critical?: boolean
}

interface SessionLifecycleOwner {
  closeForSessionRollover(previous: ActivitySession): void
  reopenAfterSessionRollover(next: ActivitySession): void
}

const FLUSH_INTERVAL_MS = 5_000
let flushTimer: ReturnType<typeof setInterval> | null = null
let sessionLifecycleOwner: SessionLifecycleOwner | null = null

export function isBrowser(): boolean {
  return typeof window !== 'undefined'
}

export function safeUuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `00000000-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`
}

function sessionStorageOrNull(): Storage | null {
  if (!isBrowser() || isSyntheticBrowser()) return null
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

const sessionManager = new ActivitySessionManager(sessionStorageOrNull(), safeUuid)

export function getDeviceId(): string {
  if (!isBrowser()) return safeUuid()
  const key = 'sara.activity.device_id'
  try {
    const existing = window.localStorage.getItem(key)
    if (existing) return existing
    const next = safeUuid()
    window.localStorage.setItem(key, next)
    return next
  } catch {
    return safeUuid()
  }
}

export function getCurrentRoute(): string | null {
  if (!isBrowser()) return null
  return sanitizeActivityRoute(`${window.location.pathname}${window.location.search}`)
}

export function getTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

export function surfaceFromPath(pathname: string): string {
  if (pathname === '/') return 'today'
  if (pathname.startsWith('/chat')) return 'chat'
  if (pathname.startsWith('/tasks')) return 'tasks'
  if (pathname.startsWith('/notes')) return 'notes'
  if (pathname.startsWith('/contacts')) return 'contacts'
  if (pathname.startsWith('/companies')) return 'companies'
  if (/^\/hats\/[^/]+\/initiatives(?:\/|$)/.test(pathname)) return 'initiatives'
  if (pathname.startsWith('/initiatives')) return 'initiatives'
  if (pathname.startsWith('/calendar')) return 'calendar'
  if (pathname.startsWith('/approvals')) return 'approvals'
  if (pathname.startsWith('/settings')) return 'settings'
  if (pathname.startsWith('/emails')) return 'email'
  return pathname.split('/').filter(Boolean)[0] || 'app'
}

function isTrackingDebugEnabled(): boolean {
  if (process.env.NODE_ENV === 'development') return true
  if (!isBrowser()) return false
  try {
    return window.localStorage.getItem('sara.activity.debug') === '1'
  } catch {
    return false
  }
}

export function debugLog(message: string, details?: unknown): void {
  if (isTrackingDebugEnabled()) console.info(`[SARA Tracking] ${message}`, details ?? '')
}

export function debugWarn(message: string, details?: unknown): void {
  if (isTrackingDebugEnabled()) console.warn(`[SARA Tracking Warning] ${message}`, details ?? '')
}

const durableQueue = createDurableActivityQueue(debugWarn)

/** Whose events these are, as Auth names the account. */
export function setActivityPerson(accountId: string): void {
  durableQueue.setPerson(accountId)
}

/** At the end of a session: nothing of it stays in this browser. */
export async function discardActivityEvents(): Promise<void> {
  if (isBrowser()) await durableQueue.discard()
}

function toActivityPayload(input: TrackEventInput, session: ActivitySession, now: number) {
  const route = sanitizeActivityRoute(input.route ?? getCurrentRoute())
  return {
    client_event_id: safeUuid(),
    visit_id: input.visitId ?? null,
    timezone: getTimezone(),
    destination_href: sanitizeActivityRoute(input.destinationHref),
    event_type: input.eventType,
    event_version: 1,
    occurred_at: new Date(now).toISOString(),
    action: input.action,
    result: input.result ?? 'unknown',
    context: {
      route,
      surface: input.surface ?? (route ? surfaceFromPath(route.split('?')[0] || '/') : null),
      entry_point: input.entryPoint ?? null,
      referrer_surface: input.referrerSurface ?? null,
    },
    object: {
      object_type: input.objectType ?? null,
      object_id: input.objectId ?? null,
      object_title: input.objectTitle?.trim().slice(0, 280) || null,
      parent_object_type: input.parentObjectType ?? null,
      parent_object_id: input.parentObjectId ?? null,
    },
    session: {
      session_id: session.id,
      device_id: getDeviceId(),
      client: 'web',
      app_version: process.env.NEXT_PUBLIC_APP_VERSION || 'web',
    },
    duration_ms: input.durationMs ?? null,
    metadata: sanitizeActivityMetadata(input.metadata),
    __retry_count: 0,
    __critical: Boolean(input.critical),
  }
}

function enqueueWithSession(
  input: TrackEventInput,
  session: ActivitySession,
  now = Date.now()
): void {
  if (isSyntheticBrowser()) return
  durableQueue.enqueue(toActivityPayload(input, session, now))
  if (input.critical) void durableQueue.flush()
}

function announceSession(session: ActivitySession, now = Date.now()): void {
  if (sessionManager.isAnnounced(session.id)) return
  sessionManager.markAnnounced(session.id)
  enqueueWithSession(
    {
      eventType: 'session.started',
      action: 'started',
      result: 'success',
      surface: isBrowser() ? surfaceFromPath(window.location.pathname) : null,
      route: getCurrentRoute(),
      metadata: {
        user_agent_family:
          typeof navigator !== 'undefined' && navigator.userAgent.includes('Mobile')
            ? 'mobile'
            : 'desktop',
      },
    },
    session,
    now
  )
}

export function trackEvent(input: TrackEventInput): void {
  if (!isBrowser() || isSyntheticBrowser()) return
  try {
    const now = Date.now()
    const session = sessionManager.ensure(now)
    announceSession(session, now)
    enqueueWithSession(input, session, now)
    ensureActivityTracking()
  } catch (error) {
    debugWarn('failed to enqueue event', error)
  }
}

export function trackEventForSession(input: TrackEventInput, session: ActivitySession): void {
  if (!isBrowser() || isSyntheticBrowser()) return
  enqueueWithSession(input, session)
}

export function trackEventsBatch(events: TrackEventInput[]): void {
  for (const event of events) trackEvent(event)
}

export async function flushActivityEvents(): Promise<void> {
  if (!isBrowser() || isSyntheticBrowser()) return
  await durableQueue.flush()
}

export function registerSessionLifecycleOwner(owner: SessionLifecycleOwner): () => void {
  sessionLifecycleOwner = owner
  return () => {
    if (sessionLifecycleOwner === owner) sessionLifecycleOwner = null
  }
}

function closeAndStartSession(transition: ActivitySessionTransition, now: number): void {
  sessionLifecycleOwner?.closeForSessionRollover(transition.previous)
  enqueueWithSession(
    {
      eventType: 'session.ended',
      action: 'ended',
      result: 'success',
      durationMs: Math.max(0, now - transition.previous.startedAt),
      metadata: { reason: 'session_rollover' },
      critical: true,
    },
    transition.previous,
    now
  )
  announceSession(transition.next, now)
  sessionLifecycleOwner?.reopenAfterSessionRollover(transition.next)
}

export function markUserActivity(now = Date.now()): void {
  if (isSyntheticBrowser()) return
  const transition = sessionManager.markActivity(now)
  if (transition) closeAndStartSession(transition, now)
}

export function ensureActivityTracking(): void {
  if (!isBrowser() || isSyntheticBrowser()) return
  const now = Date.now()
  announceSession(sessionManager.ensure(now), now)
  void durableQueue.restore()
  if (!flushTimer) {
    flushTimer = setInterval(() => void flushActivityEvents(), FLUSH_INTERVAL_MS)
  }
}

export function endActivitySession(reason: string): void {
  if (!isBrowser() || isSyntheticBrowser()) return
  const now = Date.now()
  const session = sessionManager.ensure(now)
  enqueueWithSession(
    {
      eventType: 'session.ended',
      action: 'ended',
      result: 'success',
      durationMs: Math.max(0, now - session.startedAt),
      metadata: { reason, active_age_ms: Math.max(0, now - session.lastActivityAt) },
      critical: true,
    },
    session,
    now
  )
}

type TrackableTask = {
  id: string
  title?: string | null
  status?: string | null
  priority?: string | null
  board_id?: string | null
  goal_id?: string | null
  project_id?: string | null
  initiative_id?: string | null
}

function taskParent(task: TrackableTask) {
  if (task.goal_id) return { parentObjectType: 'goal', parentObjectId: task.goal_id }
  if (task.initiative_id)
    return { parentObjectType: 'initiative', parentObjectId: task.initiative_id }
  if (task.project_id) return { parentObjectType: 'project', parentObjectId: task.project_id }
  if (task.board_id) return { parentObjectType: 'task_board', parentObjectId: task.board_id }
  return { parentObjectType: null, parentObjectId: null }
}

export function trackTaskCompletedAttempt(task: TrackableTask, surface = 'tasks'): void {
  trackEvent({
    eventType: 'task_complete_button.clicked',
    action: 'clicked',
    result: 'success',
    surface,
    objectType: 'task',
    objectId: task.id,
    objectTitle: task.title ?? null,
    ...taskParent(task),
    metadata: { status_before: task.status ?? null, priority: task.priority ?? null },
  })
}

export function trackTodoCaptured(rawText: string, source: string, surface?: string): void {
  trackEvent({
    eventType: 'todo.captured',
    action: 'captured',
    result: 'success',
    surface: surface ?? null,
    metadata: { raw_text_length: rawText.length, capture_source: source },
  })
}

export function trackSaraSuggestionAccepted(input: {
  suggestionId: string
  suggestionType: string
  relatedObjectType?: string | null
  relatedObjectId?: string | null
}): void {
  trackEvent({
    eventType: 'sara.suggestion.accepted',
    action: 'accepted',
    result: 'accepted',
    objectType: 'sara_suggestion',
    objectId: input.suggestionId,
    metadata: {
      suggestion_type: input.suggestionType,
      related_object_type: input.relatedObjectType ?? null,
      related_object_id: input.relatedObjectId ?? null,
    },
    critical: true,
  })
}

export function trackSaraSuggestionRejected(input: {
  suggestionId: string
  suggestionType: string
  rejectionReason?: string | null
}): void {
  trackEvent({
    eventType: 'sara.suggestion.rejected',
    action: 'rejected',
    result: 'rejected',
    objectType: 'sara_suggestion',
    objectId: input.suggestionId,
    metadata: {
      suggestion_type: input.suggestionType,
      rejection_reason: input.rejectionReason ?? 'unknown',
    },
    critical: true,
  })
}
