import type { ActivityDestination } from '@sara/contracts/src/activity-intelligence'
import { activityDestinationEventType } from '@sara/contracts/src/activity-destination-types'
import { useEffect } from 'react'
import { ActivityDurationTracker } from './duration'
import { getCurrentRoute, safeUuid, trackEvent, trackEventForSession } from './index'
import type { ActivitySession } from './session'

const IDLE_THRESHOLD_MS = 90_000

export function useActivityDestination(destination: ActivityDestination | null): void {
  useEffect(() => {
    if (!destination) return
    return acquireActivityDestination(destination)
  }, [
    destination?.canonicalHref,
    destination?.objectId,
    destination?.objectTitle,
    destination?.objectType,
    destination?.parentObjectId,
    destination?.parentObjectType,
    destination?.surface,
  ])
}

interface DestinationVisit {
  destination: ActivityDestination
  route: string | null
  visitId: string
  timer: ActivityDurationTracker
  ownerToken: symbol
}

let current: DestinationVisit | null = null
let releaseTimer: ReturnType<typeof setTimeout> | null = null
const destinationListeners = new Set<() => void>()

export function getActiveActivityDestination(): ActivityDestination | null {
  return current?.destination ?? null
}

export function subscribeToActivityDestination(listener: () => void): () => void {
  destinationListeners.add(listener)
  return () => destinationListeners.delete(listener)
}

function notifyDestinationListeners(): void {
  destinationListeners.forEach((listener) => listener())
}

function identity(destination: ActivityDestination): string {
  return `${destination.objectType}:${destination.objectId}`
}

function emitOpen(visit: DestinationVisit, session?: ActivitySession): void {
  const { destination } = visit
  const input = {
    eventType: activityDestinationEventType(destination.objectType, 'opened'),
    action: 'opened',
    result: 'success' as const,
    surface: destination.surface,
    route: visit.route,
    destinationHref: destination.canonicalHref,
    visitId: visit.visitId,
    objectType: destination.objectType,
    objectId: destination.objectId,
    objectTitle: destination.objectTitle ?? null,
    parentObjectType: destination.parentObjectType ?? null,
    parentObjectId: destination.parentObjectId ?? null,
  }
  if (session) trackEventForSession(input, session)
  else trackEvent(input)
}

function open(
  destination: ActivityDestination,
  ownerToken: symbol,
  session?: ActivitySession
): void {
  current = {
    destination,
    route: getCurrentRoute(),
    visitId: safeUuid(),
    timer: new ActivityDurationTracker(Date.now(), IDLE_THRESHOLD_MS),
    ownerToken,
  }
  notifyDestinationListeners()
  emitOpen(current, session)
}

export function closeActivityDestination(reason: string, session?: ActivitySession): void {
  if (!current) return
  const closing = current
  current = null
  notifyDestinationListeners()
  const duration = closing.timer.snapshot(Date.now())
  const { destination } = closing
  const input = {
    eventType: activityDestinationEventType(destination.objectType, 'closed'),
    action: 'closed',
    result: 'success' as const,
    surface: destination.surface,
    route: closing.route,
    destinationHref: destination.canonicalHref,
    visitId: closing.visitId,
    objectType: destination.objectType,
    objectId: destination.objectId,
    objectTitle: destination.objectTitle ?? null,
    parentObjectType: destination.parentObjectType ?? null,
    parentObjectId: destination.parentObjectId ?? null,
    durationMs: duration.durationMs,
    metadata: {
      close_reason: reason,
      active_duration_ms: duration.activeDurationMs,
      idle_duration_ms: duration.idleDurationMs,
      wall_duration_ms: duration.wallDurationMs,
    },
    critical: true,
  }
  if (session) trackEventForSession(input, session)
  else trackEvent(input)
}

export function acquireActivityDestination(destination: ActivityDestination): () => void {
  const ownerToken = Symbol('activity-destination-owner')
  if (releaseTimer) {
    clearTimeout(releaseTimer)
    releaseTimer = null
  }

  if (!current || identity(current.destination) !== identity(destination)) {
    closeActivityDestination('object_switch')
    open(destination, ownerToken)
  } else {
    current.destination = destination
    current.ownerToken = ownerToken
    notifyDestinationListeners()
  }

  return () => {
    releaseTimer = setTimeout(() => {
      releaseTimer = null
      if (current?.ownerToken === ownerToken) closeActivityDestination('surface_leave')
    }, 0)
  }
}

export function markDestinationActivity(now: number): void {
  current?.timer.markActivity(now)
}

export function setDestinationVisibility(visible: boolean, now: number): void {
  if (visible) current?.timer.show(now)
  else current?.timer.hide(now)
}

export function closeDestinationForSessionRollover(
  previous: ActivitySession
): ActivityDestination | null {
  const destination = current?.destination ?? null
  closeActivityDestination('session_rollover', previous)
  return destination
}

export function reopenDestinationAfterSessionRollover(
  destination: ActivityDestination | null,
  next: ActivitySession
): void {
  if (destination) open(destination, Symbol('activity-destination-session-owner'), next)
}
