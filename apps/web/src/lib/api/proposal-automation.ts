import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export const PROPOSAL_FEATURE_KEYS = [
  'contacts',
  'tasks',
  'mails',
  'calendar',
  'notes',
  'projects',
  'companies',
  'inbox',
  'chat',
] as const

export type ProposalFeatureKey = (typeof PROPOSAL_FEATURE_KEYS)[number]

export interface ProposalAutomationFeatureRule {
  enabled: boolean
  daily_limit: number
  route_limits: Record<string, number>
  allowed_agent_ids: string[]
  allowed_proposal_types: string[]
}

export interface ProposalAutomationSettings {
  global_daily_limit: number
  enforce_policy_scope: boolean
  features: Record<ProposalFeatureKey, ProposalAutomationFeatureRule>
}

export interface ProposalAutomationSettingsResponse {
  settings: ProposalAutomationSettings
  feature_keys: ProposalFeatureKey[]
  proposal_types: string[]
}

export interface AgentOption {
  id: string
  name: string
  status: 'active' | 'disabled' | 'archived'
  policy_id: string | null
}

export async function getProposalAutomationSettings(): Promise<ProposalAutomationSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/users/settings/proposals`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch proposal automation settings: ${response.statusText}`)
  }

  return response.json()
}

export async function updateProposalAutomationSettings(
  settings: Partial<ProposalAutomationSettings>
): Promise<{ success: boolean; settings: ProposalAutomationSettings }> {
  const response = await fetch(`${getApiBaseUrl()}/api/users/settings/proposals`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(settings),
  })

  if (!response.ok) {
    throw new Error(`Failed to update proposal automation settings: ${response.statusText}`)
  }

  return response.json()
}

export async function getAutomationAgents(): Promise<AgentOption[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/agents`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch agents: ${response.statusText}`)
  }

  return response.json()
}
