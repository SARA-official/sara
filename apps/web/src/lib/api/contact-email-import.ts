import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export type ContactEmailImportCandidateStatus = 'pending' | 'accepted' | 'rejected' | 'merged'

export type ContactEmailImportSummary = {
  contacts: number
  emails: number
  threads: number
  unlinked_participant_emails: number
  candidates: {
    pending: number
    accepted: number
    rejected: number
    merged: number
  }
  threat_signals: {
    scanned_messages: number
    risky_messages: number
  }
  own_mailboxes: string[]
}

export type ContactEmailImportCandidate = {
  id: string
  tenant_id: string
  user_id: string
  email_norm: string
  display_name: string | null
  title_before: string | null
  first_name: string | null
  last_name: string | null
  title_after: string | null
  company_name: string | null
  domain: string | null
  thread_count: number
  message_count: number
  inbound_count: number
  outbound_count: number
  risk_count: number
  last_subject: string | null
  last_snippet: string | null
  last_email_message_id: string | null
  last_seen_at: string | null
  status: ContactEmailImportCandidateStatus
  suggested_contact_id: string | null
  name_quality?: {
    confidence: number
    requires_review: boolean
    source: string | null
  }
  created_at: string
  updated_at: string
}

export type ContactEmailImportCandidateList = {
  items: ContactEmailImportCandidate[]
  total: number
  page: number
  page_size: number
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...headers,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
    cache: 'no-store',
  })
  const text = await response.text()
  const payload = text ? JSON.parse(text) : null
  if (!response.ok) {
    const message =
      payload?.error?.message || payload?.error || payload?.message || response.statusText
    throw new Error(String(message))
  }
  return payload as T
}

export function getContactEmailImportSummary(): Promise<ContactEmailImportSummary> {
  return requestJson<ContactEmailImportSummary>('/api/contacts/import/email/summary')
}

export function generateContactEmailImportCandidates(limit: number) {
  return requestJson<{
    success: boolean
    requested_limit: number
    scanned_source_candidates: number
    created: number
    updated: number
    skipped_existing: number
    skipped_own_mailbox: number
    skipped_rejected: number
    skipped_system: number
    items: ContactEmailImportCandidate[]
  }>('/api/contacts/import/email/candidates/generate', {
    method: 'POST',
    body: JSON.stringify({ limit }),
  })
}

export function listContactEmailImportCandidates(options?: {
  page?: number
  pageSize?: number
  status?: ContactEmailImportCandidateStatus | 'all'
  search?: string
}): Promise<ContactEmailImportCandidateList> {
  const params = new URLSearchParams()
  params.set('page', String(options?.page ?? 1))
  params.set('page_size', String(options?.pageSize ?? 100))
  params.set('status', options?.status ?? 'pending')
  if (options?.search?.trim()) params.set('q', options.search.trim())
  return requestJson<ContactEmailImportCandidateList>(
    `/api/contacts/import/email/candidates?${params.toString()}`
  )
}

export function updateContactEmailImportCandidate(
  candidateId: string,
  input: {
    display_name?: string | null
    title_before?: string | null
    first_name?: string | null
    last_name?: string | null
    title_after?: string | null
  }
): Promise<{ success: boolean; item: ContactEmailImportCandidate }> {
  return requestJson(`/api/contacts/import/email/candidates/${candidateId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

export function acceptContactEmailImportCandidates(candidateIds: string[]) {
  return requestJson<{
    success: boolean
    requested_count: number
    accepted_count: number
    blocked_count: number
    error_count: number
    accepted: Array<Record<string, unknown>>
    blocked: Array<Record<string, unknown>>
    errors: Array<{ candidate_id: string; message: string }>
  }>('/api/contacts/import/email/candidates/accept', {
    method: 'POST',
    body: JSON.stringify({ candidate_ids: candidateIds }),
  })
}

export function rejectContactEmailImportCandidates(candidateIds: string[]) {
  return requestJson<{ success: boolean; rejected_count: number; candidate_ids: string[] }>(
    '/api/contacts/import/email/candidates/reject',
    {
      method: 'POST',
      body: JSON.stringify({ candidate_ids: candidateIds }),
    }
  )
}
