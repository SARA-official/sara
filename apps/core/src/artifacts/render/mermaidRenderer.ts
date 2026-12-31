/**
 * PPW-201 diagram renderer (slice S5): Mermaid text -> bounded Chromium (mermaid.run) ->
 * SVG snapshot -> svgToPng for the PNG slot.
 *
 * Registration: this adapter exports `mermaidSvgRenderer`; it does NOT import registry.ts
 * (Main's cut-over decision 2026-09-28 — S4/Main wire `registerRenderer` from
 * artifacts/render/index.ts).
 *
 * Trusted-mermaid posture per docs/plans/pages-presentation/ppw-201-202-diagram-contract.md §1:
 * startOnLoad:false, securityLevel:'stricter', htmlLabels:false; a unique render id (UUID) per
 * call; parse-before-render. Syntax errors surface as SOURCE_INVALID with a bounded, cleaned
 * finding (error line + at most 5 context lines) in the error details/evidence — never raw
 * Mermaid error HTML (ppw-103 §5).
 *
 * Network: the browser context aborts EVERY request (stricter than the WebPageReadService.ts
 * :734-747 precedent — no continue path at all) and the produced SVG is additionally screened
 * for external href/url() references before any export leaves this adapter. Launch and kill
 * boundary copy executePlan.ts:799-802 (headless, --no-sandbox, --disable-dev-shm-usage) plus
 * a hard timeout that closes the browser mid-render.
 *
 * Deviation (reported to Main): the contract's promise-tail serialization of mermaid
 * global-config mutations (diagram-contract:19-21) is not needed here — every render call
 * owns its page, so `mermaid.initialize` never mutates state shared with a concurrent call.
 */

import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { chromium } from 'playwright'

import type { RenderInput, RenderedBytes, RendererAdapter } from '../ports'
import { ArtifactError } from '../types'
import {
  FIXED_SVG_FONT_STACK,
  MAX_RENDER_SOURCE_BYTES,
  assertNoExternalSvgResources,
  boundedSanitizedExcerpt,
  svgToPng,
} from './svgToPng'

export const MERMAID_RENDERER_KEY = 'mermaid-svg'

const MERMAID_RENDER_TIMEOUT_MS = 20_000
const MERMAID_BUNDLE_PACKAGE = 'mermaid'
const MERMAID_BUNDLE_FILE = 'mermaid.min.js'

/** Bounded finding per contract 2 §S5: the error line plus at most 5 context lines. */
const MAX_CONTEXT_LINES = 5
const MAX_CONTEXT_LINE_CHARS = 160
const MAX_PARSE_MESSAGE_CHARS = 300

export type MermaidFailurePhase = 'parse' | 'render' | 'load'

/** Failure raised by the browser seam; phases map to SOURCE_INVALID except 'load' (infra). */
export class MermaidRenderFailure extends Error {
  readonly phase: MermaidFailurePhase

  constructor(phase: MermaidFailurePhase, message: string) {
    super(message)
    this.name = 'MermaidRenderFailure'
    this.phase = phase
  }
}

export type MermaidSvgRunner = (source: string, options: { renderId: string }) => Promise<string>

export interface MermaidRendererDeps {
  /** Test seam: replaces the bounded Chromium run. Defaults to `runMermaidInChromium`. */
  runMermaidSvg?: MermaidSvgRunner
}

type MermaidPageOutcome =
  | { ok: true; svg: string }
  | { ok: false; phase: MermaidFailurePhase; message: string }

/**
 * Mermaid 13 paints with `var()`/`color-mix()` by default, which sharp/librsvg draws as solid
 * black: `cssVariables: false` writes literal colours. Labels are measured in the same fixed font
 * list svgToPng rasterizes with, so text keeps fitting its box in the PNG. Mermaid 13's 'strict'
 * turns markdown links in labels into anchors: 'stricter' refuses absolute URLs, and the page
 * script unwraps the relative ones it still allows.
 */
const MERMAID_INIT_CONFIG = {
  startOnLoad: false,
  securityLevel: 'stricter',
  htmlLabels: false,
  output: { cssVariables: false },
  fontFamily: FIXED_SVG_FONT_STACK,
}

/** Runs inside the page (string, not a Node closure — the browser holds no Node globals). */
const MERMAID_PAGE_SCRIPT = `(async ({ code, diagramId, parseOnly }) => {
  const mermaid = window.mermaid
  if (!mermaid) return { ok: false, phase: 'load', message: 'the mermaid bundle did not define window.mermaid' }
  mermaid.initialize(${JSON.stringify(MERMAID_INIT_CONFIG)})
  const pre = document.createElement('pre')
  pre.className = 'mermaid'
  pre.id = diagramId
  pre.textContent = code
  document.body.appendChild(pre)
  const describe = (error) => (error && error.message ? String(error.message) : String(error))
  try {
    await mermaid.parse(code)
  } catch (parseError) {
    return { ok: false, phase: 'parse', message: describe(parseError) }
  }
  if (parseOnly) return { ok: true, svg: '' }
  try {
    await mermaid.run({ nodes: [pre] })
  } catch (renderError) {
    return { ok: false, phase: 'render', message: describe(renderError) }
  }
  const svgElement = pre.querySelector('svg')
  if (!svgElement) return { ok: false, phase: 'render', message: 'mermaid produced no SVG element' }
  for (const link of svgElement.querySelectorAll('a')) link.replaceWith(...link.childNodes)
  return { ok: true, svg: new XMLSerializer().serializeToString(svgElement) }
})`

/** Parses the untrusted page outcome once, at its boundary, into the named shape. */
function readMermaidPageOutcome(value: unknown): MermaidPageOutcome {
  if (typeof value !== 'object' || value === null || !('ok' in value)) {
    throw new Error('The mermaid page returned an unexpected result shape')
  }
  const outcome = value as { ok: unknown; svg?: unknown; phase?: unknown; message?: unknown }
  if (outcome.ok === true && typeof outcome.svg === 'string') return { ok: true, svg: outcome.svg }
  if (
    outcome.ok === false &&
    (outcome.phase === 'parse' || outcome.phase === 'render' || outcome.phase === 'load') &&
    typeof outcome.message === 'string'
  ) {
    return { ok: false, phase: outcome.phase, message: outcome.message }
  }
  throw new Error('The mermaid page returned an unexpected result shape')
}

/**
 * The diagram source is Mermaid text (ppw-103 §1). Bare strings are canonical; a wrapper
 * object exposing the text under `text`/`mermaid`/`source` is tolerated because the stored
 * revision source is `unknown` at this seam.
 */
function extractMermaidSource(sourceJson: unknown): string {
  let source: string | undefined
  if (typeof sourceJson === 'string') source = sourceJson
  else if (typeof sourceJson === 'object' && sourceJson !== null && !Array.isArray(sourceJson)) {
    const wrapper = sourceJson as { text?: unknown; mermaid?: unknown; source?: unknown }
    source = [wrapper.text, wrapper.mermaid, wrapper.source].find(
      (entry): entry is string => typeof entry === 'string'
    )
  }
  if (source !== undefined) {
    const text = source.replace(/^\s+|\s+$/g, '')
    if (/^\s*---\s*(?:\r\n?|\n)/u.test(text)) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'Mermaid frontmatter is not allowed. Remove the leading --- block and provide only diagram text.'
      )
    }
    if (/%%\{/u.test(text)) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'Mermaid directives are not allowed. Remove the %%{...}%% directive and provide only diagram text.'
      )
    }
    return text
  }
  throw new ArtifactError(
    'SOURCE_INVALID',
    'The diagram source must be Mermaid text (a string, or a wrapper object carrying it under text/mermaid/source).',
    {
      received: Array.isArray(sourceJson)
        ? 'array'
        : sourceJson === null
          ? 'null'
          : typeof sourceJson,
    }
  )
}

function parseErrorLineNumber(message: string): number | null {
  const match = /line (\d{1,7})/i.exec(message)
  if (!match) return null
  const line = Number.parseInt(match[1], 10)
  return Number.isFinite(line) && line >= 1 ? line : null
}

/**
 * Bounded, cleaned finding for SOURCE_INVALID evidence (diagram-contract:22-23): the error
 * line, up to 5 sanitized neighbor lines closest to the error, and a sanitized message
 * excerpt — every string markup-stripped and hard-truncated, so no raw error HTML escapes.
 */
export function buildMermaidParseEvidence(
  source: string,
  failure: MermaidRenderFailure
): Record<string, unknown> {
  const message = boundedSanitizedExcerpt(failure.message, MAX_PARSE_MESSAGE_CHARS)
  const base: Record<string, unknown> = {
    renderer: MERMAID_RENDERER_KEY,
    phase: failure.phase,
    message_excerpt: message,
  }
  const reportedLineNumber = parseErrorLineNumber(failure.message)
  if (reportedLineNumber === null) return base
  const lines = source.split(/\r?\n/)
  // EOF errors can be reported as the line immediately after the final source line.
  const lineNumber = Math.min(reportedLineNumber, lines.length)
  const errorIndex = lineNumber - 1
  const context: Array<{ line_number: number; text: string }> = []
  for (const offset of [-1, 1, -2, 2, -3] as const) {
    const index = errorIndex + offset
    if (index < 0 || index >= lines.length) continue
    context.push({
      line_number: index + 1,
      text: boundedSanitizedExcerpt(lines[index], MAX_CONTEXT_LINE_CHARS),
    })
  }
  context.sort((a, b) => a.line_number - b.line_number)
  return {
    ...base,
    line_number: lineNumber,
    error_line: boundedSanitizedExcerpt(lines[errorIndex], MAX_CONTEXT_LINE_CHARS),
    context,
    context_limit: MAX_CONTEXT_LINES,
  }
}

/**
 * Validate with the same isolated, network-blocked browser bundle used by the renderer.
 * Mermaid's ESM parser depends on browser DOMPurify hooks and is not safe to call in Node.
 */
export async function validateMermaidSource(sourceJson: unknown): Promise<void> {
  const source = extractMermaidSource(sourceJson)
  const sourceBytes = Buffer.byteLength(source, 'utf8')
  if (sourceBytes === 0) {
    throw new ArtifactError('SOURCE_INVALID', 'The Mermaid source is empty.', {
      received: Array.isArray(sourceJson)
        ? 'array'
        : sourceJson === null
          ? 'null'
          : typeof sourceJson,
    })
  }
  if (sourceBytes > MAX_RENDER_SOURCE_BYTES) {
    throw new ArtifactError(
      'PAYLOAD_LIMIT',
      `The Mermaid source exceeds the ${MAX_RENDER_SOURCE_BYTES} byte render budget.`,
      {
        limit_bytes: MAX_RENDER_SOURCE_BYTES,
        actual_bytes: sourceBytes,
        kind: 'mermaid_source',
      }
    )
  }
  try {
    await runMermaidInChromium(source, { renderId: randomUUID(), parseOnly: true })
  } catch (error) {
    if (!(error instanceof MermaidRenderFailure) || error.phase !== 'parse') throw error
    throw new ArtifactError(
      'SOURCE_INVALID',
      'The Mermaid source failed to parse.',
      buildMermaidParseEvidence(source, error)
    )
  }
}

/**
 * Reads the classic-script browser bundle (a self-contained UMD defining window.mermaid)
 * next to the package's resolved entry: `mermaid` exposes no require condition, and the
 * other render libs (vega-embed@6) expose strict "exports" that forbid subpath resolution —
 * one uniform join point covers both.
 */
async function loadMermaidBundle(): Promise<string> {
  try {
    const bundlePath = join(
      dirname(createRequire(__filename).resolve('mermaid')),
      MERMAID_BUNDLE_FILE
    )
    return await readFile(bundlePath, 'utf8')
  } catch (error) {
    throw new MermaidRenderFailure(
      'load',
      `The ${MERMAID_BUNDLE_FILE} browser bundle of package ${MERMAID_BUNDLE_PACKAGE} is not readable — check the mermaid dependency: ${boundedSanitizedExcerpt(
        error instanceof Error ? error.message : String(error),
        200
      )}`
    )
  }
}

async function runMermaidInChromium(
  source: string,
  options: { renderId: string; parseOnly?: boolean }
): Promise<string> {
  const bundleScript = await loadMermaidBundle()
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  let killBoundaryTriggered = false
  const killBoundary = setTimeout(() => {
    killBoundaryTriggered = true
    void browser.close().catch(() => undefined)
  }, MERMAID_RENDER_TIMEOUT_MS)
  killBoundary.unref()
  try {
    const context = await browser.newContext()
    await context.route('**/*', (route) => route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(MERMAID_RENDER_TIMEOUT_MS)
    await page.setContent('<!doctype html><html><head></head><body></body></html>', {
      waitUntil: 'domcontentloaded',
    })
    await page.addScriptTag({ content: bundleScript })
    const outcome = readMermaidPageOutcome(
      (await page.evaluate(
        `${MERMAID_PAGE_SCRIPT}(${JSON.stringify({
          code: source,
          diagramId: options.renderId,
          parseOnly: options.parseOnly === true,
        })})`
      )) as unknown
    )
    if (killBoundaryTriggered) {
      throw new Error(
        `Mermaid processing exceeded its ${MERMAID_RENDER_TIMEOUT_MS} ms kill boundary`
      )
    }
    if (!outcome.ok) throw new MermaidRenderFailure(outcome.phase, outcome.message)
    if (options.parseOnly === true) return ''
    if (outcome.svg.trim().length === 0)
      throw new MermaidRenderFailure('render', 'mermaid produced an empty SVG snapshot')
    return outcome.svg
  } catch (error) {
    if (killBoundaryTriggered) {
      throw new Error(
        `Mermaid processing exceeded its ${MERMAID_RENDER_TIMEOUT_MS} ms kill boundary`
      )
    }
    throw error
  } finally {
    clearTimeout(killBoundary)
    if (browser.isConnected()) await browser.close().catch(() => undefined)
  }
}

export function createMermaidRendererAdapter(deps: MermaidRendererDeps = {}): RendererAdapter {
  const runMermaidSvg = deps.runMermaidSvg ?? runMermaidInChromium
  const adapter: RendererAdapter = {
    key: MERMAID_RENDERER_KEY,
    supports(type, format) {
      return type === 'diagram' && (format === 'svg' || format === 'png')
    },
    async render(input: RenderInput): Promise<RenderedBytes> {
      if (!adapter.supports(input.artifactType, input.format)) {
        throw new ArtifactError(
          'OUTPUT_UNSUPPORTED',
          `${MERMAID_RENDERER_KEY} renders diagram sources as svg or png only.`,
          {
            artifact_type: input.artifactType,
            format: input.format,
          }
        )
      }
      const source = extractMermaidSource(input.sourceJson)
      const sourceBytes = Buffer.byteLength(source, 'utf8')
      if (sourceBytes === 0) {
        throw new ArtifactError('SOURCE_INVALID', 'The Mermaid source is empty.', {
          received: Array.isArray(input.sourceJson)
            ? 'array'
            : input.sourceJson === null
              ? 'null'
              : typeof input.sourceJson,
        })
      }
      if (sourceBytes > MAX_RENDER_SOURCE_BYTES) {
        throw new ArtifactError(
          'PAYLOAD_LIMIT',
          `The Mermaid source exceeds the ${MAX_RENDER_SOURCE_BYTES} byte render budget.`,
          {
            limit_bytes: MAX_RENDER_SOURCE_BYTES,
            actual_bytes: sourceBytes,
            kind: 'mermaid_source',
          }
        )
      }
      let svg: string
      try {
        svg = await runMermaidSvg(source, { renderId: randomUUID() })
      } catch (error) {
        if (error instanceof MermaidRenderFailure && error.phase !== 'load') {
          throw new ArtifactError(
            'SOURCE_INVALID',
            error.phase === 'parse'
              ? 'The Mermaid source failed to parse.'
              : 'The Mermaid source failed to render.',
            buildMermaidParseEvidence(source, error)
          )
        }
        throw error
      }
      // Defence in depth: model-controlled fragments that survived mermaid's strict security
      // level still may not pull network/filesystem resources into an export (diagram §1:24-25).
      assertNoExternalSvgResources(svg, MERMAID_RENDERER_KEY)
      const evidence: Record<string, unknown> = {
        renderer: MERMAID_RENDERER_KEY,
        revision_ref: input.revisionRef,
        role: input.role,
        source_bytes: sourceBytes,
        source_sha256: createHash('sha256').update(source, 'utf8').digest('hex'),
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
export const mermaidSvgRenderer: RendererAdapter = createMermaidRendererAdapter()
