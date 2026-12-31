/**
 * Test-only rendering harness for the entry pane.
 *
 * The catalogue below is the exact `chat` namespace fragment this pane needs. `messages/{en,de}/
 * chat.json` has a single writer (T5), so the keys live here until they land there; the fragment is
 * the contract handed over, verbatim.
 *
 * The starter copy is the point of the fragment: a chip has to read as a piece of the reader's real
 * work — "Document the industrial machinery business" — never as a capability name like "Research".
 */

import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement, ComponentProps } from 'react'

import type { EntryStarter } from '../EntryPane'

// The provider's own messages prop type — test catalogues are structural fragments.
type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const chatMessagesEn = {
  entry: {
    headline: 'What should I look into?',
    headlineNamed: 'What should I look into, {name}?',
    startersLabel: 'Ways to start',
    starters: {
      machineryDossier: {
        label: 'Document the industrial machinery business',
        prompt:
          'Document the industrial machinery business — six years, two lessors, one operator. Decisions first, with the source behind every line.',
      },
      kranovaThread: {
        label: 'Summarise the Kranova thread',
        prompt:
          'Summarise the Kranova thread — 14 emails since May, and say what moved the delivery window.',
      },
      overdueInvoices: {
        label: 'List the invoices over 30 days',
        prompt:
          'List the invoices over 30 days, with the amount, the counterparty and when each was last chased.',
      },
      leaseDates: {
        label: 'Check the lease renewal dates',
        prompt:
          'Check the lease renewal dates across the four contracts and the two amendments, and name the notice period on each.',
      },
      marginDrop: {
        label: 'Explain the margin drop',
        prompt:
          'Explain the margin drop from 21% to 9% between 2022 and 2024, and separate day rates from maintenance.',
      },
    },
  },
} as const

export const chatMessagesDe = {
  entry: {
    headline: 'Was soll ich mir ansehen?',
    headlineNamed: 'Was soll ich mir ansehen, {name}?',
    startersLabel: 'Möglichkeiten zu beginnen',
    starters: {
      machineryDossier: {
        label: 'Das Maschinengeschäft dokumentieren',
        prompt:
          'Dokumentiere das Maschinengeschäft — sechs Jahre, zwei Leasinggeber, ein Betreiber. Entscheidungen zuerst, mit der Quelle hinter jeder Zeile.',
      },
      kranovaThread: {
        label: 'Den Kranova-Verlauf zusammenfassen',
        prompt:
          'Fasse den Kranova-Verlauf zusammen — 14 E-Mails seit Mai — und nenne, was das Lieferfenster verschoben hat.',
      },
      overdueInvoices: {
        label: 'Die Rechnungen über 30 Tage auflisten',
        prompt:
          'Liste die Rechnungen über 30 Tage auf, mit Betrag, Gegenpartei und dem Datum der letzten Mahnung.',
      },
      leaseDates: {
        label: 'Die Verlängerungstermine der Leasingverträge prüfen',
        prompt:
          'Prüfe die Verlängerungstermine der vier Verträge und der zwei Nachträge und nenne jeweils die Kündigungsfrist.',
      },
      marginDrop: {
        label: 'Den Margenrückgang erklären',
        prompt:
          'Erkläre den Margenrückgang von 21 % auf 9 % zwischen 2022 und 2024 und trenne Tagessätze von Wartung.',
      },
    },
  },
} as const

const catalogue: Record<TestLocale, { chat: unknown }> = {
  en: { chat: chatMessagesEn },
  de: { chat: chatMessagesDe },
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

/** Saved text fixtures; labels are content rather than translation keys. */
export const testStarters: EntryStarter[] = [
  {
    id: 'machinery-dossier',
    text: 'Document the industrial machinery business',
    iconName: 'entity.file',
  },
  {
    id: 'kranova-thread',
    text: 'Summarise the Kranova thread',
    iconName: 'entity.email',
  },
  {
    id: 'overdue-invoices',
    text: 'List the invoices over 30 days',
  },
]
