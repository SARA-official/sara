import type { IconName } from '../../icons/icon-types'

export type NavigationArea = 'ask' | 'today' | 'work' | 'relations' | 'knowledge'

export type NavigationModuleKey =
  | 'chat'
  | 'home'
  | 'feed'
  | 'briefing'
  | 'notifications'
  | 'timeline'
  | 'activity'
  | 'inbox'
  | 'decide'
  | 'tasks'
  | 'work'
  | 'initiatives'
  | 'approvals'
  | 'proposals'
  | 'calendar'
  | 'contacts'
  | 'companies'
  | 'emails'
  | 'notes'
  | 'learnings'
  | 'media'
  | 'forum'
  | 'behaviors'
  | 'runtime'
  | 'emails-v2'

export interface NavigationAreaDefinition {
  area: NavigationArea
  href: string
  icon: IconName
  section: 'recents' | 'boards'
}

export const NAVIGATION_AREAS = [
  {
    area: 'ask',
    href: '/chat',
    icon: 'navigation.chat',
    section: 'recents',
  },
  {
    area: 'today',
    href: '/today',
    icon: 'navigation.start',
    section: 'recents',
  },
  {
    area: 'work',
    href: '/work',
    icon: 'navigation.tasks',
    section: 'boards',
  },
  {
    area: 'relations',
    href: '/contacts',
    icon: 'navigation.contacts',
    section: 'recents',
  },
  {
    area: 'knowledge',
    href: '/notes',
    icon: 'navigation.knowledge',
    section: 'recents',
  },
] as const satisfies readonly NavigationAreaDefinition[]

export const MODULE_AREA_MAP = {
  chat: 'ask',
  home: 'today',
  feed: 'today',
  briefing: 'today',
  notifications: 'today',
  timeline: 'today',
  activity: 'today',
  inbox: 'today',
  decide: 'work',
  tasks: 'work',
  work: 'work',
  initiatives: 'work',
  approvals: 'work',
  proposals: 'work',
  calendar: 'work',
  contacts: 'relations',
  companies: 'relations',
  emails: 'relations',
  notes: 'knowledge',
  learnings: 'knowledge',
  media: 'knowledge',
  forum: 'relations',
  behaviors: null,
  runtime: null,
  'emails-v2': null,
} as const satisfies Readonly<Record<NavigationModuleKey, NavigationArea | null>>

export const SIDEBAR_EXCLUDED_MODULES = [
  'forum',
  'behaviors',
  'runtime',
  'emails-v2',
] as const satisfies readonly NavigationModuleKey[]

export const PALETTE_ONLY_MODULES = ['forum'] as const satisfies readonly NavigationModuleKey[]

export const MODULE_NAVIGATION_ICON_MAP = {
  chat: 'navigation.chat',
  home: 'navigation.start',
  feed: 'navigation.feed',
  briefing: 'navigation.feed',
  notifications: 'navigation.notifications',
  timeline: 'navigation.timeline',
  activity: 'navigation.activity',
  inbox: 'navigation.inbox',
  decide: 'navigation.inbox',
  // The "Ansichten"/Views destination gets its own glyph so it no longer reads as a duplicate of
  // Work below; `navigation.tasks` keeps meaning Work (sidebar row and mobile tab bar area).
  tasks: 'navigation.views',
  work: 'navigation.tasks',
  initiatives: 'navigation.initiatives',
  approvals: 'navigation.approvals',
  proposals: 'navigation.proposals',
  calendar: 'navigation.calendar',
  contacts: 'navigation.contacts',
  companies: 'navigation.companies',
  emails: 'navigation.email',
  // The sidebar's Notes module row — distinct from `navigation.knowledge`, which stays Brain for
  // the AI-memory and contact-dossier surfaces that share that semantic.
  notes: 'navigation.notes',
  learnings: 'navigation.learnings',
  media: 'navigation.media',
  forum: 'navigation.forum',
  behaviors: 'navigation.behaviors',
  runtime: 'navigation.runtime',
  'emails-v2': 'navigation.email',
} as const satisfies Readonly<Record<NavigationModuleKey, IconName>>

export function resolveNavigationArea(
  moduleKey: NavigationModuleKey | null | undefined
): NavigationArea | null {
  return moduleKey ? MODULE_AREA_MAP[moduleKey] : null
}

export function sectionForArea(area: NavigationArea): 'recents' | 'boards' {
  return NAVIGATION_AREAS.find((item) => item.area === area)?.section ?? 'recents'
}

/** One search destination, shared by desktop and mobile navigation. */
export const SEARCH_NAVIGATION_ITEM = { id: 'search', href: '/search', icon: 'action.search' } as const
