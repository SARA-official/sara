import {
  PROVIDER_CAPABILITY_GROUPS,
  PROVIDER_MODEL_CAPABILITIES,
  normalizeProviderKey,
} from './providerCapabilities'
import { createHash } from 'node:crypto'
import type { ProviderKey, ProviderModelCapability, ProviderProtocol, ThinkingLevelKey } from './types'

const CHAT_MODEL_SELECTION_PREFIX = 'chat-model:v1:'

export interface ChatModelSelectionDescriptor {
  selectionModel: string
  provider: ProviderKey
  protocol: ProviderProtocol
  nativeModel: string
}

/**
 * A provider-qualified selection id keeps same-named models on separate credentials distinct.
 * The credential itself stays server-side; only its one-way digest participates in the id.
 */
export function buildChatModelSelection(input: {
  credentialId: string
  provider: ProviderKey
  protocol: ProviderProtocol
  nativeModel: string
}): ChatModelSelectionDescriptor {
  const nativeModel = input.nativeModel.trim()
  const credentialDigest = createHash('sha256').update(input.credentialId).digest('base64url')
  const encodedModel = Buffer.from(nativeModel, 'utf8').toString('base64url')
  return {
    selectionModel: `${CHAT_MODEL_SELECTION_PREFIX}${input.provider}:${input.protocol}:${credentialDigest}:${encodedModel}`,
    provider: input.provider,
    protocol: input.protocol,
    nativeModel,
  }
}

export function parseChatModelSelection(model: string): ChatModelSelectionDescriptor | null {
  if (!model.startsWith(CHAT_MODEL_SELECTION_PREFIX)) return null
  const parts = model.slice(CHAT_MODEL_SELECTION_PREFIX.length).split(':')
  if (parts.length !== 4) return null
  const [providerValue, protocolValue, credentialDigest, encodedModel] = parts
  const provider = normalizeProviderKey(providerValue)
  const group = provider
    ? PROVIDER_CAPABILITY_GROUPS.find((entry) => entry.provider === provider)
    : null
  if (
    !provider ||
    !group ||
    !group.protocols.includes(protocolValue as ProviderProtocol) ||
    !/^[A-Za-z0-9_-]{43}$/.test(credentialDigest) ||
    !encodedModel
  ) return null
  let nativeModel = ''
  try {
    nativeModel = Buffer.from(encodedModel, 'base64url').toString('utf8').trim()
  } catch {
    return null
  }
  if (!nativeModel || Buffer.from(nativeModel, 'utf8').toString('base64url') !== encodedModel) return null
  return {
    selectionModel: model,
    provider,
    protocol: protocolValue as ProviderProtocol,
    nativeModel,
  }
}

/**
 * Legacy catalog ids that the provider now serves under another wire id. Measured 2026-10-26:
 * the direct DeepSeek /models lists `deepseek-flash` and `deepseek-v4-pro`; `deepseek-v4-flash` is
 * the legacy name. A saved selection keeps its identity (token, profile, settings); only the id
 * sent on the wire is mapped, so an earlier choice reaches the direct route without a data change.
 */
const WIRE_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'deepseek:deepseek-v4-flash': 'deepseek-flash',
  // Anthropic model IDs/alias, read 2026-11-08 (same Haiku 4.5 snapshot):
  // https://platform.claude.com/docs/en/models/haiku-4-5/overview
  'anthropic:claude-haiku-4-5': 'claude-haiku-4-5-20251001',
}

export function resolveWireModelAlias(provider: string, nativeModel: string): string {
  return WIRE_MODEL_ALIASES[`${provider.trim().toLowerCase()}:${nativeModel.trim().toLowerCase()}`] ?? nativeModel
}

const modelIndex = new Map<string, ProviderModelCapability>()

for (const capability of PROVIDER_MODEL_CAPABILITIES) {
  for (const model of new Set([capability.model, ...(capability.nativeModel ? [capability.nativeModel] : [])])) {
    const key = `${capability.provider}:${model}`.toLowerCase()
    if (modelIndex.has(key)) throw new Error(`Duplicate provider/model capability binding: ${key}`)
    modelIndex.set(key, capability)
  }
}

/** Anthropic models overview, read 2026-12-08 (https://platform.claude.com/docs/en/about-claude/models/overview):
 * "All current models support text and image input, text output, multilingual capabilities, vision, and tool use."
 * Per-model thinking, effort, tool_choice and streaming facts: ANTHROPIC_READ_IN_DOCS below. */
const ANTHROPIC_MODELS_OVERVIEW = 'https://platform.claude.com/docs/en/about-claude/models/overview'

/**
 * Per-model facts from the Anthropic docs, read 2026-12-08.
 * - Thinking form: https://platform.claude.com/docs/en/build-with-claude/extended-thinking ("Claude 4.7 and
 *   later models do not support it [budget_tokens] and reject requests that use it, returning a 400 error";
 *   Opus 4.5 accepts budget_tokens and rejects adaptive; 4.6 models accept both, budget_tokens deprecated).
 * - Always-on thinking (no "off"): https://platform.claude.com/docs/en/build-with-claude/effort ("Adaptive thinking
 *   is always on and can't be turned off", Opus 5.5; Fable 5.2 always on; Sonnet 5.5 reports `disabled` unsupported).
 * - Effort levels at `output_config.effort`: same effort page (max list and xhigh list per model).
 * - tool_choice any/tool unsupported: https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use
 *   ("Claude Fable 5.2, Claude Mythos 5.2, Claude Fable 5.1, Claude Mythos 5.1, Claude Opus 5.5, and Claude Sonnet
 *   5.5 don't support these tool_choice types"); parallel tool use "is on by default" for the listed models.
 * - Streaming: https://platform.claude.com/docs/en/build-with-claude/streaming (all ids below are in its model list).
 */
const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const ANTHROPIC_READ_IN_DOCS: Readonly<Record<string, {
  thinking: 'adaptive' | 'enabled'; alwaysOn?: boolean; efforts: string[]; noToolChoice?: boolean
}>> = {
  'claude-fable-5': { thinking: 'adaptive', efforts: ALL_EFFORTS },
  'claude-fable-5-1': { thinking: 'adaptive', efforts: ALL_EFFORTS, noToolChoice: true },
  'claude-fable-5-2': { thinking: 'adaptive', alwaysOn: true, efforts: ALL_EFFORTS, noToolChoice: true },
  'claude-haiku-5-5': { thinking: 'adaptive', efforts: ALL_EFFORTS },
  'claude-opus-4-5-20251101': { thinking: 'enabled', efforts: ['low', 'medium', 'high'] },
  'claude-opus-4-6': { thinking: 'adaptive', efforts: ['low', 'medium', 'high', 'max'] },
  'claude-sonnet-4-6': { thinking: 'adaptive', efforts: ['low', 'medium', 'high', 'max'] },
  'claude-opus-4-7': { thinking: 'adaptive', efforts: ALL_EFFORTS },
  'claude-opus-4-8': { thinking: 'adaptive', efforts: ALL_EFFORTS },
  'claude-opus-5': { thinking: 'adaptive', efforts: ALL_EFFORTS },
  'claude-opus-5-5': { thinking: 'adaptive', alwaysOn: true, efforts: ALL_EFFORTS, noToolChoice: true },
  'claude-sonnet-5': { thinking: 'adaptive', efforts: ALL_EFFORTS },
  'claude-sonnet-5-5': { thinking: 'adaptive', alwaysOn: true, efforts: ALL_EFFORTS, noToolChoice: true },
}
const ANTHROPIC_EFFORT_DOCS = 'https://platform.claude.com/docs/en/build-with-claude/effort'

export interface CatalogReadInModel {
  provider: ProviderKey
  protocol: ProviderProtocol
  model: string
  label: string
  /** Provider /models facts only; null when the provider did not state them. */
  contextWindow: number | null
  maxOutputTokens: number | null
}

/**
 * (decided 2026-12-08 17:04): a text model that the live provider catalog lists, with the
 * provider's own context window and output limit, is selectable even before the reviewed registry
 * lists it. The entry follows the existing read-in pattern (Claude Haiku 4.5): identity, protocol and
 * the provider-stated limits; everything else not documented stays off and `capabilitiesUnknown`.
 * An existing registry entry is never replaced. Returns the models that were added.
 */
export function registerCatalogReadInModels(rows: readonly CatalogReadInModel[]): string[] {
  const added: string[] = []
  for (const row of rows) {
    const model = row.model.trim()
    const key = `${row.provider}:${model}`.toLowerCase()
    if (!model || modelIndex.has(key)) continue
    const context = row.contextWindow
    const output = row.maxOutputTokens
    if (typeof context !== 'number' || !Number.isInteger(context) || context < 1_000 || context > 2_000_000) continue
    if (typeof output !== 'number' || !Number.isInteger(output) || output <= 0) continue
    const anthropic = row.protocol === 'anthropic_messages'
    const docs = anthropic ? ANTHROPIC_READ_IN_DOCS[model.toLowerCase()] : undefined
    const thinkingFacts = docs ? {
      supportsThinking: true, thinkingParamLocation: 'thinking' as const,
      supportedThinkingModes: docs.alwaysOn ? ['enabled'] : ['enabled', 'disabled'],
      anthropicThinkingType: docs.thinking,
      supportsReasoning: true, reasoningParamLocation: 'reasoning_effort' as const,
      supportedReasoningEfforts: docs.efforts, providerEffortLevels: docs.efforts,
      thinkingLevels: docs.efforts.map(level => ({ level: level as ThinkingLevelKey, param: 'reasoning_effort' as const, value: level })),
      thinkingDocumentation: { source: ANTHROPIC_EFFORT_DOCS, checked_at: '2026-12-08' },
    } : {}
    modelIndex.set(key, {
      provider: row.provider, model, label: row.label || model, protocol: row.protocol,
      capabilitiesUnknown: true, readIn: true,
      ...(anthropic ? { seesImages: true } : {}),
      contextWindow: context, maxOutputTokens: output,
      omittedMaxTokens: anthropic ? 'required' : 'unverified',
      supportsTools: anthropic, supportsParallelTools: anthropic,
      supportsToolChoice: anthropic && Boolean(docs) && !docs?.noToolChoice,
      supportsReasoning: false, reasoningParamLocation: 'none', supportedReasoningEfforts: [],
      supportsThinking: false, thinkingParamLocation: 'none', supportedThinkingModes: [],
      requiresReasoningReplayForToolCalls: false, preservesNativeToolTranscript: anthropic,
      supportsResponseFormatJson: false, supportsStructuredOutput: false, supportsStreaming: anthropic,
      disabledParamsWhenThinking: [],
      ...thinkingFacts,
      warnings: [anthropic
        ? `Read in from the provider model list (context window and output limit from GET /v1/models); text, image input and tool use from ${ANTHROPIC_MODELS_OVERVIEW}. Other capabilities are not reviewed yet.`
        : 'Read in from the provider model list (context window and output limit from GET /models). Other capabilities are not reviewed yet.'],
    })
    added.push(model)
  }
  return added
}

export function listProviderCapabilityGroups() {
  return PROVIDER_CAPABILITY_GROUPS
}

export function listProviderModelCapabilities() {
  return PROVIDER_MODEL_CAPABILITIES
}

export function listProviderModels(provider: ProviderKey): ProviderModelCapability[] {
  return PROVIDER_MODEL_CAPABILITIES.filter((capability) => capability.provider === provider)
}

export function getProviderModelCapability(input: {
  provider: string
  model: string
}): ProviderModelCapability | null {
  const provider = normalizeProviderKey(input.provider)
  if (!provider) return null
  return modelIndex.get(`${provider}:${input.model}`.toLowerCase()) ?? null
}

export function getCapabilityByModel(model: string): ProviderModelCapability | null {
  const normalized = model.trim().toLowerCase()
  if (!normalized) return null
  const registered = (
    PROVIDER_MODEL_CAPABILITIES.find(
      (capability) => capability.model.toLowerCase() === normalized
    ) ?? null
  )
  if (registered) return registered

  const selected = parseChatModelSelection(model)
  if (!selected) return null
  const wireModel = resolveWireModelAlias(selected.provider, selected.nativeModel)
  const curated = getProviderModelCapability({
    provider: selected.provider,
    model: wireModel,
  })
  if (curated?.protocol === selected.protocol) {
    return {
      ...curated,
      model: selected.selectionModel,
      nativeModel: wireModel,
    }
  }
  // Provider model APIs do not share a capability vocabulary. The selector therefore supplies
  // only the server-approved wire binding; unsupported facts stay conservative and are never
  // exposed as observations in Settings.
  const preservesAnthropicTranscript = selected.protocol === 'anthropic_messages'
  return {
    provider: selected.provider,
    model: selected.selectionModel,
    nativeModel: wireModel,
    label: selected.nativeModel,
    protocol: selected.protocol,
    capabilitiesUnknown: true,
    supportsTools: false,
    supportsParallelTools: false,
    supportsToolChoice: false,
    supportsReasoning: false,
    reasoningParamLocation: 'none',
    supportedReasoningEfforts: [],
    supportsThinking: false,
    thinkingParamLocation: 'none',
    supportedThinkingModes: [],
    requiresReasoningReplayForToolCalls: false,
    // This describes the adapter's protocol-state round trip, not an inferred model feature.
    preservesNativeToolTranscript: preservesAnthropicTranscript,
    supportsResponseFormatJson: false,
    supportsStructuredOutput: false,
    supportsStreaming: false,
    disabledParamsWhenThinking: [],
  }
}

export function getProviderGroup(provider: string) {
  const key = normalizeProviderKey(provider)
  if (!key) return null
  return PROVIDER_CAPABILITY_GROUPS.find((group) => group.provider === key) ?? null
}
