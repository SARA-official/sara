/**
 * Test-only rendering harness for the toolbar pane.
 *
 * The catalogue below is the exact `tasks` fragment this pane needs, in both locales, German in Du
 * from the first draft. `messages/{en,de}/tasks.json` has a single writer (wave 3); the new keys
 * live here until they land there, and this is the contract handed over verbatim. Keys that already
 * exist in the shipped catalogue are copied as-is.
 *
 * `status` sits beside `tasks`, not inside it: the filter menu labels a workflow status with
 * `STATUS_TRANSLATION_KEY`, which is a fully qualified `status.*` key resolved through the root
 * translator.
 */

import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ComponentProps, ReactElement } from 'react'

type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const tasksMessagesEn = {
  screen: {
    toolbarLabel: 'Task filters and views',
  },
  views: {
    board: 'Board',
    table: 'List',
  },
  lenses: {
    everything: 'Everything',
    needsMe: 'Needs me',
    agents: 'Agents',
  },
  actions: {
    createTask: 'New task',
    search: 'Search tasks',
    clearFilters: 'Clear filters',
  },
  toolbar: {
    lensGroup: 'Which tasks',
    viewGroup: 'View',
    columnsStatus: 'Columns: Status',
    columnsBy: 'Columns by',
    columnsByStatus: 'Status',
    manageColumns: 'Manage columns',
    display: 'Display',
    more: 'More controls',
    shortcuts: {
      title: 'Keyboard shortcuts',
      open: 'Open this overview',
      columns: 'On a column heading: go to the previous or next column',
      move: 'Move the focused card',
      choose: 'Choose a column in the menu',
      confirm: 'Move, or create the task',
      close: 'Close the menu or the field',
      closeDialog: 'Close keyboard shortcuts',
    },
    board: {
      all: 'All boards',
      open: 'Switch board',
    },
    lensUnavailable: {
      everything: 'This lens cannot be applied right now',
      needsMe: 'Needs me cannot be applied: this screen does not know yet which profile is yours',
      agents:
        'Agents cannot be applied: the task list can be narrowed to one named AI employee, not to all of them',
    },
    search: { label: 'Search', placeholder: 'Search tasks', close: 'Clear and close the search' },
    filters: {
      label: 'Filter',
      title: 'Filter tasks',
      status: 'Status',
      priority: 'Priority',
      board: 'Board',
      any: 'Any',
      anyBoard: 'Any board',
      boardSearch: 'Search boards',
      boardEmpty: 'No board has that name',
    },
    sort: {
      label: 'Sort',
      title: 'Sort tasks',
      direction: 'Direction',
      asc: 'Ascending',
      desc: 'Descending',
    },
  },
  table: {
    columns: {
      title: 'Title',
      status: 'Status',
      priority: 'Priority',
      due_date: 'Due',
      updated_at: 'Updated',
    },
  },
  priority: {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    urgent: 'Urgent',
  },
} as const

export const tasksMessagesDe = {
  screen: {
    toolbarLabel: 'Filter und Ansichten',
  },
  views: {
    board: 'Board',
    table: 'Liste',
  },
  lenses: {
    everything: 'Alles',
    needsMe: 'Braucht dich',
    agents: 'Agenten',
  },
  actions: {
    createTask: 'Neue Aufgabe',
    search: 'Aufgaben suchen',
    clearFilters: 'Filter zurücksetzen',
  },
  toolbar: {
    lensGroup: 'Welche Aufgaben',
    viewGroup: 'Ansicht',
    columnsStatus: 'Spalten: Status',
    columnsBy: 'Spalten nach',
    columnsByStatus: 'Status',
    manageColumns: 'Spalten verwalten',
    display: 'Anzeige',
    more: 'Weitere Steuerelemente',
    shortcuts: {
      title: 'Tastaturkürzel',
      open: 'Diese Übersicht öffnen',
      columns: 'Auf einem Spaltenkopf: zur vorigen oder nächsten Spalte',
      move: 'Fokussierte Karte verschieben',
      choose: 'Im Menü eine Spalte wählen',
      confirm: 'Verschieben oder Aufgabe anlegen',
      close: 'Menü oder Eingabe schließen',
      closeDialog: 'Tastaturkürzel schließen',
    },
    board: {
      all: 'Alle Boards',
      open: 'Board wechseln',
    },
    lensUnavailable: {
      everything: 'Dieser Blickwinkel lässt sich gerade nicht anwenden',
      needsMe:
        '„Braucht dich“ lässt sich nicht anwenden: dieser Bildschirm weiß noch nicht, welches Profil deins ist',
      agents:
        '„Agenten“ lässt sich nicht anwenden: die Liste lässt sich auf einen benannten KI-Mitarbeiter eingrenzen, nicht auf alle',
    },
    search: {
      placeholder: 'Aufgaben suchen',
      close: 'Suche leeren und schließen',
    },
    filters: {
      label: 'Filter',
      title: 'Aufgaben filtern',
      status: 'Status',
      priority: 'Priorität',
      board: 'Board',
      any: 'Alle',
      anyBoard: 'Jedes Board',
      boardSearch: 'Boards suchen',
      boardEmpty: 'Kein Board heißt so',
    },
    sort: {
      label: 'Sortierung',
      title: 'Aufgaben sortieren',
      direction: 'Richtung',
      asc: 'Aufsteigend',
      desc: 'Absteigend',
    },
  },
  table: {
    columns: {
      title: 'Titel',
      status: 'Status',
      priority: 'Priorität',
      due_date: 'Fällig',
      updated_at: 'Aktualisiert',
    },
  },
  priority: {
    low: 'Niedrig',
    medium: 'Mittel',
    high: 'Hoch',
    urgent: 'Dringend',
  },
} as const

/** Copied verbatim from `messages/{en,de}/status.json`. */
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
