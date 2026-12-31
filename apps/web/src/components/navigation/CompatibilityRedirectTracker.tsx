'use client'

import { useEffect, useRef } from 'react'
import { COMPATIBILITY_ROUTE_ALIASES } from '@sara/contracts/src/application-route-registry'
import { useSearchParams } from 'next/navigation'

import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

const compatibilityTargetBySource = new Map(
  COMPATIBILITY_ROUTE_ALIASES.map((entry) => [entry.id, entry.targetRouteId])
)

export interface CompatibilityMarker {
  sourceId: string
  targetId: string
}

export function readCompatibilityMarker(
  searchParams: Pick<URLSearchParams, 'get'>
): CompatibilityMarker | null {
  const sourceId = searchParams.get('sara_compat_source')
  const targetId = searchParams.get('sara_compat_target')
  if (!sourceId || !targetId || compatibilityTargetBySource.get(sourceId) !== targetId) return null
  return { sourceId, targetId }
}

function clearCompatibilityMarker(): void {
  const url = new URL(window.location.href)
  url.searchParams.delete('sara_compat_source')
  url.searchParams.delete('sara_compat_target')
  window.history.replaceState(window.history.state, '', url)
}

export function CompatibilityRedirectTracker() {
  const searchParams = useSearchParams()
  const processed = useRef<string | null>(null)

  useEffect(() => {
    const marker = readCompatibilityMarker(searchParams)
    if (!marker) return
    const identity = `${marker.sourceId}:${marker.targetId}`
    if (processed.current === identity) return
    processed.current = identity
    clearCompatibilityMarker()

    void (async () => {
      const headers = new Headers(await getAuthHeaders())
      headers.set(
        'X-Sara-Client-Version',
        process.env.NEXT_PUBLIC_SARA_BUILD_COMMIT || process.env.NEXT_PUBLIC_GIT_COMMIT || 'unknown'
      )
      await fetch(`${getApiBaseUrl()}/api/compatibility/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source_kind: 'route',
          source_id: marker.sourceId,
          target_id: marker.targetId,
          result: 'redirected',
        }),
        credentials: 'include',
        keepalive: true,
      }).catch(() => undefined)
    })()
  }, [searchParams])

  return null
}
