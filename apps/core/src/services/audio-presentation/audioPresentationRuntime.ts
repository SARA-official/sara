import { agentSessionScope, retainPresentationSessionWake, lockPresentationWakeSession } from '../../db/repositories/agentSession'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import {
  assetAccessFilter,
  ensureAssetExtractionJob,
  resolveAssetAccess,
} from '../../ai-employees/canonical/tools/executor/sourceDetailTools'
import { internalToolBrokerResultExclusionPredicate } from '../../toolbroker/ToolBrokerPersistenceBudget'
import { artifactRenderBackingExclusionPredicate } from '../../artifacts/assetBackingScope'
import { estimateTextTokensConservative } from '../../ai-employees/canonical/runtime/contextBudget'
import {
  canonicalArtifactCreateRequestFingerprint,
  createCanonicalArtifactService,
  persistCanonicalArtifactCard,
  deterministicArtifactCardMessageId,
} from '../../ai-employees/canonical/tools/executor/artifactCreate'
import { describeProviderKeyIssue, providerOutageDedupeKey } from '../../ai-runtime/usage/providerKeyIssue'
import { createArtifactPagesStore, type PagesDatabase } from '../../artifacts/pages/store'
import { measurePresentationFit } from '../../artifacts/render/presentationRenderer'
import { claimArtifactRenderOperation, fenceNumber } from '../../artifacts/worker/renderPersistence'
import type { ArtifactRenderJobData } from '../../artifacts/worker/types'
import { env } from '../../config/env'
import { PRESENTATION_SPEC_SCHEMA } from '../../artifacts/render/presentationSpec'
import { getArtifactTemplateService } from '../../artifacts/templates/ArtifactTemplateService'
import { resolveTemplateFit } from '../../artifacts/templates/presentationTemplate'
import { heartbeatJobOptions, heartbeatLeaseJobId } from '../../heartbeat/jobOptions'
import { createHeartbeatConfig } from '../../heartbeat/config'
import { getAssetExtractSourceCutoff, getAssetExtractTenantScope } from '../../heartbeat/lanes/assetExtractLane'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { getHeartbeatArtifactRenderQueue } from '../../queues'
import { getSupabaseServiceClient } from '../../lib/auth'
import { resolveAssetTextExtractionSupport } from '../assetTextExtraction'
import { audioPresentationSettingsService } from '../AudioPresentationSettingsService'
import { assetService, thumbnailStorageError } from '../AssetService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { notificationService } from '../NotificationService'
import {
  preparedWorkBudgetResumeHint,
  resolvePreparedWorkBudgetResumeAt,
} from '../prepared-work/PreparedWorkBudgetHold'
import { taskService } from '../TaskService'
import { resolvePreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'
import { transcribeAudioAsset } from '../voice-input/LongAudioTranscriptionService'
import { voiceInputTranscriptionService } from '../voice-input/VoiceInputTranscriptionService'
import {
  AudioPresentationService,
  type AudioPresentationDeps,
  type AudioPresentationDispatch,
  type AudioPresentationRenderState,
  type AudioPresentationTranscript,
} from './AudioPresentationService'
import {
  COMPLETE_ASSET_TEXT_COVERAGE,
  DOCUMENT_TEXT_NOT_COMPLETE_DE,
  SOURCE_NOT_A_DOCUMENT_DE,
} from './presentationSource'
import { createKyselyAudioPresentationJobStore, verifyPresentationChatOrigin,
  PRESENTATION_TERMINAL_WAKE_EVENT, PRESENTATION_TERMINAL_WAKE_REASON,
  type AudioPresentationJobState } from './audioPresentationJob'
import { withSessionWakeCause, retainPendingSessionWakeCauseInStatePatch }
  from '../../ai-employees/canonical/runtime/SessionWakeInbox'
import { AUDIO_PRESENTATION_LANE } from './audioPresentationConstants'
import { capacityInstruction, measureCapacity } from './audioPresentationFit'
import type { OutlineFitPort } from './audioPresentationOutline'
import { createOutlineModel } from './audioPresentationOutlineModel'

/**
 * Production wiring of AudioPresentationService, and its place on the worker.
 *
 * WHERE THE JOB RUNS. No lane, queue or worker registration of its own: the job rides the
 * existing heartbeat lane `artifact.render` and its queue (both already switched on wherever
 * decks render at all, which this process needs anyway for its last step).
 *
 * - `ArtifactRenderLane.discover` calls `sweepAudioPresentationJobs()` on every tick: stalled
 *   jobs are failed, due jobs are claimed in the job record (fence + lease) and put on the render
 *   queue as `item_type: 'audio_presentation_job'`.
 * - `executeArtifactRenderJob` hands such a queue job to `acceptAudioPresentationQueueJob`,
 *   which starts the run inside the worker process and returns at once. The queue slot is not
 *   held while a recording is transcribed, so charts and documents keep rendering.
 *
 * The job record, not the queue, is the authority: a worker that dies stops renewing its lease,
 * the next sweep dispatches the job again, and the new run continues from what is stored
 * (transcribed pieces in the DAM, the transcript, the artifact found by its idempotency key).
 */

export const AUDIO_PRESENTATION_QUEUE_ITEM_TYPE = 'audio_presentation_job' as const

/** Shape parity with `ArtifactRenderJobData`: the worker reads `tenant_id` and `user_id`. */
export interface AudioPresentationQueueJobData {
  tenant_id: string
  lane: 'artifact.render'
  item_id: string
  item_type: typeof AUDIO_PRESENTATION_QUEUE_ITEM_TYPE
  worker_id: string
  user_id: string
  claimed_at: string
  lease_until: string
  generation: number
}

export function isAudioPresentationQueueJob(data: unknown): data is AudioPresentationQueueJobData {
  return (
    data !== null &&
    typeof data === 'object' &&
    (data as { item_type?: unknown }).item_type === AUDIO_PRESENTATION_QUEUE_ITEM_TYPE
  )
}

const WORKER_ID = `audio-presentation-${hostname().replace(/[^a-zA-Z0-9-]/g, '_')}-${process.pid}`

class CodedError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
  }
}

/** Deliver an existing terminal deck atomically; artifact-less failures retain their existing inbox path. */
export async function publishPresentationTerminalWake(
  db: Kysely<Database>, input: Parameters<AudioPresentationDeps['notifyFinished']>[0]
): Promise<void> {
  if (input.origin?.kind !== 'chat' || !input.origin.session_id || !input.origin.run_id) return
  await db.transaction().execute(async (trx) => {
    const job = await trx.selectFrom('ai_knowledge_job').select(['user_id', 'status', 'metadata_json'])
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.jobId)
      .where('job_type', '=', 'audio_presentation').executeTakeFirst()
    const state = typeof job?.metadata_json === 'string'
      ? JSON.parse(job.metadata_json) as AudioPresentationJobState : job?.metadata_json as AudioPresentationJobState | null
    if (!job || job.user_id !== input.userId || job.status !== input.outcome ||
        !state || state.origin.session_id !== input.origin.session_id ||
        state.origin.run_id !== input.origin.run_id || state.origin.conversation_id !== input.origin.conversation_id ||
        !input.terminalResult) throw new Error('PRESENTATION_CHAT_RESULT_DENIED: durable job differs')
    const session = await lockPresentationWakeSession(agentSessionScope(input.tenantId, trx), input.origin.session_id!)
    if (!session) throw new Error('PRESENTATION_CHAT_ORIGIN_UNAVAILABLE: session missing')
    const authority = await verifyPresentationChatOrigin(trx, {
      tenantId: input.tenantId, userId: input.userId, origin: state.origin,
    })
    if (state.artifact) {
      const locked = await trx.selectFrom('ai_knowledge_job').select(['status', 'metadata_json'])
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.jobId)
        .forUpdate().executeTakeFirstOrThrow()
      const current = typeof locked.metadata_json === 'string' ? JSON.parse(locked.metadata_json) : locked.metadata_json
      if (locked.status !== input.outcome || current.artifact?.revision_ref !== state.artifact.revision_ref) {
        throw new Error('PRESENTATION_CHAT_RESULT_CONFLICT: terminal revision changed')
      }
      // The card lives under the key of the revision that actually rendered: the first attempt
      // posts `audio_presentation:<jobId>`, an automatic rerun posts
      // `audio_presentation:<jobId>:rerun:1` (the two identities the artifact service also
      // knows, artifacts/service.ts). Promoting through the base key alone matches no card
      // once a rerun rendered, and every sweep would retry the delivery forever.
      const renderedOperation = await trx.selectFrom('artifact_render_operation')
        .select('idempotency_key')
        .where('tenant_id', '=', input.tenantId)
        .where('revision_id', '=', state.artifact.revision_ref)
        .where('idempotency_key', 'in', [
          `audio_presentation:${input.jobId}`,
          `audio_presentation:${input.jobId}:rerun:1`,
        ])
        .executeTakeFirst()
      const operationKey = renderedOperation?.idempotency_key ?? `audio_presentation:${input.jobId}`
      const messageId = deterministicArtifactCardMessageId(operationKey)
      if (current.presentation_completion_delivery?.message_id) return
      // Facts come from the locked durable job. The existing localized artifact card displays
      // its title, measured slides and terminal/partial state; no conversational model is needed.
      const count = current.outline?.actual_slide_count
      const card = await persistCanonicalArtifactCard({ db: trx, tenantId: input.tenantId,
        runtime: { sessionId: authority.sessionId, runId: authority.runId, chatThreadId: authority.threadId },
        operationKey,
        receipt: { ...current.artifact, state: input.outcome === 'done' ? 'ready' : input.outcome,
          outputs: [], warnings: [] },
        completion: { title: current.artifact.title ?? current.input?.title ?? current.recording?.name ?? input.title,
          slideCount: Number.isSafeInteger(count) && count >= 0 ? count : null,
          partial: input.outcome === 'partial' },
      })
      if (card.warnings.some(warning => warning.code === 'CARD_PERSIST_FAILED')) {
        throw new Error('PRESENTATION_CHAT_DELIVERY_UNAVAILABLE: terminal card not persisted')
      }
      await trx.updateTable('ai_knowledge_job').set({ metadata_json: JSON.stringify({ ...current,
        presentation_completion_delivery: { ...current.presentation_completion_delivery,
          run_ids: current.presentation_completion_delivery?.run_ids ?? [], message_id: messageId, state: 'delivered' },
      }) }).where('tenant_id', '=', input.tenantId).where('id', '=', input.jobId).execute()
      await trx.insertInto('agent_session_event').values({ id: randomUUID(), tenant_id: input.tenantId,
        session_id: authority.sessionId, run_id: authority.runId,
        event_type: 'presentation.completion_delivered',
        event_payload: { job_id: input.jobId, message_id: messageId, delivery: 'terminal_card' },
        created_at: new Date(), event_id: null, step_id: null, occurred_at: new Date(),
        expected_next_within_ms: null, sequence: null,
      }).execute()
      await trx.updateTable('chat_threads').set({ updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId).where('id', '=', authority.threadId).execute()
      return
    }
    const dedupeKey = `presentation.finished:${input.jobId}:${input.outcome}`
    const existing = await trx.selectFrom('agent_session_pending_event')
      .select(['id', 'session_id', 'event_type', 'event_payload'])
      .where('tenant_id', '=', input.tenantId).where('dedupe_key', '=', dedupeKey).limit(1).executeTakeFirst()
    if (existing) {
      const payload = existing.event_payload as Record<string, unknown>
      if (existing.session_id !== authority.sessionId || existing.event_type !== PRESENTATION_TERMINAL_WAKE_EVENT ||
          payload.job_id !== input.jobId || payload.source_run_id !== authority.runId ||
          payload.requested_by_user_id !== authority.userId) {
        throw new Error('PRESENTATION_CHAT_RESULT_CONFLICT: existing durable wake differs')
      }
      return
    }
    const now = new Date()
    const causeId = randomUUID()
    // Initialize known-zero history only for a newly published cause. Existing legacy wakes
    // require exact job/cause evidence; a nearby heartbeat is never delivery authority.
    const locked = await trx.selectFrom('ai_knowledge_job').select('metadata_json')
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.jobId).forUpdate().executeTakeFirstOrThrow()
    const currentState = typeof locked.metadata_json === 'string' ? JSON.parse(locked.metadata_json) : locked.metadata_json
    if (!currentState.presentation_completion_delivery) await trx.updateTable('ai_knowledge_job')
      .set({ metadata_json: JSON.stringify({ ...currentState, presentation_completion_delivery: {
        run_ids: [], message_id: null, state: 'pending',
      } }) }).where('tenant_id', '=', input.tenantId).where('id', '=', input.jobId).execute()
    await trx.insertInto('agent_session_pending_event').values({
      id: causeId, tenant_id: input.tenantId, session_id: authority.sessionId,
      event_type: PRESENTATION_TERMINAL_WAKE_EVENT, dedupe_key: dedupeKey,
      merge_key: PRESENTATION_TERMINAL_WAKE_EVENT,
      event_payload: withSessionWakeCause({
        job_id: input.jobId, outcome: input.outcome, thread_id: authority.threadId,
        source_run_id: authority.runId, requested_by_user_id: authority.userId,
        result: input.terminalResult,
      }, { causeId, tenantId: input.tenantId, sessionId: authority.sessionId,
        sourceRunId: authority.runId, reason: PRESENTATION_TERMINAL_WAKE_REASON, availableAt: now }),
      created_at: now, processed_at: null,
    }).execute()
    await retainPresentationSessionWake(agentSessionScope(input.tenantId, trx), authority.sessionId, retainPendingSessionWakeCauseInStatePatch({ lock_status: session.active_run_id ? session.lock_status : 'idle', updated_at: now }, { targetStatus: session.status, currentNextRecheckAt: session.next_recheck_at, requestedNextRecheckAt: null, pendingWakeAt: now }) as never)
  })
}

export function createAudioPresentationDeps(
  db: Kysely<Database> = getDatabase()
): AudioPresentationDeps {
  const pages = () => createArtifactPagesStore(db as unknown as Kysely<PagesDatabase>)
  const deps: AudioPresentationDeps = {
    store: createKyselyAudioPresentationJobStore(db),
    now: () => new Date(),
    newId: () => randomUUID(),
    workerId: () => WORKER_ID,
    asUser: (tenantId, userId, fn) => runWithDatabaseTenantContext({ tenantId, userId }, fn),

    async authorizeRecording({ tenantId, userId, assetId }) {
      const recording = await voiceInputTranscriptionService.authorizeRecording(assetId, {
        tenantId,
        userId,
        requestId: null,
      })
      return {
        name: recording.name,
        mime: recording.mime,
        is_work_capture: recording.isWorkCapture,
      }
    },

    async describeSourceAsset({ tenantId, userId, assetId, chatThreadId }) {
      const access = await resolveAssetAccess({ db, input: {
        tenantId, userId, runtime: { chatThreadId },
      } })
      const row = await db
        .selectFrom('assets as a')
        .innerJoin('asset_versions as av', (join) =>
          join
            .onRef('av.asset_id', '=', 'a.id')
            .onRef('av.version_number', '=', 'a.current_version')
        )
        .select([
          'a.title as title',
          'a.original_filename as original_filename',
          'av.mime as mime',
          'a.work_capture_id as work_capture_id',
        ])
        .where('a.id', '=', assetId)
        .where('a.tenant_id', '=', tenantId)
        .where(assetAccessFilter('a', access))
        .where(internalToolBrokerResultExclusionPredicate('a.id'))
        .where(artifactRenderBackingExclusionPredicate('a.id'))
        .where('a.deleted_at', 'is', null)
        .where('av.deleted_at', 'is', null)
        .executeTakeFirst()
      if (!row)
        throw Object.assign(new Error('The file was not found among your files.'), {
          code: 'ASSET_NOT_FOUND',
        })
      return {
        name: row.title?.trim() || row.original_filename,
        mime: row.mime,
        is_work_capture: Boolean(row.work_capture_id),
      }
    },

    async prepareDocumentSource(input) {
      const { text: _text, source_notice: _notice, ...source } = await deps.readDocumentText!({
        ...input, prepareOnly: true,
      })
      return source
    },

    async readDocumentText({ tenantId, userId, assetId, assetVersionId, chatThreadId, signal, prepareOnly }) {
      let extractionJob: { id: string; job_type: 'text_extract' | 'ocr' } | null = null
      let originalMissing = false
      let completedRead = false
      let waitedForExistingJob = false
      for (;;) {
        signal?.throwIfAborted()
        const access = await resolveAssetAccess({ db, input: {
          tenantId, userId, runtime: { chatThreadId },
        } })
        const row = await db
          .selectFrom('assets as a')
          .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
          .leftJoin('asset_text as t', 't.asset_version_id', 'av.id')
          .select([
            'a.title as title',
            'a.original_filename as original_filename',
            'av.mime as mime',
            'av.id as asset_version_id',
            'av.status as version_status',
            'av.filename as filename',
            'av.storage_bucket as storage_bucket',
            'av.storage_path as storage_path',
            'a.no_ai_usage as no_ai_usage',
            'a.work_capture_id as work_capture_id',
            'a.processing_authorized_at as processing_authorized_at',
            't.text_plain as text',
            't.char_count as char_count',
            't.coverage_status as coverage_status',
            't.content_hash as content_hash',
            't.metadata_json as metadata_json',
            't.extraction_version as extraction_version',
            't.text_source as text_source',
          ])
          .where('a.id', '=', assetId)
          .where('a.tenant_id', '=', tenantId)
          .where(assetAccessFilter('a', access))
          .where(internalToolBrokerResultExclusionPredicate('a.id'))
          .where(artifactRenderBackingExclusionPredicate('a.id'))
          .where('a.deleted_at', 'is', null)
          .where('av.deleted_at', 'is', null)
          .where((eb) =>
            assetVersionId
              ? eb('av.id', '=', assetVersionId)
              : eb('av.version_number', '=', eb.ref('a.current_version'))
          )
          .executeTakeFirst()
        if (!row)
          throw Object.assign(new Error('The file was not found among your files.'), {
            code: 'ASSET_NOT_FOUND',
          })
        if (row.version_status === 'uploading') {
          throw Object.assign(new Error('The file upload is not complete yet.'), {
            code: 'ASSET_NOT_READY',
          })
        }
        if (row.no_ai_usage) {
          throw Object.assign(new Error('AI processing is disabled for this file.'), {
            code: 'ASSET_AI_USAGE_DISABLED',
          })
        }
        if (row.work_capture_id && !row.processing_authorized_at) {
          throw Object.assign(new Error('Processing of this capture has not been allowed yet.'), {
            code: 'ASSET_PROCESSING_NOT_AUTHORIZED',
          })
        }
        if ((row.mime ?? '').trim().toLowerCase().startsWith('audio/')) {
          throw Object.assign(new Error(SOURCE_NOT_A_DOCUMENT_DE), { code: 'SOURCE_NOT_A_DOCUMENT' })
        }
        const metadata =
          typeof row.metadata_json === 'string'
            ? (() => {
                try {
                  return JSON.parse(row.metadata_json) as Record<string, unknown>
                } catch {
                  return null
                }
              })()
            : (row.metadata_json as Record<string, unknown> | null)
        const coverage = row.coverage_status
        const metadataValid = metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
        const provenPartial = metadata?.output_truncated === true ||
          (metadata?.total_pages !== undefined && metadata.covered_pages !== undefined &&
            Number(metadata.covered_pages) < Number(metadata.total_pages)) ||
          (metadata?.failed_pages !== undefined && Number(metadata.failed_pages) > 0) ||
          (metadata?.worksheet_count !== undefined && metadata.extracted_worksheets !== undefined &&
            Number(metadata.extracted_worksheets) < Number(metadata.worksheet_count))
        const source = {
          name: row.title?.trim() || row.original_filename,
          mime: row.mime,
          is_work_capture: Boolean(row.work_capture_id),
          asset_version_id: row.asset_version_id,
        }
        const hash = createHash('sha256').update(row.text ?? '', 'utf8').digest('hex')
        const complete =
          Boolean(row.text?.trim()) &&
          Number(row.char_count) === row.text?.length &&
          metadataValid &&
          COMPLETE_ASSET_TEXT_COVERAGE.includes(coverage as never) &&
          metadata?.coverage_status === coverage &&
          !provenPartial &&
          (!metadata?.asset_version_id || metadata.asset_version_id === row.asset_version_id) &&
          row.content_hash === hash
        if (complete) return { ...source, text: row.text! }
        // A legacy default is availability, not a coverage certificate. Explicit corruption wins.
        const legacy = coverage === 'legacy_exact_available' &&
          row.extraction_version === 'legacy.asset_text.v0' && Boolean(row.text?.trim())
        const demonstrablyBroken =
          (metadata?.asset_version_id && metadata.asset_version_id !== row.asset_version_id) ||
          provenPartial ||
          (row.content_hash && row.content_hash !== hash) ||
          (Number(row.char_count) > 0 && Number(row.char_count) !== row.text?.length) ||
          (row.metadata_json && !metadataValid) ||
          (coverage === 'legacy_exact_available' && !row.text?.trim()) ||
          (legacy && metadata?.coverage_status && metadata.coverage_status !== coverage)
        if (demonstrablyBroken) {
          throw Object.assign(new Error(DOCUMENT_TEXT_NOT_COMPLETE_DE), {
            code: 'SOURCE_TEXT_NOT_COMPLETE',
          })
        }
        const support = resolveAssetTextExtractionSupport({ mime: row.mime, filename: row.filename })
        if (!support.supported) {
          throw Object.assign(new Error('Dieses Dateiformat kann derzeit nicht vollständig gelesen werden.'), {
            code: 'SOURCE_TEXT_NOT_COMPLETE',
          })
        }
        // The start path only authorizes and pins. All preparation runs inside the durable job,
        // after the service validated the originating conversation/task and recorded its lease.
        if (prepareOnly) return { ...source, text: '' }
        if (!signal) throw Object.assign(new Error(DOCUMENT_TEXT_NOT_COMPLETE_DE), {
          code: 'SOURCE_TEXT_NOT_COMPLETE',
        })
        if (legacy && originalMissing) return { ...source, text: row.text!, source_notice: {
          code: 'SOURCE_COMPLETENESS_UNVERIFIED',
          message: 'The stored document text was used, but its completeness could not be verified because the original file is unavailable.',
          message_de: 'Der gespeicherte Dokumenttext wurde verwendet; seine Vollständigkeit konnte nicht geprüft werden, weil die Originaldatei nicht mehr verfügbar ist.',
        } }
        if (!extractionJob) {
          if (legacy) {
            if (!row.storage_bucket || !row.storage_path) throw new CodedError(
              'SOURCE_ORIGINAL_LOCATION_UNAVAILABLE', 'The original file storage location could not be checked.'
            )
            const original = await getSupabaseServiceClient().storage
              .from(row.storage_bucket).download(row.storage_path)
            if (original.error || !original.data) {
              const failure = await thumbnailStorageError(original.error, 'download')
              if (failure.failureClass !== 'source_missing') throw failure
              originalMissing = true
              continue // Recheck permission, immutable version and current text after the probe.
            }
          }
          const config = createHeartbeatConfig({
            HEARTBEAT_ENABLED: process.env.HEARTBEAT_ENABLED,
            HEARTBEAT_ENABLED_LANES: process.env.HEARTBEAT_ENABLED_LANES,
            HEARTBEAT_ASSET_EXTRACT_ENABLED: process.env.HEARTBEAT_ASSET_EXTRACT_ENABLED,
          })
          const tenantScope = getAssetExtractTenantScope()
          if (!config.enabled || !config.assetExtractEnabled || !config.enabledLanes.includes('asset.extract') ||
              (tenantScope && !tenantScope.includes(tenantId))) {
            throw new CodedError('SOURCE_EXTRACTION_RUNTIME_UNAVAILABLE',
              'Canonical document extraction is disabled for this workspace.')
          }
          const jobType = row.text_source === 'ocr' ? 'ocr' : 'text_extract'
          const queued = await ensureAssetExtractionJob({ db, input: { tenantId, userId } }, {
            assetId, assetVersionId: row.asset_version_id, jobType, priority: 60,
            payload: { force: true, force_ocr: jobType === 'ocr',
              source: support.source, format: support.format,
              coverage_contract: 'prepared_asset_text.v1', requested_by_tool: 'presentation_create' },
          })
          if (!queued.id) throw new Error('SOURCE_EXTRACTION_NOT_QUEUED')
          const cutoff = getAssetExtractSourceCutoff({
            runtimeEnvironment: getCapturedRuntimeEnvironmentIfPresent(),
            cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
          })
          if (cutoff && queued.created_at && new Date(queued.created_at) < cutoff) {
            throw new CodedError('SOURCE_EXTRACTION_RUNTIME_UNAVAILABLE',
              'The existing source extraction job predates the canonical processing cutoff.')
          }
          extractionJob = { id: queued.id, job_type: jobType }
          // The canonical heartbeat dispatcher alone claims and dispatches this source job.
        }
        const job = await db.selectFrom('asset_processing_jobs')
          .select(['status', 'attempts', 'max_attempts', 'payload'])
          .where('tenant_id', '=', tenantId).where('id', '=', extractionJob.id)
          .where('asset_id', '=', assetId).where('asset_version_id', '=', row.asset_version_id)
          .where('job_type', '=', extractionJob.job_type)
          .executeTakeFirst()
        const presentationFreshJob = job?.payload?.force === true &&
          job.payload.requested_by_tool === 'presentation_create'
        if (job?.status === 'completed' && !completedRead) {
          completedRead = true
          continue // The source SELECT may have preceded the producer commit.
        }
        const exhausted = job?.status === 'failed' && Number(job.attempts) >= Number(job.max_attempts)
        if (job && !presentationFreshJob && !waitedForExistingJob &&
            (['completed', 'dead_letter'].includes(job.status) || exhausted)) {
          // Let the existing canonical job settle; the original request then gets ONE fresh
          // scoped job. Its failure is terminal here, never a loop of forced retries.
          waitedForExistingJob = true
          extractionJob = null
          completedRead = false
          continue
        }
        if (!job || ['completed', 'dead_letter', 'cancelled'].includes(job.status) || exhausted) {
          throw Object.assign(new Error('Die Datei konnte nicht vollständig gelesen werden; die Präsentation wurde nicht erstellt.'), {
            code: 'SOURCE_TEXT_NOT_COMPLETE', details: { extraction_job_id: extractionJob.id,
              extraction_status: job?.status ?? 'missing' },
          })
        }
        await deps.sleep(5_000, signal)
      }
    },

    settings: (tenantId) => audioPresentationSettingsService.getEffective(tenantId),
    async findCompleteTranscript(input) {
      try {
        const mailbox_access = await resolvePreparedObjectMailboxAccess(getDatabase(), { use: 'reading',
          tenantId: input.tenantId,
          userId: input.userId,
        })
        return await assetService.findAudioPresentationTranscript({ ...input, mailbox_access })
      } catch {
        return { status: 'unavailable', source: null }
      }
    },

    pinTemplate: (tenantId, template) =>
      getArtifactTemplateService().pinForNewArtifact(tenantId, { template }),

    async resolveTemplate(tenantId, pin) {
      const resolved = await getArtifactTemplateService().resolve({ tenantId, templatePin: pin })
      if (resolved.fallback_from !== null) {
        throw new CodedError(
          'TEMPLATE_NOT_FOUND',
          `The presentation template ${pin} this job was started with can no longer be read.`,
          { template_pin: pin }
        )
      }
      return {
        key: resolved.key,
        version: resolved.version,
        kind: resolved.record.kind,
        ...(resolved.record.master ? { master: resolved.record.master } : {}),
        ...(resolved.record.native ? { native: resolved.record.native } : {}),
        name: resolved.record.name,
        outline_instruction: resolved.outline_instruction,
        layout_hints: resolved.record.layout_hints,
      }
    },

    async conversationAccessible(tenantId, userId, conversationId) {
      const thread = await db
        .selectFrom('chat_threads')
        .select(['owner_user_id', 'visibility'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', conversationId)
        .executeTakeFirst()
      return Boolean(thread && (thread.owner_user_id === userId || thread.visibility === 'tenant'))
    },

    async taskAccessible(tenantId, _userId, taskId) {
      const task = await db
        .selectFrom('task')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', taskId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      return Boolean(task)
    },

    async transcribe(input): Promise<AudioPresentationTranscript> {
      try {
        if (input.reuseFrom && input.reuseFrom.asset_id !== input.assetId) {
          await assetService.copyAudioPresentationTranscript({
            tenantId: input.tenantId,
            userId: input.userId,
            sourceAssetId: input.reuseFrom.asset_id,
            targetAssetId: input.assetId,
          })
        }
        // A job reads a recording once: the selected model with its fallback, never compare mode.
        // This process's OWN transcription model, when the workspace gave it one. A settings read
        // that fails must never break a job that would otherwise transcribe with the workspace model.
        const model = await audioPresentationSettingsService
          .getTranscriptionModel(input.tenantId)
          .catch(() => null)
        // Coarse time marks: the presentation's speaker notes quote the recording with a time, and
        // a short recording has no segment boundaries to derive marks from - so this job path asks
        // the model for them. /work voice notes and every other caller keep today's transcript.
        return await transcribeAudioAsset({
          ...input,
          compare: false,
          coarse_time_marks: true,
          forceFresh: input.forceFresh,
          ...(model ? { model } : {}),
        })
      } catch (error) {
        // The transcript was produced and paid for but could not be stored: this run still
        // builds the deck from it, and says that the transcript itself was not kept.
        const coded = error as { code?: unknown; details?: { transcript?: unknown } } | null
        const carried = coded?.details?.transcript as AudioPresentationTranscript | undefined
        if (
          coded?.code === 'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED' &&
          carried &&
          typeof carried.text === 'string'
        ) {
          return { ...carried, persisted: false }
        }
        throw error
      }
    },

    outlineModel: (input) => createOutlineModel({ ...input, thinking: input.thinking as never }),

    async fit(tenantId, templatePin): Promise<OutlineFitPort | null> {
      const resolved = await getArtifactTemplateService().resolve({ tenantId, templatePin })
      if (resolved.record.native) return null // Native capacity comes from the real placeholder catalogue.
      const theme = resolved.theme
      // A template version that opts into dynamic fitting is measured at the sizes it resolves to,
      // so the capacity the outline model is told reflects its own minimum and maximum. Versions
      // without a fit block (every stored one, every built-in @1) resolve to today's fixed sizes,
      // so they measure exactly as before.
      const fit = resolveTemplateFit(resolved.record)
      const fitMode: 'fixed' | 'fit' = fit.mode
      return {
        // Measured once per template version in this process; the numbers do not change.
        capacity: () => {
          const cached = capacityByPin.get(templatePin)
          if (cached) return cached
          const measured = measureCapacity((specs) => measurePresentationFit(specs, theme, fit))
            .then((capacity) => capacityInstruction(capacity, fitMode))
            .catch((error) => {
              capacityByPin.delete(templatePin)
              throw error
            })
          capacityByPin.set(templatePin, measured)
          return measured
        },
        measure: async (spec) => (await measurePresentationFit([spec], theme, fit))[0] ?? [],
      }
    },
    estimateTokens: estimateTextTokensConservative,

    artifacts: {
      async findByIdempotencyKey(tenantId, idempotencyKey) {
        const store = pages()
        const operation = await store.findOperationByIdempotencyKey(tenantId, idempotencyKey)
        if (!operation) return null
        const found = await store.findOperationWithInstance(tenantId, operation.id)
        if (!found) return null
        return {
          artifact_ref: found.instance.public_id,
          revision_ref: operation.revision_id,
          operation_ref: operation.id,
          title: found.instance.title,
        }
      },
      async create(input) {
        const source = { schema: PRESENTATION_SPEC_SCHEMA, spec: input.spec }
        const title = input.title.trim()
        const receipt = await createCanonicalArtifactService(db).createWithFirstRevision(
          {
            type: 'presentation',
            title,
            summary: input.summary,
            source,
            // Written by a background process for its owner, not by an agent tool call.
            source_kind: 'system_created',
            source_schema_version: 1,
            outputs: input.outputs,
            idempotency_key: input.idempotencyKey,
            request_fingerprint: canonicalArtifactCreateRequestFingerprint({
              type: 'presentation',
              title,
              source,
              outputs: input.outputs,
            }),
            template_pin: input.templatePin,
          },
          // Private to the person who started the job: artifacts have an owner and no sharing.
          { tenant_id: input.tenantId, owner_user_id: input.userId, agent_id: input.agentId ?? null }
        )
        // Rendering starts now instead of at the next heartbeat tick; the tick stays the recovery.
        if (receipt.operation_ref && env.SARA_ARTIFACT_RENDER_LANE_ENABLED) {
          await dispatchRenderNow(db, {
            tenantId: input.tenantId,
            userId: input.userId,
            operationId: receipt.operation_ref,
          })
        }
        return {
          artifact_ref: receipt.artifact_ref,
          revision_ref: receipt.revision_ref,
          operation_ref: receipt.operation_ref,
        }
      },
      async renderState({
        tenantId,
        operationRef,
        revisionRef,
      }): Promise<AudioPresentationRenderState> {
        const store = pages()
        const operation = operationRef
          ? ((await store.findOperationWithInstance(tenantId, operationRef))?.operation ?? null)
          : await store.findLatestOperationForRevision(tenantId, revisionRef)
        if (!operation) return { state: 'queued' }
        if (operation.state === 'queued') return { state: 'queued' }
        if (operation.state === 'running') return { state: 'rendering' }
        if (operation.state === 'failed' || operation.state === 'cancelled') {
          const last = operation.last_error
          return {
            state: operation.state,
            error:
              last && typeof last.code === 'string' && typeof last.message === 'string'
                ? { code: last.code, message: last.message }
                : null,
          }
        }
        const slots = await store.listOutputSlots(tenantId, revisionRef)
        const files = slots.filter(slot => slot.role === 'primary' && (slot.format === 'pdf' || slot.format === 'pptx'))
        const notReady = files.filter(slot => slot.state !== 'ready').map(slot => slot.format)
        const previewFailure = files.some(slot => operation.requested_formats_json.includes(slot.format) &&
          (slot.evidence_json as Record<string, unknown>)?.native_preview_failure)
        if (files.length > 0 && notReady.length === 0 && !previewFailure) return { state: 'ready' }
        return { state: 'partial', failed_formats: notReady,
          ready_formats: files.filter(slot => slot.state === 'ready').map(slot => slot.format as 'pdf' | 'pptx'),
          preview_failure: previewFailure,
          output_states: files.map(slot => ({ format: slot.format, state: slot.state })) }
      },
    },

    async postCard({ tenantId, conversationId, jobId, artifact }) {
      const receipt = await persistCanonicalArtifactCard({
        db,
        tenantId,
        // The one card writer; without a chat turn it only needs the thread.
        runtime: { sessionId: jobId, runId: jobId, chatThreadId: conversationId },
        receipt: {
          artifact_ref: artifact.artifact_ref,
          revision_ref: artifact.revision_ref,
          operation_ref: artifact.operation_ref,
          state: 'queued',
          outputs: [],
          warnings: [],
        },
        operationKey: `audio_presentation:${jobId}`,
      })
      const failed = receipt.warnings.find((warning) => warning.code === 'CARD_PERSIST_FAILED')
      if (failed) throw new Error(failed.message)
      // The conversation moves up in the list, as it does for any new message.
      await db
        .updateTable('chat_threads')
        .set({ updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', conversationId)
        .execute()
    },

    async linkTaskResult(input) {
      const required = input.requiredOutputs ?? (input.outputCapability ? ['pptx'] : ['pdf', 'pptx'])
      const complete = required.every((format) => input.outputs.includes(format as 'pdf' | 'pptx'))
      // A Task that one AI employee delegated to another has ONE final result: the responsible
      // employee's, which is delivered to the delegator and wakes it (`resultDelivery.ts`). A deck
      // a person made from a recording is not that result, and the delivery refuses a final
      // result by anyone else. It is attached as a draft: visible on the Task and to the
      // employee working it, delivered to nobody, no session woken.
      const delegated = await (db as unknown as Kysely<any>)
        .selectFrom('agent_work_delegation')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('delegated_work_type', '=', 'task')
        .where('delegated_work_id', '=', input.taskId)
        .executeTakeFirst()
      const result = await taskService.createResult(
        {
          taskId: input.taskId,
          tenantId: input.tenantId,
          resultType: 'artifact_ref',
          title: input.title,
          content: input.summary,
          contentJson: {
            schema: 'task-artifact-ref.v1',
            artifact_ref: input.artifact.artifact_ref,
            revision_ref: input.artifact.revision_ref,
            required_outputs: required,
            ...(input.outputCapability ? { output_capability: input.outputCapability } : {}),
          },
          // Every selected format must be ready; unfinished formats keep the result a draft.
          status: complete && !delegated ? 'final' : 'draft',
        },
        {
          traceId: randomUUID(),
          actorType: 'user',
          actorId: input.userId,
          source: AUDIO_PRESENTATION_LANE,
          tenantId: input.tenantId,
        }
      )
      return result.id
    },

    async notifyFinished(input) {
      // The durable job card shows the failed attempt while its new generation runs. A terminal
      // wake here would become stale as soon as the retry advances and would block final delivery.
      if (input.notificationStage === 'retrying') return
      // Bell transport or an optional later model reply cannot hold the terminal chat card back.
      await publishPresentationTerminalWake(db, input)
      const sourceKind = input.sourceKind ?? 'audio'
      const sourceNounDe =
        sourceKind === 'text' ? 'Text' : sourceKind === 'document' ? 'Dokument' : 'Aufnahme'
      const sourceNounEn =
        sourceKind === 'text' ? 'text' : sourceKind === 'document' ? 'document' : 'recording'
      const sourceFromDe = sourceKind === 'audio' ? 'der Aufnahme' : `dem ${sourceNounDe}`
      await notificationService.notifyAudioPresentationFinished({
        tenantId: input.tenantId,
        sourceRunId: input.origin?.run_id,
        userId: input.userId,
        jobId: input.jobId,
        outcome: input.outcome,
        href: input.href,
        revisionId: input.revisionRef,
        metadata: input.metadata,
        text: ({ language }) => {
          const de = language === 'de'
          const reason = de ? (input.errorMessageDe ?? input.errorMessage) : input.errorMessage
          if (input.outcome === 'failed') {
            // Bell text shares the card's plain failure boundary; raw provider/render diagnostics
            // remain in the job's Details rather than leaking into a notification preview.
            const code = input.metadata.error_code
            const failureReason = code === 'OUTLINE_SLIDE_LIMIT'
              ? de ? 'Die Gliederung überschreitet die zulässige Folienzahl.' : 'The outline exceeds the allowed slide count.'
              : code === 'RENDER_FAILED'
                ? de ? 'Die Präsentationsdateien konnten nicht erstellt werden.' : 'The presentation files could not be created.'
                : code === 'SOURCE_INVALID' || code === 'OUTLINE_INVALID'
                  ? de ? 'Die Gliederung konnte nicht als gültige Präsentation verarbeitet werden.' : 'The outline could not be processed as a valid presentation.'
                  : de ? 'Die Präsentation konnte wegen eines Verarbeitungsfehlers nicht erstellt werden. Details sind beim Auftrag verfügbar.' : 'A processing error prevented the presentation from being created. Details are available with the job.'
            return {
              title: de
                ? `Präsentation aus „${input.recordingName}“ konnte nicht erstellt werden`
                : `The presentation from "${input.recordingName}" could not be created`,
              body: failureReason,
            }
          }
          if (input.outcome === 'partial') {
            return {
              title: de
                ? `Präsentation fertig, aber unvollständig: ${input.title}`
                : `Presentation ready, but incomplete: ${input.title}`,
              body: reason,
            }
          }
          return {
            title: de
              ? `Präsentation fertig: ${input.title}`
              : `Presentation ready: ${input.title}`,
            body: de
              ? `Aus ${sourceFromDe} „${input.recordingName}“ erstellt.`
              : `Created from the ${sourceNounEn} "${input.recordingName}".`,
          }
        },
      })
    },

    async notifyOutlineKeyIssue({ tenantId, userId, issue, provider, model }) {
      const at = new Date()
      const availableAgainAt =
        issue.retryAfterMs !== null ? new Date(at.getTime() + issue.retryAfterMs) : null
      await notificationService.notifyProviderKeyIssue({
        tenantId,
        actorUserId: userId,
        credentialId: null,
        // Same provider/window key as the accounting observer, including retries and fallback.
        dedupeKey: providerOutageDedupeKey(provider, at),
        severity: issue.reason === 'PROVIDER_QUOTA_EXHAUSTED' ? 'warning' : 'error',
        metadata: {
          provider: provider.toLowerCase(),
          model,
          workload: AUDIO_PRESENTATION_LANE,
          reason: issue.reason,
          quota_limit: issue.quotaLimit,
          available_again_at: availableAgainAt?.toISOString() ?? null,
          observed_at: at.toISOString(),
        },
        text: ({ language, timeZone }) =>
          describeProviderKeyIssue({
            locale: language,
            provider,
            model,
            issue,
            availableAgainAt,
            timeZone,
          }),
      })
    },

    budgetResumeAt: ({ tenantId, now, error }) =>
      resolvePreparedWorkBudgetResumeAt(db, {
        tenantId,
        now,
        hint: preparedWorkBudgetResumeHint(error),
      }),

    async dispatch(job: AudioPresentationDispatch) {
      const data: AudioPresentationQueueJobData = {
        tenant_id: job.tenant_id,
        lane: 'artifact.render',
        item_id: job.job_id,
        item_type: AUDIO_PRESENTATION_QUEUE_ITEM_TYPE,
        worker_id: WORKER_ID,
        user_id: job.user_id,
        claimed_at: new Date().toISOString(),
        lease_until: job.lease_until,
        generation: job.generation,
      }
      await getHeartbeatArtifactRenderQueue().add(
        `${AUDIO_PRESENTATION_LANE}:${job.job_id}`,
        data as never,
        heartbeatJobOptions({
          // One queue job per claim: an older claim can never be queued twice.
          jobId: heartbeatLeaseJobId({
            lane: AUDIO_PRESENTATION_LANE,
            itemId: job.job_id,
            leaseGeneration: job.generation,
          }),
        })
      )
    },

    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        const timer = setTimeout(done, ms)
        function done() {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          resolve()
        }
        signal.addEventListener('abort', done, { once: true })
      }),

    setInterval(fn, ms) {
      const timer = setInterval(fn, ms)
      // A heartbeat must not keep a stopping worker process alive.
      timer.unref?.()
      return { stop: () => clearInterval(timer) }
    },

    kick() {
      // After the run's own writes; a failure here only means the heartbeat sweep does it.
      setImmediate(() => {
        runWithDatabaseTenantContext(
          { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
          () => getAudioPresentationService().sweep()
        ).catch((error) =>
          console.warn('[audio_presentation.kick_failed]', {
            error: error instanceof Error ? error.message : String(error),
          })
        )
      })
    },

    log: (event, fields) => console.warn(`[${event}]`, fields),
  }
  return deps
}

/** Template pin → the measured capacity paragraph (see `audioPresentationFit.ts`). */
const capacityByPin = new Map<string, Promise<string>>()

/**
 * Claims the render operation of a deck this process just created and puts it on the render
 * queue — what the `artifact.render` lane does at its next tick, without the wait. A lost race
 * with the tick, or a queue that cannot be reached, is not an error: the tick renders it.
 */
async function dispatchRenderNow(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; operationId: string }
): Promise<void> {
  try {
    const claimed = await claimArtifactRenderOperation(db, {
      tenantId: input.tenantId,
      operationId: input.operationId,
      now: new Date(),
      leaseWindowMs: env.SARA_ARTIFACT_RENDER_CLAIM_WINDOW_SECONDS * 1_000,
      processingCutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    })
    const fence = fenceNumber(claimed.fence)
    const data: ArtifactRenderJobData = {
      tenant_id: input.tenantId,
      lane: 'artifact.render',
      item_id: claimed.id,
      item_type: 'artifact_render_operation',
      worker_id: WORKER_ID,
      user_id: input.userId,
      claimed_at: new Date().toISOString(),
      lease_until: new Date(
        Date.now() + env.SARA_ARTIFACT_RENDER_CLAIM_WINDOW_SECONDS * 1_000
      ).toISOString(),
      operation_fence: fence,
      artifact_id: claimed.artifact_id,
      revision_id: claimed.revision_id,
    }
    await getHeartbeatArtifactRenderQueue().add(
      `artifact.render:${claimed.id}`,
      data,
      heartbeatJobOptions({
        jobId: heartbeatLeaseJobId({
          lane: 'artifact.render',
          itemId: claimed.id,
          leaseGeneration: fence,
        }),
      })
    )
  } catch (error) {
    console.warn('[audio_presentation.render_dispatch_deferred]', {
      operation_id: input.operationId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

let instance: AudioPresentationService | null = null

export function getAudioPresentationService(): AudioPresentationService {
  instance ??= new AudioPresentationService(createAudioPresentationDeps())
  return instance
}

/** Heartbeat housekeeping of the `artifact.render` lane (platform worker context). */
export async function sweepAudioPresentationJobs(): Promise<{
  seen: number
  dispatched: number
  failed: number
}> {
  return getAudioPresentationService().sweep()
}

/** Worker side of a dispatched job: start the run in this process, answer at once. */
export async function acceptAudioPresentationQueueJob(
  data: AudioPresentationQueueJobData
): Promise<{ started: boolean; reason: string }> {
  const { started, reason } = await getAudioPresentationService().accept({
    tenant_id: data.tenant_id,
    user_id: data.user_id,
    job_id: data.item_id,
    generation: data.generation,
    lease_until: data.lease_until,
  })
  return { started, reason }
}
