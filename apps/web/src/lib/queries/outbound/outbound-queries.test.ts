import { describe, expect, it } from 'vitest'
import { OUTBOUND_STATUS_POLL_BOUND_MS, shouldPollOutboundSend } from './index'

describe('send status polling', () => {
  const start = 1_000_000

  it('polls only while a worker could still move the send', () => {
    expect(shouldPollOutboundSend(undefined, true, start, start + 1)).toBe(true)
    expect(shouldPollOutboundSend({ state: 'queued' }, true, start, start + 1)).toBe(true)
    expect(shouldPollOutboundSend({ state: 'sending' }, true, start, start + 1)).toBe(true)
    for (const state of ['sent', 'failed', 'delivery_unknown', 'cancelled'] as const) {
      expect(shouldPollOutboundSend({ state }, true, start, start + 1)).toBe(false)
    }
  })

  it('does not poll an undrained queue at all, and stops at the bound', () => {
    expect(shouldPollOutboundSend({ state: 'queued' }, false, start, start + 1)).toBe(false)
    expect(
      shouldPollOutboundSend(
        { state: 'queued' },
        true,
        start,
        start + OUTBOUND_STATUS_POLL_BOUND_MS + 1
      )
    ).toBe(false)
  })
})
