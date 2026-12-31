/** The stored revision is the only source for the plot, table, copy and data downloads. */
export interface ChartColumn {
  key: string
  label: string
  type: 'category' | 'time' | 'number'
  unit?: string
}
export interface ChartTable {
  columns: ChartColumn[]
  rows: Record<string, unknown>[]
}
export interface ChartSource {
  spec: Record<string, unknown>
  table: ChartTable
  shownTable?: ChartTable
  subtitle?: string
  unit?: string
  sourceNote?: string
  intent?: Record<string, unknown>
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function table(value: unknown): ChartTable | null {
  if (
    !record(value) ||
    !Array.isArray(value.columns) ||
    !Array.isArray(value.rows)
  )
    return null
  if (
    !value.columns.every(
      (c) =>
        record(c) &&
        typeof c.key === 'string' &&
        typeof c.label === 'string' &&
        ['category', 'time', 'number'].includes(String(c.type)),
    )
  )
    return null
  const keys = new Set(
    value.columns.map((c) => (c as Record<string, unknown>).key),
  )
  if (keys.size !== value.columns.length) return null
  if (
    !value.rows.every(
      (r) =>
        record(r) &&
        Object.keys(r).every((key) => keys.has(key)) &&
        Object.values(r).every(
          (v) =>
            v === null || ['string', 'number', 'boolean'].includes(typeof v),
        ),
    )
  )
    return null
  return value as unknown as ChartTable
}
export function readChartSource(
  source: Record<string, unknown>,
): ChartSource | null {
  if (source.schema === 'sara.chart.v2') {
    const data = table(source.table)
    const shown =
      source.shown_differs_from_source === true
        ? table(source.shown_table)
        : undefined
    if (
      !data ||
      !record(source.vega_lite_spec) ||
      !record(source.intent) ||
      shown === null
    )
      return null
    const intent = source.intent
    return {
      spec: source.vega_lite_spec,
      table: data,
      shownTable: shown,
      intent,
      subtitle:
        typeof intent.subtitle === 'string' ? intent.subtitle : undefined,
      unit: typeof intent.unit === 'string' ? intent.unit : undefined,
      sourceNote:
        typeof intent.source_note === 'string' ? intent.source_note : undefined,
    }
  }
  const spec = record(source.vega_lite_spec) ? source.vega_lite_spec : source
  if (
    !record(spec.data) ||
    !Array.isArray(spec.data.values) ||
    !spec.data.values.every(record)
  )
    return null
  const rows = spec.data.values
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))].map(
    (key) => ({
      key,
      label: key,
      type: rows.some((r) => typeof r[key] === 'number')
        ? ('number' as const)
        : ('category' as const),
    }),
  )
  return { spec, table: { columns, rows } }
}
export function chartDataText(
  table: ChartTable,
  format: 'csv' | 'tsv' | 'json',
): string {
  if (format === 'json') return JSON.stringify(table.rows, null, 2)
  const delimiter = format === 'csv' ? ',' : '\t'
  const cell = (value: unknown) => {
    const text = value === null || value === undefined ? '' : String(value)
    return /["\r\n,\t]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  return [
    table.columns.map((c) => c.label),
    ...table.rows.map((r) => table.columns.map((c) => r[c.key])),
  ]
    .map((row) => row.map(cell).join(delimiter))
    .join('\r\n')
}
