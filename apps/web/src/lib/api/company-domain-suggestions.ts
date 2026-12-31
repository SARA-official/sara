/**
 * Company suggestions from e-mail sender domains ("Domains, keine Firmen").
 */
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

export type CompanyDomainExclusionReason =
  | 'free_mail'
  | 'own_domain'
  | 'existing_company'
  | 'dismissed'
  | 'bulk_sender'

/** `replied`: only domains with at least one thread the owner answered. */
export type CompanyDomainSuggestionScope = 'replied' | 'all'

export interface CompanyDomainSuggestion {
  domain: string
  grouped_hosts: string[]
  grouped_host_count: number
  threads: number
  messages: number
  sender_addresses: number
  replied_threads: number
  automated_messages: number
  first_mail_at: string | null
  last_mail_at: string | null
  contacts: Array<{ id: string; name: string }>
  excluded_reason: CompanyDomainExclusionReason | null
}

export interface CompanyDomainSuggestionPage {
  items: CompanyDomainSuggestion[]
  total: number
  page: number
  page_size: number
  scope: CompanyDomainSuggestionScope
  scope_counts: { replied: number; all: number }
  sender_domains_total: number
  excluded: {
    total: number
    reasons: Array<{ reason: CompanyDomainExclusionReason; count: number }>
  }
  dismissed: Array<{ domain: string; dismissed_at: string }>
  dismissed_limit: number
  unparsed_sender_messages: number
  computed_at: string
}

export interface CompanyDomainAcceptResult {
  company_id: string
  domain: string
  created: boolean
  matched_contacts: number | null
  linked_contacts: number | null
  contact_link_failed: boolean
  setup_available: boolean
}

export class CompanyDomainSuggestionApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'CompanyDomainSuggestionApiError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: { message: response.statusText } }))
    throw new CompanyDomainSuggestionApiError(
      payload.error?.message ?? response.statusText,
      payload.error?.code ?? 'COMPANY_DOMAIN_SUGGESTIONS_FAILED',
      response.status
    )
  }
  return response.json() as Promise<T>
}

export function getCompanyDomainSuggestions(
  page = 1,
  pageSize = 25,
  scope: CompanyDomainSuggestionScope = 'replied'
): Promise<CompanyDomainSuggestionPage> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize), scope })
  return request(`/api/companies/domain-suggestions?${params.toString()}`)
}

function domainAction<T>(action: 'accept' | 'dismiss' | 'restore', domain: string): Promise<T> {
  return request(`/api/companies/domain-suggestions/${action}`, {
    method: 'POST',
    body: JSON.stringify({ domain }),
  })
}

export function acceptCompanyDomainSuggestion(domain: string): Promise<CompanyDomainAcceptResult> {
  return domainAction('accept', domain)
}

export function dismissCompanyDomainSuggestion(domain: string): Promise<{ domain: string }> {
  return domainAction('dismiss', domain)
}

export function restoreCompanyDomainSuggestion(domain: string): Promise<{ domain: string }> {
  return domainAction('restore', domain)
}
