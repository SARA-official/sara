import { getDatabase, type Database } from '../config/database'
import type { Kysely } from 'kysely'
import { listModelCapabilities, listProviderCapabilities, getModelCatalogSnapshots, recordModelCapabilityObservations, type ModelCapability, type ModelCapabilityObservation,
  type ModelCapabilityProbeApplicability, getModelCatalogSnapshot, recordModelCatalogSnapshot, type ModelCatalogSnapshot } from './ModelCapabilityService'
import {
  buildChatModelSelection,
  getProviderGroup,
  getProviderModelCapability,
  registerCatalogReadInModels,
} from '../ai-runtime/capabilities/modelRegistry'
import { normalizeProviderKey } from '../ai-runtime/capabilities/providerCapabilities'
import type { ObservedModelCapabilities, ProviderKey, ProviderProtocol } from '../ai-runtime/capabilities/types'
import { mapPriceRow } from '../ai-runtime/usage/pricing/AIUsagePricingService'
import { selectEffectivePrice } from '../ai-runtime/usage/pricing/pricing'
import { auditLogService } from './logging/AuditLogService'
import { SYSTEM_ACTOR_ID } from './logging/types'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { listRejectedCredentials } from './TenantApiKeyService'
import { getProviderAdapter } from '../ai-runtime/adapters'
import { typeSafeModelsEndpoint } from '../ai-runtime/adapters/TypeSafeSystemOneAdapter'
import { providerErrorMessage, redactProviderErrorMessage } from '../ai-runtime/usage/providerErrorMessage'
import { getKnowledgeEmbeddingModelCapability } from '../ai-runtime/capabilities/embeddingModelRegistry'
/**
 * API Key Service
 *
 * Manages encrypted storage and retrieval of AI provider API keys.
 * Supports: OpenAI, OpenRouter, Anthropic, Cohere
 */

import { encryptApiKey, decryptApiKey, getKeyLastFour, maskApiKey } from '../lib/encryption'
import { rethrowAIBudgetExceededError } from '../ai-runtime/usage/budget'
import { ProviderEgressError, providerCompletionTimeoutMs, redactProviderUrl } from './providerEgress'
import { createProtectedProviderFetch } from './TenantProviderTransport'
import { FOSS_CUSTOM_MODEL_CATALOG, FOSS_CUSTOM_PROVIDER_TYPE, FOSS_LOCAL_MODEL_CATALOG, resolveFossProviderPolicy, type FossProviderEndpointMode } from './FossLocalProviderPolicy'

export interface ProviderEgressContext {
  tenantId: string
  actorUserId?: string | null
  credentialId?: string | null
  checkAccess?: () => Promise<void>
  /** Resolved from a canonical credential row, never from browser data. */
  approvedEndpoint?: { baseUrl: string; mode: FossProviderEndpointMode }
}

async function providerControlFetch(
  rawUrl: string,
  init: RequestInit,
  provider: string,
  context?: ProviderEgressContext
) {
  await context?.checkAccess?.()
  return createProtectedProviderFetch({
    tenantId: context?.tenantId,
    ...(context?.approvedEndpoint ? { policyResolver: {
      resolveForTenant: (tenantId: string) => resolveFossProviderPolicy(context.approvedEndpoint!.mode, tenantId, context.approvedEndpoint!.baseUrl),
    } } : {}),
    timeoutMs: 30_000,
    accounting: {
      actorUserId: context?.actorUserId,
      servicePrincipal: 'provider-control-plane',
      workload: 'provider.control_plane',
      runtimeKey: 'provider.control_plane',
      lane: 'control-plane',
      provider,
      model: 'provider-control-plane',
      credentialId: context?.credentialId,
      protocol: 'provider_control_plane',
      reservationEstimate: {
        sku: 'request_count',
        unit: 'request',
        quantity: 1n,
        complete: true,
      },
    },
  })(rawUrl, init)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function rethrowBudgetDenial(error: unknown): void {
  rethrowAIBudgetExceededError(error)
}

/**
 * Supported AI providers
 */
export type AIProvider = 'openai' | 'openrouter' | 'anthropic' | 'cohere' | 'typesafe'

const MODEL_CATALOG_PROVIDER_TYPES = [
  'openai',
  'openrouter',
  'anthropic',
  'cohere',
  'typesafe',
  FOSS_CUSTOM_PROVIDER_TYPE,
] as const

/**
 * API Key data from database
 */
export interface ApiKey {
  id: string
  user_id: string
  provider: string // Deprecated, use provider_type
  provider_type: string // 'openai', 'openrouter', 'anthropic', 'cohere'
  provider_name: string // 'zai', 'deepseek', 'openai', 'anthropic', etc.
  key_encrypted: string
  key_iv: string
  key_salt: string
  key_tag: string
  key_version: string | null
  key_last_four: string | null
  is_active: boolean
  last_used_at: string | null
  base_url: string | null
  created_at: string
  updated_at: string
}

/**
 * API Key response (safe for frontend, never includes encrypted data)
 */
export interface ApiKeyResponse {
  id: string
  provider_type: string
  provider_name: string
  key_last_four: string
  is_active: boolean
  last_used_at: string | null
  created_at: string
  masked_key: string
  base_url: string | null
}

/**
 * Provider display names and key prefixes
 */
const PROVIDER_INFO = {
  typesafe: { name: 'TypeSafe / Jev (native judgments)', prefix: '', testUrl: 'https://api.typesafe.ai/v1/models' },
  openai: {
    name: 'OpenAI',
    prefix: 'sk-',
    testUrl: 'https://api.openai.com/v1/models',
  },
  openrouter: {
    name: 'OpenRouter',
    prefix: 'sk-or-',
    testUrl: 'https://openrouter.ai/api/v1/models',
  },
  anthropic: {
    name: 'Anthropic',
    prefix: 'sk-ant-',
    testUrl: 'https://api.anthropic.com/v1/messages',
  },
  cohere: {
    name: 'Cohere',
    prefix: '',
    testUrl: 'https://api.cohere.ai/v1/models',
  },
}

/**
 * Detect provider_type from base URL
 * Returns which SDK/API shape to use (openai, openrouter, anthropic, cohere)
 */
export function detectProviderType(baseUrl: string | undefined | null): AIProvider {
  if (!baseUrl) return 'openai'
  try {
    if (new URL(baseUrl).hostname === 'api.typesafe.ai') return 'typesafe'
  } catch {
    // Non-URL inputs still use the provider name checks below.
  }

  const url = baseUrl.toLowerCase()

  if (url.includes('openrouter.ai')) return 'openrouter'

  // Anthropic
  if (url.includes('anthropic.com')) return 'anthropic'

  // Cohere
  if (url.includes('cohere.ai')) return 'cohere'

  // Default to OpenAI for all OpenAI-compatible APIs
  return 'openai'
}

/**
 * Detect provider_name from base URL
 * Returns the specific provider identity (zhipu, deepseek, openai, etc.)
 */
const KNOWN_PROVIDER_HOSTS: ReadonlyArray<readonly [string, string]> = [
  // 'zai' is the model registry's provider key for these hosts, and a provider
  // key doubles as the credential name. Naming a new key 'zhipu' here would
  // reproduce the mismatch that left GLM profiles unable to find their key.
  ['z.ai', 'zai'],
  ['bigmodel.cn', 'zai'],
  ['deepseek.com', 'deepseek'],
  ['api.typesafe.ai', 'typesafe'],
  ['generativelanguage.googleapis.com', 'google'],
  ['openrouter.ai', 'openrouter'],
  ['groq.com', 'groq'],
  ['jina.ai', 'jina'],
  ['aliyuncs.com', 'qwen'],
  ['moonshot.cn', 'moonshot'],
  ['moonshot.ai', 'moonshot'],
  ['mistral.ai', 'mistral'],
  ['together.xyz', 'together'],
  ['fireworks.ai', 'fireworks'],
  ['perplexity.ai', 'perplexity'],
  ['api.openai.com', 'openai'],
  ['anthropic.com', 'anthropic'],
  ['cohere.ai', 'cohere'],
  ['cohere.com', 'cohere'],
]

const HOST_LABEL_NOISE = new Set([
  'api',
  'www',
  'v1',
  'com',
  'net',
  'org',
  'io',
  'ai',
  'cn',
  'co',
  'dev',
  'app',
  'cloud',
])

/**
 * Last-resort name for an OpenAI-compatible host we do not know: a slug taken
 * from the host itself. Returning the provider *type* here is what let a Qwen
 * key be stored as 'openai' and overwrite the workspace's real OpenAI key, so
 * an unrecognised host must always produce its own distinct identity.
 */
export function deriveProviderNameFromBaseUrl(baseUrl: string): string | null {
  let host: string
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return null
  }

  const labels = host.split('.').filter((label) => label && !HOST_LABEL_NOISE.has(label))
  const candidate = labels[0]
  if (!candidate) return null

  const slug = candidate.replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '')
  return slug.length > 0 ? slug.slice(0, 64) : null
}

/** The one address of the Token Plan; `providerIdentityFromBaseUrl` recognises exactly this one. */
export const TOKEN_PLAN_BASE_URL = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'

/** Provider identity declared by an actual endpoint host, never by URL text or wire protocol. */
export function providerIdentityFromBaseUrl(baseUrl: string): string | null {
  let host: string
  try {
    const url = new URL(baseUrl)
    host = url.hostname.toLowerCase()
    if (host === 'token-plan.ap-southeast-1.maas.aliyuncs.com') {
      return url.protocol === 'https:' && (!url.port || url.port === '443') && !url.username && !url.password &&
        !url.search && !url.hash && url.pathname.replace(/\/+$/, '') === '/compatible-mode/v1' ? 'tokenplan' : null
    }
  } catch {
    return null
  }
  for (const [domain, name] of KNOWN_PROVIDER_HOSTS) {
    if (host === domain || host.endsWith(`.${domain}`)) return name
  }
  return null
}

export function detectProviderName(
  baseUrl: string | undefined | null,
  providerType: AIProvider
): string {
  if (!baseUrl) return providerType // The SDK's existing default endpoint.
  return providerIdentityFromBaseUrl(baseUrl) ?? deriveProviderNameFromBaseUrl(baseUrl) ?? providerType
}

/** Capability facts use the registered provider identity, not a shared transport host. */
export function modelCapabilityProviderForKey(key: {
  provider_name: string; provider_type: string; base_url: string | null; auth_mode?: string
}): string {
  if (key.auth_mode === 'none') return FOSS_LOCAL_MODEL_CATALOG
  if (key.provider_type === FOSS_CUSTOM_PROVIDER_TYPE) return FOSS_CUSTOM_MODEL_CATALOG
  return (key.base_url ? providerIdentityFromBaseUrl(key.base_url) : null)
    ?? normalizeProviderKey(key.provider_name)
    ?? detectProviderName(key.base_url, key.provider_type as AIProvider)
}

/** Only AI credentials can own model-catalog bindings. Search and integration endpoints may
 * contain provider-looking host labels (for example google.serper.dev) but are never model keys. */
export function modelCatalogProviderForKey(key: {
  provider_name: string; provider_type: string; base_url: string | null
}): string | null {
  if (!MODEL_CATALOG_PROVIDER_TYPES.includes(key.provider_type as (typeof MODEL_CATALOG_PROVIDER_TYPES)[number])) return null
  return modelCapabilityProviderForKey(key)
}

/**
 * Detect which provider to use based on model name
 * Returns the provider_name that should handle this model
 */
export function detectProviderFromModel(model: string): string {
  const modelLower = model.toLowerCase()
  if (modelLower.startsWith('jev-')) return 'typesafe'
  if (modelLower.startsWith('tokenplan/')) return 'tokenplan'

  // OpenRouter model slugs
  if (modelLower.startsWith('z-ai/')) return 'openrouter'

  // GLM models. 'zai' is the registry provider key a GLM runtime profile is
  // normalised to, so returning it here makes the override path and the
  // settings-profile path ask for the same credential name instead of two.
  if (modelLower.startsWith('glm-')) return 'zai'

  // DeepSeek models
  if (modelLower.startsWith('deepseek-')) return 'deepseek'

  // Qwen models. Credentials are resolved from the model id alone
  // (AIModelRuntimeResolver.resolveRuntime), so without this branch every Qwen
  // model falls through to the 'openai' default below and resolves the
  // workspace's OpenAI credential — sending a Qwen model to api.openai.com.
  if (modelLower.startsWith('qwen')) return 'qwen'

  // Groq models (usually have groq in name or specific model names)
  if (modelLower.includes('llama') || modelLower.includes('mixtral')) {
    // These could be from multiple providers, but let's default to groq if explicitly specified
    if (modelLower.includes('groq')) return 'groq'
  }

  // OpenAI models
  if (modelLower.startsWith('gpt-')) return 'openai'

  // Anthropic models
  if (modelLower.startsWith('claude-')) return 'anthropic'

  // Cohere models
  if (modelLower.startsWith('command-')) return 'cohere'

  // Default fallback
  return 'openai'
}

/**
 * Get provider display name from provider_name
 */
export function getProviderDisplayName(providerName: string): string {
  const displayNames: Record<string, string> = {
    openai: 'OpenAI',
    typesafe: 'TypeSafe / Jev',
    openrouter: 'OpenRouter',
    anthropic: 'Anthropic',
    cohere: 'Cohere',
    zai: 'z.ai',
    zhipu: 'Zhipu AI',
    deepseek: 'DeepSeek',
    groq: 'Groq',
    jina: 'Jina AI',
  }

  return displayNames[providerName] || providerName.charAt(0).toUpperCase() + providerName.slice(1)
}

/**
 * Create a new API key for a user
 *
 * @param userId - User ID
 * @param providerType - SDK/API provider type (openai, openrouter, anthropic, cohere)
 * @param apiKey - Plain text API key (will be encrypted)
 * @param supabase - Supabase client
 * @param tenantId - Tenant ID (required for database constraint)
 * @param baseUrl - Optional custom base URL for provider
 * @param providerName - Optional provider name (auto-detected from baseUrl if not provided)
 * @returns Created API key response
 */
export async function createApiKey(
  userId: string,
  providerType: AIProvider,
  apiKey: string,
  supabase: any,
  tenantId: string,
  baseUrl?: string,
  providerName?: string
): Promise<ApiKeyResponse> {
  // Validate provider type
  if (!PROVIDER_INFO[providerType]) {
    throw new Error(`Invalid provider type: ${providerType}`)
  }

  // Auto-detect provider_name if not provided
  const finalProviderName = providerName || detectProviderName(baseUrl, providerType)

  // Validate API key format
  if (!apiKey || apiKey.length < 10) {
    throw new Error('Invalid API key format')
  }

  // Encrypt the API key
  const { encrypted, iv, salt, tag, keyVersion } = encryptApiKey(apiKey)
  const lastFour = getKeyLastFour(apiKey)

  // Build insert object - tenant_id is required by database constraint
  const insertData: any = {
    user_id: userId,
    tenant_id: tenantId,
    provider: providerType, // Legacy field for backwards compatibility
    provider_type: providerType,
    provider_name: finalProviderName,
    key_encrypted: encrypted,
    key_iv: iv,
    key_salt: salt,
    key_tag: tag,
    key_version: keyVersion,
    key_last_four: lastFour,
  }

  // Add base_url if provided
  if (baseUrl) {
    insertData.base_url = baseUrl
  }

  // Insert into database
  const { data, error } = await supabase.from('user_api_keys').insert(insertData).select().single()

  if (error) {
    throw new Error(`Failed to create API key: ${error.message}`)
  }

  return formatApiKeyResponse(data, PROVIDER_INFO[providerType].prefix)
}

/**
 * Get all API keys for a user
 *
 * @param userId - User ID
 * @param supabase - Supabase client
 * @returns Array of API key responses
 */
export async function getApiKeys(userId: string, supabase: any): Promise<ApiKeyResponse[]> {
  const { data, error } = await supabase
    .from('user_api_keys')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })

  if (error) {
    throw new Error(`Failed to get API keys: ${error.message}`)
  }

  return (data || []).map((key: ApiKey) => {
    const providerType = (key.provider_type || key.provider) as AIProvider
    return formatApiKeyResponse(key, PROVIDER_INFO[providerType]?.prefix || '')
  })
}

/**
 * Get a single API key by ID (decrypts the key)
 *
 * @param id - API key ID
 * @param userId - User ID (for authorization)
 * @param supabase - Supabase client
 * @returns Object with decrypted key and optional base URL
 */
export async function getApiKey(
  id: string,
  userId: string,
  supabase: any
): Promise<{ apiKey: string; baseUrl?: string }> {
  const { data, error } = await supabase
    .from('user_api_keys')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .single()

  if (error) {
    throw new Error(`Failed to get API key: ${error.message}`)
  }

  if (!data) {
    throw new Error('API key not found')
  }

  // Decrypt the key
  const decryptedKey = decryptApiKey(
    data.key_encrypted,
    data.key_iv,
    data.key_salt,
    data.key_tag,
    data.key_version
  )

  // Return key with optional base URL
  return {
    apiKey: decryptedKey,
    baseUrl: data.base_url || undefined,
  }
}

/**
 * Delete an API key
 *
 * @param id - API key ID
 * @param userId - User ID (for authorization)
 * @param supabase - Supabase client
 */
export async function deleteApiKey(id: string, userId: string, supabase: any): Promise<void> {
  const { error } = await supabase.from('user_api_keys').delete().eq('id', id).eq('user_id', userId)

  if (error) {
    throw new Error(`Failed to delete API key: ${error.message}`)
  }
}

/**
 * Test an API key by making a request to the provider's API
 *
 * @param provider - AI provider
 * @param apiKey - Plain text API key
 * @returns Test result
 */
export interface ApiKeyTestResult {
  /** True only after a successful generation, never after catalog authentication alone. */
  valid: boolean
  key_valid?: boolean
  billing_status?: 'ok' | 'blocked' | 'unverified'
  message?: string
  error?: string
}

export async function testApiKey(
  provider: AIProvider,
  apiKey: string,
  baseUrl?: string,
  context?: ProviderEgressContext
): Promise<ApiKeyTestResult> {
  let authenticated = false
  try {
    const models = await fetchProviderModels(provider, apiKey, baseUrl, context)
    authenticated = true
    if (!context?.tenantId) throw new Error('Mandant für die Abrechnungsprüfung fehlt.')
    const identity = detectProviderName(baseUrl, provider)
    const now = new Date()
    const prices = (await getDatabase().selectFrom('ai_pricing_version').selectAll()
      .where('resolved_provider', '=', identity)
      .where('effective_from', '<=', now).where('effective_until', '>', now)
      .where(eb => eb.or([eb('scope', '=', 'platform'),
        eb.and([eb('scope', '=', 'tenant'), eb('tenant_id', '=', context.tenantId)])]))
      .execute()).map(mapPriceRow)
    const candidates = models.flatMap(model => {
      // The reviewed pricing record's text-generation protocol is also evidence for models
      // whose /models entry omits modality (Google returns just id/name).
      const providerKey = normalizeProviderKey(identity)
      const pricedProtocol = prices.find(price => price.exactModel === model.id &&
        ['openai_chat_completions', 'openai_responses', 'anthropic_messages',
          'cohere_chat', 'deepseek_chat_completions', 'zai_chat_completions',
          'openrouter_chat_completions'].includes(price.protocol))?.protocol as ProviderProtocol | undefined
      const binding = resolveDiscoveredChatBinding({ key: { provider_name: identity,
        provider_type: provider, base_url: baseUrl ?? null }, model: model.id, modality: model.modality })
        ?? (providerKey && pricedProtocol ? { provider: providerKey, protocol: pricedProtocol } : null)
      if (!binding) return []
      const rates = ['input_tokens', 'output_tokens'].map(sku => selectEffectivePrice(prices, {
        tenantId: context.tenantId, resolvedProvider: binding.provider,
        credentialAlias: context.credentialId ?? null, exactModel: model.id,
        protocol: binding.protocol, sku, unit: 'token', currency: 'USD', occurredAt: now,
        promptTokens: { mode: 'conservative', upperBound: 32n },
      }))
      if (rates.some(rate => !rate)) return []
      const cost = Number(rates[0]!.rateMicros) / Number(rates[0]!.unitQuantity) * 32
        + Number(rates[1]!.rateMicros) / Number(rates[1]!.unitQuantity) * 5
      return [{ model: model.id, ...binding, cost }]
    }).sort((a, b) => a.cost - b.cost || a.model.localeCompare(b.model))
    const selected = candidates[0]
    if (!selected) throw new Error('Kein bepreistes Generierungsmodell für die Abrechnungsprüfung verfügbar.')
    const anthropic = provider === 'anthropic'
    const cohere = provider === 'cohere'
    const responses = selected.protocol === 'openai_responses'
    const base = (baseUrl || (anthropic ? 'https://api.anthropic.com/v1' : cohere
      ? 'https://api.cohere.ai/v2' : provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '')
    const generationBase = cohere ? base.replace(/\/v1$/, '/v2') : base
    const endpoint = `${providerApiBase(generationBase)}/${anthropic ? 'messages' : responses ? 'responses' : cohere ? 'chat' : 'chat/completions'}`
    const capability = getProviderModelCapability({ provider: selected.provider, model: selected.model })
    const thinkingOff = capability?.thinkingParamLocation === 'enable_thinking'
      ? { enable_thinking: false }
      : capability?.thinkingParamLocation === 'thinking' || selected.protocol === 'deepseek_chat_completions'
        ? { thinking: { type: 'disabled' } } : {}
    const body = responses
      ? { model: selected.model, input: 'Say OK.', max_output_tokens: 5, store: false }
      : { model: selected.model, messages: [{ role: 'user', content: 'Say OK.' }],
          ...(selected.provider === 'openai' ? { max_completion_tokens: 5 } : { max_tokens: 5 }), ...thinkingOff }
    await context.checkAccess?.()
    const response = await createProtectedProviderFetch({ tenantId: context.tenantId,
      timeoutMs: 30_000, accounting: { actorUserId: context.actorUserId,
        credentialId: context.credentialId, servicePrincipal: 'provider-key-test',
        workload: 'provider.key_test', runtimeKey: 'provider.key_test', lane: 'control-plane',
        provider: selected.provider, model: selected.model, protocol: selected.protocol } })(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(anthropic
        ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
        : { Authorization: `Bearer ${apiKey}` }) }, body: JSON.stringify(body),
    })
    const raw = await response.text().catch(() => '')
    let payload: unknown = raw
    try { payload = JSON.parse(raw) } catch { /* Plain-text provider errors stay readable. */ }
    const detail = redactProviderErrorMessage(providerErrorMessage(payload), [apiKey])
    if (response.status === 402) return { valid: false, key_valid: true, billing_status: 'blocked',
      error: `Schlüssel gültig, aber Guthaben leer / Abrechnung blockiert (402)${detail ? `. ${detail}` : ''}` }
    if (!response.ok) throw new Error(`Generierungsprüfung fehlgeschlagen (HTTP ${response.status})${detail ? `: ${detail}` : ''}`)
    const result = asRecord(payload) as Record<string, any>
    const generated = anthropic ? result.content?.some((part: any) => part.type === 'text' && part.text?.trim())
      : responses ? result.output?.some((item: any) => item.content?.some((part: any) => part.text?.trim()))
        : cohere ? result.message?.content?.some((part: any) => part.text?.trim())
          : result.choices?.some((choice: any) => choice.message?.content?.trim())
    const outputTokens = result.usage?.completion_tokens ?? result.usage?.output_tokens
    const generatedTokens = typeof outputTokens === 'number' && outputTokens > 0
    if ((!generated && !generatedTokens) || result.error) throw new Error('Der Anbieter hat keine erfolgreiche Generierung bestätigt.')
    return { valid: true, key_valid: true, billing_status: 'ok', message: 'Schlüssel gültig, Guthaben/Abrechnung ok' }
  } catch (error) {
    rethrowBudgetDenial(error)
    const detail = redactProviderErrorMessage(error instanceof Error ? error.message : 'Prüfung fehlgeschlagen', [apiKey])
    return { valid: false, key_valid: authenticated, billing_status: 'unverified',
      error: `${authenticated ? 'Schlüssel gültig, Guthaben/Abrechnung nicht bestätigt. ' : ''}${detail}` }
  }
}

/** A supplied versioned compatibility endpoint (including Google's) is already the API root. */
function providerApiBase(base: string): string {
  return /\/v\d+(?:beta\d*)?(?:\/openai)?$|\/api\//.test(base) ? base : `${base}/v1`
}

/**
 * Update last used timestamp for an API key
 *
 * @param id - API key ID
 * @param userId - User ID (for authorization)
 * @param supabase - Supabase client
 */
export async function updateLastUsed(id: string, userId: string, supabase: any): Promise<void> {
  const { error } = await supabase
    .from('user_api_keys')
    .update({ last_used_at: new Date().toISOString() })
    .eq('id', id)
    .eq('user_id', userId)

  if (error) {
    console.error(`Failed to update last used timestamp: ${error.message}`)
  }
}

/**
 * Format API key for safe response to frontend
 */
function formatApiKeyResponse(key: ApiKey, prefix: string): ApiKeyResponse {
  return {
    id: key.id,
    provider_type: key.provider_type || key.provider, // Use new field, fall back to old
    provider_name: key.provider_name || key.provider, // Use new field, fall back to old
    key_last_four: key.key_last_four || '****',
    is_active: key.is_active,
    last_used_at: key.last_used_at,
    created_at: key.created_at,
    masked_key: maskApiKey(key.key_last_four || '****', prefix),
    base_url: key.base_url,
  }
}

/**
 * Get provider info
 */
export function getProviderInfo(provider: AIProvider) {
  return PROVIDER_INFO[provider]
}

/**
 * Get all supported providers
 */
export function getSupportedProviders(): Array<{
  value: AIProvider
  label: string
  prefix: string
}> {
  return Object.entries(PROVIDER_INFO).map(([value, info]) => ({
    value: value as AIProvider,
    label: info.name,
    prefix: info.prefix,
  }))
}

// ============================================================================
// Model Fetching
// ============================================================================

/**
 * Fetch available models from a provider
 *
 * @param provider - AI provider
 * @param apiKey - API key for the provider
 * @param baseUrl - Optional custom base URL
 * @returns Array of available models
 */
export interface ProviderDiscoveredModel {
  id: string
  name: string
  description?: string
  observed_capabilities: ObservedModelCapabilities
  catalog_source: string
  checked_at: string
  max_output_tokens: number | null
  modality: 'text' | 'image' | 'audio' | 'video' | 'embedding' | 'unknown'
  effort_levels?: string[] | null
  effort_default?: string | null
}

function unknownCapabilities(): ObservedModelCapabilities {
  return { sees_images: null, tools: null, context_window: null, thinking: null,
    provenance: { sees_images: null, tools: null, context_window: null, thinking: null } }
}

function discoveredModelModality(
  raw: Record<string, any>,
  model: string
): ProviderDiscoveredModel['modality'] {
  if (getKnowledgeEmbeddingModelCapability(model)) return 'embedding'
  const declared = raw.architecture?.output_modalities ?? raw.output_modalities
  if (!Array.isArray(declared) || !declared.every((value) => typeof value === 'string')) {
    return 'unknown'
  }
  const values = declared.map((value) => value.trim().toLowerCase())
  if (values.includes('text')) return 'text'
  for (const modality of ['image', 'audio', 'video'] as const) {
    if (values.includes(modality)) return modality
  }
  return 'unknown'
}

function catalogEvidenceRef(
  evidenceRef: string,
  model: Pick<ProviderDiscoveredModel, 'modality' | 'max_output_tokens'>
): string {
  const facts = [
    ...(model.modality === 'unknown' ? [] : [`catalog-modality=${model.modality}`]),
    ...(model.max_output_tokens === null ? [] : [`catalog-max-output-tokens=${model.max_output_tokens}`]),
  ]
  return facts.length ? `${evidenceRef}${evidenceRef.includes('#') ? '&' : '#'}${facts.join('&')}` : evidenceRef
}

/** API facts win; the existing reviewed registry fills only facts the API does not state. */
function observedCapabilities(raw: Record<string, any>, provider: AIProvider, providerIdentity: string,
  model: string, source: string, checkedAt: string): ObservedModelCapabilities {
  const facts = unknownCapabilities()
  const set = (field: keyof ObservedModelCapabilities['provenance'], value: unknown,
    kind: 'api' | 'docs' | 'probe' = 'api', origin = source) => {
    if (field === 'context_window' ? Number.isSafeInteger(value) && Number(value) > 0 : typeof value === 'boolean') {
      Object.assign(facts, { [field]: value })
      facts.provenance[field] = { kind, source: origin, checked_at: checkedAt }
    }
  }
  // Official OpenRouter model API: architecture.input_modalities, supported_parameters,
  // context_length. Omitting filters and pagination requests the complete catalog.
  // https://openrouter.ai/docs/api/api-reference/models/get-models (read 2026-10-20).
  if (provider === 'openrouter' || providerIdentity === 'openrouter') {
    const modalities = raw.architecture?.input_modalities
    if (Array.isArray(modalities) && modalities.every(v => typeof v === 'string')) set('sees_images', modalities.includes('image'))
    const params = raw.supported_parameters
    if (Array.isArray(params) && params.every(v => typeof v === 'string')) {
      set('tools', params.includes('tools'))
      // Lack of a thinking control is not proof that a model cannot think.
      if (params.includes('reasoning') || params.includes('include_reasoning')) set('thinking', true)
    }
    set('context_window', raw.context_length)
  }
  // https://platform.claude.com/docs/en/api/http/models/list (read 2026-10-20).
  if (provider === 'anthropic') {
    set('sees_images', raw.capabilities?.image_input?.supported)
    set('thinking', raw.capabilities?.thinking?.supported)
    set('context_window', raw.max_input_tokens)
    // server_tools is NOT evidence for arbitrary client tools.
  }
  // DeepSeek /models declares native effort/capabilities; API facts precede registry defaults.
  // https://api-docs.deepseek.com/api/list-models/ (read 2026-10-26).
  if (providerIdentity === 'deepseek' || providerIdentity === FOSS_LOCAL_MODEL_CATALOG ||
      providerIdentity === FOSS_CUSTOM_MODEL_CATALOG) {
    if (Array.isArray(raw.input_modalities)) set('sees_images', raw.input_modalities.includes('image'))
    set('context_window', raw.context_length)
    set('thinking', raw.thinking?.supported)
    set('tools', raw.api_capabilities?.chat_completions?.tool_calls?.supported)
  }
  // https://docs.cohere.com/reference/list-models (read 2026-10-20).
  if (provider === 'cohere') set('context_window', raw.context_length)
  const key = normalizeProviderKey(providerIdentity)
  const curated = key ? getProviderModelCapability({ provider: key, model }) : null
  if (curated) {
    const correction = 'repo:apps/core/src/ai-runtime/capabilities/providerCapabilities.ts'
    if (facts.sees_images === null) set('sees_images', curated.seesImages, 'docs', correction)
    if (facts.tools === null) set('tools', curated.supportsTools, 'docs', correction)
    if (facts.context_window === null) set('context_window', curated.contextWindow, 'docs', correction)
    if (facts.thinking === null) set('thinking', curated.supportsThinking || curated.supportsReasoning, 'docs', correction)
  }
  return facts
}

/** One canonical catalog reader. Every advertised continuation is followed or fails visibly. */
export async function fetchProviderModels(provider: AIProvider, apiKey: string | null, baseUrl?: string,
  context?: ProviderEgressContext): Promise<ProviderDiscoveredModel[]> {
  const keyless = apiKey === null
  const approved = context?.approvedEndpoint
  if ((keyless || approved) && (provider !== 'openai' || !baseUrl || !approved || approved.baseUrl !== baseUrl ||
      keyless !== (approved.mode === 'local'))) throw new Error('Missing approved model transport boundary')
  const identity = approved ? approved.mode === 'local' ? FOSS_LOCAL_MODEL_CATALOG : FOSS_CUSTOM_MODEL_CATALOG :
    detectProviderName(baseUrl, provider)
  let endpoint: string
  if (provider === 'typesafe') endpoint = typeSafeModelsEndpoint(baseUrl)
  else if (provider === 'anthropic') endpoint = 'https://api.anthropic.com/v1/models'
  else if (provider === 'cohere') endpoint = 'https://api.cohere.ai/v1/models'
  else {
    const base = (baseUrl || (provider === 'openrouter' ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '')
    endpoint = `${approved ? base : providerApiBase(base)}/models`
  }
  const url = new URL(endpoint)
  if (provider === 'openrouter' || identity === 'openrouter') url.searchParams.set('output_modalities', 'all')
  const source = `${url.origin}${url.pathname}`
  const checkedAt = new Date().toISOString()
  const models = new Map<string, ProviderDiscoveredModel>()
  const visited = new Set<string>()
  let failure: ModelDiscoveryFailure | undefined
  try {
    while (true) {
      if (visited.has(url.toString())) throw new Error('Repeated model catalog continuation')
      visited.add(url.toString())
      failure = 'unreachable'
      const response = await providerControlFetch(url.toString(), { method: 'GET', headers: apiKey === null ? {} : provider === 'anthropic'
        ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : { Authorization: `Bearer ${apiKey}` } }, approved?.mode === 'local' ? 'openai' : identity, context)
      if (response.status === 401 || response.status === 403) failure = 'key_rejected'
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      // From here on the provider did answer; a broken list is neither a bad key nor a lost connection.
      failure = undefined
      const body = asRecord(await response.json())
      const rows = provider === 'cohere' || provider === 'typesafe' ? body.models : body.data
      if (!Array.isArray(rows)) throw new Error('Invalid model catalog')
      for (const value of rows) {
        const row = asRecord(value)
        const id = provider === 'cohere' || provider === 'typesafe' ? row.name : row.id
        if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid model identifier')
        if (models.has(id)) throw new Error('Repeated model identifier in catalog')
        const curated = normalizeProviderKey(identity)
          ? getProviderModelCapability({ provider: identity, model: id })
          : null
        const apiMaxOutput = provider === 'anthropic' && Number.isSafeInteger(row.max_tokens) && row.max_tokens > 0
          ? Number(row.max_tokens)
          : null
        models.set(id, { id, name: typeof row.display_name === 'string' ? row.display_name : typeof row.name === 'string' ? row.name : id,
          ...(typeof row.description === 'string' ? { description: row.description } : {}),
          observed_capabilities: observedCapabilities(row, provider, identity, id, source, checkedAt),
          catalog_source: source, checked_at: checkedAt,
          max_output_tokens: apiMaxOutput ?? (Number.isSafeInteger(row.max_output_tokens) && row.max_output_tokens > 0 ? Number(row.max_output_tokens) : null) ?? curated?.maxOutputTokens ?? null,
          effort_levels: Array.isArray(row.effort?.supported_levels) && row.effort.supported_levels.every((level: unknown) => typeof level === 'string' && level.length > 0) ? row.effort.supported_levels : null,
          effort_default: typeof row.effort?.default_level === 'string' ? row.effort.default_level : null,
          modality: approved && row.api_capabilities?.chat_completions?.supported === true &&
            discoveredModelModality(row, id) === 'unknown' ? 'text' : discoveredModelModality(row, id) })
      }
      // Cursor values are used only on the original endpoint; provider-supplied URLs never
      // receive the credential. No page-count ceiling and no silently ignored continuation.
      if (provider === 'cohere' && typeof body.next_page_token === 'string' && body.next_page_token) {
        url.searchParams.set('page_token', body.next_page_token); continue
      }
      if (body.has_more !== undefined && typeof body.has_more !== 'boolean') throw new Error('Invalid model continuation flag')
      if (body.has_more === true) {
        const last = typeof body.last_id === 'string' && body.last_id ? body.last_id : asRecord(rows.at(-1)).id
        if (typeof last !== 'string' || !last) throw new Error('Missing model catalog continuation')
        url.searchParams.set(provider === 'anthropic' ? 'after_id' : 'after', last); continue
      }
      if (body.next || body.next_page || body.next_page_token || body.nextPageToken || body.next_cursor || asRecord(body.links).next) {
        throw new Error('Unsupported model catalog continuation')
      }
      return [...models.values()].sort((a, b) => a.id.localeCompare(b.id))
    }
  } catch (error) {
    rethrowBudgetDenial(error)
    const native = provider === 'typesafe'
    throw Object.assign(new Error(native ? 'TypeSafe model catalog unavailable; this is not an empty model list.'
      : 'Provider model catalog unavailable; previous model facts were not replaced.'), {
      code: native ? 'TYPESAFE_CATALOG_UNAVAILABLE' : 'MODEL_CATALOG_UNAVAILABLE',
      reason: failure,
    })
  }
}

export type ModelDiscoveryFailure = 'key_rejected' | 'unreachable'

/** Tells a refused key from a provider that did not answer. Other failures have no safe explanation. */
export function modelDiscoveryFailure(error: unknown): ModelDiscoveryFailure | undefined {
  const reason = (error as { reason?: unknown } | null)?.reason
  return reason === 'key_rejected' || reason === 'unreachable' ? reason : undefined
}

const MODEL_PROBE_IMAGE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAE9ElEQVR4nO2czS8rXxjHT1+8BCGIEExMB0EEIYiExIJ42WDVhZWExEJIQ/0VSFl5WXtb2lQ0NhYSCynCgkVTNa2wQ7FgaH+L313dm3udU47nnPF81s9knn4/81UzWpZ4PE4QOKzQC/x0UAAwKAAYFAAMCgAGBQCDAoBBAcCgAGBQADAoABgUAAwKAAYFAIMCgEEBwKAAYFAAMCgAGBQADAoABgUAgwKAQQHAoABgwAREIhGLYOzv739/DtgAYFAAMCgAGBQADAoABgUAgwKAQQHAoIBfWK3WoqIigPN+/ynFpL+/3+FwfP95UcAv3G43zInjZmR2dpYphNbWVqhVTSjAMAxFUZgEbG1tQW1rwh9Bm5ub4XCYfr6ioqKvr4/fPv/GhALm5uaY5qempiwWC6dlPsQSN9c35Xd3d7u6uujn8/Pzr66uUlJS+K30b8zWANa33/HxccD0ickacHp6WldXRz+fnp6u63pOTg6/lT7EVA1gvfyHh4dh0ydmakAkEtE0zTAMynmbzRYIBFRV5bnUx5inAQsLC/TpE0KcTid4+sQ0DYhGo4qiRKNR+kP8fn9DQwO/lSgxSQNWVlaY0u/o6BAhfWKOBhiGoWlaJBKhP2RnZ6e7u5vfSvSYoQEbGxtM6dfU1AiSPjGHANZnD9PT05w2SQDpfwT5fL6enh76+eLi4mAwmJSUxG8lJqRvAOvNl8vlEid9InsDTk5O6uvr6eezsrJ0Xc/MzOS3EityN4D18h8dHRUqfSJ1A8LhsKZpb29vlPPJycmXl5eFhYVct2JF4gbMz8/Tp08IGRwcFC19Im8DHh4eFEV5fHyknLdYLGdnZ9XV1Vy3SgBZG7C8vEyfPiGkt7dXwPSJpA0wDMPhcFxfX9Mfsre3197ezm+lhJGyAevr60zpNzU1iZk+kVSA1M8efgfqA0kJs729zfQC//9VFXrrvyJfA1hvviYnJ202G6dlPo9kb8LHx8dMf0jJzc3VdT0tLY3fSp9EsgbMzMwwzY+NjYmcPpGrAbqul5aW0t/9pqam6rqel5fHdatPIlMDPB4P07OHoaEhwdMnEjXg/v5eUZSnpyfKeavVenFxUV5eznWrzyNNA5aWlujTJ4QMDAyInz6RpQGvr6+qqt7c3NAfcnBw0NLSwm+lr0KOBqytrTGl39bWJkX6RAoB8XjcVM8efgP0PpwKr9fL9IoqKytjsRj01rRI0ADWmy+32w34lSNWRH8T9vv9jY2N9PMFBQWhUAj2Sy9MiN4A1st/YmJCovSJ4A0IhUJlZWXv7++U8xkZGbquZ2dnc93qaxG6AR6Phz59QsjIyIhc6RORG3B3d6coyvPzM+W83W4PBAIlJSVct/pyxG3A4uIiffqEEKfTKV36RNgGvLy8qKp6e3tLf8jR0RHT50QFQdAGrK6uMqXf2dkpY/qECHknHIvFqqqqmF6Fz+eD3jpBRGyA1+s9Pz+nn6+trWX6/xBCIaIA1psvmR69/YFwb8KHh4fNzc3084qiBINBu93ObyWuCNcA1svf5XLJmz4RsAE/DeEa8NNAAcCgAGBQADAoABgUAAwKAAYFAIMCgEEBwKAAYFAAMCgAGBQADAoABgUAgwKAQQHAoABgUAAwKAAYFAAMCgAGBQCDAoBBAcCgAGBQADAoABgUAAwKAAYFAIMCgEEBwKAAYFAAMCgAmP8ArJDmpuF/hCkAAAAASUVORK5CYII='

/** Dedicated probes use the same protected transport, actual token accounting and tenant budget.
 * No real tool executes and no provider/model/key fallback is attempted. */
async function probeModelCapability(input: {
  providerType: AIProvider; provider: string; model: string; apiKey: string | null; baseUrl?: string;
  capability: 'sees_images' | 'tools'; context: ProviderEgressContext
}): Promise<{ fact: ModelCapabilityObservation; thinking: boolean; evidenceRef: string; error?: string }> {
  const observedAt = new Date().toISOString()
  const unknown = (code: string) => ({ fact: { value: 'unknown' as const, source: 'probe' as const, observedAt },
    thinking: false, evidenceRef: `probe:${input.capability}:v1:${code}`, error: code })
  await input.context.checkAccess?.()
  if (input.providerType === 'typesafe') return unknown('NATIVE_JUDGMENT_PROTOCOL_HAS_NO_IMAGE_OR_TOOL_REQUEST')
  const curated = getProviderModelCapability({ provider: input.provider, model: input.model })
  const anthropic = input.providerType === 'anthropic'
  const cohere = input.providerType === 'cohere'
  const approved = input.context.approvedEndpoint
  const responses = !approved && !anthropic && !cohere && curated?.protocol === 'openai_responses'
  const base = (input.baseUrl || (anthropic ? 'https://api.anthropic.com/v1' : cohere
    ? 'https://api.cohere.ai/v2' : input.providerType === 'openrouter' ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '')
  const probeBase = cohere ? base.replace(/\/v1$/, '/v2') : base
  const endpoint = approved ? `${approved.baseUrl.replace(/\/+$/, '')}/chat/completions`
    : `${probeBase.match(/\/v\d+$|\/api\//) ? probeBase : `${probeBase}/v1`}/${anthropic ? 'messages' : cohere ? 'chat' : responses ? 'responses' : 'chat/completions'}`
  const image = input.capability === 'sees_images'
  const prompt = image ? 'Return only the single digit printed in the image. No explanation.' : 'Call report_digit with digit 7. Do not answer with text.'
  const parameters = { type: 'object', properties: { digit: { type: 'integer', enum: [7] } }, required: ['digit'], additionalProperties: false }
  const dataUrl = `data:image/png;base64,${MODEL_PROBE_IMAGE_PNG}`
  let body: Record<string, unknown>
  if (anthropic) body = { model: input.model, max_tokens: 128, messages: [{ role: 'user', content: image
    ? [{ type: 'text', text: prompt }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: MODEL_PROBE_IMAGE_PNG } }]
    : prompt }], ...(!image ? { tools: [{ name: 'report_digit', description: 'Return the fictional test digit.', input_schema: parameters }], tool_choice: { type: 'tool', name: 'report_digit' } } : {}) }
  else if (responses) body = { model: input.model, store: false, max_output_tokens: 128,
    input: [{ role: 'user', content: image ? [{ type: 'input_text', text: prompt }, { type: 'input_image', image_url: dataUrl }]
      : [{ type: 'input_text', text: prompt }] }], ...(!image ? { tools: [{ type: 'function', name: 'report_digit', parameters, strict: true }], tool_choice: { type: 'function', name: 'report_digit' } } : {}) }
  else body = { model: input.model, ...(!approved && normalizeProviderKey(input.provider) === 'openai'
    ? { max_completion_tokens: 128 } : { max_tokens: 128 }), messages: [{ role: 'user', content: image
    ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl } }] : prompt }],
    ...(!image ? { tools: [{ type: 'function', function: { name: 'report_digit', description: 'Return the fictional test digit.', parameters } }],
      tool_choice: cohere ? 'REQUIRED' : { type: 'function', function: { name: 'report_digit' } } } : {}) }
  try {
    const protectedFetch = createProtectedProviderFetch({ tenantId: input.context.tenantId,
      timeoutMs: approved ? providerCompletionTimeoutMs() : 30_000,
      ...(approved ? { policyResolver: {
        resolveForTenant: (tenantId: string) => resolveFossProviderPolicy(approved.mode, tenantId, approved.baseUrl),
      } } : {}),
      accounting: { actorUserId: input.context.actorUserId, servicePrincipal: 'provider-model-discovery',
        workload: 'provider.model_probe', runtimeKey: 'provider.model_probe', lane: 'control-plane',
        provider: input.provider, model: input.model, credentialId: input.context.credentialId,
        protocol: anthropic ? 'anthropic_messages' : cohere ? 'cohere_chat' : responses ? 'openai_responses' : `${input.provider}_chat_completions` },
    })
    const dispatch = async () => {
      await input.context.checkAccess?.()
      return protectedFetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...(input.apiKey === null ? {} : anthropic
        ? { 'x-api-key': input.apiKey, 'anthropic-version': '2023-06-01' } : { Authorization: `Bearer ${input.apiKey}` }) }, body: JSON.stringify(body) })
    }
    let response = await dispatch()
    // Model discovery is best-effort, but each retry is a distinct protected, budgeted attempt.
    // Retry only one provider 5xx; final failures remain unknown evidence below.
    if (!approved && response.status >= 500 && response.status < 600) response = await dispatch()
    if (!response.ok) return unknown(`HTTP_${response.status}`)
    const result = asRecord(await response.json()) as Record<string, any>
    if ((result.status && result.status !== 'completed') || result.stop_reason === 'max_tokens' ||
      result.finish_reason === 'MAX_TOKENS' || result.choices?.[0]?.finish_reason === 'length') return unknown('TRUNCATED_PROBE_OUTPUT')
    const content = anthropic ? result.content : responses ? result.output : cohere ? result.message?.content : result.choices?.[0]?.message?.content
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(block => typeof block.text === 'string' ? block.text
      : Array.isArray(block.content) ? block.content.map((part: any) => typeof part.text === 'string' ? part.text : '').join('') : '').join('') : ''
    const calls = anthropic ? (Array.isArray(content) ? content.filter(block => block.type === 'tool_use') : [])
      : responses ? (Array.isArray(content) ? content.filter(block => block.type === 'function_call') : [])
      : cohere ? result.message?.tool_calls : result.choices?.[0]?.message?.tool_calls
    const success = image ? text.trim() === '7' : Array.isArray(calls) && calls.some(call => {
      const tool = call.function ?? call
      if (tool.name !== 'report_digit') return false
      try { const args = anthropic ? tool.input : typeof tool.arguments === 'string' ? JSON.parse(tool.arguments) : tool.arguments
        return args?.digit === 7 } catch { return false }
    })
    if (!success) return unknown('PROBE_DID_NOT_ESTABLISH_CAPABILITY')
    const reasoning = result.usage?.completion_tokens_details?.reasoning_tokens ?? result.usage?.output_tokens_details?.reasoning_tokens
    return { fact: { value: true, source: 'probe', observedAt }, thinking: typeof reasoning === 'number' && reasoning > 0,
      evidenceRef: `probe:${input.capability}:v1:success:reported_model=${encodeURIComponent(typeof result.model === 'string' ? result.model : input.model)}` }
  } catch (error) {
    // Admission/transport failures are unknown, never evidence that images/tools are unsupported.
    return unknown(error && typeof error === 'object' && 'code' in error && /BUDGET/.test(String(error.code)) ? 'PROBE_BUDGET_DENIED' : 'PROBE_UNAVAILABLE')
  }
}

export interface DiscoveredTenantModel {
  id: string; name: string; description?: string
  credential_id: string
  catalog_source: string
  checked_at: string
  probe_applicability: ModelCapabilityProbeApplicability & { source: string; observedAt: string }
  model_capabilities: Record<ModelCapability, ModelCapabilityObservation>
  discovery_errors: Array<{ capability: ModelCapability; code: string }>
  provider: string
  provider_type: AIProvider
  provider_base_url: string | null
  selection_model: string | null
  chat_provider: ProviderKey | null
  chat_protocol: ProviderProtocol | null
  chat_unavailable_reason: string | null
  max_output_tokens: number | null
  modality: ProviderDiscoveredModel['modality']
}

/** A provider adapter proves transport, not that an unknown model is a chat model. */
function catalogModelModality(
  provider: string,
  model: string,
  observed: ProviderDiscoveredModel['modality'] = 'unknown'
): ProviderDiscoveredModel['modality'] {
  const providerKey = normalizeProviderKey(provider)
  if (!providerKey) return observed
  const hint = getProviderGroup(providerKey)?.catalog_models?.find((entry) => entry.id === model)
  // Speech recognition can output text too; an exact media entry remains a media model.
  if (hint && hint.modality !== 'text' && hint.modality !== 'unknown') return hint.modality
  if (observed !== 'unknown') return observed
  // The Anthropic Models API lists Claude models only, and the models overview
  // (https://platform.claude.com/docs/en/about-claude/models/overview, read 2026-12-08) states
  // "All current models support ... text output". Their rows are text models.
  if (providerKey === 'anthropic') return 'text'
  return hint?.modality === 'text' || getProviderModelCapability({ provider: providerKey, model })
    ? 'text' : 'unknown'
}

function chatUnavailableReason(modality: ProviderDiscoveredModel['modality']): string {
  if (modality === 'unknown') {
    return 'Die Modellart ist noch unbekannt. Ohne bestätigte Chat-Eignung ist dieses Modell nicht im Chat verfügbar.'
  }
  return modality === 'text'
    ? 'Für dieses Modell ist kein Chat-Zugang verfügbar.'
    : 'Medienmodell: In SARA nicht für den Chat verfügbar.'
}

export function resolveDiscoveredChatBinding(input: {
  key: Pick<ApiKey, 'provider_name' | 'provider_type' | 'base_url'> & { auth_mode?: string }
  model: string
  modality?: ProviderDiscoveredModel['modality']
}): { provider: ProviderKey; protocol: ProviderProtocol } | null {
  if (input.key.auth_mode === 'none' || input.key.provider_type === FOSS_CUSTOM_PROVIDER_TYPE) {
    return input.modality === 'text'
      ? { provider: 'openai', protocol: 'openai_chat_completions' } : null
  }
  // The endpoint/provider type is authority for the adapter identity. A key's display name can be
  // changed freely and must not make an otherwise supported endpoint disappear from Chat.
  const provider = normalizeProviderKey(detectProviderName(
    input.key.base_url,
    input.key.provider_type as AIProvider
  )) ?? (
    input.key.provider_type === 'openai' ? null : normalizeProviderKey(input.key.provider_type)
  )
  const group = provider ? getProviderGroup(provider) : null
  if (!provider || !group) return null
  if (catalogModelModality(provider, input.model, input.modality) !== 'text') return null
  const curated = getProviderModelCapability({ provider, model: input.model })
  const protocols = curated
    ? [curated.protocol, ...group.protocols.filter((protocol) => protocol !== curated.protocol)]
    : group.protocols
  for (const protocol of protocols) {
    try {
      getProviderAdapter({ provider, protocol })
      return { provider, protocol }
    } catch {
      // A catalog can exist without a chat adapter (for example a native judgment provider).
    }
  }
  return null
}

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

export interface TenantCatalogModel {
  id: string
  label: string
  credential_id: string
  credential_provider: string
  provider_label: string
  auth_mode?: 'none'
  approved_endpoint_mode?: FossProviderEndpointMode
  provider_type: string
  provider_base_url: string | null
  catalog_provider: string
  chat_provider: ProviderKey | null
  chat_protocol: ProviderProtocol | null
  selection_model: string | null
  chat_available: boolean
  chat_unavailable_reason: string | null
  modality: ProviderDiscoveredModel['modality']
  includedInTokenPlan: boolean
  catalog_verified: boolean
  /** False while the model runs on provider-listed facts only (read-in, not reviewed). */
  capabilities_verified: boolean
  thinking_controls: {
    can_disable: boolean | null
    effort_levels: string[] | null
    effort_default: string | null
    source: string | null
    checked_at: string | null
    billed_as_output: boolean | null
    replay_billed_as_input: boolean | null
  }
  legacy_aliases: Array<{ id: string; selection_model: string; message: string }>
  capabilities: Record<ModelCapability, {
    value: boolean | number | 'unknown'
    source: 'api' | 'docs' | 'probe' | null
    observed_at: string | null
  }>
  capabilities_known: boolean
  pricing:
    | { state: 'known'; source: 'ai_pricing_version'; currencies: string[]; skus: string[]; rates: CatalogPriceRate[]; included_in_token_plan: boolean }
    | { state: 'unknown'; message: string }
  checked_at: string | null
  max_output_tokens: number | null
}

export interface TenantCatalogCredentialStatus {
  credential_id: string
  catalog_provider: string
  status: 'ready' | 'not_loaded' | 'unavailable'
  model_count: number | null
  checked_at: string | null
  listed_at: string | null
  error: { code: 'MODEL_CATALOG_NOT_LOADED' | 'MODEL_CATALOG_UNAVAILABLE' | 'PROVIDER_CREDENTIAL_INVALID'; message: string } | null
}

export function hasCompleteChatPricing(skus: Iterable<string>): boolean {
  const values = new Set(skus)
  return values.has('input_tokens') && values.has('output_tokens')
}

export function storedCatalogMetadata(
  model: string,
  capabilities: Record<ModelCapability, ModelCapabilityObservation>
): { modality: ProviderDiscoveredModel['modality']; maxOutputTokens: number | null } {
  let modality: ProviderDiscoveredModel['modality'] = getKnowledgeEmbeddingModelCapability(model)
    ? 'embedding'
    : 'unknown'
  let maxOutputTokens: number | null = null
  for (const fact of Object.values(capabilities)) {
    const evidence = fact.evidenceRef ?? ''
    const modalityMatch = evidence.match(/(?:#|&)catalog-modality=(text|image|audio|video|embedding)(?:&|$)/)
    if (modalityMatch) modality = modalityMatch[1] as ProviderDiscoveredModel['modality']
    const maximumMatch = evidence.match(/(?:#|&)catalog-max-output-tokens=([1-9][0-9]*)(?:&|$)/)
    if (maximumMatch) {
      const parsed = Number(maximumMatch[1])
      if (Number.isSafeInteger(parsed)) maxOutputTokens = parsed
    }
  }
  return { modality, maxOutputTokens }
}

/** The rejection message keeps the last model list; the web layer shows it instead of an outage. */
function formatCredentialRejectionSince(value: string): string {
  const at = new Date(value)
  if (!Number.isFinite(at.getTime())) return value
  return new Intl.DateTimeFormat('de-AT', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    timeZone: 'Europe/Vienna',
  }).format(at)
}

/** Distinguishes a real empty/disconnected state from a catalog that has never loaded. */
export async function listTenantCatalogCredentialStatuses(input: {
  tenantId: string
  db?: Kysely<Database>
}): Promise<TenantCatalogCredentialStatus[]> {
  const db = input.db ?? getDatabase()
  const keys = await db.selectFrom('tenant_api_keys')
    .select(['id', 'provider_name', 'provider_type', 'base_url', 'auth_mode'])
    .where('tenant_id', '=', input.tenantId)
    .where('is_active', '=', true)
    .where('provider_type', 'in', [...MODEL_CATALOG_PROVIDER_TYPES])
    .execute()
  const rejectedByCredential = new Map(
    (await listRejectedCredentials(db as Kysely<any>, input.tenantId)).map((rejected) => [rejected.credential_id, rejected]))
  const statuses: TenantCatalogCredentialStatus[] = []
  for (const key of keys) {
    const catalogProvider = modelCatalogProviderForKey(key)
    if (!catalogProvider) continue
    const snapshot = await getModelCatalogSnapshot({ tenantId: input.tenantId, provider: catalogProvider, credentialId: key.id }, db)
    const rejection = rejectedByCredential.get(key.id)
    statuses.push({
      credential_id: key.id, catalog_provider: catalogProvider,
      status: snapshot?.status ?? 'not_loaded',
      model_count: snapshot?.listed_at ? snapshot.models.length : null,
      checked_at: snapshot?.checked_at ?? null, listed_at: snapshot?.listed_at ?? null,
      error: rejection ? {
        code: 'PROVIDER_CREDENTIAL_INVALID',
        message: `Der Anbieter lehnt diesen Schlüssel seit ${formatCredentialRejectionSince(rejection.rejected_since)} ab; die letzte Modellliste bleibt erhalten.`,
      } : snapshot?.status === 'ready' ? null : snapshot ? {
        code: 'MODEL_CATALOG_UNAVAILABLE', message: 'Anbieter heute nicht erreichbar; die letzte Modellliste bleibt erhalten.',
      } : { code: 'MODEL_CATALOG_NOT_LOADED', message: 'Die Anbieter-Modellliste wurde für diesen Schlüssel noch nicht eingelesen.' },
    })
  }
  return statuses
}

/** Provider-call-free projection of the canonical tenant model observations. */
export async function listTenantCatalogModels(input: {
  tenantId: string
  db?: Kysely<Database>
}): Promise<TenantCatalogModel[]> {
  const db = input.db ?? getDatabase()
  const keys = await db.selectFrom('tenant_api_keys')
    .select(['id', 'provider_name', 'provider_type', 'base_url', 'auth_mode'])
    .where('tenant_id', '=', input.tenantId)
    .where('is_active', '=', true)
    .where('provider_type', 'in', [...MODEL_CATALOG_PROVIDER_TYPES])
    .execute()
  const now = new Date()
  const output: TenantCatalogModel[] = []
  const catalogs = keys.flatMap(key => {
    const provider = modelCatalogProviderForKey(key)
    return provider ? [{ provider, credentialId: key.id, key }] : []
  })
  // The credential IDs are known. Neither observation query consumes price rows
  // or the result of the other query. Retain the same effective-price instant.
  const [prices, snapshots, facts] = await Promise.all([
    db.selectFrom('ai_pricing_version')
      .selectAll()
      .where('effective_from', '<=', now)
      .where('effective_until', '>', now)
      .where((expression) => expression.or([
        expression('scope', '=', 'platform'),
        expression.and([
          expression('scope', '=', 'tenant'),
          expression('tenant_id', '=', input.tenantId),
        ]),
      ]))
      .execute(),
    getModelCatalogSnapshots(input.tenantId, catalogs, db),
    listProviderCapabilities(input.tenantId, catalogs.map(item => item.provider), db),
  ])
  for (const { key, provider: catalogProvider } of catalogs) {
    let localPolicyUnavailable = false
    const endpointMode = key.auth_mode === 'none' ? 'local' : key.provider_type === FOSS_CUSTOM_PROVIDER_TYPE ? 'custom' : null
    if (endpointMode) {
      try { await resolveFossProviderPolicy(endpointMode, input.tenantId, key.base_url) }
      catch (error) {
        if (!(error instanceof ProviderEgressError)) throw error
        localPolicyUnavailable = true
      }
    }
    const snapshot = snapshots.get(key.id)
    const observations = facts.get(catalogProvider) ?? []
    // Before first successful refresh, keep saved bindings resolvable and expose unverified status.
    const listed = snapshot?.listed_at ? new Map(snapshot.models.map(model => [model.id, model])) : null
    for (const model of observations) {
      if (listed && !listed.has(model.model)) continue
      const apiModel = listed?.get(model.model)
      const metadata = storedCatalogMetadata(model.model, model.capabilities)
      const providerKey = normalizeProviderKey(catalogProvider)
      const catalogHint = providerKey
        ? getProviderGroup(providerKey)?.catalog_models?.find((entry) => entry.id === model.model)
        : undefined
      const modality = catalogModelModality(catalogProvider, model.model, apiModel?.modality ?? metadata.modality)
      const binding = resolveDiscoveredChatBinding({ key, model: model.model, modality })
      // A listed text model with provider-stated limits is selectable before review.
      if (binding && !endpointMode && listed && !getProviderModelCapability({ provider: binding.provider, model: model.model })) {
        const statedWindow = apiModel?.capabilities.context_window ??
          (typeof model.capabilities.context_window.value === 'number' && model.capabilities.context_window.source === 'api'
            ? model.capabilities.context_window.value : null)
        registerCatalogReadInModels([{ provider: binding.provider, protocol: binding.protocol, model: model.model,
          label: apiModel && apiModel.name !== apiModel.id ? apiModel.name : model.model,
          contextWindow: statedWindow, maxOutputTokens: apiModel?.max_output_tokens ?? metadata.maxOutputTokens }])
      }
      const selection = binding ? buildChatModelSelection({
        credentialId: key.id,
        ...binding,
        nativeModel: model.model,
      }) : null
      const curated = binding && !endpointMode
        ? getProviderModelCapability({ provider: binding.provider, model: model.model })
        : null
      // A custom server uses the OpenAI wire protocol but has its own prices.
      const priceProvider = endpointMode === 'custom' ? catalogProvider : binding?.provider ?? catalogProvider
      const matchingPrices = binding ? prices.filter((price) =>
        price.resolved_provider.trim().toLowerCase() === priceProvider &&
        price.exact_model === model.model &&
        price.protocol === binding.protocol &&
        (price.credential_alias === null || price.credential_alias === key.id)
      ) : []
      const versions = matchingPrices.map(mapPriceRow)
      const rates = binding ? [...new Set(versions.filter(price => price.unit === 'token').map(price => `${price.currency}:${price.sku}`))].flatMap(identity => {
        const [currency, sku] = identity.split(':')
        const price = selectEffectivePrice(versions, {
          tenantId: input.tenantId, resolvedProvider: priceProvider, credentialAlias: key.id,
          exactModel: model.model, protocol: binding.protocol, sku, unit: 'token', currency, occurredAt: now,
        })
        return price ? [{ sku, currency, per_million: Number(price.rateMicros) / Number(price.unitQuantity),
          rate_micros: price.rateMicros.toString(), unit_quantity: price.unitQuantity.toString(),
          price_version_id: price.id, source_revision: price.sourceRevision, effective_from: price.effectiveFrom.toISOString(),
          prompt_tokens_min: price.promptTokensMin?.toString() ?? null, prompt_tokens_max: price.promptTokensMax?.toString() ?? null }] : []
      }) : []
      const completeChatPricing = [...new Set(rates.map(rate => rate.currency))].some(currency => hasCompleteChatPricing(rates.filter(rate => rate.currency === currency).map(rate => rate.sku)))
      const facts = Object.fromEntries(Object.entries(model.capabilities).map(([capability, fact]) => [
        capability,
        { value: fact.value, source: fact.source, observed_at: fact.observedAt },
      ])) as TenantCatalogModel['capabilities']
      const observedDates = Object.values(model.capabilities)
        .map((fact) => fact.observedAt)
        .filter((value): value is string => Boolean(value))
      output.push({
        id: model.model,
        label: apiModel && apiModel.name !== apiModel.id ? apiModel.name : curated?.label ?? catalogHint?.label ?? model.model,
        credential_id: key.id,
        credential_provider: key.provider_name.trim().toLowerCase(),
        provider_label: endpointMode === 'local' ? 'Local (OpenAI-compatible)' : endpointMode === 'custom' ? 'Custom (OpenAI-compatible)' :
          catalogProvider === 'tokenplan' ? 'Alibaba Token Plan' : getProviderGroup(catalogProvider)?.label ?? key.provider_name,
        ...(key.auth_mode === 'none' ? { auth_mode: 'none' as const } : {}),
        ...(endpointMode ? { approved_endpoint_mode: endpointMode } : {}),
        provider_type: key.provider_type.trim().toLowerCase(),
        provider_base_url: key.base_url?.replace(/\/+$/, '') ?? null,
        catalog_provider: catalogProvider,
        chat_provider: selection?.provider ?? null,
        chat_protocol: selection?.protocol ?? null,
        selection_model: selection?.selectionModel ?? null,
        chat_available: Boolean(selection) && !localPolicyUnavailable,
        chat_unavailable_reason: localPolicyUnavailable ? 'The operator-approved endpoint policy is unavailable.' :
          selection ? null : chatUnavailableReason(modality),
        modality,
        includedInTokenPlan: catalogProvider === 'tokenplan' && completeChatPricing && rates.every(rate => rate.per_million === 0),
        catalog_verified: Boolean(listed),
        capabilities_verified: Boolean(curated && !curated.readIn),
        thinking_controls: {
          can_disable: curated ? curated.thinkingParamLocation !== 'none' && curated.supportedThinkingModes.includes('disabled') : null,
          effort_levels: apiModel?.effort_levels ?? curated?.providerEffortLevels ?? null,
          effort_default: apiModel?.effort_default ?? null,
          source: apiModel?.effort_levels ? 'provider:GET/models' : curated?.thinkingDocumentation?.source ?? null,
          checked_at: apiModel?.effort_levels ? snapshot?.listed_at ?? null : curated?.thinkingDocumentation?.checked_at ?? null,
          billed_as_output: curated?.thinkingBilledAsOutput ?? null,
          replay_billed_as_input: curated?.thinkingReplayBilledAsInput ?? null,
        },
        legacy_aliases: binding && catalogProvider === 'deepseek' && model.model === 'deepseek-flash'
          ? [{ id: 'deepseek-v4-flash',
            selection_model: buildChatModelSelection({ credentialId: key.id, ...binding, nativeModel: 'deepseek-v4-flash' }).selectionModel,
            message: 'Alter Name von DeepSeek Flash — läuft als DeepSeek Flash. Bitte neu wählen.' }] : [],
        capabilities: facts,
        capabilities_known: Object.values(model.capabilities).some((fact) => fact.value !== 'unknown'),
        pricing: completeChatPricing ? {
          state: 'known',
          source: 'ai_pricing_version',
          currencies: [...new Set(matchingPrices.map((price) => price.currency))].sort(),
          skus: [...new Set(rates.map((price) => price.sku))].sort(),
          rates, included_in_token_plan: catalogProvider === 'tokenplan' && rates.every(rate => rate.per_million === 0),
        } : { state: 'unknown', message: 'Preis fehlt — für dieses Modell ist kein belegter Anbieterpreis hinterlegt.' },
        checked_at: snapshot?.listed_at ?? observedDates.sort().at(-1) ?? null,
        max_output_tokens: apiModel?.max_output_tokens ?? metadata.maxOutputTokens ?? curated?.maxOutputTokens ?? null,
      })
    }
  }
  return output.sort((a, b) => a.catalog_provider.localeCompare(b.catalog_provider) ||
    a.id.localeCompare(b.id) || a.credential_id.localeCompare(b.credential_id))
}

function positiveSemanticChatProbe(input: {
  prior?: Record<ModelCapability, ModelCapabilityObservation>
}): { capability: 'sees_images' | 'tools'; observation: ModelCapabilityObservation } | null {
  for (const capability of ['tools', 'sees_images'] as const) {
    const observation = input.prior?.[capability]
    const evidencePrefix = `probe:${capability}:v1:success:reported_model=`
    const reportedModel = observation?.evidenceRef?.startsWith(evidencePrefix)
      ? observation.evidenceRef.slice(evidencePrefix.length)
      : ''
    let reportedModelIsPresent = false
    try {
      reportedModelIsPresent = Boolean(decodeURIComponent(reportedModel).trim())
    } catch {
      reportedModelIsPresent = false
    }
    if (
      observation?.value === true &&
      observation.source === 'probe' &&
      observation.observedAt &&
      reportedModelIsPresent
    ) {
      return { capability, observation }
    }
  }
  return null
}

function modelProbeApplicability(input: {
  providerType: AIProvider; provider: string; model: ProviderDiscoveredModel
  prior?: Record<ModelCapability, ModelCapabilityObservation>
}): DiscoveredTenantModel['probe_applicability'] {
  const modelId = input.model.id
  const key = normalizeProviderKey(input.provider)
  const toolProvenance = input.model.observed_capabilities.provenance.tools
  if (input.providerType === 'openrouter' && key === 'openrouter' &&
    input.model.observed_capabilities.tools === true && toolProvenance?.kind === 'api' &&
    toolProvenance.source && toolProvenance.checked_at) {
    return {
      state: 'applicable',
      reason: 'api_positive_supported_tools_metadata',
      source: toolProvenance.source,
      observedAt: toolProvenance.checked_at,
    }
  }
  const curated = key ? getProviderModelCapability({ provider: key, model: modelId }) : null
  const protocol = curated?.protocol
  if (curated?.deprecated === true) {
    return { state: 'not_applicable', reason: 'curated_model_deprecated',
      source: 'repo:apps/core/src/ai-runtime/capabilities/providerCapabilities.ts',
      observedAt: input.model.checked_at }
  }
  if (protocol === 'typesafe_systemone') {
    return { state: 'not_applicable', reason: 'protocol_typesafe_systemone',
      source: 'repo:apps/core/src/ai-runtime/capabilities/providerCapabilities.ts',
      observedAt: input.model.checked_at }
  }
  // `prior` came from the exact tenant/provider lookup and `previous.get(model.id)` below;
  // the observation's reported native alias must not be used as a different model key. A
  // successful v1 semantic probe is evidence for this exact provider/model, not a new alias.
  const priorProbe = positiveSemanticChatProbe({ prior: input.prior })
  if (priorProbe) {
    return {
      state: 'applicable',
      reason: `prior_positive_${priorProbe.capability}_semantic_chat_probe`,
      source: priorProbe.observation.evidenceRef!,
      observedAt: priorProbe.observation.observedAt!,
    }
  }
  if (protocol) {
    return { state: 'applicable', reason: `protocol_${protocol}`,
      source: 'repo:apps/core/src/ai-runtime/capabilities/providerCapabilities.ts',
      observedAt: input.model.checked_at }
  }
  // Dynamic catalog rows without an exact per-model protocol are not assumed to be chat models.
  // Leave their facts unknown and expose why no capability request was attempted.
  return { state: 'unknown', reason: 'per_model_chat_protocol_not_in_curated_catalog',
    source: input.model.catalog_source, observedAt: input.model.checked_at }
}

function probeApplicabilityEvidenceRef(model: ProviderDiscoveredModel,
  applicability: DiscoveredTenantModel['probe_applicability']): string {
  return `${applicability.source || model.catalog_source}#probe-applicability:${applicability.state}:${applicability.reason}`
}

function decryptRequiredModelKey(key: {
  key_encrypted: string | null; key_iv: string | null; key_salt: string | null; key_tag: string | null; key_version: string | null
}): string {
  if (!key.key_encrypted || !key.key_iv || !key.key_salt || !key.key_tag) throw new Error('Missing encrypted provider key')
  return decryptApiKey(key.key_encrypted, key.key_iv, key.key_salt, key.key_tag, key.key_version)
}

// /v1 never authorizes its sibling /api. Only use an independently released keyless API.
async function readOllamaFacts(models: ProviderDiscoveredModel[], context: ProviderEgressContext) {
  const endpoint = context.approvedEndpoint
  if (endpoint?.mode !== 'local' || !endpoint.baseUrl.endsWith('/v1')) return
  const incomplete = models.filter(m => ['unknown', 'text'].includes(m.modality) &&
    (m.observed_capabilities.tools === null || !m.observed_capabilities.context_window || !m.max_output_tokens))
  if (!incomplete.length) return
  const baseUrl = endpoint.baseUrl.slice(0, -3) + '/api'
  try { await resolveFossProviderPolicy('local', context.tenantId, baseUrl) }
  catch (error) {
    if (error instanceof ProviderEgressError && error.code === 'PROVIDER_EGRESS_POLICY_REQUIRED') return
    throw error
  }
  const native = { ...context, approvedEndpoint: { ...endpoint, baseUrl } }
  const running = await providerControlFetch(baseUrl + '/ps', { method: 'GET' }, 'openai', native)
  const loaded = running.ok ? asRecord(await running.json()).models : []
  for (const model of incomplete) {
    const response = await providerControlFetch(baseUrl + '/show', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: model.id }),
    }, 'openai', native)
    if (!response.ok) continue
    const details = asRecord(await response.json())
    const caps = details.capabilities
    const facts = model.observed_capabilities
    const source = { kind: 'api' as const, source: baseUrl + '/show', checked_at: model.checked_at }
    if (Array.isArray(caps) && caps.every(c => typeof c === 'string')) {
      if (caps.includes('completion')) model.modality = 'text'
      else if (caps.includes('embedding')) model.modality = 'embedding'
      for (const [field, capability] of [['tools', 'tools'], ['sees_images', 'vision'], ['thinking', 'thinking']] as const) {
        if (facts[field] !== null) continue
        facts[field] = caps.includes(capability)
        facts.provenance[field] = source
      }
    }
    // model_info.*.context_length is the training ceiling, not the serving window.
    const active = Array.isArray(loaded) ? loaded.find(m => m?.name === model.id || m?.model === model.id)?.context_length : null
    const params = typeof details.parameters === 'string' ? details.parameters : ''
    const window = active ?? Number(params.match(/^\s*num_ctx\s+(\d+)\s*$/m)?.[1])
    if (!facts.context_window && Number.isSafeInteger(window) && window > 0) {
      facts.context_window = window
      facts.provenance.context_window = active ? { ...source, source: baseUrl + '/ps' } : source
    }
    const output = Number(params.match(/^\s*num_predict\s+(\d+)\s*$/m)?.[1])
    if (!model.max_output_tokens && Number.isSafeInteger(output) && output > 0) model.max_output_tokens = output
  }
}

/** Key connect, on-demand refresh and newly observed model IDs use this single ingestion path. */
export async function discoverTenantKeyModels(input: {
  setupSelection?: { modelId: string; contextWindow?: number; maxOutputTokens?: number }
  tenantId: string; credentialId: string; actorUserId: string | null; refreshProbes?: boolean; probeCapabilities?: boolean; db?: Kysely<Database>
}): Promise<DiscoveredTenantModel[]> {
  const db = input.db ?? getDatabase()
  const key = await db.selectFrom('tenant_api_keys').selectAll().where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.credentialId).where('is_active', '=', true).executeTakeFirstOrThrow()
  const keyless = key.auth_mode === 'none'
  const endpointMode = keyless ? 'local' : key.provider_type === FOSS_CUSTOM_PROVIDER_TYPE ? 'custom' : null
  const provider = endpointMode ? 'openai' : detectProviderName(key.base_url, key.provider_type as AIProvider)
  const observationProvider = modelCapabilityProviderForKey(key)
  const checkAccess = async () => {
    const current = await db.selectFrom('tenant_api_keys').select('id').where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.credentialId).where('is_active', '=', true).where('auth_mode', '=', key.auth_mode)
      .where('key_encrypted', key.key_encrypted === null ? 'is' : '=', key.key_encrypted)
      .where('key_tag', key.key_tag === null ? 'is' : '=', key.key_tag).where('provider_type', '=', key.provider_type)
      .where('base_url', key.base_url === null ? 'is' : '=', key.base_url).executeTakeFirst()
    if (!current) throw new Error('Credential changed or is no longer active during model discovery.')
  }
  if (endpointMode) await resolveFossProviderPolicy(endpointMode, input.tenantId, key.base_url)
  const context: ProviderEgressContext = { tenantId: input.tenantId, actorUserId: input.actorUserId, credentialId: key.id, checkAccess,
    ...(endpointMode && key.base_url ? { approvedEndpoint: { mode: endpointMode, baseUrl: key.base_url } } : {}) }
  const apiKey = keyless ? null : decryptRequiredModelKey(key)
  const priorCatalog = await getModelCatalogSnapshot({ tenantId: input.tenantId, provider: observationProvider, credentialId: key.id }, db)
  let models: ProviderDiscoveredModel[]
  try {
    models = await fetchProviderModels(endpointMode ? 'openai' : key.provider_type as AIProvider, apiKey, key.base_url ?? undefined, context)
    if (keyless) await readOllamaFacts(models, context)
  } catch (error) {
    // A local budget denial is not evidence that the provider is unavailable.
    rethrowBudgetDenial(error)
    await checkAccess()
    await recordModelCatalogSnapshot({ tenantId: input.tenantId, provider: observationProvider, snapshot: {
      version: 1, credential_id: key.id, status: 'unavailable', checked_at: new Date().toISOString(),
      listed_at: priorCatalog?.listed_at ?? null, models: priorCatalog?.models ?? [],
    } }, db)
    throw error
  }
  const previous = new Map((await listModelCapabilities({ tenantId: input.tenantId, provider: observationProvider }, db)).map(row => [row.model, row.capabilities]))
  const output: DiscoveredTenantModel[] = []
  for (const model of models) {
    await checkAccess()
    let prior = previous.get(model.id)
    if (endpointMode && prior?.context_window.evidenceRef?.includes('#setup&') &&
        !prior.context_window.evidenceRef.startsWith(model.catalog_source + '#setup&')) prior = undefined
    if (endpointMode && ['unknown', 'text'].includes(model.modality)) {
      const facts = model.observed_capabilities
      const choice = input.setupSelection
      const selected = choice && choice.modelId === buildChatModelSelection({ credentialId: key.id, provider: 'openai',
        protocol: 'openai_chat_completions', nativeModel: model.id }).selectionModel
      const evidence = model.catalog_source + '#setup'
      // A periodic name-only refresh must retain the facts of this server, never a same-name model elsewhere.
      const saved = prior?.context_window.evidenceRef?.startsWith(evidence + '&') ? prior : undefined
      if (selected && facts.tools === null) {
        const probe = await probeModelCapability({ providerType: 'openai', provider, model: model.id,
          apiKey, baseUrl: key.base_url!, capability: 'tools', context })
        if (probe.fact.value === true) {
          facts.tools = true
          facts.provenance.tools = { kind: 'probe', source: probe.evidenceRef, checked_at: model.checked_at }
        }
      }
      if (facts.tools === true || (!selected && saved?.tools.value === true && facts.tools === null)) {
        model.modality = 'text'
        const window = selected ? choice.contextWindow : undefined
        if (!facts.context_window && window) {
          facts.context_window = window
          facts.provenance.context_window = { kind: 'docs', source: evidence, checked_at: model.checked_at }
        }
        model.max_output_tokens ??= (selected ? choice.maxOutputTokens : undefined) ??
          (saved ? storedCatalogMetadata(model.id, saved).maxOutputTokens : null)
        if ((selected || saved) && facts.provenance.context_window) {
          facts.provenance.context_window = { ...facts.provenance.context_window,
            source: evidence + '&context=' + encodeURIComponent(facts.provenance.context_window.source) }
        }
      }
    }
    const applicability = modelProbeApplicability({ providerType: key.provider_type as AIProvider, provider,
      model, prior })
    const capabilities = {} as Record<ModelCapability, ModelCapabilityObservation>
    const observations: Parameters<typeof recordModelCapabilityObservations>[0][number][] = []
    const errors: DiscoveredTenantModel['discovery_errors'] = []
    for (const capability of ['sees_images', 'tools', 'context_window', 'thinking'] as const) {
      const value = model.observed_capabilities[capability]
      const provenance = model.observed_capabilities.provenance[capability]
      let fact: ModelCapabilityObservation = value === null
        ? prior?.[capability] ?? { value: 'unknown', source: null, observedAt: null }
        : { value, source: provenance?.kind ?? null, observedAt: provenance?.checked_at ?? null,
          ...(provenance ? { evidenceRef: provenance.source } : {}) }
      const isProbeCapability = capability === 'sees_images' || capability === 'tools'
      if (isProbeCapability && applicability.state !== 'applicable') {
        if (fact.value === 'unknown') {
          fact = { value: 'unknown', source: applicability.state === 'not_applicable' ? 'docs' : 'api',
            observedAt: model.checked_at, evidenceRef: probeApplicabilityEvidenceRef(model, applicability),
            probeApplicability: applicability }
        } else {
          // A skipped request is not evidence against an already established capability. Keep
          // that fact's source/date/reference byte-for-byte; the applicability is separate.
          fact = { ...fact, probeApplicability: applicability }
        }
      }
      capabilities[capability] = fact
      if (value !== null && provenance) observations.push({ tenantId: input.tenantId, provider: observationProvider, model: model.id,
        capability, value, source: provenance.kind, observedAt: provenance.checked_at,
        evidenceRef: fact.evidenceRef ?? provenance.source })
      else if (!prior || (isProbeCapability && applicability.state !== 'applicable' &&
        prior[capability].value === 'unknown')) {
        observations.push({ tenantId: input.tenantId, provider: observationProvider, model: model.id, capability,
          value: fact.value, source: fact.source, observedAt: fact.observedAt,
          evidenceRef: fact.evidenceRef ?? `${model.catalog_source}#capability-not-stated` })
      }
    }
    if (model.modality !== 'unknown' || model.max_output_tokens !== null) {
      const existing = observations.find((observation) => observation.capability === 'context_window')
      if (existing) {
        existing.evidenceRef = catalogEvidenceRef(existing.evidenceRef, model)
      } else {
        const fact = capabilities.context_window
        observations.push({
          tenantId: input.tenantId,
          provider: observationProvider,
          model: model.id,
          capability: 'context_window',
          value: fact.value,
          source: fact.source,
          observedAt: fact.observedAt,
          evidenceRef: catalogEvidenceRef(
            (endpointMode ? fact.evidenceRef?.split('&catalog-modality=')[0] : fact.evidenceRef) ?? `${model.catalog_source}#capability-not-stated`,
            model
          ),
        })
      }
    }
    await recordModelCapabilityObservations(observations, db)
    for (const capability of ['sees_images', 'tools'] as const) {
      if (endpointMode || apiKey === null || input.probeCapabilities === false || applicability.state !== 'applicable') continue
      // Explicit refresh rechecks probe-only facts; API/documented facts need no test call.
      if (model.observed_capabilities[capability] !== null || (!input.refreshProbes &&
        (capabilities[capability].value !== 'unknown' || prior?.[capability].source === 'probe'))) continue
      const probe = await probeModelCapability({ providerType: key.provider_type as AIProvider, provider, model: model.id,
        apiKey, baseUrl: key.base_url ?? undefined, capability, context })
      if (probe.error) errors.push({ capability, code: probe.error })
      // Every actual probe outcome is an observation. Failed probes remain unknown; earlier
      // successful evidence stays in history instead of being overwritten or relabelled fresh.
      await recordModelCapabilityObservations([{ tenantId: input.tenantId, provider: observationProvider, model: model.id, capability,
        ...probe.fact, evidenceRef: probe.evidenceRef }], db)
      capabilities[capability] = probe.fact
      if (probe.thinking && capabilities.thinking.value === 'unknown') {
        capabilities.thinking = { value: true, source: 'probe', observedAt: probe.fact.observedAt }
        await recordModelCapabilityObservations([{ tenantId: input.tenantId, provider: observationProvider, model: model.id, capability: 'thinking',
          ...capabilities.thinking, evidenceRef: probe.evidenceRef }], db)
      }
    }
    const modality = catalogModelModality(observationProvider, model.id, model.modality)
    const chatBinding = resolveDiscoveredChatBinding({
      key,
      model: model.id,
      modality,
    })
    const selection = chatBinding
      ? buildChatModelSelection({
          credentialId: key.id,
          ...chatBinding,
          nativeModel: model.id,
        })
      : null
    output.push({ id: model.id, name: model.name, ...(model.description ? { description: model.description } : {}),
      credential_id: key.id, catalog_source: model.catalog_source, checked_at: model.checked_at,
      probe_applicability: applicability, model_capabilities: capabilities, discovery_errors: errors,
      provider: key.provider_name,
      provider_type: key.provider_type as AIProvider,
      provider_base_url: key.base_url,
      selection_model: selection?.selectionModel ?? null,
      chat_provider: selection?.provider ?? null,
      chat_protocol: selection?.protocol ?? null,
      chat_unavailable_reason: selection ? null : chatUnavailableReason(modality),
      max_output_tokens: model.max_output_tokens,
      modality })
  }
  await checkAccess()
  const checkedAt = models[0]?.checked_at ?? new Date().toISOString()
  const snapshot: ModelCatalogSnapshot = {
    version: 1, credential_id: key.id, status: 'ready', checked_at: checkedAt, listed_at: checkedAt,
    models: models.map(model => ({ id: model.id, name: model.name, modality: model.modality,
      max_output_tokens: model.max_output_tokens, effort_levels: model.effort_levels ?? null,
      effort_default: model.effort_default ?? null,
      capabilities: { sees_images: model.observed_capabilities.sees_images, tools: model.observed_capabilities.tools,
        context_window: model.observed_capabilities.context_window, thinking: model.observed_capabilities.thinking } })),
  }
  const before = new Map((priorCatalog?.models ?? []).map(model => [model.id, model]))
  const after = new Map(snapshot.models.map(model => [model.id, model]))
  const changes = [...new Set([...before.keys(), ...after.keys()])].flatMap(id => {
    const old = before.get(id), current = after.get(id)
    return JSON.stringify(old) === JSON.stringify(current) ? [] : [{ id, old, current }]
  })
  await db.transaction().execute(async transaction => {
    await recordModelCatalogSnapshot({ tenantId: input.tenantId, provider: observationProvider, snapshot }, transaction)
    if (changes.length) await auditLogService.logMutation(transaction, {
      tenantId: input.tenantId, actorId: input.actorUserId ?? SYSTEM_ACTOR_ID, actorType: input.probeCapabilities === false || !input.actorUserId ? 'system' : 'user',
      traceId: crypto.randomUUID(), source: 'model_catalog:GET/models',
    }, {
      action: 'update', entityType: 'tenant_api_keys', entityId: key.id,
      revisions: changes.map(change => ({ tableName: 'model_capability_observation', recordPk: `${key.id}:${change.id}`,
        op: change.old ? change.current ? 'U' as const : 'D' as const : 'I' as const,
        before: change.old ?? null, after: change.current ?? null })),
    })
  })
  return output
}


/** Called by the existing admitted tenant maintenance cadence; no timer, queue or second store. */
export async function refreshTenantModelCatalogsIfDue(input: {
  tenantId: string; db?: Kysely<Database>
}): Promise<{ checked: number; unavailable: number }> {
  const db = input.db ?? getDatabase()
  const keys = await db.selectFrom('tenant_api_keys').select(['id', 'created_by', 'provider_name', 'provider_type', 'base_url'])
    .where('tenant_id', '=', input.tenantId).where('is_active', '=', true)
    .where('provider_type', 'in', [...MODEL_CATALOG_PROVIDER_TYPES]).execute()
  const result = { checked: 0, unavailable: 0 }
  for (const key of keys) {
    const provider = modelCatalogProviderForKey(key)
    if (!provider) continue
    const prior = await getModelCatalogSnapshot({ tenantId: input.tenantId, provider, credentialId: key.id }, db)
    if (prior && Date.now() - Date.parse(prior.checked_at) < 86_400_000) continue
    try {
      await discoverTenantKeyModels({ tenantId: input.tenantId, credentialId: key.id, actorUserId: key.created_by,
        probeCapabilities: false, db })
      result.checked++
    } catch (error) {
      rethrowBudgetDenial(error)
      // The canonical per-key unavailable state is already persisted by discovery.
      // Storage/credential/projection failures are not provider failures and must reach the lane.
      if (!['MODEL_CATALOG_UNAVAILABLE', 'TYPESAFE_CATALOG_UNAVAILABLE'].includes(String((error as { code?: unknown }).code))) throw error
      result.unavailable++
    }
  }
  return result
}


/** Only stable local codes leave a failed maintenance call, never SQL/provider/error text. */
export function modelCatalogFailureReason(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : null
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `sqlstate_${code}`
  const known = ['AI_BUDGET_EXCEEDED', 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
    'MODEL_CATALOG_PLATFORM_MAINTENANCE_REQUIRED', 'MODEL_CATALOG_UNAVAILABLE',
    'TYPESAFE_CATALOG_UNAVAILABLE', 'ERR_OSSL_BAD_DECRYPT', 'ERR_CRYPTO_INVALID_AUTH_TAG']
  return typeof code === 'string' && known.includes(code) ? code : 'tenant_catalog_refresh_failed'
}

/** Existing asynchronous maintenance dispatch only. Discovery never opens provider credentials. */
export async function refreshActiveTenantModelCatalogsIfDue(
  db: Kysely<Database> = getDatabase()
): Promise<{ candidateTenants: number; checked: number; unavailable: number; failedTenants: number; failureReasons: Record<string, number> }> {
  const context = getDatabaseTenantContext()
  if (!context?.isPlatformAdmin || context.tenantRole !== 'platform_worker' || context.tenantId) {
    throw new Error('MODEL_CATALOG_PLATFORM_MAINTENANCE_REQUIRED')
  }
  const tenants = await db.selectFrom('tenant_api_keys').select('tenant_id').distinct()
    .where('is_active', '=', true).orderBy('tenant_id').execute()
  const result = { candidateTenants: tenants.length, checked: 0, unavailable: 0, failedTenants: 0, failureReasons: {} as Record<string, number> }
  for (const { tenant_id: tenantId } of tenants) {
    try {
      const refreshed = await runWithDatabaseTenantContext({
        tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
      }, () => refreshTenantModelCatalogsIfDue({ tenantId, db }))
      result.checked += refreshed.checked
      result.unavailable += refreshed.unavailable
    } catch (error) {
      const reason = modelCatalogFailureReason(error)
      result.failureReasons[reason] = (result.failureReasons[reason] ?? 0) + 1
      result.failedTenants++
    }
  }
  return result
}
