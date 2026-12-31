import { LayoutDashboard, Settings, SlidersHorizontal, Sparkles } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

export interface LauncherRouteItem {
  key: string
  label: string
  href: string
  description: string
  icon: LucideIcon
  badge: string
}

export const LAUNCHER_UTILITY_ROUTES: LauncherRouteItem[] = [
  {
    key: 'launcher',
    label: 'Launcher',
    href: '/launcher',
    description: 'Visual route map for the workspace.',
    icon: Sparkles,
    badge: 'Utility',
  },
  {
    key: 'settings-modules',
    label: 'Modules',
    href: '/settings/modules',
    description: 'Control module visibility, activation, and order.',
    icon: SlidersHorizontal,
    badge: 'Control',
  },
  {
    key: 'settings-dashboard',
    label: 'Operations',
    href: '/operations',
    description: 'Admin metrics and operational reporting.',
    icon: LayoutDashboard,
    badge: 'Admin',
  },
  {
    key: 'settings',
    label: 'Settings',
    href: '/settings',
    description: 'Tenant and user preferences.',
    icon: Settings,
    badge: 'System',
  },
]
