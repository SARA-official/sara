/**
 * Semantic Search API Client
 *
 * Provides methods for semantic search and knowledge fragment management.
 */

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

export interface KnowledgeFragment {
  id: string
  scope: 'global' | 'contact' | 'project' | 'interaction'
  reference_id?: string
  content: string
  importance_score: number
  source: 'doc' | 'ai_proposal' | 'manual'
  usage_count: number
  created_at: string
  updated_at: string
}

export interface SearchResult {
  fragment: KnowledgeFragment
  similarity: number
}

export interface SemanticSearchParams {
  query: string
  limit?: number
  threshold?: number
  scope?: 'global' | 'contact' | 'project' | 'interaction'
  reference_id?: string
  boost_importance?: boolean
}

/**
 * Perform semantic search
 */
export async function semanticSearch(params: SemanticSearchParams): Promise<{
  results: SearchResult[]
  total: number
}> {
  const query = new URLSearchParams()
  query.append('query', params.query)
  if (params.limit) query.append('limit', params.limit.toString())
  if (params.threshold) query.append('threshold', params.threshold.toString())
  if (params.scope) query.append('scope', params.scope)
  if (params.reference_id) query.append('reference_id', params.reference_id)
  if (params.boost_importance !== undefined)
    query.append('boost_importance', params.boost_importance.toString())

  const response = await fetch(`${getApiBaseUrl()}/api/search/semantic?${query.toString()}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to perform semantic search: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Get knowledge fragments
 */
export async function getKnowledgeFragments(): Promise<KnowledgeFragment[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/search/semantic/fragments`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch knowledge fragments: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Create knowledge fragment
 */
export async function createFragment(data: {
  scope: 'global' | 'contact' | 'project' | 'interaction'
  reference_id?: string
  content: string
  importance_score?: number
  source?: 'doc' | 'ai_proposal' | 'manual'
}): Promise<KnowledgeFragment> {
  const response = await fetch(`${getApiBaseUrl()}/api/search/semantic/fragment`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(data),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(errorData.error?.message || `Failed to create fragment: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Update knowledge fragment
 */
export async function updateFragment(
  id: string,
  data: {
    content?: string
    importance_score?: number
  }
): Promise<KnowledgeFragment> {
  const response = await fetch(`${getApiBaseUrl()}/api/search/semantic/fragment/${id}`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(data),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(errorData.error?.message || `Failed to update fragment: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Delete knowledge fragment
 */
export async function deleteFragment(id: string): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/api/search/semantic/fragment/${id}`, {
    method: 'DELETE',
    headers: await getAuthHeaders(),
  })

  if (!response.ok && response.status !== 204) {
    throw new Error(`Failed to delete fragment: ${response.statusText}`)
  }
}

/**
 * Get search statistics
 */
export async function getFragmentStats(): Promise<{
  total_fragments: number
  fragments_by_scope: Record<string, number>
  total_searches: number
}> {
  const response = await fetch(`${getApiBaseUrl()}/api/search/semantic/stats`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch stats: ${response.statusText}`)
  }

  return response.json()
}
