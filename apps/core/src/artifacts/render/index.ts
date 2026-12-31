/**
 * PPW renderer wiring — the ONLY module that knows every adapter (Main-owned by contract).
 *
 * S4's registry stays adapter-free; the worker consumes getRenderer(type, format).
 * Figure bytes flow through the S1 read port (RLS/owner-scoped, sha-verified); a figure that
 * is missing, foreign or not yet sealed resolves to null, which the document/presentation
 * adapters render as a visible placeholder plus evidence.missing_figure_refs — never silent.
 */
import { canonicalArtifactService } from '../service'
import { ArtifactError } from '../types'
import type { ArtifactCtx, FigureLoader, RenderInput, RendererAdapter } from '../ports'
import { registerRenderer } from './registry'
import { mermaidSvgRenderer } from './mermaidRenderer'
import { vegaSvgRenderer } from './vegaRenderer'
import { createDocumentPdfRenderer, DOCUMENT_PDF_RENDERER_KEY } from './documentRenderer'
import { createDocxRenderer, DOCUMENT_DOCX_RENDERER_KEY } from './docxRenderer'
import {
  createPresentationAdapters,
  PRESENTATION_PDF_RENDERER_KEY,
  PRESENTATION_PPTX_RENDERER_KEY,
  type PresentationThemeResolver,
} from './presentationRenderer'
import { getArtifactTemplateService } from '../templates/ArtifactTemplateService'
import type { PresentationMaster, PresentationNativeTemplate } from '../templates/presentationTemplate'
import { documentFigureBlocks, parseDocumentSpec } from './documentSpec'
import { parsePresentationSpec } from './presentationSpec'

/**
 * A master template's page raster — the background layer of option-2 master rendering.
 *
 * Authorization model: the page PNGs are template INFRASTRUCTURE. The intake creates them as assets
 * of the template's tenant, and the pinned template row (tenant-scoped, versioned, stored on the
 * artifact revision) is the authority for which pages a deck may use — the same authority as the
 * record's colours and fonts. So this read is scoped by the render context's TENANT plus liveness,
 * exactly like the template record it hangs off; it is never a cross-tenant read. Bytes come from
 * storage only after that row check, and a missing or dead page resolves to null so the renderer
 * fails loudly instead of drawing a deck without its template.
 */
export const loadTemplatePage = async (pageAssetId: string, ctx: ArtifactCtx, assetVersionId?: string) => {
  // Lazy on purpose: this module is imported at worker start and by render/index.test.ts, and
  // config/database pulls the env loader, which exits in a checkout without a .env.
  const { getTemplatePage } = await import('../../db/repositories/asset')
  const { getSupabaseServiceClient } = await import('../../lib/auth')
  const row = await getTemplatePage(ctx.tenant_id, pageAssetId, assetVersionId)
  if (!row || row.version_deleted_at !== null || row.asset_deleted_at !== null) return null
  const download = await getSupabaseServiceClient()
    .storage.from(row.storage_bucket)
    .download(row.storage_path)
  if (download.error || !download.data) return null
  return { bytes: new Uint8Array(await download.data.arrayBuffer()), mime: row.mime }
}

const loadFigure: FigureLoader = async (figure, ctx) => {
  try {
    const instance = await canonicalArtifactService.resolve(
      figure.artifact_ref,
      ctx,
      figure.revision_ref
    )
    const revision = instance.current_revision
    // The read port authorizes the exact pin; keep the returned revision UUID check before loading bytes.
    if (revision.public_id !== figure.revision_ref) return null
    const slot = revision.outputs.find(
      (entry) => entry.format === figure.format && entry.state === 'ready'
    )
    if (!slot) return null
    const served = await canonicalArtifactService.loadOutputBytes(slot.id, ctx)
    return { bytes: served.bytes, mime: served.mime }
  } catch (error) {
    if (error instanceof ArtifactError) return null
    throw error
  }
}

/** Template values of a deck: the revision's pin first, then the spec fields, else `business`. */
const resolveTheme: PresentationThemeResolver = (request) =>
  getArtifactTemplateService().resolveTheme(request)

const gotenbergUrl = async (tenantId: string) => {
  const { audioPresentationSettingsService } = await import('../../services/AudioPresentationSettingsService')
  return audioPresentationSettingsService.getGotenbergUrl(tenantId)
}

const contextFor = (input: RenderInput): ArtifactCtx => ({
  tenant_id: input.tenantId,
  owner_user_id: input.owner_user_id,
})

/** Worker-side staging, completed before the prepared format adapter is invoked. */
export async function prepareArtifactRenderer(
  input: RenderInput,
  renderer: RendererAdapter
): Promise<RendererAdapter> {
  if (!renderer.supports(input.artifactType, input.format)) return renderer
  let figures: Array<Parameters<FigureLoader>[0]>
  let stagedTheme: ReturnType<PresentationThemeResolver> | null = null
  /** The pinned template's master block, staged with the theme: option-2 backgrounds need it. */
  let stagedMaster: Promise<PresentationMaster | null> | null = null
  let stagedNative: Promise<PresentationNativeTemplate | null> | null = null
  switch (renderer.key) {
    case DOCUMENT_PDF_RENDERER_KEY:
    case DOCUMENT_DOCX_RENDERER_KEY:
      figures = documentFigureBlocks(parseDocumentSpec(input.sourceJson))
      break
    case PRESENTATION_PDF_RENDERER_KEY:
    case PRESENTATION_PPTX_RENDERER_KEY: {
      const spec = parsePresentationSpec(input.sourceJson)
      figures = spec.slides.flatMap((slide) => (slide.figure ? [slide.figure] : []))
      // Staged like the figures: the template (and its logo) is read once, here, and the
      // adapter renders from this snapshot. A failed read surfaces when the adapter asks.
      stagedTheme = resolveTheme({
        tenantId: input.tenantId,
        templatePin: input.templatePin ?? null,
        template: spec.template ?? null,
        templateVersion: spec.template_version ?? null,
      })
      await stagedTheme.catch(() => undefined)
      // Same pin, same staging: the master block (page rasters + zones) travels on the render
      // input, so the renderer draws an uploaded master exactly for the version this deck pinned.
      stagedMaster = getArtifactTemplateService()
        .resolve({
          tenantId: input.tenantId,
          templatePin: input.templatePin ?? null,
          template: spec.template ?? null,
          templateVersion: spec.template_version ?? null,
        })
        .then((resolved) => resolved.record.master ?? null)
        .catch(() => null)
      await stagedMaster.catch(() => undefined)
      stagedNative = getArtifactTemplateService().resolve({
        tenantId: input.tenantId, templatePin: input.templatePin ?? null,
        template: spec.template ?? null, templateVersion: spec.template_version ?? null,
      }).then((resolved) => resolved.record.native ?? null)
      await stagedNative.catch(() => undefined)
      break
    }
    default:
      return renderer
  }

  const ctx = contextFor(input)
  const figureKey = (figure: Parameters<FigureLoader>[0]): string =>
    JSON.stringify([figure.artifact_ref, figure.revision_ref, figure.format])
  const snapshot = new Map<
    string,
    | { value: Awaited<ReturnType<FigureLoader>> }
    | { error: { name: string | null; message: string } }
  >()
  for (const figure of figures) {
    const key = figureKey(figure)
    if (snapshot.has(key)) continue
    try {
      const loaded = await loadFigure(figure, ctx)
      snapshot.set(key, {
        value: loaded ? { bytes: Buffer.from(loaded.bytes), mime: loaded.mime } : null,
      })
    } catch (error) {
      // Retain only the renderer-visible diagnosis, never a service Error/cause object.
      snapshot.set(key, {
        error: {
          name: error instanceof Error ? error.name : null,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }

  const loadStagedFigure: FigureLoader = async (figure, requestedCtx) => {
    if (
      requestedCtx.tenant_id !== ctx.tenant_id ||
      requestedCtx.owner_user_id !== ctx.owner_user_id
    ) {
      return null
    }
    const staged = snapshot.get(figureKey(figure))
    if (!staged) return null
    if ('error' in staged) {
      if (staged.error.name === null) throw staged.error.message
      const error = new Error(staged.error.message)
      error.name = staged.error.name
      throw error
    }
    return staged.value ? { bytes: Buffer.from(staged.value.bytes), mime: staged.value.mime } : null
  }
  const deps = { loadFigure: loadStagedFigure, contextFor }
  if (renderer.key === DOCUMENT_PDF_RENDERER_KEY) return createDocumentPdfRenderer(deps)
  if (renderer.key === DOCUMENT_DOCX_RENDERER_KEY) return createDocxRenderer(deps)
  const master = stagedMaster === null ? null : await stagedMaster.catch(() => null)
  const native = stagedNative === null ? null : await stagedNative
  const adapters = createPresentationAdapters({
    gotenbergUrl,
    ...deps,
    resolveTheme: (request) => stagedTheme ?? resolveTheme(request),
    loadTemplatePage: (pageAssetId, _requestedCtx, assetVersionId) => loadTemplatePage(pageAssetId, ctx, assetVersionId),
  })
  const chosen = adapters.find((adapter) => adapter.key === renderer.key)!
  if (master === null && native === null) return chosen
  // The renderer reads the master block off the render input (it casts for it); wrapping here keeps
  // ports.ts and the pipeline untouched, and a data template never reaches this branch.
  return {
    ...chosen,
    render: (renderInput) => chosen.render({ ...renderInput, master, native } as typeof renderInput),
  }
}

export function registerArtifactRenderers(): void {
  registerRenderer(mermaidSvgRenderer)
  registerRenderer(vegaSvgRenderer)
  registerRenderer(createDocumentPdfRenderer({ loadFigure, contextFor }))
  registerRenderer(createDocxRenderer({ loadFigure, contextFor }))
  for (const adapter of createPresentationAdapters({ loadFigure, contextFor, resolveTheme, loadTemplatePage, gotenbergUrl })) {
    registerRenderer(adapter)
  }
}

registerArtifactRenderers()
