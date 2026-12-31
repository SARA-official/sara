/** Canonical chart source pipeline; the model supplies data and intent, never presentation policy. */
import { validateChartForStorage } from '../render/vegaRenderer'

export type ChartRow = Record<string, unknown>
export type ChartKind = 'auto' | 'bar' | 'line' | 'area' | 'pie' | 'scatter'
export interface ChartColumn { key: string; label: string; type: 'category' | 'time' | 'number'; unit?: string }
export interface ChartTable { columns: ChartColumn[]; rows: ChartRow[] }
export interface ChartDataInput {
  data: ChartRow[] | string; kind?: ChartKind; x?: string; series?: string[]; stacked?: boolean
  unit?: string; subtitle?: string; source_note?: string
}
export interface ChartSource {
  schema: 'sara.chart.v2'; table: ChartTable; intent: Omit<ChartDataInput, 'data'>
  vega_lite_spec: Record<string, unknown>; shown_differs_from_source: boolean
  shown_table?: ChartTable; design_preset: 'sara.chart.design.v1'; repairs: { kind: string; detail: string }[]
}
export class ChartPipelineError extends Error {
  readonly error_code = 'SCHEMA_VALIDATION_FAILED'
  constructor(readonly field: string, readonly received: string, readonly expected: string, readonly hint: string) {
    super(`${field}: received ${received}; expected ${expected}. ${hint}`)
  }
}
function fail(field: string, received: string, expected: string, hint = 'Correct this field and resend the complete chart data.'): never {
  throw new ChartPipelineError(field, received, expected, hint)
}
const object = (value: unknown): value is ChartRow => typeof value === 'object' && value !== null && !Array.isArray(value)
const empty = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
const isoTime = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) && Number.isFinite(Date.parse(value))

/** Remove only commas outside JSON strings immediately before a closing delimiter. */
function removeTrailingCommas(text: string): string {
  let output = '', quoted = false, escaped = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted) { output += char; if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue }
    if (char === '"') quoted = true
    if (char === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) continue
    output += char
  }
  return output
}
function stripFence(text: string): string { return text.replace(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/, '$1') }
function parseJson(text: string, field: string, repairs: ChartSource['repairs']): unknown {
  const unfenced = stripFence(text)
  if (unfenced !== text) repairs.push({ kind: 'code_fence', detail: `Removed the enclosing code fence from ${field}.` })
  let result: unknown
  try { result = JSON.parse(unfenced) } catch {
    const corrected = removeTrailingCommas(unfenced)
    if (corrected === unfenced) return fail(field, 'malformed JSON', 'one complete JSON value')
    try { result = JSON.parse(corrected) } catch { return fail(field, 'malformed JSON', 'one complete JSON value') }
    repairs.push({ kind: 'trailing_commas', detail: `Removed trailing JSON commas from ${field}.` })
  }
  if (typeof result === 'string') {
    repairs.push({ kind: 'json_string', detail: `Decoded the JSON string in ${field}.` })
    return parseJson(result, field, repairs)
  }
  return result
}

/** RFC 4180 quoting, including embedded separators and newlines; no row limit. */
function delimitedRows(text: string, separator: string): string[][] {
  const result: string[][] = []; let row: string[] = [], cell = '', quoted = false, closed = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i++ }
      else if (char === '"') { quoted = false; closed = true } else cell += char
    } else if (char === '"' && cell === '' && !closed) quoted = true
    else if (char === separator) { row.push(cell); cell = ''; closed = false }
    else if (char === '\n' || char === '\r') {
      row.push(cell); result.push(row); row = []; cell = ''; closed = false
      if (char === '\r' && text[i + 1] === '\n') i++
    } else {
      if (closed) fail('chart_data.data', 'text after a closing CSV quote', 'a separator or newline')
      cell += char
    }
  }
  if (quoted) fail('chart_data.data', 'an unclosed CSV quote', 'a complete quoted cell')
  if (cell !== '' || row.length > 0 || closed) { row.push(cell); result.push(row) }
  return result
}
function markdownCells(line: string): string[] {
  const text = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []; let cell = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') { cell += '|'; i++ }
    else if (text[i] === '|') { cells.push(cell.trim()); cell = '' } else cell += text[i]
  }
  cells.push(cell.trim()); return cells
}
function parseRows(data: unknown, repairs: ChartSource['repairs']): ChartRow[] {
  if (typeof data === 'string') {
    const text = stripFence(data).trim()
    if (text !== data.trim()) repairs.push({ kind: 'code_fence', detail: 'Removed the enclosing data code fence.' })
    if (/^[\[{"]/.test(text)) return parseRows(parseJson(text, 'chart_data.data', repairs), repairs)
    const lines = text.split(/\r?\n/)
    let cells: string[][]
    if (lines.length >= 2 && markdownCells(lines[1]!).every(cell => /^:?-{3,}:?$/.test(cell))) {
      cells = [markdownCells(lines[0]!), ...lines.slice(2).map(markdownCells)]
      repairs.push({ kind: 'markdown', detail: 'Parsed every Markdown table row.' })
    } else {
      const separator = text.includes('\t') ? '\t' : ','
      cells = delimitedRows(text, separator)
      repairs.push({ kind: separator === '\t' ? 'tsv' : 'csv', detail: 'Parsed every delimited table row.' })
    }
    const headers = cells.shift() ?? []
    if (headers.length === 0 || headers.some(key => key.trim() === '') || new Set(headers).size !== headers.length) fail('chart_data.data', 'empty or duplicate column names', 'unique nonempty column names')
    return cells.map((row, index) => {
      if (row.every(empty)) return {}
      if (row.length !== headers.length) fail(`chart_data.data[${index}]`, `${row.length} cells`, `${headers.length} cells matching the header`)
      return Object.fromEntries(headers.map((key, i) => [key, row[i]]))
    })
  }
  if (!Array.isArray(data) || data.some(row => !object(row))) fail('chart_data.data', Array.isArray(data) ? 'non-object rows' : typeof data, 'an array of row objects or a complete table string')
  return data.map(row => ({ ...row }))
}
function numeric(value: unknown, locale: string): unknown {
  if (typeof value !== 'string' || isoTime(value)) return value
  let text = value.trim().replace(/\s*(?:€|EUR|%|h)\s*$/, '')
  if (/[\s\u00a0\u202f]/.test(text)) {
    if (!/^[+-]?\d{1,3}(?:[\s\u00a0\u202f]\d{3})+(?:[.,]\d+)?$/.test(text)) return value
    text = text.replace(/[\s\u00a0\u202f]/g, '')
  }
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6)
  const decimal = parts.find(part => part.type === 'decimal')?.value ?? '.'
  const group = new Intl.Locale(locale).language === 'de' && decimal === ',' ? '.' : parts.find(part => part.type === 'group')?.value ?? ','
  const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^[+-]?(?:\\d+|\\d{1,3}(?:${escape(group)}\\d{3})+)(?:${escape(decimal)}\\d+)?$`)
  if (!pattern.test(text)) return value
  const unformatted = text.split(group).join('').replace(decimal, '.')
  const parsed = Number(unformatted)
  if (!Number.isFinite(parsed) || (Number.isInteger(parsed) && !Number.isSafeInteger(parsed))) fail('chart_data.data', 'a number outside exact numeric range', 'a finite safely representable number', 'Supply an exact representable value; no rounding was applied.')
  const canonicalDecimal = (numberText: string): string => {
    const [mantissa = '', exponentText = '0'] = numberText.toLowerCase().split('e')
    const negative = mantissa.startsWith('-'); const unsigned = mantissa.replace(/^[+-]/, '')
    const [whole = '', fraction = ''] = unsigned.split('.')
    const digits = whole + fraction; const point = whole.length + Number(exponentText)
    const expanded = point <= 0 ? '0.' + '0'.repeat(-point) + digits : point >= digits.length ? digits + '0'.repeat(point - digits.length) : digits.slice(0, point) + '.' + digits.slice(point)
    const [integer = '', tail = ''] = expanded.split('.')
    const normalized = (integer.replace(/^0+(?=\d)/, '') || '0') + (tail.replace(/0+$/, '') ? '.' + tail.replace(/0+$/, '') : '')
    return negative && normalized !== '0' ? '-' + normalized : normalized
  }
  if (canonicalDecimal(unformatted) !== canonicalDecimal(String(parsed))) fail('chart_data.data', 'numeric precision beyond the exact JSON number representation', 'a safely representable exact value', 'No rounding was applied; preserve this value as text or supply an exact representable number.')
  return parsed
}
function tableFromRows(rows: ChartRow[], unit?: string): ChartTable {
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))]
  if (rows.some(row => Object.values(row).some(value => value !== null && value !== undefined && !['string', 'number', 'boolean'].includes(typeof value)))) fail('chart_data.data', 'nested table cells', 'scalar string, number, boolean or null cells', 'Flatten the intended table explicitly; no nested data was discarded.')
  return { rows, columns: keys.map(key => {
    const values = rows.map(row => row[key]).filter(value => !empty(value) && value !== '?')
    const type = values.length > 0 && values.every(value => typeof value === 'number') ? 'number' : values.length > 0 && values.every(isoTime) ? 'time' : 'category'
    return { key, label: key, type, ...(type === 'number' && unit ? { unit } : {}) }
  }) }
}
function normalizeRows(rows: ChartRow[], locale: string, repairs: ChartSource['repairs'], categoryKey?: string): ChartRow[] {
  const nonempty = rows.filter(row => !Object.values(row).every(empty))
  if (nonempty.length !== rows.length) repairs.push({ kind: 'empty_rows', detail: `Removed ${rows.length - nonempty.length} fully empty rows.` })
  const keys = [...new Set(nonempty.flatMap(row => Object.keys(row)))]
  const emptyKeys = keys.filter(key => nonempty.every(row => empty(row[key])))
  if (emptyKeys.length) repairs.push({ kind: 'empty_columns', detail: `Removed ${emptyKeys.length} fully empty columns.` })
  let converted = 0
  const result = nonempty.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => !emptyKeys.includes(key)).map(([key, value]) => {
    if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) fail(`chart_data.data.${key}`, 'a non-finite or unsafe number', 'an exact finite number')
    const next = key === categoryKey ? value : numeric(value, locale); if (next !== value) converted++
    return [key, next]
  })))
  if (converted) repairs.push({ kind: 'locale_numbers', detail: `Parsed ${converted} numeric cells using locale ${locale}; no rounding was applied.` })
  return result
}
function compileSimple(table: ChartTable, intent: ChartSource['intent']): Record<string, unknown> {
  const { x, series = [], kind } = intent
  const xColumn = table.columns.find(column => column.key === x)!
  const time = xColumn.type === 'time'
  const resolved = kind === 'auto' || !kind ? (time ? 'line' : 'bar') : kind
  const rows = table.rows.flatMap(row => series.map(key => ({ __chart_x: row[x!], __chart_series: key, __chart_value: row[key] })))
  const xEncoding = { field: '__chart_x', type: xColumn.type === 'number' ? 'quantitative' : time ? 'temporal' : 'nominal', title: x, ...(xColumn.type === 'category' ? { sort: null } : {}) }
  const yEncoding = { field: '__chart_value', type: 'quantitative', title: intent.unit ?? (series.length === 1 ? series[0] : null), ...(resolved === 'bar' || resolved === 'area' ? { stack: intent.stacked ? 'zero' : null } : {}) }
  const color = series.length > 1 ? { color: { field: '__chart_series', type: 'nominal', title: null, sort: series } } : {}
  return {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json', data: { values: rows },
    mark: resolved === 'pie' ? 'arc' : resolved === 'scatter' ? 'point' : resolved,
    encoding: resolved === 'pie'
      ? { theta: yEncoding, color: { ...xEncoding, type: 'nominal' }, tooltip: [xEncoding, yEncoding] }
      : { x: xEncoding, y: yEncoding, ...color, ...(resolved === 'bar' && series.length > 1 && !intent.stacked ? { xOffset: { field: '__chart_series' } } : {}), tooltip: [xEncoding, { field: '__chart_series', type: 'nominal', title: 'Series' }, yEncoding] },
  }
}

/** Preserve every inline advanced-source row; evaluated plotted rows are obtained from the same view. */
function advancedRows(spec: ChartRow): ChartRow[] {
  const rows: ChartRow[] = []
  const visit = (value: unknown): void => {
    if (!object(value)) return
    if (object(value.data) && Array.isArray(value.data.values)) rows.push(...parseRows(value.data.values, []))
    if (object(value.datasets)) for (const dataset of Object.values(value.datasets)) rows.push(...parseRows(dataset, []))
    for (const key of ['layer', 'concat', 'hconcat', 'vconcat']) if (Array.isArray(value[key])) for (const child of value[key]) visit(child)
    if (object(value.spec)) visit(value.spec)
  }
  visit(spec); return rows
}
function changesShownRows(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(changesShownRows)
  if (!object(value)) return false
  return Object.entries(value).some(([key, child]) => key === 'transform' || key === 'aggregate' || key === 'bin' || key === 'timeUnit' || changesShownRows(child))
}
export async function buildChartSource(input: { chart_data?: ChartDataInput; vega_lite_spec?: unknown; locale?: string; tenantId: string; ownerUserId: string | null }): Promise<{ source: ChartSource; inputRows: number; storedRows: number }> {
  const repairs: ChartSource['repairs'] = []
  let table: ChartTable, spec: ChartRow, intent: ChartSource['intent'], inputRows: number
  if (input.chart_data && input.vega_lite_spec !== undefined) fail('chart_data', 'two chart sources', 'exactly one of chart_data or vega_lite_spec')
  if (input.chart_data) {
    const raw = parseRows(input.chart_data.data, repairs); inputRows = raw.length
    table = tableFromRows(normalizeRows(raw, input.locale ?? 'de-AT', repairs, input.chart_data.x), input.chart_data.unit)
    if (!table.rows.length || !table.columns.length) fail('chart_data.data', 'an empty table', 'at least one nonempty row and column')
    const x = input.chart_data.x ?? table.columns.find(column => column.type !== 'number')?.key
    if (!x || !table.columns.some(column => column.key === x)) fail('chart_data.x', x ?? 'missing category/time column', 'an existing column name')
    const series = input.chart_data.series ?? table.columns.filter(column => column.type === 'number').map(column => column.key)
    if (!series.length || new Set(series).size !== series.length || series.some(key => table.columns.find(column => column.key === key)?.type !== 'number')) fail('chart_data.series', 'missing, duplicate or nonnumeric series', 'existing numeric column names')
    const explicitUnits = new Set<string>()
    for (const key of series) {
      const units = new Set(raw.flatMap(row => {
        const value = row[key]
        const suffix = typeof value === 'string' ? value.trim().match(/(?:€|EUR|%|h)$/)?.[0] : undefined
        return suffix ? [suffix === '€' ? 'EUR' : suffix] : []
      }))
      if (units.size > 1) fail(`chart_data.data.${key}`, 'mixed explicit numeric units', 'one consistent unit per numeric series')
      const unit = [...units][0]
      if (unit && input.chart_data.unit && unit !== input.chart_data.unit && !(unit === 'EUR' && input.chart_data.unit === '€')) fail('chart_data.unit', 'a unit conflicting with the source cells', 'the explicit source-cell unit')
      if (unit) { explicitUnits.add(unit); table.columns.find(column => column.key === key)!.unit = unit }
    }
    const unit = input.chart_data.unit ?? (explicitUnits.size === 1 ? [...explicitUnits][0] : undefined)
    if (!input.chart_data.unit && unit) repairs.push({ kind: 'explicit_cell_unit', detail: 'Retained the explicit numeric source-cell unit in chart metadata.' })
    intent = { ...input.chart_data, kind: input.chart_data.kind ?? 'auto', x, series, ...(unit ? { unit } : {}) }; delete (intent as ChartRow).data
    spec = compileSimple(table, intent)
  } else {
    const raw = typeof input.vega_lite_spec === 'string' ? parseJson(input.vega_lite_spec, 'vega_lite_spec', repairs) : input.vega_lite_spec
    if (!object(raw)) fail('vega_lite_spec', typeof raw, 'one complete Vega-Lite specification object')
    spec = raw; const rows = advancedRows(spec); inputRows = rows.length
    table = tableFromRows(rows); intent = {}
  }
  const differs = !input.chart_data && changesShownRows(spec)
  let shown: ChartRow[]
  try { shown = await validateChartForStorage(spec, { tenantId: input.tenantId, ownerUserId: input.ownerUserId }) }
  catch (error) {
    if (error instanceof ChartPipelineError) throw error
    const message = error instanceof Error ? error.message : 'Chart validation did not complete.'
    fail(input.chart_data ? 'chart_data' : 'vega_lite_spec', 'a specification that could not compile or render', 'a complete renderable inline-data chart', message)
  }
  const source: ChartSource = { schema: 'sara.chart.v2', table, intent, vega_lite_spec: spec, shown_differs_from_source: differs, ...(differs ? { shown_table: tableFromRows(shown) } : {}), design_preset: 'sara.chart.design.v1', repairs }
  return { source, inputRows, storedRows: table.rows.length }
}
