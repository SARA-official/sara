import { describe, expect, it } from 'vitest'
import { isWritableProactiveIntervalMinutes, normalizeProactiveIntervalMinutes } from './ProactiveInterval'
import { proactivePatchSchema } from './ProactivePolicy'

describe('Proactive cadence range 15 min to 24 h', () => {
  it.each([
    [null, null], [5, 15], [14, 15], [15, 15], [20, 30], [30, 30], [45, 60], [60, 60], [90, 120], [120, 120],
    [180, 180], [240, 240], [300, 300], [1439, 1440], [1440, 1440], [2000, 1440],
  ])('reads stored %s as %s', (stored, shown) => {
    expect(normalizeProactiveIntervalMinutes(stored)).toBe(shown)
  })
  it('reads an unreadable stored value as 15 min, never as manual', () => {
    expect(normalizeProactiveIntervalMinutes('x')).toBe(15)
    expect(normalizeProactiveIntervalMinutes(Number.NaN)).toBe(15)
  })
  it.each([15, 30, 60, 120, 240, 180, 1440])('accepts %s on write', minutes => {
    expect(isWritableProactiveIntervalMinutes(minutes)).toBe(true)
    expect(proactivePatchSchema.parse({ interval_minutes: minutes }).interval_minutes).toBe(minutes)
  })
  it('stores the legacy 5 min option as 15 and keeps null as manual', () => {
    expect(proactivePatchSchema.parse({ interval_minutes: 5 }).interval_minutes).toBe(15)
    expect(proactivePatchSchema.parse({ interval_minutes: null }).interval_minutes).toBeNull()
  })
  it.each([0, -60, 1.5, 25, 45, 90, 1500, 1441, 1500 * 60, Number.NaN])('rejects %s on write', minutes => {
    expect(() => proactivePatchSchema.parse({ interval_minutes: minutes })).toThrow()
  })
})
