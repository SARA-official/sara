'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import {
  closeActivityDestination,
  closeDestinationForSessionRollover,
  markDestinationActivity,
  reopenDestinationAfterSessionRollover,
  setDestinationVisibility,
} from '@/lib/activity/destination'
import {
  endActivitySession,
  ensureActivityTracking,
  flushActivityEvents,
  markUserActivity,
  registerSessionLifecycleOwner,
  surfaceFromPath,
} from '@/lib/activity'
import {
  acquireActivitySurface,
  closeActivitySurface,
  closeSurfaceForSessionRollover,
  markSurfaceActivity,
  reopenSurfaceAfterSessionRollover,
  setSurfaceVisibility,
} from '@/lib/activity/surface'

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'scroll'] as const

export function ActivityTrackingProvider() {
  const pathname = usePathname() || '/'

  useEffect(() => {
    ensureActivityTracking()
    let rolloverSurface: string | null = null
    let rolloverDestination: ReturnType<typeof closeDestinationForSessionRollover> = null
    const unregister = registerSessionLifecycleOwner({
      closeForSessionRollover(previous) {
        rolloverDestination = closeDestinationForSessionRollover(previous)
        rolloverSurface = closeSurfaceForSessionRollover(previous)
      },
      reopenAfterSessionRollover(next) {
        reopenSurfaceAfterSessionRollover(rolloverSurface, next)
        reopenDestinationAfterSessionRollover(rolloverDestination, next)
      },
    })

    const onActivity = () => {
      const now = Date.now()
      markUserActivity(now)
      markSurfaceActivity(now)
      markDestinationActivity(now)
    }
    const onVisibilityChange = () => {
      const now = Date.now()
      const visible = document.visibilityState !== 'hidden'
      setSurfaceVisibility(visible, now)
      setDestinationVisibility(visible, now)
      if (visible) markUserActivity(now)
      else void flushActivityEvents()
    }
    const onPageHide = () => {
      closeActivityDestination('pagehide')
      closeActivitySurface('pagehide')
      endActivitySession('pagehide')
      void flushActivityEvents()
    }

    for (const eventName of ACTIVITY_EVENTS) {
      window.addEventListener(eventName, onActivity, { passive: true })
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      unregister()
      for (const eventName of ACTIVITY_EVENTS) window.removeEventListener(eventName, onActivity)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [])

  useEffect(() => acquireActivitySurface(surfaceFromPath(pathname)), [pathname])

  return null
}
