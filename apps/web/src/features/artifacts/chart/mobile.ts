import type { ChartSource } from './source'
import { formatChartNumber } from './design'

/** Short display labels are safe only for untransformed monthly categories in one year. */
export function chartMonthLabels(
  x: Record<string, unknown> | undefined,
  values: unknown[],
  locale: string,
): string[] | null {
  if (
    (x?.type !== 'nominal' && x?.type !== 'ordinal') ||
    x.timeUnit || x.aggregate || x.bin || x.axis === null || x.axis === false ||
    !values.length ||
    !values.every(value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/u.test(value)) ||
    new Set(values.map(value => (value as string).slice(0, 4))).size !== 1
  ) return null
  const formatter = new Intl.DateTimeFormat(locale.startsWith('de') ? 'de-AT' : locale, {
    month: 'short', timeZone: 'UTC',
  })
  return Array.from({ length: 12 }, (_, month) =>
    formatter.format(new Date(Date.UTC(2000, month, 1))).replace(/\.$/u, ''),
  )
}

/** Only a simple category bar chart changes orientation; all row values remain in the Vega view. */
export function mobileBarSpec(
  source: ChartSource,
  width: number,
  locale: string,
  options: {
    series: string[]
    grid: string
    text: string
    radius: number
    fontSize: number
    gap: number
  },
): Record<string, unknown> | null {
  if (width >= 480) return null
  const mark =
    typeof source.spec.mark === 'object' && source.spec.mark !== null
      ? (source.spec.mark as Record<string, unknown>).type
      : source.spec.mark
  if (mark !== 'bar') return null
  // Advanced v2 sources carry intent={}; only a compiled simple intent permits reinterpretation.
  if (source.intent && (typeof source.intent.x !== 'string' || !Array.isArray(source.intent.series))) return null
  const encoding = source.spec.encoding as Record<string, unknown>
  const x = encoding.x as Record<string, unknown> | undefined
  const y = encoding.y as Record<string, unknown> | undefined
  // A transformed advanced source cannot be re-interpreted from its untransformed rows.
  if (
    !source.intent &&
    (x?.aggregate ||
      y?.aggregate ||
      x?.bin ||
      y?.bin ||
      encoding.color ||
      encoding.xOffset ||
      encoding.yOffset ||
      x?.type !== 'nominal')
  )
    return null
  const category =
    typeof source.intent?.x === 'string'
      ? source.intent.x
      : typeof x?.field === 'string'
        ? x.field
        : undefined
  const columns = source.table.columns
  const series = Array.isArray(source.intent?.series)
    ? source.intent.series.filter((s): s is string => typeof s === 'string')
    : typeof y?.field === 'string'
      ? [y.field]
      : columns.filter((c) => c.type === 'number').map((c) => c.key)
  const table = source.shownTable ?? source.table
  if (
    !category ||
    columns.find((c) => c.key === category)?.type !== 'category' ||
    !series.length ||
    series.length > 2 ||
    !table.rows.length
  )
    return null
  if (
    !table.rows.every((row) =>
      series.every(
        (key) =>
          typeof row[key] === 'number' &&
          Number.isFinite(row[key]) &&
          (row[key] as number) >= 0,
      ),
    )
  )
    return null
  // A stacked bar's sum carries meaning; retain its existing stacked layout.
  if (source.intent?.stacked === true) return null
  const maximum =
    Math.max(
      ...table.rows.flatMap((row) => series.map((key) => row[key] as number)),
    ) || 1
  const format = (value: number) =>
    formatChartNumber(value, source.unit, locale, true)
  const monthLabels = chartMonthLabels(x, table.rows.map(row => row[category]), locale)
  const rowHeight = options.fontSize * 2 + options.gap
  return {
    vconcat: table.rows.map((row) => ({
      title: {
        text: monthLabels
          ? monthLabels[Number(String(row[category]).slice(5, 7)) - 1]
          : String(row[category] ?? '?'),
        anchor: 'start',
        fontSize: options.fontSize,
        offset: options.gap,
      },
      vconcat: series.map((key, index) => ({
        width,
        height: rowHeight,
        data: {
          values: [
            {
              value: row[key],
              series: columns.find((c) => c.key === key)?.label ?? key,
              label: format(row[key] as number),
              exact_label: formatChartNumber(row[key], source.unit, locale),
              category: row[category],
              maximum,
            },
          ],
        },
        layer: [
          {
            mark: {
              type: 'bar',
              color: options.grid,
              size: options.gap,
              cornerRadius: options.radius,
            },
            encoding: {
              x: {
                field: 'maximum',
                type: 'quantitative',
                scale: { domain: [0, maximum] },
                axis: null,
              },
              y: { value: rowHeight - options.gap },
            },
          },
          {
            mark: {
              type: 'bar',
              color: options.series[index % options.series.length],
              size: options.gap,
              cornerRadius: options.radius,
              tooltip: true,
            },
            encoding: {
              x: {
                field: 'value',
                type: 'quantitative',
                scale: { domain: [0, maximum] },
                axis: null,
              },
              y: { value: rowHeight - options.gap },
              tooltip: [
                {
                  field: 'category',
                  title:
                    columns.find((c) => c.key === category)?.label ?? category,
                },
                { field: 'series' },
                { field: 'exact_label', title: source.unit ?? key },
              ],
            },
          },
          {
            mark: {
              type: 'text',
              align: 'left',
              baseline: 'top',
              color: options.text,
              fontSize: options.fontSize,
            },
            encoding: {
              x: { value: 0 },
              y: { value: 0 },
              text: { field: 'series' },
            },
          },
          {
            mark: {
              type: 'text',
              align: 'right',
              baseline: 'top',
              color: options.text,
              fontSize: options.fontSize,
            },
            encoding: {
              x: { value: width },
              y: { value: 0 },
              text: { field: 'label' },
            },
          },
        ],
      })),
      spacing: options.gap,
    })),
    spacing: options.gap * 2,
    // Nested category groups have no explicit height; include their row/title bounds.
    bounds: 'full',
    padding: 0,
  }
}
