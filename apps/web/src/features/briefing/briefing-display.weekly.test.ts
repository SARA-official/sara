import { describe, expect, it } from 'vitest'
import { briefingDay, briefingWeeklyFact } from './briefing-display'

const href = '/settings/memory/user?object=u1'
const section = (weekly: unknown, state = 'ready') => ({ section: 'weekly_priorities', state, payload: { weekly_priorities: weekly } })
describe('9.8 weekly_priorities zero-current fact', () => {
  it('renders nothing special when priorities are current', () => {
    expect(briefingWeeklyFact(section({ current_count: 2, last_expired: null, href }))).toBeNull()
  })
  it('states the last expired priority when readable', () => {
    expect(briefingWeeklyFact(section({ current_count: 0, href, last_expired: { title: 'Angebot', valid_until: '2026-11-01T22:59:59.999Z', ref: 'atomic_unit:a' } })))
      .toEqual({ kind: 'lastExpired', title: 'Angebot', validUntil: '2026-11-01T22:59:59.999Z', timeZone: 'Europe/Vienna', href })
  })
  it('states plain none-current when the last one is withheld or missing, never claims "never had"', () => {
    expect(briefingWeeklyFact(section({ current_count: 0, last_expired: null, href }))).toEqual({ kind: 'noneCurrent', href })
    expect(briefingWeeklyFact(section({ current_count: 0, href, last_expired: { title: '  ', valid_until: 'x' } }))).toEqual({ kind: 'noneCurrent', href })
  })
  it('stays unavailable for an incomplete read, a missing field or an unsafe link', () => {
    expect(briefingWeeklyFact(section({ current_count: 0, last_expired: null, href }, 'unavailable'))).toBeNull()
    expect(briefingWeeklyFact({ section: 'weekly_priorities', state: 'ready', payload: {} })).toBeNull()
    expect(briefingWeeklyFact(section({ current_count: 0, last_expired: null, href: '//evil.example' }))).toBeNull()
    expect(briefingWeeklyFact({ section: 'tasks', state: 'ready', payload: { weekly_priorities: { current_count: 0, href } } })).toBeNull()
  })
  it('uses the supplied payload time zone and ignores an invalid one', () => {
    const withZone = (zone: string) => ({ section: 'weekly_priorities', state: 'ready', payload: { time_zone: zone, weekly_priorities: { current_count: 0, href, last_expired: { title: 'A', valid_until: '2026-11-01T22:59:59.999Z' } } } })
    expect(briefingWeeklyFact(withZone('America/New_York'))).toMatchObject({ timeZone: 'America/New_York' })
    expect(briefingWeeklyFact(withZone('Not/AZone'))).toMatchObject({ timeZone: 'Europe/Vienna' })
  })
  it('formats the expiry day in Europe/Vienna, not raw ISO', () => {
    expect(briefingDay('2026-11-01T22:59:59.999Z', 'de')).toBe('01.11')
    expect(briefingDay('2026-11-01T23:30:00.000Z', 'de')).toBe('02.11')
  })
})
