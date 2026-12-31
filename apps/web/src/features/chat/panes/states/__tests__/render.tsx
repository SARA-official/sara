/**
 * Test-only rendering harness for the states pane.
 *
 * The catalogue below is the exact `chat` namespace fragment this pane needs. `messages/{en,de}/
 * chat.json` has a single writer (T5), so the keys live here until they land there; the fragment is
 * the contract handed over, verbatim. `states.loadingConversation`, `states.empty`, `states.slow`
 * and `states.stalled` and `actions.retry` already exist in the catalogue and are copied as-is.
 *
 * `errors` sits beside `chat` rather than inside it, because that is where the shipped catalogue
 * puts it: a failure arrives from `normalizeApiError` addressed as `errors.<code>`, and the notice
 * resolves it through the root translator. Nesting it under `chat` here would let the pane bind
 * itself to the `chat` namespace and still look green.
 *
 * Only the message catalogue is faked. The component, the design-system primitives and the
 * narrowing helper under test are the real ones.
 */

import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement, ComponentProps } from 'react'

// The provider's own messages prop type — test catalogues are structural fragments.
type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

export type TestLocale = 'en' | 'de'

export const chatMessagesEn = {
  states: {
    loadingConversation: 'Loading this conversation',
    loadingSources: 'Loading the sources for this answer',
    empty: 'No messages in this conversation yet',
    partial: 'The run finished without {missing}',
    forbidden: 'This conversation belongs to someone else in the workspace',
    offline: 'No connection — the draft is kept and sending resumes when the connection returns',
    stalled: 'No progress reported for a while',
    slow: 'Still loading — this is slower than it should be.',
    supportDetail: 'Support detail',
  },
  actions: {
    retry: 'Try again',
    reload: 'Reload the conversation',
  },
} as const

export const chatMessagesDe = {
  states: {
    loadingConversation: 'Diese Unterhaltung wird geladen',
    loadingSources: 'Die Quellen zu dieser Antwort werden geladen',
    empty: 'In dieser Unterhaltung gibt es noch keine Nachrichten',
    partial: 'Der Lauf endete ohne {missing}',
    forbidden: 'Diese Unterhaltung gehört einem anderen Mitglied des Arbeitsbereichs',
    offline:
      'Keine Verbindung — der Entwurf bleibt erhalten und das Senden geht weiter, sobald die Verbindung zurück ist',
    stalled: 'Seit einer Weile kein Fortschritt gemeldet',
    slow: 'Wird noch geladen — das dauert länger als es sollte.',
    supportDetail: 'Detail für den Support',
  },
  actions: {
    retry: 'Erneut versuchen',
    reload: 'Die Unterhaltung neu laden',
  },
} as const

/**
 * `HTTP_403` is copied verbatim from `messages/{en,de}/errors.json`. The forbidden state resolves it
 * through the root translator, so without it a run printed `IntlError MISSING_MESSAGE
 * errors.HTTP_403` — noise rather than a failure, and it hid nothing, but a fixture that stands in
 * for the catalogue has to carry the keys the catalogue carries.
 */
export const errorMessagesEn = {
  CHAT_STREAM_FAILED: 'The answer stopped before it was finished',
  HTTP_403: 'This is not available to you — the workspace decides who can open it',
} as const

export const errorMessagesDe = {
  CHAT_STREAM_FAILED: 'Die Antwort brach ab, bevor sie fertig war',
  HTTP_403:
    'Das steht dir nicht zur Verfügung — der Arbeitsbereich entscheidet, wer es öffnen kann',
} as const

const catalogue: Record<TestLocale, { chat: unknown; errors: unknown }> = {
  en: { chat: chatMessagesEn, errors: errorMessagesEn },
  de: { chat: chatMessagesDe, errors: errorMessagesDe },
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
