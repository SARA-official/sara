import { sql } from 'kysely'
import { agentSessionScope, getActiveRunToolSnapshot, getBoundChatRunToolSnapshot, getSettlingChatRunToolSnapshot, getCurrentKnowledgeWriteChatSource, getUnfinishedRunToolSnapshot, listCapabilityRunToolStepsPage } from '../../../../db/repositories/agentSession'
import { findWithheldKnowledgeSources } from '../../../../db/repositories/objectRef'
import { isQueuedChatMemoryWrite } from '../../runtime/chatToolWave'
import { isDataChangeContract } from '../../runtime/dataChangeProvenance'
import { agentWorkspaceCodeRunAllowed } from '../../runtime/agentWorkspaceRouting'
import { CATALOG_MESSAGES, projectExecuteOnlyOperation } from '../../catalog/capabilityCatalog'
import { loadCapabilityCatalog } from '../../catalog/loadCapabilityCatalog'
import { searchCapabilityCatalog } from '../../catalog/capabilityCatalogSearch'
import { projectModelMetadata } from '../../glossary/modelView'
import { PLANNER_REPORT_OWNER_TENANT_ID } from '../../../../services/PlannerReportService'
import { plannerReportCapabilityAvailability } from '../../../../toolbroker/writes/PlannerReportCapability'
import { metadataMap } from '../metadata'
import { compileProviderSafeJsonSchema, dataQuerySchema, DATA_CHANGE_NATIVE_TOOL_NAMES, CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES, loadsDataChange } from '../schemas'
import { getMyCapabilities } from '../../../../middleware/resolveTools'
import {
  CapabilityManifestCursorError,
  MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES,
  hashCapabilityGraphValue,
  openCapabilityManifestCursor,
  sealCapabilityManifestCursor,
  type CapabilityManifestCursorBinding,
  type CapabilityManifestCursorScope,
} from '../../../../toolbroker/capabilities/CapabilityGraphContracts'
import {
  applyRuntimeGateToManifest,
  applyCapabilityProbeReadinessToManifest,
  CapabilityGraphSnapshotService,
} from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { RuntimeCapabilitySelfAwarenessService } from '../../../../toolbroker/capabilities/RuntimeCapabilitySelfAwareness'
import {
  getCaseResearchReadiness,
  getMemoryFirewallReadiness,
  getOpportunityResearchReadiness,
  isToolBrokerConnectorReadFeatureEnabled,
  getToolBrokerBriefReadiness,
  getToolBrokerConnectorReadiness,
  getToolBrokerHarnessReadiness,
} from '../../../../toolbroker/runtime'
import { getCanonicalAgentToolGatedReason } from '../contracts'
import { findCanonicalAgentToolRegistryEntry, listCanonicalAgentToolRegistryEntries } from '../registry'
import { normalizeLegacyToolName } from '../legacy-tool-names'
import {
  CANONICAL_AGENT_CORE_TOOL_NAMES,
  buildCanonicalAgentToolCatalog,
} from '../surfaces/resolver'
import { resolveCanonicalAiEmployeeSourceTuple } from '../../../sourceAdapter'
import { resultPayloadString, validationError } from './errors'
import { briefly, usableMatches, withDataChangeEntry, withoutState } from '../../catalog/dataChangeEntry'
import { askedParts, loadAndSearch, searchPart } from './capabilityLoadAndSearch'
import { throwIfExecutorRuntimeStopped, type CanonicalAgentExecutorContext } from './shared'

interface CapabilityPayload {
  query?: string
  tool_names?: string[]
  include_schemas?: boolean
  include_connectors?: boolean
  include_unavailable?: boolean
  cursor?: string
  page?: 'next'
}

export const MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES = MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES

function record(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {}
}

function strings(value: unknown, limit = 8): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').slice(0, limit)
    : []
}

function capabilityInventoryStatus(
  manifest: Record<string, any> | null,
  graphAvailable: boolean
): 'complete' | 'partial' | 'unknown' {
  if (!graphAvailable || !Array.isArray(manifest?.capabilities)) return 'unknown'
  const disclosedIds = new Set(
    [
      ...manifest.capabilities,
      ...(Array.isArray(manifest.internal_capabilities) ? manifest.internal_capabilities : []),
    ]
      .map((capability: any) => capability?.id)
      .filter((id: unknown): id is string => typeof id === 'string')
  )
  const unresolvedNamedOnly = Array.isArray(
    manifest?.capability_disclosure?.named_only_capability_ids
  )
    ? manifest.capability_disclosure.named_only_capability_ids.some(
        (id: unknown) => typeof id === 'string' && !disclosedIds.has(id)
      )
    : false
  return manifest?.manifest_truncated === true ||
    manifest?.capability_surface_reduced === true ||
    unresolvedNamedOnly
    ? 'partial'
    : 'complete'
}

function compactSemanticCapabilities(
  connectorManifest: Record<string, any> | null,
  inventoryStatus: 'complete' | 'partial' | 'unknown'
) {
  const capabilities = [
    ...(Array.isArray(connectorManifest?.capabilities) ? connectorManifest.capabilities : []),
    ...(Array.isArray(connectorManifest?.internal_capabilities)
      ? connectorManifest.internal_capabilities
      : []),
  ]
  const compact = capabilities.map((capability: any) => {
    const resource = record(capability.resource)
    const modes = strings(capability.modes)
    const tool =
      typeof capability.tool === 'string' && capability.tool
        ? capability.tool
        : capability.id === 'sara.capability.directory'
          ? 'connected_system_operations_list'
          : 'connected_system_read'
    const readiness = record(capability.readiness)
    const coverage = record(capability.coverage)
    const rollout = record(capability.rollout)
    const effectiveRollout =
      typeof rollout.execution_allowed === 'boolean'
        ? {
            stage: typeof rollout.stage === 'string' ? rollout.stage : null,
            execution_allowed: rollout.execution_allowed,
            emergency_disabled: rollout.emergency_disabled === true,
            ...(typeof rollout.managed === 'boolean' ? { managed: rollout.managed } : {}),
            ...(typeof rollout.decision_id === 'string' || rollout.decision_id === null
              ? { decision_id: rollout.decision_id }
              : {}),
          }
        : null
    const coverageMeasurementStatus =
      coverage.measurement_status === 'measured' ||
      coverage.measurement_status === 'partial' ||
      coverage.measurement_status === 'undetermined'
        ? coverage.measurement_status
        : null
    const publicWebReadiness =
      capability.id === 'sara.web.research' &&
      readiness.label === 'Public Web Search' &&
      (readiness.probe_status === 'determined' || readiness.probe_status === 'undetermined') &&
      (readiness.decision === 'available' ||
        readiness.decision === 'unavailable' ||
        readiness.decision === 'available_unverified')
        ? {
            label: 'Public Web Search',
            probe_status: readiness.probe_status,
            decision: readiness.decision,
          }
        : null
    const available = Boolean(capability.available)
    return {
      id: capability.id,
      version: capability.version ?? null,
      provider: capability.provider ?? null,
      resource: resource.resource_key ?? resource.id ?? null,
      modes,
      source_modes: strings(capability.source_modes),
      available,
      unavailable_reason: capability.unavailable_reason ?? null,
      ...(publicWebReadiness
        ? { readiness: publicWebReadiness }
        : !readiness.probe_id &&
            !readiness.label &&
            (readiness.probe_status === 'determined' || readiness.probe_status === 'undetermined')
          ? { readiness: { probe_status: readiness.probe_status } }
          : {}),
      ...(coverageMeasurementStatus
        ? { coverage: { measurement_status: coverageMeasurementStatus } }
        : {}),
      ...(effectiveRollout ? { rollout: effectiveRollout } : {}),
      ...(available
        ? {
            invocation: {
              tool,
              capability_id: capability.id,
              capability_version: capability.version ?? null,
              modes,
            },
          }
        : {}),
    }
  })
  const omittedIds = [
    ...(Array.isArray(connectorManifest?.omitted_capability_ids)
      ? connectorManifest.omitted_capability_ids
      : []),
  ].filter((id): id is string => typeof id === 'string')
  return {
    inventory_status: inventoryStatus,
    inventory_scope: 'projected_capability_manifest',
    probe_readiness: Object.fromEntries(
      [
        ...((connectorManifest?.internal_capabilities as any[]) ?? []),
        connectorManifest?.opportunity_research,
        connectorManifest?.evidence_dossier_create,
        connectorManifest?.memory_firewall,
      ]
        .filter(
          (value) =>
            value && ['opportunity.research', 'case.research', 'memory.firewall'].includes(value.id)
        )
        .map((value) => [value.id, record(value.readiness)])
        .filter(
          ([, readiness]) =>
            readiness.probe_status === 'determined' || readiness.probe_status === 'undetermined'
        )
        .map(([id, readiness]) => [id, { probe_status: readiness.probe_status }])
    ),
    callable: compact.filter((capability: any) => capability.available),
    unavailable: compact.filter((capability: any) => !capability.available),
    omitted_count:
      inventoryStatus !== 'unknown'
        ? Number(connectorManifest?.omitted_capability_count ?? 0)
        : null,
    omitted_capability_ids: [...new Set(omittedIds)],
    named_only_capability_ids: Array.isArray(
      connectorManifest?.capability_disclosure?.named_only_capability_ids
    )
      ? connectorManifest.capability_disclosure.named_only_capability_ids.filter(
          (id: unknown): id is string => typeof id === 'string'
        )
      : [],
    how_to_request:
      typeof connectorManifest?.capability_disclosure?.how_to_request === 'string'
        ? connectorManifest.capability_disclosure.how_to_request
        : null,
    omitted_capability_ids_truncated: connectorManifest?.omitted_capability_ids_truncated === true,
    total_count: inventoryStatus !== 'unknown' ? compact.length : null,
  }
}

function normalizeUnavailableTools(values: Array<Record<string, any>>) {
  const unique = new Map<
    string,
    { tool_key: string; reason: string | null; message?: string; state: 'unavailable' }
  >()
  for (const value of values) {
    const toolKey = typeof value.tool_key === 'string' ? normalizeLegacyToolName(value.tool_key) : null
    if (!toolKey || unique.has(toolKey)) continue
    unique.set(toolKey, {
      tool_key: toolKey,
      reason: typeof value.reason === 'string' ? value.reason : null,
      ...(typeof value.message === 'string' ? { message: value.message } : {}),
      state: 'unavailable',
    })
  }
  const all = [...unique.values()].sort((left, right) =>
    left.tool_key.localeCompare(right.tool_key)
  )
  const reasonCounts = all.reduce<Record<string, number>>((counts, item) => {
    const reason = item.reason ?? 'unspecified'
    counts[reason] = (counts[reason] ?? 0) + 1
    return counts
  }, {})
  return {
    all,
    total_count: all.length,
    reason_counts: reasonCounts,
  }
}

function compactConnectorSummary(input: {
  requested: boolean
  manifest: Record<string, any> | null
  graphAvailable: boolean
  inventoryStatus: 'complete' | 'partial' | 'unknown'
  runtimeEnabled: boolean | null
  unavailableReason: string | null
}) {
  const inventoryStatus = input.inventoryStatus
  const capabilities = Array.isArray(input.manifest?.capabilities)
    ? input.manifest.capabilities
    : []
  return {
    requested: input.requested,
    available: Boolean(input.manifest) && input.manifest?.available !== false,
    graph_available: input.graphAvailable,
    snapshot_ref: input.manifest?.snapshot_ref ?? null,
    runtime_enabled: input.runtimeEnabled,
    unavailable_reason: input.unavailableReason,
    inventory_status: inventoryStatus,
    inventory_scope: 'projected_capability_manifest',
    capability_count: inventoryStatus !== 'unknown' ? capabilities.length : null,
    available_capability_count:
      inventoryStatus !== 'unknown'
        ? capabilities.filter((capability: any) => capability.available === true).length
        : null,
    detail_source: input.graphAvailable ? 'pinned_model_manifest_and_tool_broker_explore' : null,
  }
}

function payloadBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

type CapabilityPageItem =
  | { kind: 'available_tool'; value: Record<string, any> }
  | { kind: 'available_tool_description_fragment'; value: Record<string, any> }
  | { kind: 'available_tool_schema_fragment'; value: Record<string, any> }
  | { kind: 'unavailable_tool'; value: Record<string, any> }
  | { kind: 'semantic_callable'; value: Record<string, any> }
  | { kind: 'semantic_unavailable'; value: Record<string, any> }

interface CapabilityPageValues {
  availableTools: Array<Record<string, any>>
  availableToolDescriptionFragments: Array<Record<string, any>>
  availableToolSchemaFragments: Array<Record<string, any>>
  unavailableTools: Array<Record<string, any>>
  semanticCallable: Array<Record<string, any>>
  semanticUnavailable: Array<Record<string, any>>
}

const CAPABILITY_FRAGMENT_BYTES = 4 * 1024
const CAPABILITY_SCHEMA_FRAGMENT_INSTRUCTION =
  'Collect every fragment for this tool across get_my_capabilities pages, order by fragment_index, concatenate json_text without separators, then JSON.parse the complete text.'
const CAPABILITY_DESCRIPTION_FRAGMENT_INSTRUCTION =
  'Collect every description fragment for this tool across get_my_capabilities pages, order by fragment_index, and concatenate text without separators to recover the complete original description before executing.'

function splitUtf8Text(value: string, maxBytes: number): string[] {
  const fragments: string[] = []
  let current = ''
  let currentBytes = 0
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (current && currentBytes + characterBytes > maxBytes) {
      fragments.push(current)
      current = ''
      currentBytes = 0
    }
    current += character
    currentBytes += characterBytes
  }
  if (current || value.length === 0) fragments.push(current)
  return fragments
}

function pageAvailableTool(tool: Record<string, any>, compactDescription?: string): CapabilityPageItem[] {
  if (!tool.input_schema) return [{ kind: 'available_tool', value: tool }]
  const schemaText = JSON.stringify(tool.input_schema)
  const fragments = splitUtf8Text(schemaText, CAPABILITY_FRAGMENT_BYTES)
  const metadata = { ...tool }
  delete metadata.input_schema
  // Full descriptions can exceed the remaining page budget even when schemas are fragmented.
  // Keep the directory purpose here and deliver every original byte through the same cursor.
  const descriptionFragments = typeof tool.description === 'string' &&
    Buffer.byteLength(tool.description, 'utf8') > CAPABILITY_FRAGMENT_BYTES
    ? splitUtf8Text(tool.description, CAPABILITY_FRAGMENT_BYTES)
    : []
  if (descriptionFragments.length) {
    metadata.description = compactDescription ?? CAPABILITY_DESCRIPTION_FRAGMENT_INSTRUCTION
    metadata.description_delivery = {
      mode: 'paged_utf8_text',
      encoding: 'utf8-text',
      fragment_count: descriptionFragments.length,
      instruction: CAPABILITY_DESCRIPTION_FRAGMENT_INSTRUCTION,
    }
  }
  metadata.input_schema_delivery = {
    mode: 'paged_json_text',
    encoding: 'utf8-json-text',
    fragment_count: fragments.length,
    instruction: CAPABILITY_SCHEMA_FRAGMENT_INSTRUCTION,
  }
  return [
    { kind: 'available_tool', value: metadata },
    ...descriptionFragments.map((text, fragmentIndex) => ({
      kind: 'available_tool_description_fragment' as const,
      value: {
        tool_key: tool.key,
        encoding: 'utf8-text',
        fragment_index: fragmentIndex,
        fragment_count: descriptionFragments.length,
        text,
        instruction: CAPABILITY_DESCRIPTION_FRAGMENT_INSTRUCTION,
      },
    })),
    ...fragments.map((jsonText, fragmentIndex) => ({
      kind: 'available_tool_schema_fragment' as const,
      value: {
        tool_key: tool.key,
        encoding: 'utf8-json-text',
        fragment_index: fragmentIndex,
        fragment_count: fragments.length,
        json_text: jsonText,
        instruction: CAPABILITY_SCHEMA_FRAGMENT_INSTRUCTION,
      },
    })),
  ]
}

function splitCapabilityPageItems(items: CapabilityPageItem[]): CapabilityPageValues {
  const page: CapabilityPageValues = {
    availableTools: [],
    availableToolDescriptionFragments: [],
    availableToolSchemaFragments: [],
    unavailableTools: [],
    semanticCallable: [],
    semanticUnavailable: [],
  }
  for (const item of items) {
    if (item.kind === 'available_tool') page.availableTools.push(item.value)
    if (item.kind === 'available_tool_description_fragment') {
      page.availableToolDescriptionFragments.push(item.value)
    }
    if (item.kind === 'available_tool_schema_fragment') {
      page.availableToolSchemaFragments.push(item.value)
    }
    if (item.kind === 'unavailable_tool') page.unavailableTools.push(item.value)
    if (item.kind === 'semantic_callable') page.semanticCallable.push(item.value)
    if (item.kind === 'semantic_unavailable') page.semanticUnavailable.push(item.value)
  }
  return page
}

function paginateCapabilitySnapshot(input: {
  items: CapabilityPageItem[]
  start: number
  activationReceiptOnly?: boolean
  maxBytes?: number
  scope: CapabilityManifestCursorScope
  binding: CapabilityManifestCursorBinding
  render: (page: CapabilityPageValues, pagination: Record<string, any>) => Record<string, any>
}): Record<string, any> {
  const maxBytes = input.maxBytes ?? MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES
  if (
    !Number.isSafeInteger(input.start) ||
    input.start < 0 ||
    (input.items.length > 0 && input.start >= input.items.length) ||
    (input.items.length === 0 && input.start !== 0)
  ) {
    throw new CapabilityManifestCursorError('malformed')
  }

  const paginationThrough = (end: number) => {
    const hasMore = end < input.items.length
    const nextCursor = hasMore
      ? sealCapabilityManifestCursor({
          scope: input.scope,
          binding: input.binding,
          offset: end,
        })
      : null
    return {
      item_offset: input.start,
      item_count: end - input.start,
      total_item_count: input.items.length,
      has_more: hasMore,
      next_cursor: nextCursor,
      instruction: hasMore
        ? 'Repeat the same read with page next; omitted details are not unavailable.'
        : null,
    }
  }
  const renderThrough = (end: number) => {
    return input.render(
      splitCapabilityPageItems(input.items.slice(input.start, end)),
      paginationThrough(end)
    )
  }

  // Exact-name activation delivers selected exotic schemas as appended data next round. Do not
  // simultaneously replay those bodies as tool-output text. Nothing is discarded: the initial
  // receipt advertises the complete index and a cursor at offset zero for all response data.
  if (input.activationReceiptOnly) {
    const receipt = renderThrough(input.start)
    if (payloadBytes(receipt) > maxBytes) {
      throw new CapabilityManifestPageError(input.start)
    }
    return receipt
  }

  if (input.items.length === 0) {
    const empty = renderThrough(0)
    if (payloadBytes(empty) > maxBytes) {
      throw new Error('Model capability snapshot base exceeds its canonical byte budget.')
    }
    return empty
  }

  let accepted: Record<string, any> | null = null
  for (let end = input.start + 1; end <= input.items.length; end += 1) {
    const candidate = renderThrough(end)
    if (payloadBytes(candidate) > maxBytes) break
    accepted = candidate
  }
  if (!accepted) throw new CapabilityManifestPageError(input.start)
  return accepted
}

class CapabilityManifestPageError extends Error {
  constructor(readonly itemOffset: number) {
    super('One model capability inventory entry exceeds the canonical page byte budget.')
    this.name = 'CapabilityManifestPageError'
  }
}

type CurrentRunSurfaceSourceType = 'chat' | 'task' | 'chore'

interface PinnedRunToolSurface {
  status: 'pinned'
  sourceType: CurrentRunSurfaceSourceType
  chatToolSurface?: 'two_rail'
  codeRunAllowed: boolean
  sdkChat?: boolean
  availableToolKeys: string[]
  loadedToolKeys: string[]
  unavailableTools: Array<{ tool_key: string; reason: string; message?: string }>
}

interface UnknownRunToolSurface {
  status: 'unknown'
  reason:
    | 'chat_run_binding_incomplete'
    | 'chat_run_tool_surface_probe_failed'
    | 'chat_run_tool_surface_unavailable'
    | 'chat_run_tool_surface_snapshot_invalid'
    | 'current_run_binding_incomplete'
    | 'current_run_tool_surface_probe_failed'
    | 'current_run_tool_surface_unavailable'
    | 'current_run_source_binding_invalid'
    | 'current_run_source_unsupported'
    | 'current_run_tool_surface_snapshot_invalid'
    | 'presentation_completion_source_fenced'
    | 'knowledge_continuation_source_fenced'
    | 'knowledge_continuation_read_and_supplement_only'
    | 'knowledge_continuation_run_missing'
}

type RunToolSurfaceProbe = PinnedRunToolSurface | UnknownRunToolSurface

/** Reuse the current Chat actor, turn and source-message binding for SDK disclosure. */
export async function assertCurrentChatSdkRun(
  ctx: Pick<CanonicalAgentExecutorContext, 'db' | 'input'>
): Promise<void> {
  const { db, input } = ctx
  await throwIfExecutorRuntimeStopped(input)
  const { chatThreadId: threadId, chatTurnId: turnId, sessionId, runId, sourceMessageId } = input.runtime ?? {}
  const { tenantId, userId } = input
  if (!threadId || !turnId || !sessionId || !runId || !sourceMessageId || !userId)
    throw new Error('SDK_CHAT_RUN_UNAVAILABLE')
  const current = await getCurrentKnowledgeWriteChatSource(agentSessionScope(tenantId, db), {
    threadId, turnId, sessionId, runId, sourceMessageId, userId,
  })
  if (!current) throw new Error('SDK_CHAT_RUN_UNAVAILABLE')
  const policy = await findWithheldKnowledgeSources(db, tenantId, { threadId, turnId, sourceMessageId, userId }, 'assistant')
  if (policy.rows[0]?.withheld !== false) throw new Error('SDK_CHAT_RUN_UNAVAILABLE')
}

function parsePinnedRunToolSurface(
  snapshotValue: unknown,
  sourceType: CurrentRunSurfaceSourceType
): RunToolSurfaceProbe {
  const snapshot = record(snapshotValue)
  if (
    snapshot.schema !== 'canonical_agent_tool_scope_snapshot.v1' ||
    snapshot.source_type !== sourceType ||
    !Array.isArray(snapshot.tools) ||
    !Array.isArray(snapshot.withheld_tools)
  ) {
    return { status: 'unknown', reason: 'current_run_tool_surface_snapshot_invalid' }
  }

  const availableToolKeys: string[] = []
  const loadedToolKeysValue = snapshot.model_requested_native_schema_names
  if (loadedToolKeysValue !== undefined && !Array.isArray(loadedToolKeysValue)) {
    return { status: 'unknown', reason: 'current_run_tool_surface_snapshot_invalid' }
  }
  const loadedToolKeys = Array.isArray(loadedToolKeysValue)
    ? loadedToolKeysValue.map(name => typeof name === 'string' ? normalizeLegacyToolName(name) : name)
    : []
  if (
    loadedToolKeys.some((name: unknown) => typeof name !== 'string' || name.trim() === '') ||
    new Set(loadedToolKeys).size !== loadedToolKeys.length
  ) {
    return { status: 'unknown', reason: 'current_run_tool_surface_snapshot_invalid' }
  }
  const unavailableTools: PinnedRunToolSurface['unavailableTools'] = []
  const seen = new Set<string>()
  for (const value of snapshot.tools) {
    const tool = record(value)
    const name = typeof tool.name === 'string' ? normalizeLegacyToolName(tool.name) : null
    if (name === null || tool.status !== 'available' || seen.has(name)) {
      return { status: 'unknown', reason: 'current_run_tool_surface_snapshot_invalid' }
    }
    seen.add(name)
    availableToolKeys.push(name)
  }
  if (loadedToolKeys.some((name: string) => !seen.has(name))) {
    return { status: 'unknown', reason: 'current_run_tool_surface_snapshot_invalid' }
  }
  for (const value of snapshot.withheld_tools) {
    const tool = record(value)
    const name = typeof tool.name === 'string' ? normalizeLegacyToolName(tool.name) : null
    if (
      name === null ||
      tool.status !== 'withheld' ||
      typeof tool.reason !== 'string' ||
      seen.has(name)
    ) {
      return { status: 'unknown', reason: 'current_run_tool_surface_snapshot_invalid' }
    }
    seen.add(name)
    unavailableTools.push({ tool_key: name, reason: tool.reason,
      ...(typeof tool.message === 'string' ? { message: tool.message } : {}),
    })
  }

  return {
    status: 'pinned',
    sourceType,
    availableToolKeys,
    ...(snapshot.chat_tool_surface === 'two_rail' ? { chatToolSurface: 'two_rail' as const } : {}),
    sdkChat: sourceType === 'chat' && snapshot.sdk_chat === true,
    codeRunAllowed: sourceType === 'chat' && snapshot.sdk_chat === true ||
      agentWorkspaceCodeRunAllowed(snapshot.agentWorkspaceRoute, { tool_scope_snapshot_json: snapshot }),
    loadedToolKeys: loadedToolKeys as string[],
    unavailableTools,
  }
}

export async function loadPinnedRunToolSurface(
  ctx: Pick<CanonicalAgentExecutorContext, 'db' | 'input'>
): Promise<RunToolSurfaceProbe> {
  const runtime = ctx.input.runtime
  const requesterId = ctx.input.userId
  const hasChatBinding = Boolean(runtime?.chatThreadId || runtime?.chatTurnId)

  if (!runtime?.sessionId || !runtime.runId) {
    return { status: 'unknown', reason: 'current_run_binding_incomplete' }
  }

  if (hasChatBinding) {
    if (runtime.chatThreadId && !runtime.chatTurnId && requesterId) {
      const toolName = normalizeLegacyToolName(ctx.input.toolName)
      // A presentation completion is its own exact, leased wake authority, not a knowledge
      // continuation. Reuse the same fresh origin/job/member check the final writer uses.
      let presentationCompletion = false
      if (toolName === 'chat_message_create') {
        try {
          const { loadPresentationCompletionReply } = await import('./presentationCompletionReply')
          presentationCompletion = Boolean((await loadPresentationCompletionReply(ctx, {
            thread_id: runtime.chatThreadId,
          }))?.facts.length)
        } catch {
          return { status: 'unknown', reason: 'presentation_completion_source_fenced' }
        }
      }
      if (!presentationCompletion) {
        const { readChatKnowledgeContinuation } = await import('../../../../services/chat/ChatTurnLifecycleService')
        const source = await readChatKnowledgeContinuation(ctx.db, { tenantId: ctx.input.tenantId,
          sessionId: runtime.sessionId, runId: runtime.runId })
        if (!source || source.scope.thread_id !== runtime.chatThreadId || source.scope.requested_by_user_id !== requesterId ||
            source.turn.agent_id !== ctx.input.agentId) return { status: 'unknown', reason: 'knowledge_continuation_source_fenced' }
      }
      const metadata = metadataMap[toolName as keyof typeof metadataMap]
      if (toolName !== 'chat_message_create' && (!metadata || metadata.side_effects !== false || metadata.concurrency_class === 'mutation')) {
        return { status: 'unknown', reason: 'knowledge_continuation_read_and_supplement_only' }
      }
      const row = await getUnfinishedRunToolSnapshot(agentSessionScope(ctx.input.tenantId, ctx.db), { sessionId: runtime.sessionId, runId: runtime.runId })
      return row ? parsePinnedRunToolSurface(row.tool_scope_snapshot_json, 'chat')
        : { status: 'unknown', reason: presentationCompletion
          ? 'chat_run_tool_surface_unavailable' : 'knowledge_continuation_run_missing' }
    }
    if (!runtime.chatThreadId || !runtime.chatTurnId || !requesterId) {
      return { status: 'unknown', reason: 'chat_run_binding_incomplete' }
    }

    let row: { tool_scope_snapshot_json?: unknown } | undefined
    try {
      const settling = isQueuedChatMemoryWrite(ctx.input.toolName, runtime)
      // Before failure finalization the turn still owns its active run.
      const beforeFailure = settling && 'replySchemaFailed' in runtime && runtime.replySchemaFailed === true
      const getSnapshot = settling && !beforeFailure ? getSettlingChatRunToolSnapshot : getBoundChatRunToolSnapshot
      row = await getSnapshot(agentSessionScope(ctx.input.tenantId, ctx.db), {
        sessionId: runtime.sessionId, runId: runtime.runId, threadId: runtime.chatThreadId,
        turnId: runtime.chatTurnId, agentId: ctx.input.agentId, requesterId,
      })
    } catch {
      return { status: 'unknown', reason: 'chat_run_tool_surface_probe_failed' }
    }

    if (!row) return { status: 'unknown', reason: 'chat_run_tool_surface_unavailable' }
    const pinned = parsePinnedRunToolSurface(row.tool_scope_snapshot_json, 'chat')
    return pinned.status === 'unknown'
      ? { ...pinned, reason: 'chat_run_tool_surface_snapshot_invalid' }
      : pinned
  }

  let row:
    | {
        tool_scope_snapshot_json?: unknown
        session_type?: unknown
        source_entity_type?: unknown
        source_entity_id?: unknown
      }
    | undefined
  try {
    row = await getActiveRunToolSnapshot(agentSessionScope(ctx.input.tenantId, ctx.db), { sessionId: runtime.sessionId, runId: runtime.runId, agentId: ctx.input.agentId })
  } catch {
    return { status: 'unknown', reason: 'current_run_tool_surface_probe_failed' }
  }

  if (!row) return { status: 'unknown', reason: 'current_run_tool_surface_unavailable' }
  if (
    (row.session_type !== null &&
      row.session_type !== undefined &&
      typeof row.session_type !== 'string') ||
    (row.source_entity_type !== null &&
      row.source_entity_type !== undefined &&
      typeof row.source_entity_type !== 'string') ||
    (typeof row.session_type !== 'string' && typeof row.source_entity_type !== 'string') ||
    typeof row.source_entity_id !== 'string' ||
    row.source_entity_id.trim() === ''
  ) {
    return { status: 'unknown', reason: 'current_run_source_binding_invalid' }
  }
  const source = resolveCanonicalAiEmployeeSourceTuple({
    sessionType: typeof row.session_type === 'string' ? row.session_type : null,
    sourceEntityType: typeof row.source_entity_type === 'string' ? row.source_entity_type : null,
  })
  if (!source) return { status: 'unknown', reason: 'current_run_source_binding_invalid' }
  if (source.sourceType === 'chat') {
    return { status: 'unknown', reason: 'chat_run_binding_incomplete' }
  }
  if (source.sourceType !== 'task' && source.sourceType !== 'chore') {
    return { status: 'unknown', reason: 'current_run_source_unsupported' }
  }

  const pinned = parsePinnedRunToolSurface(row.tool_scope_snapshot_json, source.sourceType)
  return pinned.status === 'unknown'
    ? { ...pinned, reason: 'current_run_tool_surface_snapshot_invalid' }
    : pinned
}

/**
 * Final Chat dispatch fence for the schema-delivery projection. The pinned surface remains the
 * authorization source; schema loading only narrows which authorized tools are callable in the
 * current Chat model iteration. Other source runtimes retain their existing dispatch contract.
 */
export async function getCanonicalAgentToolDispatchRefusal(
  ctx: Pick<CanonicalAgentExecutorContext, 'db' | 'input'>
): Promise<string | null> {
  const runtime = ctx.input.runtime
  if (!runtime?.chatThreadId && !runtime?.chatTurnId) return null

  const surface = await loadPinnedRunToolSurface(ctx)
  if (surface.status === 'unknown') {
    return validationError('The active run tool surface could not be verified; dispatch was refused.', {
      field: 'tool_name',
      tool_name: ctx.input.toolName,
      reason: surface.reason,
    })
  }
  if (!surface.availableToolKeys.includes(ctx.input.toolName)) {
    return validationError('This tool is not offered on the active run tool surface.', {
      field: 'tool_name',
      tool_name: ctx.input.toolName,
      reason: 'tool_not_offered_in_current_run',
    })
  }
  if (findCanonicalAgentToolRegistryEntry(ctx.input.toolName)?.metadata.dispatch === 'execute_only' &&
      (!runtime.routineStateExecuteAdmitted || !surface.loadedToolKeys.includes(ctx.input.toolName)))
    return validationError('Use execute with the exact operation name and arguments.', {
      field: 'tool_name', tool_name: ctx.input.toolName, reason: 'native_schema_not_loaded',
    })
  if (isDataChangeContract(runtime.dataChangeContract) && DATA_CHANGE_NATIVE_TOOL_NAMES.includes(ctx.input.toolName)) return null
  if (isDataChangeContract(runtime.dataChangeContract) && ctx.input.toolName === 'board_create' &&
      (ctx.input.payload as { operation?: unknown } | null)?.operation === 'data.change' &&
      ((ctx.input.payload as { arguments?: unknown }).arguments as { entity?: unknown } | undefined)?.entity === 'custom_entity_record') return null
  if (ctx.input.toolName === 'initiative_update') return validationError('Initiative changes use execute operation=data.change.')
  if (CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES.includes(ctx.input.toolName)) return validationError('Record creation and Company updates use execute operation=data.change with entity=contact or company.')
  if (!surface.availableToolKeys.includes('get_my_capabilities')) {
    return null
  }

  const loaded = new Set<string>([
    ...(surface.chatToolSurface === 'two_rail' ? [] : CANONICAL_AGENT_CORE_TOOL_NAMES),
    ...surface.loadedToolKeys,
  ])
  if (loaded.has(ctx.input.toolName)) return null
  return validationError(
    'The run has no registered contract for this operation, request its current form with get_my_capabilities(tool_names=[' + JSON.stringify(ctx.input.toolName) + ']).',
    {
      field: 'tool_name',
      tool_name: ctx.input.toolName,
      reason: 'native_schema_not_loaded',
      recovery: {
        tool: 'get_my_capabilities',
        include_schemas: true,
        tool_names: [ctx.input.toolName],
      },
    }
  )
}

/** Select the native parent workflow only from this exact server-pinned, offered Chat surface. */
export async function isPinnedTwoRailChatToolOffered(ctx: CanonicalAgentExecutorContext): Promise<boolean> {
  const surface = await loadPinnedRunToolSurface(ctx)
  return surface.status === 'pinned' && surface.sourceType === 'chat' &&
    surface.chatToolSurface === 'two_rail' && surface.availableToolKeys.includes(ctx.input.toolName)
}

export interface CatalogOperationResolution {
  toolName: string | null
  defaults: Record<string, unknown>
  refusal: string | null
}

/** Resolve only existing catalog invocation mappings; a handle never grants authority. */
export async function resolveCatalogOperationHandles(
  input: Parameters<typeof loadCapabilityCatalog>[0],
  names: unknown[]
): Promise<Map<string, CatalogOperationResolution>> {
  const handles = [...new Set(names.filter((name): name is string => typeof name === 'string' && /^operation:[a-f0-9]{64}$/.test(name)))]
  if (!handles.length) return new Map()
  const catalog = await loadCapabilityCatalog(input)
  return new Map<string, CatalogOperationResolution>(handles.map(handle => {
    const entry = catalog.entries.find(entry => entry.handle === handle)
    const invocation = entry?.invocation
    const toolName = entry?.kind === 'tool' && entry.dispatch === 'execute_only' &&
      invocation?.tool === 'execute' && typeof invocation.operation === 'string'
      ? invocation.operation : typeof invocation?.tool === 'string' ? invocation.tool : null
    const reason = entry?.reason ?? (entry?.state === 'loadable' ? {
      en: 'Load the exact tool schema through the capability search before executing this operation.',
      de: 'Vor dem Ausführen dieser Operation das genaue Werkzeugschema über die Fähigkeitensuche laden.',
    } : {
      en: 'This handle has no current operation. Use an exact name from get_my_capabilities().',
      de: 'Dieser Verweis hat keine aktuelle Operation. Verwende einen genauen Namen aus get_my_capabilities().',
    })
    if (entry?.state !== 'callable' || !toolName) return [handle, { toolName, defaults: {},
      refusal: JSON.stringify({ error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', message: reason.en,
        display: { en: reason.en, de: reason.de }, retry: entry?.state === 'loadable' || entry?.reason === CATALOG_MESSAGES.authority_unknown,
        handle, state: entry?.state ?? 'unknown' }),
    }]
    // Copy host-owned routing selectors only, never schema-load/delivery annotations or modes.
    const defaults: Record<string, unknown> = {}
    if (entry.kind === 'domain') defaults.domain = invocation!.domain
    if (entry.kind === 'connection_operation') {
      for (const key of ['capability_id', 'capability_version', 'connection_id', 'connection', 'resource']) {
        if (invocation![key] !== undefined) defaults[key] = invocation![key]
      }
      if (toolName === 'connected_system_read') defaults.operation = 'read'
    }
    return [handle, { toolName, defaults, refusal: null }]
  }))
}

/** Compatibility for callers that only need the former refusal lookup. */
export async function getCatalogHandleRefusals(
  input: Parameters<typeof loadCapabilityCatalog>[0], names: unknown[]
): Promise<Map<string, string>> {
  const resolutions = await resolveCatalogOperationHandles(input, names)
  return new Map([...resolutions].flatMap(([handle, value]) => value.refusal ? [[handle, value.refusal] as [string, string]] : []))
}

/** Reuse the canonical completed tool receipt as private paging state; no parallel store.
 * Tenant/run/session are server authority. The original reader still verifies its signed position.
 */
export async function restoreCanonicalToolPage(ctx: CanonicalAgentExecutorContext, input: {
  tool: string; payload: Record<string, unknown>; position: (output: Record<string, any>) => unknown;
  hasMore: (output: Record<string, any>) => unknown;
}): Promise<{ kind: 'initial' } | { kind: 'continue'; cursor: string } | { kind: 'exhausted' }> {
  if (input.payload.page !== 'next') return { kind: 'initial' }
  const runtime = ctx.input.runtime
  if (!runtime?.runId || !runtime.sessionId) throw new CapabilityManifestCursorError('unverified')
  const requestKey = (value: Record<string, any>) => {
    const { page: _page, cursor: _cursor, status_message: _status, ...selection } = value
    // Match the existing catalogue defaults mechanically, never alter a search/filter.
    return hashCapabilityGraphValue(input.tool === 'get_my_capabilities' ? selection.query !== undefined
      ? { query: selection.query }
      : { include_schemas: selection.include_schemas === true, include_connectors: selection.include_connectors !== false,
          include_unavailable: selection.include_unavailable !== false,
          ...(selection.tool_names ? { tool_names: selection.tool_names } : {}) }
      : input.tool === 'connected_system_operations_list' ? { provider: typeof selection.provider === 'string' ? selection.provider.trim().toLowerCase() : null,
          connection_id: selection.connection_id ?? null, resource: typeof selection.resource === 'string' ? selection.resource.trim().toLowerCase() : null }
        : selection)
  }
  const requested = requestKey(input.payload)
  const rows = await (async () => {
    const rows: Awaited<ReturnType<typeof listCapabilityRunToolStepsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listCapabilityRunToolStepsPage(agentSessionScope(ctx.input.tenantId, ctx.db), { sessionId: runtime.sessionId, runId: runtime.runId, toolKey: input.tool }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
  for (const row of rows) {
    const previous = record(row.normalized_input_json ?? row.input_json)
    if (!askedParts(previous).some(part => requestKey(part) === requested)) continue
    const stored = record(row.result_json)
    let output = stored.tool_result ?? stored
    if (typeof output === 'string') { try { output = JSON.parse(output) } catch { continue } }
    const result = record(output)
    if (!Object.keys(result).length || result.error_code || ['error', 'failed', 'refused'].includes(result.status)) continue
    if (input.hasMore(result) === false) return { kind: 'exhausted' }
    const cursor = input.position(result)
    if (typeof cursor !== 'string' || !cursor) throw new CapabilityManifestCursorError('malformed')
    return { kind: 'continue', cursor }
  }
  // Same-read next with a new query starts at page one, never consumes another query's receipt.
  return { kind: 'initial' }
}

export function exhaustedCanonicalToolPage(): string {
  return JSON.stringify({ has_more: false, pagination: { has_more: false },
    message: 'The earlier read has no further page. This is not a new source search. Repeat the same request without page next to refresh it.' })
}

async function executeCapabilitySearch(ctx: CanonicalAgentExecutorContext, payload: CapabilityPayload): Promise<string> {
  const surface = await loadPinnedRunToolSurface(ctx)
  const catalog = await loadCapabilityCatalog({ db: ctx.db as any, tenantId: ctx.input.tenantId,
    availableTools: surface.status === 'pinned' ? surface.availableToolKeys : [],
    loadedTools: surface.status === 'pinned' ? [...(surface.chatToolSurface === 'two_rail' ? [] : CANONICAL_AGENT_CORE_TOOL_NAMES), ...surface.loadedToolKeys] : [] })
  const inChat = surface.status === 'pinned' && surface.sdkChat
  const entries = inChat ? withDataChangeEntry(catalog.entries) : catalog.entries
  const found = searchCapabilityCatalog(entries, payload.query!)
  // In the chat what cannot be used is only counted, unless it is asked for.
  const narrowed = inChat && payload.include_unavailable !== true ? usableMatches(found) : undefined
  const matches = narrowed?.usable ?? found
  const scope = { tenantId: ctx.input.tenantId, principalId: ctx.input.agentId }
  const binding = { snapshot: hashCapabilityGraphValue(catalog.snapshot), inventory: hashCapabilityGraphValue(inChat ? withoutState(entries) : entries),
    request: hashCapabilityGraphValue({ schema: 'sara.capability-search.v1', query: payload.query, ...(narrowed ? { usable_only: true } : {}) }) }
  try {
    const prior = await restoreCanonicalToolPage(ctx, { tool: 'get_my_capabilities', payload: payload as Record<string, unknown>,
      position: output => record(searchPart(output).pagination).next_cursor, hasMore: output => searchPart(output).has_more ?? record(searchPart(output).pagination).has_more })
    if (prior.kind === 'exhausted') return exhaustedCanonicalToolPage()
    const token = prior.kind === 'continue' ? prior.cursor : payload.cursor
    const start = token ? openCapabilityManifestCursor({ token, scope, binding }) : 0
    if (start > matches.length) throw new CapabilityManifestCursorError('malformed')
    const render = (end: number) => {
      const page = matches.slice(start, end), next = end
      return { schema: 'sara.capability-search.v1', query: payload.query,
      entries: page.map(inChat ? briefly : entry => entry).map(({ source_id, search_text, ...entry }) => entry),
      examined: entries.length, returned: page.length, source_total: matches.length, ...(narrowed?.unavailable.count ? { unavailable: narrowed.unavailable } : {}),
      omitted: matches.length - next, coverage: catalog.complete && next === matches.length ? 'complete' : 'partial',
      completeness: catalog.complete && next === matches.length ? 'complete' : 'partial', absence_proven: catalog.complete && found.length === 0,
      has_more: next < matches.length,
      pagination: { has_more: next < matches.length, instruction: next < matches.length ? 'Repeat the same read with page next for further results.' : null, next_cursor: next < matches.length ? sealCapabilityManifestCursor({ scope, binding, offset: next }) : null },
      errors: [...catalog.errors, ...(surface.status === 'unknown' ? ['The current run surface could not be verified.'] : [])],
      delivery: 'Search covers capability descriptions only, never business data. Every match is reachable through pagination. Load a native tool using its returned load arguments before execution; catalog handles grant no permission.',
      }
    }
    let accepted = render(start)
    if (payloadBytes(accepted) > MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES) throw new CapabilityManifestPageError(start)
    for (let end = start + 1; end <= matches.length; end++) {
      const candidate = render(end)
      if (payloadBytes(candidate) > MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES) break
      accepted = candidate
    }
    if (start < matches.length && accepted.returned === 0) throw new CapabilityManifestPageError(start)
    return resultPayloadString(accepted)
  } catch (error) {
    if (error instanceof CapabilityManifestCursorError) return validationError('This capability inventory changed, expired or cannot be resumed. Restart the same query without page next.', { reason: error.reason })
    if (error instanceof CapabilityManifestPageError) return validationError('A capability entry cannot fit the existing result budget; no complete contract was delivered.', { byte_limit: MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES })
    throw error
  }
}

export async function executeCanonicalAgentCapabilityTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'get_my_capabilities') return null

  const payload = ctx.parsed.data as CapabilityPayload
  if (payload.query === undefined) return executeCapabilityLoad(ctx, payload)
  if (!payload.tool_names?.length) return executeCapabilitySearch(ctx, payload)
  return loadAndSearch(payload, load => executeCapabilityLoad(ctx, load, MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES), search => executeCapabilitySearch(ctx, search))
}

/** `reservedBytes`: room for what the same answer carries beside the contracts. */
async function executeCapabilityLoad(ctx: CanonicalAgentExecutorContext, asked: CapabilityPayload, reservedBytes = 0): Promise<string> {
  let payload = asked
  const graphService = new CapabilityGraphSnapshotService(ctx.db as any)
  const [
    toolCatalogProbe,
    graphLoad,
    brokerReadiness,
    brokerHarnessReadiness,
    toolBrokerBriefReadiness,
    opportunityResearchReadiness,
    caseResearchReadiness,
    memoryFirewallReadiness,
    runToolSurfaceProbe,
  ] = await Promise.all([
    /*
     * `mode` is the legacy tool router's talk/command switch. The canonical runtime has no such
     * mode: `executeCanonicalAgentTool` (executor/index.ts) dispatches on schema alone, and what a
     * run may call is decided by its source tool surface (`resolveCanonicalAgentToolSurface`:
     * source scope plus readiness/rollout gates) and the loop's pre-dispatch refusals. A
     * hard-coded 'talk' denied every mutation here as `talk_mode_read_only`, a gate that no run
     * applies, so the agent told the owner it was a read-only debug mode while it could write.
     *
     * 'command' therefore only drops that filter. It does not widen anything the executor
     * refuses: in `getMyCapabilities` it skips no destructive gate (that gate exists only in
     * `resolveInjectedTools`), the agent-policy denial still applies, and the catalog keys the
     * canonical executor cannot dispatch at all -- including the one destructive catalog tool,
     * `tasks_bulk_delete` -- are withheld from `available` below as `not_in_canonical_runtime`.
     */
    getMyCapabilities({
      tenant_id: ctx.input.tenantId,
      principal_type: 'agent',
      principal_id: ctx.input.agentId,
      mode: 'command',
    })
      .then((value) => ({ status: 'available' as const, value }))
      .catch(() => ({ status: 'unknown' as const, value: null })),
    payload.include_connectors === false
      ? Promise.resolve({ snapshot: null, unavailable_reason: null })
      : graphService
          .getCurrentSnapshot(ctx.input.tenantId)
          .then((snapshot) => ({ snapshot, unavailable_reason: null }))
          .catch(() => ({
            snapshot: null,
            unavailable_reason:
              'The current capability graph could not be loaded. Semantic connector availability could not be determined.',
          })),
    getToolBrokerConnectorReadiness(ctx.db as any)
      .then((readiness) => ({
        ...readiness,
        probe_status: 'determined' as const,
        probe_error: null,
      }))
      .catch(() => {
        return {
          feature_enabled: isToolBrokerConnectorReadFeatureEnabled(),
          schema_ready: null,
          ready: null,
          probe_status: 'undetermined' as const,
          probe_error: 'Tool Broker connector schema readiness could not be determined.',
        }
      }),
    getToolBrokerHarnessReadiness(ctx.db as any),
    getToolBrokerBriefReadiness(ctx.db as any),
    getOpportunityResearchReadiness(ctx.db as any),
    getCaseResearchReadiness(ctx.db as any),
    getMemoryFirewallReadiness(ctx.db as any),
    loadPinnedRunToolSurface(ctx),
  ])
  const tools = toolCatalogProbe.value ?? {
    principal: { type: 'agent', id: ctx.input.agentId, hat_id: null },
    allowed_tools: [] as string[],
    denied_tools: [] as Array<{ tool_key: string; reason: string }>,
  }
  const pinnedRunToolSurface = runToolSurfaceProbe.status === 'pinned' ? runToolSurfaceProbe : null
  const twoRail = pinnedRunToolSurface?.chatToolSurface === 'two_rail'
  // Whoever names actions in a chat wants to use them. Without the contract nothing would be loaded.
  if (pinnedRunToolSurface?.sdkChat && payload.tool_names?.length && !Object.hasOwn(record(ctx.input.payload), 'include_schemas'))
    payload = { ...payload, include_schemas: true }
  const unknownRunToolSurface =
    runToolSurfaceProbe.status === 'unknown' ? runToolSurfaceProbe : null
  const graph = graphLoad.snapshot
  const completeManifest =
    graph?.snapshot && typeof graphService.buildCompleteModelManifest === 'function'
      ? graphService.buildCompleteModelManifest(graph.snapshot)
      : graph?.manifest
  // A capability ID is a different namespace from a native tool key. Resolve only
  // an exact, available internal ID whose sole invocation is the already-loaded read router.
  // The original input remains in the journal and all pinned-surface checks still run.
  const requestedToolNames = payload.tool_names ? [...new Set(payload.tool_names.map(normalizeLegacyToolName))].sort() : null
  const semanticCards = Array.isArray(record(completeManifest).internal_capabilities)
    ? record(completeManifest).internal_capabilities.map(record) : []
  const selectedCapabilityBindings: Array<{ requested_name: string; tool_name: string; capability: Record<string, any> }> = []
  for (const name of requestedToolNames ?? []) {
    if (!pinnedRunToolSurface || pinnedRunToolSurface.availableToolKeys.includes(name)) continue
    const matches = semanticCards.filter((card: Record<string, any>) => card.id === name &&
      card.available === true && record(card.rollout).execution_allowed === true)
    if (matches.length !== 1 || !brokerHarnessReadiness.ready) continue
    const capability = matches[0]
    const invocation = typeof capability.tool === 'string' ? [capability.tool]
      : typeof record(capability.invocation).tool === 'string' ? [capability.invocation.tool]
      : Array.isArray(capability.tools) ? [...new Set(capability.tools)] : []
    if (invocation.length !== 1 || invocation[0] !== 'connected_system_read' ||
        !CANONICAL_AGENT_CORE_TOOL_NAMES.includes(invocation[0] as any) ||
        !pinnedRunToolSurface.availableToolKeys.includes(invocation[0])) continue
    selectedCapabilityBindings.push({ requested_name: name, tool_name: invocation[0], capability })
  }
  const askedToolNames = requestedToolNames ? [...new Set(requestedToolNames.map(name =>
    selectedCapabilityBindings.find(binding => binding.requested_name === name)?.tool_name ?? name))].sort() : null
  // These have no contract of their own. Their one form is always callable and needs no loading.
  const viaDataChange = loadsDataChange
  // Asked for together with others, its contract comes beside theirs.
  const besideOthers = Boolean(pinnedRunToolSurface?.sdkChat && askedToolNames?.some(viaDataChange) && !askedToolNames.every(viaDataChange))
  const selectedToolNames = besideOthers ? askedToolNames!.filter(name => !viaDataChange(name)) : askedToolNames
  if (pinnedRunToolSurface?.sdkChat && selectedToolNames?.length && selectedToolNames.every(viaDataChange))
    return JSON.stringify({ status: 'success', operation: 'data.change', invocation: 'execute', loaded: true,
      contract: (await import('../surfaces/chat')).DATA_CHANGE_CHAT_CONTRACT })
  if (selectedToolNames?.some(name => CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES.includes(name))) return validationError(
    'Use execute operation=data.change with entity=contact or company. Native record writers are internal adapters; no schemas were loaded.',
    { field: 'tool_names', rejected_tool_names: selectedToolNames.filter(name => CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES.includes(name)) })
  if (selectedToolNames) {
    if (!pinnedRunToolSurface || pinnedRunToolSurface.sourceType !== 'chat') {
      return validationError('Native schema activation requires the exact active Chat run tool surface.',
        { field: 'tool_names', reason: 'current_chat_run_surface_unavailable' })
    }
    const rejected = selectedToolNames.filter(name => !pinnedRunToolSurface.availableToolKeys.includes(name))
    if (rejected.length) {
      if (rejected.every(name => pinnedRunToolSurface.unavailableTools.some(tool =>
        tool.tool_key === name && tool.reason === 'proactive_user_denied'))) {
        return JSON.stringify({ status: 'rejected', error_code: 'POLICY_DENIED',
          reason: 'proactive_user_denied',
          message: 'The Proactive owner blocked this operation. No schemas were loaded.',
          runtime_retryable: false, planner_retryable: false })
      }
      return validationError('Choose only exact operation names from get_my_capabilities(), e.g. tool_names=["data.change"] without the execute carrier.',
        { field: 'tool_names', rejected_tool_names: rejected })
    }
  }
  const connectorRuntimeReadinessUnknown = brokerReadiness.probe_status === 'undetermined'
  const brokerReady = brokerReadiness.ready === true
  const plannerReportAvailability = ctx.input.tenantId === PLANNER_REPORT_OWNER_TENANT_ID
    ? await plannerReportCapabilityAvailability(ctx).catch(() => ({
      ...projectModelMetadata({ connection_state: 'connected', read_enabled: false, effect: 'write_internal' }),
      write_enabled: null, write_flow_ready: null,
      unavailable_reason: 'The current internal write authorization could not be verified.' }))
    : null
  const registry = listCanonicalAgentToolRegistryEntries()
  const metadataByTool = new Map(registry.map((entry) => [entry.name, entry]))
  const completeToolCatalog = buildCanonicalAgentToolCatalog(registry, pinnedRunToolSurface?.sourceType ?? 'chat')
  const toolPurposeByName = new Map(
    [...completeToolCatalog.core_tools, ...completeToolCatalog.exotic_tools].map(tool => [
      tool.name,
      tool.description,
    ])
  )

  const runtimeDenied = new Map<string, string>()
  if (!brokerHarnessReadiness.ready) {
    runtimeDenied.set('connected_system_read', 'runtime_capability_unavailable')
  }
  if (!brokerHarnessReadiness.ready) {
    runtimeDenied.set('connected_result_read', 'runtime_capability_unavailable')
  }
  if (!toolBrokerBriefReadiness.ready) {
    runtimeDenied.set('source_summary_create', 'runtime_capability_unavailable')
  }
  if (!caseResearchReadiness.ready) {
    runtimeDenied.set('signature_status_verification', 'runtime_capability_unavailable')
    runtimeDenied.set('evidence_dossier_create', 'runtime_capability_unavailable')
    runtimeDenied.set('evidence_dossier_get', 'runtime_capability_unavailable')
  }
  const memoryFirewallTools = [
    'item_find_by_name',
    'relationship_propose',
    'knowledge_entry_propose',
    'pending_proposals_read',
  ] as const
  if (!memoryFirewallReadiness.ready) {
    for (const tool of memoryFirewallTools) {
      runtimeDenied.set(tool, 'runtime_capability_unavailable')
    }
  }
  const runtimeNativeTools = new Set<string>(['get_my_capabilities'])
  if (opportunityResearchReadiness.ready) {
    runtimeNativeTools.add('opportunity_research')
  }
  if (caseResearchReadiness.ready) {
    runtimeNativeTools.add('signature_status_verification')
    runtimeNativeTools.add('evidence_dossier_create')
    runtimeNativeTools.add('evidence_dossier_get')
  }
  if (memoryFirewallReadiness.ready) {
    for (const tool of memoryFirewallTools) runtimeNativeTools.add(tool)
  }
  if (brokerHarnessReadiness.ready) {
    runtimeNativeTools.add('connected_system_read')
  }
  if (brokerReady) {
    runtimeNativeTools.add('connected_system_operations_list')
    runtimeNativeTools.add('connected_record_find')
    runtimeNativeTools.add('connected_search_status_read')
    runtimeNativeTools.add('connected_search_cancel')
  }
  if (brokerHarnessReadiness.ready) {
    runtimeNativeTools.add('connected_result_read')
  }
  if (toolBrokerBriefReadiness.ready) {
    runtimeNativeTools.add('source_summary_create')
  }
  // `tool_catalog` also carries the legacy router's keys (`email_send`, `calendar_create`,
  // `tasks_bulk_delete`, ...). The canonical executor answers `Unsupported tool` for every one of
  // them, so a catalog allowance alone must not make a key callable here.
  //
  // A canonical tool is then held to the same readiness/rollout gate the surface resolver applies
  // (`getCanonicalAgentToolGatedReason`, surfaces/resolver.ts). Readiness this snapshot does not
  // probe (subprocess creation, employee mailbox, controlled writes, email thread tools, Atomic
  // Context grants) is left undefined and fails closed exactly as it does in the resolver, so the
  // snapshot can under-state such a tool but never claims one the surface withholds.
  const surfaceGateCapabilities = {
    toolBrokerConnectorReadsReady: connectorRuntimeReadinessUnknown ? undefined : brokerReady,
    toolBrokerHarnessReady: brokerHarnessReadiness.ready,
    toolBrokerBriefReady: toolBrokerBriefReadiness.ready,
    opportunityResearchReady: opportunityResearchReadiness.ready,
    caseResearchReady: caseResearchReadiness.ready,
    memoryFirewallReady: memoryFirewallReadiness.ready,
  }
  const catalogAllowed: string[] = []
  const catalogWithheld: Array<{ tool_key: string; reason: string }> = []
  for (const rawToolKey of tools.allowed_tools) {
    // PPW-101: stored allowances may carry historical names; they resolve to the same entry,
    // never to an additional one (no privilege gain, explicit denies keep winning via the
    // canonical key that both name states project onto).
    const toolKey = normalizeLegacyToolName(String(rawToolKey))
    if (!metadataByTool.has(toolKey as any)) {
      catalogWithheld.push({ tool_key: toolKey, reason: 'not_in_canonical_runtime' })
      continue
    }
    const gated = getCanonicalAgentToolGatedReason(toolKey as any, surfaceGateCapabilities, {
      tenant_id: ctx.input.tenantId,
    })
    if (gated && !runtimeNativeTools.has(toolKey)) {
      catalogWithheld.push({ tool_key: toolKey, reason: gated.reason })
      continue
    }
    catalogAllowed.push(toolKey)
  }
  const availableToolKeys = pinnedRunToolSurface
    ? [...pinnedRunToolSurface.availableToolKeys].filter(name => name !== 'crm_contact_create' && (pinnedRunToolSurface.sourceType !== 'chat' || !CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES.includes(name))).sort((left, right) => left.localeCompare(right))
    : []
  const allAvailable = availableToolKeys.map((toolKey) => {
    const entry = metadataByTool.get(toolKey as any)
    const schemaResponseSelected =
      payload.include_schemas === true &&
      (!selectedToolNames || selectedToolNames.includes(toolKey))
    return {
      key: toolKey,
      ...(toolKey === 'planner_report' && plannerReportAvailability ? plannerReportAvailability : {}),
      category: entry?.metadata.concurrency_class ?? null,
      read: entry ? !entry.metadata.side_effects : null,
      write: entry ? entry.metadata.side_effects : null,
      ...(entry?.metadata.effect === 'write_internal' && entry.metadata.reversible === true
        ? { effect: 'write_internal' as const, reversible: true } : {}),
      ...(entry ? projectExecuteOnlyOperation(entry, true) : {}),
      description: schemaResponseSelected && entry ? entry.description : toolPurposeByName.get(toolKey) ?? toolKey,
      schema_delivery: !twoRail && CANONICAL_AGENT_CORE_TOOL_NAMES.includes(toolKey as any)
        ? 'core_always_loaded'
        : 'on_demand',
      schema_available: Boolean(entry),
      schema_response_selected: schemaResponseSelected,
      availability_source: `pinned_${pinnedRunToolSurface?.sourceType ?? 'unknown'}_run_surface`,
      ...(schemaResponseSelected && entry ? { input_schema: entry.inputSchema } : {}),
    }
  })
  const legacyUnavailable = normalizeUnavailableTools([
    ...tools.denied_tools,
    ...Array.from(runtimeDenied, ([tool_key, reason]) => ({ tool_key, reason })),
    ...catalogWithheld,
  ])
  const unavailable = normalizeUnavailableTools(
    payload.include_unavailable === false ? [] : (pinnedRunToolSurface?.unavailableTools ?? [])
  )
  const pinnedRunToolKeys = new Set([
    ...(pinnedRunToolSurface?.availableToolKeys ?? []),
    ...(pinnedRunToolSurface?.unavailableTools.map((tool) => tool.tool_key) ?? []),
  ])
  const projectedLegacyUnavailableTools =
    toolCatalogProbe.status === 'available'
      ? legacyUnavailable.all.filter((tool) => !pinnedRunToolKeys.has(tool.tool_key))
      : []
  const projectedLegacyUnavailableReasonGroups = Array.from(
    projectedLegacyUnavailableTools.reduce((groups, tool) => {
      const toolKeys = groups.get(tool.reason) ?? []
      toolKeys.push(tool.tool_key)
      groups.set(tool.reason, toolKeys)
      return groups
    }, new Map<string | null, string[]>())
  )
    .sort(([leftReason], [rightReason]) => (leftReason ?? '').localeCompare(rightReason ?? ''))
    .map(([reason, tool_keys]) => ({ reason, tool_keys }))
  const legacyCatalogProjection = {
    status:
      pinnedRunToolSurface && toolCatalogProbe.status === 'available'
        ? ('not_callable_in_this_run' as const)
        : ('unknown_for_this_run' as const),
    projected_available_tool_keys:
      toolCatalogProbe.status === 'available'
        ? Array.from(new Set([...catalogAllowed, ...runtimeNativeTools]))
            .filter((toolKey) => toolKey !== 'crm_contact_create' && (pinnedRunToolSurface?.sourceType !== 'chat' || !CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES.includes(toolKey)) && !runtimeDenied.has(toolKey) && !pinnedRunToolKeys.has(toolKey))
            .sort((left, right) => left.localeCompare(right))
        : [],
    projected_unavailable_reason_groups: projectedLegacyUnavailableReasonGroups,
    ...(toolCatalogProbe.status === 'unknown' ? { reason: 'catalog_probe_failed' as const } : {}),
  }
  const connectorManifest = graph
    ? {
        ...completeManifest,
        snapshot_ref: graph.reference,
      }
    : graphLoad.unavailable_reason
      ? {
          schema: 'sara.toolbroker.model-manifest.v1',
          available: false,
          unavailable_reason: graphLoad.unavailable_reason,
          capabilities: [],
          snapshot_ref: null,
        }
      : null
  // Preserve whether the inventory was measured before runtime projections normalize missing lists.
  const inventoryStatus = capabilityInventoryStatus(connectorManifest, graph !== null)
  // One gate, one place: the same projection the `<tool_broker_capabilities>` prompt block applies
  // (`chat/context.ts`). The ad-hoc map that used to live here was the second gate, and it
  // disagreed with the first one for every connector capability whenever the Broker was down.
  const runtimeQualifiedConnectorManifest = connectorRuntimeReadinessUnknown
    ? connectorManifest
    : applyRuntimeGateToManifest(connectorManifest, { brokerReady })
  const effectiveConnectorManifest = applyCapabilityProbeReadinessToManifest(
    runtimeQualifiedConnectorManifest,
    {
      'opportunity.research': opportunityResearchReadiness,
      'case.research': caseResearchReadiness,
      'memory.firewall': memoryFirewallReadiness,
    }
  )

  const envelopeGeneratedAt = new Date().toISOString()
  const selfAwareness = await new RuntimeCapabilitySelfAwarenessService(ctx.db as any).getSnapshot({
    tenantId: ctx.input.tenantId,
    envelopeGeneratedAt,
    graphRequested: payload.include_connectors !== false,
    graphReference: graph?.reference ?? null,
  })

  const semanticCapabilities = compactSemanticCapabilities(
    effectiveConnectorManifest,
    inventoryStatus
  )
  const availableTools = allAvailable.map((tool) => ({
    ...tool,
    state: 'callable' as const,
  }))
  const unavailableTools = unavailable.all.map(tool => {
    const entry = findCanonicalAgentToolRegistryEntry(tool.tool_key)
    return {
      ...tool,
      description: toolPurposeByName.get(tool.tool_key) ?? tool.tool_key,
      ...(entry ? projectExecuteOnlyOperation(entry, false) : {}),
    }
  })
  // The model does not necessarily follow a page cursor. Keep the full *name* inventory in every
  // bounded response; only detailed metadata and schemas require pagination. This index is built
  // after the same effective gates as the detailed entries and grants no additional authority.
  // Sort the compact index itself: asking the model to sort a long inventory can yield false
  // boundaries even when every name is present. Detailed entries keep their original page order.
  const compareIndexText = (left: string, right: string) =>
    left < right ? -1 : left > right ? 1 : 0
  const indexedUnavailableToolKeys = pinnedRunToolSurface
    ? pinnedRunToolSurface.unavailableTools.map((tool) => tool.tool_key)
    : unknownRunToolSurface
      ? []
      : legacyUnavailable.all.map((tool) => tool.tool_key)
  const inventoryIndex = {
    scope: pinnedRunToolSurface
      ? `pinned_current_${pinnedRunToolSurface.sourceType}_run_tool_surface`
      : 'current_run_tool_surface_unknown',
    run_surface_source_type: pinnedRunToolSurface?.sourceType ?? null,
    ...(unknownRunToolSurface
      ? {
          tool_surface_probe_status: 'unknown',
          tool_surface_probe_reason: unknownRunToolSurface.reason,
        }
      : {}),
    semantic_capability_axis: 'tool_broker_capability_graph',
    semantic_tool_broker_runtime_readiness: connectorRuntimeReadinessUnknown
      ? 'unknown'
      : 'determined',
    semantic_capability_status_basis: connectorRuntimeReadinessUnknown
      ? 'immutable_graph_qualification_runtime_unknown'
      : 'effective_graph_and_runtime_readiness',
    inventory_status: semanticCapabilities.inventory_status,
    available_tool_keys: availableTools.map((tool) => tool.key).sort(compareIndexText),
    unavailable_tool_keys: indexedUnavailableToolKeys.sort(compareIndexText),
    legacy_catalog_projection: legacyCatalogProjection,
    callable_capabilities: semanticCapabilities.callable
      .map((capability: Record<string, any>) => [capability.id, capability.version])
      .sort(
        (left, right) => compareIndexText(left[0], right[0]) || compareIndexText(left[1], right[1])
      ),
    unavailable_capabilities: semanticCapabilities.unavailable
      .map((capability: Record<string, any>) => [capability.id, capability.version])
      .sort(
        (left, right) => compareIndexText(left[0], right[0]) || compareIndexText(left[1], right[1])
      ),
    instruction: unknownRunToolSurface
      ? 'Native surface unknown; empty keys are not absence. Legacy catalog is non-callable. Semantic tuples qualify a separate graph, not native tools; unknown readiness is not confirmed callable. See pagination.instruction.'
      : connectorRuntimeReadinessUnknown
        ? 'Native keys are pinned for this run. Legacy catalog is non-callable. Semantic tuples qualify a separate graph, not native tools; unknown readiness is not confirmed callable. See pagination.instruction.'
        : 'Native keys are pinned for this run. Legacy catalog is non-callable. Semantic tuples qualify a separate graph, not native tools. See pagination.instruction.',
  }
  const selectedToolNameSet = new Set(selectedToolNames ?? [])
  const orderedAvailableTools = selectedToolNames
    ? [
        ...availableTools.filter(tool => selectedToolNameSet.has(tool.key)),
        ...availableTools.filter(tool => !selectedToolNameSet.has(tool.key)),
      ]
    : availableTools
  const directory: CapabilityPageItem[] = [
    ...orderedAvailableTools.flatMap((value) => pageAvailableTool(value, toolPurposeByName.get(value.key))),
    ...unavailableTools.map((value) => ({ kind: 'unavailable_tool' as const, value })),
    ...semanticCapabilities.callable.map((value: Record<string, any>) => ({
      kind: 'semantic_callable' as const,
      value,
    })),
    ...semanticCapabilities.unavailable.map((value: Record<string, any>) => ({
      kind: 'semantic_unavailable' as const,
      value,
    })),
  ]
  // Selected contracts precede the remaining directory. Loading requires every byte of
  // those contracts, not exhaustion of unrelated tools/capabilities in that directory.
  const selectedSchemaEnd = twoRail ? directory.reduce((end, item, index) =>
    (item.kind === 'available_tool' && selectedToolNameSet.has(item.value.key)) ||
    ((item.kind === 'available_tool_description_fragment' || item.kind === 'available_tool_schema_fragment') &&
      selectedToolNameSet.has(item.value.tool_key)) ? index + 1 : end, 0) : 0
  // Whoever asks for named contracts gets those. The names of all others stay in inventory_index, and a
  // search or a request without names lists them.
  const onlySelected = twoRail && payload.include_schemas === true && selectedSchemaEnd > 0
  const inventoryItems = onlySelected ? directory.slice(0, selectedSchemaEnd) : directory
  // Contracts reach the model as short text. Splitting their raw form earlier than the tool itself has to cost a
  // second call. The rest is room for the envelope around the result.
  const pageBytes = onlySelected ? metadataMap.get_my_capabilities.max_result_bytes - 8 * 1024 - reservedBytes : MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES
  const requestOptions = {
    include_schemas: payload.include_schemas === true,
    include_connectors: payload.include_connectors !== false,
    include_unavailable: payload.include_unavailable !== false,
    ...(selectedToolNames ? { tool_names: selectedToolNames } : {}),
    ...(selectedCapabilityBindings.length ? { requested_tool_names: requestedToolNames } : {}),
  }
  const cursorScope: CapabilityManifestCursorScope = {
    tenantId: ctx.input.tenantId,
    principalId: [tools.principal.type, tools.principal.id, tools.principal.hat_id ?? ''].join(':'),
  }
  const cursorBinding: CapabilityManifestCursorBinding = {
    snapshot: hashCapabilityGraphValue(
      graph?.reference ?? {
        requested: requestOptions.include_connectors,
        unavailable_reason: graphLoad.unavailable_reason,
      }
    ),
    inventory: hashCapabilityGraphValue(inventoryItems),
    request: hashCapabilityGraphValue(requestOptions),
  }

  let start = 0
  try {
    const prior = await restoreCanonicalToolPage(ctx, { tool: 'get_my_capabilities', payload: asked as Record<string, unknown>,
      position: output => record(output.pagination).next_cursor, hasMore: output => record(output.pagination).has_more })
    if (prior.kind === 'exhausted') return exhaustedCanonicalToolPage()
    const token = prior.kind === 'continue' ? prior.cursor : payload.cursor
    if (token) {
      start = openCapabilityManifestCursor({
        token,
        scope: cursorScope,
        binding: cursorBinding,
      })
    }
    const activationReceiptOnly = Boolean(!twoRail && selectedToolNames?.length && payload.include_schemas && !token)
    const documentQueryContract = payload.include_schemas === true && !token &&
      (!selectedToolNames || selectedToolNames.includes('workspace_read')) && availableToolKeys.includes('workspace_read')
      ? { operation: 'data.query', authorized_through: 'workspace_read',
          description: 'Structured document queries through the existing authorized workspace reader. Invoke execute with operation=data.query and these arguments. Filters apply before paging; exact MIME values never mean a broader class. Missing extracted text is an explicit gap, never a match. Repeat the same read with page next for further results. Legacy workspace_read remains available.',
          input_schema: compileProviderSafeJsonSchema(dataQuerySchema) }
      : null
    let nativeProgram: import('../../sources/types').NativeToolDefinition | null = null
    let codeRunDescription: string | null = null
    if (pinnedRunToolSurface?.codeRunAllowed && availableToolKeys.includes('workspace_read') && !token && !onlySelected) {
      if (pinnedRunToolSurface.sdkChat) {
        const { chatProgramTool } = await import('../../sdk/chatProgram')
        nativeProgram = chatProgramTool(pinnedRunToolSurface.availableToolKeys)
      } else if (pinnedRunToolSurface.sourceType === 'chat') {
        const { describeChatCodeRun } = await import('../../sdk/sdkSurface')
        codeRunDescription = describeChatCodeRun(availableToolKeys)
      } else if (pinnedRunToolSurface.sourceType === 'task') {
        codeRunDescription = 'Run a read-only JavaScript program for loops and joins. Available pinned read-tool keys from get_my_capabilities are called as sara.<key>; the data.query operation is sara.data.query.'
      }
    }
    const codeRunContract = nativeProgram ? {
      operation: nativeProgram.name, invocation: 'native', description: nativeProgram.description, input_schema: nativeProgram.inputSchema,
    } : codeRunDescription ? { operation: 'code.run', description: codeRunDescription +
      ' Intl is unavailable. Use await sara.date.format({instant: "2026-11-30T10:00:00Z"}) for local date and time, or sara.date.dayBounds({date: "2026-11-30"}) and sara.date.monthBounds({date: "2026-11-30"}) for UTC start and endExclusive in the user time zone. Load exact input schemas with get_my_capabilities. Use direct reads for simple requests.',
      input_schema: { type: 'object', additionalProperties: false, required: ['source'], properties: { source: { type: 'string' } } } } : null
    const paged = paginateCapabilitySnapshot({
      maxBytes: pageBytes,
      items: inventoryItems,
      start,
      activationReceiptOnly,
      scope: cursorScope,
      binding: cursorBinding,
      render: (page, pagination) => {
        const pageSemanticCount = page.semanticCallable.length + page.semanticUnavailable.length
        const sourceSemanticOmitted =
          typeof semanticCapabilities.omitted_count === 'number'
            ? semanticCapabilities.omitted_count
            : null
        return {
          schema: 'sara.runtime-capability-snapshot.v3',
          generated_at: envelopeGeneratedAt,
          principal: tools.principal,
          runtime: {
            surface: pinnedRunToolSurface?.sourceType ?? 'unknown',
            agent_session_id: ctx.input.runtime?.sessionId ?? null,
            agent_session_run_id: ctx.input.runtime?.runId ?? null,
            ...(unknownRunToolSurface
              ? {
                  tool_surface_probe: {
                    status: 'unknown',
                    reason: unknownRunToolSurface.reason,
                    legacy_projection_used: false,
                  },
                }
              : {}),
          },
          ...(selectedToolNames ? { native_schema_activation: {
            accepted_tool_names: twoRail && (payload.include_schemas !== true || selectedSchemaEnd === 0 ||
              pagination.item_offset + pagination.item_count < selectedSchemaEnd) ? [] : selectedToolNames,
            ...(selectedCapabilityBindings.length ? {
              normalizations: selectedCapabilityBindings.map(binding => ({
                field: 'tool_names', original: binding.requested_name, normalized: binding.tool_name,
                authority: 'exact_current_capability_graph', snapshot_ref: graph?.reference ?? null,
              })),
              resolved_capabilities: selectedCapabilityBindings.map(binding => binding.capability),
            } : {}),
            delivery: twoRail ? 'complete_schema_data_in_response_pages' : 'complete_schema_data_on_next_model_request',
            inventory_filtered: false,
            instruction: twoRail
              ? 'The native tool list stays fixed. The complete requested contracts are in these response pages. Repeat the same read with page next and reassemble all fragments before execute(operation, arguments). Contracts remain in the transcript and are not repeated automatically. Loading grants no permission.'
              : activationReceiptOnly
              ? 'Selected exotic schemas are appended as complete data on the next request. In carrier chats invoke them through fixed capability_use; legacy chats retain their already frozen direct tools. The native tool list stays fixed. Full original classic descriptions and schemas are retrieved through the pages below. This activation receipt defers inventory and schema response text to the next page, starting at item zero; repeat the same read with page next only if those response details are needed. The receipt is not a schema body.'
              : 'Selected exotic schemas are appended as complete data on the next request. In carrier chats invoke them through fixed capability_use; legacy chats retain their already frozen direct tools. The native tool list stays fixed. Full original classic descriptions and schemas are retrieved through the pages below. include_schemas independently controls paged schema response data; the receipt is not a partial schema.',
          } } : {}),
          inventory_index: inventoryIndex,
          schema_selection: {
            requested: payload.include_schemas === true,
            scope:
              payload.include_schemas !== true
                ? 'none'
                : selectedToolNames
                  ? 'exact_tool_names'
                  : 'all_available_tools',
            selected_tool_names: selectedToolNames ?? [],
            inventory_filtered: false,
            schema_available_meaning:
              'The complete schema is retrievable for this tool; schema_response_selected states whether this response sequence carries its schema body.',
            completion:
              payload.include_schemas === true
                ? 'For complete contract response data, repeat the same read with page next until pagination.has_more=false. Reassemble each description from tools.description_fragments by fragment_index, concatenating text without separators; reassemble each paged_json_text schema from all indexed input_schema_fragments. Selected exotic schema data is appended on the next model request without changing native tools; full original classic descriptions and schemas require the response pages.'
                : 'No schema bodies were requested.',
          },
          ...((documentQueryContract || codeRunContract) ? { operations: [documentQueryContract, codeRunContract].filter(Boolean) } : {}),
          tools: {
            available: page.availableTools,
            available_total_count: unknownRunToolSurface ? null : availableTools.length,
            available_page_count: page.availableTools.length,
            available_omitted_count: unknownRunToolSurface
              ? null
              : availableTools.length - page.availableTools.length,
            description_fragments: page.availableToolDescriptionFragments,
            description_fragment_page_count: page.availableToolDescriptionFragments.length,
            input_schema_fragments: page.availableToolSchemaFragments,
            input_schema_fragment_page_count: page.availableToolSchemaFragments.length,
            unavailable: page.unavailableTools,
            unavailable_total_count: unknownRunToolSurface
              ? null
              : pinnedRunToolSurface
                ? pinnedRunToolSurface.unavailableTools.length
                : legacyUnavailable.total_count,
            unavailable_page_count: page.unavailableTools.length,
            unavailable_omitted_count: unknownRunToolSurface
              ? null
              : (pinnedRunToolSurface
                  ? pinnedRunToolSurface.unavailableTools.length
                  : legacyUnavailable.total_count) - page.unavailableTools.length,
            unavailable_reason_counts: unavailable.reason_counts,
          },
          semantic_capabilities: {
            ...semanticCapabilities,
            semantic_tool_broker_runtime_readiness: connectorRuntimeReadinessUnknown
              ? 'unknown'
              : 'determined',
            semantic_capability_status_basis: connectorRuntimeReadinessUnknown
              ? 'immutable_graph_qualification_runtime_unknown'
              : 'effective_graph_and_runtime_readiness',
            callable: page.semanticCallable,
            unavailable: page.semanticUnavailable,
            page_count: pageSemanticCount,
            omitted_count:
              sourceSemanticOmitted === null
                ? null
                : sourceSemanticOmitted +
                  semanticCapabilities.callable.length +
                  semanticCapabilities.unavailable.length -
                  pageSemanticCount,
          },
          pagination: {
            ...pagination,
            request_options: requestOptions,
            byte_limit: pageBytes,
          },
          diagnostic_features: selfAwareness.diagnostic_only,
          shadow_features: selfAwareness.shadow_only,
          runtime_build: selfAwareness.runtime_build,
          snapshot_timing: selfAwareness.snapshot_timing,
          connectors: compactConnectorSummary({
            requested: payload.include_connectors !== false,
            manifest: effectiveConnectorManifest,
            graphAvailable: graph !== null,
            inventoryStatus,
            runtimeEnabled: connectorRuntimeReadinessUnknown ? null : brokerReady,
            unavailableReason: graphLoad.unavailable_reason,
          }),
          capability_snapshot_ref: graph?.reference ?? null,
          tool_broker_readiness: brokerReadiness,
          tool_broker_brief_readiness: toolBrokerBriefReadiness,
          opportunity_research_readiness: opportunityResearchReadiness,
          case_research_readiness: caseResearchReadiness,
          memory_firewall_readiness: memoryFirewallReadiness,
          limits: {
            tool_count_available: unknownRunToolSurface ? null : availableTools.length,
            connector_result_level_default: 'preview',
            connector_live_read_count_default: 3,
            shadow_feature_count_max: selfAwareness.limits.shadow_feature_limit,
            model_snapshot_bytes_max: MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES,
          },
        }
      },
    })
    return JSON.stringify(besideOthers ? { ...paged, beside_operation: 'data.change',
      beside_contract: (await import('../surfaces/chat')).DATA_CHANGE_CHAT_CONTRACT } : paged)
  } catch (error) {
    if (error instanceof CapabilityManifestCursorError) {
      return validationError(
        'This capability inventory changed, expired or cannot be resumed. Repeat the same request without page next to restart from the first page.',
        { field: 'page', reason: error.reason },
        { strategy: 'restart_get_my_capabilities_without_next' }
      )
    }
    if (error instanceof CapabilityManifestPageError) {
      return resultPayloadString({
        schema: 'sara.runtime-capability-snapshot-error.v1',
        error_code: 'CAPABILITY_INVENTORY_ENTRY_EXCEEDS_PAGE_BUDGET',
        message:
          'A server-projected capability inventory entry cannot fit in the canonical page budget. No entry was omitted and this inventory cannot continue safely.',
        detected: {
          item_offset: error.itemOffset,
          byte_limit: MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES,
        },
        recovery: {
          strategy: 'report_capability_inventory_contract_error',
        },
      })
    }
    throw error
  }
}
