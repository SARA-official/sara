import { describe, it, expect } from 'vitest'
import { BOARD_ENTITY_FIELD_TYPES_V1, normalizeBoardFieldFormatConfig, assertBoardFieldFormatValue } from './entity-schema'
import { BoardNumericUnitSchema, boardNumericUnitFromConfig } from './entity-read'

describe('existing Board fields with display formats', () => {
  it.each([
    ['number', { format: 'currency', decimals: 2 }, { format: 'currency', decimals: 2, numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } }],
    ['number', { format: 'percent', decimals: 1 }, { format: 'percent', decimals: 1 }],
    ['text', { format: 'phone', test_unknown: 'preserved' }, { format: 'phone', test_unknown: 'preserved' }],
  ] as const)('round-trips %s without adding a field kind or a second currency', (kind, input, expected) => {
    const result = normalizeBoardFieldFormatConfig(kind, input)
    expect(result).toEqual(expected)
    expect(result).not.toHaveProperty('currency')
    expect(BOARD_ENTITY_FIELD_TYPES_V1).toHaveLength(18)
  })
  it.each(['bogus', 'EUR', null, 3])('refuses invalid format %s', (format) => {
    expect(() => normalizeBoardFieldFormatConfig('number', { format })).toThrow()
  })
  it('keeps unrelated keys accepted, with or without a display format', () => {
    expect(normalizeBoardFieldFormatConfig('number', { unknown: ['yes'] })).toEqual({ unknown: ['yes'] })
    expect(normalizeBoardFieldFormatConfig('number', { format: 'plain', unknown: ['yes'] })).toEqual({ format: 'plain', unknown: ['yes'] })
  })
  it('preserves the existing numeric unit, currency and scale on metadata updates', () => {
    const unit = { kind: 'minor_units', currency: 'CHF', scale: 2 }
    expect(normalizeBoardFieldFormatConfig('number', { format: 'currency', decimals: 3 }, { numeric_unit: unit })).toEqual({ format: 'currency', decimals: 3, numeric_unit: unit })
    expect(BoardNumericUnitSchema.parse(unit)).toEqual(unit)
    expect(boardNumericUnitFromConfig({ numeric_unit: unit })).toEqual(unit)
  })
  it('does not reinterpret cents or basis points as raw percentages', () => {
    for (const numeric_unit of [{ kind: 'basis_points' }, { kind: 'minor_units', currency: 'EUR', scale: 2 }]) {
      expect(() => normalizeBoardFieldFormatConfig('number', { format: 'percent', numeric_unit })).toThrow()
    }
  })
  it.each([-1, 21, 1.5, '2'])('refuses invalid decimals %s', (decimals) => {
    expect(() => normalizeBoardFieldFormatConfig('number', { format: 'plain', decimals })).toThrow()
  })
  it('keeps percent values as 0..100, with no scaling or change to other numbers', () => {
    for (const number of [0, 15, 100]) expect(() => assertBoardFieldFormatValue({ format: 'percent' }, { number })).not.toThrow()
    for (const number of [-1, 101]) expect(() => assertBoardFieldFormatValue({ format: 'percent' }, { number })).toThrow()
    expect(() => assertBoardFieldFormatValue({}, { number: 5000 })).not.toThrow()
    expect(() => assertBoardFieldFormatValue({ format: 'percent' }, { number: null })).not.toThrow()
  })
  it('checks format applicability instead of creating phone/currency field kinds', () => {
    expect(() => normalizeBoardFieldFormatConfig('number', { format: 'phone' })).toThrow()
    expect(() => normalizeBoardFieldFormatConfig('text', { format: 'currency' })).toThrow()
  })
})
