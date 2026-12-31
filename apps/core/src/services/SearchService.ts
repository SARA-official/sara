/**
 * Unified Search Service
 *
 * Provides a unified interface for web search using multiple providers
 * Supports: Brave Search API, Serper.dev (Google Search)
 */

import { BraveSearchService, BraveSearchParams, BraveSearchError, braveUiLanguage } from './BraveSearchService'
import { SerperSearchService, SerperSearchParams, SerperSearchError } from './SerperSearchService'
import {
  tenantApiKeyService,
  type ActiveSearchCredential,
} from './TenantApiKeyService'
import {
  TenantEffectiveAISettingsResolver,
  type EffectiveTenantSearchPolicy,
} from './TenantEffectiveAISettingsResolver'
import type { Kysely } from 'kysely'
import { TenantSettingsService, tenantSettingsService } from './TenantSettingsService'
import { getDatabase, type Database } from '../config/database'

/**
 * Supported search providers
 */
export type SearchProvider = 'brave' | 'serper' | 'auto'
export type ConfiguredSearchProvider = Exclude<SearchProvider, 'auto'>

export const SEARCH_LOCALE_SETTING_KEY = 'search_locale' as const
export interface SearchLocaleSetting { country?: string; language?: string }
export interface ResolvedSearchLocale {
  country: string; language: string; ui_language: string
  country_source: 'caller' | 'workspace' | 'profile' | 'default'
  language_source: 'caller' | 'workspace' | 'profile' | 'default'
}
export interface SearchPass extends Partial<Pick<SearchResponse,
  'provider' | 'queryTime' | 'knowledgeGraph' | 'answerBox' | 'peopleAlsoAsk'>> {
  scope: 'country' | 'global'; country: string | null; language: string; ui_language: string
  result_count: number; error?: SearchErrorCode
}

export const PUBLIC_WEB_SEARCH_READINESS_PROBE_ID = 'public_web_search_provider_readiness' as const
export const PUBLIC_WEB_SEARCH_READINESS_LABEL = 'Public Web Search' as const

export type SearchProviderReadiness =
  | {
      probe_id: typeof PUBLIC_WEB_SEARCH_READINESS_PROBE_ID
      label: typeof PUBLIC_WEB_SEARCH_READINESS_LABEL
      probe_status: 'determined'
      providers: readonly ConfiguredSearchProvider[]
    }
  | {
      probe_id: typeof PUBLIC_WEB_SEARCH_READINESS_PROBE_ID
      label: typeof PUBLIC_WEB_SEARCH_READINESS_LABEL
      probe_status: 'undetermined'
      providers: null
    }

export type SearchErrorCode =
  | 'SEARCH_FAILED'
  | 'SEARCH_READINESS_UNDETERMINED'
  | 'SEARCH_UNAVAILABLE'

/**
 * Unified search parameters (works with both providers)
 */
export interface UnifiedSearchParams {
  query: string
  provider?: SearchProvider
  limit?: number // Results per marked pass (1-20 for Brave, 1-100 for Serper)
  offset?: number // For pagination (Brave only)
  country?: string // Country code (e.g., 'US', 'DE')
  language?: string // Language code (e.g., 'en', 'de')
  freshness?: 'p' | 'pw' | 'pm' | 'py' | 'd' | 'w' | 'm' | 'y' // Time filter
}

export interface SearchExecutionContext {
  tenantId: string
  userId?: string
}

/**
 * Unified search result
 */
export interface UnifiedSearchResult {
  title: string
  url: string
  snippet: string
  content?: string // Full page content (Serper only)
  published?: string
  family_friendly?: boolean
  search_scope?: 'country' | 'global'
  search_country?: string | null
}

/**
 * Search response with metadata
 */
export interface SearchResponse {
  results: UnifiedSearchResult[]
  provider: SearchProvider
  queryTime?: number
  locale?: ResolvedSearchLocale
  search_passes?: SearchPass[]
  knowledgeGraph?: {
    name?: string
    description?: string
  }
  answerBox?: {
    answer?: string
    snippet?: string
    title?: string
  }
  peopleAlsoAsk?: Array<{
    question: string
    snippet: string
    link?: string
  }>
}

/**
 * Error thrown when search fails
 */
export class SearchError extends Error {
  constructor(
    message: string,
    public provider?: SearchProvider,
    public originalError?: Error,
    public code: SearchErrorCode = 'SEARCH_FAILED'
  ) {
    super(message)
    this.name = 'SearchError'
  }
}

/**
 * Default provider order for 'auto' mode
 */
const AUTO_PROVIDER_ORDER: Array<'brave' | 'serper'> = ['brave', 'serper']

/**
 * Unified Search Service
 *
 * Provides a single interface for web search using multiple providers
 */
export class SearchService {
  private braveService: BraveSearchService
  private serperService: SerperSearchService
  private readonly settingsResolver: TenantEffectiveAISettingsResolver

  constructor(settingsResolver?: TenantEffectiveAISettingsResolver) {
    this.braveService = new BraveSearchService(undefined, { allowEnvironmentFallback: false })
    this.serperService = new SerperSearchService(undefined, { allowEnvironmentFallback: false })
    this.settingsResolver =
      settingsResolver ?? new TenantEffectiveAISettingsResolver(tenantSettingsService)
  }

  /**
   * Get tenant API key for a search provider
   *
   * @param tenantId - Tenant ID
   * @param provider - Search provider ('brave' or 'serper')
   * @returns Tenant API key plus its stable row id, or undefined if not set
   */
  private async getTenantApiKey(
    tenantId: string,
    provider: 'brave' | 'serper'
  ): Promise<ActiveSearchCredential | undefined> {
    return tenantApiKeyService.findActiveSearchCredential(tenantId, provider)
  }

  /** Record one use for one provider egress without replacing its result or error on write failure. */
  private async runSearchProviderAttempt<T>(
    tenantId: string,
    provider: 'brave' | 'serper',
    credentialId: string | null,
    attempt: () => Promise<T>
  ): Promise<T> {
    try {
      return await attempt()
    } finally {
      if (credentialId) {
        try {
          await tenantApiKeyService.updateLastUsed(tenantId, credentialId)
        } catch {
          console.warn(`Failed to record ${provider} search credential use`)
        }
      }
    }
  }

  /**
   * Perform web search using the specified provider or the tenant's persisted policy.
   *
   * @param params - Search parameters
   * @param context - Verified tenant context for this request or job
   * @returns Search results with metadata
   * @throws SearchError if all providers fail
   */
  async search(
    params: UnifiedSearchParams,
    context: SearchExecutionContext
  ): Promise<SearchResponse> {
    const tenantId = this.requireTenantId(context)
    let effectivePolicy: EffectiveTenantSearchPolicy | null = null
    if (!params.provider) {
      try {
        effectivePolicy = await this.settingsResolver.resolveSearchPolicy(tenantId)
      } catch {
        throw this.readinessError('undetermined')
      }
    }
    const {
      query,
      provider = effectivePolicy?.provider ?? 'auto',
      limit = 10,
      offset = 0,
      country,
      language,
      freshness,
    } = params

    // Validate input
    if (!query || query.trim().length === 0) {
      throw new SearchError('Query parameter is required')
    }

    if (provider !== 'auto' && provider !== 'brave' && provider !== 'serper') {
      throw new SearchError('Unknown search selection.')
    }

    await this.assertReadyForEgress(provider, context)

    // 'auto' mode: try providers in order until one succeeds
    if (provider === 'auto') {
      return this.searchWithAutoFallback(
        {
          query,
          limit,
          offset,
          country,
          language,
          freshness,
        },
        context
      )
    }

    // Locale is resolved once, after provider readiness, and applies to both passes.
    try {
      const locale = await this.resolveSearchLocale({ country, language }, context)
      const searchPass = async (passCountry: string | null): Promise<SearchResponse> => {
        if (provider === 'brave') return this.searchWithBrave({ query, count: limit, offset,
          country: passCountry ?? 'ALL', search_lang: locale.language, ui_lang: locale.ui_language,
          freshness: this.convertFreshnessToBrave(freshness) }, tenantId)
        return this.searchWithSerper({ query, num: limit, gl: passCountry?.toLowerCase() ?? null,
          hl: locale.language, tbs: this.convertFreshnessToTbs(freshness) }, tenantId)
      }
      const first = await searchPass(locale.country)
      const response: SearchResponse = { ...first, locale,
        results: first.results.map(result => ({ ...result, search_scope: 'country', search_country: locale.country })),
        search_passes: [{ scope: 'country', country: locale.country, language: locale.language,
          ui_language: locale.ui_language, result_count: first.results.length }],
      }
      if (first.results.length < 3) {
        try {
          const global = await searchPass(null)
          const { results: _globalResults, ...globalMetadata } = global
          response.results.push(...global.results.map(result => ({ ...result,
            search_scope: 'global' as const, search_country: null })))
          response.search_passes!.push({ ...globalMetadata, scope: 'global', country: null, language: locale.language,
            ui_language: locale.ui_language, result_count: global.results.length })
        } catch (error) {
          // Keep the already-read country results and make the failed wider pass explicit.
          response.search_passes!.push({ scope: 'global', country: null, language: locale.language,
            ui_language: locale.ui_language, result_count: 0,
            error: error instanceof SearchError ? error.code : 'SEARCH_FAILED' })
        }
      }
      return response
    } catch (error) {
      if (error instanceof SearchError) throw error
      throw new SearchError('Public web search failed.', provider, error instanceof Error ? error : undefined, 'SEARCH_FAILED')
    }
  }

  /** One authority for caller -> workspace -> profile -> last-resort search locale. */
  async resolveSearchLocale(
    requested: Pick<UnifiedSearchParams, 'country' | 'language'>,
    context: SearchExecutionContext,
    db?: Kysely<Database>
  ): Promise<ResolvedSearchLocale> {
    const tenantId = this.requireTenantId(context)
    const countryCode = (value: unknown) => typeof value === 'string' && /^[a-z]{2}$/i.test(value.trim())
      ? value.trim().toUpperCase() : undefined
    const languageCode = (value: unknown) => {
      if (typeof value !== 'string' || !value.trim()) return undefined
      try { return new Intl.Locale(value.trim()).language } catch { return undefined }
    }
    const callerCountry = countryCode(requested.country), callerLanguage = languageCode(requested.language)
    if ((requested.country?.trim() && !callerCountry) || (requested.language?.trim() && !callerLanguage)) {
      throw new SearchError('Invalid search country or language.')
    }
    const workspace = callerCountry && callerLanguage ? null
      : await (db ? new TenantSettingsService(db) : tenantSettingsService)
        .getSetting<SearchLocaleSetting>(tenantId, SEARCH_LOCALE_SETTING_KEY)
    const workspaceCountry = countryCode(workspace?.country), workspaceLanguage = languageCode(workspace?.language)
    const profile = context.userId && (!callerCountry && !workspaceCountry || !callerLanguage && !workspaceLanguage)
      ? await (db ?? getDatabase()).selectFrom('user_profiles').select('language')
        .where('tenant_id', '=', tenantId).where('user_id', '=', context.userId).executeTakeFirst() : null
    let profileCountry: string | undefined
    try { profileCountry = profile?.language ? countryCode(new Intl.Locale(profile.language).region) : undefined } catch { /* absent locale */ }
    const country = callerCountry ?? workspaceCountry ?? profileCountry ?? 'US'
    const language = callerLanguage ?? workspaceLanguage ?? languageCode(profile?.language) ?? 'en'
    return { country, language, ui_language: braveUiLanguage(language, country),
      country_source: callerCountry ? 'caller' : workspaceCountry ? 'workspace' : profileCountry ? 'profile' : 'default',
      language_source: callerLanguage ? 'caller' : workspaceLanguage ? 'workspace' : languageCode(profile?.language) ? 'profile' : 'default' }
  }

  /**
   * Search using Brave Search API
   */
  private async searchWithBrave(
    params: BraveSearchParams,
    tenantId: string
  ): Promise<SearchResponse> {
    let braveService = this.braveService
    const credential = await this.getTenantApiKey(tenantId, 'brave')
    if (credential) {
      braveService = new BraveSearchService(credential.apiKey, { allowEnvironmentFallback: false })
    }

    if (!braveService.isConfigured()) {
      throw new SearchError('Brave Search provider not available', 'brave')
    }

    try {
      const result = await this.runSearchProviderAttempt(
        tenantId,
        'brave',
        credential?.id ?? null,
        () => braveService.webSearch(params)
      )

      return {
        results: result.results,
        provider: 'brave',
        queryTime: result.queryTime,
      }
    } catch (error) {
      if (error instanceof BraveSearchError) {
        throw new SearchError(error.message, 'brave', error)
      }
      throw error
    }
  }

  /**
   * Search using Serper API
   */
  private async searchWithSerper(
    params: SerperSearchParams,
    tenantId: string
  ): Promise<SearchResponse> {
    let serperService = this.serperService
    const credential = await this.getTenantApiKey(tenantId, 'serper')
    if (credential) {
      serperService = new SerperSearchService(credential.apiKey, { allowEnvironmentFallback: false })
    }

    if (!serperService.isConfigured()) {
      throw new SearchError('Serper provider not available', 'serper')
    }

    try {
      const result = await this.runSearchProviderAttempt(
        tenantId,
        'serper',
        credential?.id ?? null,
        () => serperService.webSearch(params)
      )

      return {
        results: result.results,
        provider: 'serper',
        knowledgeGraph: result.knowledgeGraph,
        answerBox: result.answerBox,
        peopleAlsoAsk: result.peopleAlsoAsk,
      }
    } catch (error) {
      if (error instanceof SerperSearchError) {
        throw new SearchError(error.message, 'serper', error)
      }
      throw error
    }
  }

  /**
   * Search with automatic fallback to next provider if current fails
   */
  private async searchWithAutoFallback(
    params: Omit<UnifiedSearchParams, 'provider'>,
    context: SearchExecutionContext
  ): Promise<SearchResponse> {
    const errors: Array<{ provider: SearchProvider; error: Error }> = []

    for (const provider of AUTO_PROVIDER_ORDER) {
      let configured: boolean
      try {
        configured = await this.isProviderConfigured(provider, context)
      } catch {
        throw this.readinessError('undetermined')
      }
      if (!configured) {
        errors.push({
          provider,
          error: new Error(`${provider} API key is not configured`),
        })
        continue
      }

      try {
        return await this.search(
          {
            ...params,
            provider,
          },
          context
        )
      } catch (error) {
        if (
          error instanceof SearchError &&
          (error.code === 'SEARCH_READINESS_UNDETERMINED' || error.code === 'SEARCH_UNAVAILABLE')
        ) {
          throw error
        }
        console.warn(`Search with ${provider} failed, trying next provider:`, error)
        errors.push({
          provider,
          error: error instanceof Error ? error : new Error(String(error)),
        })
      }
    }

    // All providers failed
    const providerFailure = errors.find(({ error }) =>
      error instanceof SearchError && error.originalError instanceof BraveSearchError &&
      error.originalError.provider_failure !== null
    )
    if (providerFailure?.error instanceof SearchError) throw providerFailure.error
    throw new SearchError('Public web search failed.', 'auto', errors.at(-1)?.error, 'SEARCH_FAILED')
  }

  /**
   * Convert a freshness request into Brave's own token, whichever vocabulary it arrived in.
   *
   * This existed only as an inline pass-through that forwarded `p|pw|pm|py` and dropped everything
   * else. Every model-facing schema emits `d|w|m|y` (`schemas.ts` web_search and the
   * `sara.web.research` broker shape), so the pass-through matched nothing the model could send
   * and the filter was silently discarded on EVERY search from chat — while `auto` tries Brave
   * first, making it the default path. "Was gab es diese Woche" came back unfiltered and there was
   * nothing in the result to say so. Serper never had the bug; `convertFreshnessToTbs` already
   * accepted both vocabularies, which is what made the asymmetry invisible.
   */
  private convertFreshnessToBrave(
    freshness?: 'p' | 'pw' | 'pm' | 'py' | 'd' | 'w' | 'm' | 'y'
  ): 'pd' | 'pw' | 'pm' | 'py' | undefined {
    if (!freshness) return undefined
    const mapping: Record<string, 'pd' | 'pw' | 'pm' | 'py'> = {
      // `p` is the legacy spelling the HTTP route still accepts; Brave documents `pd`.
      p: 'pd',
      pw: 'pw',
      pm: 'pm',
      py: 'py',
      d: 'pd',
      w: 'pw',
      m: 'pm',
      y: 'py',
    }
    return mapping[freshness]
  }

  /**
   * Convert freshness parameter to Serper tbs format
   */
  private convertFreshnessToTbs(
    freshness?: 'p' | 'pw' | 'pm' | 'py' | 'd' | 'w' | 'm' | 'y'
  ): string | undefined {
    if (!freshness) return undefined

    // Brave format to Serper format
    const mapping: Record<string, string> = {
      p: 'qdr:d', // past day
      pw: 'qdr:w', // past week
      pm: 'qdr:m', // past month
      py: 'qdr:y', // past year
      d: 'qdr:d',
      w: 'qdr:w',
      m: 'qdr:m',
      y: 'qdr:y',
    }

    return mapping[freshness]
  }

  async resolveTenantPolicy(tenantId: string): Promise<EffectiveTenantSearchPolicy> {
    return this.settingsResolver.resolveSearchPolicy(tenantId)
  }

  /**
   * Get available providers
   */
  async getAvailableProviders(context: SearchExecutionContext): Promise<SearchProvider[]> {
    const readiness = await this.getProviderReadiness(context)
    if (readiness.probe_status === 'undetermined') throw this.readinessError('undetermined')
    return [...readiness.providers]
  }

  async getProviderReadiness(context: SearchExecutionContext): Promise<SearchProviderReadiness> {
    this.requireTenantId(context)
    try {
      const providers: ConfiguredSearchProvider[] = []
      if (await this.isProviderConfigured('brave', context)) providers.push('brave')
      if (await this.isProviderConfigured('serper', context)) providers.push('serper')
      return {
        probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
        label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
        probe_status: 'determined',
        providers,
      }
    } catch {
      return {
        probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
        label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
        probe_status: 'undetermined',
        providers: null,
      }
    }
  }

  async isProviderConfigured(
    provider: 'brave' | 'serper',
    context: SearchExecutionContext
  ): Promise<boolean> {
    return Boolean(await this.getTenantApiKey(this.requireTenantId(context), provider))
  }

  /**
   * Test connection to a specific provider
   */
  async testProvider(provider: SearchProvider, context: SearchExecutionContext): Promise<boolean> {
    try {
      const tenantId = this.requireTenantId(context)
      if (provider === 'brave') {
        let braveService = this.braveService
        const credential = await this.getTenantApiKey(tenantId, 'brave')
        if (credential) {
          braveService = new BraveSearchService(credential.apiKey, { allowEnvironmentFallback: false })
        }
        if (braveService.isConfigured()) {
          return await braveService.testConnection()
        }
      }

      if (provider === 'serper') {
        let serperService = this.serperService
        const credential = await this.getTenantApiKey(tenantId, 'serper')
        if (credential) {
          serperService = new SerperSearchService(credential.apiKey, { allowEnvironmentFallback: false })
        }
        if (serperService.isConfigured()) {
          return await serperService.testConnection()
        }
      }

      return false
    } catch (error) {
      console.error(`Provider ${provider} test failed:`, error)
      return false
    }
  }

  /**
   * Test all available providers
   */
  async testAllProviders(
    context: SearchExecutionContext
  ): Promise<Record<SearchProvider, boolean>> {
    const results: Record<string, boolean> = {}
    this.requireTenantId(context)

    if (await this.isProviderConfigured('brave', context)) {
      results.brave = await this.testProvider('brave', context)
    }

    if (await this.isProviderConfigured('serper', context)) {
      results.serper = await this.testProvider('serper', context)
    }

    return results as Record<SearchProvider, boolean>
  }

  private requireTenantId(context: SearchExecutionContext): string {
    const tenantId = context?.tenantId?.trim()
    if (!tenantId) {
      throw new SearchError('Verified tenant context is required for search')
    }
    return tenantId
  }

  private async assertReadyForEgress(
    provider: SearchProvider,
    context: SearchExecutionContext
  ): Promise<void> {
    const readiness = await this.getProviderReadiness(context)
    if (readiness.probe_status === 'undetermined') throw this.readinessError('undetermined')
    if (
      readiness.providers.length === 0 ||
      (provider !== 'auto' && !readiness.providers.includes(provider))
    ) {
      throw this.readinessError('unavailable')
    }
  }

  private readinessError(pole: 'undetermined' | 'unavailable'): SearchError {
    return pole === 'undetermined'
      ? new SearchError(
          'Public web search availability could not be verified.',
          undefined,
          undefined,
          'SEARCH_READINESS_UNDETERMINED'
        )
      : new SearchError(
          'Public web search is unavailable.',
          undefined,
          undefined,
          'SEARCH_UNAVAILABLE'
        )
  }
}

// Export singleton instance
export const searchService = new SearchService()
