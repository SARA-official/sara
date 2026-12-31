import * as agentSessionRepository from '../../db/repositories/agentSession'
import { materializeChatSentTranscript } from '../../ai-employees/canonical/runtime/chatSentTranscriptStore'
import { executeWorkspaceReferenceList, workspaceReferenceSelectors } from './WorkspaceReadReferences'
import type { BrokerWorkspaceReadDeadline } from '../ToolBrokerPaging'
import { withTurnBlockReceiptDetails, type ChatCompactionTurnDeliveryGroup } from '../../services/atomic-units/AtomicUnitCompactionTurnBlocks'
import { parseCanonicalAgentContextDeliveryManifest, renderCanonicalAgentContextDeliveryPage, type CanonicalAgentContextDeliveryManifest } from '../harness/CanonicalAgentContextBuilder'
import { observeSearchProviderFailure } from '../../services/SearchProviderFailure'
import { metadataMap } from '../../ai-employees/canonical/tools/metadata'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { withLocalTimeFields } from '../../ai-employees/canonical/tools/executor/localTimeFields'
import { chatKnowledgeContextSnapshots, parseChatResultReference, storedChatTranscriptRead } from '../../ai-employees/canonical/runtime/chatToolModelView'
import { DocumentCompareService } from '../../services/document-compare/DocumentCompareService'
import type { DocumentVersionPin } from '../../services/document-compare/textComparison'
import { ChatReadGatewayService } from '../../services/retrieval/ChatReadGatewayService'

import type { ListAssetsInput } from '../../services/AssetService'
import type { CurrentStatePartReporter } from '../../services/read-adapters/CurrentStateReadAdapter'
import type { DocumentDataQuery } from '../../services/read-adapters/DocumentReadAdapter'
import type { DeliveredMail } from '../../services/read-adapters/EmailReadCursor'
import {
  createDefaultReadAdapterRegistry,
  readWorkspaceDomain,
  type ReadAdapterRegistry,
} from '../../services/read-adapters/ReadAdapterRegistry'
import { isWorkspaceReadDomain, WORKSPACE_READ_DOMAINS } from '../../services/read-adapters/domains'
import {
  toWorkspaceReadAdapterInput,
  workspaceReadDefaultCount,
  DOCUMENT_INVENTORY_PAGE_SIZE,
} from '../../services/read-adapters/workspaceReadRequest'
import {
  ReadAdapterRequestError,
  ReadCursorStaleError,
  type EmailQueryDimensionsComparisonV1,
  type ReadAdapterMeta,
  type ReadAdapterResult,
} from '../../services/read-adapters/ReadAdapter'
import {
  NoteService,
  type ListNotesPageFilters,
  type ListNotesPageResult,
  type NoteContentPageResult,
  type NoteStatus,
} from '../../services/NoteService'
import { tasksClosedToAiNote } from '../../db/repositories/objectRef'
import {
  TASK_WORKFLOW_STATUSES,
  TaskReadModelService,
  type TaskReadModelFilters,
  type TaskReadModelReader,
} from '../../services/TaskReadModelService'
import {
  SearchError,
  searchService,
  type SearchExecutionContext,
  type SearchProviderReadiness,
  type SearchResponse,
  type UnifiedSearchParams,
} from '../../services/SearchService'
import type { EffectiveTenantSearchPolicy } from '../../services/TenantEffectiveAISettingsResolver'
import {
  webPageReadService,
  type WebPageReadInput,
  type WebPageReadResult,
} from '../../services/WebPageReadService'
import { ToolBrokerError } from '../errors/ToolBrokerError'
import type { ToolBrokerStoredSourceAuthorization } from '../ToolBrokerRunService'
import {
  buildToolBrokerSourceSetAuthorization,
  type ToolBrokerSourceSetAuthorization,
} from '../ToolBrokerStoredSourceAuthorization'
import type {
  ToolBrokerIntent,
  ToolBrokerReadResult,
  ToolBrokerResultLevel,
  ToolBrokerSourceMode,
  ToolBrokerTaskScope,
  ToolBrokerWarning,
} from '../types'

/* ---------------------------------------------------------------------------
 * Internal capability execution
 *
 * SARA-owned reads use a deliberately narrower port than `ProviderAdapter`:
 * connector discovery, credential binding and controlled resource expansion
 * do not apply to first-party stores, while the Broker still owns durable run,
 * evidence, attribution and trace boundaries.
 * ------------------------------------------------------------------------- */

export const SARA_INTERNAL_PROVIDER = 'sara'
export const SARA_PUBLIC_WEB_CAPABILITY_ID = 'sara.web.research'
export const SARA_PUBLIC_WEB_CAPABILITY_VERSION = '1.0.0'
export const SARA_PUBLIC_WEB_ENTITY = 'web'
export const SARA_PUBLIC_WEB_RESOURCE = 'sara.public-web'
const SARA_PUBLIC_WEB_MIN_COUNT = 1
const SARA_PUBLIC_WEB_MAX_COUNT = 10

export const SARA_TASK_RETRIEVAL_CAPABILITY_ID = 'sara.task.retrieval'
export const SARA_TASK_RETRIEVAL_CAPABILITY_VERSION = '1.0.0'
export const SARA_TASK_RETRIEVAL_ENTITY = 'task'
export const SARA_TASK_RETRIEVAL_RESOURCE = 'sara.task-read-model'
const SARA_TASK_RETRIEVAL_MIN_COUNT = 1
const SARA_TASK_RETRIEVAL_MAX_COUNT = 100

export const SARA_ATOMIC_CONTEXT_CAPABILITY_ID = 'atomic-context.read'
export const SARA_ATOMIC_CONTEXT_CAPABILITY_VERSION = '1.0.0'
export const SARA_ATOMIC_CONTEXT_ENTITY = 'object'
export const SARA_ATOMIC_CONTEXT_RESOURCE = 'sara.atomic-context'

export const SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID = 'sara.document.retrieval'
export const SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION = '1.0.0'
export const SARA_DOCUMENT_RETRIEVAL_ENTITY = 'document'
export const SARA_DOCUMENT_RETRIEVAL_RESOURCE = 'sara.asset-service.list'
const SARA_DOCUMENT_RETRIEVAL_MIN_COUNT = 1
const SARA_DOCUMENT_RETRIEVAL_MAX_COUNT = 100

export const SARA_ASSET_TEXT_READ_CAPABILITY_ID = 'sara.asset.text.read'
export const SARA_ASSET_TEXT_READ_CAPABILITY_VERSION = '1.0.0'

export const SARA_NOTE_RETRIEVAL_CAPABILITY_ID = 'sara.note.retrieval'
export const SARA_NOTE_RETRIEVAL_CAPABILITY_VERSION = '1.0.0'
export const SARA_NOTE_RETRIEVAL_ENTITY = 'note'
export const SARA_NOTE_RETRIEVAL_RESOURCE = 'sara.note-service'
const SARA_NOTE_RETRIEVAL_MIN_COUNT = 1
const SARA_NOTE_RETRIEVAL_MAX_COUNT = 100
const SARA_NOTE_CONTENT_PAGE_CHARS = 12_000

export const WORKSPACE_READ_CAPABILITY_ID = 'workspace.read'
export const WORKSPACE_READ_CAPABILITY_VERSION = '2.0.0'
export const WORKSPACE_READ_ENTITY = 'workspace'
export const WORKSPACE_READ_RESOURCE = 'sara.workspace-read'
const WORKSPACE_READ_MIN_COUNT = 1
export const WORKSPACE_READ_DEFAULT_COUNT = 25
const WORKSPACE_READ_MAX_COUNT = 100

/** What an internal executor returns; the Broker owns every durable step around it. */
export interface ToolBrokerInternalExecution {
  status: 'success' | 'partial'
  records: unknown[]
  /** Actual public-search routing, resolved by the canonical SearchService. */
  locale?: SearchResponse['locale']
  search_passes?: SearchResponse['search_passes']
  source_refs: string[]
  limitations: string[]
  complete_for_request: boolean
  returned_count: number
  examined_count: number
  omitted_count: number
  has_more: boolean
  /**
   * Exact internal source authority captured before the read. The Broker persists it beside the
   * run, but `buildInternalReadResult` deliberately never projects it into model-visible output.
   */
  sourceAuthorization?: ToolBrokerStoredSourceAuthorization
  /** Capability-owned continuation; never fabricated from Read Adapter metadata. */
  continuation?: {
    supported: boolean
    token: string | null
  }
  negative_claims_allowed: boolean
  /** Query terms the gateway actually used, echoed back by it. */
  effective_query_terms: string[]
  /** Terms the caller supplied that the gateway did not use. */
  dropped_query_terms: string[]
  order_by: string
  candidate_pool_limit: number
  page_info?: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
  status_totals?: Record<string, number>
  task_scope?: ToolBrokerTaskScope
  provider_page?: number | null
  provider_page_size?: number
  semantic_sort?: { field: string; direction: 'asc' | 'desc' }
  provider_sort_expression?: string
  source_mode?: ToolBrokerSourceMode
  read_adapter_meta?: ReadAdapterMeta
  freshness_status?: 'fresh' | 'stale' | 'unknown'
  source_updated_at?: string | null
}

export interface ToolBrokerInternalExecutionInput {
  compactReader?: import('../../ai-employees/canonical/runtime/compactedTurns').CompactReader
  chatThreadId?: string | null
  surface?: 'chat' | 'task' | 'chore' | 'api' | 'worker'
  tenantId: string
  requestedBy: string | null
  agentSessionRunId?: string | null
  intent: ToolBrokerIntent
  traceId: string
  /** Server-owned durable run identity for request-owned workspace reads. */
  brokerRunId?: string
  workspaceReadDeadline?: BrokerWorkspaceReadDeadline
  brokerAdapter?: { id: string; version: string }
  /** Server-only canonical output measurement, retaining the same projection as execution. */
  resultFits?: (execution: ToolBrokerInternalExecution) => boolean
  /** Server-only: mails that earlier pages of this read delivered. */
  deliveredMail?: DeliveredMail
  reportCurrentStatePart?: CurrentStatePartReporter
  signal: AbortSignal
}

export interface ToolBrokerInternalNoteGateway {
  listPage(input: ListNotesPageFilters): Promise<ListNotesPageResult>
  getContentPage(input: {
    tenantId: string
    noteId: string
    page?: number
    pageSize?: number
  }): Promise<NoteContentPageResult>
}

export interface ToolBrokerInternalSourceAuthorizationInput {
  tenantId: string
  requestedBy: string | null
  intent: ToolBrokerIntent
  sourceAuthorization: ToolBrokerSourceSetAuthorization
}

/**
 * The internal counterpart of `ProviderAdapter`. An internal capability is
 * pinned by its capability-graph card, never by an adapter manifest:
 * `snapshot.adapter_manifests` is built exclusively from provider adapters
 * (`CapabilityGraphService.ts:477-484`) and contains no entry for any `sara.*`
 * capability, so `resolvePinnedAdapterManifest` can never succeed here.
 */
export interface ToolBrokerInternalCapabilityExecutor {
  readonly capability_id: string
  readonly capability_version: string
  readonly entity: string
  readonly resource: string
  /** Closed selector. It must never match an intent a provider adapter can serve. */
  canHandle(intent: ToolBrokerIntent): boolean
  /** Fails typed rather than repairing an unusable intent (I6). */
  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent
  /** Reads this capability's availability off the pinned graph snapshot. */
  readAvailability(
    snapshot: unknown,
    intent: ToolBrokerIntent
  ): { available: boolean; unavailable_reason: string | null }
  /** Live source-policy check for the exact immutable source set captured by the original run. */
  authorizeSourceAuthorization?(input: ToolBrokerInternalSourceAuthorizationInput): Promise<boolean>
  execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution>
}

export interface ToolBrokerInternalPublicWebGateway {
  resolveTenantPolicy(tenantId: string): Promise<EffectiveTenantSearchPolicy>
  getProviderReadiness(context: SearchExecutionContext): Promise<SearchProviderReadiness>
  search(input: UnifiedSearchParams, context: SearchExecutionContext): Promise<SearchResponse>
  readPage(
    input: WebPageReadInput,
    context: { tenantId: string; userId?: string | null }
  ): Promise<WebPageReadResult>
}

type RecoveredChatReadResult = {
  tool_result: unknown
  request: Record<string, unknown>
  tool_call_id: string
} & ({ historical_snapshot?: true; stored_at?: never } | {
  historical_snapshot: true
  stored_at: string
  source_changed_since?: true
  current_reread: { tool: string; arguments: Record<string, unknown> }
})

export interface ToolBrokerInternalAtomicContextGateway {
  recoverDeliveryManifest?(input: {
    tenant_id: string; user_id: string; agent_session_run_id: string; block_id: string
  }): Promise<(CanonicalAgentContextDeliveryManifest & { turn_blocks?: readonly ChatCompactionTurnDeliveryGroup[] }) | null>
  recoverClaimCollection?(input: {
    tenant_id: string
    user_id: string
    agent_session_run_id: string
    recovery_ref: string
  }): Promise<{
    subject_ref: string
    claims: readonly import('../../services/atomic-units/AtomicUnitSemanticResolutionContracts').AtomicSemanticClaim[]
    source_continuation_ref: string | null
    source_status: 'complete' | 'partial' | 'unavailable'
  } | null>
  recoverReadResult?(input: {
    tenant_id: string
    user_id: string
    agent_session_run_id: string
    step_id: string
    original_hash?: string
    signal: AbortSignal
  }): Promise<RecoveredChatReadResult | { unavailable: 'source_changed' | 'permission_unconfirmed'; reason?: string } | null>
  recoverContextResult?(input: {
    tenant_id: string; user_id: string; agent_session_run_id: string;
    block_id: string; original_hash: string; signal: AbortSignal
  }): Promise<{ tool_result: unknown; request: Record<string, unknown>; historical_snapshot: true; stored_at?: never } |
    { unavailable: 'source_changed' | 'permission_unconfirmed'; reason?: string } | null>
  execute(
    input: {
      tenant_id: string
      user_id: string
      object_ref_id: string
      profile?: ToolBrokerIntent['profile']
      cohort?: 'control' | 'canary'
      limit?: number
      after?: string
      events_after?: string
      label_keys?: string[]
    },
    options?: { includeSemanticResolution?: boolean }
  ): Promise<{
    profile: string
    rollout_cell_id: string
    context: Record<string, unknown> | undefined
    semantic_resolution?: Record<string, unknown>
  }>
}

function atomicContextDisabledDetails(error: unknown): { state: string; stage: string } | null {
  if (!error || typeof error !== 'object') return null
  const typed = error as Record<string, unknown>
  if (
    typed.name !== 'AtomicContextReadDisabledError' ||
    typed.code !== 'ATOMIC_CONTEXT_DISABLED' ||
    typeof typed.state !== 'string' ||
    typeof typed.stage !== 'string'
  ) {
    return null
  }
  return { state: typed.state, stage: typed.stage }
}

export interface ToolBrokerInternalDocumentGateway {
  list(
    input: ListAssetsInput,
    actor: Pick<ToolBrokerInternalExecutionInput, 'requestedBy' | 'chatThreadId'>
  ): Promise<{ items: unknown[]; next_cursor: string | null; read_adapter_meta?: ReadAdapterMeta }>
}

export interface ToolBrokerInternalDocumentPreview {
  ref: string
  provider: typeof SARA_INTERNAL_PROVIDER
  entity: typeof SARA_DOCUMENT_RETRIEVAL_ENTITY
  external_id: string
  title: string | null
  original_filename: string
  mime: string
  size_bytes: number | null
  status: string
  created_at: string
  updated_at: string
  asset_id: string
  asset_version_id: string | null
  extracted_text_available: boolean | null
  text_readiness: 'available' | 'unavailable' | 'unknown'
  extracted_text_coverage_status: string
  is_audio_derived: boolean
  extracted_page_counts?: number[]
  parent_mails?: Array<Record<string, unknown>>
  artifact?: Record<string, unknown>
  artifact_bindings?: Array<Record<string, unknown>>
  related_files?: ToolBrokerInternalDocumentPreview[]
  relation_basis?: 'same_recording_asset'
  ai_usage_access?: AssetAiUsageBlockNotice
}

interface AssetAiUsageBlockNotice {
  status: 'blocked_no_ai_usage'
  blocked_since: string | null
  message: string
}

function assetAiUsageBlockNotice(blockedSince: string | null, timeZone = 'UTC'): AssetAiUsageBlockNotice {
  let clock: string | null = null
  if (blockedSince) {
    try {
      clock = new Intl.DateTimeFormat('de-AT', {
        timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(new Date(blockedSince))
    } catch {
      clock = new Date(blockedSince).toISOString().slice(11, 16) + ' UTC'
    }
  }
  return {
    status: 'blocked_no_ai_usage', blocked_since: blockedSince,
    message: clock ? `Diese Datei ist für KI gesperrt (seit ${clock}).`
      : 'Diese Datei ist für KI gesperrt (Zeitpunkt der Sperre unbekannt).',
  }
}

/** Read only after asset access has been authorized; mutable updated_at is not block evidence. */
export async function readAssetAiUsageBlockNotice(
  db: Kysely<Database>, tenantId: string, assetId: string, userId: string | null
): Promise<AssetAiUsageBlockNotice> {
  const transition = await db.selectFrom('asset_audit_log')
    .select(['metadata', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('asset_id', '=', assetId)
    .where(sql<boolean>`metadata ->> 'no_ai_usage_changed' = 'true'`)
    .orderBy('created_at', 'desc').orderBy('id', 'desc')
    .executeTakeFirst()
  const metadata = transition?.metadata
  // The producer explicitly stamps the audit event at the actual transition, not DEFAULT now().
  const since = metadata?.no_ai_usage === true ? documentDate(transition?.created_at) : null
  if (!since) return assetAiUsageBlockNotice(null)
  const profile = userId
    ? await db.selectFrom('user_profiles').select('timezone')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()
    : undefined
  return assetAiUsageBlockNotice(since, profile?.timezone || 'UTC')
}

function requestedCapabilityId(intent: ToolBrokerIntent | Record<string, unknown>): string | null {
  const value = (intent as { capability_id?: unknown }).capability_id
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

type TaskRetrievalFilterInput = Omit<
  TaskReadModelFilters,
  'tenantId' | 'pageSize' | 'search' | 'sort' | 'direction' | 'createdAtRange'
>

const TASK_RETRIEVAL_FILTER_FIELDS = new Set([
  'page',
  'status',
  'status_not',
  'priority',
  'board_id',
  'project_id',
  'initiative_id',
  'assignee_user_profile_id',
  'assigned_agent_id',
])
const TASK_RETRIEVAL_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const
const TASK_RETRIEVAL_SORT_FIELDS = [
  'created_at',
  'updated_at',
  'title',
  'due_date',
  'priority',
  'status',
] as const
const TASK_RETRIEVAL_UUID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const TASK_RETRIEVAL_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

function requiredTaskRetrievalDateRange(intent: ToolBrokerIntent):
  | {
      filter: NonNullable<TaskReadModelFilters['createdAtRange']>
      scope: NonNullable<ToolBrokerTaskScope['date_range']>
    }
  | undefined {
  const value = intent.date_range as unknown
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return taskRetrievalInvalid(
      intent,
      'Task retrieval date_range must be an object.',
      'date_range'
    )
  }

  const range = value as Record<string, unknown>
  for (const key of Object.keys(range)) {
    if (key !== 'from' && key !== 'to') {
      return taskRetrievalInvalid(
        intent,
        `Task retrieval date_range does not support '${key}'.`,
        `date_range.${key}`
      )
    }
  }

  const parseBound = (key: 'from' | 'to'): Date | null => {
    const bound = range[key]
    if (bound === undefined) return null
    if (typeof bound !== 'string' || !TASK_RETRIEVAL_UTC_TIMESTAMP.test(bound) || !bound.trim()) {
      return taskRetrievalInvalid(
        intent,
        `Task retrieval date_range.${key} must be a full UTC ISO timestamp ending in Z.`,
        `date_range.${key}`
      )
    }
    const parsed = new Date(bound)
    if (!Number.isFinite(parsed.getTime())) {
      return taskRetrievalInvalid(
        intent,
        `Task retrieval date_range.${key} must be a full UTC ISO timestamp ending in Z.`,
        `date_range.${key}`
      )
    }
    return parsed
  }

  const from = parseBound('from')
  const to = parseBound('to')
  if (!from && !to) {
    return taskRetrievalInvalid(
      intent,
      'Task retrieval date_range requires at least one explicit UTC bound.',
      'date_range'
    )
  }
  if (from && to && from.getTime() > to.getTime()) {
    return taskRetrievalInvalid(
      intent,
      'Task retrieval date_range.from must be no later than date_range.to.',
      'date_range'
    )
  }

  return {
    filter: { from, to },
    scope: {
      field: 'created_at',
      from: from?.toISOString() ?? null,
      to: to?.toISOString() ?? null,
      timezone: 'UTC',
      bounds: 'inclusive',
    },
  }
}

function taskRetrievalInvalid(intent: ToolBrokerIntent, message: string, field: string): never {
  throw new ToolBrokerError({
    code: 'INVALID_ARGUMENT',
    message,
    retryable: false,
    provider: SARA_INTERNAL_PROVIDER,
    entity: intent.entity,
    field,
  })
}

function requiredTaskRetrievalFilters(
  intent: ToolBrokerIntent
): TaskRetrievalFilterInput & { page: number } {
  if (
    intent.filters !== undefined &&
    (intent.filters === null || typeof intent.filters !== 'object' || Array.isArray(intent.filters))
  ) {
    return taskRetrievalInvalid(
      intent,
      'Task retrieval filters must be a structured object when supplied.',
      'filters'
    )
  }
  const filters = intent.filters ?? {}
  for (const key of Object.keys(filters)) {
    if (!TASK_RETRIEVAL_FILTER_FIELDS.has(key)) {
      return taskRetrievalInvalid(
        intent,
        `Task retrieval does not support structured filter '${key}'.`,
        `filters.${key}`
      )
    }
  }

  const page = filters.page === undefined ? 1 : filters.page
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) {
    return taskRetrievalInvalid(
      intent,
      "Task retrieval requires 'filters.page' as a positive integer.",
      'filters.page'
    )
  }

  const readEnum = <T extends string>(key: string, values: readonly T[]): T | undefined => {
    const value = filters[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string' || !values.includes(value as T)) {
      return taskRetrievalInvalid(
        intent,
        `Task retrieval filter '${key}' must be one of: ${values.join(', ')}.`,
        `filters.${key}`
      )
    }
    return value as T
  }
  const readUuid = (key: string): string | undefined => {
    const value = filters[key]
    if (value === undefined) return undefined
    // Mechanical validation of a structured model field; this never selects a capability or
    // semantic route from the user's message.
    if (typeof value !== 'string' || !TASK_RETRIEVAL_UUID.test(value)) {
      return taskRetrievalInvalid(
        intent,
        `Task retrieval filter '${key}' must be a UUID.`,
        `filters.${key}`
      )
    }
    return value
  }

  return {
    page,
    status: readEnum('status', TASK_WORKFLOW_STATUSES),
    statusNot: readEnum('status_not', TASK_WORKFLOW_STATUSES),
    priority: readEnum('priority', TASK_RETRIEVAL_PRIORITIES),
    boardId: readUuid('board_id'),
    projectId: readUuid('project_id'),
    initiativeId: readUuid('initiative_id'),
    assigneeUserProfileId: readUuid('assignee_user_profile_id'),
    assignedAgentId: readUuid('assigned_agent_id'),
  }
}

function requiredTaskRetrievalSort(intent: ToolBrokerIntent): {
  sort: TaskReadModelFilters['sort']
  direction: TaskReadModelFilters['direction']
} {
  const sort = intent.sort
  if (!sort || typeof sort !== 'object' || Array.isArray(sort)) {
    return taskRetrievalInvalid(
      intent,
      'Task retrieval requires a structured sort field and direction.',
      'sort'
    )
  }
  if (!(TASK_RETRIEVAL_SORT_FIELDS as readonly string[]).includes(sort.semantic_field)) {
    return taskRetrievalInvalid(
      intent,
      `Task retrieval sort must be one of: ${TASK_RETRIEVAL_SORT_FIELDS.join(', ')}.`,
      'sort.semantic_field'
    )
  }
  if (sort.direction !== 'asc' && sort.direction !== 'desc') {
    return taskRetrievalInvalid(
      intent,
      "Task retrieval sort direction must be 'asc' or 'desc'.",
      'sort.direction'
    )
  }
  return {
    sort: sort.semantic_field as TaskReadModelFilters['sort'],
    direction: sort.direction,
  }
}

export class SaraTaskRetrievalInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = SARA_TASK_RETRIEVAL_CAPABILITY_ID
  readonly capability_version = SARA_TASK_RETRIEVAL_CAPABILITY_VERSION
  readonly entity = SARA_TASK_RETRIEVAL_ENTITY
  readonly resource = SARA_TASK_RETRIEVAL_RESOURCE

  constructor(private readonly tasks: TaskReadModelReader) {}

  canHandle(intent: ToolBrokerIntent): boolean {
    if (intent.operation !== 'read') return false
    const requested = requestedCapabilityId(intent)
    if (requested) return requested === SARA_TASK_RETRIEVAL_CAPABILITY_ID
    if (intent.entity !== SARA_TASK_RETRIEVAL_ENTITY) return false
    if (intent.provider === SARA_INTERNAL_PROVIDER) return true
    return intent.providers?.length === 1 && intent.providers[0] === SARA_INTERNAL_PROVIDER
  }

  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    if (intent.operation !== 'read') {
      return taskRetrievalInvalid(intent, 'The reviewed task capability is read-only.', 'operation')
    }
    if (intent.entity !== SARA_TASK_RETRIEVAL_ENTITY) {
      return taskRetrievalInvalid(
        intent,
        `The reviewed task capability requires entity '${SARA_TASK_RETRIEVAL_ENTITY}'.`,
        'entity'
      )
    }
    if (intent.mode !== 'search') {
      return taskRetrievalInvalid(
        intent,
        "The reviewed task capability supports mode 'search'.",
        'mode'
      )
    }
    if (intent.result_level !== 'preview') {
      return taskRetrievalInvalid(
        intent,
        "The reviewed task capability supports result_level 'preview'.",
        'result_level'
      )
    }
    if (
      typeof intent.count !== 'number' ||
      !Number.isInteger(intent.count) ||
      intent.count < SARA_TASK_RETRIEVAL_MIN_COUNT ||
      intent.count > SARA_TASK_RETRIEVAL_MAX_COUNT
    ) {
      return taskRetrievalInvalid(
        intent,
        `Task retrieval count must be between ${SARA_TASK_RETRIEVAL_MIN_COUNT} and ${SARA_TASK_RETRIEVAL_MAX_COUNT}.`,
        'count'
      )
    }
    if (intent.query !== undefined) {
      if (
        typeof intent.query !== 'string' ||
        !intent.query.trim() ||
        intent.query.trim().length > 200
      ) {
        return taskRetrievalInvalid(
          intent,
          'Task retrieval query must contain between 1 and 200 characters when supplied.',
          'query'
        )
      }
    }

    const filters = requiredTaskRetrievalFilters(intent)
    const dateRange = requiredTaskRetrievalDateRange(intent)
    const sort = requiredTaskRetrievalSort(intent)
    return {
      ...intent,
      provider: SARA_INTERNAL_PROVIDER,
      query: intent.query?.trim(),
      ...(dateRange
        ? {
            date_range: {
              ...(dateRange.scope.from ? { from: dateRange.scope.from } : {}),
              ...(dateRange.scope.to ? { to: dateRange.scope.to } : {}),
            },
          }
        : {}),
      filters: {
        page: filters.page,
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.statusNot ? { status_not: filters.statusNot } : {}),
        ...(filters.priority ? { priority: filters.priority } : {}),
        ...(filters.boardId ? { board_id: filters.boardId } : {}),
        ...(filters.projectId ? { project_id: filters.projectId } : {}),
        ...(filters.initiativeId ? { initiative_id: filters.initiativeId } : {}),
        ...(filters.assigneeUserProfileId
          ? { assignee_user_profile_id: filters.assigneeUserProfileId }
          : {}),
        ...(filters.assignedAgentId ? { assigned_agent_id: filters.assignedAgentId } : {}),
      },
      sort: { semantic_field: sort.sort, direction: sort.direction },
      coverage_goal: intent.coverage_goal === 'exhaustive' ? 'exhaustive' : 'bounded',
    }
  }

  readAvailability(snapshot: unknown): { available: boolean; unavailable_reason: string | null } {
    const card = (snapshot as { task_retrieval?: unknown } | null | undefined)?.task_retrieval
    if (!card || typeof card !== 'object') {
      return {
        available: false,
        unavailable_reason:
          'The captured capability graph does not describe the reviewed task retrieval capability.',
      }
    }
    const typed = card as { available?: unknown; unavailable_reason?: unknown }
    return {
      available: typed.available === true,
      unavailable_reason:
        typeof typed.unavailable_reason === 'string' ? typed.unavailable_reason : null,
    }
  }

  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    const filters = requiredTaskRetrievalFilters(input.intent)
    const dateRange = requiredTaskRetrievalDateRange(input.intent)
    const sort = requiredTaskRetrievalSort(input.intent)
    input.signal.throwIfAborted()
    const result = await this.tasks.list({
      tenantId: input.tenantId,
      page: filters.page,
      pageSize: input.intent.count!,
      search: input.intent.query,
      status: filters.status,
      statusNot: filters.statusNot,
      priority: filters.priority,
      boardId: filters.boardId,
      projectId: filters.projectId,
      initiativeId: filters.initiativeId,
      assigneeUserProfileId: filters.assigneeUserProfileId,
      assignedAgentId: filters.assignedAgentId,
      createdAtRange: dateRange?.filter,
      sort: sort.sort,
      direction: sort.direction,
      openToAi: true,
    })
    input.signal.throwIfAborted()

    const records = result.items.map((item) => ({
      ref: `task:${item.id}`,
      provider: SARA_INTERNAL_PROVIDER,
      entity: SARA_TASK_RETRIEVAL_ENTITY,
      ...item,
    }))
    const omittedCount = Math.max(0, result.page_info.total - records.length)
    const hasMore =
      result.page_info.has_next_page || result.page_info.has_previous_page || omittedCount > 0
    const complete = !hasMore
    const negativeClaimsAllowed = complete && !result.task_scope.query_applied
    return {
      status: complete ? 'success' : 'partial',
      records,
      source_refs: records.map((record) => record.ref),
      limitations: [...tasksClosedToAiNote(result.closed_to_ai_count ?? 0), ...(complete
        ? []
        : [
            'The requested task page is complete, but additional matching tasks exist; use page_info before making corpus-wide prioritization claims.',
          ])],
      complete_for_request: complete,
      returned_count: records.length,
      examined_count: result.page_info.total,
      omitted_count: omittedCount,
      has_more: hasMore,
      negative_claims_allowed: negativeClaimsAllowed,
      effective_query_terms: input.intent.query ? [input.intent.query] : [],
      dropped_query_terms: [],
      order_by: sort.sort,
      candidate_pool_limit: result.page_info.page_size,
      page_info: result.page_info,
      status_totals: result.status_totals,
      task_scope: {
        ...result.task_scope,
        ...(dateRange ? { date_range: dateRange.scope } : {}),
      },
      provider_page: result.page_info.page,
      provider_page_size: result.page_info.page_size,
      semantic_sort: { field: sort.sort, direction: sort.direction },
      provider_sort_expression: `task_read_model:${sort.sort}:${sort.direction}`,
      source_mode: 'live',
    }
  }
}

function atomicContextInvalid(intent: ToolBrokerIntent, message: string, field: string): never {
  throw new ToolBrokerError({
    code: 'INVALID_ARGUMENT',
    message,
    retryable: false,
    provider: SARA_INTERNAL_PROVIDER,
    entity: intent.entity,
    field,
  })
}

export class SaraAtomicContextReadInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = SARA_ATOMIC_CONTEXT_CAPABILITY_ID
  readonly capability_version = SARA_ATOMIC_CONTEXT_CAPABILITY_VERSION
  readonly entity = SARA_ATOMIC_CONTEXT_ENTITY
  readonly resource = SARA_ATOMIC_CONTEXT_RESOURCE

  constructor(private readonly gateway: () => Promise<ToolBrokerInternalAtomicContextGateway>) {}

  canHandle(intent: ToolBrokerIntent): boolean {
    if (intent.operation !== 'read') return false
    const requested = requestedCapabilityId(intent)
    if (requested) return requested === SARA_ATOMIC_CONTEXT_CAPABILITY_ID
    if (intent.entity !== SARA_ATOMIC_CONTEXT_ENTITY) return false
    if (intent.provider === SARA_INTERNAL_PROVIDER) return true
    return intent.providers?.length === 1 && intent.providers[0] === SARA_INTERNAL_PROVIDER
  }

  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    if (intent.operation !== 'read') {
      return atomicContextInvalid(intent, 'Atomic Context is read-only.', 'operation')
    }
    if (intent.entity !== SARA_ATOMIC_CONTEXT_ENTITY) {
      return atomicContextInvalid(
        intent,
        `Atomic Context requires entity '${SARA_ATOMIC_CONTEXT_ENTITY}'.`,
        'entity'
      )
    }
    if (intent.mode !== 'read') {
      return atomicContextInvalid(intent, "Atomic Context supports mode 'read'.", 'mode')
    }
    if (intent.result_level !== 'preview') {
      return atomicContextInvalid(
        intent,
        "Atomic Context supports result_level 'preview'.",
        'result_level'
      )
    }
    if (intent.coverage_goal === 'exhaustive') {
      return atomicContextInvalid(
        intent,
        "Atomic Context is a bounded read and does not support coverage_goal 'exhaustive'.",
        'coverage_goal'
      )
    }
    const deliveryReceipt = typeof intent.record_ref === 'string' &&
      /^context_delivery_receipt:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+(?::[0-9]+)?$/.test(intent.record_ref)
    const recovery = deliveryReceipt ||
      typeof intent.record_ref === 'string' &&
      /^atomic_claims:(k|c):[1-9][0-9]{0,5}:[a-f0-9]{64}(?:\.sr1\.[A-Za-z0-9_-]+)?(?:\.mr1\.[0-9a-f-]{36})?(?:\.arc1\.[0-9]+\.[0-9]+)?$/.test(
        intent.record_ref
      )
    if (intent.record_ref && !recovery) {
      return atomicContextInvalid(intent, 'Atomic Context record_ref is invalid.', 'record_ref')
    }
    if (
      recovery &&
      (intent.object_ref_id || intent.after || intent.events_after || intent.profile)
    ) {
      return atomicContextInvalid(
        intent,
        'Atomic claim recovery accepts only its exact record_ref.',
        'record_ref'
      )
    }
    if (
      !recovery &&
      (typeof intent.object_ref_id !== 'string' || !TASK_RETRIEVAL_UUID.test(intent.object_ref_id))
    ) {
      return atomicContextInvalid(
        intent,
        'Atomic Context requires a selected object_ref_id UUID.',
        'object_ref_id'
      )
    }
    const profile = intent.profile ?? 'current'
    const profiles = [
      'current',
      'recent_changes',
      'decisions',
      'open_loops',
      'relationships',
      'timeline',
      'evidence',
      'contradictions',
    ] as const
    if (!profiles.includes(profile)) {
      return atomicContextInvalid(intent, 'Atomic Context profile is not supported.', 'profile')
    }
    const count = intent.count ?? 50
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      return atomicContextInvalid(
        intent,
        'Atomic Context count must be between 1 and 100.',
        'count'
      )
    }
    for (const field of ['after', 'events_after'] as const) {
      const token = intent[field]
      if (
        token !== undefined &&
        !/^(?:[a-f0-9]{64}|acu2\.[a-f0-9]{64}\.[0-9]+\.[0-9]+(?:\.[a-f0-9]{64})?)$/i.test(token)
      ) {
        return atomicContextInvalid(
          intent,
          'Atomic Context requires an unchanged opaque continuation token.',
          field
        )
      }
    }
    return {
      ...intent,
      provider: SARA_INTERNAL_PROVIDER,
      object_ref_id: intent.object_ref_id,
      profile,
      count,
      coverage_goal: 'bounded',
    }
  }

  readAvailability(snapshot: unknown): { available: boolean; unavailable_reason: string | null } {
    const card = (snapshot as { atomic_context_read?: unknown } | null | undefined)
      ?.atomic_context_read
    if (!card || typeof card !== 'object') {
      return {
        available: false,
        unavailable_reason:
          'The captured capability graph does not describe the Atomic Context capability.',
      }
    }
    const typed = card as { available?: unknown; unavailable_reason?: unknown }
    return {
      available: typed.available === true,
      unavailable_reason:
        typeof typed.unavailable_reason === 'string' ? typed.unavailable_reason : null,
    }
  }

  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    if (!input.requestedBy) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'Atomic Context requires authenticated user scope.',
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: input.intent.entity,
      })
    }
    input.signal.throwIfAborted()
    const gateway = await this.gateway()
    if (input.intent.record_ref?.startsWith('context_delivery_receipt:')) {
      return this.recoverDeliveryReceipt(input, gateway)
    }
    if (input.intent.record_ref?.startsWith('atomic_claims:')) {
      return this.recoverClaim(input, gateway)
    }
    let result: Awaited<ReturnType<ToolBrokerInternalAtomicContextGateway['execute']>>
    try {
      result = await gateway.execute(
        {
          tenant_id: input.tenantId,
          user_id: input.requestedBy,
          object_ref_id: input.intent.object_ref_id!,
          profile: input.intent.profile,
          cohort: 'control',
          limit: input.intent.count,
          after: input.intent.after,
          events_after: input.intent.events_after,
          label_keys: input.intent.label_keys,
        },
        { includeSemanticResolution: true }
      )
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH'
      ) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message:
            'Atomic Context continuation changed or does not match. Tell the user the prior view is incomplete and restart without a token.',
          retryable: false,
          provider: SARA_INTERNAL_PROVIDER,
          entity: input.intent.entity,
          field: 'after',
        })
      }
      const disabled = atomicContextDisabledDetails(error)
      if (disabled) {
        throw new ToolBrokerError({
          code: 'TOOL_DISABLED',
          message: 'Atomic Context is disabled for this exact tenant and profile cell.',
          retryable: false,
          provider: SARA_INTERNAL_PROVIDER,
          entity: input.intent.entity,
          safe_details: { rollout_state: disabled.state, rollout_stage: disabled.stage },
        })
      }
      throw error
    }
    input.signal.throwIfAborted()
    if (!result.context || typeof result.context !== 'object') {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'Atomic Context is unavailable for this object.',
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: input.intent.entity,
      })
    }

    const context = result.context as unknown as Record<string, unknown>
    const coverage =
      context.coverage && typeof context.coverage === 'object'
        ? (context.coverage as Record<string, unknown>)
        : {}
    const continuationRef =
      typeof context.continuation_ref === 'string'
        ? context.continuation_ref
        : typeof context.events_continuation_ref === 'string'
          ? context.events_continuation_ref
          : null
    const hasMore = continuationRef !== null || coverage.continuation_available === true
    const complete = context.status === 'success' && coverage.status === 'complete' && !hasMore
    const limitations = [
      ...(Array.isArray(context.limitations) ? context.limitations : []),
      ...(Array.isArray(coverage.limitations) ? coverage.limitations : []),
    ].filter((value): value is string => typeof value === 'string')
    const subjectRefs = Array.isArray(context.subject_refs) ? context.subject_refs : []
    const sourceRefs = subjectRefs
      .map((subject) =>
        subject && typeof subject === 'object' && typeof subject.object_ref_id === 'string'
          ? `object_ref:${subject.object_ref_id}`
          : null
      )
      .filter((value): value is string => Boolean(value))

    return {
      status: complete ? 'success' : 'partial',
      records: [
        {
          ref: `atomic_context:${input.intent.object_ref_id}:${result.profile}`,
          provider: SARA_INTERNAL_PROVIDER,
          entity: SARA_ATOMIC_CONTEXT_ENTITY,
          profile: result.profile,
          rollout_cell_id: result.rollout_cell_id,
          context: result.context,
          ...(result.semantic_resolution
            ? { semantic_resolution: result.semantic_resolution }
            : {}),
        },
      ],
      source_refs:
        sourceRefs.length > 0 ? sourceRefs : [`object_ref:${input.intent.object_ref_id as string}`],
      limitations,
      complete_for_request: complete,
      returned_count: 1,
      examined_count:
        typeof coverage.scanned_head_count === 'number' ? coverage.scanned_head_count : 1,
      omitted_count: typeof context.omitted_count === 'number' ? context.omitted_count : 0,
      has_more: hasMore,
      ...(continuationRef ? { continuation: { supported: true, token: continuationRef } } : {}),
      negative_claims_allowed: false,
      effective_query_terms: [],
      dropped_query_terms: [],
      order_by: `atomic_context:${result.profile}`,
      candidate_pool_limit: input.intent.count!,
      semantic_sort: { field: 'semantic_profile', direction: 'desc' },
      provider_sort_expression: `atomic_context:${result.profile}`,
      source_mode: 'synced',
    }
  }

  private async recoverDeliveryReceipt(
    input: ToolBrokerInternalExecutionInput,
    gateway: ToolBrokerInternalAtomicContextGateway
  ): Promise<ToolBrokerInternalExecution> {
    const ref = input.intent.record_ref!
    const cursor = /^context_delivery_receipt:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9]+)(?::([0-9]+))?$/.exec(ref)
    if (!cursor || !input.agentSessionRunId || !input.requestedBy || !gateway.recoverDeliveryManifest) {
      return atomicContextInvalid(input.intent, 'Delivery receipt requires its exact checkpoint reference and current authenticated Chat run.', 'record_ref')
    }
    const manifest = await gateway.recoverDeliveryManifest({ tenant_id: input.tenantId,
      user_id: input.requestedBy, agent_session_run_id: input.agentSessionRunId, block_id: cursor[1]! })
    input.signal.throwIfAborted()
    if (!manifest || manifest.receipt_ref !== `context_delivery_receipt:${cursor[1]}:0`) {
      return atomicContextInvalid(input.intent, 'Delivery receipt checkpoint is unavailable or unauthorized.', 'record_ref')
    }
    let page: ReturnType<typeof renderCanonicalAgentContextDeliveryPage>
    try { page = renderCanonicalAgentContextDeliveryPage(withTurnBlockReceiptDetails(manifest, manifest.turn_blocks ?? []), Number(cursor[2]), Number(cursor[3] ?? 0)) }
    catch { return atomicContextInvalid(input.intent, 'Delivery receipt cursor is outside this immutable checkpoint.', 'record_ref') }
    return {
      status: page.next_record_ref ? 'partial' : 'success',
      records: [{ ref, ...page }], source_refs: [],
      limitations: ['Runtime delivery metadata only; not business-source content or evidence. Original per-row recovery status remains binding.',
        ...(manifest.turn_blocks?.length ? ['Turn blocks include exact original member receipts. original_delivery retains the source delivery state; partial TURN_BLOCK_MEMBER_DETAILS marks metadata inspection, not a source-content loss. Row fragments preserve every member and reference.'] : []),
        ...(manifest.prior_receipt_ref ? ['Counts describe this immutable checkpoint only. A next_record_ref for an earlier checkpoint continues its retained history; it is not a source-completeness claim.'] : []),
        ...(page.next_record_ref ? ['Additional receipt rows remain; continue with the exact next_record_ref.'] : [])],
      complete_for_request: !page.next_record_ref, returned_count: page.returned_count,
      examined_count: page.returned_count,
      omitted_count: page.next_record_ref?.startsWith(`context_delivery_receipt:${cursor[1]}:`)
        ? Math.max(0, page.total_count - Number(page.next_record_ref.split(':')[2])) : 0,
      has_more: Boolean(page.next_record_ref), negative_claims_allowed: false,
      effective_query_terms: [], dropped_query_terms: [],
      order_by: 'context-delivery-receipt:immutable-manifest-order',
      candidate_pool_limit: page.total_count, source_mode: 'live',
    }
  }

  private async recoverClaim(
    input: ToolBrokerInternalExecutionInput,
    gateway: ToolBrokerInternalAtomicContextGateway
  ): Promise<ToolBrokerInternalExecution> {
    const ref = input.intent.record_ref!
    const cursor =
      /^(atomic_claims:(?:k|c):[1-9][0-9]{0,5}:[a-f0-9]{64}(?:\.sr1\.[A-Za-z0-9_-]+)?(?:\.mr1\.[0-9a-f-]{36})?)(?:\.arc1\.([0-9]+)\.([0-9]+))?$/.exec(
        ref
      )
    if (!cursor) {
      return atomicContextInvalid(
        input.intent,
        'Atomic claim recovery reference is invalid.',
        'record_ref'
      )
    }
    const collectionRef = cursor[1]
    if (!input.agentSessionRunId || !input.requestedBy || !gateway.recoverClaimCollection) {
      return atomicContextInvalid(
        input.intent,
        'Atomic claim recovery requires the current authenticated Chat run.',
        'record_ref'
      )
    }
    const recovery = await gateway.recoverClaimCollection({
      tenant_id: input.tenantId,
      user_id: input.requestedBy,
      agent_session_run_id: input.agentSessionRunId,
      recovery_ref: collectionRef,
    })
    if (!recovery || recovery.claims.length === 0) {
      return atomicContextInvalid(
        input.intent,
        'Atomic claim recovery reference is stale or unauthorized.',
        'record_ref'
      )
    }
    input.signal.throwIfAborted()
    const index = cursor[2] ? Number(cursor[2]) : 0
    const offset = cursor[3] ? Number(cursor[3]) : 0
    const claim = recovery.claims[index]
    const codepoints = claim ? Array.from(claim.rendered_content) : []
    if (
      !claim ||
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(offset) ||
      offset >= codepoints.length
    ) {
      return atomicContextInvalid(
        input.intent,
        'Atomic claim recovery reference is outside this snapshot.',
        'record_ref'
      )
    }
    const recordBase = {
      ref,
      claim_id: claim.claim_id,
      unit_ref: claim.unit_ref,
      subject_ref: claim.subject_ref,
      current_state: claim.current_state,
      label: claim.label,
      source_refs: claim.source_refs,
      evidence_refs: claim.evidence_refs,
      fragment_start: offset,
      whole_length: codepoints.length,
    }
    let end = Math.min(codepoints.length, offset + 8_000)
    let record = {
      ...recordBase,
      content_fragment: codepoints.slice(offset, end).join(''),
      fragment_end: end,
    }
    while (end > offset + 1 && Buffer.byteLength(JSON.stringify(record), 'utf8') > 30_000) {
      end = offset + Math.floor((end - offset) / 2)
      record = {
        ...recordBase,
        content_fragment: codepoints.slice(offset, end).join(''),
        fragment_end: end,
      }
    }
    if (Buffer.byteLength(JSON.stringify(record), 'utf8') > 30_000) {
      return atomicContextInvalid(
        input.intent,
        'Atomic claim metadata exceeds the exact recovery page budget.',
        'record_ref'
      )
    }
    const nextIndex = end < codepoints.length ? index : index + 1
    const nextOffset = end < codepoints.length ? end : 0
    const hasMore = nextIndex < recovery.claims.length
    const continuation = hasMore ? `${collectionRef}.arc1.${nextIndex}.${nextOffset}` : null
    return {
      status:
        hasMore || recovery.source_status !== 'complete' || recovery.source_continuation_ref
          ? 'partial'
          : 'success',
      records: [
        {
          ...record,
          whole_record: offset === 0 && end === codepoints.length,
          source_status: recovery.source_status,
          source_continuation_ref: recovery.source_continuation_ref,
          next_record_ref: continuation,
        },
      ],
      source_refs: [`object_ref:${recovery.subject_ref}`],
      limitations: [
        ...(hasMore
          ? [
              'More whole Atomic claims or exact content fragments remain; continue with next_record_ref.',
            ]
          : []),
        ...(recovery.source_status !== 'complete' || recovery.source_continuation_ref
          ? [
              'The original semantic source page was partial; this claim recovery cursor cannot resume that upstream page.',
            ]
          : []),
      ],
      complete_for_request:
        !hasMore && recovery.source_status === 'complete' && !recovery.source_continuation_ref,
      returned_count: 1,
      examined_count: 1,
      omitted_count: recovery.claims.length - nextIndex,
      has_more: hasMore || Boolean(recovery.source_continuation_ref),
      ...(recovery.source_continuation_ref && !continuation
        ? { continuation: { supported: false, token: null } }
        : {}),
      negative_claims_allowed: false,
      effective_query_terms: [],
      dropped_query_terms: [],
      order_by: 'canonical-agent-context:original-claim-order',
      candidate_pool_limit: recovery.claims.length,
      source_mode: 'synced',
    }
  }
}

function documentRetrievalInvalid(intent: ToolBrokerIntent, message: string, field: string): never {
  throw new ToolBrokerError({
    code: 'INVALID_ARGUMENT',
    message,
    retryable: false,
    provider: SARA_INTERNAL_PROVIDER,
    entity: intent.entity,
    field,
  })
}

const DOCUMENT_RETRIEVAL_CONTINUATION_VERSION = 2
const DOCUMENT_RETRIEVAL_CONTINUATION_SHAPE =
  `${SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID}@${SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION}` as const

function documentRetrievalContinuationBinding(tenantId: string, intent: ToolBrokerIntent): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        tenantId,
        SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
        SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION,
        intent.query?.trim().toLocaleLowerCase('en-US') ?? null,
        intent.count,
        SARA_DOCUMENT_RETRIEVAL_ENTITY,
        { semantic_field: 'created_at', direction: 'desc' },
      ]),
      'utf8'
    )
    .digest('hex')
}

function encodeDocumentRetrievalContinuation(input: {
  rawCursor: string
  binding: string
}): string {
  return Buffer.from(
    JSON.stringify({
      v: DOCUMENT_RETRIEVAL_CONTINUATION_VERSION,
      s: DOCUMENT_RETRIEVAL_CONTINUATION_SHAPE,
      b: input.binding,
      c: input.rawCursor,
    }),
    'utf8'
  ).toString('base64url')
}

function decodeDocumentRetrievalContinuation(input: {
  token: string
  tenantId: string
  intent: ToolBrokerIntent
}): string {
  const refuse = (message: string): never =>
    documentRetrievalInvalid(input.intent, message, 'document_cursor')
  const token = input.token.trim()
  let parsed: unknown
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid token encoding')
    const decoded = Buffer.from(token, 'base64url')
    if (decoded.toString('base64url') !== token) throw new Error('Non-canonical token encoding')
    parsed = JSON.parse(decoded.toString('utf8'))
  } catch {
    return refuse(
      'document_cursor is not a continuation token issued by this document read. Use the previous result.continuation.token verbatim, or omit it to start over.'
    )
  }
  const candidate = parsed as Partial<{
    v: number
    s: string
    b: string
    c: string
  }> | null
  if (
    !candidate ||
    candidate.v !== DOCUMENT_RETRIEVAL_CONTINUATION_VERSION ||
    candidate.s !== DOCUMENT_RETRIEVAL_CONTINUATION_SHAPE ||
    typeof candidate.b !== 'string' ||
    typeof candidate.c !== 'string' ||
    !candidate.c ||
    candidate.c.length > 4_096
  ) {
    return refuse(
      'document_cursor is not a continuation token issued by this document read. Use the previous result.continuation.token verbatim, or omit it to start over.'
    )
  }
  if (candidate.b !== documentRetrievalContinuationBinding(input.tenantId, input.intent)) {
    return refuse(
      'document_cursor was issued for a different tenant or document query. Repeat the exact query, count, type, and canonical sort that produced it, or omit it to start over.'
    )
  }
  // The canonical workspace reader verifies its signed actor/query-bound cursor. Its inner
  // format is opaque here; never reinterpret it as the former AssetService cursor payload.
  return candidate.c
}

function documentDate(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
}

function documentPreview(value: unknown, includeRelated = true): ToolBrokerInternalDocumentPreview | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const id = typeof row.id === 'string' ? row.id
    : typeof row.ref === 'string' && row.ref.startsWith('asset:') ? row.ref.slice(6) : null
  const createdAt = documentDate(row.created_at)
  const updatedAt = documentDate(row.updated_at)
  if (
    !id ||
    typeof row.original_filename !== 'string' ||
    typeof row.mime !== 'string' ||
    typeof row.status !== 'string' ||
    !createdAt ||
    !updatedAt
  ) {
    return null
  }
  const relatedFiles = includeRelated && Array.isArray(row.related_files)
    ? row.related_files.map(value => documentPreview(value, false)) : null
  if (relatedFiles?.some(value => value === null)) return null
  return {
    ref: `asset:${id}`,
    provider: SARA_INTERNAL_PROVIDER,
    entity: SARA_DOCUMENT_RETRIEVAL_ENTITY,
    external_id: id,
    asset_id: id,
    asset_version_id: typeof row.asset_version_id === 'string' ? row.asset_version_id : null,
    extracted_text_available: typeof row.extracted_text_available === 'boolean' ? row.extracted_text_available : null,
    text_readiness: row.extracted_text_available === true ? 'available'
      : row.extracted_text_available === false ? 'unavailable' : 'unknown',
    extracted_text_coverage_status: typeof row.extracted_text_coverage_status === 'string'
      ? row.extracted_text_coverage_status : 'unknown',
    is_audio_derived: row.is_audio_derived === true,
    ...(Array.isArray(row.extracted_page_counts) ? { extracted_page_counts: row.extracted_page_counts.filter(
      (count): count is number => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) } : {}),
    ...(Array.isArray(row.parent_mails) ? { parent_mails: row.parent_mails.filter(
      (mail): mail is Record<string, unknown> => !!mail && typeof mail === 'object' && !Array.isArray(mail)) } : {}),
    title: typeof row.title === 'string' ? row.title : null,
    original_filename: row.original_filename,
    mime: row.mime,
    size_bytes: typeof row.size_bytes === 'number' ? row.size_bytes : null,
    status: row.status,
    created_at: createdAt,
    updated_at: updatedAt,
    ...(row.artifact && typeof row.artifact === 'object' && !Array.isArray(row.artifact)
      ? { artifact: row.artifact as Record<string, unknown> } : {}),
    ...(Array.isArray(row.artifact_bindings) ? { artifact_bindings: row.artifact_bindings.filter(
      (binding): binding is Record<string, unknown> => !!binding && typeof binding === 'object' && !Array.isArray(binding)) } : {}),
    ...(relatedFiles ? { related_files: relatedFiles as ToolBrokerInternalDocumentPreview[] } : {}),
    ...(row.relation_basis === 'same_recording_asset' ? { relation_basis: 'same_recording_asset' as const } : {}),
    ...(row.no_ai_usage === true ? {
      ai_usage_access: (row.ai_usage_access as AssetAiUsageBlockNotice | undefined) ?? assetAiUsageBlockNotice(null),
    } : {}),
  }
}

export class SaraDocumentRetrievalInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID
  readonly capability_version = SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION
  readonly entity = SARA_DOCUMENT_RETRIEVAL_ENTITY
  readonly resource = SARA_DOCUMENT_RETRIEVAL_RESOURCE

  constructor(private readonly gateway: () => Promise<ToolBrokerInternalDocumentGateway>) {}

  canHandle(intent: ToolBrokerIntent): boolean {
    if (intent.operation !== 'read') return false
    const requested = requestedCapabilityId(intent)
    if (requested) return requested === SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID
    if (intent.entity !== SARA_DOCUMENT_RETRIEVAL_ENTITY) return false
    if (intent.provider === SARA_INTERNAL_PROVIDER) return true
    return intent.providers?.length === 1 && intent.providers[0] === SARA_INTERNAL_PROVIDER
  }

  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    const continuationField = intent.document_cursor === undefined ? null : 'document_cursor'
    if (
      intent.document_cursor !== undefined &&
      (typeof intent.document_cursor !== 'string' ||
        !intent.document_cursor.trim() ||
        intent.document_cursor.trim().length > 8_192)
    ) {
      return documentRetrievalInvalid(
        intent,
        'Document retrieval document_cursor must be a bounded opaque token when supplied.',
        'document_cursor'
      )
    }
    if (intent.operation !== 'read') {
      return documentRetrievalInvalid(
        intent,
        'The reviewed document retrieval capability is read-only.',
        continuationField ?? 'operation'
      )
    }
    if (intent.entity !== SARA_DOCUMENT_RETRIEVAL_ENTITY) {
      return documentRetrievalInvalid(
        intent,
        `The reviewed document retrieval capability requires entity '${SARA_DOCUMENT_RETRIEVAL_ENTITY}'.`,
        continuationField ?? 'entity'
      )
    }
    if (intent.mode !== 'search') {
      return documentRetrievalInvalid(
        intent,
        "The reviewed document retrieval capability supports mode 'search'.",
        continuationField ?? 'mode'
      )
    }
    if (intent.result_level !== 'preview') {
      return documentRetrievalInvalid(
        intent,
        "The reviewed document retrieval capability supports result_level 'preview'.",
        continuationField ?? 'result_level'
      )
    }
    if (!['bounded', 'sufficient'].includes(intent.coverage_goal ?? '')) {
      return documentRetrievalInvalid(
        intent,
        "Document retrieval accepts coverage_goal 'bounded' or 'sufficient'; use a reviewed evidence capability for exhaustive research.",
        continuationField ?? 'coverage_goal'
      )
    }
    if (
      typeof intent.count !== 'number' ||
      !Number.isInteger(intent.count) ||
      intent.count < SARA_DOCUMENT_RETRIEVAL_MIN_COUNT ||
      intent.count > SARA_DOCUMENT_RETRIEVAL_MAX_COUNT
    ) {
      return documentRetrievalInvalid(
        intent,
        `Document retrieval count must be between ${SARA_DOCUMENT_RETRIEVAL_MIN_COUNT} and ${SARA_DOCUMENT_RETRIEVAL_MAX_COUNT}.`,
        continuationField ?? 'count'
      )
    }
    if (intent.query !== undefined) {
      if (
        typeof intent.query !== 'string' ||
        !intent.query.trim() ||
        intent.query.trim().length > 500
      ) {
        return documentRetrievalInvalid(
          intent,
          'Document retrieval query must contain between 1 and 500 characters when supplied.',
          continuationField ?? 'query'
        )
      }
    }
    if (intent.filters && Object.keys(intent.filters).length > 0) {
      return documentRetrievalInvalid(
        intent,
        'Document retrieval does not support additional filters.',
        continuationField ?? 'filters'
      )
    }
    if (
      !intent.sort ||
      typeof intent.sort !== 'object' ||
      intent.sort.semantic_field !== 'created_at' ||
      intent.sort.direction !== 'desc'
    ) {
      return documentRetrievalInvalid(
        intent,
        "Document retrieval requires sort={semantic_field:'created_at',direction:'desc'}, matching the canonical asset read model.",
        continuationField ?? 'sort'
      )
    }

    return {
      ...intent,
      provider: SARA_INTERNAL_PROVIDER,
      query: intent.query?.trim(),
      count: intent.count,
      coverage_goal: intent.coverage_goal,
      sort: { semantic_field: 'created_at', direction: 'desc' },
      ...(intent.document_cursor === undefined
        ? {}
        : { document_cursor: intent.document_cursor.trim() }),
    }
  }

  readAvailability(snapshot: unknown): { available: boolean; unavailable_reason: string | null } {
    const card = (snapshot as { document_retrieval?: unknown } | null | undefined)
      ?.document_retrieval
    if (!card || typeof card !== 'object') {
      return {
        available: false,
        unavailable_reason:
          'The captured capability graph does not describe the reviewed document retrieval capability.',
      }
    }
    const typed = card as { available?: unknown; unavailable_reason?: unknown }
    return {
      available: typed.available === true,
      unavailable_reason:
        typeof typed.unavailable_reason === 'string' ? typed.unavailable_reason : null,
    }
  }

  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    input.signal.throwIfAborted()
    if (!input.requestedBy || (input.surface === 'chat' && !input.chatThreadId)) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'Document retrieval requires an authenticated actor and trusted Chat thread scope.',
      })
    }
    const rawCursor = input.intent.document_cursor
      ? decodeDocumentRetrievalContinuation({
          token: input.intent.document_cursor,
          tenantId: input.tenantId,
          intent: input.intent,
        })
      : undefined
    const gateway = await this.gateway()
    const request: ListAssetsInput = {
      tenant_id: input.tenantId,
      type: 'document',
      limit: input.intent.count,
      search: input.intent.query,
      ...(rawCursor ? { cursor: rawCursor } : {}),
    }
    const result = await gateway.list(request, {
      requestedBy: input.requestedBy, chatThreadId: input.chatThreadId,
    })
    input.signal.throwIfAborted()

    const records = result.read_adapter_meta ? result.items.map(value =>
      value && typeof value === 'object' && !Array.isArray(value) ? value : null)
      : result.items.map(value => documentPreview(value))
    if (records.some((record) => record === null)) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The canonical document read model returned an invalid preview.',
        retryable: true,
        provider: SARA_INTERNAL_PROVIDER,
        entity: input.intent.entity,
      })
    }
    const previews = records as ToolBrokerInternalDocumentPreview[]
    const blockedCount = previews.filter((record) => record.ai_usage_access).length
    const hasMore = result.next_cursor !== null
    // Discovery can serve a sufficient-goal request without deciding semantic sufficiency.
    // Keep its declared goal in the durable intent; never downgrade it to bounded.
    const complete = input.intent.coverage_goal === 'bounded' &&
      (result.read_adapter_meta?.coverage.complete_for_request ?? !hasMore)
    const continuationToken = result.next_cursor
      ? encodeDocumentRetrievalContinuation({
          rawCursor: result.next_cursor,
          binding: documentRetrievalContinuationBinding(input.tenantId, input.intent),
        })
      : null

    return {
      status: complete ? 'success' : 'partial',
      records: previews,
      source_refs: result.read_adapter_meta?.source_refs ??
        [...new Set(previews.flatMap(record => [record.ref, ...(record.related_files ?? []).map(related => related.ref)]))],
      ...(result.read_adapter_meta ? { read_adapter_meta: result.read_adapter_meta } : {}),
      limitations: [
        ...(input.intent.coverage_goal === 'sufficient' ? [
          'The requested coverage_goal remains sufficient. This page supplies document discovery previews only; semantic sufficiency and original content have not been evaluated. Follow continuation when present; a final discovery page does not establish sufficient evidence or corpus-wide absence.',
        ] : []),
        'Document discovery includes audio originals only when the current version has non-empty stored text. Use the actual asset_id and asset_version_id for content reads; never infer one ID from the other. Status ready is not text readiness. No content was read, and metadata-only derivatives cannot establish original recording content or missing original text.',
        'Continuation is a live scoped keyset walk, not a frozen snapshot. Every page rechecks current source/readability; if source versions or availability change, restart discovery and use its new exact version pin rather than substituting a version.',
        ...(previews.some(record => record.related_files?.length) ? [
          'Related presentation metadata lists independently authorized ready current outputs from the same stored recording asset, including intermediate versions. These are not additional literal query matches. Same recording identity does not prove byte-identical historic audio versions or direct PPTX-to-PPTX derivation. Related file content has not been read.',
        ] : []),
        ...(result.next_cursor
          ? ['Additional matching documents exist beyond this bounded result window.']
          : []),
        ...(blockedCount > 0
          ? ['Blocked files are metadata-only records; their ai_usage_access notice explains why content cannot be read.']
          : []),
        ...(result.read_adapter_meta?.limitations ?? []),
      ],
      complete_for_request: complete,
      returned_count: result.read_adapter_meta?.coverage.returned_count ?? previews.length,
      examined_count: result.read_adapter_meta?.coverage.examined_count ?? result.items.length,
      omitted_count: 0,
      has_more: hasMore,
      continuation: { supported: true, token: continuationToken },
      negative_claims_allowed: false,
      effective_query_terms: input.intent.query ? [input.intent.query] : [],
      dropped_query_terms: [],
      order_by: 'created_at',
      candidate_pool_limit: input.intent.count!,
      semantic_sort: { field: 'created_at', direction: 'desc' },
      provider_sort_expression: 'workspace_document_discovery:created_at:desc',
      source_mode: 'live',
    }
  }
}

function noteRetrievalInvalid(intent: ToolBrokerIntent, message: string, field: string): never {
  throw new ToolBrokerError({
    code: 'INVALID_ARGUMENT',
    message,
    retryable: false,
    provider: SARA_INTERNAL_PROVIDER,
    entity: intent.entity,
    field,
  })
}

const NOTE_RETRIEVAL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const NOTE_RETRIEVAL_STATUSES = ['active', 'archived', 'deleted'] as const
const NOTE_RETRIEVAL_SORT_FIELDS = ['created_at', 'updated_at'] as const

function notePage(intent: ToolBrokerIntent): number {
  const raw = intent.filters?.page
  if (raw === undefined) return 1
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    return noteRetrievalInvalid(
      intent,
      'Workspace Notes page must be a positive integer.',
      'filters.page'
    )
  }
  return raw
}

function optionalNoteUuid(
  intent: ToolBrokerIntent,
  key: 'owner_id' | 'note_folder_id'
): string | undefined {
  const value = intent.filters?.[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !NOTE_RETRIEVAL_UUID.test(value)) {
    return noteRetrievalInvalid(intent, `${key} must be a UUID when supplied.`, `filters.${key}`)
  }
  return value
}

function exactNoteId(intent: ToolBrokerIntent): string {
  const recordRef = intent.record_ref
  if (typeof recordRef !== 'string' || !recordRef.startsWith('note:')) {
    return noteRetrievalInvalid(
      intent,
      "Workspace Note read mode requires record_ref='note:<uuid>'.",
      'record_ref'
    )
  }
  const noteId = recordRef.slice('note:'.length)
  if (!NOTE_RETRIEVAL_UUID.test(noteId)) {
    return noteRetrievalInvalid(
      intent,
      'Workspace Note record_ref contains an invalid UUID.',
      'record_ref'
    )
  }
  return noteId
}

function noteDate(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'string') return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function notePreview(row: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof row.id !== 'string' || typeof row.title !== 'string') return null
  const createdAt = noteDate(row.created_at)
  const updatedAt = noteDate(row.updated_at)
  if (!createdAt || !updatedAt) return null
  return {
    ref: `note:${row.id}`,
    provider: SARA_INTERNAL_PROVIDER,
    entity: SARA_NOTE_RETRIEVAL_ENTITY,
    external_id: row.id,
    title: row.title,
    status: row.status,
    pinned: row.pinned,
    owner_id: row.owner_id,
    note_folder_id: row.note_folder_id ?? null,
    preview_text: row.preview_text ?? null,
    word_count: row.word_count ?? null,
    link_count: row.link_count ?? 0,
    version_count: row.version_count ?? 1,
    created_at: createdAt,
    updated_at: updatedAt,
  }
}

function noteSearchQuery(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const query = value.trim()
  return query && query !== '*' ? query : undefined
}

export class SaraNoteRetrievalInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = SARA_NOTE_RETRIEVAL_CAPABILITY_ID
  readonly capability_version = SARA_NOTE_RETRIEVAL_CAPABILITY_VERSION
  readonly entity = SARA_NOTE_RETRIEVAL_ENTITY
  readonly resource = SARA_NOTE_RETRIEVAL_RESOURCE

  constructor(private readonly notes: ToolBrokerInternalNoteGateway) {}

  canHandle(intent: ToolBrokerIntent): boolean {
    if (intent.operation !== 'read') return false
    const requested = requestedCapabilityId(intent)
    if (requested) return requested === SARA_NOTE_RETRIEVAL_CAPABILITY_ID
    if (intent.entity !== SARA_NOTE_RETRIEVAL_ENTITY) return false
    if (intent.provider === SARA_INTERNAL_PROVIDER) return true
    return intent.providers?.length === 1 && intent.providers[0] === SARA_INTERNAL_PROVIDER
  }

  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    if (intent.operation !== 'read') {
      return noteRetrievalInvalid(
        intent,
        'The Workspace Notes capability is read-only.',
        'operation'
      )
    }
    if (intent.entity !== SARA_NOTE_RETRIEVAL_ENTITY) {
      return noteRetrievalInvalid(
        intent,
        `The Workspace Notes capability requires entity '${SARA_NOTE_RETRIEVAL_ENTITY}'.`,
        'entity'
      )
    }
    if (intent.mode !== 'search' && intent.mode !== 'read') {
      return noteRetrievalInvalid(
        intent,
        "The Workspace Notes capability supports mode 'search' or 'read'.",
        'mode'
      )
    }
    if (intent.result_level !== 'preview') {
      return noteRetrievalInvalid(
        intent,
        "The Workspace Notes capability requires result_level 'preview'.",
        'result_level'
      )
    }
    if (intent.coverage_goal !== 'bounded') {
      return noteRetrievalInvalid(
        intent,
        "Workspace Notes retrieval requires coverage_goal 'bounded'; follow page_info until no page remains when complete coverage is needed.",
        'coverage_goal'
      )
    }
    if (
      typeof intent.count !== 'number' ||
      !Number.isInteger(intent.count) ||
      intent.count < SARA_NOTE_RETRIEVAL_MIN_COUNT ||
      intent.count > SARA_NOTE_RETRIEVAL_MAX_COUNT
    ) {
      return noteRetrievalInvalid(
        intent,
        `Workspace Notes count must be between ${SARA_NOTE_RETRIEVAL_MIN_COUNT} and ${SARA_NOTE_RETRIEVAL_MAX_COUNT}.`,
        'count'
      )
    }

    const page = notePage(intent)
    if (intent.mode === 'read') {
      exactNoteId(intent)
      if (intent.count !== 1) {
        return noteRetrievalInvalid(intent, 'Exact Workspace Note reads require count=1.', 'count')
      }
      const unsupported = Object.keys(intent.filters ?? {}).filter((key) => key !== 'page')
      if (unsupported.length > 0) {
        return noteRetrievalInvalid(
          intent,
          `Exact Workspace Note reads do not support filters: ${unsupported.join(', ')}.`,
          'filters'
        )
      }
      return {
        ...intent,
        provider: SARA_INTERNAL_PROVIDER,
        filters: { page },
        coverage_goal: 'bounded',
      }
    }

    if (intent.query !== undefined && typeof intent.query !== 'string') {
      return noteRetrievalInvalid(intent, 'Workspace Notes query must be text.', 'query')
    }
    const status = intent.filters?.status
    if (status !== undefined && !(NOTE_RETRIEVAL_STATUSES as readonly unknown[]).includes(status)) {
      return noteRetrievalInvalid(
        intent,
        `Workspace Notes status must be one of: ${NOTE_RETRIEVAL_STATUSES.join(', ')}.`,
        'filters.status'
      )
    }
    const pinned = intent.filters?.pinned
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      return noteRetrievalInvalid(
        intent,
        'Workspace Notes pinned must be boolean.',
        'filters.pinned'
      )
    }
    const supportedFilters = new Set(['page', 'status', 'pinned', 'owner_id', 'note_folder_id'])
    const unsupported = Object.keys(intent.filters ?? {}).filter(
      (key) => !supportedFilters.has(key)
    )
    if (unsupported.length > 0) {
      return noteRetrievalInvalid(
        intent,
        `Workspace Notes search does not support filters: ${unsupported.join(', ')}.`,
        'filters'
      )
    }
    const sortField = intent.sort?.semantic_field ?? 'updated_at'
    const sortDirection = intent.sort?.direction ?? 'desc'
    if (!(NOTE_RETRIEVAL_SORT_FIELDS as readonly string[]).includes(sortField)) {
      return noteRetrievalInvalid(
        intent,
        `Workspace Notes sort must be one of: ${NOTE_RETRIEVAL_SORT_FIELDS.join(', ')}.`,
        'sort.semantic_field'
      )
    }

    return {
      ...intent,
      provider: SARA_INTERNAL_PROVIDER,
      query: noteSearchQuery(intent.query),
      filters: {
        page,
        ...(status ? { status } : {}),
        ...(typeof pinned === 'boolean' ? { pinned } : {}),
        ...(optionalNoteUuid(intent, 'owner_id')
          ? { owner_id: optionalNoteUuid(intent, 'owner_id') }
          : {}),
        ...(optionalNoteUuid(intent, 'note_folder_id')
          ? { note_folder_id: optionalNoteUuid(intent, 'note_folder_id') }
          : {}),
      },
      sort: { semantic_field: sortField, direction: sortDirection },
      coverage_goal: 'bounded',
    }
  }

  readAvailability(snapshot: unknown): { available: boolean; unavailable_reason: string | null } {
    const card = (snapshot as { note_retrieval?: unknown } | null | undefined)?.note_retrieval
    if (!card || typeof card !== 'object') {
      return {
        available: false,
        unavailable_reason:
          'The captured capability graph does not describe the Workspace Notes capability.',
      }
    }
    const typed = card as { available?: unknown; unavailable_reason?: unknown }
    return {
      available: typed.available === true,
      unavailable_reason:
        typeof typed.unavailable_reason === 'string' ? typed.unavailable_reason : null,
    }
  }

  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    const page = notePage(input.intent)
    input.signal.throwIfAborted()

    if (input.intent.mode === 'read') {
      const noteId = exactNoteId(input.intent)
      const result = await this.notes.getContentPage({
        tenantId: input.tenantId,
        noteId,
        page,
        pageSize: SARA_NOTE_CONTENT_PAGE_CHARS,
      })
      input.signal.throwIfAborted()
      const hasMore = result.page_info.has_next_page || result.page_info.has_previous_page
      const contentPages = result.page_info.total_pages
      const record = {
        ref: `note:${result.note.id}`,
        provider: SARA_INTERNAL_PROVIDER,
        entity: SARA_NOTE_RETRIEVAL_ENTITY,
        external_id: result.note.id,
        title: result.note.title,
        status: result.note.status,
        pinned: result.note.pinned,
        owner_id: result.note.owner_id,
        note_folder_id: result.note.note_folder_id,
        markdown: result.markdown,
        content_page: page,
        content_page_chars: SARA_NOTE_CONTENT_PAGE_CHARS,
        content_total_chars: result.page_info.total,
        created_at: result.note.created_at.toISOString(),
        updated_at: result.note.updated_at.toISOString(),
      }
      return {
        status: hasMore ? 'partial' : 'success',
        records: [record],
        source_refs: [`note:${result.note.id}#content-page:${page}`],
        limitations: hasMore
          ? [
              'This is one bounded content page. Read every page reported by page_info before claiming the full note was reviewed.',
            ]
          : [],
        complete_for_request: !hasMore,
        returned_count: 1,
        examined_count: contentPages,
        omitted_count: Math.max(0, contentPages - 1),
        has_more: hasMore,
        negative_claims_allowed: !hasMore,
        effective_query_terms: [],
        dropped_query_terms: [],
        order_by: 'content_page',
        candidate_pool_limit: 1,
        page_info: {
          page,
          page_size: 1,
          total: contentPages,
          total_pages: contentPages,
          has_next_page: result.page_info.has_next_page,
          has_previous_page: result.page_info.has_previous_page,
        },
        provider_page: page,
        provider_page_size: SARA_NOTE_CONTENT_PAGE_CHARS,
        semantic_sort: { field: 'content_page', direction: 'asc' },
        provider_sort_expression: 'note_service:content_page:asc',
        source_mode: 'live',
      }
    }

    const filters = input.intent.filters ?? {}
    const sortField =
      input.intent.sort?.semantic_field === 'created_at' ? 'created_at' : 'updated_at'
    const sortDirection = input.intent.sort?.direction === 'asc' ? 'asc' : 'desc'
    const result = await this.notes.listPage({
      tenantId: input.tenantId,
      page,
      pageSize: input.intent.count,
      search: input.intent.query,
      status: filters.status as NoteStatus | undefined,
      pinned: filters.pinned as boolean | undefined,
      ownerId: filters.owner_id as string | undefined,
      noteFolderId: filters.note_folder_id as string | undefined,
      sortBy: sortField,
      sortOrder: sortDirection,
    })
    input.signal.throwIfAborted()

    const records = result.items.map((item) => notePreview(item as Record<string, unknown>))
    if (records.some((record) => record === null)) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The canonical Workspace Notes model returned an invalid preview.',
        retryable: true,
        provider: SARA_INTERNAL_PROVIDER,
        entity: input.intent.entity,
      })
    }
    const previews = records as Record<string, unknown>[]
    const hasMore = result.page_info.has_next_page || result.page_info.has_previous_page
    return {
      status: hasMore ? 'partial' : 'success',
      records: previews,
      source_refs: previews.map((record) => String(record.ref)),
      limitations: hasMore
        ? [
            'This Workspace Notes page is complete, but other matching pages exist; follow page_info before making workspace-wide claims.',
          ]
        : [],
      complete_for_request: !hasMore,
      returned_count: previews.length,
      examined_count: result.page_info.total,
      omitted_count: Math.max(0, result.page_info.total - previews.length),
      has_more: hasMore,
      negative_claims_allowed: !hasMore,
      effective_query_terms: input.intent.query ? [input.intent.query] : [],
      dropped_query_terms: [],
      order_by: sortField,
      candidate_pool_limit: result.page_info.page_size,
      page_info: result.page_info,
      provider_page: result.page_info.page,
      provider_page_size: result.page_info.page_size,
      semantic_sort: { field: sortField, direction: sortDirection },
      provider_sort_expression: `note_service:${sortField}:${sortDirection}`,
      source_mode: 'live',
    }
  }
}

function webSourceLabel(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || null
  } catch {
    return null
  }
}

function publicWebQuery(intent: ToolBrokerIntent): string {
  if (typeof intent.query === 'string' && intent.query.trim()) return intent.query.trim()
  return typeof intent.question === 'string' ? intent.question.trim() : ''
}

export class SaraPublicWebInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = SARA_PUBLIC_WEB_CAPABILITY_ID
  readonly capability_version = SARA_PUBLIC_WEB_CAPABILITY_VERSION
  readonly entity = SARA_PUBLIC_WEB_ENTITY
  readonly resource = SARA_PUBLIC_WEB_RESOURCE

  constructor(private readonly gateway: ToolBrokerInternalPublicWebGateway) {}

  canHandle(intent: ToolBrokerIntent): boolean {
    if (intent.operation !== 'read') return false
    const requested = requestedCapabilityId(intent)
    if (requested) return requested === SARA_PUBLIC_WEB_CAPABILITY_ID
    if (intent.entity !== SARA_PUBLIC_WEB_ENTITY) return false
    if (intent.provider === SARA_INTERNAL_PROVIDER) return true
    return intent.providers?.length === 1 && intent.providers[0] === SARA_INTERNAL_PROVIDER
  }

  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    if (intent.operation !== 'read') {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: 'The reviewed public-web capability is read-only.',
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
      })
    }
    if (intent.entity !== SARA_PUBLIC_WEB_ENTITY) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: `The reviewed public-web capability requires entity '${SARA_PUBLIC_WEB_ENTITY}'.`,
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
        field: 'entity',
      })
    }
    if (intent.mode !== 'search' && intent.mode !== 'page_read') {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: "The reviewed public-web capability supports mode 'search' or 'page_read'.",
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
        field: 'mode',
      })
    }
    if (intent.result_level !== 'preview') {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: "The reviewed public-web capability supports result_level 'preview'.",
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
        field: 'result_level',
      })
    }

    if (intent.mode === 'search') {
      if (intent.section !== undefined || intent.section_occurrence !== undefined) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT', message: 'Public-web section selectors are only valid for mode page_read.',
          retryable: false, provider: SARA_INTERNAL_PROVIDER, entity: intent.entity,
          field: intent.section !== undefined ? 'section' : 'section_occurrence',
        })
      }
      if (intent.cursor !== undefined) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: 'Public-web cursor is only valid for mode page_read.',
          retryable: false,
          provider: SARA_INTERNAL_PROVIDER,
          entity: intent.entity,
          field: 'cursor',
        })
      }
      const query = publicWebQuery(intent)
      if (!query) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: 'Public-web search requires the model-selected search query.',
          retryable: false,
          provider: SARA_INTERNAL_PROVIDER,
          entity: intent.entity,
          field: 'query',
        })
      }
      const count = intent.count ?? 5
      if (count < SARA_PUBLIC_WEB_MIN_COUNT || count > SARA_PUBLIC_WEB_MAX_COUNT) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: `Public-web search count must be between ${SARA_PUBLIC_WEB_MIN_COUNT} and ${SARA_PUBLIC_WEB_MAX_COUNT}.`,
          retryable: false,
          provider: SARA_INTERNAL_PROVIDER,
          entity: intent.entity,
          field: 'count',
        })
      }
      return {
        ...intent,
        provider: SARA_INTERNAL_PROVIDER,
        query,
        count,
        coverage_goal: intent.coverage_goal === 'exhaustive' ? 'exhaustive' : 'bounded',
      }
    }

    if (typeof intent.url !== 'string' || !intent.url.trim()) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: 'Public page reading requires the selected public URL.',
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
        field: 'url',
      })
    }
    return {
      ...intent,
      provider: SARA_INTERNAL_PROVIDER,
      url: intent.url.trim(),
      count: 1,
      coverage_goal: 'bounded',
    }
  }

  readAvailability(
    snapshot: unknown,
    intent: ToolBrokerIntent
  ): { available: boolean; unavailable_reason: string | null } {
    const card = (snapshot as { public_web?: unknown } | null | undefined)?.public_web
    if (!card || typeof card !== 'object') {
      return {
        available: false,
        unavailable_reason:
          'The captured capability graph does not describe the reviewed public-web capability.',
      }
    }
    const typed = card as {
      available?: unknown
      unavailable_reason?: unknown
      modes?: unknown
      coverage?: unknown
    }
    const modes = Array.isArray(typed.modes) ? typed.modes : []
    if (typed.available === true && !modes.includes(intent.mode)) {
      const coverage =
        typed.coverage && typeof typed.coverage === 'object'
          ? (typed.coverage as Record<string, unknown>)
          : {}
      return {
        available: false,
        unavailable_reason:
          intent.mode === 'search' && coverage.search_available === false
            ? 'No tenant-scoped public search provider is currently available.'
            : `Public-web mode '${intent.mode}' is unavailable in the captured capability graph.`,
      }
    }
    return {
      available: typed.available === true,
      unavailable_reason:
        typeof typed.unavailable_reason === 'string' ? typed.unavailable_reason : null,
    }
  }

  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    input.signal.throwIfAborted()
    if (input.intent.mode === 'search') {
      let result: SearchResponse
      try {
        const effectivePolicy = input.intent.search_provider
          ? null
          : await this.gateway.resolveTenantPolicy(input.tenantId)
        const selectedProvider = input.intent.search_provider ?? effectivePolicy?.provider
        const readiness = await this.gateway.getProviderReadiness({
          tenantId: input.tenantId,
          userId: input.requestedBy ?? undefined,
        })
        if (readiness.probe_status === 'undetermined') {
          throw new ToolBrokerError({
            code: 'PROVIDER_REQUEST_FAILED',
            message: 'Public web search availability could not be verified.',
            retryable: true,
          })
        }
        if (
          readiness.providers.length === 0 ||
          (selectedProvider !== undefined &&
            selectedProvider !== 'auto' &&
            !readiness.providers.includes(selectedProvider))
        ) {
          throw new ToolBrokerError({
            code: 'CONNECTOR_UNAVAILABLE',
            message: 'Public web search is unavailable.',
            retryable: false,
          })
        }
        result = await this.gateway.search(
          {
            query: input.intent.query!,
            // Left UNDEFINED when the model did not name one, so `SearchService` resolves the
            // tenant's persisted `search_provider` policy. The `?? 'auto'` here always supplied a
            // concrete value, which meant the policy branch could never run: a tenant that had
            // chosen brave was still fallen back to serper, while the capability card advertised
            // `search_provider_resolution: 'tenant_runtime'`. `auto` remains the default, it is
            // just no longer imposed over a choice somebody made.
            provider: selectedProvider,
            limit: input.intent.count ?? 5,
            freshness: input.intent.freshness,
            country: input.intent.country,
            language: input.intent.language,
          },
          { tenantId: input.tenantId, userId: input.requestedBy ?? undefined }
        )
      } catch (error) {
        if (error instanceof ToolBrokerError) throw error
        const failure = await observeSearchProviderFailure(error, {
          tenantId: input.tenantId, actorUserId: input.requestedBy,
        })
        if (failure) {
          throw new ToolBrokerError({
            code: 'PROVIDER_REQUEST_FAILED',
            error_class: failure.code,
            message: failure.message,
            retryable: false,
            provider: SARA_INTERNAL_PROVIDER,
            entity: SARA_PUBLIC_WEB_ENTITY,
            safe_details: {
              capability_id: SARA_PUBLIC_WEB_CAPABILITY_ID,
              failure_code: failure.code,
              provider_failure: failure.provider_failure,
              message_key: failure.message_key,
              message_params: failure.message_params,
              attempts: failure.attempts,
            },
          })
        }
        if (error instanceof SearchError) {
          const unavailable = error.code === 'SEARCH_UNAVAILABLE'
          const undetermined = error.code === 'SEARCH_READINESS_UNDETERMINED'
          throw new ToolBrokerError({
            code: unavailable ? 'CONNECTOR_UNAVAILABLE' : 'PROVIDER_REQUEST_FAILED',
            message: unavailable
              ? 'Public web search is unavailable.'
              : undetermined
                ? 'Public web search availability could not be verified.'
                : 'Public web search failed.',
            retryable: !unavailable,
          })
        }
        throw new ToolBrokerError({
          code: 'PROVIDER_REQUEST_FAILED',
          message: 'Public web search failed.',
          retryable: true,
        })
      }
      input.signal.throwIfAborted()
      const records = result.results.map((item) => ({
        ref: `web_source:${createHash('sha256').update(item.url).digest('hex').slice(0, 24)}`,
        entity: SARA_PUBLIC_WEB_ENTITY,
        title: item.title,
        url: item.url,
        snippet: item.snippet,
        published_at: item.published ?? null,
        source: webSourceLabel(item.url),
        search_scope: item.search_scope,
        search_country: item.search_country,
      }))
      return {
        status: 'partial',
        locale: result.locale,
        search_passes: result.search_passes,
        records,
        source_refs: [...new Set(result.results.map((item) => item.url))].slice(0, 20),
        limitations: [
          'Public search returned a bounded provider result page; whole-web completeness and negative claims are unavailable.',
        ],
        complete_for_request: false,
        returned_count: records.length,
        examined_count: records.length,
        omitted_count: 0,
        has_more: false,
        negative_claims_allowed: false,
        effective_query_terms: [input.intent.query!],
        dropped_query_terms: [],
        order_by: 'relevance',
        candidate_pool_limit: input.intent.count ?? 5,
      }
    }

    const page = await this.gateway.readPage(
      {
        url: input.intent.url!,
        max_chars: input.intent.max_chars,
        include_links: input.intent.include_links,
        render_mode: input.intent.render_mode,
        cursor: input.intent.cursor,
        section: input.intent.section,
        section_occurrence: input.intent.section_occurrence,
      },
      {
        tenantId: input.tenantId,
        userId: input.requestedBy ?? null,
      }
    )
    input.signal.throwIfAborted()
    if (page.status === 'error') {
      throw new ToolBrokerError({
        code:
          page.error_code === 'URL_BLOCKED'
            ? 'RESOURCE_UNAVAILABLE'
            : page.error_code === 'INVALID_CURSOR' || page.error_code === 'SECTION_NOT_FOUND'
              ? 'INVALID_ARGUMENT'
              : 'PROVIDER_REQUEST_FAILED',
        message: page.message,
        retryable: page.retryable,
        provider: SARA_INTERNAL_PROVIDER,
        entity: input.intent.entity,
        field: page.error_code === 'INVALID_CURSOR' ? 'cursor' : page.error_code === 'SECTION_NOT_FOUND' ? 'section' : undefined,
        safe_details: { error_code: page.error_code },
      })
    }

    const continuationToken = typeof page.cursor === 'string' && page.cursor ? page.cursor : null
    const sourceClaimsMore =
      page.warnings.includes('response_truncated') || page.warnings.includes('text_truncated')
    const continued = typeof input.intent.cursor === 'string' && input.intent.cursor.length > 0
    const complete = !sourceClaimsMore && !continuationToken && !continued && !page.section
    return {
      status: complete ? 'success' : 'partial',
      records: [
        {
          ref: `web_source:${createHash('sha256').update(page.final_url).digest('hex').slice(0, 24)}`,
          provider: SARA_INTERNAL_PROVIDER,
          entity: SARA_PUBLIC_WEB_ENTITY,
          title: page.title,
          url: page.final_url,
          text: page.text,
          content_type: page.content_type,
          metadata: page.metadata,
          links: page.links,
          warnings: page.warnings,
          ...(page.section ? { section: page.section, coverage: page.coverage } : {}),
        },
      ],
      source_refs: [page.final_url],
      limitations: page.section
        ? ['This result starts at the selected section, not at the page beginning. The disclosed character range and section matches describe the exact portion read; no unread prefix is claimed as covered.']
        : complete
        ? []
        : continued && !sourceClaimsMore
          ? ['This result is a continued range of the selected public page, not the whole page.']
          : ['The selected public page was truncated during bounded reading.'],
      complete_for_request: complete,
      returned_count: 1,
      examined_count: 1,
      omitted_count: 0,
      has_more: continuationToken !== null || sourceClaimsMore,
      negative_claims_allowed: false,
      effective_query_terms: [page.final_url],
      dropped_query_terms: [],
      order_by: 'direct_url',
      candidate_pool_limit: 1,
      ...(continuationToken ? { continuation: { supported: true, token: continuationToken } } : {}),
    }
  }
}

/**
 * Runs an email read and turns a mailbox-scope refusal into the typed execution-context error.
 *
 * `EmailMailboxScopeError` means the acting user could not be scoped to (absent or malformed), so
 * nothing was read. Matched by name, not class: the gateway module stays off this module's value
 * imports so the provider hot path never loads it.
 */
async function mailboxScoped<T>(entity: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof Error && error.name === 'EmailMailboxScopeError') {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'Email reads require an authenticated user to scope the mailbox to.',
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity,
      })
    }
    throw error
  }
}

function productionDocumentGateway(db: unknown): () => Promise<ToolBrokerInternalDocumentGateway> {
  let cached: Promise<ToolBrokerInternalDocumentGateway> | null = null
  return () => {
    cached ??= Promise.all([
      import('../../services/read-adapters/WorkspaceDocumentReadGateway'),
      import('../../ai-employees/canonical/tools/executor/sourceDetailTools'),
      import('../../services/read-adapters/DocumentReadAdapter'),
    ]).then(([{ WorkspaceDocumentReadGateway }, { resolveAssetAccess }, { DocumentReadAdapter }]) => {
      const service = new WorkspaceDocumentReadGateway(db as Kysely<Database>)
      return {
        list: async (request: ListAssetsInput, actor: Pick<ToolBrokerInternalExecutionInput, 'requestedBy' | 'chatThreadId'>) => {
          if (!actor.requestedBy) throw new ToolBrokerError({ code: 'AUTHORIZATION_DENIED', message: 'Document access requires an authenticated actor.' })
          const access = await resolveAssetAccess({ db: db as never, input: {
            tenantId: request.tenant_id, userId: actor.requestedBy,
            runtime: { chatThreadId: actor.chatThreadId },
          } })
          // Retain the canonical actor/shared-thread mailbox decision before scope and pagination.
          const adapter = new DocumentReadAdapter({
            recency: service.recency.bind(service),
            detail: service.detail.bind(service),
            enumeration: async input => {
              const page = await service.discovery(input, { query: request.search, mailboxAccess: access })
              // This capability is metadata-only. Strip file contents before the shared byte pager,
              // retaining every related preview/provenance field and the original literal counts.
              const records = page.records.map(value => documentPreview(value))
              if (records.some(value => value === null)) throw new ToolBrokerError({
                code: 'RESOURCE_UNAVAILABLE', message: 'The canonical document read model returned an invalid preview.',
                retryable: true, provider: SARA_INTERNAL_PROVIDER, entity: SARA_DOCUMENT_RETRIEVAL_ENTITY,
              })
              return { ...page, records: records as unknown as Array<Record<string, unknown>> }
            },
          })
          const result = await adapter.read({
            domain: 'document', tenantId: request.tenant_id, userId: actor.requestedBy,
            answerContract: 'list', readMode: 'enumeration', count: request.limit ?? 25,
            filters: { status: 'all' }, cursor: request.cursor, question: request.search,
          })
          return { items: result.records, next_cursor: result.meta.continuation.token, read_adapter_meta: result.meta }
        },
      }
    })
    return cached
  }
}

function workspaceReadInvalid(intent: ToolBrokerIntent, message: string, field: string): never {
  throw new ToolBrokerError({
    code: 'INVALID_ARGUMENT',
    message,
    retryable: false,
    provider: SARA_INTERNAL_PROVIDER,
    entity: intent.entity,
    field,
  })
}

/**
 * Name one model-visible schema field only when the comparison identifies exactly one accepted
 * substitution and that substitution has one unambiguous field on `workspace_read`.
 *
 * The complete comparison remains in `safe_details`. A multi-dimensional or adjacent change has
 * no honest single field, and `ToolBrokerError` represents that as its existing `null` value.
 */
function emailQueryDimensionErrorField(
  comparison: EmailQueryDimensionsComparisonV1
): string | undefined {
  if (comparison.changed_dimensions.length !== 1 || comparison.substitutions.length !== 1) {
    return undefined
  }

  switch (comparison.substitutions[0]) {
    case 'recipient_to_sender':
    case 'any_to_sender':
      return comparison.changed_dimensions[0] === 'participant_role'
        ? 'participants[].role'
        : undefined
    case 'received_to_sent':
      return comparison.changed_dimensions[0] === 'direction' ? 'direction' : undefined
    case 'mailbox_to_participant':
      return comparison.changed_dimensions[0] === 'subject' ? 'participants' : undefined
  }
}

/** Thin AWC v0: validate, resolve one server registry entry, execute, and transport its envelope. */
export class WorkspaceReadInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = WORKSPACE_READ_CAPABILITY_ID
  readonly capability_version = WORKSPACE_READ_CAPABILITY_VERSION
  readonly entity = WORKSPACE_READ_ENTITY
  readonly resource = WORKSPACE_READ_RESOURCE

  constructor(
    private readonly registry: ReadAdapterRegistry,
    private readonly recoveryGateway?: () => Promise<ToolBrokerInternalAtomicContextGateway>
  ) {}

  canHandle(intent: ToolBrokerIntent): boolean {
    if (intent.operation !== 'read') return false
    const requested = requestedCapabilityId(intent)
    return requested === WORKSPACE_READ_CAPABILITY_ID
  }

  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    if (intent.operation !== 'read') {
      return workspaceReadInvalid(intent, 'workspace.read is read-only.', 'operation')
    }
    const workspace = intent.workspace
    if (!workspace || typeof workspace !== 'object') {
      // The only way to arrive here is `connected_system_read(capability_id='workspace.read')`: the
      // native `workspace_read` tool builds this intent server-side and always carries the typed
      // request. `toolBrokerReadSchema` is `.strict()` and has no `workspace` property, so there is
      // no argument the model can construct that gets through this door - it is a painted one. The
      // generic "requires the typed workspace request" reading made that look like a fixable
      // argument error; naming the tool that does work turns a dead end into one round trip.
      return workspaceReadInvalid(
        intent,
        'workspace.read is not addressable through connected_system_read. Use the native workspace_read ' +
          `tool: workspace_read(domain=${WORKSPACE_READ_DOMAINS.join('|')}, ` +
          'answer_contract=fact|list|aggregate|verify|relationship|explain|research, ' +
          'question=<complete user question>).',
        'capability_id'
      )
    }
    if (!isWorkspaceReadDomain(workspace.domain)) {
      // The enum is what the model was shown, so naming the registered domains here is the same
      // list it already has. Discovery by typed error costs one round trip and teaches the contract.
      return workspaceReadInvalid(
        intent,
        `workspace_read domain must be one of: ${WORKSPACE_READ_DOMAINS.join(', ')}.`,
        'domain'
      )
    }
    if (!Object.prototype.hasOwnProperty.call(this.registry, workspace.domain)) {
      // Unreachable while the registry is typed exhaustively over the same enum; kept as a belt,
      // and it reports version skew rather than pretending the domain does not exist.
      return workspaceReadInvalid(
        intent,
        `No workspace Read Adapter is registered for domain '${workspace.domain}'.`,
        'domain'
      )
    }
    if (intent.result_level !== 'preview') {
      return workspaceReadInvalid(
        intent,
        "workspace.read supports result_level 'preview'.",
        'result_level'
      )
    }
    workspaceReferenceSelectors(workspace)
    const inventoryRead = workspace.domain === 'document' && workspace.document_projection === 'filename_inventory'
    if (inventoryRead && workspace.inventory_page_size !== undefined && workspace.count !== undefined &&
        workspace.inventory_page_size !== workspace.count) {
      return workspaceReadInvalid(intent, 'inventory_page_size must equal count when both are supplied.', 'inventory_page_size')
    }
    const count = workspace.count ?? (inventoryRead
      ? workspace.inventory_page_size ?? DOCUMENT_INVENTORY_PAGE_SIZE
      : workspaceReadDefaultCount(workspace.answer_contract))
    const maxCount = inventoryRead ? DOCUMENT_INVENTORY_PAGE_SIZE : WORKSPACE_READ_MAX_COUNT
    if (
      !Number.isInteger(count) ||
      count < WORKSPACE_READ_MIN_COUNT ||
      count > maxCount
    ) {
      return workspaceReadInvalid(
        intent,
        `workspace_read count must be between ${WORKSPACE_READ_MIN_COUNT} and ${maxCount}.`,
        'count'
      )
    }
    /*
     * A count the caller never sent is not carried into the typed request.
     * `toWorkspaceReadAdapterInput` applies the answer-contract default a step later. Keeping the
     * caller count absent also lets the knowledge page tell
     * "the model asked for 20" from "nobody asked for anything" and return the whole page for the
     * second, instead of silently answering 20 of 147 as though that were everything.
     */
    const narrowed = workspace.count !== undefined
    return {
      ...intent,
      provider: SARA_INTERNAL_PROVIDER,
      entity: WORKSPACE_READ_ENTITY,
      mode: 'read',
      workspace: narrowed ? { ...workspace, count } : { ...workspace },
      // Left unset for an un-narrowed knowledge read, so `coverage.requested_count` falls back to
      // what was actually returned rather than publishing a default nobody requested.
      count: narrowed || workspace.domain !== 'knowledge' ? count : undefined,
      question: workspace.question ?? intent.question,
      coverage_goal: 'bounded',
    }
  }

  readAvailability(snapshot: unknown): { available: boolean; unavailable_reason: string | null } {
    const card = (snapshot as { workspace_read?: unknown } | null | undefined)?.workspace_read
    if (!card || typeof card !== 'object') {
      return {
        available: false,
        unavailable_reason: 'The captured capability graph does not describe workspace.read.',
      }
    }
    const typed = card as { available?: unknown; unavailable_reason?: unknown }
    return {
      available: typed.available === true,
      unavailable_reason:
        typeof typed.unavailable_reason === 'string' ? typed.unavailable_reason : null,
    }
  }

  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    if (!input.requestedBy) {
      return workspaceReadInvalid(
        input.intent,
        'workspace.read requires the authenticated workspace user.',
        'requested_by'
      )
    }
    input.signal.throwIfAborted()
    const workspace = input.intent.workspace
    if (!workspace) {
      return workspaceReadInvalid(
        input.intent,
        'workspace.read requires the typed workspace request.',
        'workspace'
      )
    }
    if (workspaceReferenceSelectors(workspace)) {
      return executeWorkspaceReferenceList(input, child => this.execute(child))
    }
    if ('record_ref' in workspace && typeof workspace.record_ref === 'string' && (workspace.record_ref.startsWith('chat_read_result:') ||
        workspace.record_ref.startsWith('chat_context_result:'))) {
      const compact = workspace.record_ref.startsWith('chat_read_result:before:')
      if (workspace.domain !== 'knowledge' || workspace.read_mode !== 'object' && !(compact && workspace.read_mode === 'search')) {
        return workspaceReadInvalid(input.intent, 'Use domain knowledge and read_mode object with the supplied record_ref.', 'record_ref')
      }
      return this.recoverReadResult(input, workspace.record_ref)
    }
    let result
    try {
      const adapterInput = toWorkspaceReadAdapterInput({
        workspace,
        tenantId: input.tenantId,
        userId: input.requestedBy!,
        chatThreadId: input.chatThreadId,
        signal: input.signal,
        documentResultTimeZone: (input.intent as ToolBrokerIntent & { document_result_time_zone?: string }).document_result_time_zone,
        documentExpectedVersionId: (input.intent as ToolBrokerIntent & { document_expected_version_id?: string }).document_expected_version_id,
        documentDataQuery: (input.intent as ToolBrokerIntent & { document_data_query?: DocumentDataQuery }).document_data_query,
        sdkCollectionRead: input.intent.sdk_collection_read,
      })
      if (adapterInput.domain === 'current_state' && adapterInput.readMode === 'open_and_new') {
        adapterInput.reportCurrentStatePart = input.reportCurrentStatePart
      }
      if (workspace.domain === 'knowledge') {
        const threadId = (input.intent as ToolBrokerIntent & { open_work_chat_thread_id?: string }).open_work_chat_thread_id
        if (threadId && threadId === input.chatThreadId) Object.assign(adapterInput, { openWorkChatThreadId: threadId })
        if (input.workspaceReadDeadline?.retainedCursor)
          Object.assign(adapterInput, { retainedKnowledgeCursor: input.workspaceReadDeadline.retainedCursor })
      }
      // A program hands its pages on under its own, smaller budget and keeps the small knowledge page.
      if ((['email', 'current_state', 'board'].includes(workspace.domain) ||
          (workspace.domain === 'knowledge' && !input.intent.sdk_collection_read)) && input.resultFits) {
        Object.assign(adapterInput, { resultFits: (candidate: ReadAdapterResult<unknown>) =>
          input.resultFits!(this.projectResult(candidate, input.intent)) })
      }
      if (adapterInput.domain === 'email' && input.deliveredMail) adapterInput.deliveredMail = input.deliveredMail
      if (adapterInput.domain === 'chat' && input.deliveredMail) adapterInput.deliveredChats = input.deliveredMail
      if ((workspace.domain === 'document' || adapterInput.domain === 'current_state' && adapterInput.readMode === 'changes_digest') &&
          (input.intent as ToolBrokerIntent & { document_mail_access_disabled?: boolean }).document_mail_access_disabled === true) {
        Object.assign(adapterInput, { mailboxAccess: { tenantId: input.tenantId,
          mailboxOwnerUserId: input.requestedBy, hasActiveMailbox: false, sharedThreadMailAccessDisabled: true } })
      }
      if (adapterInput.domain === 'calendar' || adapterInput.domain === 'lagebild' || adapterInput.domain === 'contact' || adapterInput.domain === 'current_state' && adapterInput.readMode === 'changes_digest') adapterInput.contextAccess = input.intent.calendar_context_access
      const deadline = input.workspaceReadDeadline
      const deadlineToken = deadline?.pending ? deadline.resumeToken : input.brokerRunId
      result = await mailboxScoped(workspace.domain, () =>
        readWorkspaceDomain(
          this.registry,
          adapterInput,
          {
            timeoutMs: metadataMap.workspace_read.timeout_ms,
            ...(deadline && deadlineToken ? { deadlineContinuation: {
              token: deadlineToken,
              pending: deadline.pending,
              restarting: Boolean(deadline.resumeToken && !deadline.pending &&
                !(adapterInput.domain === 'knowledge' && adapterInput.rankQuestion && adapterInput.cursor)),
              retain: read => deadline.retain(deadlineToken, read),
            } } : {}),
          }
        )
      )
    } catch (error) {
      if (!(error instanceof ReadAdapterRequestError)) throw error
      if (error instanceof ReadCursorStaleError) {
        // A refused continuation is one typed failure with one recovery: drop the named token and
        // read again. The reason is a closed vocabulary and never echoes what the token carried.
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: error.message,
          retryable: false,
          provider: SARA_INTERNAL_PROVIDER,
          entity: workspace.domain,
          field: error.field,
          error_class: 'STALE_CURSOR',
          safe_details: {
            error_code: 'STALE_CURSOR',
            reason: error.reason,
            restart_required: true,
          },
        })
      }
      const emailQueryDimensionComparison = error.email_query_dimension_comparison
      const field = emailQueryDimensionComparison
        ? emailQueryDimensionErrorField(emailQueryDimensionComparison)
        : undefined
      throw new ToolBrokerError({
        code: error.code === 'not_found' || error.code === 'unavailable' ? 'RESOURCE_UNAVAILABLE' : 'INVALID_ARGUMENT',
        message: error.message,
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: workspace.domain,
        ...(field ? { field } : {}),
        ...(emailQueryDimensionComparison
          ? {
              safe_details: {
                email_query_dimension_comparison: emailQueryDimensionComparison,
              },
            }
          : {}),
      })
    }
    input.signal.throwIfAborted()
    return this.projectResult(result, input.intent)
  }

  /** One projection is shared by byte planning and the actual Broker execution. */
  private projectResult(result: ReadAdapterResult<unknown>, intent: ToolBrokerIntent): ToolBrokerInternalExecution {
    const records = result.records
    const historical = result.meta.query_shape === 'knowledge.historical_search' ||
      result.meta.query_shape === 'knowledge.historical_record'
    const historicalDates = historical
      ? records.map(record => {
          const row = record as Record<string, unknown>
          const standDate = typeof row.stand === 'string'
            ? /^Stand (\d{4}-\d{2}-\d{2})$/.exec(row.stand)?.[1]
            : undefined
          return documentDate(row.as_of) ?? documentDate(standDate)
        }).filter((date): date is string => date !== null).sort()
      : []
    return {
      status:
        result.meta.coverage.complete_for_request &&
        result.meta.answerability.answerability === 'AUTHORITATIVE'
          ? 'success'
          : 'partial',
      records,
      source_refs: result.meta.source_refs,
      limitations: result.meta.limitations,
      complete_for_request: result.meta.coverage.complete_for_request,
      returned_count: result.meta.coverage.returned_count,
      examined_count: result.meta.coverage.examined_count,
      omitted_count: result.meta.coverage.omitted_count ?? Math.max(
        0,
        result.meta.coverage.examined_count - result.meta.coverage.returned_count
      ),
      has_more: result.meta.coverage.has_more,
      negative_claims_allowed: result.meta.coverage.negative_claims_allowed,
      effective_query_terms: [],
      dropped_query_terms: [],
      order_by: historical
        ? 'match_strength,lexical_rank,generated_at,record_id'
        : result.meta.query_shape,
      ...(historical ? {
        semantic_sort: {
          field: 'match_strength,lexical_rank,generated_at,record_id',
          direction: 'desc' as const,
        },
      } : {}),
      // Absent for an un-narrowed knowledge read: the pool it walked is the page it returned.
      candidate_pool_limit: intent.count ?? result.meta.coverage.returned_count,
      provider_sort_expression: historical
        ? 'match_strength DESC, lexical_rank DESC, generated_at DESC, record_id DESC'
        : result.meta.query_shape,
      source_mode: historical ? 'synced' : 'live',
      ...(historical ? { freshness_status: historicalDates.length ? 'stale' as const : 'unknown' as const,
        source_updated_at: historicalDates.at(-1) ?? null } : {}),
      read_adapter_meta: result.meta,
    }
  }

  private async recoverReadResult(input: ToolBrokerInternalExecutionInput, recordRef: string): Promise<ToolBrokerInternalExecution> {
    if (recordRef.startsWith('chat_read_result:before:') && input.agentSessionRunId && input.requestedBy && input.compactReader) {
      const turn = await input.compactReader(input, recordRef)
      input.signal.throwIfAborted()
      if (turn) return turn
    }
    if (recordRef.startsWith('chat_read_result:before:')) {
      return workspaceReadInvalid(input.intent, 'No compact is available here. Use the visible conversation or the ordinary authorized knowledge search.', 'record_ref')
    }
    const reference = parseChatResultReference(recordRef)
    if (!reference || !input.agentSessionRunId || !input.requestedBy || !this.recoveryGateway) {
      return workspaceReadInvalid(input.intent, 'Read-result recovery requires its exact reference and current authenticated Chat run.', 'record_ref')
    }
    const gateway = await this.recoveryGateway()
    if (reference.kind === 'read' ? !gateway.recoverReadResult : !gateway.recoverContextResult) {
      return workspaceReadInvalid(input.intent, 'Read-result recovery is unavailable for this workspace reader.', 'record_ref')
    }
    const scope = { tenant_id: input.tenantId, user_id: input.requestedBy,
      agent_session_run_id: input.agentSessionRunId, signal: input.signal }
    const recovered = reference.kind === 'read'
      ? await gateway.recoverReadResult!({ ...scope, step_id: reference.stepId,
        ...(reference.hash ? { original_hash: reference.hash } : {}) })
      : await gateway.recoverContextResult!({ ...scope, block_id: reference.blockId, original_hash: reference.hash })
    input.signal.throwIfAborted()
    if (!recovered) return workspaceReadInvalid(input.intent, 'Read result is unavailable or no longer authorized.', 'record_ref')
    if ('unavailable' in recovered) {
      const changed = recovered.unavailable === 'source_changed'
      return {
        status: 'partial',
        records: [{ ref: recordRef!,
          status: changed ? 'source_result_changed' : 'permission_unconfirmed',
          ...(recovered.reason ? { reason_code: recovered.reason } : {}),
          message: changed
            ? 'The current canonical read differs from the stored source result. The stored result is withheld; read the source again and use the current result.'
            : 'Current permission for the stored source result could not be confirmed. The stored result is withheld.' }],
        source_refs: [], limitations: [changed
          ? 'The exact stored source result no longer matches the current canonical read.'
          : 'Current source permission could not be confirmed for this stored read.'],
        complete_for_request: false, returned_count: 0, examined_count: 1, omitted_count: 1,
        has_more: false, negative_claims_allowed: false, effective_query_terms: [], dropped_query_terms: [],
        order_by: 'exact_chat_read_result', candidate_pool_limit: 1, source_mode: 'live',
      }
    }
    const historical = recovered.historical_snapshot === true
    const snapshot = recovered.stored_at !== undefined ? recovered : null
    return {
      status: 'success', records: [{ ref: recordRef!,
        ...('tool_call_id' in recovered ? { tool_call_id: recovered.tool_call_id } : {}),
        tool_result: recovered.tool_result, payload: recovered.request,
        ...(historical ? { historical_snapshot: true, instruction_authority: false } : {}),
        ...(snapshot ? { stored_at: snapshot.stored_at,
          ...(snapshot.source_changed_since ? { source_changed_since: true } : {}), current_reread: snapshot.current_reread } : {}) }],
      source_refs: [], limitations: snapshot
        ? [`Stored at ${snapshot.stored_at}${snapshot.source_changed_since ? '; at least one source changed since.' : '. Exact historical snapshot authorized against current source policy.'} Current version: repeat ${snapshot.current_reread.tool} with the stored request (payload).`]
        : historical ? ['Exact historical snapshot, authorized against current source policy; it does not establish current inventory completeness or a new provider read.'] : [],
      // The requested historical receipt is complete; its ORIGINAL business coverage remains
      // inside tool_result and never becomes current-inventory completeness.
      complete_for_request: true, returned_count: 1,
      examined_count: 1, omitted_count: 0, has_more: false, negative_claims_allowed: false,
      effective_query_terms: [], dropped_query_terms: [], order_by: 'exact_chat_read_result',
      candidate_pool_limit: 1, source_mode: historical ? 'synced' : 'live',
    }
  }
}

export async function resolveCanonicalAgentRecoveryThread(
  db: import('kysely').Kysely<import('../../config/database').Database>,
  input: { tenant_id: string; user_id: string; agent_session_run_id: string }
): Promise<string | null> {
  const run = await agentSessionRepository.getBrokerRecoveryThreadBinding({ tenantId: input.tenant_id, ...( db.isTransaction ? { trx: db as never } : {}) }, input)
  return run && run.thread_id === run.turn_thread_id ? run.thread_id : null
}

function logChatReadRecoveryRefusal(kind: 'read_result' | 'context_result', reason: string): void {
  // Only closed reason literals reach this logger; never errors, content, source refs or UUIDs.
  console.info('[Chat read reopen]', { event: 'refused', kind, reason })
}

function productionAtomicContextGateway(
  db: unknown
): () => Promise<ToolBrokerInternalAtomicContextGateway> {
  let cached: Promise<ToolBrokerInternalAtomicContextGateway> | null = null
  return () => {
    cached ??= import('../../services/atomic-units/AtomicUnitProductionRuntime').then((module) => {
      const runtime = module.getAtomicUnitProductionRuntime(db as never, undefined, { ignoreHistoryWindow: true })
      return {
        execute: (input, options) => runtime.contextRead.execute(input, options),
        recoverReadResult: async (input) => {
          const database = db as Kysely<Database>
          const refuse = (reason: string) => { logChatReadRecoveryRefusal('read_result', reason); return null }
          const permissionUnconfirmed = (reason: string) => {
            logChatReadRecoveryRefusal('read_result', reason)
            return { unavailable: 'permission_unconfirmed' as const, reason }
          }
          const threadId = await resolveCanonicalAgentRecoveryThread(database, input)
          if (!threadId) return refuse('current_chat_authority_unconfirmed')
          const current = await agentSessionRepository.getBrokerRecoveryCurrentSession({ tenantId: input.tenant_id, ...( database.isTransaction ? { trx: database as never } : {}) }, input.agent_session_run_id)
          if (!current || current.thread_id !== threadId) return refuse('current_session_unconfirmed')
          const step = await agentSessionRepository.getBrokerRecoverableReadStep({ tenantId: input.tenant_id, ...( database.isTransaction ? { trx: database as never } : {}) }, { step_id: input.step_id, tenant_id: input.tenant_id, sessionId: current.session_id, threadId, userId: input.user_id })
          const stored = step?.result_json && typeof step.result_json === 'object' && !Array.isArray(step.result_json)
            ? step.result_json as Record<string, unknown> : null
          if (step) {
            const { authorizeCompactedToolReceipt, compactedToolReceipt, isChatBoundToolResult } =
              await import('../../services/chat/ChatCompactedToolResultAuthority')
            const candidate = compactedToolReceipt(step.tool_key, step.result_json, step.result_status, step.id)
            if (candidate) {
              if (typeof step.tool_call_id !== 'string' ||
                  input.original_hash !== undefined &&
                    createHash('sha256').update(candidate.raw).digest('hex') !== input.original_hash)
                return refuse('stored_result_unconfirmed')
              try {
                const authorized = await authorizeCompactedToolReceipt(database, {
                  tenantId: input.tenant_id, userId: input.user_id, threadId, sessionId: current.session_id,
                }, candidate, step.normalized_input_json ?? step.input_json)
                if (!authorized) return permissionUnconfirmed('stored_source_proof_unconfirmed')
                return { tool_result: candidate.receipt, request: {}, tool_call_id: step.tool_call_id,
                  historical_snapshot: true as const }
              } catch (error) {
                if (input.signal.aborted) throw error
                return permissionUnconfirmed('stored_source_proof_error')
              }
            }
            if (isChatBoundToolResult(step.tool_key, step.result_status)) return refuse('stored_result_unconfirmed')
          }
          const writeReceipt = step?.tool_key === 'memory_commit' || step?.tool_key === 'chat_message_create'
          // Older writers stored either a nested receipt object or the receipt as result_json
          // itself. Use the same serialization as the issued handle; ordinary reads keep their
          // original string bytes and their existing source-authority checks below.
          const originalWriteReceipt = writeReceipt ? stored?.tool_result ?? step?.result_json : undefined
          const rawText = writeReceipt
            ? typeof originalWriteReceipt === 'string' ? originalWriteReceipt : JSON.stringify(originalWriteReceipt)
            : stored?.tool_result
          if (!step || typeof step.tool_call_id !== 'string' || typeof rawText !== 'string' ||
              input.original_hash !== undefined &&
                createHash('sha256').update(rawText).digest('hex') !== input.original_hash) return refuse('stored_result_unconfirmed')
          if (writeReceipt) {
            // The repository binds these successful receipts to the same private session and
            // thread owner and enabled source turn/output. This explicit read never repeats
            // the write or treats its receipt as current source authority.
            let request: unknown = step.normalized_input_json ?? step.input_json
            if (typeof request === 'string') {
              try { request = JSON.parse(request) } catch { return refuse('stored_result_shape_unconfirmed') }
            }
            if (!request || typeof request !== 'object' || Array.isArray(request)) return refuse('stored_result_shape_unconfirmed')
            if (step.tool_key === 'memory_commit') {
              try {
                const { authorizeStoredStep } = await import('../../services/chat/ChatCompactedToolResultAuthority')
                const authorized = await authorizeStoredStep(database, {
                  tenantId: input.tenant_id, userId: input.user_id, threadId, sessionId: current.session_id,
                }, step.tool_key, step.result_status, { tool_result: originalWriteReceipt }, request as Record<string, unknown>, step.id)
                if (!authorized) return permissionUnconfirmed('stored_source_proof_unconfirmed')
              } catch (error) {
                if (input.signal.aborted) throw error
                return permissionUnconfirmed('stored_source_proof_error')
              }
            }
            return { tool_result: originalWriteReceipt, request: request as Record<string, unknown>,
              tool_call_id: step.tool_call_id, historical_snapshot: true as const }
          }
          const parseExactJson = (text: string): unknown | null => {
            for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/gu)) {
              if (token[1] !== undefined && JSON.stringify(Number(token[1])) !== token[1]) return null
            }
            try {
              const value = JSON.parse(text)
              const compactTokens = text.replace(/("(?:\\.|[^"\\])*")|\s+/gu, (whole, quoted: string | undefined) => quoted ?? '')
              return JSON.stringify(value) === compactTokens ? value : null
            } catch { return null }
          }
          let original: unknown
          let request: unknown = step.normalized_input_json ?? step.input_json
          try {
            original = parseExactJson(rawText)
            if (typeof request === 'string') request = parseExactJson(request)
          } catch { return refuse('stored_result_shape_unconfirmed') }
          if (!original || typeof original !== 'object' || Array.isArray(original) ||
              !request || typeof request !== 'object' || Array.isArray(request)) return refuse('stored_result_shape_unconfirmed')
          if (step.tool_key === 'workspace_read') {
            const storedRequest = request as Record<string, unknown>
            const transcript = storedChatTranscriptRead(original, storedRequest)
            if (transcript !== undefined) {
              if (!transcript) return permissionUnconfirmed('stored_chat_transcript_shape_unconfirmed')
              try {
                const rows = await new ChatReadGatewayService(database).readSourceTitleMetadata({
                  tenantId: input.tenant_id, userId: input.user_id, includeThreadId: true, signal: input.signal,
                  recordRefs: [...new Set(transcript.pages.flatMap(page => page.messageRefs))],
                })
                const sourceThreads = new Map(rows.map(row => [row.ref, row.thread_id]))
                if (!transcript.pages.every(page => page.messageRefs.every(ref => sourceThreads.get(ref) === page.threadId))) {
                  return permissionUnconfirmed('stored_chat_transcript_source_unconfirmed')
                }
              } catch (error) {
                if (input.signal.aborted) throw error
                return permissionUnconfirmed('stored_source_proof_error')
              }
              return { tool_result: original, request: storedRequest, tool_call_id: step.tool_call_id,
                historical_snapshot: true as const, stored_at: step.created_at.toISOString(),
                current_reread: { tool: step.tool_key, arguments: storedRequest } }
            }
          }
          const { authorizeStoredObjectWikiRead, authorizeStoredReadResultSources, prepareReadSummaryProof,
            readSummaryHash, validateReadSummaryProofs } = await import('../../ai-employees/canonical/runtime/readWorkingSummary')
          const scope = { tenantId: input.tenant_id, userId: input.user_id, threadId, sessionId: current.session_id }
          const leaf = { wrapper: {}, tool: step.tool_key, id: step.tool_call_id,
            request: request as Record<string, unknown>, original }
          let genericAuthorized = false
          try {
            const proof = await prepareReadSummaryProof(database, scope, step.run_id, leaf)
            genericAuthorized = Boolean(proof && (await validateReadSummaryProofs(database, scope, [proof])).has(proof.id))
          } catch (error) {
            if (input.signal.aborted) throw error
            logChatReadRecoveryRefusal('read_result', 'stored_source_proof_error')
          }
          if (step.tool_key === 'workspace_read' && await authorizeStoredObjectWikiRead(database, scope, original)) {
            return { tool_result: original, request: request as Record<string, unknown>,
              tool_call_id: step.tool_call_id, historical_snapshot: true as const }
          }
          if (genericAuthorized) {
            return { tool_result: original, request: request as Record<string, unknown>, tool_call_id: step.tool_call_id }
          }
          const originalEnvelope = original as Record<string, any>
          const oldResult = originalEnvelope.result
          if (step.tool_key === 'workspace_read' && oldResult?.read_adapter_meta?.query_shape === 'knowledge.object_page' &&
              oldResult.read_adapter_meta.authority?.source_of_truth === 'object-wiki-projection') {
            // This receipt has its own historical projection/source authorizer above. A denied
            // proof never falls back to a source check or expiring cursor equality.
            return permissionUnconfirmed('stored_wiki_source_unconfirmed')
          }
          let sourcesAuthorized: boolean | null = false
          try {
            sourcesAuthorized = await authorizeStoredReadResultSources(database, scope, leaf)
          } catch (error) {
            if (input.signal.aborted) throw error
            logChatReadRecoveryRefusal('read_result', 'stored_source_proof_error')
          }
          if (sourcesAuthorized) {
            return { tool_result: original, request: leaf.request, tool_call_id: step.tool_call_id,
              historical_snapshot: true as const, stored_at: step.created_at.toISOString(), source_changed_since: true as const,
              current_reread: { tool: step.tool_key, arguments: leaf.request } }
          }
          if (step.tool_key !== 'workspace_read') return refuse('stored_source_proof_unconfirmed')
          if (sourcesAuthorized === false) return permissionUnconfirmed('stored_source_proof_unconfirmed')

          const oldIntent = oldResult && typeof oldResult === 'object' ? oldResult.intent : null
          const storedWorkspace = request as Record<string, unknown>
          const workspace = storedWorkspace.workspace && typeof storedWorkspace.workspace === 'object'
            ? storedWorkspace.workspace as Record<string, unknown> : storedWorkspace
          const domain = workspace.domain
          if (typeof domain !== 'string' || !isWorkspaceReadDomain(domain)) return refuse('unsupported_workspace_domain')
          if (!oldResult || typeof oldResult !== 'object' || !oldIntent || typeof oldIntent !== 'object' ||
              typeof originalEnvelope.trace_id !== 'string' || !originalEnvelope.capability ||
              typeof originalEnvelope.capability.adapter_id !== 'string' ||
              typeof originalEnvelope.capability.adapter_version !== 'string') {
            return permissionUnconfirmed('canonical_snapshot_shape_unconfirmed')
          }
          const replayWorkspace: Record<string, unknown> = { ...workspace }
          const coverageGoal = typeof replayWorkspace.coverage_goal === 'string'
            ? replayWorkspace.coverage_goal : oldIntent.coverage_goal
          if (domain !== 'knowledge' && replayWorkspace.count === undefined &&
              Number.isSafeInteger(oldIntent.count) && oldIntent.count > 0) {
            replayWorkspace.count = oldIntent.count
          }
          try {
            const executor = new WorkspaceReadInternalExecutor(createDefaultReadAdapterRegistry(database))
            const intent = executor.validateIntent({
              operation: 'read', capability_id: WORKSPACE_READ_CAPABILITY_ID,
              entity: WORKSPACE_READ_ENTITY, mode: 'read', result_level: 'preview',
              coverage_goal: coverageGoal === 'exhaustive' || coverageGoal === 'sufficient' ? coverageGoal : 'bounded',
              workspace: replayWorkspace as any,
            })
            const execution = await executor.execute({ tenantId: input.tenant_id, requestedBy: input.user_id,
              agentSessionRunId: input.agent_session_run_id, chatThreadId: threadId, intent,
              traceId: originalEnvelope.trace_id, signal: input.signal })
            const localTimeZone = typeof oldResult.local_time_zone === 'string' ? oldResult.local_time_zone : null
            if (!localTimeZone) return permissionUnconfirmed('canonical_snapshot_time_zone_unconfirmed')
            const freshResultJson = JSON.stringify(withLocalTimeFields({ result: buildInternalReadResult({
              intent, execution, traceId: originalEnvelope.trace_id,
              adapter: { id: originalEnvelope.capability.adapter_id, version: originalEnvelope.capability.adapter_version },
              resource: WORKSPACE_READ_RESOURCE,
            }) }, localTimeZone).result)
            const freshResult = freshResultJson ? parseExactJson(freshResultJson) : null
            if (!freshResult || typeof freshResult !== 'object') return permissionUnconfirmed('canonical_result_shape_unconfirmed')
            const comparable = (value: unknown, path: readonly string[] = []): unknown => {
              if (Array.isArray(value)) return value.map((child, index) => comparable(child, [...path, String(index)]))
              if (!value || typeof value !== 'object') return value
              const copy: Record<string, unknown> = Object.create(null)
              for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
                if (path.length === 1 && path[0] === 'freshness' && key === 'fetched_at' && typeof child === 'string') continue
                if (path.length === 1 && path[0] === 'read_adapter_meta' && key === 'stage_timings' &&
                    child && typeof child === 'object') continue
                copy[key] = comparable(child, [...path, key])
              }
              return copy
            }
            if (readSummaryHash(comparable(oldResult)) === readSummaryHash(comparable(freshResult))) {
              return { tool_result: original, request: request as Record<string, unknown>, tool_call_id: step.tool_call_id }
            }
            logChatReadRecoveryRefusal('read_result', 'canonical_source_result_changed')
            return { unavailable: 'source_changed', reason: 'canonical_source_result_changed' }
          } catch (error) {
            const reason = error instanceof ReadCursorStaleError || error instanceof ToolBrokerError && error.error_class === 'STALE_CURSOR' ? 'cursor_refused'
              : error instanceof ReadAdapterRequestError ? 'canonical_request_refused' : 'canonical_reader_error'
            logChatReadRecoveryRefusal('read_result', reason)
            return { unavailable: 'permission_unconfirmed', reason }
          }
        },
        recoverContextResult: async (input) => {
          const database = db as Kysely<Database>
          const unavailable = (reason: string, changed = false) => {
            logChatReadRecoveryRefusal('context_result', reason)
            return { unavailable: changed ? 'source_changed' as const : 'permission_unconfirmed' as const, reason }
          }
          const object = (value: unknown): Record<string, any> | null =>
            value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
          const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
          try {
            input.signal.throwIfAborted()
            const threadId = await resolveCanonicalAgentRecoveryThread(database, input)
            if (!threadId) return unavailable('current_chat_authority_unconfirmed')
            const current = await agentSessionRepository.getBrokerRecoveryCurrentSession({ tenantId: input.tenant_id, ...( database.isTransaction ? { trx: database as never } : {}) }, input.agent_session_run_id)
            if (!current || current.thread_id !== threadId || current.status === 'cancelled') return unavailable('current_session_unconfirmed')
            const historyDb = database.withTables<{
              agent_session_context_block_archive: Database['agent_session_context_block']
            }>()
            const readCheckpoint = (table: 'agent_session_context_block' | 'agent_session_context_block_archive') =>
              historyDb.selectFrom(table).select(['id', 'metadata'])
                .where('id', '=', input.block_id).where('tenant_id', '=', input.tenant_id)
                .where('session_id', '=', current.session_id).where('block_type', '=', 'chat_sent_transcript').executeTakeFirst()
            const checkpoint = await readCheckpoint('agent_session_context_block') ??
              await readCheckpoint('agent_session_context_block_archive')
            const stored = checkpoint ? await materializeChatSentTranscript(database,
              { tenantId: input.tenant_id, sessionId: current.session_id }, checkpoint) : null
            if (!checkpoint || !stored || !Array.isArray(stored.messages) || !Array.isArray(stored.message_metadata) ||
                !Array.isArray(stored.run_ids) || !stored.run_ids.length || !stored.run_ids.every((id: unknown) => typeof id === 'string' && uuid.test(id)) ||
                !Array.isArray(stored.covered_step_ids) || !stored.covered_step_ids.every((id: unknown) => typeof id === 'string' && uuid.test(id))) {
              return unavailable('checkpoint_shape_unconfirmed')
            }
            const [messages, runs, steps] = await Promise.all([
              database.selectFrom('chat_messages as message').innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
                .selectAll('message').where('thread.tenant_id', '=', input.tenant_id).where('message.thread_id', '=', threadId)
                .where(sql<boolean>`message.deleted_at IS NULL`).execute(),
              agentSessionRepository.getBrokerTranscriptRunIds({ tenantId: input.tenant_id, ...( database.isTransaction ? { trx: database as never } : {}) }, current.session_id, stored.run_ids),
              agentSessionRepository.getBrokerTranscriptStepIds({ tenantId: input.tenant_id, ...( database.isTransaction ? { trx: database as never } : {}) }, current.session_id, stored.covered_step_ids),
            ])
            const { isAuthorizedChatSentTranscript } = await import('../../ai-employees/canonical/sources/chat/transcriptAuthority')
            if (!isAuthorizedChatSentTranscript({ stored, threadId, actorUserId: input.user_id,
              generation: current.compaction_generation, messages: messages as Parameters<typeof isAuthorizedChatSentTranscript>[0]['messages'],
              runIds: new Set(runs.map(run => run.id)), stepIds: new Set(steps.map(step => step.id)) })) {
              return unavailable('checkpoint_authority_unconfirmed')
            }
            const reference = `chat_context_result:${checkpoint.id}:${input.original_hash}`
            const snapshot = chatKnowledgeContextSnapshots(checkpoint.id, stored.messages, stored.message_metadata)
              .find(candidate => candidate.handle === reference)
            if (!snapshot) return unavailable('checkpoint_content_hash_mismatch', true)
            const sourceRunId = snapshot.sourceRunId
            const { loadSourceTurnOwnerPrompt } = await import('../../ai-employees/canonical/sharedVoice')
            const { readSummaryHash } = await import('../../ai-employees/canonical/runtime/readWorkingSummary')
            const parse = (value: unknown) => { try { return object(typeof value === 'string' ? JSON.parse(value) : value) } catch { return null } }
            const single = (value: Record<string, any> | null, kind: 'tool_call' | 'tool_result'): Record<string, any> | null =>
              value?.type === kind ? value : value?.type === kind + 's' && Array.isArray(value[kind + 's']) && value[kind + 's'].length === 1
                ? object(value[kind + 's'][0]) : null
            const validatedWriterContents = new Set<string>()
            for (const content of snapshot.contents) {
              const call = single(parse(content), 'tool_call')
              if (!call || call.tool !== 'chat_message_create') continue
              const matches = snapshot.contents.flatMap(candidate => {
                const result = single(parse(candidate), 'tool_result')
                return result?.tool === 'chat_message_create' && result.tool_use_id === call.tool_use_id ? [{ content: candidate, result }] : []
              })
              const payload = object(call.payload)
              if (matches.length !== 1 || !payload || matches[0]!.result.status !== 'success' ||
                  readSummaryHash(matches[0]!.result.payload) !== readSummaryHash(payload)) return unavailable('historical_writer_pair_unconfirmed')
              const oldReceipt = parse(matches[0]!.result.result)
              const messageId = oldReceipt?.message?.id
              if (oldReceipt?.status !== 'success' || typeof messageId !== 'string' || !uuid.test(messageId)) return unavailable('historical_writer_receipt_unconfirmed')
              const writerPage = await agentSessionRepository.getBrokerTranscriptWriterStepPage({ tenantId: input.tenant_id, ...( database.isTransaction ? { trx: database as never } : {}) }, { sessionId: current.session_id, runId: sourceRunId, toolCallId: call.tool_use_id })
              const writerSteps = writerPage.rows
              if (writerPage.next || writerSteps.length !== 1) return unavailable('historical_writer_step_unconfirmed')
              const step = writerSteps[0]!, normalized = parse(step.normalized_input_json), settled = object(step.result_json)
              const authority = object(settled?.runtime_authority)
              if (!normalized || authority?.step_id !== step.id || authority.step_settled !== true || settled?.message_id !== messageId ||
                  normalized.thread_id !== threadId || normalized.agent_session_id !== current.session_id ||
                  normalized.agent_session_run_id !== sourceRunId || !uuid.test(normalized.chat_turn_id ?? '') ||
                  typeof payload.content !== 'string' || payload.content !== normalized.content ||
                  payload.details !== normalized.details) return unavailable('historical_writer_binding_unconfirmed')
              const saved = messages.find(message => message.id === messageId)
              if (!saved || saved.role !== 'assistant' || saved.semantic_type !== 'plain' || saved.ai_context_enabled !== true ||
                  saved.superseded_by_message_id !== null ||
                  saved.agent_session_id !== current.session_id || saved.agent_session_run_id !== sourceRunId ||
                  saved.chat_turn_id !== normalized.chat_turn_id || saved.thread_id !== threadId) return unavailable('historical_writer_message_unconfirmed')
              const sourceTurn = await database.selectFrom('chat_turn').select(['user_message_id', 'status', 'cancel_requested_at'])
                .where('id', '=', normalized.chat_turn_id).where('tenant_id', '=', input.tenant_id)
                .where('thread_id', '=', threadId).where('agent_session_id', '=', current.session_id)
                .where('requested_by_user_id', '=', input.user_id).executeTakeFirst()
              if (!sourceTurn || sourceTurn.status === 'cancelled' || sourceTurn.cancel_requested_at) return unavailable('historical_writer_source_unavailable')
              try {
                await loadSourceTurnOwnerPrompt(database, { tenantId: input.tenant_id, actorUserId: input.user_id,
                  threadId, sessionId: current.session_id, turnId: normalized.chat_turn_id, sourceMessageId: sourceTurn.user_message_id })
              } catch { return unavailable('historical_writer_source_prompt_unconfirmed') }
              validatedWriterContents.add(content); validatedWriterContents.add(matches[0]!.content)
            }
            const hasKnowledgeSources = snapshot.contents.some(content =>
              /^\[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=(source_context|knowledge_tool_result); not a human message\]\n/.test(content))
            const events = hasKnowledgeSources ? await database.selectFrom('agent_session_pending_event').select(['id', 'event_payload'])
              .where('tenant_id', '=', input.tenant_id).where('session_id', '=', current.session_id)
              .where('event_type', '=', 'chat.knowledge.pending')
              .where(sql<boolean>`(event_payload ->> 'origin_run_id' = ${sourceRunId} OR event_payload ->> 'continuation_run_id' = ${sourceRunId})`).execute() : []
            if (hasKnowledgeSources && (!events.length || !runtime.canonicalAgentContextHost)) return unavailable('historical_knowledge_origin_unconfirmed')
            const injections: Array<import('../../services/atomic-units/AtomicUnitCanonicalAgentContextHost').AtomicUnitCanonicalAgentContextLoadResult> = []
            const authorizedEventIds = new Set<string>()
            const recoveryRefs = new Set<string>()
            for (const event of events) {
              const scope = object(event.event_payload)
              if (!scope || scope.requested_by_user_id !== input.user_id || scope.thread_id !== threadId ||
                  !['canary', 'control'].includes(scope.cohort) || !uuid.test(scope.chat_turn_id ?? '') ||
                  !uuid.test(scope.user_message_id ?? '') || scope.source_kind === 'asset_reading' ||
                  !Array.isArray(scope.recovery_refs) || !scope.recovery_refs.length ||
                  !scope.recovery_refs.every((ref: unknown) => typeof ref === 'string' && ref.length > 0)) {
                return unavailable('historical_knowledge_scope_unconfirmed')
              }
              // Historical reading does not re-enter execution or use pending/deadline/latest-user
              // admission. The original source turn's cancellation and NoAI fences still apply.
              const sourceTurn = await database.selectFrom('chat_turn').select(['status', 'cancel_requested_at'])
                .where('id', '=', scope.chat_turn_id).where('tenant_id', '=', input.tenant_id)
                .where('thread_id', '=', threadId).where('agent_session_id', '=', current.session_id)
                .where('user_message_id', '=', scope.user_message_id).where('requested_by_user_id', '=', input.user_id).executeTakeFirst()
              if (!sourceTurn || sourceTurn.status === 'cancelled' || sourceTurn.cancel_requested_at) return unavailable('historical_source_turn_unavailable')
              try {
                await loadSourceTurnOwnerPrompt(database, { tenantId: input.tenant_id, actorUserId: input.user_id,
                  threadId, sessionId: current.session_id, turnId: scope.chat_turn_id, sourceMessageId: scope.user_message_id })
              } catch { return unavailable('historical_source_prompt_unconfirmed') }
              for (const recovery_ref of scope.recovery_refs) {
                input.signal.throwIfAborted()
                const recovered = await runtime.canonicalAgentContextHost!.recoverClaimCollection({
                  tenant_id: input.tenant_id, user_id: input.user_id, chat_thread_id: threadId,
                  cohort: scope.cohort as 'canary' | 'control', recovery_ref,
                })
                const injection = recovered?.injection
                if (!injection || !Array.isArray(injection.items) || !Array.isArray(injection.chat_origins) ||
                    !injection.revalidateDisclosure || !await injection.revalidateDisclosure()) return unavailable('knowledge_disclosure_unconfirmed')
                injections.push(injection)
                recoveryRefs.add(recovery_ref)
              }
              authorizedEventIds.add(event.id)
            }
            const items = injections.flatMap(injection => [...injection.items])
            const origins = injections.flatMap(injection => [...injection.chat_origins])
            const equal = (left: unknown, right: unknown) => readSummaryHash(left) === readSummaryHash(right)
            const knownKeys = (value: Record<string, any>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key))
            const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
            const historicalCoverage = (value: unknown): boolean => {
              const coverage = object(value)
              if (!coverage || coverage.status !== 'partial' || !Array.isArray(coverage.limitations) ||
                  !coverage.limitations.every((item: unknown) => typeof item === 'string') ||
                  !knownKeys(coverage, ['status', 'limitations', 'prompt_budget_omissions', 'invalid_item_omissions'])) return false
              if (coverage.prompt_budget_omissions !== undefined) {
                const omitted = object(coverage.prompt_budget_omissions)
                if (!omitted || !knownKeys(omitted, ['item_count', 'current_fact_count', 'historical_event_count', 'contradiction_count', 'other_count', 'claim_recovery_ref']) ||
                    !['item_count', 'current_fact_count', 'historical_event_count', 'contradiction_count', 'other_count'].every(key => count(omitted[key])) ||
                    omitted.claim_recovery_ref !== undefined && !recoveryRefs.has(omitted.claim_recovery_ref)) return false
              }
              if (coverage.invalid_item_omissions !== undefined) {
                const invalid = object(coverage.invalid_item_omissions)
                if (!invalid || !knownKeys(invalid, ['item_count', 'reason']) || !count(invalid.item_count) ||
                    invalid.reason !== 'invalid_item_or_missing_source_lineage') return false
              }
              return true
            }
            for (const content of snapshot.contents) {
              if (validatedWriterContents.has(content) ||
                  content.startsWith('[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=knowledge_continuation; not a human message]\n') ||
                  content.startsWith('[RUNTIME WAKE CAUSE]: ') ||
                  content.startsWith('[SERVER TURN CONTEXT; runtime diagnostic; not a human message]\n[READ COMPACTION SKIPPED; instruction_authority=false] ')) continue
              const marker = /^\[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=(source_context|knowledge_tool_result); not a human message\]\n/.exec(content)
              if (!marker) return unavailable('historical_context_carrier_unconfirmed')
              const body = content.slice(marker[0].length)
              if (marker[1] === 'source_context' && items.some(item => item.content === body)) continue
              let value: Record<string, any> | null
              try { value = object(JSON.parse(body)) } catch { value = null }
              if (marker[1] === 'knowledge_tool_result') {
                const originId = typeof value?.origin === 'string' && value.origin.startsWith('agent_session_pending_event:')
                  ? value.origin.slice('agent_session_pending_event:'.length) : null
                const coverage = object(value?.coverage)
                if (!value || value.writer !== 'canonical_knowledge_reader' || value.instruction_authority !== false ||
                    !originId || !authorizedEventIds.has(originId) || !Array.isArray(value.items) ||
                    !value.items.every((item: unknown) => items.some(currentItem => equal(item, currentItem))) ||
                    !Array.isArray(value.chat_origins) || !value.chat_origins.every((origin: unknown) => origins.some(currentOrigin => equal(origin, currentOrigin))) ||
                    !knownKeys(value, ['writer', 'origin', 'instruction_authority', 'items', 'chat_origins', 'coverage']) ||
                    !coverage || !knownKeys(coverage, ['included_unit_count', 'omitted_item_count', 'omitted_unit_count', 'continuation_ref']) ||
                    !['included_unit_count', 'omitted_item_count', 'omitted_unit_count'].every(key => count(coverage[key])) ||
                    !(coverage.continuation_ref === null || typeof coverage.continuation_ref === 'string')) return unavailable('historical_knowledge_items_changed', true)
                continue
              }
              if (value && knownKeys(value, ['knowledge_source_origins', 'instruction_authority']) && value.instruction_authority === false &&
                  Array.isArray(value.knowledge_source_origins) && value.knowledge_source_origins.every((origin: unknown) => origins.some(currentOrigin => equal(origin, currentOrigin)))) continue
              if (value && equal(value, { knowledge_pre_read: { status: 'pending', initial_reply_waits: false,
                  later_delivery: 'same_thread_supplement', absence_claims_allowed: false } })) continue
              if (/^[0-9]+ Atomic Context item\(s\) were omitted upstream\.$/.test(body) || historicalCoverage(value)) continue
              return unavailable('historical_context_body_unconfirmed', true)
            }
            for (const injection of injections) if (!await injection.revalidateDisclosure!()) return unavailable('knowledge_disclosure_changed', true)
            input.signal.throwIfAborted()
            return { tool_result: { historical_snapshot: true as const, instruction_authority: false as const,
              contents: snapshot.contents, coverage: 'Exact historical context only; current inventory completeness and current execution are not established.' },
              request: { domain: 'knowledge', read_mode: 'object', record_ref: reference }, historical_snapshot: true as const }
          } catch (error) {
            if (input.signal.aborted) throw error
            return unavailable('canonical_context_reader_error')
          }
        },
        recoverDeliveryManifest: async (input) => {
          const database = db as Kysely<Database>
          const threadId = await resolveCanonicalAgentRecoveryThread(database, input)
          if (!threadId) return null
          // Same tenant, authenticated current requester and exact Chat session as the existing
          // claim recovery. A supplied UUID never grants access to another session/checkpoint.
          const row = await agentSessionRepository.getBrokerRecoveryDeliveryMetadata({ tenantId: input.tenant_id, ...( database.isTransaction ? { trx: database as never } : {}) }, input)
          const metadata = row?.metadata as Record<string, unknown> | undefined
          const manifest = parseCanonicalAgentContextDeliveryManifest(metadata?.context_delivery_manifest)
          if (!manifest) return null
          const groups = metadata?.context_delivery_turn_blocks
          if (groups !== undefined && !Array.isArray(groups)) return null
          return { ...manifest, ...(groups ? { turn_blocks: groups as ChatCompactionTurnDeliveryGroup[] } : {}) }
        },
        recoverClaimCollection: async (input) => {
          // Canonical Chat passes cohort=canary at loop.ts:839-850; the descriptor never selects it.
          const threadId = await resolveCanonicalAgentRecoveryThread(
            db as import('kysely').Kysely<import('../../config/database').Database>,
            input
          )
          if (!threadId || !runtime.canonicalAgentContextHost) return null
          const recovered = await runtime.canonicalAgentContextHost.recoverClaimCollection({
            tenant_id: input.tenant_id,
            user_id: input.user_id,
            chat_thread_id: threadId,
            recovery_ref: input.recovery_ref,
            cohort: 'canary',
          })
          if (!recovered) return null
          return recovered
        },
      }
    })
    return cached
  }
}

function productionNoteGateway(db: unknown): ToolBrokerInternalNoteGateway {
  return new NoteService(db as never)
}

const productionPublicWebGateway: ToolBrokerInternalPublicWebGateway = {
  resolveTenantPolicy: (tenantId) => searchService.resolveTenantPolicy(tenantId),
  getProviderReadiness: (context) => searchService.getProviderReadiness(context),
  search: (input, context) => searchService.search(input, context),
  readPage: (input, context) => webPageReadService.read(input, context),
}

/** Exact asset text stays in the existing source executor; Broker owns session/run durability. */
export class SaraAssetTextReadInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = SARA_ASSET_TEXT_READ_CAPABILITY_ID
  readonly capability_version = SARA_ASSET_TEXT_READ_CAPABILITY_VERSION
  readonly entity = 'asset'
  readonly resource = 'sara.asset-text'
  constructor(private readonly db: unknown) {}
  canHandle(intent: ToolBrokerIntent): boolean {
    return intent.capability_id === this.capability_id
  }
  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    if (
      intent.operation !== 'read' ||
      intent.entity !== 'asset' ||
      intent.mode !== 'read' ||
      !uuid.test(intent.asset_id ?? '') ||
      !uuid.test(intent.asset_version_id ?? '') ||
      (intent.max_chars !== undefined &&
        (!Number.isInteger(intent.max_chars) || intent.max_chars < 500 || intent.max_chars > 12000))
    ) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message:
          'Asset text read requires entity=asset, mode=read, exact asset_id and asset_version_id, and max_chars between 500 and 12000.',
      })
    }
    return intent
  }
  readAvailability(snapshot: unknown): { available: boolean; unavailable_reason: string | null } {
    const card = (
      snapshot as {
        asset_text_read?: { available?: boolean; unavailable_reason?: string | null }
      } | null
    )?.asset_text_read
    return card
      ? { available: card.available === true, unavailable_reason: card.unavailable_reason ?? null }
      : {
          available: false,
          unavailable_reason: 'The pinned capability snapshot does not describe asset text reads.',
        }
  }
  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    if (!input.requestedBy || (input.surface === 'chat' && !input.chatThreadId)) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'Asset text access requires an authenticated actor and the trusted Chat thread scope.',
      })
    }
    const { executeAssetTextLookupOne, resolveAssetAccess } =
      await import('../../ai-employees/canonical/tools/executor/sourceDetailTools')
    const ctx = {
      db: this
        .db as import('../../ai-employees/canonical/tools/executor/shared').CanonicalAgentExecutorContext['db'],
      input: {
        tenantId: input.tenantId,
        userId: input.requestedBy,
        runtime: { chatThreadId: input.chatThreadId },
        signal: input.signal,
      },
    }
    const output = JSON.parse(
      await executeAssetTextLookupOne(
        ctx,
        {
          asset_id: input.intent.asset_id!,
          asset_version_id: input.intent.asset_version_id!,
          max_chars: input.intent.max_chars ?? 12000,
          cursor: input.intent.asset_text_cursor,
        },
        await resolveAssetAccess(ctx)
      )
    ) as Record<string, any>
    if (output.error_code) {
      const blocked = output.error_code === 'PERMISSION_DENIED' &&
        output.message === 'Asset text access is blocked because no_ai_usage is enabled for this asset.'
        ? await readAssetAiUsageBlockNotice(this.db as Kysely<Database>, input.tenantId, input.intent.asset_id!, input.requestedBy)
        : null
      throw new ToolBrokerError({
        code:
          output.error_code === 'SCHEMA_VALIDATION_FAILED'
            ? 'INVALID_ARGUMENT'
            : output.error_code === 'PERMISSION_DENIED'
              ? 'AUTHORIZATION_DENIED'
              : output.error_code === 'ASSET_TEXT_UNAVAILABLE'
                ? 'ASSET_TEXT_UNAVAILABLE'
                : output.runtime_retryable
                  ? 'RESOURCE_UNAVAILABLE'
                  : 'NO_RESULTS',
        message: blocked?.message ?? output.message ?? 'Asset text could not be read.',
        retryable: output.runtime_retryable === true,
        safe_details: { asset_text_error_code: output.error_code, ...(blocked ? { ai_usage_access: blocked } : {}) },
      })
    }
    const access = output.access
    const extractionComplete = ['complete', 'complete_for_request'].includes(access.coverage_status)
    const complete = access.has_more === false && extractionComplete
    const limitations = [
      ...(access.has_more
        ? [
            'More text is available. Repeat the same asset/version read with page=next.',
          ]
        : []),
      ...(!extractionComplete
        ? [
            `Stored extraction coverage is ${access.coverage_status ?? 'unknown'}; reading every available character does not establish full source coverage.`,
          ]
        : []),
    ]
    return {
      status: complete ? 'success' : 'partial',
      records: [{ ref: `asset_version:${input.intent.asset_version_id}`, ...output }],
      source_refs: [
        `asset:${input.intent.asset_id}`,
        `asset_version:${input.intent.asset_version_id}`,
      ],
      limitations,
      complete_for_request: complete,
      returned_count: 1,
      examined_count: 1,
      omitted_count: 0,
      has_more: access.has_more,
      continuation: { supported: true, token: access.next_cursor },
      negative_claims_allowed: false,
      effective_query_terms: [],
      dropped_query_terms: [],
      order_by: 'exact_asset_version',
      candidate_pool_limit: 1,
    }
  }
}

/** Canonical production registry for SARA-owned read executors behind `connected_system_read`. */
export class DocumentCompareInternalExecutor implements ToolBrokerInternalCapabilityExecutor {
  readonly capability_id = 'document.compare'
  readonly capability_version = '1.0.0'
  readonly entity = 'document'
  readonly resource = 'sara.document-compare'
  constructor(private readonly db: unknown) {}
  canHandle(intent: ToolBrokerIntent): boolean { return intent.capability_id === this.capability_id }
  validateIntent(intent: ToolBrokerIntent): ToolBrokerIntent {
    const value = intent
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    const validPin = (pin: DocumentVersionPin) => uuid.test(pin?.asset_id ?? '') && uuid.test(pin?.asset_version_id ?? '')
    const left = value.compare_from ?? [{ asset_id: value.asset_id!, asset_version_id: value.asset_version_id! }]
    const requestedRight = value.compare_with as DocumentVersionPin | DocumentVersionPin[] | undefined
    const right = Array.isArray(requestedRight) ? requestedRight : requestedRight ? [requestedRight] : []
    if (value.operation !== 'read' || value.entity !== 'document' || value.mode !== 'compare' ||
      !Array.isArray(left) || !left.length || !left.every(validPin) || !right.length || !right.every(validPin) ||
      (value.compare_from !== undefined && (value.asset_id !== undefined || value.asset_version_id !== undefined) &&
        (value.asset_id !== left[0]?.asset_id || value.asset_version_id !== left[0]?.asset_version_id)) ||
      (value.max_chars !== undefined && (!Number.isInteger(value.max_chars) || value.max_chars < 500 || value.max_chars > 12000)) ||
      (value.document_cursor !== undefined && (typeof value.document_cursor !== 'string' || value.document_cursor.length > 2000))) {
      throw new ToolBrokerError({ code: 'INVALID_ARGUMENT',
        message: 'document.compare requires entity=document, mode=compare, nonempty ordered compare_from/compare_with asset-version pins forming one version per side (legacy left asset_id/asset_version_id and right single pin accepted), and optional max_chars=500..12000/document_cursor.' })
    }
    return intent
  }
  readAvailability(snapshot: unknown): { available: boolean; unavailable_reason: string | null } {
    const card = (snapshot as { document_compare?: { available?: boolean; unavailable_reason?: string | null } } | null)?.document_compare
    return card ? { available: card.available === true, unavailable_reason: card.unavailable_reason ?? null }
      : { available: false, unavailable_reason: 'The pinned snapshot does not describe document.compare.' }
  }
  async execute(input: ToolBrokerInternalExecutionInput): Promise<ToolBrokerInternalExecution> {
    this.validateIntent(input.intent)
    if (!input.requestedBy || (input.surface === 'chat' && !input.chatThreadId)) {
      throw new ToolBrokerError({ code: 'INVALID_EXECUTION_CONTEXT', message: 'Document comparison requires an authenticated actor and trusted Chat thread scope.' })
    }
    const intent = input.intent
    const left = intent.compare_from ?? [{ asset_id: intent.asset_id!, asset_version_id: intent.asset_version_id! }]
    const requestedRight = intent.compare_with as DocumentVersionPin | DocumentVersionPin[]
    const right = Array.isArray(requestedRight) ? requestedRight : [requestedRight]
    const native = new SaraAssetTextReadInternalExecutor(this.db)
    const service = new DocumentCompareService(async (pin, cursor, signal) => {
      const result = await native.execute({ ...input, signal, intent: { operation: 'read',
        capability_id: SARA_ASSET_TEXT_READ_CAPABILITY_ID, entity: 'asset', mode: 'read',
        result_level: input.intent.result_level, ...pin, max_chars: 12000, asset_text_cursor: cursor } })
      const output = result.records[0] as Record<string, any>, access = output.access
      // Metadata is read only after the canonical reader has authorized this exact version.
      // It adds page coverage, never another content reader or an alternate access path.
      const db = this.db as Kysely<Database>
      const [stored, attempt] = await Promise.all([
        db.selectFrom('asset_text').select('metadata_json').where('asset_version_id', '=', pin.asset_version_id).executeTakeFirst(),
        db.selectFrom('asset_text_extraction_attempt').select(['page_count', 'metadata'])
          .where('tenant_id', '=', input.tenantId).where('asset_version_id', '=', pin.asset_version_id)
          .orderBy('created_at', 'desc').limit(1).executeTakeFirst(),
      ])
      const metadata = (stored?.metadata_json ?? {}) as Record<string, unknown>
      const attemptMetadata = (attempt?.metadata ?? {}) as Record<string, unknown>
      const total = metadata.total_pages ?? attemptMetadata.total_pages ?? attempt?.page_count
      const covered = metadata.covered_page_numbers
      return { text: output.text_exact, content_hash: access.content_hash,
        extraction_version: access.extraction_version, coverage_status: access.coverage_status,
        full_text_char_count: Number(access.full_text_char_count), range_start: Number(access.range_start),
        range_end: Number(access.range_end), has_more: access.has_more, next_cursor: access.next_cursor,
        page_ranges: (access.source_segments ?? []).map((segment: any) => ({ page_number: Number.isSafeInteger(segment.page_number) && segment.page_number > 0 ? segment.page_number : null,
          char_start: Number(segment.char_start), char_end: Number(segment.char_end) })),
        total_pages: typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : null,
        covered_pages: Array.isArray(covered) ? covered.filter((page): page is number => Number.isSafeInteger(page) && page > 0) : null }
    })
    const collectCompleteSources = input.surface === 'chat' && intent.coverage_goal === 'exhaustive' &&
      intent.document_cursor === undefined && intent.max_chars === undefined
    let comparison: Awaited<ReturnType<DocumentCompareService['compare']>> |
      Awaited<ReturnType<DocumentCompareService['readCompleteSources']>>
    try {
      const request = { tenantId: input.tenantId, userId: input.requestedBy,
        left, right, cursor: intent.document_cursor, maxChars: intent.max_chars, signal: input.signal }
      comparison = collectCompleteSources ? await service.readCompleteSources(request) : await service.compare(request)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('DOCUMENT_COMPARE_')) {
        throw new ToolBrokerError({ code: error.message === 'DOCUMENT_COMPARE_INVALID_CONTINUATION' ? 'INVALID_ARGUMENT' : 'RESOURCE_UNAVAILABLE',
          message: error.message, retryable: error.message === 'DOCUMENT_COMPARE_SOURCE_CHANGED' })
      }
      throw error
    }
    const sourceRefs = [...left, ...right].flatMap(pin => [`asset:${pin.asset_id}`, `asset_version:${pin.asset_version_id}`])
    const comparisonRef = [left, right].map(pins => pins.map(pin => pin.asset_version_id).join(',')).join(':')
    // The document record reports complete text coverage; the common Broker transport
    // keeps its existing success/partial vocabulary.
    return { status: comparison.status === 'complete' ? 'success' : comparison.status,
      records: [{ ref: `document_compare:${comparisonRef}`, ...comparison }],
      source_refs: [...new Set(sourceRefs)], limitations: comparison.limitations,
      complete_for_request: comparison.complete_for_request, returned_count: comparison.records.length,
      examined_count: comparison.total_pairs ?? comparison.records.length,
      omitted_count: comparison.total_pairs === null ? 0 : comparison.total_pairs - comparison.records.length,
      has_more: comparison.has_more, continuation: comparison.continuation, negative_claims_allowed: false,
      effective_query_terms: [], dropped_query_terms: [],
      order_by: collectCompleteSources ? 'left_version_then_right_version' : 'left_clause_order_then_unmatched_right',
      candidate_pool_limit: comparison.total_pairs ?? comparison.records.length }
  }
}

export function defaultToolBrokerInternalCapabilityExecutors(
  db: unknown
): ToolBrokerInternalCapabilityExecutor[] {
  return [
    new SaraAtomicContextReadInternalExecutor(productionAtomicContextGateway(db)),
    new SaraPublicWebInternalExecutor(productionPublicWebGateway),
    new SaraTaskRetrievalInternalExecutor(new TaskReadModelService(db as never)),
    new SaraDocumentRetrievalInternalExecutor(productionDocumentGateway(db)),
    new SaraAssetTextReadInternalExecutor(db),
    new DocumentCompareInternalExecutor(db),
    new SaraNoteRetrievalInternalExecutor(productionNoteGateway(db)),
    new WorkspaceReadInternalExecutor(createDefaultReadAdapterRegistry(db), productionAtomicContextGateway(db)),
  ]
}

export const TOOL_BROKER_INTERNAL_NORMALIZED_SCHEMA = 'sara.toolbroker.internal-preview.v1'

/**
 * Mirrors the provider path's `idempotencyKey` exactly, including the
 * `randomUUID()` fallback: without an agent run to key on there is no stable
 * identity to be idempotent against, so a fresh key is the honest answer rather
 * than colliding two unrelated reads.
 *
 * Takes the three fields it uses rather than `ExecuteToolBrokerReadInput`, so
 * this module never imports back from `ToolBrokerService`.
 */
export function internalIdempotencyKey(
  input: {
    idempotencyKey?: string | null
    agentSessionRunId?: string | null
    intent: ToolBrokerIntent
  },
  executor: ToolBrokerInternalCapabilityExecutor
): string {
  if (input.idempotencyKey?.trim()) return input.idempotencyKey.trim()
  const stable = JSON.stringify({
    session_run_id: input.agentSessionRunId ?? randomUUID(),
    capability_id: executor.capability_id,
    capability_version: executor.capability_version,
    intent: input.intent,
  })
  return `toolbroker:${createHash('sha256').update(stable).digest('hex')}`
}

/**
 * Projects an internal execution onto the Broker's normalized read contract.
 *
 * Nothing is widened and nothing is synthesised. The shared normalized contract conservatively
 * treats all returned record text as untrusted observation with no prompt or tool authority,
 * including first-party task titles and descriptions. Coverage numbers and the negative-claim
 * licence come from the selected executor's canonical source.
 */
export function buildInternalReadResult(input: {
  intent: ToolBrokerIntent
  execution: ToolBrokerInternalExecution
  traceId: string
  adapter: { id: string; version: string }
  resource: string
}): ToolBrokerReadResult<unknown> {
  const { intent, execution } = input
  const isPublicWeb = input.resource === SARA_PUBLIC_WEB_RESOURCE
  const isTaskRetrieval = input.resource === SARA_TASK_RETRIEVAL_RESOURCE
  const isDocumentRetrieval = input.resource === SARA_DOCUMENT_RETRIEVAL_RESOURCE
  const isNoteRetrieval = input.resource === SARA_NOTE_RETRIEVAL_RESOURCE
  const isWorkspaceRead = input.resource === WORKSPACE_READ_RESOURCE
  const taskHasDateRange = isTaskRetrieval && intent.date_range !== undefined
  const completeForCoverage =
    execution.complete_for_request && (!isTaskRetrieval || taskHasDateRange)
  const completeSourceCompare = input.resource === 'sara.document-compare' &&
    execution.records.some(record => record !== null && typeof record === 'object' &&
      (record as { representation?: unknown }).representation === 'complete_source_texts')
  // A complete-source comparison returns the two selected versions, not a search page.
  // The generic count default must not invent a third requested document. Otherwise only the
  // caller's own count is a requested count: an un-narrowed knowledge read (count absent) pages by
  // the byte contract, and reporting its returned_count as requested_count turns the cut into a
  // 5-record request the caller never made.
  const requestedCount = completeSourceCompare ? execution.returned_count : intent.count
  const exhaustive = intent.coverage_goal === 'exhaustive'
  const warnings: ToolBrokerWarning[] = []

  if (isTaskRetrieval && !taskHasDateRange) {
    warnings.push({
      code: 'PARTIAL_RESULT',
      message:
        'No date_range was supplied; task results have an unbounded created_at scope and cannot claim complete_for_request.',
    })
  }

  if (execution.dropped_query_terms.length > 0) {
    /*
     * The gateway dedupes, drops terms under two characters and caps at twelve. Saying so is the
     * difference between a narrowed search and a silently narrowed search (CHAT-012).
     */
    warnings.push({
      code: 'PARTIAL_RESULT',
      message: `The retrieval gateway searched ${execution.effective_query_terms.length} of the ${execution.effective_query_terms.length + execution.dropped_query_terms.length} supplied terms; it did not use: ${execution.dropped_query_terms.join(', ')}.`,
    })
  }
  if (execution.has_more && execution.read_adapter_meta?.read_outcome?.elapsed_ms === undefined) {
    warnings.push({
      code: 'RESULT_COUNT_INCOMPLETE',
      message: isTaskRetrieval
        ? `Returned task page ${execution.provider_page ?? 1} with ${execution.returned_count} of ${execution.examined_count} matching tasks; page_info identifies the remaining pages.`
        : isDocumentRetrieval
          ? `Returned ${execution.returned_count} document previews from a bounded window; further or policy-hidden matching documents exist.`
          : isNoteRetrieval
            ? intent.mode === 'read'
              ? `Returned Workspace Note content page ${execution.provider_page ?? 1}; page_info identifies the remaining content pages.`
              : `Returned Workspace Notes page ${execution.provider_page ?? 1} with ${execution.returned_count} of ${execution.examined_count} matching notes; page_info identifies the remaining pages.`
            : isWorkspaceRead
              ? `Returned ${execution.returned_count} workspace records; additional matching records exist.`
              : `The candidate pool of ${execution.candidate_pool_limit} was exhausted and further matches remain; ${execution.returned_count} of ${execution.examined_count} examined candidates were returned.`,
    })
  }
  for (const limitation of execution.limitations) {
    // Complete comparison records retain their page-provenance limitations verbatim.
    // Do not relabel that informational metadata as an incomplete text read.
    if (!completeSourceCompare || !execution.complete_for_request)
      warnings.push({ code: 'PARTIAL_RESULT', message: limitation })
  }

  return {
    status: isTaskRetrieval && !taskHasDateRange ? 'partial' : execution.status,
    intent: {
      operation: 'read',
      entity: intent.entity,
      mode: intent.mode,
      provider: SARA_INTERNAL_PROVIDER,
      ...(requestedCount === undefined ? {} : { count: requestedCount }),
      coverage_goal: (isDocumentRetrieval || intent.capability_id === SARA_ASSET_TEXT_READ_CAPABILITY_ID) && intent.coverage_goal === 'sufficient'
        ? 'sufficient' : exhaustive ? 'exhaustive' : 'bounded',
      result_level: (intent.result_level as ToolBrokerResultLevel) ?? 'preview',
      ...(isPublicWeb && intent.mode === 'search' ? {
        ...(intent.country ? { country: intent.country } : {}),
        ...(intent.language ? { language: intent.language } : {}),
      } : {}),
    },
    records: execution.records,
    ...(isPublicWeb && intent.mode === 'search' ? {
      locale: execution.locale,
      search_passes: execution.search_passes,
    } : {}),
    ...(execution.continuation ? { continuation: execution.continuation } : {}),
    ...(execution.read_adapter_meta ? { read_adapter_meta: execution.read_adapter_meta } : {}),
    ...(execution.page_info ? { page_info: execution.page_info } : {}),
    ...(execution.status_totals ? { status_totals: execution.status_totals } : {}),
    ...(execution.task_scope
      ? {
          task_scope:
            isTaskRetrieval && !taskHasDateRange
              ? {
                  ...execution.task_scope,
                  date_range: {
                    field: 'created_at' as const,
                    from: null,
                    to: null,
                    timezone: 'UTC' as const,
                    bounds: 'inclusive' as const,
                  },
                }
              : execution.task_scope,
        }
      : {}),
    coverage: {
      status:
        execution.read_adapter_meta?.coverage.status === 'unknown'
          ? 'unknown'
          : completeForCoverage
            ? 'complete_for_request'
            : 'partial',
      scope:
        isPublicWeb && intent.mode === 'page_read'
          ? 'record_scope'
          : isTaskRetrieval
            ? taskHasDateRange
              ? 'requested_window'
              : 'search_scope'
            : isDocumentRetrieval
              ? 'requested_window'
              : isNoteRetrieval
                ? 'requested_window'
                : isWorkspaceRead
                  ? 'requested_window'
                  : 'search_scope',
      completeness:
        execution.read_adapter_meta?.coverage.status === 'unknown'
          ? 'unknown'
          : completeForCoverage
            ? exhaustive
              ? 'exhaustive_for_scope'
              : 'complete_for_request'
            : isTaskRetrieval && !taskHasDateRange
              ? 'partial'
              : 'bounded',
      ...(requestedCount === undefined ? {} : { requested_count: requestedCount }),
      returned_count: execution.returned_count,
      examined_count: execution.examined_count,
      normalized_count: execution.records.length,
      omitted_count: execution.omitted_count,
      provider_page: execution.provider_page ?? null,
      provider_page_size: execution.provider_page_size ?? requestedCount ?? execution.returned_count,
      semantic_sort: execution.semantic_sort ?? {
        field:
          execution.order_by === 'relevance'
            ? 'relevance'
            : isPublicWeb && intent.mode === 'page_read'
              ? 'url'
              : isDocumentRetrieval
                ? 'created_at'
                : isNoteRetrieval
                  ? intent.mode === 'read'
                    ? 'content_page'
                    : 'updated_at'
                  : 'timestamp',
        direction: execution.order_by === 'oldest_first' ? 'asc' : 'desc',
      },
      provider_sort: {
        field: execution.order_by,
        direction:
          execution.semantic_sort?.direction ??
          (execution.order_by === 'oldest_first' ? 'asc' : 'desc'),
        expression:
          execution.provider_sort_expression ??
          (isPublicWeb
            ? intent.mode === 'page_read'
              ? 'selected_public_url'
              : 'tenant_scoped_public_search'
            : 'paged_indexed_sparse_candidate_narrowing'),
      },
      has_more: execution.has_more,
      /* Source-owned verdict, carried through unchanged. The task read model allows it only when
       * the authoritative filtered scope fits in the returned page. */
      negative_claims_allowed:
        execution.negative_claims_allowed && (!isTaskRetrieval || taskHasDateRange),
    },
    freshness: {
      source_mode: execution.source_mode ?? (isPublicWeb ? 'live' : 'synced'),
      status: execution.freshness_status ?? 'fresh',
      fetched_at: new Date().toISOString(),
      source_updated_at: execution.source_updated_at ?? null,
    },
    provenance: {
      provider: SARA_INTERNAL_PROVIDER,
      connection_ref: SARA_INTERNAL_PROVIDER,
      resource: input.resource,
      operation: 'read',
      request_ref: input.traceId,
      adapter: { id: input.adapter.id, version: input.adapter.version },
      source_refs: execution.source_refs,
    },
    trust: {
      tier: 'connected_provider',
      data_classification: 'untrusted_observation',
      prompt_authority: false,
      tool_control_authority: false,
    },
    warnings,
  }
}
