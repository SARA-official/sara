
import { createHash } from 'node:crypto'
import {
  CanonicalAgentContextDeliveryManifestError,
  parseCanonicalAgentContextDeliveryManifest,
  stripCanonicalAgentContextDeliverySummary,
  type CanonicalAgentContextDeliveryManifest,
} from '../../../../toolbroker/harness/CanonicalAgentContextBuilder'
import { ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER } from '../../../../services/atomic-units/AtomicUnitAssertionDeltaCompactionService'
import { CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA } from '../../tools/executor/references'
import { persistedEvidenceSourcePin } from '../../../../workplanner/EvidenceReopen'

export const CANONICAL_AGENT_CHAT_COMPACTION_CHECKPOINT_SCHEMA =
  'sara.canonical-agent.chat-compaction-checkpoint.v1' as const
export const CANONICAL_AGENT_CHAT_COMPACTION_SOURCE_REVALIDATION_SCHEMA =
  'sara.canonical-agent.chat-compaction-source-revalidation.v1' as const

export function renderChatContextSegmentBoundary(reason: 'capacity' | 'history_authorization' = 'capacity'): string {
  return '[CONTEXT SEGMENT BOUNDARY; writer=canonical_chat_runtime; instruction_authority=false]\n' +
    (reason === 'history_authorization'
      ? 'The prior provider tape no longer matches the currently authorized history. Its original bytes remain in the immutable prior segment; this segment contains freshly authorized history. Unavailable controls are individually marked. Completed actions remain completed and must not be repeated.'
      : 'The provider rejected the previous segment at its input capacity. Its original bytes remain in the immutable prior segment; this segment contains the authorized summary and recent history.')
}

export function renderUnavailableChatControl(sourceIdentity: string): string {
  return JSON.stringify({ type: 'chat_context_unavailable', instruction_authority: false,
    source_identity: sourceIdentity, reason: 'CURRENT_ORIGIN_PROOF_UNAVAILABLE', original_segment_retained: true })
}

/** A stable group label covers every unavailable source; the receipt retains all pointers. */
export function renderChatCompactionSourceNotice(block: Pick<ChatCompactionBlock, 'id' | 'metadata'>): string | null {
  const metadata = objectRecord(block.metadata)
  const sources = parseChatCompactionSourceRevalidationManifest(metadata?.source_revalidation)?.sources
  const count = sources?.filter(source => source.predicate === 'unavailable').length ?? 0
  if (!count) return null
  return JSON.stringify({ type: 'compaction_source_revalidation', instruction_authority: false,
    source_predicate: 'unavailable', source_count: count, status: 'no longer verifiable',
    scope: 'Every checkpoint source with predicate unavailable; no source body is authorized by this notice.',
    source_pointers: `context_delivery_receipt:${block.id}:0`,
    lookup_rule: 'Keep the conversation pointers. Reopen originals through their current readers before relying on details; a pointer never grants source access.' })
}

export interface ChatCompactionRevalidationScope {
  tenant_id: string
  thread_id: string
  actor_user_id: string | null
}

/** Producer inputs for one historical control, never an authorization from its text/hash. */
export interface ChatPromptSourceBinding {
  schema: 'sara.chat-prompt-sources.v1'
  kind: 'prompt' | 'asset_reading'
  scope: ChatCompactionRevalidationScope & {
    actor_user_id: string; session_id: string; run_id: string; turn_id: string; source_message_id: string
  }
  source_identity: string
  message_hash: string
  messages: Array<{ id: string; fingerprint: string }>
  assets: Array<{ ref: string; snapshot: Record<string, unknown> }>
  prompt?: {
    identity_hash: string
    hints_hash: string
    uploads_hash: string
    file_refs: string[]
    templates_hash: string
    discovery_hash: string | null
    tools: Array<{ name: string; description: string; schema_hash: string }>
  }
}

export interface ChatCompactionSourceRevalidationInput {
  source_identity: string
  source_origin: ChatCompactionMessageOrigin
  expires_at?: Date | string | null
}

export interface EvidenceResearchStatusPinStepSnapshot {
  id: string
  tenant_id: string
  session_id: string
  run_id: string
  tool_call_id: string
  tool_key: string
  handler_kind: string
  input_json: unknown
  normalized_input_json: unknown
  result_json: unknown
  result_status: string
  status: string
  error_json: unknown
}

export interface EvidenceResearchStatusRunSnapshot {
  id: string
  tenant_id: string
  user_id: string | null
  thread_id: string | null
  sources_json: unknown
}

interface ChatCompactionSourceRevalidationEntry {
  source_identity: string
  source_origin: ChatCompactionMessageOrigin
  predicate: 'chat_message_context' | 'evidence_research_status_pin' | 'read_summary' | 'unavailable'
  expires_at: string | null
}

interface ChatCompactionSourceRevalidationManifest {
  schema: typeof CANONICAL_AGENT_CHAT_COMPACTION_SOURCE_REVALIDATION_SCHEMA
  scope: ChatCompactionRevalidationScope
  sources: ChatCompactionSourceRevalidationEntry[]
}

export type ChatCompactionCheckpointWithheldReason =
  | 'SOURCE_REVALIDATION_MISSING'
  | 'SOURCE_REVALIDATION_INVALID'
  | 'SOURCE_SCOPE_CHANGED'
  | 'SOURCE_ACCESS_REVOKED'
  | 'SOURCE_RETENTION_EXPIRED'
  | 'SOURCE_REVALIDATION_UNAVAILABLE'
  | 'SOURCE_CONTEXT_CHANGED'

export type ChatCompactionCheckpointResolution<
  TBlock extends ChatCompactionBlock = ChatCompactionBlock,
> =
  | { status: 'none'; block: null }
  | { status: 'reusable'; block: TBlock }
  | {
      status: 'withheld'
      block: TBlock
      reason: ChatCompactionCheckpointWithheldReason
    }

export interface ChatCompactionMessageState {
  semantic_type?: string | null
  id: string
  role: string
  content?: string | null
  /** Hash of the stored text, computed by the database for a message whose text was not loaded. */
  content_sha256?: string | null
  ai_context_enabled?: boolean | null
  agent_session_run_id?: string | null
  created_at: Date
}

export interface ChatCompactionBlock {
  id: string
  block_type: string
  generation: number
  content: string
  metadata: unknown
  created_at: Date
}

export interface ChatCompactionInputMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export type ChatCompactionMessageProvenance =
  | 'user_authored'
  | 'assistant_output'
  | 'structured_tool_call'
  | 'structured_tool_result'
  | 'runtime_instruction'
  | 'runtime_diagnostic'
  | 'runtime_summary'
  | 'runtime_context'

export type ChatCompactionMessageOrigin =
  | 'persisted_chat_message'
  | 'persisted_tool_call'
  | 'persisted_tool_result'
  | 'persisted_compaction_summary'
  | 'persisted_runtime_context'
  | 'runtime_transcript'

export interface ChatCompactionMessageSourceDescriptor {
  message_index: number
  source_identity: string
  origin: ChatCompactionMessageOrigin
  provenance?: ChatCompactionMessageProvenance
  source_run_ref?: string | null
  source_turn_ref?: string | null
  prompt_source_binding?: ChatPromptSourceBinding
}

export interface ChatCompactionPreservedTailEntry {
  message: ChatCompactionInputMessage
  source_identity: string
  source_origin: ChatCompactionMessageOrigin
  provenance: ChatCompactionMessageProvenance
  source_run_ref?: string | null
  source_turn_ref?: string | null
  prompt_source_binding?: ChatPromptSourceBinding
}

export interface ChatCompactionRuntimeSummarySource {
  source_identity?: string | null
  source_origin?: string | null
  source_run_ref?: string | null
}

export interface StructuredToolTranscript {
  type: 'tool_call' | 'tool_calls' | 'tool_result' | 'tool_results'
  tool: string | null
  tools: string[]
  status: string | null
  result: unknown
}

export function isCanonicalChatCompactionSummaryContent(content: string): boolean {
  const normalized = content.trim()
  return (
    normalized.startsWith('[System Summary of Prior Evidence]') ||
    normalized.startsWith(ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER)
  )
}

export function isServerOwnedChatCompactionRuntimeSummary(
  message: ChatCompactionInputMessage,
  source: ChatCompactionRuntimeSummarySource
): boolean {
  if (message.role !== 'system' || !isCanonicalChatCompactionSummaryContent(message.content)) {
    return false
  }
  const identity = source.source_identity?.trim() ?? ''
  if (source.source_origin === 'persisted_compaction_summary') {
    return identity.startsWith('context_block:')
  }
  return (
    source.source_origin === 'runtime_transcript' &&
    (identity.startsWith('agent_session_run:') ||
      (source.source_run_ref?.trim().startsWith('agent_session_run:') ?? false))
  )
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return objectRecord(JSON.parse(value))
    } catch {
      return null
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function exactObjectKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return (
    actual.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  )
}

function recordOnly(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parsePersistedStatusResult(value: unknown): Record<string, unknown> | null {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return null
    }
  }
  return recordOnly(parsed)
}

function parseEvidenceResearchStatusStepSource(input: {
  source_identity: string
  source_origin: ChatCompactionMessageOrigin
}): { stepId: string; kind: 'tool_call' | 'tool_result' } | null {
  if (
    input.source_origin !== 'persisted_tool_call' &&
    input.source_origin !== 'persisted_tool_result'
  ) {
    return null
  }
  const match = /^agent_session_step:([^:]+):tool_(call|result)$/.exec(input.source_identity)
  if (!match) return null
  const kind = match[2] === 'call' ? 'tool_call' : 'tool_result'
  if (
    (input.source_origin === 'persisted_tool_call' && kind !== 'tool_call') ||
    (input.source_origin === 'persisted_tool_result' && kind !== 'tool_result')
  ) {
    return null
  }
  return {
    stepId: match[1]!,
    kind,
  }
}

function isCanonicalRuntimeReferenceMetadata(value: unknown): boolean {
  const metadata = recordOnly(value)
  if (
    !metadata ||
    metadata.schema !== CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA ||
    typeof metadata.canonical_snapshot_hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(metadata.canonical_snapshot_hash)
  ) {
    return false
  }
  if (metadata.snapshot_kind === 'unchanged') {
    return exactObjectKeys(metadata, ['schema', 'snapshot_kind', 'canonical_snapshot_hash'])
  }
  if (metadata.snapshot_kind !== 'canonical') return false
  const allowedKeys = new Set([
    'schema',
    'snapshot_kind',
    'canonical_snapshot_hash',
    'calendar_events',
    'calendars',
    'calendar_series',
    'web_sources',
    'workspace_sources',
    'latest_evidence_research',
    'principal_mail_read',
    'knowledge_page_cursors',
    'knowledge_page_cursors_omitted',
  ])
  return (
    Object.keys(metadata).every((key) => allowedKeys.has(key)) &&
    ['calendar_events', 'calendars', 'calendar_series', 'web_sources', 'workspace_sources'].every(
      (key) => Array.isArray(metadata[key])
    ) &&
    Object.prototype.hasOwnProperty.call(metadata, 'latest_evidence_research') &&
    (metadata.latest_evidence_research == null ||
      (typeof metadata.latest_evidence_research === 'object' &&
        !Array.isArray(metadata.latest_evidence_research))) &&
    (!Object.prototype.hasOwnProperty.call(metadata, 'principal_mail_read') ||
      (typeof metadata.principal_mail_read === 'object' &&
        metadata.principal_mail_read !== null &&
        !Array.isArray(metadata.principal_mail_read)))
  )
}

/**
 * Verifies the only tool-result exception that may survive a chat compaction checkpoint. The
 * result is metadata-only: the exact owner-persisted source pin, never the source bytes.
 */
export function isVerifiedEvidenceResearchStatusPinStep(input: {
  step: EvidenceResearchStatusPinStepSnapshot | null
  researchRun: EvidenceResearchStatusRunSnapshot | null
  sourceIdentities: ReadonlySet<string>
  tenantId: string
  sessionId: string
  threadId: string
  actorUserId: string | null
  disabledAssistantRunIds?: ReadonlySet<string>
}): boolean {
  const { step, researchRun } = input
  if (
    !step ||
    !researchRun ||
    !input.actorUserId ||
    step.tenant_id !== input.tenantId ||
    step.session_id !== input.sessionId ||
    !step.run_id ||
    input.disabledAssistantRunIds?.has(step.run_id) ||
    step.tool_key !== 'evidence_research_status_read' ||
    step.handler_kind !== 'canonical_executor' ||
    step.status !== 'completed' ||
    step.result_status !== 'success' ||
    step.error_json != null ||
    !step.tool_call_id ||
    researchRun.tenant_id !== input.tenantId ||
    researchRun.user_id !== input.actorUserId ||
    researchRun.thread_id !== input.threadId
  ) {
    return false
  }

  const callIdentity = `agent_session_step:${step.id}:tool_call`
  const resultIdentity = `agent_session_step:${step.id}:tool_result`
  if (!input.sourceIdentities.has(callIdentity) || !input.sourceIdentities.has(resultIdentity)) {
    return false
  }

  const normalizedInput = objectRecord(step.normalized_input_json)
  const storedInput = objectRecord(step.input_json)
  const payload = normalizedInput ?? storedInput
  if (
    !payload ||
    !exactObjectKeys(payload, ['run_id', 'source_ref']) ||
    typeof payload.run_id !== 'string' ||
    !payload.run_id ||
    typeof payload.source_ref !== 'string' ||
    !payload.source_ref
  ) {
    return false
  }
  if (
    normalizedInput &&
    storedInput &&
    (!exactObjectKeys(storedInput, ['run_id', 'source_ref']) ||
      storedInput.run_id !== payload.run_id ||
      storedInput.source_ref !== payload.source_ref)
  ) {
    return false
  }
  if (researchRun.id !== payload.run_id) return false

  const resultEnvelope = recordOnly(step.result_json)
  if (
    !resultEnvelope ||
    !Object.prototype.hasOwnProperty.call(resultEnvelope, 'tool_result') ||
    Object.keys(resultEnvelope).some(
      (key) => !['tool_result', 'runtime_references'].includes(key)
    ) ||
    (Object.prototype.hasOwnProperty.call(resultEnvelope, 'runtime_references') &&
      !isCanonicalRuntimeReferenceMetadata(resultEnvelope.runtime_references))
  ) {
    return false
  }
  const statusResult = parsePersistedStatusResult(resultEnvelope.tool_result)
  if (
    !statusResult ||
    !exactObjectKeys(statusResult, ['schema', 'run', 'source_pin']) ||
    statusResult.schema !== 'sara.evidence-research-status.v1'
  ) {
    return false
  }
  const resultRun = objectRecord(statusResult.run)
  const sourcePin = objectRecord(statusResult.source_pin)
  if (
    !resultRun ||
    !exactObjectKeys(resultRun, ['id']) ||
    resultRun.id !== payload.run_id ||
    !sourcePin
  ) {
    return false
  }

  const storedSources = Array.isArray(researchRun.sources_json) ? researchRun.sources_json : []
  const matchingSources = storedSources
    .map(objectRecord)
    .filter((source): source is Record<string, unknown> => source?.ref === payload.source_ref)
  if (matchingSources.length !== 1) return false

  const expectedPin = persistedEvidenceSourcePin(matchingSources[0]!)
  const allowedPinKeys = Object.keys(expectedPin) as Array<keyof typeof expectedPin>
  return (
    exactObjectKeys(sourcePin, allowedPinKeys) &&
    allowedPinKeys.every((key) => sourcePin[key] === expectedPin[key])
  )
}

function normalizedScope(value: unknown): ChatCompactionRevalidationScope | null {
  const record = objectRecord(value)
  if (
    !record ||
    typeof record.tenant_id !== 'string' ||
    !record.tenant_id.trim() ||
    typeof record.thread_id !== 'string' ||
    !record.thread_id.trim() ||
    (record.actor_user_id !== null && typeof record.actor_user_id !== 'string')
  ) {
    return null
  }
  return {
    tenant_id: record.tenant_id.trim(),
    thread_id: record.thread_id.trim(),
    actor_user_id:
      typeof record.actor_user_id === 'string' ? record.actor_user_id.trim() || null : null,
  }
}

function normalizedExpiry(value: unknown): string | null | undefined {
  if (value == null) return null
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value.toISOString() : undefined
  if (typeof value !== 'string') return undefined
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined
}

function sourceRevalidationPredicate(input: {
  source_identity: string
  source_origin: ChatCompactionMessageOrigin
  verifiedReadSummaryIds?: ReadonlySet<string>
  verifiedEvidenceResearchStatusPinStepIds?: ReadonlySet<string>
}): ChatCompactionSourceRevalidationEntry['predicate'] {
  if (
    input.source_origin === 'persisted_chat_message' &&
    input.source_identity.startsWith('chat_message:') &&
    input.source_identity.length > 'chat_message:'.length
  ) {
    return 'chat_message_context'
  }
  if (input.source_origin === 'persisted_tool_result' && /^read_summary:[a-f0-9]{64}$/.test(input.source_identity) && input.verifiedReadSummaryIds?.has(input.source_identity.slice(13))) return 'read_summary'
  const evidenceStep = parseEvidenceResearchStatusStepSource(input)
  return evidenceStep && input.verifiedEvidenceResearchStatusPinStepIds?.has(evidenceStep.stepId)
    ? 'evidence_research_status_pin'
    : 'unavailable'
}

export function buildChatCompactionSourceRevalidationManifest(input: {
  scope: ChatCompactionRevalidationScope
  sources: readonly ChatCompactionSourceRevalidationInput[]
  verifiedReadSummaryIds?: ReadonlySet<string>
  verifiedEvidenceResearchStatusPinStepIds?: ReadonlySet<string>
}): ChatCompactionSourceRevalidationManifest {
  const scope = normalizedScope(input.scope)
  if (!scope) {
    throw new CanonicalAgentContextDeliveryManifestError('CHAT_COMPACTION_SOURCE_SCOPE_INVALID')
  }
  const sources = input.sources.map((source) => {
    const sourceIdentity = source.source_identity.trim()
    const expiresAt = normalizedExpiry(source.expires_at)
    if (!sourceIdentity || sourceIdentity.length > 300 || expiresAt === undefined) {
      throw new CanonicalAgentContextDeliveryManifestError(
        'CHAT_COMPACTION_SOURCE_REVALIDATION_INVALID'
      )
    }
    return {
      source_identity: sourceIdentity,
      source_origin: source.source_origin,
      predicate: sourceRevalidationPredicate({
        source_identity: sourceIdentity,
        source_origin: source.source_origin,
        verifiedReadSummaryIds: input.verifiedReadSummaryIds,
        verifiedEvidenceResearchStatusPinStepIds: input.verifiedEvidenceResearchStatusPinStepIds,
      }),
      expires_at: expiresAt,
    }
  })
  if (sources.length === 0) {
    throw new CanonicalAgentContextDeliveryManifestError(
      'CHAT_COMPACTION_SOURCE_REVALIDATION_EMPTY'
    )
  }
  return {
    schema: CANONICAL_AGENT_CHAT_COMPACTION_SOURCE_REVALIDATION_SCHEMA,
    scope,
    sources,
  }
}

function parseChatCompactionSourceRevalidationManifest(
  value: unknown
): ChatCompactionSourceRevalidationManifest | null {
  const record = objectRecord(value)
  const scope = normalizedScope(record?.scope)
  if (
    record?.schema !== CANONICAL_AGENT_CHAT_COMPACTION_SOURCE_REVALIDATION_SCHEMA ||
    !scope ||
    !Array.isArray(record.sources) ||
    record.sources.length === 0
  ) {
    return null
  }
  const sources: ChatCompactionSourceRevalidationEntry[] = []
  for (const value of record.sources) {
    const source = objectRecord(value)
    const expiresAt = normalizedExpiry(source?.expires_at)
    if (
      !source ||
      typeof source.source_identity !== 'string' ||
      !source.source_identity.trim() ||
      source.source_identity.trim().length > 300 ||
      !CHAT_COMPACTION_MESSAGE_ORIGINS.has(source.source_origin as ChatCompactionMessageOrigin) ||
      (source.predicate !== 'chat_message_context' &&
        source.predicate !== 'read_summary' &&
        source.predicate !== 'evidence_research_status_pin' &&
        source.predicate !== 'unavailable') ||
      expiresAt === undefined
    ) {
      return null
    }
    const sourceIdentity = source.source_identity.trim()
    const sourceOrigin = source.source_origin as ChatCompactionMessageOrigin
    const predicateMatchesOrigin =
      source.predicate === 'chat_message_context'
        ? sourceRevalidationPredicate({
            source_identity: sourceIdentity,
            source_origin: sourceOrigin,
          }) === 'chat_message_context'
        : source.predicate === 'read_summary'
          ? sourceOrigin === 'persisted_tool_result' && /^read_summary:[a-f0-9]{64}$/.test(sourceIdentity)
        : source.predicate === 'evidence_research_status_pin'
          ? parseEvidenceResearchStatusStepSource({
              source_identity: sourceIdentity,
              source_origin: sourceOrigin,
            }) !== null
          : sourceRevalidationPredicate({
              source_identity: sourceIdentity,
              source_origin: sourceOrigin,
            }) === 'unavailable'
    if (!predicateMatchesOrigin) {
      return null
    }
    sources.push({
      source_identity: sourceIdentity,
      source_origin: sourceOrigin,
      predicate: source.predicate,
      expires_at: expiresAt,
    })
  }
  return {
    schema: CANONICAL_AGENT_CHAT_COMPACTION_SOURCE_REVALIDATION_SCHEMA,
    scope,
    sources,
  }
}

const CHAT_COMPACTION_MESSAGE_ROLES = new Set<ChatCompactionInputMessage['role']>([
  'user',
  'assistant',
  'system',
])
const CHAT_COMPACTION_MESSAGE_PROVENANCE = new Set<ChatCompactionMessageProvenance>([
  'user_authored',
  'assistant_output',
  'structured_tool_call',
  'structured_tool_result',
  'runtime_instruction',
  'runtime_diagnostic',
  'runtime_summary',
  'runtime_context',
])
const CHAT_COMPACTION_MESSAGE_ORIGINS = new Set<ChatCompactionMessageOrigin>([
  'persisted_chat_message',
  'persisted_tool_call',
  'persisted_tool_result',
  'persisted_compaction_summary',
  'persisted_runtime_context',
  'runtime_transcript',
])

function parsePreservedTailEntry(value: unknown): ChatCompactionPreservedTailEntry | null {
  const record = objectRecord(value)
  const message = objectRecord(record?.message)
  if (
    !record ||
    !message ||
    !CHAT_COMPACTION_MESSAGE_ROLES.has(message.role as ChatCompactionInputMessage['role']) ||
    typeof message.content !== 'string' ||
    typeof record.source_identity !== 'string' ||
    !record.source_identity.trim() ||
    !CHAT_COMPACTION_MESSAGE_ORIGINS.has(record.source_origin as ChatCompactionMessageOrigin) ||
    !CHAT_COMPACTION_MESSAGE_PROVENANCE.has(record.provenance as ChatCompactionMessageProvenance)
  ) {
    return null
  }
  for (const [field, prefix] of [['source_run_ref', 'agent_session_run:'], ['source_turn_ref', 'chat_turn:']] as const) {
    const ref = record[field]
    if (ref != null && (typeof ref !== 'string' || !ref.startsWith(prefix) ||
        ref.length <= prefix.length || ref.length > 300)) return null
  }
  // Navigation is retainable checkpoint syntax, not a verified fact. Its current
  // source authority is still checked by the checkpoint/replay readers.
  const persistedPointer = message.role === 'system' && record.source_origin === 'persisted_compaction_summary' &&
    /^context_block:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(record.source_identity) &&
    message.content.startsWith('[Compacted conversation: original-message and step pointers]\n')
  if (
    record.provenance === 'runtime_summary' && !persistedPointer &&
    !isServerOwnedChatCompactionRuntimeSummary(
      {
        role: message.role as ChatCompactionInputMessage['role'],
        content: message.content,
      },
      {
        source_identity: record.source_identity,
        source_origin: record.source_origin as ChatCompactionMessageOrigin,
      }
    )
  ) {
    return null
  }
  return {
    message: {
      role: message.role as ChatCompactionInputMessage['role'],
      content: message.content,
    },
    source_identity: record.source_identity.trim().slice(0, 300),
    source_origin: record.source_origin as ChatCompactionMessageOrigin,
    provenance: record.provenance as ChatCompactionMessageProvenance,
    ...(typeof record.source_run_ref === 'string' ? { source_run_ref: record.source_run_ref } : {}),
    ...(typeof record.source_turn_ref === 'string' ? { source_turn_ref: record.source_turn_ref } : {}),
    ...(record.prompt_source_binding ? { prompt_source_binding: record.prompt_source_binding as ChatPromptSourceBinding } : {}),
  }
}

function structuredToolTranscriptCandidate(
  content: string,
  allowRuntimeEnvelope: boolean
): string | null {
  const trimmed = content.trim()
  if (trimmed.startsWith('{')) return trimmed
  if (!allowRuntimeEnvelope) return null
  const marker = 'Result payload:'
  const markerIndex = trimmed.indexOf(marker)
  if (markerIndex < 0) return null
  const candidate = trimmed.slice(markerIndex + marker.length).trim()
  return candidate.startsWith('{') ? candidate : null
}

export function parseStructuredToolTranscript(
  content: string,
  allowRuntimeEnvelope = false
): StructuredToolTranscript | null {
  const candidate = structuredToolTranscriptCandidate(content, allowRuntimeEnvelope)
  if (!candidate) return null
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return null
    const type = typeof parsed.type === 'string' ? parsed.type : ''
    if (!['tool_call', 'tool_calls', 'tool_result', 'tool_results'].includes(type)) return null
    const tools = new Set<string>()
    const addTool = (value: unknown) => {
      if (typeof value === 'string' && value.trim()) tools.add(value)
    }
    addTool(parsed.tool)
    for (const value of [parsed.tool_calls, parsed.tool_results]) {
      if (!Array.isArray(value)) continue
      for (const item of value) {
        if (item && typeof item === 'object') addTool((item as Record<string, unknown>).tool)
      }
    }
    return {
      type: type as StructuredToolTranscript['type'],
      tool: typeof parsed.tool === 'string' ? parsed.tool : null,
      tools: Array.from(tools),
      status: typeof parsed.status === 'string' ? parsed.status : null,
      result: 'result' in parsed ? parsed.result : null,
    }
  } catch {
    return null
  }
}

export function structuredToolUseIdsForCompaction(
  content: string,
  allowRuntimeEnvelope = false
): string[] {
  const candidate = structuredToolTranscriptCandidate(content, allowRuntimeEnvelope)
  if (!candidate) return []
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return []
    const ids = new Set<string>()
    const addId = (value: unknown) => {
      if (typeof value === 'string' && value.trim()) ids.add(value.trim().slice(0, 300))
    }
    addId(parsed.tool_use_id)
    for (const value of [parsed.tool_calls, parsed.tool_results]) {
      if (!Array.isArray(value)) continue
      for (const item of value) {
        if (item && typeof item === 'object') addId((item as Record<string, unknown>).tool_use_id)
      }
    }
    return [...ids]
  } catch {
    return []
  }
}

export function shouldCarryIntoChatCompaction(
  message: ChatCompactionInputMessage,
  provenance?: ChatCompactionMessageProvenance,
  source: ChatCompactionRuntimeSummarySource = {}
): boolean {
  const content = message.content?.trim()
  if (!content) return false
  if (provenance) {
    if (provenance === 'user_authored') return message.role === 'user'
    if (provenance === 'structured_tool_call') {
      const structured = parseStructuredToolTranscript(content, true)
      return structured?.type === 'tool_call' || structured?.type === 'tool_calls'
    }
    if (provenance === 'structured_tool_result') {
      const structured = parseStructuredToolTranscript(content, true)
      return structured?.type === 'tool_result' || structured?.type === 'tool_results'
    }
    if (provenance === 'runtime_summary') {
      return isServerOwnedChatCompactionRuntimeSummary(message, source)
    }
    return false
  }
  if (message.role === 'user') {
    return !content.startsWith('SYSTEM WAKEUP:') && !content.startsWith('[SYSTEM DIAGNOSTIC]:')
  }
  if (message.role === 'assistant') return Boolean(parseStructuredToolTranscript(content))
  if (message.role === 'system') return false
  return false
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function chatCompactionContextFingerprint(
  messages: ChatCompactionMessageState[],
  cutoffAt: Date
): string {
  const cutoffMs = cutoffAt.getTime()
  const state = messages
    .filter((message) => message.created_at.getTime() <= cutoffMs &&
      !(message.role === 'assistant' && message.semantic_type === 'understanding') &&
      !(message.role === 'system' && message.semantic_type === 'background_handoff'))
    .map((message) => ({
      id: message.id,
      role: message.role,
      context_enabled: message.ai_context_enabled !== false,
      agent_session_run_id: message.agent_session_run_id ?? null,
      created_at: message.created_at.toISOString(),
      content_sha256: message.content == null && message.content_sha256 ? message.content_sha256 : hash(message.content ?? ''),
    }))
    .sort((left, right) => {
      const timeDelta = left.created_at.localeCompare(right.created_at)
      return timeDelta !== 0 ? timeDelta : left.id.localeCompare(right.id)
    })
  return hash(JSON.stringify(state))
}

export function buildChatCompactionCheckpointMetadata(input: {
  messages: ChatCompactionMessageState[]
  cutoffAt: Date
  runtimeReferences: Record<string, unknown>
  contextDeliveryManifest?: CanonicalAgentContextDeliveryManifest | null
  preservedTail?: readonly ChatCompactionPreservedTailEntry[]
  sourceRevalidation?: ChatCompactionSourceRevalidationManifest | null
}): Record<string, unknown> {
  const preservedTail = (input.preservedTail ?? []).map((entry) => {
    const parsed = parsePreservedTailEntry(entry)
    if (!parsed) {
      throw new CanonicalAgentContextDeliveryManifestError('CHAT_COMPACTION_PRESERVED_TAIL_INVALID')
    }
    return parsed
  })
  return {
    schema: CANONICAL_AGENT_CHAT_COMPACTION_CHECKPOINT_SCHEMA,
    cutoff_created_at: input.cutoffAt.toISOString(),
    context_state_fingerprint: chatCompactionContextFingerprint(input.messages, input.cutoffAt),
    runtime_references: input.runtimeReferences,
    preserved_tail: preservedTail,
    ...(input.sourceRevalidation ? { source_revalidation: input.sourceRevalidation } : {}),
    ...(input.contextDeliveryManifest
      ? { context_delivery_manifest: input.contextDeliveryManifest }
      : {}),
  }
}

export function preservedTailFromCompactionBlock(
  block: ChatCompactionBlock | null
): ChatCompactionPreservedTailEntry[] {
  const metadata = objectRecord(block?.metadata)
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, 'preserved_tail')) return []
  if (!Array.isArray(metadata.preserved_tail)) {
    throw new CanonicalAgentContextDeliveryManifestError('CHAT_COMPACTION_PRESERVED_TAIL_INVALID')
  }
  return metadata.preserved_tail.map((entry) => {
    const parsed = parsePreservedTailEntry(entry)
    if (!parsed) {
      throw new CanonicalAgentContextDeliveryManifestError('CHAT_COMPACTION_PRESERVED_TAIL_INVALID')
    }
    return parsed
  })
}

export function contextDeliveryManifestFromCompactionBlock(
  block: ChatCompactionBlock | null
): CanonicalAgentContextDeliveryManifest | null {
  const metadata = objectRecord(block?.metadata)
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, 'context_delivery_manifest')) {
    return null
  }
  const manifest = parseCanonicalAgentContextDeliveryManifest(metadata.context_delivery_manifest)
  if (!manifest) {
    throw new CanonicalAgentContextDeliveryManifestError(
      'CONTEXT_DELIVERY_CHECKPOINT_MANIFEST_INVALID'
    )
  }
  return manifest
}

/** Conversation-only Atomic summaries can be revalidated from their actual dependencies.
 * A legacy manifest also listed omitted control messages and the untouched read tail. Those
 * entries are not summarized evidence; the caller separately revalidates every retained read.
 */
export function isRevalidatedChatOnlyAtomicSummary(input: {
  block: ChatCompactionBlock; messages: ChatCompactionMessageState[];
  threadId: string; runIds: ReadonlySet<string>; toolSessionIds: ReadonlySet<string>;
}): boolean {
  const metadata = objectRecord(input.block.metadata)
  const manifest = parseCanonicalAgentContextDeliveryManifest(metadata?.context_delivery_manifest)
  if (!manifest) return false
  const content = stripCanonicalAgentContextDeliverySummary(input.block.content, manifest)
  const prefix = `${ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER}\n`
  if (!content.startsWith(prefix)) return false
  let deltas: unknown
  try { deltas = JSON.parse(content.slice(prefix.length)) } catch { return false }
  if (!Array.isArray(deltas) || !deltas.length) return false
  const keys = (value: Record<string, unknown>, expected: string[]) =>
    Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key))
  return deltas.every(value => {
    const delta = objectRecord(value)
    if (!delta) return false
    if (delta.kind === 'user_message') {
      const source = objectRecord(delta.provenance)
      if (!keys(delta, ['kind', 'exact_text', 'provenance']) || !source ||
          !keys(source, ['kind', 'source_identity', 'source_origin']) || source.kind !== 'persisted_user_message' ||
          source.source_origin !== 'persisted_chat_message' || typeof source.source_identity !== 'string' ||
          !source.source_identity.startsWith('chat_message:')) return false
      const identity = source.source_identity
      return input.messages.some(message => message.id === identity.slice(13) &&
        message.role === 'user' && message.ai_context_enabled !== false && message.content === delta.exact_text)
    }
    if (delta.kind === 'omission') {
      const coverage = objectRecord(delta.coverage), source = objectRecord(delta.provenance)
      return keys(delta, ['kind', 'coverage', 'provenance', 'instruction_authority', 'semantic_truth']) &&
        delta.instruction_authority === false && delta.semantic_truth === false && !!coverage && !!source &&
        keys(coverage, ['omitted_count', 'reason']) && coverage.reason === 'non_authoritative_runtime_message' &&
        Number.isInteger(coverage.omitted_count) && Number(coverage.omitted_count) > 0 &&
        keys(source, ['kind', 'message_provenance', 'source_identity', 'source_origin']) &&
        source.kind === 'runtime_message_exclusion' &&
        ['runtime_context', 'runtime_instruction', 'runtime_diagnostic'].includes(String(source.message_provenance)) &&
        typeof source.source_identity === 'string' && source.source_origin === 'runtime_transcript'
    }
    if (delta.kind === 'active_object_ref') return keys(delta, ['kind', 'object_ref']) && delta.object_ref === `task:${input.threadId}`
    if (delta.kind === 'run_ref') return keys(delta, ['kind', 'run_ref', 'status']) &&
      typeof delta.run_ref === 'string' && delta.run_ref.startsWith('agent_session_run:') &&
      input.runIds.has(delta.run_ref.slice(18)) && typeof delta.status === 'string'
    if (delta.kind === 'tool_session_state') return keys(delta, ['kind', 'run_ref', 'status', 'exact_text', 'provenance']) &&
      typeof delta.run_ref === 'string' && delta.run_ref.startsWith('tool_broker_session:') &&
      input.toolSessionIds.has(delta.run_ref.slice(20)) && typeof delta.status === 'string' &&
      delta.exact_text === null && delta.provenance === null
    return false // Evidence, claims and nested summaries still require their original source proofs.
  })
}

/** The one checkpoint that bounds the visible history of this message; whether it is still valid is checked separately. */
export function chatCompactionCandidate<TBlock extends ChatCompactionBlock>(input: {
  blocks: readonly TBlock[]
  targetMessageCreatedAt: Date | null
  targetUserMessageId?: string | null
}): TBlock | null {
  return input.blocks.find(block => {
    if (block.block_type !== 'transcript_summary') return false
    const metadata = objectRecord(block.metadata)
    const sameReadSummaryTurn = Boolean(input.targetUserMessageId &&
      (metadata?.read_summary_kind === 'model_written' || metadata?.read_summary_kind === 'read_reference') && metadata.read_summary_user_message_id === input.targetUserMessageId)
    return !input.targetMessageCreatedAt || block.created_at.getTime() < input.targetMessageCreatedAt.getTime() || sameReadSummaryTurn
  }) ?? null
}

export function chatCompactionBoundaryBlock<TBlock extends ChatCompactionBlock>(
  resolution: ChatCompactionCheckpointResolution<TBlock>
): TBlock | null {
  return resolution.status === 'none' ? null : resolution.block
}

export function messagesAfterChatCompactionBoundary<
  TBlock extends ChatCompactionBlock,
  TMessage extends { created_at: Date },
>(
  resolution: ChatCompactionCheckpointResolution<TBlock>,
  messages: readonly TMessage[]
): TMessage[] {
  const boundary = chatCompactionBoundaryBlock(resolution)
  return boundary
    ? messages.filter((message) => message.created_at.getTime() > boundary.created_at.getTime())
    : [...messages]
}

export function runtimeReferencesFromCompactionBlock(block: ChatCompactionBlock | null): unknown {
  const metadata = objectRecord(block?.metadata)
  return objectRecord(metadata?.runtime_references)
}

function boundedString(value: unknown, max = 400): string | number | boolean | null | undefined {
  if (typeof value === 'string') return value.trim().slice(0, max)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  return undefined
}

const OMITTED_OBSERVATION_FIELDS =
  /(?:^|_)(?:body|content|html|raw|prompt|instruction|text)(?:_|$)/i
const PRIORITY_RESULT_FIELDS = [
  'schema',
  'status',
  'partial',
  'error_code',
  'message',
  'what_went_wrong',
  'retryable_by_agent',
  'corrective_action',
  'intent',
  'coverage',
  'warnings',
  'next_actions',
  'run_id',
  'session_id',
  'dossier_ref',
  'artifact_ref',
  'selection',
  'truncation',
  'records',
  'sources',
]

function compactRecord(value: unknown): unknown {
  const record = objectRecord(value)
  if (!record) return boundedString(value)
  const keys = [
    'ref',
    'id',
    'title',
    'subtitle',
    'date',
    'status',
    'source',
    'provider',
    'customer_name',
    'invoice_number',
    'deal_title',
  ]
  return Object.fromEntries(
    keys.flatMap((key) => {
      const compacted = boundedString(record[key], key === 'subtitle' ? 240 : 160)
      return compacted === undefined ? [] : [[key, compacted]]
    })
  )
}

function compactValue(value: unknown, depth = 0, parentKey = ''): unknown {
  if (depth > 4) return '[depth-limited]'
  const scalar = boundedString(value)
  if (scalar !== undefined) return scalar
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 12)
      .map((item) =>
        parentKey === 'records' || parentKey === 'sources'
          ? compactRecord(item)
          : compactValue(item, depth + 1, parentKey)
      )
    if (value.length > items.length) items.push(`[${value.length - items.length} more]`)
    return items
  }
  const record = objectRecord(value)
  if (!record) return null
  const priority = PRIORITY_RESULT_FIELDS.filter((key) => key in record)
  const remaining = Object.keys(record)
    .filter((key) => !priority.includes(key) && !OMITTED_OBSERVATION_FIELDS.test(key))
    .sort()
  const keys = [...priority, ...remaining].slice(0, 24)
  return Object.fromEntries(keys.map((key) => [key, compactValue(record[key], depth + 1, key)]))
}

export function summarizeStructuredToolResultForCompaction(
  content: string,
  maxChars = 2_400,
  allowRuntimeEnvelope = false
): string | null {
  const candidate = structuredToolTranscriptCandidate(content, allowRuntimeEnvelope)
  const transcript = candidate ? objectRecord(candidate) : null
  if (!transcript) return null
  const type = transcript.type
  if (type !== 'tool_result' && type !== 'tool_results') return null
  const source =
    type === 'tool_result'
      ? (objectRecord(transcript.result) ?? transcript.result)
      : Array.isArray(transcript.tool_results)
        ? transcript.tool_results.map((item) => {
            const record = objectRecord(item)
            return record
              ? {
                  tool: boundedString(record.tool, 160),
                  status: boundedString(record.status, 80),
                  result: objectRecord(record.result) ?? record.result,
                }
              : item
          })
        : transcript.tool_results
  const compacted = compactValue(source, 0, 'result')
  const rendered = JSON.stringify(compacted)
  return rendered.length <= maxChars ? rendered : `${rendered.slice(0, maxChars - 1)}…`
}
