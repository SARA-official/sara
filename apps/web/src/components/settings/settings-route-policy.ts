import type { CurrentTenant } from '@/lib/api/current-tenant'

const PUBLIC_SETTINGS_ROOTS = [
  '/settings/profile',
  '/settings/security',
  '/settings/notifications',
  '/settings/data',
  '/settings/workspace',
  '/settings/appearance',
  '/settings/integrations',
  '/settings/inbound-email',
  '/settings/mail-voice',
  '/settings/briefing',
  '/settings/calendars',
  '/settings/memory',
  '/settings/wiki-editor',
] as const

const ADMIN_SETTINGS_ROOTS = [
  '/settings/ai',
  '/settings/sara',
  '/settings/semantic-memory',
  '/settings/modules',
  '/settings/data-model',
  '/settings/provider-credentials',
  '/settings/search',
] as const

function matchesRouteRoot(pathname: string, root: string): boolean {
  return pathname === root || pathname.startsWith(`${root}/`)
}

export function normalizeSettingsPath(pathname: string): string | null {
  const normalized =
    pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname

  if (
    !normalized.startsWith('/settings/') ||
    normalized.includes('?') ||
    normalized.includes('#') ||
    normalized.includes('\\') ||
    normalized.includes('//')
  ) {
    return null
  }

  return normalized
}

export function isWorkspaceAdminTenant(tenant: CurrentTenant | null): boolean {
  return Boolean(tenant && (tenant.role === 'admin' || tenant.is_platform_admin === true))
}

export function requiresWorkspaceAdmin(pathname: string): boolean {
  const normalized = normalizeSettingsPath(pathname)
  return Boolean(
    normalized && ADMIN_SETTINGS_ROOTS.some((root) => matchesRouteRoot(normalized, root))
  )
}

export function getAuthorizedSettingsRestorePath(
  pathname: string | null,
  isWorkspaceAdmin: boolean
): string | null {
  if (!pathname) return null

  const normalized = normalizeSettingsPath(pathname)
  if (!normalized) return null

  if (PUBLIC_SETTINGS_ROOTS.some((root) => matchesRouteRoot(normalized, root))) {
    return normalized
  }

  if (isWorkspaceAdmin && ADMIN_SETTINGS_ROOTS.some((root) => matchesRouteRoot(normalized, root))) {
    return normalized
  }

  return null
}
