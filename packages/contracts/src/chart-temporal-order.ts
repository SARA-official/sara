const MONTH_LABEL =
  /^(?:jan|jän|jänner|januar|january|feb|februar|february|mär|märz|mar|march|apr|april|mai|may|jun|juni|june|jul|juli|july|aug|august|sep|sept|september|okt|oktober|oct|october|nov|november|dez|dezember|dec|december)\.?$/iu

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function temporalFamily(value: unknown): 'month' | 'iso-month' | 'iso-date' | undefined {
  if (typeof value !== 'string') return undefined
  if (MONTH_LABEL.test(value)) return 'month'
  if (/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(value)) return 'iso-month'
  const date = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u.exec(value)
  if (!date) return undefined
  const year = Number(date[1])
  const month = Number(date[2])
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return Number(date[3]) <= days[month - 1] ? 'iso-date' : undefined
}

/** Preserve inline temporal category source order when Vega-Lite would default to alphabetic
 * sorting. Authored sorts and derived/composed domains stay under the author's control. */
export function normalizeChartTemporalOrder(
  spec: Record<string, unknown>
): Record<string, unknown> {
  if (
    ['transform', 'layer', 'concat', 'hconcat', 'vconcat', 'facet', 'repeat'].some((key) =>
      Object.prototype.hasOwnProperty.call(spec, key)
    )
  )
    return spec
  const data = record(spec.data)
  const encoding = record(spec.encoding)
  if (!Array.isArray(data?.values) || !encoding) return spec
  let normalizedEncoding = encoding
  for (const axis of ['x', 'y'] as const) {
    const channel = record(encoding[axis])
    const field = channel?.field
    if (
      !channel ||
      (channel.type !== 'nominal' && channel.type !== 'ordinal') ||
      typeof field !== 'string' ||
      !field ||
      ['.', '[', ']', '\\'].some((syntax) => field.includes(syntax)) ||
      ['sort', 'timeUnit', 'bin', 'aggregate', 'condition'].some((key) =>
        Object.prototype.hasOwnProperty.call(channel, key)
      )
    )
      continue
    const values = data.values.map((row) => record(row)?.[field])
    const family = temporalFamily(values[0])
    if (
      !family ||
      new Set(values).size < 2 ||
      !values.every((value) => temporalFamily(value) === family)
    )
      continue
    normalizedEncoding = { ...normalizedEncoding, [axis]: { ...channel, sort: null } }
  }
  return normalizedEncoding === encoding ? spec : { ...spec, encoding: normalizedEncoding }
}
