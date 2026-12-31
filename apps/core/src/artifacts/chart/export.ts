/** On-request chart downloads reuse the canonical isolated Vega renderer and shared design. */
import { createVegaRendererAdapter } from '../render/vegaRenderer'
import { svgToPng } from '../render/svgToPng'
import { ArtifactError } from '../types'
import { buildChartVegaConfig, CHART_THEMES } from './design'
import type { ChartExportOptions } from './exportOptions'
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Pure presentation application; stored data, intent and specification remain untouched. */
export function styledChartSpec(source: Record<string, unknown>, options: { title?: string; locale?: string; export?: ChartExportOptions }): Record<string, unknown> {
  const raw = record(source.vega_lite_spec) ? source.vega_lite_spec : record(source.spec) ? source.spec : source
  const spec = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>
  const intent = record(source.intent) ? source.intent : {}
  const exportOptions = options.export
  const theme = CHART_THEMES[exportOptions?.theme ?? 'neutral']
  const include = exportOptions?.include
  const color = record(spec.encoding) && record(spec.encoding.color) ? spec.encoding.color : undefined
  const rows = record(source.table) && Array.isArray(source.table.rows) ? source.table.rows : record(spec.data) && Array.isArray(spec.data.values) ? spec.data.values : []
  const seriesCount = Array.isArray(intent.series) ? intent.series.length : typeof color?.field === 'string' ? new Set(rows.filter(record).map(row => row[color.field as string])).size : 1
  spec.config = { ...(record(spec.config) ? spec.config : {}), ...buildChartVegaConfig(theme, { locale: options.locale, unit: typeof intent.unit === 'string' ? intent.unit : undefined, width: exportOptions?.width, seriesCount, legend: include?.legend, axes: include?.axes, valueLabels: include?.value_labels }) }
  const customize = (node: Record<string, unknown>): void => {
    if (record(node.mark)) node.mark = { ...node.mark, ...(typeof node.mark.color === 'string' ? { color: theme.series[0] } : {}), ...(typeof node.mark.font === 'string' ? { font: theme.fontFamily } : {}), ...(typeof node.mark.fontSize === 'number' ? { fontSize: theme.fontSizes.label } : {}) }
    if (record(node.encoding)) {
      for (const channel of ['x', 'y']) if (record(node.encoding[channel]) && include?.axes === false) node.encoding[channel] = { ...node.encoding[channel], axis: null }
      for (const channel of ['color', 'shape', 'size', 'opacity']) if (record(node.encoding[channel]) && include?.legend === false) node.encoding[channel] = { ...node.encoding[channel], legend: null }
      if (include?.value_labels && node.mark && (record(node.mark) ? node.mark.type : node.mark) !== 'text' && !node.layer) {
        const y = record(node.encoding.y) ? node.encoding.y : undefined
        const x = record(node.encoding.x) ? node.encoding.x : undefined
        const theta = record(node.encoding.theta) ? node.encoding.theta : undefined
        const value = y?.type === 'quantitative' ? y : x?.type === 'quantitative' ? x : theta?.type === 'quantitative' ? theta : undefined
        if (value && typeof value.field === 'string') {
          const { mark, encoding, ...rest } = node
          const labelEncoding = { ...(encoding as Record<string, unknown>), text: { ...value, condition: { test: `datum[${JSON.stringify(value.field)}] === 0`, value: '' }, field: value.field, type: 'quantitative', format: ',.12~f' } }
          // Text is an overlay on the same complete data; no source filter or extra aggregation.
          Object.assign(node, rest, { layer: [{ mark, encoding }, { mark: { type: 'text', ...(theta ? { radius: Math.max(20, (exportOptions?.width ?? 600) / 4) } : { dy: -8 }), color: theme.text }, encoding: labelEncoding }] })
          delete node.mark; delete node.encoding
          return
        }
      }
    }
    for (const key of ['layer', 'concat', 'hconcat', 'vconcat']) if (Array.isArray(node[key])) for (const child of node[key]) if (record(child)) customize(child)
    if (record(node.spec)) customize(node.spec)
  }
  // Existing authored text layers stay authored; adding a label layer is requested only on download.
  customize(spec)
  if (exportOptions) {
    spec.width = exportOptions.width
    if (exportOptions.aspect !== 'auto') {
      const [wide, high] = exportOptions.aspect.split(':').map(Number)
      spec.height = Math.round(exportOptions.width * high! / wide!)
    }
    spec.autosize = { type: 'fit', contains: 'padding' }
    const subtitles = [
      ...(include?.subtitle && typeof intent.subtitle === 'string' ? [intent.subtitle] : []),
      ...(include?.source_note && typeof intent.source_note === 'string' ? [intent.source_note] : []),
    ]
    if (include?.title || subtitles.length) spec.title = { text: include?.title ? options.title ?? '' : '', ...(subtitles.length ? { subtitle: subtitles } : {}) }
    else delete spec.title
  }
  return spec
}

/** Resize the outer vector viewport without clipping any chart content. */
function sizeSvg(svg: string, width: number, aspect: ChartExportOptions['aspect']): string {
  const root = /<svg\b[^>]*>/.exec(svg)?.[0]
  if (!root) throw new ArtifactError('SOURCE_INVALID', 'The chart renderer returned no SVG root.')
  const originalWidth = Number(/\bwidth="([\d.]+)(?:px)?"/.exec(root)?.[1])
  const originalHeight = Number(/\bheight="([\d.]+)(?:px)?"/.exec(root)?.[1])
  if (!(originalWidth > 0 && originalHeight > 0)) throw new ArtifactError('SOURCE_INVALID', 'The chart SVG has no finite positive dimensions.')
  const ratio = aspect === 'auto' ? originalHeight / originalWidth : (() => { const [wide, high] = aspect.split(':').map(Number); return high! / wide! })()
  const height = Math.round(width * ratio)
  let sized = root.replace(/\bwidth="[^"]*"/, `width="${width}"`).replace(/\bheight="[^"]*"/, `height="${height}"`)
  if (!/\bviewBox=/.test(sized)) sized = sized.replace(/>$/, ` viewBox="0 0 ${originalWidth} ${originalHeight}">`)
  return svg.replace(root, sized)
}
export async function renderChartDownload(input: { source: Record<string, unknown>; title: string; tenantId: string; userId: string; revisionId: string; locale: string; options: ChartExportOptions }) {
  const spec = styledChartSpec(input.source, { title: input.title, locale: input.locale, export: input.options })
  const rendered = await createVegaRendererAdapter().render({ tenantId: input.tenantId, owner_user_id: input.userId, artifactType: 'chart', sourceJson: { vega_lite_spec: spec, chart_locale: input.locale }, format: 'svg', role: 'download', revisionRef: input.revisionId })
  const svg = sizeSvg(rendered.buffer.toString('utf8'), input.options.width, input.options.aspect)
  if (input.options.format === 'svg') return { bytes: Buffer.from(svg), mime: 'image/svg+xml' }
  // sharp/librsvg uses 72 DPI for SVG pixel dimensions; scale=2 must mean exactly 2x.
  const png = await svgToPng(svg, { density: 72 * input.options.scale })
  return { bytes: png.buffer, mime: 'image/png' }
}
