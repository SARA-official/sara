import { describe, it, expect } from 'vitest'
import { calculateBackoff } from '../../heartbeat/backoff'

describe('Heartbeat Retry Config', () => {
  it('schedules retry while under max attempts', () => {
    const result = calculateBackoff(2, [0, 120, 300], 5)
    expect(result.shouldRetry).toBe(true)
    expect(result.isPermanentError).toBe(false)
    expect(result.delaySeconds).toBe(0)
    expect(result.nextRetryAt).toBeInstanceOf(Date)
  })

  it('marks permanent error after max attempts', () => {
    const result = calculateBackoff(6, [0, 120, 300], 5)
    expect(result.shouldRetry).toBe(false)
    expect(result.isPermanentError).toBe(true)
    expect(result.delaySeconds).toBeNull()
    expect(result.nextRetryAt).toBeNull()
  })
})
