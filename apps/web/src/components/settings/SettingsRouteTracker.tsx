'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { getAuthorizedSettingsRestorePath, isWorkspaceAdminTenant } from './settings-route-policy'

export const LAST_SETTINGS_ROUTE_STORAGE_KEY = 'sara_last_settings_route'

export function SettingsRouteTracker() {
  const pathname = usePathname()

  useEffect(() => {
    let active = true
    const publicRoute = getAuthorizedSettingsRestorePath(pathname, false)

    if (publicRoute) {
      localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, publicRoute)
      return () => {
        active = false
      }
    }

    if (!pathname.startsWith('/settings/')) return

    void getCurrentTenant().then((tenant) => {
      if (!active) return

      const authorizedRoute = getAuthorizedSettingsRestorePath(
        pathname,
        isWorkspaceAdminTenant(tenant)
      )
      if (authorizedRoute) {
        localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, authorizedRoute)
      } else {
        localStorage.removeItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)
      }
    })

    return () => {
      active = false
    }
  }, [pathname])

  return null
}
