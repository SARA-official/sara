/**
 * Test-only rendering harness for the table pane.
 *
 * The catalogue below is the exact `tasks` fragment this pane needs, in both locales.
 * `messages/{en,de}/tasks.json` has a single writer (wave 3), so the new keys live here until they
 * land there; this is the contract handed over, verbatim, German in Du from the first draft rather
 * than translated later. Keys that already exist in the shipped catalogue are copied as-is.
 *
 * `status` sits beside `tasks` rather than inside it, because that is where the shipped catalogue
 * puts it: `StatusBadge` resolves `STATUS_TRANSLATION_KEY`, which is a fully qualified `status.*`
 * key read through the root translator. Nesting it under `tasks` here would let the pane bind
 * itself to the wrong namespace and still look green.
 *
 * Only the message catalogue is faked. The component, the design-system primitives and the read
 * model mapping are the real ones.
 */

import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ComponentProps, ReactElement } from 'react'

type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const tasksMessagesEn = {
  table: {
    caption: 'Tasks, {total} in total',
    captionRefreshing: 'Tasks, the total is being refreshed',
    refreshing: 'Refreshing — these rows still answer the previous filter',
    scrollRegion: 'Task table',
    selectPage: 'Select every task on this page',
    selectRow: 'Select {title}',
    openTask: 'Open {title}',
    columns: {
      title: 'Task',
      status: 'Status',
      priority: 'Priority',
      assignee: 'Assignee',
      due_date: 'Due',
      milestone: 'Milestone',
      updated_at: 'Changed',
      progress: 'Steps',
    },
    day: {
      today: 'Today',
      tomorrow: 'Tomorrow',
      yesterday: 'Yesterday',
      daysAgo: '{count, plural, one {# day ago} other {# days ago}}',
    },
    pending: {
      id: 'ID',
      milestone: 'Milestone',
    },
    balance: {
      total: '{count, plural, one {# task} other {# tasks}}',
      withAgent: '{count} with an agent',
    },
    pagination: {
      label: 'Pages',
      position: 'Page {page} of {totalPages}',
      previous: 'Previous page',
      next: 'Next page',
    },
  },
  states: {
    empty: 'No tasks yet',
    emptyDetail: 'Create the first task to see it here',
  },
  priority: {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    urgent: 'Urgent',
  },
  progress: {
    completed: '{completed} of {total} done',
  },
  relations: {
    noAssignee: 'Unassigned',
  },
} as const

export const tasksMessagesDe = {
  table: {
    caption: 'Aufgaben, {total} insgesamt',
    captionRefreshing: 'Aufgaben, die Gesamtzahl wird gerade aktualisiert',
    refreshing: 'Wird aktualisiert — diese Zeilen gehören noch zum vorherigen Filter',
    scrollRegion: 'Aufgabentabelle',
    selectPage: 'Alle Aufgaben auf dieser Seite auswählen',
    selectRow: '{title} auswählen',
    openTask: '{title} öffnen',
    columns: {
      title: 'Aufgabe',
      status: 'Status',
      priority: 'Priorität',
      assignee: 'Zuständig',
      due_date: 'Fällig',
      milestone: 'Meilenstein',
      updated_at: 'Geändert',
      progress: 'Schritte',
    },
    day: {
      today: 'Heute',
      tomorrow: 'Morgen',
      yesterday: 'Gestern',
      daysAgo: '{count, plural, one {vor # Tag} other {vor # Tagen}}',
    },
    pending: {
      id: 'ID',
      milestone: 'Meilenstein',
    },
    balance: {
      total: '{count, plural, one {# Aufgabe} other {# Aufgaben}}',
      withAgent: '{count} bei Agenten',
    },
    pagination: {
      label: 'Seiten',
      position: 'Seite {page} von {totalPages}',
      previous: 'Vorherige Seite',
      next: 'Nächste Seite',
    },
  },
  states: {
    empty: 'Noch keine Aufgaben',
    emptyDetail: 'Lege die erste Aufgabe an, dann erscheint sie hier',
  },
  priority: {
    low: 'Niedrig',
    medium: 'Mittel',
    high: 'Hoch',
    urgent: 'Dringend',
  },
  progress: {
    completed: '{completed} von {total} erledigt',
  },
  relations: {
    noAssignee: 'Nicht zugewiesen',
  },
} as const

/** Copied verbatim from `messages/{en,de}/status.json` — the badge resolves these through root. */
export const statusMessagesEn = {
  backlog: 'Backlog',
  todo: 'To do',
  inProgress: 'In progress',
  review: 'Review',
  done: 'Done',
  cancelled: 'Cancelled',
} as const

export const statusMessagesDe = {
  backlog: 'Backlog',
  todo: 'Zu erledigen',
  inProgress: 'In Arbeit',
  review: 'Prüfung',
  done: 'Erledigt',
  cancelled: 'Abgebrochen',
} as const

const catalogue: Record<TestLocale, { tasks: unknown; status: unknown }> = {
  en: { tasks: tasksMessagesEn, status: statusMessagesEn },
  de: { tasks: tasksMessagesDe, status: statusMessagesDe },
}

export function renderWithTaskMessages(
  ui: ReactElement,
  options: Omit<RenderOptions, 'wrapper'> & { locale?: TestLocale } = {}
) {
  const { locale = 'en', ...renderOptions } = options

  return render(ui, {
    ...renderOptions,
    wrapper: ({ children }) => (
      <NextIntlClientProvider
        locale={locale}
        messages={catalogue[locale] as ProviderMessages}
        timeZone="Europe/Berlin"
      >
        {children}
      </NextIntlClientProvider>
    ),
  })
}
