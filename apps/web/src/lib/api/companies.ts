/**
 * Companies API Client
 *
 * Provides methods for interacting with the companies API.
 * Supports CRUD operations for company management.
 */

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { contactsV2Failure } from './contacts'
import { getCurrentTenantId } from './current-tenant'
import type { CompanyProfile } from './company-profile'

export async function getTenantId(): Promise<string | null> {
  return getCurrentTenantId()
}

// Company interfaces matching backend
export interface Company {
  id: string
  tenant_id: string
  name: string
  is_active: boolean
  website?: string | null
  domain?: string | null
  industry?: string | null
  primary_address_locality?: string | null
  size?: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  deleted_by: string | null
  purge_at: string | null
  contact_count?: number
  contact_preview?: CompanyContactPreview[]
  project_count?: number
  project_preview?: CompanyProjectPreview[]
  open_task_count?: number
  open_task_preview?: CompanyTaskPreview[]
  mail_quality?: 'complete' | 'partial' | 'unknown'
  mail_coverage_since?: string | null
  mail_coverage_reason?: string | null
  last_email_at?: string | null
  last_email_direction?: 'inbound' | 'outbound' | null
  label_ids?: string[]
  is_favourite?: boolean
  favourite_version?: number
}

export interface CompanyContactPreview {
  id: string
  first_name: string
  last_name: string
}

export interface CompanyProjectPreview {
  id: string
  name: string
  status: string
}

export interface CompanyTaskPreview {
  id: string
  title: string
  status: string
}

export interface CompanyListProjection extends Company {
  primary_address_locality: string | null
  contact_count: number
  contact_preview: CompanyContactPreview[]
  project_count: number
  project_preview: CompanyProjectPreview[]
  open_task_count: number
  open_task_preview: CompanyTaskPreview[]
  label_ids: string[]
  is_favourite: boolean
  favourite_version: number
}

export interface CompanyFavourite {
  is_favourite: boolean
  record_version: number
}

export type CompanyRelationshipType = 'customer' | 'supplier' | 'partner' | 'private' | 'unclear'
export type CompanyOrganisationKind =
  | 'company'
  | 'association'
  | 'political_party'
  | 'public_authority'
  | 'foundation'
  | 'other'

export interface CompanyClassification {
  relationship_type: CompanyRelationshipType | null
  organisation_kind: CompanyOrganisationKind | null
  version: string | null
}

export type CompanyClassificationHistoryValues = Partial<{
  relationship_type: CompanyRelationshipType | null
  organisation_kind: CompanyOrganisationKind | null
}>

export interface CompanyClassificationHistoryEntry {
  id: string
  before: CompanyClassificationHistoryValues
  after: CompanyClassificationHistoryValues
  actor_type: 'user' | 'ai_employee' | 'system'
  actor_id: string
  source: string
  created_at: string
}

export interface CompanyClassificationHistoryPage {
  items: CompanyClassificationHistoryEntry[]
  page: number
  page_size: number
  has_more: boolean
}

export const COMPANY_CLASSIFICATION_HISTORY_PAGE_SIZE = 25

export class CompanyListReadError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'CompanyListReadError'
  }
}

interface CompanyListMailCoverage {
  quality: 'complete' | 'partial' | 'unknown'
  since: string | null
  reason_code: string | null
}

export interface CompanyListProjectionPage {
  items: CompanyListProjection[]
  mail_coverage?: CompanyListMailCoverage
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
}

export interface CompanyTrashPage {
  items: Company[]
  page_info: CompanyListProjectionPage['page_info']
}

export interface CompanyMasterPlan {
  company_id: string
  state: 'none' | 'active' | 'trashed' | 'unavailable'
  note: null | {
    id: string
    title: string
    deleted_at: string | null
    current_asset_version_id: string | null
    current_version_number: number | null
    version_count: number
    updated_at: string
    last_saved_at: string | null
    last_saved_by: {
      kind: 'user' | 'agent' | 'unknown'
      id: string | null
      name: string | null
    }
  }
}

export interface CompanyContact {
  id: string
  first_name: string
  last_name: string
  email: string | null
  phone: string | null
  role_title: string | null
  department: string | null
  is_primary: boolean
}

export interface CompanyProject {
  id: string
  name: string
  status: string
  priority: string
  goal: string | null
  description: string | null
  created_at: string
  updated_at: string
}

export interface CompanyTask {
  id: string
  title: string
  status: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'
  priority: 'low' | 'medium' | 'high' | 'urgent'
  due_date: string | null
  created_at: string
  project_id: string | null
  company_id: string | null
}

export interface CompanyLabel {
  id: string
  name: string
  color_key: string
  sort_order: number
  archived_at: string | null
  version: number
}

export interface CompanyLabelsRead {
  items: CompanyLabel[]
  can_write: boolean
}

export interface CompanyCanonicalPlanGoal {
  id: string
  initiative_id: string
  title: string
  status: string
  priority: number | null
  start_date: string | null
  end_date: string | null
  metric_id: string
  target_value: number | string
  current_value: number | string | null
  metric_key: string | null
  metric_label: string | null
  metric_unit: string | null
  mission_title: string | null
  mission_statement: string | null
  mission_next_move: string | null
}

export interface CompanyCanonicalPlanDeliverable {
  id: string
  initiative_id: string
  title: string
  description: string | null
  status: string
  due_date: string | null
  owner_person_id: string | null
  owner_agent_id: string | null
  sort_order: number
}

export interface CompanyCanonicalPlanInitiative {
  id: string
  hat_id: string
  name: string
  code: string | null
  definition: string | null
  status: string
  type: string
  start_date: string | null
  target_date: string | null
  mission_title: string | null
  mission_statement: string | null
  mission_success_criteria: unknown
  goals: CompanyCanonicalPlanGoal[]
  deliverables: CompanyCanonicalPlanDeliverable[]
}

export interface CompanyCanonicalPlan {
  source: 'canonical_initiatives'
  native_company_master_plan: false
  acceptance: { available: false; reason: string }
  initiatives: CompanyCanonicalPlanInitiative[]
  dependencies: Array<{
    tenant_id: string
    initiative_id: string
    depends_on_initiative_id: string
    dependency_type: string
    note: string | null
    created_at: string
  }>
  project_initiatives: Array<{ project_id: string; initiative_ids: string[] }>
}

export interface CompanyDetails {
  company: Company
  profile: CompanyProfile
  people: CompanyContact[]
  projects: CompanyProject[]
  analytics: {
    total_people: number
    total_projects: number
    interaction_count: number
    last_interaction: string | null
  }
  canonical_plan?: CompanyCanonicalPlan
}

export interface CompanyProjectFilterOption {
  id: string
  company_id: string
  name: string
  status: string
  priority: string
}

export interface CreateCompanyInput {
  tenant_id: string
  name: string
  website?: string | null
  industry?: string | null
  size?: string | null
}

export interface UpdateCompanyInput {
  name?: string
  website?: string | null
  industry?: string | null
  size?: string | null
}

export class CompanyApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly existingCompanyId: string | null = null,
    public readonly status?: number
  ) {
    super(message)
    this.name = 'CompanyApiError'
  }
}

export type CompanyActivity = 'active' | 'inactive' | 'all'

export interface CompanyFilters {
  tenant_id?: string
  activity?: CompanyActivity
}

/**
 * Get all companies with optional filters
 */
export async function getCompanies(filters?: CompanyFilters): Promise<Company[]> {
  const params = new URLSearchParams({ activity: filters?.activity ?? 'active' })
  if (filters?.tenant_id) params.set('tenant_id', filters.tenant_id)

  const response = await fetch(`${getApiBaseUrl()}/api/companies?${params.toString()}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch companies: ${response.statusText}`)
  }

  const payload = await response.json()
  const companies = Array.isArray(payload) ? payload : payload.companies || []
  return companies.map(normalizeCompany)
}

export interface CompanyListPageQuery {
  page: number
  activity: CompanyActivity
  assigneeKind: 'user' | 'agent' | null
  assigneeId: string | null
  labelIds?: string[]
  industries: string[]
  projects: string[]
  search: string
  size: string
  sortField: string
  sortDirection: string
  structure: string
  favouritesOnly: boolean
  openWorkOnly: boolean
  mailDirection?: 'inbound' | 'outbound'
}

export interface CompanyListFacets {
  active_company_count: number
  industries: { industry: string | null; count: number }[]
  sizes: { size: string; count: number }[]
  projects: { name: string; company_count: number }[]
  views: {
    open_work_count: number
    unknown_open_work_count: number
    favourite_count: number
    favourites_known: boolean
  }
  mail: {
    quality: CompanyListMailCoverage['quality']
    coverage_reason: string | null
    last_inbound_count: number
    last_outbound_count: number
    incomplete_count: number
    common_coverage_since: string | null
    has_scoped_no_email: boolean
  }
}

export const COMPANY_LIST_PAGE_SIZE = 25

export async function getCompanyListPage(
  query: CompanyListPageQuery,
  options: { headers: HeadersInit; signal: AbortSignal }
): Promise<CompanyListProjectionPage> {
  const params = new URLSearchParams({
    projection: 'list',
    activity: query.activity,
    page: String(query.page),
    page_size: String(COMPANY_LIST_PAGE_SIZE),
    sort: query.sortField,
    order: query.sortDirection,
    group: query.structure,
  })
  if (query.assigneeKind && query.assigneeId) {
    params.set('assignee_kind', query.assigneeKind)
    params.set('assignee_id', query.assigneeId)
  }
  for (const id of query.labelIds ?? []) params.append('label_id', id)
  for (const industry of query.industries) params.append('industry', industry)
  for (const project of query.projects) params.append('project', project)
  if (query.search.trim()) params.set('search', query.search.trim())
  if (query.size !== 'all') params.set('size', query.size)
  if (query.favouritesOnly) params.set('favourites_only', 'true')
  if (query.openWorkOnly) params.set('open_work_only', 'true')
  if (query.mailDirection) params.set('mail_direction', query.mailDirection)

  const response = await fetch(`${getApiBaseUrl()}/api/companies?${params}`, { ...options, cache: 'no-store' })
  if (!response.ok) {
    throw new CompanyListReadError(
      `Failed to fetch company list projection: ${response.statusText}`,
      response.status
    )
  }
  return response.json()
}

export async function getCompanyListFacets(
  options: { headers: HeadersInit; signal: AbortSignal }
): Promise<CompanyListFacets> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/facets`, { ...options, cache: 'no-store' })
  if (!response.ok) {
    throw new CompanyListReadError(
      `Failed to fetch company list facets: ${response.statusText}`,
      response.status
    )
  }
  const { facets } = (await response.json()) as { facets: CompanyListFacets }
  return facets
}

export interface CompanyListMail {
  quality: 'complete' | 'partial' | 'unknown'
  coverage_since: string | null
  coverage_reason: string | null
  companyIds: Set<string>
  items: Map<string, { last_email_at: string | null; last_email_direction: 'inbound' | 'outbound' | null }>
}

export async function getCompanyListMail(
  companyIds: string[],
  options: { headers: HeadersInit; signal: AbortSignal }
): Promise<CompanyListMail> {
  const batches: string[][] = []
  for (let i = 0; i < companyIds.length; i += 25) batches.push(companyIds.slice(i, i + 25))
  const responses = await Promise.all(batches.map(async (batch) => {
    const params = new URLSearchParams()
    batch.forEach((id) => params.append('company_id', id))
    const response = await fetch(`${getApiBaseUrl()}/api/companies/list-mail?${params}`, {
      ...options, cache: 'no-store',
    })
    if (!response.ok) throw new CompanyListReadError(`Failed to fetch company mail: ${response.statusText}`, response.status)
    return response.json() as Promise<{
      quality: CompanyListMail['quality']; coverage_since: string | null; coverage_reason: string | null
      items: Array<{ company_id: string; last_email_at: string | null; last_email_direction: 'inbound' | 'outbound' | null }>
    }>
  }))
  const first = responses[0]
  if (responses.some((item) => item.quality !== first.quality || item.coverage_since !== first.coverage_since || item.coverage_reason !== first.coverage_reason)) {
    throw new Error('Company mail coverage changed while loading')
  }
  return {
    quality: first?.quality ?? 'unknown', coverage_since: first?.coverage_since ?? null,
    coverage_reason: first?.coverage_reason ?? null, companyIds: new Set(companyIds),
    items: new Map(responses.flatMap((response) => response.items.map(({ company_id, ...mail }) => [company_id, mail] as const))),
  }
}

export async function setCompanyActive(companyId: string, isActive: boolean): Promise<{ id: string; is_active: boolean }> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/active`, {
    method: 'PUT',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ is_active: isActive }),
  })
  if (!response.ok) throw new Error('Failed to change company activity')
  const result = await response.json()
  if (result.id !== companyId || typeof result.is_active !== 'boolean') throw new Error('Invalid company activity response')
  return result
}

export async function setCompanyFavourite(
  companyId: string,
  input: { is_favourite: boolean; expected_version: number }
): Promise<CompanyFavourite> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/favourite`,
    {
      method: 'PUT',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    }
  )
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw new CompanyApiError(
      payload?.error?.message || `Failed to save company favourite: ${response.statusText}`,
      payload?.error?.code || 'COMPANY_FAVOURITE_FAILED'
    )
  }
  if (
    !payload ||
    typeof payload.is_favourite !== 'boolean' ||
    !Number.isInteger(payload.record_version)
  ) {
    throw new CompanyApiError('The company favourite response was invalid.', 'INVALID_RESPONSE')
  }
  return payload as CompanyFavourite
}

export async function getCompanyFavourite(companyId: string): Promise<CompanyFavourite> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/favourite`,
    { headers: await getAuthHeaders(), cache: 'no-store' }
  )
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw new CompanyApiError(
      payload?.error?.message || `Failed to read company favourite: ${response.statusText}`,
      payload?.error?.code || 'COMPANY_FAVOURITE_READ_FAILED'
    )
  }
  if (
    !payload ||
    typeof payload.is_favourite !== 'boolean' ||
    !Number.isInteger(payload.record_version)
  ) {
    throw new CompanyApiError('The company favourite response was invalid.', 'INVALID_RESPONSE')
  }
  return payload as CompanyFavourite
}

function normalizeCompany(company: Company): Company {
  return {
    ...company,
    website: company.website ?? company.domain ?? null,
  }
}

export function companyWebsiteHref(website: string | null | undefined): string | null {
  const value = website?.trim()
  if (!value) return null
  return /^https?:\/\//i.test(value) ? value : `https://${value}`
}

/**
 * Get a single company by ID
 */
export async function getCompanyById(id: string): Promise<Company> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/${id}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch company: ${response.statusText}`)
  }

  return normalizeCompany(await response.json())
}

/**
 * Get company details with related data
 */
export async function getCompanyDetails(id: string): Promise<CompanyDetails> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/${id}/details`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch company details: ${response.statusText}`)
  }

  const payload = (await response.json()) as CompanyDetails
  if (!payload || typeof payload !== 'object' || !payload.company) {
    throw new Error('Failed to fetch company details: malformed response')
  }
  return { ...payload, company: normalizeCompany(payload.company) }
}

async function readCompanyClassificationResponse<T>(response: Response): Promise<T> {
  if (!response.ok) throw await contactsV2Failure(response)
  return (await response.json()) as T
}

function companyClassificationUrl(companyId: string, suffix = '') {
  return `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/classification${suffix}`
}

export async function getCompanyClassification(companyId: string): Promise<CompanyClassification> {
  const response = await fetch(companyClassificationUrl(companyId), {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  return readCompanyClassificationResponse<CompanyClassification>(response)
}

export async function updateCompanyClassification(
  companyId: string,
  changes: {
    relationship_type?: CompanyRelationshipType | null
    organisation_kind?: CompanyOrganisationKind | null
    expected_version: string | null
  }
): Promise<CompanyClassification> {
  const headers = new Headers(await getAuthHeaders())
  headers.set('Content-Type', 'application/json')
  const response = await fetch(companyClassificationUrl(companyId), {
    method: 'PUT',
    headers,
    cache: 'no-store',
    body: JSON.stringify(changes),
  })
  return readCompanyClassificationResponse<CompanyClassification>(response)
}

export async function getCompanyClassificationHistory(
  companyId: string,
  page = 1
): Promise<CompanyClassificationHistoryPage> {
  const params = new URLSearchParams({
    page: String(page),
    page_size: String(COMPANY_CLASSIFICATION_HISTORY_PAGE_SIZE),
  })
  const response = await fetch(companyClassificationUrl(companyId, `/history?${params.toString()}`), {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  return readCompanyClassificationResponse<CompanyClassificationHistoryPage>(response)
}

export async function undoCompanyClassificationHistory(
  companyId: string,
  historyId: string,
  expectedVersion: string | null
): Promise<CompanyClassification> {
  const headers = new Headers(await getAuthHeaders())
  headers.set('Content-Type', 'application/json')
  const response = await fetch(
    companyClassificationUrl(companyId, `/history/${encodeURIComponent(historyId)}/undo`),
    {
      method: 'POST',
      headers,
      cache: 'no-store',
      body: JSON.stringify({ expected_version: expectedVersion }),
    }
  )
  return readCompanyClassificationResponse<CompanyClassification>(response)
}

async function companyMasterPlanRequest(
  response: Response,
  action: string
): Promise<CompanyMasterPlan> {
  if (response.ok) return response.json() as Promise<CompanyMasterPlan>
  const payload = await response.json().catch(() => null)
  throw new CompanyApiError(
    payload?.error?.message || `Failed to ${action}: ${response.statusText}`,
    payload?.error?.code || 'COMPANY_MASTER_PLAN_FAILED',
    payload?.error?.existing_company_id || null,
    response.status
  )
}

export async function getCompanyMasterPlan(
  companyId: string,
  options: { signal?: AbortSignal } = {}
): Promise<CompanyMasterPlan> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/master-plan`,
    { headers: await getAuthHeaders(), cache: 'no-store', signal: options.signal }
  )
  return companyMasterPlanRequest(response, 'load the master plan')
}

export async function createCompanyMasterPlan(
  companyId: string,
  noteId?: string,
  expectedCurrentNoteId?: string | null
): Promise<CompanyMasterPlan> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/master-plan`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(
        noteId
          ? { note_id: noteId, expected_current_note_id: expectedCurrentNoteId ?? null }
          : {}
      ),
    }
  )
  return companyMasterPlanRequest(response, 'create or link the master plan')
}

export async function getCompanyFilterOptions(): Promise<{
  projects: CompanyProjectFilterOption[]
}> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/filter-options`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch company filter options: ${response.statusText}`)
  }
  return response.json()
}

/**
 * Create a new company
 */
export async function createCompany(input: CreateCompanyInput): Promise<Company> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new CompanyApiError(
      errorData.error?.message || `Failed to create company: ${response.statusText}`,
      errorData.error?.code || 'COMPANY_CREATE_FAILED',
      errorData.error?.existing_company_id || null
    )
  }

  return normalizeCompany(await response.json())
}

/**
 * Update an existing company
 */
export async function updateCompany(id: string, input: UpdateCompanyInput): Promise<Company> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/${id}`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new CompanyApiError(
      errorData.error?.message || `Failed to update company: ${response.statusText}`,
      errorData.error?.code || 'COMPANY_UPDATE_FAILED',
      errorData.error?.existing_company_id || null
    )
  }

  return normalizeCompany(await response.json())
}

/**
 * Delete a company (soft delete)
 */
export async function deleteCompany(id: string): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/${id}`, {
    method: 'DELETE',
    headers: await getAuthHeaders(),
  })

  if (!response.ok && response.status !== 204) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new CompanyApiError(
      errorData.error?.message || `Failed to delete company: ${response.statusText}`,
      errorData.error?.code || 'COMPANY_DELETE_FAILED',
      errorData.error?.existing_company_id || null
    )
  }
}

export async function getCompanyTrashPage(page = 1, pageSize = 25): Promise<CompanyTrashPage> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) })
  const response = await fetch(`${getApiBaseUrl()}/api/companies/trash?${params.toString()}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new CompanyApiError(
      `Failed to fetch company trash: ${response.statusText}`,
      'COMPANY_TRASH_READ_FAILED'
    )
  }
  const payload = (await response.json()) as CompanyTrashPage
  return { ...payload, items: payload.items.map(normalizeCompany) }
}

export async function restoreCompany(id: string): Promise<Company> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/${id}/restore`, {
    method: 'POST',
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new CompanyApiError(
      errorData.error?.message || `Failed to restore company: ${response.statusText}`,
      errorData.error?.code || 'COMPANY_RESTORE_FAILED',
      errorData.error?.existing_company_id || null
    )
  }
  return normalizeCompany(await response.json())
}

export async function getCompanyLabels(
  companyId: string,
  options: { signal?: AbortSignal } = {}
): Promise<CompanyLabelsRead> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/labels`,
    { headers: await getAuthHeaders(), cache: 'no-store', signal: options.signal }
  )
  if (!response.ok) throw await contactsV2Failure(response)
  const payload = (await response.json()) as CompanyLabelsRead
  if (
    !payload ||
    !Array.isArray(payload.items) ||
    typeof payload.can_write !== 'boolean' ||
    payload.items.some(
      (label) =>
        typeof label.id !== 'string' ||
        typeof label.name !== 'string' ||
        typeof label.color_key !== 'string' ||
        typeof label.archived_at !== 'string' && label.archived_at !== null
    )
  )
    throw new Error('Company label response is malformed')
  return payload
}

export async function setCompanyLabelMembership(
  companyId: string,
  labelId: string,
  assigned: boolean
): Promise<{ company_id: string; label_id: string; assigned: boolean }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/labels/${encodeURIComponent(labelId)}`,
    {
      method: assigned ? 'PUT' : 'DELETE',
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )
  if (!response.ok) throw await contactsV2Failure(response)
  const result = (await response.json()) as { company_id: string; label_id: string; assigned: boolean }
  if (
    result.company_id !== companyId ||
    result.label_id !== labelId ||
    result.assigned !== assigned
  )
    throw new Error('Company label membership response is malformed')
  return result
}

/**
 * Add a contact to a company
 */
export async function addContactToCompany(
  companyId: string,
  contactId: string,
  data: {
    tenant_id: string
    role_title?: string
    department?: string
    email?: string
    phone?: string
    is_primary?: boolean
    started_at?: string
  }
): Promise<unknown> {
  const response = await fetch(`${getApiBaseUrl()}/api/companies/${companyId}/contacts`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ contact_id: contactId, ...data }),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(
      errorData.error?.message || `Failed to add contact to company: ${response.statusText}`
    )
  }

  return response.json()
}

/**
 * Update contact association with company
 */
export async function updateCompanyContact(
  companyId: string,
  contactId: string,
  data: {
    role_title?: string
    department?: string
    is_primary?: boolean
  }
): Promise<void> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${companyId}/contacts/${contactId}`,
    {
      method: 'PATCH',
      headers: await getAuthHeaders(),
      body: JSON.stringify(data),
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to update company contact: ${response.statusText}`)
  }
}

/**
 * Remove a contact from a company
 */
export async function removeContactFromCompany(
  companyId: string,
  contactId: string,
  tenantId: string
): Promise<void> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${companyId}/contacts/${contactId}?tenant_id=${tenantId}`,
    {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    }
  )

  if (!response.ok && response.status !== 204) {
    throw new Error(`Failed to remove contact from company: ${response.statusText}`)
  }
}
