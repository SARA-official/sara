import { describe, expect, it } from 'vitest'
import {
  commandErrorKey,
  deliveryErrorKey,
  draftChanges,
  evidenceSourcesFor,
  fromLocalInput,
  replySubject,
  sameAttachment,
  sendIntent,
  toLocalInput,
} from './composer-state'

describe('composer state helpers', () => {
  it('keeps recipient groups, reply target and versioned attachments in the draft command', () => {
    expect(
      draftChanges(
        {
          source_account_id: '',
          to: 'one@example.com; two@example.com\nthree@example.com',
          cc: '',
          bcc: ' hidden@example.com ',
          subject: 'Hi',
          body: 'Text',
          reply_message_id: 'm1',
          thread_id: 't1',
          attachments: [{ asset_id: 'a', version: 2 }],
        },
        'contact'
      )
    ).toEqual({
      source_account_id: null,
      to_addrs: [
        { email: 'one@example.com' },
        { email: 'two@example.com' },
        { email: 'three@example.com' },
      ],
      cc_addrs: [],
      bcc_addrs: [{ email: 'hidden@example.com' }],
      subject: 'Hi',
      body_text: 'Text',
      body_html: null,
      reply_message_id: 'm1',
      thread_id: 't1',
      proposal_source_revision_id: null,
      contact_id: 'contact',
      attachments: [{ asset_id: 'a', version: 2 }],
    })
  })

  it('reuses one send intent per draft version', () => {
    const first = sendIntent(null, 'd', 1, () => 'r1')
    expect(sendIntent(first, 'd', 1, () => 'r2')).toBe(first)
    expect(sendIntent(first, 'd', 2, () => 'r3').request_id).toBe('r3')
  })

  it('prefixes a reply subject once', () => {
    expect(replySubject('Offer')).toBe('Re: Offer')
    expect(replySubject('RE: Offer')).toBe('RE: Offer')
    expect(replySubject('Aw: Angebot')).toBe('Aw: Angebot')
    expect(replySubject('  ')).toBe('')
    expect(replySubject(null)).toBe('')
  })

  it('offers only evidence that can support the chosen decision', () => {
    expect(evidenceSourcesFor('sent')).toEqual(['provider_sent_item', 'human_investigation'])
    expect(evidenceSourcesFor('not_sent')).toEqual(['provider_rejection', 'human_investigation'])
  })

  it('maps known Core codes to explanations and leaves unknown ones to Core', () => {
    expect(deliveryErrorKey('PROVIDER_RATE_LIMITED')).toBe('deliveryError.PROVIDER_RATE_LIMITED')
    expect(deliveryErrorKey('SOMETHING_NEW')).toBe('deliveryError.unknown')
    expect(deliveryErrorKey(null)).toBe('deliveryError.unknown')
    expect(commandErrorKey('CANCEL_NOT_AVAILABLE')).toBe('commandError.CANCEL_NOT_AVAILABLE')
    expect(commandErrorKey('DEFAULT_MAIL_ACCOUNT_REQUIRED')).toBe(
      'commandError.DEFAULT_MAIL_ACCOUNT_REQUIRED'
    )
    expect(commandErrorKey('SOMETHING_NEW')).toBeNull()
  })

  it('round-trips the observation time through the local input', () => {
    const date = new Date(2026, 8, 19, 14, 5)
    expect(toLocalInput(date)).toBe('2026-09-19T14:05')
    expect(fromLocalInput('2026-09-19T14:05')).toBe(date.toISOString())
    expect(fromLocalInput('not a date')).toBeNull()
  })

  it('compares attachments by asset and version', () => {
    expect(sameAttachment({ asset_id: 'a', version: 1 }, { asset_id: 'a', version: 1 })).toBe(true)
    expect(sameAttachment({ asset_id: 'a', version: 1 }, { asset_id: 'a', version: 2 })).toBe(false)
  })
})
