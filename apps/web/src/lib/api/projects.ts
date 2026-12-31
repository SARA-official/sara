/**
 * Projects API Client
 *
 * Provides methods for interacting with the projects API.
 * Supports CRUD operations for project management.
 */

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { getCurrentTenantId } from './current-tenant'

export async function getTenantId(): Promise<string | null> {
  return getCurrentTenantId()
}

// Project interfaces matching backend
export type ProjectStatus = 'planning' | 'active' | 'on_hold' | 'completed' | 'cancelled'

export interface Project {
  id: string
  tenant_id: string
  name: string
  description?: string | null
  status: ProjectStatus
  start_date?: string | null
  target_end_date?: string | null
  actual_end_date?: string | null
  goal?: string | null
  priority?: string
  metadata?: Record<string, any>
  company_id?: string | null
  hat_id?: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export interface CreateProjectInput {
  tenant_id: string
  name: string
  description?: string | null
  status?: ProjectStatus
  start_date?: string | null
  target_end_date?: string | null
  actual_end_date?: string | null
}

export interface UpdateProjectInput {
  name?: string
  description?: string | null
  status?: ProjectStatus
  start_date?: string | null
  target_end_date?: string | null
  actual_end_date?: string | null
}

export interface ProjectFilters {
  tenant_id?: string
  status?: ProjectStatus
}

/**
 * Get all projects with optional filters
 */
export async function getProjects(filters?: ProjectFilters): Promise<Project[]> {
  const params = new URLSearchParams()
  if (filters?.tenant_id) params.set('tenant_id', filters.tenant_id)
  if (filters?.status) params.set('status', filters.status)

  const response = await fetch(`${getApiBaseUrl()}/api/projects?${params.toString()}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch projects: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Get a single project by ID
 */
export async function getProjectById(id: string): Promise<Project> {
  const response = await fetch(`${getApiBaseUrl()}/api/projects/${id}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch project: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Create a new project
 */
export async function createProject(input: CreateProjectInput): Promise<Project> {
  const response = await fetch(`${getApiBaseUrl()}/api/projects`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(errorData.error?.message || `Failed to create project: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Update an existing project
 */
export async function updateProject(id: string, input: UpdateProjectInput): Promise<Project> {
  const response = await fetch(`${getApiBaseUrl()}/api/projects/${id}`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(errorData.error?.message || `Failed to update project: ${response.statusText}`)
  }

  return response.json()
}

/**
 * Archive a legacy project through the canonical initiative operation.
 */
export async function archiveProject(id: string, expectedUpdatedAt: string): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${id}/archive`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      confirmed: true,
      expected_updated_at: expectedUpdatedAt,
    }),
  })

  if (!response.ok) {
    const errorData = await response
      .json()
      .catch(() => ({ error: { message: response.statusText } }))
    throw new Error(errorData.error?.message || `Failed to archive project: ${response.statusText}`)
  }
}
