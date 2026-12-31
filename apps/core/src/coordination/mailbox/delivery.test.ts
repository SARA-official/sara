import { describe, expect, it } from 'vitest'

import {
  DEFAULT_MAILBOX_DELIVERY_RETRY_POLICY,
  mailboxDeliveryRetryExhausted,
  resolveMailboxDeliveryRetryDelayMs,
} from './delivery'

describe('mailbox delivery retry policy', () => {
  it('applies bounded exponential backoff', () => {
    expect(
      Array.from({ length: 8 }, (_, index) => resolveMailboxDeliveryRetryDelayMs(index + 1))
    ).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
  })

  it('blocks at the configured attempt ceiling', () => {
    expect(mailboxDeliveryRetryExhausted(7)).toBe(false)
    expect(mailboxDeliveryRetryExhausted(8)).toBe(true)
    expect(DEFAULT_MAILBOX_DELIVERY_RETRY_POLICY.maximumAttempts).toBe(8)
  })

  it.each([0, -1, 1.5, Number.NaN])('rejects invalid attempt %s', (attempt) => {
    expect(() => resolveMailboxDeliveryRetryDelayMs(attempt)).toThrow(
      'MAILBOX_DELIVERY_CONTRACT_INVALID: attempt'
    )
  })
})
