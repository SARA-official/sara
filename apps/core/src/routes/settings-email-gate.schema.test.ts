/**
 * Lane A settings route payload schema.
 *
 * The PATCH handler validates with `laneASettingsSchema.partial()`, so this schema is the outer
 * boundary for anything a client can put into `user_settings`. Scope here is the processing
 * lookback: the route must accept the unlimited sentinel and a real window, and
 * must reject the shapes `normalizeSettings` would otherwise have to silently absorb.
 *
 * No database contact: the route module instantiates lane service singletons at import time.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({
  getDatabase: () => ({}) as unknown,
}))

import { laneASettingsSchema } from './settings-email-gate'
import { PROCESSING_LOOKBACK_MAX_DAYS } from '../services/EmailGateLaneAService'

const partial = laneASettingsSchema.partial()

describe('laneASettingsSchema — processing_lookback_days', () => {
  it('accepts the unlimited sentinel', () => {
    expect(partial.safeParse({ processing_lookback_days: 0 }).success).toBe(true)
  })

  it('accepts a real window inside the supported bound', () => {
    expect(partial.safeParse({ processing_lookback_days: 1 }).success).toBe(true)
    expect(partial.safeParse({ processing_lookback_days: 30 }).success).toBe(true)
    expect(
      partial.safeParse({ processing_lookback_days: PROCESSING_LOOKBACK_MAX_DAYS }).success
    ).toBe(true)
  })

  it('rejects a negative window, an over-long one, and a fractional day', () => {
    expect(partial.safeParse({ processing_lookback_days: -1 }).success).toBe(false)
    expect(
      partial.safeParse({ processing_lookback_days: PROCESSING_LOOKBACK_MAX_DAYS + 1 }).success
    ).toBe(false)
    expect(partial.safeParse({ processing_lookback_days: 30.5 }).success).toBe(false)
  })

  it('rejects non-numeric payloads instead of leaving coercion to the service', () => {
    expect(partial.safeParse({ processing_lookback_days: '30' }).success).toBe(false)
    expect(partial.safeParse({ processing_lookback_days: null }).success).toBe(false)
    expect(partial.safeParse({ processing_lookback_days: true }).success).toBe(false)
  })

  it('stays optional, so existing clients can patch other fields alone', () => {
    const parsed = partial.safeParse({ bulk_band_enabled: false })
    expect(parsed.success).toBe(true)
    expect(parsed.success && 'processing_lookback_days' in parsed.data).toBe(false)
  })

  it('carries the field on the full schema too', () => {
    const missing = laneASettingsSchema.safeParse({ enabled: true })
    expect(missing.success).toBe(false)
    expect(
      missing.success === false &&
        missing.error.issues.some((issue) => issue.path[0] === 'processing_lookback_days')
    ).toBe(true)
  })
})
