import { render as testingLibraryRender, type RenderOptions } from '@testing-library/react'
import { createTranslator, NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'

import deSettings from '../../../../messages/de/settings.json'
import enSettings from '../../../../messages/en/settings.json'

import type { SemanticMemoryTranslator } from './messages'

export type SemanticMemoryTestLocale = 'de' | 'en'

const messages = {
  de: { settings: { semanticMemory: deSettings.semanticMemory } },
  en: { settings: { semanticMemory: enSettings.semanticMemory } },
} as const

export function createSemanticMemoryTranslator(
  locale: SemanticMemoryTestLocale = 'en'
): SemanticMemoryTranslator {
  const translate = createTranslator({
    locale,
    messages: messages[locale],
    namespace: 'settings.semanticMemory',
  })
  return Object.assign(
    (key: string, values?: Parameters<SemanticMemoryTranslator>[1]) =>
      translate(key as never, values as never),
    { has: (key: string) => translate.has(key as never) }
  )
}

export function renderSemanticMemory(
  ui: ReactElement,
  options: Omit<RenderOptions, 'wrapper'> & { locale?: SemanticMemoryTestLocale } = {}
) {
  const { locale = 'en', ...renderOptions } = options
  const withProvider = (child: ReactElement, activeLocale: SemanticMemoryTestLocale) => (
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
    rerenderSemanticMemory: (nextUi: ReactElement, nextLocale: SemanticMemoryTestLocale = locale) =>
      result.rerender(withProvider(nextUi, nextLocale)),
  }
}
