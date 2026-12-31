import { describe, expect, it, vi } from 'vitest'
import { assessAuthorityDelivery, authorityDeliveryDeadline, authorityDeliveryRevision,
  authorityDeliverySendersSchema, isAuthorityDeliverySender, normalizeAuthorityDeliverySettings } from './AuthorityDeliveryPolicyService'
import type { EmailMessageAssessmentResult } from './prepared-work/EmailAtomicUnitSemanticEnvelope'

const sender = 'official-notice@mail.government.example'
const settings = normalizeAuthorityDeliverySettings({ senders: [sender] })
const unavailable: EmailMessageAssessmentResult = { status: 'unavailable', provider: 'deterministic', model: 'authority-delivery.v1' }
const now = new Date('2026-11-06T02:00:00Z')
const assess = (text: string, change: Partial<Parameters<typeof assessAuthorityDelivery>[0]> = {}) => assessAuthorityDelivery({
  sender, settings, language: 'de', text, assessment: unavailable, now, ...change,
})

describe('visible authority delivery policy', () => {
  it('uses the configured default and warns once at startup when it is missing', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      vi.resetModules()
      vi.stubEnv('SARA_AUTHORITY_DELIVERY_DEFAULT_ADDRESS', ` ${sender.toUpperCase()} `)
      const configured = await import('./AuthorityDeliveryPolicyService')
      expect(configured.normalizeAuthorityDeliverySettings(undefined).senders).toEqual([sender])
      expect(configured.normalizeAuthorityDeliverySettings({ senders: [] }).senders).toEqual([])
      expect(warning).not.toHaveBeenCalledWith('AUTHORITY_DEFAULT_SENDER_UNCONFIGURED')

      vi.resetModules()
      vi.stubEnv('SARA_AUTHORITY_DELIVERY_DEFAULT_ADDRESS', undefined)
      const unconfigured = await import('./AuthorityDeliveryPolicyService')
      expect(unconfigured.normalizeAuthorityDeliverySettings(undefined).senders).toEqual([])
      expect(unconfigured.normalizeAuthorityDeliverySettings({ senders: [sender] }).senders).toEqual([sender])
      expect(warning.mock.calls.filter(([code]) => code === 'AUTHORITY_DEFAULT_SENDER_UNCONFIGURED')).toHaveLength(1)
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
      warning.mockRestore()
    }
  })

  it('matches exact addresses and preserves an explicitly empty sender list', () => {
    expect(settings.senders).toEqual([sender])
    expect(normalizeAuthorityDeliverySettings({ senders: [] }).senders).toEqual([])
    expect(isAuthorityDeliverySender('other@government.example', settings)).toBe(false)
    expect(isAuthorityDeliverySender(` ${sender.toUpperCase()} `, settings)).toBe(true)
    expect(authorityDeliveryRevision(settings)).not.toBe(authorityDeliveryRevision({ senders: [] }))
    expect(authorityDeliverySendersSchema.safeParse(['not-an-address']).success).toBe(false)
    expect(authorityDeliverySendersSchema.parse(Array.from({ length: 101 }, (_, i) => `sender${i}@authority.example`))).toHaveLength(101)
  })

  it.each([
    ['Ende der Abholfrist am 14.12.2026 um 24.00 Uhr', '2026-12-14T23:00:00.000Z'],
    ['Ende der Abholfrist 03.01.2027 um 24.00 Uhr', '2027-01-03T23:00:00.000Z'],
    ['Ende der Abholfrist am 14.01.2027 um 24.00 Uhr', '2027-01-14T23:00:00.000Z'],
    ['Abholfrist am 01.07.2027 um 24.00 Uhr', '2027-07-01T22:00:00.000Z'],
    ['Fristende: 01.07.2027 um 12:30 Uhr', '2027-07-01T10:30:00.000Z'],
    ['Ende der Abholfrist am 31.02.2027 um 24.00 Uhr', null],
    ['Ende der Abholfrist am 14.01.2027 um 24.30 Uhr', null],
    ['Bitte bestätigen Sie Ihre E-Mail-Adresse.', null],
  ])('parses source deadline with Austrian local time: %s', (text, expected) => {
    expect(authorityDeliveryDeadline(text)).toBe(expected)
  })

  it('marks only the open deadline urgent and stores the source deadline', () => {
    expect(assess('Ende der Abholfrist am 14.01.2027 um 24.00 Uhr')).toMatchObject({ status: 'complete', value: {
      important: true, urgent: true, due_at: '2027-01-14T23:00:00.000Z', needs_decision: false,
    } })
    expect(assess('Ende der Abholfrist am 05.11.2026 um 24.00 Uhr')).toMatchObject({ value: { important: true, urgent: false } })
    expect(assess('Bestätigung Ihrer E-Mail-Adresse')).toMatchObject({ value: { important: true, urgent: false, due_at: null } })
  })

  it('leaves every nonmatching assessment unchanged and removal restores the normal assessment', () => {
    for (const sender of ['newsletter@shop.example', 'tax@office.example', 'other@government.example', null])
      expect(assess('Ende der Abholfrist am 14.01.2027', { sender })).toBe(unavailable)
    expect(assess('Ende der Abholfrist am 14.01.2027', { settings: { senders: [] } })).toBe(unavailable)
  })
})
