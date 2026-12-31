import type { ActivitySession } from './session'
import { ActivityDurationTracker } from './duration'
import { getCurrentRoute, trackEvent, trackEventForSession } from './index'

const IDLE_THRESHOLD_MS = 90_000

interface SurfaceVisit {
  name: string
  route: string | null
  timer: ActivityDurationTracker
}

let current: SurfaceVisit | null = null
let releaseTimer: ReturnType<typeof setTimeout> | null = null

function open(name: string, route = getCurrentRoute(), session?: ActivitySession): void {
  const now = Date.now()
  current = { name, route, timer: new ActivityDurationTracker(now, IDLE_THRESHOLD_MS) }
  const input = {
    eventType: 'surface.opened',
    action: 'opened',
    result: 'success' as const,
    surface: name,
    route,
  }
  if (session) trackEventForSession(input, session)
  else trackEvent(input)
}

export function closeActivitySurface(reason: string, session?: ActivitySession): void {
  if (!current) return
  const closing = current
  current = null
  const duration = closing.timer.snapshot(Date.now())
  const input = {
    eventType: 'surface.closed',
    action: 'closed',
    result: 'success' as const,
    surface: closing.name,
    route: closing.route,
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

export function acquireActivitySurface(name: string): () => void {
  if (releaseTimer) {
    clearTimeout(releaseTimer)
    releaseTimer = null
  }
  if (current?.name !== name) {
    closeActivitySurface('surface_leave')
    open(name)
  }

  return () => {
    releaseTimer = setTimeout(() => {
      releaseTimer = null
      if (current?.name === name) closeActivitySurface('surface_leave')
    }, 0)
  }
}

export function markSurfaceActivity(now: number): void {
  current?.timer.markActivity(now)
}

export function setSurfaceVisibility(visible: boolean, now: number): void {
  if (visible) current?.timer.show(now)
  else current?.timer.hide(now)
}

export function closeSurfaceForSessionRollover(previous: ActivitySession): string | null {
  const name = current?.name ?? null
  closeActivitySurface('session_rollover', previous)
  return name
}

export function reopenSurfaceAfterSessionRollover(
  name: string | null,
  next: ActivitySession
): void {
  if (name) open(name, getCurrentRoute(), next)
}
