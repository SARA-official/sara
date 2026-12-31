/**
 * Proposals API Client
 */

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { getCurrentTenantId } from './current-tenant'

async function getTenantId(): Promise<string | null> {
  return getCurrentTenantId()
}

export type ProposalType =
  | 'draft_reply'
  | 'summary'
  | 'next_action'
  | 'email_draft'
  | 'action_plan'
  | 'response_strategy'

export type ProposalStatus =
  | 'draft'
  | 'proposed'
  | 'accepted'
  | 'rejected'
  | 'executed'
  | 'cancelled'

export interface Proposal {
  id: string
  interaction_id: string | null
  agent_id: string
  contact_id: string | null
  project_id: string | null
  company_id: string | null
  hat_id: string
  type: ProposalType
  status: ProposalStatus
  title: string
  summary: string | null
  original_text: string
  final_text: string | null
  actions: unknown[]
  plan: Record<string, unknown>
  source_automation_run_id: string | null
  auto_execute: boolean
  was_edited: boolean
  feedback_notes: string | null
  cost_tokens: number
  performance_metrics: any
  accepted_at: string | null
  decided_by_user_profile_id: string | null
  decided_by_name?: string | null
  decided_at: string | null
  executed_at: string | null
  tenant_id: string
  created_at: string
  updated_at: string
}

export interface CreateProposalInput {
  interaction_id?: string | null
  agent_id: string
  contact_id?: string
  project_id?: string
  company_id?: string
  hat_id?: string
  type: ProposalType
  status?: ProposalStatus
  title?: string
  summary?: string
  original_text: string
  actions?: unknown[]
  plan?: Record<string, unknown>
  source_automation_run_id?: string
  auto_execute?: boolean
  tenant_id?: string
  source_feature?:
    | 'contacts'
    | 'tasks'
    | 'mails'
    | 'calendar'
    | 'notes'
    | 'projects'
    | 'companies'
    | 'inbox'
    | 'chat'
  source_route?: string
  source_entity_type?: string
  source_entity_id?: string
  performance_metrics?: Record<string, unknown>
}

export interface UpdateProposalInput {
  title?: string
  summary?: string | null
  final_text?: string
  was_edited?: boolean
  feedback_notes?: string | null
  status?: ProposalStatus
  hat_id?: string
  actions?: unknown[]
  plan?: Record<string, unknown>
  auto_execute?: boolean
}

export interface ProposalFilters {
  tenant_id?: string
  contact_id?: string
  project_id?: string
  hat_id?: string
  status?: ProposalStatus
  type?: ProposalType
  agent_id?: string
  q?: string
  from?: string
  to?: string
  cursor?: string
}

export type CompanyProposalLinkSource = 'direct' | 'project' | 'contact'

export interface CompanyProposal extends Proposal {
  company_link_sources: CompanyProposalLinkSource[]
}

export interface CompanyProposalPage {
  items: CompanyProposal[]
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
  scope: {
    kind: 'direct_project_contact_relationships'
    company_id: string
    sources: CompanyProposalLinkSource[]
    direct_company_supported: true
  }
}

export interface CompanyProposalCollection {
  items: CompanyProposal[]
  total: number
  scope: CompanyProposalPage['scope']
}

async function requestProposalAction<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    // getAuthHeaders sets content-type: application/json, and Fastify rejects an empty JSON body
    // (FST_ERR_CTP_EMPTY_JSON_BODY), so body-less actions such as accept and execute send {}.
    body: JSON.stringify(body ?? {}),
  })

  if (!response.ok) {
    throw new Error(`Proposal action failed (${response.status}): ${response.statusText}`)
  }

  return response.json()
}

/**
 * Get all proposals with optional filters
 */
export async function getProposals(filters?: ProposalFilters): Promise<Proposal[]> {
  const tenantId = filters?.tenant_id || (await getTenantId())
  if (!tenantId) {
    throw new Error('Failed to fetch proposals: No tenant available')
  }

  const params = new URLSearchParams()
  params.set('tenant_id', tenantId)
  if (filters?.contact_id) params.set('contact_id', filters.contact_id)
  if (filters?.project_id) params.set('project_id', filters.project_id)
  if (filters?.hat_id) params.set('hat_id', filters.hat_id)
  if (filters?.status) params.set('status', filters.status)
  if (filters?.type) params.set('type', filters.type)
  if (filters?.agent_id) params.set('agent_id', filters.agent_id)
  if (filters?.q) params.set('q', filters.q)
  if (filters?.from) params.set('from', filters.from)
  if (filters?.to) params.set('to', filters.to)
  if (filters?.cursor) params.set('cursor', filters.cursor)

  const queryString = params.toString()
  const response = await fetch(`${getApiBaseUrl()}/api/proposals?${queryString}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch proposals: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Get every proposal associated with a company through canonical project/contact relationships.
 * The server paginates this view; this helper follows every page and verifies that no proposal is
 * silently lost or duplicated while the result changes.
 */
export async function getCompanyProposalPage(
  companyId: string,
  page = 1,
  pageSize = 100
): Promise<CompanyProposalPage> {
  const tenantId = await getTenantId()
  if (!tenantId) {
    throw new Error('Failed to fetch company proposals: No tenant available')
  }

  const params = new URLSearchParams({
    tenant_id: tenantId,
    company_id: companyId,
    page: String(page),
    page_size: String(pageSize),
  })
  const response = await fetch(`${getApiBaseUrl()}/api/proposals?${params.toString()}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch company proposals: ${response.statusText}`)
  }

  return response.json()
}

export async function getCompanyProposals(companyId: string): Promise<CompanyProposalCollection> {
  const pageSize = 100
  let page = 1
  let firstPage: CompanyProposalPage | null = null
  const items: CompanyProposal[] = []
  const ids = new Set<string>()

  while (true) {
    const current = await getCompanyProposalPage(companyId, page, pageSize)
    firstPage ??= current
    if (
      current.scope.company_id !== companyId ||
      current.page_info.page !== page ||
      current.page_info.total !== firstPage.page_info.total
    ) {
      throw new Error('Failed to fetch company proposals: The paged result changed while loading')
    }
    for (const proposal of current.items) {
      if (ids.has(proposal.id)) {
        throw new Error('Failed to fetch company proposals: The paged result contains duplicates')
      }
      ids.add(proposal.id)
      items.push(proposal)
    }
    if (!current.page_info.has_next_page) break
    page += 1
  }

  if (!firstPage || items.length !== firstPage.page_info.total) {
    throw new Error('Failed to fetch company proposals: The complete result was not available')
  }

  return {
    items,
    total: firstPage.page_info.total,
    scope: firstPage.scope,
  }
}

/**
 * Get a single proposal by ID
 */
export async function getProposalById(id: string): Promise<Proposal> {
  const response = await fetch(`${getApiBaseUrl()}/api/proposals/${id}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch proposal: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Create a new proposal
 */
export async function createProposal(input: CreateProposalInput): Promise<Proposal> {
  const tenantId = input.tenant_id || (await getTenantId())
  if (!tenantId) {
    throw new Error('Failed to create proposal: No tenant available')
  }

  const response = await fetch(`${getApiBaseUrl()}/api/proposals`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      ...input,
      tenant_id: tenantId,
    }),
  })

  if (!response.ok) {
    throw new Error(`Failed to create proposal: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Update an existing proposal
 */
export async function updateProposal(id: string, input: UpdateProposalInput): Promise<Proposal> {
  const response = await fetch(`${getApiBaseUrl()}/api/proposals/${id}`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    throw new Error(`Failed to update proposal: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Accept a proposal
 */
export async function acceptProposal(id: string): Promise<Proposal> {
  return requestProposalAction<Proposal>(`/api/proposals/${id}/accept`)
}

/**
 * Reject a proposal with reason
 */
export async function rejectProposal(id: string, reason: string): Promise<Proposal> {
  return requestProposalAction<Proposal>(`/api/proposals/${id}/reject`, { reason })
}

/**
 * Cancel a proposal
 */
export async function cancelProposal(id: string, reason?: string): Promise<Proposal> {
  return requestProposalAction<Proposal>(`/api/proposals/${id}/cancel`, {
    reason,
  })
}

/**
 * Execute a proposal
 */
export async function executeProposal(id: string): Promise<Proposal> {
  return requestProposalAction<Proposal>(`/api/proposals/${id}/execute`)
}

/**
 * Deprecated alias for execute.
 */
export async function sendProposal(id: string): Promise<Proposal> {
  return executeProposal(id)
}

/**
 * Deprecated alias for reject.
 */
export async function requestRevision(id: string, feedback: string): Promise<Proposal> {
  return rejectProposal(id, feedback)
}

/**
 * Add feedback to a proposal
 */
export async function addProposalFeedback(id: string, feedback: string): Promise<Proposal> {
  return requestProposalAction<Proposal>(`/api/proposals/${id}/feedback`, { feedback })
}

/**
 * Edit proposal text
 */
export async function editProposal(id: string, finalText: string): Promise<Proposal> {
  return updateProposal(id, {
    final_text: finalText,
    was_edited: true,
  })
}
