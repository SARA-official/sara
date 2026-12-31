import { useQuery } from '@tanstack/react-query'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import { useAuth } from '@/lib/supabase/auth-context'

/**
 * The session tenant's active plugin installations that have a UI surface
 * (`GET /api/plugins/installations/surfaces`, `apps/core/src/routes/plugins.ts`). Every signed-in
 * member may read it: it names each installation, its plugin and its first surface, and says whether
 * the installation holds every scope its release declares -- never the scopes themselves.
 */
export interface PluginNavigationEntry {
  installationId: string
  pluginName: string | null
  pluginSlug: string | null
  surface: { id: string; title: string; entry: string; kind: string }
  surfaceGranted: boolean
}

const text = (value: unknown): value is string => typeof value === 'string'

/** Exactly the fields above, or null. Checked by hand: the shell of every page runs this, and nothing else in it needs zod. */
function readEntry(value: unknown): PluginNavigationEntry | null {
  const row = value as Partial<PluginNavigationEntry> | null
  const surface = row?.surface as Partial<PluginNavigationEntry['surface']> | null | undefined
  if (!row || !surface || !text(row.installationId) || typeof row.surfaceGranted !== 'boolean') return null
  if ((row.pluginName !== null && !text(row.pluginName)) || (row.pluginSlug !== null && !text(row.pluginSlug))) return null
  if (!text(surface.id) || !text(surface.title) || !text(surface.entry) || !text(surface.kind)) return null
  return {
    installationId: row.installationId,
    pluginName: row.pluginName,
    pluginSlug: row.pluginSlug,
    surface: { id: surface.id, title: surface.title, entry: surface.entry, kind: surface.kind },
    surfaceGranted: row.surfaceGranted,
  }
}

/** The module-settings key under which an entry's show/hide choice is stored. */
export function pluginNavigationKey(installationId: string): string {
  return `plugin:${installationId}`
}

/** The full-page route that opens one installation's first surface. */
export function pluginAppHref(installationId: string): string {
  return `/plugins/${encodeURIComponent(installationId)}`
}

/** A readable name when the catalog has none: `dev-control` -> `Dev Control`. */
export function pluginNavigationLabel(entry: PluginNavigationEntry): string {
  const name = entry.pluginName?.trim()
  if (name) return name
  const source = entry.pluginSlug ?? entry.installationId
  return source
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

export async function listPluginNavigationEntries(
  signal?: AbortSignal
): Promise<PluginNavigationEntry[]> {
  const response = await authFetch(`${getApiBaseUrl()}/api/plugins/installations/surfaces`, {
    method: 'GET',
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    throw new Error(`Plugin navigation could not be loaded (${response.status})`)
  }
  const body = (await response.json().catch(() => null)) as { entries?: unknown } | null
  const entries = Array.isArray(body?.entries) ? body.entries.map(readEntry) : [null]
  if (!entries.every((entry) => entry !== null)) {
    throw new Error('Plugin navigation returned an invalid response')
  }
  return entries
}

export const pluginNavigationQueryKeys = {
  all: ['plugin-navigation'] as const,
  subject: (userId: string, workspaceId: string | null) =>
    ['plugin-navigation', 'user', userId, 'workspace', workspaceId ?? 'session-default'] as const,
}

/** One shared read for the sidebar and the plugin page, scoped to the user and active workspace. */
export function usePluginNavigationEntries() {
  const { user, loading: authLoading } = useAuth()
  const userId = user?.id ?? null
  const workspaceId = userId ? getActiveWorkspaceId(userId) : null
  return useQuery({
    queryKey: userId
      ? pluginNavigationQueryKeys.subject(userId, workspaceId)
      : [...pluginNavigationQueryKeys.all, 'inactive'],
    queryFn: ({ signal }) => listPluginNavigationEntries(signal),
    enabled: !authLoading && Boolean(userId),
    staleTime: 60_000,
    retry: false,
  })
}
