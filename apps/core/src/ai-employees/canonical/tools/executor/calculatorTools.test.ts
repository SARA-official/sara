import { describe, expect, it } from 'vitest'
import { calculateCanonicalAgentValue, executeCanonicalAgentCalculatorTool } from './calculatorTools'
import type { CanonicalAgentExecutorContext } from './shared'

const arithmetic = (expression: string, decimal_places = 2) => calculateCanonicalAgentValue({ operation: 'arithmetic', expression, decimal_places })

describe('canonical exact calculator', () => {
  it('calculates the requested percentage and monthly amount to the cent', () => {
    expect(calculateCanonicalAgentValue({ operation: 'arithmetic', expression: '48372.19 * 17.5%', currency: 'EUR' }))
      .toMatchObject({ exact_decimal: '8465.13325', rounded: '8465.13', formatted: '8.465,13\u00a0€' })
    expect(arithmetic('round(48372.19 * 17.5%, 2) / 7')).toMatchObject({ rounded: '1209.30', exact_fraction: '846513/700' })
  })
  it('never introduces binary rounding into decimals, precedence, or ties', () => {
    expect(arithmetic('0.1 + 0.2')).toMatchObject({ exact_decimal: '0.3', rounded: '0.30' })
    expect(arithmetic('(2 + 3) * 4 - 1 / 2')).toMatchObject({ exact_decimal: '19.5' })
    expect(arithmetic('-1.005')).toMatchObject({ rounded: '-1.01' })
    expect(arithmetic('round(-1.005, 2)')).toMatchObject({ exact_decimal: '-1.01' })
  })
  it('keeps recurring divisions exact and formats very large amounts without number conversion', () => {
    expect(arithmetic('1 / 3', 4)).toMatchObject({ exact_fraction: '1/3', rounded: '0.3333' })
    expect(calculateCanonicalAgentValue({ operation: 'arithmetic', expression: '9007199254740993.005', currency: 'EUR' }))
      .toMatchObject({ rounded: '9007199254740993.01', formatted: '9.007.199.254.740.993,01\u00a0€' })
  })
  it('returns explicit elapsed-time differences across leap days and timezone offsets', () => {
    expect(calculateCanonicalAgentValue({ operation: 'date_difference', start: '2024-02-28', end: '2024-03-01' }))
      .toMatchObject({ exact_decimal: '2', rounded: '2.00', unit: 'days' })
    expect(calculateCanonicalAgentValue({ operation: 'date_difference', start: '2026-10-25T02:30:00+02:00', end: '2026-10-25T02:30:00+01:00', unit: 'hours' }))
      .toMatchObject({ exact_decimal: '1', rounded: '1.00' })
    expect(calculateCanonicalAgentValue({ operation: 'date_difference', start: '2026-10-24', end: '2026-10-23' }))
      .toMatchObject({ exact_decimal: '-1' })
  })
  it.each(['2026-02-30', '2026-10-25T02:30:00', '2026-10-24T24:00:00Z'])('rejects invalid or timezone-ambiguous dates: %s', start => {
    expect(() => calculateCanonicalAgentValue({ operation: 'date_difference', start, end: '2026-10-26' })).toThrow()
  })
  it.each(['1 / 0', 'process.exit()', '1; 2', '1e30', '1,23 + 2', 'Math.random()', 'round(1, 21)'])('rejects undefined or non-arithmetic input: %s', expression => {
    expect(() => arithmetic(expression)).toThrow()
  })
  it('uses the existing typed tool error and has no effects for another tool name', async () => {
    const context = { input: { toolName: 'calculate' }, parsed: { data: { operation: 'arithmetic', expression: '1 / 0' } } } as CanonicalAgentExecutorContext
    expect(JSON.parse((await executeCanonicalAgentCalculatorTool(context))!))
      .toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', message: 'Division by zero is not defined.', runtime_retryable: false })
    expect(await executeCanonicalAgentCalculatorTool({ ...context, input: { ...context.input, toolName: 'web_browse' } })).toBeNull()
  })
})
