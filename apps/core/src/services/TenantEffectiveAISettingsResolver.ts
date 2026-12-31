import { modelRuntimeCache } from '../ai-runtime/ModelRuntimeCache'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { PARETO_SETTINGS } from '../settings/paretoRegistry'
import { TenantSettingsService } from './TenantSettingsService'

export type EffectiveSearchProvider = 'brave' | 'serper' | 'auto'

export interface EffectiveTenantSearchPolicy {
  provider: EffectiveSearchProvider
  source: 'tenant_override' | 'product_default'
}

/** No primary model here: those are runtime profiles, edited on `/automations`. */
export interface EffectiveTenantAIRuntimeSettings {
  /**
   * Optional second model, tried exactly once when the primary model's call fails terminally.
   * `null` means no failover: a failed turn stays failed rather than being answered by a model
   * nobody chose.
   */
  fallbackModel: string | null
  /**
   * Legacy auxiliary fallback, used only when no global fallbackModel is selected.
   * A configured global fallback governs both primary Chat and background generation.
   */
  auxiliaryFallbackModel: string | null
  knowledgeGenerationTemperature: number
  knowledgeGenerationMaxTokens: number
  knowledgeGenerationEnabled: boolean
  knowledgeEmbeddingsEnabled: boolean
  knowledgeEmbeddingProviderName: string | null
  knowledgeEmbeddingModel: string | null
  /**
   * Model that turns a stored voice recording into text (Settings > AI, "Voice input"). `null`
   * means not configured: the transcription capability refuses rather than borrowing a chat model.
   */
  voiceInputModel: string | null
  source: 'tenant_override' | 'product_default'
}

export interface TenantSettingReader {
  getSetting<T = Record<string, unknown>>(tenantId: string, key: string): Promise<T | null>
}

const PRODUCT_DEFAULT_AI_RUNTIME: Omit<EffectiveTenantAIRuntimeSettings, 'source'> = {
  fallbackModel: null,
  auxiliaryFallbackModel: null,
  knowledgeGenerationTemperature: 0.2,
  knowledgeGenerationMaxTokens: 2048,
  knowledgeGenerationEnabled: true,
  knowledgeEmbeddingsEnabled: true,
  knowledgeEmbeddingProviderName: null,
  knowledgeEmbeddingModel: null,
  voiceInputModel: null,
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function normalizeSearchProvider(value: unknown): EffectiveSearchProvider | null {
  return value === 'brave' || value === 'serper' || value === 'auto' ? value : null
}

function normalizeNullableString(value: unknown, lowerCase = false): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (!normalized) return null
  return lowerCase ? normalized.toLowerCase() : normalized
}

function normalizeTemperature(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : PRODUCT_DEFAULT_AI_RUNTIME.knowledgeGenerationTemperature
}

function normalizeMaxTokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(256, Math.min(16384, Math.trunc(value)))
    : PRODUCT_DEFAULT_AI_RUNTIME.knowledgeGenerationMaxTokens
}

/**
 * Resolves the tenant-wide search and knowledge settings used by request and
 * worker runtimes. Database-backed AI settings use the shared process cache, with a fresh
 * tenant-bound revision check before every hit. Injected readers stay uncached.
 */
export class TenantEffectiveAISettingsResolver {
  private readonly settings: TenantSettingReader
  private db?: Kysely<Database>

  constructor(settings: TenantSettingReader) {
    this.settings = settings
  }

  static forDatabase(db: Kysely<Database>): TenantEffectiveAISettingsResolver {
    const resolver = new TenantEffectiveAISettingsResolver(new TenantSettingsService(db))
    resolver.db = db
    return resolver
  }

  async resolveSearchPolicy(tenantId: string): Promise<EffectiveTenantSearchPolicy> {
    if (!tenantId.trim()) throw new Error('Tenant context is required to resolve search policy')

    const stored = asObject(
      await this.settings.getSetting(
        tenantId,
        PARETO_SETTINGS.searchProvider.persistence.key ?? 'search_provider'
      )
    )
    const provider = normalizeSearchProvider(stored?.provider)
    if (provider) {
      return { provider, source: 'tenant_override' }
    }

    return { provider: 'auto', source: 'product_default' }
  }

  async resolveAIRuntimeSettings(tenantId: string): Promise<EffectiveTenantAIRuntimeSettings> {
    if (!tenantId.trim()) throw new Error('Tenant context is required to resolve AI runtime policy')

    const load = async (): Promise<EffectiveTenantAIRuntimeSettings> => {
      const value = asObject(
        await this.settings.getSetting(
          tenantId,
          PARETO_SETTINGS.aiRuntime.persistence.key ?? 'ai_runtime'
        )
      )
      if (!value) {
        return { ...PRODUCT_DEFAULT_AI_RUNTIME, source: 'product_default' }
      }

      return {
        fallbackModel: normalizeNullableString(value.fallback_model),
        auxiliaryFallbackModel: normalizeNullableString(value.auxiliary_fallback_model),
        knowledgeGenerationTemperature: normalizeTemperature(value.knowledge_generation_temperature),
        knowledgeGenerationMaxTokens: normalizeMaxTokens(value.knowledge_generation_max_tokens),
        knowledgeGenerationEnabled:
          typeof value.knowledge_generation_enabled === 'boolean'
            ? value.knowledge_generation_enabled
            : PRODUCT_DEFAULT_AI_RUNTIME.knowledgeGenerationEnabled,
        knowledgeEmbeddingsEnabled:
          typeof value.knowledge_embeddings_enabled === 'boolean'
            ? value.knowledge_embeddings_enabled
            : PRODUCT_DEFAULT_AI_RUNTIME.knowledgeEmbeddingsEnabled,
        knowledgeEmbeddingProviderName: normalizeNullableString(
          value.knowledge_embedding_provider_name,
          true
        ),
        knowledgeEmbeddingModel: normalizeNullableString(value.knowledge_embedding_model),
        voiceInputModel: normalizeNullableString(value.voice_input_model),
        source: 'tenant_override',
      }
    }
    return this.db ? modelRuntimeCache.read({
      db: this.db, tenantId, domain: 'chat_constants', key: 'ai_runtime_settings', load,
    }) : load()
  }
}
