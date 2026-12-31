/**
 * Chart policy port (PPW-104).
 *
 * These are the security invariants of the reference profile `chartPolicy` asserted on this
 * build: the Denied list must reject at any depth, the data payload must stay scalar and bounded,
 * the schema pin must be exact, and — the negative half that a naive walker gets wrong — a data
 * *column* named like a denied key is data, not an instruction, and stays accepted.
 */

import { describe, expect, it } from 'vitest'

import {
  CHART_DATA_ROW_LIMIT,
  CHART_SCHEMA_PIN,
  chartPolicy,
  ChartPolicyError,
} from '../chart-policy'

const VALID_SPEC = {
  data: {
    values: [
      { month: 'Jan', orders: 12 },
      { month: 'Feb', orders: 16 },
    ],
  },
  mark: 'bar',
  encoding: {
    x: { field: 'month', type: 'ordinal' },
    y: { field: 'orders', type: 'quantitative' },
  },
}

function policyError(input: unknown): ChartPolicyError | null {
  try {
    chartPolicy(input)
    return null
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return error instanceof ChartPolicyError ? error : null
  }
}

describe('chartPolicy', () => {
  it('reports root paths when the policy helpers validate the input', () => {
    expect(policyError(null)?.path).toBe('$')
    expect(policyError({ ...VALID_SPEC, autosize: 'fit' })?.path).toBe('$.autosize')
  })

  it('accepts the reference chart fixture shape', () => {
    expect(policyError(VALID_SPEC)).toBeNull()
  })

  it('accepts the installed and compatibility schema pins only', () => {
    expect(policyError({ ...VALID_SPEC, $schema: CHART_SCHEMA_PIN })).toBeNull()
    expect(
      policyError({ ...VALID_SPEC, $schema: 'https://vega.github.io/schema/vega-lite/v5.json' })
    ).toBeNull()
    // Both hosts emit valid pins; the variant host was observed on Demo 2026-09-29.
    expect(
      policyError({ ...VALID_SPEC, $schema: 'https://vega-lite.github.io/schema/vega-lite/v5.json' })
    ).toBeNull()
    expect(
      policyError({ ...VALID_SPEC, $schema: 'https://vega-lite.github.io/schema/vega-lite/v6.json' })
    ).toBeNull()
  })

  it.each([
    ['http canonical host', 'http://vega.github.io/schema/vega-lite/v6.json'],
    ['http variant host', 'http://vega-lite.github.io/schema/vega-lite/v5.json'],
    ['other host', 'https://example.com/schema/vega-lite/v5.json'],
    ['unsupported v4', 'https://vega.github.io/schema/vega-lite/v4.json'],
    ['unsupported v7', 'https://vega-lite.github.io/schema/vega-lite/v7.json'],
    ['trailing newline', 'https://vega.github.io/schema/vega-lite/v6.json\n'],
  ])('rejects unsupported schema pin (%s)', (_case, schema) => {
    expect(policyError({ ...VALID_SPEC, $schema: schema })?.code).toBe('SOURCE_INVALID')
  })

  it('requires mark and encoding', () => {
    const withoutMark = { data: VALID_SPEC.data, encoding: VALID_SPEC.encoding }
    const withoutEncoding = { data: VALID_SPEC.data, mark: 'bar' }
    expect(policyError(withoutMark)?.message).toBe('Chart requires mark and encoding')
    expect(policyError(withoutEncoding)?.message).toBe('Chart requires mark and encoding')
  })

  it('rejects fields outside the closed top-level set', () => {
    const error = policyError({ ...VALID_SPEC, autosize: 'fit' })
    expect(error?.code).toBe('SOURCE_INVALID')
    expect(error?.message).toBe('Unknown field: autosize')
  })

  it('accepts a mark object and rejects marks outside the enabled set', () => {
    expect(policyError({ ...VALID_SPEC, mark: { type: 'bar' } })).toBeNull()
    expect(policyError({ ...VALID_SPEC, mark: 'text' })?.message).toBe('Unsupported mark')
  })

  /* The Denied list is the viewer's security contract; each entry must fail at the top level of
     `encoding` exactly as it would deeper in, because the walk is recursive. */
  it.each([
    'url',
    'href',
    'image',
    'expr',
    'calculate',
    'signal',
    'bindFunctions',
    'patch',
    'on',
  ])('rejects the denied executable/resource field %s', (key) => {
    const error = policyError({ ...VALID_SPEC, encoding: { x: { [key]: 'https://evil.example' } } })
    expect(error?.code).toBe('SOURCE_INVALID')
    expect(error?.message).toBe(`Unsupported executable/resource field: ${key}`)
  })

  it('rejects denied fields nested arbitrarily deep', () => {
    const nested = {
      ...VALID_SPEC,
      encoding: { x: { scale: { domain: [{ signal: 'danger' }] } } },
    }
    expect(policyError(nested)?.message).toBe('Unsupported executable/resource field: signal')
  })

  it('rejects bindings that target arbitrary DOM elements', () => {
    const error = policyError({
      ...VALID_SPEC,
      params: [{ name: 'brush', select: 'interval', bind: { element: '#host' } }],
    })
    expect(error?.code).toBe('SOURCE_INVALID')
  })

  it('allows only scale bindings on params', () => {
    expect(policyError({ ...VALID_SPEC, params: [{ name: 'x', select: 'interval', bind: 'scales' }] })).toBeNull()
    const error = policyError({ ...VALID_SPEC, params: [{ name: 'threshold', bind: 'legend' }] })
    expect(error?.message).toBe('Only scale binding is enabled in the reference profile')
  })

  it('rejects non-scalar values inside data rows', () => {
    const error = policyError({
      ...VALID_SPEC,
      data: { values: [{ month: 'Jan', nested: { orders: 1 } }] },
    })
    expect(error?.code).toBe('SOURCE_INVALID')
    expect(error?.message).toBe('Rows contain scalar values only')
  })

  it('accepts null cells but nothing other than scalars', () => {
    expect(policyError({ ...VALID_SPEC, data: { values: [{ month: 'Jan', orders: null }] } })).toBeNull()
  })

  /* The inversion the naive walker gets wrong: inside `data.values` a column literally named
     `url` is a cell name, and its string content is a cell value — the walk never looks there. */
  it('treats data column names and strings as data, not instructions', () => {
    expect(
      policyError({
        ...VALID_SPEC,
        data: { values: [{ url: 'not a fetch target', signal: 'not an expression' }] },
      })
    ).toBeNull()
  })

  it('bounds the data payload without truncating it', () => {
    const rows = Array.from({ length: CHART_DATA_ROW_LIMIT + 1 }, (_, index) => ({
      i: index,
      v: index,
    }))
    const error = policyError({ ...VALID_SPEC, data: { values: rows } })
    expect(error?.code).toBe('PAYLOAD_LIMIT')
  })

  it('rejects data fields beyond inline values', () => {
    expect(policyError({ ...VALID_SPEC, data: { url: 'https://evil.example/data.csv' } })?.code).toBe(
      'SOURCE_INVALID'
    )
  })

  it('rejects a non-object input and a class instance', () => {
    expect(policyError(null)?.message).toBe('Expected object')
    class Fabricated {
      mark = 'bar'
      encoding = {}
      data = { values: [] }
    }
    expect(policyError(new Fabricated())?.message).toBe('Expected plain JSON object')
  })
})
