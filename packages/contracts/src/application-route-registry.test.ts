import { describe, expect, it } from 'vitest'

import {
  CANONICAL_APPLICATION_ROUTES,
  resolveCompatibilityRoute,
  validateApplicationRouteRegistry,
} from './application-route-registry'

describe('application route registry', () => {
  it('has unique canonical owners and one-hop compatibility targets', () => {
    expect(validateApplicationRouteRegistry()).toEqual([])
  })

  it('owns the chat route at its canonical query-parameter path with a split layout', () => {
    const chat = CANONICAL_APPLICATION_ROUTES.find((route) => route.path === '/chat')

    expect(chat).toEqual({
      id: 'resources.chat',
      path: '/chat',
      scope: 'resource',
      requiredCapability: null,
      layoutType: 'split',
    })
    // The conversation id lives in the query string, so no second canonical path exists for it.
    expect(CANONICAL_APPLICATION_ROUTES.some((route) => route.path.startsWith('/chat/'))).toBe(
      false
    )
  })

  it('owns the tasks route at its canonical query-parameter path with a workspace layout', () => {
    const tasks = CANONICAL_APPLICATION_ROUTES.find((route) => route.path === '/tasks')

    expect(tasks).toEqual({
      id: 'resources.tasks',
      path: '/tasks',
      scope: 'resource',
      requiredCapability: null,
      layoutType: 'workspace',
    })
    // The open task and the board both live in the query string, so `/tasks/[id]` and `/tasks/new`
    // are redirects out of the route files rather than canonical owners of their own.
    expect(CANONICAL_APPLICATION_ROUTES.some((route) => route.path.startsWith('/tasks/'))).toBe(
      false
    )
  })

  it('leaves a route that has not been rebuilt without a layout claim', () => {
    const settings = CANONICAL_APPLICATION_ROUTES.find((route) => route.path === '/settings')

    expect(settings).toBeDefined()
    expect(settings && 'layoutType' in settings).toBe(false)
  })

  it('owns appearance as an account-scoped Settings destination', () => {
    expect(
      CANONICAL_APPLICATION_ROUTES.find((route) => route.path === '/settings/appearance')
    ).toEqual({
      id: 'account.appearance',
      path: '/settings/appearance',
      scope: 'account',
      requiredCapability: null,
    })
  })

  it('registers Company Pulse beside the diagnostic Activity Intelligence route', () => {
    expect(
      CANONICAL_APPLICATION_ROUTES.find((route) => route.path === '/operations/company-pulse')
    ).toEqual({
      id: 'operations.company-pulse',
      path: '/operations/company-pulse',
      scope: 'operations',
      requiredCapability: 'workspace.runtime_diagnostics.read',
    })
  })

  it('registers Activity Overview as an additive diagnostic Operations destination', () => {
    expect(
      CANONICAL_APPLICATION_ROUTES.find((route) => route.path === '/operations/activity-overview')
    ).toEqual({
      id: 'operations.activity-overview',
      path: '/operations/activity-overview',
      scope: 'operations',
      requiredCapability: 'workspace.runtime_diagnostics.read',
    })
  })

  it('owns inbound email Expert settings beside the account-scoped Rules route', () => {
    expect(
      CANONICAL_APPLICATION_ROUTES.filter((route) =>
        route.path.startsWith('/settings/inbound-email')
      ).map(({ id, path, scope, requiredCapability }) => ({
        id,
        path,
        scope,
        requiredCapability,
      }))
    ).toContainEqual({
      id: 'account.inbound-email-expert',
      path: '/settings/inbound-email/expert',
      scope: 'account',
      requiredCapability: null,
    })
  })

  it('preserves dynamic suffixes without copying unsafe query or fragments', () => {
    expect(
      resolveCompatibilityRoute({
        pathname: '/settings/runs/run 1/capability-result',
        query: {
          tab: 'trace',
          token: 'must-not-survive',
          cursor: 'a'.repeat(250),
        },
        fragment: 'unregistered',
      })
    ).toEqual({
      aliasId: 'settings.runs',
      source: '/settings/runs/:id/:rest*',
      targetRouteId: 'operations.runs',
      pathname: '/operations/runs/run%201/capability-result',
      query: { cursor: 'a'.repeat(200), tab: 'trace' },
      fragment: null,
    })
  })

  it('resolves exact and optional-wildcard routes deterministically', () => {
    expect(resolveCompatibilityRoute({ pathname: '/settings/hats' })?.pathname).toBe('/hats')
    expect(resolveCompatibilityRoute({ pathname: '/settings/hats/hat-1/snippets' })?.pathname).toBe(
      '/hats/hat-1/snippets'
    )
    expect(resolveCompatibilityRoute({ pathname: '/not-registered' })).toBeNull()
  })

  it('converges account and duplicate credential entrypoints on their canonical owners', () => {
    expect(resolveCompatibilityRoute({ pathname: '/my-profile' })?.pathname).toBe(
      '/settings/profile'
    )
    expect(resolveCompatibilityRoute({ pathname: '/account/profile' })?.pathname).toBe(
      '/settings/profile'
    )
    for (const page of ['security', 'notifications', 'data']) {
      expect(resolveCompatibilityRoute({ pathname: `/account/${page}` })?.pathname).toBe(
        `/settings/${page}`
      )
      // The Settings URL is the owner now; it must not be redirected anywhere.
      expect(resolveCompatibilityRoute({ pathname: `/settings/${page}` })).toBeNull()
    }
    expect(resolveCompatibilityRoute({ pathname: '/settings/api-keys' })).toMatchObject({
      targetRouteId: 'workspace.integrations-directory',
      pathname: '/settings/integrations',
      fragment: 'ai-providers',
    })
  })

  it('routes every Team roster entrypoint to /employees in one hop', () => {
    // DS-M05 turned /ai-employees into a redirect. Until it was registered as an alias the
    // registry still declared it the canonical owner, so the validator could not see that
    // /settings/employees and /settings/ai-employees had become two-hop journeys.
    for (const pathname of ['/ai-employees', '/settings/employees', '/settings/ai-employees']) {
      expect(resolveCompatibilityRoute({ pathname })?.pathname).toBe('/employees')
    }
  })

  it('registers the bare dashboard integrations entrypoint, not only the Settings one', () => {
    // SET-M19: /dashboard/integrations redirected in one hop but was absent from the registry,
    // so it emitted no compatibility event.
    expect(resolveCompatibilityRoute({ pathname: '/dashboard/integrations' })?.pathname).toBe(
      '/operations/integrations'
    )
    expect(
      resolveCompatibilityRoute({ pathname: '/settings/dashboard/integrations' })?.pathname
    ).toBe('/operations/integrations')
  })

  it('moves resources and operations out of Settings without redirect chains', () => {
    expect(resolveCompatibilityRoute({ pathname: '/settings/ai-employees' })?.pathname).toBe(
      '/employees'
    )
    expect(resolveCompatibilityRoute({ pathname: '/settings/autonomy' })?.pathname).toBe(
      '/operations/runtime'
    )
    expect(resolveCompatibilityRoute({ pathname: '/settings/automation' })?.pathname).toBe(
      '/automations'
    )
    expect(resolveCompatibilityRoute({ pathname: '/settings/email-triage' })?.pathname).toBe(
      '/settings/inbound-email'
    )
    expect(resolveCompatibilityRoute({ pathname: '/settings/roles' })?.pathname).toBe(
      '/settings/workspace'
    )
    expect(resolveCompatibilityRoute({ pathname: '/settings/system' })?.pathname).toBe(
      '/admin/runtime'
    )
    expect(resolveCompatibilityRoute({ pathname: '/settings/system/runtime' })?.pathname).toBe(
      '/operations/runtime/sessions'
    )
    expect(
      resolveCompatibilityRoute({ pathname: '/settings/system/runtime/prompt-builder' })?.pathname
    ).toBe('/settings/ai/prompts')
    expect(resolveCompatibilityRoute({ pathname: '/settings/ai-unified' })?.pathname).toBe(
      '/operations/object-ai'
    )
    expect(resolveCompatibilityRoute({ pathname: '/settings/review' })?.pathname).toBe(
      '/governance/review'
    )
    expect(resolveCompatibilityRoute({ pathname: '/operations/runtime' })).toBeNull()
    expect(resolveCompatibilityRoute({ pathname: '/operations/runtime/sessions' })).toBeNull()
    expect(resolveCompatibilityRoute({ pathname: '/settings/ai/prompts' })).toBeNull()
  })
})
