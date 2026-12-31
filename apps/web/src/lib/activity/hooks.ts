'use client'

import { useEffect, useRef, useState } from 'react'
import { trackEvent, type TrackEventInput } from './index'

const DEFAULT_IDLE_THRESHOLD_MS = 90_000
const ACTIVE_EVENTS = ['pointerdown', 'keydown', 'click', 'touchstart', 'scroll'] as const

export interface ActiveDurationSnapshot {
  totalDurationMs: number
  activeDurationMs: number
  idleDurationMs: number
  isCurrentlyActive: boolean
}

export function useActiveDuration(idleThresholdMs = DEFAULT_IDLE_THRESHOLD_MS) {
  const startedAtRef = useRef(Date.now())
  const lastActiveAtRef = useRef(Date.now())
  const activeMsRef = useRef(0)
  const idleMsRef = useRef(0)
  const [snapshot, setSnapshot] = useState<ActiveDurationSnapshot>({
    totalDurationMs: 0,
    activeDurationMs: 0,
    idleDurationMs: 0,
    isCurrentlyActive: true,
  })

  useEffect(() => {
    const publish = () => {
      setSnapshot({
        totalDurationMs: Date.now() - startedAtRef.current,
        activeDurationMs: activeMsRef.current,
        idleDurationMs: idleMsRef.current,
        isCurrentlyActive:
          document.visibilityState !== 'hidden' &&
          Date.now() - lastActiveAtRef.current <= idleThresholdMs,
      })
    }

    const onActivity = () => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      const gap = now - lastActiveAtRef.current
      if (gap <= idleThresholdMs) activeMsRef.current += gap
      else idleMsRef.current += gap
      lastActiveAtRef.current = now
      publish()
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        const now = Date.now()
        const gap = now - lastActiveAtRef.current
        if (gap <= idleThresholdMs) activeMsRef.current += gap
        else idleMsRef.current += gap
      }
      lastActiveAtRef.current = Date.now()
      publish()
    }

    for (const eventName of ACTIVE_EVENTS) {
      window.addEventListener(eventName, onActivity, { passive: true })
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    const interval = window.setInterval(publish, 5_000)

    return () => {
      for (const eventName of ACTIVE_EVENTS) {
        window.removeEventListener(eventName, onActivity)
      }
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.clearInterval(interval)
    }
  }, [idleThresholdMs])

  return snapshot
}

export function useTrackSurface(
  input: Pick<
    TrackEventInput,
    | 'surface'
    | 'objectType'
    | 'objectId'
    | 'objectTitle'
    | 'parentObjectType'
    | 'parentObjectId'
    | 'entryPoint'
    | 'referrerSurface'
  > & { route?: string | null }
) {
  const openedAtRef = useRef(Date.now())
  const activeDuration = useActiveDuration()
  const activeDurationRef = useRef(activeDuration)

  useEffect(() => {
    activeDurationRef.current = activeDuration
  }, [activeDuration])

  useEffect(() => {
    openedAtRef.current = Date.now()
    trackEvent({
      eventType: 'surface.opened',
      action: 'opened',
      result: 'success',
      ...input,
    })

    return () => {
      trackEvent({
        eventType: 'surface.closed',
        action: 'closed',
        result: 'success',
        durationMs: Date.now() - openedAtRef.current,
        metadata: {
          active_duration_ms: activeDurationRef.current.activeDurationMs,
          idle_duration_ms: activeDurationRef.current.idleDurationMs,
        },
        critical: true,
        ...input,
      })
    }
  }, [
    input.entryPoint,
    input.objectId,
    input.objectTitle,
    input.objectType,
    input.parentObjectId,
    input.parentObjectType,
    input.referrerSurface,
    input.route,
    input.surface,
  ])
}
