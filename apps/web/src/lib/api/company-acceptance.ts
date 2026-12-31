import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { assetsAPI } from './assets'
import { getContactCommunicationPage } from './contacts-communication'
import { notesApi } from './notes'

export type AcceptanceSubjectType = 'task' | 'deliverable'
export type AcceptanceDecisionKind = 'accepted' | 'rejected' | 'revoked'
export type AcceptanceEvidenceType = 'text' | 'email' | 'asset' | 'note'

export interface AcceptanceEvidence {
  id: string
  evidence_type: AcceptanceEvidenceType
  source_available: boolean
  text_value: string | null
  source_id: string | null
  created_at: string
  revoked_at: string | null
  revoke_reason: string | null
  created_by: { type: 'user' | 'agent'; id: string; name: string | null }
}

export interface AcceptanceDecision {
  id: string
  decision: AcceptanceDecisionKind
  reason: string | null
  actor: { type: 'user' | 'agent'; id: string; name: string | null }
  accepted_contact_id: string | null
  supersedes_decision_id: string | null
  decided_at: string
  evidence: AcceptanceEvidence[]
}

export interface AcceptanceSubject {
  subject_type: AcceptanceSubjectType
  subject_id: string
  title: string
  workflow_status: string
  due_at: string | null
  initiative_id: string | null
  acceptance_eligible: boolean
  latest_decision: AcceptanceDecision | null
  decision_history: AcceptanceDecision[]
}

export interface AcceptancePage {
  items: AcceptanceSubject[]
  summary: {
    deliverables_total: number
    deliverables_accepted: number
  }
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
}

export interface AcceptanceEvidenceCandidate {
  id: string
  evidence_type: Exclude<AcceptanceEvidenceType, 'text'>
  label: string | null
  detail: string | null
}

export interface AcceptanceEvidenceCandidates {
  items: AcceptanceEvidenceCandidate[]
  email_coverage: 'complete' | 'partial' | 'unknown'
}

export async function getCompanyAcceptanceEvidenceCandidates(
  companyId: string,
  contactIds: string[]
): Promise<AcceptanceEvidenceCandidates> {
  const items: AcceptanceEvidenceCandidate[] = []
  const seen = new Set<string>()
  let notePage = 1
  let expectedNotes: number | null = null
  while (true) {
    const page = await notesApi.listNotesPage({
      linked_entity_type: 'company',
      linked_entity_id: companyId,
      page: notePage,
      page_size: 100,
      sort_by: 'updated_at',
      sort_order: 'desc',
    })
    expectedNotes ??= page.page_info.total
    if (page.page_info.total !== expectedNotes) {
      throw new Error('Company note total changed while acceptance evidence was loading.')
    }
    for (const note of page.items) {
      const key = `note:${note.id}`
      if (seen.has(key)) throw new Error('A company note was repeated while loading evidence.')
      seen.add(key)
      items.push({
        id: note.id,
        evidence_type: 'note',
        label: note.title,
        detail: note.preview_text,
      })
    }
    if (!page.page_info.has_next_page) {
      if (seen.size < expectedNotes) {
        throw new Error('Company note loading ended before its complete result.')
      }
      break
    }
    notePage += 1
  }

  let documentCursor: string | undefined
  const documentCursors = new Set<string>()
  do {
    const page = await assetsAPI.listAssets({
      entity_type: 'company',
      entity_id: companyId,
      cursor: documentCursor,
      limit: 100,
    })
    for (const asset of page.items) {
      const key = `asset:${asset.id}`
      if (seen.has(key)) throw new Error('A company document was repeated while loading evidence.')
      seen.add(key)
      items.push({
        id: asset.id,
        evidence_type: 'asset',
        label: asset.title || asset.original_filename,
        detail: asset.original_filename,
      })
    }
    if (!page.next_cursor) break
    if (documentCursors.has(page.next_cursor)) {
      throw new Error('The company document cursor repeated while loading evidence.')
    }
    documentCursors.add(page.next_cursor)
    documentCursor = page.next_cursor
  } while (documentCursor)

  let emailCoverage: AcceptanceEvidenceCandidates['email_coverage'] = 'complete'
  for (const contactId of contactIds) {
    let cursor: string | undefined
    const cursors = new Set<string>()
    do {
      const page = await getContactCommunicationPage(contactId, {
        section: 'messages',
        perspective: 'personal',
        limit: 100,
        cursor,
      })
      const sourceQuality = page.coverage.sources.some((source) => source.quality === 'unknown')
        ? 'unknown'
        : page.coverage.sources.some((source) => source.quality === 'partial')
          ? 'partial'
          : 'complete'
      if (sourceQuality === 'unknown') emailCoverage = 'unknown'
      else if (sourceQuality === 'partial' && emailCoverage === 'complete') {
        emailCoverage = 'partial'
      }
      for (const message of page.data?.items ?? []) {
        const key = `email:${message.id}`
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          id: message.id,
          evidence_type: 'email',
          label: message.subject || null,
          detail: message.occurred_at,
        })
      }
      const next = page.data?.page_info.next_cursor ?? null
      if (!page.data?.page_info.has_more) break
      if (!next || cursors.has(next)) {
        throw new Error('The contact communication cursor did not provide a complete forward path.')
      }
      cursors.add(next)
      cursor = next
    } while (cursor)
  }

  return { items, email_coverage: emailCoverage }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json', ...init?.headers },
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const message =
      payload?.error?.message ?? payload?.error ?? `Request failed (${response.status})`
    throw Object.assign(new Error(message), { status: response.status })
  }
  return response.json()
}

export function getCompanyAcceptance(
  companyId: string,
  page = 1,
  pageSize = 25,
  options: { signal?: AbortSignal } = {}
): Promise<AcceptancePage> {
  const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) })
  return request(`/api/companies/${encodeURIComponent(companyId)}/acceptance?${query}`, {
    cache: 'no-store',
    signal: options.signal,
  })
}

export function createAcceptanceDecision(
  companyId: string,
  input: {
    subject_type: AcceptanceSubjectType
    subject_id: string
    decision: Exclude<AcceptanceDecisionKind, 'revoked'>
    reason?: string | null
    accepted_contact_id?: string | null
  }
): Promise<AcceptanceDecision> {
  return request(`/api/companies/${companyId}/acceptance/decisions`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function revokeAcceptanceDecision(
  companyId: string,
  decisionId: string,
  reason?: string | null
): Promise<AcceptanceDecision> {
  return request(`/api/companies/${companyId}/acceptance/decisions/${decisionId}/revoke`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}

export function addAcceptanceEvidence(
  companyId: string,
  decisionId: string,
  input: {
    evidence_type: AcceptanceEvidenceType
    text_value?: string | null
    source_id?: string | null
  }
): Promise<AcceptanceEvidence> {
  return request(`/api/companies/${companyId}/acceptance/decisions/${decisionId}/evidence`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function revokeAcceptanceEvidence(
  companyId: string,
  evidenceId: string,
  reason?: string | null
): Promise<AcceptanceEvidence> {
  return request(`/api/companies/${companyId}/acceptance/evidence/${evidenceId}/revoke`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  })
}
