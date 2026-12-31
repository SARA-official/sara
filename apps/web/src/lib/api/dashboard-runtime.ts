import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { getAutonomyRuns } from './autonomy'
import { getIntegrationsStatus } from './integrations'
import { getHeartbeatSystemDiagnostics, type HeartbeatSystemDiagnostics } from './settings-system'

export interface TeamRegistryStatus {
  team_config_id: string | null
  version: number
  hash: string
  loaded_at: string
  agent_count: number
  enabled_agent_count: number
  disabled_agent_count: number
  policy_assignment_count: number
  last_rewire_at: string | null
  last_rewire_reason: string | null
  last_rewire_error: string | null
}

export interface AgenticPreflightStatus {
  ready?: boolean
  worker_available?: boolean
  [key: string]: unknown
}

export interface ToolCapabilitiesStatus {
  allowed_tools: string[]
  denied_tools: Array<{ tool_key: string; reason: string }>
  mode: string
}

export interface DashboardRuntimeOverview {
  heartbeat: HeartbeatSystemDiagnostics | null
  heartbeatAccess: 'available' | 'authorization_limited'
  team: TeamRegistryStatus | null
  agenticPreflight: AgenticPreflightStatus | null
  autonomyRunCount: number
  recentAutonomyRuns: Array<{
    id: string
    status: string
    created_at: string
    updated_at: string
  }>
  toolCapabilities: ToolCapabilitiesStatus | null
  integrations: {
    google: { connected: boolean; access: 'available' | 'authorization_limited' | 'unavailable' }
    microsoft: {
      connected: boolean
      access: 'available' | 'authorization_limited' | 'unavailable'
    }
    imap: { connected: boolean; access: 'available' | 'authorization_limited' | 'unavailable' }
    telegram: {
      connected: boolean
      access: 'available' | 'authorization_limited' | 'unavailable'
    }
  } | null
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new Error(`Request failed (${response.status}): ${response.statusText}`)
  }
  return response.json() as Promise<T>
}

export async function getDashboardRuntimeOverview(
  options: { includePlatformDiagnostics?: boolean } = {}
): Promise<DashboardRuntimeOverview> {
  const includePlatformDiagnostics = options.includePlatformDiagnostics === true
  const [heartbeat, team, agenticPreflight, autonomyRuns, toolCapabilities, integrations] =
    await Promise.all([
      includePlatformDiagnostics
        ? getHeartbeatSystemDiagnostics(5).catch(() => null)
        : Promise.resolve(null),
      fetchJson<TeamRegistryStatus>(`${getApiBaseUrl()}/api/system/team/status`).catch(() => null),
      fetchJson<AgenticPreflightStatus>(`${getApiBaseUrl()}/api/agentic/preflight`).catch(
        () => null
      ),
      getAutonomyRuns({ limit: 5 }).catch(() => ({ runs: [] })),
      fetchJson<ToolCapabilitiesStatus>(
        `${getApiBaseUrl()}/api/tools/capabilities?mode=command`
      ).catch(() => null),
      getIntegrationsStatus().catch(() => null),
    ])

  return {
    heartbeat,
    heartbeatAccess: includePlatformDiagnostics ? 'available' : 'authorization_limited',
    team,
    agenticPreflight,
    autonomyRunCount: autonomyRuns.runs.length,
    recentAutonomyRuns: autonomyRuns.runs.map((run) => ({
      id: run.id,
      status: run.status,
      created_at: run.created_at,
      updated_at: run.updated_at,
    })),
    toolCapabilities,
    integrations: integrations
      ? {
          google: {
            connected: Boolean(integrations.google?.connected),
            access: integrations.google?.status_access ?? 'unavailable',
          },
          microsoft: {
            connected: Boolean(integrations.microsoft?.connected),
            access: integrations.microsoft?.status_access ?? 'unavailable',
          },
          imap: {
            connected: Boolean(integrations.imap?.connected),
            access: integrations.imap?.status_access ?? 'unavailable',
          },
          telegram: {
            connected: Boolean(integrations.telegram?.connected),
            access: integrations.telegram?.status_access ?? 'unavailable',
          },
        }
      : null,
  }
}
