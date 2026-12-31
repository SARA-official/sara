'use client'

import { useEffect } from 'react'

export function buildIntegrationRouteHref(search: string, anchor: string): string {
  return `/settings/integrations${search}#${anchor}`
}

export function resolveIntegrationRouteAnchor(hash: string, defaultAnchor: string): string {
  if (defaultAnchor !== 'ai-providers') return defaultAnchor
  switch (hash.replace(/^#/, '')) {
    case 'integration-applications':
      return 'workspace-connections'
    case 'ai-model-providers':
      return 'ai-providers'
    default:
      return defaultAnchor
  }
}

/** Redirects a legacy settings route while preserving every callback/query parameter. */
export function IntegrationRouteRedirect({ anchor }: { anchor: string }) {
  useEffect(() => {
    const targetAnchor = resolveIntegrationRouteAnchor(window.location.hash, anchor)
    window.location.replace(buildIntegrationRouteHref(window.location.search, targetAnchor))
  }, [anchor])

  return null
}
