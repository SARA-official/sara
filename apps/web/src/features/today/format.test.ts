import { describe, expect, it } from 'vitest'

import { nextWorkdayStartIso } from './format'

describe('nextWorkdayStartIso', () => {
  it('is tomorrow at the owner start with the zone offset (winter and summer)', () => {
    expect(nextWorkdayStartIso('08:30', 'Europe/Vienna', new Date('2026-11-11T10:00:00Z'))).toBe('2026-11-12T08:30:00+01:00')
    expect(nextWorkdayStartIso('09:00', 'Europe/Vienna', new Date('2026-07-01T10:00:00Z'))).toBe('2026-07-02T09:00:00+02:00')
  })
  it('uses the civil day of the zone, not of UTC', () => {
    expect(nextWorkdayStartIso('08:00', 'Europe/Vienna', new Date('2026-11-11T23:30:00Z'))).toBe('2026-11-13T08:00:00+01:00')
  })
  it('does not invent a deferral time when the working-day start is missing or invalid', () => {
    expect(nextWorkdayStartIso(undefined, 'Europe/Vienna', new Date('2026-11-11T10:00:00Z'))).toBeNull()
    expect(nextWorkdayStartIso('8:30', 'Europe/Vienna', new Date('2026-11-11T10:00:00Z'))).toBeNull()
    expect(nextWorkdayStartIso(null, 'Europe/Vienna', new Date('2026-07-01T10:00:00Z'))).toBeNull()
  })
  it('is null only for an unusable time zone', () => {
    expect(nextWorkdayStartIso('08:30', 'Not/AZone')).toBeNull()
  })
})
