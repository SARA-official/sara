/**
 * Test-only rendering harness for the sources pane.
 *
 * The catalogue below is the exact `chat` namespace fragment this pane needs. `messages/{en,de}/
 * chat.json` has a single writer (T5), so the keys live here until they land there; the fragment is
 * the contract handed over, verbatim.
 *
 * Only the message catalogue and the source rows are faked. Every component, model helper and
 * design-system primitive under test is the real one.
 */

import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement, ComponentProps } from 'react'

import type { ChatSourcePurpose, ChatSourceView } from '../../../model/read-model'

// The provider's own messages prop type — test catalogues are structural fragments.
type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const chatMessagesEn = {
  screen: {
    conversationLabel: 'Conversation',
    sourcesLabel: 'Sources',
    closeSourcesLabel: 'Close sources',
  },
  sources: {
    loading: 'Loading the sources for this answer',
    kinds: {
      groupLabel: 'Filter sources by kind',
      all: 'All',
      email: 'Emails',
      file: 'Files',
      note: 'Notes',
      countLabel: '{count, plural, =0 {no sources} one {# source} other {# sources}}',
    },
    row: {
      number: 'Source {ordinal, number}',
      purpose: {
        exclusion: 'Excluded',
        limitation: 'Not reachable',
      },
    },
    balance: {
      all: '{total, plural, one {# source} other {# sources}} · {emails, plural, one {# email} other {# emails}} · {files, plural, one {# file} other {# files}} · {notes, plural, one {# note} other {# notes}}',
      filtered: '{shown, number} of {total, plural, one {# source} other {# sources}} shown',
    },
    more: {
      action: '{count, plural, one {Show # more source} other {Show # more sources}}',
      loading: '{count, plural, one {Loading # more source} other {Loading # more sources}}',
    },
    empty: {
      noTurnSelected: 'Select an answer to see the sources behind it.',
      noSources: 'This answer cites no sources.',
      partialCoverage: 'Coverage is partial — what is missing was not recorded.',
    },
  },
  peek: {
    close: 'Close',
    whyCited: 'Why it is cited',
    passage: 'The passage',
    noExcerpt: 'No passage was stored for this source.',
    open: 'Open the source',
    purpose: {
      source: 'Cited as evidence',
      result: 'Cited as a result',
      exclusion: 'Recorded as excluded',
      limitation: 'Recorded as not reachable',
    },
  },
  gaps: {
    title:
      '{count, plural, =0 {Something could not be sourced} one {One thing could not be sourced} other {# things could not be sourced}}',
    needed: 'Needed from you:',
    retry: 'Try that step again',
  },
  dossier: {
    eyebrow: 'Dossier',
    lifecycle: {
      label: 'Run states',
      research: 'Research',
      control: 'Control',
      delivery: 'Delivery',
      notObserved: 'Not observed',
    },
    meta: '{sources, plural, one {# source} other {# sources}} · {gaps, plural, =0 {no gaps} one {# gap} other {# gaps}}',
    metaUnknown: 'No sources · coverage unknown',
    factsTitle: 'The numbers',
    evidenceTitle: 'The evidence chain',
    sourceRefLabel: 'See source {ordinal, number}',
    coverage: {
      complete:
        'Coverage is complete — {sources, plural, one {# source carries} other {# sources carry}} this dossier.',
      partial:
        'Coverage is partial — {sources, plural, one {# source} other {# sources}} carried this dossier, {gaps, plural, one {# gap stays open} other {# gaps stay open}}.',
      unknown: 'No sources were found. Evidence coverage is unknown.',
    },
    export: {
      label: 'Export',
      pdf: 'Export as PDF',
      markdown: 'Export as Markdown',
    },
  },
  run: {
    delivery: {
      pending: 'Final reply pending',
      delivered: 'Final reply delivered',
      not_observed: 'Delivery not observed',
    },
  },
} as const

export const chatMessagesDe = {
  screen: {
    conversationLabel: 'Unterhaltung',
    sourcesLabel: 'Quellen',
    closeSourcesLabel: 'Quellen schließen',
  },
  sources: {
    loading: 'Die Quellen zu dieser Antwort werden geladen',
    kinds: {
      groupLabel: 'Quellen nach Art filtern',
      all: 'Alle',
      email: 'E-Mails',
      file: 'Dateien',
      note: 'Notizen',
      countLabel: '{count, plural, =0 {keine Quellen} one {# Quelle} other {# Quellen}}',
    },
    row: {
      number: 'Quelle {ordinal, number}',
      purpose: {
        exclusion: 'Ausgeschlossen',
        limitation: 'Nicht erreichbar',
      },
    },
    balance: {
      all: '{total, plural, one {# Quelle} other {# Quellen}} · {emails, plural, one {# E-Mail} other {# E-Mails}} · {files, plural, one {# Datei} other {# Dateien}} · {notes, plural, one {# Notiz} other {# Notizen}}',
      filtered: '{shown, number} von {total, plural, one {# Quelle} other {# Quellen}} angezeigt',
    },
    more: {
      action: '{count, plural, one {# weitere Quelle anzeigen} other {# weitere Quellen anzeigen}}',
      loading:
        '{count, plural, one {# weitere Quelle wird geladen} other {# weitere Quellen werden geladen}}',
    },
    empty: {
      noTurnSelected: 'Wähle eine Antwort, um die Quellen dahinter zu sehen.',
      noSources: 'Diese Antwort nennt keine Quellen.',
      partialCoverage: 'Die Abdeckung ist unvollständig — was fehlt, wurde nicht erfasst.',
    },
  },
  peek: {
    close: 'Schließen',
    whyCited: 'Warum sie zitiert wird',
    passage: 'Die Passage',
    noExcerpt: 'Zu dieser Quelle wurde keine Passage gespeichert.',
    open: 'Die Quelle öffnen',
    purpose: {
      source: 'Als Beleg zitiert',
      result: 'Als Ergebnis zitiert',
      exclusion: 'Als ausgeschlossen erfasst',
      limitation: 'Als nicht erreichbar erfasst',
    },
  },
  gaps: {
    title:
      '{count, plural, =0 {Etwas konnte nicht belegt werden} one {Eine Sache konnte nicht belegt werden} other {# Dinge konnten nicht belegt werden}}',
    needed: 'Von dir benötigt:',
    retry: 'Diesen Schritt erneut versuchen',
  },
  dossier: {
    eyebrow: 'Dossier',
    lifecycle: {
      label: 'Laufstatus',
      research: 'Recherche',
      control: 'Steuerung',
      delivery: 'Zustellung',
      notObserved: 'Nicht beobachtet',
    },
    meta: '{sources, plural, one {# Quelle} other {# Quellen}} · {gaps, plural, =0 {keine Lücken} one {# Lücke} other {# Lücken}}',
    metaUnknown: 'Keine Quellen · Abdeckung unbekannt',
    factsTitle: 'Die Zahlen',
    evidenceTitle: 'Die Belegkette',
    sourceRefLabel: 'Quelle {ordinal, number} ansehen',
    coverage: {
      complete:
        'Die Abdeckung ist vollständig — {sources, plural, one {# Quelle trägt} other {# Quellen tragen}} dieses Dossier.',
      partial:
        'Die Abdeckung ist unvollständig — {sources, plural, one {# Quelle hat} other {# Quellen haben}} dieses Dossier getragen, {gaps, plural, one {# Lücke bleibt offen} other {# Lücken bleiben offen}}.',
      unknown: 'Es wurden keine Quellen gefunden. Die Abdeckung ist unbekannt.',
    },
    export: {
      label: 'Exportieren',
      pdf: 'Als PDF exportieren',
      markdown: 'Als Markdown exportieren',
    },
  },
  run: {
    delivery: {
      pending: 'Endgültige Antwort ausstehend',
      delivered: 'Endgültige Antwort zugestellt',
      not_observed: 'Zustellung nicht beobachtet',
    },
  },
} as const

const catalogue: Record<TestLocale, { chat: unknown; status: unknown }> = {
  en: { chat: chatMessagesEn, status: { completed: 'Completed' } },
  de: { chat: chatMessagesDe, status: { completed: 'Abgeschlossen' } },
}

export function renderWithChatMessages(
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

let sourceSequence = 0

/** Only the transport-shaped inputs are faked; everything under test stays real. */
export function makeSource(overrides: Partial<ChatSourceView> = {}): ChatSourceView {
  sourceSequence += 1
  const ordinal = overrides.ordinal ?? sourceSequence

  return {
    id: `source-${ordinal}`,
    ordinal,
    title: `Quelle ${ordinal}`,
    url: null,
    kind: 'email',
    purpose: 'source' as ChatSourcePurpose,
    entityType: null,
    entityId: null,
    excerpt: null,
    ...overrides,
  }
}

export function makeSources(count: number, kind: string | null = 'email'): ChatSourceView[] {
  return Array.from({ length: count }, (_unused, index) =>
    makeSource({ id: `source-${index + 1}`, ordinal: index + 1, kind })
  )
}
