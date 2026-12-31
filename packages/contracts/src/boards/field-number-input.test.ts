import { describe, expect, it } from 'vitest'
import { boardNumberFromDraft, boardNumberFromHumanValue } from './field-number-input'
const eur = { format: 'currency', numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } }
describe('the same numeric input for SARA and Board editors', () => {
  it.each([
    ['7.500 Euro', 'de-AT', eur, 7500],
    ['7500 EUR', 'de-AT', eur, 7500],
    ['7.500 Euro', 'de-AT', { ...eur, currency: 'USD' }, 7500],
    ['5.000,50 €', 'de-AT', eur, 5000.5],
    ['7,500.50 EUR', 'en-US', eur, 7500.5],
    ['15 Prozent', 'de-AT', { format: 'percent' }, 15],
    ['20 %', 'de-AT', { format: 'percent' }, 20],
    ['15 percent', 'en', { format: 'percent' }, 15],
    ['0,15 Prozent', 'de', { format: 'percent' }, 0.15],
    ['101 Prozent', 'de', { format: 'percent' }, null],
    ['-1 Prozent', 'de', { format: 'percent' }, null],
    ['15 Euro', 'de', { format: 'percent' }, null],
    ['7500 USD', 'de', eur, null],
    ['7500 Euro', 'de', { ...eur, numeric_unit: { kind: 'minor_units', currency: 'USD', scale: 0 } }, null],
    ['5.000,50 EUR', 'de', { ...eur, numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } }, 500050],
    ['5,00,0 Euro', 'de', eur, null],
  ])('parses %s only in its declared locale and field unit', (text, locale, config, expected) => {
    expect(boardNumberFromHumanValue(text, locale, config)).toBe(expected)
  })
  it('retains the existing UI parser and safe integer precision', () => {
    expect(boardNumberFromDraft('5.000', 'de-AT', eur)).toBe(5000)
    expect(boardNumberFromDraft('5.000,50', 'de-AT', eur)).toBe(5000.5)
    expect(boardNumberFromHumanValue('90.071.992.547.409,91 EUR', 'de', {
      ...eur, numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 },
    })).toBe(9007199254740991)
  })
})
