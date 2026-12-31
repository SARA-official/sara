import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export type CompanyNewsSourceKind = 'web' | 'communication'
export type CompanyNewsDisposition = 'saved' | 'not_relevant'

export interface CompanyNewsFinding {
  id: string
  source_kind: CompanyNewsSourceKind
  source_available: boolean
  source_key: string
  source_url: string | null
  source_message_id: string | null
  source_label: string | null
  source_published_at: string | null
  title: string
  summary: string
  relevance: 'relevant' | 'plan'
  provenance: Record<string, unknown>
  coverage: Record<string, unknown>
  disposition: CompanyNewsDisposition | null
  created_at: string
}

export interface CompanyNewsCoverage {
  available: boolean
  complete: boolean
  status?: 'unknown' | 'not_run_or_no_findings'
  reason?: string
}

export interface CompanyNewsFeed {
  items: CompanyNewsFinding[]
  stored_findings_access: { source_kind: 'web'; complete: boolean }
  source_coverage: {
    web: CompanyNewsCoverage
    communication: CompanyNewsCoverage
  }
}

export interface CompanyNewsWatchRule {
  id: string
  query_terms: string[]
  regions: string[]
  source_kinds: CompanyNewsSourceKind[]
  relevance_threshold: 'all' | 'relevant' | 'plan'
  schedule_cron: string
  schedule_timezone: string
  is_enabled: boolean
  enabled_at: string | null
  updated_at: string
}

interface CompanyNewsPage extends CompanyNewsFeed {
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next: boolean
  }
}

export class CompanyNewsApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'CompanyNewsApiError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...(await getAuthHeaders()),
      ...(init?.headers ?? {}),
    },
    cache: 'no-store',
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new CompanyNewsApiError(
      payload?.error?.message || response.statusText || 'Company news request failed',
      payload?.error?.code || 'COMPANY_NEWS_FAILED',
      response.status
    )
  }
  return response.json() as Promise<T>
}

export async function getAllCompanyNews(companyId: string): Promise<CompanyNewsFeed> {
  const items: CompanyNewsFinding[] = []
  const seen = new Set<string>()
  let expectedTotal: number | null = null
  let page = 1
  let finalPage: CompanyNewsPage | null = null

  while (true) {
    const result = await request<CompanyNewsPage>(
      `/api/companies/${encodeURIComponent(companyId)}/news?page=${page}&page_size=100`
    )
    if (result.page_info.page !== page) {
      throw new CompanyNewsApiError(
        'Company news paging changed',
        'COMPANY_NEWS_PAGING_CHANGED',
        409
      )
    }
    if (expectedTotal === null) expectedTotal = result.page_info.total
    if (expectedTotal !== result.page_info.total) {
      throw new CompanyNewsApiError(
        'Company news changed while loading',
        'COMPANY_NEWS_CHANGED',
        409
      )
    }
    for (const item of result.items) {
      if (seen.has(item.id)) {
        throw new CompanyNewsApiError(
          'Company news paging repeated an item',
          'COMPANY_NEWS_DUPLICATE',
          409
        )
      }
      seen.add(item.id)
      items.push(item)
    }
    finalPage = result
    if (!result.page_info.has_next) break
    if (result.items.length === 0) {
      throw new CompanyNewsApiError(
        'Company news paging did not advance',
        'COMPANY_NEWS_PAGING_STALLED',
        409
      )
    }
    page += 1
  }

  if (!finalPage || items.length !== expectedTotal) {
    throw new CompanyNewsApiError('Company news is incomplete', 'COMPANY_NEWS_INCOMPLETE', 409)
  }
  return {
    items,
    stored_findings_access: finalPage.stored_findings_access,
    source_coverage: finalPage.source_coverage,
  }
}

export async function getCompanyNewsWatchRule(
  companyId: string
): Promise<CompanyNewsWatchRule | null> {
  const result = await request<{ watch_rule: CompanyNewsWatchRule | null }>(
    `/api/companies/${encodeURIComponent(companyId)}/news/watch-rule`
  )
  return result.watch_rule
}

export function setCompanyNewsDisposition(
  companyId: string,
  findingId: string,
  state: CompanyNewsDisposition
): Promise<unknown> {
  return request(
    `/api/companies/${encodeURIComponent(companyId)}/news/${encodeURIComponent(findingId)}/disposition`,
    { method: 'PUT', body: JSON.stringify({ state }) }
  )
}

export function clearCompanyNewsDisposition(
  companyId: string,
  findingId: string
): Promise<{ removed: boolean }> {
  return request(
    `/api/companies/${encodeURIComponent(companyId)}/news/${encodeURIComponent(findingId)}/disposition`,
    { method: 'DELETE' }
  )
}
