/**
 * The fit-plan measurement under the runtime Core and the worker really run in.
 *
 * Demo QA D3 (2026-10-10): POST `/api/settings/presentation-templates/:key/preview` answered
 * HTTP 500 for a template whose "Textanpassung" is "An den Platz anpassen". The Demo log carries
 *
 *     ERROR: page.evaluate: ReferenceError: __name is not defined
 *         at measureDeckFitPlan (…/apps/core/src/artifacts/render/presentationRenderer.ts:656:31)
 *
 * `tsx` transpiles with esbuild `keepNames`, which rewrites every NAMED inner function of the
 * `page.evaluate` callback (`all`, `overflows`, `heightFor`, `apply`) into `__name(fn, "name")`;
 * the helper lives in the module, not in the browser page. Vitest transforms WITHOUT `keepNames`,
 * so no in-process test can see this failure — `presentationFit.test.ts` rendered the same deck
 * happily while Demo answered 500. This suite therefore runs the fit plan in a CHILD PROCESS under
 * tsx (`__fixtures__/fitPlanTsxProbe.ts`), which is the only reproduction that does not need Demo.
 */
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const probe = join(here, '__fixtures__', 'fitPlanTsxProbe.ts')

function runUnderTsx(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', script],
      { cwd: join(here, '..', '..', '..'), timeout: 240_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const exitCode =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === 'number'
              ? ((error as { code: number }).code as number)
              : 1
        resolve({ code: exitCode, stdout, stderr })
      }
    )
  })
}

describe('fit-plan measurement under the tsx runtime (Demo QA D3)', () => {
  it('resolves a fit plan instead of dying on the esbuild keepNames helper', async () => {
    const { code, stdout, stderr } = await runUnderTsx(probe)
    // The exact failure the preview answered 500 with; `stderr` keeps it readable when it returns.
    expect(stderr).not.toContain('__name is not defined')
    expect(stderr.trim()).toBe('')
    expect(code).toBe(0)
    const outcome = JSON.parse(stdout) as {
      ok: boolean
      plan: Array<Record<string, { fontPt: number; lineSpacing: number; valign: string }> | null>
    }
    expect(outcome.ok).toBe(true)
    // One entry per slide, and the two text zones of both sample slides resolved inside the
    // editor's `FIT_DEFAULTS` range (title 24–40 pt, body 14–24 pt).
    expect(outcome.plan).toHaveLength(2)
    for (const slide of outcome.plan) {
      expect(slide?.title?.fontPt).toBeGreaterThanOrEqual(24)
      expect(slide?.title?.fontPt).toBeLessThanOrEqual(40)
      expect(slide?.body?.fontPt).toBeGreaterThanOrEqual(14)
      expect(slide?.body?.fontPt).toBeLessThanOrEqual(24)
      expect(slide?.title?.valign).toBe('top')
    }
  }, 300_000)
})
