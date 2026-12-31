/** One options contract for settings, download overrides and the server renderer. */
import { z } from 'zod'
export const CHART_EXPORT_SETTINGS_KEY = 'artifacts.chart_export_defaults.v1'
const includeSchema = z.object({ title: z.boolean(), subtitle: z.boolean(), legend: z.boolean(), axes: z.boolean(), value_labels: z.boolean(), source_note: z.boolean() }).strict()
export const chartExportOptionsSchema = z.object({
  format: z.enum(['svg', 'png']), width: z.number().int().min(320).max(4096),
  aspect: z.enum(['16:9', '4:3', '1:1', '3:4', 'auto']), scale: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  theme: z.enum(['neutral', 'light', 'dark', 'presentation']), include: includeSchema,
}).strict()
export const chartExportPatchSchema = chartExportOptionsSchema.partial().extend({ include: includeSchema.partial().optional() }).strict()
export type ChartExportOptions = z.infer<typeof chartExportOptionsSchema>
export type ChartExportPatch = z.infer<typeof chartExportPatchSchema>
export const SYSTEM_CHART_EXPORT_DEFAULTS: ChartExportOptions = {
  format: 'png', width: 1600, aspect: '16:9', scale: 2, theme: 'neutral',
  include: { title: true, subtitle: true, legend: true, axes: true, value_labels: false, source_note: true },
}
export function mergeChartExportOptions(base: ChartExportOptions, ...levels: (ChartExportPatch | null | undefined)[]): ChartExportOptions {
  return levels.reduce<ChartExportOptions>((current, patch) => patch ? { ...current, ...patch, include: { ...current.include, ...patch.include } } : current, { ...base, include: { ...base.include } })
}
export function mergeChartExportPatch(base: ChartExportPatch | null, patch: ChartExportPatch): ChartExportPatch {
  return { ...base, ...patch, ...((base?.include || patch.include) ? { include: { ...base?.include, ...patch.include } } : {}) }
}
