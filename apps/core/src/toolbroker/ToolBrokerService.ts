import { normalizeLegacyToolName, withLegacyToolNames } from '@sara/contracts'
import { READ_CURSOR_MAX_LENGTH, readCursorExpiresAt, readStoredCursorExpiresAt } from '../services/read-adapters/ReadAdapter'
import type { DeliveredMail } from '../services/read-adapters/EmailReadCursor'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { withIndependentDatabaseConnectionScope } from '../config/database-connection-scope'
import { workspaceReadRequestExecutor, type WorkspaceReadRequestOperation, type WorkspaceRequestReader } from './internal/WorkspaceReadRequestRun'
import { BROKER_PAGE_CHOICE_TIMEOUT_REASON, BROKER_PAGING_STATE_TOO_LARGE, brokerPagingContentTasks, brokerPagingQuery, compactBrokerPagingState, currentBrokerDeadlineReads, restoreBrokerPagingState, executeBrokerPaging, omittedPagingSelectors, continuedPagingIntent, pagingReadIdentity, pagingSelectorText, withPagingNotice, type BrokerPagingState, type BrokerWorkspaceReadDeadline } from './ToolBrokerPaging'
import { buildToolBrokerPageJudgment, stripToolBrokerPagingForModel } from './ToolBrokerPageView'
import type { ToolBrokerRunConstants } from './ToolBrokerRunConstants'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import { currentChatRead, withChatRead } from '../observability/logolytics'
import { currentStepTimingsSnapshot, recordStepTiming, timeStepAwait } from '../ai-employees/canonical/runtime/stepTimings'
import { normalizeToolBrokerReadArguments } from './ToolBrokerReadArgumentNormalization'
import type {
  ConnectorContext,
  ConnectorConnection,
  ConnectorGateway,
  ConnectorRecord,
  ConnectorResource,
  ConnectorFreshness,
  ConnectorOperationReadResult,
  ConnectorReadTotal,
} from '../connectors/contracts'
import { isConnectorConnectionUsable } from '../connectors/contracts'
import { LegacyUconnectorBridge } from '../connectors/adapters/LegacyUconnectorBridge'
import { SYSTEM_ACTOR_ID } from '../services/logging/types'
import { redactSensitiveErrorMessage } from '../services/logging/SensitiveLogRedaction'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import type { ProviderAdapter } from './adapters/ProviderAdapter'
import { approvedMcpResourceOperation, MCP_READ_CAPABILITY_ID } from './adapters/McpReadAdapter'
import {
  defaultToolBrokerRuntimeAdapters,
  defaultToolBrokerDirectReadAdapters,
} from './adapters/MocoInvoiceAdapter'
import {
  aggregateMocoInvoiceRecords,
  dolibarrCustomerLookupQuery,
  dolibarrInvoiceCustomerFilterSource,
  dolibarrInvoiceIntentForCustomer,
  isInvoiceCustomerFilterNote,
  mocoInvoiceCustomerFilterSource,
  RESULT_ORDER_TIE_CODE,
  RESULT_WINDOW_LIMITED_CODE,
  resultWindowWarning,
  selectDolibarrCustomerThirdparty,
  selectMocoCustomerCompany,
  type InvoiceCustomerFilterSource,
} from './adapters/SemanticConnectorAdapters'
import { hashToolBrokerAdapterManifest } from './adapters/AdapterManifest'
import { auditQuery, resolveDeclaredOperation } from './adapters/DeclaredParameterGuard'
import {
  ToolBrokerRolloutService,
  type ToolBrokerRolloutExecutionRole,
  toToolBrokerRolloutPolicyEvidence,
} from './rollout/ToolBrokerRolloutService'
import {
  normalizeToolBrokerError,
  replayStoredToolBrokerError,
  ToolBrokerError,
} from './errors/ToolBrokerError'
import { BrokerRunAbortRegistry, toolBrokerRunAbortRegistry } from './BrokerRunAbortRegistry'
import {
  abortAwareDelay,
  brokerRetryDelayMs,
  brokerRetryReason,
  connectorErrorStatus,
  connectorErrorCode,
  BROKER_MAX_AUTOMATIC_RETRIES,
  BROKER_RETRY_MAX_DELAY_MS,
  type BrokerRetryAttempt,
} from './BrokerConnectorRetry'
import { CapabilityGraphSnapshotService } from './capabilities/CapabilityGraphSnapshotService'
import {
  hashCapabilityGraphValue,
  openCapabilityOpaqueCursor,
  sealCapabilityOpaqueCursor,
  type CapabilityManifestCursorBinding,
} from './capabilities/CapabilityGraphContracts'
import {
  ToolBrokerRunService,
  resolveToolBrokerServerRunLineage,
  type AppendToolBrokerEventInput,
  type ToolBrokerAgentRunProvenance,
  type ToolBrokerServerRunLineage,
  type ToolBrokerStoredSourceAuthorization,
} from './ToolBrokerRunService'
import {
  buildToolBrokerSourceSetAuthorization,
  parseToolBrokerSourceSetAuthorization,
  type ToolBrokerConnectorSourceTarget,
  type ToolBrokerSourceSetAuthorization,
} from './ToolBrokerStoredSourceAuthorization'
import { ToolBrokerProgressEventQueue } from './ToolBrokerProgressEventQueue'
import {
  enforceToolBrokerPersistenceBudget,
  serializeToolBrokerPersistenceValue,
  TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
  TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA,
  TOOL_BROKER_RESULT_RETENTION_POLICY,
  TOOL_BROKER_RUN_RESULT_MAX_BYTES,
  TOOL_BROKER_RUN_METADATA_MAX_BYTES,
} from './ToolBrokerPersistenceBudget'
import {
  buildBoundedToolBrokerSessionJson,
  REUSABLE_SESSION_STATUSES,
  ToolBrokerSessionService,
} from './ToolBrokerSessionService'
import type {
  DolibarrInvoiceCustomerFilter,
  MocoInvoiceCustomerFilter,
  ToolBrokerCapabilityAvailability,
  ToolBrokerConnectionDescriptor,
  ToolBrokerIntent,
  ToolBrokerReadResult,
  ToolBrokerResourceDescriptor,
  ToolBrokerWarning,
} from './types'
import {
  defaultToolBrokerInternalCapabilityExecutors,
  type ToolBrokerInternalCapabilityExecutor,
} from './internal/InternalCapabilityExecutors'
import { executeInternalCapabilityRead } from './internal/InternalCapabilityRead'
import {
  TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA,
  buildToolBrokerReplayVersionBundle,
  hashToolBrokerExecutionContract,
  hashToolBrokerNormalizedResult,
  hashToolBrokerReplayInput,
  hashToolBrokerRequest,
  type ToolBrokerExecutionSnapshotV2,
} from './replay/HistoricalReplayContracts'
import { toolBrokerRereadNotice } from './ToolBrokerFreshReplay'
import type { ToolBrokerBriefConnectorSourceEvidence } from './ToolBrokerBriefSourceAuthority'

type AnyProviderAdapter = ProviderAdapter<any, any>
const MAX_EXHAUSTIVE_SEARCH_RECORDS = 100
const SEVDESK_INVOICE_DATE_SCAN_RECORDS = 1_000

/**
 * The adapter flags every full result window (`RESULT_WINDOW_LIMITED`) because it cannot see page
 * metadata. Where the source itself states that nothing lies beyond the window, the note would be
 * a false alarm, and it is withdrawn here.
 */
function withdrawResultWindowWarning(result: { warnings: ToolBrokerWarning[] }): void {
  result.warnings = result.warnings.filter((warning) => warning.code !== RESULT_WINDOW_LIMITED_CODE)
}
const MOCO_INVOICE_AGGREGATE_PAGE_SIZE = 100
/** One bounded page of `GET /companies?term=` is enough to resolve a named customer. */
const MOCO_CUSTOMER_LOOKUP_PAGE_SIZE = 25
const MOCO_INVOICE_AGGREGATE_MAX_RECORDS = 1_000
const MOCO_INVOICE_AGGREGATE_MAX_PAGES =
  MOCO_INVOICE_AGGREGATE_MAX_RECORDS / MOCO_INVOICE_AGGREGATE_PAGE_SIZE + 1
const TOOL_BROKER_REPLAY_INPUT_MAX_BYTES = 64 * 1024
const TOOL_BROKER_FRESH_REPLAY_LINEAGE_SCHEMA = 'sara.toolbroker.fresh-replay-lineage.v1'
const CONNECTOR_SOURCE_REPLAY_UNAVAILABLE_MESSAGE =
  'This live provider result has no exact credential revision and will be re-read instead of replayed.'
const BRIEF_FRESH_ONLY_SOURCE_LIMITATION =
  'A connector source was read live without an exact credential revision; this brief cannot reuse the stored result and will re-read that source on a future request.'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type ToolBrokerRereadNotice = ReturnType<typeof toolBrokerRereadNotice>

function parseToolBrokerRereadNotice(value: unknown): ToolBrokerRereadNotice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  if (typeof source.re_read_at !== 'string' || source.stored_result_reused !== false) {
    return undefined
  }
  try {
    const expected = toolBrokerRereadNotice(source.re_read_at)
    return source.message === expected.message ? expected : undefined
  } catch {
    return undefined
  }
}

interface FreshProviderReplayContext {
  startedAt: string
  rootIdempotencyKey: string
  parentRunId: string
  generation: number
}

class StoredProviderReplayUnavailable extends Error {
  constructor(
    readonly runId: string,
    readonly idempotencyKey: string
  ) {
    super('Stored provider replay could not be authorized.')
  }
}

function freshProviderReadKey(runId: string): string {
  return `toolbroker:fresh:${createHash('sha256')
    .update(`provider\u0000${runId}\u0000${randomUUID()}`)
    .digest('hex')}`
}

function isCanonicalBriefRefreshDescendant(input: {
  run: Record<string, any>
  expectedRootKey: string
}): boolean {
  const lineage = input.run.plan_json?.fresh_replay_lineage
  return Boolean(
    typeof input.run.idempotency_key === 'string' &&
    /^toolbroker:fresh:[a-f0-9]{64}$/.test(input.run.idempotency_key) &&
    lineage &&
    typeof lineage === 'object' &&
    !Array.isArray(lineage) &&
    lineage.schema === TOOL_BROKER_FRESH_REPLAY_LINEAGE_SCHEMA &&
    lineage.root_idempotency_key === input.expectedRootKey &&
    typeof lineage.parent_run_id === 'string' &&
    lineage.parent_run_id.length > 0 &&
    Number.isSafeInteger(lineage.generation) &&
    lineage.generation === 1
  )
}

export interface ToolBrokerProgressEvent {
  progressKey: string
  label: string
}

export type ToolBrokerProgressReporter = (event: ToolBrokerProgressEvent) => Promise<void> | void

export interface ExecuteToolBrokerReadInput {
  tenantId: string
  requestedBy?: string | null
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  /** Explicit server-owned continuation authority for headless runs. */
  serverRunLineage?: ToolBrokerServerRunLineage | null
  toolBrokerSessionId?: string | null
  toolBrokerRunConstants?: ToolBrokerRunConstants
  capabilityGraphSnapshotId?: string | null
  idempotencyKey?: string | null
  /** Authenticated server runtime thread; never populated from model arguments. */
  chatThreadId?: string | null
  surface?: 'chat' | 'task' | 'chore' | 'api' | 'worker'
  /** Server-owned evaluation origin. Normal Canonical-agent chat calls omit this. */
  executionRole?: ToolBrokerRolloutExecutionRole
  /** Server-only final workspace envelope budget; never sourced from tool arguments. */
  workspaceResultFits?: (output: ExecuteToolBrokerReadOutput) => boolean
  /** Set by the Broker pager: the mails earlier pages of this read delivered. Never a caller's claim. */
  deliveredMail?: DeliveredMail
  /** Server-side sizing of the exact SDK reply, including its continuation envelope. */
  reserveSdkResult?: (output: ExecuteToolBrokerReadOutput) => boolean
  /** Server-only orchestration, never populated by tool arguments. */
  workspaceReadRequest?: WorkspaceReadRequestOperation
  /** Server-owned paging instruction; never a cursor or source selector. */
  pageNext?: boolean
  /** Set by the Broker pager after resolving the authenticated query and retained position. */
  workspaceReadDeadline?: BrokerWorkspaceReadDeadline
  /** Internal data.query enumeration; never supplied by a model argument as authority. */
  dataQueryAll?: boolean
  dataQueryCount?: boolean
  dataQueryResumeId?: string
  dataQueryDeadline?: number
  requestQuestion?: string
  requestAgentId?: string
  intent: ToolBrokerIntent
  shouldCancel?: () => Promise<boolean>
  onProgress?: ToolBrokerProgressReporter
  signal?: AbortSignal
}

interface ChatBrokerPagingScope {
  tenantId: string
  requestedBy: string
  chatThreadId: string
  agentSessionId: string
  toolBrokerSessionId?: string
}

function chatBrokerPagingScope(db: Kysely<any>, scope: ChatBrokerPagingScope) {
  const sessionId = scope.toolBrokerSessionId
  let session = db.selectFrom('tool_broker_session').select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('agent_session_id', '=', scope.agentSessionId)
    .where('chat_thread_id', '=', scope.chatThreadId)
  session = sessionId
    ? session.where('id', '=', sessionId)
    : session.whereRef('tool_broker_session.id', '=', 'tool_broker_run.tool_broker_session_id')
      .where('status', 'in', [...REUSABLE_SESSION_STATUSES])
      .where('expires_at', '>', new Date())
  return sql<boolean>`agent_session_id = ${scope.agentSessionId}
    ${sessionId ? sql`AND tool_broker_session_id = ${sessionId}` : sql``}
    AND surface = 'chat'
    AND EXISTS (${session})`
}

function brokerPagingStateQuery(db: Kysely<any>, scope: {
  tenantId: string; requestedBy: string; chatThreadId?: string | null; surface: string
}, pagingScope: ReturnType<typeof chatBrokerPagingScope> | null, query?: string) {
  let roots = db.selectFrom('tool_broker_run')
    .select(['id', 'plan_json', 'tool_broker_session_id', 'agent_session_run_id'])
    .where('tenant_id', '=', scope.tenantId).where('requested_by', '=', scope.requestedBy)
  if (query !== undefined) roots = roots.where(sql<boolean>`plan_json #>> '{s13_paging,query}' = ${query}`)
  roots = roots
    .where(sql<boolean>`plan_json #>> '{s13_paging,thread}' = ${scope.chatThreadId ?? ''}`)
    .where(sql<boolean>`plan_json #>> '{s13_paging,surface}' = ${scope.surface}`)
  return pagingScope ? roots.where(pagingScope).where('status', 'in', ['completed', 'partial']) : roots
}

/** The current root of every exact query. A replaced root never comes back. */
function currentBrokerPagingRoots(roots: ReturnType<typeof brokerPagingStateQuery>) {
  const queryKey = sql<string>`plan_json #>> '{s13_paging,query}'`
  return roots.select('updated_at')
    .where('agent_session_run_id', 'is not', null)
    .where(queryKey, 'is not', null)
    .distinctOn(['tool_broker_session_id', queryKey])
    .orderBy('tool_broker_session_id').orderBy(queryKey).orderBy('created_at', 'desc').orderBy('id', 'desc')
}

export type ChatReadContinuation =
  | { status: 'open'; expires_at?: string | null; operation: 'workspace_read' | 'connected_system_read' | 'data.query'; arguments: Record<string, unknown> }
  | { status: 'expired'; expires_at: string; operation: 'workspace_read' | 'connected_system_read' | 'data.query'; arguments: Record<string, unknown> }
  | { status: 'none' | 'unavailable' }

function projectChatReadContinuation(operation: Extract<ChatReadContinuation, { status: 'open' }>['operation'],
  input: Record<string, unknown>, expires_at: string | null): ChatReadContinuation {
  const { status_message: _progress, ...selectors } = input
  if (operation === 'data.query') {
    delete selectors.operation
    delete selectors.domain
  }
  const argumentsWithoutCursors = stripToolBrokerPagingForModel(selectors) as Record<string, unknown>
  if (expires_at && Date.parse(expires_at) <= Date.now()) {
    return { status: 'expired', expires_at, operation, arguments: argumentsWithoutCursors }
  }
  return { status: 'open', expires_at, operation, arguments: { ...argumentsWithoutCursors, page: 'next' } }
}

/** Project the newest reachable read for this chat. The ordinary reader still checks exact selectors and live source rights. */
export async function loadLatestChatReadContinuation(db: Kysely<any>, scope: ChatBrokerPagingScope & {
  before: Date
  disabledRunIds: ReadonlySet<string>
}): Promise<ChatReadContinuation> {
  const roots = currentBrokerPagingRoots(brokerPagingStateQuery(db, { ...scope, surface: 'chat' }, chatBrokerPagingScope(db, scope))
    .where('created_at', '<', scope.before))
  // Select the current root per exact query before checking for work, so an exhausted
  // replacement never revives a superseded checkpoint with pages still in its queue.
  let open = db.selectFrom(roots.as('root')).selectAll()
    .where(sql<boolean>`(plan_json #> '{s13_paging,pending,0}' IS NOT NULL
      OR plan_json #> '{s13_paging,deferred,0}' IS NOT NULL
      OR plan_json #> '{s13_paging,mcpFragmentIndex}' IS NOT NULL)`)
  if (scope.disabledRunIds.size) open = open.where('agent_session_run_id', 'not in', [...scope.disabledRunIds])
  const row = await open.orderBy('updated_at', 'desc').orderBy('id', 'desc').executeTakeFirst()
  if (!row) return { status: 'none' }
  const state = restoreBrokerPagingState(row.plan_json?.s13_paging)
  if (!state || state.rootRunId !== row.id || brokerPagingQuery(state.rootTask.intent, 'chat') !== state.query) {
    return { status: 'unavailable' }
  }

  // Mirror the broker's page order. Receipt-only continuations have no signed cursor expiry.
  const next = (state.deferred[0] ?? state.pending[0])?.intent
  let expiresAt: string | null = null
  for (const [field, value] of Object.entries(next?.workspace ?? next ?? {})) {
    if (typeof value !== 'string' || !/(^|_)cursor$|^(continuation_token|after|events_after|record_ref)$/.test(field)) continue
    const cursorScope = { tenantId: scope.tenantId, actorId: scope.requestedBy }
    expiresAt = field === 'knowledge_cursor' && value.length > READ_CURSOR_MAX_LENGTH
      ? readStoredCursorExpiresAt(value, cursorScope) : readCursorExpiresAt(value, cursorScope)
    if (expiresAt) break
  }
  const intent = state.rootTask.intent
  if (intent.workspace?.domain === 'knowledge') {
    return projectChatReadContinuation('workspace_read', intent.workspace, expiresAt)
  }

  // Structured reads need the original data.query arguments, not a reconstruction from translated filters.
  // Match the exact root receipt inside its authorized agent run and retrieve only the tool's input.
  const receipt = sql`CASE WHEN pg_input_is_valid(result_json->>'tool_result', 'jsonb')
    THEN (result_json->>'tool_result')::jsonb END`
  const step = await db.selectFrom('agent_session_step').select(['tool_key', 'input_json', 'normalized_input_json'])
    .where('tenant_id', '=', scope.tenantId).where('session_id', '=', scope.agentSessionId)
    .where('run_id', '=', row.agent_session_run_id).where('status', '=', 'completed')
    .where('tool_key', 'in', withLegacyToolNames(['workspace_read', 'connected_system_read']))
    .where(sql<boolean>`COALESCE((${receipt})#>>'{receipt,id}', (${receipt})->>'broker_run_id') = ${row.id}::text`)
    .orderBy('step_index').executeTakeFirst()
  const input = step?.normalized_input_json ?? step?.input_json
  if (!step || !input || typeof input !== 'object' || Array.isArray(input)) return { status: 'unavailable' }
  const toolName = normalizeLegacyToolName(step.tool_key)
  if (toolName !== 'workspace_read' && toolName !== 'connected_system_read') return { status: 'unavailable' }
  return projectChatReadContinuation(input.operation === 'data.query' ? 'data.query' : toolName, input, expiresAt)
}

export interface ExecuteToolBrokerReadOutput {
  /** Server-computed publication projection; canonical raw records remain in result. */
  model_view?: unknown
  paging?: { page_choice_ms: number; page_choice_calls: number; has_more: boolean; read_pages: number; next_cursor?: string; count?: number; reason?: string }
  broker_run_id: string
  trace_id: string
  capability: {
    id: string
    version: string
    adapter_id: string
    adapter_version: string
  }
  result: ToolBrokerReadResult<unknown>
  suggested_sources: Array<{
    title: string
    url: string
    kind: 'uconnector_connection' | 'uconnector_resource'
    entity_type: 'uconnector_connection' | 'uconnector_resource'
    entity_id: string
    tool: 'connected_system_read'
    purpose: 'source'
    description: string
  }>
  fresh_reexecution?: ToolBrokerRereadNotice
  source_replay?: {
    status: 'unavailable'
    reason: 'credential_revision_unavailable'
    message: string
  }
}

export interface ExecuteToolBrokerMultiSourceReadOutput {
  mode: 'multi_source'
  status: 'success' | 'partial' | 'error'
  sources: Array<
    | {
        provider: string
        connection_id: string | null
        broker_run_id: string
        status: 'success'
        output: ExecuteToolBrokerReadOutput
      }
    | {
        provider: string
        connection_id: string | null
        broker_run_id: string | null
        status: 'error'
        error: Record<string, unknown>
      }
  >
}

const failedReadRunIds = new WeakMap<Error, string>()

function connectionDescriptor(connection: ConnectorConnection): ToolBrokerConnectionDescriptor {
  return {
    id: connection.id,
    display_name: connection.display_name,
    base_url: connection.base_url,
    mcp_url: connection.mcp_url,
    status: connection.overall_status ?? connection.status,
    connector_key: connection.connector_key ?? null,
    canonical_account_id: connection.canonical_account_id ?? null,
    connector_definition_revision_id: connection.connector_definition_revision_id ?? null,
    connector_definition_hash: connection.connector_definition_hash ?? null,
    config_revision: connection.config_revision ?? null,
    metadata_json: connection.metadata_json,
  }
}

function resourceDescriptor(resource: ConnectorResource): ToolBrokerResourceDescriptor {
  return {
    id: resource.id,
    resource_key: resource.resource_key,
    display_name: resource.display_name,
    source_type: resource.source_type,
    operations: resource.operations_json,
  }
}

function connectorReadCursorBinding(input: {
  tenantId: string
  principalId: string
  graphSnapshot: { id: string; graph_hash: string }
  intent: ToolBrokerIntent
  adapter: AnyProviderAdapter
  adapterManifestHash: string
  connection: ConnectorConnection
  resource: ConnectorResource
  sourceAuthorization: ToolBrokerConnectorSourceTarget | null
  request: { method: string; path: string; query: Record<string, unknown> }
  context: ConnectorContext
}): { scope: { tenantId: string; principalId: string }; binding: CapabilityManifestCursorBinding } {
  // Search page size and presentation do not select records. Validation still bounds count;
  // filters, ordering, source/actor authority and the normalized mode remain bound.
  const {
    read_cursor: _readCursor,
    status_message: _statusMessage,
    result_level: _resultLevel,
    count,
    ...semanticIntent
  } = input.intent as ToolBrokerIntent & { status_message?: string }
  const boundIntent = {
    ...(input.intent.mode === 'search' ? semanticIntent : { ...semanticIntent, count }),
    // Explicit and omitted selectors bind the same resolved account, never the whole inventory.
    connection_id: input.connection.canonical_account_id ?? input.connection.id,
  }
  const boundQuery = { ...input.request.query }
  if (input.intent.mode === 'search') delete boundQuery.limit
  const connection = input.connection
  return {
    scope: { tenantId: input.tenantId, principalId: input.principalId },
    binding: {
      snapshot: `${input.graphSnapshot.id}:${input.graphSnapshot.graph_hash}`,
      inventory: hashCapabilityGraphValue({
        target: {
          connection_id: connection.id,
          canonical_account_id: connection.canonical_account_id ?? null,
          connector_key: connection.connector_key ?? null,
          definition_revision_id: connection.connector_definition_revision_id ?? null,
          definition_hash: connection.connector_definition_hash ?? null,
          config_revision: connection.config_revision ?? null,
          credential_api_key_id: connection.credential_api_key_id ?? null,
          credential_revision: connection.credential_revision ?? null,
          resource_id: input.resource.id,
          resource_key: input.resource.resource_key,
        },
        source_authorization: input.sourceAuthorization,
        capability: {
          id: input.adapter.capability_card.id,
          version: input.adapter.capability_card.version,
          adapter_id: input.adapter.adapter_id,
          adapter_version: input.adapter.adapter_version,
          normalized_schema_version: input.adapter.capability_card.normalized_schema_version,
          manifest_hash: input.adapterManifestHash,
        },
        actor_context: { principal: input.context.principal },
      }),
      request: hashCapabilityGraphValue({
        intent: boundIntent,
        operation: {
          method: input.request.method,
          path: input.request.path,
          query: boundQuery,
        },
      }),
    },
  }
}

function currentConnectorReadBindingMatches(input: {
  binding: ConnectorOperationReadResult['read_binding']
  connection: ConnectorConnection
  adapter: AnyProviderAdapter
  sourceAuthorization: ToolBrokerConnectorSourceTarget | null
}): boolean {
  const binding = input.binding
  const canonicalAccountId = input.connection.canonical_account_id
  return Boolean(
    binding &&
      canonicalAccountId &&
      binding.connection_id === canonicalAccountId &&
      binding.connection_handle?.kind === 'integration_account' &&
      binding.connection_handle.id === canonicalAccountId &&
      binding.capability_id === input.adapter.capability_card.id &&
      binding.capability_version === input.adapter.capability_card.version &&
      binding.definition_id === input.connection.connector_definition_revision_id &&
      binding.definition_hash === input.connection.connector_definition_hash &&
      binding.adapter_id === input.adapter.adapter_id &&
      binding.adapter_version === input.adapter.adapter_version &&
      binding.config_revision === input.connection.config_revision &&
      binding.credential_revision ===
        (input.sourceAuthorization?.credential_revision ??
          input.connection.credential_revision ??
          null) &&
      typeof binding.operation_key === 'string' &&
      binding.operation_key.length > 0
  )
}

function errorPayload(error: unknown): Record<string, unknown> {
  return normalizeToolBrokerError(error).toJSON()
}

/**
 * The session state a CONNECTOR read claims. Unchanged from what `attachSessionResult` used to
 * build inline; lifted to a named function so the internal path's decision not to claim `matched`
 * is visible as a decision rather than as an omission.
 */
export function providerMatchedStatePatch(
  adapter: { provider: string },
  intent: ToolBrokerIntent,
  output: ExecuteToolBrokerReadOutput
): Record<string, unknown> {
  const connectionId =
    output.suggested_sources.find((source) => source.kind === 'uconnector_connection')?.entity_id ??
    intent.connection_id ??
    null
  return {
    matched: {
      capability_id: output.capability.id,
      capability_version: output.capability.version,
      provider: adapter.provider,
      entity: intent.entity,
      mode: intent.mode,
      connection_id: connectionId,
    },
  }
}

function idempotencyKey(input: ExecuteToolBrokerReadInput, adapter: AnyProviderAdapter): string {
  if (input.idempotencyKey?.trim()) return input.idempotencyKey.trim()
  const stable = JSON.stringify({
    session_run_id: input.agentSessionRunId ?? randomUUID(),
    adapter_id: adapter.adapter_id,
    intent: input.intent,
  })
  return `toolbroker:${createHash('sha256').update(stable).digest('hex')}`
}

interface PinnedCapabilityTarget {
  capability: ToolBrokerCapabilityAvailability
  connectionId: string
  resourceId: string
  resourceKey: string
}

function sameConnectorSourceTarget(
  left: ToolBrokerConnectorSourceTarget,
  right: ToolBrokerConnectorSourceTarget
): boolean {
  return (
    left.connection_id === right.connection_id &&
    left.resource_id === right.resource_id &&
    left.resource_key === right.resource_key &&
    left.provider === right.provider &&
    left.entity === right.entity &&
    left.capability_id === right.capability_id &&
    left.capability_version === right.capability_version &&
    left.adapter_id === right.adapter_id &&
    left.adapter_version === right.adapter_version &&
    left.credential_api_key_id === right.credential_api_key_id &&
    left.credential_revision === right.credential_revision &&
    left.mcp_binding_hash === right.mcp_binding_hash
  )
}

function storedServerRunLineageMatches(
  executionSnapshot: unknown,
  expected: ToolBrokerServerRunLineage | null | undefined
): boolean {
  if (!expected || !executionSnapshot || typeof executionSnapshot !== 'object') return false
  const stored = (executionSnapshot as Record<string, unknown>).server_run_lineage
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false
  const lineage = stored as Record<string, unknown>
  return (
    lineage.schema === 'sara.toolbroker.server-run-lineage.v1' &&
    lineage.kind === expected.kind &&
    lineage.run_id === expected.runId
  )
}

function providerRunBindingMatches(input: {
  run: Record<string, any>
  requestedBy: string | null
  capabilityId: string
  capabilityVersion: string
  adapterId: string
  adapterVersion: string
  normalizedSchemaVersion: string
  capabilityGraphSnapshotId: string
  agentSessionRunId: string | null
  serverRunLineage: ToolBrokerServerRunLineage | null
  intent: Record<string, unknown>
  target: PinnedCapabilityTarget
}): boolean {
  const snapshot = input.run.execution_snapshot_json
  const target =
    snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
      ? (snapshot as Record<string, unknown>).target
      : null
  const storedTarget =
    target && typeof target === 'object' && !Array.isArray(target)
      ? (target as Record<string, unknown>)
      : null
  const storedLineage =
    snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
      ? (snapshot as Record<string, unknown>).server_run_lineage
      : null
  const serverLineageMatches =
    input.requestedBy !== null ||
    (input.serverRunLineage
      ? storedServerRunLineageMatches(snapshot, input.serverRunLineage)
      : storedLineage === null || storedLineage === undefined)
  return (
    (input.run.requested_by ?? null) === input.requestedBy &&
    (input.requestedBy !== null ||
      (input.run.agent_session_run_id ?? null) === input.agentSessionRunId) &&
    serverLineageMatches &&
    input.run.capability_id === input.capabilityId &&
    input.run.capability_version === input.capabilityVersion &&
    input.run.adapter_key === input.adapterId &&
    input.run.adapter_version === input.adapterVersion &&
    input.run.normalized_schema_version === input.normalizedSchemaVersion &&
    input.run.capability_graph_snapshot_id === input.capabilityGraphSnapshotId &&
    hashCapabilityGraphValue(input.run.intent_json) === hashCapabilityGraphValue(input.intent) &&
    storedTarget?.connection_id === input.target.connectionId &&
    storedTarget?.resource_id === input.target.resourceId &&
    storedTarget?.resource_key === input.target.resourceKey
  )
}

interface DurableCancellationMonitor {
  tenantId: string
  runs: Map<string, { checkedAt: number | null; cancelled: boolean }>
  checking: boolean
  timer: ReturnType<typeof setInterval>
}

// Every tool call builds its own service. The monitors belong to the shared database handle and abort
// registry, so parallel reads of one agent run really are asked for in one statement per tick.
const sharedCancellationMonitors = new WeakMap<object, WeakMap<object, Map<string, DurableCancellationMonitor>>>()

function cancellationMonitorsOf(db: object, aborts: object): Map<string, DurableCancellationMonitor> {
  let byRegistry = sharedCancellationMonitors.get(db)
  if (!byRegistry) sharedCancellationMonitors.set(db, byRegistry = new WeakMap())
  let monitors = byRegistry.get(aborts)
  if (!monitors) byRegistry.set(aborts, monitors = new Map())
  return monitors
}

export class ToolBrokerService {
  private readonly cancellationMonitorByRun = new Map<string, DurableCancellationMonitor>()
  private readonly adapters: AnyProviderAdapter[]
  private readonly directReadAdapters: AnyProviderAdapter[]
  /**
   * Progress-frame writes, ordered per run and drained behind the call.
   *
   * Built over this service's own run service, so an injected fake is what gets written to and a
   * test sees the same rows it always did -- just after the call rather than during it.
   */
  private readonly progressEvents = new ToolBrokerProgressEventQueue((event) =>
    timeStepAwait('broker.progress.persist_ms', () => this.runs.appendEvent(event as never))
  )

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    private readonly connector: ConnectorGateway = new LegacyUconnectorBridge(db),
    private readonly runs: ToolBrokerRunService = new ToolBrokerRunService(db),
    adapters: AnyProviderAdapter[] = defaultToolBrokerDirectReadAdapters(),
    private readonly rollout: Pick<
      ToolBrokerRolloutService,
      'assertExecutionAllowed'
    > = new ToolBrokerRolloutService(db),
    private readonly aborts: BrokerRunAbortRegistry = toolBrokerRunAbortRegistry,
    private readonly capabilityGraphs: Pick<CapabilityGraphSnapshotService, 'getCurrentSnapshot'> &
      Partial<
        Pick<CapabilityGraphSnapshotService, 'getSnapshotById' | 'getWorkspaceReadPin'>
      > = new CapabilityGraphSnapshotService(db),
    private readonly sessions: Pick<
      ToolBrokerSessionService,
      'markBrokerRunActive' | 'attachBrokerRun' | 'close'
    > &
      // Optional so an injected fake need not implement it; without it the failure is simply
      // reported as before, with the session state left unstated rather than guessed at.
      Partial<Pick<ToolBrokerSessionService, 'getStatus' | 'getRecordBindingState'>> =
        new ToolBrokerSessionService(db),
    /**
     * How often the durable cancellation monitor asks whether this run was cancelled.
     *
     * One SELECT per tick for the whole duration of the executor call, so at 250 ms a four-second
     * read spent sixteen round trips asking a question that was almost always answered "no". A
     * read is not a long-running write: a second of extra cancellation latency is not noticeable
     * against the read it is cancelling, and it costs a quarter of the queries.
     */
    private readonly cancellationPollMs = 1_000,
    /*
     * Internal capabilities the Broker can execute itself. They are NOT provider
     * adapters: there is no connection to discover, no credential to bind and no
     * resource to expand, so they implement the narrower
     * `ToolBrokerInternalCapabilityExecutor` port instead.
     */
    private readonly internalExecutors: ToolBrokerInternalCapabilityExecutor[] = defaultToolBrokerInternalCapabilityExecutors(
      db
    )
  ) {
    this.directReadAdapters = adapters
    const adaptersByVersion = new Map<string, AnyProviderAdapter>()
    for (const adapter of [...defaultToolBrokerRuntimeAdapters(), ...adapters]) {
      adaptersByVersion.set(`${adapter.adapter_id}\u0000${adapter.adapter_version}`, adapter)
    }
    this.adapters = [...adaptersByVersion.values()]
  }

  private async previousIssuedDealFilters(input: ExecuteToolBrokerReadInput,
    token: string): Promise<Record<string, unknown> | null> {
    if (!input.toolBrokerSessionId && !input.agentSessionRunId) return null
    try {
      let query = this.db.selectFrom('tool_broker_run').select('intent_json')
        .where('tenant_id', '=', input.tenantId)
        .where('requested_by', input.requestedBy ? '=' : 'is', input.requestedBy ?? null)
        .where('capability_id', '=', 'crm.deal.search')
        .where('adapter_key', '=', 'pipedrive.crm.deal.search')
        .where('status', 'in', ['partial', 'completed'])
        .where(sql<boolean>`result_json #>> '{result,continuation,token}' = ${token}`)
      if (input.toolBrokerSessionId) query = query.where('tool_broker_session_id', '=', input.toolBrokerSessionId)
      if (input.agentSessionRunId) query = query.where('agent_session_run_id', '=', input.agentSessionRunId)
      const row = await query.executeTakeFirst()
      const filters = row?.intent_json?.filters
      return filters && typeof filters === 'object' && !Array.isArray(filters)
        ? { ...(filters.status !== undefined ? { status: filters.status } : {}),
            ...(filters.owner_id !== undefined ? { owner_id: filters.owner_id } : {}) }
        : row ? {} : null
    } catch { return null }
  }

  private async findVerifiedIssuedConnectorCursor(
    input: ExecuteToolBrokerReadInput,
    rejectedToken: string,
    binding: ReturnType<typeof connectorReadCursorBinding>
  ): Promise<string | null> {
    const parts = rejectedToken.split('.')
    if (parts.length !== 3 || parts[0] !== 'cm1' || !/^[A-Za-z0-9_-]{43}$/.test(parts[2]!) ||
      (!input.toolBrokerSessionId && !input.agentSessionRunId)) return null
    try {
      let query = this.db.selectFrom('tool_broker_run')
        .select('result_json')
        .where('tenant_id', '=', input.tenantId)
        .where('requested_by', input.requestedBy ? '=' : 'is', input.requestedBy ?? null)
        .where('status', 'in', ['partial', 'completed'])
        .where(sql<boolean>`right(result_json #>> '{result,continuation,token}', 44) = ${'.' + parts[2]}`)
      if (input.toolBrokerSessionId) query = query.where('tool_broker_session_id', '=', input.toolBrokerSessionId)
      if (input.agentSessionRunId) query = query.where('agent_session_run_id', '=', input.agentSessionRunId)
      const issued = new Set<string>()
      for (const row of await query.execute()) {
        const token = row.result_json?.result?.continuation?.token
        if (typeof token !== 'string') continue
        try {
          openCapabilityOpaqueCursor({ token, ...binding })
          issued.add(token)
        } catch {
          // Expired tokens and changed actor/source/query/definition bindings stay refused.
        }
      }
      return issued.size === 1 ? [...issued][0]! : null
    } catch {
      // Failure to find verifiable stored bytes does not make a rejected cursor executable.
      return null
    }
  }

  /**
   * Live authorization for an immutable connector source leaf.
   *
   * This is an internal server seam for aggregate replay owners. It accepts no caller/model
   * identity and returns only a decision: the exact current adapter, rollout, connection,
   * credential epoch, and resource must still match the captured leaf.
   */
  async authorizeSourceAuthorization(input: {
    tenantId: string
    sourceAuthorization: ToolBrokerConnectorSourceTarget
  }): Promise<boolean> {
    return this.authorizeConnectorSourceAuthorization({
      ...input,
      executionRole: 'user',
    })
  }

  /**
   * Resolves the canonical connector evidence already attached to one terminal Broker run.
   *
   * An exact descriptor remains the only authority that may reopen stored bytes. A fresh result
   * produced without a credential revision can only prove that the current WorkPlanner child ran
   * and produced this bounded inline result; it is deliberately marked fresh-only so an aggregate
   * may publish its current answer without turning those bytes into replay authority.
   */
  async getBriefSourceEvidenceForRun(input: {
    tenantId: string
    requestedBy: string | null
    brokerRunId: string
    workPlannerRunId: string
    nodeKey: string
    attempt: number
  }): Promise<ToolBrokerBriefConnectorSourceEvidence> {
    const unavailable = (reason: string): ToolBrokerBriefConnectorSourceEvidence => ({
      kind: 'unavailable',
      reason,
    })
    const run = await this.runs.get(input.tenantId, input.brokerRunId)
    if (!run || (run.status !== 'completed' && run.status !== 'partial')) {
      return unavailable('nested_run_not_terminal')
    }
    const requester = typeof run.requested_by === 'string' ? run.requested_by : null
    if (requester !== input.requestedBy) return unavailable('nested_run_requester_mismatch')
    const expectedRootKey = `toolbroker-brief:${input.workPlannerRunId}:${input.nodeKey}:attempt:${input.attempt}`
    if (
      !storedServerRunLineageMatches(run.execution_snapshot_json, {
        kind: 'workplanner_run',
        runId: input.workPlannerRunId,
      }) ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      (run.idempotency_key !== expectedRootKey &&
        !isCanonicalBriefRefreshDescendant({ run, expectedRootKey }))
    ) {
      return unavailable('nested_run_lineage_mismatch')
    }

    const snapshotTarget = run.execution_snapshot_json?.target
    if (
      !snapshotTarget ||
      typeof snapshotTarget !== 'object' ||
      Array.isArray(snapshotTarget) ||
      typeof (snapshotTarget as Record<string, unknown>).connection_id !== 'string' ||
      typeof (snapshotTarget as Record<string, unknown>).resource_id !== 'string' ||
      typeof (snapshotTarget as Record<string, unknown>).resource_key !== 'string'
    ) {
      return unavailable('nested_run_target_invalid')
    }
    const sourceAuthorization = parseToolBrokerSourceSetAuthorization(
      run.execution_snapshot_json?.source_authorization
    )
    if (sourceAuthorization) {
      if (
        sourceAuthorization.email_scopes.length !== 0 ||
        sourceAuthorization.connector_targets.length !== 1
      ) {
        return unavailable('nested_run_source_authorization_invalid')
      }
      const target = sourceAuthorization.connector_targets[0]!
      if (
        (snapshotTarget as Record<string, unknown>).connection_id !== target.connection_id ||
        (snapshotTarget as Record<string, unknown>).resource_id !== target.resource_id ||
        (snapshotTarget as Record<string, unknown>).resource_key !== target.resource_key ||
        run.capability_id !== target.capability_id ||
        run.capability_version !== target.capability_version ||
        run.adapter_key !== target.adapter_id ||
        run.adapter_version !== target.adapter_version
      ) {
        return unavailable('nested_run_source_authorization_mismatch')
      }
      return {
        kind: 'exact',
        nested_run_id: run.id,
        source_authorization: target,
      }
    }
    if (run.execution_snapshot_json?.source_authorization != null) {
      return unavailable('nested_run_source_authorization_malformed')
    }

    const result = run.result_json
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return unavailable('brief_fresh_recovery_required')
    }
    const durable = result as Record<string, unknown>
    const capability = durable.capability
    const sourceReplay = durable.source_replay
    const freshNotice = parseToolBrokerRereadNotice(durable.fresh_reexecution)
    if (
      durable.broker_run_id !== run.id ||
      durable.trace_id !== run.trace_id ||
      !durable.result ||
      typeof durable.result !== 'object' ||
      Array.isArray(durable.result) ||
      !capability ||
      typeof capability !== 'object' ||
      Array.isArray(capability) ||
      (capability as Record<string, unknown>).id !== run.capability_id ||
      (capability as Record<string, unknown>).version !== run.capability_version ||
      (capability as Record<string, unknown>).adapter_id !== run.adapter_key ||
      (capability as Record<string, unknown>).adapter_version !== run.adapter_version ||
      !sourceReplay ||
      typeof sourceReplay !== 'object' ||
      Array.isArray(sourceReplay) ||
      (sourceReplay as Record<string, unknown>).status !== 'unavailable' ||
      (sourceReplay as Record<string, unknown>).reason !== 'credential_revision_unavailable' ||
      (sourceReplay as Record<string, unknown>).message !==
        CONNECTOR_SOURCE_REPLAY_UNAVAILABLE_MESSAGE
    ) {
      return unavailable('brief_fresh_recovery_required')
    }
    return {
      kind: 'fresh_only',
      nested_run_id: run.id,
      ...(freshNotice ? { fresh_reexecution: freshNotice } : {}),
      limitation: BRIEF_FRESH_ONLY_SOURCE_LIMITATION,
    }
  }

  async getStoredSourceAuthorizationForRun(input: {
    tenantId: string
    requestedBy: string | null
    brokerRunId: string
    workPlannerRunId: string
    nodeKey: string
    attempt: number
  }): Promise<ToolBrokerConnectorSourceTarget | null> {
    const run = await this.runs.get(input.tenantId, input.brokerRunId)
    if (!run || (run.status !== 'completed' && run.status !== 'partial')) return null
    if ((run.requested_by ?? null) !== input.requestedBy) return null
    const expectedRootKey = `toolbroker-brief:${input.workPlannerRunId}:${input.nodeKey}:attempt:${input.attempt}`
    if (
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      !storedServerRunLineageMatches(run.execution_snapshot_json, {
        kind: 'workplanner_run',
        runId: input.workPlannerRunId,
      }) ||
      (run.idempotency_key !== expectedRootKey &&
        !isCanonicalBriefRefreshDescendant({ run, expectedRootKey }))
    ) {
      return null
    }
    const parsed = parseToolBrokerSourceSetAuthorization(
      run.execution_snapshot_json?.source_authorization
    )
    if (!parsed || parsed.email_scopes.length !== 0 || parsed.connector_targets.length !== 1) {
      return null
    }
    const target = parsed.connector_targets[0]!
    const snapshotTarget = run.execution_snapshot_json?.target
    if (
      !snapshotTarget ||
      typeof snapshotTarget !== 'object' ||
      Array.isArray(snapshotTarget) ||
      (snapshotTarget as Record<string, unknown>).connection_id !== target.connection_id ||
      (snapshotTarget as Record<string, unknown>).resource_id !== target.resource_id ||
      (snapshotTarget as Record<string, unknown>).resource_key !== target.resource_key ||
      run.capability_id !== target.capability_id ||
      run.capability_version !== target.capability_version ||
      run.adapter_key !== target.adapter_id ||
      run.adapter_version !== target.adapter_version
    ) {
      return null
    }
    return target
  }

  async readMany(
    input: ExecuteToolBrokerReadInput
  ): Promise<ExecuteToolBrokerMultiSourceReadOutput> {
    const requested = input.intent.providers?.map((provider) => provider.trim()) ?? []
    if (requested.length < 2 || requested.some((provider) => !provider)) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'A multi-source read requires at least two non-empty provider keys.',
        retryable: false,
        entity: input.intent.entity,
        field: 'providers',
      })
    }
    if (input.intent.provider?.trim()) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'Choose either provider or ordered providers, not both.',
        retryable: false,
        entity: input.intent.entity,
        field: 'provider',
      })
    }
    if (new Set(requested).size !== requested.length) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'An ordered multi-source read cannot repeat a provider key.',
        retryable: false,
        entity: input.intent.entity,
        field: 'providers',
      })
    }
    if (input.intent.read_cursor) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'A connector continuation belongs to one provider. Resume that provider in a separate read.',
        retryable: false,
        entity: input.intent.entity,
        field: 'read_cursor',
      })
    }
    const sources: ExecuteToolBrokerMultiSourceReadOutput['sources'] = []
    for (const provider of requested) {
      try {
        const childInput: ExecuteToolBrokerReadInput = {
          ...input,
          idempotencyKey: input.idempotencyKey?.trim()
            ? `toolbroker:fanout:${createHash('sha256')
                .update(`${input.idempotencyKey.trim()}\u0000${provider}`)
                .digest('hex')}`
            : input.idempotencyKey,
          intent: {
            ...input.intent,
            provider,
            providers: undefined,
          },
        }
        if (this.internalExecutors.some((executor) => executor.canHandle(childInput.intent))) {
          throw new ToolBrokerError({
            code: 'UNSUPPORTED_INTENT',
            message: 'Multi-source reads are available only for connected provider capabilities.',
            retryable: false,
            provider,
            entity: input.intent.entity,
            field: 'providers',
          })
        }
        const output = await this.read(childInput)
        sources.push({
          provider,
          connection_id:
            output.suggested_sources.find((source) => source.kind === 'uconnector_connection')
              ?.entity_id ?? childInput.intent.connection_id ?? null,
          broker_run_id: output.broker_run_id,
          status: 'success',
          output,
        })
      } catch (error) {
        const normalized = normalizeToolBrokerError(error, {
          provider,
          entity: input.intent.entity,
          aborted: input.signal?.aborted,
        })
        const safeError = { ...normalized.toJSON() }
        delete safeError.raw_message
        sources.push({
          provider,
          connection_id: input.intent.connection_id ?? null,
          broker_run_id:
            error instanceof Error ? failedReadRunIds.get(error) ?? null : null,
          status: 'error',
          error: safeError,
        })
      }
    }
    const successCount = sources.filter((source) => source.status === 'success').length
    return {
      mode: 'multi_source',
      status:
        successCount === sources.length ? 'success' : successCount > 0 ? 'partial' : 'error',
      sources,
    }
  }

  /** One ledger/event stream for the Composer's dependent workspace reads. */
  async readWorkspaceRequest<T>(input: Omit<ExecuteToolBrokerReadInput, 'intent' | 'workspaceReadRequest'>,
    work: (read: WorkspaceRequestReader) => Promise<T>): Promise<T> {
    return withIndependentDatabaseConnectionScope(async () => {
      let value!: T, completed = false, callbackFailed = false, callbackError: unknown
      try {
        await this.read({ ...input, idempotencyKey: input.idempotencyKey ?? `toolbroker:workspace-request:${randomUUID()}`,
          intent: { operation: 'read', capability_id: 'workspace.read', entity: 'workspace', mode: 'read', result_level: 'preview',
            workspace: { domain: 'email', answer_contract: 'list', count: 1 }, count: 1 } as ToolBrokerIntent,
          workspaceReadRequest: async read => {
            try { value = await work(read); completed = true }
            catch (error) { callbackFailed = true; callbackError = error; throw error }
          } })
      } catch (error) {
        // The Broker terminalizes its own typed error, while Composer retains its precise public
        // refusal (including the visible supporting-read deadline and HTTP status).
        if (callbackFailed) throw callbackError
        throw error
      }
      if (!completed) throw new ToolBrokerError({ code: 'PRIOR_RUN_TERMINAL',
        message: 'The stored request audit cannot substitute for a newly assembled Composer context.', retryable: true })
      return value
    })
  }

  async read(input: ExecuteToolBrokerReadInput): Promise<ExecuteToolBrokerReadOutput> {
    const read = () => this.readWithBrokerPaging(input)
    // Injected legacy test doubles retain their original execution path.
    const output = await (typeof this.runs.withReadMeasurements === 'function'
      ? this.runs.withReadMeasurements(read)
      : read())
    if (output.capability.id === MCP_READ_CAPABILITY_ID) {
      input.signal?.throwIfAborted()
      const run = await this.runs.get(input.tenantId, output.broker_run_id)
      const sources = parseToolBrokerSourceSetAuthorization(run?.execution_snapshot_json?.source_authorization)
      const target = sources?.connector_targets[0]
      if (!target || sources?.connector_targets.length !== 1 || sources.email_scopes.length ||
          !(await this.authorizeConnectorSourceAuthorization({ tenantId: input.tenantId,
            sourceAuthorization: target, executionRole: input.executionRole ?? 'user' }))) {
        throw new ToolBrokerError({ code: 'RESOURCE_UNAVAILABLE', retryable: false, provider: 'mcp',
          message: 'The current MCP connection and read approval are required to deliver this evidence.' })
      }
      input.signal?.throwIfAborted()
    }
    return output
  }

  /** A page next call that left selectors out still names one read, if every selector it states belongs to that read
   * and to no other one with pages left. Selectors that differ are never replaced. A direct call may continue a read
   * that a program began: it is the same user, chat and session, and every page is authorized again. The stored read
   * keeps its own collection form, because its signed position belongs to it. */
  private async completePagingSelectors(input: ExecuteToolBrokerReadInput, scope: ReturnType<typeof chatBrokerPagingScope>) {
    let roots = brokerPagingStateQuery(this.db, { tenantId: input.tenantId, requestedBy: input.requestedBy!,
      chatThreadId: input.chatThreadId, surface: input.surface! }, scope)
    if (input.intent.workspace) roots = roots.where(sql<boolean>`plan_json #>> '{s13_paging,rootTask,intent,workspace,domain}' = ${input.intent.workspace.domain}`)
    const rows = await this.db.selectFrom(currentBrokerPagingRoots(roots).as('root')).selectAll().orderBy('updated_at', 'desc').execute()
    const reads = new Map<string, { row: typeof rows[number]; state: BrokerPagingState; omitted: Record<string, unknown> }>()
    for (const row of rows) {
      const state = restoreBrokerPagingState((row.plan_json as Record<string, unknown>)?.s13_paging)
      const omitted = state && omittedPagingSelectors(input.intent, state.rootTask.intent)
      if (!state || !omitted) continue
      const read = pagingReadIdentity(state.rootTask.intent), known = reads.get(read)
      const hasPages = (state: BrokerPagingState) => state.pending.length + state.deferred.length > 0
      // The newest one stands for a read made twice, unless only the older one has pages left.
      if (!known || !hasPages(known.state) && hasPages(state)) reads.set(read, { row, state, omitted })
    }
    const found = [...reads.values()]
    const open = found.filter(({ state }) => state.pending.length || state.deferred.length)
    if (open.length > 1) throw new ToolBrokerError({ code: 'INVALID_ARGUMENT', retryable: false,
      message: 'Several earlier reads have further pages. Repeat page next with the selectors of the one you need: ' +
        open.map(({ omitted }, index) => (index + 1) + ') ' + pagingSelectorText(omitted)).join(' ') })
    return open[0] ?? (found.length === 1 ? found[0] : undefined)
  }

  private async readWithBrokerPaging(input: ExecuteToolBrokerReadInput): Promise<ExecuteToolBrokerReadOutput> {
    input.signal?.throwIfAborted()
    const implicitChatNext = input.surface === 'chat' && input.pageNext && !input.dataQueryResumeId
    const mcpContinuation = input.intent.capability_id === MCP_READ_CAPABILITY_ID && input.pageNext
    const restartChatRead = () => new ToolBrokerError({
      code: 'RESOURCE_UNAVAILABLE',
      message: 'No matching paging state is available in this chat. Restart the same read from the first page, with all its selectors and without page next; page next then continues it.',
      retryable: false,
    })
    // The existing canonical-agent byte budget owns paging. Other headless/API calls keep their contract.
    if (!['chat','task'].includes(input.surface ?? '') || !input.requestedBy ||
        (input.surface === 'chat' && !input.chatThreadId) ||
        !input.agentSessionRunId || !input.toolBrokerSessionId || !input.workspaceResultFits) {
      if (implicitChatNext || mcpContinuation) throw restartChatRead()
      if (input.dataQueryAll) throw new ToolBrokerError({code:'INVALID_EXECUTION_CONTEXT',message:'Complete enumeration requires an authorized broker session and resumable run.',retryable:false})
      const identity = currentChatRead()
      return identity ? withChatRead({ ...identity, page: 1 }, () => this.readMeasured(input)) : this.readMeasured(input)
    }
    const query = brokerPagingQuery(input.intent,input.surface)
    let continuedNotice: string | undefined
    let stored: BrokerPagingState | null = null
    let continuationSessionId = input.toolBrokerSessionId
    let continuationAgentRunId = input.agentSessionRunId
    if (implicitChatNext && !input.agentSessionId) throw restartChatRead()
    // The Broker session binds the authenticated thread for both root and page receipts.
    // Page receipts need not carry paging state of their own and can come from later turns.
    const chatPagingScope = implicitChatNext ? chatBrokerPagingScope(this.db, {
      tenantId: input.tenantId, requestedBy: input.requestedBy, chatThreadId: input.chatThreadId!,
      agentSessionId: input.agentSessionId!,
    }) : null
    if (input.pageNext || input.dataQueryResumeId) {
      let resumeQuery = brokerPagingStateQuery(this.db, {
        tenantId: input.tenantId, requestedBy: input.requestedBy, chatThreadId: input.chatThreadId, surface: input.surface!,
      }, chatPagingScope, query)
        .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1)
      if (!chatPagingScope) {
        resumeQuery = resumeQuery.where('agent_session_run_id', '=', input.agentSessionRunId)
        if (input.dataQueryResumeId) resumeQuery = resumeQuery.where('id', '=', input.dataQueryResumeId)
        else resumeQuery = resumeQuery.where('tool_broker_session_id', '=', input.toolBrokerSessionId)
      }
      let row = await resumeQuery.executeTakeFirst()
      if (!row && chatPagingScope && !mcpContinuation) {
        const earlier = await this.completePagingSelectors(input, chatPagingScope)
        if (earlier) {
          row = earlier.row as NonNullable<typeof row>
          input = { ...input, intent: continuedPagingIntent(input.intent, earlier.state.rootTask.intent) }
          const notice = Object.keys(earlier.omitted).length ? 'This page continues the earlier read with ' + pagingSelectorText(earlier.omitted) + ', which this call had left out.' : undefined
          continuedNotice = notice
          // The notice belongs to the page, so it is part of its size.
          const fits = input.workspaceResultFits!
          if (notice) input.workspaceResultFits = candidate => fits(withPagingNotice(candidate, notice))
        }
      }
      const state = row?.plan_json?.s13_paging
      if (input.dataQueryResumeId && !state) throw new ToolBrokerError({code:'RESOURCE_UNAVAILABLE',message:'The requested continuation is unavailable for this principal and query.',retryable:false})
      if (state?.schema === 'sara.broker-paging.v1') {
        stored = restoreBrokerPagingState(state)
        if (!stored && !implicitChatNext) throw new ToolBrokerError({code:'RESOURCE_UNAVAILABLE',message:'The retained paging state is unavailable. Restart this read.',retryable:false})
      }
      if (implicitChatNext && (!stored || stored.rootRunId !== row?.id || !row?.agent_session_run_id)) {
        throw restartChatRead()
      }
      if (mcpContinuation && (!stored || stored.rootRunId !== row?.id)) throw restartChatRead()
      if (row?.tool_broker_session_id) continuationSessionId = row.tool_broker_session_id
      if (row?.agent_session_run_id) continuationAgentRunId = row.agent_session_run_id
    }
    let nativePageChoiceCalls=0,nativePageChoiceMs=0,nativePageChoiceTimeouts=0
    const deadlineReads = currentBrokerDeadlineReads()
    let output = await executeBrokerPaging({request: input.dataQueryResumeId ? {...input, pageNext:true} : input, state: stored,
      read: (request, options) => {
        if (!request.intent.workspace || options?.authorizeOnly) return this.readMeasured(request)
        // The restored signed position is already in the validated intent
        // (including the repeat fingerprint). Never replace it with a local read.
        const workspace = request.intent.workspace
        const resumeToken = workspace.domain === 'knowledge' && workspace.rank_question && workspace.knowledge_cursor
          ? undefined : options?.resumeDeadline
        return this.readMeasured({ ...request, workspaceReadDeadline: {
          resumeToken,
          ...(options?.retainedCursor ? {retainedCursor: options.retainedCursor} : {}),
          pending: resumeToken ? deadlineReads?.get(resumeToken) : undefined,
          retain: (token, read) => { deadlineReads?.set(token, read) },
        } })
      },
      reopenMcpResult: state => this.reopenMcpResult(input, state.rootRunId),
      reopenContent: async ({runId,readKey,intent}) => {
        // Workspace reads can re-execute on idempotent retry. Reopen this exact receipt only
        // to recover signed positions. The normal read path still authorizes each position
        // before any current source data can leave the broker.
        const receiptQuery = this.db.selectFrom('tool_broker_run').select('result_json')
          .where('id','=',runId).where('idempotency_key','=',readKey)
          .where('tenant_id','=',input.tenantId).where('requested_by','=',input.requestedBy!)
          .where('status','in',['completed','partial'])
        const row = await (chatPagingScope
          ? receiptQuery.where(chatPagingScope)
          : receiptQuery.where('agent_session_run_id','=',input.agentSessionRunId!).where('surface','=',input.surface!)
        ).executeTakeFirst()
        let receipt = row?.result_json
        if (receipt?.schema === TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA) {
          const backing = receipt.backing
          if (receipt.partial !== true || receipt.status !== 'partial' ||
            backing?.schema !== TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA ||
            backing.retention_policy !== TOOL_BROKER_RESULT_RETENTION_POLICY ||
            typeof backing.asset_version_id !== 'string' || typeof backing.sha256 !== 'string' ||
            typeof backing.expires_at !== 'string') return []
          const expiresAt = Date.parse(backing.expires_at)
          if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return []
          const { assetService } = await import('../services/AssetService')
          const stored = await assetService.readInternalToolBrokerResult({
            tenantId:input.tenantId,assetVersionId:backing.asset_version_id,
            expectedBrokerRunId:runId,expectedSha256:backing.sha256,
            expectedPrincipal:{kind:'user',userId:input.requestedBy!},
          })
          if (!stored || stored.expiresAt.getTime() !== expiresAt || stored.bytes.byteLength !== backing.size_bytes) return []
          try { receipt = JSON.parse(stored.bytes.toString('utf8')) } catch { return [] }
        }
        if (receipt?.broker_run_id !== runId || !Array.isArray(receipt.result?.records)) return []
        return brokerPagingContentTasks(intent, receipt as ExecuteToolBrokerReadOutput)
      },
      judge: async raw => {
        const { AIModelGateway } = await import('../ai-runtime/gateway/AIModelGateway')
        const { neutralizeServerEnvelopes } = await import('../ai-employees/canonical/runtime/serverEnvelopeNeutralization')
        let transportStarted:number|null=null
        const timeout = AbortSignal.timeout(8000)
        const judgment = buildToolBrokerPageJudgment({requestContext: input.requestQuestion ?? input.intent.workspace?.question ?? input.intent.question ?? input.intent.query ?? input.intent, raw})
        try {
          return await new AIModelGateway().evaluateNativeIntent({
            ...judgment,
            state: JSON.parse(neutralizeServerEnvelopes(JSON.stringify(judgment.state), {
              audit: {tenantId: input.tenantId, turnId: input.agentSessionRunId!, workload: 'chat.tool_intent_normalizer'},
            }).text),
            signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
            on_transport_started:()=>{nativePageChoiceCalls++;transportStarted ??= performance.now()},
            on_judgment_ready:async()=>{
              if(transportStarted!==null){nativePageChoiceMs+=performance.now()-transportStarted;transportStarted=null}
            },
            runtime_context: {tenant_id:input.tenantId,user_id:input.requestedBy!,agent_id:input.requestAgentId,
              ...(input.chatThreadId?{thread_id:input.chatThreadId}:{}),run_id:input.agentSessionRunId!,
              runtime_key:'canonical_agent.tool_intent_normalizer',lane:input.surface ?? 'chat',trace_id:raw.trace_id,
              metadata:{workload:'chat.tool_intent_normalizer',session_id:input.agentSessionId,
                ...(input.surface==='chat'?{source_entity_type:'chat_thread',source_entity_id:input.chatThreadId}:{}),
                origin_run_id:input.agentSessionRunId,utility:'broker_page_choice'}},
          })
        } catch (error) {
          input.signal?.throwIfAborted()
          if (timeout.aborted && !input.signal?.aborted) {
            nativePageChoiceTimeouts++
            return {status:'unavailable', reason:BROKER_PAGE_CHOICE_TIMEOUT_REASON}
          }
          // A selection outage cannot hide source content. Preserve the entire admitted page.
          return {status:'unavailable'}
        } finally {
          if(transportStarted!==null)nativePageChoiceMs+=performance.now()-transportStarted
        }
      },
      persist: async state => {
        const retained=JSON.stringify(compactBrokerPagingState(state))
        const mergedPlan=sql`jsonb_set(COALESCE(plan_json, '{}'::jsonb), '{s13_paging}', ${retained}::jsonb)`
        // The root may belong to a prior turn. New roots still bind to the current run.
        const rootAgentSessionRunId = stored?.rootRunId === state.rootRunId
          ? continuationAgentRunId : input.agentSessionRunId!
        const runScope = sql<boolean>`id = ${state.rootRunId} AND tenant_id = ${input.tenantId}
          AND requested_by = ${input.requestedBy!} AND agent_session_run_id = ${rootAgentSessionRunId}
          AND tool_broker_session_id = ${continuationSessionId}
          ${chatPagingScope ? sql`AND (${chatPagingScope})` : sql``}`
        const expectedVersion = sql<boolean>`COALESCE((plan_json #>> '{s13_paging,version}')::integer, 0) = ${state.version - 1}`
        const fits = sql<boolean>`octet_length((${mergedPlan})::text) <= ${TOOL_BROKER_RUN_METADATA_MAX_BYTES}`
        const updated = await this.db.updateTable('tool_broker_run')
          .set({plan_json:mergedPlan})
          .where(runScope).where(expectedVersion).where(fits)
          .executeTakeFirst()
        if (Number(updated.numUpdatedRows) === 1) return

        const oversized = await this.db.selectFrom('tool_broker_run').select('id')
          .where(runScope).where(expectedVersion).where(sql<boolean>`NOT (${fits})`)
          .executeTakeFirst()
        if (oversized) throw new ToolBrokerError({code:'PARTIAL_RESULT',error_class:BROKER_PAGING_STATE_TOO_LARGE,
          message:'The retained paging state exceeds the receipt metadata budget. Restart the read from the first page.',retryable:false})
        throw new ToolBrokerError({code:'RUN_ALREADY_ACTIVE',
          message:'The retained paging state was updated by another read or is no longer current. Restart this read.',retryable:false})
      },
    })
    if (continuedNotice) output = withPagingNotice(output, continuedNotice)
    if(output.paging){
      output.paging.page_choice_ms=nativePageChoiceMs
      output.paging.page_choice_calls=nativePageChoiceCalls
      const previous=currentStepTimingsSnapshot()
      for(const [key,value] of Object.entries({'broker.page_choice_ms':nativePageChoiceMs,
        'broker.page_choice_calls':nativePageChoiceCalls,'broker.page_choice_timeouts':nativePageChoiceTimeouts,
        'broker.pages_read':output.paging.read_pages}))
        recordStepTiming(key,(previous[key] ?? 0)+value)
    }
    return output
  }

  private async reopenMcpResult(input: ExecuteToolBrokerReadInput, runId: string): Promise<ExecuteToolBrokerReadOutput> {
    const unavailable = () => new ToolBrokerError({ code: 'RESOURCE_UNAVAILABLE', retryable: false,
      message: 'The retained MCP result is unavailable under the current connection and read approval. Start a new authorized read.' })
    const run = await this.runs.get(input.tenantId, runId)
    const snapshot = run?.execution_snapshot_json
    if (!run || run.capability_id !== MCP_READ_CAPABILITY_ID || !snapshot?.target) throw unavailable()
    const result = await this.runs.resolvePersistedResult({
      tenantId: input.tenantId, runId, requestedBy: input.requestedBy ?? null,
      binding: { capability_id: run.capability_id, capability_version: run.capability_version,
        adapter_key: run.adapter_key, adapter_version: run.adapter_version,
        normalized_schema_version: run.normalized_schema_version, intent: run.intent_json, target: snapshot.target },
      authorizeBeforeBackingRead: async authority => {
        const sources = parseToolBrokerSourceSetAuthorization(authority)
        const target = sources?.connector_targets[0]
        return Boolean(target && sources?.connector_targets.length === 1 && sources.email_scopes.length === 0 &&
          target.capability_id === MCP_READ_CAPABILITY_ID && target.connection_id === snapshot.target.connection_id &&
          target.resource_id === snapshot.target.resource_id && target.resource_key === snapshot.target.resource_key &&
          await this.authorizeConnectorSourceAuthorization({ tenantId: input.tenantId,
            sourceAuthorization: target, executionRole: input.executionRole ?? 'user' }))
      },
    })
    if (!result) throw unavailable()
    return result as ExecuteToolBrokerReadOutput
  }

  private async readMeasured(input: ExecuteToolBrokerReadInput): Promise<ExecuteToolBrokerReadOutput> {
    if (input.intent.provider?.trim() && input.intent.providers?.length) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'Choose either provider or ordered providers, not both.',
        retryable: false,
        entity: input.intent.entity,
        field: 'providers',
      })
    }
    if (input.intent.providers?.length === 1 && !input.intent.provider?.trim()) {
      input = {
        ...input,
        intent: {
          ...input.intent,
          provider: input.intent.providers[0].trim(),
          providers: undefined,
        },
      }
    }
    try {
      return await this.readOnce(input)
    } catch (error) {
      if (!(error instanceof StoredProviderReplayUnavailable)) throw error
      const freshContext: FreshProviderReplayContext = {
        startedAt: new Date().toISOString(),
        rootIdempotencyKey: error.idempotencyKey,
        parentRunId: error.runId,
        generation: 1,
      }
      try {
        const fresh = () => this.readOnce(
          { ...input, idempotencyKey: freshProviderReadKey(error.runId) },
          freshContext
        )
        const identity = currentChatRead()
        return await (identity ? withChatRead({ ...identity, attempt: (identity.attempt ?? 1) + 1 }, fresh) : fresh())
      } catch (freshError) {
        if (!(freshError instanceof StoredProviderReplayUnavailable)) throw freshError
      }
    }
    throw new ToolBrokerError({
      code: 'RESOURCE_UNAVAILABLE',
      message: 'The durable fresh Tool Broker read is no longer replayable.',
      retryable: false,
      entity: input.intent.entity,
    })
  }

  private async readOnce(
    input: ExecuteToolBrokerReadInput,
    freshContext?: FreshProviderReplayContext
  ): Promise<ExecuteToolBrokerReadOutput> {
    const normalizedArguments = normalizeToolBrokerReadArguments(input.intent)
    if (normalizedArguments.payload !== input.intent) {
      input = { ...input, intent: normalizedArguments.payload }
    }
    const requestedCapabilityVersion = input.intent.capability_version
    if (requestedCapabilityVersion !== undefined && !input.intent.capability_id?.trim()) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'An exact capability version can only be selected together with its capability id.',
        retryable: false,
        entity: input.intent.entity,
        field: 'capability_version',
        safe_details: { requested_capability_version: requestedCapabilityVersion },
      })
    }

    /*
     * Internal capabilities fork FIRST and are resolved by a closed selector, so
     * no intent that any provider adapter can serve ever reaches this branch —
     * see the `canHandle` disjointness test in
     * ToolBrokerService.internal-read.test.ts. Everything below this fork is the
     * pre-existing provider path, unchanged.
     */
    const internalExecutor = this.internalExecutors.find((candidate) =>
      candidate.canHandle(input.intent)
    )
    if (internalExecutor) {
      if (requestedCapabilityVersion !== undefined) {
        const graphSnapshot = await this.loadCapabilityGraphSnapshot(input)
        this.assertRequestedCapabilityVersion(graphSnapshot, input)
      }
      if (input.workspaceReadRequest && (internalExecutor.capability_id !== 'workspace.read' || input.surface !== 'api' || !input.requestedBy))
        throw new ToolBrokerError({ code: 'INVALID_EXECUTION_CONTEXT', message: 'Workspace request orchestration requires an authenticated API workspace read.', retryable: false })
      const output = await this.readInternal(input, input.workspaceReadRequest
        ? workspaceReadRequestExecutor(internalExecutor, input.workspaceReadRequest, this.runs) : internalExecutor)
      output.result.warnings.push(...normalizedArguments.warnings)
      return output
    }

    const requestedProviders = input.intent.providers?.map((provider) => provider.trim()).filter(Boolean)
    if (requestedProviders && new Set(requestedProviders).size > 1) {
      throw new ToolBrokerError({
        code: 'UNSUPPORTED_INTENT',
        message:
          'This read path cannot return separate results for a multi-provider request. No provider was read; select one provider or run separate explicit reads.',
        provider: input.intent.provider,
        entity: input.intent.entity,
        field: 'providers',
        safe_details: {
          requested_provider_count: new Set(requestedProviders).size,
          multi_provider_read_supported: false,
        },
      })
    }

    let graphSnapshot = input.intent.capability_id
      ? await this.loadCapabilityGraphSnapshot(input)
      : null
    const candidateAdapters = graphSnapshot
      ? [this.resolvePinnedCapabilityAdapter(graphSnapshot, input)]
      : this.directReadAdapters.filter((candidate) => candidate.canHandle(input.intent))
    if (
      !input.intent.capability_id &&
      !input.intent.provider &&
      !input.intent.providers &&
      candidateAdapters.length > 1
    ) {
      throw new ToolBrokerError({
        code: 'AMBIGUOUS_CONNECTOR',
        message:
          'More than one connected provider can satisfy this semantic read; select a provider.',
        entity: input.intent.entity,
        safe_details: {
          candidates: candidateAdapters.map((candidate) => ({
            provider: candidate.provider,
            capability_id: candidate.capability_card.id,
            capability_version: candidate.capability_card.version,
          })),
        },
      })
    }
    const adapter = candidateAdapters[0]
    if (!adapter) {
      throw new ToolBrokerError({
        code: 'UNSUPPORTED_INTENT',
        message: 'No promoted Tool Broker adapter supports this semantic read intent.',
        provider: input.intent.provider ?? input.intent.providers?.[0],
        entity: input.intent.entity,
      })
    }

    const effectiveRollout = await this.rollout.assertExecutionAllowed(
      input.tenantId,
      adapter.capability_card.id,
      adapter.capability_card.version,
      { executionRole: input.executionRole ?? 'user' }
    )

    const intent = adapter.validateIntent(input.intent)
    const mocoCompleteCollection = adapter.adapter_id === 'moco.invoice.semantic' &&
      (intent.mode === 'latest_n' || intent.mode === 'search') && intent.coverage_goal === 'exhaustive'
    const sevdeskInvoiceCollection = adapter.adapter_id === 'sevdesk.invoice.semantic' &&
      (intent.mode === 'latest_n' || intent.mode === 'search')
    let request = adapter.buildRequest(intent)
    graphSnapshot ??= await this.loadCapabilityGraphSnapshot(input, adapter.provider)
    const adapterManifest = this.resolvePinnedAdapterManifest(graphSnapshot, adapter, intent.entity)
    const pinnedTarget = this.resolvePinnedTarget(graphSnapshot, input, adapter)
    const pinnedResource = this.resolvePinnedResourceDescriptor(
      graphSnapshot,
      pinnedTarget,
      adapter
    )
    if (adapter.buildRequestForResource) {
      request = adapter.buildRequestForResource(intent, pinnedResource)
    }
    if (intent.mode === 'search' && intent.coverage_goal === 'exhaustive' &&
      ['pipedrive.crm.deal.search', 'pipedrive.crm.activity.search',
        'pipedrive.crm.interaction.search'].includes(adapter.adapter_id)) {
      // Exhaustive traversal needs full provider pages; the requested preview count is not a
      // transport page size. The existing result budget and signed continuation still apply.
      request = { ...request, query: { ...request.query, limit: MAX_EXHAUSTIVE_SEARCH_RECORDS } }
    }
    const plan = {
      operation: 'read',
      provider: adapter.provider,
      adapter_id: adapter.adapter_id,
      adapter_version: adapter.adapter_version,
      request: {
        method: request.method,
        path: request.path,
        query_keys: Object.keys(request.mcp_arguments ?? request.query).sort(),
      },
      result_level: intent.result_level,
      ...(freshContext
        ? {
            fresh_reexecution_started_at: freshContext.startedAt,
            fresh_replay_lineage: {
              schema: TOOL_BROKER_FRESH_REPLAY_LINEAGE_SCHEMA,
              root_idempotency_key: freshContext.rootIdempotencyKey,
              parent_run_id: freshContext.parentRunId,
              generation: freshContext.generation,
            },
          }
        : {}),
    }
    const policyDecision = {
      decision: 'read_allowed',
      mutation_allowed: false,
      execution_role: input.executionRole ?? 'user',
      rollout: toToolBrokerRolloutPolicyEvidence(effectiveRollout),
    }
    // One read of the agent_session_run row, feeding both the snapshot's agent provenance and the
    // run row's release provenance. These were two SELECTs against the same row.
    const agentRunFacts = await this.loadAgentSessionRunFacts(
      input.tenantId,
      input.agentSessionRunId ?? null,
      input
    )
    const executionSnapshot: ToolBrokerExecutionSnapshotV2 & {
      source_authorization?: ToolBrokerSourceSetAuthorization
    } = {
      schema: TOOL_BROKER_EXECUTION_SNAPSHOT_SCHEMA,
      capability_graph: graphSnapshot.reference,
      capability_card: {
        id: adapter.capability_card.id,
        version: adapter.capability_card.version,
        schema: adapter.capability_card.schema,
      },
      adapter_manifest: {
        adapter_id: adapterManifest.manifest.adapter.id,
        adapter_version: adapterManifest.manifest.adapter.version,
        manifest_version: adapterManifest.manifest.adapter.manifest_version,
        manifest_hash: adapterManifest.manifest_hash,
        replay_executor_key: adapterManifest.manifest.adapter.replay_executor_key,
      },
      normalized_schema_version: adapter.capability_card.normalized_schema_version,
      target: {
        connection_id: pinnedTarget.connectionId,
        resource_id: pinnedTarget.resourceId,
        resource_key: pinnedTarget.resourceKey,
      },
      request: {
        method: request.method,
        path: request.path,
        query_keys: Object.keys(request.mcp_arguments ?? request.query).sort(),
        query_hash: hashToolBrokerRequest(request),
      },
      input_versions_hash: hashCapabilityGraphValue(graphSnapshot.input_versions),
      runtime_build: getRuntimeBuildMetadata(),
      agent_runtime: agentRunFacts.agent_runtime,
    }
    const createRunInput: Parameters<ToolBrokerRunService['create']>[0] = {
      tenantId: input.tenantId,
      agentRunProvenance: agentRunFacts.run_provenance,
      requestedBy: input.requestedBy ?? null,
      agentSessionId: input.agentSessionId ?? null,
      agentSessionRunId: input.agentSessionRunId ?? null,
      serverRunLineage: resolveToolBrokerServerRunLineage(input),
      toolBrokerSessionId: input.toolBrokerSessionId ?? null,
      idempotencyKey: idempotencyKey(input, adapter),
      surface: input.surface ?? 'chat',
      capabilityId: adapter.capability_card.id,
      capabilityVersion: adapter.capability_card.version,
      adapterKey: adapter.adapter_id,
      adapterVersion: adapter.adapter_version,
      normalizedSchemaVersion: adapter.capability_card.normalized_schema_version,
      capabilityGraphSnapshotId: graphSnapshot.reference.id,
      // `executionSnapshot` gains its exact credential-bound source descriptor only after the
      // first live target resolution. Pass a distinct object so that later local mutation (used
      // by the historical replay artifact) cannot make a mock or alternate RunService observe a
      // descriptor that the create call did not persist.
      executionSnapshot: { ...executionSnapshot } as unknown as Record<string, unknown>,
      intent: intent as unknown as Record<string, unknown>,
      plan,
      policyDecision,
    }
    const created = await this.runs.createOrReplay(createRunInput)
    const run = created.run

    if (
      !created.fresh &&
      !providerRunBindingMatches({
        run,
        requestedBy: input.requestedBy ?? null,
        capabilityId: adapter.capability_card.id,
        capabilityVersion: adapter.capability_card.version,
        adapterId: adapter.adapter_id,
        adapterVersion: adapter.adapter_version,
        normalizedSchemaVersion: adapter.capability_card.normalized_schema_version,
        capabilityGraphSnapshotId: graphSnapshot.reference.id,
        agentSessionRunId: input.agentSessionRunId ?? null,
        serverRunLineage: resolveToolBrokerServerRunLineage(input),
        intent: intent as unknown as Record<string, unknown>,
        target: pinnedTarget,
      })
    ) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'The idempotency key is already bound to a different Tool Broker read.',
        retryable: false,
        provider: adapter.provider,
        entity: intent.entity,
        safe_details: { broker_run_id: run.id },
      })
    }

    if (!created.fresh && run.status === 'created') {
      throw new ToolBrokerError({
        code: 'RUN_ALREADY_ACTIVE',
        message: 'The fresh Tool Broker read is being initialized.',
        retryable: true,
        provider: adapter.provider,
        entity: intent.entity,
        safe_details: { broker_run_id: run.id, status: run.status },
      })
    }

    if (run.status === 'completed' || run.status === 'partial') {
      if (!run.result_json) {
        throw new StoredProviderReplayUnavailable(run.id, run.idempotency_key)
      }
      const storedTarget = this.storedConnectorSourceTarget({
        run,
        adapter,
        entity: intent.entity,
        pinnedTarget,
      })
      if (
        !storedTarget ||
        !(await this.authorizeConnectorSourceAuthorization({
          tenantId: input.tenantId,
          sourceAuthorization: storedTarget,
          executionRole: input.executionRole ?? 'user',
        }))
      ) {
        throw new StoredProviderReplayUnavailable(run.id, run.idempotency_key)
      }
      const resolved = await this.runs.resolvePersistedResult({
        tenantId: input.tenantId,
        runId: run.id,
        requestedBy: input.requestedBy ?? null,
        serverRunLineage: resolveToolBrokerServerRunLineage(input),
        authorizeBeforeBackingRead: async (sourceAuthorization) => {
          const parsed = parseToolBrokerSourceSetAuthorization(sourceAuthorization)
          const target =
            parsed && parsed.email_scopes.length === 0 && parsed.connector_targets.length === 1
              ? parsed.connector_targets[0]!
              : null
          return Boolean(
            target &&
            sameConnectorSourceTarget(target, storedTarget) &&
            (await this.authorizeConnectorSourceAuthorization({
              tenantId: input.tenantId,
              sourceAuthorization: target,
              executionRole: input.executionRole ?? 'user',
            }))
          )
        },
        binding: {
          capability_id: adapter.capability_card.id,
          capability_version: adapter.capability_card.version,
          adapter_key: adapter.adapter_id,
          adapter_version: adapter.adapter_version,
          normalized_schema_version: adapter.capability_card.normalized_schema_version,
          intent: intent as unknown as Record<string, unknown>,
          target: {
            connection_id: pinnedTarget.connectionId,
            resource_id: pinnedTarget.resourceId,
            resource_key: pinnedTarget.resourceKey,
          },
        },
      })
      if (!resolved) {
        throw new StoredProviderReplayUnavailable(run.id, run.idempotency_key)
      }
      const cached = resolved as ExecuteToolBrokerReadOutput
      const cachedSourceStatePatch = await this.prepareSessionRecordBindings({
        input,
        adapter,
        intent,
        output: cached,
      })
      await this.attachSessionResult({
        input,
        run,
        adapter,
        intent,
        output: cached,
        statePatch: {
          ...(cachedSourceStatePatch.record_source_bindings
            ? {}
            : providerMatchedStatePatch(adapter, intent, cached)),
          ...cachedSourceStatePatch,
        },
      })
      if (normalizedArguments.warnings.length) {
        return { ...cached, result: { ...cached.result,
          warnings: [...cached.result.warnings, ...normalizedArguments.warnings],
        } }
      }
      return cached
    }
    if (run.status !== 'created') {
      const error =
        (run.status === 'failed' ? replayStoredToolBrokerError(run.error_json) : null) ??
        new ToolBrokerError({
          code:
            run.status === 'failed' || run.status === 'cancelled' || run.status === 'timed_out'
              ? 'PRIOR_RUN_TERMINAL'
              : 'RUN_ALREADY_ACTIVE',
          message:
            run.status === 'failed' || run.status === 'cancelled' || run.status === 'timed_out'
              ? `The idempotent Tool Broker attempt already ended with status ${run.status}.`
              : 'The same Tool Broker request is already running.',
          retryable: run.status !== 'failed',
          provider: adapter.provider,
          entity: intent.entity,
          safe_details: { broker_run_id: run.id, status: run.status },
        })
      await this.releaseFailedSession({
        input,
        runId: run.id,
        cancelled: run.status === 'cancelled' || run.status === 'cancel_requested',
        payload: errorPayload(error),
      })
      throw error
    }

    if (input.toolBrokerSessionId) {
      try {
        await this.sessions.markBrokerRunActive({
          tenantId: input.tenantId,
          sessionId: input.toolBrokerSessionId,
          brokerRunId: run.id,
          agentSessionRunId: input.agentSessionRunId ?? null,
        })
      } catch (error) {
        const message =
          error instanceof Error
            ? redactSensitiveErrorMessage(error)
            : 'The Tool Broker session could not be linked to this run.'
        /*
         * Say WHICH failure this is. `markBrokerRunActive` throws one generic string whether the
         * session row is missing, expired, or already terminal, and reporting it as a blanket
         * retryable "session unavailable" is what made #517/#447 unreadable: the operator sees a
         * symptom with no state, and the model is told to retry into a status that can never
         * become linkable again (`failed`/`cancelled`/`closed`/`expired` are absorbing — `close`
         * and `markBrokerRunActive` both only transition FROM active/idle/compacted).
         */
        const sessionStatus =
          (await this.sessions
            .getStatus?.(input.tenantId, input.toolBrokerSessionId)
            .catch(() => null)) ?? null
        const terminal = sessionStatus !== null && !REUSABLE_SESSION_STATUSES.has(sessionStatus)
        await this.runs
          .transition({
            tenantId: input.tenantId,
            runId: run.id,
            from: ['created'],
            to: 'failed',
            statusMessage: terminal
              ? `The Tool Broker session was already ${sessionStatus} before provider execution.`
              : 'The Tool Broker session was unavailable before provider execution.',
            error: {
              code: 'INVALID_EXECUTION_CONTEXT',
              message,
            },
          })
          .catch(() => undefined)
        throw new ToolBrokerError({
          code: 'INVALID_EXECUTION_CONTEXT',
          message: terminal
            ? `The Tool Broker session for this turn is already ${sessionStatus} and cannot accept further reads.`
            : 'The Tool Broker session is unavailable for this semantic read.',
          // A terminal session is absorbing: retrying the same read re-runs the same
          // zero-row UPDATE. Advertising it as retryable only buys more identical failures.
          retryable: !terminal,
          provider: adapter.provider,
          entity: intent.entity,
          safe_details: {
            tool_broker_session_id: input.toolBrokerSessionId,
            session_status: sessionStatus,
          },
        })
      }
    }

    const abortSignal = this.aborts.register(run.id, input.signal)
    const stopCancellationMonitor = this.startDurableCancellationMonitor({
      tenantId: input.tenantId,
      runId: run.id,
      agentSessionRunId: input.agentSessionRunId ?? null,
    })
    /*
     * Declared outside the try so both terminal paths can report it: the success transition below
     * and the `finalizeFailure` in the catch. An empty array is the honest record of a run that made
     * exactly one provider call, and it is what every run wrote before this existed.
     */
    const retries: BrokerRetryAttempt[] = []
    try {
      const { connection, resource } = await this.resolveTarget(input, adapter, pinnedTarget)
      const connectorContext: ConnectorContext = {
        tenant_id: input.tenantId,
        principal: input.requestedBy
          ? { kind: 'human', id: input.requestedBy, on_behalf_of_user_id: null }
          : { kind: 'system', id: SYSTEM_ACTOR_ID, on_behalf_of_user_id: null },
        hat_id: null,
        trace_id: run.trace_id,
        server_run_lineage_id: resolveToolBrokerServerRunLineage(input)?.runId ?? null,
      }
      if (intent.read_cursor && !connection.connector_definition_revision_id && !sevdeskInvoiceCollection) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message:
            'read_cursor is only accepted for a pinned connector definition that issued the continuation.',
          provider: adapter.provider,
          entity: intent.entity,
          field: 'read_cursor',
        })
      }
      const connectorSourceTarget = this.buildConnectorSourceTarget({
        adapter,
        entity: intent.entity,
        connection,
        resource,
      })
      if (intent.capability_id === MCP_READ_CAPABILITY_ID && !connectorSourceTarget) {
        throw new ToolBrokerError({
          code: 'CONNECTOR_UNAVAILABLE', provider: adapter.provider, entity: intent.entity,
          message: 'The current MCP connection and read approval could not be bound to this run.',
        })
      }
      const sourceAuthorization = connectorSourceTarget
        ? buildToolBrokerSourceSetAuthorization({ connectorTargets: [connectorSourceTarget] })
        : null
      // The replay version bundle and execution-contract hash must describe the final immutable
      // snapshot, even though the descriptor is appended to the durable run only atomically with
      // its terminal result.
      if (sourceAuthorization) executionSnapshot.source_authorization = sourceAuthorization
      /*
       * Moco invoice customer filter. A `query` on a Moco invoice list read names a customer far
       * more often than it names invoice text ("die letzten 3 Muehlhof Rechnungen"). Resolve it to
       * the Moco company and filter by the exact `company_id` Moco declares on GET /invoices; fall
       * back to Moco's `term` full-text search when no company matches. Runs before the
       * declared-parameter guard, so whatever this adds is audited like every other key.
       */
      const mocoCustomerSource = mocoInvoiceCustomerFilterSource(adapter.adapter_id, intent)
      const mocoCustomerQuery = mocoCustomerSource?.query ?? null
      const mocoCustomerFilter = mocoCustomerQuery
        ? await this.resolveMocoInvoiceCustomer({
            tenantId: input.tenantId,
            connectionId: connection.id,
            query: mocoCustomerQuery,
            signal: abortSignal,
          })
        : null
      if (mocoCustomerFilter) {
        const rest = Object.fromEntries(
          Object.entries(request.query).filter(([key]) => key !== 'term' && key !== 'company_id')
        )
        request = {
          ...request,
          query:
            mocoCustomerFilter.applied_as === 'company_id'
              ? { ...rest, company_id: mocoCustomerFilter.company_id! }
              : { ...rest, term: mocoCustomerFilter.query },
        }
      }
      if (mocoCompleteCollection) {
        // MOCO accepts comma-separated statuses. Preserve the caller's selection plus all
        // open states needed by the canonical financial view, rather than fetching paid history.
        // With no status selection the account-wide scope remains unchanged.
        const status = typeof request.query.status === 'string'
          ? [...new Set([...request.query.status.split(','), 'created', 'sent', 'partially_paid', 'overdue'])].join(',')
          : null
        request = { ...request, query: { ...request.query,
          ...(status ? { status } : {}), page: 1, per_page: MOCO_INVOICE_AGGREGATE_PAGE_SIZE } }
      }
      /*
       * Dolibarr invoice customer filter, same idea. The invoice list has no name to search (only
       * `socid` and the invoice number), so a customer name is resolved through GET /thirdparties
       * and sent as the documented exact filter `thirdparty_ids`. Without a match nothing is
       * changed and the result says the invoices are not filtered by customer.
       */
      const dolibarrCustomerSource = dolibarrInvoiceCustomerFilterSource(adapter.adapter_id, intent)
      const dolibarrCustomerFilter = dolibarrCustomerSource
        ? await this.resolveDolibarrInvoiceCustomer({
            tenantId: input.tenantId,
            connectionId: connection.id,
            query: dolibarrCustomerSource.query,
            signal: abortSignal,
          })
        : null
      if (dolibarrCustomerFilter?.thirdparty_id) {
        request = {
          ...request,
          query: adapter.buildRequest(
            dolibarrInvoiceIntentForCustomer(intent, dolibarrCustomerFilter.thirdparty_id)
          ).query,
        }
      }
      /*
       * Declared-parameter guard.
       *
       * The request was built against the capability-graph snapshot's resource descriptor, whose
       * projection strips `schema_json`. The LIVE resource resolved just above is the only place
       * the discovered `parameters` list actually exists at execute time, so the audit belongs
       * here rather than at `buildRequestForResource`.
       *
       * `plan` is deliberately NOT rewritten: it is hashed into the execution contract that was
       * persisted with the run row, and mutating it would make historical replay disagree with
       * itself. What the provider was actually sent is reported through the progress event, the
       * metrics and the model-facing warnings instead.
       */
      const declaredOperation = resolveDeclaredOperation(resource.operations_json, request)
      const providerQueryForAudit = { ...request.query }
      if (adapter.adapter_id === 'pipedrive.crm.interaction.search' &&
        connection.connector_definition_revision_id) {
        // This typed filter belongs to the compiled discussion read, which consumes it locally.
        // It must never be represented as a Pipedrive server-side notes parameter.
        delete providerQueryForAudit.mentioned_user_id
      }
      const parameterAudit = auditQuery(providerQueryForAudit, declaredOperation)
      if (sevdeskInvoiceCollection &&
          (parameterAudit.unknown_surface || parameterAudit.undeclared.length > 0)) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: 'The sevDesk invoice read requires current reviewed discovery parameters. Refresh discovery before retrying; no unfiltered invoice request was sent.',
          provider: adapter.provider,
          entity: intent.entity,
          safe_details: { recovery: { strategy: 'refresh_connection_discovery' },
            unknown_parameter_surface: parameterAudit.unknown_surface,
            undeclared_parameters: parameterAudit.undeclared },
        })
      }
      const adapterQueryParameter =
        adapter.adapter_manifest.manifest.request_contract.query_parameter
      const guardWarnings: ToolBrokerWarning[] = []
      let droppedQueryParameter = false
      let parameterSurfaceUnknown = false
      if (Object.keys(request.query).length > 0) {
        if (parameterAudit.unknown_surface) {
          // A thin discovery must never take a working read offline: send the parameters, say
          // that nothing could be verified, and forbid the negative claim.
          parameterSurfaceUnknown = true
          guardWarnings.push({
            code: 'PROVIDER_PARAMETER_SURFACE_UNKNOWN',
            message: `The discovered ${adapter.provider} ${resource.resource_key} operation carries no parameter list, so the request parameters could not be verified against it.`,
          })
        } else if (parameterAudit.undeclared.length > 0) {
          const sentQuery = { ...request.query }
          for (const key of parameterAudit.undeclared) {
            delete sentQuery[key]
            if (adapterQueryParameter && key === adapterQueryParameter) droppedQueryParameter = true
            guardWarnings.push({
              code: 'PROVIDER_PARAMETER_NOT_DECLARED',
              field: key,
              message: `The ${adapter.provider} ${resource.resource_key} operation does not declare the '${key}' parameter; it was not sent.`,
            })
          }
          request = { ...request, query: sentQuery }
        }
      }
      const continuationBinding = connectorReadCursorBinding({
        tenantId: input.tenantId,
        principalId: connectorContext.principal.id,
        graphSnapshot: graphSnapshot.reference,
        intent,
        adapter,
        adapterManifestHash: adapterManifest.manifest_hash,
        connection,
        resource,
        sourceAuthorization: connectorSourceTarget,
        request,
        context: connectorContext,
      })
      let providerReadCursor: { kind: 'provider_cursor'; value: string } | null = null
      let sevdeskStartOffset = 0
      if (intent.read_cursor) {
        try {
          const cursor = openCapabilityOpaqueCursor({
              token: intent.read_cursor,
              ...continuationBinding,
            })
          if (sevdeskInvoiceCollection) {
            const continuation = JSON.parse(cursor)
            if (!connectorSourceTarget || continuation?.kind !== 'sevdesk_invoice_offset.v1' ||
                !Number.isSafeInteger(continuation.offset) || continuation.offset <= 0) {
              throw new Error('Invalid sevDesk invoice offset cursor')
            }
            sevdeskStartOffset = continuation.offset
            request = { ...request, query: { ...request.query, offset: sevdeskStartOffset } }
          } else {
            providerReadCursor = { kind: 'provider_cursor', value: cursor }
          }
        } catch (error) {
          const refusal = typeof error === 'object' && error !== null && 'reason' in error
            ? String(error.reason) : 'malformed'
          // A copy error can retain the signature while changing the opaque body. Offer the
          // original only after independently verifying stored bytes against current authority;
          // the rejected token is never accepted or executed.
          const issuedCursor = refusal === 'unverified'
            ? await this.findVerifiedIssuedConnectorCursor(input, intent.read_cursor, continuationBinding)
            : null
          // request_changed is emitted only AFTER MAC, actor, snapshot and inventory checks pass.
          // Read the matching issued row only to describe its old scope, never to execute its cursor.
          const previousFilters = refusal === 'request_changed' &&
            adapter.adapter_id === 'pipedrive.crm.deal.search'
            ? await this.previousIssuedDealFilters(input, intent.read_cursor) : null
          const ownerScopeChanged = previousFilters !== null &&
            String(previousFilters.owner_id ?? null) !== String(intent.filters?.owner_id ?? null)
          const { operation: _operation, read_cursor: _rejectedCursor, ...nextArguments } = intent
          throw new ToolBrokerError({
            code: 'INVALID_ARGUMENT',
            message:
              'The supplied connector continuation could not be verified for the current actor, source, capability, snapshot and request.',
            provider: adapter.provider,
            entity: intent.entity,
            field: 'read_cursor',
            safe_details: {
              refusal,
              ...(ownerScopeChanged ? { scope_change: {
                field: 'filters.owner_id',
                previous_scope: previousFilters!.owner_id == null ? 'all_deal_owners' : 'filtered_deal_owner',
                requested_scope: intent.filters?.owner_id == null ? 'all_deal_owners' : 'filtered_deal_owner',
                required_action: 'start_requested_scope_without_read_cursor',
              } } : {}),
              recovery: {
                strategy: issuedCursor ? 'copy_verified_issued_cursor_verbatim'
                  : ownerScopeChanged ? 'start_new_owner_scope_without_cursor' : 'restart_read_without_cursor',
                automatic: false,
                next_call: {
                  tool: 'connected_system_read',
                  arguments: {
                    ...nextArguments,
                    capability_id: adapter.capability_card.id,
                    capability_version: adapter.capability_card.version,
                    connection_id: connection.id,
                    ...(issuedCursor ? { read_cursor: issuedCursor } : {}),
                  },
                },
                cursor_handling: 'copy_result_continuation_token_verbatim_without_decoding_or_editing',
              },
            },
          })
        }
      }
      await this.runs.transition({
        tenantId: input.tenantId,
        runId: run.id,
        from: ['created'],
        to: 'planning',
        statusMessage: 'Resolving the connected provider capability.',
        plan,
      })
      await this.reportProgress(
        input,
        {
          tenantId: input.tenantId,
          runId: run.id,
          category: 'semantic_progress',
          eventType: 'capability.resolving',
          phase: 'planning',
          status: 'running',
          safeDetail: {
            capability_id: adapter.capability_card.id,
            provider: adapter.provider,
            entity: intent.entity,
            mode: intent.mode,
          },
        },
        'Resolving the connected provider capability.'
      )

      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        adapter.capability_card.id,
        adapter.capability_card.version,
        { executionRole: input.executionRole ?? 'user' }
      )
      if (await this.shouldCancel(input, run.id)) {
        throw new ToolBrokerError({
          code: 'CANCELLED',
          message: 'Tool Broker read was cancelled before provider execution.',
          provider: adapter.provider,
          entity: intent.entity,
        })
      }

      await this.runs.transition({
        tenantId: input.tenantId,
        runId: run.id,
        from: ['planning'],
        to: 'waiting_for_provider',
        statusMessage: 'Reading the connected provider.',
        plan,
      })
      await this.reportProgress(
        input,
        {
          tenantId: input.tenantId,
          runId: run.id,
          category: 'semantic_progress',
          eventType: 'provider.read.started',
          phase: 'waiting_for_provider',
          status: 'running',
          safeDetail: {
            connection_id: connection.id,
            resource_key: resource.resource_key,
            provider: adapter.provider,
            // The keys the provider is actually being sent, after the declared-parameter guard.
            query_keys: Object.keys(request.query).sort(),
            undeclared_query_keys: parameterAudit.undeclared,
            parameter_surface_unknown: parameterSurfaceUnknown,
          },
        },
        `Reading ${resource.display_name} from ${connection.display_name}.`
      )

      const providerStartedAt = Date.now()
      let providerResult: {
        read_binding?: ConnectorOperationReadResult['read_binding']
        response: {
          ok: boolean
          status: number
          url: string
          body_bytes?: number | null
          page_info?: {
            has_more: boolean | null
            next_offset: number | null
            continuation?: { kind: 'provider_cursor'; value: string } | null
            total?: ConnectorReadTotal
          }
        }
        records: unknown[]
        canonical_records?: Record<string, unknown>[]
        record_count: number
      }
      let normalizedFromRecords: ToolBrokerReadResult<unknown> | null = null
      let replayBaseNormalized: ToolBrokerReadResult<unknown> | null = null
      let replayRecords: unknown[] = []
      let replayNormalizationPath: 'live' | 'synced' = 'live'
      let replayNormalizationContext: {
        connection_ref: string
        source_mode: 'live' | 'synced' | 'hybrid'
        fetched_at: string
        freshness_status: 'fresh' | 'stale' | 'unknown'
        source_updated_at: string | null
        request_ref: string
      } | null = null
      let sourceMode: 'live' | 'synced' | 'hybrid' = 'live'
      let freshnessStatus: 'fresh' | 'stale' | 'unknown' = 'fresh'
      let freshness: ConnectorFreshness | null = null
      let providerPageCount = 1
      let livePaginationStoppedAtBrokerBudget = false
      const exhaustiveSearch = intent.mode === 'search' && intent.coverage_goal === 'exhaustive'
      const mocoInvoiceAggregate =
        adapter.adapter_id === 'moco.invoice.semantic' && intent.mode === 'aggregate'

      const activation = await this.connector.getResourceActivation?.(
        input.tenantId,
        connection.id,
        resource.resource_key
      )

      if (
        !mocoInvoiceAggregate && !mocoCompleteCollection &&
        // The record store cannot filter by Moco company; the provider can, exactly.
        !mocoCustomerFilter &&
        !dolibarrCustomerFilter?.thirdparty_id &&
        !intent.read_cursor &&
        // Same for a period or an exact id the adapter put into the provider request.
        !adapter.requiresProviderRead?.(intent) &&
        activation &&
        this.connector.ensureResourceFreshForToolRead &&
        this.connector.queryRecords &&
        adapter.buildRecordQuery &&
        adapter.normalizeRecords
      ) {
        await this.reportProgress(
          input,
          {
            tenantId: input.tenantId,
            runId: run.id,
            category: 'semantic_progress',
            eventType: 'connector.freshness.checking',
            phase: 'waiting_for_provider',
            status: 'running',
            safeDetail: { provider: adapter.provider, resource_key: resource.resource_key },
          },
          `Checking freshness for ${resource.display_name}.`
        )
        freshness = await this.connector.ensureResourceFreshForToolRead(
          input.tenantId,
          input.requestedBy ?? null,
          connection.id,
          resource.resource_key,
          {
            context: connectorContext,
            reason: `semantic_read:${intent.mode}`,
            max_age_ms: 60_000,
            max_pages: 10,
            page_size: 100,
            signal: abortSignal,
          }
        )
        abortSignal.throwIfAborted()
        sourceMode =
          freshness.status === 'synced' || freshness.status === 'skipped' ? 'synced' : 'hybrid'
        freshnessStatus =
          freshness.status === 'synced' || freshness.status === 'skipped' ? 'fresh' : 'stale'

        const records: ConnectorRecord[] = []
        let offset = 0
        let hasMore = true
        let pageCount = 0
        let syncedCoverageMode: string | null = null
        let syncedNegativeClaimAllowed = false
        const targetRecordCount = exhaustiveSearch
          ? MAX_EXHAUSTIVE_SEARCH_RECORDS
          : (intent.count ?? 3)
        const baseQuery = {
          ...adapter.buildRecordQuery(intent),
          ...(exhaustiveSearch ? { limit: MAX_EXHAUSTIVE_SEARCH_RECORDS } : {}),
        }
        while (hasMore && pageCount < 10 && records.length < targetRecordCount) {
          if (abortSignal.aborted || (await this.shouldCancel(input, run.id))) {
            throw new ToolBrokerError({
              code: 'CANCELLED',
              message: 'Tool Broker read was cancelled while traversing synced records.',
              provider: adapter.provider,
              entity: intent.entity,
            })
          }
          const page = await this.connector.queryRecords(
            input.tenantId,
            connection.id,
            resource.resource_key,
            { ...baseQuery, offset }
          )
          records.push(...page.records)
          hasMore = page.page_info.has_more
          syncedNegativeClaimAllowed = page.page_info.negative_claim_allowed
          syncedCoverageMode = page.coverage?.mode ?? syncedCoverageMode
          offset = page.page_info.next_offset ?? offset + page.records.length
          pageCount += 1
        }
        providerPageCount = Math.max(1, pageCount)

        const completeEmptySearch =
          intent.mode === 'search' && !hasMore && syncedCoverageMode === 'complete'
        if (records.length > 0 || completeEmptySearch) {
          const normalizationIntent = exhaustiveSearch
            ? {
                ...intent,
                count: Math.min(Math.max(records.length, 1), MAX_EXHAUSTIVE_SEARCH_RECORDS),
              }
            : intent
          const normalizationContext = {
            connection_ref: connection.id,
            source_mode: sourceMode,
            fetched_at: new Date().toISOString(),
            freshness_status: freshnessStatus,
            source_updated_at: null,
            request_ref: run.trace_id,
          } as const
          normalizedFromRecords = adapter.normalizeRecords(
            records,
            normalizationIntent,
            normalizationContext
          ) as ToolBrokerReadResult<unknown>
          replayBaseNormalized = structuredClone(normalizedFromRecords)
          replayRecords = records
          replayNormalizationPath = 'synced'
          replayNormalizationContext = normalizationContext
          normalizedFromRecords.coverage.provider_page = pageCount
          normalizedFromRecords.coverage.has_more = hasMore
          if (!hasMore) withdrawResultWindowWarning(normalizedFromRecords)
          normalizedFromRecords.coverage.omitted_count = hasMore
            ? Math.max(1, normalizedFromRecords.coverage.omitted_count)
            : normalizedFromRecords.coverage.omitted_count
          normalizedFromRecords.coverage.negative_claims_allowed =
            exhaustiveSearch && !hasMore && syncedNegativeClaimAllowed

          if (exhaustiveSearch) {
            const exhaustiveComplete = !hasMore && syncedCoverageMode === 'complete'
            normalizedFromRecords.status = exhaustiveComplete ? 'success' : 'partial'
            normalizedFromRecords.coverage.status = exhaustiveComplete
              ? 'complete_for_request'
              : 'partial'
            normalizedFromRecords.coverage.completeness = exhaustiveComplete
              ? 'exhaustive_for_scope'
              : hasMore
                ? 'bounded'
                : 'partial'
            // `requested_count`/`intent.count` are set from the model's own request by the
            // coverage reconciliation below; the widened page size is reported separately as
            // `provider_returned_count`.
            if (exhaustiveComplete && records.length === 0) {
              normalizedFromRecords.warnings = normalizedFromRecords.warnings.filter(
                (warning) => warning.code !== 'RESULT_COUNT_INCOMPLETE'
              )
            }
            if (hasMore) {
              normalizedFromRecords.warnings.push({
                code: 'PAGINATION_LIMIT_REACHED',
                message: `The exhaustive search reached its safe ${MAX_EXHAUSTIVE_SEARCH_RECORDS}-record result budget; additional matches remain available.`,
              })
            }
          } else {
            normalizedFromRecords.coverage.completeness = hasMore
              ? 'bounded'
              : syncedCoverageMode === 'complete'
                ? 'complete_for_request'
                : 'partial'
          }
          providerResult = {
            response: {
              ok: true,
              status: 200,
              url: 'uconnector://synced-records',
              body_bytes: null,
            },
            records,
            record_count: records.length,
          }
        } else {
          sourceMode = 'live'
          freshnessStatus = 'unknown'
          providerResult = await this.executeConnectorReadWithRetry(
            { input, runId: run.id, provider: adapter.provider, abortSignal, retries },
            () =>
              this.connector.executeReadOperation(
                input.tenantId,
                connection.id,
                resource.resource_key,
                {
                  context: connectorContext,
                  operation: { method: request.method, path: request.path },
                  query_params: request.query,
                  ...(request.mcp_arguments ? { mcp_arguments: request.mcp_arguments } : {}),
                  read_cursor: providerReadCursor,
                  response_root_path: null,
                  limit: mocoInvoiceAggregate || mocoCompleteCollection ? MOCO_INVOICE_AGGREGATE_PAGE_SIZE : intent.count,
                  signal: abortSignal,
                  // A get_detail response IS the record; it must not be scanned for a nested
                  // list-shaped key such as a Moco invoice's own `items` line-item array. See
                  // extractRecordsFromResponse in recordUtils.ts.
                  single_record: intent.mode === 'get_detail',
                }
              )
          )
        }
      } else {
        providerResult = await this.executeConnectorReadWithRetry(
          { input, runId: run.id, provider: adapter.provider, abortSignal, retries },
          () =>
            this.connector.executeReadOperation(
              input.tenantId,
              connection.id,
              resource.resource_key,
              {
                context: connectorContext,
                operation: { method: request.method, path: request.path },
                query_params: request.query,
                ...(request.mcp_arguments ? { mcp_arguments: request.mcp_arguments } : {}),
                read_cursor: providerReadCursor,
                response_root_path: null,
                single_record: intent.mode === 'get_detail',
                limit: mocoInvoiceAggregate || mocoCompleteCollection ? MOCO_INVOICE_AGGREGATE_PAGE_SIZE : intent.count,
                signal: abortSignal,
              }
            )
        )
      }

      let mocoAggregateExhausted = false
      let mocoAggregateOverflow = false
      let mocoAggregateQueryVerified = false
      if ((mocoInvoiceAggregate || mocoCompleteCollection) && providerResult.response.ok) {
        const requestedFrom = intent.date_range?.from?.slice(0, 10)
        const requestedTo = intent.date_range?.to?.slice(0, 10)
        mocoAggregateQueryVerified =
          !parameterSurfaceUnknown &&
          parameterAudit.undeclared.length === 0 &&
          request.query.page === 1 &&
          request.query.per_page === MOCO_INVOICE_AGGREGATE_PAGE_SIZE &&
          (mocoCompleteCollection ? /^date (asc|desc)$/.test(String(request.query.sort_by)) : request.query.sort_by === 'date desc') &&
          (mocoCompleteCollection || (typeof requestedFrom === 'string' &&
          typeof requestedTo === 'string' &&
          request.query.date_from === requestedFrom &&
          request.query.date_to === requestedTo))

        const pagedRecords: unknown[] = []
        let pageCount = 1
        let bodyBytes = providerResult.response.body_bytes ?? null
        let pageRecords = providerResult.records
        const firstPageCountVerified =
          Number.isInteger(providerResult.record_count) &&
          providerResult.record_count === pageRecords.length
        if (
          !firstPageCountVerified ||
          providerResult.record_count > MOCO_INVOICE_AGGREGATE_PAGE_SIZE ||
          pageRecords.length > MOCO_INVOICE_AGGREGATE_PAGE_SIZE
        ) {
          mocoAggregateOverflow = true
          pageRecords = pageRecords.slice(0, MOCO_INVOICE_AGGREGATE_PAGE_SIZE)
        }
        const seenMocoInvoiceIds = new Set<string>()
        const verifyCompletePage = (records: unknown[], count: number) => {
          if (!mocoCompleteCollection) return
          if (!Number.isInteger(count) || count !== records.length || count > MOCO_INVOICE_AGGREGATE_PAGE_SIZE) {
            throw new ToolBrokerError({ code: 'PROVIDER_RESPONSE_INVALID', provider: adapter.provider,
              entity: intent.entity, message: 'Moco invoice page cardinality could not be verified; no complete open-invoice view was emitted.' })
          }
          for (const record of records) {
            if (typeof request.query.status === 'string' &&
              (!record || typeof record !== 'object' || !request.query.status.split(',').includes(String((record as any).status)))) {
              throw new ToolBrokerError({ code: 'PROVIDER_RESPONSE_INVALID', provider: adapter.provider,
                entity: intent.entity, message: 'Moco returned an invoice outside the verified provider status scope; no complete financial view was emitted.' })
            }
            const value = record && typeof record === 'object' ? (record as any).id ?? (record as any).external_id : null
            const id = typeof value === 'string' || typeof value === 'number' ? String(value) : ''
            if (!id || seenMocoInvoiceIds.has(id)) throw new ToolBrokerError({
              code: 'PROVIDER_RESPONSE_INVALID', provider: adapter.provider, entity: intent.entity,
              message: 'Moco invoice pagination returned a missing or repeated identity; the complete source window is unverified.' })
            seenMocoInvoiceIds.add(id)
          }
        }
        verifyCompletePage(providerResult.records, providerResult.record_count)
        pagedRecords.push(...pageRecords)
        mocoAggregateExhausted =
          mocoAggregateQueryVerified &&
          !mocoAggregateOverflow &&
          providerResult.record_count < MOCO_INVOICE_AGGREGATE_PAGE_SIZE

        while (
          mocoAggregateQueryVerified &&
          !mocoAggregateExhausted &&
          !mocoAggregateOverflow &&
          (mocoCompleteCollection || pageCount < MOCO_INVOICE_AGGREGATE_MAX_PAGES) &&
          (mocoCompleteCollection || pagedRecords.length < MOCO_INVOICE_AGGREGATE_MAX_RECORDS ||
            pageCount === MOCO_INVOICE_AGGREGATE_MAX_RECORDS / MOCO_INVOICE_AGGREGATE_PAGE_SIZE)
        ) {
          if (abortSignal.aborted || (await this.shouldCancel(input, run.id))) {
            throw new ToolBrokerError({
              code: 'CANCELLED',
              message:
                'Moco invoice collection read was cancelled before provider-page coverage was complete.',
              provider: adapter.provider,
              entity: intent.entity,
            })
          }
          const nextPageNumber = pageCount + 1
          const nextPage = await this.connector.executeReadOperation(
            input.tenantId,
            connection.id,
            resource.resource_key,
            {
              context: connectorContext,
              operation: { method: request.method, path: request.path },
              query_params: { ...request.query, page: nextPageNumber },
              response_root_path: null,
              limit: MOCO_INVOICE_AGGREGATE_PAGE_SIZE,
              signal: abortSignal,
            }
          )
          if (!nextPage.response.ok) {
            providerResult = {
              response: nextPage.response,
              records: [],
              record_count: 0,
            }
            break
          }
          pageCount += 1
          if (
            bodyBytes !== null &&
            typeof nextPage.response.body_bytes === 'number' &&
            Number.isFinite(nextPage.response.body_bytes)
          ) {
            bodyBytes += nextPage.response.body_bytes
          } else {
            bodyBytes = null
          }
          const pageCountVerified =
            Number.isInteger(nextPage.record_count) &&
            nextPage.record_count === nextPage.records.length
          const pageLength = nextPage.record_count
          if (
            !pageCountVerified ||
            pageLength > MOCO_INVOICE_AGGREGATE_PAGE_SIZE ||
            nextPage.records.length > MOCO_INVOICE_AGGREGATE_PAGE_SIZE
          ) {
            mocoAggregateOverflow = true
          }
          verifyCompletePage(nextPage.records, nextPage.record_count)
          if (!mocoCompleteCollection && pagedRecords.length >= MOCO_INVOICE_AGGREGATE_MAX_RECORDS) {
            // Page 11 is only an exhaustion probe. Any row on it proves that the 1,000-row
            // aggregation ceiling omitted invoices, so no financial total may be emitted.
            mocoAggregateOverflow = !pageCountVerified || pageLength > 0
            mocoAggregateExhausted = pageLength === 0
            break
          }
          const remaining = MOCO_INVOICE_AGGREGATE_MAX_RECORDS - pagedRecords.length
          pagedRecords.push(...(mocoCompleteCollection ? nextPage.records : nextPage.records.slice(0, remaining)))
          mocoAggregateExhausted = pageLength < MOCO_INVOICE_AGGREGATE_PAGE_SIZE
        }
        providerPageCount = pageCount
        livePaginationStoppedAtBrokerBudget =
          !mocoAggregateExhausted &&
          !mocoAggregateOverflow &&
          pageCount >= MOCO_INVOICE_AGGREGATE_MAX_PAGES
        if (mocoCompleteCollection && providerResult.response.ok &&
            (!mocoAggregateQueryVerified || !mocoAggregateExhausted || mocoAggregateOverflow)) {
          throw new ToolBrokerError({ code: 'PROVIDER_RESPONSE_INVALID', provider: adapter.provider,
            entity: intent.entity, message: 'The Moco collection query or exhaustive page coverage could not be verified; no complete open-invoice view was emitted.' })
        }
        if (providerResult.response.ok) {
          providerResult = {
            ...(mocoCompleteCollection && providerResult.read_binding ? { read_binding: providerResult.read_binding } : {}),
            response: {
              ...providerResult.response,
              body_bytes: bodyBytes,
              page_info: {
                has_more: !mocoAggregateExhausted,
                next_offset: null,
              },
            },
            records: pagedRecords,
            record_count: pagedRecords.length,
          }
        }
      }

      if (
        sourceMode === 'live' &&
        providerResult.response.ok &&
        providerResult.response.page_info?.has_more &&
        (intent.mode === 'search' || sevdeskInvoiceCollection)
      ) {
        const pagedRecords = [...providerResult.records]
        const pagedCanonicalRecords = [...(providerResult.canonical_records ?? [])]
        let pageInfo = providerResult.response.page_info
        let pageCount = 1
        const targetRecordCount = sevdeskInvoiceCollection && intent.mode === 'latest_n'
          ? SEVDESK_INVOICE_DATE_SCAN_RECORDS
          : exhaustiveSearch ? MAX_EXHAUSTIVE_SEARCH_RECORDS : (intent.count ?? 3)
        let resolvedReadBinding = providerResult.read_binding
        let currentOffset = sevdeskStartOffset
        while (
          pageInfo.has_more === true &&
          pageCount < 10 &&
          pagedRecords.length < targetRecordCount
        ) {
          const nextQuery = { ...request.query }
          if (pageInfo.total) {
            // A composed read can stop inside a comment page. Ask only for the remaining rows
            // so normalization never drops a tail beyond the cursor it will return.
            nextQuery.limit = Math.min(Number(request.query.limit ?? intent.count ?? 3),
              targetRecordCount - pagedRecords.length)
          }
          if (pageInfo.continuation) {
            // Opaque provider cursors are passed through unchanged after the gateway has
            // validated the server-owned, actor/source/query-bound continuation.
          } else if (pageInfo.next_offset !== null && 'start' in nextQuery) {
            nextQuery.start = pageInfo.next_offset
          } else if (sevdeskInvoiceCollection && Number.isSafeInteger(pageInfo.next_offset) &&
              Number(pageInfo.next_offset) > currentOffset) {
            currentOffset = Number(pageInfo.next_offset)
            nextQuery.offset = currentOffset
          } else {
            break
          }
          // Only a rejected 429 page earns the remaining central retry; already returned Broker
          // pages stay accumulated, and 5xx/other page failures retain their previous behavior.
          const nextPage = await this.executeConnectorReadWithRetry(
            { input, runId: run.id, provider: adapter.provider, abortSignal, retries, rateLimitOnly: true },
            () => this.connector.executeReadOperation(input.tenantId, connection.id, resource.resource_key, {
              context: connectorContext,
              operation: { method: request.method, path: request.path },
              query_params: nextQuery,
              read_cursor: pageInfo.continuation ?? null,
              response_root_path: null,
              limit: intent.count,
              signal: abortSignal,
            })
          )
          if (!nextPage.response.ok) {
            providerResult = {
              response: nextPage.response,
              records: [],
              record_count: 0,
            }
            break
          }
          pagedRecords.push(...nextPage.records)
          pagedCanonicalRecords.push(...(nextPage.canonical_records ?? []))
          resolvedReadBinding = nextPage.read_binding ?? resolvedReadBinding
          pageInfo = nextPage.response.page_info ?? {
            has_more: null,
            next_offset: null,
            continuation: null,
          }
          pageCount += 1
        }
        providerPageCount = pageCount
        livePaginationStoppedAtBrokerBudget =
          pageInfo.has_more === true &&
          (pageCount >= 10 || pagedRecords.length >= targetRecordCount)
        if (providerResult.response.ok) {
          providerResult = {
            read_binding: resolvedReadBinding,
            canonical_records: pagedCanonicalRecords,
            response: { ...providerResult.response, page_info: pageInfo },
            records: pagedRecords,
            record_count: pagedRecords.length,
          }
        }
      }
      const providerLatencyMs = Date.now() - providerStartedAt

      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        adapter.capability_card.id,
        adapter.capability_card.version,
        { executionRole: input.executionRole ?? 'user' }
      )

      if (!providerResult.response.ok) {
        const authenticationRejected = providerResult.response.status === 401
        const permissionDenied = providerResult.response.status === 403
        const rateLimited = providerResult.response.status === 429
        throw new ToolBrokerError({
          code:
            authenticationRejected || permissionDenied
              ? 'PROVIDER_AUTH_REJECTED'
              : 'PROVIDER_REQUEST_FAILED',
          message: authenticationRejected
            ? `The ${adapter.provider} provider rejected the configured connection credential.`
            : permissionDenied
              ? `The ${adapter.provider} credential lacks permission for this protected read.`
              : rateLimited
                ? `The ${adapter.provider} provider rate-limited the protected read.`
                : `Provider read failed with HTTP ${providerResult.response.status}.`,
          retryable:
            !authenticationRejected &&
            !permissionDenied &&
            (rateLimited || providerResult.response.status >= 500),
          provider: adapter.provider,
          entity: intent.entity,
          safe_details: { status: providerResult.response.status },
        })
      }
      if (abortSignal.aborted || (await this.shouldCancel(input, run.id))) {
        throw new ToolBrokerError({
          code: 'CANCELLED',
          message: 'Tool Broker read was cancelled while waiting for the provider.',
          provider: adapter.provider,
          entity: intent.entity,
        })
      }

      await this.reportProgress(
        input,
        {
          tenantId: input.tenantId,
          runId: run.id,
          category: 'semantic_progress',
          eventType: 'provider.response.normalizing',
          phase: 'normalizing',
          status: 'running',
          safeDetail: {
            provider: adapter.provider,
            record_count: providerResult.record_count,
          },
        },
        'Normalizing the provider response.'
      )

      const fetchedAt = new Date().toISOString()
      const normalizationStartedAt = Date.now()
      const semanticProviderRecords =
        adapter.provider === 'custom' && providerResult.canonical_records
          ? providerResult.canonical_records
          : providerResult.records
      if (
        adapter.provider === 'custom' &&
        connection.connector_definition_revision_id &&
        (!providerResult.canonical_records ||
          providerResult.canonical_records.length !== providerResult.records.length)
      ) {
        throw new ToolBrokerError({
          code: 'PROVIDER_RESPONSE_INVALID',
          message:
            'The published custom connector did not return the compiler-approved canonical contact projection for every provider record.',
          provider: adapter.provider,
          entity: intent.entity,
          safe_details: { status: providerResult.response.status },
        })
      }
      const normalizationIntent =
        exhaustiveSearch && !normalizedFromRecords
          ? {
              ...intent,
              count: Math.min(
                Math.max(semanticProviderRecords.length, 1),
                MAX_EXHAUSTIVE_SEARCH_RECORDS
              ),
            }
          : intent
      const liveNormalizationContext = {
        connection_ref: connection.id,
        source_mode: sourceMode,
        fetched_at: fetchedAt,
        freshness_status: freshnessStatus,
        source_updated_at: null,
        request_ref: run.trace_id,
        ...(mocoCompleteCollection ? { moco_complete_collection: true,
          ...(typeof request.query.status === 'string'
            ? { moco_collection_statuses: request.query.status.split(',') } : {}) } : {}),
        // Only the compiled provider composition supplies this identity. An intent's user filter
        // or the authenticated SARA user id is not a connected provider identity.
        connected_provider_user_id: providerResult.response.page_info?.total?.connected_user_id ?? null,
      } as const
      const normalized =
        normalizedFromRecords ??
        adapter.normalize(semanticProviderRecords, normalizationIntent, liveNormalizationContext)
      if (mocoInvoiceAggregate && providerResult.response.ok) {
        const aggregate = aggregateMocoInvoiceRecords(providerResult.records, intent, {
          page_count: providerPageCount,
          exhausted: mocoAggregateExhausted && !mocoAggregateOverflow,
          query_parameters_verified: mocoAggregateQueryVerified,
        })
        normalized.moco_invoice_aggregate = aggregate
        normalized.warnings = normalized.warnings.filter(
          (warning) => warning.code !== 'MOCO_AGGREGATE_AWAITING_COVERAGE'
        )
        if (aggregate.status === 'complete') {
          normalized.status = 'success'
          normalized.coverage.status = 'complete_for_request'
          normalized.coverage.completeness = 'complete_for_request'
          normalized.coverage.provider_query_applied = true
          normalized.coverage.provider_page = providerPageCount
          normalized.coverage.provider_page_size = MOCO_INVOICE_AGGREGATE_PAGE_SIZE
          normalized.coverage.provider_returned_count = providerResult.records.length
          normalized.coverage.examined_count = providerResult.records.length
          normalized.coverage.normalized_count = providerResult.records.length
          normalized.coverage.returned_count = 0
          normalized.coverage.omitted_count = 0
          normalized.coverage.has_more = false
          normalized.coverage.negative_claims_allowed = true
        } else {
          normalized.status = 'partial'
          normalized.coverage.status = 'partial'
          normalized.coverage.completeness = 'partial'
          normalized.coverage.provider_query_applied = mocoAggregateQueryVerified
          normalized.coverage.provider_page = providerPageCount
          normalized.coverage.provider_page_size = MOCO_INVOICE_AGGREGATE_PAGE_SIZE
          normalized.coverage.provider_returned_count = providerResult.records.length
          normalized.coverage.examined_count = providerResult.records.length
          normalized.coverage.normalized_count = providerResult.records.length
          normalized.coverage.returned_count = 0
          normalized.coverage.omitted_count = Math.max(1, aggregate.coverage.invoice_count)
          normalized.coverage.has_more = !aggregate.coverage.exhausted || mocoAggregateOverflow
          normalized.coverage.negative_claims_allowed = false
          normalized.warnings.push({
            code: 'MOCO_AGGREGATE_NOT_READY',
            message:
              'Moco invoice totals are withheld because the period query, invoice data, or complete provider-page coverage could not be verified.',
          })
        }
      }
      if (mocoCompleteCollection) {
        const complete = normalized.moco_open_invoices?.status === 'complete' &&
          Object.values(normalized.status_totals ?? {}).reduce((sum, count) => sum + count, 0) === providerResult.records.length &&
          !normalized.warnings.some(warning => warning.code === 'UNSUPPORTED_FILTER' || warning.code === 'QUERY_NOT_APPLIED')
        normalized.status = complete ? 'success' : 'partial'
        normalized.coverage.status = complete ? 'complete_for_request' : 'partial'
        normalized.coverage.completeness = complete ? 'exhaustive_for_scope' : 'partial'
        normalized.coverage.provider_page = providerPageCount
        normalized.coverage.provider_page_size = MOCO_INVOICE_AGGREGATE_PAGE_SIZE
        normalized.coverage.provider_returned_count = providerResult.records.length
        normalized.coverage.examined_count = providerResult.records.length
        normalized.coverage.has_more = false
        normalized.coverage.negative_claims_allowed = complete && normalized.records.length === 0
        normalized.continuation = { supported: true, token: null }
        withdrawResultWindowWarning(normalized)
      }
      /*
       * Cheap, adapter-agnostic invariant: a get_detail read that returns a record whose own
       * stable `ref` disagrees with the one requested is not a "success" — it is exactly the
       * class of silent wrong-record substitution the Moco `items`-collision bug produced (a
       * detail response normalized from the wrong nested object, still reported success). This
       * does not depend on knowing why the mismatch happened, so it also catches the next
       * unknown provider shape that trips the same failure mode, on any adapter that exposes
       * `ref` on its normalized record. `record_ref` is optional in the type but always present
       * for a real get_detail call (`ensureSemanticReadSession`/toolBrokerTools.ts requires it).
       */
      if (intent.mode === 'get_detail' && intent.record_ref) {
        const detailRecords = normalized.records as unknown[]
        const single =
          detailRecords.length === 1 && detailRecords[0] && typeof detailRecords[0] === 'object'
            ? (detailRecords[0] as { ref?: unknown })
            : null
        if (
          detailRecords.length !== 1 ||
          (single && typeof single.ref === 'string' && single.ref !== intent.record_ref)
        ) {
          throw new ToolBrokerError({
            code: 'PROVIDER_RESPONSE_INVALID',
            message:
              'The provider detail read returned a different record than the one requested; refusing to report this as a successful expand.',
            provider: adapter.provider,
            entity: intent.entity,
            retryable: false,
            safe_details: {
              requested_record_ref: intent.record_ref,
              returned_record_count: detailRecords.length,
              returned_ref: single && typeof single.ref === 'string' ? single.ref : null,
            },
          })
        }
      }
      if (!replayBaseNormalized) {
        replayBaseNormalized = structuredClone(normalized)
        replayRecords = semanticProviderRecords
        replayNormalizationPath = 'live'
        replayNormalizationContext = liveNormalizationContext
      }
      /*
       * Coverage reconciliation. Everything below is a SERVICE-level statement about the request
       * that the adapter could not make on its own, so it is applied after the replay base has
       * been captured -- the replay contract covers the adapter's normalization, not the broker's
       * knowledge of what the provider was actually sent. The synced path already establishes the
       * same ordering at the `queryRecords` branch above.
       *
       * The guard itself describes the HTTP query. A synced read answers out of the uConnector
       * record store and never sends one, so its coverage is not this guard's to veto -- doing so
       * would strip the negative-claim right off a genuinely exhaustive store traversal.
       */
      const providerRequestWasSent = !normalizedFromRecords
      if (providerRequestWasSent && mocoCustomerFilter && mocoCustomerSource) {
        this.reconcileMocoCustomerFilter(
          normalized,
          mocoCustomerFilter,
          request.query,
          mocoCustomerSource
        )
      }
      if (dolibarrCustomerFilter && dolibarrCustomerSource) {
        this.reconcileDolibarrCustomerFilter(
          normalized,
          dolibarrCustomerFilter,
          dolibarrCustomerSource,
          providerRequestWasSent ? request.query : null
        )
      }
      if (providerRequestWasSent) {
        if (guardWarnings.length > 0) normalized.warnings.push(...guardWarnings)
        /*
         * The adapter wrote its window note for the request it built. If the guard then dropped
         * the ordering parameter, the provider never ordered the read: the window is neither "the
         * oldest" nor "the newest", and a tie on its leading date means nothing.
         */
        if (
          (adapter.providerOrderParameters ?? []).some((parameter) =>
            parameterAudit.undeclared.includes(parameter)
          )
        ) {
          normalized.warnings = normalized.warnings
            .filter((warning) => warning.code !== RESULT_ORDER_TIE_CODE)
            .map((warning) =>
              warning.code === RESULT_WINDOW_LIMITED_CODE
                ? resultWindowWarning({
                    returned: normalized.records.length,
                    direction: 'desc',
                    orderApplied: false,
                  })
                : warning
            )
        }
        if (droppedQueryParameter || parameterSurfaceUnknown) {
          normalized.coverage.negative_claims_allowed = false
        }
        if (droppedQueryParameter) {
          // The free-text term never reached the provider, so this page is an unfiltered slice of
          // the resource, whatever its size. It cannot be complete for a search request.
          normalized.coverage.provider_query_applied = false
          normalized.coverage.status = 'partial'
          normalized.coverage.completeness = 'partial'
          normalized.status = 'partial'
        }

        const providerHasMore = providerResult.response.page_info?.has_more
        if (typeof providerHasMore === 'boolean') {
          // The connector response owns this fact. Adapters normalize the extracted record array,
          // so they cannot recover page metadata that was removed from that array. Reconcile it at
          // the service boundary before the result is persisted or returned to the model.
          normalized.coverage.has_more = providerHasMore
          if (!providerHasMore) withdrawResultWindowWarning(normalized)
          if (providerHasMore) {
            normalized.coverage.status = 'partial'
            normalized.coverage.completeness = 'bounded'
            normalized.coverage.omitted_count = Math.max(1, normalized.coverage.omitted_count)
            normalized.coverage.negative_claims_allowed = false
            normalized.status = 'partial'
            if (
              livePaginationStoppedAtBrokerBudget &&
              !normalized.warnings.some((warning) => warning.code === 'PAGINATION_LIMIT_REACHED')
            ) {
              normalized.warnings.push({
                code: 'PAGINATION_LIMIT_REACHED',
                message:
                  "The live provider read reached the Broker's safe record or 10-page traversal budget; additional records remain available.",
              })
            }
          }
        } else if (providerResult.response.page_info) {
          normalized.coverage.has_more = null
          normalized.coverage.status = 'unknown'
          normalized.coverage.completeness = 'unknown'
          normalized.coverage.negative_claims_allowed = false
          normalized.status = 'partial'
          if (!normalized.warnings.some((warning) => warning.code === 'PAGINATION_UNKNOWN')) {
            normalized.warnings.push({
              code: 'PAGINATION_UNKNOWN',
              message:
                'The provider did not return enough pagination metadata to determine whether more records remain.',
            })
          }
        }
        if (
          providerHasMore === false &&
          normalized.warnings.some((warning) => warning.code === 'LOCAL_FILTER_PAGE_ONLY')
        ) {
          normalized.warnings = normalized.warnings.filter(
            (warning) =>
              warning.code !== 'LOCAL_FILTER_PAGE_ONLY' &&
              warning.code !== 'RESULT_COUNT_INCOMPLETE'
          )
          normalized.status = 'success'
          normalized.coverage.status = 'complete_for_request'
          normalized.coverage.completeness = exhaustiveSearch
            ? 'exhaustive_for_scope'
            : 'complete_for_request'
          normalized.coverage.negative_claims_allowed =
            !parameterSurfaceUnknown &&
            !droppedQueryParameter &&
            normalized.coverage.provider_query_applied !== false
        }
      }
      /*
       * C5.3 -- `coverage_goal: 'exhaustive'` widens the DELIVERY budget from the provider's page
       * size (see `normalizationIntent` above). It must not also overwrite what the model asked
       * for: deciding `complete_for_request` against the provider's own page size made the claim
       * unfalsifiable -- 30 of 30 returned "complete" for a request of 3 over an unfiltered page.
       */
      if (exhaustiveSearch) {
        const requestedCount = intent.count ?? 3
        normalized.coverage.requested_count = requestedCount
        normalized.coverage.provider_returned_count = providerResult.records.length
        /*
         * The exhaustive normalization intent asks for exactly as many records as the source
         * returned, so the adapter always sees a full window. A provider page shorter than the
         * page that was requested is the end of the source, not a window.
         */
        if (
          !normalizedFromRecords &&
          providerPageCount <= 1 &&
          providerResult.response.page_info?.has_more !== true &&
          providerResult.records.length < requestedCount
        ) {
          withdrawResultWindowWarning(normalized)
        }
        normalized.intent.count = requestedCount
        // Moco's verified business view covers every provider page and applies status locally.
        // A missing provider full-text term cannot downgrade that complete typed scope.
        if (!normalizedFromRecords && !mocoCompleteCollection) {
          const searchGenuinelyApplied =
            normalized.coverage.provider_query_applied !== false &&
            !droppedQueryParameter &&
            adapterQueryParameter !== null &&
            adapterQueryParameter in request.query
          if (!searchGenuinelyApplied) {
            normalized.coverage.status = 'partial'
            normalized.coverage.completeness = 'bounded'
            normalized.status = 'partial'
          }
        }
      }
      if (
        connection.connector_definition_revision_id &&
        intent.mode === 'search' &&
        providerResult.response.page_info
      ) {
        const pageInfo = providerResult.response.page_info
        if (pageInfo.total) {
          normalized.coverage.source_total = pageInfo.total
          if (pageInfo.total.kind === 'exact' && pageInfo.has_more === false && !intent.query?.trim() &&
            !parameterSurfaceUnknown && !droppedQueryParameter && parameterAudit.undeclared.length === 0 &&
            !normalized.warnings.some((warning) => warning.code === 'UNSUPPORTED_FILTER' ||
              warning.code === 'UNSUPPORTED_SORT')) {
            normalized.status = 'success'
            normalized.coverage.status = 'complete_for_request'
            normalized.coverage.completeness = exhaustiveSearch ? 'exhaustive_for_scope' : 'complete_for_request'
            normalized.coverage.negative_claims_allowed = pageInfo.total.count === 0
            normalized.warnings = normalized.warnings.filter((warning) => warning.code !== 'RESULT_COUNT_INCOMPLETE')
          }
        }
        normalized.continuation = { supported: true, token: null }
        if (pageInfo.has_more === true) {
          if (
            pageInfo.continuation?.kind !== 'provider_cursor' ||
            !currentConnectorReadBindingMatches({
              binding: providerResult.read_binding,
              connection,
              adapter,
              sourceAuthorization: connectorSourceTarget,
            })
          ) {
            throw new ToolBrokerError({
              code: 'PROVIDER_RESPONSE_INVALID',
              message:
                'The pinned connector page reported more records without a current resumable cursor binding.',
              provider: adapter.provider,
              entity: intent.entity,
              safe_details: { status: providerResult.response.status },
            })
          }
          try {
            normalized.continuation.token = sealCapabilityOpaqueCursor({
              ...continuationBinding,
              cursor: pageInfo.continuation.value,
            })
          } catch {
            throw new ToolBrokerError({
              code: 'PROVIDER_RESPONSE_INVALID',
              message:
                'The pinned connector returned a continuation that could not be safely resumed.',
              provider: adapter.provider,
              entity: intent.entity,
              safe_details: { status: providerResult.response.status },
            })
          }
        }
      }
      if (sevdeskInvoiceCollection) {
        const pageInfo = providerResult.response.page_info
        const exhausted = pageInfo?.has_more === false
        const requestedDateOrder = intent.mode === 'latest_n' || Boolean(intent.sort || intent.order_by)
        const validDates = !requestedDateOrder || providerResult.records.every((record: any) =>
          typeof record?.invoiceDate === 'string' && Number.isFinite(Date.parse(record.invoiceDate)))
        const usableRecords = normalized.coverage.normalized_count === providerResult.records.length
        const uniqueIds = new Set(providerResult.records.map((record: any) => String(record?.id ?? '')))
        const stableRecords = uniqueIds.size === providerResult.records.length
        const applicable = !normalized.warnings.some((warning) =>
          warning.code === 'UNSUPPORTED_FILTER' || warning.code === 'UNSUPPORTED_SORT')
        const complete = exhausted && sevdeskStartOffset === 0 && validDates && usableRecords && stableRecords && applicable
        const appliedRestrictions = [
          'fulltextSearch',
          'contact[id]',
          'invoiceNumber',
          'status',
          'startDate',
          'endDate',
        ].flatMap((parameter) => Object.prototype.hasOwnProperty.call(request.query, parameter)
          ? [`${parameter}=${String(request.query[parameter])}`]
          : [])
        const restrictedScope = appliedRestrictions.length > 0
        normalized.coverage.has_more = pageInfo?.has_more ?? null
        normalized.coverage.provider_page = providerPageCount
        normalized.coverage.provider_page_size = Number(request.query.limit)
        normalized.coverage.provider_returned_count = providerResult.records.length
        normalized.coverage.provider_query_applied = !intent.query?.trim() || 'fulltextSearch' in request.query
        normalized.coverage.negative_claims_allowed = complete && normalized.records.length === 0
        normalized.coverage.status = complete ? 'complete_for_request' : 'partial'
        normalized.coverage.completeness = complete ? 'complete_for_request' : 'bounded'
        normalized.status = complete ? 'success' : 'partial'
        normalized.continuation = { supported: true, token: null }
        if (pageInfo?.has_more === true) {
          if (!connectorSourceTarget || !Number.isSafeInteger(pageInfo.next_offset) ||
              Number(pageInfo.next_offset) <= sevdeskStartOffset) {
            throw new ToolBrokerError({
              code: 'PROVIDER_RESPONSE_INVALID',
              message: 'The sevDesk invoice response reports more records without a verifiable forward offset and current credential binding.',
              provider: adapter.provider, entity: intent.entity,
            })
          }
          normalized.continuation.token = sealCapabilityOpaqueCursor({
            ...continuationBinding,
            cursor: JSON.stringify({ kind: 'sevdesk_invoice_offset.v1', offset: pageInfo.next_offset }),
          })
        }
        if (complete) {
          normalized.warnings = normalized.warnings.filter((warning) =>
            warning.code !== 'RESULT_COUNT_INCOMPLETE' && warning.code !== RESULT_WINDOW_LIMITED_CODE)
        }
        normalized.warnings.push({
          code: complete ? 'SEVDESK_INVOICE_SCOPE_COMPLETE' : 'SEVDESK_INVOICE_SCOPE_PARTIAL',
          message: complete
            ? restrictedScope
              ? `All ${providerResult.records.length} matching sevDesk invoices were examined for the applied provider restrictions (${appliedRestrictions.join(', ')}).${providerResult.records.length === 0 ? ' Zero matches in this restricted scope do not establish that sevDesk has no invoices overall.' : ''} The returned records are ordered locally by invoiceDate; amount is net.`
              : `All ${providerResult.records.length} unfiltered sevDesk invoices were examined. The returned records are ordered locally by invoiceDate; amount is net.`
            : `The sevDesk invoice scan started at offset ${sevdeskStartOffset} and examined ${providerResult.records.length} records. A global newest/oldest or empty-result claim is not established by this segment. Follow continuation.token while present and combine candidates from earlier segments.`,
        })
      }
      // Exhausting the provider's unfiltered list cannot complete a requested text restriction.
      if (normalized.warnings.some((warning) => warning.code === 'QUERY_NOT_APPLIED')) {
        normalized.status = 'partial'
        normalized.coverage.status = 'partial'
        normalized.coverage.completeness = 'bounded'
        normalized.coverage.provider_query_applied = false
        normalized.coverage.negative_claims_allowed = false
      }
      const normalizationLatencyMs = Date.now() - normalizationStartedAt
      const completedRereadNotice = freshContext
        ? toolBrokerRereadNotice(new Date().toISOString())
        : undefined
      normalized.warnings.push(...normalizedArguments.warnings)
      const output: ExecuteToolBrokerReadOutput = {
        broker_run_id: run.id,
        trace_id: run.trace_id,
        capability: {
          id: adapter.capability_card.id,
          version: adapter.capability_card.version,
          adapter_id: adapter.adapter_id,
          adapter_version: adapter.adapter_version,
        },
        result: normalized,
        suggested_sources: [
          {
            title: `Connection: ${connection.display_name}`,
            url: '/connectors',
            kind: 'uconnector_connection',
            entity_type: 'uconnector_connection',
            entity_id: connection.id,
            tool: 'connected_system_read',
            purpose: 'source',
            description: connection.overall_status ?? connection.status,
          },
          {
            title: `${connection.display_name}: ${resource.display_name}`,
            url: '/connectors',
            kind: 'uconnector_resource',
            entity_type: 'uconnector_resource',
            entity_id: resource.id,
            tool: 'connected_system_read',
            purpose: 'source',
            description: resource.resource_key,
          },
        ],
        ...(completedRereadNotice ? { fresh_reexecution: completedRereadNotice } : {}),
        ...(!sourceAuthorization
          ? {
              source_replay: {
                status: 'unavailable' as const,
                reason: 'credential_revision_unavailable' as const,
                message: CONNECTOR_SOURCE_REPLAY_UNAVAILABLE_MESSAGE,
              },
            }
          : {}),
      }
      const recordSourceStatePatch = await this.prepareSessionRecordBindings({
        input,
        adapter,
        intent,
        output,
      })
      const metrics: Record<string, unknown> = {
        provider_latency_ms: providerLatencyMs,
        provider_record_count: providerResult.record_count,
        provider_response_bytes: providerResult.response.body_bytes ?? null,
        provider_page_count: providerPageCount,
        provider_retry_count: retries.length,
        normalization_latency_ms: normalizationLatencyMs,
        normalized_record_count: normalized.records.length,
        undeclared_query_keys_dropped: parameterAudit.undeclared,
        parameter_surface_unknown: parameterSurfaceUnknown,
      }
      const serializedOutput = serializeToolBrokerPersistenceValue(output)
      const persistedOutput = enforceToolBrokerPersistenceBudget({
        value: serializedOutput.value,
        maxBytes: TOOL_BROKER_RUN_RESULT_MAX_BYTES,
        field: 'result_json',
      }) as Record<string, unknown>
      const sourceStillAuthorized = connectorSourceTarget
        ? await this.authorizeConnectorSourceAuthorization({
            tenantId: input.tenantId,
            sourceAuthorization: connectorSourceTarget,
            executionRole: input.executionRole ?? 'user',
          })
        : await this.resolveTarget(input, adapter, pinnedTarget).then(() => true)
      if (!sourceStillAuthorized) {
        throw new ToolBrokerError({
          code: 'INVALID_EXECUTION_CONTEXT',
          message:
            'The provider source or credential changed before this Tool Broker result could be published.',
          retryable: false,
          provider: adapter.provider,
          entity: intent.entity,
        })
      }
      let replayArtifact: Parameters<ToolBrokerRunService['transition']>[0]['replayArtifact']
      let replayCaptureStatus = sourceAuthorization
        ? 'adapter_replay_unsupported'
        : 'source_authorization_unavailable'
      if (
        sourceAuthorization &&
        adapter.captureReplayInput &&
        adapter.replayNormalization &&
        replayBaseNormalized &&
        replayNormalizationContext
      ) {
        try {
          const replayInput = adapter.captureReplayInput(
            replayRecords,
            normalizationIntent,
            replayNormalizationContext,
            replayNormalizationPath
          )
          const replayInputBytes = Buffer.byteLength(JSON.stringify(replayInput), 'utf8')
          const replayedNormalization = adapter.replayNormalization(
            replayInput
          ) as unknown as Record<string, unknown>
          const expectedArtifact = replayBaseNormalized as unknown as Record<string, unknown>
          const normalizationOutputHash = hashToolBrokerNormalizedResult(replayedNormalization)
          const expectedArtifactHash = hashToolBrokerNormalizedResult(expectedArtifact)
          const versionBundle = buildToolBrokerReplayVersionBundle({
            execution_snapshot: executionSnapshot,
            policy_decision: policyDecision,
          })
          const expectedArtifactBytes = Buffer.byteLength(JSON.stringify(expectedArtifact), 'utf8')
          const versionBundleBytes = Buffer.byteLength(JSON.stringify(versionBundle), 'utf8')
          if (replayInputBytes > TOOL_BROKER_REPLAY_INPUT_MAX_BYTES) {
            replayCaptureStatus = 'normalization_input_too_large'
          } else if (serializedOutput.byte_length > TOOL_BROKER_RUN_RESULT_MAX_BYTES) {
            // The immutable backing id is assigned by ToolBrokerRunService during the terminal
            // transition. A precomputed replay artifact cannot truthfully hash that future
            // envelope, so oversized results retain their exact backing and explicitly skip this
            // independent normalization-replay artifact.
            replayCaptureStatus = 'persisted_result_requires_backing'
          } else if (expectedArtifactBytes > TOOL_BROKER_RUN_RESULT_MAX_BYTES) {
            replayCaptureStatus = 'normalization_output_too_large'
          } else if (versionBundleBytes > 32 * 1024) {
            replayCaptureStatus = 'version_bundle_too_large'
          } else if (normalizationOutputHash !== expectedArtifactHash) {
            replayCaptureStatus = 'normalization_replay_mismatch'
          } else {
            replayArtifact = {
              schema: 'sara.toolbroker.historical-replay-artifact.v1',
              capability_graph_snapshot_id: graphSnapshot.reference.id,
              adapter_manifest_hash: adapterManifest.manifest_hash,
              execution_contract_hash: hashToolBrokerExecutionContract({
                execution_snapshot: executionSnapshot,
                intent: intent as unknown as Record<string, unknown>,
                plan,
                policy_decision: policyDecision,
              }),
              replay_input: replayInput,
              replay_input_hash: hashToolBrokerReplayInput(replayInput),
              normalization_output_hash: normalizationOutputHash,
              expected_artifact_schema_version: adapter.capability_card.normalized_schema_version,
              expected_artifact: expectedArtifact,
              expected_artifact_hash: expectedArtifactHash,
              persisted_result_hash: hashToolBrokerNormalizedResult(persistedOutput),
              version_bundle: versionBundle,
              version_bundle_hash: hashCapabilityGraphValue(versionBundle),
              redaction_state: 'adapter_allowlisted_projection',
              replay_mode: 'historical_contract_and_artifact_verification',
            }
            replayCaptureStatus = 'captured'
          }
        } catch {
          replayCaptureStatus = 'normalization_capture_failed'
        }
      }
      metrics.replay_capture_status = replayCaptureStatus

      await this.runs.transition({
        tenantId: input.tenantId,
        runId: run.id,
        from: ['waiting_for_provider'],
        to: normalized.status === 'partial' ? 'partial' : 'completed',
        statusMessage:
          normalized.status === 'partial'
            ? 'Provider read completed with partial coverage.'
            : 'Provider read completed.',
        result: output as unknown as Record<string, unknown>,
        coverage: normalized.coverage as unknown as Record<string, unknown>,
        metrics,
        retries: retries as unknown as Array<Record<string, unknown>>,
        ...(intent.sdk_collection_read ? { inlineResultOnly: true } : {}),
        ...(replayArtifact ? { replayArtifact } : {}),
        ...(sourceAuthorization
          ? {
              sourceAuthorization:
                sourceAuthorization as unknown as ToolBrokerStoredSourceAuthorization,
            }
          : {}),
      })
      await this.appendEventBestEffort({
        tenantId: input.tenantId,
        runId: run.id,
        category: 'terminal',
        eventType: 'broker.read.completed',
        phase: 'completed',
        status: normalized.status,
        safeDetail: metrics,
        coverage: normalized.coverage as unknown as Record<string, unknown>,
      })

      await this.attachSessionResult({
        input,
        run,
        adapter,
        intent,
        output,
        statePatch: {
          ...(recordSourceStatePatch.record_source_bindings
            ? {}
            : providerMatchedStatePatch(adapter, intent, output)),
          ...recordSourceStatePatch,
        },
      })

      return output
    } catch (error) {
      const normalizedError = normalizeToolBrokerError(error, {
        aborted: abortSignal.aborted,
        provider: adapter.provider,
        entity: intent.entity,
        // The failure stands AFTER the Broker already tried again for it. The model reads that as
        // `recovery.automatic: true` and does not spend a step re-issuing the identical request.
        automatic_recovery_attempted: retries.length > 0,
      })
      const payload = errorPayload(normalizedError)
      const cancelled = normalizedError.code === 'CANCELLED'
      await this.finalizeFailure({
        tenantId: input.tenantId,
        runId: run.id,
        cancelled,
        payload,
        retries: retries as unknown as Array<Record<string, unknown>>,
      })
      await this.releaseFailedSession({
        input,
        runId: run.id,
        cancelled,
        payload,
      })
      failedReadRunIds.set(normalizedError, run.id)
      throw normalizedError
    } finally {
      stopCancellationMonitor()
      this.aborts.release(run.id)
    }
  }

  /**
   * Executes an internal capability inside the Broker's own machinery: rollout
   * gate, capability-graph pin, durable run row, session linkage, cancellation,
   * evidence refs, attribution and trace. The sequence deliberately mirrors the
   * provider path step for step — that ordering is the contract CHAT-010 rests
   * on, and it is asserted as an ordered log in
   * ToolBrokerService.dispatch.characterization.test.ts.
   *
   * Two steps of the provider path are absent, both because the artifact does
   * not exist rather than because it was skipped:
   *   - no adapter-manifest pin: `snapshot.adapter_manifests` never contains a
   *     `sara.*` entry, so the capability card in `input_versions` is the pin;
   *   - no execution snapshot: `ToolBrokerExecutionSnapshotV2` requires a
   *     connection, a resource and an HTTP request. Every internal capability in
   *     the live ledger already writes `execution_snapshot_json = '{}'`
   *     (measured 2026-08-20: 6 opportunity.research, 4 toolbroker.brief,
   *     86 workspace.evidence-research rows), and historical replay reports that
   *     as a typed ADAPTER_MANIFEST_NOT_PINNED rather than guessing.
   */
  /**
   * Runs an internal capability through this Broker's own durable machinery.
   *
   * The sequence lives in `internal/InternalCapabilityRead.ts` because it
   * changes for different reasons than provider-adapter resolution does; this
   * service keeps ownership of the machinery and hands it over explicitly, so
   * an internal read's dependencies are enumerated rather than implied by
   * `this`. The collaborators below are the SAME objects and helpers the
   * provider path uses, not a parallel implementation.
   */
  private async readInternal(
    input: ExecuteToolBrokerReadInput,
    executor: ToolBrokerInternalCapabilityExecutor
  ): Promise<ExecuteToolBrokerReadOutput> {
    return executeInternalCapabilityRead(
      {
        rollout: this.rollout,
        capabilityGraphs: this.capabilityGraphs,
        runs: this.runs,
        sessions: this.sessions,
        aborts: this.aborts,
        shouldCancel: (readInput, runId) => this.shouldCancel(readInput, runId),
        startDurableCancellationMonitor: (monitorInput) =>
          this.startDurableCancellationMonitor(monitorInput),
        reportProgress: (readInput, event, label) => this.reportProgress(readInput, event, label),
        showPhase: (readInput, runId, eventType, label) => this.showPhase(readInput, runId, eventType, label),
        finalizeFailure: (failure) => this.finalizeFailure(failure),
        releaseFailedSession: (release) => this.releaseFailedSession(release),
        attachSessionResult: (attach) => this.attachSessionResult(attach),
        loadAgentSessionRunFacts: (tenantId, agentSessionRunId) =>
          this.loadAgentSessionRunFacts(tenantId, agentSessionRunId, input),
        errorPayload,
      },
      input,
      executor
    )
  }

  private async attachSessionResult(input: {
    input: ExecuteToolBrokerReadInput
    run: { id: string }
    // Narrowed to the only field this method reads, so the internal branch can
    // reuse it. The provider path still passes a full adapter.
    adapter: { provider: string }
    intent: ToolBrokerIntent
    output: ExecuteToolBrokerReadOutput
    /*
     * Session state this read claims. Supplied by the caller because `matched` is a SINGLE slot on
     * a session shared across every Broker call in a chat thread
     * (`ToolBrokerSessionService.findReusable`, 24 h TTL), merged as a shallow top-level spread
     * (`ToolBrokerSessionService.ts:460-468`), and read by `connected_result_read` as the sole
     * authority on which record refs may be expanded (`toolBrokerTools.ts:349-355`). Whoever
     * writes it last decides that for everyone, so who writes it cannot be decided here.
     */
    statePatch: Record<string, unknown>
    /*
     * Refs to add to the session's expandable-record set. Only refs that `connected_result_read` can
     * actually resolve belong here; anything else turns a later expand into a non-retryable
     * SCHEMA_VALIDATION_FAILED that no retry can fix.
     */
    includeRecordRefs?: boolean
  }): Promise<void> {
    const sessionId = input.input.toolBrokerSessionId
    if (!sessionId || typeof (this.sessions as any).attachBrokerRun !== 'function') return

    const records = Array.isArray((input.output.result as any).records)
      ? (input.output.result as any).records
      : []
    const recordBindings =
      input.statePatch.record_source_bindings &&
      typeof input.statePatch.record_source_bindings === 'object' &&
      !Array.isArray(input.statePatch.record_source_bindings)
        ? (input.statePatch.record_source_bindings as Record<string, unknown>)
        : {}
    const recordRefs =
      input.includeRecordRefs === false
        ? []
        : records
            .map((record: any) =>
              typeof record?.ref === 'string' && !Object.hasOwn(recordBindings, record.ref)
                ? record.ref
                : null
            )
            .filter((ref: unknown): ref is string => typeof ref === 'string')
            .slice(0, 100)
    const connectionId =
      input.output.suggested_sources.find((source) => source.kind === 'uconnector_connection')
        ?.entity_id ??
      input.intent.connection_id ??
      null

    try {
      await timeStepAwait('broker.attach_session.write_ms', () => this.sessions.attachBrokerRun({
        tenantId: input.input.tenantId,
        sessionId,
        brokerRunId: input.run.id,
        agentSessionRunId: input.input.agentSessionRunId ?? null,
        summary: {
          capability: input.output.capability,
          status: input.output.result.status,
          result_level: input.intent.result_level,
          coverage: input.output.result.coverage,
        },
        sourceRefs: input.output.suggested_sources.map((source) => ({
          kind: source.kind,
          entity_type: source.entity_type,
          entity_id: source.entity_id,
          title: source.title,
          url: source.url,
        })),
        recordRefs,
        capabilityRefs: [
          {
            id: input.output.capability.id,
            version: input.output.capability.version,
            provider: input.adapter.provider,
            connection_id: connectionId,
          },
        ],
        statePatch: input.statePatch,
        eventType: 'broker.read.completed',
      }))
    } catch {
      // The Broker run is already terminal and the normalized result remains
      // valid. Session enrichment is best effort and must not hide that result.
    }
  }

  private async prepareSessionRecordBindings(input: {
    input: ExecuteToolBrokerReadInput
    adapter: { provider: string; adapter_id: string; adapter_version: string }
    intent: ToolBrokerIntent
    output: ExecuteToolBrokerReadOutput
  }): Promise<Record<string, unknown>> {
    const sessionId = input.input.toolBrokerSessionId
    const records = Array.isArray((input.output.result as any).records)
      ? ((input.output.result as any).records as Array<Record<string, unknown>>)
      : []
    if (!sessionId || records.length === 0) return {}
    if (typeof this.sessions.getRecordBindingState !== 'function') return {}
    const state = await this.sessions.getRecordBindingState(input.input.tenantId, sessionId)
    if (!state) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'The Tool Broker session could not authorize record expansion.',
        retryable: false,
        entity: input.intent.entity,
      })
    }
    const priorRefs = new Set(
      Array.isArray(state.record_refs)
        ? state.record_refs.filter((ref): ref is string => typeof ref === 'string')
        : []
    )
    const priorBindings =
      state.record_source_bindings &&
      typeof state.record_source_bindings === 'object' &&
      !Array.isArray(state.record_source_bindings)
        ? (state.record_source_bindings as Record<string, Record<string, unknown>>)
        : {}
    const priorSources =
      state.record_sources &&
      typeof state.record_sources === 'object' &&
      !Array.isArray(state.record_sources)
        ? (state.record_sources as Record<string, Record<string, unknown>>)
        : {}
    const priorMatched =
      state.matched && typeof state.matched === 'object' && !Array.isArray(state.matched)
        ? (state.matched as Record<string, unknown>)
        : {}
    const connectionId =
      input.output.suggested_sources.find((source) => source.kind === 'uconnector_connection')
        ?.entity_id ??
      input.intent.connection_id ??
      null
    const sourceDescriptor = {
      provider: input.adapter.provider,
      entity: input.intent.entity,
      connection_id: connectionId,
      capability_id: input.output.capability.id,
      capability_version: input.output.capability.version,
      adapter_id: input.output.capability.adapter_id,
      adapter_version: input.output.capability.adapter_version,
    }
    const sourceId = createHash('sha256').update(JSON.stringify(sourceDescriptor)).digest('hex')
    const sameSource = (candidate: Record<string, unknown> | null | undefined): boolean =>
      Boolean(
        candidate &&
          candidate.provider === sourceDescriptor.provider &&
          candidate.entity === sourceDescriptor.entity &&
          candidate.connection_id === sourceDescriptor.connection_id &&
          candidate.capability_id === sourceDescriptor.capability_id &&
          candidate.capability_version === sourceDescriptor.capability_version &&
          (candidate.adapter_id === undefined ||
            candidate.adapter_id === sourceDescriptor.adapter_id) &&
          (candidate.adapter_version === undefined ||
            candidate.adapter_version === sourceDescriptor.adapter_version)
      )
    const addedBindings: Record<string, unknown> = {}
    for (const record of records) {
      if (typeof record.ref !== 'string' || !record.ref) continue
      const emittedRef = record.ref
      const directBinding = priorBindings[emittedRef]
      const directSource =
        directBinding && typeof directBinding.source_id === 'string'
          ? priorSources[directBinding.source_id]
          : undefined
      if (
        sameSource(directSource) &&
        directBinding &&
        typeof directBinding.original_ref === 'string'
      ) {
        addedBindings[emittedRef] = directBinding
        continue
      }
      const originalRef = emittedRef
      const priorEntries = Object.entries(priorBindings).filter(
        ([, binding]) => binding.original_ref === originalRef
      )
      const priorMatchingEntry = priorEntries.find(([, binding]) => {
        const previousSource =
          typeof binding.source_id === 'string' ? priorSources[binding.source_id] : undefined
        return sameSource(previousSource)
      })
      const priorDifferentSource = priorEntries.length > 0 && !priorMatchingEntry
      const priorLegacySource = priorRefs.has(originalRef) ? priorMatched : undefined
      const priorLegacyCollision = Boolean(priorLegacySource && !sameSource(priorLegacySource))
      const collision = priorDifferentSource || priorLegacyCollision
      const publicRef = priorMatchingEntry?.[0] ?? (collision
        ? `source:${createHash('sha256')
            .update(
              JSON.stringify({
                original_ref: originalRef,
                source_id: sourceId,
              })
            )
            .digest('hex')}`
        : originalRef)
      record.ref = publicRef
      addedBindings[publicRef] = {
        original_ref: originalRef,
        source_id: sourceId,
      }
    }
    if (Object.keys(addedBindings).length === 0) return {}
    const mergedBindings = { ...priorBindings, ...addedBindings }
    const mergedSources = { ...priorSources, [sourceId]: sourceDescriptor }
    const statePatch = {
      record_source_bindings: addedBindings,
      record_sources: { [sourceId]: sourceDescriptor },
    }
    const projected = buildBoundedToolBrokerSessionJson({
      state: {
        ...state,
        ...statePatch,
        record_source_bindings: mergedBindings,
        record_sources: mergedSources,
      },
    }).state
    const persistedBindings =
      projected.record_source_bindings &&
      typeof projected.record_source_bindings === 'object' &&
      !Array.isArray(projected.record_source_bindings)
        ? (projected.record_source_bindings as Record<string, unknown>)
        : {}
    const persistedSources =
      projected.record_sources &&
      typeof projected.record_sources === 'object' &&
      !Array.isArray(projected.record_sources)
        ? (projected.record_sources as Record<string, unknown>)
        : {}
    if (
      Object.keys(mergedBindings).some((ref) => !Object.hasOwn(persistedBindings, ref)) ||
      Object.keys(mergedSources).some((id) => !Object.hasOwn(persistedSources, id))
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message:
          'This result cannot be expanded safely because its exact source binding exceeds the session storage budget.',
        retryable: false,
        provider: input.adapter.provider,
        entity: input.intent.entity,
        safe_details: { source_binding_persisted: false },
      })
    }
    return statePatch
  }

  private async releaseFailedSession(input: {
    input: ExecuteToolBrokerReadInput
    runId: string
    cancelled: boolean
    payload: Record<string, unknown>
  }): Promise<void> {
    const sessionId = input.input.toolBrokerSessionId
    if (!sessionId) return
    try {
      // A guest's deadline or response budget cancels its own read, not the shared chat session.
      if (input.cancelled && input.input.reserveSdkResult && input.input.signal?.aborted) return
      if (input.cancelled && typeof (this.sessions as any).close === 'function') {
        await this.sessions.close({
          tenantId: input.input.tenantId,
          sessionId,
          status: 'cancelled',
          safePayload: {
            broker_run_id: input.runId,
            error_code: input.payload.code ?? 'CANCELLED',
          },
        })
        return
      }
      if (typeof (this.sessions as any).attachBrokerRun !== 'function') return
      await this.sessions.attachBrokerRun({
        tenantId: input.input.tenantId,
        sessionId,
        brokerRunId: input.runId,
        agentSessionRunId: input.input.agentSessionRunId ?? null,
        summary: {
          status: 'error',
          error_code: input.payload.code ?? 'PROVIDER_REQUEST_FAILED',
        },
        statePatch: {
          last_error: input.payload,
        },
        eventType: 'broker.read.failed',
      })
    } catch {
      // Broker failure reporting must never replace the provider/runtime error.
    }
  }

  private resolvePinnedAdapterManifest(
    graphSnapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>,
    adapter: AnyProviderAdapter,
    entity: string
  ) {
    const pinned = graphSnapshot.snapshot.adapter_manifests?.find(
      (entry) =>
        entry.manifest.adapter.id === adapter.adapter_id &&
        entry.manifest.adapter.version === adapter.adapter_version &&
        entry.manifest.capability.id === adapter.capability_card.id &&
        entry.manifest.capability.version === adapter.capability_card.version
    )
    if (!pinned) {
      throw new ToolBrokerError({
        code: 'ADAPTER_MANIFEST_UNAVAILABLE',
        message:
          'The captured capability graph does not contain the immutable adapter manifest required for this semantic read.',
        retryable: true,
        provider: adapter.provider,
        entity,
        safe_details: {
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          adapter_id: adapter.adapter_id,
          adapter_version: adapter.adapter_version,
        },
      })
    }

    const pinnedHash = hashToolBrokerAdapterManifest(pinned.manifest)
    const activeHash = hashToolBrokerAdapterManifest(adapter.adapter_manifest.manifest)
    if (
      pinnedHash !== pinned.manifest_hash ||
      activeHash !== adapter.adapter_manifest.manifest_hash ||
      activeHash !== pinned.manifest_hash
    ) {
      throw new ToolBrokerError({
        code: 'ADAPTER_VERSION_UNAVAILABLE',
        message:
          'The active adapter implementation does not match the immutable manifest pinned by the capability graph.',
        provider: adapter.provider,
        entity,
        safe_details: {
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          adapter_id: adapter.adapter_id,
          adapter_version: adapter.adapter_version,
          pinned_manifest_hash: pinned.manifest_hash,
          active_manifest_hash: adapter.adapter_manifest.manifest_hash,
        },
      })
    }
    return pinned
  }

  private async loadCapabilityGraphSnapshot(
    input: ExecuteToolBrokerReadInput,
    resolvedProvider?: string
  ): Promise<Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>> {
    try {
      const load = () => input.capabilityGraphSnapshotId
        ? this.capabilityGraphs.getSnapshotById?.(input.tenantId, input.capabilityGraphSnapshotId) ?? Promise.resolve(undefined)
        : this.capabilityGraphs.getCurrentSnapshot(input.tenantId)
      const graphSnapshot = input.toolBrokerRunConstants
        ? await input.toolBrokerRunConstants.pinnedGraph(input, load)
        : await load()
      if (!graphSnapshot) {
        throw new Error('The requested capability graph snapshot is unavailable.')
      }
      return graphSnapshot
    } catch {
      throw new ToolBrokerError({
        code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE',
        message:
          'The current capability graph could not be prepared, so this semantic connector read was not started.',
        retryable: true,
        provider: resolvedProvider ?? input.intent.provider,
        entity: input.intent.entity,
      })
    }
  }

  /**
   * Verifies an optional model-supplied version against the immutable graph captured for this
   * run. Omission deliberately does nothing: the existing adapter/executor resolution remains
   * authoritative and selects its version from that same snapshot.
   */
  private assertRequestedCapabilityVersion(
    graphSnapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>,
    input: ExecuteToolBrokerReadInput
  ): void {
    const requestedVersion = input.intent.capability_version
    if (requestedVersion === undefined) return

    const capabilityId = input.intent.capability_id?.trim()
    if (!capabilityId) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'An exact capability version can only be selected together with its capability id.',
        retryable: false,
        entity: input.intent.entity,
        field: 'capability_version',
        safe_details: {
          requested_capability_version: requestedVersion,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
        },
      })
    }

    const inputCards = (graphSnapshot.input_versions as { capability_cards?: unknown })
      ?.capability_cards
    const pinnedVersions = new Set<string>()
    for (const capability of graphSnapshot.snapshot.capabilities) {
      if (capability.card.id === capabilityId) pinnedVersions.add(capability.card.version)
    }
    if (Array.isArray(inputCards)) {
      for (const card of inputCards) {
        if (!card || typeof card !== 'object' || Array.isArray(card)) continue
        const record = card as Record<string, unknown>
        if (record.id === capabilityId && typeof record.version === 'string') {
          pinnedVersions.add(record.version)
        }
      }
    }
    if (pinnedVersions.has(requestedVersion)) return

    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message:
        'The requested capability version does not match the capability graph pinned to this run.',
      retryable: false,
      provider: input.intent.provider,
      entity: input.intent.entity,
      field: 'capability_version',
      safe_details: {
        capability_id: capabilityId,
        requested_capability_version: requestedVersion,
        pinned_capability_versions: [...pinnedVersions].sort(),
        capability_graph_snapshot_id: graphSnapshot.reference.id,
      },
    })
  }

  private resolvePinnedCapabilityAdapter(
    graphSnapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>,
    input: ExecuteToolBrokerReadInput
  ): AnyProviderAdapter {
    const capabilityId = input.intent.capability_id?.trim()
    this.assertRequestedCapabilityVersion(graphSnapshot, input)
    const requestedCapabilityVersion = input.intent.capability_version
    const requestedProvider = input.intent.provider?.trim()
    const requestedProviders = input.intent.providers?.map((provider) => provider.trim())
    const requestedConnectionId = input.intent.connection_id?.trim()
    const candidates = graphSnapshot.snapshot.capabilities.filter(
      (capability) =>
        capabilityId === capability.card.id &&
        (requestedCapabilityVersion === undefined ||
          capability.card.version === requestedCapabilityVersion) &&
        Boolean(capability.resource) &&
        (!requestedProvider || capability.card.provider === requestedProvider) &&
        (!requestedProviders?.length || requestedProviders.includes(capability.card.provider)) &&
        (!requestedConnectionId || capability.connection.id === requestedConnectionId) &&
        (capabilityId !== MCP_READ_CAPABILITY_ID || capability.resource?.resource_key === input.intent.resource_key)
    )

    if (candidates.length === 0) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'The pinned capability graph does not contain the selected reviewed capability binding.',
        retryable: true,
        provider: requestedProvider,
        entity: input.intent.entity,
        safe_details: {
          capability_id: capabilityId ?? null,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          requested_provider: requestedProvider ?? null,
          requested_connection_id: requestedConnectionId ?? null,
        },
      })
    }

    const bindings = new Map<string, (typeof candidates)[number]>()
    for (const capability of candidates) {
      const key = [
        capability.card.id,
        capability.card.version,
        capability.card.provider,
        capability.card.adapter.id,
        capability.card.adapter.version,
        capability.connection.id,
      ].join('\u0000')
      bindings.set(key, capability)
    }
    if (bindings.size > 1) {
      throw new ToolBrokerError({
        code: 'AMBIGUOUS_CONNECTOR',
        message:
          'The pinned capability graph contains multiple valid bindings for the selected capability; select a provider or connection explicitly.',
        provider: requestedProvider,
        entity: input.intent.entity,
        safe_details: {
          capability_id: capabilityId ?? null,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          candidates: [...bindings.values()].map((capability) => ({
            capability_version: capability.card.version,
            provider: capability.card.provider,
            adapter_id: capability.card.adapter.id,
            adapter_version: capability.card.adapter.version,
            connection_id: capability.connection.id,
          })),
        },
      })
    }

    const binding = [...bindings.values()][0]!
    if (!binding.available || binding.rollout.execution_allowed !== true) {
      throw new ToolBrokerError({
        code: 'TOOL_DISABLED',
        message:
          binding.unavailable_reason ??
          'The selected capability is unavailable in the capability graph pinned to this run.',
        retryable: false,
        provider: binding.card.provider,
        entity: input.intent.entity,
        safe_details: {
          capability_id: binding.card.id,
          capability_version: binding.card.version,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          graph_available: binding.available,
          rollout_execution_allowed: binding.rollout.execution_allowed,
        },
      })
    }
    const adapter = this.adapters.find(
      (candidate) =>
        candidate.capability_card.id === binding.card.id &&
        candidate.capability_card.version === binding.card.version &&
        candidate.provider === binding.card.provider &&
        candidate.adapter_id === binding.card.adapter.id &&
        candidate.adapter_version === binding.card.adapter.version
    )
    if (!adapter) {
      throw new ToolBrokerError({
        code: 'ADAPTER_VERSION_UNAVAILABLE',
        message:
          'The active Tool Broker runtime does not contain the adapter version pinned by the selected capability.',
        provider: binding.card.provider,
        entity: input.intent.entity,
        safe_details: {
          capability_id: binding.card.id,
          capability_version: binding.card.version,
          adapter_id: binding.card.adapter.id,
          adapter_version: binding.card.adapter.version,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
        },
      })
    }
    const requestedEntity = input.intent.entity
    if (!adapter.canHandle(input.intent)) {
      throw new ToolBrokerError({
        code: 'UNSUPPORTED_INTENT',
        message: 'The selected reviewed capability does not support this semantic read intent.',
        provider: binding.card.provider,
        entity: requestedEntity,
        safe_details: {
          capability_id: binding.card.id,
          capability_version: binding.card.version,
        },
      })
    }
    return adapter
  }

  /**
   * Everything one broker run needs from its `agent_session_run` row, in a single read.
   *
   * Two callers wanted two different column lists off the same row and each ran its own SELECT:
   * the execution snapshot's agent provenance here, and the run row's release provenance inside
   * `runs.create`. Same table, same id, two round trips. This reads the union once and both take
   * what they need from it.
   *
   * The tenant predicate comes from the stricter of the two original queries. `runs.create`
   * filtered on tenant and id; the snapshot query filtered on id alone. Keeping the tenant
   * predicate narrows what the snapshot half can see -- a run id belonging to another tenant now
   * reports `unavailable` provenance instead of pinning that tenant's row -- which is the correct
   * direction for a tenant-scoped service and is why the merge takes this predicate rather than
   * the looser one.
   */
  private async loadAgentSessionRunFacts(
    tenantId: string,
    agentSessionRunId: string | null,
    scope?: { toolBrokerRunConstants?: ToolBrokerRunConstants }
  ): Promise<{
    agent_runtime: ToolBrokerExecutionSnapshotV2['agent_runtime']
    run_provenance: ToolBrokerAgentRunProvenance | null
  }> {
    const notApplicable: ToolBrokerExecutionSnapshotV2['agent_runtime'] = {
      agent_session_run_id: null,
      agent_loop_version: null,
      execution_mode: null,
      model_id: null,
      policy_id: null,
      prompt_hash: null,
      tool_scope_hash: null,
      provenance_status: 'not_applicable',
    }
    const unavailable = (id: string): ToolBrokerExecutionSnapshotV2['agent_runtime'] => ({
      agent_session_run_id: id,
      agent_loop_version: null,
      execution_mode: null,
      model_id: null,
      policy_id: null,
      prompt_hash: null,
      tool_scope_hash: null,
      provenance_status: 'unavailable',
    })

    if (!agentSessionRunId) return { agent_runtime: notApplicable, run_provenance: null }
    if (!UUID_PATTERN.test(agentSessionRunId)) {
      return { agent_runtime: unavailable(agentSessionRunId), run_provenance: null }
    }

    try {
      // A chat turn owns its run row under a lease and hands over what it holds. Everybody else reads the row.
      const run = scope?.toolBrokerRunConstants?.factsOf(tenantId, agentSessionRunId) ??
        await agentSessionRepository.getBrokerRuntimeProvenance({ tenantId, ...(this.db.isTransaction ? { trx: this.db as never } : {}) }, agentSessionRunId)
      if (run) {
        return {
          agent_runtime: {
            agent_session_run_id: run.id,
            agent_loop_version: run.agent_loop_version ?? null,
            execution_mode: run.execution_mode ?? null,
            model_id: run.model_id ?? null,
            policy_id: run.policy_id ?? null,
            prompt_hash: run.prompt_hash ?? null,
            tool_scope_hash: run.tool_scope_hash ?? null,
            provenance_status: 'pinned',
          },
          run_provenance: {
            ingress_environment: run.ingress_environment ?? null,
            ingress_release_sha: run.ingress_release_sha ?? null,
            last_worker_environment: run.last_worker_environment ?? null,
            last_worker_release_sha: run.last_worker_release_sha ?? null,
          },
        }
      }
    } catch {
      // The read remains valid, but exact replay will expose missing agent provenance.
    }
    // No row, or the read failed: the snapshot says so, and the run row keeps the nulls it would
    // have written anyway. `null` here is "looked, found nothing" and stops `create` re-reading.
    return { agent_runtime: unavailable(agentSessionRunId), run_provenance: null }
  }

  private resolvePinnedTarget(
    graphSnapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>,
    input: ExecuteToolBrokerReadInput,
    adapter: AnyProviderAdapter
  ): PinnedCapabilityTarget {
    const matchingCapabilities = graphSnapshot.snapshot.capabilities.filter(
      (capability) =>
        capability.card.id === adapter.capability_card.id &&
        capability.card.version === adapter.capability_card.version &&
        capability.card.provider === adapter.provider &&
        Boolean(capability.resource) &&
        (adapter.capability_card.id !== MCP_READ_CAPABILITY_ID || capability.resource?.resource_key === input.intent.resource_key)
    )
    const requestedConnectionId = input.intent.connection_id?.trim()
    const candidates = requestedConnectionId
      ? matchingCapabilities.filter(
          (capability) => capability.connection.id === requestedConnectionId
        )
      : matchingCapabilities

    if (candidates.length === 0) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'The capability graph captured for this semantic read does not contain the requested provider connection and resource.',
        retryable: true,
        provider: adapter.provider,
        entity: input.intent.entity,
        safe_details: {
          capability_id: adapter.capability_card.id,
          capability_version: adapter.capability_card.version,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          requested_connection_id: requestedConnectionId ?? null,
        },
      })
    }
    if (candidates.length > 1) {
      throw new ToolBrokerError({
        code: 'AMBIGUOUS_CONNECTOR',
        message:
          'The captured capability graph contains multiple matching provider connections; select one connection explicitly.',
        provider: adapter.provider,
        entity: input.intent.entity,
        safe_details: {
          capability_id: adapter.capability_card.id,
          capability_version: adapter.capability_card.version,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          candidates: candidates.map((capability) => ({
            connection_id: capability.connection.id,
            display_name: capability.connection.display_name,
            resource_key: capability.resource?.resource_key ?? null,
          })),
        },
      })
    }

    const capability = candidates[0]!
    if (!capability.resource) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message:
          'The captured capability graph does not contain a provider resource for this semantic read.',
        provider: adapter.provider,
        entity: input.intent.entity,
        safe_details: {
          capability_id: adapter.capability_card.id,
          capability_version: adapter.capability_card.version,
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          connection_id: capability.connection.id,
        },
      })
    }

    return {
      capability,
      connectionId: capability.connection.id,
      resourceId: capability.resource.id,
      resourceKey: capability.resource.resource_key,
    }
  }

  private resolvePinnedResourceDescriptor(
    graphSnapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>,
    pinnedTarget: PinnedCapabilityTarget,
    adapter: AnyProviderAdapter
  ): ToolBrokerResourceDescriptor {
    const connection = graphSnapshot.snapshot.connector_catalog.find(
      (candidate) => candidate.id === pinnedTarget.connectionId
    )
    const resource = connection?.resources.find(
      (candidate) =>
        candidate.id === pinnedTarget.resourceId &&
        candidate.resource_key === pinnedTarget.resourceKey
    )
    if (!resource) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'The captured capability graph does not contain the immutable resource operation descriptor required by this semantic read.',
        retryable: true,
        provider: adapter.provider,
        safe_details: {
          capability_graph_snapshot_id: graphSnapshot.reference.id,
          connection_id: pinnedTarget.connectionId,
          resource_id: pinnedTarget.resourceId,
          resource_key: pinnedTarget.resourceKey,
        },
      })
    }
    return {
      id: resource.id,
      resource_key: resource.resource_key,
      display_name: resource.display_name,
      source_type: resource.source_type,
      operations: resource.operations,
    }
  }

  private buildConnectorSourceTarget(input: {
    adapter: AnyProviderAdapter
    entity: string
    connection: ConnectorConnection
    resource: ConnectorResource
  }): ToolBrokerConnectorSourceTarget | null {
    const mcp = input.adapter.capability_card.id === MCP_READ_CAPABILITY_ID
    const publicMcp = mcp && input.connection.auth_mode === 'none'
    const credentialApiKeyId = publicMcp ? null : input.connection.credential_api_key_id?.trim()
    const credentialRevision = publicMcp ? 0 : input.connection.credential_revision
    if (
      !publicMcp && (!credentialApiKeyId || !Number.isSafeInteger(credentialRevision) ||
        Number(credentialRevision) < 1)
    ) {
      return null
    }
    const mcpOperation = mcp ? approvedMcpResourceOperation(resourceDescriptor(input.resource)) : undefined
    const approval = mcpOperation?.effect_assessment
    if (mcp && (!approval || !input.connection.mcp_url || input.connection.read_access?.enabled !== true)) return null
    const mcpBinding = approval ? {
      mcp_binding_hash: hashCapabilityGraphValue({
        endpoint: input.connection.mcp_url,
        config_revision: input.connection.config_revision ?? null,
        connection_read_revision: input.connection.read_access?.revision,
        approval,
      }),
    } : {}
    return {
      connection_id: input.connection.id,
      resource_id: input.resource.id,
      resource_key: input.resource.resource_key,
      provider: input.adapter.provider,
      entity: input.entity,
      capability_id: input.adapter.capability_card.id,
      capability_version: input.adapter.capability_card.version,
      adapter_id: input.adapter.adapter_id,
      adapter_version: input.adapter.adapter_version,
      credential_api_key_id: credentialApiKeyId ?? null,
      credential_revision: Number(credentialRevision),
      ...mcpBinding,
    }
  }

  private storedConnectorSourceTarget(input: {
    run: any
    adapter: AnyProviderAdapter
    entity: string
    pinnedTarget: PinnedCapabilityTarget
  }): ToolBrokerConnectorSourceTarget | null {
    const parsed = parseToolBrokerSourceSetAuthorization(
      input.run.execution_snapshot_json?.source_authorization
    )
    if (!parsed || parsed.email_scopes.length !== 0 || parsed.connector_targets.length !== 1) {
      return null
    }
    const target = parsed.connector_targets[0]!
    if (
      target.connection_id !== input.pinnedTarget.connectionId ||
      target.resource_id !== input.pinnedTarget.resourceId ||
      target.resource_key !== input.pinnedTarget.resourceKey ||
      target.provider !== input.adapter.provider ||
      target.entity !== input.entity ||
      target.capability_id !== input.adapter.capability_card.id ||
      target.capability_version !== input.adapter.capability_card.version ||
      target.adapter_id !== input.adapter.adapter_id ||
      target.adapter_version !== input.adapter.adapter_version
    ) {
      return null
    }
    return target
  }

  private async authorizeConnectorSourceAuthorization(input: {
    tenantId: string
    sourceAuthorization: ToolBrokerConnectorSourceTarget
    executionRole: ToolBrokerRolloutExecutionRole
  }): Promise<boolean> {
    try {
      const target = buildToolBrokerSourceSetAuthorization({
        connectorTargets: [input.sourceAuthorization],
      }).connector_targets[0]!
      const adapter = this.adapters.find(
        (candidate) =>
          candidate.adapter_id === target.adapter_id &&
          candidate.adapter_version === target.adapter_version &&
          candidate.provider === target.provider &&
          candidate.capability_card.id === target.capability_id &&
          candidate.capability_card.version === target.capability_version &&
          candidate.capability_card.entities.includes(target.entity)
      )
      if (!adapter) return false

      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        target.capability_id,
        target.capability_version,
        { executionRole: input.executionRole }
      )
      const connections = (await this.connector.listConnections(input.tenantId)).filter(
        (connection) =>
          connection.id === target.connection_id &&
          isConnectorConnectionUsable(connection) &&
          adapter.matchesConnection(connectionDescriptor(connection))
      )
      if (connections.length !== 1) return false
      const resources = await this.connector.listResources(input.tenantId, target.connection_id)
      const matchingResources = resources.filter(
        (resource) =>
          resource.connection_id === target.connection_id &&
          resource.id === target.resource_id &&
          resource.resource_key === target.resource_key &&
          adapter.matchesResource(resourceDescriptor(resource))
      )
      if (matchingResources.length !== 1) return false
      const current = this.buildConnectorSourceTarget({ adapter, entity: target.entity,
        connection: connections[0]!, resource: matchingResources[0]! })
      return current !== null && sameConnectorSourceTarget(current, target)
    } catch {
      return false
    }
  }

  /**
   * Resolve a customer query to one Moco company through the connection's own discovered
   * `companies` resource (same connector, credential and egress path as the invoice read).
   * Read-only, bounded to one page, and never fatal: any failure falls back to `term` search.
   */
  private async resolveMocoInvoiceCustomer(input: {
    tenantId: string
    connectionId: string
    query: string
    signal: AbortSignal
  }): Promise<MocoInvoiceCustomerFilter> {
    const fallback = (status: 'not_matched' | 'lookup_unavailable'): MocoInvoiceCustomerFilter => ({
      query: input.query,
      status,
      applied_as: 'term',
      company_id: null,
      company_name: null,
      alternatives: [],
    })
    let companiesResource: ConnectorResource | undefined
    try {
      companiesResource = (
        await this.connector.listResources(input.tenantId, input.connectionId)
      ).find((resource) =>
        (resource.operations_json ?? []).some(
          (operation) =>
            operation.method.toUpperCase() === 'GET' &&
            operation.path.replace(/\/$/, '').toLowerCase() === '/companies'
        )
      )
    } catch {
      return fallback('lookup_unavailable')
    }
    if (!companiesResource) return fallback('lookup_unavailable')
    const operation = { method: 'GET', path: '/companies' }
    let query: Record<string, string | number | boolean> = {
      term: input.query,
      page: 1,
      per_page: MOCO_CUSTOMER_LOOKUP_PAGE_SIZE,
    }
    const audit = auditQuery(
      query,
      resolveDeclaredOperation(companiesResource.operations_json, operation)
    )
    if (audit.undeclared.includes('term')) return fallback('lookup_unavailable')
    query = Object.fromEntries(
      Object.entries(query).filter(([key]) => !audit.undeclared.includes(key))
    )
    try {
      const lookup = await this.connector.executeReadOperation(
        input.tenantId,
        input.connectionId,
        companiesResource.resource_key,
        {
          operation,
          query_params: query,
          response_root_path: null,
          limit: MOCO_CUSTOMER_LOOKUP_PAGE_SIZE,
          signal: input.signal,
        }
      )
      if (!lookup.response.ok) return fallback('lookup_unavailable')
      const selection = selectMocoCustomerCompany(lookup.records, input.query)
      if (!selection.matched) return fallback('not_matched')
      return {
        query: input.query,
        status: 'matched',
        applied_as: 'company_id',
        company_id: selection.matched.id,
        company_name: selection.matched.name,
        alternatives: selection.alternatives,
      }
    } catch {
      // A cancelled read stays cancelled; any other lookup failure only loses the exact filter.
      input.signal.throwIfAborted()
      return fallback('lookup_unavailable')
    }
  }

  /** Service-level statement about the customer filter, applied after the replay base is taken. */
  private reconcileMocoCustomerFilter(
    normalized: ToolBrokerReadResult<unknown>,
    filter: MocoInvoiceCustomerFilter,
    sentQuery: Record<string, string | number | boolean>,
    source: InvoiceCustomerFilterSource
  ): void {
    const applied =
      filter.applied_as === 'company_id' ? 'company_id' in sentQuery : 'term' in sentQuery
    const outcome: MocoInvoiceCustomerFilter = applied
      ? filter
      : { ...filter, applied_as: 'not_applied' }
    normalized.moco_customer_filter = outcome
    if (!applied) return
    normalized.warnings = normalized.warnings.filter(
      (warning) => !isInvoiceCustomerFilterNote(warning, source)
    )
    normalized.coverage.provider_query_applied = true
    if (outcome.status === 'matched') {
      const alternatives = outcome.alternatives.map((company) => company.name).join(', ')
      normalized.warnings.push({
        code: 'MOCO_CUSTOMER_MATCHED',
        field: source.field,
        message: `Filtered by Moco customer '${outcome.company_name}' (company_id ${outcome.company_id}) for '${outcome.query}'.${alternatives ? ` Other customers also matched: ${alternatives}; repeat with the exact name to read one of them.` : ''}`,
      })
      for (const record of normalized.records as Array<Record<string, unknown>>) {
        if (record && typeof record === 'object' && record.customer_id === outcome.company_id) {
          record.customer_name = outcome.company_name
        }
      }
    } else {
      normalized.warnings.push({
        code: 'MOCO_CUSTOMER_NOT_MATCHED',
        field: source.field,
        message:
          outcome.status === 'not_matched'
            ? `No Moco customer matched '${outcome.query}'. Used Moco full-text search (term) instead; these invoices match the text, not a confirmed customer. If '${outcome.query}' was not meant as a filter, repeat without query.`
            : `The Moco customer lookup was unavailable for '${outcome.query}'. Used Moco full-text search (term) instead; these invoices match the text, not a confirmed customer.`,
      })
    }
  }

  /**
   * Resolve a customer name to one Dolibarr thirdparty through the connection's own discovered
   * `GET /thirdparties` operation. Read-only, bounded to one page, and never fatal: any failure
   * leaves the invoice read as it was and the result says the customer filter was not applied.
   */
  private async resolveDolibarrInvoiceCustomer(input: {
    tenantId: string
    connectionId: string
    query: string
    signal: AbortSignal
  }): Promise<DolibarrInvoiceCustomerFilter> {
    const unresolved = (
      status: 'not_matched' | 'lookup_unavailable'
    ): DolibarrInvoiceCustomerFilter => ({
      query: input.query,
      status,
      applied_as: 'not_applied',
      thirdparty_id: null,
      thirdparty_name: null,
      alternatives: [],
    })
    const lookupQuery = dolibarrCustomerLookupQuery(input.query)
    if (!lookupQuery) return unresolved('not_matched')
    let thirdpartiesResource: ConnectorResource | undefined
    try {
      thirdpartiesResource = (
        await this.connector.listResources(input.tenantId, input.connectionId)
      ).find((resource) =>
        (resource.operations_json ?? []).some(
          (operation) =>
            operation.method.toUpperCase() === 'GET' &&
            operation.path.replace(/\/$/, '').toLowerCase() === '/thirdparties'
        )
      )
    } catch {
      return unresolved('lookup_unavailable')
    }
    if (!thirdpartiesResource) return unresolved('lookup_unavailable')
    const operation = { method: 'GET', path: '/thirdparties' }
    const audit = auditQuery(
      lookupQuery,
      resolveDeclaredOperation(thirdpartiesResource.operations_json, operation)
    )
    // Without the name predicate the lookup would return arbitrary thirdparties.
    if (audit.undeclared.includes('sqlfilters')) return unresolved('lookup_unavailable')
    const query = Object.fromEntries(
      Object.entries(lookupQuery).filter(([key]) => !audit.undeclared.includes(key))
    )
    try {
      const lookup = await this.connector.executeReadOperation(
        input.tenantId,
        input.connectionId,
        thirdpartiesResource.resource_key,
        {
          operation,
          query_params: query,
          response_root_path: null,
          limit: Number(lookupQuery.limit),
          signal: input.signal,
        }
      )
      if (!lookup.response.ok) return unresolved('lookup_unavailable')
      const selection = selectDolibarrCustomerThirdparty(lookup.records, input.query)
      if (!selection.matched) return unresolved('not_matched')
      return {
        query: input.query,
        status: 'matched',
        applied_as: 'thirdparty_ids',
        thirdparty_id: selection.matched.id,
        thirdparty_name: selection.matched.name,
        alternatives: selection.alternatives,
      }
    } catch {
      // A cancelled read stays cancelled; any other lookup failure only loses the customer filter.
      input.signal.throwIfAborted()
      return unresolved('lookup_unavailable')
    }
  }

  /**
   * Service-level statement about the Dolibarr customer filter, applied after the replay base is
   * taken. `sentQuery` is null when no provider request was sent (the synced copy answered).
   */
  private reconcileDolibarrCustomerFilter(
    normalized: ToolBrokerReadResult<unknown>,
    filter: DolibarrInvoiceCustomerFilter,
    source: InvoiceCustomerFilterSource,
    sentQuery: Record<string, string | number | boolean> | null
  ): void {
    const applied =
      filter.status === 'matched' && sentQuery !== null && 'thirdparty_ids' in sentQuery
    const outcome: DolibarrInvoiceCustomerFilter = applied
      ? filter
      : { ...filter, applied_as: 'not_applied' }
    normalized.dolibarr_customer_filter = outcome
    if (applied) {
      normalized.warnings = normalized.warnings.filter(
        (warning) => !isInvoiceCustomerFilterNote(warning, source)
      )
      normalized.coverage.provider_query_applied = true
      const alternatives = outcome.alternatives.map((company) => company.name).join(', ')
      normalized.warnings.push({
        code: 'DOLIBARR_CUSTOMER_MATCHED',
        field: source.field,
        message: `Filtered by Dolibarr customer '${outcome.thirdparty_name}' (thirdparty id ${outcome.thirdparty_id}) for '${outcome.query}'.${alternatives ? ` Other customers also matched: ${alternatives}; repeat with the exact name to read one of them.` : ''}`,
      })
      for (const record of normalized.records as Array<Record<string, unknown>>) {
        if (record && typeof record === 'object' && record.customer_id === outcome.thirdparty_id) {
          record.customer_name = outcome.thirdparty_name
        }
      }
      return
    }
    const searchedReferences = source.field === 'query' && normalized.intent.mode === 'search'
    normalized.warnings.push({
      code: 'DOLIBARR_CUSTOMER_NOT_MATCHED',
      field: source.field,
      message:
        outcome.status === 'matched'
          ? `Dolibarr customer '${outcome.thirdparty_name}' matched '${outcome.query}', but the thirdparty_ids filter could not be sent. These invoices are NOT filtered by customer.`
          : `${
              outcome.status === 'not_matched'
                ? `No Dolibarr customer matched '${outcome.query}'.`
                : `The Dolibarr customer lookup was unavailable for '${outcome.query}'.`
            } These invoices are NOT filtered by customer${
              searchedReferences
                ? `; '${outcome.query}' was searched in the invoice number (ref) only`
                : ''
            }.`,
    })
  }

  private async resolveTarget(
    input: ExecuteToolBrokerReadInput,
    adapter: AnyProviderAdapter,
    pinnedTarget: PinnedCapabilityTarget
  ) {
    const connections = (await this.connector.listConnections(input.tenantId)).filter(
      (connection) =>
        isConnectorConnectionUsable(connection) &&
        connection.id === pinnedTarget.connectionId &&
        adapter.matchesConnection(connectionDescriptor(connection))
    )
    const matchingConnections = connections

    if (matchingConnections.length === 0) {
      throw new ToolBrokerError({
        code: 'CONNECTOR_UNAVAILABLE',
        message: `No verified ${adapter.provider} connection is available for this tenant.`,
        provider: adapter.provider,
        entity: input.intent.entity,
      })
    }
    if (matchingConnections.length > 1) {
      throw new ToolBrokerError({
        code: 'AMBIGUOUS_CONNECTOR',
        message: `Multiple verified ${adapter.provider} connections are available; select one connection.`,
        provider: adapter.provider,
        entity: input.intent.entity,
        safe_details: {
          candidates: matchingConnections.map((connection) => ({
            id: connection.id,
            display_name: connection.display_name,
          })),
        },
      })
    }

    const connection = matchingConnections[0]!
    const resources = await this.connector.listResources(input.tenantId, connection.id)
    const resource = resources.find(
      (candidate) =>
        candidate.id === pinnedTarget.resourceId &&
        candidate.resource_key === pinnedTarget.resourceKey &&
        adapter.matchesResource(resourceDescriptor(candidate))
    )
    if (!resource) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: `The connected ${adapter.provider} API does not expose the required promoted read resource.`,
        provider: adapter.provider,
        entity: input.intent.entity,
      })
    }

    return { connection, resource }
  }

  private async shouldCancel(input: ExecuteToolBrokerReadInput, runId: string): Promise<boolean> {
    if (await timeStepAwait('broker.cancel.durable_ms', () => this.durableCancellationRequested(input.tenantId, runId))) return true
    const callerShouldCancel = input.shouldCancel
    return callerShouldCancel
      ? timeStepAwait('broker.cancel.caller_ms', () => callerShouldCancel.call(input))
      : false
  }

  /**
   * The durable half of `shouldCancel`: the answer of this run's monitor when it read at most one
   * poll interval ago (and covered this run), otherwise a read exactly as before.
   */
  private async durableCancellationRequested(tenantId: string, runId: string): Promise<boolean> {
    const state = this.cancellationMonitorByRun.get(runId)?.runs.get(runId)
    if (state?.cancelled) return true
    if (state?.checkedAt != null && Date.now() - state.checkedAt <= this.cancellationPollMs) return false
    return this.runs.isCancellationRequested(tenantId, runId)
  }

  /** Looked up on use: a service that is only constructed needs no database handle yet. */
  private get cancellationMonitors(): Map<string, DurableCancellationMonitor> {
    return cancellationMonitorsOf(this.db, this.aborts)
  }

  /**
   * One monitor per agent run (and tenant) and process, shared by every concurrent Broker run of
   * that agent run; it asks once per tick for all of them. A run without an `agentSessionRunId`
   * keeps a monitor of its own. The last run to stop ends the monitor.
   */
  private startDurableCancellationMonitor(input: {
    tenantId: string
    runId: string
    agentSessionRunId?: string | null
  }): () => void {
    if (typeof (this.runs as any).isCancellationRequested !== 'function') return () => undefined
    const key = input.agentSessionRunId
      ? `${input.tenantId}:session:${input.agentSessionRunId}`
      : `${input.tenantId}:run:${input.runId}`
    let monitor = this.cancellationMonitors.get(key)
    if (!monitor) {
      const created: DurableCancellationMonitor = {
        tenantId: input.tenantId,
        runs: new Map(),
        checking: false,
        timer: undefined as unknown as ReturnType<typeof setInterval>,
      }
      const check = async () => {
        if (created.checking || created.runs.size === 0) return
        created.checking = true
        const startedAt = Date.now()
        const ids = [...created.runs.keys()]
        try {
          const requested = typeof (this.runs as any).cancellationRequestedRunIds === 'function'
            ? await this.runs.cancellationRequestedRunIds(created.tenantId, ids)
            : new Set(
                (await Promise.all(ids.map(async (id) => (await this.runs.isCancellationRequested(created.tenantId, id)) ? id : null)))
                  .filter((id): id is string => id !== null)
              )
          for (const id of ids) {
            const state = created.runs.get(id)
            if (!state) continue
            state.checkedAt = startedAt
            if (requested.has(id)) {
              state.cancelled = true
              this.aborts.abort(id, 'Durable Tool Broker cancellation was requested.')
            }
          }
        } catch {
          // The normal lifecycle checks remain authoritative when a poll fails transiently.
        } finally {
          created.checking = false
        }
      }
      created.timer = setInterval(() => void check(), Math.max(25, this.cancellationPollMs))
      created.timer.unref?.()
      this.cancellationMonitors.set(key, created)
      monitor = created
    }
    monitor.runs.set(input.runId, { checkedAt: null, cancelled: false })
    this.cancellationMonitorByRun.set(input.runId, monitor)
    const owner = monitor
    return () => {
      if (this.cancellationMonitorByRun.get(input.runId) === owner) this.cancellationMonitorByRun.delete(input.runId)
      owner.runs.delete(input.runId)
      if (owner.runs.size === 0) {
        clearInterval(owner.timer)
        if (this.cancellationMonitors.get(key) === owner) this.cancellationMonitors.delete(key)
      }
    }
  }

  /**
   * Publish an event after its run state has been committed.
   *
   * Best effort, after the frames of the same run. Terminal run state is already durable before
   * this method is called.
   */
  private async appendEventBestEffort(input: AppendToolBrokerEventInput): Promise<void> {
    await timeStepAwait('broker.event.progress_drain_ms', () => this.progressEvents.flush(input.runId))
    try {
      await timeStepAwait('broker.event.append_ms', () => this.runs.appendEvent(input))
    } catch {
      // Progress telemetry must never turn a completed or recoverable read into a failed reply.
    }
  }

  /**
   * Report a phase: bookkeeping goes behind the call, the UI callback stays on it.
   *
   * The two halves have opposite requirements. Bookkeeping is read back after the run, so making
   * the caller wait for an INSERT and an UPDATE bought nothing. The `onProgress` callback is
   * how the phase reaches the user's screen while they wait, it performs no round trip, and it is
   * still awaited exactly as before -- moving it would delay the frame it exists to deliver.
   */
  private async reportProgress(
    input: ExecuteToolBrokerReadInput,
    event: AppendToolBrokerEventInput,
    label: string
  ): Promise<void> {
    this.progressEvents.enqueue(event as never)
    await this.showPhase(input, event.runId, event.eventType, label)
  }

  /** Tell a caller that watches which phase the read has reached. Nothing is stored. */
  private async showPhase(input: ExecuteToolBrokerReadInput, runId: string, eventType: string, label: string): Promise<void> {
    try {
      await timeStepAwait('broker.progress.callback_ms', async () => input.onProgress?.({
        progressKey: `tool_broker:${runId}:${eventType}`,
        label,
      }))
    } catch {
      // UI progress delivery must not affect a successful or recoverable provider read.
    }
  }

  /**
   * One connector read, plus at most one automatic retry when the first attempt produced no answer.
   *
   * The retry lives here rather than inside `UniversalConnectorService` because this is the layer
   * that owns the run: only the Broker can write `retries_json`, emit a progress event so the stall
   * is visible instead of silent, and honour the run's cancellation before it decides to wait.
   *
   * Cancellation is checked BOTH ways before any sleep — the process-local abort signal and the
   * durable `shouldCancel` — because a run the human already stopped must never spend its wall clock
   * on a retry, and must never issue the second provider call at all.
   */
  private async executeConnectorReadWithRetry<T>(
    context: {
      input: ExecuteToolBrokerReadInput
      runId: string
      provider: string
      abortSignal: AbortSignal
      retries: BrokerRetryAttempt[]
      rateLimitOnly?: boolean
    },
    invoke: () => Promise<T>
  ): Promise<T> {
    /*
     * The bookkeeping for a retry that has been decided and slept for but has not yet resolved.
     * It is written into `retries` only once its own attempt has an outcome, which is what keeps
     * `retries_json` a record of provider calls that actually happened: a run cancelled during the
     * backoff issued one provider call and reports one, not two.
     */
    let pending: BrokerRetryAttempt | null = null

    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0 && (context.abortSignal.aborted ||
        await this.shouldCancel(context.input, context.runId))) {
        throw new ToolBrokerError({ code: 'CANCELLED',
          message: 'Tool Broker read was cancelled during provider backoff.', provider: context.provider })
      }
      try {
        const identity = attempt && currentChatRead()
        const result = await (identity
          ? withChatRead({ ...identity, attempt: (identity.attempt ?? 1) + attempt }, invoke)
          : invoke())
        if (pending) context.retries.push({ ...pending, outcome: 'succeeded' })
        return result
      } catch (error) {
        if (pending) {
          context.retries.push(pending)
          pending = null
        }
        // A local request-building defect cannot improve on another provider attempt.
        const normalized = normalizeToolBrokerError(error, {
          aborted: context.abortSignal.aborted,
          provider: context.provider,
        })
        if (normalized.code === 'INTERNAL_REQUEST_BUILD_FAILED') throw normalized
        const reason = brokerRetryReason(error)
        if (attempt >= BROKER_MAX_AUTOMATIC_RETRIES ||
          context.retries.length >= BROKER_MAX_AUTOMATIC_RETRIES || reason === null ||
          (context.rateLimitOnly && reason !== 'provider_rate_limited')) throw error

        // A cancelled run neither sleeps nor retries. Both checks precede the backoff so the
        // decision is taken on the freshest cancellation state available.
        if (
          context.abortSignal.aborted ||
          (await this.shouldCancel(context.input, context.runId))
        ) {
          throw new ToolBrokerError({
            code: 'CANCELLED',
            message: 'Tool Broker read was cancelled before an automatic provider retry.',
            provider: context.provider,
          })
        }

        const retryNumber = attempt + 1
        const httpStatus = connectorErrorStatus(error)
        const delayMs = brokerRetryDelayMs(retryNumber, error, Math.random, context.provider)
        if (delayMs > BROKER_RETRY_MAX_DELAY_MS) {
          await this.reportProgress(context.input, {
            tenantId: context.input.tenantId, runId: context.runId,
            category: 'semantic_progress', eventType: 'provider.request.retry_deferred',
            phase: 'waiting_for_provider', status: 'running',
            safeDetail: { http_status: httpStatus, retry_after_ms: delayMs,
              automatic_backoff_budget_ms: BROKER_RETRY_MAX_DELAY_MS, reason },
          }, 'provider.request.retry_deferred')
          throw new ToolBrokerError({ code: 'PROVIDER_REQUEST_FAILED',
            message: 'Provider backoff exceeds the automatic read retry budget.',
            error_class: connectorErrorCode(error) || 'PROVIDER_RATE_LIMITED',
            retryable: false, provider: context.provider,
            safe_details: { status: httpStatus, retry_after_ms: delayMs,
              recovery: { strategy: 'wait_for_provider_backoff_before_new_read', automatic: false,
                retry_not_before: Number.isFinite(delayMs) && Date.now() + delayMs <= 8.64e15
                  ? new Date(Date.now() + delayMs).toISOString() : null } },
          })
        }
        pending = {
          attempt: retryNumber,
          at: new Date().toISOString(),
          reason,
          http_status: httpStatus,
          error_class: connectorErrorCode(error) || (error instanceof Error ? error.name : 'Error'),
          delay_ms: delayMs,
          outcome: 'failed',
        }
        await this.reportProgress(
          context.input,
          {
            tenantId: context.input.tenantId,
            runId: context.runId,
            category: 'semantic_progress',
            eventType: 'provider.request.retrying',
            phase: 'waiting_for_provider',
            status: 'running',
            safeDetail: {
              attempt: retryNumber,
              delay_ms: delayMs,
              http_status: httpStatus,
              provider: context.provider,
              reason,
            },
          },
          `The ${context.provider} provider did not answer; trying once more.`
        )
        // Abort-aware: a stop request during the backoff rejects here rather than being noticed a
        // full delay later, and the rejection is normalized to CANCELLED by the caller's catch.
        await abortAwareDelay(delayMs, context.abortSignal)
      }
    }
  }

  private async finalizeFailure(input: {
    tenantId: string
    runId: string
    cancelled: boolean
    payload: Record<string, unknown>
    /** Automatic retries already spent on this failure; omitted by callers that never retry. */
    retries?: Array<Record<string, unknown>>
  }): Promise<void> {
    const status = input.cancelled ? 'cancelled' : 'failed'
    const failedAt = new Date()

    try {
      await this.runs.transition({
        tenantId: input.tenantId,
        runId: input.runId,
        from: [
          'created',
          'planning',
          'executing',
          'waiting_for_provider',
          'paginating',
          'cancel_requested',
        ],
        to: status,
        statusMessage: input.cancelled
          ? 'Tool Broker read was cancelled.'
          : 'Tool Broker read failed.',
        error: input.payload,
        ...(input.retries ? { retries: input.retries } : {}),
      })
    } catch {
      // Preserve the original provider or runtime error when telemetry persistence is unavailable.
    }

    const run = await (this.db as any)
      .selectFrom('tool_broker_run')
      .select(['capability_id', 'created_at'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
      .catch(() => null)
    const durationMs = run?.created_at
      ? Math.max(0, failedAt.getTime() - new Date(run.created_at).getTime())
      : null
    const errorClass =
      typeof input.payload.error_class === 'string' && input.payload.error_class.trim()
        ? input.payload.error_class.trim()
        : typeof input.payload.code === 'string' && input.payload.code.trim()
          ? input.payload.code.trim()
          : 'PROVIDER_REQUEST_FAILED'
    await this.appendEventBestEffort({
      tenantId: input.tenantId,
      runId: input.runId,
      category: 'terminal',
      eventType: input.cancelled ? 'broker.read.cancelled' : 'broker.read.failed',
      phase: status,
      status,
      safeDetail: {
        importance: 'material',
        semantic_type: 'tool_failure',
        capability_id: run?.capability_id ?? null,
        duration_ms: durationMs,
        // ChatService still reads these compatibility aliases. Both values are direct projections
        // from the canonical nested envelope, not a second error classification.
        error_class: errorClass,
        retryable: input.payload.runtime_retryable === true,
        error: input.payload,
      },
    })
  }
}
