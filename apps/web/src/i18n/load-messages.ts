import type { UiLocale } from './config'

const namespaceLoaders = {
  companion: {
    en: () => import('../../messages/en/companion.json'),
    de: () => import('../../messages/de/companion.json'),
  },
  common: {
    en: () => import('../../messages/en/common.json'),
    de: () => import('../../messages/de/common.json'),
  },
  navigation: {
    en: () => import('../../messages/en/navigation.json'),
    de: () => import('../../messages/de/navigation.json'),
  },
  notifications: {
    en: () => import('../../messages/en/notifications.json'),
    de: () => import('../../messages/de/notifications.json'),
  },
  status: {
    en: () => import('../../messages/en/status.json'),
    de: () => import('../../messages/de/status.json'),
  },
  errors: {
    en: () => import('../../messages/en/errors.json'),
    de: () => import('../../messages/de/errors.json'),
  },
  auth: {
    en: () => import('../../messages/en/auth.json'),
    de: () => import('../../messages/de/auth.json'),
  },
  today: {
    en: () => import('../../messages/en/today.json'),
    de: () => import('../../messages/de/today.json'),
  },
  start: {
    en: () => import('../../messages/en/start.json'),
    de: () => import('../../messages/de/start.json'),
  },
  tasks: {
    en: () => import('../../messages/en/tasks.json'),
    de: () => import('../../messages/de/tasks.json'),
  },
  work: {
    en: () => import('../../messages/en/work.json'),
    de: () => import('../../messages/de/work.json'),
  },
  chat: {
    en: () => import('../../messages/en/chat.json'),
    de: () => import('../../messages/de/chat.json'),
  },
  email: {
    en: () => import('../../messages/en/email.json'),
    de: () => import('../../messages/de/email.json'),
  },
  calendar: {
    en: () => import('../../messages/en/calendar.json'),
    de: () => import('../../messages/de/calendar.json'),
  },
  settings: {
    en: () => import('../../messages/en/settings.json'),
    de: () => import('../../messages/de/settings.json'),
  },
  employees: {
    en: () => import('../../messages/en/employees.json'),
    de: () => import('../../messages/de/employees.json'),
  },
  initiatives: {
    en: () => import('../../messages/en/initiatives.json'),
    de: () => import('../../messages/de/initiatives.json'),
  },
  crm: {
    en: () => import('../../messages/en/crm.json'),
    de: () => import('../../messages/de/crm.json'),
  },
  workflow: {
    en: () => import('../../messages/en/workflow.json'),
    de: () => import('../../messages/de/workflow.json'),
  },
  briefing: {
    en: () => import('../../messages/en/briefing.json'),
    de: () => import('../../messages/de/briefing.json'),
  },
  briefingSettings: {
    en: () => import('../../messages/en/briefing-settings.json'),
    de: () => import('../../messages/de/briefing-settings.json'),
  },
  feed: {
    en: () => import('../../messages/en/feed.json'),
    de: () => import('../../messages/de/feed.json'),
  },
  operations: {
    en: () => import('../../messages/en/operations.json'),
    de: () => import('../../messages/de/operations.json'),
  },
  knowledge: {
    en: () => import('../../messages/en/knowledge.json'),
    de: () => import('../../messages/de/knowledge.json'),
  },
  boards: {
    en: () => import('../../messages/en/boards.json'),
    de: () => import('../../messages/de/boards.json'),
  },
  objects: {
    en: () => import('../../messages/en/objects.json'),
    de: () => import('../../messages/de/objects.json'),
  },
  boardRelations: {
    en: () => import('../../messages/en/board-relations.json'),
    de: () => import('../../messages/de/board-relations.json'),
  },
  help: {
    en: () => import('../../messages/en/help.json'),
    de: () => import('../../messages/de/help.json'),
  },
  dam: {
    en: () => import('../../messages/en/dam.json'),
    de: () => import('../../messages/de/dam.json'),
  },
} as const

export type AppMessages = Record<string, unknown>

export async function loadMessages(locale: UiLocale, paths?: readonly string[] | null): Promise<AppMessages> {
  const namespaces = paths ? new Set(paths.map(path => path.split('.')[0])) : null
  const entries = await Promise.all(
    Object.entries(namespaceLoaders)
      .filter(([namespace]) => !namespaces || namespaces.has(namespace))
      .map(async ([namespace, loaders]) => {
        const catalogueModule = await loaders[locale]()
        return [namespace, catalogueModule.default] as const
      })
  )

  return Object.fromEntries(entries)
}
