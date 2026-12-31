/** Byte-identical shared design: apps/core/src/artifacts/chart/design.ts and apps/web/src/features/artifacts/chart/design.ts. */
import type { Config as VegaConfig } from 'vega-lite'
export type { Config as VegaConfig } from 'vega-lite'

export interface ChartTheme {
  name: string
  background: string
  text: string
  textMuted: string
  grid: string
  axis: string
  series: string[]
  fontFamily: string
  fontSizes: { title: number; subtitle: number; label: number; legend: number }
  barCornerRadius: number
  barBandPaddingInner: number
  tooltip: { background: string; text: string; border: string }
}
export interface ChartDesignOptions {
  locale?: string
  unit?: string
  width?: number
  seriesCount?: number
  legend?: boolean
  axes?: boolean
  valueLabels?: boolean
}

/** Fixed export themes; app/custom themes are supplied from live SARA CSS variables. */
export const CHART_THEMES: Record<'neutral' | 'presentation' | 'light' | 'dark', ChartTheme> = {
  neutral: {
    name: 'neutral', background: '#ffffff', text: '#172b33', textMuted: '#53636b',
    grid: '#e6ebed', axis: '#b8c5ca', series: ['#0d9488', '#2563eb', '#d97706', '#7c3aed', '#db2777', '#475569'],
    fontFamily: 'Arial, sans-serif', fontSizes: { title: 22, subtitle: 14, label: 12, legend: 12 },
    barCornerRadius: 5, barBandPaddingInner: 0.22,
    tooltip: { background: '#ffffff', text: '#172b33', border: '#b8c5ca' },
  },
  presentation: {
    name: 'presentation', background: '#ffffff', text: '#172b33', textMuted: '#53636b',
    grid: '#e6ebed', axis: '#b8c5ca', series: ['#0d9488', '#2563eb', '#d97706', '#7c3aed', '#db2777', '#475569'],
    fontFamily: 'Arial, sans-serif', fontSizes: { title: 32, subtitle: 22, label: 20, legend: 20 },
    barCornerRadius: 7, barBandPaddingInner: 0.22,
    tooltip: { background: '#ffffff', text: '#172b33', border: '#b8c5ca' },
  },
  light: {
    name: 'light', background: '#ffffff', text: 'hsl(214.3, 11.9%, 11.6%)', textMuted: 'hsl(36.7, 9.2%, 38.4%)',
    grid: 'hsl(36, 21.7%, 91%)', axis: 'hsl(36, 17.2%, 88.6%)', series: ['hsl(174, 85%, 39.2%)', '#2563eb', '#d97706', '#7c3aed', '#db2777', '#475569'],
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', fontSizes: { title: 20, subtitle: 14, label: 12, legend: 12 },
    barCornerRadius: 5, barBandPaddingInner: 0.22,
    tooltip: { background: '#ffffff', text: 'hsl(214.3, 11.9%, 11.6%)', border: 'hsl(36, 17.2%, 88.6%)' },
  },
  dark: {
    name: 'dark', background: 'hsl(30, 6.5%, 12.2%)', text: 'hsl(51.4, 16.3%, 91.6%)', textMuted: 'hsl(38.8, 7%, 52.4%)',
    grid: 'hsl(34.3, 8.4%, 16.3%)', axis: 'hsl(37.5, 8%, 19.6%)', series: ['hsl(172.6, 68.5%, 51.4%)', '#60a5fa', '#fbbf24', '#a78bfa', '#f472b6', '#94a3b8'],
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', fontSizes: { title: 20, subtitle: 14, label: 12, legend: 12 },
    barCornerRadius: 5, barBandPaddingInner: 0.22,
    tooltip: { background: 'hsl(30, 6.5%, 12.2%)', text: 'hsl(51.4, 16.3%, 91.6%)', border: 'hsl(37.5, 8%, 19.6%)' },
  },
}

/** Locale definition passed to Vega/vega-embed alongside the shared config. */
export function buildChartNumberLocale(locale = 'de-AT') {
  const parts = new Intl.NumberFormat(locale).formatToParts(1234567.89)
  return {
    decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
    thousands: parts.find((part) => part.type === 'group')?.value ?? ',',
    grouping: [3], currency: ['', ''], minus: '−', nan: '?', percent: '%',
  }
}

/** Values remain exact in storage; this formatter is presentation only. */
export function formatChartNumber(value: unknown, unit?: string, locale = 'de-AT', compact = false): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '?'
  if (value === 0) return ''
  const shortened = compact && Math.abs(value) >= 1000
  const number = new Intl.NumberFormat(locale, {
    maximumFractionDigits: shortened ? 1 : 20,
  }).format(shortened ? value / 1000 : value) + (shortened ? 'K' : '')
  const suffix = unit === 'EUR' ? '€' : unit
  return suffix ? `${number} ${suffix}` : number
}

export function buildChartVegaConfig(theme: ChartTheme, opts: ChartDesignOptions = {}): VegaConfig {
  const suffix = opts.unit === 'EUR' ? '€' : opts.unit ?? ''
  const numberExpr = (opts.width ?? 600) < 480
    ? `(abs(datum.value) >= 1000 ? format(datum.value / 1000, '.1~f') + 'K' : format(datum.value, ',.12~f'))`
    : `format(datum.value, ',.12~f')`
  return {
    background: theme.background, font: theme.fontFamily,
    range: { category: [...theme.series] },
    mark: { color: theme.series[0], tooltip: true },
    text: { color: theme.text, fontSize: theme.fontSizes.label },
    view: { stroke: null },
    bar: { cornerRadiusEnd: theme.barCornerRadius },
    scale: { bandPaddingInner: theme.barBandPaddingInner },
    axis: {
      labels: opts.axes !== false, ticks: opts.axes !== false, domain: opts.axes !== false,
      grid: opts.axes !== false, gridColor: theme.grid, gridOpacity: 0.7,
      domainColor: theme.axis, tickColor: theme.axis, labelColor: theme.textMuted,
      titleColor: theme.text, labelFontSize: theme.fontSizes.label,
      titleFontSize: theme.fontSizes.label, labelPadding: 8, titlePadding: 12,
    },
    axisQuantitative: {
      labelExpr: `datum.value === 0 ? '' : ${numberExpr}${suffix ? ` + ${JSON.stringify(` ${suffix}`)}` : ''}`,
    },
    legend: {
      disable: opts.legend === false || (opts.seriesCount ?? 1) <= 1,
      labelColor: theme.textMuted, titleColor: theme.text,
      labelFontSize: theme.fontSizes.legend, titleFontSize: theme.fontSizes.legend,
      orient: 'bottom', direction: 'horizontal', title: null,
    },
    title: { color: theme.text, subtitleColor: theme.textMuted, fontSize: theme.fontSizes.title,
      subtitleFontSize: theme.fontSizes.subtitle, anchor: 'start', offset: 16 },
  }
}
