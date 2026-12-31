import { describe, expect, it } from 'vitest'

import { normalizeChartTemporalOrder } from './chart-temporal-order'

function chart(values: unknown[], channel: Record<string, unknown> = {}, axis = 'x') {
  return {
    mark: 'bar',
    data: { values: values.map((month) => ({ month })) },
    encoding: { [axis]: { field: 'month', type: 'nominal', ...channel } },
  }
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}

describe('inline chart temporal category order', () => {
  it.each([
    ['Jan', 'Feb', 'Mar'],
    ['Jän', 'Feb', 'Mär'],
    [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ],
    [
      'Jänner',
      'Februar',
      'März',
      'April',
      'Mai',
      'Juni',
      'Juli',
      'August',
      'September',
      'Oktober',
      'November',
      'Dezember',
    ],
    ['Januar', 'Jan.', 'Apr.', 'Sept.', 'Okt.', 'Dez.'],
    ['JAN', 'FEB', 'MAR'],
    ['2025-03', '2024-01', '2025-02'],
    ['2025-03-01', '2024-02-29', '2000-02-29'],
  ])('preserves the source order of temporal labels %j', (...values) => {
    const source = freeze(chart(values))
    const persisted = JSON.stringify(source)
    const result = normalizeChartTemporalOrder(source)
    expect(result).toEqual({ ...source, encoding: { x: { ...source.encoding.x, sort: null } } })
    expect(result.data).toBe(source.data)
    expect(JSON.stringify(source)).toBe(persisted)
    expect(source.encoding.x).not.toHaveProperty('sort')
  })

  it('also handles an ordinal y axis without touching other channels', () => {
    const source = chart(['Jän', 'Feb', 'Mär'], { type: 'ordinal' }, 'y')
    const result = normalizeChartTemporalOrder(source)
    expect(result.encoding).toEqual({ y: { field: 'month', type: 'ordinal', sort: null } })
  })

  it.each([
    null,
    'ascending',
    'descending',
    ['Mar', 'Feb', 'Jan'],
    { field: 'value', op: 'sum', order: 'descending' },
    undefined,
  ])('preserves an authored sort %j', (sort) => {
    const source = freeze(chart(['Jan', 'Feb', 'Mar'], { sort }))
    expect(normalizeChartTemporalOrder(source)).toBe(source)
  })

  it.each([
    ['North', 'East', 'West'],
    ['Jan', 'Total'],
    ['Jan', '2025-02'],
    ['2025-01', '2025-02-01'],
    ['2025-01', '2025-13'],
    ['2025-02-29', '2025-03-01'],
    ['1900-02-29', '1900-03-01'],
    ['2025-04-31', '2025-05-01'],
    ['01/02/2025', '02/03/2025'],
    ['Jan', null],
    ['Jan', undefined],
    ['Jan', 2],
    ['Jan', 'Jan'],
    [],
  ])('leaves ambiguous or non-temporal domains %j unchanged', (...values) => {
    const source = chart(values)
    expect(normalizeChartTemporalOrder(source)).toBe(source)
  })

  it.each([
    { timeUnit: 'month' },
    { bin: true },
    { aggregate: 'count' },
    { condition: { test: 'datum.value > 0', value: 'Jan' } },
    { type: 'temporal' },
    { field: 'date.month' },
    { field: 'date[0]' },
    { field: 'date\\.month' },
  ])('preserves derived or non-categorical channel semantics %j', (channel) => {
    const source = chart(['Jan', 'Feb', 'Mar'], channel)
    expect(normalizeChartTemporalOrder(source)).toBe(source)
  })

  it.each([
    { transform: [{ filter: 'datum.value > 0' }] },
    { layer: [] },
    { data: { name: 'months' } },
  ])('leaves non-inline or composed domains unchanged %j', (overrides) => {
    const source = { ...chart(['Jan', 'Feb', 'Mar']), ...overrides }
    expect(normalizeChartTemporalOrder(source)).toBe(source)
  })
})
