'use client'

import type { ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { SettingsLayout, SETTINGS_PROCESSES_HREF } from '@/components/settings/SettingsLayout'

/**
 * `/automations` is the processes page of the workspace settings, so it renders inside the settings
 * layout and keeps the settings rail. Its children (the full-screen builder at
 * `/automations/:id/builder`) stay outside it.
 */
export function AutomationsSettingsFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const normalized =
    pathname && pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname

  if (normalized !== SETTINGS_PROCESSES_HREF) return <>{children}</>
  return <SettingsLayout>{children}</SettingsLayout>
}
