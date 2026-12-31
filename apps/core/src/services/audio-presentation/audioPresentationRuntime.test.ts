import { createHash } from 'node:crypto'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'

const mocks = vi.hoisted(() => ({
  queueAdd: vi.fn(),
  createWithFirstRevision: vi.fn(),
  persistCard: vi.fn(),
  notifyFinished: vi.fn(),
  notifyKeyIssue: vi.fn(),
  createResult: vi.fn(),
  transcribe: vi.fn(),
  authorize: vi.fn(),
  resolveTemplate: vi.fn(),
  pinForNewArtifact: vi.fn(),
  settings: vi.fn(),
  claim: vi.fn(),
  measureFit: vi.fn(),
  createOutlineModel: vi.fn(),
  downloadDocument: vi.fn(),
  enqueueExtraction: vi.fn(),
  extractDocument: vi.fn(),
  env: {
    SARA_ARTIFACT_RENDER_LANE_ENABLED: true,
    SARA_ARTIFACT_RENDER_CLAIM_WINDOW_SECONDS: 900,
    SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: undefined as string | undefined,
  },
}))

vi.mock('../../config/env', async () => {
  const { workerQueueGateValues, heartbeatLaneGateValues, preparedAdvanceWorkLaneGateValues } =
    await import('../../config/env-loader')
  return { env: mocks.env, workerQueueGateValues, heartbeatLaneGateValues, preparedAdvanceWorkLaneGateValues }
})
vi.mock('../../artifacts/worker/renderPersistence', () => ({
  claimArtifactRenderOperation: mocks.claim,
  fenceNumber: (value: unknown) => Number(value),
}))
vi.mock('../../artifacts/render/presentationRenderer', () => ({
  measurePresentationFit: mocks.measureFit,
}))

vi.mock('../../queues', () => ({
  getHeartbeatArtifactRenderQueue: () => ({ add: mocks.queueAdd }),
}))
vi.mock('../../lib/auth', () => ({
  getSupabaseServiceClient: () => ({ storage: { from: () => ({ download: mocks.downloadDocument }) } }),
}))
vi.mock('../assetTextExtraction', async (original) => ({
  ...await original<typeof import('../assetTextExtraction')>(),
  extractTextFromBytes: mocks.extractDocument,
}))
vi.mock('../prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerAssetById: async () => undefined },
}))
vi.mock('../../ai-employees/canonical/tools/executor/sourceDetailTools', async (original) => ({
  ...await original<typeof import('../../ai-employees/canonical/tools/executor/sourceDetailTools')>(),
  ensureAssetExtractionJob: mocks.enqueueExtraction,
}))
vi.mock('../../ai-employees/canonical/tools/executor/artifactCreate', async () => {
  const { createHash } = await import('node:crypto')
  return {
    canonicalArtifactCreateRequestFingerprint: (request: unknown) =>
      createHash('sha256').update(JSON.stringify(request)).digest('hex'),
    createCanonicalArtifactService: () => ({
      createWithFirstRevision: mocks.createWithFirstRevision,
    }),
    persistCanonicalArtifactCard: mocks.persistCard,
    deterministicArtifactCardMessageId: () => "terminal-card-message",
  }
})
vi.mock('../NotificationService', () => ({
  notificationService: {
    notifyAudioPresentationFinished: mocks.notifyFinished,
    notifyProviderKeyIssue: mocks.notifyKeyIssue,
  },
}))
vi.mock('../TaskService', () => ({ taskService: { createResult: mocks.createResult } }))
vi.mock('../voice-input/LongAudioTranscriptionService', () => ({
  transcribeAudioAsset: mocks.transcribe,
}))
vi.mock('../voice-input/VoiceInputTranscriptionService', () => ({
  voiceInputTranscriptionService: { authorizeRecording: mocks.authorize },
}))
vi.mock('../../artifacts/templates/ArtifactTemplateService', () => ({
  getArtifactTemplateService: () => ({
    resolve: mocks.resolveTemplate,
    pinForNewArtifact: mocks.pinForNewArtifact,
  }),
}))
vi.mock('../AudioPresentationSettingsService', () => ({
  audioPresentationSettingsService: {
    getEffective: mocks.settings,
    // No process-specific transcription model in these tests: the workspace model, as before.
    getTranscriptionModel: async () => null,
  },
}))
vi.mock('./audioPresentationOutlineModel', () => ({
  createOutlineModel: mocks.createOutlineModel,
}))

import {
  AUDIO_PRESENTATION_QUEUE_ITEM_TYPE,
  createAudioPresentationDeps,
  isAudioPresentationQueueJob,
  publishPresentationTerminalWake,
} from './audioPresentationRuntime'

import { AudioPresentationService } from './AudioPresentationService'
import { AssetService } from '../AssetService'
import { createKyselyAudioPresentationJobStore } from './audioPresentationJob'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const USER = '00000000-0000-4000-8000-00000000000b'
const JOB = '00000000-0000-4000-8000-0000000000aa'
const THREAD = '00000000-0000-4000-8000-0000000000c1'
const TASK = '00000000-0000-4000-8000-0000000000d1'
const OPERATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REVISION = '99999999-9999-4999-8999-999999999999'
const SOURCE_ASSET = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SOURCE_VERSION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

/** A database that answers each statement from a script and records what was asked. */
function scriptedDb(answer: (statement: string, query: CompiledQuery) => unknown[]) {
  const queries: CompiledQuery[] = []
  const transactions: string[] = []
  const driver = new DummyDriver()
  driver.beginTransaction = async () => { transactions.push('begin') }
  driver.commitTransaction = async () => { transactions.push('commit') }
  driver.rollbackTransaction = async () => { transactions.push('rollback') }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: answer(query.sql.toLowerCase(), query) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries, transactions }
}

describe('audio presentation production wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.env.SARA_ARTIFACT_RENDER_LANE_ENABLED = true
    mocks.claim.mockRejectedValue(new Error('locked by another claim or gone'))
  })

  it('starts rendering at once: claims the new operation and queues it for its owner', async () => {
    mocks.createWithFirstRevision.mockResolvedValue({
      artifact_ref: 'art_x',
      revision_ref: REVISION,
      operation_ref: OPERATION,
    })
    mocks.claim.mockResolvedValue({
      id: OPERATION,
      fence: '2',
      artifact_id: 'artifact-1',
      revision_id: REVISION,
    })
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    const create = () =>
      deps.artifacts.create({
        tenantId: TENANT,
        userId: USER,
        title: 'Jour fixe',
        summary: 's',
        spec: { schema: 'presentation.v1', slides: [{ layout: 'title', title: 'T' }] } as never,
        outputs: ['pdf', 'pptx'],
        templatePin: 'business@1',
        idempotencyKey: `audio_presentation:${JOB}`,
      })
    await create()
    expect(mocks.claim).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT, operationId: OPERATION, leaseWindowMs: 900_000 })
    )
    const [name, data, options] = mocks.queueAdd.mock.calls[0]!
    expect(name).toBe(`artifact.render:${OPERATION}`)
    // Exactly what the lane queues after its own claim; the worker runs it as the owner.
    expect(data).toMatchObject({
      tenant_id: TENANT,
      user_id: USER,
      lane: 'artifact.render',
      item_id: OPERATION,
      item_type: 'artifact_render_operation',
      operation_fence: 2,
      artifact_id: 'artifact-1',
      revision_id: REVISION,
    })
    expect(options.jobId).toBe(`artifact.render-${OPERATION}-lease-2`)

    // The heartbeat tick claimed it first, or the queue is down: the deck is created all the same.
    mocks.queueAdd.mockClear()
    mocks.claim.mockRejectedValue(new Error('locked by another claim or gone'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(create()).resolves.toMatchObject({ operation_ref: OPERATION })
    expect(mocks.queueAdd).not.toHaveBeenCalled()
    warn.mockRestore()

    // With the render lane switched off nothing is dispatched past it.
    mocks.env.SARA_ARTIFACT_RENDER_LANE_ENABLED = false
    mocks.claim.mockClear()
    await create()
    expect(mocks.claim).not.toHaveBeenCalled()
  })

  it('reads a recording once: never compare mode, and the job id travels with the request', async () => {
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    mocks.transcribe.mockResolvedValue({
      status: 'complete',
      text: 'x',
      missing_ranges: [],
      dam: null,
    })
    const beforePaidCall = async () => undefined
    await deps.transcribe({
      tenantId: TENANT,
      userId: USER,
      assetId: 'a',
      jobId: JOB,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      onPreparation: () => undefined,
      beforePaidCall,
    })
    expect(mocks.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ compare: false, jobId: JOB, beforePaidCall })
    )
  })

  it('checks chat visibility for the document description and the actual presentation source', async () => {
    const { db, queries } = scriptedDb(() => [])
    const deps = createAudioPresentationDeps(db)
    const scope = { tenantId: TENANT, userId: USER, assetId: SOURCE_ASSET }
    await expect(deps.describeSourceAsset!(scope)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' })
    await expect(deps.readDocumentText!(scope)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' })
    const reads = queries.filter(query => query.sql.includes('from "assets" as "a"'))
    expect(reads).toHaveLength(2)
    for (const query of reads) {
      expect(query.sql).toContain('chat_message_attachments')
      expect(query.sql).toContain('chat_upload_draft')
      expect(query.sql).toContain('asset_entity_links')
      expect(query.sql).toContain('owner_user_id')
      expect(query.sql).toContain('visibility')
      expect(query.parameters).toContain(USER)
    }
  })

  it('reads the canonical readable tenant file version and requires complete, authorized document text', async () => {
    const text = 'Der vollständige, gespeicherte Quelltext 🚀.'
    const row = {
      title: 'Quelle',
      original_filename: 'quelle.pdf',
      mime: 'application/pdf',
      asset_version_id: SOURCE_VERSION,
      version_status: 'ready',
      no_ai_usage: false,
      work_capture_id: null,
      processing_authorized_at: null,
      text,
      char_count: text.length,
      coverage_status: 'complete',
      content_hash: createHash('sha256').update(text, 'utf8').digest('hex'),
      metadata_json: {
        coverage_status: 'complete',
        output_truncated: false,
        asset_version_id: SOURCE_VERSION,
      },
    }
    const { db, queries } = scriptedDb((sql) => (sql.includes('from "assets" as "a"') ? [row] : []))
    const deps = createAudioPresentationDeps(db)
    const result = await deps.readDocumentText!({
      tenantId: TENANT,
      userId: USER,
      assetId: SOURCE_ASSET,
    })

    expect(result).toMatchObject({ asset_version_id: SOURCE_VERSION, text })
    const query = queries.find((query) => query.sql.includes('from "assets" as "a"'))!
    expect(query.sql).toContain('"a"."tenant_id" = $2')
    expect(query.sql).toContain('"a"."work_capture_id" IS NULL OR')
    expect(query.sql).toContain('"a"."owner_id" =')
    expect(query.sql).toContain('email_attachment')
    expect(query.sql).toContain('artifact_version')
    expect(query.sql).toContain('internal_version')
    expect(query.parameters).toContain('artifact_render_worker')
    expect(query.parameters).toContain('sara.asset.internal-tool-broker-result.v1')
    expect(query.sql).toContain('"av"."version_number" = "a"."current_version"')
    expect(query.parameters).toContain(USER)
    expect(query.parameters).toContain(TENANT)
  })

  it.each([
    {
      label: 'current version is still uploading',
      change: { version_status: 'uploading' },
      code: 'ASSET_NOT_READY',
    },
    {
      label: 'AI use disabled',
      change: { no_ai_usage: true },
      code: 'ASSET_AI_USAGE_DISABLED',
    },
    {
      label: 'capture processing not authorized',
      change: { work_capture_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
      code: 'ASSET_PROCESSING_NOT_AUTHORIZED',
    },
    {
      label: 'source text hash does not match',
      change: { content_hash: '0'.repeat(64) },
      code: 'SOURCE_TEXT_NOT_COMPLETE',
    },
    {
      label: 'stored text count differs from its content',
      change: { char_count: 999 },
      code: 'SOURCE_TEXT_NOT_COMPLETE',
    },
    {
      label: 'text coverage is partial',
      change: {
        coverage_status: 'partial',
        metadata_json: { coverage_status: 'partial', output_truncated: false },
      },
      code: 'SOURCE_TEXT_NOT_COMPLETE',
    },
  ])('refuses document source when $label', async ({ change, code }) => {
    const text = 'Der vollständige, gespeicherte Quelltext.'
    const row = {
      title: 'Quelle',
      original_filename: 'quelle.pdf',
      mime: 'application/pdf',
      asset_version_id: SOURCE_VERSION,
      no_ai_usage: false,
      work_capture_id: null,
      processing_authorized_at: null,
      text,
      char_count: text.length,
      coverage_status: 'complete',
      content_hash: createHash('sha256').update(text, 'utf8').digest('hex'),
      metadata_json: {
        coverage_status: 'complete',
        output_truncated: false,
        asset_version_id: SOURCE_VERSION,
      },
      ...change,
    }
    const { db } = scriptedDb((sql) => (sql.includes('from "assets" as "a"') ? [row] : []))
    const deps = createAudioPresentationDeps(db)
    await expect(
      deps.readDocumentText!({ tenantId: TENANT, userId: USER, assetId: SOURCE_ASSET })
    ).rejects.toMatchObject({ code })
  })

  it('pins a requested old document version instead of silently switching to the current one', async () => {
    const text = 'Der Quelltext dieser Version.'
    const { db, queries } = scriptedDb((sql) =>
      sql.includes('from "assets" as "a"')
        ? [
            {
              title: 'Quelle',
              original_filename: 'quelle.pdf',
              mime: 'application/pdf',
              asset_version_id: SOURCE_VERSION,
              version_status: 'ready',
              no_ai_usage: false,
              work_capture_id: null,
              processing_authorized_at: null,
              text,
              char_count: text.length,
              coverage_status: 'complete',
              content_hash: createHash('sha256').update(text, 'utf8').digest('hex'),
              metadata_json: {
                coverage_status: 'complete',
                asset_version_id: SOURCE_VERSION,
              },
            },
          ]
        : []
    )
    const deps = createAudioPresentationDeps(db)
    await deps.readDocumentText!({
      tenantId: TENANT,
      userId: USER,
      assetId: SOURCE_ASSET,
      assetVersionId: SOURCE_VERSION,
    })
    const query = queries.find((query) => query.sql.includes('from "assets" as "a"'))!
    expect(query.sql).toMatch(/"av"\."id" = \$\d+/)
    expect(query.sql).not.toContain('"av"."version_number" = "a"."current_version"')
    expect(query.parameters).toContain(SOURCE_VERSION)
  })

  it.each(['available', 'missing', 'forbidden', 'transport', 'cancelled'] as const)(
    'handles canonical legacy source preparation when the original is %s', async (kind) => {
      const text = 'Vollständiger historischer Text dieser Dokumentversion.'
      let row = {
        title: 'Quelle', original_filename: 'quelle.pdf', filename: 'quelle.pdf',
        mime: 'application/pdf', asset_version_id: SOURCE_VERSION, version_status: 'ready',
        storage_bucket: 'assets', storage_path: 'exact-version-key', no_ai_usage: false,
        work_capture_id: null, processing_authorized_at: null,
        text, char_count: 0, content_hash: null as string | null,
        coverage_status: 'legacy_exact_available', extraction_version: 'legacy.asset_text.v0',
        text_source: 'pdf_native', metadata_json: {} as Record<string, unknown>,
      }
      const { db } = scriptedDb((sql) => {
        if (sql.includes('from "assets" as "a"')) return [row]
        if (sql.includes('from "asset_processing_jobs"')) return [{ status: 'pending', attempts: 0, max_attempts: 3 }]
        return []
      })
      const deps = createAudioPresentationDeps(db)
      const controller = new AbortController()
      const error = kind === 'missing'
        ? { originalError: new Response(JSON.stringify({ statusCode: '404', error: 'not_found' }), { status: 400 }) }
        : kind === 'forbidden'
          ? { originalError: new Response(JSON.stringify({ statusCode: '403', error: 'Forbidden' }), { status: 403 }) }
          : { originalError: new Error('transport unavailable') }
      mocks.downloadDocument.mockResolvedValue(kind === 'available' || kind === 'cancelled'
        ? { data: new Blob(['%PDF-source']), error: null } : { data: null, error })
      mocks.enqueueExtraction.mockResolvedValue({ id: JOB, status: 'pending', created_at: new Date().toISOString() })
      deps.sleep = async () => {
        if (kind === 'cancelled') controller.abort()
        else row = { ...row, char_count: text.length,
          content_hash: createHash('sha256').update(text).digest('hex'),
          coverage_status: 'complete', extraction_version: 'asset_text.v1',
          metadata_json: { coverage_status: 'complete', asset_version_id: SOURCE_VERSION, output_truncated: false } }
      }
      const prepared = await deps.prepareDocumentSource!({ tenantId: TENANT, userId: USER, assetId: SOURCE_ASSET })
      expect(prepared.asset_version_id).toBe(SOURCE_VERSION)
      expect(mocks.enqueueExtraction).not.toHaveBeenCalled()
      const reading = deps.readDocumentText!({ tenantId: TENANT, userId: USER,
        assetId: SOURCE_ASSET, assetVersionId: SOURCE_VERSION, signal: controller.signal })
      if (kind === 'forbidden' || kind === 'transport') {
        await expect(reading).rejects.toMatchObject({ code: 'THUMBNAIL_SOURCE_DOWNLOAD_FAILED' })
        expect(mocks.enqueueExtraction).not.toHaveBeenCalled()
      } else if (kind === 'cancelled') {
        await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
        expect(mocks.enqueueExtraction).toHaveBeenCalledOnce()
      } else {
        const result = await reading
        expect(result.text).toBe(text)
        if (kind === 'missing') {
          expect(result.source_notice?.code).toBe('SOURCE_COMPLETENESS_UNVERIFIED')
          expect(result.source_notice?.message_de).toContain('Originaldatei nicht mehr verfügbar')
          expect(mocks.enqueueExtraction).not.toHaveBeenCalled()
        } else {
          expect(result.source_notice).toBeUndefined()
          expect(mocks.enqueueExtraction).toHaveBeenCalledOnce()
          expect(mocks.enqueueExtraction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            assetId: SOURCE_ASSET, assetVersionId: SOURCE_VERSION, jobType: 'text_extract',
            payload: expect.objectContaining({ force: true, requested_by_tool: 'presentation_create' }),
          }))
        }
      }
    }
  )

  it.each(['identical', 'different', 'lower_quality', 'partial', 'other_caller'] as const)(
    'uses canonical promotion for presentation fresh text: %s', async (kind) => {
      const oldText = 'Alter OCR-Text zur vollständigen Quelle. '.repeat(8)
      const freshText = kind === 'identical' ? oldText : kind === 'lower_quality'
        ? 'Kurz' : oldText.replaceAll('Alter', 'Neuer')
      const extraction = {
        text: freshText, normalizedText: freshText.trim(), source: 'ocr', status: 'completed',
        qualityState: kind === 'lower_quality' ? 'weak' : 'usable',
        charCount: freshText.length, normalizedCharCount: freshText.trim().length,
        confidence: 0.72, pageCount: 1, warnings: [], errors: [],
        metadata: { coverage_status: kind === 'partial' ? 'partial' : 'complete', output_truncated: false },
      }
      const { db, queries } = scriptedDb((sql) => {
        if (sql.includes('from "asset_processing_jobs"')) return [{ tenant_id: TENANT,
          status: 'running', locked_by: 'worker-test', last_error: null }]
        if (sql.includes('from "asset_versions"')) return [{ id: SOURCE_VERSION,
          asset_id: SOURCE_ASSET, storage_bucket: 'assets', storage_path: 'exact-version-key',
          filename: 'quelle.pdf', mime: 'application/pdf' }]
        if (sql.includes('from "asset_text"')) return [{ text_plain: oldText,
          text_source: 'ocr', confidence: 0.72, coverage_status: 'legacy_exact_available',
          extraction_version: 'legacy.asset_text.v0' }]
        return []
      })
      const assets = new AssetService(db)
      vi.spyOn(assets as never, 'assertAssetPreparationAllowed' as never).mockResolvedValue(undefined as never)
      vi.spyOn(assets as never, 'recordTextExtractionAttempt' as never).mockResolvedValue(undefined as never)
      const promote = vi.spyOn(assets as never, 'promoteAssetText' as never).mockResolvedValue(undefined as never)
      vi.spyOn(assets as never, 'insertAuditLog' as never).mockResolvedValue(undefined as never)
      vi.spyOn(assets as never, 'queueAssetKnowledgeRefresh' as never).mockImplementation(() => undefined as never)
      mocks.downloadDocument.mockResolvedValue({ data: new Blob(['%PDF-source']), error: null })
      mocks.extractDocument.mockResolvedValue(extraction)
      await (assets as unknown as { processTextExtractionJob(...args: unknown[]): Promise<void> })
        .processTextExtractionJob(JOB, 'ocr', SOURCE_VERSION, { force: true, force_ocr: true,
          requested_by_tool: kind === 'other_caller' ? 'document_text_extract' : 'presentation_create' }, 'worker-test')
      if (kind === 'identical' || kind === 'different') {
        expect(promote).toHaveBeenCalledWith(SOURCE_VERSION, extraction, expect.anything())
      } else expect(promote).not.toHaveBeenCalled()
      const source = queries.find((q) => q.sql.includes('from "asset_versions"'))!
      expect(source.parameters).toContain(SOURCE_VERSION)
    }
  )

  it('waits for an existing generic extraction and permits only one scoped fresh job', async () => {
    const freshJob = '00000000-0000-4000-8000-000000000099'
    let genericDone = false
    const { db } = scriptedDb((sql, query) => {
      if (sql.includes('from "assets" as "a"')) return [{
        title: 'Quelle', original_filename: 'quelle.pdf', filename: 'quelle.pdf',
        mime: 'application/pdf', asset_version_id: SOURCE_VERSION, version_status: 'ready',
        storage_bucket: 'assets', storage_path: 'exact-version-key', no_ai_usage: false,
        work_capture_id: null, processing_authorized_at: null,
        text: 'Nicht verifizierter alter Text.', char_count: 0, content_hash: null,
        coverage_status: 'legacy_exact_available', extraction_version: 'legacy.asset_text.v0',
        text_source: 'pdf_native', metadata_json: {},
      }]
      if (sql.includes('from "asset_processing_jobs"')) {
        const scoped = query.parameters.includes(freshJob)
        return [{ status: scoped || genericDone ? 'completed' : 'pending', attempts: 1, max_attempts: 3,
          payload: scoped ? { force: true, requested_by_tool: 'presentation_create' } : {} }]
      }
      return []
    })
    const deps = createAudioPresentationDeps(db)
    deps.sleep = async () => { genericDone = true }
    mocks.downloadDocument.mockResolvedValue({ data: new Blob(['%PDF-source']), error: null })
    mocks.enqueueExtraction.mockResolvedValueOnce({ id: JOB, created_at: new Date().toISOString() })
      .mockResolvedValue({ id: freshJob, created_at: new Date().toISOString() })
    await expect(deps.readDocumentText!({ tenantId: TENANT, userId: USER, assetId: SOURCE_ASSET,
      assetVersionId: SOURCE_VERSION, signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'SOURCE_TEXT_NOT_COMPLETE' })
    expect(genericDone).toBe(true)
    expect(mocks.enqueueExtraction).toHaveBeenCalledTimes(2)
  })

  it('measures fit and capacity with the theme of the pinned template, the capacity once', async () => {
    const theme = { template: 'minutes', templateVersion: 2 }
    mocks.resolveTemplate.mockResolvedValue({ theme, record: {} })
    // Every probe slide fits; the deck under test overflows on its second slide.
    mocks.measureFit.mockImplementation(async (specs: unknown[]) =>
      specs.length === 1 ? [[1]] : specs.map(() => [])
    )
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    const fit = (await deps.fit(TENANT, 'minutes@2'))!
    expect(mocks.resolveTemplate).toHaveBeenCalledWith({
      tenantId: TENANT,
      templatePin: 'minutes@2',
    })
    const deck = { schema: 'presentation.v1', slides: [] } as never
    expect(await fit.measure(deck)).toEqual([1])
    // No fit block on the record: resolved to today's fixed sizes, measured and told as fixed.
    expect(mocks.measureFit).toHaveBeenLastCalledWith(
      [deck],
      theme,
      expect.objectContaining({ mode: 'fixed' })
    )

    const capacity = await fit.capacity()
    expect(capacity).toContain('Measured capacity of this template')
    expect(capacity).toContain('Slide title: at most 120 characters.')
    expect(capacity).toContain('text is set at a fixed size and never shrunk')
    const calls = mocks.measureFit.mock.calls.length
    // A second job with the same template version does not measure the probes again.
    await (await deps.fit(TENANT, 'minutes@2'))!.capacity()
    expect(mocks.measureFit.mock.calls.length).toBe(calls)
  })

  it('measures a fitting template at its own bounds and tells the model to write shorter', async () => {
    const theme = { template: 'pitch', templateVersion: 3 }
    const fitBlock = {
      mode: 'fit',
      vertical_align: 'top',
      roles: {
        title: { min_font_pt: 24, max_font_pt: 40, min_line_spacing: 1, max_line_spacing: 1.6 },
        body: { min_font_pt: 14, max_font_pt: 24, min_line_spacing: 1, max_line_spacing: 1.6 },
        table_cell: {
          min_font_pt: 10,
          max_font_pt: 18,
          min_line_spacing: 1,
          max_line_spacing: 1.6,
        },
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
    }
    mocks.resolveTemplate.mockResolvedValue({ theme, record: { fit: fitBlock } })
    mocks.measureFit.mockImplementation(async (specs: unknown[]) => specs.map(() => []))
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    const fit = (await deps.fit(TENANT, 'pitch@3'))!
    const deck = { schema: 'presentation.v1', slides: [] } as never
    await fit.measure(deck)
    // The bounds travel into the measurement (resolved, with today's sizes as the neutral base),
    // so the capacity reflects them.
    expect(mocks.measureFit).toHaveBeenLastCalledWith(
      [deck],
      theme,
      expect.objectContaining({
        mode: 'fit',
        roles: expect.objectContaining({
          title: expect.objectContaining({ min_font_pt: 24, max_font_pt: 40 }),
        }),
      })
    )

    const capacity = await fit.capacity()
    expect(capacity).toContain('its text size adapts between the template')
    expect(capacity).toContain('say the same content in shorter words')
  })

  it('hands the job thinking choice to the outline model', () => {
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    deps.outlineModel({
      tenantId: TENANT,
      userId: USER,
      jobId: JOB,
      profileKey: null,
      thinking: 'low',
    })
    expect(mocks.createOutlineModel).toHaveBeenCalledWith({
      tenantId: TENANT,
      userId: USER,
      jobId: JOB,
      profileKey: null,
      thinking: 'low',
    })
  })

  it('puts a claimed job on the render queue, one queue job per claim', async () => {
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    await deps.dispatch({
      tenant_id: TENANT,
      user_id: USER,
      job_id: JOB,
      generation: 3,
      lease_until: '2026-10-09T08:05:00.000Z',
    })
    expect(mocks.queueAdd).toHaveBeenCalledTimes(1)
    const [name, data, options] = mocks.queueAdd.mock.calls[0]!
    expect(name).toBe(`audio.presentation:${JOB}`)
    // The worker's tenant context is taken from `tenant_id` and `user_id`.
    expect(data).toMatchObject({
      tenant_id: TENANT,
      user_id: USER,
      lane: 'artifact.render',
      item_id: JOB,
      item_type: AUDIO_PRESENTATION_QUEUE_ITEM_TYPE,
      generation: 3,
      lease_until: '2026-10-09T08:05:00.000Z',
    })
    expect(options.jobId).toBe(`audio.presentation-${JOB}-lease-3`)
    expect(isAudioPresentationQueueJob(data)).toBe(true)
    expect(isAudioPresentationQueueJob({ item_type: 'artifact_render_operation' })).toBe(false)
  })

  it('creates the deck through the governed artifact service, owned by the starter', async () => {
    mocks.createWithFirstRevision.mockResolvedValue({
      artifact_ref: 'art_2kdxj3fmqh8n7bpzq4sw6v',
      revision_ref: REVISION,
      operation_ref: OPERATION,
      state: 'queued',
      outputs: [],
      warnings: [],
    })
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    const spec = { schema: 'presentation.v1', slides: [{ layout: 'title', title: 'T' }] } as never
    const created = await deps.artifacts.create({
      tenantId: TENANT,
      userId: USER,
      title: '  Jour fixe ',
      summary: 'Aus der Aufnahme erstellt.',
      spec,
      outputs: ['pdf', 'pptx'],
      templatePin: 'minutes@2',
      idempotencyKey: `audio_presentation:${JOB}`,
    })
    expect(created).toEqual({
      artifact_ref: 'art_2kdxj3fmqh8n7bpzq4sw6v',
      revision_ref: REVISION,
      operation_ref: OPERATION,
    })
    const [input, ctx] = mocks.createWithFirstRevision.mock.calls[0]!
    expect(input).toMatchObject({
      type: 'presentation',
      title: 'Jour fixe',
      source: { schema: 'presentation.v1', spec },
      source_kind: 'system_created',
      source_schema_version: 1,
      outputs: ['pdf', 'pptx'],
      idempotency_key: `audio_presentation:${JOB}`,
      template_pin: 'minutes@2',
    })
    expect(input.request_fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(input.delivery_binding).toBeUndefined()
    expect(ctx).toEqual({ tenant_id: TENANT, owner_user_id: USER, agent_id: null })
  })

  it('reads the render state from the operation and its output slots', async () => {
    const operation = (state: string, last_error: unknown = null) => ({
      id: OPERATION,
      tenant_id: TENANT,
      artifact_id: 'i',
      revision_id: REVISION,
      state,
      last_error,
    })
    const stateFor = async (state: string, slots: unknown[], last_error: unknown = null) => {
      const { db } = scriptedDb((statement) => {
        if (statement.includes('from "artifact_render_operation"'))
          return [operation(state, last_error)]
        if (statement.includes('from "artifact_instance"'))
          return [{ id: 'i', public_id: 'art_x', title: 'T' }]
        if (statement.includes('from "artifact_output"')) return slots
        return []
      })
      return createAudioPresentationDeps(db).artifacts.renderState({
        tenantId: TENANT,
        operationRef: OPERATION,
        revisionRef: REVISION,
      })
    }
    const ready = [
      { format: 'pdf', state: 'ready' },
      { format: 'pptx', state: 'ready' },
    ]
    expect(await stateFor('queued', [])).toEqual({ state: 'queued' })
    expect(await stateFor('running', [])).toEqual({ state: 'rendering' })
    expect(await stateFor('succeeded', ready)).toEqual({ state: 'ready' })
    expect(await stateFor('succeeded', [ready[0], { format: 'pptx', state: 'failed' }])).toEqual({
      state: 'partial',
      failed_formats: ['pptx'],
      output_states: [ready[0], { format: 'pptx', state: 'failed' }],
    })
    expect(
      await stateFor('failed', [], { code: 'OUTPUT_INVALID', message: 'PPTX is empty', attempt: 3 })
    ).toEqual({ state: 'failed', error: { code: 'OUTPUT_INVALID', message: 'PPTX is empty' } })
    expect(await stateFor('cancelled', [])).toEqual({ state: 'cancelled', error: null })
  })

  it('finds the deck of a job by its idempotency key', async () => {
    const { db, queries } = scriptedDb((statement) => {
      if (statement.includes('from "artifact_render_operation"'))
        return [
          {
            id: OPERATION,
            tenant_id: TENANT,
            artifact_id: 'i',
            revision_id: REVISION,
            state: 'queued',
          },
        ]
      if (statement.includes('from "artifact_instance"'))
        return [{ id: 'i', public_id: 'art_2kdxj3fmqh8n7bpzq4sw6v', title: 'Jour fixe' }]
      return []
    })
    expect(
      await createAudioPresentationDeps(db).artifacts.findByIdempotencyKey(
        TENANT,
        `audio_presentation:${JOB}`
      )
    ).toEqual({
      artifact_ref: 'art_2kdxj3fmqh8n7bpzq4sw6v',
      revision_ref: REVISION,
      operation_ref: OPERATION,
      title: 'Jour fixe',
    })
    expect(queries[0]!.parameters).toEqual([TENANT, `audio_presentation:${JOB}`])
  })

  it('posts the card through the one card writer and fails loudly when it could not', async () => {
    const { db, queries } = scriptedDb(() => [])
    const deps = createAudioPresentationDeps(db)
    const artifact = { artifact_ref: 'art_x', revision_ref: REVISION, operation_ref: OPERATION }
    mocks.persistCard.mockResolvedValueOnce({ warnings: [] })
    await deps.postCard({ tenantId: TENANT, conversationId: THREAD, jobId: JOB, artifact })
    expect(mocks.persistCard).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        operationKey: `audio_presentation:${JOB}`,
        runtime: expect.objectContaining({ chatThreadId: THREAD }),
        receipt: expect.objectContaining({
          artifact_ref: 'art_x',
          revision_ref: REVISION,
          state: 'queued',
        }),
      })
    )
    // No chat turn is claimed: the card is not part of a running reply.
    expect(mocks.persistCard.mock.calls[0]![0].runtime.chatTurnId).toBeUndefined()
    expect(queries.some((query) => query.sql.startsWith('update "chat_threads"'))).toBe(true)

    mocks.persistCard.mockResolvedValueOnce({
      warnings: [{ code: 'CARD_PERSIST_FAILED', message: 'card could not be persisted' }],
    })
    await expect(
      deps.postCard({ tenantId: TENANT, conversationId: THREAD, jobId: JOB, artifact })
    ).rejects.toThrow('card could not be persisted')
  })

  it('allows a conversation the person owns or a shared one, nothing else', async () => {
    const access = async (row: unknown) =>
      createAudioPresentationDeps(scriptedDb(() => (row ? [row] : [])).db).conversationAccessible(
        TENANT,
        USER,
        THREAD
      )
    expect(await access({ owner_user_id: USER, visibility: 'private' })).toBe(true)
    expect(await access({ owner_user_id: 'someone-else', visibility: 'tenant' })).toBe(true)
    expect(await access({ owner_user_id: 'someone-else', visibility: 'private' })).toBe(false)
    expect(await access(null)).toBe(false)
  })

  it('links the deck to the task as a final result only when both files exist', async () => {
    mocks.createResult.mockResolvedValue({ id: 'result-1' })
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    const input = {
      tenantId: TENANT,
      userId: USER,
      taskId: TASK,
      title: 'Jour fixe',
      summary: 'Aus der Aufnahme erstellt.',
      artifact: { artifact_ref: 'art_x', revision_ref: REVISION },
    }
    expect(await deps.linkTaskResult({ ...input, outputs: ['pdf', 'pptx'] })).toBe('result-1')
    const [result, actor] = mocks.createResult.mock.calls[0]!
    expect(result).toMatchObject({
      taskId: TASK,
      tenantId: TENANT,
      resultType: 'artifact_ref',
      status: 'final',
      contentJson: {
        schema: 'task-artifact-ref.v1',
        artifact_ref: 'art_x',
        revision_ref: REVISION,
        required_outputs: ['pdf', 'pptx'],
      },
    })
    // Written as the person the job runs for.
    expect(actor).toMatchObject({ actorType: 'user', actorId: USER, tenantId: TENANT })

    await deps.linkTaskResult({ ...input, outputs: ['pdf'] })
    expect(mocks.createResult.mock.calls[1]![0].status).toBe('draft')
  })

  it('attaches the deck to a delegated task as a draft, so nothing is delivered to the delegator', async () => {
    mocks.createResult.mockResolvedValue({ id: 'result-2' })
    const scripted = scriptedDb((sql) =>
      sql.includes('"agent_work_delegation"') ? [{ id: 'delegation-1' }] : []
    )
    const deps = createAudioPresentationDeps(scripted.db)
    expect(
      await deps.linkTaskResult({
        tenantId: TENANT,
        userId: USER,
        taskId: TASK,
        title: 'Jour fixe',
        summary: 'Aus der Aufnahme erstellt.',
        artifact: { artifact_ref: 'art_x', revision_ref: REVISION },
        outputs: ['pdf', 'pptx'],
      })
    ).toBe('result-2')
    expect(mocks.createResult.mock.calls[0]![0]).toMatchObject({
      resultType: 'artifact_ref',
      status: 'draft',
    })
    const lookup = scripted.queries.find((query) => query.sql.includes('agent_work_delegation'))!
    expect(lookup.parameters).toEqual(expect.arrayContaining([TENANT, 'task', TASK]))
  })

  it('words the notification for each outcome in German and English', async () => {
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    const base = {
      tenantId: TENANT,
      userId: USER,
      jobId: JOB,
      href: `/chat?conversation=${THREAD}`,
      revisionRef: REVISION,
      title: 'Jour fixe',
      recordingName: 'jourfixe',
      metadata: {},
    }
    await deps.notifyFinished({
      ...base,
      outcome: 'done',
      missingRanges: [],
      errorMessage: null,
      errorMessageDe: null,
    })
    await deps.notifyFinished({
      ...base,
      outcome: 'partial',
      missingRanges: ['00:10:00–00:20:00'],
      errorMessage: 'x',
      errorMessageDe: 'x',
    })
    await deps.notifyFinished({
      ...base,
      outcome: 'failed',
      revisionRef: null,
      missingRanges: [],
      errorMessage: 'The model did not return a valid presentation.',
      errorMessageDe: 'Das Modell hat keine gültige Präsentation geliefert.',
    })
    const [done, partial, failed] = mocks.notifyFinished.mock.calls.map((call) => call[0])
    expect(done).toMatchObject({
      outcome: 'done',
      href: base.href,
      revisionId: REVISION,
      jobId: JOB,
    })
    expect(done.text({ language: 'de' })).toEqual({
      title: 'Präsentation fertig: Jour fixe',
      body: 'Aus der Aufnahme „jourfixe“ erstellt.',
    })
    expect(done.text({ language: 'en' }).title).toBe('Presentation ready: Jour fixe')
    expect(partial.text({ language: 'de' })).toEqual({
      title: 'Präsentation fertig, aber unvollständig: Jour fixe',
      // Gaps are carried completely to Chat, never promised as an appended notice slide.
      body: 'x',
    })
    expect(failed.revisionId).toBeNull()
    // A German reader gets a German title AND a German reason.
    expect(failed.text({ language: 'de' })).toEqual({
      title: 'Präsentation aus „jourfixe“ konnte nicht erstellt werden',
      body: 'Das Modell hat keine gültige Präsentation geliefert.',
    })
    expect(failed.text({ language: 'en' }).body).toBe(
      'The model did not return a valid presentation.'
    )
  })

  it('keeps a transcript that was produced but could not be stored', async () => {
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    const transcript = { status: 'complete', text: 'Guten Morgen.', missing_ranges: [], dam: null }
    mocks.transcribe.mockRejectedValueOnce(
      Object.assign(new Error('not stored'), {
        code: 'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED',
        details: { reason: 'db', transcript },
      })
    )
    const input = {
      tenantId: TENANT,
      userId: USER,
      assetId: 'a',
      jobId: JOB,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      onPreparation: () => undefined,
      beforePaidCall: async () => undefined,
    }
    expect(await deps.transcribe(input)).toMatchObject({ text: 'Guten Morgen.', persisted: false })
    // Any other failure stays a failure.
    mocks.transcribe.mockRejectedValueOnce(Object.assign(new Error('quota'), { code: 'X' }))
    await expect(deps.transcribe(input)).rejects.toThrow('quota')
  })

  it('refuses to outline with a template that can no longer be read', async () => {
    const deps = createAudioPresentationDeps(scriptedDb(() => []).db)
    mocks.resolveTemplate.mockResolvedValueOnce({
      key: 'minutes',
      version: 2,
      record: {
        kind: 'data',
        name: 'Meeting minutes',
        layout_hints: { bullets: { use: 'prefer', hint: '' } },
      },
      outline_instruction: 'Agenda, Beschlüsse.',
      fallback_from: null,
    })
    expect(await deps.resolveTemplate(TENANT, 'minutes@2')).toEqual({
      key: 'minutes',
      version: 2,
      kind: 'data',
      name: 'Meeting minutes',
      outline_instruction: 'Agenda, Beschlüsse.',
      layout_hints: { bullets: { use: 'prefer', hint: '' } },
    })
    expect(mocks.resolveTemplate).toHaveBeenCalledWith({
      tenantId: TENANT,
      templatePin: 'minutes@2',
    })
    // A silent fallback to another template would build a deck nobody asked for.
    mocks.resolveTemplate.mockResolvedValueOnce({ key: 'business', fallback_from: 'minutes@2' })
    await expect(deps.resolveTemplate(TENANT, 'minutes@2')).rejects.toMatchObject({
      code: 'TEMPLATE_NOT_FOUND',
    })
  })

  it('preserves uploaded-master guard fields through template resolution', async () => {
    const master = {
      pages: [{ page_index: 0, roles: ['bullets'], confirmed: false, zones: [] }],
    }
    mocks.resolveTemplate.mockResolvedValueOnce({
      key: 'corp',
      version: 1,
      record: {
        kind: 'master',
        master,
        name: 'Corporate master',
        layout_hints: { bullets: { use: 'prefer', hint: '' } },
      },
      outline_instruction: 'Keep it concise.',
      fallback_from: null,
    })
    await expect(
      createAudioPresentationDeps(scriptedDb(() => []).db).resolveTemplate(TENANT, 'corp@1')
    ).resolves.toMatchObject({ kind: 'master', master })
  })
})


describe('originating Chat presentation terminal wake', () => {
  const origin = { kind: 'chat' as const, conversation_id: THREAD, session_id: 'session-original', run_id: 'run-original', task_id: null, capture_id: null }
  const finalResult = { status: 'partial', artifact: { revision_ref: REVISION },
    incomplete: [{ code: 'CHECK_UNAVAILABLE', message: 'All checks retained' }],
    warnings: [{ code: 'SOURCE_WARNING', message: 'All warning content retained' }],
    missing_ranges: [{ from_seconds: 1, to_seconds: 2, reason: 'unreachable' }],
    error: { code: 'OUTPUT_FAILED', message: 'PPTX failed' }, render: { state: 'partial', failed_formats: ['pptx'] } }
  const input = { tenantId: TENANT, userId: USER, jobId: JOB, outcome: 'partial' as const,
    origin, terminalResult: finalResult, href: '/chat/' + THREAD, revisionRef: REVISION,
    title: 'Test', recordingName: 'Source', missingRanges: [], errorMessage: null, errorMessageDe: null, metadata: {} }
  const source = { id: origin.session_id, status: 'done', session_type: 'chat', source_entity_type: 'chat_thread',
    agent_id: 'agent-original', turn_agent_id: 'agent-original', active_run_id: null,
    requested_by_user_id: USER, agent_session_id: origin.session_id, thread_id: THREAD,
    turn_status: 'completed', cancel_requested_at: null, owner_user_id: USER, visibility: 'private' }

  function wakeDb(change: Record<string, unknown> = {}, membership = true, activeUser = USER, jobState: Record<string, unknown> = {}, renderedOperationKey: string | null = null) {
    let receipt: any = null
    let state = { schema: 'audio-presentation-job.v1', origin, ...jobState }
    const fixture = scriptedDb((sql, query) => {
      if (sql.startsWith('update "ai_knowledge_job"')) {
        state = JSON.parse(query.parameters.find(p => typeof p === 'string' && p.includes('presentation_completion_delivery')) as string)
      }
      if (sql.includes('from "artifact_render_operation"')) {
        return renderedOperationKey ? [{ idempotency_key: renderedOperationKey }] : []
      }
      if (sql.includes('from "ai_knowledge_job"')) return [{ user_id: USER, status: 'partial', metadata_json: JSON.stringify(state) }]
      if (sql.includes('from "agent_session"')) return [{ id: origin.session_id, status: change.status ?? 'done', next_recheck_at: null, lock_status: 'idle', active_run_id: change.active_run_id ?? null }]
      if (sql.includes('from "agent_session_run" as "run"')) return [{ ...source, ...change }]
      if (sql.includes('from "agent_session_run" as "active_run"')) return [{ finished_at: null, requested_by_user_id: activeUser }]
      if (sql.includes('from "user_roles"')) return membership ? [{ tenant_id: TENANT, role: 'user', tenant_name: 'Test' }] : []
      if (sql.includes('from "agent_session_pending_event"')) return receipt ? [receipt] : []
      if (sql.startsWith('insert into "agent_session_pending_event"')) {
        const payload = query.parameters.find((p: any) => p && typeof p === 'object' && p.session_wake_cause) as any
        receipt = { id: payload.session_wake_cause.cause_id, session_id: origin.session_id,
          event_type: 'session.presentation_finished', event_payload: payload }
      }
      return []
    })
    return fixture
  }

  const terminalArtifact = { artifact: { artifact_ref: 'art_x', revision_ref: REVISION,
    operation_ref: OPERATION, title: 'Durable title' }, outline: { actual_slide_count: 7 } }

  it('promotes the canonical card and its own receipt atomically, once, without a model wake', async () => {
    mocks.persistCard.mockReset().mockResolvedValue({ warnings: [] })
    const { db, queries, transactions } = wakeDb({}, true, USER, terminalArtifact)
    await publishPresentationTerminalWake(db, input)
    await publishPresentationTerminalWake(db, input)
    expect(mocks.persistCard).toHaveBeenCalledOnce()
    const call = mocks.persistCard.mock.calls[0]![0]
    expect(call.db.isTransaction).toBe(true)
    expect(call).toMatchObject({ tenantId: TENANT, operationKey: `audio_presentation:${JOB}`,
      runtime: { chatThreadId: THREAD }, receipt: { state: 'partial', revision_ref: REVISION },
      completion: { title: 'Durable title', slideCount: 7, partial: true } })
    const writes = queries.filter(q => q.sql.startsWith('update "ai_knowledge_job"'))
    expect(writes).toHaveLength(1)
    const stored = JSON.parse(writes[0]!.parameters.find(p => typeof p === 'string' && p.includes('presentation_completion_delivery')) as string)
    expect(stored.presentation_completion_delivery).toEqual({ run_ids: [],
      message_id: 'terminal-card-message', state: 'delivered' })
    expect(queries.some(q => q.sql.startsWith('insert into "agent_session_pending_event"'))).toBe(false)
    expect(queries.filter(q => q.sql.startsWith('insert into "agent_session_event"'))).toHaveLength(1)
    expect(transactions).toEqual(['begin', 'commit', 'begin', 'commit'])
  })

  it('promotes the card through the key of the rerun revision that actually rendered', async () => {
    mocks.persistCard.mockReset().mockResolvedValue({ warnings: [] })
    const rerunKey = `audio_presentation:${JOB}:rerun:1`
    const { db, queries } = wakeDb({}, true, USER, terminalArtifact, rerunKey)
    await publishPresentationTerminalWake(db, input)
    expect(mocks.persistCard.mock.calls[0]![0]).toMatchObject({
      operationKey: rerunKey, receipt: { revision_ref: REVISION },
    })
    const lookup = queries.find(q => q.sql.includes('from "artifact_render_operation"'))!
    expect(lookup.parameters).toEqual(expect.arrayContaining([TENANT, REVISION, rerunKey]))
  })

  it('rolls back without a delivery receipt or wake if the terminal card fails', async () => {
    mocks.persistCard.mockReset().mockRejectedValue(new Error('card persistence unavailable'))
    const { db, queries, transactions } = wakeDb({}, true, USER, terminalArtifact)
    await expect(publishPresentationTerminalWake(db, input)).rejects.toThrow('card persistence unavailable')
    expect(queries.some(q => q.sql.startsWith('update ') || q.sql.startsWith('insert into'))).toBe(false)
    expect(transactions).toEqual(['begin', 'rollback'])
  })

  it('does not invent an unknown slide count', async () => {
    mocks.persistCard.mockReset().mockResolvedValue({ warnings: [] })
    const { db } = wakeDb({}, true, USER, { ...terminalArtifact, outline: {} })
    await publishPresentationTerminalWake(db, input)
    expect(mocks.persistCard.mock.calls[0]![0].completion.slideCount).toBeNull()
  })

  it('publishes the complete result once and schedules the exact terminal session successor', async () => {
    const { db, queries } = wakeDb()
    await publishPresentationTerminalWake(db, input)
    await publishPresentationTerminalWake(db, input)
    const inserts = queries.filter((q) => q.sql.startsWith('insert into "agent_session_pending_event"'))
    expect(inserts).toHaveLength(1)
    const initializations = queries.filter(q => q.sql.startsWith('update "ai_knowledge_job"'))
    expect(initializations).toHaveLength(1)
    const initialState = JSON.parse(initializations[0]!.parameters.find(value =>
      typeof value === 'string' && value.includes('presentation_completion_delivery')) as string)
    expect(initialState.presentation_completion_delivery).toEqual({ run_ids: [], message_id: null, state: 'pending' })
    expect(queries.indexOf(initializations[0]!)).toBeLessThan(queries.indexOf(inserts[0]!))
    const payload = inserts[0]!.parameters.find((p: any) => p && typeof p === 'object' && p.session_wake_cause) as any
    expect(payload.result).toEqual(finalResult)
    expect(payload).toMatchObject({ job_id: JOB, thread_id: THREAD, requested_by_user_id: USER,
      source_run_id: origin.run_id, session_wake_cause: { tenant_id: TENANT, session_id: origin.session_id, source_run_id: origin.run_id } })
    const update = queries.find((q) => q.sql.startsWith('update "agent_session"'))!
    expect(update.parameters).toContain('yielding')
    expect(update.parameters).toContain('wake_successor_pending')
    expect(update.parameters).toContain(TENANT)
    expect(update.parameters).toContain(origin.session_id)
    const authority = queries.find((q) => q.sql.includes('from "agent_session_run" as "run"'))!
    expect(authority.parameters).toEqual([TENANT, origin.run_id, origin.session_id, THREAD])
    expect(authority.sql).toContain('"turn"."tenant_id" = "run"."tenant_id"')
  })

  it('keeps completed Chat sessions eligible by setting the existing due schedule', async () => {
    const { db, queries } = wakeDb({ status: 'completed' })
    await publishPresentationTerminalWake(db, input)
    const update = queries.find((q) => q.sql.startsWith('update "agent_session"'))!
    expect(update.sql).toContain('"next_recheck_at" =')
    expect(update.sql).not.toContain('"status" =')
    // Existing loadDueSessions and scheduled claim admission exclude done/cancelled/failed/paused,
    // not completed. Its existing completed-session admission is checked alongside this producer.
  })

  it.each([
    ['foreign requester', { requested_by_user_id: 'other-user' }, true],
    ['wrong original session', { agent_session_id: 'other-session' }, true],
    ['wrong original thread', { thread_id: 'other-thread' }, true],
    ['changed assigned agent', { turn_agent_id: 'other-agent' }, true],
    ['paused original session', { status: 'paused' }, true],
    ['cancelled original session', { status: 'cancelled' }, true],
    ['cancelled original turn', { turn_status: 'cancelled' }, true],
    ['requested cancellation', { cancel_requested_at: new Date() }, true],
    ['private thread now owned by someone else', { owner_user_id: 'other-user' }, true],
    ['removed tenant membership', {}, false],
    ['active run for another requester', { active_run_id: 'active-other-run' }, true],
  ])('retains the terminal notification retry without publishing for %s', async (_label, change, membership) => {
    const { db, queries } = wakeDb(change as Record<string, unknown>, membership as boolean, 'other-user', terminalArtifact)
    await expect(publishPresentationTerminalWake(db, input)).rejects.toThrow()
    expect(queries.some((q) => q.sql.startsWith('insert into') || q.sql.startsWith('update '))).toBe(false)
  })

  it('does not invent a Chat wake for API or historical jobs', async () => {
    const { db, queries } = wakeDb()
    await publishPresentationTerminalWake(db, { ...input, origin: { kind: 'api', conversation_id: null, task_id: null, capture_id: null } })
    await publishPresentationTerminalWake(db, { ...input, origin: { ...origin, session_id: null, run_id: null } })
    expect(queries).toHaveLength(0)
  })

  it('uses the existing sweep to retry a terminal bound Chat delivery once after failure', async () => {
    const { db, queries } = wakeDb()
    const realNotify = createAudioPresentationDeps(db).notifyFinished
    mocks.notifyFinished.mockClear()
    const originalOutline = { slides: [{ layout: 'bullets', title: 'Source content about missing inputs', body: 'Keep this legitimate source slide.' }] }
    let row: any = { id: JOB, tenant_id: TENANT, user_id: USER, asset_id: SOURCE_ASSET,
      status: 'partial', updated_at: new Date(), state: { origin, notified: null,
        input: { title: 'Test' }, recording: { name: 'Source' }, artifact: null, outline: originalOutline,
        effective: { outputs: ['pdf', 'pptx'] }, warnings: finalResult.warnings, incomplete: finalResult.incomplete,
        transcript: { missing_ranges: finalResult.missing_ranges }, error: finalResult.error } }
    const notifyFinished = vi.fn().mockRejectedValueOnce(new Error('temporary notification transport unavailable'))
      .mockImplementation(realNotify)
    const store = {
      listActive: vi.fn(async () => row.state.notified === row.status ? [] : [row]),
      mutate: vi.fn(async (_tenant, _job, change) => { row = { ...row, ...change(row) }; return { row, changed: true } }),
    }
    const service = new AudioPresentationService({ notifyFinished, store,
      asUser: (_tenant, _user, run) => run(), log: vi.fn() } as never)
    await (service as any).notify(row)
    expect(row.state.chat_delivery).toEqual({ state: 'pending', reason: 'PRESENTATION_CHAT_DELIVERY_UNAVAILABLE' })
    expect(row.state.notified).toBeNull()
    expect(mocks.notifyFinished).not.toHaveBeenCalled()
    await expect(service.sweep()).resolves.toEqual({ seen: 1, dispatched: 0, failed: 0 })
    expect(row.state.chat_delivery).toEqual({ state: 'queued', reason: null })
    expect(row.state.notified).toBe('partial')
    await expect(service.sweep()).resolves.toEqual({ seen: 0, dispatched: 0, failed: 0 })
    expect(notifyFinished).toHaveBeenCalledTimes(2)
    expect(mocks.notifyFinished).toHaveBeenCalledOnce()
    expect(queries.filter((q) => q.sql.startsWith('insert into "agent_session_pending_event"'))).toHaveLength(1)
    expect(row.state.outline).toEqual(originalOutline)
  })

  it('selects terminal-unnotified bound Chat jobs without selecting historical or API jobs for backfill', async () => {
    const { db, queries } = scriptedDb(() => [])
    await createKyselyAudioPresentationJobStore(db).listActive(50)
    const query = queries[0]!
    expect(query.sql).toContain("metadata_json #>> '{origin,kind}' = 'chat'")
    expect(query.sql).toContain("metadata_json #>> '{origin,session_id}' is not null")
    expect(query.sql).toContain("metadata_json #>> '{origin,run_id}' is not null")
    expect(query.sql).toContain("metadata_json ->> 'notified' is distinct from status")
    expect(query.sql).toContain("metadata_json #>> '{chat_delivery,state}' is distinct from 'blocked'")
    expect(query.parameters).toEqual(['audio_presentation', 'queued', 'transcribing', 'outlining', 'rendering', 'done', 'partial', 'failed', 50])
  })

  it('preserves notification and complete terminal notices when render observation is unavailable', async () => {
    const notifyFinished = vi.fn().mockResolvedValue(undefined)
    const mutate = vi.fn().mockResolvedValue(undefined)
    const service = new AudioPresentationService({ notifyFinished, store: { mutate },
      artifacts: { renderState: vi.fn().mockRejectedValue(new Error('observation unavailable')) }, log: vi.fn() } as never)
    const row = { id: JOB, tenant_id: TENANT, user_id: USER, asset_id: SOURCE_ASSET,
      status: 'partial', updated_at: new Date(), state: { origin, notified: null,
        input: { title: 'Test', focus: 'Exactly 2 slides. Preserve all source content.' },
        outline: { actual_slide_count: 3 },
        recording: { name: 'Source' }, artifact: { revision_ref: REVISION, operation_ref: OPERATION },
        effective: { outputs: ['pdf', 'pptx'] }, warnings: finalResult.warnings, incomplete: finalResult.incomplete,
        transcript: { missing_ranges: finalResult.missing_ranges }, error: finalResult.error } }
    await (service as any).notify(row)
    expect(notifyFinished).toHaveBeenCalledOnce()
    expect(notifyFinished.mock.calls[0]![0].terminalResult).toMatchObject({
      warnings: finalResult.warnings, incomplete: finalResult.incomplete,
      missing_ranges: finalResult.missing_ranges, error: finalResult.error, render: { state: 'unavailable' },
      actual_slide_count: 3, request_focus: row.state.input.focus,
    })
    expect(notifyFinished.mock.calls[0]![0].terminalResult.instruction).toContain('an exact count request is unsatisfied when the actual count differs')
    expect(mutate).toHaveBeenCalledOnce()
    // Historical state without the final measured count stays unknown, never inferred from focus.
    await (service as any).notify({ ...row, state: { ...row.state, outline: null } })
    expect(notifyFinished.mock.calls[1]![0].terminalResult.actual_slide_count).toBeNull()
  })
})
