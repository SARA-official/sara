/**
 * Exhaustive unit coverage for the shared email-gate settings coercion helpers.
 *
 * These two functions are the only thing between a free-form JSON blob in `user_settings.value`
 * and every Lane A/B/C/D scoring weight, threshold and safety switch, so every branch is asserted
 * here directly rather than only through the lanes.
 */
import { describe, expect, it } from 'vitest'
import { coerceBoolean, coerceNumber } from './emailGateSettingsCoercion'

describe('coerceNumber', () => {
  describe('finite numbers', () => {
    it('keeps an in-range value untouched', () => {
      expect(coerceNumber(0.5, 0.1, 0, 1)).toBe(0.5)
      expect(coerceNumber(0, 5, 0, 10)).toBe(0)
      expect(coerceNumber(-3, 0, -10, 10)).toBe(-3)
    })

    it('keeps a value sitting exactly on either bound', () => {
      expect(coerceNumber(0, 5, 0, 10)).toBe(0)
      expect(coerceNumber(10, 5, 0, 10)).toBe(10)
    })

    it('clamps below the minimum up to the minimum', () => {
      expect(coerceNumber(-1, 50, 10, 200)).toBe(10)
      expect(coerceNumber(-1e9, 50, 10, 200)).toBe(10)
    })

    it('clamps above the maximum down to the maximum', () => {
      expect(coerceNumber(201, 50, 10, 200)).toBe(200)
      expect(coerceNumber(1e9, 50, 10, 200)).toBe(200)
    })

    it('clamps positive and negative infinity onto the matching bound', () => {
      expect(coerceNumber(Number.POSITIVE_INFINITY, 50, 10, 200)).toBe(200)
      expect(coerceNumber(Number.NEGATIVE_INFINITY, 50, 10, 200)).toBe(10)
    })
  })

  describe('numeric strings', () => {
    it('parses an integer string and clamps it', () => {
      expect(coerceNumber('42', 50, 10, 200)).toBe(42)
      expect(coerceNumber('9', 50, 10, 200)).toBe(10)
      expect(coerceNumber('999', 50, 10, 200)).toBe(200)
    })

    it('parses a decimal, signed, exponent and surrounding-whitespace string', () => {
      expect(coerceNumber('0.75', 0.1, 0, 1)).toBe(0.75)
      expect(coerceNumber('-5', 0, -10, 10)).toBe(-5)
      expect(coerceNumber('+7', 0, 0, 10)).toBe(7)
      expect(coerceNumber('1e2', 50, 10, 200)).toBe(100)
      expect(coerceNumber('  42  ', 50, 10, 200)).toBe(42)
    })

    it('falls back for a string that does not parse to a finite number', () => {
      expect(coerceNumber('abc', 50, 10, 200)).toBe(50)
      expect(coerceNumber('42px', 50, 10, 200)).toBe(50)
      expect(coerceNumber('Infinity', 50, 10, 200)).toBe(50)
      expect(coerceNumber('-Infinity', 50, 10, 200)).toBe(50)
      expect(coerceNumber('NaN', 50, 10, 200)).toBe(50)
    })

    it('falls back for the empty string instead of reading it as zero', () => {
      expect(coerceNumber('', 50, 10, 200)).toBe(50)
      expect(coerceNumber('   ', 50, 10, 200)).toBe(50)
      expect(Number('')).toBe(0)
    })
  })

  describe('non-numeric input', () => {
    const cases: Array<{ label: string; value: unknown }> = [
      { label: 'NaN', value: Number.NaN },
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'true', value: true },
      { label: 'false', value: false },
      { label: 'an empty object', value: {} },
      { label: 'a populated object', value: { preview_limit: 42 } },
      { label: 'an empty array', value: [] },
      { label: 'a single-element array', value: [42] },
      { label: 'a function', value: () => 42 },
      { label: 'a Date', value: new Date('2026-08-09T00:00:00.000Z') },
    ]

    it.each(cases)('falls back for $label', ({ value }) => {
      expect(coerceNumber(value, 50, 10, 200)).toBe(50)
    })

    it('never returns NaN for junk input', () => {
      for (const { value } of cases) {
        expect(Number.isNaN(coerceNumber(value, 50, 10, 200))).toBe(false)
      }
    })
  })

  describe('fallback handling', () => {
    it('clamps the fallback too when the fallback sits outside the range', () => {
      expect(coerceNumber('abc', 500, 10, 200)).toBe(200)
      expect(coerceNumber('abc', -7, 10, 200)).toBe(10)
      expect(coerceNumber(Number.NaN, 500, 10, 200)).toBe(200)
      expect(coerceNumber({}, -7, 10, 200)).toBe(10)
    })

    it('returns an in-range fallback unchanged', () => {
      expect(coerceNumber('abc', 0.35, 0, 2)).toBe(0.35)
    })
  })
})

describe('coerceBoolean', () => {
  it('passes a real boolean through regardless of the fallback', () => {
    expect(coerceBoolean(true, false)).toBe(true)
    expect(coerceBoolean(false, true)).toBe(false)
  })

  it('falls back for null and undefined', () => {
    expect(coerceBoolean(null, true)).toBe(true)
    expect(coerceBoolean(null, false)).toBe(false)
    expect(coerceBoolean(undefined, true)).toBe(true)
    expect(coerceBoolean(undefined, false)).toBe(false)
  })

  describe('strings', () => {
    it.each(['true', '1', 'yes', 'on'])('reads %s as true', (value) => {
      expect(coerceBoolean(value, false)).toBe(true)
    })

    it.each(['false', '0', 'no', 'off', ''])('reads %s as false', (value) => {
      expect(coerceBoolean(value, true)).toBe(false)
    })

    it('trims and lowercases before matching', () => {
      expect(coerceBoolean('  TRUE  ', false)).toBe(true)
      expect(coerceBoolean('False', true)).toBe(false)
      expect(coerceBoolean(' OFF ', true)).toBe(false)
      expect(coerceBoolean('Yes', false)).toBe(true)
      expect(coerceBoolean('   ', true)).toBe(false)
    })

    it.each(['maybe', 'truthy', '2', 'null', 'undefined', 'ON!'])(
      'falls back for the unrecognised string %s',
      (value) => {
        expect(coerceBoolean(value, true)).toBe(true)
        expect(coerceBoolean(value, false)).toBe(false)
      }
    )
  })

  describe('numbers', () => {
    it('reads zero as false and any other finite number as true', () => {
      expect(coerceBoolean(0, true)).toBe(false)
      expect(coerceBoolean(-0, true)).toBe(false)
      expect(coerceBoolean(1, false)).toBe(true)
      expect(coerceBoolean(-1, false)).toBe(true)
      expect(coerceBoolean(0.5, false)).toBe(true)
    })

    it('falls back for a non-finite number', () => {
      expect(coerceBoolean(Number.NaN, true)).toBe(true)
      expect(coerceBoolean(Number.NaN, false)).toBe(false)
      expect(coerceBoolean(Number.POSITIVE_INFINITY, false)).toBe(false)
      expect(coerceBoolean(Number.NEGATIVE_INFINITY, true)).toBe(true)
    })
  })

  describe('everything else', () => {
    const cases: Array<{ label: string; value: unknown }> = [
      { label: 'an empty object', value: {} },
      { label: 'a populated object', value: { enabled: true } },
      { label: 'an empty array', value: [] },
      { label: 'a single-element array', value: [true] },
      { label: 'a function', value: () => true },
      { label: 'a Date', value: new Date('2026-08-09T00:00:00.000Z') },
    ]

    it.each(cases)('falls back for $label', ({ value }) => {
      expect(coerceBoolean(value, true)).toBe(true)
      expect(coerceBoolean(value, false)).toBe(false)
    })
  })
})
