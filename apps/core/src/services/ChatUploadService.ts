import crypto from 'crypto'
import { isAudioUploadMime } from '@sara/contracts'
import { Kysely } from 'kysely'
import { Database, getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { chatThreadReadableBy } from './ProactivePrivacy'
import { UploadResourceLifecycleService } from './UploadResourceLifecycleService'

export type ChatUploadReadiness =
  | 'ready'
  | 'ready_partial'
  | 'queued_runnable'
  | 'running'
  | 'blocked'
  | 'unsupported'
  | 'cancelled'
  | 'failed'

export interface CreateChatUploadDraftInput {
  tenant_id: string
  user_id: string
  thread_id: string
  asset_id: string
  asset_version_id: string
  original_filename: string
  mime_snapshot: string
  size_bytes: number
  checksum: string
}

export interface ChatUploadDraftProjection {
  id: string
  status: 'ready' | 'preparing' | 'blocked' | 'unsupported' | 'cancelled' | 'failed'
  readiness: ChatUploadReadiness
  asset_id: string
  asset_version_id: string
  original_filename: string
  mime: string
  size_bytes: number
  checksum: string
  coverage_status: string | null
  text_char_count: number | null
  error: Record<string, unknown> | null
  expires_at: Date
}

export interface AssetExtractionRuntimeState {
  runnable: boolean
  reason: string | null
  last_seen_at: Date | null
}

const CHAT_VISION_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export function isChatVisionImageMime(mimeValue: string | null | undefined): boolean {
  const mime = mimeValue?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return CHAT_VISION_IMAGE_MIMES.has(mime)
}

export function isStoredChatVisionImage(input: {
  mime: string | null | undefined
  versionStatus: string | null | undefined
  noAiUsage: boolean | null | undefined
  assetDeletedAt?: Date | null
  versionDeletedAt?: Date | null
}): boolean {
  return (
    input.noAiUsage === false &&
    input.assetDeletedAt == null &&
    input.versionDeletedAt == null &&
    (input.versionStatus === 'ready' || input.versionStatus === 'processing') &&
    isChatVisionImageMime(input.mime)
  )
}

/**
 * A recording SARA can transcribe is usable in chat as it is stored: it has no text preparation
 * step, and "Audio → Präsentation" transcribes it when asked. Same conditions as a stored image.
 */
export function isStoredChatAudio(input: {
  mime: string | null | undefined
  versionStatus: string | null | undefined
  noAiUsage: boolean | null | undefined
  assetDeletedAt?: Date | null
  versionDeletedAt?: Date | null
}): boolean {
  return (
    input.noAiUsage === false &&
    input.assetDeletedAt == null &&
    input.versionDeletedAt == null &&
    (input.versionStatus === 'ready' || input.versionStatus === 'processing') &&
    isAudioUploadMime(input.mime)
  )
}

export function projectChatUploadAvailability(input: {
  hasText: boolean
  coverageStatus: string | null
  hasRunning: boolean
  hasPending: boolean
  extractionRunnable: boolean
  visionImageReady: boolean
  audioReady?: boolean
}): { status: ChatUploadDraftProjection['status']; readiness: ChatUploadReadiness } {
  if (input.hasText) {
    return {
      readiness:
        input.coverageStatus && !['complete', 'complete_for_request'].includes(input.coverageStatus)
          ? 'ready_partial'
          : 'ready',
      status: 'ready',
    }
  }
  if (input.visionImageReady || input.audioReady) return { readiness: 'ready', status: 'ready' }
  if (input.hasRunning || input.hasPending) {
    return input.extractionRunnable
      ? { readiness: input.hasRunning ? 'running' : 'queued_runnable', status: 'preparing' }
      : { readiness: 'blocked', status: 'blocked' }
  }
  return { readiness: 'failed', status: 'failed' }
}

export function evaluateAssetExtractionRuntimeHeartbeats(
  rows: Array<{
    queues: string[]
    config: Record<string, unknown>
    status: string
    last_seen_at: Date
  }>,
  _tenantId: string,
  now = new Date()
): AssetExtractionRuntimeState {
  const lastSeenAt = rows[0]?.last_seen_at ?? null
  const freshRunningRows = rows.filter(
    (row) =>
      row.status === 'running' &&
      row.last_seen_at instanceof Date &&
      now.getTime() - row.last_seen_at.getTime() <= 90_000
  )
  if (freshRunningRows.length === 0) {
    return {
      runnable: false,
      reason: 'The asset extraction worker is not reporting a current running heartbeat.',
      last_seen_at: lastSeenAt,
    }
  }

  for (const row of freshRunningRows) {
    const queues = Array.isArray(row.queues) ? row.queues : []
    const config =
      row.config && typeof row.config === 'object' ? (row.config as Record<string, unknown>) : {}
    const enabledLanes = Array.isArray(config.heartbeat_enabled_lanes)
      ? config.heartbeat_enabled_lanes.map(String)
      : []
    const queueEnabled =
      queues.includes('queue.heartbeat.asset_extract') ||
      (Array.isArray(config.worker_enabled_queues) &&
        config.worker_enabled_queues.map(String).includes('asset_extract'))
    const laneEnabled =
      config.heartbeat_asset_extract_enabled === true && enabledLanes.includes('asset.extract')
    if (queueEnabled && laneEnabled) {
      return {
        runnable: true,
        reason: null,
        last_seen_at: row.last_seen_at,
      }
    }
  }

  return {
    runnable: false,
    reason: 'The asset extraction queue or lane is disabled in every active worker runtime.',
    last_seen_at: lastSeenAt,
  }
}

export class ChatUploadService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async assertThreadAccess(input: {
    tenant_id: string
    user_id: string
    thread_id: string
  }): Promise<void> {
    const thread = await this.db
      .selectFrom('chat_threads')
      .select(['id'])
      .where('id', '=', input.thread_id)
      .where('tenant_id', '=', input.tenant_id)
      .where(chatThreadReadableBy('chat_threads', input.user_id))
      .executeTakeFirst()
    if (!thread) {
      throw new OperationError('Chat thread not found', 'NOT_FOUND', 404)
    }
  }

  async getExtractionRuntimeState(tenantId: string): Promise<AssetExtractionRuntimeState> {
    const rows = await this.db
      .selectFrom('runtime_instance_heartbeat')
      .select(['queues', 'config', 'status', 'last_seen_at'])
      .where('runtime_role', '=', 'core_worker')
      .orderBy('last_seen_at', 'desc')
      .limit(20)
      .execute()
    return evaluateAssetExtractionRuntimeHeartbeats(rows, tenantId)
  }

  async expireAbandonedDrafts(
    input: {
      tenantIds?: string[] | null
    } = {}
  ): Promise<number> {
    const tenantIds = input.tenantIds ?? null
    if (tenantIds?.length === 0) return 0

    let query = this.db
      .updateTable('chat_upload_draft')
      .set({
        status: 'expired',
        updated_at: new Date(),
      })
      .where('consumed_at', 'is', null)
      .where('expires_at', '<=', new Date())
      .where('status', 'in', ['ready', 'preparing', 'blocked', 'unsupported', 'failed'])

    if (tenantIds?.length) {
      query = query.where('tenant_id', 'in', tenantIds)
    }

    const rows = await query.returning('id').execute()
    if (rows.length > 0) {
      const lifecycle = new UploadResourceLifecycleService(this.db as Kysely<any>)
      const affectedTenantIds = tenantIds?.length
        ? tenantIds
        : await this.db
            .selectFrom('chat_upload_draft')
            .select('tenant_id')
            .where(
              'id',
              'in',
              rows.map((row) => row.id)
            )
            .execute()
            .then((items) => Array.from(new Set(items.map((item) => item.tenant_id))))
      for (const affectedTenantId of affectedTenantIds) {
        const ids = await this.db
          .selectFrom('chat_upload_draft')
          .select('id')
          .where('tenant_id', '=', affectedTenantId)
          .where(
            'id',
            'in',
            rows.map((row) => row.id)
          )
          .execute()
        await lifecycle.markDraftTerminal({
          tenantId: affectedTenantId,
          draftIds: ids.map((item) => item.id),
          state: 'expired',
        })
      }
      await lifecycle.reclaimTerminal({ tenantIds: affectedTenantIds, limit: 100 })
    }
    await new UploadResourceLifecycleService(this.db as Kysely<any>).expireStalePendingUploads({
      tenantIds,
      limit: 100,
    })
    return rows.length
  }

  async cancelDraft(input: {
    tenant_id: string
    user_id: string
    draft_id: string
  }): Promise<{ id: string; status: 'cancelled' }> {
    const draft = await this.db
      .updateTable('chat_upload_draft')
      .set({
        status: 'cancelled',
        expires_at: new Date(),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenant_id)
      .where('user_id', '=', input.user_id)
      .where('id', '=', input.draft_id)
      .where('consumed_at', 'is', null)
      .where('status', 'in', ['ready', 'preparing', 'blocked', 'unsupported', 'failed'])
      .returning('id')
      .executeTakeFirst()
    if (!draft) {
      throw new OperationError('Chat upload draft not found', 'NOT_FOUND', 404)
    }
    const lifecycle = new UploadResourceLifecycleService(this.db as Kysely<any>)
    await lifecycle.markDraftTerminal({
      tenantId: input.tenant_id,
      draftIds: [draft.id],
      state: 'cancelled',
    })
    await lifecycle.reclaimTerminal({ tenantIds: [input.tenant_id], limit: 1 })
    return { id: draft.id, status: 'cancelled' }
  }

  async createDraft(input: CreateChatUploadDraftInput): Promise<ChatUploadDraftProjection> {
    await this.assertThreadAccess(input)
    await this.expireAbandonedDrafts({ tenantIds: [input.tenant_id] })

    const version = await this.db
      .selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select([
        'version.id',
        'version.asset_id',
        'version.mime',
        'version.status',
        'version.deleted_at as version_deleted_at',
        'asset.no_ai_usage',
      ])
      .where('version.id', '=', input.asset_version_id)
      .where('version.asset_id', '=', input.asset_id)
      .where('asset.tenant_id', '=', input.tenant_id)
      .where('asset.deleted_at', 'is', null)
      .where('version.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!version) {
      throw new OperationError('Uploaded asset version not found', 'NOT_FOUND', 404)
    }

    const [text, jobs, runtime] = await Promise.all([
      this.db
        .selectFrom('asset_text')
        .select(['char_count', 'coverage_status'])
        .where('asset_version_id', '=', input.asset_version_id)
        .executeTakeFirst(),
      this.db
        .selectFrom('asset_processing_jobs')
        .select(['status', 'last_error'])
        .where('tenant_id', '=', input.tenant_id)
        .where('asset_version_id', '=', input.asset_version_id)
        .where('job_type', 'in', ['text_extract', 'ocr'])
        .orderBy('updated_at', 'desc')
        .execute(),
      this.getExtractionRuntimeState(input.tenant_id),
    ])

    const hasRunning = jobs.some((job) => job.status === 'running')
    const hasPending = jobs.some((job) => job.status === 'pending')
    const terminalFailure = jobs.find(
      (job) => job.status === 'failed' || job.status === 'dead_letter'
    )
    const coverageStatus = text?.coverage_status || null
    const { readiness, status } = projectChatUploadAvailability({
      hasText: Boolean(text),
      coverageStatus,
      hasRunning,
      hasPending,
      extractionRunnable: runtime.runnable,
      visionImageReady: isStoredChatVisionImage({
        mime: version.mime,
        versionStatus: version.status,
        noAiUsage: version.no_ai_usage,
        versionDeletedAt: version.version_deleted_at,
      }),
      audioReady: isStoredChatAudio({
        mime: version.mime,
        versionStatus: version.status,
        noAiUsage: version.no_ai_usage,
        versionDeletedAt: version.version_deleted_at,
      }),
    })
    const error =
      status === 'failed' || status === 'blocked'
        ? terminalFailure?.last_error &&
          typeof terminalFailure.last_error === 'object' &&
          !Array.isArray(terminalFailure.last_error)
          ? (terminalFailure.last_error as Record<string, unknown>)
          : status === 'blocked'
            ? {
                code: 'CHAT_UPLOAD_EXTRACTION_BLOCKED',
                message:
                  runtime.reason || 'The upload is waiting for a healthy asset extraction worker.',
                last_seen_at: runtime.last_seen_at?.toISOString() ?? null,
              }
            : {
                code: 'CHAT_UPLOAD_TEXT_UNAVAILABLE',
                message: 'The upload has no readable text and no runnable extraction job.',
              }
        : null
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const id = crypto.randomUUID()

    await this.db
      .insertInto('chat_upload_draft')
      .values({
        id,
        tenant_id: input.tenant_id,
        user_id: input.user_id,
        thread_id: input.thread_id,
        asset_id: input.asset_id,
        asset_version_id: input.asset_version_id,
        original_filename: input.original_filename,
        mime_snapshot: input.mime_snapshot,
        size_bytes: input.size_bytes,
        checksum: input.checksum,
        status,
        error_json: error,
        consumed_message_id: null,
        expires_at: expiresAt,
        consumed_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()

    return {
      id,
      status,
      readiness,
      asset_id: input.asset_id,
      asset_version_id: input.asset_version_id,
      original_filename: input.original_filename,
      mime: input.mime_snapshot,
      size_bytes: input.size_bytes,
      checksum: input.checksum,
      coverage_status: coverageStatus,
      text_char_count: text ? Number(text.char_count) : null,
      error,
      expires_at: expiresAt,
    }
  }
}

export const chatUploadService = new ChatUploadService()
