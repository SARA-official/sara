/**
 * PPW-403 document→PDF renderer adapter (S6). Renderer key `document-pdf`.
 *
 * The pipeline is the one ppw-401-document-spec-contract.md :41-43 froze: DocumentSpec →
 * reviewed static HTML/CSS (`html-templates/documentHtml.ts`, no eval) → bounded Chromium
 * PDF (headless, `--no-sandbox`, per-step timeout, hard max-bytes bound). pdfkit stays the
 * legacy Evidence-Report path (`EvidenceReportService.ts:158-159`) and is deliberately NOT
 * reused here — there is exactly one product PDF stack in this repo.
 *
 * Figures resolve through the injected `FigureLoader` port (contract 2 §S6: Main wires
 * S1.resolve + AssetService read, owner-scoped). A missing, non-ready or unembeddable
 * figure produces a visible placeholder box in the PDF AND `evidence.missing_figure_refs`
 * on the RenderedBytes (partial success — never a silent drop).
 */
import { chromium } from 'playwright'

import type {
  ArtifactCtx,
  FigureLoader,
  RenderInput,
  RenderedBytes,
  RendererAdapter,
} from '../ports'
import type { ArtifactType, OutputFormat } from '../types'
import { ArtifactError } from '../types'
import {
  documentFigureBlocks,
  figureRefKey,
  parseDocumentSpec,
  type DocumentMargins,
  type DocumentSpec,
} from './documentSpec'
import { renderDocumentHtml, type DocumentFigureHtmlSlot } from './html-templates/documentHtml'

export const DOCUMENT_PDF_RENDERER_KEY = 'document-pdf'
export const DOCUMENT_PDF_MIME = 'application/pdf'

/** Chromium wall-clock bound per render step (launch→PDF is one budget, mirroring executePlan.ts:810). */
export const DOCUMENT_PDF_TIMEOUT_MS_DEFAULT = 30_000
/** Size bound on the produced PDF; exceeding it fails the operation instead of sealing huge bytes. */
export const DOCUMENT_PDF_MAX_BYTES_DEFAULT = 16 * 1024 * 1024

/** Mimes the PDF seam can embed directly (an <img> data-URI is inert for both). */
const EMBEDDABLE_FIGURE_MIME_BY_FORMAT: Record<'svg' | 'png', string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
}

export interface DocumentPdfOptions {
  /** Optional sink for phase durations in ms (10.28); the Chromium seam fills the keys it measures. */
  timings?: Record<string, number>
  marginsMm: DocumentMargins
  timeoutMs: number
}

/** HTML→PDF conversion seam; tests inject a fake, production uses bounded Chromium. */
export type DocumentHtmlToPdf = (html: string, options: DocumentPdfOptions) => Promise<Buffer>

export interface DocumentPdfRendererDeps {
  /** Figure bytes port (ports.ts FigureLoader); Main wires S1.resolve + asset read. */
  loadFigure: FigureLoader
  /**
   * Owner context for figure resolution. The worker (S4) knows the acting principal; when
   * absent the ctx carries `owner_user_id: null`, which the loader must reject
   * (OWNER_CONTEXT_REQUIRED) — fail closed, never a tenant-wide fallback.
   */
  contextFor?: (input: RenderInput) => ArtifactCtx
  htmlToPdf?: DocumentHtmlToPdf
  timeoutMs?: number
  maxPdfBytes?: number
}

export class DocumentPdfRenderer implements RendererAdapter {
  readonly key = DOCUMENT_PDF_RENDERER_KEY

  private readonly htmlToPdf: DocumentHtmlToPdf

  constructor(private readonly deps: DocumentPdfRendererDeps) {
    this.htmlToPdf = deps.htmlToPdf ?? chromiumHtmlToPdf
  }

  supports(type: ArtifactType, format: OutputFormat): boolean {
    return type === 'document' && format === 'pdf'
  }

  async render(input: RenderInput): Promise<RenderedBytes> {
    if (!this.supports(input.artifactType, input.format)) {
      throw new ArtifactError(
        'OUTPUT_UNSUPPORTED',
        `renderer ${this.key} cannot produce ${input.artifactType}/${input.format}`
      )
    }
    const spec = parseDocumentSpec(input.sourceJson)
    const ctx = this.deps.contextFor
      ? this.deps.contextFor(input)
      : { tenant_id: input.tenantId, owner_user_id: null }
    const { slots, missingFigureRefs } = await this.resolveFigures(spec, ctx)
    const html = renderDocumentHtml({ spec, figures: slots })
    const timeoutMs = this.deps.timeoutMs ?? DOCUMENT_PDF_TIMEOUT_MS_DEFAULT
    const timings: Record<string, number> = {}
    const buffer = await this.htmlToPdf(html, { marginsMm: spec.margins, timeoutMs, timings })
    const maxPdfBytes = this.deps.maxPdfBytes ?? DOCUMENT_PDF_MAX_BYTES_DEFAULT
    if (buffer.byteLength > maxPdfBytes) {
      throw new ArtifactError(
        'PAYLOAD_LIMIT',
        `rendered PDF exceeds the size bound of ${maxPdfBytes} bytes`,
        { max_pdf_bytes: maxPdfBytes, actual_bytes: buffer.byteLength }
      )
    }
    return {
      buffer,
      mime: DOCUMENT_PDF_MIME,
      ...(missingFigureRefs.length > 0 || Object.keys(timings).length > 0
        ? {
            evidence: {
              ...(missingFigureRefs.length > 0 ? { missing_figure_refs: missingFigureRefs } : {}),
              ...(Object.keys(timings).length > 0 ? { phase_ms: timings } : {}),
            },
          }
        : {}),
    }
  }

  private async resolveFigures(
    spec: DocumentSpec,
    ctx: ArtifactCtx
  ): Promise<{ slots: Map<number, DocumentFigureHtmlSlot>; missingFigureRefs: string[] }> {
    const slots = new Map<number, DocumentFigureHtmlSlot>()
    const missingFigureRefs: string[] = []
    const figures = documentFigureBlocks(spec)
    if (figures.length === 0) return { slots, missingFigureRefs }
    for (let index = 0; index < spec.blocks.length; index++) {
      const block = spec.blocks[index]
      if (!block || block.block !== 'figure') continue
      const caption = block.caption ?? null
      let loaded: { bytes: Buffer; mime: string } | null = null
      try {
        loaded = await this.deps.loadFigure(
          {
            artifact_ref: block.artifact_ref,
            revision_ref: block.revision_ref,
            format: block.format,
          },
          ctx
        )
      } catch {
        // ports.ts: "Missing or non-ready figure => evidence.missing_figure_refs + placeholder".
        // An inaccessible ref is reported, not escalated: the PDF still renders as partial.
        loaded = null
      }
      const embeddable =
        loaded !== null && loaded.bytes.byteLength > 0
          ? EMBEDDABLE_FIGURE_MIME_BY_FORMAT[block.format]
          : undefined
      if (!loaded || !embeddable || loaded.mime !== embeddable) {
        missingFigureRefs.push(figureRefKey(block))
        slots.set(index, {
          kind: 'placeholder',
          artifact_ref: block.artifact_ref,
          revision_ref: block.revision_ref,
          format: block.format,
          caption,
        })
        continue
      }
      slots.set(index, {
        kind: 'image',
        mime: block.format === 'svg' ? 'image/svg+xml' : 'image/png',
        base64: loaded.bytes.toString('base64'),
        caption,
      })
    }
    return { slots, missingFigureRefs }
  }
}

/**
 * The bounded Chromium seam itself — same launch flags as the two existing precedents
 * (`executePlan.ts:799-802`, `WebPageReadService.ts:726-729`), plus two document-specific
 * tightenings: JavaScript is off (the template is static) and every non-`data:` request is
 * aborted, so a figure payload can never pull from the network.
 */
export async function chromiumHtmlToPdf(
  html: string,
  options: DocumentPdfOptions
): Promise<Buffer> {
  const t = options.timings
  let mark = Date.now()
  const lap = (key: string): void => {
    const now = Date.now()
    if (t) t[key] = now - mark
    mark = now
  }
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  lap('chromium_launch_ms')
  try {
    const context = await browser.newContext({ javaScriptEnabled: false })
    await context.route('**', async (route) => {
      const url = route.request().url()
      if (url.startsWith('data:') || url.startsWith('about:blank')) {
        await route.continue().catch(() => undefined)
      } else {
        await route.abort().catch(() => undefined)
      }
    })
    const page = await context.newPage()
    lap('chromium_context_ms')
    await page.setContent(html, { waitUntil: 'load', timeout: options.timeoutMs })
    lap('set_content_ms')
    // page.pdf() has no timeout option (Playwright's protocol validator drops unknown keys, so a
    // `timeout` here was never applied); the timeout inside this method is setContent's above.
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: {
        top: `${options.marginsMm.top_mm}mm`,
        right: `${options.marginsMm.right_mm}mm`,
        bottom: `${options.marginsMm.bottom_mm}mm`,
        left: `${options.marginsMm.left_mm}mm`,
      },
    })
    lap('page_pdf_ms')
    return Buffer.from(pdf)
  } finally {
    await browser.close().catch(() => undefined)
    if (t) t.chromium_close_ms = Date.now() - mark
  }
}

/** Factory for the Main-owned wiring (`artifacts/render/index.ts`). */
export function createDocumentPdfRenderer(deps: DocumentPdfRendererDeps): DocumentPdfRenderer {
  return new DocumentPdfRenderer(deps)
}
