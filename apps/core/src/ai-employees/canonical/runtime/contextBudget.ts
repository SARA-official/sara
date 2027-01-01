import { resolveRequestOutputLimit } from '../../../ai-runtime/capabilities/outputLimit'
import type { ProviderModelCapability } from '../../../ai-runtime/capabilities'
import type { ChatMessage, NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import { runtimeEventDedupId } from './emitRuntimeEvent'
import type { Db } from './loopHelpers'

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000
export const DEFAULT_MAX_TRANSCRIPT_MESSAGES = 999
export const DEFAULT_COMPRESSION_TRIGGER_RATIO = 0.8
export const DEFAULT_PRESERVE_RECENT_MESSAGES = 50
export const DEFAULT_TOKEN_COUNTING_STRATEGY = 'conservative_estimate' as const
/** The size the instruction of the working note asks for. The recent steps of a compaction leave it free. */
export const COMPACT_NOTE_TOKENS = 6_000

export type ContextBudgetTokenCountingStrategy = typeof DEFAULT_TOKEN_COUNTING_STRATEGY

export interface ContextBudgetRuntimeFlags {
  enabled?: boolean
  max_transcript_messages?: number | null
  context_window_tokens?: number | null
  compression_trigger_ratio?: number | null
  compression_trigger_tokens?: number | null
  preserve_recent_messages?: number | null
  token_counting_strategy?: ContextBudgetTokenCountingStrategy | string | null
}

export interface ResolvedContextBudgetPolicy {
  lastProviderUsage?: ContextBudgetProviderUsage | null
  enabled: boolean
  maxTranscriptMessages: number
  contextWindowTokens: number
  compressionTriggerRatio: number
  compressionTriggerTokens: number
  effectivePromptTriggerTokens: number
  preserveRecentMessages: number
  outputReserveTokens: number
  tokenCountingStrategy: ContextBudgetTokenCountingStrategy
  messageCountTriggerEnabled?: boolean
  modelInputLimitTokens?: number
  requireProviderCapacityRejection?: boolean
}

export interface ResolveContextBudgetPolicyInput {
  runtimeFlags?: Record<string, unknown> | null
  capability?: ProviderModelCapability | null
  maxOutputTokens?: number | null
  frozenChat?: boolean
  thinkingEnabled?: boolean
  /** Server-bound B snapshot; does not change provider output or context limits. */
  proactiveChat?: boolean
}

export interface RuntimePromptTokenEstimateInput {
  systemPrompt: string
  messages: ChatMessage[]
  tools?: NativeToolDefinition[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function resolveContextBudgetFlags(
  runtimeFlags: Record<string, unknown> | null | undefined
): ContextBudgetRuntimeFlags {
  const root = asRecord(runtimeFlags)
  const contextBudget = asRecord(root?.context_budget)
  return (contextBudget || {}) as ContextBudgetRuntimeFlags
}

/**
 * The selected model owns its window. A declared profile window supplies a missing catalogue
 * value. Never report the planning default as measured capacity.
 */
export function knownContextWindowTokens(
  runtimeFlags: Record<string, unknown> | null | undefined, capability: ProviderModelCapability | null | undefined
): number | null {
  const modelWindow = finiteNumber(capability?.contextWindow)
  if (modelWindow !== null && modelWindow > 0) return modelWindow
  const storedWindow = finiteNumber(resolveContextBudgetFlags(runtimeFlags).context_window_tokens)
  return storedWindow !== null && storedWindow > 0 ? storedWindow : null
}

export function resolveContextBudgetPolicy(
  input: ResolveContextBudgetPolicyInput
): ResolvedContextBudgetPolicy {
  const flags = resolveContextBudgetFlags(input.runtimeFlags)
  const contextWindowTokens = knownContextWindowTokens(input.runtimeFlags, input.capability) ??
    DEFAULT_CONTEXT_WINDOW_TOKENS
  // A previously saved absolute threshold was authoritative. Read it as its share of the
  // original window until the percentage is edited. Never write defaults on a read.
  const legacyTokens = finiteNumber(flags.compression_trigger_tokens)
  const originalWindow = finiteNumber(flags.context_window_tokens) ?? contextWindowTokens
  const savedRatio = finiteNumber(flags.compression_trigger_ratio)
  const legacy = legacyTokens !== null && legacyTokens > 0 && originalWindow > 0
  const triggerRatio = legacy ? legacyTokens / originalWindow
    : savedRatio !== null && savedRatio > 0 ? savedRatio : DEFAULT_COMPRESSION_TRIGGER_RATIO
  const compressionTriggerTokens = Math.floor(legacy
    ? contextWindowTokens * legacyTokens / originalWindow
    : contextWindowTokens * triggerRatio)
  const outputLimit = resolveRequestOutputLimit({ explicit: input.maxOutputTokens, capability: input.capability })
  const modelInputLimit = finiteNumber(input.thinkingEnabled
    ? input.capability?.maxThinkingInputTokens ?? input.capability?.maxInputTokens
    : input.capability?.maxInputTokens)

  // The model's input ceiling is separate from its maximum output. All tool data
  // is already part of the input. Report the answer space at the threshold only.
  const promptTrigger = Math.min(compressionTriggerTokens, contextWindowTokens, modelInputLimit ?? contextWindowTokens)
  const room = contextWindowTokens - promptTrigger
  const outputReserveTokens = Math.min(room, outputLimit.maxTokens ?? room, input.capability?.maxOutputTokens ?? room)

  return {
    enabled: flags.enabled !== false,
    maxTranscriptMessages: clampInteger(
      finiteNumber(flags.max_transcript_messages) ?? DEFAULT_MAX_TRANSCRIPT_MESSAGES,
      1,
      9_999
    ),
    contextWindowTokens,
    compressionTriggerRatio: triggerRatio,
    compressionTriggerTokens,
    effectivePromptTriggerTokens: promptTrigger,
    preserveRecentMessages: clampInteger(
      finiteNumber(flags.preserve_recent_messages) ?? DEFAULT_PRESERVE_RECENT_MESSAGES,
      1,
      999
    ),
    outputReserveTokens,
    tokenCountingStrategy: DEFAULT_TOKEN_COUNTING_STRATEGY,
    messageCountTriggerEnabled: false,
    requireProviderCapacityRejection: false,
    ...(modelInputLimit !== null ? { modelInputLimitTokens: modelInputLimit } : {}),
  }
}

/** The policy of the main chat request: the share of the window saved in the settings, 80 % unless someone changed it. */
export function chatCompactPolicy(input: ResolveContextBudgetPolicyInput): ResolvedContextBudgetPolicy {
  return resolveContextBudgetPolicy({ ...input, frozenChat: true })
}

export function estimateTextTokensConservative(value: string): number {
  if (!value) return 0
  return Math.ceil(value.length / 3)
}

/** The count of the compaction: characters/3, except that a character beyond plain ASCII counts its UTF-8 bytes/3. Plain
 * ASCII counts as above. A Chinese or Japanese character is three bytes and so one token. For a Chinese one DeepSeek
 * documents about 0.6 token and Qwen 0.56 to 0.67, where characters/3 counted 0.33 and let the window overflow. */
export function estimateCompactionTokens(value: string): number {
  return Math.ceil(Buffer.byteLength(value, 'utf8') / 3)
}

export function estimateRuntimePromptTokens(input: RuntimePromptTokenEstimateInput): number {
  const systemTokens = estimateTextTokensConservative(input.systemPrompt)
  const messageTokens = input.messages.reduce(
    (total, message) => total + estimateTextTokensConservative(message.content || '') + 4,
    0
  )
  const toolTokens = input.tools?.length
    ? estimateTextTokensConservative(JSON.stringify(input.tools)) + input.tools.length * 8
    : 0
  return systemTokens + messageTokens + toolTokens
}

/**
 * Count the assembled provider input, never the loop's unsent context or transcript wrappers.
 * This remains a character heuristic, not the provider's measured token usage or a token bound.
 * Images/tools are counted only where the provider adapter actually placed them.
 */
export function estimateProviderPromptTokens(request: Record<string, unknown>): number {
  const prompt = Object.fromEntries(
    Object.entries(request).filter(([key, value]) =>
      value !== undefined && ['system', 'instructions', 'messages', 'input', 'tools'].includes(key)
    )
  )
  return estimateTextTokensConservative(JSON.stringify(prompt))
}

export function shouldCompactTranscript(input: {
  policy: ResolvedContextBudgetPolicy
  systemPrompt: string
  messages: ChatMessage[]
  tools?: NativeToolDefinition[]
  estimatedPromptTokens?: number
  providerCapacityRejected?: boolean
}): boolean {
  if (!input.policy.enabled) return false
  if (input.providerCapacityRejected) return true
  if (input.policy.requireProviderCapacityRejection) return false
  return (input.estimatedPromptTokens ?? estimateRuntimePromptTokens(input)) >= input.policy.effectivePromptTriggerTokens
}

export interface ContextBudgetProviderUsage {
  inputTokens: number | null
  cachedInputTokens: number | null
  capacityReceipt?: {
    attemptId: string
    runId: string
    actorUserId: string
    provider: string
    model: string
    protocol: string
    startedAt: Date
    endedAt: Date
  }
}

/** Total input includes cache. An unknown cache count is never reported as zero. */
export function resolveContextBudgetTokenCount(input: {
  estimatedPromptTokens: number
  providerUsage?: ContextBudgetProviderUsage | null
}) {
  const total = finiteNumber(input.providerUsage?.inputTokens)
  if (total !== null && total >= 0) {
    const cache = finiteNumber(input.providerUsage?.cachedInputTokens)
    const cachedInputTokens = cache !== null && cache >= 0 && cache <= total ? cache : null
    return { inputTokens: total, cachedInputTokens,
      newInputTokens: cachedInputTokens === null ? null : total - cachedInputTokens,
      source: 'provider' as const }
  }
  return { inputTokens: input.estimatedPromptTokens, cachedInputTokens: null,
    newInputTokens: null, source: 'estimate' as const }
}

type ContextBudgetUsageScope = { tenantId: string; threadId: string; runtimeKey: string }
type ContextBudgetUsageModel = { provider: string; model: string }

/** Read the latest MAIN call only, including calls with no usage receipt yet. */
export function readLastContextBudgetProviderUsageRow(db: Db, input: ContextBudgetUsageScope) {
  return lastContextBudgetAttempt(db, input).executeTakeFirst()
}

export function lastContextBudgetAttempt(db: Db, input: ContextBudgetUsageScope) {
  return db.selectFrom('ai_provider_attempt as attempt')
    .leftJoin('ai_provider_attempt_outcome as outcome', join => join
      .onRef('outcome.attempt_id', '=', 'attempt.id').onRef('outcome.tenant_id', '=', 'attempt.tenant_id'))
    .select(['outcome.input_tokens', 'outcome.cached_input_tokens', 'outcome.terminal_status', 'outcome.usage_quality',
      'outcome.ended_at', 'attempt.id as attempt_id', 'attempt.started_at', 'attempt.run_id', 'attempt.actor_user_id', 'attempt.lane',
      'attempt.workload', 'attempt.resolved_provider', 'attempt.resolved_model', 'attempt.protocol'])
    .where('attempt.tenant_id', '=', input.tenantId)
    .where('attempt.thread_id', '=', input.threadId)
    .where('attempt.runtime_key', '=', input.runtimeKey)
    .where('attempt.workload', '!=', 'chat.memory_pass')
    .orderBy('attempt.started_at', 'desc').orderBy('attempt.id', 'desc').limit(1)
}

export function matchContextBudgetProviderUsage(
  row: Awaited<ReturnType<typeof readLastContextBudgetProviderUsageRow>>,
  input: ContextBudgetUsageModel,
): ContextBudgetProviderUsage | null {
  if (!row || row.resolved_provider !== input.provider || row.resolved_model !== input.model) return null
  const inputTokens = row.input_tokens === null ? null : Number(row.input_tokens)
  return { inputTokens, cachedInputTokens: row.cached_input_tokens === null ? null : Number(row.cached_input_tokens),
    ...(inputTokens !== null && Number.isSafeInteger(inputTokens) && inputTokens > 0 &&
      row.terminal_status === 'succeeded' && row.usage_quality === 'provider_reported' &&
      row.lane === 'chat' && row.workload === 'canonical_agent.chat' && row.run_id && row.actor_user_id && row.ended_at
      ? { capacityReceipt: { attemptId: row.attempt_id, runId: row.run_id, actorUserId: row.actor_user_id, provider: row.resolved_provider,
          model: row.resolved_model, protocol: row.protocol, startedAt: row.started_at, endedAt: row.ended_at } } : {}) }
}

export async function readLastContextBudgetProviderUsage(
  db: Db,
  input: ContextBudgetUsageScope & ContextBudgetUsageModel,
): Promise<ContextBudgetProviderUsage | null> {
  return matchContextBudgetProviderUsage(await readLastContextBudgetProviderUsageRow(db, input), input)
}

type NativeChatCapacityRoute = { provider: string; model: string; protocol: string }
type NativeChatCapacityWire = NativeChatCapacityRoute & {
  toolsJson: string
  systemJson?: string
  messages: readonly string[]
}
export type AcceptedChatCapacityWire = NativeChatCapacityWire & { inputTokens: number }
export type ChatCapacityCount = {
  inputTokens: number
  source: 'serialized_utf8_bytes' | 'provider_usage_plus_utf8_suffix'
}

/** Read the existing run-owned snapshot. It was captured before egress, so a write
 * by itself cannot establish successful delivery. */
export async function readAcceptedChatCapacityWire(db: Db, input: ContextBudgetUsageScope & {
  sessionId: string
  actorUserId: string
  usage: ContextBudgetProviderUsage | null | undefined
}): Promise<AcceptedChatCapacityWire | null> {
  const receipt = input.usage?.capacityReceipt
  const inputTokens = input.usage?.inputTokens
  if (!receipt || !inputTokens || receipt.actorUserId !== input.actorUserId) return null
  const block = await db.selectFrom('agent_session_context_block as block')
    .innerJoin('agent_session_run as run', join => join.onRef('run.tenant_id', '=', 'block.tenant_id')
      .onRef('run.session_id', '=', 'block.session_id').on('run.id', '=', receipt.runId))
    .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id')
      .onRef('turn.id', '=', 'run.chat_turn_id'))
    .select(['block.metadata', 'turn.id as turn_id', 'turn.user_message_id'])
    .where('block.id', '=', runtimeEventDedupId('chat-memory-pass-wire', input.tenantId, receipt.runId))
    .where('block.block_type', '=', 'chat_memory_pass_wire')
    .where('block.tenant_id', '=', input.tenantId).where('block.session_id', '=', input.sessionId)
    .where('block.created_at', '<=', receipt.startedAt).where('run.finished_at', '>=', receipt.endedAt)
    .where('turn.agent_session_id', '=', input.sessionId).where('turn.status', '=', 'completed')
    .where('turn.thread_id', '=', input.threadId).where('turn.requested_by_user_id', '=', input.actorUserId)
    .executeTakeFirst()
  const metadata = asRecord(block?.metadata)
  const source = asRecord(metadata?.source)
  const wire = asRecord(metadata?.wire)
  if (!block || metadata?.schema !== 'sara.chat-memory-pass-wire.v1' || !wire ||
      source?.tenantId !== input.tenantId || source.sessionId !== input.sessionId ||
      source.threadId !== input.threadId || source.requestedByUserId !== input.actorUserId ||
      source.sourceRunId !== receipt.runId || source.turnId !== block.turn_id || source.userMessageId !== block.user_message_id ||
      wire.thread_id !== input.threadId || wire.actor_user_id !== input.actorUserId) return null
  const accepted = bindChatCapacityWire(wire, receipt, inputTokens)
  if (!accepted) return null

  // Legacy snapshots retained the first capture time even after a later round overwrote
  // them. Only use a single-attempt run unless the latest freeze has its own timestamp.
  const capturedAt = wire.capacity_wire_captured_at
  if (typeof capturedAt === 'string' && !(Date.parse(capturedAt) <= receipt.startedAt.getTime())) return null
  const [otherAttempt, trace] = await Promise.all([
    typeof capturedAt === 'string' ? null : db.selectFrom('ai_provider_attempt').select('id')
      .where('tenant_id', '=', input.tenantId).where('run_id', '=', receipt.runId)
      .where('runtime_key', '=', input.runtimeKey).where('workload', '=', 'canonical_agent.chat')
      .where('id', '<>', receipt.attemptId).limit(1).executeTakeFirst(),
    db.selectFrom('ai_call_trace').select(['status', 'provider', 'protocol', 'input_tokens', 'request_summary', 'created_at'])
      .where('tenant_id', '=', input.tenantId).where('trace_id', '=', receipt.runId)
      .where('runtime_key', '=', input.runtimeKey).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1)
      .executeTakeFirst(),
  ])
  return !otherAttempt && (trace?.status === 'success' || trace?.status === 'tool_calls') &&
    trace.provider === receipt.provider && trace.protocol === receipt.protocol &&
    Number(trace.input_tokens) === inputTokens && trace.created_at >= receipt.endedAt &&
    trace.request_summary.model === receipt.model && trace.request_summary.message_count === accepted.messages.length &&
    trace.request_summary.tool_count === JSON.parse(accepted.toolsJson).length ? accepted : null
}

export function bindChatCapacityWire(wire: Record<string, unknown>, route: NativeChatCapacityRoute,
  inputTokens: number): AcceptedChatCapacityWire | null {
  if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0 ||
      wire.model !== route.model || wire.protocol !== route.protocol || typeof wire.tools_json !== 'string' ||
      (wire.system_json !== undefined && typeof wire.system_json !== 'string') ||
      !Array.isArray(wire.messages_json) || !wire.messages_json.length) return null
  const messages: string[] = []
  for (const fragment of wire.messages_json) {
    if (!Array.isArray(fragment?.images) || fragment.images.length !== 0 ||
        !Array.isArray(fragment.segments) || fragment.segments.length !== 1 || typeof fragment.segments[0] !== 'string')
      return null
    messages.push(fragment.segments[0])
  }
  try {
    if (!Array.isArray(JSON.parse(wire.tools_json))) return null
    for (const message of messages) if (!asRecord(JSON.parse(message))) return null
  } catch {
    return null
  }
  return { provider: route.provider, model: route.model, protocol: route.protocol, inputTokens,
    toolsJson: wire.tools_json, systemJson: wire.system_json, messages }
}

/** Keep the whole prior provider count, including cache and any displaced old suffix.
 * Exact native message boundaries leave the changed suffix independently chargeable. */
export function countNativeChatCapacityInput(serializedBytes: number, current: NativeChatCapacityWire | null,
  accepted: AcceptedChatCapacityWire | null): ChatCapacityCount {
  if (current && accepted && current.provider === accepted.provider && current.model === accepted.model &&
      current.protocol === accepted.protocol && current.systemJson === accepted.systemJson &&
      current.toolsJson === accepted.toolsJson) {
    let prefix = 0
    while (prefix < current.messages.length && current.messages[prefix] === accepted.messages[prefix]) prefix++
    const suffix = current.messages.slice(prefix)
    const oldSuffix = accepted.messages.slice(prefix)
    // Chat-completions protocols carry system/developer text inside their native message tape.
    const systemMessages = (messages: readonly string[]) => messages.filter(raw => {
      const { role } = asRecord(JSON.parse(raw)) ?? {}
      return role === 'system' || role === 'developer'
    })
    if (prefix > 0 && JSON.stringify(systemMessages(suffix)) === JSON.stringify(systemMessages(oldSuffix))) {
      const inputTokens = accepted.inputTokens + Buffer.byteLength(suffix.join(','), 'utf8') + Number(suffix.length > 0)
      if (inputTokens < serializedBytes) return { inputTokens, source: 'provider_usage_plus_utf8_suffix' }
    }
  }
  return { inputTokens: serializedBytes, source: 'serialized_utf8_bytes' }
}


/** Keep the last successful MAIN usage alongside the existing runtime diagnostic observation. */
export function observeContextBudgetProviderUsage(state: {
  run: { id: string }
  runtimeFailureObservations: import('../../../ai-runtime/usage/RuntimeFailureDiagnostics').RuntimeFailureObservation[]
  contextBudgetLiveUsage?: ContextBudgetProviderUsage | null
}, iteration: number, usage: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; cached_tokens?: number } | null | undefined): void {
  const inputTokens = finiteNumber(usage?.prompt_tokens)
  if (inputTokens === null || inputTokens < 0) { state.contextBudgetLiveUsage = null; return }
  state.contextBudgetLiveUsage = { inputTokens,
    cachedInputTokens: finiteNumber(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens) }
  state.runtimeFailureObservations.push({
    ref: `provider-turn:${iteration + 1}`, sequence: state.runtimeFailureObservations.length + 1,
    kind: 'provider_attempt', promptInputTokens: inputTokens,
    causalModelSequenceKey: `agent-session-run:${state.run.id}`,
  })
}
