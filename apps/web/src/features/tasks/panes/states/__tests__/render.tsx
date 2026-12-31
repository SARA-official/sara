/**
 * Test-only rendering harness for the states pane.
 *
 * The catalogue below is the exact fragment this pane needs, in both locales, German in Du.
 * `messages/{en,de}/tasks.json` has a single writer (W3), so `states.supportDetail` — the one key
 * the notice adds — lives here until it lands there; the rest is copied from the catalogue as-is.
 *
 * `errors` sits beside `tasks` rather than inside it, because that is where the shipped catalogue
 * puts it: a failure arrives from `normalizeApiError` addressed as `errors.<CODE>`, and the notice
 * resolves it through the root translator. Nesting it under `tasks` here would let the pane bind
 * itself to the `tasks` namespace and still look green.
 */

import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ComponentProps, ReactElement } from 'react'

type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const tasksMessagesEn = {
  states: {
    loading: 'Loading tasks',
    empty: 'No tasks yet',
    filteredEmpty: 'No tasks match this filter',
    partial: 'Some tasks could not be loaded',
    error: 'Tasks could not be loaded',
    forbidden: 'You do not have access to these tasks',
    supportDetail: 'Support detail',
  },
  actions: {
    clearFilters: 'Clear filters',
    retry: 'Try again',
    createTask: 'New task',
  },
} as const

export const tasksMessagesDe = {
  states: {
    loading: 'Aufgaben werden geladen',
    empty: 'Noch keine Aufgaben',
    filteredEmpty: 'Keine Aufgabe passt zu diesem Filter',
    partial: 'Einige Aufgaben konnten nicht geladen werden',
    error: 'Aufgaben konnten nicht geladen werden',
    forbidden: 'Du hast keinen Zugriff auf diese Aufgaben',
    supportDetail: 'Detail für den Support',
  },
  actions: {
    clearFilters: 'Filter zurücksetzen',
    retry: 'Erneut versuchen',
    createTask: 'Neue Aufgabe',
  },
} as const

/**
 * `HTTP_403` is copied verbatim from `messages/{en,de}/errors.json`; the `TASK_*` codes are proposed
 * for it under OD-6. Both are resolved through the root translator, which is the seam under test.
 */
export const errorMessagesEn = {
  HTTP_403: 'This is not available to you — the workspace decides who can open it',
  TASK_LIST_FAILED: 'The task list did not come back',
} as const

export const errorMessagesDe = {
  HTTP_403:
    'Das steht dir nicht zur Verfügung — der Arbeitsbereich entscheidet, wer es öffnen kann',
  TASK_LIST_FAILED: 'Die Aufgabenliste kam nicht zurück',
} as const

const catalogue: Record<TestLocale, { tasks: unknown; errors: unknown }> = {
  en: { tasks: tasksMessagesEn, errors: errorMessagesEn },
  de: { tasks: tasksMessagesDe, errors: errorMessagesDe },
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
