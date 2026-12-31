import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { normalizeIntervalMinutes } from '../../features/proactive/proactiveInterval'

export interface ProactiveConfiguration {
  enabled: boolean
  prepare_mail_drafts?: boolean
  fact_check?: boolean
  include_sara_persona?: boolean
  interval_minutes: number | null
  system_prompt: string
  wake_prompt: string
  model: string | null
  tool_denylist: string[]
  delta_sources: Record<'mail' | 'tasks' | 'knowledge' | 'activity', boolean>
}
export interface ProactiveEnvelope {
  fact_check_examples?: Array<{
    kind: 'supported' | 'not_supported'
    status: 'belegt' | 'schwaecher_belegt' | 'unbelegt'
    statement: string
    quote: string | null
    checked_at: string
  }>
  settings: ProactiveConfiguration & {
    schema: 'sara.proactive.settings.v1'
    agent_id: string
    thread_id: string
    session_id: string
    config_revision: number
    last_successful_wake_at: string | null
    last_wake_id: string | null
    delta_started_at: string
  }
  config_revision: number
  needs_setup: boolean
  session: {
    id: string
    status: string
    active_run_id: string | null
    next_recheck_at: string | null
    compaction_generation: number
  }
  effective_model: {
    model: string | null
    status: 'available' | 'unavailable'
    error: string | null
  }
  models: Array<{ selection_model: string; label: string; provider_label: string }>
  effective_tools: Array<{
    name: string
    description: string
    available: boolean
    blocked_by_user: boolean
    blocked_by_platform: boolean
    reason?: string | null
    authorization?: string
    reason_code?: string | null
    authorization_code?: string
  }>
  last_wake: {
    id: string
    created_at: string
    processed_at: string | null
    event_payload: Record<string, unknown>
  } | null
}
export interface ProactiveHistoryEntry {
  kind: 'run' | 'wake' | 'context'
  id: string
  at: string
  value: Record<string, unknown>
}
export interface ProactiveHistoryPage {
  entries: ProactiveHistoryEntry[]
  has_more: boolean
  next_cursor: string | null
}
export class ProactiveApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    public readonly details?: Record<string, unknown>,
    public readonly notificationQueued = false
  ) {
    super(code)
    this.name = 'ProactiveApiError'
  }
}
async function request<T>(suffix = '', init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}/api/users/proactive${suffix}`, {
    ...init,
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    cache: 'no-store',
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const code =
      typeof body?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(body.code)
        ? body.code
        : 'PROACTIVE_UNAVAILABLE'
    throw new ProactiveApiError(
      code,
      response.status,
      body?.details && typeof body.details === 'object' && !Array.isArray(body.details)
        ? body.details
        : undefined,
      body?.notification_queued === true
    )
  }
  return response.json() as Promise<T>
}
export function editableConfiguration(settings: ProactiveConfiguration): ProactiveConfiguration {
  return {
    enabled: settings.enabled,
    prepare_mail_drafts: settings.prepare_mail_drafts !== false,
    fact_check: settings.fact_check !== false,
    include_sara_persona: settings.include_sara_persona === true,
    // Stored values outside the offered options read as the nearest larger option, like Core does.
    interval_minutes: normalizeIntervalMinutes(settings.interval_minutes),
    system_prompt: settings.system_prompt,
    wake_prompt: settings.wake_prompt,
    model: settings.model,
    tool_denylist: [...settings.tool_denylist],
    delta_sources: { ...settings.delta_sources },
  }
}
export const proactiveApi = {
  get: (signal?: AbortSignal) => request<ProactiveEnvelope>('', { signal }),
  update: (expectedRevision: number, patch: Partial<ProactiveConfiguration>) =>
    request<ProactiveEnvelope>('', {
      method: 'PATCH',
      body: JSON.stringify({ expected_revision: expectedRevision, patch }),
    }),
  pause: (expectedRevision: number) =>
    request<ProactiveEnvelope>('/pause', {
      method: 'POST',
      body: JSON.stringify({ expected_revision: expectedRevision }),
    }),
  reset: (expectedRevision: number) =>
    request<ProactiveEnvelope>('/reset', {
      method: 'POST',
      body: JSON.stringify({ expected_revision: expectedRevision }),
    }),
  wake: (requestKey: string) =>
    request<{ status: 'queued' | 'already_running' | 'disabled'; wake_id: string | null }>(
      '/wake',
      {
        method: 'POST',
        body: JSON.stringify({ request_key: requestKey }),
      }
    ),
  history: (cursor: string | null = null, signal?: AbortSignal) =>
    request<ProactiveHistoryPage>(
      `/history?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      { signal }
    ),
}
