import { describe, expect, it } from 'vitest'
import { classifyBulkBand, type BulkBandClassification } from './EmailGateLaneAService'

/**
 * The classifier ports the measured proxy predicates from
 * docs/email-inbound/findings/triage-quality-2026-08-10.md (Candidate 1). These tests pin
 * the exact predicate semantics the measurement's guarantees depend on.
 */

function classify(
  overrides: Partial<Parameters<typeof classifyBulkBand>[0]>
): BulkBandClassification {
  return classifyBulkBand({
    rawHeaders: [],
    fromEmailNorm: 'jane.doe@example.com',
    subject: 'Quarterly numbers',
    inReplyTo: null,
    senderPolicyAction: null,
    enabled: true,
    ...overrides,
  })
}

function header(name: string, value = 'x') {
  return { name, value }
}

describe('classifyBulkBand — header signals', () => {
  it('bands mail carrying List-Unsubscribe', () => {
    const result = classify({ rawHeaders: [header('List-Unsubscribe')] })
    expect(result.band).toBe('bulk')
    expect(result.signals).toEqual(['list_unsubscribe'])
  })

  it('matches header names case-insensitively', () => {
    expect(classify({ rawHeaders: [header('LIST-UNSUBSCRIBE')] }).band).toBe('bulk')
    expect(classify({ rawHeaders: [header('list-id')] }).signals).toEqual(['list_id'])
    expect(classify({ rawHeaders: [header('Feedback-ID')] }).signals).toEqual(['feedback_id'])
  })

  it('bands Precedence bulk/list/junk but not other values', () => {
    expect(classify({ rawHeaders: [header('Precedence', 'bulk')] }).band).toBe('bulk')
    expect(classify({ rawHeaders: [header('Precedence', 'list')] }).band).toBe('bulk')
    expect(classify({ rawHeaders: [header('Precedence', 'junk')] }).band).toBe('bulk')
    expect(classify({ rawHeaders: [header('Precedence', 'first-class')] }).band).toBeNull()
  })

  it('bands Auto-Submitted auto-generated/auto-replied/auto-notified but not "no"', () => {
    expect(classify({ rawHeaders: [header('Auto-Submitted', 'auto-generated')] }).band).toBe('bulk')
    expect(classify({ rawHeaders: [header('Auto-Submitted', 'auto-replied')] }).band).toBe('bulk')
    expect(classify({ rawHeaders: [header('Auto-Submitted', 'no')] }).band).toBeNull()
  })

  it('collects multiple signals on one message', () => {
    const result = classify({
      rawHeaders: [header('List-Unsubscribe'), header('List-Id'), header('Feedback-ID')],
      fromEmailNorm: 'newsletter@shop.example',
    })
    expect(result.band).toBe('bulk')
    expect(result.signals).toEqual([
      'list_unsubscribe',
      'list_id',
      'feedback_id',
      'bulk_local_part',
    ])
  })

  it('tolerates malformed raw_headers shapes', () => {
    expect(classify({ rawHeaders: null }).band).toBeNull()
    expect(classify({ rawHeaders: 'not-an-array' }).band).toBeNull()
    expect(classify({ rawHeaders: [null, 42, { nome: 'List-Unsubscribe' }] }).band).toBeNull()
  })
})

describe('classifyBulkBand — local-part pattern', () => {
  it.each([
    'noreply@vendor.example',
    'no-reply@vendor.example',
    'donotreply@vendor.example',
    'newsletter@shop.example',
    'notifications@github.example',
    'mailer-daemon@mx.example',
    'marketing.updates@brand.example',
    'service.noreply@paypal.example',
  ])('bands %s', (email) => {
    expect(classify({ fromEmailNorm: email }).signals).toContain('bulk_local_part')
  })

  it.each([
    'jane.doe@example.com',
    'erika.muster@example.invalid',
    'sales-office@example.com',
    'newsroom@example.com',
  ])('does not band %s', (email) => {
    expect(classify({ fromEmailNorm: email }).band).toBeNull()
  })

  it('requires token boundaries — "information" and "renewsletter" do not match', () => {
    expect(classify({ fromEmailNorm: 'information@example.com' }).band).toBeNull()
    expect(classify({ fromEmailNorm: 'renewsletter@example.com' }).band).toBeNull()
  })
})

describe('classifyBulkBand — vetoes (the reply carve-out and the allow path)', () => {
  it('a reply in an existing thread is never banded (In-Reply-To)', () => {
    const result = classify({
      rawHeaders: [header('List-Unsubscribe')],
      inReplyTo: '<abc@mx.example>',
    })
    expect(result.band).toBeNull()
    expect(result.vetoes).toEqual(['in_reply_to'])
    expect(result.signals).toEqual(['list_unsubscribe'])
  })

  it.each([
    'Re: invoice',
    'AW: Termin',
    'WG: weiterleitung',
    'Fwd: docs',
    'FW: docs',
    'Re[2]: ping',
  ])('a reply/forward subject vetoes the band: %s', (subject) => {
    const result = classify({ rawHeaders: [header('List-Unsubscribe')], subject })
    expect(result.band).toBeNull()
    expect(result.vetoes).toContain('reply_subject')
  })

  it('a subject merely containing "re" does not veto', () => {
    const result = classify({
      rawHeaders: [header('List-Unsubscribe')],
      subject: 'Renewal notice',
    })
    expect(result.band).toBe('bulk')
  })

  it('sender_policy allow vetoes the band — the receipts path', () => {
    const result = classify({
      rawHeaders: [header('List-Unsubscribe')],
      senderPolicyAction: 'allow',
    })
    expect(result.band).toBeNull()
    expect(result.vetoes).toEqual(['sender_policy_allow'])
  })

  it('deny and review do not veto', () => {
    expect(
      classify({ rawHeaders: [header('List-Unsubscribe')], senderPolicyAction: 'deny' }).band
    ).toBe('bulk')
    expect(
      classify({ rawHeaders: [header('List-Unsubscribe')], senderPolicyAction: 'review' }).band
    ).toBe('bulk')
  })

  it('the disabled setting vetoes while keeping the signals visible', () => {
    const result = classify({ rawHeaders: [header('List-Unsubscribe')], enabled: false })
    expect(result.band).toBeNull()
    expect(result.vetoes).toEqual(['disabled'])
    expect(result.signals).toEqual(['list_unsubscribe'])
  })

  it('no signals means no band and no reason to veto', () => {
    const result = classify({})
    expect(result).toEqual({ band: null, signals: [], vetoes: [] })
  })
})


describe('authority delivery sender exclusion', () => {
  it('keeps BRZ out of bulk; removing the visible exception restores the ordinary noreply rule', () => {
    const input = { fromEmailNorm: ['noreply_meinpostkorb', 'brz.gv.at'].join('@'), rawHeaders: [header('Auto-Submitted', 'auto-generated')] }
    expect(classify({ ...input, authorityDeliverySender: true })).toMatchObject({ band: null,
      vetoes: ['authority_delivery_sender'], signals: ['auto_submitted', 'bulk_local_part'] })
    expect(classify({ ...input, authorityDeliverySender: false }).band).toBe('bulk')
  })
})
