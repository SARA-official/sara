import { createTranslator, type Messages } from 'next-intl'
import { describe, expect, it } from 'vitest'
import de from '../../../messages/de/notifications.json'
import en from '../../../messages/en/notifications.json'
import { localizeNotification, localizeProactiveSaveFailure } from './notification-copy'
import type { UserNotification } from '@/lib/api/notifications'

const fixture: UserNotification = {
  id: 'notice', tenant_id: 'workspace', user_id: 'reader', user_profile_id: null,
  type: 'notice', severity: 'info', title: '', body: null, href: null,
  entity_type: null, entity_id: null, metadata: {}, dedupe_key: 'notice',
  read_at: null, dismissed_at: null, resolved_at: null, toast_shown_at: null,
  created_at: '2026-12-31T00:00:00Z', updated_at: '2026-12-31T00:00:00Z',
}

describe('Proactive save-failure shared Bell/toast copy', () => {
  it.each([
    ['de', de],
    ['en', en],
  ] as const)('localizes the same safe limit facts on both surfaces in %s', (locale, messages) => {
    const t = createTranslator<Messages>({ locale, messages })
    const metadata = {
      reason: 'overLimit',
      field: 'wake_prompt',
      max_bytes: 32000,
      actual_bytes: 32004,
    }
    const copy = localizeNotification(
      { ...fixture, type: 'proactive.settings_save_failed', metadata },
      t
    )
    expect(copy).toEqual(localizeProactiveSaveFailure(metadata, t))
    expect(copy.body).toContain('32004')
    expect(copy.body).toContain('32000')
    expect(copy.body).toContain(locale === 'de' ? 'Auftrag pro Durchlauf' : 'Instructions per run')
    expect(copy.body).not.toContain('types.')
    const unknown = localizeProactiveSaveFailure({ reason: 'failed' }, t)
    expect(unknown.title).toBe(
      locale === 'de'
        ? 'Speichern von Proactive nicht bestätigt'
        : 'Proactive save could not be confirmed'
    )
    expect(unknown.title).not.toBe(copy.title)
    expect(unknown.body).toContain(locale === 'de' ? 'aktuellen Stand' : 'current version')
    for (const reason of ['conflict', 'unauthorized', 'forbidden', 'invalid', 'failed']) {
      expect(localizeProactiveSaveFailure({ reason }, t).body).not.toContain('types.')
    }
  })
})

describe('Proactive persistent read-failure Bell copy', () => {
  it.each([['de', de], ['en', en]] as const)('localizes the failure without exposing stored diagnostics in %s', (locale, messages) => {
    const t = createTranslator<Messages>({ locale, messages })
    const copy = localizeNotification({ ...fixture, type: 'proactive.read_failed', title: 'RAW_INTERNAL_CODE', body: '{"debug":"raw"}', metadata: {} }, t)
    expect(copy).toEqual(messages.types.proactiveReadFailed)
    expect(copy.body).not.toContain('debug')
    expect(copy.title).not.toContain('RAW_INTERNAL_CODE')
  })
})

describe('Info from SARA', () => {
  it.each([['de', de], ['en', en]] as const)('keeps SARA’s words and localizes only the surrounding labels in %s', (locale, messages) => {
    const t = createTranslator<Messages>({ locale, messages })
    const copy = localizeNotification({
      ...fixture,
      type: 'sara.info', title: 'Ich habe die Frist gesehen', body: 'Ich erinnere dich an die Zahlung.',
      metadata: { urgency: 'time_critical', needs_decision: true, source_label: 'Zahlung bis morgen · 03.11.' },
    }, t)
    expect(copy.title).toBe('Ich habe die Frist gesehen')
    expect(copy.body).toBe('Ich erinnere dich an die Zahlung.')
    expect(copy.label).toBe(messages.saraInfo.label)
    expect(copy.urgencyLabel).toBe(messages.saraInfo.timeCritical)
    expect(copy.decisionLabel).toBe(messages.saraInfo.needsDecision)
    expect(copy.provenance).toContain('Zahlung bis morgen · 03.11.')
  })
})

describe('Mail import progress', () => {
  it.each([['en', en], ['de', de]] as const)('shows the account and all counts in %s', (locale, messages) => {
    const copy = localizeNotification({
      ...fixture,
      type: 'mail.import', title: 'Mail-Import noch nicht vollständig: Studio: Archive',
      body: 'Stored text', metadata: { phase: 'partial', fetched: 25, expected_total: 100, imported: 11, skipped: 14 },
    }, createTranslator<Messages>({ locale, messages }))
    expect(copy.title).toBe(locale === 'en' ? 'Mail import incomplete: Studio: Archive' : 'Mail-Import noch nicht vollständig: Studio: Archive')
    expect(copy.body).toContain(locale === 'en' ? '25 of 100 emails checked' : '25 von 100 Mails geprüft')
    expect(copy.body).toContain(locale === 'en' ? '11 saved, 14 skipped' : '11 gespeichert, 14 übersprungen')
  })
})
