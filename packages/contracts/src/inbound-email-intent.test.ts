import { describe, expect, it } from 'vitest'

import { inboundEmailIntentSchema } from './inbound-email'

describe('stored inbound mail intent', () => {
  const judgment = {
    status: 'complete',
    intent: 'newsletter',
    probability: 0.95,
    excerpt_chars: 600,
    excerpt_incomplete: false,
  }

  it('accepts both historical excerpt evidence and the current verdict fields', () => {
    expect(inboundEmailIntentSchema.parse(judgment).intent).toBe('newsletter')
    const verdict = { ...judgment, intent: 'wants_to_buy_from_us', excerpt_chars: null,
      excerpt_incomplete: null, kind: 'customer_inquiry', deal_direction: 'owner_gets_paid',
      is_inquiry: true, inquiry_confidence: 0.96 }
    expect(inboundEmailIntentSchema.parse(verdict)).toEqual(verdict)
  })

  it('continues to reject an intent outside the canonical vocabulary', () => {
    expect(
      inboundEmailIntentSchema.safeParse({ ...judgment, intent: 'unsupported_intent' }).success
    ).toBe(false)
  })
})
