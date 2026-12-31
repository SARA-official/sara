import {
  Activity,
  Bell,
  Brain,
  CalendarDays,
  CheckSquare,
  Cpu,
  FileText,
  FolderKanban,
  HardDrive,
  History,
  Home,
  Inbox,
  Lightbulb,
  ListChecks,
  Mail,
  MessageSquare,
  NotebookText,
  ShieldCheck,
  Users,
  Workflow,
  Building,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

export interface ModuleCatalogItem {
  key: string
  label: string
  href: string
  description: string
  icon: LucideIcon
  matchMode?: 'exact' | 'prefix'
  routeAliases?: string[]
}

export const MODULE_CATALOG: ModuleCatalogItem[] = [
  {
    key: 'home',
    label: 'Today',
    href: '/today',
    description: 'Primary workspace re-entry surface.',
    icon: Home,
    matchMode: 'exact',
  },
  {
    key: 'inbox',
    label: 'Inbox',
    href: '/inbox',
    description: 'Unified inbox for incoming work and communication.',
    icon: Inbox,
  },
  {
    key: 'decide',
    label: 'Decide',
    href: '/decide',
    description: 'Mail drafts, proposals and questions awaiting your decision.',
    icon: Inbox,
  },
  {
    key: 'work',
    label: 'Work',
    href: '/work',
    description: 'Three views for current work.',
    icon: ListChecks,
  },
  {
    key: 'tasks',
    label: 'Views',
    href: '/tasks',
    description: 'Task board and execution workspace.',
    icon: CheckSquare,
    routeAliases: ['/boards'],
  },
  {
    key: 'notifications',
    label: 'Notifications',
    href: '/notifications',
    description: 'Issues and review-ready work that needs attention.',
    icon: Bell,
  },
  {
    key: 'initiatives',
    label: 'Initiatives',
    href: '/initiatives',
    description: 'Initiative planning and tracking.',
    icon: FolderKanban,
  },
  {
    key: 'contacts',
    label: 'Contacts',
    href: '/contacts',
    description: 'Contact records and relationship context.',
    icon: Users,
  },
  {
    key: 'companies',
    label: 'Companies',
    href: '/companies',
    description: 'Company accounts and organizational context.',
    icon: Building,
  },
  {
    key: 'notes',
    label: 'Notes',
    href: '/notes',
    description: 'Notes workspace and knowledge capture.',
    icon: NotebookText,
  },
  {
    key: 'proposals',
    label: 'Proposals',
    href: '/proposals',
    description: 'Proposal generation and review.',
    icon: FileText,
  },
  {
    key: 'briefing',
    label: 'Briefing',
    href: '/briefing',
    description: 'Saved briefing, sources and decisions.',
    icon: ListChecks,
  },
  {
    key: 'approvals',
    label: 'Approvals',
    href: '/approvals',
    description: 'Approval queue for gated AI and workflow actions.',
    icon: ShieldCheck,
  },
  {
    key: 'learnings',
    label: 'Learnings',
    href: '/learnings',
    description: 'Captured learnings and playbook refinement.',
    icon: Lightbulb,
  },
  {
    key: 'emails',
    label: 'E-Mails',
    href: '/emails',
    description: 'Email workspace and message operations.',
    icon: Mail,
    matchMode: 'exact',
  },
  {
    key: 'runtime',
    label: 'Runtime',
    href: '/operations/runtime',
    description: 'Runtime bindings, validation, and activation guardrails.',
    icon: Cpu,
  },
  {
    key: 'behaviors',
    label: 'Behaviors',
    href: '/automations',
    description: 'Visual behavior graph builder and workflow controls.',
    icon: Workflow,
  },
  {
    key: 'timeline',
    label: 'Timeline',
    href: '/timeline',
    description: 'Chronological activity and operational history.',
    icon: History,
  },
  {
    key: 'activity',
    label: 'Activity',
    href: '/operations/activity-overview',
    description: 'Measured activity overview: focus, flow, tasks, objects and events.',
    icon: Activity,
  },
  {
    key: 'chat',
    label: 'Chat',
    href: '/chat',
    description: 'Chat assistant workspace.',
    icon: MessageSquare,
  },
  {
    key: 'forum',
    label: 'Forum',
    href: '/forum',
    description: 'Forum and discussion workspace.',
    icon: Brain,
  },
  {
    key: 'calendar',
    label: 'Calendar',
    href: '/calendar',
    description: 'Calendar scheduling and event management.',
    icon: CalendarDays,
  },
  {
    key: 'media',
    label: 'Media',
    href: '/dam',
    description: 'Digital asset and media management.',
    icon: HardDrive,
  },
]

export type ModuleKey = (typeof MODULE_CATALOG)[number]['key']

export type ModulePlacement = 'top' | 'more'
export type ModuleNavigationGroup = ModulePlacement | 'hidden'

export interface ModuleState {
  active: boolean
  show: boolean
  placement?: ModulePlacement
}

// Media follows the desktop primary placement on both desktop and mobile Menu.
const DEFAULT_TOP_MODULES = new Set<ModuleKey>([
  'home',
  'chat',
  'work',
  'contacts',
  'companies',
  'notes',
  'media',
])

export function resolveModulePlacement(key: ModuleKey, state?: ModuleState): ModulePlacement {
  return state?.placement ?? (DEFAULT_TOP_MODULES.has(key) ? 'top' : 'more')
}

export function resolveModuleNavigationGroup(
  key: ModuleKey,
  state?: ModuleState
): ModuleNavigationGroup {
  if (state?.active === false || state?.show === false) return 'hidden'
  return resolveModulePlacement(key, state)
}

export function getDefaultModuleStates(): Record<ModuleKey, ModuleState> {
  return Object.fromEntries(
    MODULE_CATALOG.map((module) => [
      module.key as ModuleKey,
      {
        active: true,
        show: true,
      },
    ])
  ) as Record<ModuleKey, ModuleState>
}

export function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1)
  }
  return pathname
}

export function matchesModulePath(module: ModuleCatalogItem, pathname: string): boolean {
  const normalizedPathname = normalizePathname(pathname)
  const modulePaths = [module.href, ...(module.routeAliases || [])]

  if ((module.matchMode || 'prefix') === 'exact') {
    return modulePaths.some((modulePath) => normalizedPathname === modulePath)
  }

  return modulePaths.some(
    (modulePath) =>
      normalizedPathname === modulePath || normalizedPathname.startsWith(`${modulePath}/`)
  )
}

export function findModuleByPath(pathname: string): ModuleCatalogItem | null {
  const normalizedPathname = normalizePathname(pathname)
  return MODULE_CATALOG.find((module) => matchesModulePath(module, normalizedPathname)) || null
}
