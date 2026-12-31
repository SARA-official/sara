import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

export type InitiativeStatus = 'active' | 'paused' | 'completed' | 'archived'
export type InitiativeType = 'standard' | 'ongoing' | 'campaign' | 'transformation' | 'experiment'

export interface Initiative {
  id: string
  tenant_id: string
  hat_id: string
  name: string
  code: string | null
  definition: string | null
  status: InitiativeStatus
  type: InitiativeType
  start_date: string | null
  target_date: string | null
  estimated_weeks: number | null
  notes: string | null
  owner_contact_id: string | null
  lead_agent_id: string | null
  strategic_theme_id: string | null
  budget_planned: string | null
  resource_alloc_pct: string | null
  kpi_snapshot_json: Record<string, any> | null
  end_date: string | null
  budget_external: string | null
  budget_internal: string | null
  budget_tokens: string | null
  kpi_json: Array<Record<string, any>> | null
  risk_level: string | null
  priority: number | null
  created_at: string
  updated_at: string
  archived_at: string | null
}

export interface CreateInitiativeInput {
  hat_id: string
  name: string
  code?: string | null
  definition?: string | null
  type?: InitiativeType
  owner_contact_id?: string | null
  lead_agent_id?: string | null
  strategic_theme_id?: string | null
  start_date?: string | null
  target_date?: string | null
  estimated_weeks?: number | null
  notes?: string | null
  budget_planned?: number | null
  resource_alloc_pct?: number | null
  kpi_snapshot_json?: Record<string, any> | null
  end_date?: string | null
  budget_external?: number | null
  budget_internal?: number | null
  budget_tokens?: number | null
  kpi_json?: Array<Record<string, any>> | null
  risk_level?: string | null
  priority?: number | null
}

export interface UpdateInitiativeInput extends Partial<CreateInitiativeInput> {
  status?: InitiativeStatus
}

export interface InitiativeFilters {
  hat_id?: string
  status?: InitiativeStatus
  limit?: number
}

export interface InitiativeGoal {
  id: string
  title: string
  status: InitiativeStatus
  priority: number | null
  start_date: string | null
  end_date: string | null
  metric_id: string
  target_value: string
  notes: string | null
  current_value?: string | null
  progress_pct?: number
  metric_key?: string | null
  metric_label?: string | null
  metric_unit?: string | null
}

export interface InitiativeDeliverable {
  id: string
  title: string
  description: string | null
  status: 'planned' | 'in_progress' | 'done' | 'blocked'
  due_date: string | null
  owner_contact_id: string | null
  owner_agent_id: string | null
  sort_order: number
}

export interface InitiativeStakeholder {
  initiative_id: string
  contact_id: string | null
  agent_id: string | null
  role: string | null
  influence: number | null
  note: string | null
  contact_name?: string | null
  contact_email?: string | null
}

export interface InitiativeDependency {
  initiative_id: string
  depends_on_initiative_id: string
  dependency_type: 'blocks' | 'related' | 'requires'
  note: string | null
  depends_on_name?: string
  depends_on_status?: InitiativeStatus
}

export interface InitiativeContextNote {
  id: string
  initiative_id: string
  tenant_id: string
  hat_id: string
  title: string | null
  content: string
  is_private: boolean
  sort_order: number
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface InitiativeTag {
  id: string
  name: string
  color: string | null
  created_at: string
}

export type RegistryTag = InitiativeTag

export interface MetricRegistryItem {
  id: string
  key: string
  label: string
  unit: string | null
  value_type: string
  source: string | null
  created_at: string
}

export async function getInitiatives(filters?: InitiativeFilters): Promise<Initiative[]> {
  const params = new URLSearchParams()
  if (filters?.hat_id) params.set('hat_id', filters.hat_id)
  if (filters?.status) params.set('status', filters.status)
  if (typeof filters?.limit === 'number') params.set('limit', String(filters.limit))
  const query = params.toString()

  const response = await fetch(`${getApiBaseUrl()}/api/initiatives${query ? `?${query}` : ''}`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiatives: ${response.statusText}`)
  }
  return response.json()
}

export interface InitiativePage {
  items: Initiative[]
  limit: number
  offset: number
  has_more: boolean
  next_offset: number | null
}

export async function getInitiativesPage(
  filters?: InitiativeFilters & { offset?: number }
): Promise<InitiativePage> {
  const params = new URLSearchParams({ paged: 'true' })
  if (filters?.hat_id) params.set('hat_id', filters.hat_id)
  if (filters?.status) params.set('status', filters.status)
  if (typeof filters?.limit === 'number') params.set('limit', String(filters.limit))
  if (typeof filters?.offset === 'number') params.set('offset', String(filters.offset))
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives?${params}`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiatives: ${response.statusText}`)
  }
  return response.json()
}

export async function getInitiativeById(id: string): Promise<Initiative> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${id}`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiative: ${response.statusText}`)
  }
  return response.json()
}

export async function createInitiative(input: CreateInitiativeInput): Promise<Initiative> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to create initiative: ${response.statusText}`)
  }
  return response.json()
}

export async function updateInitiative(
  id: string,
  input: UpdateInitiativeInput
): Promise<Initiative> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${id}`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to update initiative: ${response.statusText}`)
  }
  return response.json()
}

export async function archiveInitiative(
  id: string,
  expectedUpdatedAt: string
): Promise<Initiative> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${id}/archive`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      confirmed: true,
      expected_updated_at: expectedUpdatedAt,
    }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to archive initiative: ${response.statusText}`)
  }
  const payload = (await response.json()) as { initiative: Initiative }
  return payload.initiative
}

export async function restoreInitiative(id: string): Promise<Initiative> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${id}/restore`, {
    method: 'POST',
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to restore initiative: ${response.statusText}`)
  }
  return response.json()
}

export async function completeInitiative(id: string): Promise<Initiative> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${id}/complete`, {
    method: 'POST',
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to complete initiative: ${response.statusText}`)
  }
  return response.json()
}

export async function getInitiativeGoals(initiativeId: string): Promise<InitiativeGoal[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/goals`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiative goals: ${response.statusText}`)
  }
  return response.json()
}

export async function getInitiativeDeliverables(
  initiativeId: string
): Promise<InitiativeDeliverable[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/deliverables`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiative deliverables: ${response.statusText}`)
  }
  return response.json()
}

export async function getInitiativeStakeholders(
  initiativeId: string
): Promise<InitiativeStakeholder[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/stakeholders`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiative stakeholders: ${response.statusText}`)
  }
  return response.json()
}

export async function getInitiativeDependencies(
  initiativeId: string
): Promise<InitiativeDependency[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/dependencies`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiative dependencies: ${response.statusText}`)
  }
  return response.json()
}

export async function getInitiativeContextNotes(
  initiativeId: string
): Promise<InitiativeContextNote[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/context-notes`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiative context notes: ${response.statusText}`)
  }
  return response.json()
}

export async function getInitiativeTags(initiativeId: string): Promise<InitiativeTag[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/tags`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch initiative tags: ${response.statusText}`)
  }
  return response.json()
}

export async function getTags(): Promise<RegistryTag[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/tags`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch tags: ${response.statusText}`)
  }
  return response.json()
}

export async function createTag(input: {
  name: string
  color?: string | null
}): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/tags`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to create tag: ${response.statusText}`)
  }
  return response.json()
}

export async function setInitiativeTags(
  initiativeId: string,
  tagIds: string[]
): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/tags`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ tag_ids: tagIds }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to set tags: ${response.statusText}`)
  }
  return response.json()
}

export async function getMetricRegistry(): Promise<MetricRegistryItem[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/metric-registry`, {
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch metric registry: ${response.statusText}`)
  }
  return response.json()
}

export async function createMetricRegistryItem(input: {
  key: string
  label: string
  unit?: string | null
  value_type: string
  source?: string | null
}): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/metric-registry`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to create metric: ${response.statusText}`)
  }
  return response.json()
}

export async function updateMetricRegistryItem(input: {
  metric_id: string
  key?: string
  label?: string
  unit?: string | null
  value_type?: string
  source?: string | null
}): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/metric-registry`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to update metric: ${response.statusText}`)
  }
  return response.json()
}

export async function deleteMetricRegistryItem(
  metricId: string
): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/metric-registry/${metricId}`, {
    method: 'DELETE',
    headers: await getAuthHeaders(),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to delete metric: ${response.statusText}`)
  }
  return response.json()
}

export async function createInitiativeGoal(
  initiativeId: string,
  input: {
    title: string
    metric_id: string
    target_value: number
    status?: InitiativeStatus
    priority?: number | null
    start_date?: string | null
    end_date?: string | null
    notes?: string | null
  }
): Promise<InitiativeGoal> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/goals`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to create goal: ${response.statusText}`)
  }
  return response.json()
}

export async function updateInitiativeGoal(
  initiativeId: string,
  input: {
    goal_id: string
    title?: string
    status?: InitiativeStatus
    priority?: number | null
    start_date?: string | null
    end_date?: string | null
    metric_id?: string
    target_value?: number
    notes?: string | null
  }
): Promise<InitiativeGoal> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/goals`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to update goal: ${response.statusText}`)
  }
  return response.json()
}

export async function archiveInitiativeGoal(
  initiativeId: string,
  goalId: string
): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/initiatives/${initiativeId}/goals/${goalId}/archive`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
    }
  )
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to archive goal: ${response.statusText}`)
  }
  return response.json()
}

export async function setInitiativeGoalCurrentValue(
  goalId: string,
  current_value: number
): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/goals/${goalId}/current-value`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ current_value }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(
      body?.error?.message || `Failed to set goal current value: ${response.statusText}`
    )
  }
  return response.json()
}

export async function createInitiativeDeliverable(
  initiativeId: string,
  input: {
    title: string
    description?: string | null
    status?: 'planned' | 'in_progress' | 'done' | 'blocked'
    due_date?: string | null
  }
): Promise<InitiativeDeliverable> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/deliverables`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to create deliverable: ${response.statusText}`)
  }
  return response.json()
}

export async function updateInitiativeDeliverable(
  initiativeId: string,
  input: {
    deliverable_id: string
    title?: string
    description?: string | null
    status?: 'planned' | 'in_progress' | 'done' | 'blocked'
    due_date?: string | null
    owner_contact_id?: string | null
    owner_agent_id?: string | null
    sort_order?: number
  }
): Promise<InitiativeDeliverable> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/deliverables`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to update deliverable: ${response.statusText}`)
  }
  return response.json()
}

export async function deleteInitiativeDeliverable(
  initiativeId: string,
  deliverableId: string
): Promise<{ ok: boolean; trace_id?: string }> {
  const query = new URLSearchParams({ deliverable_id: deliverableId }).toString()
  const response = await fetch(
    `${getApiBaseUrl()}/api/initiatives/${initiativeId}/deliverables?${query}`,
    {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    }
  )
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to delete deliverable: ${response.statusText}`)
  }
  return response.json()
}

export async function setInitiativeStakeholders(
  initiativeId: string,
  items: Array<{
    contact_id?: string | null
    agent_id?: string | null
    role?: string | null
    influence?: number | null
    note?: string | null
  }>
): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/stakeholders`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ items }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to set stakeholders: ${response.statusText}`)
  }
  return response.json()
}

export async function setInitiativeDependencies(
  initiativeId: string,
  items: Array<{
    depends_on_initiative_id: string
    dependency_type?: 'blocks' | 'related' | 'requires'
    note?: string | null
  }>
): Promise<{ ok: boolean; trace_id?: string }> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/dependencies`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ items }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message || `Failed to set dependencies: ${response.statusText}`)
  }
  return response.json()
}

export async function createInitiativeContextNote(
  initiativeId: string,
  input: {
    title?: string | null
    content: string
    is_private?: boolean
  }
): Promise<InitiativeContextNote> {
  const response = await fetch(`${getApiBaseUrl()}/api/initiatives/${initiativeId}/context-notes`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(
      body?.error?.message || `Failed to create initiative context note: ${response.statusText}`
    )
  }
  return response.json()
}

export async function updateInitiativeContextNote(
  initiativeId: string,
  noteId: string,
  input: {
    title?: string | null
    content?: string
    is_private?: boolean
  }
): Promise<InitiativeContextNote> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/initiatives/${initiativeId}/context-notes/${noteId}`,
    {
      method: 'PATCH',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    }
  )
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(
      body?.error?.message || `Failed to update initiative context note: ${response.statusText}`
    )
  }
  return response.json()
}

export async function deleteInitiativeContextNote(
  initiativeId: string,
  noteId: string
): Promise<{ ok: boolean }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/initiatives/${initiativeId}/context-notes/${noteId}`,
    {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    }
  )
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(
      body?.error?.message || `Failed to delete initiative context note: ${response.statusText}`
    )
  }
  return response.json()
}

export async function reorderInitiativeContextNotes(
  initiativeId: string,
  orderedIds: string[]
): Promise<{ ok: boolean }> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/initiatives/${initiativeId}/context-notes/reorder`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify({ ordered_ids: orderedIds }),
    }
  )
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(
      body?.error?.message || `Failed to reorder initiative context notes: ${response.statusText}`
    )
  }
  return response.json()
}
