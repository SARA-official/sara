import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import deSettings from '../../../../messages/de/settings.json'
import enSettings from '../../../../messages/en/settings.json'

import {
  formatConfidence,
  formatCount,
  formatDateTime,
  formatScore,
  type InboundEmailFormatter,
} from './messages'

function leafPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [prefix]
  return Object.entries(value).flatMap(([key, child]) =>
    leafPaths(child, prefix.length > 0 ? `${prefix}.${key}` : key)
  )
}

function formatter(locale: string): InboundEmailFormatter {
  return {
    number: (value, options) => new Intl.NumberFormat(locale, options).format(value),
    dateTime: (value, options) => new Intl.DateTimeFormat(locale, options).format(value),
  }
}

describe('settings.inboundEmail messages', () => {
  it('keeps the complete English and German semantic key shapes identical', () => {
    expect(leafPaths(deSettings.inboundEmail).sort()).toEqual(
      leafPaths(enSettings.inboundEmail).sort()
    )
  })

  it('formats the ICU plural contracts in both locales', () => {
    const en = createTranslator({
      locale: 'en',
      messages: { settings: { inboundEmail: enSettings.inboundEmail } },
      namespace: 'settings.inboundEmail',
    })
    const de = createTranslator({
      locale: 'de',
      messages: { settings: { inboundEmail: deSettings.inboundEmail } },
      namespace: 'settings.inboundEmail',
    })

    expect(en('overview.summary', { count: 1, window: 'last 7 days' })).toBe(
      '1 message arrived in the last 7 days.'
    )
    expect(de('overview.summary', { count: 2, window: 'letzten 7 Tagen' })).toBe(
      '2 Nachrichten sind in den letzten 7 Tagen eingegangen.'
    )
    expect(de('rules.rerate.withCount', { count: 2 })).toContain(
      '2 bereits verarbeitete Nachrichten werden erneut bewertet'
    )
  })

  it('uses the supplied active-locale formatter for counts, scores, percentages and dates', () => {
    const de = formatter('de-DE')

    expect(formatCount(de, 1234)).toBe('1.234')
    expect(formatScore(de, 1.25)).toBe('1,25')
    expect(formatConfidence(de, 0.86)).toBe('86 %')
    document.documentElement.lang = 'de'
    expect(formatDateTime('2026-08-08T09:15:00.000Z')).toMatch(/08\.08\.2026/u)
  })
})
