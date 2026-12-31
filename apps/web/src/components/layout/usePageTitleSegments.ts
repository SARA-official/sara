'use client'

import { useTranslations } from 'next-intl'
import { usePathname, useSearchParams } from 'next/navigation'
import { useSyncExternalStore } from 'react'
import { getActiveActivityDestination, subscribeToActivityDestination } from '@/lib/activity/destination'
import { findModuleByPath, normalizePathname } from '@/lib/modules/catalog'
import { findSettingsNavigation } from '@/components/settings/settings-navigation'

const DEFAULT_TITLE = 'SARA | Executive Assistant'

function matchesCurrentLocation(
  canonicalHref: string,
  pathname: string,
  search: URLSearchParams
): boolean {
  const canonical = new URL(canonicalHref, 'https://sara.invalid')
  if (normalizePathname(canonical.pathname) !== normalizePathname(pathname)) return false

  for (const [key, value] of canonical.searchParams) {
    if (search.get(key) !== value) return false
  }
  return true
}

/** One route/object title computation for the browser tab and the visible header. */
export function usePageTitleSegments() {
  const t = useTranslations('navigation')
  const settingsT = useTranslations('settings')
  const railT = useTranslations('settings.navigation.rail')
  const helpT = useTranslations('help')
  const pathname = usePathname() || '/'
  const isSettingsRoute = pathname === '/settings' || pathname.startsWith('/settings/')
  const searchParams = useSearchParams()
  const search = searchParams.toString()
  const destination = useSyncExternalStore(
    subscribeToActivityDestination,
    getActiveActivityDestination,
    () => null
  )

  const matchedModule = findModuleByPath(pathname)
  const settingsNavigation = isSettingsRoute ? findSettingsNavigation(pathname) : null
  const settingsItemLabel = settingsNavigation
    ? settingsNavigation.kind === 'account'
      ? railT(settingsNavigation.id)
      : settingsT(settingsNavigation.labelKey as never)
    : null
  const menuLabel =
    pathname === '/help' || pathname.startsWith('/help/')
      ? helpT('shell.title')
      : settingsItemLabel
        ? t('settings')
        : matchedModule
          ? t(`modules.${matchedModule.key}`)
          : pathname === '/settings' || pathname.startsWith('/settings/')
            ? t('settings')
            : pathname === '/objects' || pathname.startsWith('/objects/')
              ? t('modules.objects')
              : null
  const objectTitle =
    !isSettingsRoute &&
    destination?.objectTitle &&
    // A mail visit carries a neutral title only; it must not end up in the header.
    destination.objectType !== 'email_message' &&
    matchesCurrentLocation(destination.canonicalHref, pathname, new URLSearchParams(search))
      ? destination.objectTitle.trim()
      : ''
  const segments = (menuLabel
    ? [menuLabel, settingsNavigation ? settingsItemLabel : objectTitle]
    : [DEFAULT_TITLE]).filter((segment): segment is string => Boolean(segment?.trim()))
  return {
    segments,
    routeHref: isSettingsRoute ? '/settings' : matchedModule?.href ?? pathname,
  }

}
