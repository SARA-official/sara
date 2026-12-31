import type { RouteLayoutType } from './layout-types'

export type ApplicationRouteScope =
  | 'platform'
  | 'workspace'
  | 'account'
  | 'operations'
  | 'resource'
  | 'labs'
  | 'governance'

export interface CanonicalApplicationRoute {
  id: string
  path: string
  scope: ApplicationRouteScope
  requiredCapability: string | null
  /**
   * Scroll-ownership model of the route's own layout, for routes that have been rebuilt on a
   * layout primitive. Absent means the route has not declared one and still relies on the
   * shell's compatibility scroller, so this is a migration record, not a default.
   */
  layoutType?: RouteLayoutType
}

export interface CompatibilityRouteAlias {
  id: string
  source: string
  targetRouteId: string
  target: string
  safeQueryKeys: readonly string[]
  fragmentMap: Readonly<Record<string, string>>
  defaultTargetFragment: string | null
}

export interface CompatibilityRouteResolution {
  aliasId: string
  source: string
  targetRouteId: string
  pathname: string
  query: Record<string, string | readonly string[]>
  fragment: string | null
}

export const CANONICAL_APPLICATION_ROUTES = [
  {
    id: 'workspace.settings',
    path: '/settings',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.overview',
    path: '/settings/workspace',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'account.appearance',
    path: '/settings/appearance',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'account.profile',
    path: '/settings/profile',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'account.connections',
    path: '/account/connections',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'account.security',
    path: '/settings/security',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'account.notifications',
    path: '/settings/notifications',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'account.data',
    path: '/settings/data',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'workspace.ai',
    path: '/settings/ai',
    scope: 'workspace',
    requiredCapability: 'workspace.ai_runtime.read',
  },
  {
    id: 'workspace.ai-prompts',
    path: '/settings/ai/prompts',
    scope: 'workspace',
    requiredCapability: 'workspace.prompt_policy.read',
  },
  // Pre-existing gap, unrelated to the inbound email surface: the page and its settings nav entry
  // shipped without a registry entry, which left the "every Settings page is a canonical owner or
  // a compatibility source" guard failing on dev. The capability mirrors the guards the surface
  // already enforces — workspace admin in the settings shell, requireWorkspaceAiRuntimeManage on
  // the Core mutation route.
  {
    id: 'workspace.semantic-memory',
    path: '/settings/semantic-memory',
    scope: 'workspace',
    requiredCapability: 'workspace.ai_runtime.manage',
  },
  {
    id: 'workspace.provider-credentials',
    path: '/settings/provider-credentials',
    scope: 'workspace',
    requiredCapability: 'workspace.integration_credentials.manage',
  },
  {
    id: 'workspace.search',
    path: '/settings/search',
    scope: 'workspace',
    requiredCapability: 'workspace.search_policy.manage',
  },
  {
    id: 'workspace.integrations-directory',
    path: '/settings/integrations',
    scope: 'workspace',
    requiredCapability: null,
  },
  // Inbound email rating: the canonical user-facing surface for how a mailbox owner's mail is
  // rated. Deliberately capability-free — the rules are personal to the mailbox owner and the
  // Core API scopes every read and write to (tenant_id, user_id). The operator-era Email Gate
  // stays at /operations/email-gate behind its own capability.
  {
    id: 'account.inbound-email',
    path: '/settings/inbound-email',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'account.inbound-email-rules',
    path: '/settings/inbound-email/rules',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'account.inbound-email-expert',
    path: '/settings/inbound-email/expert',
    scope: 'account',
    requiredCapability: null,
  },
  // The explanation view takes its message id from the query string rather than a path segment:
  // a dynamic segment under /settings would have to be registered as a compatibility alias to an
  // owner outside /settings (see canonical-navigation.test.ts), which would move this view off
  // the canonical surface it belongs to.
  {
    id: 'account.inbound-email-message',
    path: '/settings/inbound-email/message',
    scope: 'account',
    requiredCapability: null,
  },
  {
    id: 'workspace.personality',
    path: '/settings/sara',
    scope: 'workspace',
    requiredCapability: 'workspace.prompt_policy.read',
  },
  {
    id: 'workspace.modules',
    path: '/settings/modules',
    scope: 'workspace',
    requiredCapability: null,
  },
  // Settings > Data model (Boards custom objects S1): workspace object types and attributes. The
  // page is admin-gated in the Settings layout and every write is authorised by Core per intent.
  {
    id: 'workspace.data-model',
    path: '/settings/data-model',
    scope: 'workspace',
    requiredCapability: null,
  },
  // Settings > Plugins, the workspace's view of the surfaces its installed plugins declare
  // (DEV-407). Workspace scope and capability-free for the same reason as the integrations
  // directory beside it: the page itself discloses only which surfaces exist, and every surface is
  // authorised individually against its manifest `required_scope` before the host will render it.
  // Putting a capability here as well would gate the list on something coarser than the thing it
  // lists.
  {
    id: 'workspace.plugins',
    path: '/settings/plugins',
    scope: 'workspace',
    requiredCapability: null,
  },
  // Settings > Plugins > installation detail (PLG-L03): one installed plugin's own page, reached
  // from the list above. It keeps the filesystem's dynamic `[installationId]` segment rather than
  // moving the id to a query string, unlike inbound-email/message below — the canonical-navigation
  // test normalizes a `[param]` directory into the literal path segment `sample`, so that is the
  // path recorded here. Capability-free for the same reason as the list: the host authorises each
  // plugin surface individually against its manifest `required_scope`.
  {
    id: 'workspace.plugin-installation',
    path: '/settings/plugins/sample',
    scope: 'workspace',
    requiredCapability: null,
  },
  // Settings > Routes (added in 57fdae3c5 / bf7265872): a read-only, filesystem-derived route tree
  // for debugging. No capability gate — the settings nav entry carries no `requiresAdmin`, and the
  // page discloses only route shapes that already exist, not data.
  {
    id: 'workspace.routes-tree',
    path: '/settings/routes',
    scope: 'workspace',
    requiredCapability: null,
  },
  // Settings > Decisions and Settings > Work items, the surfaces for the decision and work-item
  // domains (DEV-601, DEV-603). Workspace scope and capability-free like the plugin surfaces beside
  // them: both pages disclose only what a workspace already tracks, and neither can act on anything
  // until a store exists.
  {
    id: 'workspace.decisions',
    path: '/settings/decisions',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.work-items',
    path: '/settings/work-items',
    scope: 'workspace',
    requiredCapability: null,
  },
  // Settings > Memory, the read-only inspection surface over Atomic Units and object wiki pages
  // (decided 2026-09-02, extended with the authenticated user and SARA on 2026-10-20).
  // The subject types are a closed enum, so each subroute is a
  // static canonical path; the object detail travels as `?object=<id>` on the type route because
  // dynamic segments stay out of /settings (see inbound-email/message above).
  {
    id: 'workspace.memory',
    path: '/settings/memory',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.memory-user',
    path: '/settings/memory/user',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.memory-sara',
    path: '/settings/memory/tenant',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.memory-contact',
    path: '/settings/memory/contact',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.memory-company',
    path: '/settings/memory/company',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.memory-initiative',
    path: '/settings/memory/initiative',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.memory-chat-thread',
    path: '/settings/memory/chat_thread',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.memory-email-thread',
    path: '/settings/memory/email_thread',
    scope: 'workspace',
    requiredCapability: null,
  },
  {
    id: 'workspace.wiki-editor',
    path: '/settings/wiki-editor',
    scope: 'workspace',
    requiredCapability: 'workspace.ai_runtime.manage',
  },
  {
    id: 'operations.home',
    path: '/operations',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.communication',
    path: '/operations/communication/:rest*',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.integrations',
    path: '/operations/integrations',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.knowledge',
    path: '/operations/knowledge',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.processes',
    path: '/operations/processes',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.imports',
    path: '/operations/imports',
    scope: 'operations',
    requiredCapability: 'workspace.integrations.manage',
  },
  {
    id: 'operations.logs',
    path: '/operations/logs',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.activity-intelligence',
    path: '/operations/activity-intelligence',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.company-pulse',
    path: '/operations/company-pulse',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.activity-overview',
    path: '/operations/activity-overview',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.email-gate',
    path: '/operations/email-gate',
    scope: 'operations',
    requiredCapability: 'workspace.email_policy.manage',
  },
  {
    id: 'operations.calendar',
    path: '/operations/calendar',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.runtime',
    path: '/operations/runtime',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.runtime-sessions',
    path: '/operations/runtime/sessions',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.object-ai',
    path: '/operations/object-ai',
    scope: 'operations',
    requiredCapability: 'workspace.prompt_policy.read',
  },
  {
    id: 'operations.capabilities',
    path: '/operations/capabilities',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'operations.runs',
    path: '/operations/runs/:id/:rest*',
    scope: 'operations',
    requiredCapability: 'workspace.runtime_diagnostics.read',
  },
  {
    id: 'resources.hats',
    path: '/hats/:rest*',
    scope: 'resource',
    requiredCapability: 'workspace.hats.manage',
  },
  {
    id: 'resources.policies',
    path: '/policies/:rest*',
    scope: 'resource',
    requiredCapability: 'workspace.policy.manage',
  },
  {
    id: 'resources.automations',
    path: '/automations/:rest*',
    scope: 'resource',
    requiredCapability: 'workspace.automation.manage',
  },
  {
    id: 'resources.connectors',
    path: '/connectors',
    scope: 'resource',
    requiredCapability: 'workspace.integrations.manage',
  },
  {
    id: 'resources.ai-employees',
    path: '/employees',
    scope: 'resource',
    requiredCapability: null,
  },
  {
    // The conversation id stays in the query string (`/chat?conversation=<id>`), so the bare path
    // is the canonical owner. `/chat/[conversation]` keeps redirecting here from the route itself
    // rather than through a compatibility alias, because the alias resolver cannot move a path
    // segment into a query parameter.
    id: 'resources.chat',
    path: '/chat',
    scope: 'resource',
    requiredCapability: null,
    layoutType: 'split',
  },
  {
    // Same shape as chat, for the same reason: every narrowing — the lens, the view, the filters,
    // the sort, the page, and the task whose drawer is open — lives in the query string
    // (`/tasks?task=<id>`), so the bare path is the canonical owner. `/tasks/[id]` and `/tasks/new`
    // redirect here from the route files themselves, because a compatibility alias cannot move a
    // path segment into a query parameter.
    id: 'resources.tasks',
    path: '/tasks',
    scope: 'resource',
    requiredCapability: null,
    layoutType: 'workspace',
  },
  {
    id: 'resources.work',
    path: '/work',
    scope: 'resource',
    requiredCapability: null,
    layoutType: 'workspace',
  },
  {
    id: 'governance.review',
    path: '/governance/review',
    scope: 'governance',
    requiredCapability: 'workspace.prompt_policy.read',
  },
  {
    id: 'platform.runtime',
    path: '/admin/runtime',
    scope: 'platform',
    requiredCapability: 'platform.diagnostics.read',
  },
  // product help, Demo 2026-09-02
  {
    id: 'resources.help',
    path: '/help/:rest*',
    scope: 'resource',
    requiredCapability: null,
    layoutType: 'document',
  },
  {
    id: 'resources.calendar',
    path: '/calendar',
    scope: 'resource',
    requiredCapability: null,
  },
  {
    id: 'resources.initiatives',
    path: '/initiatives',
    scope: 'resource',
    requiredCapability: null,
  },
  {
    id: 'resources.contacts',
    path: '/contacts/:rest*',
    scope: 'resource',
    requiredCapability: null,
  },
  {
    id: 'resources.companies',
    path: '/companies/:rest*',
    scope: 'resource',
    requiredCapability: null,
  },
  {
    id: 'resources.approvals',
    path: '/approvals/:rest*',
    scope: 'resource',
    requiredCapability: null,
  },
] as const satisfies readonly CanonicalApplicationRoute[]

const COMMON_SAFE_QUERY_KEYS = ['tab', 'view', 'range', 'status', 'page', 'cursor'] as const

export const COMPATIBILITY_ROUTE_ALIASES = [
  alias('legacy.my-profile', '/my-profile', 'account.profile', '/settings/profile'),
  alias('legacy.account-profile', '/account/profile', 'account.profile', '/settings/profile'),
  alias('legacy.account-security', '/account/security', 'account.security', '/settings/security'),
  alias(
    'legacy.account-notifications',
    '/account/notifications',
    'account.notifications',
    '/settings/notifications'
  ),
  alias('legacy.account-data', '/account/data', 'account.data', '/settings/data'),
  alias(
    'settings.api-keys',
    '/settings/api-keys',
    'workspace.integrations-directory',
    '/settings/integrations',
    { defaultTargetFragment: 'ai-providers' }
  ),
  alias('settings.automation', '/settings/automation', 'resources.automations', '/automations'),
  alias(
    'settings.email-triage',
    '/settings/email-triage',
    'account.inbound-email',
    '/settings/inbound-email'
  ),
  alias('settings.roles', '/settings/roles', 'workspace.overview', '/settings/workspace'),
  alias('settings.system', '/settings/system', 'platform.runtime', '/admin/runtime'),
  alias(
    'settings.sara-personality',
    '/settings/sara-personality',
    'workspace.personality',
    '/settings/sara'
  ),
  alias('settings.ai-employees', '/settings/ai-employees', 'resources.ai-employees', '/employees'),
  alias('settings.employees', '/settings/employees', 'resources.ai-employees', '/employees'),
  alias('legacy.ai-employees', '/ai-employees', 'resources.ai-employees', '/employees'),
  alias(
    'dashboard.integrations',
    '/dashboard/integrations',
    'operations.integrations',
    '/operations/integrations'
  ),
  alias('settings.dashboard', '/settings/dashboard', 'operations.home', '/operations'),
  alias(
    'settings.dashboard.communication',
    '/settings/dashboard/communication/:rest*',
    'operations.communication',
    '/operations/communication/:rest*'
  ),
  alias(
    'settings.dashboard.integrations',
    '/settings/dashboard/integrations',
    'operations.integrations',
    '/operations/integrations'
  ),
  alias(
    'settings.dashboard.knowledge',
    '/settings/dashboard/knowledge',
    'operations.knowledge',
    '/operations/knowledge'
  ),
  alias(
    'settings.processes',
    '/settings/processes',
    'operations.processes',
    '/operations/processes'
  ),
  alias('settings.imports', '/settings/imports', 'operations.imports', '/operations/imports'),
  alias('settings.logs', '/settings/logs', 'operations.logs', '/operations/logs'),
  alias(
    'settings.active-intelligence',
    '/settings/active-intelligence',
    'operations.activity-intelligence',
    '/operations/activity-intelligence'
  ),
  // Retargeted from operations.email-gate: /settings/email-gate was a settings-shaped entrance
  // into an operator console. Its audience is now the mailbox owner, so it lands on the rating
  // surface. Operators keep /operations/email-gate, which owns replay, batch replay, topic-model
  // training and the semantic map — that split is the intended end state, not a migration step.
  alias(
    'settings.email-gate',
    '/settings/email-gate',
    'account.inbound-email',
    '/settings/inbound-email'
  ),
  alias(
    'settings.calendar-triage',
    '/settings/calendar-triage',
    'operations.calendar',
    '/operations/calendar'
  ),
  alias('settings.autonomy', '/settings/autonomy', 'operations.runtime', '/operations/runtime'),
  alias(
    'settings.system-runtime',
    '/settings/system/runtime',
    'operations.runtime-sessions',
    '/operations/runtime/sessions'
  ),
  alias(
    'settings.system-runtime-prompt-builder',
    '/settings/system/runtime/prompt-builder',
    'workspace.ai-prompts',
    '/settings/ai/prompts'
  ),
  alias(
    'settings.object-ai',
    '/settings/ai-unified',
    'operations.object-ai',
    '/operations/object-ai'
  ),
  alias(
    'settings.capabilities',
    '/settings/system/capabilities',
    'operations.capabilities',
    '/operations/capabilities'
  ),
  alias(
    'settings.runs',
    '/settings/runs/:id/:rest*',
    'operations.runs',
    '/operations/runs/:id/:rest*'
  ),
  alias('settings.hats', '/settings/hats/:rest*', 'resources.hats', '/hats/:rest*'),
  alias('settings.policies', '/settings/policies/:rest*', 'resources.policies', '/policies/:rest*'),
  alias('settings.workflows', '/settings/workflows', 'resources.automations', '/automations'),
  alias(
    'settings.builder',
    '/settings/builder/:id',
    'resources.automations',
    '/automations/:id/builder'
  ),
  alias(
    'settings.legacy-automation',
    '/settings/legacy/automation',
    'resources.automations',
    '/automations'
  ),
  alias('settings.uconnector', '/settings/uconnector', 'resources.connectors', '/connectors'),
  alias('legacy.dashboard', '/dashboard', 'operations.home', '/operations'),
  alias('legacy.rapid-review', '/rapid-review', 'governance.review', '/governance/review'),
  alias('settings.review', '/settings/review', 'governance.review', '/governance/review'),
] as const satisfies readonly CompatibilityRouteAlias[]

function alias(
  id: string,
  source: string,
  targetRouteId: string,
  target: string,
  options: {
    safeQueryKeys?: readonly string[]
    fragmentMap?: Readonly<Record<string, string>>
    defaultTargetFragment?: string | null
  } = {}
): CompatibilityRouteAlias {
  return {
    id,
    source,
    targetRouteId,
    target,
    safeQueryKeys: options.safeQueryKeys ?? COMMON_SAFE_QUERY_KEYS,
    fragmentMap: options.fragmentMap ?? {},
    defaultTargetFragment: options.defaultTargetFragment ?? null,
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function matchPathPattern(pattern: string, pathname: string): Record<string, string> | null {
  const names: string[] = []
  const segments = pattern.split('/').slice(1)
  let expression = '^'
  for (const segment of segments) {
    if (segment.startsWith(':') && segment.endsWith('*')) {
      names.push(segment.slice(1, -1))
      expression += '(?:/(.*))?'
    } else if (segment.startsWith(':')) {
      names.push(segment.slice(1))
      expression += '/([^/]+)'
    } else {
      expression += `/${escapeRegExp(segment)}`
    }
  }
  expression += '/?$'
  const match = pathname.match(new RegExp(expression, 'u'))
  if (!match) return null
  return Object.fromEntries(
    names.map((name, index) => [name, decodeURIComponent(match[index + 1] ?? '')])
  )
}

function renderTarget(pattern: string, parameters: Record<string, string>): string {
  const rendered = pattern
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment
      const wildcard = segment.endsWith('*')
      const name = segment.slice(1, wildcard ? -1 : undefined)
      const value = parameters[name] ?? ''
      return wildcard
        ? value
            .split('/')
            .filter(Boolean)
            .map((part) => encodeURIComponent(part))
            .join('/')
        : encodeURIComponent(value)
    })
    .filter((segment, index) => index === 0 || segment.length > 0)
    .join('/')
  return rendered || '/'
}

function sanitizeQuery(
  query: Readonly<Record<string, string | readonly string[] | undefined>>,
  safeKeys: readonly string[]
): Record<string, string | readonly string[]> {
  const allowed = new Set(safeKeys)
  const entries: Array<[string, string | readonly string[]]> = []
  for (const [key, value] of Object.entries(query)) {
    if (!allowed.has(key) || value === undefined) continue
    if (typeof value === 'string') {
      entries.push([key, value.slice(0, 200)])
      continue
    }
    const values = value.filter((item) => item.length <= 200).slice(0, 10)
    if (values.length > 0) entries.push([key, values])
  }
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)))
}

export function resolveCompatibilityRoute(input: {
  pathname: string
  query?: Readonly<Record<string, string | readonly string[] | undefined>>
  fragment?: string | null
}): CompatibilityRouteResolution | null {
  for (const candidate of COMPATIBILITY_ROUTE_ALIASES) {
    const parameters = matchPathPattern(candidate.source, input.pathname)
    if (!parameters) continue
    const normalizedFragment = input.fragment?.replace(/^#/u, '') ?? null
    return {
      aliasId: candidate.id,
      source: candidate.source,
      targetRouteId: candidate.targetRouteId,
      pathname: renderTarget(candidate.target, parameters),
      query: sanitizeQuery(input.query ?? {}, candidate.safeQueryKeys),
      fragment:
        normalizedFragment && candidate.fragmentMap[normalizedFragment]
          ? candidate.fragmentMap[normalizedFragment]
          : candidate.defaultTargetFragment,
    }
  }
  return null
}

export function validateApplicationRouteRegistry(): string[] {
  const errors: string[] = []
  const routeIds = new Set<string>()
  const routePaths = new Set<string>()
  for (const route of CANONICAL_APPLICATION_ROUTES) {
    if (routeIds.has(route.id)) errors.push(`duplicate canonical route id: ${route.id}`)
    if (routePaths.has(route.path)) errors.push(`duplicate canonical route path: ${route.path}`)
    routeIds.add(route.id)
    routePaths.add(route.path)
  }

  const aliasIds = new Set<string>()
  const sources = new Set<string>()
  for (const compatibilityAlias of COMPATIBILITY_ROUTE_ALIASES) {
    if (aliasIds.has(compatibilityAlias.id)) {
      errors.push(`duplicate compatibility alias id: ${compatibilityAlias.id}`)
    }
    if (sources.has(compatibilityAlias.source)) {
      errors.push(`duplicate compatibility source: ${compatibilityAlias.source}`)
    }
    if (!routeIds.has(compatibilityAlias.targetRouteId)) {
      errors.push(`unknown compatibility target: ${compatibilityAlias.targetRouteId}`)
    }
    if (COMPATIBILITY_ROUTE_ALIASES.some((entry) => entry.source === compatibilityAlias.target)) {
      errors.push(`compatibility target requires another hop: ${compatibilityAlias.target}`)
    }
    if (
      compatibilityAlias.defaultTargetFragment &&
      !/^[a-z0-9][a-z0-9_-]{0,79}$/u.test(compatibilityAlias.defaultTargetFragment)
    ) {
      errors.push(`invalid default target fragment: ${compatibilityAlias.id}`)
    }
    aliasIds.add(compatibilityAlias.id)
    sources.add(compatibilityAlias.source)
  }
  return errors.sort()
}
