import { assertProviderEgressEnvironmentAllowed } from './providerEgress'
import { decodeHtmlEntities } from '../utils/decodeHtmlEntities'
import { classifyProviderKeyIssue, type ProviderFailure, type ProviderFailureDetail } from '../ai-runtime/usage/providerKeyIssue'

// Provider enum, not a choice of search country/language. Mixed locales (e.g. en/AT) must
// not send an unsupported UI code and fail the entire otherwise valid search.
// https://api-dashboard.search.brave.com/api-reference/web/search/get
const BRAVE_UI_LOCALES = ['da-DK', 'de-AT', 'de-CH', 'de-DE', 'el-GR', 'en-AU', 'en-CA',
  'en-GB', 'en-ID', 'en-IN', 'en-MY', 'en-NZ', 'en-PH', 'en-US', 'en-ZA', 'es-AR', 'es-CL',
  'es-ES', 'es-MX', 'es-US', 'fi-FI', 'fr-BE', 'fr-CA', 'fr-CH', 'fr-FR', 'it-IT', 'ja-JP',
  'ko-KR', 'nl-BE', 'nl-NL', 'no-NO', 'pl-PL', 'pt-BR', 'ru-RU', 'sv-SE', 'tr-TR',
  'zh-CN', 'zh-HK', 'zh-TW']
export function braveUiLanguage(language: string, country: string): string {
  const exact = `${language}-${country}`
  if (BRAVE_UI_LOCALES.includes(exact)) return exact
  const maximal = new Intl.Locale(language).maximize()
  const usual = `${maximal.language}-${maximal.region}`
  return BRAVE_UI_LOCALES.find(locale => locale === usual) ??
    BRAVE_UI_LOCALES.find(locale => locale.startsWith(`${language}-`)) ?? 'en-US'
}

/**
 * Brave Search API Service
 *
 * Provides web search functionality using Brave Search API
 * Reference: https://api.search.brave.com/app/documentation
 */

/**
 * Search parameters for Brave Search API
 */
export interface BraveSearchParams {
  query: string
  count?: number
  offset?: number
  country?: string
  search_lang?: string
  ui_lang?: string
  /**
   * Brave's own time filter, in Brave's own vocabulary: past day, week, month, year.
   *
   * `pd`, not `p`. The earlier `'p'` was not a token Brave documents, and every model-facing
   * schema emits `d|w|m|y` instead — so the caller mapping had nothing to map and dropped the
   * filter (see `braveFreshness` in SearchService).
   */
  freshness?: 'pd' | 'pw' | 'pm' | 'py'
  safesearch?: 'strict' | 'moderate' | 'off'
  text_decorations?: boolean
}

/**
 * Standardized search result
 */
export interface SearchResult {
  title: string
  url: string
  snippet: string
  published?: string
  family_friendly?: boolean
}

/**
 * Brave Search API response structure
 */
interface BraveSearchResponse {
  web?: {
    results?: Array<{
      title: string
      url: string
      snippet?: string
      published?: string
      family_friendly?: boolean
      type?: string
    }>
  }
  query?: {
    original: string
    cleaned: string
  }
  search?: {
    query_time?: number
  }
}

/**
 * Error thrown when Brave Search API request fails
 */
export class BraveSearchError extends Error {
  readonly httpStatus: number | undefined
  readonly providerDetail: ProviderFailureDetail
  readonly provider_failure: ProviderFailure | null
  attempts = 1

  constructor(
    message: string,
    public statusCode?: number,
    public details?: any
  ) {
    super(message)
    this.name = 'BraveSearchError'
    this.httpStatus = statusCode
    const providerMessage = typeof details?.error === 'string' ? details.error : message
    let errorStatus: string | null = null
    try {
      const payload = JSON.parse(providerMessage)
      const code = payload?.error?.code ?? payload?.error?.status
      if (typeof code === 'string') errorStatus = code
    } catch {
      // Non-JSON responses still provide status and message evidence.
    }
    this.providerDetail = {
      errorStatus,
      message: providerMessage,
      retryAfterMs: details?.retryAfterMs ?? null,
    }
    const issue = classifyProviderKeyIssue({ httpStatus: statusCode, detail: this.providerDetail })
    const reasons = {
      PROVIDER_CREDENTIAL_INVALID: 'credentials', PROVIDER_QUOTA_EXHAUSTED: 'quota',
      PROVIDER_RATE_LIMITED: 'rate_limit', PROVIDER_BILLING_REQUIRED: 'billing',
    } as const
    const reason = statusCode === 422 && /SUBSCRIPTION_TOKEN_(INVALID|NOT_FOUND|EXPIRED)/i.test(errorStatus ?? '')
      ? 'credentials'
      : statusCode === 429 && /QUOTA_LIMITED|QUOTA_EXHAUSTED/i.test(errorStatus ?? '') ? 'quota'
      : issue ? reasons[issue.reason]
      : statusCode === 408 || details?.reason === 'timeout' ? 'timeout'
      : statusCode !== undefined && statusCode >= 500 ? 'unavailable'
      : details?.reason === 'connection' ? 'connection' : null
    if (reason === 'credentials' && statusCode === 422) this.httpStatus = 401
    if (reason === 'quota') this.providerDetail.errorStatus = 'INSUFFICIENT_QUOTA'
    this.provider_failure = reason ? { provider: 'brave', reason } : null
  }
}

/**
 * Brave Search Service
 *
 * Handles web search using Brave Search API
 */
export class BraveSearchService {
  private readonly apiKey: string
  private readonly baseURL = 'https://api.search.brave.com/res/v1/web/search'
  private readonly timeout = 10000 // 10 seconds

  constructor(apiKey?: string, _options?: { allowEnvironmentFallback?: boolean }) {
    this.apiKey = apiKey || ''
  }

  isConfigured(): boolean {
    return this.apiKey.trim().length > 0
  }

  /**
   * Perform web search using Brave Search API
   *
   * @param params - Search parameters
   * @returns Array of search results with query time
   * @throws BraveSearchError if the API request fails
   */
  async webSearch(params: BraveSearchParams): Promise<{
    results: SearchResult[]
    queryTime?: number
  }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.searchOnce(params)
      } catch (error) {
        if (!(error instanceof BraveSearchError)) throw error
        error.attempts = attempt
        if (!error.provider_failure || attempt === 2) throw error
        // Exactly one retry; a provider's long quota window must not stall the chat.
        const delay = Math.min(Math.max(error.providerDetail.retryAfterMs ?? 250, 0), 1000)
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  private async searchOnce(params: BraveSearchParams): Promise<{
    results: SearchResult[]
    queryTime?: number
  }> {
    console.log('[Brave Search] Using endpoint:', this.baseURL)
    // Check if API key is configured
    if (!this.isConfigured()) {
      throw new BraveSearchError('Brave Search API key is not configured')
    }

    const {
      query,
      count = 10,
      offset = 0,
      country = 'US',
      search_lang = 'en',
      ui_lang,
      freshness,
      safesearch = 'moderate',
      text_decorations = false,
    } = params

    // Validate input
    if (!query || query.trim().length === 0) {
      throw new BraveSearchError('Query parameter is required')
    }

    if (count < 1 || count > 20) {
      throw new BraveSearchError('Count must be between 1 and 20')
    }

    // Build query parameters
    const searchParams = new URLSearchParams({
      q: query.trim(),
      count: String(Math.min(count, 20)),
      offset: String(offset),
      country,
      search_lang,
      safesearch,
      text_decorations: String(text_decorations),
    })

    if (ui_lang) searchParams.set('ui_lang', ui_lang)

    if (freshness) {
      searchParams.append('freshness', freshness)
    }

    try {
      // Make API request
      assertProviderEgressEnvironmentAllowed()
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), this.timeout)

      let response: Response
      try {
        response = await fetch(`${this.baseURL}?${searchParams.toString()}`, {
          method: 'GET',
          headers: {
            'X-Subscription-Token': this.apiKey,
            Accept: 'application/json',
          },
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timeoutId)
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => '')
        const retryAfter = response.headers.get('retry-after')
        const retrySeconds = retryAfter === null ? NaN : Number(retryAfter)
        const retryDate = retryAfter === null ? NaN : Date.parse(retryAfter)
        const retryAfterMs = Number.isFinite(retrySeconds) && retrySeconds > 0
          ? Math.ceil(retrySeconds * 1000)
          : Number.isFinite(retryDate) ? Math.max(0, retryDate - Date.now()) : null
        throw new BraveSearchError('Brave Search request failed.', response.status, {
          error: errorText,
          retryAfterMs,
        })
      }

      // Parse response
      const responseText = await response.text()
      console.log(
        '[Brave Search] Raw response status:',
        response.status,
        'Headers:',
        Object.fromEntries(response.headers.entries())
      )

      let data: BraveSearchResponse
      try {
        data = JSON.parse(responseText)
      } catch {
        console.error(
          '[Brave Search] Failed to parse JSON. Response body:',
          responseText.substring(0, 500)
        )
        throw new BraveSearchError(
          `Invalid JSON response from Brave API. Status: ${response.status}. Response starts with: ${responseText.substring(0, 100)}`
        )
      }

      // Extract results
      const results: SearchResult[] = []

      if (data.web?.results && Array.isArray(data.web.results)) {
        for (const item of data.web.results) {
          if (item.title && item.url) {
            results.push({
              title: item.title,
              url: item.url,
              snippet: decodeHtmlEntities(item.snippet || ''),
              published: item.published,
              family_friendly: item.family_friendly,
            })
          }
        }
      }

      return {
        results,
        queryTime: data.search?.query_time,
      }
    } catch (error) {
      // Re-throw BraveSearchError
      if (error instanceof BraveSearchError) {
        throw error
      }

      // Handle fetch errors (network, timeout, etc.)
      if (error instanceof Error) {
        if (error.name === 'AbortError') {
          throw new BraveSearchError(`Request timeout after ${this.timeout}ms`, undefined, {
            originalError: error.message,
            reason: 'timeout',
          })
        }

        throw new BraveSearchError(`Failed to fetch search results: ${error.message}`, undefined, {
          originalError: error.message,
          reason: 'connection',
        })
      }

      throw new BraveSearchError('An unknown error occurred while performing search', undefined, {
        error,
      })
    }
  }

  /**
   * Test the API connection
   *
   * @returns true if the API key is valid
   */
  async testConnection(): Promise<boolean> {
    try {
      const result = await this.webSearch({
        query: 'test',
        count: 1,
      })
      return result.results.length > 0
    } catch (error) {
      console.error('Brave Search API connection test failed:', error)
      return false
    }
  }
}

// Export singleton instance
export const braveSearchService = new BraveSearchService()
