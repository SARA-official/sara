import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import type { Hat } from '@/types/hats'
import { getTenantId } from './tasks'

export type TimelineEventType =
  | 'proposal.proposed'
  | 'proposal.accepted'
  | 'proposal.executed'
  | 'task.created'
  | 'task.completed'
  | 'automation.executed'
  | string

export interface TimelineEvent {
  id: string
  tenant_id: string
  hat_id: string
  occurred_at: string
  event_type: TimelineEventType
  actor_contact_id: string | null
  contact_id: string | null
  company_id: string | null
  project_id: string | null
  task_id: string | null
  interaction_id: string | null
  calendar_event_id: string | null
  payload: Record<string, unknown>
  created_at: string
}

export interface TimelineFilters {
  tenant_id?: string
  hat_id?: string
  event_type?: string
  from?: string
  to?: string
  cursor?: string
  limit?: number
}

export async function getTimelineEvents(filters: TimelineFilters = {}): Promise<TimelineEvent[]> {
  const tenantId = filters.tenant_id || (await getTenantId())
  if (!tenantId) {
    throw new Error('Failed to fetch timeline: No tenant available')
  }

  const params = new URLSearchParams()
  params.set('tenant_id', tenantId)
  if (filters.hat_id) params.set('hat_id', filters.hat_id)
  if (filters.event_type) params.set('event_type', filters.event_type)
  if (filters.from) params.set('from', filters.from)
  if (filters.to) params.set('to', filters.to)
  if (filters.cursor) params.set('cursor', filters.cursor)
  if (filters.limit) params.set('limit', String(filters.limit))

  const response = await fetch(`${getApiBaseUrl()}/api/timeline?${params.toString()}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch timeline: ${response.statusText}`)
  }

  return response.json()
}

export async function getTimelineHats(tenantId?: string): Promise<Hat[]> {
  const resolvedTenantId = tenantId || (await getTenantId())
  if (!resolvedTenantId) {
    throw new Error('Failed to fetch hats: No tenant available')
  }

  const response = await fetch(
    `${getApiBaseUrl()}/api/hats?tenant_id=${encodeURIComponent(resolvedTenantId)}`,
    {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    }
  )

  if (!response.ok) {
    throw new Error(`Failed to fetch hats: ${response.statusText}`)
  }

  return response.json()
}
