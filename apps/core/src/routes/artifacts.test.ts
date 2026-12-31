/**
 * Artifact transport route contract (ppw-103 §8) over the established fastify-inject pattern
 * (`routes/__tests__/tasks-actor-attribution.test.ts`): a real Fastify instance with the route
 * plugin, an injected authenticate that only admits bearer requests, and fake seams for the S1
 * port and the S9 store. Proven: transport authorization before any port call; K5 receipt
 * projection; idempotent replay vs. IDEMPOTENCY_CONFLICT; RETRY_NOT_ALLOWED on succeeded;
 * sealed-only content with sanitized attachment headers; tombstone via S1.retire; neutral 404.
 */

import { validateHeaderValue } from 'node:http'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyRequest } from 'fastify'
import type { ArtifactCtx, ArtifactInstanceView, ArtifactOutputSlot } from '../artifacts/ports'
import { ArtifactError } from '../artifacts/types'
import type { OutputFormat } from '../artifacts/types'
import { OperationError } from '../utils/errors'
import type { ArtifactPagesStore, PagesRenderOperationRow } from '../artifacts/pages/store'
import { artifactRoutesWithDependencies } from './artifacts'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../artifacts/service', async (importOriginal) => ({
  projectArtifactReadCoverage: (await importOriginal<typeof import('../artifacts/service')>()).projectArtifactReadCoverage,
  projectArtifactSourceJson: (await importOriginal<typeof import('../artifacts/service')>()).projectArtifactSourceJson,
  canonicalArtifactService: {},
  SUPPORTED_OUTPUT_FORMATS: {
    chart: ['svg', 'png'],
    diagram: ['svg', 'png'],
    document: ['pdf', 'docx'],
    presentation: ['pdf', 'pptx'],
    page: [],
  } as Record<string, readonly OutputFormat[]>,
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const OWNER = '33333333-3333-4333-8333-333333333333'
const ARTIFACT_REF = 'art_chart0000000000000000000a'
const REVISION = '44444444-4444-4444-8444-444444444444'
const OPERATION = '55555555-5555-4555-8555-555555555555'
const OUTPUT = '66666666-6666-4666-8666-666666666666'
const ASSET_VERSION = '88888888-8888-4888-8888-888888888888'

function readySlot(): ArtifactOutputSlot {
  return {
    id: OUTPUT,
    format: 'svg',
    role: 'primary',
    state: 'ready',
    asset_version_id: ASSET_VERSION,
    byte_sha256: 'b'.repeat(64),
    mime: 'image/svg+xml',
    size_bytes: 5,
  }
}

function pendingSlot(): ArtifactOutputSlot {
  return {
    id: OUTPUT,
    format: 'svg',
    role: 'primary',
    state: 'pending',
    asset_version_id: null,
    byte_sha256: null,
    mime: null,
    size_bytes: null,
  }
}

function instanceView(overrides: {
  artifactType?: ArtifactInstanceView['artifact_type']
  slot?: ArtifactOutputSlot
}): ArtifactInstanceView {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    public_id: ARTIFACT_REF,
    artifact_type: overrides.artifactType ?? 'chart',
    title: 'Latency chart',
    summary: null,
    current_revision: {
      id: REVISION,
      public_id: REVISION,
      revision_number: '1',
      source_kind: 'agent_created',
      source_schema_version: 1,
      source_json: { schema: 'vega-lite.v1' },
      outputs: [overrides.slot ?? pendingSlot()],
    },
  }
}

function operationRow(overrides: Partial<PagesRenderOperationRow> = {}): PagesRenderOperationRow {
  return {
    id: OPERATION,
    tenant_id: TENANT,
    artifact_id: '77777777-7777-4777-8777-777777777777',
    revision_id: REVISION,
    requested_formats_json: ['svg'],
    state: 'queued',
    fence: '1',
    attempt: 0,
    max_attempts: 3,
    next_attempt_at: new Date('2026-09-28T12:00:00Z'),
    lease_owner: null,
    lease_generation: 0,
    lease_until: null,
    outbox_state: 'pending',
    blocked_reason: null,
    last_error: null,
    idempotency_key: 'key-1',
    created_at: new Date('2026-09-28T12:00:00Z'),
    started_at: null,
    completed_at: null,
    delivered_at: null,
    updated_at: new Date('2026-09-28T12:00:00Z'),
    ...overrides,
  }
}

interface SeamOptions {
  view?: ArtifactInstanceView
  operation?: PagesRenderOperationRow | null
  outputState?: 'pending' | 'ready'
  /** Stored `artifact_revision.template_pin` of the revision-uuid read; omit for "no such revision". */
  revisionPin?: string | null
}

/**
 * One mutable fake: cancel/retry transitions rewrite the stored row exactly like the fenced
 * UPDATEs do, so every subsequent read (projection re-fetch included) sees the same truth.
 */
function buildSeams(options: SeamOptions = {}) {
  const view = options.view ?? instanceView({})
  let storedOperation: PagesRenderOperationRow | null =
    options.operation === undefined ? operationRow() : options.operation
  const outputState = options.outputState ?? 'ready'

  const port = {
    resolve: vi.fn(async (ref: string): Promise<ArtifactInstanceView> => {
      if (ref !== view.public_id && ref !== view.id) {
        throw new ArtifactError(
          'REFERENCE_NOT_ACCESSIBLE',
          'The reference does not resolve to an artifact of this owner in this tenant.'
        )
      }
      return view
    }),
    loadOutputBytes: vi.fn(async () => ({
      bytes: Buffer.from('<svg/>', 'utf8'),
      mime: 'image/svg+xml',
      size_bytes: 5,
    })),
    retire: vi.fn(async (): Promise<void> => undefined),
  }

  const instanceRow = {
    id: view.id,
    tenant_id: TENANT,
    public_id: view.public_id,
    artifact_type: view.artifact_type,
    title: view.title,
    summary: null,
    current_revision_id: view.current_revision.id,
    deleted_at: null,
  }

  const store: ArtifactPagesStore = {
    findOwnedRevision: vi.fn(async () => ({ id: REVISION, revision_number: '1' })),
    insertRelationEdge: vi.fn(async () => undefined),
    findOperationByIdempotencyKey: vi.fn(async () => storedOperation),
    insertRenderRequest: vi.fn(
      async () => ({ kind: 'inserted', operation_id: OPERATION }) as const
    ),
    findOperationWithInstance: vi.fn(async () =>
      storedOperation === null ? null : { operation: storedOperation, instance: instanceRow }
    ),
    findOutputWithParents: vi.fn(async () => ({
      output: {
        id: OUTPUT,
        tenant_id: TENANT,
        revision_id: REVISION,
        format: 'svg' as OutputFormat,
        role: 'primary',
        state: outputState,
        asset_version_id: outputState === 'ready' ? ASSET_VERSION : null,
        byte_sha256: null,
        mime: 'image/svg+xml',
        size_bytes: '5',
        evidence_json: {},
        created_at: new Date(),
        updated_at: new Date(),
      },
      revision: {
        id: REVISION,
        tenant_id: TENANT,
        artifact_id: view.id,
        revision_number: '1',
        source_schema_version: 1,
        source_kind: 'agent_created',
        source_manifest: { schema: 'vega-lite.v1', $digest: 'a'.repeat(64) },
        source_sha256: 'a'.repeat(64),
        template_pin: null,
        created_at: new Date(),
      },
      instance: { ...instanceRow, title: 'Weird "title"' },
    })),
    findRevisionWithInstance: vi.fn(async () =>
      options.revisionPin === undefined
        ? null
        : {
            revision: {
              id: REVISION,
              tenant_id: TENANT,
              artifact_id: view.id,
              revision_number: '1',
              source_schema_version: 1,
              source_kind: 'agent_created',
              source_manifest: { schema: 'presentation.v1', spec: { slides: [] } },
              source_sha256: 'a'.repeat(64),
              template_pin: options.revisionPin,
              created_at: new Date(),
            },
            instance: instanceRow,
          }
    ),
    listOutputSlots: vi.fn(async () =>
      view.current_revision.outputs.map((slot) => ({
        id: slot.id,
        tenant_id: TENANT,
        revision_id: REVISION,
        format: slot.format,
        role: slot.role,
        state: slot.state,
        asset_version_id: slot.asset_version_id,
        byte_sha256: slot.byte_sha256,
        mime: slot.mime,
        size_bytes: null,
        evidence_json: {},
        created_at: new Date(),
        updated_at: new Date(),
      }))
    ),
    findLatestOperationForRevision: vi.fn(async () => storedOperation),
    cancelOperation: vi.fn(async () => {
      if (
        storedOperation !== null &&
        (storedOperation.state === 'queued' || storedOperation.state === 'running')
      ) {
        storedOperation = {
          ...storedOperation,
          state: 'cancelled',
          completed_at: new Date(),
          fence: '2',
        }
      }
      return storedOperation
    }),
    retryOperation: vi.fn(async () => {
      if (
        storedOperation !== null &&
        (storedOperation.state === 'failed' || storedOperation.state === 'cancelled')
      ) {
        storedOperation = {
          ...storedOperation,
          state: 'queued',
          started_at: null,
          completed_at: null,
          last_error: null,
          attempt: 0,
          fence: '2',
        }
      }
      return storedOperation
    }),
  }
  return { port, store, currentOperation: () => storedOperation }
}

async function buildApp(seams: ReturnType<typeof buildSeams>) {
  const server = Fastify({ logger: false })
  const authenticate = async (request: FastifyRequest) => {
    if (!request.headers.authorization) {
      throw new OperationError('Missing bearer token', 'missing_bearer_token', 401)
    }
    request.tenantId = TENANT
    request.user = { id: OWNER, email: 'member@example.test', tenant_id: TENANT }
  }
  await server.register(
    artifactRoutesWithDependencies({
      artifacts: seams.port,
      store: seams.store,
      authenticate,
    })
  )
  await server.ready()
  return server
}

const AUTH = { authorization: 'Bearer session' }
const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' }

describe('artifact transport routes', () => {
  let seams: ReturnType<typeof buildSeams>
  beforeEach(() => {
    seams = buildSeams()
  })

  const savedPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP0cAAAAASUVORK5CYII=',
    'base64'
  )
  const documentView = () => instanceView({
    artifactType: 'document',
    slot: { ...readySlot(), format: 'png', role: 'slide-page-001', mime: 'image/png', size_bytes: savedPng.length },
  })

  it.each([
    `/api/artifacts/${ARTIFACT_REF}`,
    `/api/artifacts/${REVISION}`,
    `/api/artifacts/${ARTIFACT_REF}/revisions/${REVISION}`,
  ])('delivers the saved document preview with authorized read %s', async (url) => {
    seams = buildSeams({ view: documentView(), operation: null, revisionPin: null })
    seams.port.loadOutputBytes.mockResolvedValue({ bytes: savedPng, mime: 'image/png', size_bytes: savedPng.length })
    const server = await buildApp(seams)
    try {
      const response = await server.inject({ method: 'GET', url, headers: AUTH })
      expect(response.statusCode).toBe(200)
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(response.json().document_preview).toEqual({
        output_ref: OUTPUT,
        mime_type: 'image/png',
        data_url: `data:image/png;base64,${savedPng.toString('base64')}`,
      })
      expect(seams.port.loadOutputBytes).toHaveBeenCalledTimes(1)
      expect(seams.port.loadOutputBytes).toHaveBeenCalledWith(OUTPUT, {
        tenant_id: TENANT, owner_user_id: OWNER, agent_id: null,
      })
    } finally { await server.close() }
  })

  it('delivers the saved document preview for an authorized pinned historical revision', async () => {
    const view = documentView()
    view.current_revision.id = '99999999-9999-4999-8999-999999999999'
    view.current_revision.public_id = view.current_revision.id
    seams = buildSeams({ view, operation: null, revisionPin: null })
    seams.port.loadOutputBytes.mockResolvedValue({ bytes: savedPng, mime: 'image/png', size_bytes: savedPng.length })
    const server = await buildApp(seams)
    try {
      const response = await server.inject({
        method: 'GET', url: `/api/artifacts/${ARTIFACT_REF}/revisions/${REVISION}`, headers: AUTH,
      })
      expect(response.statusCode).toBe(200)
      expect(response.json().receipt.revision_ref).toBe(REVISION)
      expect(response.json().document_preview?.output_ref).toBe(OUTPUT)
    } finally { await server.close() }
  })

  it('keeps saved document preview bytes absent when the canonical owner/byte port refuses', async () => {
    seams = buildSeams({ view: documentView(), operation: null })
    seams.port.loadOutputBytes.mockRejectedValue(new ArtifactError('REFERENCE_NOT_ACCESSIBLE', 'Refused'))
    const server = await buildApp(seams)
    try {
      const response = await server.inject({ method: 'GET', url: `/api/artifacts/${ARTIFACT_REF}`, headers: AUTH })
      expect(response.statusCode).toBe(200)
      expect(response.json().instance.title).toBe('Latency chart')
      expect(response.json().document_preview).toBeUndefined()
    } finally { await server.close() }
  })

  it.each([
    { bytes: savedPng, mime: 'image/svg+xml' },
    { bytes: Buffer.from('<svg/>'), mime: 'image/png' },
  ])('rejects non-PNG saved document preview bytes without hiding the document', async ({ bytes, mime }) => {
    seams = buildSeams({ view: documentView(), operation: null })
    seams.port.loadOutputBytes.mockResolvedValue({ bytes, mime, size_bytes: bytes.length })
    const server = await buildApp(seams)
    try {
      const response = await server.inject({ method: 'GET', url: `/api/artifacts/${ARTIFACT_REF}`, headers: AUTH })
      expect(response.statusCode).toBe(200)
      expect(response.json().document_preview).toBeUndefined()
    } finally { await server.close() }
  })

  it('never reads saved document preview bytes for an unsealed page or unauthenticated caller', async () => {
    const view = documentView()
    view.current_revision.outputs[0]!.state = 'pending'
    seams = buildSeams({ view, operation: null })
    const server = await buildApp(seams)
    try {
      const allowed = await server.inject({ method: 'GET', url: `/api/artifacts/${ARTIFACT_REF}`, headers: AUTH })
      expect(allowed.statusCode).toBe(200)
      expect(allowed.json().document_preview).toBeUndefined()
      const denied = await server.inject({ method: 'GET', url: `/api/artifacts/${ARTIFACT_REF}` })
      expect(denied.statusCode).toBe(401)
      expect(seams.port.loadOutputBytes).not.toHaveBeenCalled()
    } finally { await server.close() }
  })

  it.each([`/api/artifacts/${ARTIFACT_REF}`, `/api/artifact-outputs/${OUTPUT}/content`])(
    'refuses unauthenticated reads of %s before touching the port or store',
    async (url) => {
      const server = await buildApp(seams)
      const response = await server.inject({ method: 'GET', url })
      await server.close()
      expect(response.statusCode).toBe(401)
      expect(seams.port.resolve).not.toHaveBeenCalled()
      expect(seams.port.loadOutputBytes).not.toHaveBeenCalled()
      expect(seams.store.findOutputWithParents).not.toHaveBeenCalled()
    }
  )

  it('projects a running operation over pending slots into the K5 receipt vocabulary', async () => {
    seams = buildSeams({ operation: operationRow({ state: 'running', started_at: new Date() }) })
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'GET',
      url: `/api/artifacts/${ARTIFACT_REF}`,
      headers: AUTH,
    })
    await server.close()
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.receipt.state).toBe('rendering')
    expect(body.receipt.outputs[0]).toEqual({
      format: 'svg',
      state: 'rendering',
      output_ref: OUTPUT,
      /* The stored role and byte size are projected through, not dropped: a deck viewer addresses
         one page image by `slide-page-<NNN>` and a details list names a size. Exact-shape assert,
         so this pins the additive receipt projection (owner fix, 2026-10-10). */
      role: 'primary',
      size_bytes: null,
    })
    expect(body.source_json).toEqual({ schema: 'vega-lite.v1' })
    expect(body.receipt.coverage).toEqual({
      schema: 'sara.artifact-read-coverage.v1', status: 'unknown', boundary: null, gaps: [],
      unknown_reason: 'LEGACY_ARTIFACT_READ_COVERAGE_UNAVAILABLE',
    })
  })

  it('projects the stored revision coverage separately from authored source and technical warnings', async () => {
    const coverage = {
      schema: 'sara.artifact-read-coverage.v1' as const,
      status: 'known' as const,
      boundary: {
        tenant_id: TENANT, actor_user_id: OWNER, session_id: 'session',
        turn_id: 'turn', run_id: 'run', read_step_ids: ['read'],
      },
      gaps: [{
        step_id: 'read', tool: 'search_emails', source_scope: { mailbox_id: 'inbox' },
        reason_code: 'PROVIDER_UNAVAILABLE', reason: 'The mail provider timed out.',
      }],
    }
    const view = instanceView({})
    view.current_revision.read_coverage = coverage
    vi.mocked(seams.port.resolve).mockResolvedValue(view)
    const server = await buildApp(seams)
    const response = await server.inject({ method: 'GET', url: `/api/artifacts/${ARTIFACT_REF}`, headers: AUTH })
    await server.close()
    expect(response.statusCode).toBe(200)
    expect(response.json().receipt.coverage).toEqual(coverage)
    expect(response.json().receipt.warnings).toEqual([])
    expect(response.json().source_json).toEqual(view.current_revision.source_json)
    expect(response.json().source_json).not.toHaveProperty('coverage')
  })

  it('answers foreign refs with the neutral 404 code and no existence detail', async () => {
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'GET',
      url: '/api/artifacts/art_foreign0000000000000000000',
      headers: AUTH,
    })
    await server.close()
    expect(response.statusCode).toBe(404)
    expect(response.json().error.code).toBe('REFERENCE_NOT_ACCESSIBLE')
  })

  it('reads the current revision through the revisions route with a sealed ready slot', async () => {
    seams = buildSeams({
      view: instanceView({ slot: readySlot() }),
      operation: operationRow({ state: 'succeeded', completed_at: new Date() }),
    })
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'GET',
      url: `/api/artifacts/${ARTIFACT_REF}/revisions/${REVISION}`,
      headers: AUTH,
    })
    await server.close()
    expect(response.statusCode).toBe(200)
    expect(response.json().receipt.state).toBe('ready')
    expect(response.json().receipt.outputs[0].state).toBe('ready')
  })

  /* The card's "Vorlage: <name> · Version <n>" line reads the revision's OWN stored pin, so a
     revision-uuid read must project it verbatim — and must say null, not omit the field, when the
     revision carries no template. */
  it('projects the stored template_pin of a revision read by its uuid', async () => {
    seams = buildSeams({ revisionPin: 'business@2' })
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'GET',
      url: `/api/artifacts/${REVISION}`,
      headers: AUTH,
    })
    await server.close()
    expect(response.statusCode).toBe(200)
    expect(response.json().revision.template_pin).toBe('business@2')
  })

  it('projects template_pin as null for a revision built without a template', async () => {
    seams = buildSeams({ revisionPin: null })
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'GET',
      url: `/api/artifacts/${REVISION}`,
      headers: AUTH,
    })
    await server.close()
    expect(response.statusCode).toBe(200)
    expect(response.json().revision.template_pin).toBeNull()
  })

  it('POST outputs replays the same key+request without a second insert', async () => {
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'POST',
      url: `/api/artifacts/${ARTIFACT_REF}/outputs`,
      headers: { ...JSON_AUTH, 'idempotency-key': 'key-1' },
      payload: { revision_ref: REVISION, formats: ['svg'] },
    })
    await server.close()
    expect(response.statusCode).toBe(200)
    expect(response.json().operation_ref).toBe(OPERATION)
    expect(seams.store.insertRenderRequest).not.toHaveBeenCalled()
  })

  it('POST outputs raises IDEMPOTENCY_CONFLICT when the key carries different work', async () => {
    seams = buildSeams({ operation: operationRow({ requested_formats_json: ['svg', 'png'] }) })
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'POST',
      url: `/api/artifacts/${ARTIFACT_REF}/outputs`,
      headers: { ...JSON_AUTH, 'idempotency-key': 'key-1' },
      payload: { revision_ref: REVISION, formats: ['svg'] },
    })
    await server.close()
    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('IDEMPOTENCY_CONFLICT')
  })

  it('POST outputs accepts fresh work with 202 and pending slots projected as queued', async () => {
    seams = buildSeams({ operation: null })
    // the pre-check finds nothing; after the insert the row exists — the fake answers in order.
    seams.store.findOperationByIdempotencyKey = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(operationRow({ id: OPERATION }))
    seams.store.findLatestOperationForRevision = vi.fn(async () => operationRow({ id: OPERATION }))
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'POST',
      url: `/api/artifacts/${ARTIFACT_REF}/outputs`,
      headers: { ...JSON_AUTH, 'idempotency-key': 'key-2' },
      payload: { revision_ref: REVISION, formats: ['svg'] },
    })
    await server.close()
    expect(response.statusCode).toBe(202)
    expect(seams.store.insertRenderRequest).toHaveBeenCalledTimes(1)
    expect(response.json().receipt.outputs[0].state).toBe('queued')
  })

  it('POST outputs refuses file exports of the page type explicitly (ppw-103 §2)', async () => {
    seams = buildSeams({ view: instanceView({ artifactType: 'page' }) })
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'POST',
      url: `/api/artifacts/${ARTIFACT_REF}/outputs`,
      headers: { ...JSON_AUTH, 'idempotency-key': 'key-9' },
      payload: { revision_ref: REVISION, formats: ['pdf'] },
    })
    await server.close()
    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('OUTPUT_UNSUPPORTED')
  })

  it('rejects a missing Idempotency-Key before any store touch', async () => {
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'POST',
      url: `/api/artifacts/${ARTIFACT_REF}/outputs`,
      headers: JSON_AUTH,
      payload: { revision_ref: REVISION, formats: ['svg'] },
    })
    await server.close()
    expect(response.statusCode).toBe(400)
    expect(seams.store.insertRenderRequest).not.toHaveBeenCalled()
  })

  it('retry on a succeeded operation is RETRY_NOT_ALLOWED; on failed it re-queues', async () => {
    seams = buildSeams({
      operation: operationRow({ state: 'succeeded', completed_at: new Date() }),
    })
    const server = await buildApp(seams)
    const denied = await server.inject({
      method: 'POST',
      url: `/api/artifact-operations/${OPERATION}/retry`,
      headers: AUTH,
    })
    await server.close()
    expect(denied.statusCode).toBe(409)
    expect(denied.json().error.code).toBe('RETRY_NOT_ALLOWED')

    seams = buildSeams({
      operation: operationRow({
        state: 'failed',
        completed_at: new Date(),
        last_error: { code: 'RENDER_FAILED', message: 'boom' },
      }),
    })
    const failedApp = await buildApp(seams)
    const allowed = await failedApp.inject({
      method: 'POST',
      url: `/api/artifact-operations/${OPERATION}/retry`,
      headers: AUTH,
    })
    await failedApp.close()
    expect(allowed.statusCode).toBe(200)
    expect(allowed.json().state).toBe('queued')
    expect(seams.currentOperation()?.state).toBe('queued')
  })

  it('cancel transitions queued work and refuses terminal succeeded states', async () => {
    const server = await buildApp(seams)
    const cancelled = await server.inject({
      method: 'POST',
      url: `/api/artifact-operations/${OPERATION}/cancel`,
      headers: AUTH,
    })
    await server.close()
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json().state).toBe('cancelled')

    seams = buildSeams({
      operation: operationRow({ state: 'succeeded', completed_at: new Date() }),
    })
    const doneApp = await buildApp(seams)
    const refused = await doneApp.inject({
      method: 'POST',
      url: `/api/artifact-operations/${OPERATION}/cancel`,
      headers: AUTH,
    })
    await doneApp.close()
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error.code).toBe('OPERATION_NOT_CANCELLABLE')
  })

  it('serves ready output bytes with canonical mime and sanitized attachment filename', async () => {
    const server = await buildApp(seams)
    const response = await server.inject({
      method: 'GET',
      url: `/api/artifact-outputs/${OUTPUT}/content`,
      headers: AUTH,
    })
    await server.close()
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('image/svg+xml')
    expect(response.headers['content-disposition']).toContain('Weird _title_.svg')
    expect(response.headers['cache-control']).toBe('private, no-store')
    const expectedCtx: ArtifactCtx = { tenant_id: TENANT, owner_user_id: OWNER, agent_id: null }
    expect(seams.port.loadOutputBytes).toHaveBeenCalledWith(OUTPUT, expectedCtx)
  })

  it.each([
    {
      title: 'Moco Umsätze 2025 – Übersicht (netto, EUR)',
      fallback: 'Moco Ums_tze 2025 _ _bersicht (netto, EUR)',
    },
    {
      title: 'Unsafe "title"\\\r\n\'()*',
      fallback: "Unsafe _title____'()*",
    },
  ])(
    'serves PDF bytes with a safe header and lossless filename* for $title',
    async ({ title, fallback }) => {
      const found = await seams.store.findOutputWithParents(TENANT, OUTPUT)
      if (!found) throw new Error('Missing output fixture')
      const bytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')
      seams.store.findOutputWithParents = vi.fn(async () => ({
        ...found,
        output: {
          ...found.output,
          format: 'pdf' as OutputFormat,
          mime: 'application/pdf',
          size_bytes: String(bytes.length),
        },
        instance: { ...found.instance, title },
      }))
      seams.port.loadOutputBytes.mockResolvedValue({
        bytes,
        mime: 'application/pdf',
        size_bytes: bytes.length,
      })
      const server = await buildApp(seams)
      const response = await server.inject({
        method: 'GET',
        url: `/api/artifact-outputs/${OUTPUT}/content`,
        headers: AUTH,
      })
      await server.close()

      expect(response.statusCode).toBe(200)
      expect(response.rawPayload).toEqual(bytes)
      expect(response.headers['content-type']).toBe('application/pdf')
      expect(response.headers['content-length']).toBe(String(bytes.length))
      const disposition = String(response.headers['content-disposition'])
      expect(() => validateHeaderValue('Content-Disposition', disposition)).not.toThrow()
      expect(disposition).toMatch(/^[\x20-\x7E]+$/)
      expect(disposition).toContain(`filename="${fallback}.pdf"`)
      const encodedFilename = disposition.split("filename*=UTF-8''")[1]
      expect(encodedFilename).toMatch(/^[A-Za-z0-9!#$&+.^_`|~%-]+$/)
      expect(decodeURIComponent(encodedFilename)).toBe(`${title}.pdf`)
      expect(seams.port.loadOutputBytes).toHaveBeenCalledWith(OUTPUT, {
        tenant_id: TENANT,
        owner_user_id: OWNER,
        agent_id: null,
      })
    }
  )

  it('refuses to serve unsealed slots and answers missing rows with 404', async () => {
    seams = buildSeams({ outputState: 'pending' })
    const pendingApp = await buildApp(seams)
    const pending = await pendingApp.inject({
      method: 'GET',
      url: `/api/artifact-outputs/${OUTPUT}/content`,
      headers: AUTH,
    })
    await pendingApp.close()
    expect(pending.statusCode).toBe(409)
    expect(pending.json().error.code).toBe('OUTPUT_NOT_READY')

    seams.store.findOutputWithParents = vi.fn(async () => null)
    const missingApp = await buildApp(seams)
    const missing = await missingApp.inject({
      method: 'GET',
      url: `/api/artifact-outputs/${OUTPUT}/content`,
      headers: AUTH,
    })
    await missingApp.close()
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('OUTPUT_NOT_FOUND')
  })

  it('tombstones through S1.retire and maps foreign refs to the neutral 404', async () => {
    const server = await buildApp(seams)
    const ok = await server.inject({
      method: 'DELETE',
      url: `/api/artifacts/${ARTIFACT_REF}`,
      headers: AUTH,
    })
    seams.port.retire.mockRejectedValueOnce(
      new ArtifactError('REFERENCE_NOT_ACCESSIBLE', 'The reference does not resolve.')
    )
    const denied = await server.inject({
      method: 'DELETE',
      url: '/api/artifacts/art_foreign0000000000000000000',
      headers: AUTH,
    })
    await server.close()
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ artifact_ref: ARTIFACT_REF, state: 'retired' })
    // ownership is the PORT's decision (RLS): both DELETEs delegate; the 404 comes from the throw
    expect(seams.port.retire).toHaveBeenCalledTimes(2)
    expect(denied.statusCode).toBe(404)
    expect(denied.json().error.code).toBe('REFERENCE_NOT_ACCESSIBLE')
  })
})
