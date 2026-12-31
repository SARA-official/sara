import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export type CompanyAssigneeKind = 'user' | 'agent'
export type CompanyAssigneeStatus = 'active' | 'inactive' | 'disabled' | 'archived'

export interface CompanyAssignment {
  id: string
  company_id: string
  assignee: {
    kind: CompanyAssigneeKind
    id: string
    display_name: string | null
    avatar_url: string | null
    status: CompanyAssigneeStatus
  }
  role: string | null
  is_primary: boolean
  takes_new_tasks: boolean
  created_by: {
    kind: CompanyAssigneeKind
    id: string
    display_name: string | null
  } | null
  created_at: string
}

export interface CompanyAssignmentPage {
  items: CompanyAssignment[]
  total: number
}

export class CompanyAssignmentApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'CompanyAssignmentApiError'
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
    throw new CompanyAssignmentApiError(
      payload?.error?.message || response.statusText || 'Company assignment request failed',
      payload?.error?.code || 'COMPANY_ASSIGNMENT_FAILED',
      response.status
    )
  }
  return response.json() as Promise<T>
}

export function getCompanyAssignments(companyId: string): Promise<CompanyAssignmentPage> {
  return request(`/api/companies/${encodeURIComponent(companyId)}/assignees`)
}

export function assignCompanyAssignee(
  companyId: string,
  input: {
    assignee_kind: CompanyAssigneeKind
    assignee_id: string
    role?: string | null
    is_primary?: boolean
  }
): Promise<{
  assignment: CompanyAssignment
  created: boolean
  code: 'COMPANY_ASSIGNEE_CREATED' | 'COMPANY_ASSIGNEE_EXISTS'
}> {
  return request(`/api/companies/${encodeURIComponent(companyId)}/assignees`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function updateCompanyAssignment(
  companyId: string,
  assignmentId: string,
  input: { role?: string | null; is_primary?: boolean }
): Promise<CompanyAssignment> {
  return request(
    `/api/companies/${encodeURIComponent(companyId)}/assignees/${encodeURIComponent(assignmentId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    }
  )
}

export function removeCompanyAssignment(
  companyId: string,
  assignmentId: string
): Promise<{ removed: boolean }> {
  return request(
    `/api/companies/${encodeURIComponent(companyId)}/assignees/${encodeURIComponent(assignmentId)}`,
    { method: 'DELETE' }
  )
}
