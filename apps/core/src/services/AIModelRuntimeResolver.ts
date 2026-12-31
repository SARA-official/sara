import { mainModelResponseMaxBytes } from '../ai-runtime/gateway/mainModelResponseLimits'
import { NATIVE_JUDGMENT_RUNTIME_KEYS } from '../ai-runtime/workloads/nativeJudgmentWorkloads'
import { modelRuntimeCache } from '../ai-runtime/ModelRuntimeCache'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { decryptApiKeyAsync } from '../lib/encryption'
import { detectProviderFromModel, listTenantCatalogModels } from './ApiKeyService'
import { RuntimeProfileNotConfiguredError, runtimeProfileResolver } from '../ai-runtime/profiles'
import { resolveRuntimeTenantId } from './TenantRuntimeContext'
import { TenantApiKeyService, tenantApiKeySemanticRevision, type TenantApiKeyRow } from './TenantApiKeyService'
import { notifyEndedLocalModelRelease, notifyMissingProviderCredential } from './ProviderKeyIssueNotifier'
import { FOSS_CUSTOM_PROVIDER_TYPE, type FossProviderEndpointMode } from './FossLocalProviderPolicy'
import { normalizeProviderKey } from '../ai-runtime/capabilities/providerCapabilities'
import type { ProviderProtocol } from '../ai-runtime/capabilities/types'
import type { ThinkingProfileFields } from '../ai-runtime/capabilities/thinkingLevel'
import {
  buildChatModelSelection,
  parseChatModelSelection,
  resolveWireModelAlias,
} from '../ai-runtime/capabilities/modelRegistry'
import { TenantSettingsService } from './TenantSettingsService'
import {
  AI_WORKLOAD_CATALOG_VERSION,
  getAIWorkloadDefinition,
  type AIWorkloadKey,
} from '../ai-runtime/workloads/catalog'
import {
  AI_WORKLOAD_CONTRACT_VERSION,
  type AIWorkloadResolutionMetadata,
  type ResolvedAIWorkloadRuntime,
} from '../ai-runtime/workloads/types'

export type ResolvedAIProvider = 'openai' | 'openrouter' | 'anthropic' | 'typesafe'

export type AIModelRuntimeSource =
  | 'settings_standard'
  | 'agent_override'
  | 'operation_override'
  | 'environment_fallback'

export type AIModelCredentialMode = 'plaintext' | 'metadata' | 'transport'

export type ResolvedAIModelRuntime<TMode extends AIModelCredentialMode = 'plaintext'> = {
  source: AIModelRuntimeSource
  tenant_id: string
  user_id: string | null
  provider: ResolvedAIProvider
  provider_name: string
  model: string
  /** Server-approved picker identity; `model` remains the provider-native/accounting id. */
  selection_model?: string
  /** Exact catalog price coverage for an opaque selection; absent for legacy model ids. */
  catalogPricingKnown?: boolean
  /** Stable, non-secret tenant_api_keys row identifier used for attempt attribution. */
  credentialId: string
  authMode?: 'none'
  approvedEndpointMode?: FossProviderEndpointMode
  baseURL: string | null
  maxTokens: number | null
  /** Tenant-scoped wire-body limit, used only by the primary Chat transport. */
  mainModelResponseMaxBytes?: number
  /** Provider-advertised capacity, separate from the caller's requested output limit above. */
  modelMaxOutputTokens?: number | null
  /** The stored thinking choice of the profile that named this model; absent for a caller's model. */
  thinking?: ThinkingProfileFields
  ignored_models: Array<{ source: string; model: string; reason: string }>
} & (TMode extends 'metadata' ? Record<never, never> : { apiKey: TMode extends 'transport' ? string | null : string })

type RuntimeCredentialSelector =
  | { kind: 'catalog'; credentialId: string }
  | { kind: 'provider'; providerName: string }

export type AIModelRuntimeReadiness = {
  ready: boolean
  status: 'ready' | 'model_not_configured' | 'provider_credential_missing'
  code: null | 'AI_RUNTIME_MODEL_NOT_CONFIGURED' | 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'
  model: string | null
  provider: string | null
  credential_configured: boolean
  unavailable_model?: { model: string; reason: 'stale_historical_model_id' }
}

export type AIModelRuntimeConfigurationErrorCode =
  | Exclude<AIModelRuntimeReadiness['code'], null>
  | 'AI_RUNTIME_STALE_MODEL_OVERRIDE'
  | 'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE'
  | 'AI_NATIVE_JUDGMENT_ONLY'

export interface ChatModelActivation {
  selection_model: string
  credential_id: string
  provider: string
  credential_provider: string
  provider_type: string
  provider_base_url: string | null
  native_model: string
  label: string
  /** Provider-advertised capacity; used only by protocols that require an output limit. */
  max_output_tokens: number | null
  /** Populated by the canonical catalog lookup, never inferred from saved activation metadata. */
  catalog_pricing_known?: boolean
}

/** A model an admin switched off for chat ("Im Chat anbieten" off). Everything else the keys serve is shown. */
export interface HiddenChatModel {
  credential_id: string
  native_model: string
}

export function normalizeHiddenChatModels(value: unknown): HiddenChatModel[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.flatMap((entry) => {
    const row = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
    const credentialId = typeof row.credential_id === 'string' ? row.credential_id : ''
    const nativeModel = typeof row.native_model === 'string' ? row.native_model.trim() : ''
    const key = `${credentialId}\u0000${nativeModel}`
    if (!credentialId || !nativeModel || seen.has(key)) return []
    seen.add(key)
    return [{ credential_id: credentialId, native_model: nativeModel }]
  })
}

export function normalizeChatModelActivations(value: unknown): ChatModelActivation[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const row = entry as Record<string, unknown>
    const credentialId = typeof row.credential_id === 'string' ? row.credential_id : ''
    const provider = typeof row.provider === 'string' ? row.provider.trim().toLowerCase() : ''
    const credentialProvider = typeof row.credential_provider === 'string'
      ? row.credential_provider.trim().toLowerCase()
      : ''
    const providerType = typeof row.provider_type === 'string' ? row.provider_type.trim().toLowerCase() : ''
    const providerBaseUrl = typeof row.provider_base_url === 'string'
      ? row.provider_base_url.replace(/\/+$/, '')
      : row.provider_base_url === null
        ? null
        : undefined
    const nativeModel = typeof row.native_model === 'string' ? row.native_model.trim() : ''
    const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim() : nativeModel
    const selectionModel = typeof row.selection_model === 'string' ? row.selection_model : ''
    const maxOutputTokens = typeof row.max_output_tokens === 'number' &&
      Number.isSafeInteger(row.max_output_tokens) && row.max_output_tokens > 0
      ? row.max_output_tokens
      : null
    const parsed = parseChatModelSelection(selectionModel)
    if (!credentialId || !provider || !credentialProvider || !providerType || providerBaseUrl === undefined || !nativeModel || !parsed || provider !== parsed.provider) return []
    const expected = buildChatModelSelection({
      credentialId,
      provider: parsed.provider,
      protocol: parsed.protocol,
      nativeModel,
    })
    if (expected.selectionModel !== selectionModel || seen.has(selectionModel)) return []
    seen.add(selectionModel)
    return [{
      selection_model: selectionModel,
      credential_id: credentialId,
      provider,
      credential_provider: credentialProvider,
      provider_type: providerType,
      provider_base_url: providerBaseUrl,
      native_model: nativeModel,
      label,
      max_output_tokens: maxOutputTokens,
    }]
  })
}

export class AIModelRuntimeConfigurationError extends Error {
  readonly reason?: 'stale_historical_model_id'

  constructor(
    readonly code: AIModelRuntimeConfigurationErrorCode,
    message: string,
    readonly model: string | null,
    readonly provider: string | null,
    reason?: 'stale_historical_model_id'
  ) {
    super(message)
    this.name = 'AIModelRuntimeConfigurationError'
    if (reason) this.reason = reason
  }
}

export function toAIModelRuntimeReadiness(input: {
  model?: string | null
  provider?: string | null
  credential?: Pick<TenantApiKeyRow, 'id'> | null
}): AIModelRuntimeReadiness {
  const model = normalizeAIModelCandidate(input.model)
  const provider = input.provider?.trim().toLowerCase() || null
  if (!model || !provider) {
    return {
      ready: false,
      status: 'model_not_configured',
      code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED',
      model: null,
      provider: null,
      credential_configured: false,
    }
  }

  if (!input.credential) {
    return {
      ready: false,
      status: 'provider_credential_missing',
      code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
      model,
      provider,
      credential_configured: false,
    }
  }

  return {
    ready: true,
    status: 'ready',
    code: null,
    model,
    provider,
    credential_configured: true,
  }
}

export function tenantCredentialAlias(row: Pick<TenantApiKeyRow, 'id'>): string {
  return row.id
}

export function toSafeAIWorkloadResolutionMetadata<TKey extends AIWorkloadKey>(input: {
  workload: TKey
  runtimeKey: string
  runtime: ResolvedAIModelRuntime<AIModelCredentialMode>
}): AIWorkloadResolutionMetadata<TKey> {
  return {
    contract_version: AI_WORKLOAD_CONTRACT_VERSION,
    catalog_version: AI_WORKLOAD_CATALOG_VERSION,
    workload: input.workload,
    runtime_key: input.runtimeKey,
    tenant_id: input.runtime.tenant_id,
    user_id: input.runtime.user_id,
    provider: input.runtime.provider,
    provider_name: input.runtime.provider_name,
    model: input.runtime.model,
    credential_alias: input.runtime.credentialId,
    source: input.runtime.source,
    max_tokens: input.runtime.maxTokens,
    ignored_models: input.runtime.ignored_models.map((item) => ({ ...item })),
  }
}

export type ResolveRuntimeInput<TMode extends AIModelCredentialMode = 'plaintext'> = {
  /** Metadata consumers leave plaintext credential admission to the canonical dispatcher. */
  credentialMode?: TMode
  userId: string | null
  tenantId?: string | null
  agentId?: string | null
  runtimeKey?: string | null
  overrideModel?: string | null
  overrideSource?: Exclude<AIModelRuntimeSource, 'settings_standard' | 'environment_fallback'>
  /** Server-only admission from the native intent dispatcher, never a chat-model override. */
  nativeIntentEvaluation?: boolean
  allowEnvironmentFallback?: boolean
  maxTokens?: number | null
}

export type ResolveNamedWorkloadInput<TMode extends AIModelCredentialMode = 'plaintext'> = Omit<
  ResolveRuntimeInput<TMode>,
  'runtimeKey'
> & {
  workload: AIWorkloadKey
}

const STALE_MODEL_IDS = new Set([
  'claude-3-5-sonnet-20241022',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  'deepseek-chat',
])

export function isStaleAIModelId(value?: string | null): boolean {
  const normalized = value?.trim().toLowerCase() || ''
  return normalized.length > 0 && STALE_MODEL_IDS.has(normalized)
}

export function normalizeAIModelCandidate(value?: string | null): string | null {
  const trimmed = value?.trim() || ''
  if (!trimmed) return null
  if (isStaleAIModelId(trimmed)) return null
  return trimmed
}

export function chooseAIModelRuntimeCandidate(input: {
  overrideModel?: string | null
  standardModel?: string | null
  environmentModel?: string | null
  allowEnvironmentFallback?: boolean
}): {
  model: string | null
  source: AIModelRuntimeSource | null
  ignored_models: Array<{ source: string; model: string; reason: string }>
} {
  const ignored_models: Array<{ source: string; model: string; reason: string }> = []

  const addIgnoredIfStale = (source: string, model?: string | null) => {
    const trimmed = model?.trim() || ''
    if (trimmed && isStaleAIModelId(trimmed)) {
      ignored_models.push({
        source,
        model: trimmed,
        reason: 'stale_historical_model_id',
      })
    }
  }

  addIgnoredIfStale('override', input.overrideModel)
  if (isStaleAIModelId(input.overrideModel)) {
    return { model: null, source: null, ignored_models }
  }

  const overrideModel = normalizeAIModelCandidate(input.overrideModel)
  if (overrideModel) {
    return { model: overrideModel, source: 'operation_override', ignored_models }
  }

  addIgnoredIfStale('settings_standard', input.standardModel)
  const standardModel = normalizeAIModelCandidate(input.standardModel)
  if (standardModel) {
    return { model: standardModel, source: 'settings_standard', ignored_models }
  }

  if (input.allowEnvironmentFallback) {
    addIgnoredIfStale('environment_fallback', input.environmentModel)
    const environmentModel = normalizeAIModelCandidate(input.environmentModel)
    if (environmentModel) {
      return { model: environmentModel, source: 'environment_fallback', ignored_models }
    }
  }

  return { model: null, source: null, ignored_models }
}

function normalizeProvider(providerType?: string | null): ResolvedAIProvider {
  const normalized = providerType?.trim().toLowerCase()
  if (normalized === 'typesafe') return 'typesafe'
  if (normalized === 'anthropic') return 'anthropic'
  if (normalized === 'openrouter') return 'openrouter'
  return 'openai'
}

const API_KEY_USAGE_INTERVAL_MS = 60_000
type ApiKeyUsage = { writtenAt: number | null; pending?: Promise<void> }
// Bookkeeping only: authority/credential reads remain fresh. Entries expire after one minute
// and are swept on use; database identity keeps isolated repositories and runtimes separate.
const apiKeyUsage = new WeakMap<object, Map<string, ApiKeyUsage>>()

export class AIModelRuntimeResolver {
  private readonly tenantApiKeys: Pick<TenantApiKeyService, 'findActiveKeyForProvider'>
  private readonly tenantSettings: Pick<TenantSettingsService, 'getSetting'>
  private readonly cacheCanonicalResolution: boolean

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly runtimeProfiles: Pick<
      typeof runtimeProfileResolver,
      'resolve'
    > = runtimeProfileResolver,
    tenantApiKeys?: Pick<TenantApiKeyService, 'findActiveKeyForProvider'>,
    tenantSettings?: Pick<TenantSettingsService, 'getSetting'>
  ) {
    this.cacheCanonicalResolution = runtimeProfiles === runtimeProfileResolver && !tenantApiKeys && !tenantSettings
    this.tenantApiKeys = tenantApiKeys ?? new TenantApiKeyService(db as any)
    this.tenantSettings = tenantSettings ?? new TenantSettingsService(db as any)
  }

  private async getActivatedChatModels(tenantId: string): Promise<ChatModelActivation[]> {
    const settings = await this.tenantSettings.getSetting<Record<string, unknown>>(
      tenantId,
      'ai_runtime'
    )
    return normalizeChatModelActivations(settings?.chat_models)
  }

  private async getCatalogChatModel(
    tenantId: string,
    selectionModel: string
  ): Promise<(ChatModelActivation & { protocol: ProviderProtocol }) | null> {
    const [catalog, activated] = await Promise.all([
      listTenantCatalogModels({ tenantId, db: this.db }),
      this.getActivatedChatModels(tenantId),
    ])
    const selected = parseChatModelSelection(selectionModel)
    const canonicalModel = selected ? resolveWireModelAlias(selected.provider, selected.nativeModel) : null
    const row = catalog.find(model => model.selection_model === selectionModel ||
      (selected && canonicalModel && model.chat_provider === selected.provider &&
        model.chat_protocol === selected.protocol && model.selection_model &&
        buildChatModelSelection({ credentialId: model.credential_id, provider: selected.provider, protocol: selected.protocol, nativeModel: selected.nativeModel }).selectionModel === selectionModel &&
        model.id === canonicalModel))
    if (!row?.selection_model || !row.chat_available || !row.chat_provider || !row.chat_protocol) return null
    const prior = activated.find((model) => model.selection_model === selectionModel)
    return {
      selection_model: selectionModel,
      credential_id: row.credential_id,
      provider: row.chat_provider,
      protocol: row.chat_protocol,
      credential_provider: row.credential_provider,
      provider_type: row.provider_type,
      provider_base_url: row.provider_base_url,
      native_model: resolveWireModelAlias(row.chat_provider, row.id),
      label: row.label,
      max_output_tokens: row.max_output_tokens ?? prior?.max_output_tokens ?? null,
      catalog_pricing_known: row.pricing.state === 'known',
    }
  }

  /** The workspace default model, for display. The runtime profile is its only source. */
  async getStandardModel(userId: string, tenantId?: string | null): Promise<string | null> {
    const { profile } = await this.runtimeProfiles.resolve({
      tenantId: await resolveRuntimeTenantId({ tenantId, userId, db: this.db }),
      userId,
      runtimeKey: 'global.default',
    })
    return normalizeAIModelCandidate(profile.model)
  }

  async resolveRuntime<TMode extends AIModelCredentialMode = 'plaintext'>(
    input: ResolveRuntimeInput<TMode>
  ): Promise<ResolvedAIModelRuntime<TMode>> {
    // Implicit-tenant callers retain fresh membership resolution on every call.
    const runtime = input.tenantId && this.cacheCanonicalResolution
      ? (await modelRuntimeCache.read({ db: this.db, tenantId: input.tenantId, domain: 'runtime',
          key: ['resolveRuntime', input],
          valid: async (cached: {
            runtime: ResolvedAIModelRuntime<TMode>
            credentialRevision: string
            selector: RuntimeCredentialSelector
          }) => {
            const row = cached.selector.kind === 'catalog'
              ? await this.readActiveCredential(input.tenantId!, cached.selector.credentialId)
              : await this.getApiKeyRowForProvider(input.tenantId!, cached.selector.providerName)
            return !!row && tenantApiKeySemanticRevision(row) === cached.credentialRevision
          },
          load: async () => {
            let credentialRevision = tenantApiKeySemanticRevision(null)
            let selector: RuntimeCredentialSelector = { kind: 'provider', providerName: '' }
            const runtime = await this.resolveRuntimeUncached(input, (row, selectedBy) => {
              credentialRevision = tenantApiKeySemanticRevision(row)
              selector = selectedBy
            })
            return { runtime, credentialRevision, selector }
          } })).runtime
      : await this.resolveRuntimeUncached(input)
    this.markApiKeyUsed(runtime.tenant_id, runtime.credentialId).catch(() => undefined)
    return runtime
  }

  private async resolveRuntimeUncached<TMode extends AIModelCredentialMode = 'plaintext'>(
    input: ResolveRuntimeInput<TMode>, onCredential?: (row: TenantApiKeyRow, selector: RuntimeCredentialSelector) => void
  ): Promise<ResolvedAIModelRuntime<TMode>>
  private async resolveRuntimeUncached(
    input: ResolveRuntimeInput<AIModelCredentialMode>,
    onCredential?: (row: TenantApiKeyRow, selector: RuntimeCredentialSelector) => void
  ): Promise<ResolvedAIModelRuntime<AIModelCredentialMode>> {
    if (!input.userId && (!input.tenantId || !input.agentId)) {
      throw new Error('Headless model resolution requires an explicit tenant and AI employee.')
    }

    const staleOverrideModel = input.overrideModel?.trim() ?? ''
    if (isStaleAIModelId(staleOverrideModel)) {
      throw new AIModelRuntimeConfigurationError(
        'AI_RUNTIME_STALE_MODEL_OVERRIDE',
        'The explicitly selected AI model is unavailable because its model ID is retired.',
        staleOverrideModel,
        detectProviderFromModel(staleOverrideModel),
        'stale_historical_model_id'
      )
    }

    const tenantId = await resolveRuntimeTenantId({
      tenantId: input.tenantId,
      userId: input.userId,
      db: this.db,
    })
    const overrideModel = normalizeAIModelCandidate(input.overrideModel)
    const ignored_models: Array<{ source: string; model: string; reason: string }> = []

    const selectedChatModel = overrideModel ? parseChatModelSelection(overrideModel) : null
    let activatedChatModel = selectedChatModel && overrideModel
      ? await this.getCatalogChatModel(tenantId, overrideModel)
      : null
    if (selectedChatModel && !activatedChatModel) {
      await this.reportEndedLocalRelease(input, tenantId, overrideModel!)
      throw new AIModelRuntimeConfigurationError(
        'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE',
        'The selected chat model is no longer offered in this workspace.',
        selectedChatModel.nativeModel,
        selectedChatModel.provider
      )
    }

    let model = activatedChatModel?.native_model ?? overrideModel
    let providerName = activatedChatModel?.provider ?? (overrideModel ? detectProviderFromModel(overrideModel) : null)
    let source: AIModelRuntimeSource | null = overrideModel ? 'operation_override' : null
    let thinking: ThinkingProfileFields | undefined

    if (!model) {
      const runtimeProfile = await this.runtimeProfiles.resolve({
        tenantId,
        userId: input.userId ?? undefined,
        agentId: input.agentId ?? undefined,
        runtimeKey: input.runtimeKey?.trim() || 'global.default',
      })
      const { thinking_enabled, reasoning_enabled, reasoning_effort, thinking_config } = runtimeProfile.profile
      thinking = { thinking_enabled, reasoning_enabled, reasoning_effort, thinking_config }
      const profileModel = normalizeAIModelCandidate(runtimeProfile.profile.model)
      const selectedProfileModel = profileModel ? parseChatModelSelection(profileModel) : null
      activatedChatModel = selectedProfileModel && profileModel
        ? await this.getCatalogChatModel(tenantId, profileModel)
        : null
      if (selectedProfileModel && !activatedChatModel) {
        await this.reportEndedLocalRelease(input, tenantId, profileModel!)
        throw new AIModelRuntimeConfigurationError(
          'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE',
          'The configured model is no longer present for its workspace credential.',
          selectedProfileModel.nativeModel,
          selectedProfileModel.provider
        )
      }
      model = activatedChatModel?.native_model ?? profileModel
      providerName = activatedChatModel?.provider ?? (
        runtimeProfile.profile.provider?.trim().toLowerCase() ||
        (model ? detectProviderFromModel(model) : null)
      )
      source = 'settings_standard'
    }

    if (!model || !source || !providerName) {
      throw new AIModelRuntimeConfigurationError(
        'AI_RUNTIME_MODEL_NOT_CONFIGURED',
        'No AI model configured. Choose a model in Settings > AI Runtime.',
        null,
        null
      )
    }

    if (providerName === 'typesafe' && (!input.nativeIntentEvaluation || !NATIVE_JUDGMENT_RUNTIME_KEYS.includes(input.runtimeKey ?? ''))) {
      throw new AIModelRuntimeConfigurationError('AI_NATIVE_JUDGMENT_ONLY', 'TypeSafe/Jev is available only for native intent evaluation, not chat prose or tools.', model, providerName)
    }

    const resolvedSource =
      source === 'operation_override' && input.overrideSource ? input.overrideSource : source
    const apiKeyRow = activatedChatModel
      ? await this.readActiveCredential(tenantId, activatedChatModel.credential_id)
      : await this.getApiKeyRowForProvider(tenantId, providerName)

    if (activatedChatModel && apiKeyRow && (
      apiKeyRow.provider_name.trim().toLowerCase() !== activatedChatModel.credential_provider ||
      apiKeyRow.provider_type.trim().toLowerCase() !== activatedChatModel.provider_type ||
      (apiKeyRow.base_url?.replace(/\/+$/, '') ?? null) !== activatedChatModel.provider_base_url
    )) {
      throw new AIModelRuntimeConfigurationError(
        'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE',
        'The selected chat model credential binding changed. Offer the model again in Settings.',
        activatedChatModel.native_model,
        activatedChatModel.provider
      )
    }

    if (!apiKeyRow) {
      await notifyMissingProviderCredential({
        tenantId, actorUserId: input.userId, provider: providerName, model,
        workload: input.runtimeKey?.trim() || 'global.default',
      }).catch(() => {
        console.warn('[provider-key-issue] missing credential notification failed', {
          tenant_id: tenantId, provider: providerName, model,
        })
      })
      throw new AIModelRuntimeConfigurationError(
        'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
        `No active tenant ${providerName} provider credential configured in Settings > Provider credentials for model "${model}".`,
        model,
        providerName
      )
    }

    const approvedEndpointMode = apiKeyRow.auth_mode === 'none' ? 'local' :
      apiKeyRow.provider_type === FOSS_CUSTOM_PROVIDER_TYPE ? 'custom' : null
    if (approvedEndpointMode && (process.env.SARA_DEPLOYMENT_MODE !== 'foss' ||
        !activatedChatModel || activatedChatModel.protocol !== 'openai_chat_completions')) {
      throw new AIModelRuntimeConfigurationError(
        'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
        'This local model requires the approved canonical chat transport.', model, providerName)
    }

    onCredential?.(apiKeyRow, activatedChatModel
      ? { kind: 'catalog', credentialId: activatedChatModel.credential_id }
      : { kind: 'provider', providerName })

    const runtime: ResolvedAIModelRuntime<'metadata'> = {
      source: resolvedSource,
      tenant_id: tenantId,
      user_id: input.userId,
      provider: normalizeProvider(apiKeyRow.provider_type),
      provider_name:
        activatedChatModel?.provider ?? (
          providerName === 'tokenplan' ? 'tokenplan' : (normalizeProviderKey(apiKeyRow.provider_name) ??
          apiKeyRow.provider_name.trim().toLowerCase())
        ),
      model,
      ...(activatedChatModel ? {
        selection_model: activatedChatModel.selection_model,
        catalogPricingKnown: activatedChatModel.catalog_pricing_known === true,
      } : {}),
      credentialId: tenantCredentialAlias(apiKeyRow),
      ...(apiKeyRow.auth_mode === 'none' ? { authMode: 'none' as const } : {}),
      ...(approvedEndpointMode ? { approvedEndpointMode } : {}),
      baseURL: apiKeyRow.base_url || null,
      maxTokens: input.maxTokens ?? null,
      ...(activatedChatModel
        ? { modelMaxOutputTokens: activatedChatModel.max_output_tokens }
        : {}),
      ...(thinking ? { thinking } : {}),
      ignored_models,
    }
    if (input.credentialMode === 'metadata') {
      return runtime
    }
    if (apiKeyRow.auth_mode === 'none') {
      return { ...runtime, apiKey: input.credentialMode === 'transport' ? null : activatedChatModel!.selection_model,
      }
    }
    const { key_encrypted, key_iv, key_salt, key_tag, key_version } = apiKeyRow
    if (!key_encrypted || !key_iv || !key_salt || !key_tag) {
      throw new AIModelRuntimeConfigurationError('AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
        'An encrypted provider key is required.', model, providerName)
    }
    // AIService and SDK callers carry the exact selection instead of a key. Only the protected
    // transport resolves the encrypted key for this server, including on retries and fallbacks.
    if (approvedEndpointMode && input.credentialMode !== 'transport') {
      return { ...runtime, apiKey: activatedChatModel!.selection_model }
    }
    return {
      ...runtime,
      apiKey: await decryptApiKeyAsync(key_encrypted, key_iv, key_salt, key_tag, key_version),
    }
  }

  /** Self-hosted only: a release has an end date, and every work on that model stops with it. */
  private async reportEndedLocalRelease(input: ResolveRuntimeInput<AIModelCredentialMode>, tenantId: string,
    selectionModel: string): Promise<void> {
    if (process.env.SARA_DEPLOYMENT_MODE !== 'foss') return
    await notifyEndedLocalModelRelease({ tenantId, actorUserId: input.userId, selectionModel,
      workload: input.runtimeKey?.trim() || 'global.default' })
      .catch(() => { console.warn('[provider-key-issue] local release notice failed', { tenant_id: tenantId }) })
  }

  private async readActiveCredential(tenantId: string, credentialId: string): Promise<TenantApiKeyRow | undefined> {
    return await this.db.selectFrom('tenant_api_keys').selectAll()
      .where('tenant_id', '=', tenantId).where('id', '=', credentialId)
      .where('is_active', '=', true).executeTakeFirst() as TenantApiKeyRow | undefined
  }

  /** Safe composer choices: models explicitly offered by an admin with the exact active credential. */
  async listAvailableChatModels(
    tenantId: string,
    _userId?: string,
    _agentId?: string
  ): Promise<
    Array<{
      model: string
      native_model: string
      label: string
      provider: string
    }>
  > {
    return (await this.readChatModelOptions(tenantId)).offered
  }

  /** One tenant settings row supplies both lists for the same catalog read. */
  async readChatModelOptions(tenantId: string) {
    const [settings, credentials] = await Promise.all([
      this.tenantSettings.getSetting<Record<string, unknown>>(tenantId, 'ai_runtime'),
      this.db.selectFrom('tenant_api_keys').select(['id', 'provider_name', 'provider_type', 'base_url'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .execute(),
    ])
    const offered = normalizeChatModelActivations(settings?.chat_models)
      .filter((activation) => credentials.some((row) =>
        row.id === activation.credential_id &&
        row.provider_name.trim().toLowerCase() === activation.credential_provider &&
        row.provider_type.trim().toLowerCase() === activation.provider_type &&
        (row.base_url?.replace(/\/+$/, '') ?? null) === activation.provider_base_url
      ))
      .map((activation) => ({
        model: activation.selection_model,
        native_model: activation.native_model,
        label: activation.label,
        provider: activation.provider,
      }))
    return { offered, hidden: normalizeHiddenChatModels(settings?.chat_models_hidden) }
  }

  /**
   * Secret-free, provider-call-free readiness for an effective runtime profile. This follows the
   * same profile and tenant credential lookup used by resolveRuntime, but deliberately does not
   * decrypt the credential or update its last-used timestamp.
   */
  async getReadiness(input: {
    userId: string
    tenantId?: string | null
    runtimeKey?: string | null
  }): Promise<AIModelRuntimeReadiness> {
    const tenantId = await resolveRuntimeTenantId({
      tenantId: input.tenantId,
      userId: input.userId,
      db: this.db,
    })
    const runtimeProfile = await this.runtimeProfiles.resolve({
      tenantId,
      userId: input.userId,
      runtimeKey: input.runtimeKey?.trim() || 'global.default',
    }).catch((error: unknown) => {
      if (error instanceof RuntimeProfileNotConfiguredError) return null
      throw error
    })
    if (!runtimeProfile) return toAIModelRuntimeReadiness({})
    const selectedProfileModel = runtimeProfile.profile.model
    const unavailable_model = isStaleAIModelId(selectedProfileModel)
      ? {
          model: selectedProfileModel?.trim() ?? '',
          reason: 'stale_historical_model_id' as const,
        }
      : undefined
    const model = normalizeAIModelCandidate(selectedProfileModel)
    const provider =
      runtimeProfile.profile.provider?.trim().toLowerCase() ||
      (model ? detectProviderFromModel(model) : null)
    if (!model || !provider) {
      const readiness = toAIModelRuntimeReadiness({ model, provider, credential: null })
      return unavailable_model ? { ...readiness, unavailable_model } : readiness
    }

    if (process.env.SARA_DEPLOYMENT_MODE === 'foss' && parseChatModelSelection(model)) {
      const selected = await this.getCatalogChatModel(tenantId, model)
      const credential = selected && await this.readActiveCredential(tenantId, selected.credential_id)
      if (credential && (credential.auth_mode === 'none' || credential.provider_type === FOSS_CUSTOM_PROVIDER_TYPE))
        return toAIModelRuntimeReadiness({ model, provider, credential })
    }

    const credential = await this.getApiKeyRowForProvider(tenantId, provider)
    return toAIModelRuntimeReadiness({ model, provider, credential })
  }

  /**
   * Canonical, fail-closed workload entry point. The returned `execution` object is
   * internal and secret-bearing; only `metadata` is safe for parity/audit storage.
   */
  async resolveNamedWorkload<
    TKey extends AIWorkloadKey,
    TMode extends AIModelCredentialMode = 'plaintext',
  >(
    input: ResolveNamedWorkloadInput<TMode> & { workload: TKey }
  ): Promise<ResolvedAIWorkloadRuntime<TKey, TMode>> {
    const workload = getAIWorkloadDefinition(input.workload)
    if (input.overrideModel && workload.model_override === 'forbidden') {
      const error = new Error(`Model overrides are forbidden for workload ${workload.key}.`)
      Object.assign(error, { code: 'AI_WORKLOAD_MODEL_OVERRIDE_FORBIDDEN' })
      throw error
    }

    const runtime = await this.resolveRuntime<TMode>({
      ...input,
      runtimeKey: workload.runtime_key,
      maxTokens: input.maxTokens ?? workload.default_max_tokens,
    })

    return {
      execution: runtime,
      metadata: toSafeAIWorkloadResolutionMetadata({
        workload: input.workload,
        runtimeKey: workload.runtime_key,
        runtime,
      }),
    }
  }

  async resolveCredentialForModel<TMode extends 'plaintext' | 'transport' = 'plaintext'>(input: {
    userId: string | null
    tenantId?: string | null
    agentId?: string | null
    model: string
    maxTokens?: number | null
    nativeIntentEvaluation?: boolean
    runtimeKey?: string
    credentialMode?: TMode
  }): Promise<ResolvedAIModelRuntime<TMode>> {
    const resolving = this.resolveRuntime<TMode>({
      userId: input.userId,
      tenantId: input.tenantId,
      agentId: input.agentId,
      overrideModel: input.model,
      overrideSource: 'operation_override',
      nativeIntentEvaluation: input.nativeIntentEvaluation,
      ...(input.nativeIntentEvaluation ? { runtimeKey: input.runtimeKey ?? 'canonical_agent.tool_intent_normalizer' } : {}),
      maxTokens: input.maxTokens,
      ...(input.credentialMode ? { credentialMode: input.credentialMode } : {}),
    })
    // For an explicit tenant both fresh reads are independent. An implicit tenant
    // must still come from the membership check in resolveRuntime.
    if (input.runtimeKey !== 'canonical_agent.chat') return resolving
    const [runtime, settings] = await Promise.all([
      resolving,
      input.tenantId ? this.tenantSettings.getSetting<Record<string, unknown>>(input.tenantId, 'ai_runtime')
        : resolving.then(r => this.tenantSettings.getSetting<Record<string, unknown>>(r.tenant_id, 'ai_runtime')),
    ])
    return { ...runtime, mainModelResponseMaxBytes: mainModelResponseMaxBytes(settings?.main_model_response_max_bytes) }
  }

  private async getApiKeyRowForProvider(
    tenantId: string,
    providerName: string
  ): Promise<TenantApiKeyRow | null> {
    return this.tenantApiKeys.findActiveKeyForProvider(tenantId, providerName)
  }

  private async markApiKeyUsed(tenantId: string, id: string): Promise<void> {
    const now = Date.now()
    let usage = apiKeyUsage.get(this.db)
    if (!usage) apiKeyUsage.set(this.db, usage = new Map())
    for (const [key, entry] of usage) {
      if (!entry.pending && entry.writtenAt !== null && now - entry.writtenAt >= API_KEY_USAGE_INTERVAL_MS) {
        usage.delete(key)
      }
    }
    const key = JSON.stringify([tenantId, id])
    const prior = usage.get(key)
    if (prior?.pending) return prior.pending
    if (prior?.writtenAt !== null && prior?.writtenAt !== undefined &&
        now - prior.writtenAt < API_KEY_USAGE_INTERVAL_MS) return
    const entry: ApiKeyUsage = { writtenAt: null }
    usage.set(key, entry)
    const pending = (async () => {
      await sql`
        UPDATE tenant_api_keys
        SET last_used_at = NOW()
        WHERE tenant_id = ${tenantId}
          AND id = ${id}
      `.execute(this.db)
      entry.writtenAt = Date.now()
    })()
    entry.pending = pending
    try {
      await pending
    } catch (error) {
      if (usage.get(key) === entry) usage.delete(key)
      throw error
    } finally {
      entry.pending = undefined
    }
  }
}

export const aiModelRuntimeResolver = new AIModelRuntimeResolver()
