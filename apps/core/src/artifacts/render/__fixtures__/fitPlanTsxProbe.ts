/**
 * Fit-plan probe for the `tsx` runtime — the loader Demo Core and the worker really run under
 * (`apps/core/package.json`: `dev`, `worker`), whose esbuild transform keeps function names.
 *
 * `keepNames` rewrites every NAMED inner function of a `page.evaluate` callback into
 * `__name(fn, "name")`. `__name` exists in the transpiled module, not in the browser page, so the
 * evaluation dies with `ReferenceError: __name is not defined` — which is how the template preview
 * of a `fit` template answered HTTP 500 on Demo (QA D3, 2026-10-10). Vitest transforms without
 * `keepNames`, so NO in-process test can see this failure; only a child process under `tsx` can.
 *
 * Prints `{"ok":true,"plan":[…]}` on success; on failure prints the stack and exits 1.
 */
import { resolvePresentationFitPlan } from '../presentationRenderer'
import { parsePresentationSpec } from '../presentationSpec'
import {
  builtinPresentationTemplate,
  parsePresentationTemplateRecord,
  presentationThemeFromTemplate,
} from '../../templates/presentationTemplate'

/** `FIT_DEFAULTS` of the web editor: what "An den Platz anpassen" puts on the record. */
const record = parsePresentationTemplateRecord({
  ...builtinPresentationTemplate('business').record,
  fit: {
    mode: 'fit',
    vertical_align: 'top',
    roles: {
      title: { min_font_pt: 24, max_font_pt: 40, min_line_spacing: 1, max_line_spacing: 1.6 },
      body: { min_font_pt: 14, max_font_pt: 24, min_line_spacing: 1, max_line_spacing: 1.6 },
      table_cell: { min_font_pt: 10, max_font_pt: 18, min_line_spacing: 1, max_line_spacing: 1.6 },
      metric_value: {
        min_font_pt: 24,
        max_font_pt: 44,
        min_line_spacing: 1,
        max_line_spacing: 1.6,
      },
      metric_label: {
        min_font_pt: 10,
        max_font_pt: 16,
        min_line_spacing: 1,
        max_line_spacing: 1.6,
      },
    },
  },
})

const spec = parsePresentationSpec({
  schema: 'presentation.v1',
  title: 'Fit-Plan-Sonde',
  slides: [
    { layout: 'title', title: 'Titel der Präsentation', body: 'Anlass · Datum' },
    {
      layout: 'bullets',
      title: 'Die Kernaussage steht im Titel',
      body: 'Ein einleitender Satz ordnet die Punkte ein.',
      bullets: ['Erster Punkt', 'Zweiter Punkt', 'Dritter Punkt'],
    },
  ],
})

async function main(): Promise<void> {
  const theme = presentationThemeFromTemplate(record, { key: 'sonde', version: 1 }, null)
  const plan = await resolvePresentationFitPlan(spec, theme)
  process.stdout.write(`${JSON.stringify({ ok: true, plan })}\n`)
}

main().catch((error: unknown) => {
  const failure = error instanceof Error ? error : new Error(String(error))
  process.stderr.write(`${failure.stack ?? failure.message}\n`)
  process.exitCode = 1
})
