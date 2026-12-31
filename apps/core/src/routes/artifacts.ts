/**
 * Artifact transport API (ppw-103 §8, contract 2 §S9) — the internal HTTP layer the Cards,
 * the private Page viewer and future surfaces read through. Creation stays model-only
 * (`artifact_create` tool, S2); this transport exposes exactly the eight documented endpoints:
 *
 *   GET    /api/artifacts/:ref                      — one revision read {receipt, source_json}
 *   GET    /api/artifacts/:ref/revisions/:rev        — one pinned revision of the artifact
 *   POST   /api/artifacts/:ref/outputs               — export of an EXACT revision (no new source copy)
 *   GET    /api/artifact-operations/:id              — durable render operation
 *   POST   /api/artifact-operations/:id/cancel       — fenced cancel (queued|running only)
 *   POST   /api/artifact-operations/:id/retry        — fenced retry; succeeded => RETRY_NOT_ALLOWED
 *   GET    /api/artifact-outputs/:id/content         — authorized bytes, safe MIME + attachment disposition
 *   DELETE /api/artifacts/:ref                       — governed tombstone via S1.retire
 *
 * Owner scoping is NEVER taken from body or query fields: the trusted principal comes from
 * `requireAuth` (`request.tenantId` / `request.user.id`), the handler builds the ArtifactCtx, and
 * the database-tenant-route scope (server.ts registers `registerDatabaseTenantRouteScope`) runs
 * every query under RLS `app_current_user_id()` — a non-owner sees the identical neutral denial
 * (L06 J7). Receipt vocabulary is the K5 projection map, derived here only from DB values.
 *
 * Route wiring follows the `routes/tasks.ts` precedent: one plugin function with injectable
 * dependencies (authenticate override + service seams), a scoped `setErrorHandler`, and stable
 * error envelopes; registered in server.ts with `prefix: ''` like `assetRoutes`.
 */

import { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { ArtifactError } from '../artifacts/types'
import type {
  ArtifactErrorCode,
  ArtifactReceipt,
  ArtifactReadCoverage,
  ArtifactType,
  OutputFormat,
  ReceiptState,
} from '../artifacts/types'
import type {
  ArtifactCtx,
  ArtifactInstanceView,
  ArtifactReadPort,
  DbOutputState,
} from '../artifacts/ports'
import { canonicalArtifactService, projectArtifactReadCoverage, projectArtifactSourceJson, SUPPORTED_OUTPUT_FORMATS } from '../artifacts/service'
import type {
  ArtifactPagesStore,
  PagesRenderOperationRow,
  RevisionWithInstance,
} from '../artifacts/pages/store'
import { createArtifactPagesStore } from '../artifacts/pages/store'

/**
 * S1 adds `retire` on top of the read seam (tombstone keeps its DDL knowledge in S1). The union
 * return matches both landed shapes the service has carried (void-only, or the retired view);
 * the route echoes the canonical public id when the port hands one back, the caller's own ref
 * otherwise — neither answer reveals anything beyond what the caller already addressed.
 */
export interface ArtifactTransportPort extends ArtifactReadPort {
  retire(artifactRef: string, ctx: ArtifactCtx): Promise<ArtifactInstanceView | void>
}

export interface ArtifactRouteOptions {
  artifacts?: ArtifactTransportPort
  store?: ArtifactPagesStore
  authenticate?: typeof requireAuth
}

/** Revision/operation/output references are lowercase uuid primary keys (identity-contract correction 2026-09-28). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The service manifest's reserved digest member; projected reads never echo it (S1 view parity). */

/**
 * The Content-Type allowlist for served outputs: the response mime is ALWAYS the canonical type
 * of the slot format, so a stored mime can never steer the browser (the seal's contract is that
 * it matches this table anyway — divergence is neutralized, not trusted).
 */
const MIME_BY_FORMAT: Readonly<Record<OutputFormat, string>> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const ROUTE_ERROR_STATUS_BY_CODE: Readonly<Record<ArtifactErrorCode, number>> = {
  OWNER_CONTEXT_REQUIRED: 403,
  SOURCE_INVALID: 400,
  TYPE_DISABLED: 403,
  OUTPUT_UNSUPPORTED: 400,
  REFERENCE_NOT_ACCESSIBLE: 404,
  SOURCE_VERSION_CONFLICT: 409,
  PAYLOAD_LIMIT: 413,
  IDEMPOTENCY_CONFLICT: 409,
}

function artifactErrorEnvelope(code: string, message: string, traceId?: string, retryable = false) {
  return {
    error: { code, message, retryable },
    ...(traceId ? { trace_id: traceId } : {}),
  }
}

const outputFormatSchema = z.enum(['svg', 'png', 'pdf', 'docx', 'pptx'])

const outputsRequestSchema = z
  .object({
    revision_ref: z.string().regex(UUID_PATTERN, 'revision_ref must be the revision uuid'),
    formats: z
      .array(outputFormatSchema)
      .min(1, 'At least one format must be requested')
      .max(5, 'At most 5 formats may be requested (DDL requested_formats_json cardinality)')
      .transform((formats) => [...new Set(formats)]),
  })
  .strict()

const uuidParamSchema = z.string().regex(UUID_PATTERN)

/** Trusted principal -> ArtifactCtx; the HTTP surface is always a user, never an agent fallback. */
function requestArtifactCtx(request: FastifyRequest): ArtifactCtx {
  return {
    tenant_id: request.tenantId!,
    owner_user_id: request.user!.id,
    agent_id: null,
  }
}

/** KORRIGTUR K1/K5: DB slot state -> receipt vocabulary; `rendering` only under a running operation. */
function projectSlotState(
  dbState: DbOutputState,
  operationRunning: boolean
): ArtifactReceipt['outputs'][number]['state'] {
  switch (dbState) {
    case 'pending':
      return operationRunning ? 'rendering' : 'queued'
    case 'ready':
      return 'ready'
    case 'failed':
      return 'failed'
    case 'retired':
      return 'cancelled'
  }
}

/** KORRIGTUR K5: operation state + slot set -> receipt.state; `partial`/`rendering` stay derived values. */
function projectOperationState(
  operation: PagesRenderOperationRow | null,
  slots: ReadonlyArray<{ state: DbOutputState }>
): ReceiptState {
  if (!operation) {
    // No render request behind the revision: ready when nothing awaits bytes.
    if (slots.every((slot) => slot.state === 'ready')) return 'ready'
    if (slots.some((slot) => slot.state === 'pending')) return 'queued'
    if (slots.some((slot) => slot.state === 'failed')) {
      return slots.some((slot) => slot.state === 'ready') ? 'partial' : 'failed'
    }
    return 'cancelled'
  }
  switch (operation.state) {
    case 'queued':
      return 'queued'
    case 'running':
      return 'rendering'
    case 'succeeded':
      return slots.every((slot) => slot.state === 'ready') ? 'ready' : 'partial'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
  }
}

/**
 * The output-slot columns a receipt projects. `role` and `size_bytes` are optional because the
 * store rows carry them (`PagesOutputRow`, `ArtifactOutputSlot`) while a caller that read a narrower
 * projection simply contributes neither — the receipt then omits them instead of inventing a value.
 */
type ReceiptSlotRow = ReadonlyArray<{
  id: string
  format: OutputFormat
  state: DbOutputState
  role?: string
  /** bigint column: the pages store selects it as a decimal string, the service view as a number. */
  size_bytes?: string | number | null
  native_preview_failure?: boolean
  evidence_json?: Record<string, unknown>
}>

/** `artifact_output.size_bytes` is bigint; project it as the number a browser can format. */
function receiptSizeBytes(value: string | number | null): number | null {
  if (value === null) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function buildReceipt(input: {
  artifactRef: string
  revisionRef: string
  operation: PagesRenderOperationRow | null
  slots: ReceiptSlotRow
  coverage?: ArtifactReadCoverage
}): ArtifactReceipt {
  const operationRunning = input.operation?.state === 'running'
  return {
    artifact_ref: input.artifactRef,
    revision_ref: input.revisionRef,
    operation_ref: input.operation?.id ?? null,
    coverage: input.coverage ?? projectArtifactReadCoverage({}),
    state: projectOperationState(input.operation, input.slots),
    outputs: input.slots.map((slot) => ({
      format: slot.format,
      state: projectSlotState(slot.state, operationRunning),
      // artifact_output has no public id: the slot uuid IS the output_ref the content endpoint addresses.
      output_ref: slot.id,
      /* The stored role and byte size, projected through rather than dropped: a deck's ten page
         rasters are indistinguishable without `slide-page-<NNN>`, and a viewer that cannot tell a
         page image from a deck file silently shows no slide at all. Both stay optional. */
      ...(slot.role === undefined || slot.role === '' ? {} : { role: slot.role }),
      ...(slot.size_bytes === undefined ? {} : { size_bytes: receiptSizeBytes(slot.size_bytes) }),
    })),
    warnings: input.slots.some(slot => (slot.native_preview_failure || slot.evidence_json?.native_preview_failure) &&
      (!input.operation || input.operation.requested_formats_json.includes(slot.format)))
      ? [{ code: 'NATIVE_PRESENTATION_PREVIEW_FAILED', message: 'The slide previews could not be created. Generate the presentation again to retry.' }] : [],
  }
}

/** Source JSON remains authored content; operational metadata is receipt-only. */
function projectSourceJson(manifest: Record<string, unknown>): Record<string, unknown> {
  return projectArtifactSourceJson(manifest)
}

/** Legacy filename must be printable ASCII; filename* carries the original Unicode title. */
function contentDispositionFilename(title: string): string {
  return title.replace(/[^\x20-\x7E]|["\\]/g, '_') || 'artifact'
}

function formatsEqual(a: readonly OutputFormat[], b: readonly OutputFormat[]): boolean {
  const left = [...new Set(a)].sort()
  const right = [...new Set(b)].sort()
  return left.length === right.length && left.every((format, index) => format === right[index])
}

/**
 * ppw-103 §2 format table via S1's single source: refuse unsupported formats with the explicit
 * code, never a silently missing output. `page` has no file exports at all.
 */
function assertFormatsSupported(
  artifactType: ArtifactType,
  formats: readonly OutputFormat[]
): void {
  const supported = SUPPORTED_OUTPUT_FORMATS[artifactType]
  const unsupported = formats.filter((format) => !supported.includes(format))
  if (unsupported.length > 0) {
    throw new ArtifactError(
      'OUTPUT_UNSUPPORTED',
      `Type ${artifactType} does not export ${unsupported.join(', ')}; supported: ${supported.join(', ') || 'none (viewer-only type)'}.`,
      { artifact_type: artifactType, unsupported_formats: unsupported }
    )
  }
}

function parseRequestedFormats(operation: PagesRenderOperationRow): OutputFormat[] {
  const parsed = z.array(outputFormatSchema).safeParse(operation.requested_formats_json)
  return parsed.success ? parsed.data : []
}

function projectOperation(
  operation: PagesRenderOperationRow,
  instancePublicId: string,
  slots: ReceiptSlotRow,
  coverage: ArtifactReadCoverage
): Record<string, unknown> {
  return {
    operation_ref: operation.id,
    artifact_ref: instancePublicId,
    revision_ref: operation.revision_id,
    // DB operation vocabulary; the receipt projection is the K5-derived companion.
    state: operation.state,
    receipt: buildReceipt({
      artifactRef: instancePublicId,
      revisionRef: operation.revision_id,
      operation,
      slots,
      coverage,
    }),
    requested_formats: parseRequestedFormats(operation),
    attempt: operation.attempt,
    max_attempts: operation.max_attempts,
    next_attempt_at: operation.next_attempt_at,
    outbox_state: operation.outbox_state,
    blocked_reason: operation.blocked_reason,
    last_error: operation.last_error,
    created_at: operation.created_at,
    started_at: operation.started_at,
    completed_at: operation.completed_at,
    updated_at: operation.updated_at,
  }
}

class RouteOperationError extends OperationError {
  constructor(message: string, code: string, statusCode: 404 | 409 | 400) {
    super(message, code, statusCode)
    this.name = 'RouteOperationError'
  }
}

function revisionUuidParam(raw: string): string {
  // Revisions, operations and output slots are addressed by their uuid primary keys; anything
  // else is a shape failure before touching the database (and identical for foreign callers anyway).
  return uuidParamSchema.parse(raw.trim())
}

function viewRead(
  view: ArtifactInstanceView,
  operation: PagesRenderOperationRow | null
): Record<string, unknown> {
  const receipt = buildReceipt({
    artifactRef: view.public_id,
    revisionRef: view.current_revision.id,
    operation,
    slots: view.current_revision.outputs,
    coverage: view.current_revision.read_coverage,
  })
  return {
    receipt,
    source_json: view.current_revision.source_json,
    instance: {
      artifact_ref: view.public_id,
      artifact_type: view.artifact_type,
      title: view.title,
      summary: view.summary,
    },
    revision: {
      revision_ref: view.current_revision.id,
      requested_outputs: operation?.requested_formats_json,
      revision_number: view.current_revision.revision_number,
      source_kind: view.current_revision.source_kind,
      source_schema_version: view.current_revision.source_schema_version,
      ...(presentationOutputCapability(view.current_revision.source_json) ? {
        output_capability: presentationOutputCapability(view.current_revision.source_json),
      } : {}),
    },
  }
}

function presentationOutputCapability(source: unknown) {
  const value = source as { spec?: { output_capability?: unknown }; output_capability?: unknown } | null
  return value?.spec?.output_capability ?? value?.output_capability
}

function revisionRead(
  found: RevisionWithInstance,
  slots: ReceiptSlotRow,
  operation: PagesRenderOperationRow | null
): Record<string, unknown> {
  const receipt = buildReceipt({
    artifactRef: found.instance.public_id,
    revisionRef: found.revision.id,
    operation,
    slots,
    coverage: projectArtifactReadCoverage(found.revision.source_manifest),
  })
  return {
    receipt,
    source_json: projectSourceJson(found.revision.source_manifest),
    instance: {
      artifact_ref: found.instance.public_id,
      artifact_type: found.instance.artifact_type,
      title: found.instance.title,
      summary: found.instance.summary,
    },
    revision: {
      revision_ref: found.revision.id,
      requested_outputs: operation?.requested_formats_json,
      revision_number: found.revision.revision_number,
      source_kind: found.revision.source_kind,
      source_schema_version: found.revision.source_schema_version,
      /* The stored pin (`<key>@<version>`) is the revision's own immutable statement of what it was
         built with; the card's template line reads it instead of a live job's current template. */
      template_pin: found.revision.template_pin,
      ...(presentationOutputCapability(projectSourceJson(found.revision.source_manifest)) ? {
        output_capability: presentationOutputCapability(projectSourceJson(found.revision.source_manifest)),
      } : {}),
      /* The revision's own stored creation time, for a details list that names when this version
         was built rather than leaving the reader without one. Additive to the documented read. */
      created_at: found.revision.created_at,
    },
  }
}

function readIdempotencyKey(request: FastifyRequest): string {
  const header = request.headers['idempotency-key']
  const value = Array.isArray(header) ? header[0] : header
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (trimmed.length === 0 || trimmed.length > 256) {
    throw new ArtifactError(
      'SOURCE_INVALID',
      'POST outputs requires an Idempotency-Key header of 1..256 characters (ppw-103 §6: the operation identity is transport-owned).'
    )
  }
  return trimmed
}

async function resolveRevisionUnderArtifact(
  ctx: ArtifactCtx,
  view: ArtifactInstanceView,
  revisionRef: string,
  store: ArtifactPagesStore
): Promise<string> {
  if (view.current_revision.id === revisionRef || view.current_revision.public_id === revisionRef) {
    return view.current_revision.id
  }
  const member = await store.findOwnedRevision(ctx.tenant_id, view.id, revisionRef)
  if (!member) {
    throw new ArtifactError(
      'REFERENCE_NOT_ACCESSIBLE',
      'The pinned revision does not resolve under this artifact for this owner.'
    )
  }
  return member.id
}

/** Replay iff the stored request is the same work (revision + format SET); else the 103 §6 conflict. */
function assertReplayOrConflict(
  existing: PagesRenderOperationRow,
  revisionId: string,
  formats: readonly OutputFormat[]
): void {
  if (
    existing.revision_id === revisionId &&
    formatsEqual(parseRequestedFormats(existing), formats)
  ) {
    return
  }
  throw new ArtifactError(
    'IDEMPOTENCY_CONFLICT',
    'The Idempotency-Key is bound to a different export request for this tenant; use a fresh key for changed work.',
    { idempotency_key: existing.idempotency_key }
  )
}

async function outputsResponse(
  ctx: ArtifactCtx,
  store: ArtifactPagesStore,
  operation: PagesRenderOperationRow,
  artifactRef: string
): Promise<Record<string, unknown>> {
  const slots = await store.listOutputSlots(ctx.tenant_id, operation.revision_id)
  return {
    operation_ref: operation.id,
    receipt: buildReceipt({
      artifactRef,
      revisionRef: operation.revision_id,
      operation,
      slots,
      coverage: await storedRevisionCoverage(ctx, store, operation.revision_id),
    }),
  }
}

async function storedRevisionCoverage(
  ctx: ArtifactCtx,
  store: ArtifactPagesStore,
  revisionRef: string
): Promise<ArtifactReadCoverage> {
  const found = await store.findRevisionWithInstance(ctx.tenant_id, revisionRef)
  return projectArtifactReadCoverage(found?.revision.source_manifest ?? {})
}

export async function artifactRoutes(fastify: FastifyInstance, options: ArtifactRouteOptions = {}) {
  const artifacts: ArtifactTransportPort = options.artifacts ?? canonicalArtifactService
  const store = options.store ?? createArtifactPagesStore()

  // Deliver the already sealed first page with the authorized document read. The same byte port
  // as /content retains its owner-chain/checksum checks; this never renders or exposes a raw URL.
  const withDocumentPreview = async (read: Record<string, unknown>, ctx: ArtifactCtx) => {
    if ((read.instance as { artifact_type?: string }).artifact_type !== 'document') return read
    const receipt = read.receipt as ArtifactReceipt
    const page = receipt.outputs.find(
      (slot) => slot.format === 'png' && slot.role === 'slide-page-001' &&
        slot.state === 'ready' && slot.output_ref !== null
    )
    if (!page?.output_ref) return read
    try {
      const served = await artifacts.loadOutputBytes(page.output_ref, ctx)
      const bytes = Buffer.from(served.bytes)
      if (served.mime !== 'image/png' ||
        !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        throw new Error('Sealed document preview is not a PNG.')
      }
      return {
        ...read,
        document_preview: {
          output_ref: page.output_ref,
          mime_type: 'image/png',
          data_url: `data:image/png;base64,${bytes.toString('base64')}`,
        },
      }
    } catch (error) {
      // A missing preview must not hide the readable document/PDF. No refused bytes are returned;
      // the existing authenticated output reader remains the browser's explicit fallback.
      fastify.log.warn({ err: error }, 'Saved document preview unavailable; keeping output fallback')
      return read
    }
  }
  const authenticate = options.authenticate ?? requireAuth

  fastify.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply
        .status(400)
        .send(artifactErrorEnvelope('INVALID_REQUEST', 'Invalid artifact request', request.id))
    }
    if (error instanceof ArtifactError) {
      return reply
        .status(ROUTE_ERROR_STATUS_BY_CODE[error.code])
        .send(artifactErrorEnvelope(error.code, error.message, request.id))
    }
    if (error instanceof OperationError) {
      return reply
        .status(error.statusCode)
        .send(artifactErrorEnvelope(error.code, error.message, request.id, error.statusCode >= 500))
    }
    return reply
      .status(500)
      .send(
        artifactErrorEnvelope(
          'ARTIFACT_REQUEST_FAILED',
          'Artifact request failed',
          request.id,
          true
        )
      )
  })

  // -- GET /api/artifacts/:ref -------------------------------------------------------------
  // A revision uuid reads THAT revision (this is what the S3 viewer and each Page section read
  // fetch); any other reference resolves through the port to the artifact's current revision.
  fastify.get<{ Params: { ref: string } }>(
    '/api/artifacts/:ref',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      reply.header('Cache-Control', 'private, no-store')
      const ref = request.params.ref.trim()
      if (ref.length === 0) {
        throw new ArtifactError('REFERENCE_NOT_ACCESSIBLE', 'The artifact reference is empty.')
      }

      if (UUID_PATTERN.test(ref)) {
        const byRevision = await store.findRevisionWithInstance(ctx.tenant_id, ref)
        if (byRevision && byRevision.instance.deleted_at === null) {
          const slots = await store.listOutputSlots(ctx.tenant_id, byRevision.revision.id)
          const operation = await store.findLatestOperationForRevision(
            ctx.tenant_id,
            byRevision.revision.id
          )
          return reply.send(await withDocumentPreview(revisionRead(byRevision, slots, operation), ctx))
        }
        // Fall through: a bare uuid may equally be the instance row uuid, which resolve answers.
      }

      const view = await artifacts.resolve(ref, ctx)
      const operation = await store.findLatestOperationForRevision(
        ctx.tenant_id,
        view.current_revision.id
      )
      return reply.send(await withDocumentPreview(viewRead(view, operation), ctx))
    }
  )

  // -- GET /api/artifacts/:ref/revisions/:rev ----------------------------------------------
  fastify.get<{ Params: { ref: string; rev: string } }>(
    '/api/artifacts/:ref/revisions/:rev',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      reply.header('Cache-Control', 'private, no-store')
      const rev = revisionUuidParam(request.params.rev)
      // Ownership of the artifact is the port's decision, with the neutral denial semantics;
      // the tenant filter below is defense in depth, not the scoping mechanism.
      const view = await artifacts.resolve(request.params.ref.trim(), ctx)

      if (view.current_revision.id === rev || view.current_revision.public_id === rev) {
        const operation = await store.findLatestOperationForRevision(ctx.tenant_id, rev)
        return reply.send(await withDocumentPreview(viewRead(view, operation), ctx))
      }

      const historical = await store.findRevisionWithInstance(ctx.tenant_id, rev)
      if (!historical || historical.revision.artifact_id !== view.id) {
        // Same neutral error as any inaccessible reference — no existence leak for foreign uuids.
        throw new ArtifactError(
          'REFERENCE_NOT_ACCESSIBLE',
          'The pinned revision does not resolve under this artifact for this owner.'
        )
      }
      const slots = await store.listOutputSlots(ctx.tenant_id, rev)
      const operation = await store.findLatestOperationForRevision(ctx.tenant_id, rev)
      return reply.send(await withDocumentPreview(revisionRead(historical, slots, operation), ctx))
    }
  )

  // -- POST /api/artifacts/:ref/outputs ----------------------------------------------------
  // Export of an EXACT revision: one durable operation + pending slots, nothing else. The
  // request half of the row (formats, idempotency key, causal refs) is immutable by DDL grants;
  // replay/conflict reads the stored request itself, no second fingerprint truth (ppw-103 §6).
  fastify.post<{ Params: { ref: string }; Body: unknown }>(
    '/api/artifacts/:ref/outputs',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      const idempotencyKey = readIdempotencyKey(request)
      const body = outputsRequestSchema.parse(request.body)

      const view = await artifacts.resolve(request.params.ref.trim(), ctx)
      assertFormatsSupported(view.artifact_type, body.formats)

      const revisionId = await resolveRevisionUnderArtifact(ctx, view, body.revision_ref, store)

      const existing = await store.findOperationByIdempotencyKey(ctx.tenant_id, idempotencyKey)
      if (existing) {
        assertReplayOrConflict(existing, revisionId, body.formats)
        return reply.status(200).send(await outputsResponse(ctx, store, existing, view.public_id))
      }

      const inserted = await store.insertRenderRequest({
        tenant_id: ctx.tenant_id,
        artifact_id: view.id,
        revision_id: revisionId,
        formats: body.formats,
        idempotency_key: idempotencyKey,
        created_by_user_id: ctx.owner_user_id!,
        created_by_agent_id: null,
        causative: { session_id: null, run_id: null, step_id: null },
      })
      if (inserted.kind === 'conflict') {
        assertReplayOrConflict(inserted.existing, revisionId, body.formats)
        return reply
          .status(200)
          .send(await outputsResponse(ctx, store, inserted.existing, view.public_id))
      }

      const operation = await store.findOperationByIdempotencyKey(ctx.tenant_id, idempotencyKey)
      if (!operation) {
        throw new RouteOperationError(
          'The render request was accepted but its operation row is not readable yet.',
          'ARTIFACT_REQUEST_FAILED',
          404
        )
      }
      return reply.status(202).send(await outputsResponse(ctx, store, operation, view.public_id))
    }
  )

  // -- GET /api/artifact-operations/:id ----------------------------------------------------
  fastify.get<{ Params: { id: string } }>(
    '/api/artifact-operations/:id',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      const found = await store.findOperationWithInstance(
        ctx.tenant_id,
        revisionUuidParam(request.params.id)
      )
      if (!found) {
        throw new RouteOperationError('Operation not found', 'OPERATION_NOT_FOUND', 404)
      }
      const slots = await store.listOutputSlots(ctx.tenant_id, found.operation.revision_id)
      return reply.send(projectOperation(
        found.operation, found.instance.public_id, slots,
        await storedRevisionCoverage(ctx, store, found.operation.revision_id)
      ))
    }
  )

  // -- POST /api/artifact-operations/:id/cancel ---------------------------------------------
  // Fenced by the CAS discipline: the UPDATE fires only while the row still sits in a
  // non-terminal state and always advances the fence; a racing worker sees its fence lost.
  fastify.post<{ Params: { id: string } }>(
    '/api/artifact-operations/:id/cancel',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      const id = revisionUuidParam(request.params.id)
      const outcome = await store.cancelOperation(ctx.tenant_id, id)
      if (!outcome) {
        throw new RouteOperationError('Operation not found', 'OPERATION_NOT_FOUND', 404)
      }
      if (outcome.state !== 'cancelled') {
        throw new RouteOperationError(
          `Operation is ${outcome.state}; only queued or running work can be cancelled.`,
          'OPERATION_NOT_CANCELLABLE',
          409
        )
      }
      // cancelled result — fresh transition or idempotent replay of an already-cancelled row.
      const found = await store.findOperationWithInstance(ctx.tenant_id, id)
      if (!found) {
        throw new RouteOperationError('Operation not found', 'OPERATION_NOT_FOUND', 404)
      }
      const slots = await store.listOutputSlots(ctx.tenant_id, found.operation.revision_id)
      return reply.send(projectOperation(
        found.operation, found.instance.public_id, slots,
        await storedRevisionCoverage(ctx, store, found.operation.revision_id)
      ))
    }
  )

  // -- POST /api/artifact-operations/:id/retry -----------------------------------------------
  fastify.post<{ Params: { id: string } }>(
    '/api/artifact-operations/:id/retry',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      const id = revisionUuidParam(request.params.id)
      const outcome = await store.retryOperation(ctx.tenant_id, id)
      if (!outcome) {
        throw new RouteOperationError('Operation not found', 'OPERATION_NOT_FOUND', 404)
      }
      if (outcome.state !== 'queued') {
        // succeeded is final; running/queued mid-flight cannot be restarted (103 §5, §6).
        throw new RouteOperationError(
          `Operation is ${outcome.state}; succeeded work is final and in-flight work cannot be retried.`,
          'RETRY_NOT_ALLOWED',
          409
        )
      }
      const found = await store.findOperationWithInstance(ctx.tenant_id, id)
      if (!found) {
        throw new RouteOperationError('Operation not found', 'OPERATION_NOT_FOUND', 404)
      }
      const slots = await store.listOutputSlots(ctx.tenant_id, found.operation.revision_id)
      return reply.send(projectOperation(
        found.operation, found.instance.public_id, slots,
        await storedRevisionCoverage(ctx, store, found.operation.revision_id)
      ))
    }
  )

  // -- GET /api/artifact-outputs/:id/content -------------------------------------------------
  // Authorized served bytes: the row read is RLS-scoped, the byte fetch goes through the S1
  // port (ready-slot + owner-chain + sha256/checksum verification), the response pins the
  // canonical format mime and an attachment disposition sanitized like the assets precedent
  // (`/api/assets/:id/file`, routes/assets.ts:721-751).
  fastify.get<{ Params: { id: string } }>(
    '/api/artifact-outputs/:id/content',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      const found = await store.findOutputWithParents(
        ctx.tenant_id,
        revisionUuidParam(request.params.id)
      )
      if (!found) {
        throw new RouteOperationError('Output not found', 'OUTPUT_NOT_FOUND', 404)
      }
      if (found.output.state !== 'ready' || found.output.asset_version_id === null) {
        throw new RouteOperationError(
          `Output slot is ${found.output.state}; only sealed outputs serve bytes.`,
          'OUTPUT_NOT_READY',
          409
        )
      }
      // Main's binding port shape: {bytes, mime, size_bytes} (ports.ts ArtifactOutputBytes).
      const served = await artifacts.loadOutputBytes(found.output.id, ctx)

      // The response pins the canonical format mime; the stored/transport mime can only confirm.
      const mime = MIME_BY_FORMAT[found.output.format]
      const filename = `${contentDispositionFilename(found.instance.title)}.${found.output.format}`
      const encodedTitle = encodeURIComponent(found.instance.title).replace(
        /['()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
      )
      reply
        .header('Content-Type', mime)
        .header(
          'Content-Disposition',
          `attachment; filename="${filename}"; filename*=UTF-8''${encodedTitle}.${found.output.format}`
        )
        .header('Cache-Control', 'private, no-store')
        .header('Content-Length', String(served.size_bytes))
      return reply.send(served.bytes)
    }
  )

  // -- DELETE /api/artifacts/:ref -------------------------------------------------------------
  // Governed tombstone: S1.retire owns the deleted_at write (owner/tenant-scoped; a foreign,
  // unknown or already-retired ref answers the identical REFERENCE_NOT_ACCESSIBLE). The route
  // holds no direct UPDATE on artifact_instance.
  fastify.delete<{ Params: { ref: string } }>(
    '/api/artifacts/:ref',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const ctx = requestArtifactCtx(request)
      const ref = request.params.ref.trim()
      const retired = await artifacts.retire(ref, ctx)
      return reply.send({
        artifact_ref: typeof retired === 'object' && retired !== null ? retired.public_id : ref,
        state: 'retired',
      })
    }
  )

  return fastify
}

/** Test/assembly seam mirroring `taskBoardRoutesWithDependencies`. */
export const artifactRoutesWithDependencies =
  (options: ArtifactRouteOptions) => (fastify: FastifyInstance) =>
    artifactRoutes(fastify, options)
