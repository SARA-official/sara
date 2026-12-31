import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface AutomationLogEntry {
  content_restricted?: boolean
  id: string
  automation_id: string
  automation_name: string
  trace_id: string
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'blocked'
  started_at: string
  finished_at: string | null
  input_count: number
  output_count: number
  error: Record<string, unknown> | null
  created_at: string
}

export interface ProposalLogEntry {
  id: string
  type: string
  status: 'draft' | 'proposed' | 'accepted' | 'rejected' | 'executed' | 'cancelled'
  agent_id: string
  agent_name: string | null
  source_feature: string | null
  source_route: string | null
  source_entity_type: string | null
  source_entity_id: string | null
  created_at: string
  updated_at: string
}

export interface SettingsLogsResponse {
  automation_logs: AutomationLogEntry[]
  proposal_logs: ProposalLogEntry[]
  page_info: {
    automation: { limit: number; returned_count: number; has_more: boolean }
    proposals: { limit: number; returned_count: number; has_more: boolean }
  }
}

export async function getSettingsLogs(options?: {
  automationLimit?: number
  proposalLimit?: number
}): Promise<SettingsLogsResponse> {
  const params = new URLSearchParams()
  if (typeof options?.automationLimit === 'number') {
    params.set('automation_limit', String(options.automationLimit))
  }
  if (typeof options?.proposalLimit === 'number') {
    params.set('proposal_limit', String(options.proposalLimit))
  }

  const queryString = params.toString()
  const url = `${getApiBaseUrl()}/api/users/settings/logs${queryString ? `?${queryString}` : ''}`

  const response = await fetch(url, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch settings logs: ${response.status} ${response.statusText}`)
  }

  return response.json()
}
