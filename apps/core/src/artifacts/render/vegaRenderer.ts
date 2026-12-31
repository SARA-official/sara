import { buildChartNumberLocale, buildChartVegaConfig, CHART_THEMES } from '../chart/design'
/**
 * PPW-202 chart renderer (slice S5): Vega-Lite spec -> validation in the already-launched
 * bounded Chromium page -> vega-embed (renderer:'svg', actions:false) -> SVG snapshot ->
 * svgToPng for the PNG slot.
 *
 * Registration: exports `vegaSvgRenderer`; no registry.ts import (Main's cut-over decision
 * 2026-09-28 — S4/Main wire `registerRenderer` from artifacts/render/index.ts).
 *
 * Bounds (contract 2 §S5, ppw-201-202-diagram-contract.md:46-48):
 * - PAYLOAD_LIMIT when the serialized spec exceeds 256 KB — checked before validation,
 *   before any browser work.
 * - No network, enforced twice: the specification itself may not reference external data
 *   (every `url` value outside `data:` is rejected — inline `values`/`datasets` only) AND
 *   the browser context aborts every request AND the produced SVG is screened for external
 *   href/url() references before export. Launch/kill boundary identical to the mermaid
 *   adapter (executePlan.ts:799-802 precedent).
 * - Validation failures surface as SOURCE_INVALID with bounded, sanitized issues —
 *   ppw-103 §5 cleaned findings only.
 *
 * Vega-Lite validation runs in that same page using the bundled `vegaLite.compile` API.
 * This avoids importing vega-lite into Core's CommonJS worker while keeping SOURCE_INVALID
 * findings bounded at the adapter boundary.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { chromium } from 'playwright'
import { normalizeChartTemporalOrder } from '@sara/contracts/src/chart-temporal-order'

import type { RenderInput, RenderedBytes, RendererAdapter } from '../ports'
import { ArtifactError } from '../types'
import {
  MAX_RENDER_SOURCE_BYTES,
  assertNoExternalSvgResources,
  boundedSanitizedExcerpt,
  svgToPng,
} from './svgToPng'

export const VEGA_RENDERER_KEY = 'vega-svg'

const VEGA_RENDER_TIMEOUT_MS = 20_000

/** At most 8 validation issues and 5 external URL findings escape into evidence. */
const MAX_VALIDATION_ISSUES = 8
const MAX_VALIDATION_ISSUE_CHARS = 300
const MAX_EMBED_MESSAGE_CHARS = 300
const MAX_EXTERNAL_URLS = 5
const MAX_EXTERNAL_URL_CHARS = 120
/** Hard stop for the spec walk against pathologically nested sources. */
const MAX_BOUNDED_WALK_NODES = 2000

/**
 * Published browser bundles (unpkg/jsdelivr files) joined next to each package's resolved
 * entry. The package export entry is used because `vega-embed@6` exposes no bundle subpath.
 * Each literal package name is a reviewed loader target (boundary.mjs origin allowlist).
 */
const VEGA_BROWSER_BUNDLES = [
  {
    pkg: 'vega',
    file: 'vega.min.js',
    resolveEntry: () => createRequire(__filename).resolve('vega'),
  },
  {
    pkg: 'vega-lite',
    file: 'vega-lite.min.js',
    resolveEntry: () => createRequire(__filename).resolve('vega-lite'),
  },
  {
    pkg: 'vega-embed',
    file: 'vega-embed.min.js',
    resolveEntry: () => createRequire(__filename).resolve('vega-embed'),
  },
] as const

export interface VegaValidationIssue {
  path: string
  message: string
}

export type VegaFailurePhase = 'validation' | 'embed' | 'load'

/** Failure raised by the browser seam; validation/embed map to SOURCE_INVALID, load stays infra. */
export class VegaRenderFailure extends Error {
  readonly phase: VegaFailurePhase

  constructor(phase: VegaFailurePhase, message: string) {
    super(message)
    this.name = 'VegaRenderFailure'
    this.phase = phase
  }
}

export type VegaLiteSpecValidator = (spec: Record<string, unknown>) => VegaValidationIssue[]

export type VegaSvgRunner = (
  spec: Record<string, unknown>,
  options: { renderId: string; locale?: string }
) => Promise<string>

export interface VegaRendererDeps {
  /** Test seam: replaces browser-side validation with deterministic findings. */
  validateSpec?: VegaLiteSpecValidator
  /** Test seam: replaces the bounded Chromium run. Defaults to `runVegaSvgInChromium`. */
  runVegaSvg?: VegaSvgRunner
}

type VegaPageOutcome =
  | { ok: true; svg: string; plottedRows?: Record<string, unknown>[] }
  | { ok: false; phase: VegaFailurePhase; message: string }

/** Serialized by Playwright into the page; it closes over no Node state. */
const VEGA_PAGE_SCRIPT = async ({
  spec,
  embedId,
  captureData,
  formatLocale,
}: {
  spec: Record<string, unknown>
  embedId: string
  captureData?: boolean
  formatLocale?: ReturnType<typeof buildChartNumberLocale>
}): Promise<VegaPageOutcome> => {
  // Core compiles without the DOM lib; this body only ever runs inside the Chromium page.
  const pageGlobal = globalThis as unknown as {
    document: {
      createElement: (tag: string) => { id: string }
      body: { appendChild: (node: unknown) => void }
    }
    vegaEmbed?: (
      host: unknown,
      value: Record<string, unknown>,
      options: { actions: false; renderer: 'svg'; formatLocale?: unknown }
    ) => Promise<{ view: { toSVG: () => Promise<string>; finalize: () => void; data: (name: string) => Record<string, unknown>[] } }>
    vegaLite?: { compile: (value: Record<string, unknown>) => { spec: Record<string, unknown> } }
  }
  const pageWindow = pageGlobal
  if (
    typeof pageWindow.vegaEmbed !== 'function' ||
    typeof pageWindow.vegaLite?.compile !== 'function'
  ) {
    return {
      ok: false,
      phase: 'load',
      message: 'the Vega browser bundles did not define vegaEmbed and vegaLite.compile',
    }
  }
  const host = pageGlobal.document.createElement('div')
  host.id = embedId
  pageGlobal.document.body.appendChild(host)
  function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }
  let view: { toSVG: () => Promise<string>; finalize: () => void; data: (name: string) => Record<string, unknown>[] } | undefined
  let compiled: Record<string, unknown> | undefined
  try {
    try {
      compiled = pageWindow.vegaLite.compile(spec).spec
    } catch (validationError) {
      return { ok: false, phase: 'validation', message: describe(validationError) }
    }
    const result = await pageWindow.vegaEmbed(host, spec, { actions: false, renderer: 'svg', formatLocale })
    view = result.view
    const svg = await view.toSVG()
    if (!captureData) return { ok: true, svg }
    // Read the evaluated data actually consumed by compiled marks, not unrelated source datasets.
    const names = new Set<string>()
    function markData(value: unknown, scoped = new Set<string>()): void {
      if (typeof value !== 'object' || value === null) return
      const mark = value as { from?: { data?: unknown; facet?: { data?: unknown; name?: unknown } }; marks?: unknown[] }
      const nextScope = new Set(scoped)
      const facet = mark.from?.facet
      if (facet) {
        if (typeof facet.data === 'string' && !scoped.has(facet.data)) names.add(facet.data)
        if (typeof facet.name === 'string') nextScope.add(facet.name)
      }
      if (typeof mark.from?.data === 'string' && !scoped.has(mark.from.data)) names.add(mark.from.data)
      if (Array.isArray(mark.marks)) for (const child of mark.marks) markData(child, nextScope)
    }
    markData(compiled)
    const plottedRows: Record<string, unknown>[] = []
    for (const name of names) for (const row of view.data(name)) {
      plottedRows.push(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(row)))))
    }
    return { ok: true, svg, plottedRows }
  } catch (embedError) {
    return { ok: false, phase: 'embed', message: describe(embedError) }
  } finally {
    if (view) {
      try {
        view.finalize()
      } catch {
        // best-effort view teardown
      }
    }
  }
}

/** Parses the untrusted page outcome once, at its boundary, into the named shape. */
function readVegaPageOutcome(value: unknown): VegaPageOutcome {
  if (typeof value !== 'object' || value === null || !('ok' in value)) {
    throw new Error('The vega page returned an unexpected result shape')
  }
  const outcome = value as { ok: unknown; svg?: unknown; plottedRows?: unknown; phase?: unknown; message?: unknown }
  if (outcome.ok === true && typeof outcome.svg === 'string') return { ok: true, svg: outcome.svg, ...(Array.isArray(outcome.plottedRows) ? { plottedRows: outcome.plottedRows as Record<string, unknown>[] } : {}) }
  if (
    outcome.ok === false &&
    (outcome.phase === 'validation' || outcome.phase === 'embed' || outcome.phase === 'load') &&
    typeof outcome.message === 'string'
  ) {
    return { ok: false, phase: outcome.phase, message: outcome.message }
  }
  throw new Error('The vega page returned an unexpected result shape')
}

/**
 * Chart sources accept the canonical `{ vega_lite_spec }` wrapper, a raw Vega-Lite
 * specification object, or the legacy `{ spec }` wrapper (ppw-103 §1).
 */
function extractChartSpec(sourceJson: unknown): Record<string, unknown> {
  if (typeof sourceJson === 'object' && sourceJson !== null && !Array.isArray(sourceJson)) {
    const wrapper = sourceJson as { vega_lite_spec?: unknown; spec?: unknown }
    if (
      typeof wrapper.vega_lite_spec === 'object' &&
      wrapper.vega_lite_spec !== null &&
      !Array.isArray(wrapper.vega_lite_spec)
    ) {
      return wrapper.vega_lite_spec as Record<string, unknown>
    }
    if (typeof wrapper.spec === 'object' && wrapper.spec !== null && !Array.isArray(wrapper.spec)) {
      return wrapper.spec as Record<string, unknown>
    }
    return sourceJson as Record<string, unknown>
  }
  throw new ArtifactError(
    'SOURCE_INVALID',
    'The chart source must be a Vega-Lite specification object (or a wrapper object carrying it under vega_lite_spec or spec).',
    {
      received: Array.isArray(sourceJson)
        ? 'array'
        : sourceJson === null
          ? 'null'
          : typeof sourceJson,
    }
  )
}

/** Bounded walk collecting every non-data: `url` value — charts render from inline data only. */
function findExternalDataUrls(value: unknown): string[] {
  const urls: string[] = []
  const queue: unknown[] = [value]
  let visited = 0
  while (queue.length > 0 && urls.length < MAX_EXTERNAL_URLS && visited < MAX_BOUNDED_WALK_NODES) {
    const current = queue.pop()
    visited += 1
    if (Array.isArray(current)) {
      for (const item of current) queue.push(item)
      continue
    }
    if (typeof current !== 'object' || current === null) continue
    for (const [key, child] of Object.entries(current)) {
      if (key === 'url' && typeof child === 'string' && !child.startsWith('data:')) {
        urls.push(boundedSanitizedExcerpt(child, MAX_EXTERNAL_URL_CHARS))
      } else if (typeof child === 'object' && child !== null) {
        queue.push(child)
      }
    }
  }
  return urls
}

async function loadVegaBrowserScripts(): Promise<string[]> {
  const scripts: string[] = []
  for (const bundle of VEGA_BROWSER_BUNDLES) {
    try {
      const bundlePath = join(dirname(bundle.resolveEntry()), bundle.file)
      scripts.push(await readFile(bundlePath, 'utf8'))
    } catch (error) {
      throw new Error(
        `The ${bundle.file} browser bundle of package ${bundle.pkg} is not readable — check the vega dependencies: ${boundedSanitizedExcerpt(
          error instanceof Error ? error.message : String(error),
          200
        )}`
      )
    }
  }
  return scripts
}

async function runVegaSvgInChromium(
  spec: Record<string, unknown>,
  options: { renderId: string; captureData?: (rows: Record<string, unknown>[]) => void; locale?: string }
): Promise<string> {
  const browserScripts = await loadVegaBrowserScripts()
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  let killBoundaryTriggered = false
  const killBoundary = setTimeout(() => {
    killBoundaryTriggered = true
    void browser.close().catch(() => undefined)
  }, VEGA_RENDER_TIMEOUT_MS)
  killBoundary.unref()
  try {
    const context = await browser.newContext()
    await context.route('**/*', (route) => route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(VEGA_RENDER_TIMEOUT_MS)
    await page.setContent('<!doctype html><html><head></head><body></body></html>', {
      waitUntil: 'domcontentloaded',
    })
    for (const script of browserScripts) await page.addScriptTag({ content: script })
    // tsx/esbuild keepNames wraps named functions in `__name(...)`; the helper does not exist in
    // the page, so a serialized VEGA_PAGE_SCRIPT throws `__name is not defined` under tsx runtimes.
    await page.evaluate('globalThis.__name = globalThis.__name || ((target) => target)')
    const outcome = readVegaPageOutcome(
      (await page.evaluate(VEGA_PAGE_SCRIPT, { spec, embedId: options.renderId, captureData: Boolean(options.captureData), formatLocale: buildChartNumberLocale(options.locale) })) as unknown
    )
    if (killBoundaryTriggered) {
      throw new Error(`Vega render exceeded its ${VEGA_RENDER_TIMEOUT_MS} ms kill boundary`)
    }
    if (!outcome.ok) throw new VegaRenderFailure(outcome.phase, outcome.message)
    if (outcome.svg.trim().length === 0)
      throw new VegaRenderFailure('embed', 'vega-embed produced an empty SVG snapshot')
    options.captureData?.(outcome.plottedRows ?? [])
    return outcome.svg
  } catch (error) {
    if (killBoundaryTriggered) {
      throw new Error(`Vega render exceeded its ${VEGA_RENDER_TIMEOUT_MS} ms kill boundary`)
    }
    throw error
  } finally {
    clearTimeout(killBoundary)
    if (browser.isConnected()) await browser.close().catch(() => undefined)
  }
}

export function createVegaRendererAdapter(deps: VegaRendererDeps = {}): RendererAdapter {
  const validateSpec = deps.validateSpec
  const runVegaSvg = deps.runVegaSvg ?? runVegaSvgInChromium
  const adapter: RendererAdapter = {
    key: VEGA_RENDERER_KEY,
    supports(type, format) {
      return type === 'chart' && (format === 'svg' || format === 'png')
    },
    async render(input: RenderInput): Promise<RenderedBytes> {
      if (!adapter.supports(input.artifactType, input.format)) {
        throw new ArtifactError(
          'OUTPUT_UNSUPPORTED',
          `${VEGA_RENDERER_KEY} renders chart sources as svg or png only.`,
          {
            artifact_type: input.artifactType,
            format: input.format,
          }
        )
      }
      const sourceSpec = extractChartSpec(input.sourceJson)
      const serialized = JSON.stringify(sourceSpec)
      const sourceBytes = Buffer.byteLength(serialized, 'utf8')
      if (sourceBytes > MAX_RENDER_SOURCE_BYTES) {
        throw new ArtifactError(
          'PAYLOAD_LIMIT',
          `The chart specification exceeds the ${MAX_RENDER_SOURCE_BYTES} byte render budget.`,
          {
            limit_bytes: MAX_RENDER_SOURCE_BYTES,
            actual_bytes: sourceBytes,
            kind: 'chart_spec',
          }
        )
      }
      const externalUrls = findExternalDataUrls(sourceSpec)
      if (externalUrls.length > 0) {
        throw new ArtifactError(
          'SOURCE_INVALID',
          'The chart specification references external data; chart rendering runs without network access (inline values/datasets only).',
          { external_data_urls: externalUrls, reported_at_most: MAX_EXTERNAL_URLS }
        )
      }
      let spec = normalizeChartTemporalOrder(sourceSpec)
      const source = input.sourceJson as { schema?: string; intent?: { unit?: string; series?: unknown[] }; chart_locale?: string }
      if (source.schema === 'sara.chart.v2') {
        spec = { ...spec, config: { ...(typeof spec.config === 'object' && spec.config !== null ? spec.config : {}), ...buildChartVegaConfig(CHART_THEMES.neutral, { unit: source.intent?.unit, seriesCount: source.intent?.series?.length ?? 1 }) } }
      }
      if (validateSpec) {
        const issues = validateSpec(spec)
        if (issues.length > 0) {
          // Keep the evidence contract identical for injected validators and browser compile.
          const reported = issues.slice(0, MAX_VALIDATION_ISSUES).map((issue) => ({
            path: boundedSanitizedExcerpt(issue.path, MAX_VALIDATION_ISSUE_CHARS),
            message: boundedSanitizedExcerpt(issue.message, MAX_VALIDATION_ISSUE_CHARS),
          }))
          throw new ArtifactError(
            'SOURCE_INVALID',
            `The Vega-Lite specification failed validation (${issues.length} error(s) reported).`,
            {
              renderer: VEGA_RENDERER_KEY,
              validation_errors: reported,
              reported_at_most: MAX_VALIDATION_ISSUES,
            }
          )
        }
      }
      let svg: string
      try {
        svg = await runVegaSvg(spec, { renderId: randomUUID(), ...(source.chart_locale ? { locale: source.chart_locale } : {}) })
      } catch (error) {
        if (error instanceof VegaRenderFailure && error.phase === 'validation') {
          const message = boundedSanitizedExcerpt(error.message, MAX_VALIDATION_ISSUE_CHARS)
          throw new ArtifactError(
            'SOURCE_INVALID',
            'The Vega-Lite specification failed validation.',
            {
              renderer: VEGA_RENDERER_KEY,
              validation_errors: [{ path: 'spec', message }],
              reported_at_most: MAX_VALIDATION_ISSUES,
            }
          )
        }
        if (error instanceof VegaRenderFailure && error.phase === 'embed') {
          throw new ArtifactError(
            'SOURCE_INVALID',
            'The validated Vega-Lite specification failed to render.',
            {
              renderer: VEGA_RENDERER_KEY,
              phase: 'embed',
              message_excerpt: boundedSanitizedExcerpt(error.message, MAX_EMBED_MESSAGE_CHARS),
            }
          )
        }
        throw error
      }
      // Defence in depth against any external resource the SVG itself still references.
      assertNoExternalSvgResources(svg, VEGA_RENDERER_KEY)
      const evidence: Record<string, unknown> = {
        renderer: VEGA_RENDERER_KEY,
        revision_ref: input.revisionRef,
        role: input.role,
        source_bytes: sourceBytes,
        source_sha256: createHash('sha256').update(serialized, 'utf8').digest('hex'),
        svg_bytes: Buffer.byteLength(svg, 'utf8'),
      }
      if (input.format === 'svg') {
        return { buffer: Buffer.from(svg, 'utf8'), mime: 'image/svg+xml', evidence }
      }
      const png = await svgToPng(svg)
      return {
        buffer: png.buffer,
        mime: 'image/png',
        evidence: {
          ...evidence,
          png_sha256: png.sha256,
          png_bytes: png.buffer.byteLength,
          width: png.width,
          height: png.height,
          density: png.density,
        },
      }
    },
  }
  return adapter
}

/** The instance S4/Main register in artifacts/render/index.ts. */
export const vegaSvgRenderer: RendererAdapter = createVegaRendererAdapter()

/** Compile and run the existing network-isolated Vega view once before chart storage. */
export async function validateChartForStorage(
  spec: Record<string, unknown>,
  context: { tenantId: string; ownerUserId: string | null }
): Promise<Record<string, unknown>[]> {
  let plottedRows: Record<string, unknown>[] = []
  const renderer = createVegaRendererAdapter({
    runVegaSvg: (value, options) => runVegaSvgInChromium(value, { ...options, captureData: rows => { plottedRows = rows } }),
  })
  await renderer.render({ tenantId: context.tenantId, artifactType: 'chart', sourceJson: { vega_lite_spec: spec }, format: 'svg', role: 'validation', revisionRef: 'before-storage', owner_user_id: context.ownerUserId })
  return plottedRows
}
