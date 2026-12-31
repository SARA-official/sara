import { render as testingLibraryRender, type RenderOptions } from '@testing-library/react'
import { createTranslator, NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'

import deSettings from '../../../../messages/de/settings.json'
import enSettings from '../../../../messages/en/settings.json'

import type { InboundEmailTranslator } from './messages'

export type InboundEmailTestLocale = 'de' | 'en'

const messages = {
  de: {
    settings: {
      inboundEmail: deSettings.inboundEmail,
      inboundEmailExpertCanonical: deSettings.inboundEmailExpertCanonical,
    },
  },
  en: {
    settings: {
      inboundEmail: enSettings.inboundEmail,
      inboundEmailExpertCanonical: enSettings.inboundEmailExpertCanonical,
    },
  },
} as const

export function createInboundEmailTranslator(
  locale: InboundEmailTestLocale = 'en'
): InboundEmailTranslator {
  const translate = createTranslator({
    locale,
    messages: messages[locale],
    namespace: 'settings.inboundEmail',
  })
  return Object.assign(
    (key: string, values?: Parameters<InboundEmailTranslator>[1]) =>
      translate(key as never, values as never),
    { has: (key: string) => translate.has(key as never) }
  )
}

export function renderInboundEmail(
  ui: ReactElement,
  options: Omit<RenderOptions, 'wrapper'> & { locale?: InboundEmailTestLocale } = {}
) {
  const { locale = 'en', ...renderOptions } = options
  const withProvider = (child: ReactElement, activeLocale: InboundEmailTestLocale) => (
    <NextIntlClientProvider
      locale={activeLocale}
      messages={messages[activeLocale]}
      timeZone="Europe/Berlin"
    >
      {child}
    </NextIntlClientProvider>
  )
  const result = testingLibraryRender(withProvider(ui, locale), renderOptions)
  return {
    ...result,
    rerenderInboundEmail: (nextUi: ReactElement, nextLocale: InboundEmailTestLocale = locale) =>
      result.rerender(withProvider(nextUi, nextLocale)),
  }
}
