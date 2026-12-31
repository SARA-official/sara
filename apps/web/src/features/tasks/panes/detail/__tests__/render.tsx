/**
 * Test-only rendering harness for the detail pane.
 *
 * The catalogue below is the exact fragment this pane needs. `messages/{en,de}/tasks.json` has a
 * single writer (W3), so the keys the drawer introduces live here until they land there, and this
 * file is the handover — verbatim, in both locales, German in Du from the start.
 *
 * `status` and `errors` sit beside `tasks` rather than inside it, because that is where the shipped
 * catalogue puts them: a status label is addressed as `status.inProgress` and a failed edit arrives
 * from `normalizeApiError` as `errors.<CODE>`. Nesting either under `tasks` here would let the pane
 * bind itself to the `tasks` namespace and still look green.
 *
 * The catalogue and signed-out auth client are fixtures. Components, primitives and the read
 * model mapping under test are the real ones.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ComponentProps, ReactElement } from 'react'
import { vi } from 'vitest'
import navigationEn from '../../../../../../messages/en/navigation.json'
import navigationDe from '../../../../../../messages/de/navigation.json'

import type { TaskReadModelItem } from '@sara/contracts'

import {
  errorMessagesDe as shippedErrorsDe,
  errorMessagesEn as shippedErrorsEn,
} from '@/i18n/error-catalogues'

// AuthContext starts its session lookup at module load. Unit fixtures never open a real client.
vi.mock('@/lib/supabase/client', () => {
  const client = { auth: { getSession: async () => ({ data: { session: null }, error: null }) } }
  return { supabase: () => client, getSupabaseClient: () => client, createClient: () => client }
})

import { AuthContext } from '@/lib/supabase/auth-context'

import { taskItem } from '../../../model/__tests__/fixtures'
import { toTaskDetailView, type TaskDetailView } from '../../../model/read-model'

type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const tasksMessagesEn = {
  actions: {
    close: 'Close',
    previous: 'Previous task',
    next: 'Next task',
    retry: 'Try again',
  },
  detail: {
    boardProperties: {
      options: 'Options for {name}',
      showAction: 'Show',
      empty: 'Empty',
      relationTarget: { task: 'Task', contact: 'Contact', company: 'Company' },
      title: 'Board properties',
      configure: 'Show properties',
      hide: 'Hide {name}',
      show: 'Show {name}',
      more: '{count, plural, one {# more property} other {# more properties}}',
      allHidden: 'All Board properties are hidden.',
      unavailable: 'Board properties are unavailable for this task.',
      preferenceFailed: 'The property display choice could not be saved.',
      labelActions: {
        rename: 'Rename',
        edit: 'Edit',
        visibility: 'Visibility',
        duplicate: 'Duplicate',
        delete: 'Delete',
        reorder: 'Reorder',
        close: 'Close',
        grabber: 'Drag to reorder',
      },
    },
    mobile: {
      edit: 'Edit',
      save: 'Save',
      cancel: 'Cancel',
      addDescription: 'Add description',
      noDate: 'No date',
      moreProperties: '{count} more properties',
      fewerProperties: 'Fewer properties',
    },
    position: '{index} of {total}',
    more: 'More actions',
    actions: {
      duplicate: 'Duplicate',
      duplicated: 'Copy created',
      delete: 'Delete',
      deleted: '{count, plural, one {# task deleted} other {# tasks deleted}}',
      deleteConfirm: {
        title: 'Delete this task',
        verb: 'Delete',
        body: 'It leaves every board and list, and nothing in SARA brings it back',
        confirm: 'Delete it',
        cancel: 'Keep it',
      },
    },
    properties: {
      boards: 'Boards',
      automatic: 'Automatic',
      status: 'Status',
      assignee: 'Assignee',
      due: 'Due',
      priority: 'Priority',
      parent: 'Parent',
      partOf: 'Part of',
      board: 'Board',
    },
    sections: {
      description: 'Description',
    },
    steps: {
      title: 'Checklist',
      empty: 'No checklist items yet',
      loading: 'Loading checklist',
      error: 'Checklist could not be loaded',
      add: 'Add item',
      addPlaceholder: 'Describe the next checklist item',
      toggleDone: 'Mark {title} as done',
      toggleOpen: 'Mark {title} as not done',
      remove: 'Remove {title}',
      removeConfirmTitle: 'Remove this step',
      removeConfirmVerb: 'Remove',
      removeConfirmBody: 'It leaves this task, and nothing in SARA brings it back',
      removeConfirmAction: 'Remove it',
      removeConfirmCancel: 'Keep it',
    },
    children: {
      add: 'Add subtask',
      addPlaceholder: 'What needs to be done',
      assigneeUnavailable: 'Assignee unavailable',
      cancel: 'Cancel',
      create: 'Create subtask',
      creating: 'Creating subtask',
      due: 'Due {date}',
      empty: 'No subtasks yet',
      error: 'Subtasks could not be loaded',
      loading: 'Loading subtasks',
      newTitle: 'Subtask title',
      noDue: 'No due date',
      oneLevel: 'This subtask cannot have another subtask level.',
      parentLoading: 'Loading parent task',
      parentUnavailable: 'Parent task unavailable',
      title: 'Subtasks',
    },
    noDescription: 'No description yet',
    assigneeKind: {
      user: 'User',
      agent: 'AI employee',
    },
    assigneeEmpty: 'No one matches that',
    assigneeSearch: 'Search users and AI employees',
    assigneeSearchPlaceholder: 'Search by name',
    valueSearch: {
      label: 'Search {property}',
      placeholder: 'Search options',
      empty: 'No matching options',
    },
    board: {
      empty: 'No Board matches that',
      moved: '{title} is now on {board} and has left this Board view.',
      none: 'No board',
      search: 'Search Boards',
      searchPlaceholder: 'Search by name',
      unavailable: "Boards could not be loaded, so this Task's Board cannot be changed right now.",
    },
    boardMemberships: {
      add: 'Add Board',
      cancel: 'Cancel',
      removeConfirm: 'Remove {board} from this task?',
      actions: {
        hide: 'Hide',
        hideBoard: 'Hide {board}',
        remove: 'Remove',
        removeBoard: 'Remove {board}',
        reset: 'Reset',
        resetBoard: 'Reset {board}',
        retry: 'Retry',
        show: 'Show',
        showBoard: 'Show {board}',
      },
      badges: {
        archivedReadOnly: 'Archived · read-only',
        excluded: 'Excluded',
        explicitInclude: 'Explicit include',
        scopeDerived: 'Scope-derived',
        scopeExcluded: 'Scope-derived exclude',
      },
      comboboxLabel: 'Additional Boards combobox',
      description: 'Show this Task on more Boards without changing its Primary Board.',
      empty: 'No additional Board memberships.',
      emptySearch: 'No available Boards found',
      errors: {
        primaryBoardPrecedence:
          'This Board is now the Primary Board. Open its chip menu to remove it before changing its membership.',
        updateFailed: 'Board memberships could not be updated.',
      },
      loading: 'Loading Board memberships…',
      noMoreBoards: 'No more active Boards',
      optionDescription: 'Add as an explicit Board',
      placeholder: 'Add another Board…',
      readOnly: {
        empty: 'This Task is not on a Board yet.',
        notice: 'Multiple Boards per Task are not active yet.',
        primaryLabel: 'Primary Board',
        unavailable: 'Board membership could not be loaded.',
      },
      searchLabel: 'Search Boards',
      searchPlaceholder: 'Search Boards…',
      title: 'Additional Boards',
    },
    clearDue: 'Remove date',
    dueDateEditor: {
      calendarLabel: 'Choose a due date',
      nextMonth: 'Next month',
      nextWeek: 'Next week',
      noDate: 'No date',
      previousMonth: 'Previous month',
      quickDates: 'Quick dates',
      today: 'Today',
      tomorrow: 'Tomorrow',
    },
    editTitle: 'Edit the task title',
    editDescription: 'Edit the description',
    titleRequired: 'A task needs a title, so this change was not saved',
    comments: {
      authorKind: { agent: 'AI employee', user: 'User' },
      cancelReply: 'Cancel reply',
      count: '{count}',
      empty: 'No comments yet. Ask a question and it is answered here.',
      emptyWithAssignee: 'No comments yet. Ask a question and {name} answers here.',
      error: 'These comments could not be loaded.',
      loading: 'Loading comments…',
      placeholder: 'Write a comment, or ask what is missing',
      mobilePlaceholder: 'Comment or ask',
      reply: 'Reply',
      replyingTo: 'Replying to {name}',
      runtimeNotNotified: 'Comment saved. SARA was not notified (runtime disabled).',
      send: 'Send',
      title: 'Comments',
      you: 'You',
    },
    retryHint: 'This can be tried again',
    activity: {
      sentence: {
        created: '{actor} created {entity}.',
        changed: '{actor} changed {entity}.',
        removed: '{actor} removed {entity}.',
        restored: '{actor} restored {entity}.',
        statusChanged: '{actor} changed the status: {from} → {to}',
      },
      sentenceEntity: { task: 'the task', step: 'the step' },
      technicalDetails: 'Technical details',
      title: 'What happened',
      empty: 'Nothing has happened yet.',
      none: 'Nothing yet',
      count: '{count, plural, one {# entry} other {# entries}}',
      loading: 'Reading the history…',
      error: 'The history could not be read',
      errorMeta: 'Not loaded',
      action: {
        create: '{entity} created',
        update: '{entity} updated',
        delete: '{entity} deleted',
        softDelete: '{entity} removed',
        restore: '{entity} restored',
        other: '{entity} changed',
      },
      entity: { task: 'Task', subtask: 'Step', other: 'Something' },
      actorKind: { user: 'A user', agent: 'An AI employee', system: 'Automatic' },
      field: {
        title: 'Title',
        description: 'Description',
        status: 'Status',
        priority: 'Priority',
        assignee: 'Assignee',
        dueDate: 'Due date',
        board: 'Board',
      },
      fieldOther: 'Something else',
    },
    result: {
      artifact: {
        reading: 'Reading the artifact…',
        unavailable: 'The referenced artifact is not available here',
      },
      title: 'Result',
      status: { draft: 'Draft', final: 'Final', superseded: 'Superseded' },
      author: { user: 'A user', agent: 'An AI employee', unknown: 'Unknown' },
      updatedBy: '{author} · updated {time}',
      gaps: '{count, plural, one {# open gap} other {# open gaps}}',
      gapsError: 'The open gaps could not be read',
      loading: 'Reading the result…',
      error: 'The result could not be read',
    },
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
  labels: {
    overdue: 'Overdue',
    dueSoon: 'Due soon',
    urgent: 'Urgent',
    paused: 'Paused',
    stopped: 'Stopped',
    completed: 'Completed',
  },
  relations: {
    noAssignee: 'Unassigned',
    noBoard: 'No board',
    noProject: 'No project',
    noInitiative: 'No initiative',
    noParent: 'No parent task',
  },
} as const

export const tasksMessagesDe = {
  actions: {
    close: 'Schließen',
    previous: 'Vorherige Aufgabe',
    next: 'Nächste Aufgabe',
    retry: 'Erneut versuchen',
  },
  detail: {
    boardProperties: {
      options: 'Optionen für {name}',
      showAction: 'Einblenden',
      empty: 'Leer',
      relationTarget: { task: 'Aufgabe', contact: 'Kontakt', company: 'Unternehmen' },
      title: 'Board-Eigenschaften',
      configure: 'Eigenschaften anzeigen',
      hide: '{name} ausblenden',
      show: '{name} anzeigen',
      more: '{count, plural, one {# weitere Eigenschaft} other {# weitere Eigenschaften}}',
      allHidden: 'Alle Board-Eigenschaften sind ausgeblendet.',
      unavailable: 'Board-Eigenschaften sind für diese Aufgabe nicht verfügbar.',
      preferenceFailed: 'Die Anzeige der Eigenschaften konnte nicht gespeichert werden.',
      labelActions: {
        rename: 'Umbenennen',
        edit: 'Bearbeiten',
        visibility: 'Sichtbarkeit',
        duplicate: 'Duplizieren',
        delete: 'Löschen',
        reorder: 'Reihenfolge ändern',
        close: 'Schließen',
        grabber: 'Zum Sortieren ziehen',
      },
    },
    mobile: {
      edit: 'Bearbeiten',
      save: 'Speichern',
      cancel: 'Abbrechen',
      addDescription: 'Beschreibung hinzufügen',
      noDate: 'Kein Datum',
      moreProperties: '{count} weitere Eigenschaften',
      fewerProperties: 'Weniger Eigenschaften',
    },
    position: '{index} von {total}',
    more: 'Weitere Aktionen',
    actions: {
      duplicate: 'Duplizieren',
      duplicated: 'Kopie erstellt',
      delete: 'Löschen',
      deleted: '{count, plural, one {# Aufgabe gelöscht} other {# Aufgaben gelöscht}}',
      deleteConfirm: {
        title: 'Diese Aufgabe löschen',
        verb: 'Löschen',
        body: 'Sie verschwindet aus allen Boards und Listen, und in SARA holt sie nichts zurück',
        confirm: 'Aufgabe löschen',
        cancel: 'Behalten',
      },
    },
    properties: {
      boards: 'Boards',
      automatic: 'Automatisch',
      status: 'Status',
      assignee: 'Zuständig',
      due: 'Fällig',
      priority: 'Priorität',
      parent: 'Übergeordnete Aufgabe',
      partOf: 'Teil von',
      board: 'Board',
    },
    sections: {
      description: 'Beschreibung',
    },
    steps: {
      title: 'Schritte',
      empty: 'Noch keine Schritte',
      loading: 'Schritte werden geladen',
      error: 'Schritte konnten nicht geladen werden',
      add: 'Schritt hinzufügen',
      addPlaceholder: 'Beschreibe den nächsten Schritt',
      toggleDone: '{title} als erledigt markieren',
      toggleOpen: '{title} als offen markieren',
      remove: '{title} entfernen',
      removeConfirmTitle: 'Diesen Schritt entfernen',
      removeConfirmVerb: 'Entfernen',
      removeConfirmBody: 'Er verschwindet aus dieser Aufgabe, und nichts in SARA holt ihn zurück',
      removeConfirmAction: 'Schritt entfernen',
      removeConfirmCancel: 'Behalten',
    },
    children: {
      add: 'Unteraufgabe hinzufügen',
      addPlaceholder: 'Was muss erledigt werden?',
      assigneeUnavailable: 'Zuständigkeit nicht verfügbar',
      cancel: 'Abbrechen',
      create: 'Unteraufgabe erstellen',
      creating: 'Unteraufgabe wird erstellt',
      due: 'Fällig {date}',
      empty: 'Noch keine Unteraufgaben',
      error: 'Unteraufgaben konnten nicht geladen werden',
      loading: 'Unteraufgaben werden geladen',
      newTitle: 'Titel der Unteraufgabe',
      noDue: 'Kein Fälligkeitsdatum',
      oneLevel: 'Diese Unteraufgabe kann keine weitere Unteraufgabenebene haben.',
      parentLoading: 'Übergeordnete Aufgabe wird geladen',
      parentUnavailable: 'Übergeordnete Aufgabe nicht verfügbar',
      title: 'Unteraufgaben',
    },
    noDescription: 'Noch keine Beschreibung',
    assigneeKind: {
      user: 'Nutzer',
      agent: 'KI-Mitarbeiter',
    },
    assigneeEmpty: 'Dazu passt niemand',
    assigneeSearch: 'Nutzende und KI-Mitarbeitende suchen',
    assigneeSearchPlaceholder: 'Nach Namen suchen',
    valueSearch: {
      label: '{property} durchsuchen',
      placeholder: 'Optionen suchen',
      empty: 'Keine passenden Optionen',
    },
    board: {
      empty: 'Dazu passt kein Board',
      moved: '{title} ist jetzt auf {board} und damit aus dieser Board-Ansicht verschwunden.',
      none: 'Kein Board',
      search: 'Boards durchsuchen',
      searchPlaceholder: 'Nach Namen suchen',
      unavailable:
        'Boards konnten nicht geladen werden, deshalb kannst du das Board dieser Aufgabe gerade nicht ändern.',
    },
    boardMemberships: {
      add: 'Board hinzufügen',
      cancel: 'Abbrechen',
      removeConfirm: '{board} von dieser Aufgabe entfernen?',
      actions: {
        hide: 'Ausblenden',
        hideBoard: '{board} ausblenden',
        remove: 'Entfernen',
        removeBoard: '{board} entfernen',
        reset: 'Zurücksetzen',
        resetBoard: '{board} zurücksetzen',
        retry: 'Erneut versuchen',
        show: 'Anzeigen',
        showBoard: '{board} anzeigen',
      },
      badges: {
        archivedReadOnly: 'Archiviert · schreibgeschützt',
        excluded: 'Ausgeschlossen',
        explicitInclude: 'Explizit enthalten',
        scopeDerived: 'Aus Bereich',
        scopeExcluded: 'Aus Bereich · ausgeschlossen',
      },
      comboboxLabel: 'Weitere Boards',
      description: 'Zeige diese Aufgabe auf weiteren Boards, ohne ihr primäres Board zu ändern.',
      empty: 'Keine weiteren Board-Zuordnungen.',
      emptySearch: 'Keine verfügbaren Boards gefunden',
      errors: {
        primaryBoardPrecedence:
          'Dieses Board ist jetzt das primäre Board. Öffne sein Chip-Menü, um es vor einer Mitgliedschaftsänderung zu entfernen.',
        updateFailed: 'Board-Zuordnungen konnten nicht aktualisiert werden.',
      },
      loading: 'Board-Zuordnungen werden geladen…',
      noMoreBoards: 'Keine weiteren aktiven Boards',
      optionDescription: 'Explizit zu diesem Board hinzufügen',
      placeholder: 'Weiteres Board hinzufügen…',
      readOnly: {
        empty: 'Dieser Aufgabe ist noch kein Board zugeordnet.',
        notice: 'Mehrere Boards pro Aufgabe sind noch nicht aktiv.',
        primaryLabel: 'Primäres Board',
        unavailable: 'Board-Zugehörigkeit konnte nicht geladen werden.',
      },
      searchLabel: 'Boards durchsuchen',
      searchPlaceholder: 'Boards durchsuchen…',
      title: 'Weitere Boards',
    },
    clearDue: 'Datum entfernen',
    dueDateEditor: {
      calendarLabel: 'Fälligkeitsdatum auswählen',
      nextMonth: 'Nächster Monat',
      nextWeek: 'Nächste Woche',
      noDate: 'Kein Datum',
      previousMonth: 'Vorheriger Monat',
      quickDates: 'Schnellauswahl',
      today: 'Heute',
      tomorrow: 'Morgen',
    },
    editTitle: 'Aufgabentitel bearbeiten',
    editDescription: 'Beschreibung bearbeiten',
    titleRequired: 'Eine Aufgabe braucht einen Titel, deshalb wurde nichts gespeichert',
    comments: {
      authorKind: { agent: 'KI-Mitarbeiter', user: 'Nutzer' },
      cancelReply: 'Antwort verwerfen',
      count: '{count}',
      empty: 'Noch keine Kommentare. Stell eine Frage, sie wird hier beantwortet.',
      emptyWithAssignee: 'Noch keine Kommentare. Stell eine Frage, und {name} antwortet hier.',
      error: 'Diese Kommentare konnten nicht geladen werden.',
      loading: 'Kommentare werden geladen…',
      placeholder: 'Schreib einen Kommentar oder frag, was fehlt',
      mobilePlaceholder: 'Kommentieren oder fragen',
      reply: 'Antworten',
      replyingTo: 'Antwort an {name}',
      runtimeNotNotified:
        'Kommentar gespeichert. SARA wurde nicht benachrichtigt (Laufzeit deaktiviert).',
      send: 'Senden',
      title: 'Kommentare',
      you: 'Du',
    },
    retryHint: 'Du kannst es noch einmal versuchen',
    activity: {
      sentence: {
        created: '{actor} hat {entity} erstellt.',
        changed: '{actor} hat {entity} geändert.',
        removed: '{actor} hat {entity} entfernt.',
        restored: '{actor} hat {entity} wiederhergestellt.',
        statusChanged: '{actor} hat den Status geändert: {from} → {to}',
      },
      sentenceEntity: { task: 'die Aufgabe', step: 'den Schritt' },
      technicalDetails: 'Technische Details',
      title: 'Was passiert ist',
      empty: 'Bisher ist nichts passiert.',
      none: 'Noch nichts',
      count: '{count, plural, one {# Eintrag} other {# Einträge}}',
      loading: 'Verlauf wird gelesen…',
      error: 'Der Verlauf konnte nicht gelesen werden',
      errorMeta: 'Nicht geladen',
      action: {
        create: '{entity} angelegt',
        update: '{entity} geändert',
        delete: '{entity} gelöscht',
        softDelete: '{entity} entfernt',
        restore: '{entity} wiederhergestellt',
        other: '{entity} verändert',
      },
      entity: { task: 'Aufgabe', subtask: 'Schritt', other: 'Etwas' },
      actorKind: { user: 'Ein Nutzer', agent: 'Ein KI-Mitarbeiter', system: 'Automatisch' },
      field: {
        title: 'Titel',
        description: 'Beschreibung',
        status: 'Status',
        priority: 'Priorität',
        assignee: 'Zuständig',
        dueDate: 'Fälligkeitsdatum',
        board: 'Board',
      },
      fieldOther: 'Etwas anderes',
    },
    result: {
      artifact: {
        reading: 'Das Artefakt wird gelesen …',
        unavailable: 'Das referenzierte Artefakt ist hier nicht verfügbar',
      },
      title: 'Ergebnis',
      status: { draft: 'Entwurf', final: 'Endgültig', superseded: 'Ersetzt' },
      author: { user: 'Ein Nutzer', agent: 'Ein KI-Mitarbeiter', unknown: 'Unbekannt' },
      updatedBy: '{author} · aktualisiert {time}',
      gaps: '{count, plural, one {# offene Lücke} other {# offene Lücken}}',
      gapsError: 'Die offenen Lücken konnten nicht gelesen werden',
      loading: 'Ergebnis wird gelesen…',
      error: 'Das Ergebnis konnte nicht gelesen werden',
    },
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
  labels: {
    overdue: 'Überfällig',
    dueSoon: 'Bald fällig',
    urgent: 'Dringend',
    paused: 'Pausiert',
    stopped: 'Gestoppt',
    completed: 'Abgeschlossen',
  },
  relations: {
    noAssignee: 'Nicht zugewiesen',
    noBoard: 'Kein Board',
    noProject: 'Kein Projekt',
    noInitiative: 'Keine Initiative',
    noParent: 'Keine übergeordnete Aufgabe',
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

/**
 * The shipped catalogues themselves, not a copy of them.
 *
 * Every section that reports a read it could not make prints the backend's own reason under its own
 * sentence, so a code the harness does not carry renders as its key name and the suite still looks
 * green — the run that found this logged hundreds of `MISSING_MESSAGE: errors.UNKNOWN_ERROR`.
 * Importing the files means the fixture cannot fall behind the catalogue, and a missing sentence is
 * a failure here rather than a warning in the log.
 */
export const errorMessagesEn = shippedErrorsEn
export const errorMessagesDe = shippedErrorsDe

/** Inline Board messages used by the Task detail schema fields and canonical cell editor. */
const boardsMessagesEn = {
  query: {
    fieldAuthoring: {
      addField: '+ Add property',
      createPropertyTitle: 'Add a property',
      editPropertyTitle: 'Edit property',
      createPropertyOnEntityTitle: 'Add a property to {entityType}',
      editPropertyOnEntityTitle: 'Edit a property on {entityType}',
      sheetDescription: 'Choose a type, then give the property a name.',
      sheetEditDescription: 'Update this property’s name or its available options.',
      chooseType: 'Choose a property type',
      typeChoices: {
        text: 'Text',
        number: 'Number',
        select: 'Category',
        multi_select: 'Tags',
        date: 'Date',
        user: 'User',
        checkbox: 'Checkbox',
        url: 'URL',
        relation: 'Relation',
      },
      changeType: 'Change type',
      propertyName: 'Property name',
      namePlaceholder: 'Name this property',
      createProperty: 'Create property',
      categoryOptions: 'Category options',
      tags: 'Tags',
      optionPlaceholder: 'Add an option',
      removeOptionNamed: 'Remove {name}',
      optionsReadOnly: 'These options cannot be changed from this view.',
      colors: { amber: 'Amber', green: 'Green', neutral: 'Neutral' },
      createTitle: 'Add a Task field',
      description: 'Change the field definition used by this Board.',
      close: 'Close field editor',
      name: 'Field name',
      fieldDescription: 'Description',
      type: 'Field type',
      scope: 'Field scope',
      required: 'Required',
      unique: 'Unique values',
      reviewCreate: 'Review field creation',
      saveChanges: 'Save changes',
      cancel: 'Cancel',
      create: 'Add field',
      confirmCreateTitle: 'Add this field?',
      confirmCreateVerb: 'Create a new field definition.',
      confirmCreateTarget: 'Field: {name}',
      confirmCreateConsequence: 'This changes the Task schema for records in this scope.',
      confirmArchiveTitle: 'Archive this field?',
      confirmArchiveVerb: 'Archive the field definition.',
      confirmArchiveTarget: 'Field: {name}',
      confirmArchiveConsequence: 'The field will no longer be available for new edits.',
      saving: 'Saving…',
    },
    fieldPicker: {
      fieldTypes: {
        text: 'Text',
        rich_text: 'Rich text',
        url: 'URL',
        email: 'Email',
        number: 'Number',
        human_hours: 'Hours',
        checkbox: 'Checkbox',
        date: 'Date',
        datetime: 'Date and time',
        date_range: 'Date range',
        select: 'Select',
        status: 'Status',
        multi_select: 'Multi-select',
        user: 'User',
        ai_employee: 'AI employee',
        relation: 'Relation',
        formula: 'Formula',
        rollup: 'Rollup',
      },
      scope: { object: 'Object field', board_membership: 'Board field' },
    },
  },
  detail: {
    schemaFailed: 'The Board’s fields could not be loaded.',
    loadingValues: 'Loading values…',
    state: {
      not_loaded: 'Not loaded',
      unavailable: 'Unavailable',
      inaccessible: 'Not accessible to you',
    },
    value: {
      empty: 'No value',
      yes: 'Yes',
      no: 'No',
      hours: '{hours} h',
    },
  },
  cellEdit: {
    editPrefix: 'Edit {column}:',
    editorLabel: '{column}',
    saving: 'Saving…',
    conflict: 'Someone else changed this cell; it now shows their value.',
    conflictUnreadable:
      'Someone else changed this cell; its current value cannot be shown here. Reload to see it.',
    yourValue: 'Your value:',
    applyMine: 'Apply my value',
    keepTheirs: 'Keep theirs',
    editMine: 'Edit my value',
    invalid: {
      number: 'Enter a number.',
      url: 'Enter a full web address starting with http:// or https://.',
      email: 'Enter an e-mail address.',
      date: 'Enter a valid date.',
      datetime: 'Enter a valid date and time.',
      required: 'This field needs a value.',
      archived: 'Remove archived options before saving; they can no longer be picked.',
    },
    failure: {
      conflict:
        '{column} was changed by someone else. Their value is shown; yours is kept to apply again.',
      conflict_unreadable:
        '{column} was changed by someone else, and its current value cannot be shown. Reload to see it; your value is kept to apply again.',
      forbidden: 'You cannot change {column} here. The previous value is back.',
      unauthenticated:
        'Your session has expired. Sign in again, then change {column} again. The previous value is back.',
      not_found: 'This row is no longer on the Board. The previous value of {column} is back.',
      unavailable: 'Editing is unavailable right now. The previous value of {column} is back.',
      invalid: 'The server refused the new value of {column}. The previous value is back.',
      server: 'Saving {column} failed. The previous value is back; try again.',
      network:
        'The connection was lost while saving {column}. The previous value is shown; check and try again.',
      contract_invalid:
        'The answer to saving {column} could not be read. The previous value is back.',
    },
    noValue: 'No value',
    pickedOrder: 'In this order:',
  },
} as const

/** Inline Board messages used by the Task detail schema fields and canonical cell editor. */
const boardsMessagesDe = {
  query: {
    fieldAuthoring: {
      addField: '+ Eigenschaft hinzufügen',
      createPropertyTitle: 'Eigenschaft hinzufügen',
      editPropertyTitle: 'Eigenschaft bearbeiten',
      createPropertyOnEntityTitle: 'Eigenschaft zu {entityType} hinzufügen',
      editPropertyOnEntityTitle: 'Eigenschaft für {entityType} bearbeiten',
      sheetDescription: 'Wähle einen Typ und gib der Eigenschaft einen Namen.',
      sheetEditDescription: 'Ändere den Namen oder die verfügbaren Optionen dieser Eigenschaft.',
      chooseType: 'Eigenschaftstyp wählen',
      typeChoices: {
        text: 'Text',
        number: 'Zahl',
        select: 'Kategorie',
        multi_select: 'Tags',
        date: 'Datum',
        user: 'Nutzer',
        checkbox: 'Kontrollkästchen',
        url: 'URL',
        relation: 'Verknüpfung',
      },
      changeType: 'Typ ändern',
      propertyName: 'Eigenschaftsname',
      namePlaceholder: 'Eigenschaft benennen',
      createProperty: 'Eigenschaft erstellen',
      categoryOptions: 'Kategorieoptionen',
      tags: 'Tags',
      optionPlaceholder: 'Option hinzufügen',
      removeOptionNamed: '{name} entfernen',
      optionsReadOnly: 'Diese Optionen lassen sich in dieser Ansicht nicht ändern.',
      colors: { amber: 'Bernstein', green: 'Grün', neutral: 'Neutral' },
      createTitle: 'Aufgabenfeld hinzufügen',
      description: 'Ändere die Felddefinition für dieses Board.',
      close: 'Feldeditor schließen',
      name: 'Feldname',
      fieldDescription: 'Beschreibung',
      type: 'Feldtyp',
      scope: 'Feldbereich',
      required: 'Pflichtfeld',
      unique: 'Eindeutige Werte',
      reviewCreate: 'Felderstellung prüfen',
      saveChanges: 'Änderungen speichern',
      cancel: 'Abbrechen',
      create: 'Feld hinzufügen',
      confirmCreateTitle: 'Dieses Feld hinzufügen?',
      confirmCreateVerb: 'Eine neue Felddefinition erstellen.',
      confirmCreateTarget: 'Feld: {name}',
      confirmCreateConsequence: 'Dies ändert das Aufgabenschema für Datensätze in diesem Bereich.',
      confirmArchiveTitle: 'Dieses Feld archivieren?',
      confirmArchiveVerb: 'Die Felddefinition archivieren.',
      confirmArchiveTarget: 'Feld: {name}',
      confirmArchiveConsequence:
        'Das Feld steht danach für neue Bearbeitungen nicht mehr zur Verfügung.',
      saving: 'Wird gespeichert…',
    },
    fieldPicker: {
      fieldTypes: {
        text: 'Text',
        rich_text: 'Formatierter Text',
        url: 'URL',
        email: 'E-Mail',
        number: 'Zahl',
        human_hours: 'Stunden',
        checkbox: 'Kontrollkästchen',
        date: 'Datum',
        datetime: 'Datum und Uhrzeit',
        date_range: 'Zeitraum',
        select: 'Auswahl',
        status: 'Status',
        multi_select: 'Mehrfachauswahl',
        user: 'Nutzer',
        ai_employee: 'KI-Mitarbeiter',
        relation: 'Verknüpfung',
        formula: 'Formel',
        rollup: 'Rollup',
      },
      scope: { object: 'Objektfeld', board_membership: 'Board-Feld' },
    },
  },
  detail: {
    schemaFailed: 'Die Felder des Boards konnten nicht geladen werden.',
    loadingValues: 'Werte werden geladen…',
    state: {
      not_loaded: 'Nicht geladen',
      unavailable: 'Nicht verfügbar',
      inaccessible: 'Für dich nicht zugänglich',
    },
    value: {
      empty: 'Kein Wert',
      yes: 'Ja',
      no: 'Nein',
      hours: '{hours} Std.',
    },
  },
  cellEdit: {
    editPrefix: '{column} bearbeiten:',
    editorLabel: '{column}',
    saving: 'Wird gespeichert…',
    conflict: 'Jemand anderes hat diese Zelle geändert; sie zeigt jetzt dessen Wert.',
    conflictUnreadable:
      'Jemand anderes hat diese Zelle geändert; ihr aktueller Wert kann hier nicht angezeigt werden. Lade neu, um ihn zu sehen.',
    yourValue: 'Dein Wert:',
    applyMine: 'Meinen Wert übernehmen',
    keepTheirs: 'Deren Wert behalten',
    editMine: 'Meinen Wert bearbeiten',
    invalid: {
      number: 'Gib eine Zahl ein.',
      url: 'Gib eine vollständige Webadresse mit http:// oder https:// ein.',
      email: 'Gib eine E-Mail-Adresse ein.',
      date: 'Gib ein gültiges Datum ein.',
      datetime: 'Gib ein gültiges Datum mit Uhrzeit ein.',
      required: 'Dieses Feld braucht einen Wert.',
      archived:
        'Entferne archivierte Optionen vor dem Speichern; sie können nicht mehr gewählt werden.',
    },
    failure: {
      conflict:
        '{column} wurde von jemand anderem geändert. Dessen Wert wird angezeigt; deiner bleibt zum erneuten Übernehmen erhalten.',
      conflict_unreadable:
        '{column} wurde von jemand anderem geändert, und der aktuelle Wert kann nicht angezeigt werden. Lade neu, um ihn zu sehen; dein Wert bleibt zum erneuten Übernehmen erhalten.',
      forbidden: 'Du kannst {column} hier nicht ändern. Der vorherige Wert ist wiederhergestellt.',
      unauthenticated:
        'Deine Sitzung ist abgelaufen. Melde dich erneut an und ändere {column} dann noch einmal. Der vorherige Wert ist wiederhergestellt.',
      not_found:
        'Diese Zeile ist nicht mehr auf dem Board. Der vorherige Wert von {column} ist wiederhergestellt.',
      unavailable:
        'Bearbeiten ist gerade nicht verfügbar. Der vorherige Wert von {column} ist wiederhergestellt.',
      invalid:
        'Der Server hat den neuen Wert von {column} abgelehnt. Der vorherige Wert ist wiederhergestellt.',
      server:
        'Das Speichern von {column} ist fehlgeschlagen. Der vorherige Wert ist wiederhergestellt; versuche es erneut.',
      network:
        'Die Verbindung brach beim Speichern von {column} ab. Der vorherige Wert wird angezeigt; prüfe und versuche es erneut.',
      contract_invalid:
        'Die Antwort auf das Speichern von {column} war nicht lesbar. Der vorherige Wert ist wiederhergestellt.',
    },
    noValue: 'Kein Wert',
    pickedOrder: 'In dieser Reihenfolge:',
  },
} as const

/** Keys added by the drawer polish (Prio 3), copied verbatim from `messages/{en,de}/tasks.json`. */
const drawerPolishEn = {
  "detail": {
    "drawerResize": "Resize task details",
    "markComplete": "Mark complete",
    "breadcrumb": "Where this task sits",
    "moreDetails": "More details · created, company, contact",
    "properties": {
      "milestone": "Milestone",
      "waitingOn": "Waiting on"
    },
    "waitingOnValue": "{name, select, dich {You} other {{name}}}",
    "boardProperties": {
      "fieldsHeading": "Fields on this board"
    },
    "steps": {
      "hint": "a checklist inside this task"
    },
    "children": {
      "hint": "own tasks with status, assignee and date",
      "addBox": "Add a subtask · one level only"
    },
    "activity": {
      "filterAll": "All · {count}",
      "filterComments": "Comments · {count}",
      "filterLabel": "Filter activity"
    },
    "execution": {
      "statePaused": "Paused",
      "stateStopped": "Stopped",
      "stateWorking": "Working",
      "stateWorkingSince": "Working · since {time}",
      "stateReady": "Ready",
      "logMissing": "Data missing"
    },
    "ready": {
      "title": "What is missing until Done",
      "missing": "Data missing"
    },
    "notMoving": {
      "title": "Not moving",
      "titleSince": "Not moving · no change since {date}",
      "body": "No recorded change for {days, plural, one {# day} other {# days}}."
    }
  },
  "board": {
    "waiting": "Waiting"
  }
}
const drawerPolishDe = {
  "detail": {
    "drawerResize": "Größe der Aufgabendetails ändern",
    "markComplete": "Als erledigt markieren",
    "breadcrumb": "Wo diese Aufgabe liegt",
    "moreDetails": "Weitere Details · erstellt, Firma, Kontakt",
    "properties": {
      "milestone": "Meilenstein",
      "waitingOn": "Wartet auf"
    },
    "waitingOnValue": "{name, select, dich {dich} other {{name}}}",
    "boardProperties": {
      "fieldsHeading": "Felder dieses Boards"
    },
    "steps": {
      "hint": "eine Checkliste in dieser Aufgabe"
    },
    "children": {
      "hint": "eigene Aufgaben mit Status, Zuständigem und Datum",
      "addBox": "Teilaufgabe hinzufügen · nur eine Ebene"
    },
    "activity": {
      "filterAll": "Alle · {count}",
      "filterComments": "Kommentare · {count}",
      "filterLabel": "Aktivität filtern"
    },
    "execution": {
      "statePaused": "Pausiert",
      "stateStopped": "Gestoppt",
      "stateWorking": "Arbeitet",
      "stateWorkingSince": "Arbeitet · seit {time}",
      "stateReady": "Bereit",
      "logMissing": "Daten fehlen"
    },
    "ready": {
      "title": "Was bis Erledigt fehlt",
      "missing": "Daten fehlen"
    },
    "notMoving": {
      "title": "Bewegt sich nicht",
      "titleSince": "Bewegt sich nicht · keine Änderung seit {date}",
      "body": "Seit {days, plural, one {# Tag} other {# Tagen}} keine erfasste Änderung."
    }
  },
  "board": {
    "waiting": "Wartet"
  }
}

function mergeDeep<T extends Record<string, unknown>>(base: T, extra: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    const existing = out[key]
    out[key] =
      typeof value === 'object' && value !== null && typeof existing === 'object' && existing !== null
        ? mergeDeep(existing as Record<string, unknown>, value as Record<string, unknown>)
        : value
  }
  return out as T
}

const catalogue: Record<
  TestLocale,
  { tasks: unknown; status: unknown; errors: unknown; boards: unknown; navigation: unknown }
> = {
  en: {
    navigation: navigationEn,
    tasks: mergeDeep(tasksMessagesEn, drawerPolishEn),
    status: statusMessagesEn,
    errors: errorMessagesEn,
    boards: boardsMessagesEn,
  },
  de: {
    navigation: navigationDe,
    tasks: mergeDeep(tasksMessagesDe, drawerPolishDe),
    status: statusMessagesDe,
    errors: errorMessagesDe,
    boards: boardsMessagesDe,
  },
}

/**
 * A query client per render, with retries off.
 *
 * The drawer's own sections — Steps, Result, What happened and Comments — each read through
 * TanStack Query, so the harness has to provide a client the way the route does. It is built per
 * render rather than shared so one test's cached answer cannot become another test's starting
 * state, and `retry: false` means a rejected transport double becomes an error state in one tick
 * instead of three backoffs.
 */
export function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: 0 },
      mutations: { retry: false },
    },
  })
}

export function renderWithTaskMessages(
  ui: ReactElement,
  options: Omit<RenderOptions, 'wrapper'> & {
    locale?: TestLocale
    queryClient?: QueryClient
  } = {}
) {
  const { locale = 'en', queryClient = createTestQueryClient(), ...renderOptions } = options

  return render(ui, {
    ...renderOptions,
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider
          locale={locale}
          messages={catalogue[locale] as ProviderMessages}
          timeZone="Europe/Berlin"
        >
          <AuthContext.Provider
            value={{
              user: null,
              session: null,
              loading: false,
              signIn: async () => {},
              signUp: async () => {},
              signOut: async () => {},
              resetPassword: async () => {},
            }}
          >
            {children}
          </AuthContext.Provider>
        </NextIntlClientProvider>
      </QueryClientProvider>
    ),
  })
}

/** A detail view built through the real mapping, so a contract change breaks the fixture. */
export function detailView(overrides: Partial<TaskReadModelItem> = {}): TaskDetailView {
  return toTaskDetailView(taskItem(overrides))
}
