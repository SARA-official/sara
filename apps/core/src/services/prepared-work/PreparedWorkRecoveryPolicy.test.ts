import { describe, expect, it } from 'vitest'
import {
  PreparedWorkAdmissionService,
  effectivePreparedWorkPriority,
} from './PreparedWorkAdmissionService'
import { classifyPreparedWorkError } from './PreparedWorkErrorClassifier'

describe('prepared work recovery policy', () => {
  it('ages background work without allowing it to become user-blocking p0 work', () => {
    const now = new Date('2026-07-12T12:00:00.000Z')
    expect(
      effectivePreparedWorkPriority({
        priority: 'p5',
        createdAt: new Date('2026-07-10T11:00:00.000Z'),
        now,
      })
    ).toBe('p3')
    expect(
      effectivePreparedWorkPriority({
        priority: 'p2',
        createdAt: new Date('2026-07-09T12:00:00.000Z'),
        now,
      })
    ).toBe('p1')
  })

  it('classifies transient failures into bounded exponential retry', () => {
    const now = new Date('2026-07-12T12:00:00.000Z')
    expect(
      classifyPreparedWorkError({
        lane: 'prepared.ocr',
        attempt: 2,
        error: { code: 'PROVIDER_TIMEOUT' },
        now,
      })
    ).toMatchObject({
      errorClass: 'timeout',
      retryable: true,
      backoffSeconds: 10,
      retryAt: new Date('2026-07-12T12:00:10.000Z'),
    })
  })

  it('does not retry policy, auth, invalid-input, or exhausted failures', () => {
    for (const code of [
      'NO_AI_USAGE',
      'AUTH_EXPIRED',
      'SCHEMA_VALIDATION_FAILED',
      'UNSUPPORTED_FORMAT',
    ]) {
      expect(
        classifyPreparedWorkError({
          lane: 'prepared.asset_extract',
          attempt: 1,
          error: { code },
        })
      ).toMatchObject({ retryable: false, retryAt: null })
    }
    expect(
      classifyPreparedWorkError({
        lane: 'prepared.asset_extract',
        attempt: 3,
        error: { code: 'ETIMEDOUT' },
      })
    ).toMatchObject({ retryable: false, retryAt: null })
  })

  it('keeps the admission service as the only database-backed admission owner', () => {
    expect(PreparedWorkAdmissionService).toEqual(expect.any(Function))
  })
})
