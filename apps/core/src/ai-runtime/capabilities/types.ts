export type ProviderKey = 'openai' | 'deepseek' | 'anthropic' | 'google' | 'zai' | 'openrouter' | 'qwen' | 'typesafe' | 'tokenplan'

export type ProviderProtocol =
  | 'openai_responses'
  | 'openai_chat_completions'
  | 'openrouter_chat_completions'
  | 'deepseek_chat_completions'
  | 'anthropic_messages'
  | 'zai_chat_completions'
  | 'typesafe_systemone'

export type ReasoningParamLocation = 'reasoning' | 'reasoning_effort' | 'none'

/**
 * Where a provider expects the thinking switch to be placed in the request body.
 *
 * Every location here is a top-level key of the JSON body, and there is no
 * 'extra_body.thinking' among them on purpose. Both Alibaba Model Studio and
 * DeepSeek document their switch inside the Python OpenAI SDK's `extra_body`,
 * because that SDK has no keyword for it — but `extra_body` is a client-side
 * wrapper the SDK merges into the top level of the body (`_merge_mappings`), so
 * it never appears on the wire. SARA posts the request object it builds
 * directly, so a key copied from those samples verbatim would reach the provider
 * as an unknown field and be ignored, taking the switch with it.
 *
 * The spelling is the provider's own: Alibaba's is 'enable_thinking' (a
 * boolean), DeepSeek's and z.ai's is 'thinking' (an object).
 */
/** `reasoning_effort_off`: a thinking model on an Ollama server, switched off with `reasoning_effort: "none"`. */
export type ThinkingParamLocation = 'thinking' | 'enable_thinking' | 'reasoning_effort_off' | 'none'

export type RuntimeSamplingParam =
  | 'temperature'
  | 'top_p'
  | 'presence_penalty'
  | 'frequency_penalty'

/**
 * One owner-facing thinking level ("Niedrig", "Mittel", "Hoch", "Maximal") and the single wire
 * parameter it stands for on this model.
 *
 * The owner sees ONE control per model; what it sends differs per provider. A level is declared
 * only when the provider's own documentation says that value behaves differently from the others
 * on this model — two levels that the provider maps to the same behaviour are one level here, so
 * the control never offers two options that do the same thing. `param` names where the value is
 * stored on the runtime profile and how it reaches the request:
 * - `reasoning_effort` -> `ai_runtime_profile.reasoning_effort`, sent by the adapter in the
 *   provider's own spelling (`reasoning_effort`, or `reasoning.effort` on OpenRouter).
 * - `thinking_budget`  -> `ai_runtime_profile.thinking_config.thinking_budget`, sent as the
 *   top-level `thinking_budget` (Alibaba Model Studio).
 */
export type ThinkingLevelKey = 'low' | 'medium' | 'high' | 'max'

export interface ThinkingLevelCapability {
  level: ThinkingLevelKey
  param: 'reasoning_effort' | 'thinking_budget'
  value: string | number
}

/**
 * A provider-documented token budget for the thinking phase. Facts about the provider, never a
 * SARA limit: nothing is sent unless the profile (or a conversation's own choice) sets a number.
 * `max` / `providerDefault` stay unset where the provider's documentation does not state them —
 * the settings page then shows "?" instead of a guessed number.
 */
export interface ThinkingBudgetCapability {
  param: 'thinking_budget'
  min?: number
  max?: number
  /** What the provider applies when no budget and no effort is sent. */
  providerDefault?: number
}

export interface ProviderModelCapability {
  provider: ProviderKey
  model: string
  label: string
  /** Exact provider wire id when the selection id also identifies a subscription. */
  nativeModel?: string
  includedInTokenPlan?: boolean
  /** Documented GLM flag; nonstreaming returns complete tool arguments. */
  toolStream?: boolean
  protocol: ProviderProtocol
  /** True when the catalog proves only identity/protocol and capability facts remain unknown. */
  capabilitiesUnknown?: boolean
  /**
   * Built at runtime from the provider's live /models facts (context window, output
   * limit) for a model the reviewed registry does not list yet. Never overrides a registry entry.
   */
  readIn?: boolean
  /** Anthropic thinking form from the vendor docs: `adaptive` ({type:'adaptive'}) or `enabled` (budget_tokens). */
  anthropicThinkingType?: 'adaptive' | 'enabled'

  /** Reviewed image-input correction; absent means unknown. */
  seesImages?: boolean

  supportsTools: boolean
  supportsParallelTools: boolean
  supportsToolChoice: boolean

  supportsReasoning: boolean
  reasoningParamLocation: ReasoningParamLocation
  supportedReasoningEfforts: string[]

  supportsThinking: boolean
  thinkingParamLocation: ThinkingParamLocation
  /** Own model server only: its observed window. No answer can be longer, whatever number a profile carries. */
  outputCeilingTokens?: number
  supportedThinkingModes: string[]

  requiresReasoningReplayForToolCalls: boolean
  preservesNativeToolTranscript: boolean

  supportsResponseFormatJson: boolean
  supportsStructuredOutput: boolean
  supportsStreaming: boolean

  disabledParamsWhenThinking: RuntimeSamplingParam[]

  /**
   * The distinct thinking levels this model really has, lowest first. Unset = the model has no
   * depth control (on/off only, or no thinking at all) and the level options are not rendered.
   * Every declaration carries its source (URL + read date) in providerCapabilities.ts.
   */
  thinkingLevels?: ThinkingLevelCapability[]
  /** Unset = no documented thinking budget; the numeric field is not rendered. */
  thinkingBudget?: ThinkingBudgetCapability
  /** True only where the provider documents that thinking tokens are billed as output tokens. */
  /** Exact native efforts, separate from compatibility aliases accepted by saved profiles. */
  providerEffortLevels?: string[]
  thinkingDocumentation?: { source: string; checked_at: string }
  thinkingBilledAsOutput?: boolean
  /**
   * True only where the provider documents that reasoning text replayed on a later round is
   * counted and billed as input tokens.
   */
  thinkingReplayBilledAsInput?: boolean

  /**
   * @deprecated Never set (decided 2026-10-08: no default output caps). The field survives only
   * because `canonical/runtime/loop.ts` still reads it and that file was out of scope for the
   * removal; with every model leaving it unset the read is inert. Delete it with the next loop edit.
   */
  defaultMaxTokens?: number
  /**
   * The provider's own documented maximum output for this model, in tokens. It is a fact about the
   * model, never a SARA limit: it is shown to the owner next to the empty "Max. Tokens" field and it
   * is sent on the wire only where `omittedMaxTokens` says omitting the field would cap the answer
   * lower. Every value carries its source (URL + read date) beside it in providerCapabilities.ts;
   * a model without an authoritative source leaves this unset — never guess, never use
   * `contextWindow` in its place.
   */
  maxOutputTokens?: number
  /** Published default effort the provider applies when thinking is on and a request names none. */
  defaultReasoningEffort?: string
  /**
   * What the provider does when a request carries no output limit:
   * - `model_maximum`: the documented default IS the model maximum, so the field is omitted.
   * - `lower_default`: the provider silently applies a smaller default — a hidden cap — so
   *   `maxOutputTokens` is sent instead.
   * - `required`: the protocol rejects a request without it, so `maxOutputTokens` is sent.
   * - `unverified`: no authoritative statement was found; `maxOutputTokens` is sent when known,
   *   because an unknown default may be a low one.
   * Unset means nothing is known about the model at all: the field is omitted.
   */
  omittedMaxTokens?: 'model_maximum' | 'lower_default' | 'required' | 'unverified'
  contextWindow?: number
  /** Documented input limit, distinct from total context and maximum output. */
  maxInputTokens?: number
  /** Documented input limit when the model's thinking mode is enabled. */
  maxThinkingInputTokens?: number

  deprecated?: boolean
  deprecatedReason?: string
  advancedToolUseBlocked?: boolean
  warnings?: string[]
}

export interface ProviderCapabilityGroup {
  provider: ProviderKey
  label: string
  activeSelectable: boolean
  protocols: ProviderProtocol[]
  models: ProviderModelCapability[]
  aliases: string[]
  warnings: string[]
  catalog_models?: Array<{
    id: string
    label: string
    modality: 'text' | 'image' | 'audio' | 'video' | 'embedding' | 'unknown'
    includedInTokenPlan: boolean
    selection_model: string | null
    chat_provider?: ProviderKey | null
    chat_protocol?: ProviderProtocol | null
    chat_available: boolean
    chat_unavailable_reason?: string | null
    limitation: string | null
    capabilities?: Record<'sees_images' | 'tools' | 'context_window' | 'thinking', {
      value: boolean | number | 'unknown'
      source: 'api' | 'docs' | 'probe' | null
      observed_at: string | null
    }>
    capabilities_known?: boolean
    pricing?:
      | { state: 'known'; source: 'ai_pricing_version'; currencies: string[]; skus: string[] }
      | { state: 'unknown' }
    checked_at?: string | null
    max_output_tokens?: number | null
  }>
}

/** Facts observed for one exact credential/model; missing evidence is null, never false. */
export interface ObservedModelCapabilities {
  sees_images: boolean | null
  tools: boolean | null
  context_window: number | null
  thinking: boolean | null
  provenance: Record<'sees_images' | 'tools' | 'context_window' | 'thinking', {
    kind: 'api' | 'docs' | 'probe'
    source: string
    checked_at: string
  } | null>
}
