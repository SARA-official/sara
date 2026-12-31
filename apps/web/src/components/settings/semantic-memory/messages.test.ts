import {
  SEMANTIC_SOURCE_ADAPTER_STATES,
  SEMANTIC_SOURCE_CONTROL_STATES,
  SEMANTIC_SOURCE_COVERAGE_LIMITATION_CODES,
  SEMANTIC_SOURCE_COVERAGE_STATES,
} from '@sara/contracts'
import { describe, expect, it } from 'vitest'

import deSettings from '../../../../messages/de/settings.json'
import enSettings from '../../../../messages/en/settings.json'

import { formatDateTime, limitationLabel, sourceFamilyLabel } from './messages'
import { createSemanticMemoryTranslator } from './test-utils'

function leafPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [prefix]
  return Object.entries(value).flatMap(([key, child]) =>
    leafPaths(child, prefix.length > 0 ? `${prefix}.${key}` : key)
  )
}

describe('settings.semanticMemory messages', () => {
  it('keeps the complete English and German semantic key shapes identical', () => {
    expect(leafPaths(deSettings.semanticMemory).sort()).toEqual(
      leafPaths(enSettings.semanticMemory).sort()
    )
  })

  /*
   * The cheapest guard against thin-but-confident rendering: every runtime vocabulary value the
   * contracts enumerate must have a real label in BOTH locales, so no state silently falls back
   * to its raw code because a translation was forgotten.
   */
  it.each(['en', 'de'] as const)('labels every coverage state in %s', (locale) => {
    const t = createSemanticMemoryTranslator(locale)
    for (const state of SEMANTIC_SOURCE_COVERAGE_STATES) {
      expect(t.has(`coverage.state.${state}`), `coverage.state.${state} missing in ${locale}`).toBe(
        true
      )
      expect(t(`coverage.state.${state}`)).not.toHaveLength(0)
    }
    expect(SEMANTIC_SOURCE_COVERAGE_STATES).toHaveLength(11)
  })

  it.each(['en', 'de'] as const)('labels every control state in %s', (locale) => {
    const t = createSemanticMemoryTranslator(locale)
    for (const state of SEMANTIC_SOURCE_CONTROL_STATES) {
      expect(t.has(`control.state.${state}`), `control.state.${state} missing in ${locale}`).toBe(
        true
      )
    }
  })

  it.each(['en', 'de'] as const)('labels every adapter state in %s', (locale) => {
    const t = createSemanticMemoryTranslator(locale)
    for (const state of SEMANTIC_SOURCE_ADAPTER_STATES) {
      expect(t.has(`adapter.state.${state}`), `adapter.state.${state} missing in ${locale}`).toBe(
        true
      )
    }
  })

  it.each(['en', 'de'] as const)('labels every enumerated limitation code in %s', (locale) => {
    const t = createSemanticMemoryTranslator(locale)
    for (const code of SEMANTIC_SOURCE_COVERAGE_LIMITATION_CODES) {
      expect(t.has(`limitation.code.${code}`), `limitation.code.${code} missing in ${locale}`).toBe(
        true
      )
      // A label must be a sentence, not an echo of the raw code.
      expect(limitationLabel(t, code)).not.toBe(code)
    }
    expect(SEMANTIC_SOURCE_COVERAGE_LIMITATION_CODES).toHaveLength(12)
  })

  it('renders an unknown limitation code raw rather than hiding it', () => {
    const t = createSemanticMemoryTranslator('en')
    expect(limitationLabel(t, 'SOURCE_COVERAGE_SOMETHING_NEW')).toBe(
      'SOURCE_COVERAGE_SOMETHING_NEW'
    )
  })

  it('renders an unknown source family as its raw constant', () => {
    const t = createSemanticMemoryTranslator('en')
    expect(sourceFamilyLabel(t, 'email_message')).toBe('Email messages')
    expect(sourceFamilyLabel(t, 'calendar_event')).toBe('calendar_event')
  })

  it('carries the truthful runtime banner in both locales', () => {
    expect(createSemanticMemoryTranslator('en')('runtime.notActivated')).toBe(
      'Not activated — the Semantic Memory release gate has not passed.'
    )
    expect(createSemanticMemoryTranslator('de')('runtime.notActivated')).toBe(
      'Nicht aktiviert – das Release-Gate für das Semantische Gedächtnis wurde noch nicht bestanden.'
    )
  })

  it('formats timestamps with the active-locale formatter and reports absence as null', () => {
    const formatter = {
      dateTime: (value: Date, options?: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat('de-DE', options).format(value),
    }
    expect(formatDateTime(formatter, '2026-08-08T09:15:00.000Z')).toMatch(/08\.08\.2026/u)
    expect(formatDateTime(formatter, null)).toBeNull()
    expect(formatDateTime(formatter, 'not-a-date')).toBeNull()
  })
})
