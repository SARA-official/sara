import { NextRequest } from 'next/server'
import { describe, expect, it } from 'vitest'
import {
  CANONICAL_APPLICATION_ROUTES,
  COMPATIBILITY_ROUTE_ALIASES,
  resolveCompatibilityRoute,
} from '@sara/contracts'

import { proxy } from './proxy'

const OWNER_RELEASE_SCOPES = new Set(['operations', 'resource', 'labs'])
const canonicalScopeById = new Map<string, string>(
  CANONICAL_APPLICATION_ROUTES.map((route) => [route.id, route.scope])
)
const ownerReleaseAliases = COMPATIBILITY_ROUTE_ALIASES.filter(
  (alias) =>
    alias.source.startsWith('/settings/') &&
    OWNER_RELEASE_SCOPES.has(canonicalScopeById.get(alias.targetRouteId) ?? '')
)
const ownerReleaseAliasMethods = ownerReleaseAliases.flatMap((alias) =>
  (['GET', 'HEAD'] as const).map((method) => ({ alias, method }))
)

function examplePath(pattern: string): string {
  return pattern.replace(/:rest\*/gu, 'sample/nested').replace(/:[^/]+/gu, 'sample')
}

describe('compatibility proxy', () => {
  it('overwrites untrusted route/catalog hints and enables full catalogue only for the explicit Today probe', async () => {
    const normal = await proxy(
      new NextRequest('https://app.example.test/', {
        headers: { 'x-sara-page-path': '/chat', 'x-sara-catalog-full-probe': '1' },
      })
    )
    expect(normal.headers.get('x-middleware-request-x-sara-page-path')).toBe('/')
    expect(normal.headers.get('x-middleware-request-x-sara-catalog-full-probe')).toBeNull()
    const full = await proxy(
      new NextRequest(
        'https://app.example.test/?__today_catalog=full&__today_measure=normal&__today_probe=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      )
    )
    expect(full.headers.get('x-middleware-request-x-sara-catalog-full-probe')).toBe('1')
  })

  it('redirects a registered legacy route once and preserves only safe query keys', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.test/settings/runs/run-1/capability-result?tab=trace&token=secret'
      )
    )
    const location = new URL(response.headers.get('location') ?? '')
    expect(response.status).toBe(307)
    expect(location.pathname).toBe('/operations/runs/run-1/capability-result')
    expect(location.searchParams.get('tab')).toBe('trace')
    expect(location.searchParams.has('token')).toBe(false)
    expect(location.searchParams.get('sara_compat_source')).toBe('settings.runs')
    expect(response.headers.get('deprecation')).toBe('true')
  })

  it('combines stale document RSC cleanup with the compatibility redirect', async () => {
    const response = await proxy(
      new NextRequest('https://app.example.test/settings/processes?_rsc=stale&view=queues')
    )
    const location = new URL(response.headers.get('location') ?? '')
    expect(location.pathname).toBe('/operations/processes')
    expect(location.searchParams.has('_rsc')).toBe(false)
    expect(location.searchParams.get('view')).toBe('queues')
  })

  it.each(['GET', 'HEAD'])(
    'redirects %s for the legacy API key route directly to its canonical section',
    async (method) => {
      const response = await proxy(
        new NextRequest(
          'https://app.example.test/settings/api-keys?tab=models&tab=providers&token=secret',
          { method }
        )
      )
      const location = new URL(response.headers.get('location') ?? '')

      expect(response.status).toBe(307)
      expect(location.pathname).toBe('/settings/integrations')
      expect(location.hash).toBe('#ai-providers')
      expect(location.searchParams.getAll('tab')).toEqual(['models', 'providers'])
      expect(location.searchParams.has('token')).toBe(false)
      expect(location.searchParams.get('sara_compat_source')).toBe('settings.api-keys')
      expect(location.searchParams.get('sara_compat_target')).toBe(
        'workspace.integrations-directory'
      )
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(response.headers.get('deprecation')).toBe('true')
      expect(response.headers.get('link')).toBe('</settings/integrations>; rel="successor-version"')
      expect(resolveCompatibilityRoute({ pathname: location.pathname })).toBeNull()
    }
  )

  it('redirects the legacy Settings knowledge page to its Operations owner with telemetry', async () => {
    const response = await proxy(
      new NextRequest(
        'https://app.example.test/settings/dashboard/knowledge?view=jobs&token=secret'
      )
    )
    const location = new URL(response.headers.get('location') ?? '')

    expect(response.status).toBe(307)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('deprecation')).toBe('true')
    expect(response.headers.get('link')).toBe('</operations/knowledge>; rel="successor-version"')
    expect(location.pathname).toBe('/operations/knowledge')
    expect(location.searchParams.get('view')).toBe('jobs')
    expect(location.searchParams.has('token')).toBe(false)
    expect(location.searchParams.get('sara_compat_source')).toBe('settings.dashboard.knowledge')
    expect(location.searchParams.get('sara_compat_target')).toBe('operations.knowledge')
  })

  it('leaves canonical routes untouched', async () => {
    const response = await proxy(new NextRequest('https://app.example.test/operations/processes'))
    expect(response.headers.get('x-middleware-next')).toBe('1')
  })

  it.each(ownerReleaseAliasMethods)(
    'redirects $method for owner-release compatibility alias $alias.id with the complete one-hop contract',
    async ({ alias, method }) => {
      const pathname = examplePath(alias.source)
      const resolution = resolveCompatibilityRoute({
        pathname,
        query: { view: 'grid', token: 'secret' },
      })
      expect(resolution).not.toBeNull()

      const response = await proxy(
        new NextRequest(`https://app.example.test${pathname}?view=grid&token=secret`, { method })
      )
      const location = new URL(response.headers.get('location') ?? '')

      expect(response.status).toBe(307)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(response.headers.get('deprecation')).toBe('true')
      expect(response.headers.get('link')).toBe(
        `<${resolution?.pathname}>; rel="successor-version"`
      )
      expect(location.pathname).toBe(resolution?.pathname)
      expect(location.searchParams.get('view')).toBe('grid')
      expect(location.searchParams.has('token')).toBe(false)
      expect(location.searchParams.get('sara_compat_source')).toBe(alias.id)
      expect(location.searchParams.get('sara_compat_target')).toBe(alias.targetRouteId)
    }
  )
})
