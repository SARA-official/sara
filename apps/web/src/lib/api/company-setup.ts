import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type CompanySetupLookback = '3_months' | '6_months' | '12_months' | 'all' | 'custom'
export type CompanySetupState = 'none' | 'queued' | 'running' | 'completed' | 'failed'

export interface CompanySetupStatus {
  state: CompanySetupState
  run: null | {
    task_id: string
    result_id: string
    task_status: string
    started_at: string
    pages_read: number | null
    urls_observed: number
    started_by_user_id: string
    lookback: { kind: CompanySetupLookback; start_date: string | null }
    selected_sources: Array<'web' | 'email' | 'asset' | 'note'>
    source_progress: Record<
      'web' | 'email' | 'asset' | 'note',
      {
        trusted_observation_count: number
        processed: number
        total: number | null
        cursor: string | null
        complete: boolean
        coverage_quality: 'complete' | 'partial' | 'unknown'
        reason_codes: string[]
      }
    >
    applied_profile_findings: Array<{
      field: 'address' | 'phone' | 'logo'
      source: {
        kind: 'web' | 'email' | 'asset' | 'note'
        id?: string | null
        url?: string | null
        label?: string | null
      }
      entity_id: string | null
      current_fingerprint: string | null
      applied_at: string
    }>
    filled_fields: CompanySetupFilledField[]
    failure_code:
      | null
      | 'COMPANY_SETUP_CANCELLED'
      | 'COMPANY_SETUP_AGENT_FAILED'
      | 'COMPANY_SETUP_NO_FINAL_SUBMISSION'
      | 'COMPANY_SETUP_STALLED'
      | 'COMPANY_SETUP_FAILED'
    failure_reason: string | null
    updated_at: string
  }
  summary: {
    fields_filled: number
    rows_to_review: number
    proposals: number
    suggestions_total: number
  }
}

export type CompanySetupField =
  | 'name'
  | 'website'
  | 'industry'
  | 'size'
  | 'address'
  | 'phone'
  | 'logo'

export interface CompanySetupFilledField {
  field: CompanySetupField
  value: string
  previous_value: null
  source_url: string | null
  applied_at: string
  undone_at: string | null
  can_undo: boolean
}

export interface CompanySetupSuggestion {
  id: string
  field: CompanySetupField
  current_value: string | null
  proposed_value: string | null
  review_available: boolean
  confidence_score: number
  status: 'pending' | 'accepted' | 'rejected' | 'expired'
  source: {
    kind: 'web' | 'email' | 'asset' | 'note'
    available: boolean
    label: string | null
    url: string | null
  }
  decided_by: string | null
  decided_at: string | null
  created_at: string
}

export class CompanySetupApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'CompanySetupApiError'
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
    throw new CompanySetupApiError(
      payload.error?.message ?? response.statusText,
      payload.error?.code ?? 'COMPANY_SETUP_FAILED',
      response.status
    )
  }
  return response.json() as Promise<T>
}

export function getCompanySetup(
  companyId: string,
  options: { signal?: AbortSignal } = {}
): Promise<CompanySetupStatus> {
  return request(`/api/companies/${encodeURIComponent(companyId)}/setup`, { signal: options.signal })
}

export function startCompanySetup(companyId: string): Promise<CompanySetupStatus> {
  return request(`/api/companies/${companyId}/setup`, {
    method: 'POST',
    body: JSON.stringify({ lookback: '6_months' }),
  })
}

export function undoCompanySetupField(
  companyId: string,
  taskId: string,
  field: CompanySetupField
): Promise<{
  field: CompanySetupField
  undone_at: string
  filled_fields: CompanySetupFilledField[]
}> {
  return request(
    `/api/companies/${companyId}/setup/runs/${encodeURIComponent(taskId)}/filled-fields/${field}/undo`,
    { method: 'POST', body: JSON.stringify({}) }
  )
}

export function undoCompanySetupRun(
  companyId: string,
  taskId: string
): Promise<{
  undone: CompanySetupField[]
  skipped: Array<{ field: CompanySetupField; code: 'COMPANY_SETUP_UNDO_STALE' }>
  filled_fields: CompanySetupFilledField[]
}> {
  return request(`/api/companies/${companyId}/setup/runs/${encodeURIComponent(taskId)}/undo`, {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export function cancelCompanySetupRun(
  companyId: string,
  taskId: string
): Promise<{
  task_id: string
  state: CompanySetupState
  failure_code: string | null
  failure_reason: string | null
  cancelled: boolean
}> {
  return request(`/api/companies/${companyId}/setup/runs/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export async function getAllCompanySetupSuggestions(
  companyId: string,
  options: { signal?: AbortSignal } = {}
): Promise<CompanySetupSuggestion[]> {
  const items: CompanySetupSuggestion[] = []
  let page = 1
  let expectedTotal: number | null = null
  const seen = new Set<string>()
  while (true) {
    const result = await request<{
      items: CompanySetupSuggestion[]
      page_info: { page: number; page_size: number; total: number; has_next: boolean }
    }>(`/api/companies/${encodeURIComponent(companyId)}/setup/suggestions?page=${page}&page_size=25`, {
      signal: options.signal,
    })
    if (expectedTotal == null) expectedTotal = result.page_info.total
    if (expectedTotal !== result.page_info.total) {
      throw new CompanySetupApiError(
        'Company Setup suggestions changed while loading',
        'COMPANY_SETUP_LIST_CHANGED',
        409
      )
    }
    for (const item of result.items) {
      if (seen.has(item.id)) {
        throw new CompanySetupApiError(
          'Company Setup returned a duplicate suggestion',
          'COMPANY_SETUP_LIST_CHANGED',
          409
        )
      }
      seen.add(item.id)
      items.push(item)
    }
    if (!result.page_info.has_next) break
    page += 1
  }
  if (items.length !== expectedTotal) {
    throw new CompanySetupApiError(
      'Company Setup suggestions are incomplete',
      'COMPANY_SETUP_LIST_CHANGED',
      409
    )
  }
  return items
}

export function decideCompanySetupSuggestion(
  companyId: string,
  suggestionId: string,
  decision: 'accept' | 'reject'
) {
  return request<{ id: string; status: string; decided_at: string }>(
    `/api/companies/${companyId}/setup/suggestions/${suggestionId}/decision`,
    { method: 'POST', body: JSON.stringify({ decision }) }
  )
}
