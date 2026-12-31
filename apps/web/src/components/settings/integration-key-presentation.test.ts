import { describe, expect, it } from 'vitest'
import {
  compactMaskedKey,
  keyUsageAge,
  shortKeyDate,
  unusedKeyMonths,
} from './integration-key-presentation'

describe('factual integration key presentation', () => {
  it('uses real timestamps for the 30-day stale boundary and rounded month age', () => {
    const now = Date.parse('2026-10-07T14:00:00Z')
    expect(unusedKeyMonths(null, now)).toBeNull()
    expect(unusedKeyMonths('2026-10-07T12:00:00Z', now)).toBe(0)
    expect(unusedKeyMonths(new Date(now - 29 * 86400000).toISOString(), now)).toBe(0)
    expect(unusedKeyMonths(new Date(now - 30 * 86400000).toISOString(), now)).toBe(1)
    expect(unusedKeyMonths('2026-02-09T09:50:32Z', now)).toBe(8)
    expect(keyUsageAge('2026-10-07T12:00:00Z', 'en', 'UTC', now)).toBe('2 h ago')
    expect(keyUsageAge('2026-02-09T09:50:32Z', 'en-GB', 'UTC', now)).toBe(
      shortKeyDate('2026-02-09T09:50:32Z', 'en-GB', 'UTC')
    )
    expect(shortKeyDate('2026-02-05T12:00:00Z', 'en', 'UTC')).toBe('5 Feb 2026')
    expect(compactMaskedKey('sk-•••••••voUg')).toBe('sk-••••voUg')
  })
})
