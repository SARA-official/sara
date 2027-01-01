import { transcriptPosition } from '../../sdk/transcriptCursor'
import { agentSessionScope, getBrokerChatSourceRun, listTerminalBrokerSourceFailuresPage } from '../../../../db/repositories/agentSession'
import { readTaskSurfaceSource } from '../../../../services/read-adapters/CanonicalTaskReadGateway'
import { exhaustedCanonicalToolPage, restoreCanonicalToolPage } from './capabilityTools'
import { proactiveOperationRefusal } from '../../../../services/ProactivePolicy'
import { parseChatResultReference } from '../../runtime/chatToolModelView'
import { withMailAttachmentTextStatus } from '../../sources/mail-compose/chatContext'
import { loadChatMailWritingContext, normalizeMailComposeRecipient } from '../../sources/mail-compose/settings'
import { CALENDAR_READ_EVENT_CEILING } from '../../../../services/read-adapters/CalendarReadAdapter'
import { agendaMarkdown } from '../../runtime/agendaMarkdown'
import { CANONICAL_AGENT_STEP_RESULT_MAX_BYTES } from '../../runtime/toolResultBudget'
import { prepareDocumentDataQuery, documentDataQueryResult, prepareWorkspaceDataQuery, workspaceDataQueryResult } from './dataQueryTools'
import { currentMailAccessRefusal, recordForeignContentTaint } from './principalMailExposure'
import { readsOtherDomains } from '../../../../services/read-adapters/workspaceReadRequest'
import { ReadAdapterRequestError } from '../../../../services/read-adapters/ReadAdapter'
import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { dayStartInstant, localDate } from '../../../../services/contacts/attention/rules/workingDays'
import { brokerSearchProviderFailure, persistSearchProviderFailureNotice } from '../../../../services/SearchProviderFailure'
import { isChatPath, rememberChatPaths, resolveChatPath, UNKNOWN_CHAT_PATH } from './chatPaths'
import { workspaceReadRecordSources } from './workspaceReadSources'
import { markStepTiming, timeStepAwait } from '../../runtime/stepTimings'
import { resolveVariantBContextArm, variantBArmCapabilities } from '../../runtime/variantB/flag'
import { getDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { variantBPrewarmKey } from '../../runtime/variantB/prewarm'
import { readVariantBOnDemandForTool, variantBOnDemandGateApplies } from '../../runtime/variantB/wiring'
import { ToolBrokerService } from '../../../../toolbroker/ToolBrokerService'
import { MCP_READ_CAPABILITY_ID } from '../../../../toolbroker/adapters/McpReadAdapter'
import { stripToolBrokerPagingForModel } from '../../../../toolbroker/ToolBrokerPageView'
import { projectEmailPagingForByteFit } from '../../../../toolbroker/ToolBrokerPaging'
import { TOOL_BROKER_RUN_RESULT_MAX_BYTES } from '../../../../toolbroker/ToolBrokerPersistenceBudget'
import { ToolBrokerRolloutService } from '../../../../toolbroker/rollout/ToolBrokerRolloutService'
import { getToolBrokerCapabilityOwner } from '../../../../toolbroker/governance/CapabilityOwnershipRegistry'
import { withEmailMailboxFactsScope } from '../../../../services/retrieval/EmailReferenceReadBatch'
import {
  REUSABLE_SESSION_STATUSES,
  ToolBrokerSessionService,
  toolBrokerSessionCandidateMatches,
} from '../../../../toolbroker/ToolBrokerSessionService'
import { CapabilityGraphSnapshotService } from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { UniversalConnectorService } from '../../../../services/uconnector/UniversalConnectorService'
import { exploreCurrentCapabilitySnapshot, type CapabilityExplorationRequest } from '../../../../toolbroker/capabilities/CapabilityExploration'
import {
  ToolBrokerError,
  replayStoredToolBrokerError,
  toolBrokerErrorInterpretation,
} from '../../../../toolbroker/errors/ToolBrokerError'
import {
  SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
  SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
  SARA_ASSET_TEXT_READ_CAPABILITY_ID,
  SARA_NOTE_RETRIEVAL_CAPABILITY_ID,
  SARA_PUBLIC_WEB_CAPABILITY_ID,
  SARA_TASK_RETRIEVAL_CAPABILITY_ID,
  WORKSPACE_READ_CAPABILITY_ID,
} from '../../../../toolbroker/internal/InternalCapabilityExecutors'
import type { WorkspaceReadRequest } from '../../../../toolbroker/types'
import { DOCUMENT_INVENTORY_PAGE_SIZE } from '../../../../services/read-adapters/workspaceReadRequest'
import {
  EVIDENCE_RESEARCH_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CAPABILITY_VERSION,
  resolveEvidenceResearchCoverageGoal,
  type EvidenceResearchCompatibilityMode,
  type EvidenceResearchCoverageGoal,
  type EvidenceResearchNormalizedRequest,
} from '../../../../workplanner/EvidenceResearchPlanBuilder'
import {
  getToolBrokerConnectorReadiness,
  getToolBrokerHarnessReadiness,
} from '../../../../toolbroker/runtime'
import { metadataMap } from '../metadata'
import { JavaScriptReadLimitError } from '../../../../playground/javascriptContract'
import { resolveToolResultTimeZone, withLocalTimeFields } from './localTimeFields'
import {
  rememberWebSource,
  getReferenceStore,
  rememberKnowledgePageCursor,
  resolveKnowledgePageCursor,
  rememberDocumentReadReferences,
  resolveDocumentReadReference,
  resolveDocumentPageCursor,
  rememberWorkspaceSource,
  type CanonicalAgentWorkspaceSourceReference,
} from './references'
import {
  formatStructuredError,
  formatStructuredErrorWithDerivedRecovery,
  notFoundError,
  validationError,
  policyDeniedError,
  upstreamUnavailableError,
  resultPayloadString,
  type StructuredToolErrorCode,
} from './errors'
import {
  isChatThreadTenantVisible,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE,
  sourceLabelFromUrl,
  type CanonicalAgentExecutorContext,
} from './shared'
import type { EvidenceResearchChildBinding } from '../../subprocess/contracts'

function dataQuerySummary(output: Awaited<ReturnType<ToolBrokerService['read']>>, result: Record<string, any>, countOnly: boolean, sourcePartial = false, exactTaskCount = false, exactDocumentWalk = false, sdkCollection?: { resumed: boolean }): Record<string, unknown> {
  const paging = output.paging
  const meta = output.result.read_adapter_meta
  const taskCountProvesScope = exactTaskCount && typeof paging?.count === 'number' &&
    typeof meta?.coverage.total_count === 'number' && paging.count === meta.coverage.total_count
  const canonicalPartial = sourcePartial || !paging || paging.has_more || paging.reason === 'source_incomplete' ||
    (!taskCountProvesScope && !(exactDocumentWalk && meta?.coverage.predicate_exhausted) && (!meta?.coverage.predicate_exhausted || !meta.coverage.negative_claims_allowed)) ||
    (Array.isArray(result.gaps) && result.gaps.length > 0) || result.coverage?.has_more === true
  const fragmentEnds = new Map<string, boolean>()
  if (sdkCollection) {
    for (const row of [...(result.records ?? []), ...(result.fragments ?? [])]) {
      if (!row?.content_fragment) continue
      const { offset, end, total } = row.content_fragment
      const ref = typeof row.ref === 'string' ? row.ref : String(fragmentEnds.size)
      fragmentEnds.set(ref, !countOnly && typeof total === 'number' && end === total &&
        (offset === 0 || sdkCollection.resumed || (paging?.read_pages ?? 0) > 1))
    }
  }
  // A resumed source page cannot prove the population on its own. The SDK's opaque
  // Broker cursor binds that page to the already admitted traversal of the same query.
  const sdkComplete = sdkCollection && !sourcePartial && paging?.has_more === false && paging.read_pages > 0 &&
    !paging.next_cursor && !paging.reason && meta?.coverage.has_more === false && meta.continuation.token === null &&
    !meta.read_outcome && meta.answerability.reason_code !== 'derived_view_stale' &&
    meta.predicate_facts?.executed !== null && !meta.predicate_facts?.unserved_fields.length &&
    meta.email_query_dimension_comparison?.classification !== 'different_question' &&
    (meta.coverage.predicate_exhausted || sdkCollection.resumed || paging.read_pages > 1) &&
    (!meta.answerability.resolution || meta.answerability.resolution.outcome === 'unambiguous') &&
    Array.isArray(result.records) && [...fragmentEnds.values()].every(Boolean) &&
    !output.result.warnings.some(warning => warning.message.startsWith('The email source changed.')) &&
    !(Array.isArray(result.gaps) && result.gaps.length > 0)
  const partial = sdkCollection ? !sdkComplete : canonicalPartial
  return {
    ...(sdkCollection ? { complete: !partial, nextCursor: paging?.next_cursor ?? null } : {}),
    status: partial ? 'partial' : 'complete',
    completeness: partial ? 'partial' : 'complete',
    coverage: { ...(result.coverage ?? {}), coverage: partial ? 'partial' : 'complete',
      has_more: paging?.has_more ?? result.coverage?.has_more ?? false,
      absence_proven: !partial && paging?.count === 0 },
    ...(partial ? { reason: paging?.reason ?? 'source_incomplete' } : {}),
    ...(paging?.next_cursor ? { nextCursor: paging.next_cursor } : {}),
    ...(countOnly ? { records: [], gaps: [], fragments: undefined, fragment_notice: undefined, total: partial ? null : paging?.count ?? null } : {}),
  }
}

/** Server-owned publication view; full broker results remain available to citation registration. */
function brokerModelView<T extends Awaited<ReturnType<ToolBrokerService['read']>>>(output: T): T {
  const projected = (output as T & { model_view?: unknown }).model_view ?? output
  const { model_view: _privateView, ...visible } = projected as T & { model_view?: unknown }
  return stripToolBrokerPagingForModel(visible) as T
}

function sdkNativeReadPage(output: Awaited<ReturnType<ToolBrokerService['read']>>, visible: ReturnType<typeof brokerModelView>, resumed: boolean) {
  const { result, ...receipt } = visible
  const summary = result.read_adapter_meta
    ? dataQuerySummary(output, result, false, false, false, false, { resumed })
    : {
        complete: output.paging?.has_more === false && output.paging.read_pages > 0 &&
          !output.paging.reason && result.coverage.status === 'complete_for_request' && !result.coverage.has_more,
        nextCursor: output.paging?.next_cursor ?? null,
        ...(output.paging?.reason ? { reason: output.paging.reason } : {}),
      }
  return {
    ...result,
    ...summary,
    limitations: result.read_adapter_meta?.limitations ?? result.warnings.map(warning => warning.message),
    receipt: { id: receipt.broker_run_id, capability: receipt.capability.id },
    ...('delivery_scope' in receipt ? { delivery_scope: receipt.delivery_scope } : {}),
    ...('paging_facts' in receipt ? { paging_facts: receipt.paging_facts } : {}),
    ...('paging_notice' in receipt ? { paging_notice: receipt.paging_notice } : {}),
  }
}

function formatLagebildQuerySources(
  result: Awaited<ReturnType<ToolBrokerService['read']>>['result'],
  exhaustedPage: boolean
) {
  const meta = result.read_adapter_meta
  const provenance = result.provenance
  if (meta?.query_shape !== 'lagebild.overview' || meta.authority?.tenant_scoped !== true ||
      meta.authority.source_of_truth !== 'stored-lagebild-section' || !provenance) return result

  if (exhaustedPage) {
    // The Broker reauthorized the previous read. Its references belong to the previous page.
    return { ...result, read_adapter_meta: { ...meta, source_refs: [] },
      provenance: { ...provenance, source_refs: [] } }
  }

  const snapshot = result.records[0] as Record<string, unknown> | undefined
  const existingIndex = snapshot?.source_ref_index
  if (result.records.length !== 1 || snapshot?.format !== 'sara.lagebild.model-view.v1' ||
      !Array.isArray(existingIndex) || !existingIndex.every(ref => typeof ref === 'string')) return result

  // Keep the existing slots so references inside the snapshot still resolve to the same sources.
  const sourceRefIndex = [...existingIndex]
  const positions = new Map(sourceRefIndex.map((ref, index) => [ref, index] as const))
  const encode = (refs: string[]) => refs.map(ref => {
    const position = positions.get(ref)
    if (position !== undefined) return position
    const next = sourceRefIndex.length
    sourceRefIndex.push(ref)
    positions.set(ref, next)
    return next
  })
  const readerRefs = encode(meta.source_refs)
  const provenanceRefs = encode(provenance.source_refs)

  return {
    ...result,
    records: [{ ...snapshot, source_ref_index: sourceRefIndex }],
    read_adapter_meta: { ...meta, source_refs: readerRefs },
    provenance: { ...provenance, source_refs: provenanceRefs },
    source_ref_index_note: 'Resolve read_adapter_meta.source_refs and provenance.source_refs as zero-based positions in records[0].source_ref_index.',
  }
}

/**
 * Maps the Tool Broker's own error taxonomy (`ToolBrokerError.code`, `retryable`,
 * `safe_details`) onto the canonical-agent tool executor's `StructuredToolErrorCode`
 * shape. Every Tool Broker call site in this executor -- and, since AU4.context-read
 * C5, the `item_open_questions_read` rollout gate in `atomicContextTools.ts` -- reuses this single
 * mapping so a denial or failure never has to choose between two different error
 * vocabularies for the same class of outcome.
 */
export function executorErrorCode(error: ToolBrokerError): StructuredToolErrorCode {
  return error.model_error_code
}

/**
 * Keys that earn their place on `tool_broker_run.error_json` for an operator and have no business
 * in a prompt. `sqlstate` is the driver's own code: it is the reason the translated sentence exists,
 * and handing it to the model re-creates the "SARA explains Postgres to the owner" failure through
 * a second door. The upload quota's limit_key likewise belongs to the stored diagnosis, while
 * its German message explains the failed read without exposing an internal policy key.
 */
const OPERATOR_ONLY_SAFE_DETAIL_KEYS: readonly string[] = ['sqlstate', 'limit_key']

function modelVisibleSafeDetails(
  details: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!details) return details
  const projected = Object.fromEntries(
    Object.entries(details).filter(([key]) => !OPERATOR_ONLY_SAFE_DETAIL_KEYS.includes(key))
  )
  return Object.keys(projected).length > 0 ? projected : null
}

function hasDifferentQuestionEmailComparison(details: Record<string, unknown> | null): boolean {
  const rawComparison = details?.email_query_dimension_comparison
  if (!rawComparison || typeof rawComparison !== 'object' || Array.isArray(rawComparison)) {
    return false
  }
  const comparison = rawComparison as Record<string, unknown>
  const requested = comparison.requested
  const candidate = comparison.candidate
  return (
    comparison.classification === 'different_question' &&
    Array.isArray(comparison.substitutions) &&
    comparison.substitutions.length > 0 &&
    Array.isArray(comparison.changed_dimensions) &&
    comparison.changed_dimensions.length > 0 &&
    Boolean(
      requested &&
      typeof requested === 'object' &&
      !Array.isArray(requested) &&
      (requested as Record<string, unknown>).version === 'EmailQueryDimensionsV1'
    ) &&
    Boolean(
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      (candidate as Record<string, unknown>).version === 'EmailQueryDimensionsV1'
    )
  )
}

/**
 * Projects the normalized Broker envelope into the model-facing error contract.
 *
 * The projection is explicit rather than `error.toJSON()` on purpose, and this is the load-bearing
 * half of the driver-error fix. `raw_message` carries the redacted driver or transport text for the
 * operator reading `tool_broker_run.error_json`; serializing the whole envelope here would put that
 * text straight back in front of the model inside `detected`, which is exactly how
 * `canceling statement due to statement timeout` reached a tool result in the first place. The
 * duplicated `message` goes with it — it is already the top-level field one line above.
 */
export function formatToolBrokerError(error: ToolBrokerError): string {
  const safeDetails = modelVisibleSafeDetails(error.safe_details)
  const interpretation = toolBrokerErrorInterpretation(error.code)
  /*
   * `correct_the_named_field_and_retry` is true for an ordinary INVALID_ARGUMENT and false for a
   * classified semantic substitution: changing that field would execute the candidate that the
   * comparison says answers another question. Use the existing semantic-restart vocabulary in the
   * model projection only. This neither retries nor changes the Broker's persisted error policy.
   */
  const recoveryStrategy = hasDifferentQuestionEmailComparison(safeDetails)
    ? 'start_a_new_semantic_read'
    : error.recovery?.strategy
  return formatStructuredError({
    error_code: executorErrorCode(error),
    message: interpretation ? `[${error.code}] ${interpretation} ${error.message}` : error.message,
    detected: {
      broker_error_code: error.code,
      provider: error.provider,
      entity: error.entity,
      field: error.field,
      safe_details: safeDetails,
      tool_broker_error: {
        code: error.code,
        error_class: error.error_class,
        model_error_code: error.model_error_code,
        runtime_retryable: error.runtime_retryable,
        planner_retryable: error.planner_retryable,
        provider: error.provider,
        entity: error.entity,
        field: error.field,
        // "I already tried again for you." Kept out of the `recovery` object below, whose closed
        // canonical shape rejects an unexpected `automatic` key and would drop the hint entirely.
        automatic_recovery_attempted: error.recovery?.automatic ?? false,
      },
    },
    ...(recoveryStrategy ? { recovery: { strategy: recoveryStrategy } } : {}),
    runtime_retryable: error.runtime_retryable,
    planner_retryable: error.planner_retryable,
  })
}

/**
 * Every chat-originated Broker operation must observe the Capability Graph
 * snapshot captured when the chat run started. Falling back to the current
 * graph would let a mid-run connection, policy, or manifest change alter the
 * meaning of a durable tool session.
 */
async function loadExecutionCapabilitySnapshot(ctx: Pick<CanonicalAgentExecutorContext, 'db' | 'input'>) {
  const service = new CapabilityGraphSnapshotService(ctx.db as any)
  const snapshotId = ctx.input.runtime?.capabilityGraphSnapshotId ?? null
  if (!snapshotId) return service.getCurrentSnapshot(ctx.input.tenantId)

  const constants = ctx.input.runtime?.toolBrokerRunConstants
  const load = () => service.getSnapshotById(ctx.input.tenantId, snapshotId)
  const snapshot = constants
    ? await constants.pinnedGraph({ tenantId: ctx.input.tenantId,
        agentSessionRunId: ctx.input.runtime?.runId, capabilityGraphSnapshotId: snapshotId }, load)
    : await load()
  if (snapshot) return snapshot

  throw new ToolBrokerError({
    code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE',
    message:
      'The capability graph captured for this chat run is no longer available, so the semantic connector operation was not started.',
    retryable: true,
  })
}

// A connection can expose several readers. Only the exact pinned, available read tuple can name one.
export async function pinnedConnectionReads(ctx: Pick<CanonicalAgentExecutorContext, 'db' | 'input'>) {
  const { payload, runtime, toolName } = ctx.input
  if (toolName !== 'connected_system_read' || !runtime?.capabilityGraphSnapshotId ||
      !payload || typeof payload !== 'object' || !('capability_id' in payload) ||
      typeof payload.capability_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(payload.capability_id)) return
  const graph = await loadExecutionCapabilitySnapshot(ctx)
  return graph.snapshot.capabilities.filter(entry => entry.available && entry.resource &&
    (entry.supported_operations ?? entry.card.operations).includes('read'))
    .map(({ card, connection }) => ({ id: card.id, version: card.version, provider: card.provider,
      connection: connection.id, entities: card.entities, modes: card.modes }))
}

/** Reuse a terminal source failure for this turn rather than repeat a failed provider read. */
async function currentTurnTerminalSourceFailure(
  ctx: CanonicalAgentExecutorContext,
  intent: Record<string, unknown>
): Promise<string | null> {
  const turnId = ctx.input.runtime?.chatTurnId
  if (!turnId || typeof intent.capability_id !== 'string' ||
      (Array.isArray(intent.providers) && intent.providers.length > 1)) return null
  const failed = await (async () => {
    const rows: Awaited<ReturnType<typeof listTerminalBrokerSourceFailuresPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listTerminalBrokerSourceFailuresPage(agentSessionScope(ctx.input.tenantId, ctx.db), { turnId: turnId, capabilityId: intent.capability_id }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
  if (!failed.length) return null
  const version = typeof intent.capability_version === 'string'
    ? intent.capability_version
    : (await loadExecutionCapabilitySnapshot(ctx)).snapshot.capabilities
        .find((entry) => entry.card.id === intent.capability_id)?.card.version
  if (!version) return null
  for (const row of failed) {
    const previous = row.intent_json as Record<string, unknown> | null
    if (row.capability_version !== version || !previous ||
        previous.entity !== intent.entity || previous.mode !== intent.mode ||
        row.capability_graph_snapshot_id !== (ctx.input.runtime?.capabilityGraphSnapshotId ?? null)) continue
    if (Array.isArray(previous.providers) && previous.providers.length > 1) continue
    const error = replayStoredToolBrokerError(row.error_json)
    const explicitProvider = typeof intent.provider === 'string' ? intent.provider
      : Array.isArray(intent.providers) ? intent.providers[0] : undefined
    const storedProvider = error?.provider ?? previous.provider
    if (explicitProvider !== undefined && explicitProvider !== storedProvider) continue
    if (!error || error.runtime_retryable !== false || error.planner_retryable !== false) continue
    const terminalSearch = intent.capability_id === SARA_PUBLIC_WEB_CAPABILITY_ID &&
      brokerSearchProviderFailure(error.safe_details) !== null &&
      previous.search_provider === intent.search_provider
    const terminalRequest = error.safe_details?.fault_origin === 'our_code' &&
      typeof error.safe_details.stored_reason === 'string' && Boolean(error.safe_details.stored_reason)
    if (!terminalSearch && !terminalRequest) continue
    const result = JSON.parse(formatToolBrokerError(error))
    const replayDetected = {
      ...result.detected,
      terminal_source_failure_deduplicated: true,
      original_tool_broker_run_id: row.id,
    }
    return JSON.stringify({
      status: 'skipped', executed: false, reason: 'terminal_source_failure_already_recorded',
      detected: replayDetected,
      original_error: result,
      corrective_action: 'Do not execute this source read again in this turn. Explain the recorded source limitation once and continue over other reachable capabilities.',
    })
  }
  return null
}

async function toolBrokerSessionStatus(
  ctx: CanonicalAgentExecutorContext,
  sessionId: string
): Promise<string | null> {
  const row = await (ctx.db as any)
    .selectFrom('tool_broker_session')
    .select(['status'])
    .where('tenant_id', '=', ctx.input.tenantId)
    .where('id', '=', sessionId)
    .executeTakeFirst()
  return typeof row?.status === 'string' ? row.status : null
}

const EVIDENCE_RESEARCH_OWNER_MODULE =
  'apps/core/src/toolbroker/EvidenceResearchBrokerService.ts' as const

interface EvidenceResearchToolBrokerPayload extends Record<string, unknown> {
  capability_id?: string
  capability_version?: string
  entity?: string
  mode?: string
  question?: string
  user_language?: string
  intent?: EvidenceResearchNormalizedRequest['intent']
  order_by?: EvidenceResearchNormalizedRequest['order_by']
  entities?: Array<{
    kind: string
    value: string
    role?: NonNullable<EvidenceResearchNormalizedRequest['entities']>[number]['role']
  }>
  source_account_ids?: string[]
  account_emails?: string[]
  must_all_terms?: string[]
  should_any_terms?: string[]
  exclude_terms?: string[]
  selected_candidate_refs?: string[]
  selected_message_ids?: string[]
  date_range?: EvidenceResearchNormalizedRequest['date_range']
  direction?: EvidenceResearchNormalizedRequest['direction']
  include_web?: boolean
  include_document_text?: boolean
  queue_extraction_if_missing?: boolean
  coverage_goal?: 'bounded' | 'sufficient' | 'exhaustive'
}

function evidenceResearchContextError(
  message: string,
  safeDetails: Record<string, unknown>
): ToolBrokerError {
  return new ToolBrokerError({
    code: 'INVALID_EXECUTION_CONTEXT',
    message,
    retryable: false,
    safe_details: {
      capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID,
      capability_version: EVIDENCE_RESEARCH_CAPABILITY_VERSION,
      ...safeDetails,
    },
  })
}

async function assertPinnedEvidenceResearchCapability(
  ctx: CanonicalAgentExecutorContext
): Promise<void> {
  const snapshotId = ctx.input.runtime?.capabilityGraphSnapshotId?.trim()
  if (!snapshotId) {
    throw evidenceResearchContextError(
      'Evidence Research was not started because this Chat run has no pinned capability graph.',
      { failed_dimension: 'capability_graph', capability_graph_snapshot_id: null }
    )
  }

  let graph: Awaited<ReturnType<CapabilityGraphSnapshotService['getSnapshotById']>> = null
  try {
    const constants = ctx.input.runtime?.toolBrokerRunConstants
    const load = () => new CapabilityGraphSnapshotService(ctx.db as any).getSnapshotById(
      ctx.input.tenantId, snapshotId
    )
    graph = (constants
      ? await constants.pinnedGraph({ tenantId: ctx.input.tenantId,
          agentSessionRunId: ctx.input.runtime?.runId, capabilityGraphSnapshotId: snapshotId }, load)
      : await load()) ?? null
  } catch {
    graph = null
  }
  if (!graph || graph.reference.id !== snapshotId) {
    throw evidenceResearchContextError(
      'Evidence Research was not started because its pinned capability graph is unavailable.',
      { failed_dimension: 'capability_graph', capability_graph_snapshot_id: snapshotId }
    )
  }

  const capability = graph.snapshot.evidence_research
  if (
    !capability ||
    capability.id !== EVIDENCE_RESEARCH_CAPABILITY_ID ||
    capability.version !== EVIDENCE_RESEARCH_CAPABILITY_VERSION ||
    capability.tool !== 'connected_system_read'
  ) {
    throw evidenceResearchContextError(
      'Evidence Research was not started because the pinned graph has no exact native capability binding.',
      {
        failed_dimension: 'native_executor_binding',
        capability_graph_snapshot_id: graph.reference.id,
        pinned_capability_id: capability?.id ?? null,
        pinned_capability_version: capability?.version ?? null,
        pinned_tool: capability?.tool ?? null,
      }
    )
  }
  if (capability.available !== true) {
    throw evidenceResearchContextError(
      'Evidence Research was not started because it is unavailable in the capability graph pinned to this run.',
      {
        failed_dimension: 'graph_availability',
        capability_graph_snapshot_id: graph.reference.id,
        graph_available: false,
        unavailable_reason: capability.unavailable_reason,
      }
    )
  }
  if (capability.rollout?.execution_allowed !== true) {
    throw evidenceResearchContextError(
      'Evidence Research was not started because execution is not allowed by the rollout pinned to this run.',
      {
        failed_dimension: 'rollout_execution_allowed',
        capability_graph_snapshot_id: graph.reference.id,
        rollout_execution_allowed: false,
        rollout_stage: capability.rollout?.stage ?? null,
      }
    )
  }

  const owner = getToolBrokerCapabilityOwner(
    EVIDENCE_RESEARCH_CAPABILITY_ID,
    EVIDENCE_RESEARCH_CAPABILITY_VERSION
  )
  const exactBinding =
    owner?.capability_id === EVIDENCE_RESEARCH_CAPABILITY_ID &&
    owner.capability_version === EVIDENCE_RESEARCH_CAPABILITY_VERSION &&
    owner.owner_module === EVIDENCE_RESEARCH_OWNER_MODULE &&
    owner.exposure === 'runtime' &&
    owner.execution_entrypoints.length === 1 &&
    owner.execution_entrypoints[0] === 'connected_system_read'
  if (!exactBinding) {
    throw evidenceResearchContextError(
      'Evidence Research was not started because its registered native executor does not match the pinned capability and tool.',
      {
        failed_dimension: 'native_executor_binding',
        binding_state: owner ? 'mismatched' : 'missing',
        capability_graph_snapshot_id: graph.reference.id,
        registered_capability_id: owner?.capability_id ?? null,
        registered_capability_version: owner?.capability_version ?? null,
        registered_owner_module: owner?.owner_module ?? null,
        registered_entrypoints: owner?.execution_entrypoints ?? [],
        registered_exposure: owner?.exposure ?? null,
      }
    )
  }

  // The pinned decision preserves the meaning of the run; this current check also honors an
  // operator's later exact disable/emergency disable before any new Broker run is created.
  await ToolBrokerRolloutService.forTurn(ctx.db as any).assertExecutionAllowed(
    ctx.input.tenantId,
    EVIDENCE_RESEARCH_CAPABILITY_ID,
    EVIDENCE_RESEARCH_CAPABILITY_VERSION
  )
}

function evidenceResearchRequestFromPayload(payload: EvidenceResearchToolBrokerPayload): {
  request: EvidenceResearchNormalizedRequest
  mode: EvidenceResearchCompatibilityMode
  coverageGoal: EvidenceResearchCoverageGoal
} {
  if (
    payload.capability_id !== EVIDENCE_RESEARCH_CAPABILITY_ID ||
    payload.capability_version !== EVIDENCE_RESEARCH_CAPABILITY_VERSION ||
    payload.entity !== 'evidence' ||
    payload.mode !== 'research' ||
    typeof payload.question !== 'string' ||
    !payload.question.trim()
  ) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message:
        'Evidence Research requires its exact capability version, entity=evidence, mode=research, and a complete question.',
      retryable: false,
      safe_details: { capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID },
    })
  }

  const supportedEntityKinds = new Set([
    'person',
    'company',
    'email',
    'account_email',
    'document',
    'order',
    'project',
  ])
  const entities = payload.entities ?? []
  if (entities.some((entity) => !supportedEntityKinds.has(entity.kind))) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message:
        'Evidence Research entity anchors must use person, company, email, account_email, document, order, or project.',
      retryable: false,
      safe_details: { field: 'entities.kind' },
    })
  }

  const requestedCoverage: EvidenceResearchCoverageGoal | undefined =
    payload.coverage_goal === 'bounded' ? 'targeted' : payload.coverage_goal
  const coverageGoal = resolveEvidenceResearchCoverageGoal({
    requested: requestedCoverage,
    selectedCandidateRefs: payload.selected_candidate_refs,
    selectedMessageIds: payload.selected_message_ids,
  })
  const mode: EvidenceResearchCompatibilityMode =
    coverageGoal === 'exhaustive'
      ? 'exhaustive'
      : coverageGoal === 'targeted'
        ? 'quick'
        : 'standard'
  const request: EvidenceResearchNormalizedRequest = {
    question: payload.question,
    ...(payload.user_language ? { user_language: payload.user_language } : {}),
    ...(payload.intent ? { intent: payload.intent } : {}),
    ...(payload.order_by ? { order_by: payload.order_by } : {}),
    ...(payload.entities
      ? { entities: payload.entities as EvidenceResearchNormalizedRequest['entities'] }
      : {}),
    ...(payload.source_account_ids ? { source_account_ids: payload.source_account_ids } : {}),
    ...(payload.account_emails ? { account_emails: payload.account_emails } : {}),
    ...(payload.must_all_terms ? { must_all_terms: payload.must_all_terms } : {}),
    ...(payload.should_any_terms ? { should_any_terms: payload.should_any_terms } : {}),
    ...(payload.exclude_terms ? { exclude_terms: payload.exclude_terms } : {}),
    ...(payload.selected_candidate_refs
      ? { selected_candidate_refs: payload.selected_candidate_refs }
      : {}),
    ...(payload.selected_message_ids ? { selected_message_ids: payload.selected_message_ids } : {}),
    ...(payload.date_range ? { date_range: payload.date_range } : {}),
    ...(payload.direction ? { direction: payload.direction } : {}),
    ...(payload.include_web !== undefined ? { include_web: payload.include_web } : {}),
    ...(payload.include_document_text !== undefined
      ? { include_document_text: payload.include_document_text }
      : {}),
    ...(payload.queue_extraction_if_missing !== undefined
      ? { queue_extraction_if_missing: payload.queue_extraction_if_missing }
      : {}),
  }
  return { request, mode, coverageGoal }
}

async function executeEvidenceResearchRead(
  ctx: CanonicalAgentExecutorContext,
  payload: EvidenceResearchToolBrokerPayload,
  child?: {
    binding: EvidenceResearchChildBinding
    chatThreadId: string
    sourceMessageId: string
  }
): Promise<string> {
  const runtime = ctx.input.runtime
  const sourceRequesterId = child?.binding.requested_by_user_id ?? ctx.input.userId ?? null
  const executionContext: CanonicalAgentExecutorContext = child
    ? {
        ...ctx,
        input: {
          ...ctx.input,
          runtime: {
            ...runtime!,
            chatThreadId: child.chatThreadId,
            chatTurnId: child.binding.source_chat_turn_id,
            sourceMessageId: child.sourceMessageId,
            capabilityGraphSnapshotId: child.binding.capability_graph_snapshot_id,
            // A bound child gets its own Broker session; never borrow a Chat parent's turn session.
            toolBrokerSessionId: null,
          },
        },
      }
    : ctx
  const executionRuntime = executionContext.input.runtime
  if (
    !sourceRequesterId ||
    !executionRuntime?.sessionId ||
    !executionRuntime.runId ||
    !executionRuntime.chatThreadId ||
    !executionRuntime.chatTurnId ||
    !executionRuntime.sourceMessageId ||
    !executionRuntime.capabilityGraphSnapshotId
  ) {
    return formatToolBrokerError(
      evidenceResearchContextError(
        'Evidence Research requires the authenticated requester and complete canonical Chat session, run, thread, turn, source-message, and pinned-graph identity.',
        { failed_dimension: 'chat_lineage' }
      )
    )
  }

  if (await isChatThreadTenantVisible(executionContext)) {
    return policyDeniedError(MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE)
  }

  // A child binding is reconstructed from the fenced server dispatch, never tool arguments.
  const sourceRunId = child?.binding.parent_run_id ?? executionRuntime.runId
  const sourceSessionId = child?.binding.parent_session_id ?? executionRuntime.sessionId
  const source = await getBrokerChatSourceRun(agentSessionScope(ctx.input.tenantId, ctx.db), { runId: sourceRunId, sessionId: sourceSessionId, turnId: executionRuntime.chatTurnId })
  if (!child && ctx.input.toolName === 'evidence_research_start' &&
      source?.tool_scope_snapshot_json?.chat_tool_surface !== 'two_rail') {
    return formatToolBrokerError(evidenceResearchContextError(
      'The native Evidence Research start requires this exact server-pinned two-rail Chat run.',
      { failed_dimension: 'chat_tool_surface' }))
  }

  let toolBrokerSessionId: string | null = null
  let ownsToolBrokerSession = false
  try {
    const semantic = evidenceResearchRequestFromPayload(payload)
    await assertPinnedEvidenceResearchCapability(executionContext)

    // Keep the established turn-scoped Broker-session recovery path. EvidenceResearchBrokerService
    // remains the sole owner of the durable Broker run and WorkPlanner scheduling.
    const session = await ensureSemanticReadSession({
      ctx: executionContext,
      intent: {
        operation: 'read',
        capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID,
        capability_version: EVIDENCE_RESEARCH_CAPABILITY_VERSION,
        entity: 'evidence',
        mode: 'research',
      },
    })
    toolBrokerSessionId = session.sessionId
    ownsToolBrokerSession = session.owned

    // Keep this service behind the validated invocation boundary. Its WorkPlanner/executor
    // dependencies otherwise form an eager cycle with the canonical executor registry.
    const { EvidenceResearchBrokerService } =
      await import('../../../../toolbroker/EvidenceResearchBrokerService')
    const result = await new EvidenceResearchBrokerService(ctx.db as any).research({
      tenantId: ctx.input.tenantId,
      agentId: child?.binding.agent_id ?? ctx.input.agentId,
      requestedBy: sourceRequesterId,
      agentSessionId: executionRuntime.sessionId,
      agentSessionRunId: executionRuntime.runId,
      chatThreadId: executionRuntime.chatThreadId,
      chatTurnId: executionRuntime.chatTurnId,
      sourceMessageId: executionRuntime.sourceMessageId,
      toolBrokerSessionId,
      capabilityGraphSnapshotId: executionRuntime.capabilityGraphSnapshotId,
      childBinding: child?.binding,
      request: semantic.request,
      mode: semantic.mode,
      coverageGoal: semantic.coverageGoal,
    })
    return resultPayloadString({ ...result, tool_broker_session_id: toolBrokerSessionId,
      web_research: { available: true, requested: semantic.request.include_web === true,
        source_selection: 'request_normalization', execution: 'durable_background',
        reads_pages: true, delivery: 'existing_research_card_and_notification' },
    })
  } catch (error) {
    if (!(error instanceof ToolBrokerError)) throw error
    if (toolBrokerSessionId) {
      await releaseUnlinkedSemanticReadSession({
        ctx,
        sessionId: toolBrokerSessionId,
        owned: ownsToolBrokerSession,
        error,
      })
    }
    return formatToolBrokerError(error)
  }
}

function nativeEvidenceResearchPayload(ctx: CanonicalAgentExecutorContext): EvidenceResearchToolBrokerPayload {
  return {
    ...(ctx.parsed.data as Record<string, unknown>),
    capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID,
    capability_version: EVIDENCE_RESEARCH_CAPABILITY_VERSION,
    entity: 'evidence',
    mode: 'research',
  } as EvidenceResearchToolBrokerPayload
}

/** Native workflow alias into the existing durable Broker owner; never inline research. */
export async function executeNativeChatEvidenceResearchRead(ctx: CanonicalAgentExecutorContext): Promise<string> {
  return executeEvidenceResearchRead(ctx, nativeEvidenceResearchPayload(ctx))
}

/** Execute the same durable Evidence Research owner from a server-bound opt-in child. */
export async function executeBoundEvidenceResearchChildRead(
  ctx: CanonicalAgentExecutorContext,
  input: { binding: EvidenceResearchChildBinding; chatThreadId: string; sourceMessageId: string }
): Promise<string> {
  return executeEvidenceResearchRead(ctx, nativeEvidenceResearchPayload(ctx), input)
}
/**
 * `owned` is true only when THIS tool call provisioned the session. A session handed down by
 * the chat runtime is turn-scoped and shared by every Broker call in the turn, so one failing
 * call must not terminalize it — see `releaseUnlinkedSemanticReadSession`.
 */
/**
 * The workspace domain, when this intent is a workspace read.
 *
 * `intent` is still an untyped record on this path - it is recorded for the session before the
 * broker validates it - so the domain is narrowed the same way every other field in that block is:
 * check the shape, then read it. Reaching through it with an optional chain compiles against
 * `unknown` only by accident and stops compiling the moment the field is typed.
 */
function workspaceDomainOf(intent: Record<string, unknown>): string | null {
  const workspace = intent.workspace
  if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) return null
  const domain = (workspace as Record<string, unknown>).domain
  return typeof domain === 'string' ? domain : null
}

async function timeWorkspaceReadAwait<T>(ctx: CanonicalAgentExecutorContext, key: string, work: () => Promise<T>): Promise<T> {
  if (ctx.input.toolName !== 'workspace_read') return work()
  markStepTiming(`${key}_started_offset_ms`)
  try {
    return await timeStepAwait(key, work)
  } finally {
    markStepTiming(`${key}_finished_offset_ms`)
  }
}

/** The live source a task-surface read is bound to: the Task, or the run of a routine. */
type TaskSurfaceReadSource = { stateKey: 'source_task_id' | 'source_automation_run_id' | 'source_email_message_id'; entityType: 'task' | 'automation_run' | 'email_message'; id: string }

async function loadTaskSemanticReadSource(ctx: CanonicalAgentExecutorContext): Promise<TaskSurfaceReadSource> {
  const runtime = ctx.input.runtime
  if (!runtime?.sessionId || !runtime.runId || !ctx.input.userId ||
      !runtime.runLeaseOwner || !Number.isInteger(runtime.runLeaseGeneration)) {
    throw new ToolBrokerError({ code: 'INVALID_EXECUTION_CONTEXT', retryable: false,
      message: 'TOOL_BROKER_SESSION_REQUIRED: Task reads require their live session, run lease and human principal.' })
  }
  await runtime.throwIfStopped?.()
  const source = await timeWorkspaceReadAwait(ctx, 'broker.session.task_source_ms', () => readTaskSurfaceSource(ctx.db, ctx.input))
  if (!source?.task_id && !source?.automation_run_id && !source?.email_message_id) throw new ToolBrokerError({ code: 'INVALID_EXECUTION_CONTEXT', retryable: false,
    message: 'TOOL_BROKER_SESSION_REQUIRED: The Task session, source or run lease is no longer authoritative.' })
  await runtime.throwIfStopped?.()
  return source.task_id
    ? { stateKey: 'source_task_id', entityType: 'task', id: source.task_id }
    : source.automation_run_id
      ? { stateKey: 'source_automation_run_id', entityType: 'automation_run', id: source.automation_run_id }
      : { stateKey: 'source_email_message_id', entityType: 'email_message', id: source.email_message_id! }
}

async function ensureSemanticReadSession(input: {
  ctx: CanonicalAgentExecutorContext
  intent: Record<string, unknown>
}): Promise<{ sessionId: string; owned: boolean }> {
  const runtime = input.ctx.input.runtime
  const taskSurface = runtime?.readSurface === 'task'
  let surfaceSource: TaskSurfaceReadSource | null = null
  if (taskSurface) surfaceSource = await loadTaskSemanticReadSource(input.ctx)
  if (runtime?.toolBrokerSessionId && !taskSurface) {
    /*
     * Do not hand back the turn's session id without checking it is still linkable. Nothing
     * clears the runtime's cached id when the session is terminalized, and the runtime field is
     * not writable from here — so an unchecked return is exactly the latch that made
     * INVALID_EXECUTION_CONTEXT repeat for the rest of the turn. Falling through provisions a
     * fresh session instead of failing every remaining read.
     *
     * This is the only arm that covers BOTH measured causes: the borrowed-session close above
     * (11 of 16 runs) and `connected_search_cancel` closing the whole turn's session when it cancels
     * one background run (5 of 16 runs, both 2026-07-27 sessions). For the second it is a
     * recovery, not a fix — the cancel still terminalizes a session the turn is still using.
     */
    const status = await timeWorkspaceReadAwait(input.ctx, 'broker.session.status_ms', () =>
      toolBrokerSessionStatus(input.ctx, runtime.toolBrokerSessionId!).catch(() => 'active'))
    if (status === null || REUSABLE_SESSION_STATUSES.has(status)) {
      return { sessionId: runtime.toolBrokerSessionId, owned: false }
    }
  }
  if (
    !runtime?.sessionId ||
    !runtime.runId ||
    (!taskSurface && (!runtime.chatThreadId || !runtime.chatTurnId || !runtime.sourceMessageId))
  ) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message:
        'TOOL_BROKER_SESSION_REQUIRED: Chat semantic reads require the authenticated session, run, thread, turn, and source-message identity.',
      retryable: false,
    })
  }

  const readiness = await timeWorkspaceReadAwait(input.ctx, 'broker.session.readiness_ms', () =>
    getToolBrokerHarnessReadiness(input.ctx.db as any))
  if (!readiness.ready) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message:
        'TOOL_BROKER_SESSION_REQUIRED: The durable Tool Broker session harness is unavailable.',
      retryable: true,
      safe_details: { readiness },
    })
  }

  const provider = typeof input.intent.provider === 'string' ? input.intent.provider : 'unknown'
  const entity = typeof input.intent.entity === 'string' ? input.intent.entity : 'record'
  const mode = typeof input.intent.mode === 'string' ? input.intent.mode : 'read'
  try {
    const started = await timeWorkspaceReadAwait(input.ctx, 'broker.session.start_ms', () =>
      new ToolBrokerSessionService(input.ctx.db as any).startOrReuse({
      tenantId: input.ctx.input.tenantId,
      agentSessionId: runtime.sessionId!,
      chatThreadId: taskSurface ? null : runtime.chatThreadId!,
      originChatTurnId: taskSurface ? null : runtime.chatTurnId ?? null,
      ...(taskSurface ? { agentSessionRunId: runtime.runId, requestedBy: input.ctx.input.userId! } : {}),
      capabilityGraphSnapshotId: runtime.capabilityGraphSnapshotId ?? null,
      // Keep untrusted user text out of the durable session summary. The linked
      // source message and actual semantic intent remain the authoritative context.
      goal: `Semantic read: ${provider}/${entity}/${mode}`,
      state: {
        ...(surfaceSource ? { [surfaceSource.stateKey]: surfaceSource.id } : { source_message_id: runtime.sourceMessageId ?? null }),
        requested: {
          provider,
          entity,
          mode,
          query_shape:
            typeof input.intent.query_shape === 'string' ? input.intent.query_shape : null,
          domain: workspaceDomainOf(input.intent),
          connection_id:
            typeof input.intent.connection_id === 'string' ? input.intent.connection_id : null,
        },
      },
      summary: { route: 'model_guided' },
      sourceRefs: surfaceSource ? [{ kind: surfaceSource.entityType, entity_type: surfaceSource.entityType, entity_id: surfaceSource.id }] : runtime.sourceMessageId
        ? [
            {
              kind: 'chat_message',
              entity_type: 'chat_message',
              entity_id: runtime.sourceMessageId,
            },
          ]
        : [],
    }))
    // Task bindings are shared by the whole run, like Chat's borrowed turn session.
    // A single pre-link read refusal must not terminalize parallel reads on that session.
    return { sessionId: started.session.id, owned: !taskSurface }
  } catch (error) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message: 'TOOL_BROKER_SESSION_REQUIRED: A durable Tool Broker session could not be created.',
      retryable: true,
      safe_details: {
        cause: error instanceof Error ? error.message.slice(0, 240) : 'unknown',
      },
    })
  }
}

/**
 * Close a session this tool call provisioned and never linked to a run, so it does not linger.
 *
 * `owned` is load-bearing. When the chat runtime supplies a turn-scoped session id, every
 * Broker call in the turn shares it, and a pre-run failure here (an `AMBIGUOUS_CONNECTOR`
 * raised before any `tool_broker_run` row exists, say) is not a reason to terminalize it.
 * Closing it anyway is what produced the repeated INVALID_EXECUTION_CONTEXT in #517/#447: the
 * session went to `failed`, the runtime kept handing out its id, and `markBrokerRunActive`'s
 * `status in ('active','idle','compacted')` predicate then matched zero rows for every
 * remaining read in the turn.
 *
 * Measured scope: 11 of the 16 INVALID_EXECUTION_CONTEXT runs on record, 5 of the 7 affected
 * sessions. The other 2 sessions were `cancelled` with `last_broker_run_id` SET, so the early
 * return below already skipped them and this helper is NOT their cause — `connected_search_cancel`
 * closing the whole turn's session is. That one is filed separately; only the liveness check
 * in `ensureSemanticReadSession` recovers a turn from it.
 */
async function releaseUnlinkedSemanticReadSession(input: {
  ctx: CanonicalAgentExecutorContext
  sessionId: string | null
  owned: boolean
  error: ToolBrokerError
}): Promise<void> {
  if (!input.sessionId || !input.owned) return
  try {
    const session = await (input.ctx.db as any)
      .selectFrom('tool_broker_session')
      .select(['last_broker_run_id'])
      .where('tenant_id', '=', input.ctx.input.tenantId)
      .where('id', '=', input.sessionId)
      .executeTakeFirst()
    if (session?.last_broker_run_id) return
    await new ToolBrokerSessionService(input.ctx.db as any).close({
      tenantId: input.ctx.input.tenantId,
      sessionId: input.sessionId,
      status: 'failed',
      safePayload: { error_code: input.error.code, retryable: input.error.retryable },
    })
  } catch {
    // Preserve the original structured Broker error if cleanup is unavailable.
  }
}

function isPublicWebResearchIntent(intent: Record<string, unknown>): boolean {
  return intent.capability_id === SARA_PUBLIC_WEB_CAPABILITY_ID
}

/** Keep the Chat privacy gate scoped to an unambiguous SARA mail selection. */
export function isSaraProviderEmailReadIntent(intent: {
  operation?: unknown
  capability_id?: unknown
  entity?: unknown
  provider?: unknown
  providers?: unknown
}): boolean {
  if (intent.operation !== undefined && intent.operation !== 'read') return false
  if (typeof intent.capability_id === 'string' && intent.capability_id.trim()) return false
  if (intent.entity !== 'email') return false
  if (intent.provider === 'sara') return true
  return (
    Array.isArray(intent.providers) &&
    intent.providers.length === 1 &&
    intent.providers[0] === 'sara'
  )
}

const INTERNAL_TOOL_BROKER_READ_CAPABILITY_IDS = new Set<string>([
  SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
  SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
  SARA_ASSET_TEXT_READ_CAPABILITY_ID,
  SARA_NOTE_RETRIEVAL_CAPABILITY_ID,
  SARA_PUBLIC_WEB_CAPABILITY_ID,
  SARA_TASK_RETRIEVAL_CAPABILITY_ID,
  WORKSPACE_READ_CAPABILITY_ID,
])

function isInternalToolBrokerReadIntent(intent: Record<string, unknown>): boolean {
  return (
    typeof intent.capability_id === 'string' &&
    INTERNAL_TOOL_BROKER_READ_CAPABILITY_IDS.has(intent.capability_id)
  )
}

function rememberPublicWebSources(
  ctx: CanonicalAgentExecutorContext,
  mode: unknown,
  result: unknown
): void {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return
  const records = (result as { records?: unknown }).records
  if (!Array.isArray(records)) return
  for (const value of records.slice(0, 12)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const url = typeof record.url === 'string' ? record.url : ''
    if (!url) continue
    rememberWebSource(ctx.input, {
      title: typeof record.title === 'string' && record.title.trim() ? record.title.trim() : url,
      url,
      source: typeof record.source === 'string' ? record.source : sourceLabelFromUrl(url),
      tool: 'connected_system_read',
      evidence_level: mode === 'page_read' ? 'page_content' : 'discovery',
    })
  }
}

/** Only actually returned, provenance-bound Moco invoices become resolvable citations. */
function rememberMocoInvoiceSources(ctx: CanonicalAgentExecutorContext, output: unknown): void {
  if (!output || typeof output !== 'object' || Array.isArray(output) ||
      (output as { capability?: { id?: string } }).capability?.id !== 'moco.invoice.semantic') return
  // Invoice dates are date-only. Reuse the canonical source labels without another settings read.
  for (const source of workspaceReadRecordSources(output, DEFAULT_TIME_ZONE, 'connected_system_read')) {
    rememberWorkspaceSource(ctx.input, source)
  }
}


const TASK_SOURCE_UUID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

function taskReadRecordSources(output: unknown): CanonicalAgentWorkspaceSourceReference[] {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return []
  const brokerOutput = output as Record<string, unknown>
  const capability = brokerOutput.capability
  if (
    !capability ||
    typeof capability !== 'object' ||
    Array.isArray(capability) ||
    (capability as Record<string, unknown>).id !== 'sara.task.retrieval'
  ) {
    return []
  }

  const result = brokerOutput.result
  if (!result || typeof result !== 'object' || Array.isArray(result)) return []
  const resultRecord = result as Record<string, unknown>
  const provenance = resultRecord.provenance
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return []
  const sourceRefs = (provenance as Record<string, unknown>).source_refs
  if (!Array.isArray(sourceRefs)) return []
  const boundRefs = new Set(sourceRefs.filter((ref): ref is string => typeof ref === 'string'))
  if (boundRefs.size === 0 || !Array.isArray(resultRecord.records)) return []

  const seenRefs = new Set<string>()
  const sources: CanonicalAgentWorkspaceSourceReference[] = []
  for (const value of resultRecord.records) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const id = record.id
    const ref = record.ref
    if (
      record.provider !== 'sara' ||
      record.entity !== 'task' ||
      typeof id !== 'string' ||
      !TASK_SOURCE_UUID.test(id) ||
      ref !== `task:${id}` ||
      !boundRefs.has(ref) ||
      seenRefs.has(ref)
    ) {
      continue
    }
    seenRefs.add(ref)
    const title =
      typeof record.title === 'string' && record.title.trim() ? record.title.trim() : ref
    sources.push({
      title,
      url: `/tasks?task=${encodeURIComponent(id)}`,
      kind: 'task',
      entity_type: 'task',
      entity_id: id,
      evidence_ids: [ref],
      tool: 'connected_system_read',
      purpose: 'result',
    })
  }
  return sources
}

/** Variant B: a knowledge read is an on-demand read over the parallel prewarm. While the snapshot is
 * preparing/stale/evicted/outage/error, this is that explicit state (never an empty success record). Once ready, it is
 * null and the canonical full-access reader serves the complete population with its cursors, provenance and barriers. */
function variantBKnowledgeGate(ctx: CanonicalAgentExecutorContext, request: { question?: string; limit?: number }) {
  const tenant = getDatabaseTenantContext()
  const enabled = variantBArmCapabilities(resolveVariantBContextArm({
    userId: ctx.input.userId ?? null, role: tenant?.tenantRole, isPlatformAdmin: tenant?.isPlatformAdmin,
  })).onDemandGate
  if (!enabled || !ctx.input.runtime?.chatTurnId || !ctx.input.runtime.chatThreadId) return null
  const read = readVariantBOnDemandForTool({
    key: variantBPrewarmKey({ tenantId: ctx.input.tenantId, threadId: ctx.input.runtime.chatThreadId, turnId: ctx.input.runtime.chatTurnId }),
    principal: { tenantId: ctx.input.tenantId, userId: ctx.input.userId ?? '', roles: [], owner: false },
    request: { kind: 'all', ...request },
  })
  return variantBOnDemandGateApplies(read) ? read : null
}

/** Why this chat or run may not read one workspace domain now, or null. A direct read asks here, and so does every
 * read that brings records of that domain along. A domain without a barrier of its own is limited by its reader:
 * tenant, user, row security, NoAI and deleted records. */
async function workspaceDomainRefusal(ctx: CanonicalAgentExecutorContext, domain: WorkspaceReadRequest['domain']): Promise<string | null> {
  if (domain === 'email') return await isChatThreadTenantVisible(ctx)
    ? MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE : currentMailAccessRefusal(ctx.input)
  if (!ctx.input.userId) return 'this read needs a workspace user, and this run has none'
  if (domain === 'knowledge' && variantBKnowledgeGate(ctx, {})) return 'stored knowledge is not ready in this turn yet'
  return null
}

export async function executeCanonicalAgentToolBrokerTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const proactiveRefusal = await proactiveOperationRefusal(ctx.db, ctx.input)
  if (proactiveRefusal) return proactiveRefusal
  if (ctx.input.toolName === 'connected_result_read') {
    const readiness = await getToolBrokerHarnessReadiness(ctx.db as any)
    if (!readiness.ready) {
      return formatStructuredErrorWithDerivedRecovery({
        error_code: 'UPSTREAM_UNAVAILABLE',
        message: 'Semantic connector reads are not ready in this runtime.',
        detected: { capability: 'connected_result_read', readiness },
        recovery_code: 'runtime_alternative_required',
        runtime_retryable: false,
        planner_retryable: true,
      })
    }
    if (ctx.input.runtime?.readSurface === 'task') {
      try { await loadTaskSemanticReadSource(ctx) }
      catch (error) { if (error instanceof ToolBrokerError) return formatToolBrokerError(error); throw error }
    }
    const payload = ctx.parsed.data as { session_id: string; record_ref: string }
    const session = await (ctx.db as any).selectFrom('tool_broker_session').selectAll()
      .where('tenant_id', '=', ctx.input.tenantId).where('id', '=', payload.session_id)
      .where('status', 'in', ['active', 'idle', 'compacted']).where('expires_at', '>', new Date()).executeTakeFirst()
    if (!session) return notFoundError('Tool Broker session not found or expired.')
    if (ctx.input.runtime?.sessionId && session.agent_session_id !== ctx.input.runtime.sessionId) {
      return notFoundError('Tool Broker session not found.')
    }
    if (ctx.input.runtime?.readSurface === 'task' && !toolBrokerSessionCandidateMatches({
      candidate: session, agentSessionId: ctx.input.runtime.sessionId,
      agentSessionRunId: ctx.input.runtime.runId, requestedBy: ctx.input.userId ?? undefined,
    })) return notFoundError('Tool Broker session not found.')
    const state =
      session.state_json &&
      typeof session.state_json === 'object' &&
      !Array.isArray(session.state_json)
        ? (session.state_json as Record<string, unknown>)
        : {}
    const recordRefs = Array.isArray(state.record_refs)
      ? state.record_refs.filter((ref): ref is string => typeof ref === 'string')
      : []
    const recordBindings =
      state.record_source_bindings &&
      typeof state.record_source_bindings === 'object' &&
      !Array.isArray(state.record_source_bindings)
        ? (state.record_source_bindings as Record<string, Record<string, unknown>>)
        : {}
    const hasStoredBinding = Object.prototype.hasOwnProperty.call(
      recordBindings,
      payload.record_ref
    )
    if (!recordRefs.includes(payload.record_ref) && !hasStoredBinding) {
      return formatStructuredErrorWithDerivedRecovery({
        error_code: 'NOT_FOUND',
        message: 'The requested record reference is not available in this Tool Broker session.',
        detected: { session_id: payload.session_id },
        recovery_code: 'record_read_required',
        runtime_retryable: false,
        planner_retryable: true,
      })
    }
    const storedBinding = recordBindings[payload.record_ref]
    const sourceTable =
      state.record_sources &&
      typeof state.record_sources === 'object' &&
      !Array.isArray(state.record_sources)
        ? (state.record_sources as Record<string, Record<string, unknown>>)
        : {}
    const storedSource =
      hasStoredBinding && typeof storedBinding?.source_id === 'string'
        ? sourceTable[storedBinding.source_id]
        : null
    const matched =
      state.matched && typeof state.matched === 'object' && !Array.isArray(state.matched)
        ? (state.matched as Record<string, unknown>)
        : {}
    const sourceBinding = hasStoredBinding ? storedSource : matched
    const provider = typeof sourceBinding?.provider === 'string' ? sourceBinding.provider : null
    const entity = typeof sourceBinding?.entity === 'string' ? sourceBinding.entity : null
    const originalRef = hasStoredBinding
      ? typeof storedBinding?.original_ref === 'string'
        ? storedBinding.original_ref
        : null
      : payload.record_ref
    const connectionId =
      typeof sourceBinding?.connection_id === 'string' ? sourceBinding.connection_id : null
    const capabilityId =
      typeof sourceBinding?.capability_id === 'string' ? sourceBinding.capability_id : null
    const capabilityVersion =
      typeof sourceBinding?.capability_version === 'string'
        ? sourceBinding.capability_version
        : null
    if (
      !provider ||
      !entity ||
      !originalRef ||
      (hasStoredBinding
        ? !connectionId || !capabilityId || !capabilityVersion
        : !payload.record_ref.startsWith(`${provider}:${entity}:`))
    ) {
      return formatStructuredErrorWithDerivedRecovery({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message: 'The stored Tool Broker session cannot safely expand this record reference. Continue only by re-reading the list with the same question or by passing the continuation token from the previous page.',
        detected: { session_id: payload.session_id },
        recovery_code: 'semantic_read_restart_required',
        runtime_retryable: false,
        planner_retryable: true,
      })
    }
    if (entity === 'email' && (await isChatThreadTenantVisible(ctx))) {
      return policyDeniedError(MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE)
    }
    try {
      const output = await new ToolBrokerService(ctx.db as any).read({
        tenantId: ctx.input.tenantId,
        requestedBy: ctx.input.userId ?? null,
        agentSessionId: ctx.input.runtime?.sessionId ?? null,
        agentSessionRunId: ctx.input.runtime?.runId ?? null,
        toolBrokerRunConstants: ctx.input.runtime?.toolBrokerRunConstants,
        toolBrokerSessionId: payload.session_id,
        capabilityGraphSnapshotId: session.capability_graph_snapshot_id ?? null,
        surface: ctx.input.runtime?.readSurface ?? 'chat',
        intent: {
          operation: 'read',
          ...(capabilityId ? { capability_id: capabilityId } : {}),
          ...(capabilityVersion ? { capability_version: capabilityVersion } : {}),
          provider,
          entity,
          mode: 'get_detail',
          record_ref: originalRef,
          ...(connectionId ? { connection_id: connectionId } : {}),
          count: 1,
          result_level: 'preview',
        },
        onProgress: ctx.input.progress,
        shouldCancel: async () => {
          try {
            await ctx.input.runtime?.throwIfStopped?.()
            return false
          } catch {
            return true
          }
        },
      })
      rememberMocoInvoiceSources(ctx, output)
      for (const source of output.suggested_sources) {
        rememberWorkspaceSource(ctx.input, source as CanonicalAgentWorkspaceSourceReference)
      }
      return resultPayloadString({
        ...output,
        tool_broker_session_id: payload.session_id,
        expanded_record_ref: payload.record_ref,
      })
    } catch (error) {
      if (!(error instanceof ToolBrokerError)) throw error
      return formatToolBrokerError(error)
    }
  }

  if (ctx.input.toolName === 'connected_system_operations_list') {
    try {
      const snapshot = await loadExecutionCapabilitySnapshot(ctx)
      const payload = ctx.parsed.data as CapabilityExplorationRequest & { page?: 'next' }
      const prior = await restoreCanonicalToolPage(ctx, { tool: 'connected_system_operations_list', payload: payload as Record<string, unknown>,
        position: output => (output.continuation as Record<string, unknown> | undefined)?.token,
        hasMore: output => (output.coverage as Record<string, unknown> | undefined)?.has_more })
      if (prior.kind === 'exhausted') return exhaustedCanonicalToolPage()
      const { page: _page, ...request } = payload
      return resultPayloadString(await exploreCurrentCapabilitySnapshot({
        tenantId: ctx.input.tenantId,
        principalId: ctx.input.userId ?? ctx.input.agentId,
        pinnedToRun: Boolean(ctx.input.runtime?.capabilityGraphSnapshotId),
        snapshot,
        request: { ...request, ...(prior.kind === 'continue' ? { cursor: prior.cursor } : {}) },
      }, new UniversalConnectorService(ctx.db)))
    } catch (error) {
      if (error instanceof ToolBrokerError) {
        return formatToolBrokerError(error)
      }
      return formatStructuredErrorWithDerivedRecovery({
        error_code: 'UPSTREAM_UNAVAILABLE',
        message: 'Capability exploration could not be completed in this runtime.',
        detected: { capability: 'connected_system_operations_list' },
        recovery_code: 'capability_catalog_required',
        runtime_retryable: true,
        planner_retryable: true,
      })
    }
  }

  if (ctx.input.toolName === 'connected_record_find') {
    const readiness = await getToolBrokerConnectorReadiness(ctx.db as any)
    if (!readiness.ready) {
      return formatStructuredErrorWithDerivedRecovery({
        error_code: 'UPSTREAM_UNAVAILABLE',
        message: 'Semantic connector reads are not ready in this runtime.',
        detected: { capability: 'connected_record_find', readiness },
        recovery_code: 'runtime_alternative_required',
        runtime_retryable: false,
        planner_retryable: true,
      })
    }
    const payload = ctx.parsed.data as {
      entity: 'invoice' | 'interaction' | 'contact' | 'customer'
      query: string
      providers?: string[]
      count?: number
    }
    let toolBrokerSessionId: string
    try {
      toolBrokerSessionId = (
        await ensureSemanticReadSession({
          ctx,
          intent: {
            entity: payload.entity,
            mode: 'resolve',
            query: payload.query,
          },
        })
      ).sessionId
    } catch (error) {
      if (!(error instanceof ToolBrokerError)) throw error
      return formatToolBrokerError(error)
    }
    let snapshot: Awaited<ReturnType<CapabilityGraphSnapshotService['getCurrentSnapshot']>>
    try {
      snapshot = await loadExecutionCapabilitySnapshot(ctx)
    } catch (error) {
      if (!(error instanceof ToolBrokerError)) throw error
      return formatToolBrokerError(error)
    }
    const availableProviders = Array.from(
      new Set(
        snapshot.snapshot.capabilities
          .filter(
            (entry) =>
              entry.available &&
              entry.card.provider !== 'sara' &&
              entry.card.entities.includes(payload.entity)
          )
          .map((entry) => entry.card.provider)
      )
    )
    const providers = payload.providers?.length ? payload.providers : availableProviders
    const service = new ToolBrokerService(ctx.db as any)
    const results = await Promise.all(
      providers.map(async (provider) => {
        try {
          // Provider discovery is not an adapter choice. Preserve the exact admitted search
          // capability from this run's graph instead of falling back to a legacy direct adapter.
          const capabilities = new Map(
            snapshot.snapshot.capabilities
              .filter((entry) => entry.available && entry.resource &&
                entry.card.provider === provider && entry.card.entities.includes(payload.entity) &&
                entry.card.modes.includes('search'))
              .map((entry) => [JSON.stringify([entry.card.id, entry.card.version]), entry.card] as const)
          )
          if (capabilities.size !== 1) {
            throw new ToolBrokerError({
              code: capabilities.size ? 'AMBIGUOUS_CONNECTOR' : 'RESOURCE_UNAVAILABLE',
              message: capabilities.size
                ? 'The pinned capability graph contains multiple admitted search capabilities for this provider and entity; select an exact capability before reading.'
                : 'The pinned capability graph has no admitted search capability for this provider and entity.',
              retryable: false,
              provider,
              entity: payload.entity,
              safe_details: {
                capability_graph_snapshot_id: snapshot.reference.id,
                candidates: [...capabilities.values()].map((card) => ({
                  capability_id: card.id, capability_version: card.version,
                })),
              },
            })
          }
          const capability = [...capabilities.values()][0]!
          const output = await service.read({
            tenantId: ctx.input.tenantId,
            requestedBy: ctx.input.userId ?? null,
            agentSessionId: ctx.input.runtime?.sessionId ?? null,
            agentSessionRunId: ctx.input.runtime?.runId ?? null,
            toolBrokerRunConstants: ctx.input.runtime?.toolBrokerRunConstants,
            toolBrokerSessionId,
            capabilityGraphSnapshotId: snapshot.reference.id,
            surface: ctx.input.runtime?.readSurface ?? 'chat',
            intent: {
              operation: 'read',
              capability_id: capability.id,
              capability_version: capability.version,
              provider,
              entity: payload.entity,
              mode: 'search',
              query: payload.query,
              count: payload.count ?? 10,
              result_level: 'preview',
            },
            onProgress: ctx.input.progress,
          })
          return { provider, status: 'success', result: brokerModelView(output).result }
        } catch (error) {
          return {
            provider,
            status: 'unavailable',
            error: error instanceof ToolBrokerError ? error.toJSON() : { message: String(error) },
          }
        }
      })
    )
    return resultPayloadString({
      status: results.some((result) => result.status === 'success') ? 'success' : 'partial',
      entity: payload.entity,
      query: payload.query,
      providers: results,
      tool_broker_session_id: toolBrokerSessionId,
      ambiguity_policy:
        'Candidates are returned without implicit identity merge; the agent must clarify when multiple strong matches remain.',
    })
  }

  if (ctx.input.toolName === 'workspace_read') {
    // Only the canonical loop can admit leaves into its shared read window. Never nest dispatch.
    if ('reads' in ctx.parsed.data) return validationError('reads could not be opened as a group, so nothing was read. Send reads as an array of read objects, not as text (a straight quote inside a text field needs a backslash), or send each read as its own workspace_read call.')
    const dataQueryPayload = ctx.parsed.data.operation === 'data.query' ? ctx.parsed.data : null
    const dataQueryAll = !!dataQueryPayload && (dataQueryPayload.page === 'all' || dataQueryPayload.select === 'count')
    const dataQueryCount = dataQueryPayload?.select === 'count'
    const sdkCollectionRead = ctx.input.runtime?.sdkCollectionRead
    const sdkBudget = sdkCollectionRead && ctx.input.runtime?.sdkCollectionBudget
    sdkBudget?.signal.throwIfAborted()
    const dataQueryDeadline = dataQueryAll ? Math.min(Date.now() + metadataMap.workspace_read.timeout_ms, Date.parse(ctx.input.runtime?.deadlineAt ?? '') || Infinity) - 1000 : undefined
    let documentQuery: ReturnType<typeof prepareDocumentDataQuery> | null = null
    let workspaceQuery: ReturnType<typeof prepareWorkspaceDataQuery> | null = null
    if (ctx.parsed.data.operation === 'data.query') {
      try {
        const scope = { tenantId: ctx.input.tenantId, userId: ctx.input.userId ?? null, timeZone: ctx.input.runtime?.profileTimeZone }
        if (ctx.parsed.data.entity === 'document') documentQuery = prepareDocumentDataQuery(ctx.parsed.data, scope)
        else workspaceQuery = prepareWorkspaceDataQuery(ctx.parsed.data, scope)
      } catch (error) {
        if (!(error instanceof ReadAdapterRequestError)) throw error
        return validationError(error.message, { operation: 'data.query', executed: false })
      }
    }
    let sessionId: string | null = null
    let ownsSession = false
    try {
      let requestedWorkspace: WorkspaceReadRequest = documentQuery ? {
        domain: 'document', answer_contract: 'list', read_mode: 'enumeration',
        document_filters: { status: 'all' }, count: documentQuery.input.count,
        document_cursor: documentQuery.input.cursor,
      } : workspaceQuery?.workspace ?? ctx.parsed.data as WorkspaceReadRequest
      const { page: _brokerPage, ...sourceWorkspaceRead } = requestedWorkspace as WorkspaceReadRequest & { page?: unknown }
      requestedWorkspace = sourceWorkspaceRead as WorkspaceReadRequest
      if (requestedWorkspace.domain === 'knowledge') {
        const variantBRead = variantBKnowledgeGate(ctx, { question: requestedWorkspace.question, limit: requestedWorkspace.count })
        if (variantBRead) return resultPayloadString({ ...variantBRead, variant_b_on_demand_gate: true })
      }
      // Completion extent belongs to the wrapper/Broker, never the source selector/cursor binding.
      // The original canonical tool payload still carries PRIMARY's declaration for the loop.
      let coverageGoal: 'bounded' | 'sufficient' | 'exhaustive' = 'bounded'
      if (requestedWorkspace.domain === 'document' || requestedWorkspace.domain === 'email' || requestedWorkspace.domain === 'contact') {
        const { coverage_goal, ...sourceWorkspace } = requestedWorkspace
        coverageGoal = coverage_goal ?? 'bounded'
        requestedWorkspace = sourceWorkspace
      }
      if (requestedWorkspace.domain === 'knowledge') {
        const cursor = resolveKnowledgePageCursor(getReferenceStore(ctx.input), {
          tenantId: ctx.input.tenantId, actorId: ctx.input.userId, runId: ctx.input.runtime?.runId,
        }, requestedWorkspace.knowledge_cursor)
        if (cursor.kind === 'unavailable') return validationError('knowledge_cursor: received an unavailable receipt reference; expected a receipt issued to this actor in this run or its exact original read_adapter_meta.continuation.token.')
        if (cursor.kind === 'resolved') requestedWorkspace = { ...requestedWorkspace, knowledge_cursor: cursor.token }
      }
      // Unspecified answer contracts retain the previous domain defaults.
      const domainDefault = requestedWorkspace.domain === 'email' ? 25
        : ['contact', 'initiative', 'company', 'chat'].includes(requestedWorkspace.domain) ? 10
        : requestedWorkspace.domain === 'activity' ? 5 : requestedWorkspace.domain === 'board' ? 20 : 3
      // The context readers run once per source page, so all events of the window belong on one page.
      const defaultCount = requestedWorkspace.domain === 'calendar' && requestedWorkspace.filters?.intent === 'preparation' ? CALENDAR_READ_EVENT_CEILING
        : requestedWorkspace.domain === 'lagebild' ? 1 : requestedWorkspace.answer_contract === 'fact' ? 3
        : ['list', 'aggregate', 'relationship'].includes(requestedWorkspace.answer_contract) ? 25 : domainDefault
      // Knowledge owns its byte-sized windows. Preserve omission in both modes so its adapter
      // can distinguish a caller's explicit count from a shared interpretive default.
      const knowledgeRead = requestedWorkspace.domain === 'knowledge'
      const inventoryRead = requestedWorkspace.domain === 'document' && requestedWorkspace.document_projection === 'filename_inventory'
      if (inventoryRead && requestedWorkspace.inventory_page_size !== undefined && requestedWorkspace.count !== undefined &&
          requestedWorkspace.inventory_page_size !== requestedWorkspace.count) {
        return validationError('inventory_page_size must equal count when both are supplied.')
      }
      let relativeCalendarTimeZone: string | undefined
      // The public Zod input also accepts the relative member; WorkspaceReadRequest stays the
      // existing broker contract and receives only resolved ISO boundaries below.
      const relativeCalendarDays = requestedWorkspace.domain === 'calendar'
        ? (requestedWorkspace.time_range as unknown as { calendar_days?: number } | undefined)?.calendar_days
        : undefined
      if (relativeCalendarDays !== undefined) {
        const sentAt = ctx.input.runtime?.chatSourceSentAt
        if (typeof sentAt !== 'string' || !Number.isFinite(Date.parse(sentAt))) {
          return validationError('calendar_days requires the stored send time of the current user message.')
        }
        relativeCalendarTimeZone = await timeWorkspaceReadAwait(ctx, 'executor.workspace.timezone_ms', () => resolveToolResultTimeZone(ctx))
        const first = localDate(sentAt, relativeCalendarTimeZone)
        const next = new Date(`${first}T00:00:00.000Z`)
        next.setUTCDate(next.getUTCDate() + relativeCalendarDays)
        if (!Number.isFinite(next.getTime())) return validationError('calendar_days is outside the supported date range.')
        const endDate = next.toISOString().slice(0, 10)
        requestedWorkspace = { ...requestedWorkspace, time_range: {
          start: dayStartInstant(first, relativeCalendarTimeZone),
          end: dayStartInstant(endDate, relativeCalendarTimeZone),
        } }
      }
      let workspace = { ...requestedWorkspace, count: requestedWorkspace.count ?? (inventoryRead
        ? requestedWorkspace.inventory_page_size ?? DOCUMENT_INVENTORY_PAGE_SIZE
        : knowledgeRead ? undefined : defaultCount) }
      if (workspace.domain === 'chat' && (workspace.read_mode === 'transcript' || workspace.read_mode === 'run_summary') && isChatPath(workspace.record_ref)) {
        const ref = resolveChatPath(getReferenceStore(ctx.input), ctx.input, workspace.record_ref)
        if (!ref) return validationError(UNKNOWN_CHAT_PATH)
        workspace = { ...workspace, record_ref: ref }
      }
      let expectedDocumentVersionId: string | undefined
      if (workspace.domain === 'document') {
        const document = resolveDocumentReadReference(ctx.input, workspace.record_ref)
        if (document.kind === 'unavailable') return validationError(
          'Dieser Dateiverweis ist in diesem Lauf nicht mehr verfügbar. Lies dieselbe Dateiauswahl erneut und verwende den neu ausgegebenen Dateiverweis.')
        if (document.kind === 'resolved') {
          expectedDocumentVersionId = document.entry.assetVersionId
          // The canonical detail query verifies this server-owned version pin atomically with access.
          workspace = { ...workspace, record_ref: document.entry.assetRef }
        }
        const page = resolveDocumentPageCursor(ctx.input, workspace.document_cursor, workspace)
        if (page.kind === 'unavailable') return validationError(
          'Diese Dateifortsetzung ist für diesen Lauf oder diese Auswahl nicht mehr verfügbar. Lies dieselbe Dateiauswahl erneut und verwende ihre neue Fortsetzung unverändert.')
        if (page.kind === 'resolved') workspace = { ...workspace, document_cursor: page.token }
      }
      const inventoryTimeZone = inventoryRead ? await timeWorkspaceReadAwait(ctx, 'executor.workspace.inventory_timezone_ms', () => resolveToolResultTimeZone(ctx)) : undefined
      const refusal = workspace.domain === 'email' ? await timeStepAwait('executor.private_mail_gate_ms', () => workspaceDomainRefusal(ctx, 'email')) : null
      if (refusal) return policyDeniedError(refusal)
      // The context beside calendar events and the overview of a person come from other domains. Each part passes the barrier of a direct read of
      // its domain. Where that is closed, the rest stays and this one is left out, with its reason.
      const contextAccess = readsOtherDomains(workspace)
        ? await timeStepAwait('executor.calendar_context_gate_ms', async () => ({
            mail: await workspaceDomainRefusal(ctx, 'email') ?? true, note: await workspaceDomainRefusal(ctx, 'note') ?? true,
            knowledge: await workspaceDomainRefusal(ctx, 'knowledge') ?? true, task: await workspaceDomainRefusal(ctx, 'task') ?? true,
          } as const))
        : workspace.domain === 'calendar' || workspace.domain === 'lagebild'
          ? { mail: await workspaceDomainRefusal(ctx, 'email') ?? true } as const
          : undefined
      const documentMailAccessDisabled = (workspace.domain === 'document' || workspace.domain === 'current_state' && contextAccess !== undefined) &&
        await timeStepAwait('executor.document_mail_gate_ms', () => isChatThreadTenantVisible(ctx))
      /*
       * The intent is constructed here, server-side, and the model never sees these fields. It
       * chose the domain, the contract and the filters; the capability id, entity, mode, result
       * level are routing. Email/document coverage_goal preserves PRIMARY's declared completion extent;
       * omission retains bounded behavior. Run, trace, session, replay, cancellation
       * and event transport stay exactly where they were - this is disclosure packaging, not a
       * second read path.
       */
      const intent = {
        operation: 'read',
        capability_id: WORKSPACE_READ_CAPABILITY_ID,
        entity: 'workspace',
        mode: 'read',
        result_level: 'preview',
        coverage_goal: coverageGoal,
        workspace,
        question: workspace.question,
        count: workspace.count,
        ...(workspace.domain === 'knowledge' && ctx.input.runtime?.openWorkChatThreadId
          ? { open_work_chat_thread_id: ctx.input.runtime.openWorkChatThreadId } : {}),
        ...(inventoryTimeZone ? { document_result_time_zone: inventoryTimeZone } : {}),
        ...(expectedDocumentVersionId ? { document_expected_version_id: expectedDocumentVersionId } : {}),
        ...(documentMailAccessDisabled ? { document_mail_access_disabled: true } : {}),
        ...(contextAccess ? { calendar_context_access: contextAccess } : {}),
        ...(documentQuery ? { document_data_query: documentQuery.input.dataQuery } : {}),
        ...(sdkCollectionRead ? { sdk_collection_read: sdkCollectionRead } : {}),
      }
      const bootstrap = await timeWorkspaceReadAwait(ctx, 'broker.session_ms', () => ensureSemanticReadSession({ ctx, intent }))
      sessionId = bootstrap.sessionId
      ownsSession = bootstrap.owned

      // Core-formatted `<key>_local` labels next to each UTC instant; the model never converts zones.
      const localTimeZone = inventoryTimeZone ?? relativeCalendarTimeZone ?? await timeWorkspaceReadAwait(ctx, 'executor.workspace.timezone_ms', () => resolveToolResultTimeZone(ctx))
      const { runtime, tenantId, userId } = ctx.input
      const ownerMailRead = runtime?.readSurface === 'chat' && runtime.chatTurnId && userId
      const sentParticipant = !dataQueryCount && workspace.domain === 'email' && workspace.answer_contract === 'list' &&
        (workspace.read_mode === undefined || workspace.read_mode === 'list') && workspace.direction === 'outbound' &&
        workspace.participants?.length === 1 ? workspace.participants[0] : undefined
      const mailWritingContext = ownerMailRead && userId &&
        sentParticipant?.role === 'recipient' && sentParticipant.email
        ? { recipient: normalizeMailComposeRecipient(sentParticipant.email),
            ...await loadChatMailWritingContext({ tenantId, userId }, ctx.db).catch(() => ({
              status: 'unavailable', reason: 'The current Mail writing preferences could not be read.',
            })) }
        : undefined
      const formatDocumentQuery = (output: Awaited<ReturnType<ToolBrokerService['read']>>) => {
        if (!documentQuery) throw new Error('Document query is required')
        const visible = brokerModelView(output)
        const meta = visible.result.read_adapter_meta
        if (!meta) return null
        if (documentQuery.continuing && output.result.intent?.count) documentQuery.applied.page = { size: output.result.intent.count }
        const documentResult = documentDataQueryResult(documentQuery, {
          records: visible.result.records as Record<string, unknown>[], meta,
        })
        return {
          ...documentResult,
          ...(dataQueryAll || sdkCollectionRead
            ? {
                ...dataQuerySummary(output, documentResult, dataQueryCount, false, false,
                  documentQuery.input.dataQuery?.text === undefined,
                  sdkCollectionRead ? { resumed: Boolean(ctx.input.runtime?.dataQueryResumeId) } : undefined),
                requested: { ...documentResult.requested, page: dataQueryPayload?.page, ...(dataQueryCount ? { select: 'count' } : {}) },
              }
            : output.paging?.next_cursor ? { nextCursor: output.paging.next_cursor } : {}),
          ...('delivery_scope' in visible ? { delivery_scope: visible.delivery_scope } : {}),
          ...('not_selected' in visible ? { not_selected: visible.not_selected } : {}),
          ...('paging_facts' in visible ? { paging_facts: visible.paging_facts } : {}),
          ...(!dataQueryCount && 'page_metadata' in visible.result ? { page_metadata: visible.result.page_metadata } : {}),
          ...(sdkBudget ? { provenance: visible.result.provenance } : {}),
          receipt: { id: visible.broker_run_id },
        }
      }
      const formatOutput = (raw: Awaited<ReturnType<ToolBrokerService['read']>>) => {
        const output = brokerModelView(raw)
        if (workspaceQuery?.continuing && output.result.intent?.count) workspaceQuery.applied.page = { size: output.result.intent.count }
        const localized = withLocalTimeFields(output, localTimeZone)
        const lagebildQuery = workspaceQuery?.workspace.domain === 'lagebild'
        const exhaustedLagebildPage = lagebildQuery && workspaceQuery.continuing &&
          raw.paging?.read_pages === 0 && raw.paging.has_more === false && output.result.records.length === 0
        const delivery = {
          tool_broker_session_id: sessionId,
          ...(mailWritingContext ? { mail_writing_context: mailWritingContext } : {}),
        }
        const formatted = stripToolBrokerPagingForModel(workspaceQuery ? {
        ...workspaceDataQueryResult(workspaceQuery, lagebildQuery
          ? formatLagebildQuerySources(localized.result, exhaustedLagebildPage)
          : localized.result),
        ...('delivery_scope' in output ? { delivery_scope: output.delivery_scope } : {}),
        ...('not_selected' in output ? { not_selected: output.not_selected } : {}),
        ...('paging_facts' in output ? { paging_facts: output.paging_facts } : {}),
        ...(exhaustedLagebildPage && 'paging_notice' in output ? { paging_notice: output.paging_notice } : {}),
        ...('page_metadata' in output.result ? { page_metadata: output.result.page_metadata } : {}),
        receipt: { id: output.broker_run_id },
        ...delivery,
      } : ({
        ...localized,
        ...(ownerMailRead && output.result.read_adapter_meta?.query_shape === 'email.message_detail' ? {
          result: { ...localized.result, records: localized.result.records.map(withMailAttachmentTextStatus) },
        } : {}),
        ...delivery,
        ...(workspace.domain === 'document' && !documentQuery ? {
          query_contract: {
            tool: 'get_my_capabilities',
            arguments: { include_schemas: true, tool_names: ['workspace_read'] },
            description: 'For structured document filtering, load this contract before continuing the search. It exposes execute operation data.query with exact MIME, created_at and text filters applied before paging, and explicit unreadable gaps. The contract is returned on demand; the current legacy read remains valid.',
          },
        } : {}),
      }))
        if (workspaceQuery && dataQueryCount && formatted && typeof formatted === 'object') {
          const { records: _records, page_metadata: _pages, ...rest } = formatted as Record<string, unknown>
          return { ...rest, records: [] }
        }
        return formatted
      }
      // Preserve the whole stored snapshot; indentation alone must not spend its result budget.
      const exactReadResult = workspace.domain === 'knowledge' && typeof workspace.record_ref === 'string' &&
        parseChatResultReference(workspace.record_ref) !== null
      const emailReferenceList = workspace.domain === 'email' &&
        (workspace.record_refs !== undefined || workspace.thread_refs !== undefined)
      const serializeOutput = (output: Awaited<ReturnType<ToolBrokerService['read']>>) => {
        const formatted = formatOutput(output)
        if (workspaceQuery || workspace.domain === 'lagebild' || exactReadResult ||
            output.result.read_adapter_meta?.query_shape === 'email.participant_open_threads') {
          return JSON.stringify(formatted)
        }
        const pretty = resultPayloadString(formatted)
        // A page spends the result budget on its fields, not on indentation. Otherwise a page that has
        // room left counts as full and the rest of a short window moves to a second read.
        return (emailReferenceList || workspace.domain !== 'email') && Buffer.byteLength(pretty, 'utf8') > metadataMap.workspace_read.max_result_bytes
          ? JSON.stringify(formatted) : pretty
      }

      const queryResponse = (output: Awaited<ReturnType<ToolBrokerService['read']>>, serialized: string) => {
        const result = JSON.parse(serialized) as Record<string, unknown>
        if (!dataQueryAll && !sdkCollectionRead) return { ...result, nextCursor: output.paging?.next_cursor }
        return {
          ...result,
          ...dataQuerySummary(output, result, dataQueryCount, workspaceQuery?.partial,
            workspaceQuery?.workspace.domain === 'task' && workspaceQuery.workspace.read_mode === 'open_enumeration',
            false, sdkCollectionRead ? { resumed: Boolean(ctx.input.runtime?.dataQueryResumeId) } : undefined),
          requested: { ...(result.requested as Record<string, unknown>), page: dataQueryPayload?.page,
            ...(dataQueryCount ? { select: 'count' } : {}) },
        }
      }

      const sdkPage = (output: Awaited<ReturnType<ToolBrokerService['read']>>, serialized?: string) => {
        if (documentQuery) {
          const result = formatDocumentQuery(output)
          if (!result) return { error_code: 'DATA_QUERY_RESULT_UNAVAILABLE', message: 'The canonical reader returned no authorized document page.' }
          return {
            ...(stripToolBrokerPagingForModel(result) as Record<string, unknown>),
            nextCursor: output.paging?.next_cursor ?? null,
          }
        }
        if (workspaceQuery) return queryResponse(output, serialized ?? serializeOutput(output))
        const localized = withLocalTimeFields(brokerModelView(output), localTimeZone)
        return { ...sdkNativeReadPage(output, localized, Boolean(ctx.input.runtime?.dataQueryResumeId)),
          tool_broker_session_id: sessionId }
      }

      sdkBudget?.signal.throwIfAborted()
      const surface = ctx.input.runtime?.readSurface ?? 'chat'
      const brokerPagesEmail = workspace.domain === 'email' && Boolean(ctx.input.userId && ctx.input.runtime?.runId && sessionId &&
        (surface === 'task' || surface === 'chat' && ctx.input.runtime?.chatThreadId))
      // In the chat a calendar page is read as short text, not as its stored fields. What counts is the text.
      const agendaPage = workspace.domain === 'calendar' && surface === 'chat' && !workspaceQuery && !sdkBudget
      const service = new ToolBrokerService(ctx.db as any)
      const readBrokerOnce = () => service.read({
        tenantId: ctx.input.tenantId,
        requestedBy: ctx.input.userId ?? null,
        agentSessionId: ctx.input.runtime?.sessionId ?? null,
        agentSessionRunId: ctx.input.runtime?.runId ?? null,
        toolBrokerRunConstants: ctx.input.runtime?.toolBrokerRunConstants,
        toolBrokerSessionId: sessionId,
        capabilityGraphSnapshotId: ctx.input.runtime?.capabilityGraphSnapshotId ?? null,
        surface,
        intent: intent as any,
        chatThreadId: ctx.input.runtime?.chatThreadId ?? null,
        dataQueryAll, dataQueryCount, dataQueryResumeId: ctx.input.runtime?.dataQueryResumeId,
        ...(sdkBudget ? {
          signal: sdkBudget.signal,
          reserveSdkResult: candidate => sdkBudget.reserve(sdkPage(candidate)),
        } : {}),
        ...(dataQueryDeadline ? { dataQueryDeadline } : {}),
        workspaceResultFits: (candidate) => {
          if (dataQueryCount) return true
          if (agendaPage) {
            const stored = JSON.stringify(formatOutput(candidate))
            const text = agendaMarkdown(JSON.parse(stored).result)
            if (text !== undefined) return Buffer.byteLength(text, 'utf8') <= metadataMap.workspace_read.max_result_bytes &&
              Buffer.byteLength(stored, 'utf8') <= CANONICAL_AGENT_STEP_RESULT_MAX_BYTES - TOOL_BROKER_RUN_RESULT_MAX_BYTES
          }
          const { model_view: _privateView, ...canonical } = candidate as typeof candidate & { model_view?: unknown }
          const pagingEnvelope = dataQueryAll ? Buffer.byteLength(JSON.stringify({ completeness: 'partial', reason: 'byte_limit', nextCursor: '00000000-0000-4000-8000-000000000000' }), 'utf8') : 0
          const delivery = brokerPagesEmail && !candidate.model_view ? projectEmailPagingForByteFit(candidate) : candidate
          return Math.max(Buffer.byteLength(JSON.stringify(canonical), 'utf8'),
            Buffer.byteLength(serializeOutput(delivery), 'utf8')) + pagingEnvelope <= metadataMap.workspace_read.max_result_bytes
        },
        requestQuestion: workspace.question,
        requestAgentId: ctx.input.agentId,
        pageNext: (ctx.parsed.data as { page?: unknown }).page === 'next',
        onProgress: ctx.input.progress,
        shouldCancel: async () => {
          try {
            await ctx.input.runtime?.throwIfStopped?.()
            return false
          } catch {
            return true
          }
        },
      })
      const output = await timeWorkspaceReadAwait(ctx, 'executor.workspace.broker_read_ms', () =>
        workspace.domain === 'email' ? withEmailMailboxFactsScope(readBrokerOnce) : readBrokerOnce())

      sdkBudget?.signal.throwIfAborted()
      if (knowledgeRead) rememberKnowledgePageCursor(ctx.input, output)
      if (workspace.domain === 'document') rememberDocumentReadReferences(ctx.input, output, workspace)
      markStepTiming('executor.workspace.serialize_started_offset_ms')
      const serialized = serializeOutput(output)
      const sdkResponse = sdkBudget ? sdkPage(output, serialized) : undefined
      if (sdkResponse && !sdkBudget?.reserve(sdkResponse, workspace.domain === 'chat' ? transcriptPosition(output.result) : undefined))
        throw new JavaScriptReadLimitError(output.paging?.read_pages === 0 ? output.paging.next_cursor : undefined)
      markStepTiming('executor.workspace.serialize_finished_offset_ms')
      markStepTiming('executor.workspace.remember_sources_started_offset_ms')
      // Indentation is not content. A page that is delivered whole must keep its sources, or its
      // entries lose their numbers, their cards and the paths that open them.
      const fits = (text: string) => Buffer.byteLength(text, 'utf8') <= metadataMap.workspace_read.max_result_bytes
      // Every path this read can show must open, also from a program page, which the program's own budget holds
      // and which may be larger than a direct answer. A path only selects: opening it checks the rights again.
      if (workspace.domain === 'chat') rememberChatPaths(getReferenceStore(ctx.input), ctx.input, output.result)
      // A chat page a program received is delivered too: every conversation it lists can be cited.
      if (sdkResponse && workspace.domain === 'chat' || fits(serialized) || workspace.domain === 'lagebild' || agendaPage || workspace.domain !== 'email' && fits(JSON.stringify(JSON.parse(serialized)))) {
        for (const source of workspaceReadRecordSources(output, localTimeZone)) {
          rememberWorkspaceSource(ctx.input, source)
        }
      } else if (workspace.domain === 'email') {
        // The pager measures this serializer. Late deadline/recovery metadata must never turn
        // an otherwise valid page into an opaque JSON prefix or expose its advanced cursor.
        return upstreamUnavailableError(
          'EMAIL_RESULT_ENVELOPE_BUDGET_EXCEEDED: post-read metadata exceeded the email output contract; no records or advanced cursor were delivered.',
          { measured_bytes: Buffer.byteLength(serialized, 'utf8'), max_result_bytes: metadataMap.workspace_read.max_result_bytes },
          { strategy: 'report_incomplete_read', example: { instruction: 'Report that this read could not deliver a valid page. Do not treat it as empty or continue from an undelivered page.' } }
        )
      }
      markStepTiming('executor.workspace.remember_sources_finished_offset_ms')
      const mailbox = output.result.read_adapter_meta?.mailbox_status
      const lag = output.result.read_adapter_meta?.index_lag
      const waiting = lag?.status === 'pending' ? lag.source_count ?? 0 : 0
      if (workspace.domain === 'email' && (mailbox || waiting > 0)) ctx.input.runtime?.recordMailboxStatus?.({
        ...mailbox ?? { active: 0, inactive: 0, sync_unavailable: 0, no_recorded_sync: 0 },
        ...(waiting > 0 ? { waiting, waiting_since: lag!.oldest_pending_at } : {}),
      })
      if (sdkResponse || documentQuery) {
        // Inspect the original authorized page before its explicitly selected model projection.
        await recordForeignContentTaint(ctx.input, serialized, ctx.db)
        sdkBudget?.signal.throwIfAborted()
        if (sdkResponse) return JSON.stringify(sdkResponse)
        const documentResult = formatDocumentQuery(output)
        return documentResult ? resultPayloadString(documentResult)
          : validationError('DATA_QUERY_RESULT_UNAVAILABLE: the canonical reader returned no authorized page metadata; no completeness claim can be made.')
      }
      if (workspaceQuery) {
        await recordForeignContentTaint(ctx.input, serialized, ctx.db)
        sdkBudget?.signal.throwIfAborted()
        if (dataQueryAll || sdkCollectionRead || output.paging?.next_cursor)
          return JSON.stringify(queryResponse(output, serialized))
      }
      return serialized
    } catch (error) {
      if (!(error instanceof ToolBrokerError)) throw error
      await releaseUnlinkedSemanticReadSession({
        ctx,
        sessionId,
        owned: ownsSession,
        error,
      })
      return formatToolBrokerError(error)
    }
  }

  if (ctx.input.toolName !== 'connected_system_read') return null

  const parsedIntent = ctx.parsed.data as EvidenceResearchToolBrokerPayload
  const sdkDeal = parsedIntent.capability_id === 'crm.deal.search' || parsedIntent.capability_id === 'crm.deal.read'
  const sdkDealRead = sdkDeal ? ctx.input.runtime?.sdkCollectionRead : undefined
  const sdkDealBudget = sdkDealRead ? ctx.input.runtime?.sdkCollectionBudget : undefined
  sdkDealBudget?.signal.throwIfAborted()
  if (parsedIntent.capability_id === EVIDENCE_RESEARCH_CAPABILITY_ID) {
    return executeEvidenceResearchRead(ctx, parsedIntent)
  }

  if (parsedIntent.capability_id === 'sara.youtube.transcript') {
    const { executeYouTubeTool } = await import('../../../../youtube/host/BrokerTool')
    let toolBrokerSessionId: string | null = null
    const youtubeSession: { current: { sessionId: string; owned: boolean } | null } = {
      current: null,
    }
    const youtubeResult = await executeYouTubeTool(ctx, async () => {
      const session = await ensureSemanticReadSession({ ctx, intent: parsedIntent })
      youtubeSession.current = session
      toolBrokerSessionId = session.sessionId
      return session
    })
    if (youtubeResult.status === 'failed' && youtubeSession.current?.owned) {
      await releaseUnlinkedSemanticReadSession({
        ctx,
        sessionId: youtubeSession.current.sessionId,
        owned: true,
        error: new ToolBrokerError({
          code: 'PROVIDER_REQUEST_FAILED',
          message: 'YouTube execution failed before a durable run was linked.',
          retryable: false,
          provider: 'sara',
          entity: 'video',
        }),
      })
    }
    return resultPayloadString({
      ...youtubeResult,
      ...(toolBrokerSessionId ? { tool_broker_session_id: toolBrokerSessionId } : {}),
    })
  }

  let toolBrokerSessionId: string | null = null
  let ownsToolBrokerSession = false
  try {
    const parsedIntent = ctx.parsed.data as Record<string, unknown>
    if (isSaraProviderEmailReadIntent(parsedIntent) && (await isChatThreadTenantVisible(ctx))) {
      return policyDeniedError(MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE)
    }
    const requestedCoverageGoal = parsedIntent.coverage_goal
    // coverage_goal is model-owned semantic intent, not a server-owned argument.
    // I8 makes strip-and-inject one paired mechanism: an argument the tool
    // schema advertises and the model supplies is honoured as supplied. Until
    // 2026-08-20 a non-exhaustive goal was silently replaced by 'exhaustive'
    // unless the model also set coverage_goal_explicit, so the model reasoned
    // and reported about a narrow read while an exhaustive one ran for minutes.
    // The breadth norm now lives where a norm belongs: the schema and the chat
    // manifest tell the model exhaustive is the default, and omitting the
    // argument still yields exhaustive. coverage_goal_explicit remains a
    // recorded signal and never overrides the supplied coverage_goal.
    const effectiveCoverageGoal =
      requestedCoverageGoal === 'exhaustive' ||
      requestedCoverageGoal === 'sufficient' ||
      requestedCoverageGoal === 'bounded'
        ? requestedCoverageGoal
        : parsedIntent.mode === 'search'
          ? 'exhaustive'
          : 'bounded'
    const { page: requestedPage, ...sourceIntent } = parsedIntent
    const semanticIntent: Record<string, unknown> = {
      ...sourceIntent,
      coverage_goal: effectiveCoverageGoal,
      ...(sdkDealRead ? { sdk_collection_read: sdkDealRead } : {}),
    }
    if (semanticIntent.capability_id === SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID) {
      const page = resolveDocumentPageCursor(ctx.input, semanticIntent.document_cursor, semanticIntent)
      if (page.kind === 'unavailable') return validationError(
        'Diese Dateifortsetzung ist für diesen Lauf nicht mehr verfügbar. Lies dieselbe Dateiauswahl erneut und verwende ihre neue Fortsetzung unverändert.')
      if (page.kind === 'resolved') semanticIntent.document_cursor = page.token
    }
    const terminalFailure = await currentTurnTerminalSourceFailure(ctx, semanticIntent)
    if (terminalFailure) return terminalFailure
    const sessionBootstrap = await ensureSemanticReadSession({
      ctx,
      intent: semanticIntent,
    })
    toolBrokerSessionId = sessionBootstrap.sessionId
    ownsToolBrokerSession = sessionBootstrap.owned

    if (!isInternalToolBrokerReadIntent(semanticIntent)) {
      const readiness = await getToolBrokerConnectorReadiness(ctx.db as any)
      if (!readiness.ready) {
        throw new ToolBrokerError({
          code: readiness.feature_enabled ? 'CONNECTOR_UNAVAILABLE' : 'TOOL_DISABLED',
          message: readiness.feature_enabled
            ? 'Semantic connector reads are not ready in this runtime.'
            : 'Semantic connector reads are disabled in this runtime.',
          retryable: false,
          safe_details: { readiness },
        })
      }
    }

    const service = new ToolBrokerService(ctx.db as any)
    const brokerReadInput = {
      tenantId: ctx.input.tenantId,
      requestedBy: ctx.input.userId ?? null,
      agentSessionId: ctx.input.runtime?.sessionId ?? null,
      agentSessionRunId: ctx.input.runtime?.runId ?? null,
      toolBrokerRunConstants: ctx.input.runtime?.toolBrokerRunConstants,
      toolBrokerSessionId,
      capabilityGraphSnapshotId: ctx.input.runtime?.capabilityGraphSnapshotId ?? null,
      surface: ctx.input.runtime?.readSurface ?? 'chat',
      chatThreadId: ctx.input.runtime?.chatThreadId ?? null,
      intent: semanticIntent as any,
      pageNext: requestedPage === 'next',
      ...(sdkDealBudget ? {
        signal: sdkDealBudget.signal,
        dataQueryResumeId: ctx.input.runtime?.dataQueryResumeId,
        reserveSdkResult: (candidate: Awaited<ReturnType<ToolBrokerService['read']>>) =>
          sdkDealBudget.reserve(sdkNativeReadPage(candidate, brokerModelView(candidate), Boolean(ctx.input.runtime?.dataQueryResumeId))),
      } : {}),
      requestAgentId: ctx.input.agentId,
      requestQuestion: typeof semanticIntent.question === 'string' ? semanticIntent.question : undefined,
      workspaceResultFits: (candidate: Awaited<ReturnType<ToolBrokerService['read']>>) => {
        const { model_view: _privateView, ...canonical } = candidate as typeof candidate & { model_view?: unknown }
        if (semanticIntent.capability_id === MCP_READ_CAPABILITY_ID) {
          const toolResult = resultPayloadString({ ...canonical, tool_broker_session_id: toolBrokerSessionId })
          return Buffer.byteLength(JSON.stringify({ tool_result: toolResult }), 'utf8') <=
            CANONICAL_AGENT_STEP_RESULT_MAX_BYTES - TOOL_BROKER_RUN_RESULT_MAX_BYTES
        }
        return Buffer.byteLength(JSON.stringify(canonical), 'utf8') <= metadataMap.connected_system_read.max_result_bytes
      },
      onProgress: ctx.input.progress,
      shouldCancel: async () => {
        try {
          await ctx.input.runtime?.throwIfStopped?.()
          return false
        } catch {
          return true
        }
      },
    }
    const output =
      Array.isArray(semanticIntent.providers) && semanticIntent.providers.length > 1
        ? await service.readMany(brokerReadInput as any)
        : await service.read(brokerReadInput as any)

    const sdkResponse = sdkDealBudget && !('sources' in output)
      ? sdkNativeReadPage(output, brokerModelView(output), Boolean(ctx.input.runtime?.dataQueryResumeId)) : undefined
    sdkDealBudget?.signal.throwIfAborted()
    if (sdkResponse && !sdkDealBudget?.reserve(sdkResponse))
      throw new JavaScriptReadLimitError(!('sources' in output) && output.paging?.read_pages === 0 ? output.paging.next_cursor : undefined)
    if ('sources' in output) {
      for (const child of output.sources) {
        if (child.status !== 'success' || !child.output) continue
        if (child.output.capability?.id === SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID) {
          rememberDocumentReadReferences(ctx.input, child.output, semanticIntent)
        }
        rememberMocoInvoiceSources(ctx, child.output)
        if (child.output.capability?.id === 'sara.task.retrieval') {
          for (const source of taskReadRecordSources(child.output)) {
            rememberWorkspaceSource(ctx.input, source)
          }
        } else {
          for (const source of child.output.suggested_sources) {
            rememberWorkspaceSource(ctx.input, source as CanonicalAgentWorkspaceSourceReference)
          }
        }
        if (
          isPublicWebResearchIntent({
            ...semanticIntent,
            provider: child.provider,
            providers: undefined,
          })
        ) {
          rememberPublicWebSources(ctx, semanticIntent.mode, child.output.result)
        }
      }
    } else {
      if (output.capability?.id === SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID) {
        rememberDocumentReadReferences(ctx.input, output, semanticIntent)
      }
      rememberMocoInvoiceSources(ctx, output)
      if (output.capability?.id === 'sara.task.retrieval') {
        for (const source of taskReadRecordSources(output)) {
          rememberWorkspaceSource(ctx.input, source)
        }
      } else {
        for (const source of output.suggested_sources) {
          rememberWorkspaceSource(ctx.input, source as CanonicalAgentWorkspaceSourceReference)
        }
      }
    }
    if (!('sources' in output) && isPublicWebResearchIntent(semanticIntent)) {
      rememberPublicWebSources(ctx, semanticIntent.mode, output.result)
    }
    if (sdkResponse) return JSON.stringify(sdkResponse)
    const visible = 'sources' in output ? { ...output, sources: output.sources.map(source => ({
      ...source, ...(source.output ? { output: brokerModelView(source.output) } : {}),
    })) } : brokerModelView(output)
    return resultPayloadString(stripToolBrokerPagingForModel({
      ...visible,
      tool_broker_session_id: toolBrokerSessionId,
    }))
  } catch (error) {
    if (!(error instanceof ToolBrokerError)) throw error
    await releaseUnlinkedSemanticReadSession({
      ctx,
      sessionId: toolBrokerSessionId,
      owned: ownsToolBrokerSession,
      error,
    })
    const failure = brokerSearchProviderFailure(error.safe_details)
    if (failure && ctx.input.runtime?.chatThreadId) {
      await persistSearchProviderFailureNotice(failure, {
        db: ctx.db,
        threadId: ctx.input.runtime.chatThreadId,
        sessionId: ctx.input.runtime.sessionId,
        runId: ctx.input.runtime.runId,
        turnId: ctx.input.runtime.chatTurnId,
      })
    }
    return formatToolBrokerError(error)
  }
}
