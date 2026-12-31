/**
 * PPW-402 artifact render executor — the durable render sequence of ppw-103 §6 projected onto
 * `artifact_render_operation`, called from the BullMQ worker (`workers/index.ts` →
 * `createArtifactRenderWorker`).
 *
 * Exact sequence (contract 2, S4): claim was done by the lane → load revision + instance →
 * `getRenderer(type, format)` → render → validate (mime / size / format signature) →
 * `AssetService.createGeneratedArtifactOutputFromBuffer` with the operation-scoped
 * `source_object_id = artifact_render:<tenant>:<op_id>:<format>` and the EvidenceReportService
 * dedupe ladder bySource → ready byChecksum → create (EvidenceReportService.ts:377-428) →
 * `CanonicalArtifactService.sealOutput` / `failOutput` (K2/K5: ready carries all four byte
 * bindings atomically, failed keeps them NULL with the diagnosis in evidence_json) → fenced
 * terminal write → fenced completion-notice delivery.
 *
 * No DB transaction spans the renderer or the storage upload: every seal/finalize is its own
 * short transaction (ppw-103:84-91, DDL header). The claim is re-asserted by fence before any
 * terminal write; losing it means a newer claim owns the row, so this job stops without
 * touching slots or operation state ("skipped"). Slot settlement checks the same fence
 * atomically inside the canonical service transaction.
 */
import { createHash } from 'node:crypto'
import type { Job } from 'bullmq'
import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { env } from '../../config/env'
import { prepareArtifactRenderer } from '../render/index' // Main's wiring registers all adapters
import { getRenderer } from '../render/registry'
import { convertNativePresentationPdf, NativePresentationPdfError } from '../render/nativePresentationPdf'
import { assertPdfSlidePageCount } from '../render/presentationRenderer'
import {
  DECK_PAGE_RASTER_DPI,
  DOCUMENT_PREVIEW_LONG_SIDE_PX,
  deckPageRole,
  rasteriseDeckPages,
  type DeckPageRasterDeps,
  type DeckPageRasterResult,
} from '../render/deckPageRaster'

import { emitDocumentPreviewReady, type EmitPreviewReady } from './previewReadySignal'

import type { ArtifactType, OutputFormat } from '../types'
import type {
  ArtifactCtx,
  ArtifactSealPort,
  RenderInput,
  RenderedBytes,
  RendererAdapter,
} from '../ports'
import { AssetService } from '../../services/AssetService'
import { getVersionByteBindings } from '../../db/repositories/asset'
import {
  ARTIFACT_RENDER_CONTENT_OVERFLOW,
  ARTIFACT_RENDER_MISSING,
  ARTIFACT_RENDER_OUTPUT_INVALID,
  ARTIFACT_RENDER_PAYLOAD_LIMIT,
  ARTIFACT_RENDER_SOURCE_INVALID,
  type ArtifactRenderError,
  type ArtifactRenderExecutorResult,
  type ArtifactRenderJobData,
} from './types'

import { fenceNumber } from './renderPersistence'
import { ArtifactRenderFenceError, decideArtifactRenderRetry } from './renderOutbox'
import { validateRenderedOutput } from './renderValidation'
import type { ArtifactRenderOperationRowShape } from './renderPersistence'
import {
  failArtifactRenderOperation,
  leaseNextArtifactRenderNotice,
  deliverArtifactRenderNotice,
  rescheduleArtifactRenderOperation,
  succeedArtifactRenderOperation,
} from './renderPersistence'
import { projectArtifactSourceJson, canonicalArtifactService } from '../service'

const ALL_OUTPUT_FORMATS = ['svg', 'png', 'pdf', 'docx', 'pptx', 'xlsx'] as const
const PRIMARY_OUTPUT_ROLE = 'primary'
const RENDER_SOURCE_PROVIDER = 'sara'
/** G1 slide-page previews are PNG rasters of the finished deck PDF; one mime, never derived. */
const PAGE_PREVIEW_MIME = 'image/png'

/**
 * The sealed `source_manifest` is NOT what a spec parser consumes. Two layers were added on top
 * of the authored source after the renderers were written:
 *
 * - the creation envelope: `artifactCreateSource` stores documents/presentations as
 *   `{ schema, spec }` (executor/artifactCreate.ts:179-181), while `parseDocumentSpec` and
 *   `parsePresentationSpec` parse the flat `<type>.v1` object `.strict()`-validated (so the
 *   wrapper itself is a SOURCE_INVALID there — the same dispatch bug the viewer had, one layer
 *   down, which is why queued PDF/DOCX/PPTX slots can never seal);
 * - the service-owned `DIGEST_MEMBER` (service.ts:762-764), which the read path strips
 *   (`stripDigest`, service.ts:1187) but nothing stripped on the render path — and `.strict()`
 *   rejects it even after unwrapping.
 *
 * Normalizing once here keeps every adapter's input equal to what `GET /api/artifacts/:ref`
 * shows. Chart/diagram wrapper members (`vega_lite_spec`, `mermaid`) stay untouched — their
 * adapters already tolerate their stored shape, and Demo L01 proves the chart path today.
 */
export function normalizeRenderSource(artifactType: ArtifactType, manifest: unknown): unknown {
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    return manifest
  }
  // Digest-bound metadata must not enter strict spec parsers; legacy authored fields survive.
  const source = projectArtifactSourceJson(manifest as Record<string, unknown>)
  if (artifactType === 'document' || artifactType === 'presentation') {
    const spec = source.spec
    if (typeof spec === 'object' && spec !== null && !Array.isArray(spec)) {
      return { schema: source.schema, ...(spec as Record<string, unknown>) }
    }
  }
  return source
}

export interface ArtifactRenderDeps {
  db: Kysely<Database>
  assets: AssetService
  seal: ArtifactSealPort
  resolveRenderer: (type: ArtifactType, format: OutputFormat) => RendererAdapter | null
  prepareRenderer?: (input: RenderInput, renderer: RendererAdapter) => Promise<RendererAdapter>
  /** Test seam for the G1 slide-page rasteriser; the default shells out to /usr/bin/pdftoppm. */
  loadOutputBytes?: (outputRef: string, ctx: ArtifactCtx) => Promise<{ bytes: Buffer; mime: string }>
  gotenbergUrl?: (tenantId: string) => Promise<string>
  /** Test seam for the non-terminal "preview ready" chat signal (10.28 part 3). */
  emitPreviewReady?: EmitPreviewReady
  rasteriseDeckPages?: (
    pdfBytes: Buffer,
    deps?: DeckPageRasterDeps,
    firstPageOnly?: boolean
  ) => Promise<DeckPageRasterResult>
}

export function createArtifactRenderDeps(db: Kysely<Database>): ArtifactRenderDeps {
  return {
    db,
    assets: new AssetService(db),
    // The S1 singleton is published as `CanonicalArtifactService & ArtifactReadPort &
    // ArtifactSealPort` (service.ts:1200) — no cast, no sibling internals imported.
    seal: canonicalArtifactService,
    resolveRenderer: getRenderer,
    prepareRenderer: prepareArtifactRenderer,
    loadOutputBytes: (outputRef, ctx) => canonicalArtifactService.loadOutputBytes(outputRef, ctx),
    gotenbergUrl: async (tenantId) => {
      const { audioPresentationSettingsService } = await import('../../services/AudioPresentationSettingsService')
      return audioPresentationSettingsService.getGotenbergUrl(tenantId)
    },
  }
}

interface FormatOutcome {
  format: OutputFormat
  ok: boolean
  error?: ArtifactRenderError
  reusedAssetVersion?: boolean
}

/**
 * The renderer's settled fit check refused the layout (`PresentationRenderError`, validator
 * `settled-print-dom-fit`). Read structurally so the worker does not import a renderer.
 */
function contentOverflowDetails(error: unknown): Record<string, unknown> | null {
  if (!error || typeof error !== 'object') return null
  const candidate = error as { code?: unknown; details?: unknown }
  if (candidate.code !== 'VALIDATION_FAILED') return null
  const details = candidate.details
  if (!details || typeof details !== 'object') return null
  return (details as { validator?: unknown }).validator === 'settled-print-dom-fit'
    ? (details as Record<string, unknown>)
    : null
}

export async function executeArtifactRenderJob(
  job: Job<ArtifactRenderJobData>,
  deps: ArtifactRenderDeps
): Promise<ArtifactRenderExecutorResult> {
  const startedAt = Date.now()
  const finish = (
    status: ArtifactRenderExecutorResult['status'],
    error?: string
  ): ArtifactRenderExecutorResult => ({
    success: status !== 'failed',
    item_id: job.data.item_id,
    status,
    duration_ms: Date.now() - startedAt,
    ...(error ? { error } : {}),
  })

  // The queue also carries "Audio → Präsentation" jobs. The run is started inside this worker
  // process and this queue job ends at once, so a long recording never holds a render slot.
  if ((job.data as { item_type?: unknown }).item_type === 'audio_presentation_job') {
    const { acceptAudioPresentationQueueJob } =
      await import('../../services/audio-presentation/audioPresentationRuntime')
    const accepted = await acceptAudioPresentationQueueJob(job.data as never)
    return accepted.started ? finish('succeeded') : finish('skipped', accepted.reason)
  }

  const operation = await loadOperation(deps.db, job)
  if (!operation) return finish('skipped', 'render operation row is gone')
  if (operation.state !== 'running' || fenceNumber(operation.fence) !== job.data.operation_fence) {
    // A newer claim (or a terminal write) owns the row; this job is stale by fencing contract.
    return finish('skipped', `operation is ${operation.state} at fence ${operation.fence}`)
  }

  const formats = parseRequestedFormats(operation.requested_formats_json)
  if (formats === null) {
    return finalizeFailure(
      deps,
      operation,
      job,
      {
        code: ARTIFACT_RENDER_SOURCE_INVALID,
        message: 'requested_formats_json is not an array of 1-5 known output formats.',
        attempt: operation.attempt,
      },
      startedAt
    )
  }

  const instance = await deps.db
    .selectFrom('artifact_instance')
    .selectAll()
    .where('tenant_id', '=', operation.tenant_id)
    .where('id', '=', operation.artifact_id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!instance) {
    return finalizeFailure(
      deps,
      operation,
      job,
      {
        code: ARTIFACT_RENDER_SOURCE_INVALID,
        message: 'the artifact instance is soft-deleted or disappeared',
        attempt: operation.attempt,
      },
      startedAt
    )
  }
  const revision = await deps.db
    .selectFrom('artifact_revision')
    .selectAll()
    .where('tenant_id', '=', operation.tenant_id)
    .where('id', '=', operation.revision_id)
    .executeTakeFirst()
  if (!revision) {
    return finalizeFailure(
      deps,
      operation,
      job,
      {
        code: ARTIFACT_RENDER_SOURCE_INVALID,
        message: 'the artifact revision row disappeared',
        attempt: operation.attempt,
      },
      startedAt
    )
  }

  const ctx: ArtifactCtx = {
    tenant_id: operation.tenant_id,
    owner_user_id: instance.owner_user_id,
    agent_id: operation.created_by_agent_id,
    causative: {
      session_id: operation.causative_session_id,
      run_id: operation.causative_run_id,
      step_id: operation.causative_step_id,
    },
  }

  const sourceBytes = Buffer.byteLength(JSON.stringify(revision.source_manifest ?? {}), 'utf8')
  if (sourceBytes > env.SARA_ARTIFACT_RENDER_MAX_SOURCE_BYTES) {
    return finalizeFailure(
      deps,
      operation,
      job,
      {
        code: ARTIFACT_RENDER_PAYLOAD_LIMIT,
        message: `canonical source payload ${sourceBytes} bytes exceeds ${env.SARA_ARTIFACT_RENDER_MAX_SOURCE_BYTES}`,
        attempt: operation.attempt,
      },
      startedAt
    )
  }

  const outcomes: FormatOutcome[] = []
  try {
    const source = normalizeRenderSource(instance.artifact_type, revision.source_manifest) as { slides?: Array<{ native?: unknown }> } | null
    if (instance.artifact_type === 'presentation' && Array.isArray(source?.slides) && source.slides.some(slide => slide?.native)) {
      outcomes.push(...await renderNativeOutputs(deps, operation, instance, revision, ctx, formats, source.slides.length))
    } else {
      for (const format of formats) {
        outcomes.push(await renderOneFormat(deps, operation, instance, revision, ctx, format))
      }
    }
  } catch (error) {
    if (error instanceof ArtifactRenderFenceError) return finish('skipped', error.message)
    throw error
  }

  const failedOutcome = outcomes.find((outcome) => !outcome.ok)
  const now = new Date()
  if (!failedOutcome) {
    const succeeded = await succeedOperationAndDeliverNotice(deps, operation, job, now)
    if (!succeeded) return finish('skipped', 'terminal write lost the fence')
    return finish('succeeded')
  }

  const retry = decideArtifactRenderRetry({
    attempt: operation.attempt,
    maxAttempts: operation.max_attempts,
    nowMs: now.getTime(),
    nonRetryable: outcomes.some((outcome) => !outcome.ok && outcome.error?.retryable === false),
  })
  if (retry.kind === 'retry') {
    try {
      await rescheduleArtifactRenderOperation(deps.db, {
        tenantId: operation.tenant_id,
        operationId: operation.id,
        expectedFence: fenceNumber(operation.fence),
        now,
        delayMs: retry.delayMs,
      })
    } catch (error) {
      if (error instanceof ArtifactRenderFenceError) {
        return finish('skipped', error.message)
      }
      throw error
    }
    return finish('rescheduled', failedOutcome.error?.message)
  }

  // Last attempt: failed branches into evidence_json, byte columns stay NULL (K5), then the
  // operation goes terminal `failed` and its completion notice drains through the outbox pair.
  try {
    for (const outcome of outcomes) {
      if (outcome.ok) continue
      await deps.seal.failOutput(
        {
          revision_ref: revision.id,
          format: outcome.format,
          role: PRIMARY_OUTPUT_ROLE,
          evidence: {
            ...outcome.error,
            format: outcome.format,
            operation_id: operation.id,
            idempotency_key: operation.idempotency_key,
          },
        },
        ctx,
        { operation_id: operation.id, expected_fence: fenceNumber(operation.fence) }
      )
    }
    await failOperationAndDeliverNotice(
      deps,
      operation,
      job,
      failedOutcome.error ?? {
        code: ARTIFACT_RENDER_OUTPUT_INVALID,
        message: 'render produced no valid output',
        attempt: operation.attempt,
      },
      now
    )
  } catch (error) {
    if (error instanceof ArtifactRenderFenceError) {
      return finish('skipped', error.message)
    }
    throw error
  }
  return finish('failed', failedOutcome.error?.message)
}

/** Native decks convert the actual PPTX once, also for PPTX-only previews. */
async function renderNativeOutputs(
  deps: ArtifactRenderDeps, operation: ArtifactRenderOperationRowShape,
  instance: { id: string; tenant_id: string; owner_user_id: string; public_id: string; artifact_type: ArtifactType; title: string },
  revision: { id: string; source_manifest: unknown; template_pin?: string | null },
  ctx: ArtifactCtx, formats: OutputFormat[], slideCount: number
): Promise<FormatOutcome[]> {
  const renderer = deps.resolveRenderer('presentation', 'pptx')
  if (!renderer) return formats.map(format => ({ format, ok: false, error: {
    code: ARTIFACT_RENDER_MISSING, message: 'The native PowerPoint renderer is unavailable.', attempt: operation.attempt,
  } }))
  const input: RenderInput = { tenantId: operation.tenant_id, artifactType: 'presentation',
    sourceJson: normalizeRenderSource('presentation', revision.source_manifest), format: 'pptx',
    role: PRIMARY_OUTPUT_ROLE, revisionRef: revision.id, owner_user_id: ctx.owner_user_id,
    ...(revision.template_pin ? { templatePin: revision.template_pin } : {}),
  }
  let pptx: RenderedBytes
  try {
    const readyPptx = await deps.db.selectFrom('artifact_output').select(['id', 'state'])
      .where('tenant_id', '=', operation.tenant_id).where('revision_id', '=', revision.id)
      .where('format', '=', 'pptx').where('role', '=', PRIMARY_OUTPUT_ROLE).executeTakeFirst()
    if (readyPptx?.state === 'ready' && deps.loadOutputBytes) {
      const saved = await deps.loadOutputBytes(readyPptx.id, ctx)
      pptx = { buffer: saved.bytes, mime: saved.mime, evidence: {
        engine: 'native-template-real-placeholders', slide_count: slideCount,
      } }
    } else {
      const prepared = deps.prepareRenderer ? await deps.prepareRenderer(input, renderer) : renderer
      pptx = await prepared.render(input)
    }
    const invalid = validateRenderedOutput('pptx', pptx.buffer, pptx.mime, env.SARA_ARTIFACT_RENDER_MAX_OUTPUT_BYTES)
    if (invalid) throw new Error(invalid)
  } catch (error) {
    return formats.map(format => ({ format, ok: false, error: {
      code: ARTIFACT_RENDER_OUTPUT_INVALID, message: error instanceof Error ? error.message : String(error),
      attempt: operation.attempt,
    } }))
  }
  let pdf: RenderedBytes | null = null
  let previews: DeckPageRasterResult
  try {
    const readyPdf = await deps.db.selectFrom('artifact_output').select(['id', 'state'])
      .where('tenant_id', '=', operation.tenant_id).where('revision_id', '=', revision.id)
      .where('format', '=', 'pdf').where('role', '=', PRIMARY_OUTPUT_ROLE).executeTakeFirst()
    let bytes: Buffer
    if (readyPdf?.state === 'ready' && deps.loadOutputBytes) {
      bytes = (await deps.loadOutputBytes(readyPdf.id, ctx)).bytes
    } else {
      const url = deps.gotenbergUrl ? await deps.gotenbergUrl(operation.tenant_id)
        : (await import('../render/nativePresentationPdf')).NATIVE_PRESENTATION_GOTENBERG_DEFAULT_URL
      bytes = await convertNativePresentationPdf(pptx.buffer, url)
    }
    const pageCount = assertPdfSlidePageCount(bytes, slideCount)
    if (pageCount.observedPageCount !== slideCount) throw new NativePresentationPdfError()
    pdf = { buffer: bytes, mime: 'application/pdf', evidence: {
      engine: 'native-pptx-gotenberg-libreoffice', slide_count: slideCount,
      page_count: pageCount.observedPageCount, page_count_check: pageCount.method,
    } }
    previews = await (deps.rasteriseDeckPages ?? rasteriseDeckPages)(bytes)
    if (!previews.failure && previews.pages.length !== slideCount) previews = { pages: [], failure: {
      code: 'DECK_PAGE_RASTER_FAILED', message: 'The slide preview count differs from the finished PDF; no incomplete preview set was registered.',
    } }
  } catch {
    // Never expose response bodies, input bytes, URLs or service errors in persisted evidence.
    previews = { pages: [], failure: { code: 'DECK_PAGE_RASTER_FAILED', message: new NativePresentationPdfError().message } }
  }
  if (!previews.failure) {
    const registered = await registerDeckPageOutputs(deps, operation, instance, revision, ctx, previews.pages)
    if (registered !== slideCount) previews = { pages: [], failure: {
      code: 'DECK_PAGE_RASTER_FAILED', message: 'Some slide previews could not be stored; generate the presentation again to retry.',
    } }
  }
  const previewEvidence = previews.failure ? { native_preview_failure: previews.failure } : {}
  pptx = { ...pptx, evidence: { ...pptx.evidence, ...previewEvidence } }
  const outcomes: FormatOutcome[] = []
  if (formats.includes('pptx')) outcomes.push(await renderOneFormat(deps, operation, instance, revision, ctx, 'pptx', pptx, true))
  if (formats.includes('pdf')) {
    if (pdf) {
      pdf.evidence = { ...pdf.evidence, ...previewEvidence }
      outcomes.push(await renderOneFormat(deps, operation, instance, revision, ctx, 'pdf', pdf, true))
    } else {
      await deps.seal.failOutput({ revision_ref: revision.id, format: 'pdf', role: PRIMARY_OUTPUT_ROLE,
        evidence: { code: 'NATIVE_PRESENTATION_PDF_FAILED', message: new NativePresentationPdfError().message,
          ...previewEvidence, operation_id: operation.id } }, ctx,
        { operation_id: operation.id, expected_fence: fenceNumber(operation.fence) })
      if (!formats.includes('pptx')) outcomes.push(await renderOneFormat(deps, operation, instance, revision, ctx, 'pptx', pptx, true, true))
      // Terminal partial delivery: the failed PDF slot and actual PPTX stay readable; regenerate owns retry.
      outcomes.push({ format: 'pdf', ok: true })
    }
  }
  return outcomes
}

async function renderOneFormat(
  deps: ArtifactRenderDeps,
  operation: ArtifactRenderOperationRowShape,
  instance: {
    id: string
    tenant_id: string
    owner_user_id: string
    public_id: string
    artifact_type: ArtifactType
    title: string
  },
  revision: { id: string; source_manifest: unknown; template_pin?: string | null },
  ctx: ArtifactCtx,
  format: OutputFormat,
  supplied?: RenderedBytes,
  skipRaster = false,
  fallbackPptx = false
): Promise<FormatOutcome> {
  const persistSourceText = async (assetVersionId: string) => {
    if (format !== 'pptx' && format !== 'pdf' && format !== 'docx') return
    if (projectArtifactSourceJson(revision.source_manifest as Record<string, unknown>).schema === 'document.edit.v1') return
    await deps.assets.persistGeneratedArtifactText({
      tenantId: operation.tenant_id,
      ownerUserId: instance.owner_user_id,
      assetVersionId,
      artifactType: instance.artifact_type,
      sourceManifest: revision.source_manifest,
      title: instance.title,
    })
  }
  const slot = await deps.db
    .selectFrom('artifact_output')
    .selectAll()
    .where('tenant_id', '=', operation.tenant_id)
    .where('revision_id', '=', revision.id)
    .where('format', '=', format)
    .where('role', '=', PRIMARY_OUTPUT_ROLE)
    .executeTakeFirst()
  if (slot && slot.state === 'ready' && slot.asset_version_id && slot.byte_sha256) {
    await persistSourceText(slot.asset_version_id)
    // Keep sealed bytes. A native preview retry only refreshes the same slot's diagnosis.
    if (supplied && !fallbackPptx) await deps.seal.sealOutput({
      revision_ref: revision.id, format, role: PRIMARY_OUTPUT_ROLE,
      asset_version_id: slot.asset_version_id, byte_sha256: slot.byte_sha256,
      mime: slot.mime!, size_bytes: Number(slot.size_bytes), evidence: supplied.evidence ?? {},
    }, ctx, { operation_id: operation.id, expected_fence: fenceNumber(operation.fence) })
    return { format, ok: true, reusedAssetVersion: true }
  }

  const manifest = projectArtifactSourceJson(revision.source_manifest as Record<string, unknown>)
  const isEditedDocument = instance.artifact_type === 'document' && manifest.schema === 'document.edit.v1'
  const renderer: RendererAdapter | null = isEditedDocument ? {
    key: 'document-edit-v1', supports: (type, requested) => type === 'document' && requested === format,
    render: async () => {
      if (!manifest.edit || typeof manifest.edit !== 'object') throw new Error('DOCUMENT_EDIT_SOURCE_INVALID')
      let original: { bytes: Buffer; mime: string }
      if (typeof manifest.source_asset === 'string' && format === 'xlsx' && typeof manifest.source_sha256 === 'string') {
        const { TenantAccessService } = await import('../../services/TenantAccessService')
        const access = await new TenantAccessService({ db: deps.db }).resolveTenantContextFresh({ userId: instance.owner_user_id, requestedTenantId: instance.tenant_id })
        const member = access.memberships.find(entry => entry.tenant_id === instance.tenant_id)
        if (!member) throw new Error('DOCUMENT_EDIT_SOURCE_UNAVAILABLE')
        const { readPlaygroundDocument } = await import('../documents/tableService')
        const request = { tenantId: instance.tenant_id, user: { id: instance.owner_user_id }, tenantMemberships: [member] } as unknown as import('fastify').FastifyRequest
        const source = await readPlaygroundDocument(request, manifest.source_asset, ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])
        if (!source || source.mime !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || createHash('sha256').update(source.bytes).digest('hex') !== manifest.source_sha256)
          throw new Error('DOCUMENT_EDIT_SOURCE_CHANGED')
        original = { bytes: source.bytes, mime: source.mime }
      } else {
        if (typeof manifest.source_revision !== 'string' || typeof manifest.source_output !== 'string') throw new Error('DOCUMENT_EDIT_SOURCE_INVALID')
        const source = await canonicalArtifactService.resolve(instance.public_id, ctx, manifest.source_revision)
        const slot = source.current_revision.outputs.find(item => item.id === manifest.source_output && item.format === format && item.state === 'ready')
        if (!slot) throw new Error('DOCUMENT_EDIT_SOURCE_UNAVAILABLE')
        original = await canonicalArtifactService.loadOutputBytes(slot.id, ctx)
      }
      const { editDocumentBytes } = await import('../documents/documentEdit')
      return { buffer: await editDocumentBytes(original.bytes, original.mime, manifest.edit as import('../documents/documentEdit').DocumentEdit), mime: original.mime }
    },
  } : deps.resolveRenderer(instance.artifact_type, format)
  if (!renderer) {
    return {
      format,
      ok: false,
      error: {
        code: ARTIFACT_RENDER_MISSING,
        message: `no registered renderer supports ${instance.artifact_type}->${format}`,
        attempt: operation.attempt,
      },
    }
  }

  // 10.28 phase timings (document pdf only): ms per phase, merged into the pdf slot's existing
  // evidence_json. `claim_to_render_ms` is claim → this point (queue pickup, the worker's lazy
  // import, dependency wiring, source reads); the renderer adds its own Chromium phases.
  const isDocumentPdf = format === 'pdf' && instance.artifact_type === 'document'
  const phaseMs: Record<string, number> = {}
  if (isDocumentPdf && operation.started_at) {
    phaseMs.claim_to_render_ms = Math.max(0, Date.now() - new Date(operation.started_at).getTime())
  }
  const sourceObjectId = `artifact_render:${operation.tenant_id}:${operation.id}:${format}`
  const existingBySource = await deps.assets.findGeneratedAssetBySource({
    tenant_id: operation.tenant_id,
    source: { source_provider: RENDER_SOURCE_PROVIDER, source_object_id: sourceObjectId },
  })
  if (existingBySource) {
    // Replay of an earlier attempt of THIS operation: the bytes already live in the found
    // version, so the seal reads its authoritative bindings back instead of re-rendering
    // (K2: ready requires all four byte bindings — the asset_versions row is their source).
    const bindings = await readAssetVersionBindings(deps.db, operation.tenant_id, existingBySource.asset_version_id)
    if (!bindings) {
      return {
        format,
        ok: false,
        error: {
          code: ARTIFACT_RENDER_OUTPUT_INVALID,
          message: 'deduplicated asset version carries no checksum/size bindings',
          attempt: operation.attempt,
        },
      }
    }
    await persistSourceText(existingBySource.asset_version_id)
    const seal = fallbackPptx ? deps.seal.sealNativeFallbackPptxOutput : deps.seal.sealOutput
    if (!seal) throw new Error('Native PPTX fallback settlement is unavailable.')
    await seal.call(deps.seal,
      {
        revision_ref: revision.id,
        format,
        role: PRIMARY_OUTPUT_ROLE,
        asset_version_id: existingBySource.asset_version_id,
        byte_sha256: bindings.checksum,
        mime: bindings.mime,
        size_bytes: bindings.size_bytes,
        ...(supplied?.evidence ? { evidence: supplied.evidence } : {}),
      },
      ctx,
      { operation_id: operation.id, expected_fence: fenceNumber(operation.fence) }
    )
    return { format, ok: true, reusedAssetVersion: true }
  }

  const renderInput: RenderInput = {
    tenantId: operation.tenant_id,
    artifactType: instance.artifact_type,
    sourceJson: normalizeRenderSource(instance.artifact_type, revision.source_manifest),
    format,
    role: PRIMARY_OUTPUT_ROLE,
    revisionRef: revision.id,
    owner_user_id: ctx.owner_user_id,
    ...(revision.template_pin ? { templatePin: revision.template_pin } : {}),
  }

  let rendered: RenderedBytes
  const renderStartedAt = Date.now()
  try {
    if (supplied) rendered = supplied
    else {
      const prepared = deps.prepareRenderer
        ? await deps.prepareRenderer(renderInput, renderer)
        : renderer
      rendered = await prepared.render(renderInput)
    }
  } catch (error) {
    const overflow = contentOverflowDetails(error)
    return {
      format,
      ok: false,
      error: {
        code: overflow
          ? ARTIFACT_RENDER_CONTENT_OVERFLOW
          : error instanceof Error
            ? error.name
            : ARTIFACT_RENDER_OUTPUT_INVALID,
        message: error instanceof Error ? error.message : String(error),
        attempt: operation.attempt,
        // The layout is measured, not sampled: the same slides overflow on every attempt.
        ...(overflow ? { retryable: false, details: overflow } : {}),
      },
    }
  }

  phaseMs.render_ms = Date.now() - renderStartedAt
  const validationError = validateRenderedOutput(
    format,
    rendered.buffer,
    rendered.mime,
    env.SARA_ARTIFACT_RENDER_MAX_OUTPUT_BYTES
  )
  if (validationError !== null) {
    return {
      format,
      ok: false,
      error: {
        code: ARTIFACT_RENDER_OUTPUT_INVALID,
        message: validationError,
        attempt: operation.attempt,
        // The adapter's diagnosis stays visible even though the bytes are refused.
        ...(rendered.evidence ? { renderer_evidence: rendered.evidence } : {}),
      },
    }
  }

  // G1 slide-page previews: rasterise the FINISHED pdf bytes of a presentation BEFORE the pdf slot
  // seals, so a raster failure can ride into that slot's evidence_json. `artifact_revision` has no
  // evidence column (schema.sql:13145-13170) and the runtime grant on it is SELECT+INSERT only, so
  // the revision's own pdf output slot is the one durable evidence_json this render already owns.
  // Every other artifact type and every other format is untouched — no raster is even attempted.
  // A chat document card shows the first page of the same finished PDF, so a document gets exactly
  // that page under the same `slide-page-001` role (10.28); a presentation keeps every page.
  const rasterStartedAt = Date.now()
  const deckPages: DeckPageRasterResult | null =
    !skipRaster && format === 'pdf' && (instance.artifact_type === 'presentation' || isDocumentPdf)
      ? isDocumentPdf
        ? await (deps.rasteriseDeckPages ?? rasteriseDeckPages)(rendered.buffer, undefined, true)
        : await (deps.rasteriseDeckPages ?? rasteriseDeckPages)(rendered.buffer)
      : null
  if (isDocumentPdf) phaseMs.raster_ms = Date.now() - rasterStartedAt
  // The card stops polling at the receipt's terminal `ready`, which the primary pdf seal settles —
  // so a document's first-page preview is stored and sealed right after raster, BEFORE the primary
  // pdf is uploaded (10.28). A presentation keeps its order (previews after the pdf seal).
  let previewSignal: Promise<void> | null = null
  if (isDocumentPdf && deckPages !== null && deckPages.failure === null) {
    const registeredPreviews = await registerDeckPageOutputs(
      deps, operation, instance, revision, ctx, deckPages.pages, phaseMs
    )
    if (registeredPreviews > 0) {
      // One non-terminal chat signal after the committed PNG seal, overlapping the pdf upload
      // below (awaited before the pdf seal). Never part of the render's success: a missing scope
      // skips silently, any error is logged and swallowed.
      previewSignal = (async () => {
        try {
          await (deps.emitPreviewReady ?? emitDocumentPreviewReady)(deps.db, {
            tenant_id: operation.tenant_id,
            operation_id: operation.id,
            revision_id: revision.id,
            artifact_public_id: instance.public_id,
            causative_session_id: operation.causative_session_id,
            causative_run_id: operation.causative_run_id,
            causative_step_id: operation.causative_step_id,
          })
        } catch {
          console.warn(`[artifact-render] preview-ready signal of operation ${operation.id} was not emitted.`)
        }
      })()
    }
  }
  const pdfAssetStartedAt = Date.now()

  const checksum = createHash('sha256').update(rendered.buffer).digest('hex')
  const filename = `${instance.public_id}-${format}`
  const existingByChecksum = await deps.assets.findGeneratedAssetByChecksum({
    tenant_id: operation.tenant_id,
    filename,
    mime: rendered.mime,
    checksum,
  })
  let bindings: RenderByteBindings
  if (existingByChecksum?.version_status === 'ready') {
    // A byChecksum hit IS this byte digest (the lookup matched the checksum), so the freshly
    // computed bindings are provable without re-reading storage.
    bindings = {
      asset_version_id: existingByChecksum.asset_version_id,
      byte_sha256: checksum,
      mime: rendered.mime,
      size_bytes: rendered.buffer.byteLength,
    }
  } else {
    const created = await deps.assets.createGeneratedArtifactOutputFromBuffer({
      tenant_id: operation.tenant_id,
      owner_id: instance.owner_user_id,
      actor_type: 'system',
      filename,
      mime: rendered.mime,
      bytes: rendered.buffer,
      title: `${instance.title} (${format})`,
      description: `PPW render output ${format}`,
      read_only: true,
      no_ai_usage: false,
      source: { source_provider: RENDER_SOURCE_PROVIDER, source_object_id: sourceObjectId },
    })
    bindings = {
      asset_version_id: created.asset_version_id,
      byte_sha256: created.checksum,
      mime: rendered.mime,
      size_bytes: created.size_bytes,
    }
  }
  await persistSourceText(bindings.asset_version_id)
  if (isDocumentPdf) phaseMs.pdf_asset_ms = Date.now() - pdfAssetStartedAt
  if (previewSignal !== null) await previewSignal
  // Everything measured before this seal rides into the slot's evidence; the pdf seal itself
  // cannot time its own write (the PNG slot and its timings are already committed above).
  const outputEvidence: Record<string, unknown> | undefined = isDocumentPdf
    ? {
        ...(rendered.evidence ?? {}),
        ...(deckPages !== null && deckPages.failure !== null ? { page_raster: deckPages.failure } : {}),
        phase_ms: {
          ...((rendered.evidence?.phase_ms as Record<string, number> | undefined) ?? {}),
          ...phaseMs,
        },
      }
    : deckPages !== null && deckPages.failure !== null
      ? { ...(rendered.evidence ?? {}), page_raster: deckPages.failure }
      : rendered.evidence
  try {
    const seal = fallbackPptx ? deps.seal.sealNativeFallbackPptxOutput : deps.seal.sealOutput
    if (!seal) throw new Error('Native PPTX fallback settlement is unavailable.')
    await seal.call(deps.seal,
      {
        revision_ref: revision.id,
        format,
        role: PRIMARY_OUTPUT_ROLE,
        asset_version_id: bindings.asset_version_id,
        byte_sha256: bindings.byte_sha256,
        mime: bindings.mime,
        size_bytes: Number(bindings.size_bytes),
        // What the renderer states about this file (template pin, page count, validators), plus
        // `page_raster` when the slide previews could not be produced — the deck still succeeds.
        ...(outputEvidence ? { evidence: outputEvidence } : {}),
      },
      ctx,
      { operation_id: operation.id, expected_fence: fenceNumber(operation.fence) }
    )
    if (!isDocumentPdf && deckPages !== null && deckPages.failure === null) {
      await registerDeckPageOutputs(deps, operation, instance, revision, ctx, deckPages.pages)
    }
    return { format, ok: true }
  } catch (error) {
    if (error instanceof ArtifactRenderFenceError) throw error
    return {
      format,
      ok: false,
      error: {
        code: ARTIFACT_RENDER_OUTPUT_INVALID,
        message: `sealing the ${format} slot failed: ${error instanceof Error ? error.message : String(error)}`,
        attempt: operation.attempt,
        ...(rendered.evidence ? { renderer_evidence: rendered.evidence } : {}),
      },
    }
  }
}

/**
 * Registers one `png` output slot per rasterised deck page, role `slide-page-<NNN>` (1-based,
 * zero-padded so lexical order == page order), through the SAME storage path the pdf/pptx outputs
 * use (`AssetService.createGeneratedArtifactOutputFromBuffer`) and the canonical service's
 * settlement — no second asset write path (AGENTS rule 8).
 *
 * A page that cannot be stored or sealed is logged and skipped; it never fails the deck, because
 * the pdf and pptx slots are already sealed ready at this point and a preview is not the product.
 * A lost fence DOES propagate: a newer claim owns the operation, so this job must stop.
 */
async function registerDeckPageOutputs(
  deps: ArtifactRenderDeps,
  operation: ArtifactRenderOperationRowShape,
  instance: { id: string; tenant_id: string; owner_user_id: string; public_id: string; title: string },
  revision: { id: string },
  ctx: ArtifactCtx,
  pages: readonly Buffer[],
  /** Document first page only (10.28): receives `png_asset_ms` / `png_seal_ms` / `png_bytes`. */
  phaseMs?: Record<string, number>
): Promise<number> {
  const sealPage = deps.seal.sealPagePreviewOutput
  // No page-preview settlement wired (older seal port) ⇒ no previews, exactly like a raster failure.
  if (sealPage === undefined) return 0
  const authority = { operation_id: operation.id, expected_fence: fenceNumber(operation.fence) }
  let registered = 0
  for (let index = 0; index < pages.length; index++) {
    const role = deckPageRole(index + 1)
    try {
      const storeStartedAt = Date.now()
      const created = await deps.assets.createGeneratedArtifactOutputFromBuffer({
        tenant_id: operation.tenant_id,
        owner_id: instance.owner_user_id,
        actor_type: 'system',
        filename: `${instance.public_id}-${role}`,
        mime: PAGE_PREVIEW_MIME,
        bytes: pages[index],
        title: `${instance.title} (${role})`,
        description: `PPW slide page preview ${role}`,
        read_only: true,
        no_ai_usage: false,
        source: {
          source_provider: RENDER_SOURCE_PROVIDER,
          source_object_id: `artifact_render:${operation.tenant_id}:${operation.id}:png:${role}`,
        },
      })
      const sealStartedAt = Date.now()
      await sealPage.call(
        deps.seal,
        {
          revision_ref: revision.id,
          role,
          asset_version_id: created.asset_version_id,
          byte_sha256: created.checksum,
          mime: PAGE_PREVIEW_MIME,
          size_bytes: Number(created.size_bytes),
          evidence: {
            page: index + 1,
            page_count: pages.length,
            // A document first page is fitted to the card (long side px), a deck page uses the dpi.
            ...(phaseMs
              ? { long_side_px: DOCUMENT_PREVIEW_LONG_SIDE_PX }
              : { dpi: DECK_PAGE_RASTER_DPI }),
            rasterised_from: 'pdf',
            operation_id: operation.id,
          },
        },
        ctx,
        authority
      )
      registered += 1
      if (phaseMs && index === 0) {
        phaseMs.png_asset_ms = sealStartedAt - storeStartedAt
        phaseMs.png_seal_ms = Date.now() - sealStartedAt
        phaseMs.png_bytes = pages[index].byteLength
      }
    } catch (error) {
      if (error instanceof ArtifactRenderFenceError) throw error
      console.warn(
        `[artifact-render] slide page preview ${role} of operation ${operation.id} was not registered.`
      )
    }
  }
  return registered
}

interface RenderByteBindings {
  asset_version_id: string
  byte_sha256: string
  mime: string
  size_bytes: string | number
}

/**
 * Authoritative byte bindings of an existing asset version (the bySource dedupe hit). A ready
 * seal may only reference checksum/mime/size the storage layer actually observed (K2 atomicity),
 * so these come straight from the `asset_versions` row, never from what a renderer claimed.
 */
async function readAssetVersionBindings(
  db: Kysely<Database>,
  tenantId: string,
  assetVersionId: string
): Promise<{ checksum: string; mime: string; size_bytes: number } | null> {
  const row = await getVersionByteBindings(db, tenantId, assetVersionId)
  if (!row || row.checksum === null || row.size_bytes === null) return null
  return { checksum: row.checksum, mime: row.mime, size_bytes: Number(row.size_bytes) }
}

function parseRequestedFormats(value: unknown): OutputFormat[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) return null
  const formats: OutputFormat[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(ALL_OUTPUT_FORMATS as readonly string[]).includes(entry)) {
      return null
    }
    formats.push(entry as OutputFormat)
  }
  return formats
}

async function loadOperation(
  db: Kysely<Database>,
  job: Job<ArtifactRenderJobData>
): Promise<ArtifactRenderOperationRowShape | null> {
  const row = await db
    .selectFrom('artifact_render_operation')
    .selectAll()
    .where('tenant_id', '=', job.data.tenant_id)
    .where('id', '=', job.data.item_id)
    .executeTakeFirst()
  return row ? (row as unknown as ArtifactRenderOperationRowShape) : null
}

/** Terminal `succeeded` + immediate fenced notice delivery (reclaimable if this dies in between). */
async function succeedOperationAndDeliverNotice(
  deps: ArtifactRenderDeps,
  operation: ArtifactRenderOperationRowShape,
  job: Job<ArtifactRenderJobData>,
  now: Date
): Promise<boolean> {
  try {
    await succeedArtifactRenderOperation(deps.db, {
      tenantId: operation.tenant_id,
      operationId: operation.id,
      expectedFence: fenceNumber(operation.fence),
      now,
    })
  } catch (error) {
    if (error instanceof ArtifactRenderFenceError) return false
    throw error
  }
  await deliverNoticeInline(deps, operation, job, now)
  return true
}

async function finalizeFailure(
  deps: ArtifactRenderDeps,
  operation: ArtifactRenderOperationRowShape,
  job: Job<ArtifactRenderJobData>,
  error: ArtifactRenderError,
  startedAt: number
): Promise<ArtifactRenderExecutorResult> {
  const now = new Date()
  const retry = decideArtifactRenderRetry({
    attempt: operation.attempt,
    maxAttempts: operation.max_attempts,
    nowMs: now.getTime(),
  })
  try {
    if (retry.kind === 'retry') {
      await rescheduleArtifactRenderOperation(deps.db, {
        tenantId: operation.tenant_id,
        operationId: operation.id,
        expectedFence: fenceNumber(operation.fence),
        now,
        delayMs: retry.delayMs,
      })
      return {
        success: true,
        item_id: job.data.item_id,
        status: 'rescheduled',
        duration_ms: Date.now() - startedAt,
        error: error.message,
      }
    }
    await failOperationAndDeliverNotice(deps, operation, job, error, now)
  } catch (fenceOrDbError) {
    if (fenceOrDbError instanceof ArtifactRenderFenceError) {
      return {
        success: true,
        item_id: job.data.item_id,
        status: 'skipped',
        duration_ms: Date.now() - startedAt,
        error: fenceOrDbError.message,
      }
    }
    throw fenceOrDbError
  }
  return {
    success: false,
    item_id: job.data.item_id,
    status: 'failed',
    duration_ms: Date.now() - startedAt,
    error: error.message,
  }
}

async function failOperationAndDeliverNotice(
  deps: ArtifactRenderDeps,
  operation: ArtifactRenderOperationRowShape,
  job: Job<ArtifactRenderJobData>,
  error: ArtifactRenderError,
  now: Date
): Promise<void> {
  await failArtifactRenderOperation(deps.db, {
    tenantId: operation.tenant_id,
    operationId: operation.id,
    expectedFence: fenceNumber(operation.fence),
    now,
    error,
  })
  await deliverNoticeInline(deps, operation, job, now)
}

/**
 * Lease + deliver the completion notice right after the terminal write — the executor-local twin
 * of the resultDelivery flow. If this step dies (or loses the lease), the notice stays pending /
 * reclaimable and the lane's discover sweep drains it later; the terminal state itself is already
 * committed, which is why losing the notice never costs the render.
 */
async function deliverNoticeInline(
  deps: ArtifactRenderDeps,
  operation: ArtifactRenderOperationRowShape,
  job: Job<ArtifactRenderJobData>,
  now: Date
): Promise<void> {
  try {
    const leased = await leaseNextArtifactRenderNotice(deps.db, {
      now,
      leaseOwner: job.data.worker_id,
      leaseDurationMs: env.HEARTBEAT_ARTIFACT_RENDER_NOTICE_LEASE_SECONDS * 1_000,
      tenantId: operation.tenant_id,
      operationId: operation.id,
    })
    if (!leased) return
    await deliverArtifactRenderNotice(deps.db, leased, { now })
  } catch (error) {
    if (error instanceof ArtifactRenderFenceError) {
      console.warn(`[artifact-render] notice lease raced for ${operation.id}: ${error.message}`)
      return
    }
    console.error(`[artifact-render] notice delivery failed for ${operation.id}`, error)
  }
}
