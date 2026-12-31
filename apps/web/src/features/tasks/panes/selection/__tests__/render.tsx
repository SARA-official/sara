/**
 * Test-only rendering harness for the selection pane.
 *
 * The catalogue below is the exact fragment this pane needs, in both locales, German in Du.
 * `messages/{en,de}/tasks.json` has a single writer (W3), so the keys the bar introduces live here
 * until they land there; this file is the handover, verbatim.
 *
 * The scope sentence carries a `{count}` argument on purpose: "Applies to the 50 loaded tasks" is
 * the truthful version of a scope claim, and the number comes from the caller, which is the only
 * place that knows how long the loaded page is.
 *
 * `status` and `errors` sit beside `tasks` rather than inside it, because that is where the shipped
 * catalogue puts them, and because every per-item failure reason is an `errors.<CODE>` resolved
 * through the root translator.
 */

import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ComponentProps, ReactElement } from 'react'

import type { TaskBulkCommandResponse } from '@sara/contracts'

import {
  toTaskBulkOutcome,
  type TaskBulkCommandKind,
  type TaskBulkOutcome,
} from '../../../data/bulk-commands'

type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const tasksMessagesEn = {
  actions: {
    delete: 'Delete',
    clearSelection: 'Clear selection',
    dismiss: 'Dismiss',
    retryFailures: 'Try the failed tasks again',
  },
  selection: {
    regionLabel: 'Selection actions',
    count: '{count, plural, one {# task selected} other {# tasks selected}}',
    /* Two scope sentences, and the pane renders whichever key the caller hands it: the param-free
       one is what a caller with no page length can say truthfully, and `scopeLoaded` is the better
       sentence for a caller that knows how long the loaded page is. Keeping both means adding the
       count never breaks a call site that does not pass one. */
    scope: 'Selection covers this page only',
    scopeLoaded: 'Applies to the {count} loaded tasks',
    limit: 'One command changes at most {max} tasks',
    setStatus: 'Set status',
    setPriority: 'Set priority',
    assign: 'Assign',
    assignEmpty: 'No one matches that',
    assignSearchPlaceholder: 'Search by name',
    assigneeKind: {
      user: 'User',
      agent: 'AI employee',
    },
    moveToBoard: 'Move to board',
    moveEmpty: 'No board matches that',
    moveSearchPlaceholder: 'Search boards',
    delete: {
      title: 'Delete these tasks',
      verb: 'Delete',
      target: '{count, plural, one {# selected task} other {# selected tasks}}',
      consequence: 'They leave every board and list, and nothing in SARA brings them back',
      cancel: 'Keep them',
      confirm: 'Delete them',
    },
  },
  bulk: {
    outcome: {
      empty: 'Nothing was selected, so nothing changed',
      updated: {
        allSucceeded: '{succeeded, plural, one {# task updated} other {# tasks updated}}',
        allFailed:
          '{failed, plural, one {# task could not be updated} other {# tasks could not be updated}}',
        partial: '{succeeded} of {requested} updated, {failed} failed',
      },
      moved: {
        allSucceeded: '{succeeded, plural, one {# task moved} other {# tasks moved}}',
        allFailed:
          '{failed, plural, one {# task could not be moved} other {# tasks could not be moved}}',
        partial: '{succeeded} of {requested} moved, {failed} failed',
      },
      deleted: {
        allSucceeded: '{succeeded, plural, one {# task deleted} other {# tasks deleted}}',
        allFailed:
          '{failed, plural, one {# task could not be deleted} other {# tasks could not be deleted}}',
        partial: '{succeeded} of {requested} deleted, {failed} failed',
      },
    },
  },
  priority: {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    urgent: 'Urgent',
  },
  relations: {
    noAssignee: 'Unassigned',
    noBoard: 'No board',
  },
} as const

export const tasksMessagesDe = {
  actions: {
    delete: 'Löschen',
    clearSelection: 'Auswahl aufheben',
    dismiss: 'Ausblenden',
    retryFailures: 'Fehlgeschlagene Aufgaben erneut versuchen',
  },
  selection: {
    regionLabel: 'Aktionen für die Auswahl',
    count: '{count, plural, one {# Aufgabe ausgewählt} other {# Aufgaben ausgewählt}}',
    scope: 'Die Auswahl gilt nur für diese Seite',
    scopeLoaded: 'Gilt für die {count} geladenen Aufgaben',
    limit: 'Ein Befehl ändert höchstens {max} Aufgaben',
    setStatus: 'Status setzen',
    setPriority: 'Priorität setzen',
    assign: 'Zuweisen',
    assignEmpty: 'Dazu passt niemand',
    assignSearchPlaceholder: 'Nach Namen suchen',
    assigneeKind: {
      user: 'Nutzer',
      agent: 'KI-Mitarbeiter',
    },
    moveToBoard: 'Auf ein Board verschieben',
    moveEmpty: 'Dazu passt kein Board',
    moveSearchPlaceholder: 'Boards suchen',
    delete: {
      title: 'Diese Aufgaben löschen',
      verb: 'Löschen',
      target: '{count, plural, one {# ausgewählte Aufgabe} other {# ausgewählte Aufgaben}}',
      consequence:
        'Sie verschwinden aus allen Boards und Listen, und in SARA holt sie nichts zurück',
      cancel: 'Behalten',
      confirm: 'Löschen',
    },
  },
  bulk: {
    outcome: {
      empty: 'Nichts ausgewählt, also wurde nichts geändert',
      updated: {
        allSucceeded:
          '{succeeded, plural, one {# Aufgabe aktualisiert} other {# Aufgaben aktualisiert}}',
        allFailed:
          '{failed, plural, one {# Aufgabe konnte nicht aktualisiert werden} other {# Aufgaben konnten nicht aktualisiert werden}}',
        partial: '{succeeded} von {requested} aktualisiert, {failed} fehlgeschlagen',
      },
      moved: {
        allSucceeded:
          '{succeeded, plural, one {# Aufgabe verschoben} other {# Aufgaben verschoben}}',
        allFailed:
          '{failed, plural, one {# Aufgabe konnte nicht verschoben werden} other {# Aufgaben konnten nicht verschoben werden}}',
        partial: '{succeeded} von {requested} verschoben, {failed} fehlgeschlagen',
      },
      deleted: {
        allSucceeded: '{succeeded, plural, one {# Aufgabe gelöscht} other {# Aufgaben gelöscht}}',
        allFailed:
          '{failed, plural, one {# Aufgabe konnte nicht gelöscht werden} other {# Aufgaben konnten nicht gelöscht werden}}',
        partial: '{succeeded} von {requested} gelöscht, {failed} fehlgeschlagen',
      },
    },
  },
  priority: {
    low: 'Niedrig',
    medium: 'Mittel',
    high: 'Hoch',
    urgent: 'Dringend',
  },
  relations: {
    noAssignee: 'Nicht zugewiesen',
    noBoard: 'Kein Board',
  },
} as const

/** Copied verbatim from `messages/{en,de}/status.json`. */
const statusMessagesEn = {
  backlog: 'Backlog',
  todo: 'To do',
  inProgress: 'In progress',
  review: 'Review',
  done: 'Done',
  cancelled: 'Cancelled',
} as const

const statusMessagesDe = {
  backlog: 'Backlog',
  todo: 'Zu erledigen',
  inProgress: 'In Arbeit',
  review: 'Prüfung',
  done: 'Erledigt',
  cancelled: 'Abgebrochen',
} as const

/** Proposed for `messages/{en,de}/errors.json` under OD-6 — one line per per-item reason. */
export const errorMessagesEn = {
  TASK_DELETE_FORBIDDEN: 'This task belongs to someone else in the workspace',
  TASK_CONFLICT: 'This task changed while the command was running',
  TASK_NOT_FOUND: 'This task is no longer there',
} as const

export const errorMessagesDe = {
  TASK_DELETE_FORBIDDEN: 'Diese Aufgabe gehört einem anderen Nutzer im Arbeitsbereich',
  TASK_CONFLICT: 'Diese Aufgabe hat sich während des Befehls geändert',
  TASK_NOT_FOUND: 'Diese Aufgabe gibt es nicht mehr',
} as const

const catalogue: Record<TestLocale, { tasks: unknown; status: unknown; errors: unknown }> = {
  en: { tasks: tasksMessagesEn, status: statusMessagesEn, errors: errorMessagesEn },
  de: { tasks: tasksMessagesDe, status: statusMessagesDe, errors: errorMessagesDe },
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

/**
 * An outcome built through the real mapping, from a response shaped like the backend's.
 *
 * The command defaults to `status` because that is the plain case the rendering tests are about;
 * the tests that are about the verb pass their own, and a delete built here reports as a delete.
 */
export function bulkOutcome(
  response: TaskBulkCommandResponse,
  command: TaskBulkCommandKind = 'status'
): TaskBulkOutcome {
  return toTaskBulkOutcome(response, command)
}
