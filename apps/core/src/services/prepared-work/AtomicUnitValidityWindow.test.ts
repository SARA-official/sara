import { describe, expect, it } from 'vitest'

import { compileWholeDayValidityWindow, WHOLE_DAY_DATE_PATTERN } from './AtomicUnitValidityWindow'

/**
 * The shared whole-day validity compiler is the single place where the owner-ruled email rule
 * ("time-bound statements carry a whole-day Europe/Vienna window resolved from the
 * source time") becomes real instants, and the chat family
 * compiles through the very same function. Both callers previously pinned only one CET date, so
 * the daylight-saving arithmetic the helper exists for — a spring-forward day is 23 hours long, a
 * fall-back day 25 — was carried by no test at all. These cases pin it directly, at the module
 * both families import, so a regression cannot hide behind either extractor's suite.
 */
describe('compileWholeDayValidityWindow', () => {
  const vienna = (iso: string) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Vienna',
      hour12: false,
      dateStyle: 'short',
      timeStyle: 'medium',
    }).format(new Date(iso))

  it('opens and closes a CET winter day at Vienna midnight', () => {
    expect(
      compileWholeDayValidityWindow({ valid_from: '2026-03-16', valid_until: '2026-03-16' })
    ).toEqual({
      valid_time: { from: '2026-03-15T23:00:00.000Z', until: '2026-03-16T22:59:59.999Z' },
    })
  })

  it('opens and closes a CEST summer day at Vienna midnight', () => {
    expect(
      compileWholeDayValidityWindow({ valid_from: '2026-07-15', valid_until: '2026-07-15' })
    ).toEqual({
      valid_time: { from: '2026-07-14T22:00:00.000Z', until: '2026-07-15T21:59:59.999Z' },
    })
  })

  it('keeps the spring-forward day a whole Vienna day, 23 hours long', () => {
    // 2026-03-29 is the CET -> CEST transition: Vienna skips 02:00-03:00 local.
    const window = compileWholeDayValidityWindow({
      valid_from: '2026-03-29',
      valid_until: '2026-03-29',
    })
    expect(window.valid_time).toEqual({
      from: '2026-03-28T23:00:00.000Z',
      until: '2026-03-29T21:59:59.999Z',
    })
    expect(vienna(window.valid_time!.from!)).toBe('29/03/2026, 00:00:00')
    expect(vienna(window.valid_time!.until!)).toBe('29/03/2026, 23:59:59')
    const hours =
      (Date.parse(window.valid_time!.until!) + 1 - Date.parse(window.valid_time!.from!)) / 3_600_000
    expect(hours).toBe(23)
  })

  it('keeps the fall-back day a whole Vienna day, 25 hours long', () => {
    // 2026-10-25 is the CEST -> CET transition: Vienna repeats 02:00-03:00 local.
    const window = compileWholeDayValidityWindow({
      valid_from: '2026-10-25',
      valid_until: '2026-10-25',
    })
    expect(window.valid_time).toEqual({
      from: '2026-10-24T22:00:00.000Z',
      until: '2026-10-25T22:59:59.999Z',
    })
    expect(vienna(window.valid_time!.from!)).toBe('25/10/2026, 00:00:00')
    expect(vienna(window.valid_time!.until!)).toBe('25/10/2026, 23:59:59')
    const hours =
      (Date.parse(window.valid_time!.until!) + 1 - Date.parse(window.valid_time!.from!)) / 3_600_000
    expect(hours).toBe(25)
  })

  it('spans a multi-day window across both transitions at the correct local midnights', () => {
    expect(
      compileWholeDayValidityWindow({ valid_from: '2026-03-27', valid_until: '2026-03-31' })
    ).toEqual({
      valid_time: { from: '2026-03-26T23:00:00.000Z', until: '2026-03-31T21:59:59.999Z' },
    })
    expect(
      compileWholeDayValidityWindow({ valid_from: '2026-10-23', valid_until: '2026-10-27' })
    ).toEqual({
      valid_time: { from: '2026-10-22T22:00:00.000Z', until: '2026-10-27T22:59:59.999Z' },
    })
  })

  it('compiles an open-ended window from either side alone', () => {
    expect(compileWholeDayValidityWindow({ valid_from: '2026-07-15' })).toEqual({
      valid_time: { from: '2026-07-14T22:00:00.000Z' },
    })
    expect(compileWholeDayValidityWindow({ valid_until: '2026-07-15' })).toEqual({
      valid_time: { until: '2026-07-15T21:59:59.999Z' },
    })
  })

  it('drops the window rather than the statement when the dates do not resolve', () => {
    // Never withhold a fact over a malformed date: the caller keeps the statement, window-less.
    expect(compileWholeDayValidityWindow({})).toEqual({})
    expect(
      compileWholeDayValidityWindow({ valid_from: '2026-13-01', valid_until: '2026-13-01' })
    ).toEqual({})
    expect(
      compileWholeDayValidityWindow({ valid_from: '2026-07-16', valid_until: '2026-07-15' })
    ).toEqual({})
  })

  it('accepts exactly the whole-day wire shape both envelopes advertise', () => {
    for (const good of ['2026-03-16', '0001-01-01', '9999-12-31'])
      expect(WHOLE_DAY_DATE_PATTERN.test(good)).toBe(true)
    for (const bad of ['2026-3-16', '2026-03-16T00:00:00Z', 'next Monday', '2026-03', ''])
      expect(WHOLE_DAY_DATE_PATTERN.test(bad)).toBe(false)
  })
})
