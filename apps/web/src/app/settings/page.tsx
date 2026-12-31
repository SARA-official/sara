'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { Spinner } from '@/design-system'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { LAST_SETTINGS_ROUTE_STORAGE_KEY } from '@/components/settings/SettingsRouteTracker'
import {
  getAuthorizedSettingsRestorePath,
  isWorkspaceAdminTenant,
} from '@/components/settings/settings-route-policy'

export default function SettingsPage() {
  const router = useRouter()

  useEffect(() => {
    if (typeof window === 'undefined') return

    let active = true
    void getCurrentTenant().then((tenant) => {
      if (!active) return

      const storedRoute = localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)
      const authorizedRoute = getAuthorizedSettingsRestorePath(
        storedRoute,
        isWorkspaceAdminTenant(tenant)
      )

      if (storedRoute && !authorizedRoute) {
        localStorage.removeItem(LAST_SETTINGS_ROUTE_STORAGE_KEY)
      }

      if (window.matchMedia('(min-width: 1080px)').matches) {
        router.replace(authorizedRoute ?? '/settings/workspace')
      }
    })

    return () => {
      active = false
    }
  }, [router])

  return (
    <div className="flex h-full items-center justify-center">
      <Spinner size="lg" decorative />
    </div>
  )
}
