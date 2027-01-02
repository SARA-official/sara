import { acceptHotChatMessage, hotChatAcceptance } from './chat/executionOwnership/runtime'
import { chatKnowledgeReplyParams } from './chat/ChatTurnSnapshot'
import { normalizeLegacyToolName } from '@sara/contracts'
import { chatMessageSender, guestSender, resolveChatIngressSender, type ChatSenderClass } from './chat/ChatMessageSender'
import { withChatSender } from './chat/ChatSenderParams'
import { ChatOwnerFeedbackService, chatOwnerFeedbackVisibleTo } from './chat/ChatOwnerFeedbackService'
import { writeChatMessageContext } from './chat/chatMessageContext'
import * as agentSessionRepository from '../db/repositories/agentSession'
import {
  assertProactiveThreadWritable,
  chatThreadReadableBy,
  ordinaryChatThreadVisibility,
  proactiveThreadVisibility,
  readProactiveThreadBinding,
  uncategorizedChatThread,
  withProactiveThreadBindings,
} from './ProactivePrivacy'
/**
 * Chat Service
 *
 * Business logic for chat threads and messages
 */

import { chatProgressEvents } from './chat/chatProgressEvents'
import { splitTrailingChatReplyDetails } from '../ai-employees/canonical/tools/contracts/chatReplyDetails'
import { auditLogService } from './logging/AuditLogService'

import { getDatabase, type Database } from '../config/database'
import type { ChatOverrides } from '../ai-runtime/profiles/chatSettings'
import { timeStepAwait } from '../ai-employees/canonical/runtime/stepTimings'
import { getDefaultNewChatAgentLoopVersionId } from '../ai-employees/registry'
import { OperationError } from '../utils/errors'
import { markNothingWritten } from '../coreengine/idempotency/idempotencyStore'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import {
  chatToolProgressKey,
  chatToolSourceFromParams,
  chatToolSourceFromResult,
  chatToolSourceParams,
  describeChatToolActivity,
  settleDeliveredChatTrace,
  workspaceReadActivityParams,
} from './ChatRuntimeToolDisplay'
import {
  CHAT_WEB_CAPTURE_TOOL_KEY,
  extractChatWebCaptures,
  type ChatWebCapture,
} from './browser/chatWebCaptures'
import { jsonbArray, jsonbValue, toJsonSafeArray } from './chat/chatJson'
import { readChatAnswerRetryModel, restoreChatRetrySelections } from './chat/chatRetrySelection'
import { wrapPastedBlocks } from './chat/pastedBlocks'
import {
  chatSourceOmissionMessageParams,
  chatSourceStatusNoticeMessageParams,
  chatServerReplyParams,
  loadChatSourceOmissions,
  projectChatSourceOmissionsToContent,
} from './chat/chatSemanticMessages'
import {
  ChatCanonicalRuntimeProjectionService,
  type ChatCanonicalRuntimeSnapshot,
} from './chat/ChatCanonicalRuntimeProjection'
import { getToolBrokerHarnessReadiness } from '../toolbroker/runtime'
import {
  buildAssetTextExtractionJobRequests,
  resolveAssetTextExtractionSupport,
} from './assetTextExtraction'
import { ChatUploadService } from './ChatUploadService'
import { sql, type Insertable, type Kysely, type Selectable } from 'kysely'
import type { CanonicalChatRunCommitAuthority, CoreEngineRequestContext } from '../coreengine/types'
import { copiedFrom } from '../db/operations/copiedMessages'
import { chatFileAccessPredicate } from '../db/repositories/asset'
import { lockPresentationCompletionMessage, commitPresentationCompletionMessage }
  from './chat/PresentationCompletionDeliveryService'
import { chatUploadLimitsService } from '../settings/upload-limits'
import {
  CHAT_OWNER_FEEDBACK_MESSAGE_KEY,
  isAudioUploadMime,
  withReadableChatSourceTitle,
  type ApiErrorParam,
  type ChatAnswerVariantPage,
  type ChatMessageSemanticType,
  type ChatRuntimeEvent,
  type ChatSourceOmissions,
} from '@sara/contracts'

type ChatThreadTable = Selectable<Database['chat_threads']>

interface ChatMessageTable {
  id: string
  thread_id: string
  role: 'user' | 'assistant' | 'system'
  content: string | null
  reasoning_content: string | null
  used_snippets: any // JSONB
  sources: any // JSONB
  semantic_type: ChatMessageSemanticType
  message_key: string | null
  message_params: Record<string, ApiErrorParam>
  superseded_by_message_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  deleted_at: Date | null
  deleted_by: string | null
  purge_at: Date | null
  deletion_reason: string | null
  ai_context_enabled: boolean
  ai_context_toggled_at: Date | null
  ai_context_toggled_by: string | null
  created_at: Date
}

interface ChatMessageAttachmentTable {
  id: string
  tenant_id: string
  message_id: string
  type: 'run' | 'evidence_research' | 'asset'
  ref_id: string
  asset_version_id: string | null
  filename_snapshot: string | null
  mime_snapshot: string | null
  size_bytes_snapshot: number | string | null
  display_order: number
  uploaded_by: string | null
  metadata_json: Record<string, unknown>
  created_at: Date
}

interface ProjectedChatMessageAttachment {
  id: string
  type: 'run' | 'evidence_research' | 'asset'
  ref_id: string
  asset_id?: string | null
  asset_version_id?: string | null
  filename?: string | null
  mime?: string | null
  size_bytes?: number | null
  /** Size of the ready thumbnail of an image, orientation applied: its shape, known before it loads. */
  thumbnail_width?: number | null
  thumbnail_height?: number | null
  display_order?: number
  uploaded_by?: string | null
  readiness?:
    | 'ready'
    | 'ready_partial'
    | 'queued_runnable'
    | 'running'
    | 'blocked'
    | 'unsupported'
    | 'cancelled'
    | 'deleted'
    | 'failed'
    | null
  coverage_status?: string | null
  text_char_count?: number | null
  error?: Record<string, unknown> | null
  metadata?: Record<string, unknown>
  created_at: Date
}

export interface ChatRuntimeTraceEvent extends ChatRuntimeEvent {
  thread_id: string
  session_id: string
  run_id: string
  tool_name: string
  label: string
  phase: 'started' | 'running' | 'completed' | 'errored'
  status: 'running' | 'complete' | 'error'
  step_index: number
  progress_key?: string | null
  detail?: string | null
  error?: string | null
  canonical_runtime?: ChatCanonicalRuntimeSnapshot | null
  created_at: string
}

export interface ChatRuntimeTrace {
  status: 'running' | 'complete' | 'error'
  currentLabel: string | null
  currentToolName: string | null
  currentPhase: 'started' | 'running' | 'completed' | 'errored' | null
  log: ChatRuntimeTraceEvent[]
  canonical_runtime?: ChatCanonicalRuntimeSnapshot | null
}

function runtimeTraceString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export interface ChatMessageWithAttachments extends ChatMessageTable {
  /** Exact read-only turn association; null for messages without a valid scoped turn. */
  chat_turn_user_message_id: string | null
  chat_turn_id?: string | null
  attachments: ProjectedChatMessageAttachment[]
  runtime_trace?: ChatRuntimeTrace | null
  /** Screenshots and PDFs the reply's run captured with `web_browse`. Derived on read. */
  web_captures: ChatWebCapture[]
  source_omissions?: ChatSourceOmissions | null
}

/**
 * The parts of `agent_session_step.result_json` the chat runtime trace reads, built in SQL so a
 * large stored result is never transferred. Mirrors `parseJsonRecord` (the result may sit under
 * `tool_result`, as an object or as a JSON string), `chatToolSourceFromResult` (capability,
 * provenance, connection suggestion, typed broker error). Anything else
 * (non-object, doubly wrapped, unparsable) returns the original value unchanged. A JSON string
 * that names none of the keys read is not parsed at all (parsing 100+ KB per row dominates the
 * cost); `OFFSET 0` keeps the planner from re-evaluating the parse once per output field.
 */
/** Messages per page of `GET /threads/:id/messages` when the caller names no `limit`. */
export const CHAT_MESSAGE_PAGE_DEFAULT_LIMIT = 200
/** Largest page a caller may ask for; the page always reports what it left out. */
export const CHAT_MESSAGE_PAGE_MAX_LIMIT = 1000

/** What a message page contains and what it does not (never implies completeness). */
export interface ChatMessagePageInfo {
  limit: number
  total_count: number
  returned_count: number
  /** Messages older than the oldest returned one; 0 when the page starts the thread. */
  older_count: number
  has_older: boolean
  /** Pass as `before` to fetch the next older page; null when there is none. */
  older_cursor: string | null
}

type ChatThreadUpdate = Partial<
  Pick<
    ChatThreadTable,
    | 'title'
    | 'is_archived'
    | 'visibility'
    | 'current_mode'
    | 'ai_settings'
    | 'hat_id'
    | 'detected_entities'
    | 'assigned_agent_id'
    | 'agent_loop_version'
    | 'last_agent_session_id'
    | 'last_agent_run_id'
    | 'last_processed_user_message_id'
    | 'agent_status'
    | 'agent_status_updated_at'
  >
>

type OptionalChatThreadCreateField =
  | 'visibility'
  | 'category'
  | 'external_key'
  | 'ai_settings'
  | 'assigned_agent_id'
  | 'agent_loop_version'
  | 'last_agent_session_id'
  | 'last_agent_run_id'
  | 'last_processed_user_message_id'
  | 'agent_status'
  | 'agent_status_updated_at'

type ChatThreadCreateInput = Omit<
  ChatThreadTable,
  'id' | 'created_at' | 'updated_at' | 'transcript_revision' | 'answer_variant_root_message_id' | OptionalChatThreadCreateField
> &
  Partial<Pick<ChatThreadTable, OptionalChatThreadCreateField>> & {
    client_thread_id?: string
  }

type OptionalChatMessageInsertField =
  | 'ai_context_enabled'
  | 'ai_context_toggled_at'
  | 'ai_context_toggled_by'
  | 'semantic_type'
  | 'message_key'
  | 'message_params'
  | 'superseded_by_message_id'
  | 'chat_turn_id'
  | 'deleted_at'
  | 'deleted_by'
  | 'purge_at'
  | 'deletion_reason'

type ChatMessageInsert = Omit<
  ChatMessageTable,
  'id' | 'created_at' | OptionalChatMessageInsertField
> &
  Partial<Pick<ChatMessageTable, OptionalChatMessageInsertField>>

// Response types with additional computed fields
interface ChatThreadWithLastMessage extends ChatThreadTable {
  last_message?: {
    id: string
    content: string | null
    role: string
    semantic_type: ChatMessageSemanticType
    message_key: string | null
    message_params: Record<string, ApiErrorParam>
    superseded_by_message_id: string | null
    created_at: Date
  }
  message_count: number
}

interface ListThreadsOptions {
  pinnedOnly?: boolean
  contextType?: string
  category?: string
  archived?: boolean
  limit?: number
  offset?: number
}

interface GetThreadByIdOptions {
  lock?: 'no_key_update'
}

const answerVariantQuestion = { answer_variant_question: true } as const
const answerVariantQuestionJson = JSON.stringify(answerVariantQuestion)

/** Version states whose bytes are stored; only an unfinished upload has nothing to attach. */
const STORED_VERSION_STATUSES: ReadonlySet<string> = new Set(['uploaded', 'processing', 'ready', 'failed'])

export class ChatService {
  private readonly db: Kysely<Database>

  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db
  }

  /**
   * Ensure an incoming value is persisted as a safe JSON array.
   */
  private toJsonSafeArray(value: any): any[] {
    return toJsonSafeArray(value)
  }

  private toJsonbArray(value: any) {
    return jsonbArray(value)
  }

  /**
   * Normalize detected_entities to ensure it's always an array, never null
   * This is defensive programming to prevent schema validation errors
   */
  private normalizeDetectedEntities(entities: any): any[] {
    if (entities === null || entities === undefined) {
      return []
    }
    if (Array.isArray(entities)) {
      return entities
    }
    // If it's an object but not an array, wrap it
    return [entities]
  }

  /**
   * Normalize used_snippets to ensure it's always an array, never null
   */
  private normalizeUsedSnippets(snippets: any): any[] {
    if (snippets === null || snippets === undefined) {
      return []
    }
    return this.toJsonSafeArray(snippets)
  }

  /**
   * Normalize sources to ensure it's always an array, never null
   */
  private normalizeSources(sources: any): any[] {
    if (sources === null || sources === undefined) {
      return []
    }
    // Read projection only: historical rows keep their refs and stored contents unchanged.
    return this.toJsonSafeArray(sources).map(withReadableChatSourceTitle)
  }

  /**
   * Normalize thread object for API response
   */
  private normalizeThread(thread: ChatThreadTable): ChatThreadTable {
    const { usage_links_from_start: _links, ...visible } = thread as ChatThreadTable & { usage_links_from_start?: boolean | null }
    return {
      ...visible,
      ai_settings: thread.ai_settings ?? null,
      detected_entities: this.normalizeDetectedEntities(thread.detected_entities),
    }
  }

  /**
   * Normalize message object for API response
   */
  private normalizeMessage(message: ChatMessageTable): ChatMessageTable {
    const { source_omissions: _sourceOmissions, answer_variant_question: _variantQuestion, ...params } = message.message_params && typeof message.message_params === 'object' &&
      !Array.isArray(message.message_params) ? message.message_params : {}
    const reply = message.role === 'assistant' && typeof message.content === 'string' &&
      (params.details == null || typeof params.details === 'string')
      ? splitTrailingChatReplyDetails(message.content, typeof params.details === 'string' ? params.details : undefined)
      : null
    // API projection only. The persisted row and unrelated metadata remain untouched.
    return {
      ...message,
      ...(reply?.relocated ? { content: reply.content } : {}),
      used_snippets: this.normalizeUsedSnippets(message.used_snippets),
      sources: this.normalizeSources(message.sources),
      semantic_type: message.semantic_type || 'plain',
      message_key: message.message_key || null,
      message_params: reply?.relocated && reply.details !== undefined
        ? { ...params, details: reply.details } : params,
      superseded_by_message_id: message.superseded_by_message_id || null,
    }
  }

  private normalizeMessageWithAttachments(
    message: ChatMessageTable & { chat_turn_user_message_id?: string | null },
    attachments: ProjectedChatMessageAttachment[],
    runtimeTrace?: ChatRuntimeTrace | null,
    webCaptures: ChatWebCapture[] = [],
    sourceOmissions?: ChatSourceOmissions | null
  ): ChatMessageWithAttachments {
    const normalized = this.normalizeMessage(message)
    return {
      ...normalized,
      ...(sourceOmissions !== undefined ? {
        source_omissions: sourceOmissions
          ? projectChatSourceOmissionsToContent(sourceOmissions, message.content, normalized.content)
          : null,
      } : {}),
      chat_turn_user_message_id: message.chat_turn_user_message_id ?? null,
      attachments,
      runtime_trace: runtimeTrace ?? null,
      web_captures: webCaptures,
    }
  }

  /**
   * The `web_browse` screenshots and PDFs of each assistant reply, read from the durable step
   * results of the run that wrote it. A projection, not a write: replies from before this field
   * existed get their captures from the same rows. Tenant-scoped like every read here; the asset
   * bytes themselves are served by the ordinary authorized asset routes.
   */
  private async loadWebCapturesForMessages(
    messages: ChatMessageTable[],
    tenantId: string
  ): Promise<Map<string, ChatWebCapture[]>> {
    const messageIdByRunId = new Map<string, string>()
    for (const message of messages) {
      if (message.role !== 'assistant' || !message.agent_session_run_id) continue
      messageIdByRunId.set(message.agent_session_run_id, message.id)
    }
    const capturesByMessage = new Map<string, ChatWebCapture[]>()
    if (messageIdByRunId.size === 0) return capturesByMessage

    const rows = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listChatWebCaptureStepsPage(agentSessionRepository.agentSessionScope(tenantId, this.db), [...messageIdByRunId.keys()], CHAT_WEB_CAPTURE_TOOL_KEY, { after }); rows.push(...page.rows); after = page.next } while (after); return rows })()

    for (const row of rows) {
      const messageId = messageIdByRunId.get(row.run_id)
      if (!messageId) continue
      const result =
        row.result_json && typeof row.result_json === 'object' && !Array.isArray(row.result_json)
          ? (row.result_json as Record<string, unknown>).tool_result
          : null
      const current = capturesByMessage.get(messageId) ?? []
      for (const capture of extractChatWebCaptures(result)) {
        if (!current.some((existing) => existing.asset_id === capture.asset_id)) {
          current.push(capture)
        }
      }
      if (current.length > 0) capturesByMessage.set(messageId, current)
    }
    return capturesByMessage
  }

  /** The shape of each attached image, from its ready thumbnail. One query for all attachments handed in. */
  private async loadThumbnailShapes(
    attachments: ChatMessageAttachmentTable[]
  ): Promise<ReadonlyMap<string, { width: number | null; height: number | null }>> {
    const imageVersionIds = new Set(
      attachments.flatMap((attachment) =>
        attachment.type === 'asset' &&
        attachment.asset_version_id &&
        attachment.mime_snapshot?.toLowerCase().startsWith('image/')
          ? [attachment.asset_version_id]
          : []
      )
    )
    if (imageVersionIds.size === 0) return new Map()
    const thumbnails = await this.db
      .selectFrom('asset_derivatives')
      .select(['asset_version_id', 'width', 'height'])
      .where('asset_version_id', 'in', [...imageVersionIds])
      .where('variant', '=', 'thumb_256')
      .where('status', '=', 'ready')
      .execute()
    return new Map(thumbnails.map((thumbnail) => [thumbnail.asset_version_id, thumbnail]))
  }

  /** A caller with several messages loads the thumbnail shapes once and hands them to each call. */
  private async projectMessageAttachments(
    attachments: ChatMessageAttachmentTable[],
    thumbnailShapes = this.loadThumbnailShapes(attachments)
  ): Promise<ProjectedChatMessageAttachment[]> {
    const thumbnailByVersion = await thumbnailShapes
    const assetVersionIds = Array.from(
      new Set(
        attachments
          .filter((attachment) => attachment.type === 'asset')
          .map((attachment) => attachment.asset_version_id)
          .filter((value): value is string => Boolean(value))
      )
    )
    const [texts, jobs, versions] =
      assetVersionIds.length > 0
        ? await Promise.all([
            this.db
              .selectFrom('asset_text')
              .select([
                'asset_version_id',
                'coverage_status',
                sql<number>`case
                  when char_count > 0 then char_count
                  else char_length(text_plain)
                end`.as('resolved_char_count'),
              ])
              .where('asset_version_id', 'in', assetVersionIds)
              .execute(),
            this.db
              .selectFrom('asset_processing_jobs')
              .select(['asset_version_id', 'status', 'last_error', 'updated_at'])
              .where('asset_version_id', 'in', assetVersionIds)
              .where('job_type', 'in', ['text_extract', 'ocr'])
              .orderBy('updated_at', 'desc')
              .execute(),
            this.db
              .selectFrom('asset_versions as version')
              .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
              .select(['version.id', 'version.deleted_at as version_deleted_at', 'asset.deleted_at as asset_deleted_at'])
              .where('version.id', 'in', assetVersionIds)
              .where('asset.tenant_id', 'in', [...new Set(attachments.map((attachment) => attachment.tenant_id))])
              .execute(),
          ])
        : [[], [], []]

    const textByVersion = new Map(texts.map((text) => [text.asset_version_id, text]))
    const versionById = new Map(versions.map((version) => [version.id, version]))
    const jobsByVersion = new Map<string, typeof jobs>()
    for (const job of jobs) {
      const current = jobsByVersion.get(job.asset_version_id) || []
      current.push(job)
      jobsByVersion.set(job.asset_version_id, current)
    }
    const hasUnpreparedActiveJobs = attachments.some((attachment) => {
      if (attachment.type !== 'asset' || !attachment.asset_version_id) return false
      if (textByVersion.has(attachment.asset_version_id)) return false
      return (jobsByVersion.get(attachment.asset_version_id) || []).some(
        (job) => job.status === 'pending' || job.status === 'running'
      )
    })
    const tenantId = attachments.find((attachment) => attachment.type === 'asset')?.tenant_id
    const runtime =
      hasUnpreparedActiveJobs && tenantId
        ? await new ChatUploadService(this.db).getExtractionRuntimeState(tenantId)
        : null

    return [...attachments]
      .sort((left, right) => left.display_order - right.display_order)
      .map((attachment) => {
        if (attachment.type !== 'asset' || !attachment.asset_version_id) {
          return {
            id: attachment.id,
            type: attachment.type,
            ref_id: attachment.ref_id,
            created_at: attachment.created_at,
          }
        }

        const text = textByVersion.get(attachment.asset_version_id)
        const thumbnail = thumbnailByVersion.get(attachment.asset_version_id)
        const versionJobs = jobsByVersion.get(attachment.asset_version_id) || []
        const hasRunning = versionJobs.some((job) => job.status === 'running')
        const hasQueued = versionJobs.some((job) => job.status === 'pending')
        const terminalFailure = versionJobs.find(
          (job) => job.status === 'failed' || job.status === 'dead_letter'
        )
        const support = resolveAssetTextExtractionSupport({
          mime: attachment.mime_snapshot || '',
          filename: attachment.filename_snapshot || '',
        })
        const coverageStatus = text?.coverage_status || null
        const version = versionById.get(attachment.asset_version_id)
        const deleted = Boolean(version?.asset_deleted_at || version?.version_deleted_at)
        const readiness: ProjectedChatMessageAttachment['readiness'] = deleted
          ? 'deleted'
          : text
          ? coverageStatus && !['complete', 'complete_for_request'].includes(coverageStatus)
            ? 'ready_partial'
            : 'ready'
          : isAudioUploadMime(attachment.mime_snapshot)
            ? // A recording has no text preparation step; it is transcribed on request.
              'ready'
            : (hasRunning || hasQueued) && runtime && !runtime.runnable
              ? 'blocked'
              : hasRunning
                ? 'running'
                : hasQueued
                  ? 'queued_runnable'
                  : terminalFailure
                    ? 'failed'
                    : support.supported
                      ? 'failed'
                      : 'unsupported'

        return {
          id: attachment.id,
          type: attachment.type,
          ref_id: attachment.ref_id,
          asset_id: attachment.ref_id,
          asset_version_id: attachment.asset_version_id,
          filename: attachment.filename_snapshot,
          mime: attachment.mime_snapshot,
          size_bytes:
            attachment.size_bytes_snapshot === null ? null : Number(attachment.size_bytes_snapshot),
          ...(thumbnail
            ? { thumbnail_width: thumbnail.width, thumbnail_height: thumbnail.height }
            : {}),
          display_order: attachment.display_order,
          uploaded_by: attachment.uploaded_by,
          readiness,
          coverage_status: coverageStatus,
          text_char_count: text ? Number(text.resolved_char_count) : null,
          error: readiness === 'deleted'
            ? { code: 'CHAT_UPLOAD_ASSET_DELETED', message: 'This attachment was deleted.' }
            : terminalFailure?.last_error &&
            typeof terminalFailure.last_error === 'object' &&
            !Array.isArray(terminalFailure.last_error)
              ? (terminalFailure.last_error as Record<string, unknown>)
              : readiness === 'blocked'
                ? {
                    code: 'CHAT_UPLOAD_EXTRACTION_BLOCKED',
                    message:
                      runtime?.reason ||
                      'The upload is waiting for a healthy asset extraction worker.',
                    last_seen_at: runtime?.last_seen_at?.toISOString() ?? null,
                  }
                : readiness === 'unsupported'
                  ? {
                      code: 'CHAT_UPLOAD_FORMAT_UNSUPPORTED',
                      message:
                        support.reason ||
                        'This attachment does not have a supported text extraction path.',
                    }
                  : readiness === 'failed'
                    ? {
                        code: 'CHAT_UPLOAD_TEXT_UNAVAILABLE',
                        message:
                          'The attachment has no readable text and no active extraction job.',
                      }
                    : null,
          metadata: attachment.metadata_json || {},
          created_at: attachment.created_at,
        }
      })
  }

  private normalizeRuntimeTraceEvent(
    payload: unknown,
    createdAt: Date,
    fallback: {
      threadId: string
      sessionId: string
      runId: string
      toolName?: string
      stepIndex?: number
    }
  ): ChatRuntimeTraceEvent | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
    const record = payload as Record<string, unknown>
    const toolName =
      typeof record.tool_name === 'string' && record.tool_name.trim()
        ? record.tool_name.trim()
        : fallback.toolName
    if (!toolName || toolName === 'chat_session_recovery') return null

    const phase =
      record.phase === 'running' || record.phase === 'completed' || record.phase === 'errored'
        ? record.phase
        : 'started'
    const status =
      record.status === 'complete' || record.status === 'error' ? record.status : 'running'
    const label =
      typeof record.label === 'string' && record.label.trim() ? record.label.trim() : toolName
    const detail = typeof record.detail === 'string' ? record.detail : null
    const error = typeof record.error === 'string' ? record.error : null
    const canonicalRuntime =
      record.canonical_runtime &&
      typeof record.canonical_runtime === 'object' &&
      !Array.isArray(record.canonical_runtime)
        ? (record.canonical_runtime as unknown as ChatCanonicalRuntimeSnapshot)
        : null
    const persistedProgressKey =
      typeof record.progress_key === 'string' && record.progress_key.trim()
        ? record.progress_key.trim()
        : null
    const progressKey = chatToolProgressKey(toolName, persistedProgressKey)
    const stepIndex = Number(record.step_index ?? fallback.stepIndex ?? 0)

    const occurredAt =
      typeof record.occurred_at === 'string' && record.occurred_at.trim()
        ? record.occurred_at
        : createdAt.toISOString()
    const ageMs = Math.max(0, Date.now() - createdAt.getTime())
    const liveness =
      record.liveness === 'healthy' ||
      record.liveness === 'quiet' ||
      record.liveness === 'stale' ||
      record.liveness === 'terminal'
        ? record.liveness
        : phase === 'completed' || phase === 'errored'
          ? 'terminal'
          : ageMs > 45_000
            ? 'stale'
            : ageMs > 15_000
              ? 'quiet'
              : 'healthy'
    const rawErrorCode =
      typeof record.error_code === 'string' && record.error_code.trim()
        ? record.error_code.trim().toUpperCase()
        : typeof record.code === 'string' && record.code.trim()
          ? record.code.trim().toUpperCase()
          : null
    return {
      // Only the typed producer field can promote an event into the primary timeline. Historical
      // step rows and malformed/legacy payloads remain diagnostic; labels, detail and tool names
      // are presentation text, never visibility authority.
      presentation_scope: record.presentation_scope === 'primary' ? 'primary' : 'debug',
      thread_id:
        typeof record.thread_id === 'string' && record.thread_id.trim()
          ? record.thread_id.trim()
          : fallback.threadId,
      session_id:
        typeof record.session_id === 'string' && record.session_id.trim()
          ? record.session_id.trim()
          : fallback.sessionId,
      run_id:
        typeof record.run_id === 'string' && record.run_id.trim()
          ? record.run_id.trim()
          : fallback.runId,
      tool_name: toolName,
      label,
      status_key:
        typeof record.status_key === 'string' && record.status_key.trim()
          ? record.status_key
          : phase === 'errored'
            ? 'failed'
            : phase === 'completed'
              ? 'completed'
              : 'running',
      phase,
      state: typeof record.state === 'string' && record.state.trim() ? record.state.trim() : status,
      liveness,
      retryable: typeof record.retryable === 'boolean' ? record.retryable : phase === 'errored',
      error_code:
        phase === 'errored'
          ? rawErrorCode && /^[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*)+$/u.test(rawErrorCode)
            ? rawErrorCode
            : 'CHAT_RUNTIME_EVENT_FAILED'
          : null,
      params:
        record.params && typeof record.params === 'object' && !Array.isArray(record.params)
          ? (record.params as Record<string, ApiErrorParam>)
          : {
              tool_name: toolName,
              step_index: Number.isFinite(stepIndex) ? stepIndex : 0,
            },
      occurred_at: occurredAt,
      status,
      step_index: Number.isFinite(stepIndex) ? stepIndex : 0,
      progress_key: progressKey,
      detail,
      error,
      canonical_runtime: canonicalRuntime,
      created_at: occurredAt,
    }
  }

  private buildTraceFromEvents(events: ChatRuntimeTraceEvent[]): ChatRuntimeTrace | null {
    if (events.length === 0) return null

    const dedupedByKey = new Map<string, ChatRuntimeTraceEvent>()
    for (const event of events) {
      const key = `${event.run_id}:${event.step_index}:${event.tool_name}:${event.phase}:${event.progress_key ?? 'main'}`
      const existing = dedupedByKey.get(key)
      if (!existing || existing.created_at <= event.created_at) {
        dedupedByKey.set(key, event)
      }
    }

    const log = [...dedupedByKey.values()].sort((left, right) => {
      if (left.created_at === right.created_at) {
        if (left.step_index === right.step_index) return left.phase.localeCompare(right.phase)
        return left.step_index - right.step_index
      }
      return left.created_at.localeCompare(right.created_at)
    })
    const latest = log[log.length - 1] ?? null
    const hasError = log.some((event) => event.phase === 'errored' || event.status === 'error')
    const hasFinalReply = log.some(
      (event) => event.tool_name === 'chat_message_create' && event.phase === 'completed'
    )

    return {
      status:
        latest?.phase === 'started' && latest.status === 'running'
          ? 'running'
          : hasFinalReply || latest?.status === 'complete'
            ? 'complete'
            : hasError
              ? 'error'
              : 'complete',
      currentLabel: latest?.label ?? null,
      currentToolName: latest?.tool_name ?? null,
      currentPhase: latest?.phase ?? null,
      log,
    }
  }

  /**
   * Step rows for the runtime trace. The trace reads only a few provenance fields
   * of `result_json` (see `chatToolSourceFromResult`), while a
   * stored result can be hundreds of KB (one long thread: 1.6k steps, 168 MB). The database
   * therefore returns exactly those fields, in the same shape those readers expect. Any row whose
   * shape is not understood is returned whole, and a failure of the projection falls back to the
   * complete read, so nothing is dropped.
   */
  private async loadTraceStepRows(tenantId: string, runIds: string[]) {
    return (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listChatTraceStepDetailsPage(agentSessionRepository.agentSessionScope(tenantId, this.db), runIds, { after }); rows.push(...page.rows); after = page.next } while (after); return rows })()
  }

  private async loadRuntimeTracesForMessages(
    messages: ChatMessageTable[],
    tenantId: string,
    threadId: string
  ): Promise<Map<string, ChatRuntimeTrace>> {
    const targets = messages.filter(
      (message) =>
        message.role === 'assistant' && message.agent_session_id && message.agent_session_run_id
    )
    if (targets.length === 0) return new Map()

    const messageIdByRunId = new Map<string, string>()
    const runIdByMessageId = new Map<string, string>()
    const sessionIdByRunId = new Map<string, string>()
    const sessionIds = new Set<string>()
    const runIds = new Set<string>()
    for (const message of targets) {
      if (!message.agent_session_id || !message.agent_session_run_id) continue
      messageIdByRunId.set(message.agent_session_run_id, message.id)
      runIdByMessageId.set(message.id, message.agent_session_run_id)
      sessionIdByRunId.set(message.agent_session_run_id, message.agent_session_id)
      sessionIds.add(message.agent_session_id)
      runIds.add(message.agent_session_run_id)
    }

    // These complete projections share the same already-scoped run IDs, not each other's
    // results. Waiting for each one serially held the persisted reply behind trace metadata.
    const [progressRows, brokerRuns, stepRows, canonicalByRunId] = await Promise.all([
      chatProgressEvents(this.db, tenantId)
        .select(['id', 'session_id', 'event_payload', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', 'in', [...sessionIds])
        .where('event_type', '=', 'chat.progress')
        // One session can carry hundreds of runs; only the runs of these messages are used below.
        .where(sql<string>`chat_progress.event_payload ->> 'run_id'`, 'in', [...runIds])
        .orderBy('created_at', 'asc')
        .execute(),
      (this.db as any)
        .selectFrom('tool_broker_run')
        .select(['id', 'agent_session_run_id', 'capability_id', 'status', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('agent_session_run_id', 'in', [...runIds])
        .orderBy('created_at', 'asc')
        .execute(),
      this.loadTraceStepRows(tenantId, [...runIds]),
      new ChatCanonicalRuntimeProjectionService(this.db as any)
        .loadMany({
          tenantId,
          agentSessionRunIds: [...runIds],
        })
        .catch(() => new Map<string, ChatCanonicalRuntimeSnapshot>()),
    ])

    const eventsByMessage = new Map<string, ChatRuntimeTraceEvent[]>()
    const addEvent = (messageId: string, event: ChatRuntimeTraceEvent | null) => {
      if (!event) return
      const current = eventsByMessage.get(messageId) ?? []
      current.push(event)
      eventsByMessage.set(messageId, current)
    }

    for (const row of progressRows) {
      const payload =
        row.event_payload &&
        typeof row.event_payload === 'object' &&
        !Array.isArray(row.event_payload)
          ? (row.event_payload as Record<string, unknown>)
          : {}
      const runId = typeof payload.run_id === 'string' ? payload.run_id : null
      if (!runId || !runIds.has(runId)) continue
      const messageId = messageIdByRunId.get(runId)
      if (!messageId) continue
      addEvent(
        messageId,
        this.normalizeRuntimeTraceEvent({ ...payload, params: {
          ...(payload.params as Record<string, unknown> ?? {}), runtime_event_id: row.id,
        } }, row.created_at, {
          threadId,
          sessionId: row.session_id,
          runId,
        })
      )
    }

    const brokerRunById = new Map<string, any>()
    const brokerRunsByAgentRunId = new Map<string, any[]>()
    for (const brokerRun of brokerRuns) {
      brokerRunById.set(brokerRun.id, brokerRun)
      const agentRunId = runtimeTraceString(brokerRun.agent_session_run_id)
      if (!agentRunId) continue
      const current = brokerRunsByAgentRunId.get(agentRunId) ?? []
      current.push(brokerRun)
      brokerRunsByAgentRunId.set(agentRunId, current)
    }
    const brokerFailureEvents =
      brokerRunById.size === 0
        ? []
        : await (this.db as any)
            .selectFrom('tool_broker_progress_event')
            .select(['broker_run_id', 'safe_detail_json', 'created_at'])
            .where('tenant_id', '=', tenantId)
            .where('broker_run_id', 'in', [...brokerRunById.keys()])
            .where('event_type', '=', 'broker.read.failed')
            .orderBy('created_at', 'asc')
            .execute()

    for (const [failureIndex, event] of brokerFailureEvents.entries()) {
      const detail =
        event.safe_detail_json &&
        typeof event.safe_detail_json === 'object' &&
        !Array.isArray(event.safe_detail_json)
          ? (event.safe_detail_json as Record<string, unknown>)
          : null
      if (detail?.importance !== 'material' || detail.semantic_type !== 'tool_failure') {
        continue
      }
      const failedRun = brokerRunById.get(event.broker_run_id)
      const agentRunId = runtimeTraceString(failedRun?.agent_session_run_id)
      const capabilityId =
        runtimeTraceString(detail.capability_id) ?? runtimeTraceString(failedRun?.capability_id)
      const errorClass = runtimeTraceString(detail.error_class)
      if (!agentRunId || !capabilityId || !errorClass) continue
      const messageId = messageIdByRunId.get(agentRunId)
      if (!messageId) continue

      const siblingRuns = brokerRunsByAgentRunId.get(agentRunId) ?? []
      const failedRunIndex = siblingRuns.findIndex((candidate) => candidate.id === failedRun.id)
      const fallbackRun = failedRunIndex >= 0 ? (siblingRuns[failedRunIndex + 1] ?? null) : null
      const fallbackCapabilityId = runtimeTraceString(fallbackRun?.capability_id)
      const recoveryAction = fallbackCapabilityId
        ? fallbackRun.status === 'completed' || fallbackRun.status === 'partial'
          ? 'fallback_succeeded'
          : 'fallback_attempted'
        : 'no_fallback_recorded'

      addEvent(
        messageId,
        this.normalizeRuntimeTraceEvent(
          {
            presentation_scope: 'primary',
            thread_id: threadId,
            run_id: agentRunId,
            tool_name: capabilityId,
            phase: 'errored',
            status: 'error',
            status_key: 'failed',
            step_index: 10_000 + failureIndex,
            progress_key: 'tool_broker:material_failure',
            error_code: 'UPSTREAM_ERROR',
            retryable: detail.retryable === true,
            params: {
              importance: 'material',
              semantic_type: 'tool_failure',
              capability_id: capabilityId,
              error_class: errorClass,
              duration_ms:
                typeof detail.duration_ms === 'number' && Number.isFinite(detail.duration_ms)
                  ? Math.max(0, Math.round(detail.duration_ms))
                  : null,
              recovery_action: recoveryAction,
              fallback_capability_id: fallbackCapabilityId,
            },
          },
          event.created_at,
          {
            threadId,
            sessionId: sessionIdByRunId.get(agentRunId)!,
            runId: agentRunId,
            toolName: capabilityId,
            stepIndex: 10_000 + failureIndex,
          }
        )
      )
    }

    for (const row of stepRows) {
      const messageId = messageIdByRunId.get(row.run_id)
      if (!messageId) continue
      const phase = row.result_status === 'error' ? 'errored' : 'completed'
      const errorJson =
        row.error_json && typeof row.error_json === 'object' && !Array.isArray(row.error_json)
          ? (row.error_json as Record<string, unknown>)
          : null
      const stepPayload =
        row.normalized_input_json &&
        typeof row.normalized_input_json === 'object' &&
        !Array.isArray(row.normalized_input_json)
          ? row.normalized_input_json
          : row.input_json && typeof row.input_json === 'object' && !Array.isArray(row.input_json)
            ? row.input_json
            : null
      const matchingEvents = (eventsByMessage.get(messageId) ?? []).filter(
        (event) => event.run_id === row.run_id && event.step_index === row.step_index
      )
      const trustedRequestedSource = matchingEvents
        .map((event) => chatToolSourceFromParams(event.params))
        .find((source) => source?.phase === 'requested') ?? null
      const persistedConfirmedSource = matchingEvents
        .map((event) => chatToolSourceFromParams(event.params))
        .find((source) => source?.phase === 'confirmed') ?? null
      const actualSource = chatToolSourceFromResult(row.result_json, trustedRequestedSource)
      const source = actualSource ?? persistedConfirmedSource ?? trustedRequestedSource
      const display = describeChatToolActivity(row.tool_key, stepPayload, source, phase)
      const readActivity = workspaceReadActivityParams(row.tool_key, stepPayload, phase)
      const sourceParams = chatToolSourceParams(source)
      for (const event of matchingEvents) {
        if (event.run_id === row.run_id && event.step_index === row.step_index) {
          const eventSource = event.phase === 'started'
            ? chatToolSourceFromParams(event.params)
            : actualSource ?? chatToolSourceFromParams(event.params)
          const eventPhase = event.phase === 'errored' ? 'errored' : event.phase === 'completed' ? 'completed' : 'started'
          const eventActivity = workspaceReadActivityParams(row.tool_key, stepPayload, eventPhase)
          event.params = { ...event.params, ...eventActivity, ...chatToolSourceParams(eventSource) }
          if (['connected_system_read', 'connected_result_read'].includes(normalizeLegacyToolName(row.tool_key))) {
            event.label = describeChatToolActivity(row.tool_key, stepPayload, eventSource, eventPhase).label
          }
        }
      }
      // A captured terminal occurrence already owns its identity and timestamp.
      if (matchingEvents.some(event => event.phase === phase)) continue
      addEvent(
        messageId,
        this.normalizeRuntimeTraceEvent(
          {
            thread_id: threadId,
            session_id: row.session_id,
            run_id: row.run_id,
            tool_name: row.tool_key,
            label: display.label,
            params: { ...readActivity, ...sourceParams },
            phase,
            status: row.result_status === 'error' ? 'error' : 'complete',
            step_index: row.step_index,
            detail: display.detail,
            progress_key: display.displayKey,
            error: typeof errorJson?.message === 'string' ? errorJson.message : null,
            error_code: typeof errorJson?.code === 'string' ? errorJson.code : null,
            retryable: typeof errorJson?.retryable === 'boolean' ? errorJson.retryable : undefined,
          },
          row.completed_at ?? row.created_at,
          {
            threadId,
            sessionId: row.session_id,
            runId: row.run_id,
            toolName: row.tool_key,
            stepIndex: row.step_index,
          }
        )
      )
    }

    const traces = new Map<string, ChatRuntimeTrace>()
    for (const [messageId, events] of eventsByMessage) {
      const trace = this.buildTraceFromEvents(events)
      if (!trace) continue
      const runId = runIdByMessageId.get(messageId)
      trace.canonical_runtime = runId ? (canonicalByRunId.get(runId) ?? null) : null
      traces.set(messageId, settleDeliveredChatTrace(trace))
    }
    for (const message of targets) {
      if (traces.has(message.id) || !message.agent_session_run_id) continue
      const canonical = canonicalByRunId.get(message.agent_session_run_id)
      if (!canonical) continue
      const currentStep = stepRows.filter((step) => step.run_id === message.agent_session_run_id).at(-1)
      const currentReadActivity = currentStep ? workspaceReadActivityParams(
        currentStep.tool_key, currentStep.normalized_input_json ?? currentStep.input_json,
        currentStep.result_status === 'error' ? 'errored' : currentStep.result_status === 'success' ? 'completed' : 'started'
      ) : {}
      const currentSource = currentStep ? chatToolSourceFromResult(currentStep.result_json) : null
      const deliveredTrace: ChatRuntimeTrace = {
        status:
          canonical.state === 'failed' || canonical.state === 'timed_out'
            ? 'error'
            : canonical.cancellable
              ? 'running'
              : 'complete',
        currentLabel: currentStep && (
          currentSource || ['connected_system_read', 'connected_result_read'].includes(normalizeLegacyToolName(currentStep.tool_key))
        )
          ? describeChatToolActivity(currentStep.tool_key,
              currentStep.normalized_input_json ?? currentStep.input_json, currentSource,
              currentStep.result_status === 'error' ? 'errored' : currentStep.result_status === 'success' ? 'completed' : 'started').label
          : currentReadActivity.status_message ?? canonical.title,
        currentToolName: currentStep ? normalizeLegacyToolName(currentStep.tool_key) : (canonical.planner ? 'workplanner_runtime' : 'tool_broker_runtime'),
        currentPhase:
          canonical.state === 'failed' || canonical.state === 'timed_out'
            ? 'errored'
            : canonical.cancellable
              ? 'started'
              : 'completed',
        log: [],
        canonical_runtime: canonical,
      }
      traces.set(message.id, settleDeliveredChatTrace(deliveredTrace))
    }
    return traces
  }

  /**
   * List all threads for a tenant
   */
  async listThreads(
    tenantId: string,
    userId: string,
    options: ListThreadsOptions = {}
  ): Promise<{ threads: ChatThreadWithLastMessage[]; total: number }> {
    const { contextType, archived = false, limit = 50, offset = 0 } = options

    const buildQuery = (visibility = ordinaryChatThreadVisibility('chat_threads')) => {
      let query = this.db
        .selectFrom('chat_threads')
        .where('tenant_id', '=', tenantId)
        .where((eb) => eb.or([eb('owner_user_id', '=', userId), eb('visibility', '=', 'tenant')]))
        .where('is_archived', '=', archived)
        .where(visibility)

      query = options.category === undefined
        ? query.where(uncategorizedChatThread('chat_threads'))
        : query.where('category', '=', options.category)

      if (contextType) {
        query = query.where('context_type', '=', contextType)
      }

      // Pins are reader state, independent of the recency page and nullable context_type.
      if (options.pinnedOnly) {
        query = query.where(({ exists, selectFrom }) =>
          exists(selectFrom('chat_thread_reader_state as reader_pin')
            .select('reader_pin.thread_id')
            .whereRef('reader_pin.thread_id', '=', 'chat_threads.id')
            .whereRef('reader_pin.tenant_id', '=', 'chat_threads.tenant_id')
            .where('reader_pin.user_id', '=', userId)
            .where('reader_pin.pinned_at', 'is not', null))
        )
      }
      return query
    }

    const countQuery = buildQuery(ordinaryChatThreadVisibility('chat_threads', 'projected'))
      .select((eb) => [eb.fn.count('id').as('count')])
    const totalResult = await withProactiveThreadBindings(this.db, tenantId)
      .selectFrom(countQuery.as('thread_count'))
      .select('thread_count.count')
      .executeTakeFirst()

    const total = Number(totalResult?.count || 0)

    // Get threads with last message and message count
    const threads = await buildQuery()
      .selectAll()
      .orderBy('updated_at', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()

    const threadIds = threads.map((thread) => thread.id)
    const messageSummaries =
      threadIds.length === 0
        ? []
        : await this.db
            .selectFrom('chat_messages as message')
            .where('message.deleted_at', 'is', null)
            .where(chatOwnerFeedbackVisibleTo('message', userId))
            .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
            .select([
              'message.thread_id',
              'message.id',
              'message.content',
              'message.role',
              'message.semantic_type',
              'message.message_key',
              'message.superseded_by_message_id',
              'message.created_at',
              sql<ChatMessageTable['message_params']>`message.message_params - 'source_omissions' - 'answer_variant_question'`.as('message_params'),
            ])
            .select(
              sql<string>`count(*) over (partition by ${sql.ref('message.thread_id')})`.as(
                'message_count'
              )
            )
            .distinctOn('message.thread_id')
            .where('message.thread_id', 'in', threadIds)
            .where('thread.tenant_id', '=', tenantId)
            .where((eb) =>
              eb.or([
                eb('thread.owner_user_id', '=', userId),
                eb('thread.visibility', '=', 'tenant'),
              ])
            )
            .orderBy('message.thread_id')
            .orderBy('message.created_at', 'desc')
            .execute()

    const messageSummaryByThreadId = new Map(
      messageSummaries.map((summary) => [summary.thread_id, summary])
    )
    const enrichedThreads = threads.map((thread) => {
      const summary = messageSummaryByThreadId.get(thread.id)

      return this.normalizeThread({
        ...thread,
        last_message: summary
          ? {
              id: summary.id,
              content: summary.content,
              role: summary.role,
              semantic_type: summary.semantic_type,
              message_key: summary.message_key,
              message_params: summary.message_params,
              superseded_by_message_id: summary.superseded_by_message_id,
              created_at: summary.created_at,
            }
          : undefined,
        message_count: Number(summary?.message_count || 0),
      } as ChatThreadWithLastMessage)
    })

    return { threads: enrichedThreads, total }
  }

  /**
   * Get thread by ID
   */
  async getThreadById(
    threadId: string,
    tenantId: string,
    userId?: string | null,
    options?: GetThreadByIdOptions
  ): Promise<ChatThreadTable | null> {
    let query = this.db
      .selectFrom('chat_threads')
      .selectAll()
      .where('id', '=', threadId)
      .where('tenant_id', '=', tenantId)

    query = query.where(chatThreadReadableBy('chat_threads', userId))

    if (options?.lock === 'no_key_update') {
      query = query.forNoKeyUpdate()
    }

    const thread = await query.executeTakeFirst()

    if (!thread) {
      return null
    }

    // Normalize thread before returning
    return this.normalizeThread(thread)
  }

  /**
   * Create a new thread
   */
  async createThread({
    client_thread_id: clientThreadId,
    ...data
  }: ChatThreadCreateInput): Promise<ChatThreadTable> {
    if (!data.owner_user_id) {
      throw new OperationError('Thread owner is required', 'VALIDATION_ERROR', 400)
    }

    // Ensure detected_entities is never null
    const threadData = {
      ...data,
      detected_entities: this.normalizeDetectedEntities(data.detected_entities),
      visibility: data.visibility ?? 'private',
      ai_settings: data.ai_settings ?? null,
      agent_loop_version: data.agent_loop_version ?? getDefaultNewChatAgentLoopVersionId(),
    }

    const { thread } = await this.insertThread(this.db, {
      ...threadData,
      detected_entities: this.toJsonbArray(threadData.detected_entities),
      id: clientThreadId ?? crypto.randomUUID(),
      created_at: new Date(),
      updated_at: new Date(),
    }, { clientThreadId })
    return this.normalizeThread(thread)
  }

  private async insertThread(
    db: Kysely<Database>,
    values: Insertable<Database['chat_threads']>,
    { clientThreadId, rootMessageId }: { clientThreadId?: string; rootMessageId?: string }
  ) {
    const linkedThread = { ...values, usage_links_from_start: true }
    const insert = db.insertInto('chat_threads').values(linkedThread).returningAll()
    if (!clientThreadId) {
      return { thread: await insert.executeTakeFirstOrThrow(), created: true }
    }

    const inserted = await insert
      .onConflict((conflict) => conflict.column('id').doNothing())
      .executeTakeFirst()
    if (inserted) return { thread: inserted, created: true }

    // A concurrent insert can win after our INSERT's snapshot. Read it in a new statement.
    let lookup = db.selectFrom('chat_threads').selectAll()
      .where('id', '=', clientThreadId)
      .where('tenant_id', '=', values.tenant_id)
      .where('owner_user_id', '=', values.owner_user_id)
      .where(ordinaryChatThreadVisibility('chat_threads'))
    lookup = rootMessageId
      ? lookup.where('answer_variant_root_message_id', '=', rootMessageId)
      : lookup.where('answer_variant_root_message_id', 'is', null).where('is_archived', 'is not', true)
    const existing = await lookup.executeTakeFirst()
    if (!existing) {
      throw new OperationError('The chat thread could not be created.', 'CHAT_CONFLICT', 409)
    }
    return { thread: existing, created: false }
  }

  private async assertOrdinaryThreadMutation(
    threadId: string, tenantId: string, db: Kysely<Database> = this.db
  ) {
    const binding = await readProactiveThreadBinding(db, tenantId, threadId)
    if (binding) throw new OperationError('The fixed Proactive conversation cannot be changed here.', 'PROACTIVE_THREAD_FIXED', 409)
  }

  async branchThread(
    threadId: string,
    tenantId: string,
    input: { until_message_id: string },
    userId: string
  ): Promise<ChatThreadTable> {
    const sourceThread = await this.getThreadById(threadId, tenantId, userId)
    if (!sourceThread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }
    await this.assertOrdinaryThreadMutation(threadId, tenantId)
    return this.copyBranch(sourceThread, userId, input.until_message_id)
  }

  /**
   * A private copy of the whole chat, owned by the reader, under the given title.
   * The idempotency key is the copy's thread id, so a repeated request returns the same copy.
   */
  async duplicateThread(
    threadId: string, tenantId: string, userId: string, input: { title: string; idempotencyKey: string }
  ): Promise<ChatThreadTable> {
    const source = await this.getThreadById(threadId, tenantId, userId)
    if (!source) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    await this.assertOrdinaryThreadMutation(threadId, tenantId)
    return this.copyBranch(source, userId, null, undefined,
      { title: input.title, clientThreadId: input.idempotencyKey.toLowerCase() })
  }

  async branchForAnswerRetry(
    threadId: string, tenantId: string, userId: string, answerId: string, clickKey: string
  ) {
    return this.db.transaction().execute(async trx => {
      const scopedChat = new ChatService(trx)
      const thread = await scopedChat.getThreadById(threadId, tenantId, userId)
      if (!thread) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      await scopedChat.assertOrdinaryThreadMutation(threadId, tenantId)
      const answer = await scopedChat.completedAnswer(tenantId, userId, answerId, threadId)

      const variantTurn = thread.answer_variant_root_message_id
        ? await scopedChat.answerVariantTurn(tenantId, threadId)
        : null
      const root = thread.answer_variant_root_message_id && variantTurn?.id === answer.turn_id
        ? await scopedChat.completedAnswer(tenantId, userId, thread.answer_variant_root_message_id)
        : answer
      const originalThread = root.thread_id === thread.id
        ? thread : await scopedChat.getThreadById(root.thread_id, tenantId, userId)
      if (!originalThread) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      if (originalThread.id !== thread.id) {
        await scopedChat.assertOrdinaryThreadMutation(originalThread.id, tenantId)
      }

      const model = await readChatAnswerRetryModel(
        trx, tenantId, originalThread.id, root.user_message_id, root.message_params
      )
      if (!model) {
        throw new OperationError('The model selected for this answer could not be recovered.', 'CHAT_MODEL_UNAVAILABLE', 409)
      }
      const branch = await scopedChat.copyBranch(originalThread, userId, root.user_message_id, {
        clientThreadId: clickKey,
        rootMessageId: root.id,
      })
      return {
        thread: branch,
        content: root.question,
        model,
        source: { threadId: originalThread.id, messageId: root.user_message_id },
      }
    })
  }

  private completedAnswers(tenantId: string, userId: string) {
    return this.db.selectFrom('chat_messages as answer')
      .innerJoin('chat_threads as thread', 'thread.id', 'answer.thread_id')
      .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'answer.chat_turn_id')
        .onRef('turn.final_message_id', '=', 'answer.id').onRef('turn.thread_id', '=', 'thread.id')
        .onRef('turn.tenant_id', '=', 'thread.tenant_id'))
      .where('thread.tenant_id', '=', tenantId)
      .where(chatThreadReadableBy('thread', userId))
      .where('answer.role', '=', 'assistant')
      .where('answer.deleted_at', 'is', null)
      .where('answer.superseded_by_message_id', 'is', null)
      .where('turn.status', '=', 'completed')
  }

  private async completedAnswer(tenantId: string, userId: string, answerId: string, threadId?: string) {
    let query = this.completedAnswers(tenantId, userId)
      .innerJoin('chat_messages as question', join => join.onRef('question.id', '=', 'turn.user_message_id')
        .onRef('question.thread_id', '=', 'thread.id'))
      .select(['answer.id', 'thread.id as thread_id', 'turn.id as turn_id', 'turn.user_message_id',
        'answer.message_params', 'question.content as question'])
      .where('answer.id', '=', answerId)
      .where('question.role', '=', 'user')
      .where('question.deleted_at', 'is', null)
    if (threadId) query = query.where('thread.id', '=', threadId)
    const answer = await query.executeTakeFirst()
    if (!answer) throw new OperationError('Completed answer not found', 'NOT_FOUND', 404)
    return answer
  }

  private answerVariantTurn(tenantId: string, threadId: string) {
    return this.db.selectFrom('chat_turn as turn')
      .innerJoin('chat_messages as question', join => join.onRef('question.id', '=', 'turn.user_message_id')
        .onRef('question.thread_id', '=', 'turn.thread_id'))
      .select('turn.id').where('turn.tenant_id', '=', tenantId).where('turn.thread_id', '=', threadId)
      .where(sql<boolean>`question.message_params @> ${answerVariantQuestionJson}::jsonb`)
      .orderBy('turn.created_at', 'asc').orderBy('turn.id', 'asc').executeTakeFirst()
  }

  async getThreadAnswerVariants(
    thread: ChatThreadTable, userId: string, after?: { seconds: string; threadId: string }
  ): Promise<ChatAnswerVariantPage> {
    const pageSize = 50
    const original = thread.answer_variant_root_message_id
      ? this.completedAnswers(thread.tenant_id, userId)
        .where('answer.id', '=', thread.answer_variant_root_message_id)
        .select(['thread.id as thread_id', 'answer.id as message_id']).executeTakeFirst()
      : Promise.resolve(undefined)
    const page = sql<ChatAnswerVariantPage['items'][number] & { cursor_seconds: string }>`
      SELECT original.id AS root_thread_id, root.id AS root_message_id,
        variant.id AS thread_id, answer.id AS message_id,
        extract(epoch FROM answer.created_at)::text AS cursor_seconds
      FROM chat_threads AS variant
      JOIN chat_messages AS root ON root.id = variant.answer_variant_root_message_id
      JOIN chat_threads AS original ON original.id = root.thread_id AND original.tenant_id = variant.tenant_id
      JOIN chat_turn AS original_turn ON original_turn.id = root.chat_turn_id
        AND original_turn.final_message_id = root.id AND original_turn.status = 'completed'
        AND original_turn.tenant_id = original.tenant_id AND original_turn.thread_id = original.id
      JOIN LATERAL (
        SELECT turn.id, turn.final_message_id, turn.status FROM chat_turn AS turn
        JOIN chat_messages AS question ON question.id = turn.user_message_id AND question.thread_id = variant.id
        WHERE turn.tenant_id = variant.tenant_id AND turn.thread_id = variant.id
          AND question.message_params @> ${answerVariantQuestionJson}::jsonb
        ORDER BY turn.created_at, turn.id
        LIMIT 1
      ) AS attempt ON attempt.status = 'completed'
      JOIN chat_messages AS answer ON answer.id = attempt.final_message_id AND answer.thread_id = variant.id
        AND answer.chat_turn_id = attempt.id
      WHERE variant.tenant_id = ${thread.tenant_id}::uuid
        AND variant.answer_variant_root_message_id IN (
          SELECT message.id FROM chat_messages AS message
          WHERE message.thread_id = ${thread.id}::uuid
            AND message.role = 'assistant' AND message.deleted_at IS NULL
          UNION ALL SELECT ${thread.answer_variant_root_message_id ?? null}::uuid
        )
        AND ${chatThreadReadableBy('variant', userId)}
        AND ${chatThreadReadableBy('original', userId)}
        AND root.role = 'assistant' AND root.deleted_at IS NULL AND root.superseded_by_message_id IS NULL
        AND answer.role = 'assistant' AND answer.deleted_at IS NULL AND answer.superseded_by_message_id IS NULL
        ${after ? sql`AND (extract(epoch FROM answer.created_at), variant.id) > (${after.seconds}::numeric, ${after.threadId}::uuid)` : sql``}
      ORDER BY answer.created_at, variant.id
      LIMIT ${pageSize + 1}
    `.execute(this.db)
    const [root, { rows }] = await Promise.all([original, page])
    const last = rows[pageSize - 1]
    return {
      root: root ?? null,
      items: rows.slice(0, pageSize).map(({ cursor_seconds: _, ...row }) => row),
      next_cursor: rows.length > pageSize && last ? `${last.cursor_seconds}/${last.thread_id}` : null,
    }
  }

  private async copyBranch(
    sourceThread: ChatThreadTable, userId: string, untilMessageId: string | null,
    retry?: { clientThreadId: string; rootMessageId: string },
    duplicate?: { title: string; clientThreadId: string }
  ): Promise<ChatThreadTable> {
    const { id: threadId, tenant_id: tenantId } = sourceThread
    const previousMessages = this.db.selectFrom('chat_messages as message')
      .where('message.thread_id', '=', threadId)
      .where('message.deleted_at', 'is', null)
      // No anchor means the whole chat, which may also be empty.
      .$if(untilMessageId !== null, query => query.where(sql<boolean>`(message.created_at, message.id) ${retry ? sql`<` : sql`<=`} (
        SELECT anchor.created_at, anchor.id FROM chat_messages AS anchor
        WHERE anchor.id = ${untilMessageId}::uuid AND anchor.thread_id = ${threadId}::uuid
      )`))
    if (untilMessageId !== null) {
      const anchor = await this.db.selectFrom('chat_messages').select('id')
        .where('thread_id', '=', threadId).where('id', '=', untilMessageId)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (!anchor) throw new OperationError('Message not found in thread', 'NOT_FOUND', 404)
    }

    const [messagesToCopy, sourceAttachments] = await Promise.all([
      previousMessages.selectAll('message').orderBy('message.created_at', 'asc').orderBy('message.id', 'asc').execute(),
      this.db.selectFrom('chat_message_attachments').selectAll()
        .where('tenant_id', '=', tenantId).where('message_id', 'in', previousMessages.select('message.id'))
        .orderBy('created_at', 'asc').execute(),
    ])

    const now = new Date()
    const brokerSessionSchemaReady = await getToolBrokerHarnessReadiness(this.db as any).then(
      (readiness) => readiness.schema_ready
    )
    const branchTitle = `Branch - ${sourceThread.title?.trim() || 'Untitled chat'}`

    const copy = async (trx: Kysely<Database>) => {
      const { thread: newThread, created } = await this.insertThread(trx, {
        id: retry?.clientThreadId ?? duplicate?.clientThreadId ?? crypto.randomUUID(),
        ...(retry ? { answer_variant_root_message_id: retry.rootMessageId } : {}),
        tenant_id: tenantId,
        owner_user_id: userId,
        visibility: duplicate ? 'private' : sourceThread.visibility,
        context_type: sourceThread.context_type,
        context_id: sourceThread.context_id,
        detected_entities: this.toJsonbArray(sourceThread.detected_entities),
        hat_id: sourceThread.hat_id,
        assigned_agent_id: sourceThread.assigned_agent_id,
        agent_loop_version: getDefaultNewChatAgentLoopVersionId(),
        last_agent_session_id: null,
        last_agent_run_id: null,
        last_processed_user_message_id: null,
        agent_status: 'idle',
        agent_status_updated_at: now,
        current_mode: sourceThread.current_mode,
        ai_settings: jsonbValue(sourceThread.ai_settings),
        title: duplicate ? duplicate.title : branchTitle,
        is_archived: false,
        created_at: now,
        updated_at: now,
      }, retry ?? duplicate ?? {})
      if (!created) return newThread

      const copiedMessageIdBySourceId = new Map(
        messagesToCopy.map((message) => [message.id, crypto.randomUUID()] as const)
      )
      for (const message of messagesToCopy) {
        const newMessageId = copiedMessageIdBySourceId.get(message.id)!
        const senderClass = await chatMessageSender(trx, { ...message, tenant_id: tenantId })
        const originalSender = message.message_params?.sender
        const origin = copiedFrom(message, sourceThread)
        const senderRole = originalSender && typeof originalSender === 'object' && !Array.isArray(originalSender)
          && typeof originalSender.role === 'string' ? originalSender.role : undefined
        await trx
          .insertInto('chat_messages')
          .values({
            id: newMessageId,
            thread_id: newThread.id,
            role: message.role,
            content: message.content,
            reasoning_content: message.reasoning_content,
            used_snippets: this.toJsonbArray(message.used_snippets),
            sources: this.toJsonbArray(message.sources),
            semantic_type: message.semantic_type,
            message_key: message.message_key,
            message_params: jsonbValue(withChatSender({ ...message.message_params, ...(origin ? { copied_from: origin } : {}) } as unknown as typeof message.message_params, {
              class: senderClass,
              ...(senderRole ? { role: senderRole } : {}),
            }))!,
            agent_session_id: null,
            agent_session_run_id: null,
            ai_context_enabled: message.ai_context_enabled,
            ai_context_toggled_at: message.ai_context_toggled_at,
            ai_context_toggled_by: message.ai_context_toggled_by,
            created_at: message.created_at,
          })
          .execute()
      }

      // Linked only now: the superseding message is usually the later insert. One that was not
      // copied (after the branch point, or deleted) leaves its predecessor unlinked and visible.
      for (const message of messagesToCopy) {
        const superseder = message.superseded_by_message_id
          && copiedMessageIdBySourceId.get(message.superseded_by_message_id)
        if (!superseder) continue
        await trx.updateTable('chat_messages').set({ superseded_by_message_id: superseder })
          .where('thread_id', '=', newThread.id).where('id', '=', copiedMessageIdBySourceId.get(message.id)!)
          .execute()
      }

      for (const attachment of sourceAttachments) {
        const copiedMessageId = copiedMessageIdBySourceId.get(attachment.message_id)
        if (!copiedMessageId) continue
        await trx
          .insertInto('chat_message_attachments')
          .values({
            id: crypto.randomUUID(),
            tenant_id: attachment.tenant_id,
            message_id: copiedMessageId,
            type: attachment.type,
            ref_id: attachment.ref_id,
            asset_version_id: attachment.asset_version_id,
            filename_snapshot: attachment.filename_snapshot,
            mime_snapshot: attachment.mime_snapshot,
            size_bytes_snapshot: attachment.size_bytes_snapshot,
            display_order: attachment.display_order,
            uploaded_by: attachment.uploaded_by,
            metadata_json: jsonbValue(attachment.metadata_json)!,
            created_at: attachment.created_at,
          })
          .execute()
      }

      if (brokerSessionSchemaReady) {
        const sourceBrokerSessions = await trx
          .selectFrom('tool_broker_session')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('chat_thread_id', '=', threadId)
          .where('status', 'in', ['active', 'idle', 'compacted'])
          .where('expires_at', '>', now)
          .$if(Boolean(retry), query => query.where(sql<boolean>`updated_at < (
            SELECT created_at FROM chat_messages WHERE id = ${untilMessageId}::uuid AND thread_id = ${threadId}::uuid
          )`))
          .orderBy('updated_at', 'desc')
          .$if(!retry, query => query.limit(8))
          .execute()

        for (const sourceSession of sourceBrokerSessions) {
          const newSessionId = crypto.randomUUID()
          await trx
            .insertInto('tool_broker_session')
            .values({
              id: newSessionId,
              tenant_id: tenantId,
              agent_session_id: null,
              chat_thread_id: newThread.id,
              origin_chat_turn_id: null,
              capability_graph_snapshot_id: sourceSession.capability_graph_snapshot_id,
              status: 'idle',
              goal: sourceSession.goal,
              capability_refs_json: jsonbValue(sourceSession.capability_refs_json)!,
              state_json: jsonbValue(sourceSession.state_json)!,
              summary_json: jsonbValue(sourceSession.summary_json)!,
              source_refs_json: jsonbValue(sourceSession.source_refs_json)!,
              last_broker_run_id: null,
              expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
              closed_at: null,
              created_at: now,
              updated_at: now,
            })
            .execute()
          await trx
            .insertInto('tool_broker_session_event')
            .values({
              id: crypto.randomUUID(),
              tenant_id: tenantId,
              session_id: newSessionId,
              broker_run_id: null,
              agent_session_run_id: null,
              event_type: 'session.forked',
              safe_payload_json: jsonbValue({
                source_session_id: sourceSession.id,
                source_thread_id: threadId,
                context_state_copied: true,
              })!,
              created_at: now,
            })
            .execute()
        }
      }

      return newThread
    }
    const branch = this.db.isTransaction ? await copy(this.db) : await this.db.transaction().execute(copy)
    return this.normalizeThread(branch)
  }

  private ownedThread(db: Kysely<Database>, threadId: string, tenantId: string, userId: string) {
    return db.selectFrom('chat_threads').select('id')
      .where('id', '=', threadId)
      .where('tenant_id', '=', tenantId)
      .where('owner_user_id', '=', userId)
      .where(proactiveThreadVisibility('chat_threads', userId))
  }

  /**
   * Update a thread
   */
  async updateThread(
    threadId: string,
    tenantId: string,
    data: ChatThreadUpdate,
    userId: string
  ): Promise<ChatThreadTable> {
    if (!userId) throw new OperationError('Thread not found', 'NOT_FOUND', 404)

    const { ai_settings, detected_entities, ...updateData } = data
    const thread = await this.db.transaction().execute(async trx => {
      const existing = await this.ownedThread(trx, threadId, tenantId, userId)
        .select('is_archived').forNoKeyUpdate().executeTakeFirst()
      if (!existing) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      await this.assertOrdinaryThreadMutation(threadId, tenantId, trx)

      const updated = await trx.updateTable('chat_threads')
        .set({
          ...updateData,
          // Null resets inheritance, omission keeps the current choice.
          ...(ai_settings !== undefined ? { ai_settings } : {}),
          ...(detected_entities !== undefined
            ? { detected_entities: this.toJsonbArray(detected_entities) }
            : {}),
        })
        .where('id', '=', threadId)
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .returningAll()
        .executeTakeFirstOrThrow()
      if (existing.is_archived && updated.is_archived === false) {
        const { reopenRestoredChatDiscovery } = await import('./atomic-units/ChatAtomicUnitSourceDiscoveryAdapter')
        await reopenRestoredChatDiscovery(trx, tenantId, threadId)
      }
      return updated
    })
    return this.normalizeThread(thread)
  }

  async setThreadSharing(
    threadId: string,
    tenantId: string,
    userId: string,
    visibility: ChatThreadTable['visibility']
  ): Promise<{ id: string; visibility: ChatThreadTable['visibility']; changed: boolean }> {
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.ownedThread(trx, threadId, tenantId, userId)
        .select('visibility')
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (!existing) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      await this.assertOrdinaryThreadMutation(threadId, tenantId, trx)

      if (existing.visibility === visibility) return { ...existing, changed: false }

      const updated = await trx.updateTable('chat_threads')
        .set({ visibility })
        .where('id', '=', threadId)
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .returning(['id', 'visibility'])
        .executeTakeFirstOrThrow()
      return { ...updated, changed: true }
    })
  }

  /**
   * Delete a thread (cascade deletes messages)
   */
  async deleteThread(threadId: string, tenantId: string, userId: string): Promise<void> {
    if (!userId) throw new OperationError('Thread not found', 'NOT_FOUND', 404)

    await this.db.transaction().execute(async trx => {
      const ownedThread = this.ownedThread(trx, threadId, tenantId, userId)
      // Match message lifecycle writers: lock messages before the thread and its source refs.
      await trx.selectFrom(
        trx.selectFrom('chat_messages').select('id').where('thread_id', 'in', ownedThread)
          .orderBy('id').forNoKeyUpdate().as('locked_messages')
      ).select(({ fn }) => fn.countAll().as('count')).executeTakeFirst()
      const existing = await ownedThread.forUpdate().executeTakeFirst()
      if (!existing) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      await this.assertOrdinaryThreadMutation(threadId, tenantId, trx)

      const { ChatNoteService } = await import('./atomic-units/ChatNoteService')
      await new ChatNoteService(trx).deleteWithThread({ tenantId, userId, threadId })

      // Match deleteMessage: invalidate registered sources before their message rows cascade
      // away. The same transaction erases persisted evidence quotes through the source fence.
      await trx.updateTable('object_ref').set({ deleted_at: new Date(), updated_at: new Date() })
        .where('tenant_id', '=', tenantId).where('deleted_at', 'is', null)
        .where(eb => eb.or([
          eb.and([eb('object_type', '=', 'chat_thread'), eb('object_id', '=', threadId)]),
          eb.and([eb('object_type', '=', 'chat_message'), eb('object_id', 'in',
            trx.selectFrom('chat_messages').select('id').where('thread_id', '=', threadId))]),
        ])).execute()
      await trx.deleteFrom('chat_threads').where('id', '=', threadId)
        .where('tenant_id', '=', tenantId).where('owner_user_id', '=', userId)
        .returning('id').executeTakeFirstOrThrow()
    })
  }

  /**
   * Delete a just-created thread only while it is still empty and owned by the exact actor.
   *
   * This is intentionally one conditional statement rather than a read followed by the ordinary
   * cascading delete: a message that lands concurrently must make the predicate false before any
   * thread can be removed.
   */
  async deleteEmptyOwnedThread(input: {
    threadId: string
    tenantId: string
    userId: string
  }): Promise<boolean> {
    const deleted = await this.db
      .deleteFrom('chat_threads')
      .where('id', '=', input.threadId)
      .where('tenant_id', '=', input.tenantId)
      .where('owner_user_id', '=', input.userId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('chat_messages')
              .select('chat_messages.id')
              .whereRef('chat_messages.thread_id', '=', 'chat_threads.id')
          )
        )
      )
      .returning('id')
      .executeTakeFirst()

    return Boolean(deleted)
  }

  /**
   * List every message of a thread (internal callers that need the complete projection).
   * The HTTP route pages through `listMessagesPage`.
   */
  async listMessages(
    threadId: string,
    tenantId: string,
    userId?: string | null
  ): Promise<ChatMessageWithAttachments[]> {
    return (await this.readThreadMessages(threadId, tenantId, userId, null)).messages
  }

  /**
   * Every message of one chat turn, with the same projection as `listMessages`. Complete for its
   * scope (the turn), not a page: callers that only follow one turn (the stream wait loop polls
   * about once a second) must not re-read and re-project the whole thread each time.
   */
  async listTurnMessages(
    threadId: string,
    tenantId: string,
    userId: string | null | undefined,
    chatTurnId: string
  ): Promise<ChatMessageWithAttachments[]> {
    return (await this.readThreadMessages(threadId, tenantId, userId, null, chatTurnId)).messages
  }

  /**
   * One page of a thread's messages: the newest `limit` messages (or the `limit` messages just
   * before `beforeMessageId`), oldest first, with an explicit count of what is not in the page so
   * the reader can always follow `older_cursor` to the rest.
   */
  async listMessagesPage(
    threadId: string,
    tenantId: string,
    userId: string | null | undefined,
    page: { limit?: number; beforeMessageId?: string | null }
  ): Promise<{ messages: ChatMessageWithAttachments[]; page: ChatMessagePageInfo }> {
    const requested = Number.isFinite(page.limit) ? Math.floor(page.limit as number) : CHAT_MESSAGE_PAGE_DEFAULT_LIMIT
    const limit = Math.min(Math.max(requested, 1), CHAT_MESSAGE_PAGE_MAX_LIMIT)
    return this.readThreadMessages(threadId, tenantId, userId, { limit, beforeMessageId: page.beforeMessageId ?? null })
  }

  private async readThreadMessages(
    threadId: string,
    tenantId: string,
    userId: string | null | undefined,
    page: { limit: number; beforeMessageId: string | null } | null,
    chatTurnId: string | null = null
  ): Promise<{ messages: ChatMessageWithAttachments[]; page: ChatMessagePageInfo }> {
    // Verify thread belongs to tenant
    const thread = await this.getThreadById(threadId, tenantId, userId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    const beforeId = page?.beforeMessageId ?? null
    if (beforeId) {
      // The cursor row may have been soft-deleted since the client saw it; its position still holds.
      const anchor = await this.db
        .selectFrom('chat_messages')
        .select(['id', 'created_at'])
        .where('id', '=', beforeId)
        .where('thread_id', '=', threadId)
        .$if(Boolean(userId), qb => qb.where(chatOwnerFeedbackVisibleTo('chat_messages', userId!)))
        .limit(1)
        .executeTakeFirst()
      if (!anchor) throw new OperationError('Message cursor not found', 'NOT_FOUND', 404)
    }

    let query = this.db
      .selectFrom('chat_messages as message')
      .where('message.deleted_at', 'is', null)
      .$if(Boolean(userId), qb => qb.where(chatOwnerFeedbackVisibleTo('message', userId!)))
      .leftJoin('chat_turn as associated_turn', (join) =>
        join
          .onRef('associated_turn.id', '=', 'message.chat_turn_id')
          .onRef('associated_turn.thread_id', '=', 'message.thread_id')
          .on('associated_turn.tenant_id', '=', tenantId)
      )
      .leftJoin('chat_turn as user_turn', (join) =>
        join
          .onRef('user_turn.user_message_id', '=', 'message.id')
          .onRef('user_turn.thread_id', '=', 'message.thread_id')
          .on('user_turn.tenant_id', '=', tenantId)
          .on('message.role', '=', 'user')
          .on('message.chat_turn_id', 'is', null)
      )
      // Explicit columns, never selectAll: the row also carries the full-text vector
      // (search_tsv), which is as large as the content itself and is not part of any DTO.
      .select([
        'message.id',
        'message.thread_id',
        'message.role',
        'message.content',
        'message.reasoning_content',
        'message.used_snippets',
        'message.sources',
        'message.created_at',
        'message.agent_session_id',
        'message.agent_session_run_id',
        'message.ai_context_enabled',
        'message.ai_context_toggled_at',
        'message.ai_context_toggled_by',
        'message.chat_turn_id',
        'message.semantic_type',
        'message.message_key',
        'message.message_params',
        'message.superseded_by_message_id',
        'message.deleted_at',
        'message.deleted_by',
        'message.purge_at',
        'message.deletion_reason',
        'user_turn.id as user_message_turn_id',
        sql<string | null>`coalesce(associated_turn.user_message_id, user_turn.user_message_id)`.as(
          'chat_turn_user_message_id'
        ),
      ])
      .where('message.thread_id', '=', threadId)
    if (chatTurnId) query = query.where('message.chat_turn_id', '=', chatTurnId)
    if (!page) {
      query = query.orderBy('message.created_at', 'asc')
    } else {
      // Newest first so LIMIT keeps the latest page; the id breaks created_at ties so a
      // cursor never skips or repeats a row.
      if (beforeId) {
        // Compared inside the database: a JS Date would cut created_at to milliseconds.
        query = query.where(sql<boolean>`(message.created_at, message.id) < (
          SELECT anchor.created_at, anchor.id FROM chat_messages anchor
          WHERE anchor.id = ${beforeId}::uuid AND anchor.thread_id = ${threadId}::uuid)`)
      }
      query = query.orderBy('message.created_at', 'desc').orderBy('message.id', 'desc').limit(page.limit + 1)
    }
    const fetched = await query.execute()
    const hasOlderRow = page ? fetched.length > page.limit : false
    const rows = page ? fetched.slice(0, page.limit).reverse() : fetched
    // User rows predate the turn; derive their existing DTO field without persistence/backfill.
    // chat_turn_user_message_unique(tenant_id,user_message_id) keeps this join one-row-per-message.
    const messages = await restoreChatRetrySelections(rows.map(({ user_message_turn_id, ...message }) => ({
      ...message,
      chat_turn_id: message.chat_turn_id ?? user_message_turn_id,
    })), this.db, tenantId, threadId)

    const messageIds = messages.map((message) => message.id)
    // Authorize and load the complete row set first. Independent enrichments retain all DTO
    // fields and source/attachment checks, but no longer wait for the runtime trace to finish.
    const [projectedAttachmentsByMessage, runtimeTraceByMessage, webCapturesByMessage, sourceOmissionsByMessage] = await Promise.all([
      (async () => {
        const attachments = messageIds.length > 0
          ? await this.db.selectFrom('chat_message_attachments').selectAll()
            .where('tenant_id', '=', tenantId).where('message_id', 'in', messageIds)
            .orderBy('created_at', 'asc').execute()
          : []
        const attachmentsByMessage = new Map<string, ChatMessageAttachmentTable[]>()
        for (const attachment of attachments) {
          const current = attachmentsByMessage.get(attachment.message_id) || []
          current.push(attachment)
          attachmentsByMessage.set(attachment.message_id, current)
        }
        const projected = new Map<string, ProjectedChatMessageAttachment[]>()
        const thumbnailShapes = this.loadThumbnailShapes(attachments)
        await Promise.all([thumbnailShapes, ...Array.from(attachmentsByMessage.entries()).map(async ([messageId, rows]) => {
          projected.set(messageId, await this.projectMessageAttachments(rows, thumbnailShapes))
        })])
        return projected
      })(),
      this.loadRuntimeTracesForMessages(messages, tenantId, threadId),
      this.loadWebCapturesForMessages(messages, tenantId),
      loadChatSourceOmissions(this.db, tenantId, messages),
    ])

    const projectedMessages = messages.map((msg) =>
      this.normalizeMessageWithAttachments(
        msg,
        projectedAttachmentsByMessage.get(msg.id) || [],
        runtimeTraceByMessage.get(msg.id) ?? null,
        webCapturesByMessage.get(msg.id) ?? [],
        sourceOmissionsByMessage.get(msg.id) ?? null
      )
    )
    if (!page) {
      return {
        messages: projectedMessages,
        page: {
          limit: projectedMessages.length,
          total_count: projectedMessages.length,
          returned_count: projectedMessages.length,
          older_count: 0,
          has_older: false,
          older_cursor: null,
        },
      }
    }
    // Counts are explicit so the reader can say "N older messages" and follow older_cursor.
    const oldest = rows[0]
    const countMessages = this.db.selectFrom('chat_messages')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('thread_id', '=', threadId)
      .where('deleted_at', 'is', null)
      .$if(Boolean(userId), qb => qb.where(chatOwnerFeedbackVisibleTo('chat_messages', userId!)))
    const [total, older] = await Promise.all([
      countMessages.executeTakeFirst(),
      oldest
        ? countMessages
            .where(sql<boolean>`(created_at, id) < (
              SELECT anchor.created_at, anchor.id FROM chat_messages anchor WHERE anchor.id = ${oldest.id}::uuid)`)
            .executeTakeFirst()
        : Promise.resolve({ count: '0' }),
    ])
    const olderCount = Number(older?.count ?? 0)
    return {
      messages: projectedMessages,
      page: {
        limit: page.limit,
        total_count: Number(total?.count ?? 0),
        returned_count: projectedMessages.length,
        older_count: olderCount,
        has_older: hasOlderRow || olderCount > 0,
        older_cursor: oldest && (hasOlderRow || olderCount > 0) ? oldest.id : null,
      },
    }
  }

  /**
   * The assets a message may reference, using the current version for a new attachment
   * and the exact version already attached to the original question for an answer retry.
   *
   * The sender must already be able to read a chat file before a new attachment can make
   * the destination another readable conversation. Capture grants are checked separately.
   *
   * One refused file refuses the whole send, with its reason named — nothing is dropped silently:
   * not in this tenant or deleted, no ready current version, an empty file (the attachment CHECK
   * requires a positive size), `no_ai_usage` (SARA is about to read it), and a file the sender may
   * not read.
   */
  private async loadAttachableAssets(
    trx: Kysely<Database>,
    tenantId: string,
    userId: string,
    threadId: string,
    assetIds: string[],
    originalVersions?: ReadonlyMap<string, string>
  ): Promise<
    Array<{
      asset_id: string
      version_id: string
      filename: string
      mime: string
      size_bytes: number | string
    }>
  > {
    // Read in the same transaction, never taken from the caller: a preloaded thread row carries only
    // id and tenant, and this decision must not depend on which path loaded it.
    const threadRow = await trx
      .selectFrom('chat_threads')
      .select('visibility')
      .where('id', '=', threadId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    const sharedThread = (threadRow?.visibility ?? 'private') !== 'private'
    const rows = await trx
      .selectFrom('assets as a')
      .innerJoin('asset_versions as v', join => {
        const version = join.onRef('v.asset_id', '=', 'a.id')
        return originalVersions
          ? version.on('v.id', 'in', [...originalVersions.values()])
          : version.onRef('v.version_number', '=', 'a.current_version')
      })
      .select([
        'a.id as asset_id',
        'a.owner_id as owner_id',
        'a.work_capture_id as work_capture_id',
        'a.no_ai_usage as no_ai_usage',
        'a.deleted_at as asset_deleted_at',
        'v.id as version_id',
        'v.status as version_status',
        'v.deleted_at as version_deleted_at',
        'v.filename as filename',
        'v.mime as mime',
        'v.size_bytes as size_bytes',
        // The same predicate the asset list applies for a human reader (`AssetService.ts:1214`):
        // an ordinary asset of this tenant, or a Work capture the sender owns or holds the existing
        // attachment grant for. Anything the file picker can list, the send can attach — and a
        // capture recording nobody shared with the sender cannot.
        sql<boolean>`(a.work_capture_id IS NULL OR a.owner_id = ${userId}::uuid OR public.can_read_work_capture_attachment_v1(a.id, NULL::uuid))`.as(
          'sender_may_read'
        ),
      ])
      .where('a.tenant_id', '=', tenantId)
      .where(chatFileAccessPredicate('a', tenantId, userId))
      .where('a.id', 'in', assetIds)
      .execute()
    const byId = new Map(rows.map((row) => [String(row.asset_id), row]))
    return assetIds.map((assetId) => {
      const row = byId.get(assetId)
      if (!row || row.asset_deleted_at !== null) {
        throw new OperationError(
          'Eine angehängte Datei wurde nicht gefunden.',
          'CHAT_ASSET_REFERENCE_NOT_FOUND',
          404,
          { asset_id: assetId }
        )
      }
      // The bytes are all SARA needs: she looks at the image, reads the original or names why she
      // cannot, also while text extraction is still running or has failed.
      if (row.version_deleted_at !== null || !STORED_VERSION_STATUSES.has(row.version_status)) {
        throw new OperationError(
          'Diese Datei ist noch nicht vollständig hochgeladen.',
          'CHAT_ASSET_REFERENCE_NOT_READY',
          409,
          { asset_id: assetId }
        )
      }
      if (Number(row.size_bytes) <= 0) {
        throw new OperationError(
          'Diese Datei hat keine Größe und kann nicht angehängt werden.',
          'CHAT_ASSET_REFERENCE_EMPTY',
          409,
          { asset_id: assetId }
        )
      }
      if (row.no_ai_usage) {
        throw new OperationError(
          'Diese Datei ist als „nicht für KI verwenden“ gekennzeichnet; sie kann nicht angehängt werden.',
          'CHAT_ASSET_REFERENCE_NO_AI_USAGE',
          403,
          { asset_id: assetId }
        )
      }
      if (row.work_capture_id !== null && sharedThread) {
        // A tenant-visible conversation shows the file name to every reader and SARA may quote the
        // recording in an answer everyone can read. A private capture stays in a private thread.
        throw new OperationError(
          'Private Aufnahmen aus dem Eingangskorb lassen sich nur in einer privaten Unterhaltung anhängen.',
          'CHAT_ASSET_REFERENCE_PRIVATE_IN_SHARED_THREAD',
          403,
          { asset_id: assetId }
        )
      }
      if (!row.sender_may_read) {
        throw new OperationError(
          row.work_capture_id !== null
            ? 'Diese Aufnahme gehört zu einem privaten Eingang und darf nicht angehängt werden.'
            : 'Diese Datei kannst du nicht anhängen.',
          'CHAT_ASSET_REFERENCE_NOT_READABLE',
          403,
          { asset_id: assetId }
        )
      }
      return {
        asset_id: String(row.asset_id),
        version_id: String(row.version_id),
        filename: row.filename,
        mime: row.mime,
        size_bytes: row.size_bytes,
      }
    })
  }

  private async loadRetryAttachments(
    trx: Kysely<Database>,
    input: {
      tenantId: string; userId: string; threadId: string;
      source: NonNullable<CoreEngineRequestContext['chatAnswerRetrySource']>;
      question: string | null;
    }
  ) {
    const { tenantId, userId, threadId, source, question } = input
    const original = await trx
      .selectFrom('chat_messages as question')
      .innerJoin('chat_threads as source_thread', 'source_thread.id', 'question.thread_id')
      .innerJoin('chat_turn as turn', join => join.onRef('turn.user_message_id', '=', 'question.id')
        .onRef('turn.thread_id', '=', 'source_thread.id').onRef('turn.tenant_id', '=', 'source_thread.tenant_id'))
      .innerJoin('chat_messages as answer', join => join.onRef('answer.id', '=', 'turn.final_message_id')
        .onRef('answer.thread_id', '=', 'source_thread.id').onRef('answer.chat_turn_id', '=', 'turn.id'))
      .innerJoin('chat_threads as variant', join => join.onRef('variant.answer_variant_root_message_id', '=', 'turn.final_message_id')
        .onRef('variant.tenant_id', '=', 'turn.tenant_id'))
      .select(['question.id', 'question.content'])
      .where('question.id', '=', source.messageId)
      .where('question.thread_id', '=', source.threadId)
      .where('question.role', '=', 'user')
      .where('question.deleted_at', 'is', null)
      .where('source_thread.tenant_id', '=', tenantId)
      .where(chatThreadReadableBy('source_thread', userId))
      .where('variant.id', '=', threadId)
      .where('variant.owner_user_id', '=', userId)
      .where('turn.status', '=', 'completed')
      .where('answer.role', '=', 'assistant')
      .where('answer.deleted_at', 'is', null)
      .where('answer.superseded_by_message_id', 'is', null)
      .forShare(['question', 'answer'])
      .executeTakeFirst()
    if (!original || original.content !== question) {
      throw new OperationError('Original question not found', 'NOT_FOUND', 404)
    }

    const attachments = await trx.selectFrom('chat_message_attachments').selectAll()
      .where('tenant_id', '=', tenantId).where('message_id', '=', original.id)
      .orderBy('display_order', 'asc').orderBy('id', 'asc').execute()
    const originalVersions = new Map<string, string>()
    for (const attachment of attachments) {
      if (attachment.type !== 'asset') continue
      if (!attachment.asset_version_id) {
        throw new OperationError('The original attachment version is unavailable.', 'CHAT_ASSET_REFERENCE_NOT_FOUND', 404)
      }
      originalVersions.set(attachment.ref_id, attachment.asset_version_id)
    }
    if (originalVersions.size) {
      await this.loadAttachableAssets(trx, tenantId, userId, threadId, [...originalVersions.keys()], originalVersions)
    }
    return attachments
  }

  /**
   * Create a message in a thread
   */
  async createMessage(
    threadId: string,
    tenantId: string,
    data: Omit<ChatMessageInsert, 'thread_id'> & {
      upload_draft_ids?: string[]
      /** Existing DAM assets to reference; nothing is uploaded for these. */
      asset_ids?: string[]
    },
    userId?: string | null,
    options?: {
      /**
       * A row the caller already loaded and authorized for this same thread and tenant.
       *
       * Used only to skip the round trip. It is accepted only when it is the thread this call is
       * about, so it cannot admit a message to a thread the query would have refused; every caller
       * that has no such row, which is every path except admission, is unaffected.
       */
      /** Server-authenticated ingress only; never from an HTTP body. */
      trustedSender?: { class: ChatSenderClass; role?: string }
      /** Timestamp on a transcript imported by a trusted server caller. */
      trustedCreatedAt?: Date
      preloadedThread?: { id: string; tenant_id: string } | null
      /** Trusted CoreEngine context, never a model or HTTP payload. */
      presentationCompletionAuthority?: CanonicalChatRunCommitAuthority
      /** Server-only result details; accepted only with this run's knowledge or presentation grant. */
      knowledgeContinuationDetails?: string
      /** Trusted ingress signal after COMMIT, before the still-awaited preparation arrival. */
      onCommittedUserMessage?: CoreEngineRequestContext['onCommittedChatUserMessage']
      /** Server-classified HTTP sender for an authenticated user write. */
      chatUserSenderClass?: CoreEngineRequestContext['chatUserSenderClass']
      /** Authorized HTTP ingress only; never accepted from message payload metadata. */
      chatRunOrigin?: CoreEngineRequestContext['chatRunOrigin']
      /** Validated product override patch from trusted ingress; test origins never persist it. */
      chatAiSettings?: ChatOverrides
      /** Server-resolved question in the completed answer's thread. */
      chatAnswerRetrySource?: CoreEngineRequestContext['chatAnswerRetrySource']
      /** Server-owned feedback for the canonical authenticated user-message write. */
      chatOwnerFeedback?: CoreEngineRequestContext['chatOwnerFeedback']
      /** Trusted lifecycle notice identity; never accepted from an HTTP/model payload. */
      operationalNoticeKey?: string
      /** Revalidate a retained cancellation report at the existing notice commit boundary. */
      operationalNoticeDisclosure?: (transaction: Kysely<Database>) => Promise<boolean>
      /** Refresh only the content and params of an authorized deduplicated system notice. */
      refreshOperationalNotice?: boolean
    }
  ): Promise<ChatMessageWithAttachments> {
    // The ingress signal promises a root COMMIT, not a savepoint inside a caller's transaction.
    if (options?.onCommittedUserMessage && this.db.isTransaction) {
      throw new Error('CHAT_ADMISSION_REQUIRES_ROOT_COMMIT')
    }
    if (
      (options?.operationalNoticeDisclosure || options?.refreshOperationalNotice) &&
      (!options.operationalNoticeKey || data.role !== 'system' ||
        (options.refreshOperationalNotice && !options.operationalNoticeDisclosure))
    ) {
      throw new OperationError('Disclosure requires a trusted system notice.', 'OPERATIONAL_NOTICE_DISCLOSURE_INVALID', 409)
    }
    // Verify thread belongs to tenant
    const preloaded = options?.preloadedThread
    const threadIsPreloaded =
      Boolean(preloaded) && preloaded!.id === threadId && preloaded!.tenant_id === tenantId
    const thread = threadIsPreloaded
      ? preloaded
      : await this.getThreadById(threadId, tenantId, userId)
    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    const uploadDraftIds = Array.from(new Set(data.upload_draft_ids || []))
    const referencedAssetIds = Array.from(new Set(data.asset_ids || []))
    const fileCount = uploadDraftIds.length + referencedAssetIds.length
    const uploadLimits = fileCount
      ? await chatUploadLimitsService.getTenantPolicy({ tenantId, editable: false }) : null
    // One count limit for both kinds of attachment, and it names the number: a reference is not
    // silently dropped to make the message fit.
    if (uploadLimits && fileCount > uploadLimits.effective.maxFilesPerMessage) {
      throw new OperationError(
        `A chat message can include up to ${uploadLimits.effective.maxFilesPerMessage} files.`,
        'CHAT_UPLOAD_FILE_COUNT_EXCEEDED',
        400
      )
    }
    const messageParams = { ...data.message_params }
    // Provenance is supplied only through the trusted ingress option, never arbitrary
    // tool/system/assistant metadata, and is committed with the original user message.
    delete messageParams.focus
    delete messageParams.subject_contacts
    delete messageParams.sender
    delete messageParams.origin
    delete messageParams.operational_notice_key
    delete messageParams.answered_by
    delete messageParams.source_omissions
    delete messageParams.source_status_notice
    delete messageParams.answer_variant_question
    // Only copyBranch names an original.
    delete messageParams.copied_from
    if (data.role === 'user' && options?.chatAnswerRetrySource) {
      Object.assign(messageParams, answerVariantQuestion)
    }
    const replyAuthority = options?.presentationCompletionAuthority
    for (const key of ['context_mode', 'context_package_version', 'knowledge_context_tokens', 'knowledge_context_tokens_method'])
      delete messageParams[key]
    if (data.role === 'assistant' && replyAuthority)
      Object.assign(messageParams, chatKnowledgeReplyParams(tenantId, threadId, replyAuthority.turnId))
    if (data.role === 'assistant' && replyAuthority?.answeredBy) {
      messageParams.answered_by = JSON.stringify(replyAuthority.answeredBy)
    }
    if (data.role === 'assistant' && replyAuthority?.sourceOmissionNames !== undefined && data.content !== null) {
      Object.assign(messageParams, chatSourceOmissionMessageParams(
        replyAuthority.sourceOmissions ?? [], replyAuthority.sourceOmissionNames
      ))
    }
    if (data.role === 'assistant' && replyAuthority?.sourceStatusNotice && data.content !== null) {
      Object.assign(messageParams, chatSourceStatusNoticeMessageParams(replyAuthority.sourceStatusNotice))
    }
    if (data.role === 'assistant') Object.assign(messageParams, chatServerReplyParams(replyAuthority))
    if (options?.operationalNoticeKey) {
      if (data.role !== 'system') throw new Error('Operational notices require the system role.')
      messageParams.operational_notice_key = options.operationalNoticeKey
    }
    const runOrigin = options?.chatRunOrigin
    const hasTestOrigin = runOrigin === 'acceptance' || runOrigin === 'lane_test'
    if (data.role === 'user' && hasTestOrigin) {
      messageParams.origin = runOrigin
    }
    const ingressSender = options?.trustedSender ?? await resolveChatIngressSender(this.db, {
      tenantId, userId: data.role === 'user' ? userId : null,
      runOrigin,
      serverSenderClass: options?.chatUserSenderClass,
    })
    const sender = data.role === 'user'
      ? { ...ingressSender, ...(options?.trustedSender ? {} : guestSender(userId)), class: await chatMessageSender(this.db, { tenant_id: tenantId, role: 'user', created_at: new Date(), message_params: { sender: ingressSender } }) }
      : { class: data.role === 'system' ? 'machine' as const : 'self' as const }
    const pasted = wrapPastedBlocks(data.content, messageParams.pasted_blocks)
    if (pasted.blocks.length > 0) messageParams.pasted_blocks = JSON.stringify(pasted.blocks)
    else delete messageParams.pasted_blocks
    const messageData = {
      role: data.role,
      content: pasted.content,
      reasoning_content: data.reasoning_content,
      used_snippets: this.normalizeUsedSnippets(data.used_snippets),
      sources: this.normalizeSources(data.sources),
      agent_session_id: data.agent_session_id,
      agent_session_run_id: data.agent_session_run_id,
      semantic_type: data.semantic_type ?? 'plain',
      message_key: data.message_key ?? null,
      message_params: withChatSender(messageParams, sender),
      superseded_by_message_id: data.superseded_by_message_id ?? null,
    }

    const writeMessage = (payload: {
      role: 'user' | 'assistant' | 'system'
      content: string | null
      reasoning_content: string | null
      used_snippets: any[]
      sources: any[]
      agent_session_id?: string | null
      agent_session_run_id?: string | null
      semantic_type: ChatMessageSemanticType
      message_key: string | null
      message_params: Record<string, ApiErrorParam>
      superseded_by_message_id: string | null
    }) =>
      async (trx: Kysely<Database>) => {
        await assertProactiveThreadWritable(trx, tenantId, threadId, payload.role === 'user')
        const now = new Date()
        const feedback = payload.role === 'user' && userId && options?.chatOwnerFeedback
          ? await new ChatOwnerFeedbackService(trx).prepareMessage({ tenantId, userId }, threadId, options.chatOwnerFeedback)
          : null
        if (feedback?.kind === 'existing' || feedback?.kind === 'withdrawn') {
          return {
            message: feedback.message,
            attachments: [] as ChatMessageAttachmentTable[],
            reused: true,
            feedbackWithdrawnAt: feedback.kind === 'withdrawn'
              ? feedback.message.ai_context_toggled_at ?? feedback.message.created_at : undefined,
          }
        }
        if (options?.operationalNoticeKey) {
          await trx.selectFrom('chat_threads').select('id')
            .where('tenant_id', '=', tenantId).where('id', '=', threadId)
            .forNoKeyUpdate().executeTakeFirstOrThrow()
          if (options.operationalNoticeDisclosure && !(await options.operationalNoticeDisclosure(trx))) {
            throw new OperationError('The retained report is no longer authorized.', 'OPERATIONAL_NOTICE_DISCLOSURE_FENCED', 409)
          }
          const existing = await trx.selectFrom('chat_messages').selectAll()
            .where('thread_id', '=', threadId).where('role', '=', 'system')
            .where(sql<boolean>`message_params->>'operational_notice_key' = ${options.operationalNoticeKey}`)
            .executeTakeFirst()
          if (existing) {
            if (!options.refreshOperationalNotice) {
              return { message: existing, attachments: [] as ChatMessageAttachmentTable[] }
            }
            const refreshed = await trx.updateTable('chat_messages')
              .set({ content: payload.content,
                message_params: { ...existing.message_params, ...payload.message_params } })
              .where('id', '=', existing.id)
              .where('thread_id', '=', threadId)
              .where('role', '=', 'system')
              .returningAll()
              .executeTakeFirstOrThrow()
            return { message: refreshed, attachments: [] as ChatMessageAttachmentTable[] }
          }
        }
        const completionAuthority = options?.presentationCompletionAuthority
        if (completionAuthority && (payload.role !== 'assistant' ||
            payload.agent_session_id !== completionAuthority.sessionId ||
            payload.agent_session_run_id !== completionAuthority.runId)) {
          throw new OperationError('Completion attribution differs from the trusted run.', 'PRESENTATION_COMPLETION_RUN_FENCED', 409)
        }
        // A claimed presentation wake owns its own completion receipt, even when a knowledge
        // continuation was coalesced into the same run. Do not consume that knowledge marker.
        const completionFence = completionAuthority ? await lockPresentationCompletionMessage(trx, {
          tenantId, threadId, authority: completionAuthority, now,
        }) : null
        const { lockChatKnowledgeMessage, commitChatKnowledgeMessage } = await import('./chat/ChatTurnLifecycleService')
        const knowledgeFence = !completionFence && completionAuthority ? await lockChatKnowledgeMessage(trx, {
          tenantId, threadId, authority: completionAuthority, now,
        }) : null
        if (options?.knowledgeContinuationDetails && !knowledgeFence && !completionFence) {
          throw new OperationError('Source Details require the active pending knowledge grant.', 'CHAT_RESPONSE_DETAILS_REQUIRE_TURN', 409)
        }
        // An authority claiming knowledge cannot silently fall through to an ordinary null-turn insert.
        const claimedKnowledge = !completionFence && completionAuthority ? await trx.selectFrom('agent_session_pending_event').select('id')
          .where('tenant_id', '=', tenantId).where('session_id', '=', completionAuthority.sessionId)
          .where('event_type', '=', 'chat.knowledge.pending')
          .where(sql<boolean>`event_payload ->> 'continuation_run_id' = ${completionAuthority.runId}`).executeTakeFirst() : null
        if (claimedKnowledge && !knowledgeFence) throw new OperationError('The source continuation is no longer authorized.', 'KNOWLEDGE_CONTINUATION_FENCED', 409)
        const existingCompletionId = knowledgeFence?.existingMessageId ?? completionFence?.existingMessageId
        if (existingCompletionId) {
          const message = await trx.selectFrom('chat_messages').selectAll()
            .where('id', '=', existingCompletionId).where('thread_id', '=', threadId)
            .where('role', '=', 'assistant').executeTakeFirstOrThrow()
          return { message, attachments: [] as ChatMessageAttachmentTable[] }
        }
        if (uploadDraftIds.length > 0 && (payload.role !== 'user' || !userId)) {
          throw new OperationError(
            'Upload drafts can only be consumed by their user message.',
            'CHAT_UPLOAD_DRAFT_OWNER_REQUIRED',
            400
          )
        }

        const draftRows =
          uploadDraftIds.length > 0
            ? await trx
                .selectFrom('chat_upload_draft')
                .selectAll()
                .where('tenant_id', '=', tenantId)
                .where('user_id', '=', userId!)
                .where('thread_id', '=', threadId)
                .where('id', 'in', uploadDraftIds)
                .where('consumed_at', 'is', null)
                .where('expires_at', '>', now)
                .where('status', 'in', ['ready', 'preparing'])
                .forUpdate()
                .execute()
            : []

        if (draftRows.length !== uploadDraftIds.length) {
          throw new OperationError(
            'One or more upload drafts are invalid, expired, failed, or already consumed.',
            'CHAT_UPLOAD_DRAFT_INVALID',
            409
          )
        }

        if (referencedAssetIds.length > 0 && (payload.role !== 'user' || !userId)) {
          throw new OperationError(
            'Only the person writing a message can attach one of their files to it.',
            'CHAT_ASSET_REFERENCE_OWNER_REQUIRED',
            400
          )
        }
        const referencedAssets =
          referencedAssetIds.length > 0
            ? await this.loadAttachableAssets(trx, tenantId, userId!, threadId, referencedAssetIds)
            : []

        // Recordings have their own per-file limit (the workspace's audio upload limit, checked
        // at upload); they do not count towards the per-message total of the chat file policy.
        const totalUploadBytes = draftRows
          .filter((draft) => !isAudioUploadMime(draft.mime_snapshot))
          .reduce((sum, draft) => sum + Number(draft.size_bytes), 0)
        if (uploadLimits && totalUploadBytes > uploadLimits.effective.maxAggregateBytes) {
          throw new OperationError(
            `A chat message can include up to ${uploadLimits.effective.maxAggregateBytes} bytes of files.`,
            'CHAT_UPLOAD_AGGREGATE_SIZE_EXCEEDED',
            400
          )
        }

        const retrySource = options?.chatAnswerRetrySource
        const originalAttachments = payload.role === 'user' && userId && retrySource
          ? await this.loadRetryAttachments(trx, {
              tenantId, userId, threadId, source: retrySource, question: payload.content,
            })
          : []

        const draftById = new Map(draftRows.map((draft) => [draft.id, draft]))
        const drafts = uploadDraftIds.map((draftId) => draftById.get(draftId)!)

        const feedbackFields = feedback?.kind === 'new' ? {
          message_key: CHAT_OWNER_FEEDBACK_MESSAGE_KEY,
          ...(feedback.content !== undefined ? { content: feedback.content } : {}),
          message_params: sql<ChatMessageTable['message_params']>`${JSON.stringify({
            ...payload.message_params,
            sender: { ...sender, user_id: userId },
            owner_feedback: feedback.metadata,
            ...(feedback.retraction ? { owner_feedback_retraction: feedback.retraction } : {}),
          })}::jsonb`,
        } : {}
        const message = await trx
          .insertInto('chat_messages')
          .values({
            ...payload,
            ...feedbackFields,
            ...(knowledgeFence ? { message_params: { ...payload.message_params,
              sara_writer: 'main', sara_writer_source: `agent_session_pending_event:${knowledgeFence.marker.id}`,
              sara_source_turn: `chat_turn:${knowledgeFence.scope.chat_turn_id}`,
              sara_source_origins: knowledgeFence.sourceOrigins,
              details: [options?.knowledgeContinuationDetails, knowledgeFence.details].filter(Boolean).join('\n'),
            } } : {}),
            ...(completionFence && options?.knowledgeContinuationDetails ? { message_params: {
              ...payload.message_params, details: options.knowledgeContinuationDetails,
            } } : {}),
            thread_id: threadId,
            id: crypto.randomUUID(),
            used_snippets: this.toJsonbArray(payload.used_snippets),
            sources: this.toJsonbArray(payload.sources),
            agent_session_id: payload.agent_session_id ?? null,
            agent_session_run_id: payload.agent_session_run_id ?? null,
            created_at: options?.trustedCreatedAt ?? now,
          })
          .returningAll()
          .executeTakeFirstOrThrow()

        if (knowledgeFence && completionAuthority) await commitChatKnowledgeMessage(trx, { tenantId,
          runId: completionAuthority.runId, messageId: message.id, fence: knowledgeFence, now })
        if (completionFence && completionAuthority) {
          await commitPresentationCompletionMessage(trx, { tenantId,
            sessionId: completionAuthority.sessionId, runId: completionAuthority.runId,
            messageId: message.id, fence: completionFence, now })
        }

        const attachmentRows: ChatMessageAttachmentTable[] = [
          ...originalAttachments.map(attachment => ({
            ...attachment, id: crypto.randomUUID(), message_id: message.id, created_at: now,
          })),
          ...drafts.map((draft, displayOrder) => ({
            id: crypto.randomUUID(),
            tenant_id: tenantId,
            message_id: message.id,
            type: 'asset',
            ref_id: draft.asset_id,
            asset_version_id: draft.asset_version_id,
            filename_snapshot: draft.original_filename,
            mime_snapshot: draft.mime_snapshot,
            size_bytes_snapshot: draft.size_bytes,
            display_order: displayOrder,
            uploaded_by: draft.user_id,
            metadata_json: {
              upload_draft_id: draft.id,
              checksum: draft.checksum,
            },
            created_at: now,
          })),
          // Same row shape as an upload, taken from the asset's CURRENT version: everything that
          // reads an attachment downstream reads this row, not the draft, so a referenced file
          // behaves exactly like an uploaded one. No draft is consumed and no lifecycle row moves.
          ...referencedAssets.map((asset, index) => ({
            id: crypto.randomUUID(),
            tenant_id: tenantId,
            message_id: message.id,
            type: 'asset',
            ref_id: asset.asset_id,
            asset_version_id: asset.version_id,
            filename_snapshot: asset.filename,
            mime_snapshot: asset.mime,
            size_bytes_snapshot: asset.size_bytes,
            display_order: drafts.length + index,
            uploaded_by: userId!,
            metadata_json: {
              origin: 'dam_asset_reference',
              asset_id: asset.asset_id,
              asset_version_id: asset.version_id,
            },
            created_at: now,
          })),
        ]

        if (attachmentRows.length > 0) {
          await trx.insertInto('chat_message_attachments').values(attachmentRows).execute()
        }
        if (uploadDraftIds.length > 0) {
          await trx
            .updateTable('chat_upload_draft')
            .set({
              status: 'consumed',
              consumed_message_id: message.id,
              consumed_at: now,
              updated_at: now,
            })
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', uploadDraftIds)
            .execute()
          await (trx as Kysely<any>)
            .updateTable('upload_resource_lifecycle')
            .set({ state: 'attached', updated_at: now })
            .where('tenant_id', '=', tenantId)
            .where('draft_id', 'in', uploadDraftIds)
            .where('state', 'not in', ['reclaimed', 'retained'])
            .execute()
        }

        await trx
          .updateTable('chat_threads')
          .set({
            updated_at: now,
            // Check ownership on the row being updated. Every contribution still updates recency.
            ...(payload.role === 'user' && userId && options?.chatAiSettings !== undefined
              ? { ai_settings: sql<ChatOverrides>`case when owner_user_id = ${userId}
                  then coalesce(ai_settings, '{}'::jsonb) || ${JSON.stringify(options.chatAiSettings)}::jsonb
                  else ai_settings end` }
              : {}),
          })
          .where('id', '=', threadId)
          .where('tenant_id', '=', tenantId)
          .execute()

        if (hotChatAcceptance.getStore() && payload.role === 'user') {
          await acceptHotChatMessage(trx, tenantId, threadId, userId, message.id)
        }
        return { message, attachments: attachmentRows }
      }
    const insertMessage = (payload: Parameters<typeof writeMessage>[0]) => {
      const write = writeMessage(payload)
      return timeStepAwait('chat.message_transaction_ms', () =>
        this.db.isTransaction ? write(this.db) : this.db.transaction().execute(async trx => {
          try {
            return await write(trx)
          } catch (error) {
            markNothingWritten(error)
            throw error
          }
        }).catch(error => {
          // A deadlock or serialization failure reported by COMMIT itself rolled back too.
          if (error?.code === '40P01' || error?.code === '40001') markNothingWritten(error)
          throw error
        })
      )
    }

    let message: ChatMessageTable
    let insertedAttachments: ChatMessageAttachmentTable[] = []
    let reused = false
    let feedbackWithdrawnAt: Date | undefined
    try {
      const inserted = await insertMessage(messageData)
      message = inserted.message
      insertedAttachments = inserted.attachments
      reused = inserted.reused === true
      feedbackWithdrawnAt = inserted.feedbackWithdrawnAt
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : ''
      if (!this.db.isTransaction && errorMessage.toLowerCase().includes('invalid input syntax for type json')) {
        // Fallback: preserve the chat text and reasoning, drop JSON metadata.
        const inserted = await insertMessage({
          role: messageData.role,
          content: messageData.content,
          reasoning_content: messageData.reasoning_content,
          used_snippets: [],
          sources: [],
          agent_session_id: messageData.agent_session_id,
          agent_session_run_id: messageData.agent_session_run_id,
          semantic_type: messageData.semantic_type,
          message_key: messageData.message_key,
          message_params: messageData.message_params,
          superseded_by_message_id: messageData.superseded_by_message_id,
        })
        message = inserted.message
        insertedAttachments = inserted.attachments
        reused = inserted.reused === true
        feedbackWithdrawnAt = inserted.feedbackWithdrawnAt
      } else {
        throw error
      }
    }

    // insertMessage awaits the transaction's COMMIT before returning. This signal only
    // releases HTTP admission; preparation below remains part of this awaited operation.
    let afterAdmission: void | Promise<void>
    try {
      if (message.role === 'user' && !reused) afterAdmission = options?.onCommittedUserMessage?.(message)
    } finally {
      const feedback = options?.chatOwnerFeedback
      if (!this.db.isTransaction && (!reused || feedbackWithdrawnAt) && message.role === 'user' && userId && feedback) {
        await new ChatOwnerFeedbackService(this.db).recordCommittedFeedback(
          { tenantId, userId }, threadId, feedback.messageId,
          {
            verdict: feedback.verdict,
            changedAt: feedbackWithdrawnAt ?? message.created_at,
            feedbackMessageId: message.id,
          },
        )
      }
      // A caller-owned transaction has yet to commit. Its imported messages do not
      // enter the ordinary retrieval arrival path.
      if (!this.db.isTransaction && !reused && (message.role === 'user' || message.role === 'assistant')) {
        try {
          const arrivalUserId = userId ?? (await this.db.selectFrom('chat_threads')
            .select('owner_user_id').where('tenant_id', '=', tenantId).where('id', '=', threadId)
            .executeTakeFirst())?.owner_user_id
          if (arrivalUserId) {
            // The request's one command connection admits the turn first.
            await afterAdmission
            const { ensurePreparedRetrievalArrival } =
              await import('./prepared-work/PreparedRetrievalPipelineService')
            await ensurePreparedRetrievalArrival({
              tenantId, userId: arrivalUserId, objectType: 'chat_message', objectId: message.id,
            })
          }
        } catch (error) {
          console.warn('[ChatService] Retrieval arrival failed after committed chat message', {
            tenantId, threadId, messageId: message.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }

    // Normalize message before returning
    return this.normalizeMessageWithAttachments(
      message,
      await this.projectMessageAttachments(insertedAttachments)
    )
  }

  async addMessageAttachment(
    messageId: string,
    tenantId: string,
    input: { type: 'run'; ref_id: string },
    userId: string
  ): Promise<{
    id: string
    type: 'run'
    ref_id: string
    created_at: Date
  }> {
    if (!userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)

    const write = async (trx: Kysely<Database>) => {
      const message = await this.messageMutationTarget(trx, tenantId, userId)
        .select('message.thread_id')
        .where('message.id', '=', messageId)
        .where('message.deleted_at', 'is', null)
        .forUpdate('message')
        .forNoKeyUpdate('thread')
        .executeTakeFirst()

      if (!message) throw new OperationError('Message not found', 'NOT_FOUND', 404)
      await assertProactiveThreadWritable(trx, tenantId, message.thread_id)

      const attachment = await trx
        .insertInto('chat_message_attachments')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          message_id: messageId,
          type: input.type,
          ref_id: input.ref_id,
          created_at: new Date(),
        })
        .onConflict((oc) => oc.columns(['message_id', 'type', 'ref_id']).doNothing())
        .returning(['id', 'type', 'ref_id', 'created_at'])
        .executeTakeFirst()

      const stored = attachment ?? await trx
        .selectFrom('chat_message_attachments')
        .select(['id', 'type', 'ref_id', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('message_id', '=', messageId)
        .where('type', '=', input.type)
        .where('ref_id', '=', input.ref_id)
        .executeTakeFirstOrThrow()
      return { ...stored, type: input.type }
    }

    return this.db.isTransaction ? write(this.db) : this.db.transaction().execute(write)
  }

  async retryMessageAssetAttachmentPreparation(input: {
    messageId: string
    attachmentId: string
    tenantId: string
    userId: string
  }): Promise<ProjectedChatMessageAttachment> {
    if (!input.userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)

    const write = async (trx: Kysely<Database>) => {
      const attachment = await this.messageMutationTarget(trx, input.tenantId, input.userId)
        .innerJoin('chat_message_attachments as attachment', 'attachment.message_id', 'message.id')
        .innerJoin('assets as asset', 'asset.id', 'attachment.ref_id')
        .innerJoin('asset_versions as version', (join) => join
          .onRef('version.id', '=', 'attachment.asset_version_id')
          .onRef('version.asset_id', '=', 'asset.id'))
        .selectAll('attachment')
        .select([
          'thread.id as thread_id',
          'version.id as version_id',
          'version.filename as version_filename',
          'version.mime as version_mime',
          'asset.no_ai_usage',
        ])
        .where('message.id', '=', input.messageId)
        .where('message.deleted_at', 'is', null)
        .where('attachment.tenant_id', '=', input.tenantId)
        .where('attachment.id', '=', input.attachmentId)
        .where('attachment.type', '=', 'asset')
        .where('asset.tenant_id', '=', input.tenantId)
        .where('asset.deleted_at', 'is', null)
        .where('version.deleted_at', 'is', null)
        .forUpdate('message')
        .forNoKeyUpdate('thread')
        .executeTakeFirst()

      if (!attachment) throw new OperationError('Message attachment not found', 'NOT_FOUND', 404)
      await assertProactiveThreadWritable(trx, input.tenantId, attachment.thread_id)
      if (attachment.no_ai_usage) {
        throw new OperationError(
          'Text preparation is disabled for this asset.',
          'PERMISSION_DENIED',
          403
        )
      }

      const format = { mime: attachment.version_mime, filename: attachment.version_filename }
      const support = resolveAssetTextExtractionSupport(format)
      if (!support.supported) {
        throw new OperationError(
          support.reason || 'This attachment format is not supported for text preparation.',
          'UNSUPPORTED_MEDIA_TYPE',
          415
        )
      }

      const requests = buildAssetTextExtractionJobRequests(format)
      const now = new Date()
      const origin = { budget_source_thread_id: attachment.thread_id, budget_source_message_id: input.messageId }
      for (const request of requests) {
        const active = await trx
          .selectFrom('asset_processing_jobs')
          .select(['id'])
          .where('tenant_id', '=', input.tenantId)
          .where('asset_version_id', '=', attachment.version_id)
          .where('job_type', '=', request.type)
          .where('status', 'in', ['pending', 'running'])
          .executeTakeFirst()
        if (active) continue

        const retryable = await trx
          .selectFrom('asset_processing_jobs')
          .select(['id'])
          .where('tenant_id', '=', input.tenantId)
          .where('asset_version_id', '=', attachment.version_id)
          .where('job_type', '=', request.type)
          .where('status', '=', 'failed')
          .whereRef('attempts', '<', 'max_attempts')
          .orderBy('updated_at', 'desc')
          .executeTakeFirst()

        if (retryable) {
          await trx
            .updateTable('asset_processing_jobs')
            .set({
              status: 'pending',
              payload: sql`CASE WHEN payload ?| ARRAY['budget_source_thread_id','budget_source_message_id','budget_source_run_id']
                THEN payload ELSE coalesce(payload, '{}'::jsonb) || ${JSON.stringify(origin)}::jsonb END`,
              not_before: now,
              locked_at: null,
              locked_by: null,
              finished_at: null,
              last_error: null,
              updated_at: now,
            })
            .where('id', '=', retryable.id)
            .where('tenant_id', '=', input.tenantId)
            .execute()
          continue
        }

        await trx
          .insertInto('asset_processing_jobs')
          .values({
            tenant_id: input.tenantId,
            asset_id: attachment.ref_id,
            asset_version_id: attachment.version_id,
            job_type: request.type,
            status: 'pending',
            priority: request.priority,
            payload: {
              ...request.payload,
              ...origin,
              requested_by: 'chat_attachment_retry',
              message_id: input.messageId,
              attachment_id: input.attachmentId,
            },
          })
          .onConflict((conflict) => conflict.doNothing())
          .execute()
      }

      await trx
        .updateTable('asset_versions')
        .set({ status: 'processing', updated_at: now })
        .where('id', '=', attachment.version_id)
        .execute()
      await trx
        .updateTable('assets')
        .set({ status: 'processing', updated_at: now })
        .where('id', '=', attachment.ref_id)
        .where('tenant_id', '=', input.tenantId)
        .execute()
      return attachment
    }

    const attachment = this.db.isTransaction ? await write(this.db) : await this.db.transaction().execute(write)
    const projected = await this.projectMessageAttachments([
      {
        id: attachment.id,
        tenant_id: attachment.tenant_id,
        message_id: attachment.message_id,
        type: attachment.type,
        ref_id: attachment.ref_id,
        asset_version_id: attachment.asset_version_id,
        filename_snapshot: attachment.filename_snapshot,
        mime_snapshot: attachment.mime_snapshot,
        size_bytes_snapshot: attachment.size_bytes_snapshot,
        display_order: attachment.display_order,
        uploaded_by: attachment.uploaded_by,
        metadata_json: attachment.metadata_json,
        created_at: attachment.created_at,
      },
    ])
    return projected[0]
  }

  async toggleMessageContext(
    messageId: string,
    tenantId: string,
    userId: string,
    aiContextEnabled: boolean
  ): Promise<ChatMessageWithAttachments> {
    const updated = await this.db.transaction().execute(async (trx) => {
      const message = await trx
        .selectFrom('chat_messages')
        .innerJoin('chat_threads', 'chat_threads.id', 'chat_messages.thread_id')
        .select(['chat_messages.id', 'chat_messages.thread_id'])
        .where('chat_messages.id', '=', messageId)
        .where('chat_messages.deleted_at', 'is', null)
        .where('chat_threads.tenant_id', '=', tenantId)
        .where('chat_threads.owner_user_id', '=', userId)
        .where(chatOwnerFeedbackVisibleTo('chat_messages', userId))
        .forNoKeyUpdate(['chat_messages', 'chat_threads'])
        .executeTakeFirst()

      if (!message) {
        throw new OperationError('Message not found', 'NOT_FOUND', 404)
      }

      await assertProactiveThreadWritable(trx, tenantId, message.thread_id)
      return writeChatMessageContext(trx, {
        tenantId, userId, threadId: message.thread_id, messageId: message.id, enabled: aiContextEnabled,
      })
    })

    const attachments = await this.db
      .selectFrom('chat_message_attachments')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('message_id', '=', messageId)
      .orderBy('created_at', 'asc')
      .execute()

    const runtimeTraceByMessage = await this.loadRuntimeTracesForMessages(
      [updated],
      tenantId,
      updated.thread_id
    )

    const webCapturesByMessage = await this.loadWebCapturesForMessages([updated], tenantId)

    return this.normalizeMessageWithAttachments(
      updated,
      await this.projectMessageAttachments(attachments),
      runtimeTraceByMessage.get(updated.id) ?? null,
      webCapturesByMessage.get(updated.id) ?? []
    )
  }

  /** Soft delete and restore share authorization, row locking and transactional audit. */
  async deleteMessage(messageId: string, tenantId: string, userId?: string | null,
    reason = 'Vom Benutzer gelöscht'): Promise<void> {
    return this.setMessageDeleted(messageId, tenantId, userId, reason, false)
  }

  async restoreMessage(messageId: string, tenantId: string, userId: string): Promise<void> {
    return this.setMessageDeleted(messageId, tenantId, userId, null, true)
  }

  private messageMutationTarget(db: Kysely<Database>, tenantId: string, userId: string) {
    return db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .where('thread.tenant_id', '=', tenantId)
      .where(proactiveThreadVisibility('thread', userId))
      .where(chatOwnerFeedbackVisibleTo('message', userId))
      .where(eb => eb.or([
        eb('thread.owner_user_id', '=', userId),
        eb.and([
          eb('thread.visibility', '=', 'tenant'),
          eb('message.role', '=', 'user'),
          eb.exists(eb.selectFrom('chat_turn as turn').select('turn.id')
            .whereRef('turn.tenant_id', '=', 'thread.tenant_id')
            .whereRef('turn.thread_id', '=', 'message.thread_id')
            .whereRef('turn.user_message_id', '=', 'message.id')
            .where('turn.requested_by_user_id', '=', userId)),
        ]),
      ]))
  }

  private async setMessageDeleted(messageId: string, tenantId: string, userId: string | null | undefined,
    reason: string | null, restore: boolean): Promise<void> {
    if (!userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)
    const deletionReason = reason?.trim()
    if (!restore && !deletionReason) throw new OperationError('A deletion reason is required', 'INVALID_REQUEST', 400)
    await this.db.transaction().execute(async trx => {
      const before = await this.messageMutationTarget(trx, tenantId, userId)
        .selectAll('message').where('message.id', '=', messageId)
        .forUpdate('message').forNoKeyUpdate('thread').executeTakeFirst()
      if (!before) throw new OperationError('Message not found', 'NOT_FOUND', 404)
      await assertProactiveThreadWritable(trx, tenantId, before.thread_id)
      if (restore ? !before.deleted_at : Boolean(before.deleted_at)) return
      const now = new Date()
      if (restore && (!before.purge_at || before.purge_at <= now))
        throw new OperationError('The restore window has expired', 'CHAT_MESSAGE_RESTORE_WINDOW_EXPIRED', 409)
      const lifecycle = restore
        ? { deleted_at: null, deleted_by: null, purge_at: null, deletion_reason: null }
        : { deleted_at: now, deleted_by: userId, purge_at: new Date(now.getTime() + 30 * 86_400_000), deletion_reason: deletionReason! }
      const after = await trx.updateTable('chat_messages').set(lifecycle)
        .where('id', '=', messageId).where('thread_id', '=', before.thread_id).returningAll().executeTakeFirstOrThrow()
      // Existing atomic-source guards also consult object_ref. Preserve an independent prior
      // deletion, and restore only the marker written by this exact message deletion.
      let ref = trx.updateTable('object_ref').set({ deleted_at: restore ? null : now, updated_at: now })
        .where('tenant_id', '=', tenantId).where('object_type', '=', 'chat_message').where('object_id', '=', messageId)
      ref = restore ? ref.where('deleted_at', '=', before.deleted_at!) : ref.where('deleted_at', 'is', null)
      await ref.execute()
      const previous = { deleted_at: before.deleted_at, deleted_by: before.deleted_by,
        purge_at: before.purge_at, deletion_reason: before.deletion_reason }
      await auditLogService.logMutation(trx, { tenantId, actorType: 'user', actorId: userId,
        traceId: crypto.randomUUID(), source: 'chat:message_lifecycle' }, {
        action: restore ? 'restore' : 'soft_delete', entityType: 'chat_message', entityId: messageId,
        parentEntityType: 'chat_thread', parentEntityId: before.thread_id,
        revisions: [{ tableName: 'chat_messages', recordPk: messageId, op: 'U', before: previous,
          after: { deleted_at: after.deleted_at, deleted_by: after.deleted_by,
            purge_at: after.purge_at, deletion_reason: after.deletion_reason } }],
      })
    })
  }

  /**
   * Heartbeat purge for messages whose 30 day restore window has ended.
   *
   * Runs one bounded page per tenant under that tenant's RLS context, in the shape of the
   * work_capture.purge lane: page size 25, page cap 100, one sweep per heartbeat tick. A message
   * keeps its attachments and its object_ref marker until this point; all three go in one
   * transaction, so a restore before purge_at still finds content and marker intact. Markers that
   * knowledge still cites stay (see deleteUncitedObjectRefs), and every failed tenant page reports
   * its code and text instead of only a counter.
   */
  async purgeDueMessages(
    input: { tenantIds?: readonly string[]; limit?: number } = {}
  ): Promise<PurgeDueMessagesResult> {
    const result: PurgeDueMessagesResult = { discovered: 0, purged: 0, failed: 0, errors: [] }
    const limit = Math.min(Math.max(input.limit ?? 25, 1), 100)
    // An explicit empty runtime allowlist must never become an unscoped platform sweep.
    const scopes = input.tenantIds === undefined ? [null] : [...new Set(input.tenantIds)]
    for (const scopeTenantId of scopes) {
      const remaining = limit - result.discovered
      if (remaining <= 0) break
      let tenantIds: string[]
      if (scopeTenantId) {
        tenantIds = [scopeTenantId]
      } else {
        const candidates = await runWithDatabaseTenantContext(
          { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
          () =>
            sql<{ tenant_id: string }>`
              SELECT DISTINCT thread.tenant_id
              FROM public.chat_messages message
              JOIN public.chat_threads thread ON thread.id = message.thread_id
              WHERE message.deleted_at IS NOT NULL AND message.purge_at <= clock_timestamp()
              ORDER BY thread.tenant_id
              LIMIT ${remaining}
            `.execute(this.db)
        )
        tenantIds = candidates.rows.map((row) => row.tenant_id)
      }
      for (const tenantId of tenantIds) {
        const pageSize = Math.min(25, limit - result.discovered)
        if (pageSize <= 0) break
        try {
          const page = await runWithDatabaseTenantContext(
            { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
            () =>
              this.db.transaction().execute(async (trx) => {
                const due = await sql<{ id: string }>`
                  SELECT message.id
                  FROM public.chat_messages message
                  JOIN public.chat_threads thread ON thread.id = message.thread_id
                  WHERE thread.tenant_id = ${tenantId}::uuid
                    AND message.deleted_at IS NOT NULL
                    AND message.purge_at <= clock_timestamp()
                  ORDER BY message.purge_at, message.id
                  FOR UPDATE OF message SKIP LOCKED
                  LIMIT ${pageSize}
                `.execute(trx)
                if (due.rows.length === 0) return { discovered: 0, purged: 0 }
                const ids = sql.join(due.rows.map((row) => sql`${row.id}::uuid`))
                await sql`
                  DELETE FROM public.chat_message_attachments
                  WHERE tenant_id = ${tenantId}::uuid AND message_id IN (${ids})
                `.execute(trx)
                await this.deleteUncitedObjectRefs(trx, tenantId, due.rows.map((row) => row.id))
                const deleted = await sql<{ id: string }>`
                  DELETE FROM public.chat_messages
                  WHERE id IN (${ids})
                    AND deleted_at IS NOT NULL AND purge_at <= clock_timestamp()
                  RETURNING id
                `.execute(trx)
                return { discovered: due.rows.length, purged: deleted.rows.length }
              })
          )
          result.discovered += page.discovered
          result.purged += page.purged
          result.failed += page.discovered - page.purged
        } catch (error) {
          result.failed += 1
          const failure = {
            tenant_id: tenantId,
            code: sqlStateCode(error),
            message: error instanceof Error ? error.message : String(error),
          }
          result.errors.push(failure)
          console.error('[ChatService] chat message purge failed for tenant', failure)
        }
      }
    }
    return result
  }

  /**
   * Deletes the object_ref markers of purged chat messages that nothing else still references.
   *
   * The atomic_unit_* tables cite object_ref rows with ON DELETE RESTRICT, and their visibility
   * predicate requires `object_ref.deleted_at IS NULL`, so a soft deleted marker hides its own
   * citations from `sara_app`: a `NOT EXISTS` guard would read nothing and the delete would still
   * fail with 23503 (Demo 11.12.2026). The constraint itself is the only complete
   * answer, so the batch is tried first and every blocked marker is then probed alone in its own
   * savepoint and kept. RLS stays as it is; a marker that carries knowledge simply stays behind.
   */
  private async deleteUncitedObjectRefs(
    trx: Kysely<Database>,
    tenantId: string,
    ids: readonly string[]
  ): Promise<void> {
    const markerIds = sql.join(ids.map((id) => sql`${id}::uuid`))
    const deleteBatch = () => sql`
      DELETE FROM public.object_ref
      WHERE tenant_id = ${tenantId}::uuid
        AND object_type = 'chat_message' AND object_id IN (${markerIds})
    `.execute(trx)
    await sql`SAVEPOINT chat_purge_object_refs`.execute(trx)
    try {
      await deleteBatch()
      await sql`RELEASE SAVEPOINT chat_purge_object_refs`.execute(trx)
      return
    } catch (error) {
      if (sqlStateCode(error) !== '23503') throw error
      await sql`ROLLBACK TO SAVEPOINT chat_purge_object_refs`.execute(trx)
    }
    for (const id of ids) {
      await sql`SAVEPOINT chat_purge_object_ref`.execute(trx)
      try {
        await sql`
          DELETE FROM public.object_ref
          WHERE tenant_id = ${tenantId}::uuid
            AND object_type = 'chat_message' AND object_id = ${id}::uuid
        `.execute(trx)
        await sql`RELEASE SAVEPOINT chat_purge_object_ref`.execute(trx)
      } catch (error) {
        if (sqlStateCode(error) !== '23503') throw error
        await sql`ROLLBACK TO SAVEPOINT chat_purge_object_ref`.execute(trx)
      }
    }
  }
}

/** One failed tenant page of the chat trash purge; the database code and text are never dropped. */
export interface PurgeDueMessagesResult {
  discovered: number
  purged: number
  failed: number
  errors: Array<{ tenant_id: string; code: string | null; message: string }>
}

function sqlStateCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code : null
}

// Export singleton instance
export const chatService = new ChatService()
