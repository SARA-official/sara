import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export interface ProviderModelCapability {
  provider: string
  model: string
  label: string
  /** Server-supplied provider-native identifier for catalog entries that need it. */
  nativeModel?: string
  /** True only when the server catalog confirms this model is included in a Token Plan. */
  includedInTokenPlan?: boolean
  protocol: string
  supportsTools: boolean
  supportsParallelTools: boolean
  supportsToolChoice: boolean
  supportsReasoning: boolean
  reasoningParamLocation: string
  supportedReasoningEfforts: string[]
  supportsThinking: boolean
  /** Server-proven provider control that can explicitly disable thinking. */
  canDisableThinking?: boolean
  thinkingParamLocation: string
  supportedThinkingModes: string[]
  requiresReasoningReplayForToolCalls: boolean
  preservesNativeToolTranscript: boolean
  supportsResponseFormatJson: boolean
  supportsStructuredOutput: boolean
  supportsStreaming: boolean
  disabledParamsWhenThinking: string[]
  /** Distinct thinking levels the provider documents for this model, lowest first. */
  thinkingLevels?: Array<{
    level: 'low' | 'medium' | 'high' | 'max'
    param: 'reasoning_effort' | 'thinking_budget'
    value: string | number
  }>
  /** Provider-documented thinking budget; unset fields are unknown and shown as "?". */
  thinkingBudget?: { param: string; min?: number; max?: number; providerDefault?: number }
  providerEffortLevels?: string[]
  thinkingDocumentation?: { source: string; checked_at: string }
  thinkingBilledAsOutput?: boolean
  thinkingReplayBilledAsInput?: boolean
  defaultMaxTokens?: number
  maxOutputTokens?: number
  contextWindow?: number
  deprecated?: boolean
  deprecatedReason?: string
  advancedToolUseBlocked?: boolean
  warnings?: string[]
}

export interface ProviderCapabilityGroup {
  provider: string
  label: string
  activeSelectable: boolean
  protocols: string[]
  aliases: string[]
  warnings: string[]
  models: ProviderModelCapability[]
  /** Optional server catalog. Entries without a Chat selection remain visible as catalog rows only. */
  catalog_models?: TokenPlanCatalogModel[]
  catalog_status?: 'disconnected' | 'ready' | 'not_loaded' | 'partial' | 'unavailable'
  catalog_error?: {
    code: 'MODEL_CATALOG_NOT_LOADED' | 'MODEL_CATALOG_UNAVAILABLE'
    message: string
  } | null
  catalog_credentials?: Array<{
    credential_id: string
    status: 'ready' | 'not_loaded' | 'unavailable'
    model_count: number | null
    checked_at: string | null
    listed_at?: string | null
    error: {
      code: 'MODEL_CATALOG_NOT_LOADED' | 'MODEL_CATALOG_UNAVAILABLE'
      message: string
    } | null
  }>
}

/** Numerical prices selected by Core from ai_pricing_version, without a browser price resolver. */
export interface CatalogPriceRate {
  sku: string
  currency: string
  per_million: number
  rate_micros: string
  unit_quantity: string
  price_version_id: string
  source_revision: string
  effective_from: string
  prompt_tokens_min: string | null
  prompt_tokens_max: string | null
}

export interface TokenPlanCatalogModel {
  catalog_verified?: boolean
  provider_label?: string
  thinking_controls?: {
    can_disable: boolean | null
    effort_levels: string[] | null
    effort_default: string | null
    source: string | null
    checked_at: string | null
    billed_as_output: boolean | null
    replay_billed_as_input: boolean | null
  }
  legacy_aliases?: Array<{ id: string; selection_model?: string; message: string }>
  id: string
  label: string
  modality: 'text' | 'unknown' | 'embedding' | 'image' | 'audio' | 'video'
  includedInTokenPlan?: boolean
  selection_model: string | null
  /** Canonical runtime binding supplied by Core; clients never decode the opaque selector. */
  chat_provider?: string | null
  chat_protocol?: string | null
  chat_available: boolean
  chat_unavailable_reason?: string | null
  limitation?: string | null
  capabilities?: Partial<
    Record<
      'sees_images' | 'tools' | 'context_window' | 'thinking',
      {
        value: boolean | number | 'unknown'
        source: 'api' | 'docs' | 'probe' | null
        observed_at: string | null
      }
    >
  >
  capabilities_known?: boolean
  pricing?:
    | { state: 'unknown'; message?: string }
    | {
        state: 'known'
        source: 'ai_pricing_version'
        currencies: string[]
        skus: string[]
        rates?: CatalogPriceRate[]
        included_in_token_plan?: boolean
      }
  max_output_tokens?: number | null
  checked_at?: string | null
}

export interface KnowledgeEmbeddingModelCapability {
  provider: 'jina' | 'openai'
  model: string
  label: string
}

/** One selectable Settings > AI > Voice input model, from Core's closed voice-input registry. */
export interface VoiceInputModelCapability {
  provider: string
  model: string
  label: string
  transport: string
  /** `unverified`: nobody could ask the provider yet, the first real call is the verification. */
  verification: 'verified' | 'catalogue' | 'unverified' | 'streaming_only'
  note: string
}

/** Server-projected editor values when mail.compose uses its unpersisted built-in profile. */
export type AIWorkloadEditorProfile = Pick<RuntimeProfile,
  'temperature' | 'max_tokens' | 'top_p' | 'presence_penalty' | 'frequency_penalty' |
  'response_format' | 'reasoning_enabled' | 'reasoning_effort' | 'thinking_enabled' |
  'thinking_config' | 'tool_mode' | 'runtime_flags'>

export interface AIWorkloadRouteUsage {
  token_plan: number
  direct: number
  other: number
  /** Each fallback is counted here only, outside the three ordinary route counts. */
  fallbacks: Array<{ from_provider: string; to_provider: string; reason: string; count: number }>
}

export interface AIWorkloadRouteWarning {
  code: 'direct_while_token_plan'
  token_plan_model: string
}

/** The last answered call, whatever the settings say. A fallback model shows up here. */
export interface AIWorkloadLastCall {
  provider: string
  model: string
  route: 'token_plan' | 'typesafe' | 'direct'
  at: string
  fallback_from: string | null
}

export interface AIWorkloadSettingsRow {
  /** From the address of the credential the next call uses, not from the provider name. */
  configured_route?: 'token_plan' | 'typesafe' | 'direct' | null
  credential_missing?: boolean
  last_call?: AIWorkloadLastCall | null
  route_usage_24h?: AIWorkloadRouteUsage | null
  route_warning?: AIWorkloadRouteWarning | null
  workload: string
  runtime_key: string
  /** The control edits the stored profile with this key instead of a binding. */
  setting_profile_key?: string | null
  /** The workload whose setting applies while this one has none of its own. */
  follows?: string | null
  family: string
  description: string
  model_override: 'allowed' | 'forbidden'
  default_max_tokens: number | null
  model_kind?: 'text' | 'judgment' | 'embedding'
  thinking_locked?: 'off' | null
  /** Other workloads that run on the same setting. */
  shared_with?: string[]
  effective:
    | {
        status: 'resolved'
        editor_profile?: AIWorkloadEditorProfile
        binding_id: string | null
        profile_id: string
        profile_key: string
        provider: string
        model: string
        source: string
        /** What the next call really uses, also for a workload that follows the default model. */
        thinking?: Pick<RuntimeProfile,
          'thinking_enabled' | 'reasoning_enabled' | 'reasoning_effort' | 'thinking_config'>
        warnings: Array<{ code: string; message: string; field?: string }>
        resolution_trace: Array<{ step: string; matched: boolean; reason: string }>
      }
    | {
        status: 'disabled'
        profile_id: null
        profile_key: null
        provider: null
        model: null
        source: 'runtime_profile_binding' | 'no_binding'
        binding_id: string | null
        warnings: Array<{ code: string; message: string; field?: string }>
        resolution_trace: Array<{ step: string; matched: boolean; reason: string }>
      }
}

export interface AIWorkloadSettingsProjection {
  catalog_version: string
  /** The model of every workload without a setting of its own. */
  workspace_default?: {
    runtime_key: string
    effective: AIWorkloadSettingsRow['effective']
    configured_route?: AIWorkloadSettingsRow['configured_route']
    credential_missing?: boolean
    last_call?: AIWorkloadLastCall | null
    followers: string[]
  }
  workloads: AIWorkloadSettingsRow[]
  unlisted_usage_24h?: Array<{
    workload: string
    route_usage_24h: AIWorkloadRouteUsage
    route_warning: AIWorkloadRouteWarning | null
  }> | null
}

/** The server binds aliases to exact credential/protocol selectors; never decode them here. */
export function findRuntimeModelAlias(groups: ProviderCapabilityGroup[], model: string | null | undefined) {
  if (!model) return undefined
  return groups.flatMap(group => group.catalog_models ?? [])
    .filter(entry => entry.chat_available)
    .flatMap(entry => entry.legacy_aliases ?? [])
    .find(alias => alias.selection_model === model || alias.id === model)
}

export interface RuntimeModelOption {
  value: string
  label: string
  searchText: string
  groupLabel?: string
  description?: string
  disabled?: boolean
  provider?: string
  protocol?: string
  nativeModel?: string
  capability?: ProviderModelCapability
  catalogModel?: TokenPlanCatalogModel
}

export interface RuntimeModelOptionCopy {
  capabilitiesUnknown: string
  priceUnknown: string
  chatAdapterUnavailable?: string
  providerLabels?: Readonly<Record<string, string>>
  catalog?: {
    kind: Record<TokenPlanCatalogModel['modality'], string>
    context: (tokens: number) => string
    thinking: (value: boolean | 'unknown') => string
    price: (rate: CatalogPriceRate) => string
    thinkingCost: (rate: CatalogPriceRate, controls: NonNullable<TokenPlanCatalogModel['thinking_controls']>) => string
    thinkingCostUnknown: string
    includedInTokenPlan: string
    aliases: (names: string[]) => string
  }
}

/** Display server facts only. Price selection, membership and aliases stay in Core. */
export function describeCatalogModel(model: TokenPlanCatalogModel, copy: RuntimeModelOptionCopy): string {
  const labels = copy.catalog
  if (!labels) return model.pricing?.state === 'unknown' ? model.pricing.message || copy.priceUnknown : ''
  const context = model.capabilities?.context_window?.value
  const thinking = model.capabilities?.thinking?.value
  const parts = [labels.kind[model.modality],
    typeof context === 'number' ? labels.context(context) : null,
    labels.thinking(typeof thinking === 'boolean' ? thinking : 'unknown')]
  if (model.pricing?.state === 'known') {
    if (model.pricing.included_in_token_plan) parts.push(labels.includedInTokenPlan)
    else if (model.pricing.rates?.length) parts.push(...model.pricing.rates.map(labels.price))
    else parts.push(copy.priceUnknown)
    const outputPrices = (model.pricing.rates ?? []).filter((rate) => rate.sku === 'output_tokens')
    if (model.thinking_controls?.billed_as_output === true && outputPrices.length) {
      parts.push(...outputPrices.map((rate) => labels.thinkingCost(rate, model.thinking_controls!)))
    } else if (thinking === true && model.thinking_controls?.billed_as_output == null) {
      parts.push(labels.thinkingCostUnknown)
    }
  } else parts.push(model.pricing?.message || copy.priceUnknown)
  if (model.legacy_aliases?.length) parts.push(labels.aliases(model.legacy_aliases.map((alias) => alias.id)))
  return parts.filter(Boolean).join(' · ')
}

export function createRuntimeModelOptionCopy(
  modelLocale: string,
  t: (key: string, values?: Record<string, string | number>) => string
): RuntimeModelOptionCopy {
  const number = (value: number | string) => new Intl.NumberFormat(modelLocale, { maximumFractionDigits: 8 }).format(Number(value))
  const date = (value: string | null) => value && Number.isFinite(Date.parse(value))
    ? new Intl.DateTimeFormat(modelLocale, { timeZone: 'Europe/Vienna', dateStyle: 'short' }).format(new Date(value))
    : t('modelCatalog.dateUnknown')
  const price = (rate: CatalogPriceRate) => {
    const knownSku = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_tokens'].includes(rate.sku)
    const label = t(`modelCatalog.sku.${knownSku ? rate.sku : 'other'}`)
    const amount = t('modelCatalog.rate', { label, amount: number(rate.per_million), currency: rate.currency })
    return rate.prompt_tokens_min !== null || rate.prompt_tokens_max !== null
      ? t('modelCatalog.bandedRate', { rate: amount,
          min: rate.prompt_tokens_min === null ? t('modelCatalog.noLowerBound') : number(rate.prompt_tokens_min),
          max: rate.prompt_tokens_max === null ? t('modelCatalog.noUpperBound') : number(rate.prompt_tokens_max) })
      : amount
  }
  return {
    capabilitiesUnknown: t('shared.capabilitiesUnknown'), priceUnknown: t('shared.priceUnknown'),
    chatAdapterUnavailable: t('shared.chatAdapterUnavailable'),
    providerLabels: { typesafe: t('shared.nativeProviderLabel') },
    catalog: {
      kind: { text: t('modelCatalog.kind.text'), image: t('modelCatalog.kind.image'), audio: t('modelCatalog.kind.audio'),
        video: t('modelCatalog.kind.video'), embedding: t('modelCatalog.kind.embedding'), unknown: t('modelCatalog.kind.unknown') },
      context: (tokens) => t('modelCatalog.context', { tokens: number(tokens) }),
      thinking: (value) => t(`modelCatalog.thinking.${String(value)}`),
      price,
      thinkingCost: (rate, controls) => t('modelCatalog.thinkingCost', {
        amount: number(rate.per_million), currency: rate.currency, date: date(controls.checked_at),
        source: controls.source && /^https?:\/\//.test(controls.source) ? controls.source : t('modelCatalog.providerSource'),
      }),
      thinkingCostUnknown: t('modelCatalog.thinkingCostUnknown'),
      includedInTokenPlan: t('modelCatalog.included'),
      aliases: (names) => t('modelCatalog.aliases', { names: names.join(', ') }),
    },
  }

}

function observedValue<T extends boolean | number>(
  value: boolean | number | 'unknown' | undefined,
  fallback: T
): T {
  return value === 'unknown' || value === undefined ? fallback : (value as T)
}

function catalogCapability(
  group: ProviderCapabilityGroup,
  catalog: TokenPlanCatalogModel
): ProviderModelCapability | null {
  const selectionModel = catalog.selection_model?.trim()
  if (!selectionModel) return null
  const known = group.models.find((model) => {
    const nativeModel = (model.nativeModel ?? model.model).trim().toLowerCase()
    return model.model === selectionModel || nativeModel === catalog.id.trim().toLowerCase()
  })
  const provider = catalog.chat_provider?.trim() || known?.provider || group.provider
  const protocol = catalog.chat_protocol?.trim() || known?.protocol || group.protocols[0]
  if (!provider || !protocol) return null
  const tools = catalog.capabilities?.tools?.value
  const thinking = catalog.capabilities?.thinking?.value
  const contextWindow = catalog.capabilities?.context_window?.value
  return {
    ...(known ?? {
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
      preservesNativeToolTranscript: protocol === 'anthropic_messages',
      supportsResponseFormatJson: false,
      supportsStructuredOutput: false,
      supportsStreaming: false,
      disabledParamsWhenThinking: [],
    }),
    provider,
    protocol,
    model: selectionModel,
    nativeModel: catalog.id,
    label: catalog.label || catalog.id,
    supportsTools: observedValue(tools, known?.supportsTools ?? false),
    supportsThinking: observedValue(thinking, known?.supportsThinking ?? false),
    contextWindow: observedValue(
      typeof contextWindow === 'number' ? contextWindow : undefined,
      known?.contextWindow ?? 0
    ) || undefined,
  }
}

export function buildApprovedRuntimeModelOptions(
  groups: ProviderCapabilityGroup[],
  copy?: RuntimeModelOptionCopy
): RuntimeModelOption[] {
  const seen = new Set<string>()
  return groups.flatMap((group) => {
    const providerLabel = copy?.providerLabels?.[group.provider] ?? group.label
    if (Array.isArray(group.catalog_models) || group.catalog_status) {
      return (group.catalog_models ?? [])
        .flatMap((model, index) => {
          if (model.modality !== 'text' && model.modality !== 'unknown') return []
          const selectionModel = model.selection_model?.trim()
          const modelProviderLabel = model.provider_label || providerLabel
          const details = [
            model.capabilities_known === false ? copy?.capabilitiesUnknown : null,
            copy ? describeCatalogModel(model, copy) : null,
          ].filter((detail): detail is string => Boolean(detail))
          if (!selectionModel) {
            return [{
              value: `catalog-unavailable:${group.provider}:${model.id}:${index}`,
              label: `${model.label || model.id} · ${modelProviderLabel}`,
              searchText: `${model.label || model.id} ${group.label} ${model.id} ${group.provider}`,
              description: [model.chat_unavailable_reason === 'CHAT_ADAPTER_UNAVAILABLE'
                ? copy?.chatAdapterUnavailable ?? model.chat_unavailable_reason
                : model.chat_unavailable_reason, ...details]
                .filter((detail): detail is string => Boolean(detail)).join(' · '),
              disabled: true,
              provider: model.chat_provider ?? group.provider,
              protocol: model.chat_protocol ?? group.protocols[0],
              nativeModel: model.id,
            catalogModel: model,
            }]
          }
          if (seen.has(selectionModel)) return []
          const capability = catalogCapability(group, model)
          seen.add(selectionModel)
          return [{
            value: selectionModel,
            label: `${model.label || model.id} · ${modelProviderLabel}`,
            searchText: `${model.label || model.id} ${group.label} ${model.id} ${selectionModel} ${group.provider}`,
            ...(details.length > 0 ? { description: details.join(' · ') } : {}),
            provider: capability?.provider ?? model.chat_provider ?? group.provider,
            protocol: capability?.protocol ?? model.chat_protocol ?? group.protocols[0],
            nativeModel: model.id,
            catalogModel: model,
            ...(capability ? { capability } : {}),
          }]
        })
    }

    // Compatibility for an older Core that has not projected observations yet. It preserves the
    // existing selectable registry; inactive registry groups remain hidden and never gate a
    // projected provider catalog.
    if (!group.activeSelectable) return []
    return group.models
      .filter(
        (model) =>
          model.provider !== 'typesafe' &&
          model.protocol !== 'typesafe_systemone' &&
          !model.deprecated &&
          !seen.has(model.model)
      )
      .map((model) => {
        seen.add(model.model)
        return {
          value: model.model,
          label: `${model.label} · ${providerLabel}`,
          searchText: `${model.label} ${group.label} ${model.model} ${group.provider}`,
          provider: model.provider,
          protocol: model.protocol,
          nativeModel: model.nativeModel ?? model.model,
          capability: model,
        }
      })
  })
}

/** Build the existing Chat model choices, adding only server-declared Token Plan group membership. */
export function buildChatRuntimeModelOptions(
  groups: ProviderCapabilityGroup[],
  tokenPlanGroupLabel: string,
  copy?: RuntimeModelOptionCopy
): RuntimeModelOption[] {
  const chatGroups = groups.map((group) => ({ ...group,
    catalog_models: (group.catalog_models ?? []).filter((model) =>
      model.catalog_verified === true && model.chat_available === true && model.modality === 'text'),
  }))
  const catalogModels = chatGroups.flatMap((group) => group.catalog_models ?? [])
  const chatCatalogBySelectionModel = new Map(
    catalogModels
      .filter(
        (model) =>
          model.includedInTokenPlan &&
          model.modality === 'text' &&
          typeof model.selection_model === 'string' &&
          model.selection_model.length > 0
      )
      .map((model) => [model.selection_model!, model])
  )
  const regularOptions: RuntimeModelOption[] = []
  const includedOptions: RuntimeModelOption[] = []
  for (const option of buildApprovedRuntimeModelOptions(chatGroups, copy)) {
    const catalogModel = chatCatalogBySelectionModel.get(option.value)
    if (!catalogModel) {
      regularOptions.push(option)
      continue
    }
    includedOptions.push({
      ...option,
      label: option.label,
      searchText: `${option.searchText} ${catalogModel.id} ${catalogModel.selection_model}`,
      groupLabel: tokenPlanGroupLabel,
    })
  }
  return [...regularOptions, ...includedOptions]
}

export function buildApprovedEmbeddingModelOptions(
  models: KnowledgeEmbeddingModelCapability[],
  provider?: 'jina' | 'openai' | null
): RuntimeModelOption[] {
  return models
    .filter((model) => !provider || model.provider === provider)
    .map((model) => ({
      value: model.model,
      label: `${model.label} · ${model.provider}`,
      searchText: `${model.label} ${model.provider} ${model.model}`,
    }))
}

export function buildVoiceInputModelOptions(
  models: VoiceInputModelCapability[],
  markers: Partial<Record<VoiceInputModelCapability['verification'], string>>
): RuntimeModelOption[] {
  return models.map((model) => ({
    value: model.model,
    label:
      `${model.label} · ${model.provider}` +
      (markers[model.verification] ? ` · ${markers[model.verification]}` : ''),
    searchText: `${model.label} ${model.provider} ${model.model}`,
  }))
}

export interface RuntimeContextBudgetSettings {
  enabled?: boolean
  max_transcript_messages?: number | null
  context_window_tokens?: number | null
  compression_trigger_ratio?: number | null
  compression_trigger_tokens?: number | null
  preserve_recent_messages?: number | null
  token_counting_strategy?: 'conservative_estimate' | string | null
}

export interface RuntimeProfile {
  id: string
  tenant_id: string
  profile_key: string
  label: string
  description: string | null
  provider: string
  model: string
  protocol: string
  is_enabled: boolean
  is_system: boolean
  max_tokens: number | null
  temperature: number | null
  top_p: number | null
  presence_penalty: number | null
  frequency_penalty: number | null
  response_format: Record<string, unknown>
  reasoning_enabled: boolean
  reasoning_effort: string | null
  thinking_enabled: boolean
  thinking_config: Record<string, unknown>
  tool_mode: 'none' | 'auto' | 'required' | 'provider_default'
  runtime_flags: Record<string, unknown> & {
    context_budget?: RuntimeContextBudgetSettings
  }
  context_budget_resolution?: {
    context_window_tokens: number | null
    default_compression_trigger_ratio: number
    compression_trigger_ratio: number
    compression_trigger_tokens: number
    effective_prompt_trigger_tokens: number
    model_input_limit_tokens: number
    output_reserve_tokens: number
  }
  capability?: ProviderModelCapability | null
  warnings?: Array<{ code: string; message: string; field?: string }>
  disabled_parameters?: string[]
}

export interface RuntimeProfileBinding {
  id: string
  runtime_key: string
  scope_type: 'global' | 'user' | 'agent' | 'hat' | 'source' | 'recipe' | 'session'
  scope_id: string | null
  profile_id: string
  priority: number
  condition: Record<string, unknown>
  is_active: boolean
  profile?: RuntimeProfile | null
}

export interface ResolvedRuntimeProfile {
  profile: RuntimeProfile
  capability: ProviderModelCapability
  source: string
  binding_id?: string
  profile_id?: string
  warnings: Array<{ code: string; message: string; field?: string }>
  disabled_parameters: string[]
  resolution_trace: Array<{ step: string; matched: boolean; reason: string }>
}

async function getAbortableAuthHeaders(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('The request was cancelled.', 'AbortError')
  if (!signal) return getAuthHeaders()
  return new Promise<Awaited<ReturnType<typeof getAuthHeaders>>>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('The request was cancelled.', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    getAuthHeaders().then(
      (headers) => {
        signal.removeEventListener('abort', onAbort)
        resolve(headers)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = await getAbortableAuthHeaders(init?.signal ?? undefined)
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw Object.assign(new Error(text || `Request failed: ${path}`), { status: response.status })
  }
  return (await response.json()) as T
}

export async function getAiRuntimeCapabilities(signal?: AbortSignal) {
  return requestJson<{
    data: {
      providers: ProviderCapabilityGroup[]
      models: ProviderModelCapability[]
      embedding_models: KnowledgeEmbeddingModelCapability[]
      voice_input_models?: VoiceInputModelCapability[]
    }
  }>('/api/ai-runtime/capabilities', { signal })
}

export async function getAiRuntimeWorkloads(signal?: AbortSignal) {
  return requestJson<{ data: AIWorkloadSettingsProjection }>('/api/ai-runtime/workloads', {
    signal,
  })
}

export async function getAiRuntimeProfiles(signal?: AbortSignal) {
  return requestJson<{ data: RuntimeProfile[] }>('/api/ai-runtime/profiles', { signal })
}

export async function updateAiRuntimeProfile(id: string, patch: Partial<RuntimeProfile>) {
  return requestJson<{ data: RuntimeProfile }>(`/api/ai-runtime/profiles/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
}

export async function createAiRuntimeProfile(
  input: Omit<
    RuntimeProfile,
    'id' | 'tenant_id' | 'capability' | 'warnings' | 'disabled_parameters'
  >
) {
  return requestJson<{ data: RuntimeProfile }>('/api/ai-runtime/profiles', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function getAiRuntimeBindings(signal?: AbortSignal) {
  return requestJson<{ data: RuntimeProfileBinding[] }>('/api/ai-runtime/bindings', { signal })
}

export async function createAiRuntimeBinding(input: {
  runtime_key: string
  scope_type: RuntimeProfileBinding['scope_type']
  scope_id?: string | null
  profile_id: string
  priority?: number
  condition?: Record<string, unknown>
  is_active?: boolean
}) {
  return requestJson<{ data: RuntimeProfileBinding }>('/api/ai-runtime/bindings', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function updateAiRuntimeBinding(
  id: string,
  patch: Partial<Pick<RuntimeProfileBinding, 'profile_id' | 'is_active'>>
) {
  return requestJson<{ data: RuntimeProfileBinding }>(`/api/ai-runtime/bindings/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
}

export async function resolveAiRuntimeProfilePreview(input: {
  runtime_key: string
  agent_id?: string
  hat_id?: string
  source_type?: string
  recipe_key?: string
  state?: Record<string, unknown>
}) {
  return requestJson<{ data: ResolvedRuntimeProfile }>('/api/ai-runtime/resolve-preview', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}
