import { agentSessionScope, getPresentationActiveRunActor, getPresentationSourceBinding } from '../../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { TenantAccessService, TenantAccessError } from '../TenantAccessService'
import type { PresentationSourceState } from './presentationSource'

/**
 * The durable record of one "Audio → Präsentation" job.
 *
 * It lives in the existing generic job ledger `ai_knowledge_job` — no table of its own:
 * `job_type = 'audio_presentation'`, `entity_type = 'asset'`, `entity_id` = the recording,
 * `user_id` = the person who started it, `processed_items` / `total_items` = transcribed pieces,
 * `metadata_json` = the state below. The table has no CHECK on `job_type` or `status` and an
 * index on `(tenant_id, entity_type, entity_id)`, which is the "jobs for an asset" read.
 */
export const AUDIO_PRESENTATION_JOB_TYPE = 'audio_presentation' as const
export const AUDIO_PRESENTATION_JOB_ENTITY_TYPE = 'asset' as const
export const AUDIO_PRESENTATION_TEXT_ENTITY_TYPE = 'audio_presentation_text' as const
export const AUDIO_PRESENTATION_JOB_SCHEMA = 'audio-presentation-job.v1' as const
/**
 * The outline requests of a job exactly as they were sent, with the raw answers: a second ledger
 * row (`entity_type = 'audio_presentation_job'`, `entity_id` = the job), read by nobody but the
 * job's own service. It holds the transcript, so it is as private as the job.
 */
export const AUDIO_PRESENTATION_TRACE_JOB_TYPE = 'audio_presentation_trace' as const
export const AUDIO_PRESENTATION_TRACE_ENTITY_TYPE = 'audio_presentation_job' as const
export const AUDIO_PRESENTATION_TRACE_SCHEMA = 'audio-presentation-trace.v1' as const

export const AUDIO_PRESENTATION_ACTIVE_STATUSES = [
  'queued',
  'transcribing',
  'outlining',
  'rendering',
] as const
export const AUDIO_PRESENTATION_TERMINAL_STATUSES = [
  'done',
  'partial',
  'failed',
  'cancelled',
] as const
export type AudioPresentationActiveStatus = (typeof AUDIO_PRESENTATION_ACTIVE_STATUSES)[number]
export type AudioPresentationTerminalStatus = (typeof AUDIO_PRESENTATION_TERMINAL_STATUSES)[number]
export type AudioPresentationStatus =
  | AudioPresentationActiveStatus
  | AudioPresentationTerminalStatus

export function isTerminalStatus(status: string): status is AudioPresentationTerminalStatus {
  return (AUDIO_PRESENTATION_TERMINAL_STATUSES as readonly string[]).includes(status)
}

export type AudioPresentationOriginKind = 'chat' | 'work_capture' | 'task' | 'api' | 'dam' | 'lane_test'

export interface AudioPresentationOrigin {
  /** Explicit caller provenance; lane_test is stored, never inferred from content. */
  kind: AudioPresentationOriginKind
  /** Trusted starting agent; absent for historical jobs and non-agent entrypoints. */
  agent_id?: string | null
  conversation_id: string | null
  /** Server runtime identity; absent on public API and historical jobs. */
  session_id?: string | null
  run_id?: string | null
  task_id: string | null
  capture_id: string | null
}

export interface AudioPresentationMissingRange {
  from_seconds: number
  to_seconds: number
  reason: string
}

export interface AudioPresentationJobError {
  code: string
  /** One plain sentence for the person. */
  message: string
  /** The same sentence in German (the notification is written in the person's language). */
  message_de?: string
  details?: Record<string, unknown>
}

/** What a running job is doing inside its status; `null` when the status says it all. */
export type AudioPresentationPhase =
  | 'preparing'
  | 'transcribing'
  | 'summarising'
  | 'extracting'
  | 'outlining'
  | 'checking'
  | 'fitting'
  | 'rendering'

/** Getting a long recording ready: download, then one pass that finds pauses, then the cut. */
export interface AudioPresentationPreparation {
  step: 'download' | 'analyse' | 'split' | 'ready'
  downloaded_bytes: number | null
  total_bytes: number | null
  /** Milliseconds each finished step took. */
  elapsed_ms: { download?: number; analyse?: number; split?: number }
}

export interface AudioPresentationJobState {
  schema: typeof AUDIO_PRESENTATION_JOB_SCHEMA
  /** What the caller asked for, unchanged. */
  input: {
    /** Missing on older stored jobs; those remain audio jobs on `asset_id`. */
    source?: PresentationSourceState
    outputs?: Array<'pdf' | 'pptx'>
    template: string | null
    title: string | null
    language: string | null
    focus: string | null
    /** Optional on older jobs; excludes the opening title slide. */
    requested_content_slide_count?: number
    /** Exact original person request quote for model-interpreted Chat counts. */
    requested_content_slide_count_source?: string
  }
  origin: AudioPresentationOrigin
  recording: { name: string; mime: string; is_work_capture: boolean }
  /**
   * The process settings in force when the job started. A later settings edit does not change a
   * running job; the template is pinned to its version for the same reason.
   */
  effective: {
    settings_revision: number
    template_key: string
    template_version: number
    template_pin: string
    instruction: string
    outputs: Array<'pdf' | 'pptx'>
    output_capability?: { formats: ['pptx']; reason: 'NATIVE_TEMPLATE_PPTX_ONLY' }
    outline_model_profile: string | null
    /** Thinking of the outline request (`off` for jobs stored before the setting existed). */
    outline_thinking?: string
    /** Enabled only when the job is newly created; absence preserves older jobs' pipeline. */
    shorten_before_split?: boolean
    existing_transcript_mode?: 'ask' | 'reuse' | 'fresh'
    transcript_choice?: 'reuse' | 'fresh'
    transcript_check_status?: 'checked' | 'unavailable'
  }
  phase?: AudioPresentationPhase | null
  preparation?: AudioPresentationPreparation | null
  /** Stored outline requests and answers of this job (content is in the trace record). */
  trace?: { requests: number } | null
  /** Why a deck that was built must not be reported as complete (checks failed or did not run). */
  incomplete?: Array<{ code: string; message: string; message_de?: string; message_en?: string }>
  run: {
    /** Fence: every claim advances it; a runner with an older number stops writing. */
    generation: number
    /** Runner starts that counted (a budget hold gives its attempt back). */
    attempts: number
    /**
     * Automatic retries of the WHOLE job that were spent after an unexpected or transient failure
     * (see `RETRYABLE_JOB_CODES` and `AUDIO_PRESENTATION_FAILURE_RETRIES`). A job that used them all
     * fails and tells the user; a job stored before this field existed has spent none.
     */
    failure_retries?: number
    /** Diagnostic from the existing single transient retry, retained if the next attempt fails differently. */
    failure_retry_error?: AudioPresentationJobError
    /** One visible new run after final failure; never reset by claims or internal retries. */
    automatic_rerun?: {
      count: 1
      failed_at: string
      error: AudioPresentationJobError
      strategy: 'unchanged' | 'condense'
      max_content_slides?: number
      notified?: boolean
    }
    worker_id: string | null
    /** ISO time until which the current claim or runner owns the job. */
    lease_until: string | null
    /** ISO time of the last sign of life of a worker for this job (start, progress, heartbeat). */
    alive_at: string | null
    /** True while a worker saw the job but had no free slot for it. */
    waiting_for_slot: boolean
  }
  /** Waiting for something outside the job (the AI budget); not a failure, not an attempt. */
  hold: {
    reason: 'AI_BUDGET_EXHAUSTED'
    since: string
    until: string
    phase: 'transcribing' | 'outlining'
    source_code: string | null
  } | null
  transcript: {
    status: 'complete' | 'partial'
    language: string | null
    duration_seconds: number | null
    reused: boolean
    /** DAM file of the full transcript; `null` for a Work capture (its transcript stays private). */
    asset_id: string | null
    missing_ranges: AudioPresentationMissingRange[]
    /** False when the paid transcript could not be stored and only this run could use it. */
    persisted: boolean
  } | null
  /** Exact source of a same-owner, same-content complete transcript reused by this job. */
  transcript_reused_from?: {
    asset_id: string
    name: string
    uploaded_at: string
    model: string | null
  } | null
  outline: Record<string, unknown> | null
  artifact: {
    artifact_ref: string
    revision_ref: string
    operation_ref: string | null
    title: string
    idempotency_key: string
    card_posted: boolean
    task_result_id: string | null
  } | null
  warnings: Array<{ code: string; message: string }>
  error: AudioPresentationJobError | null
  /** Outcome the bell notification was sent for; `null` until it was. */
  notified: AudioPresentationTerminalStatus | null
  /** Durable Chat wake admission, separate from the deck's render outcome. */
  chat_delivery?: { state: 'pending' | 'blocked' | 'queued'; reason: string | null }
}

export interface AudioPresentationJobRow {
  id: string
  tenant_id: string
  user_id: string
  asset_id: string
  status: AudioPresentationStatus
  segments_done: number
  segments_total: number
  error_message: string | null
  state: AudioPresentationJobState
  created_at: Date
  updated_at: Date
  started_at: Date | null
  finished_at: Date | null
}

/** Source for a stored job. Legacy rows continue to mean audio from their asset_id. */
export function jobSourceOf(row: AudioPresentationJobRow): PresentationSourceState {
  return row.state?.input?.source ?? { kind: 'audio', asset_id: row.asset_id }
}

/** Pasted text has no asset, so its ledger row is keyed by its own job id. */
export function jobEntityTypeOf(row: AudioPresentationJobRow): string {
  return entityTypeForPresentationSource(jobSourceOf(row))
}

export function entityTypeForPresentationSource(source: PresentationSourceState): string {
  return source.kind === 'text'
    ? AUDIO_PRESENTATION_TEXT_ENTITY_TYPE
    : AUDIO_PRESENTATION_JOB_ENTITY_TYPE
}

export interface AudioPresentationJobPatch {
  status?: AudioPresentationStatus
  segments_done?: number
  segments_total?: number
  error_message?: string | null
  state?: AudioPresentationJobState
  started_at?: Date | null
  finished_at?: Date | null
  /** Every write moves `updated_at`: it is "last time a live worker saw or advanced the job". */
  now: Date
}

export interface AudioPresentationTraceRecord {
  schema: typeof AUDIO_PRESENTATION_TRACE_SCHEMA
  job_id: string
  requests: unknown[]
}

/** Row-locked read-modify-write; returning `null` from `change` leaves the row untouched. */
export interface AudioPresentationJobStore {
  /** Appends one request/answer to the job's trace record; answers how many it holds now. */
  appendTrace(input: {
    tenantId: string
    userId: string
    jobId: string
    entry: unknown
    now: Date
  }): Promise<number>
  /** The trace of a job; `null` when none was stored. */
  readTrace(tenantId: string, jobId: string): Promise<AudioPresentationTraceRecord | null>
  insert(row: AudioPresentationJobRow): Promise<void>
  get(tenantId: string, jobId: string): Promise<AudioPresentationJobRow | null>
  listForAsset(
    tenantId: string,
    assetId: string,
    limit: number,
    entityType?: string
  ): Promise<AudioPresentationJobRow[]>
  /** Exact pinned source, tenant and acting owner; no capped cross-user candidate scan. */
  listUnfinishedForSource(tenantId: string, userId: string, source: PresentationSourceState): Promise<AudioPresentationJobRow[]>
  /** Every job attached to one accessible chat conversation, in chronological order. */
  listForConversation(tenantId: string, conversationId: string): Promise<AudioPresentationJobRow[]>
  /** Exact owner-scoped lookup for a produced artifact, independent of its original source origin. */
  listByArtifact(tenantId: string, userId: string, artifactRef: string): Promise<AudioPresentationJobRow[]>
  /** Unfinished jobs and new bound-Chat terminal jobs awaiting notify; existing sweep only. */
  listActive(limit: number): Promise<AudioPresentationJobRow[]>
  mutate(
    tenantId: string,
    jobId: string,
    change: (row: AudioPresentationJobRow) => AudioPresentationJobPatch | null
  ): Promise<{ row: AudioPresentationJobRow; changed: boolean } | null>
}

type JobRecord = {
  id: string
  tenant_id: string
  user_id: string | null
  entity_id: string | null
  status: string
  processed_items: number
  total_items: number
  error_message: string | null
  metadata_json: unknown
  created_at: Date
  updated_at: Date
  started_at: Date | null
  finished_at: Date | null
}

const COLUMNS = [
  'id',
  'tenant_id',
  'user_id',
  'entity_id',
  'status',
  'processed_items',
  'total_items',
  'error_message',
  'metadata_json',
  'created_at',
  'updated_at',
  'started_at',
  'finished_at',
] as const

function toRow(record: JobRecord): AudioPresentationJobRow | null {
  const state =
    typeof record.metadata_json === 'string'
      ? (JSON.parse(record.metadata_json) as AudioPresentationJobState)
      : (record.metadata_json as AudioPresentationJobState | null)
  if (!state || state.schema !== AUDIO_PRESENTATION_JOB_SCHEMA) return null
  if (!record.user_id || !record.entity_id) return null
  return {
    id: record.id,
    tenant_id: record.tenant_id,
    user_id: record.user_id,
    asset_id: record.entity_id,
    status: record.status as AudioPresentationStatus,
    segments_done: record.processed_items,
    segments_total: record.total_items,
    error_message: record.error_message,
    state,
    created_at: new Date(record.created_at),
    updated_at: new Date(record.updated_at),
    started_at: record.started_at ? new Date(record.started_at) : null,
    finished_at: record.finished_at ? new Date(record.finished_at) : null,
  }
}

function progressPercentage(done: number, total: number, status: string): number {
  if (status === 'done' || status === 'partial') return 100
  if (total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)))
}

export function createKyselyAudioPresentationJobStore(
  db: Kysely<Database>
): AudioPresentationJobStore {
  const base = (handle: Kysely<Database> | Transaction<Database>) =>
    handle
      .selectFrom('ai_knowledge_job')
      .select(COLUMNS)
      .where('job_type', '=', AUDIO_PRESENTATION_JOB_TYPE)
  return {
    async insert(row) {
      await db
        .insertInto('ai_knowledge_job')
        .values({
          id: row.id,
          tenant_id: row.tenant_id,
          user_id: row.user_id,
          job_type: AUDIO_PRESENTATION_JOB_TYPE,
          entity_type: jobEntityTypeOf(row),
          entity_id: row.asset_id,
          status: row.status,
          progress_percentage: 0,
          processed_items: row.segments_done,
          total_items: row.segments_total,
          error_message: row.error_message,
          metadata_json: JSON.stringify(row.state),
          created_at: row.created_at,
          updated_at: row.updated_at,
          started_at: row.started_at,
          finished_at: row.finished_at,
        })
        .execute()
    },
    async get(tenantId, jobId) {
      const record = await base(db)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', jobId)
        .executeTakeFirst()
      return record ? toRow(record as JobRecord) : null
    },
    async listForAsset(tenantId, assetId, limit, entityType = AUDIO_PRESENTATION_JOB_ENTITY_TYPE) {
      const records = await base(db)
        .where('tenant_id', '=', tenantId)
        .where('entity_type', '=', entityType)
        .where('entity_id', '=', assetId)
        .orderBy('created_at', 'desc')
        .limit(limit)
        .execute()
      return records.flatMap((record) => toRow(record as JobRecord) ?? [])
    },
    async listUnfinishedForSource(tenantId, userId, source) {
      let query = base(db)
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('entity_type', '=', entityTypeForPresentationSource(source))
        .where('status', 'in', [...AUDIO_PRESENTATION_ACTIVE_STATUSES])
        .where(sql<string>`coalesce(metadata_json #>> '{input,source,kind}', 'audio')`, '=', source.kind)
      if (source.kind === 'text') {
        query = query.where(sql<string>`metadata_json #>> '{input,source,text}'`, '=', source.text)
      } else {
        query = query.where('entity_id', '=', source.asset_id)
        if (source.kind === 'document') {
          query = query.where(sql<string>`metadata_json #>> '{input,source,asset_version_id}'`, '=', source.asset_version_id)
        }
      }
      const records = await query.orderBy('created_at', 'desc').execute()
      return records.flatMap((record) => toRow(record as JobRecord) ?? [])
    },
    async listForConversation(tenantId, conversationId) {
      const records = await base(db)
        .where('tenant_id', '=', tenantId)
        .where(sql<string>`metadata_json #>> '{origin,conversation_id}'`, '=', conversationId)
        .orderBy('created_at', 'asc')
        .execute()
      return records.flatMap((record) => toRow(record as JobRecord) ?? [])
    },
    async listByArtifact(tenantId, userId, artifactRef) {
      const records = await base(db)
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where(sql<string>`metadata_json #>> '{artifact,artifact_ref}'`, '=', artifactRef)
        .orderBy('created_at', 'desc')
        .execute()
      return records.flatMap((record) => toRow(record as JobRecord) ?? [])
    },
    async listActive(limit) {
      const records = await base(db)
        .where((eb) => eb.or([
          eb('status', 'in', [...AUDIO_PRESENTATION_ACTIVE_STATUSES]),
          eb.and([
            eb('status', 'in', ['done', 'partial', 'failed']),
            sql<boolean>`metadata_json ->> 'notified' is distinct from status`,
            sql<boolean>`metadata_json #>> '{chat_delivery,state}' is distinct from 'blocked'`,
          ]),
        ]))
        .orderBy('created_at', 'asc')
        .limit(limit)
        .execute()
      return records.flatMap((record) => toRow(record as JobRecord) ?? [])
    },
    async appendTrace({ tenantId, userId, jobId, entry, now }) {
      return db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('ai_knowledge_job')
          .select(['id', 'metadata_json'])
          .where('job_type', '=', AUDIO_PRESENTATION_TRACE_JOB_TYPE)
          .where('tenant_id', '=', tenantId)
          .where('entity_type', '=', AUDIO_PRESENTATION_TRACE_ENTITY_TYPE)
          .where('entity_id', '=', jobId)
          .forUpdate()
          .executeTakeFirst()
        const stored =
          typeof existing?.metadata_json === 'string'
            ? (JSON.parse(existing.metadata_json) as AudioPresentationTraceRecord)
            : ((existing?.metadata_json as AudioPresentationTraceRecord | undefined) ?? null)
        const record: AudioPresentationTraceRecord = {
          schema: AUDIO_PRESENTATION_TRACE_SCHEMA,
          job_id: jobId,
          requests: [...(Array.isArray(stored?.requests) ? stored!.requests : []), entry],
        }
        if (existing) {
          await trx
            .updateTable('ai_knowledge_job')
            .set({
              metadata_json: JSON.stringify(record),
              processed_items: record.requests.length,
              total_items: record.requests.length,
              updated_at: now,
            })
            .where('tenant_id', '=', tenantId)
            .where('id', '=', existing.id)
            .where('job_type', '=', AUDIO_PRESENTATION_TRACE_JOB_TYPE)
            .execute()
        } else {
          await trx
            .insertInto('ai_knowledge_job')
            .values({
              id: randomUUID(),
              tenant_id: tenantId,
              user_id: userId,
              job_type: AUDIO_PRESENTATION_TRACE_JOB_TYPE,
              entity_type: AUDIO_PRESENTATION_TRACE_ENTITY_TYPE,
              entity_id: jobId,
              // A record, not work: it is never picked up by anything.
              status: 'completed',
              progress_percentage: 100,
              processed_items: 1,
              total_items: 1,
              error_message: null,
              metadata_json: JSON.stringify(record),
              created_at: now,
              updated_at: now,
              started_at: now,
              finished_at: now,
            })
            .execute()
        }
        return record.requests.length
      })
    },
    async readTrace(tenantId, jobId) {
      const row = await db
        .selectFrom('ai_knowledge_job')
        .select(['metadata_json'])
        .where('job_type', '=', AUDIO_PRESENTATION_TRACE_JOB_TYPE)
        .where('tenant_id', '=', tenantId)
        .where('entity_type', '=', AUDIO_PRESENTATION_TRACE_ENTITY_TYPE)
        .where('entity_id', '=', jobId)
        .executeTakeFirst()
      if (!row) return null
      const record =
        typeof row.metadata_json === 'string'
          ? (JSON.parse(row.metadata_json) as AudioPresentationTraceRecord)
          : (row.metadata_json as AudioPresentationTraceRecord)
      return record?.schema === AUDIO_PRESENTATION_TRACE_SCHEMA ? record : null
    },
    async mutate(tenantId, jobId, change) {
      return db.transaction().execute(async (trx) => {
        const record = await base(trx)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', jobId)
          .forUpdate()
          .executeTakeFirst()
        const row = record ? toRow(record as JobRecord) : null
        if (!row) return null
        const patch = change(row)
        if (!patch) return { row, changed: false }
        const next: AudioPresentationJobRow = {
          ...row,
          status: patch.status ?? row.status,
          segments_done: patch.segments_done ?? row.segments_done,
          segments_total: patch.segments_total ?? row.segments_total,
          error_message:
            patch.error_message === undefined ? row.error_message : patch.error_message,
          state: patch.state ?? row.state,
          started_at: patch.started_at === undefined ? row.started_at : patch.started_at,
          finished_at: patch.finished_at === undefined ? row.finished_at : patch.finished_at,
          updated_at: patch.now,
        }
        await trx
          .updateTable('ai_knowledge_job')
          .set({
            status: next.status,
            progress_percentage: progressPercentage(
              next.segments_done,
              next.segments_total,
              next.status
            ),
            processed_items: next.segments_done,
            total_items: next.segments_total,
            error_message: next.error_message,
            metadata_json: JSON.stringify(next.state),
            started_at: next.started_at,
            finished_at: next.finished_at,
            updated_at: next.updated_at,
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', jobId)
          .where('job_type', '=', AUDIO_PRESENTATION_JOB_TYPE)
          .execute()
        return { row: next, changed: true }
      })
    },
  }
}

/** Presentation-only wake authority; never recover identity from a latest thread session. */
export const PRESENTATION_TERMINAL_WAKE_EVENT = 'session.presentation_finished' as const
export const PRESENTATION_TERMINAL_WAKE_REASON = 'presentation.finished' as const

export async function verifyPresentationChatOrigin(
  db: Kysely<Database> | Transaction<Database>,
  input: { tenantId: string; userId: string; origin: AudioPresentationOrigin }
): Promise<{ sessionId: string; runId: string; threadId: string; userId: string }> {
  const { origin, tenantId, userId } = input
  if (origin.kind !== 'chat' || !origin.session_id || !origin.run_id || !origin.conversation_id) {
    throw new Error('PRESENTATION_CHAT_ORIGIN_UNAVAILABLE: no trusted originating Chat run')
  }
  const source = await getPresentationSourceBinding(agentSessionScope(tenantId, db), {runId: origin.run_id, sessionId: origin.session_id, threadId: origin.conversation_id})
  if (!source || source.session_type !== 'chat' || source.source_entity_type !== 'chat_thread' ||
      source.agent_id !== source.turn_agent_id ||
      source.requested_by_user_id !== userId || source.agent_session_id !== origin.session_id ||
      source.thread_id !== origin.conversation_id || ['paused', 'cancelled'].includes(source.status) ||
      source.turn_status === 'cancelled' || source.cancel_requested_at ||
      (source.owner_user_id !== userId && source.visibility !== 'tenant')) {
    throw new Error('PRESENTATION_CHAT_ORIGIN_DENIED: originating actor, run, session or current thread access differs')
  }
  if (source.active_run_id && source.active_run_id !== origin.run_id) {
    const active = await getPresentationActiveRunActor(agentSessionScope(tenantId, db), source.active_run_id, origin.session_id)
    if (!active || (!active.finished_at && active.requested_by_user_id !== userId)) {
      throw new Error('PRESENTATION_CHAT_REQUESTER_CONFLICT: active run does not act for the originating user')
    }
  }
  // Same fresh tenant authority as authenticated ingress; retain the caller's transaction.
  const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
    userId, requestedTenantId: tenantId,
  }).catch((error) => {
    if (error instanceof TenantAccessError) {
      throw new Error('PRESENTATION_CHAT_ORIGIN_DENIED: current tenant access unavailable')
    }
    throw error
  })
  if (access.tenantId !== tenantId) throw new Error('PRESENTATION_CHAT_ORIGIN_DENIED: current tenant access unavailable')
  return { sessionId: origin.session_id, runId: origin.run_id, threadId: origin.conversation_id, userId }
}
