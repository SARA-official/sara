import { z } from 'zod'
import type { ApiErrorParam, ErrorCode } from './api-error'
import type { RuntimeEvent } from './status-keys'

/**
 * Structured model-authored chat choices are stored in the existing scalar-only message_params
 * object as one JSON string, then lifted into this typed contract field by the read adapter.
 */
/** Server-captured answering dispatch. Optional additions preserve older saved receipts. */
export const chatAnswerDispatchSchema = z.object({
  provider: z.string().min(1), model: z.string().min(1), promptVersion: z.string().min(1),
  modelLabel: z.string().optional(),
  thinking: z.object({ enabled: z.boolean().nullable(), effort: z.string().nullable(), budget: z.number().nullable() }).optional(),
  failedOverFrom: z.object({ model: z.string(), reason: z.string(),
    http_status: z.number().int().nullable().optional(), model_id: z.string().min(1).optional(), provider: z.string().min(1).optional() }).nullable().optional(),
})
export type ChatAnswerDispatch = z.infer<typeof chatAnswerDispatchSchema>

export const CHAT_ANSWERED_BY_MESSAGE_PARAM = 'answered_by' as const
export const chatAnsweredBySchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  model_label: z.string().min(1),
  preset: z.enum(['auto', 'fast', 'deep']).nullable(),
  prompt_id: z.string().min(1),
  thinking_enabled: z.boolean().nullable(),
  thinking_effort: z.string().nullable(),
  thinking_budget: z.number().finite().nonnegative().nullable(),
  failed_over_from: z.object({ model: z.string().min(1), reason: z.string().min(1),
    http_status: z.number().int().nullable().optional(), model_id: z.string().min(1).optional(), provider: z.string().min(1).optional() }).nullable(),
})
export type ChatAnsweredBy = z.infer<typeof chatAnsweredBySchema>

/** Read the existing scalar metadata carrier without treating malformed history as a fact. */
export function readChatAnsweredBy(value: unknown): ChatAnsweredBy | null {
  try {
    const parsed = chatAnsweredBySchema.safeParse(typeof value === 'string' ? JSON.parse(value) : value)
    return parsed.success ? parsed.data : null
  } catch { return null }
}

export const CHAT_RESPONSE_CHOICES_MESSAGE_PARAM = 'response_choices' as const
export const CHAT_RESPONSE_CHOICES_MAX_OPTIONS = 20

const nonBlankChoiceTextSchema = z.string().refine((value) => value.trim().length > 0, {
  message: 'Choice text must not be blank.',
})

export const ChatResponseChoiceSchema = z
  .object({
    label: nonBlankChoiceTextSchema,
    value: nonBlankChoiceTextSchema,
  })
  .strict()

export const ChatResponseChoicesSchema = z
  .array(ChatResponseChoiceSchema)
  .min(1)
  .max(CHAT_RESPONSE_CHOICES_MAX_OPTIONS)

export type ChatResponseChoice = z.infer<typeof ChatResponseChoiceSchema>

/** Validate before persistence; reject overflow rather than silently dropping options. */
export function encodeChatResponseChoices(value: unknown): string {
  return JSON.stringify(ChatResponseChoicesSchema.parse(value))
}

/** Read the reserved scalar storage value; malformed or absent metadata yields no choices. */
export function decodeChatResponseChoices(value: unknown): ChatResponseChoice[] | null {
  if (typeof value !== 'string') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }

  const result = ChatResponseChoicesSchema.safeParse(parsed)
  return result.success ? result.data : null
}

/**
 * A first-message request may mark the thread it just created as provisional. If that request
 * fails before a message is persisted, Core reports what happened to the still-empty thread in
 * the ordinary typed error params. The browser may reset its route only after `deleted`; every
 * other outcome is deliberately fail-closed and retains the thread.
 */
export const CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM = 'provisional_thread_cleanup' as const
export const CHAT_PROVISIONAL_THREAD_CLEANUP_OUTCOMES = ['deleted', 'retained', 'failed'] as const
export type ChatProvisionalThreadCleanupOutcome =
  (typeof CHAT_PROVISIONAL_THREAD_CLEANUP_OUTCOMES)[number]

export function isChatProvisionalThreadCleanupOutcome(
  value: unknown
): value is ChatProvisionalThreadCleanupOutcome {
  return (
    typeof value === 'string' &&
    CHAT_PROVISIONAL_THREAD_CLEANUP_OUTCOMES.includes(value as ChatProvisionalThreadCleanupOutcome)
  )
}

export const CHAT_MESSAGE_SEMANTIC_TYPES = [
  'plain',
  'understanding',
  'background_handoff',
  'runtime_status',
  'confirmation_request',
  'controlled_write_proposal',
  'capability_handoff',
  'evidence_research_handoff',
  'system_notice',
  'agent_message',
  'error_notice',
  'artifact_revision',
] as const

export type ChatMessageSemanticType = (typeof CHAT_MESSAGE_SEMANTIC_TYPES)[number]

export const CHAT_AGENT_MESSAGE_KEY = 'chat.agent.message'

export interface ChatMessageContract {
  id: string
  thread_id: string
  role: 'user' | 'assistant' | 'system'
  content: string | null
  semantic_type: ChatMessageSemanticType
  message_key: string | null
  message_params: Record<string, ApiErrorParam>
  /** Structured, model-authored choices attached to this assistant message, when present. */
  response_choices?: ChatResponseChoice[]
  /** Plain authored disclosure lifted from message_params.details; absent on older replies. */
  details?: string | null
  superseded_by_message_id: string | null
}

export type ChatRuntimeLiveness = 'healthy' | 'quiet' | 'stale' | 'terminal'
export type ChatRuntimePresentationScope = 'primary' | 'debug'

/**
 * Additive chat runtime contract. RuntimeEvent is frozen at Gate G1, so chat-specific fields live
 * on this extension rather than changing the shared base interface.
 */
export interface ChatRuntimeEvent extends RuntimeEvent {
  presentation_scope: ChatRuntimePresentationScope
  liveness: ChatRuntimeLiveness
  retryable: boolean
  error_code: ErrorCode | null
  params: Record<string, ApiErrorParam>
  occurred_at: string
}

/** Serialized response of GET /api/chat/runs/:runId/details. Missing capture stays unknown. */
export interface ChatRunDetailsContract {
  answered_by?: ChatAnsweredBy | null
  run: {
    id: string
    session_id: string
    source_entity_type: string
    source_entity_id: string
    run_type: string
    execution_mode: string
    stop_reason: string | null
    started_at: string
    finished_at: string | null
  }
  model: {
    configured_model_id: string | null
    history: 'recorded' | 'unknown'
    actual_models: string[]
  }
  tokens: {
    prompt: number | null
    completion: number | null
    reasoning?: number | null
    missing_usage_calls?: number
    total_calls?: number
    source: 'agent_session_run' | 'ai_provider_attempt_outcome'
    provider_usage: Array<{
      id: string
      trace_id: string | null
      runtime_key: string
      workload: string
      resolved_provider: string
      requested_model: string
      resolved_model: string
      profile_id: string | null
      binding_id: string | null
      tool_round: number | null
      retry_number: number
      started_at: string
      terminal_status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'unknown' | null
      reported_model: string | null
      http_status?: number | null
      error_code?: string | null
      provider_error_message?: string | null
      input_tokens: number | string | null
      output_tokens: number | string | null
      reasoning_tokens: number | string | null
      total_tokens: number | string | null
      usage_quality: 'provider_reported' | 'estimated' | 'unknown' | null
    }>
  }
  calls: Array<{
    id: string
    trace_id: string
    runtime_key: string
    provider: string
    model: string
    protocol: string
    profile_id: string | null
    binding_id: string | null
    status: 'success' | 'error' | 'tool_calls' | 'incomplete'
    stop_reason: string | null
    input_tokens: number | null
    output_tokens: number | null
    reasoning_tokens: number | null
    total_tokens: number | null
    thinking: {
      enabled: boolean | null
      reasoning_effort_configured: boolean | null
      budget: number | null
      history: 'recorded' | 'unknown'
    }
    created_at: string
  }>
  tools: {
    offered: Array<{ name: string | null; status: string | null; schema_hash: string | null }> | null
    withheld: Array<{ name: string | null; reason: string | null; message: string | null }> | null
    history: 'recorded' | 'unknown'
    executed: Array<{
      id: string
      step_index: number
      tool_key: string
      result_status: string
      latency_ms: number
      created_at: string
    }>
  }
  sources: {
    history: 'recorded' | 'unknown'
    reads: Array<{
      broker_run_id: string
      capability_id: string
      status: ChatRunDetailsBrokerStatus
      provider: string | null
      resource: string | null
      operation: string | null
      source_refs: string[] | null
      history: 'recorded' | 'unknown' | 'access_withheld'
    }>
  }
  knowledge: {
    history: 'recorded' | 'unknown'
    reads: Array<{
      broker_run_id: string
      capability_id: string
      adapter_key: 'atomic-units.canonical-agent-context' | 'atomic-units.semantic-resolution-facade'
      status: ChatRunDetailsBrokerStatus
      schema: string | null
      enabled: boolean | null
      included_unit_count: number | null
      omitted_unit_count: number | null
      omitted_item_count: number | null
      fallback_reason: string | null
      prompt_budget_cap_chars: number | null
      created_at: string
    }>
  }
  settings: {
    prompt_hash: string | null
    prompt_id: null
    prompt_id_history: 'unknown'
    policy_id: string | null
    tool_scope_hash: string | null
    semantic_tool_names: string[] | null
    history: string
  }
  completeness: {
    rows: 'all_persisted_for_authorized_run'
    historical_capture: 'not_guaranteed'
    note: string
  }
}

/** The statuses persisted by the existing tool_broker_run owner. */
export type ChatRunDetailsBrokerStatus =
  | 'created' | 'planning' | 'executing' | 'waiting_for_provider' | 'paginating'
  | 'partial' | 'completed' | 'failed' | 'cancel_requested' | 'cancelled' | 'timed_out'

/*
 * One menu for the whole chat. Read access is that of reading the thread itself (own
 * thread, or one shared with the tenant); everything else answers 404.
 */

const usageCount = z.number().int().nonnegative()
const usageTime = z.string().nullable()
const tokenAmounts = z.object({
  input_tokens: usageCount.nullable(),
  cached_input_tokens: usageCount.nullable(),
  new_input_tokens: usageCount.nullable(),
  cache_write_input_tokens: usageCount.nullable(),
  output_tokens: usageCount.nullable(),
  reasoning_tokens: usageCount.nullable(),
  total_tokens: usageCount.nullable(),
  audio_input_tokens: usageCount.nullable(),
  audio_output_tokens: usageCount.nullable(),
})
// Known sums, accompanied by coverage per field. A wholly unknown sum stays null.
const requestUsage = tokenAmounts.extend({
  requests: usageCount,
  missing_usage: usageCount,
  missing: z.object({
    input_tokens: usageCount, cached_input_tokens: usageCount, new_input_tokens: usageCount,
    cache_write_input_tokens: usageCount, output_tokens: usageCount, reasoning_tokens: usageCount,
    total_tokens: usageCount, audio_input_tokens: usageCount, audio_output_tokens: usageCount,
  }),
  // The model counter on the usage page requires both input and output, unlike the detailed report.
  counted_requests: usageCount,
  counted_tokens: usageCount.nullable(),
  started_at: usageTime, ended_at: usageTime, duration_ms: usageCount.nullable(),
  missing_duration: usageCount,
})
const usageWithSubsets = requestUsage.extend({
  failed: requestUsage, repeated: requestUsage, cancelled: requestUsage, unknown_status: usageCount,
})
const chatUsageLine = usageWithSubsets.extend({
  purpose: z.enum(['answers', 'memory', 'judgments', 'title', 'embeddings', 'document_reading', 'other']),
  workload: z.string(), provider: z.string(), protocol: z.string(),
  resolved_model: z.string(), reported_model: z.string().nullable(),
  usage_quality: z.enum(['provider_reported', 'estimated', 'unknown']).nullable(),
  // Historical pricing conditions, never a credential or a rate from today's catalogue.
  price_tiers: z.array(z.object({
    sku: z.string(), unit: z.string(), currency: z.string().nullable(), price_version_id: z.string().nullable(),
    prompt_tokens_min: z.string().nullable(), prompt_tokens_max: z.string().nullable(),
    rate_micros: z.string().nullable(), amount_micros: z.string().nullable(),
    unit_quantity: z.string().nullable(), event_type: z.string(), quantity: z.string().nullable(),
  })),
})
export const chatThreadUsageSchema = z.object({
  scope: z.literal('this_thread_only'),
  copied_history: z.boolean().optional(),
  /** Core selects the notice. Null means no historical warning for this chat. */
  coverage: z.object({
    notice: z.enum(['before_recording_and_links', 'before_links']).nullable(),
    recording_started_at: usageTime,
  }),
  context: z.object({
    context_used_tokens: usageCount.nullable(), cached_input_tokens: usageCount.nullable(),
    new_input_tokens: usageCount.nullable(), context_window_tokens: usageCount.positive().nullable(),
    context_used_percent: z.number().nonnegative().nullable(),
  }).nullable(),
  last_answer: usageWithSubsets.extend({ main: usageWithSubsets, helpers: usageWithSubsets }).nullable(),
  total: usageWithSubsets,
  breakdown: z.array(chatUsageLine),
  turns: z.object({
    total: usageCount, answered: usageCount, failed: usageCount, stopped: usageCount,
    ongoing: usageCount, first_start: usageTime, last_end: usageTime,
  }),
  compacts: z.object({
    count: usageCount,
    events: z.array(z.object({
      occurred_at: z.string(), tokens_before: usageCount.nullable(), tokens_after: usageCount.nullable(),
      size_counting_source: z.literal('estimate').nullable(),
    })),
  }),
  tools: z.object({ calls: usageCount, failed: usageCount }),
  files: usageCount,
})
export type ChatThreadUsage = z.infer<typeof chatThreadUsageSchema>

/**
 * GET /api/chat/threads/:id/overview.
 * `latest_run` is the run of the newest visible answer. Its numbers come from the same source as
 * GET /api/chat/runs/:runId/details; null means unknown, never 0. `reasoning_effort` is the
 * recorded effort level, `'none'` when thinking was off, null when no level was recorded.
 */
export const chatThreadOverviewSchema = z.object({
  /** Absent on older Core releases. */
  usage: chatThreadUsageSchema.optional(),
  thread_id: z.string().uuid(),
  first_run_at: z.string().nullable(),
  last_run_at: z.string().nullable(),
  latest_run: z.object({
    run_id: z.string().uuid(),
    model_label: z.string().nullable(),
    reasoning_effort: z.string().nullable(),
    context_used_tokens: z.number().int().nonnegative().nullable(),
    context_window_tokens: z.number().int().positive().nullable(),
    context_used_percent: z.number().nonnegative().nullable(),
    cached_input_tokens: z.number().int().nonnegative().nullable(),
  }).nullable(),
  /** The number of scratchpad lines GET /api/chat/threads/:id/notebook reports to this reader. */
  notebook_count: z.number().int().nonnegative(),
})
export type ChatThreadOverview = z.infer<typeof chatThreadOverviewSchema>

/**
 * GET /api/chat/threads/:id/transcript?format=markdown|plain: the complete visible conversation.
 * `markdown` is `text/markdown` sent as a download with a file name in Content-Disposition,
 * `plain` is `text/plain`. Headings and times follow X-User-Locale and X-User-Timezone.
 */
export const CHAT_TRANSCRIPT_FORMATS = ['markdown', 'plain'] as const
export const chatThreadTranscriptQuerySchema = z.object({ format: z.enum(CHAT_TRANSCRIPT_FORMATS) })
export type ChatThreadTranscriptFormat = (typeof CHAT_TRANSCRIPT_FORMATS)[number]

/** POST /api/chat/threads/:id/duplicate: a private copy owned by the caller (201). */
export const chatThreadDuplicateRequestSchema = z.object({
  title: z.string(),
  idempotency_key: z.string().uuid(),
})
export type ChatThreadDuplicateRequest = z.infer<typeof chatThreadDuplicateRequestSchema>
export const chatThreadDuplicateResponseSchema = z.object({ id: z.string().uuid(), title: z.string() })
export type ChatThreadDuplicateResponse = z.infer<typeof chatThreadDuplicateResponseSchema>
