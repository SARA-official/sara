'use client'

import type { ActivityDestination } from '@sara/contracts'
import { useEffect } from 'react'
import { acquireActivityDestination } from '@/lib/activity/destination'

export function ActivityDestinationBoundary({
  destination,
}: {
  destination: ActivityDestination | null
}) {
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

  return null
}
