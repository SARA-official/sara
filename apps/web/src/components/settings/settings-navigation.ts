import { normalizeSettingsPath } from './settings-route-policy'

/** Canonical data shared by the settings rail and the central browser title. */
export const SETTINGS_PROCESSES_HREF = '/automations'

export const SETTINGS_NAV_ITEMS = [
  { id: 'workspace', href: '/settings/workspace' },
  { id: 'appearance', href: '/settings/appearance' },
  { id: 'sara', href: '/settings/sara', requiresAdmin: true },
  { id: 'semantic-memory', href: '/settings/semantic-memory', requiresAdmin: true },
  { id: 'wiki-editor', href: '/settings/wiki-editor' },
  { id: 'processes', href: SETTINGS_PROCESSES_HREF, requiresAdmin: true },
  { id: 'modules', href: '/settings/modules', requiresAdmin: true },
  { id: 'data-model', href: '/settings/data-model', requiresAdmin: true },
  { id: 'inbound-email', href: '/settings/inbound-email' },
  { id: 'mail-voice', href: '/settings/mail-voice' },
  { id: 'briefing', href: '/settings/briefing' },
  { id: 'calendars', href: '/settings/calendars' },
  { id: 'integrations', href: '/settings/integrations' },
  { id: 'routes', href: '/settings/routes' },
] as const

export const ACCOUNT_RAIL_ITEMS = [
  { id: 'profile', href: '/settings/profile' },
  { id: 'security', href: '/settings/security' },
  { id: 'notifications', href: '/settings/notifications' },
  { id: 'data', href: '/settings/data' },
] as const

export type SettingsNavigationId = (typeof SETTINGS_NAV_ITEMS)[number]['id']
export type AccountNavigationId = (typeof ACCOUNT_RAIL_ITEMS)[number]['id']

export function settingsNavigationLabelKey(id: SettingsNavigationId): string {
  if (id === 'appearance') return 'appearance.navigation.label'
  if (id === 'inbound-email') return 'inboundEmail.nav.settingsLabel'
  return `navigation.items.${id}.label`
}

export function settingsNavigationDescriptionKey(id: SettingsNavigationId): string {
  if (id === 'appearance') return 'appearance.navigation.description'
  if (id === 'inbound-email') return 'inboundEmail.nav.settingsDescription'
  return `navigation.items.${id}.description`
}

export type ResolvedSettingsNavigation =
  | { kind: 'settings'; id: SettingsNavigationId; labelKey: string }
  | { kind: 'account'; id: AccountNavigationId; labelKey: string }

/** Match account pages exactly, then match settings rail hrefs at segment boundaries. */
export function findSettingsNavigation(pathname: string): ResolvedSettingsNavigation | null {
  const normalized =
    pathname === SETTINGS_PROCESSES_HREF ? SETTINGS_PROCESSES_HREF : normalizeSettingsPath(pathname)
  if (!normalized) return null

  const account = ACCOUNT_RAIL_ITEMS.find((item) => item.href === normalized)
  if (account) {
    return {
      kind: 'account',
      id: account.id,
      labelKey: `navigation.rail.${account.id}`,
    }
  }

  if (normalized === '/settings/memory' || normalized.startsWith('/settings/memory/')) {
    return { kind: 'settings', id: 'wiki-editor', labelKey: settingsNavigationLabelKey('wiki-editor') }
  }

  const item = SETTINGS_NAV_ITEMS.find(
    (entry) => normalized === entry.href || normalized.startsWith(`${entry.href}/`)
  )
  return item
    ? { kind: 'settings', id: item.id, labelKey: settingsNavigationLabelKey(item.id) }
    : null
}
