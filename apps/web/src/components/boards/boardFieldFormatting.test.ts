import { describe, it, expect } from 'vitest'
import {
  formatBoardFieldNumber,
  boardNumberFromDraft,
  boardPhoneHref,
} from '@/features/boards/boardFieldFormatting'
import { boardCellValueFromDraft } from '@/features/boards/boardCellEditing'

const eur = { format: 'currency', numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } }
describe('one field format for Board cells, cards and details', () => {
  it.each([
    [0, eur, '0,00 EUR'],
    [5000, eur, '5.000,00 EUR'],
    [5000.5, eur, '5.000,50 EUR'],
    [15, { format: 'percent' }, '15 %'],
    [15.5, { format: 'percent', decimals: 1 }, '15,5 %'],
    [
      500050,
      { ...eur, numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
      '5.000,50 EUR',
    ],
    [5000, {}, '5.000'],
    [
      9007199254740991,
      { ...eur, numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
      '90.071.992.547.409,91 EUR',
    ],
  ])('formats %s from its real stored unit', (value, config, text) => {
    expect(formatBoardFieldNumber('de-AT', value, config)).toBe(text)
  })
  it.each([
    ['5000', 5000],
    ['5.000', 5000],
    ['5.000,50', 5000.5],
    ['5000,5', 5000.5],
    ['5000.5', 5000.5],
    ['-5.000,50', -5000.5],
    ['0', 0],
    ['1.000.000', 1000000],
  ])('reads German entry %s as %s', (text, number) =>
    expect(boardNumberFromDraft(text, 'de-AT', eur)).toBe(number)
  )
  it('preserves existing cents while new currency stores raw major values', () => {
    expect(
      boardNumberFromDraft('5.000,50', 'de', {
        ...eur,
        numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 },
      })
    ).toBe(500050)
    expect(boardNumberFromDraft('5.000,50', 'de', eur)).toBe(5000.5)
    expect(boardNumberFromDraft('15 %', 'de', { format: 'percent' })).toBe(15)
    expect(boardNumberFromDraft('101', 'de', { format: 'percent' })).toBeNull()
    expect(boardNumberFromDraft('5,00,0', 'de', eur)).toBeNull()
  })
  it('passes the same raw value to the existing cell write', () => {
    expect(
      boardCellValueFromDraft('number', '5.000,50', { locale: 'de', fieldConfig: eur })
    ).toEqual({ ok: true, input: { number: 5000.5 }, display: 5000.5 })
    expect(
      boardCellValueFromDraft('number', '15', { locale: 'de', fieldConfig: { format: 'percent' } })
    ).toEqual({ ok: true, input: { number: 15 }, display: 15 })
  })
  it('creates a phone destination without changing visible text or sending anything', () => {
    expect(boardPhoneHref('+43 123 456')).toBe(['tel:', '+43123456'].join(''))
  })
})
