import { describe, expect, it } from 'vitest'
import {
  buildTimeZoneChoices,
  DEVICE_TIME_ZONE_VALUE,
  formatTimeZoneOffset,
  listSupportedTimeZones,
  timeZoneCity,
  timeZoneOffsetMinutes,
  timeZoneRegion,
} from '../timezone-options'

// A summer instant (Vienna on CEST, New York on EDT) and a winter one, so the offsets below prove
// the calculation follows daylight saving instead of hard-coding a standard offset.
const SUMMER = new Date('2026-07-15T12:00:00Z')
const WINTER = new Date('2026-01-15T12:00:00Z')

describe('timeZoneOffsetMinutes', () => {
  it('reads the real offset on both sides of a daylight-saving change', () => {
    expect(timeZoneOffsetMinutes('Europe/Vienna', SUMMER)).toBe(120)
    expect(timeZoneOffsetMinutes('Europe/Vienna', WINTER)).toBe(60)
    expect(timeZoneOffsetMinutes('America/New_York', SUMMER)).toBe(-240)
    expect(timeZoneOffsetMinutes('America/New_York', WINTER)).toBe(-300)
    expect(timeZoneOffsetMinutes('UTC', SUMMER)).toBe(0)
  })

  it('handles zones that are offset by a fraction of an hour', () => {
    expect(timeZoneOffsetMinutes('Asia/Kolkata', SUMMER)).toBe(330)
  })

  it('reports no offset for an unusable zone rather than throwing', () => {
    expect(timeZoneOffsetMinutes('Not/AZone', SUMMER)).toBe(0)
  })
})

describe('formatTimeZoneOffset', () => {
  it('renders a stable, locale-independent UTC label', () => {
    expect(formatTimeZoneOffset('Europe/Vienna', SUMMER)).toBe('UTC+02:00')
    expect(formatTimeZoneOffset('Europe/Vienna', WINTER)).toBe('UTC+01:00')
    expect(formatTimeZoneOffset('America/New_York', SUMMER)).toBe('UTC-04:00')
    expect(formatTimeZoneOffset('Asia/Kolkata', SUMMER)).toBe('UTC+05:30')
    expect(formatTimeZoneOffset('UTC', SUMMER)).toBe('UTC+00:00')
  })
})

describe('timeZoneRegion and timeZoneCity', () => {
  it('splits an IANA identifier into searchable parts', () => {
    expect(timeZoneRegion('America/New_York')).toBe('America')
    expect(timeZoneCity('America/New_York')).toBe('New York')
    expect(timeZoneCity('America/Argentina/Buenos_Aires')).toBe('Buenos Aires')
    expect(timeZoneRegion('UTC')).toBe('UTC')
    expect(timeZoneCity('UTC')).toBe('UTC')
  })
})

describe('listSupportedTimeZones', () => {
  it('enumerates a high-cardinality, sorted, duplicate-free set', () => {
    const zones = listSupportedTimeZones()

    expect(zones.length).toBeGreaterThan(50)
    expect(new Set(zones).size).toBe(zones.length)
    expect([...zones].sort((left, right) => left.localeCompare(right, 'en'))).toEqual(zones)
    expect(zones).toContain('Europe/Vienna')
    expect(zones).toContain('America/New_York')
  })
})

describe('buildTimeZoneChoices', () => {
  it('carries the identifier, its current offset, and text the combobox can filter on', () => {
    const choices = buildTimeZoneChoices(SUMMER)
    const vienna = choices.find((choice) => choice.value === 'Europe/Vienna')

    expect(vienna).toEqual({
      city: 'Vienna',
      offset: 'UTC+02:00',
      region: 'Europe',
      searchText: 'Europe/Vienna Europe Vienna UTC+02:00',
      value: 'Europe/Vienna',
    })
  })

  it('never emits the device sentinel as a real zone', () => {
    expect(
      buildTimeZoneChoices(SUMMER).some((choice) => choice.value === DEVICE_TIME_ZONE_VALUE)
    ).toBe(false)
  })
})
