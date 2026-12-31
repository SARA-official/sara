import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import deMessages from '../../../messages/de/chat.json'
import enMessages from '../../../messages/en/chat.json'

const expectedKeys = ['coverage', 'detail', 'resultReady', 'workPlannerStatus']
const legacyWorkPlannerLabels = [
  ['queued', 'Evidence research queued'],
  ['planning', 'Evidence research planning'],
  ['running', 'Evidence research running'],
  ['partial', 'Evidence research partial'],
  ['waiting_for_background', 'Evidence research waiting for background'],
  ['waiting_for_user', 'Evidence research waiting for user'],
  ['completed', 'Evidence research completed'],
  ['failed', 'Evidence research failed'],
  ['cancel_requested', 'Evidence research cancel requested'],
  ['cancelled', 'Evidence research cancelled'],
  ['timed_out', 'Evidence research timed out'],
] as const

function translator(locale: 'de' | 'en') {
  return createTranslator({
    locale,
    messages: { chat: locale === 'en' ? enMessages : deMessages },
    namespace: 'chat.research.progress',
  })
}

describe('chat research display-key messages', () => {
  it('publishes exactly the four accepted non-status keys in both locales', () => {
    expect(Object.keys(enMessages.research.progress).sort()).toEqual(expectedKeys)
    expect(Object.keys(deMessages.research.progress).sort()).toEqual(expectedKeys)
  })

  it('reproduces the accepted English legacy display strings', () => {
    const t = translator('en')

    expect(
      t('coverage', {
        coverageStatus: 'in_progress',
        completed: 1,
        total: 3,
        candidates: 2,
        findings: 1,
        documents: 1,
        blocked: 0,
      })
    ).toBe('Searching 1 of 3 sources · 2 candidates · 1 findings · 1 documents')
    expect(
      t('coverage', {
        coverageStatus: 'in_progress',
        completed: 0,
        total: 0,
        candidates: 0,
        findings: 0,
        documents: 0,
        blocked: 0,
      })
    ).toBe('Planning evidence research')
    expect(
      t('coverage', {
        coverageStatus: 'complete',
        completed: 2,
        total: 2,
        candidates: 0,
        findings: 0,
        documents: 0,
        blocked: 1,
      })
    ).toBe('Evidence coverage complete · 1 blocked')
    for (const [status, label] of legacyWorkPlannerLabels) {
      expect(t('workPlannerStatus', { status })).toBe(label)
    }
    expect(t('resultReady')).toBe('Evidence research result is ready')
    expect(t('detail', { progressKey: 'provider.lookup' })).toBe(
      'The current research step has not been described yet.'
    )
  })

  it('renders idiomatic German while keeping the internal progress key out of the copy', () => {
    const t = translator('de')

    expect(
      t('coverage', {
        coverageStatus: 'in_progress',
        completed: 1,
        total: 3,
        candidates: 2,
        findings: 1,
        documents: 1,
        blocked: 1,
      })
    ).toBe('1 von 3 Quellen durchsucht · 2 Kandidaten · 1 Ergebnis · 1 Dokument · 1 blockiert')
    expect(t('workPlannerStatus', { status: 'waiting_for_background' })).toBe(
      'Quellenrecherche wartet auf Hintergrundverarbeitung'
    )
    expect(t('resultReady')).toBe('Das Ergebnis der Quellenrecherche ist bereit')
    expect(t('detail', { progressKey: 'provider.lookup' })).toBe(
      'Der aktuelle Rechercheschritt wurde noch nicht näher beschrieben.'
    )
  })
})
