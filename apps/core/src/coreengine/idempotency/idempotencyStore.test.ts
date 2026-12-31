import { describe, expect, it } from 'vitest'
import { isIdempotencyRequired } from './idempotencyStore'

describe('isIdempotencyRequired', () => {
  it('requires idempotency for chat, automation, and agent', () => {
    expect(isIdempotencyRequired('chat')).toBe(true)
    expect(isIdempotencyRequired('automation')).toBe(true)
    expect(isIdempotencyRequired('agent')).toBe(true)
  })

  it('does not require idempotency for ui', () => {
    expect(isIdempotencyRequired('ui')).toBe(false)
  })
})
