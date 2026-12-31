import { assertProviderEgressEnvironmentAllowed } from './providerEgress'
import { decodeHtmlEntities } from '../utils/decodeHtmlEntities'

/**
 * Serper Search API Service
 *
 * Provides web search functionality using Serper.dev (Google Search API)
 * Reference: https://serper.dev/api-documentation
 */

/**
 * Search parameters for Serper API
 */
export interface SerperSearchParams {
  query: string
  type?: 'search' | 'images' | 'news' | 'videos'
  hl?: string // Language (e.g., 'en', 'de')
  gl?: string | null // null explicitly means no country bias; undefined keeps direct-call compatibility.
  // Country (e.g., 'us', 'de')
  num?: number // Number of results (default 10, max 100)
  page?: number // Page number (default 1)
  tbs?: string // Time-based search (e.g., 'qdr:d' for past day)
}

/**
 * Standardized search result (shared with BraveSearchService)
 */
export interface SearchResult {
  title: string
  url: string
  snippet: string
  content?: string // Full page content (Serper-only feature)
  published?: string
  family_friendly?: boolean
}

/**
 * Serper API response structure
 */
interface SerperSearchResponse {
  searchParameters?: {
    q: string
    type?: string
    hl?: string
    gl?: string
  }
  knowledgeGraph?: {
    name?: string
    description?: string
  }
  organic?: Array<{
    title: string
    link: string
    snippet: string
    content?: string // Full page content!
  }>
  peopleAlsoAsk?: Array<{
    question: string
    snippet: string
    link?: string
  }>
  answerBox?: {
    answer?: string
    snippet?: string
    title?: string
    link?: string
  }
  relatedSearches?: Array<{
    query: string
  }>
}

/**
 * Error thrown when Serper API request fails
 */
export class SerperSearchError extends Error {
  constructor(
    message: string,
    public statusCode?: number,
    public details?: any
  ) {
    super(message)
    this.name = 'SerperSearchError'
  }
}

/**
 * Serper Search Service
 *
 * Handles web search using Serper.dev API (Google Search results)
 */
export class SerperSearchService {
  private readonly apiKey: string
  private readonly baseURL = 'https://google.serper.dev/search'
  private readonly timeout = 10000 // 10 seconds

  constructor(apiKey?: string, _options?: { allowEnvironmentFallback?: boolean }) {
    this.apiKey = apiKey || ''
  }

  isConfigured(): boolean {
    return this.apiKey.trim().length > 0
  }

  /**
   * Perform web search using Serper API
   *
   * @param params - Search parameters
   * @returns Array of search results with additional metadata
   * @throws SerperSearchError if the API request fails
   */
  async webSearch(params: SerperSearchParams = {}): Promise<{
    results: SearchResult[]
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
  }> {
    // Check if API key is configured
    if (!this.isConfigured()) {
      throw new SerperSearchError('Serper API key is not configured')
    }

    const { query, type = 'search', hl = 'en', gl = 'us', num = 10, page = 1, tbs } = params

    // Validate input
    if (!query || query.trim().length === 0) {
      throw new SerperSearchError('Query parameter is required')
    }

    if (num < 1 || num > 100) {
      throw new SerperSearchError('Number of results must be between 1 and 100')
    }

    if (page < 1) {
      throw new SerperSearchError('Page number must be at least 1')
    }

    try {
      // Make API request
      assertProviderEgressEnvironmentAllowed()
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), this.timeout)

      const response = await fetch(this.baseURL, {
        method: 'POST',
        headers: {
          'X-API-KEY': this.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          q: query.trim(),
          type,
          hl,
          ...(gl ? { gl } : {}),
          num: Math.min(num, 100),
          page,
          ...(tbs && { tbs }),
        }),
        signal: controller.signal,
      })

      clearTimeout(timeoutId)

      // Check for HTTP errors
      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error')

        if (response.status === 401 || response.status === 403) {
          throw new SerperSearchError('Invalid Serper API key', response.status, {
            error: errorText,
          })
        }

        if (response.status === 429) {
          throw new SerperSearchError(
            'Rate limit exceeded. Please try again later.',
            response.status,
            { error: errorText }
          )
        }

        throw new SerperSearchError(
          `Serper API error: ${response.status} ${response.statusText}`,
          response.status,
          { error: errorText }
        )
      }

      // Parse response
      const data: SerperSearchResponse = await response.json()

      // Extract organic results
      const results: SearchResult[] = []

      if (data.organic && Array.isArray(data.organic)) {
        for (const item of data.organic) {
          if (item.title && item.link) {
            results.push({
              title: item.title,
              url: item.link,
              snippet: decodeHtmlEntities(item.snippet || ''),
              content: item.content, // Full page content (Serper exclusive!)
            })
          }
        }
      }

      return {
        results,
        knowledgeGraph: data.knowledgeGraph,
        answerBox: data.answerBox,
        peopleAlsoAsk: data.peopleAlsoAsk,
      }
    } catch (error) {
      // Re-throw SerperSearchError
      if (error instanceof SerperSearchError) {
        throw error
      }

      // Handle fetch errors (network, timeout, etc.)
      if (error instanceof Error) {
        if (error.name === 'AbortError') {
          throw new SerperSearchError(`Request timeout after ${this.timeout}ms`, undefined, {
            originalError: error.message,
          })
        }

        throw new SerperSearchError(`Failed to fetch search results: ${error.message}`, undefined, {
          originalError: error.message,
        })
      }

      throw new SerperSearchError('An unknown error occurred while performing search', undefined, {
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
        num: 1,
      })
      return result.results.length > 0
    } catch (error) {
      console.error('Serper API connection test failed:', error)
      return false
    }
  }
}

// Export singleton instance
export const serperSearchService = new SerperSearchService()
