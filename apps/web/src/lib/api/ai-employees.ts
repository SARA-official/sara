import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const authHeaders = await getAuthHeaders()
  const headers = {
    ...authHeaders,
    ...(init?.headers || {}),
  } as Record<string, string>

  const method = (init?.method || 'GET').toUpperCase()
  const hasBody =
    typeof init?.body !== 'undefined' && init.body !== null && String(init.body).length > 0

  if (!hasBody && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    delete headers['Content-Type']
  }

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })

  if (!response.ok) {
    let message = 'Request failed'
    try {
      const body = await response.json()
      message =
        typeof body?.error === 'string'
          ? body.error
          : typeof body?.error?.message === 'string'
            ? body.error.message
            : message
    } catch {
      // ignore
    }
    throw new Error(message)
  }

  return response.json()
}

export interface AgentLoopVersionRecord {
  id: string
  label: string
  description: string
  isDefault: boolean
  isRunnable: boolean
  status: 'retired' | 'current'
}

export interface AiEmployeeTaskTraceSession {
  id: string
  tenant_id: string
  session_type: string
  source_entity_type: string
  source_entity_id: string
  agent_id: string
  model_id: string | null
  agent_loop_version: string
  status: string
  decision_state: string | null
  awaiting_input: boolean
  next_recheck_at: string | null
  lock_status: string
  active_run_id: string | null
  focus_subtask_id: string | null
  focus_subtask_title: string | null
  updated_at: string
  agent_display_name?: string | null
  agent_name?: string | null
  agent_role_name?: string | null
  agent_role?: string | null
}

export interface AiEmployeeTaskTraceRun {
  id: string
  session_id: string
  tenant_id: string
  run_type: string
  execution_mode: string
  decision_state_before: string | null
  decision_state_after: string | null
  stop_reason: string | null
  model_id: string | null
  action_log_id: string | null
  cumulative_prompt_tokens: number
  cumulative_completion_tokens: number
  executed_action_count: number
  started_at: string
  finished_at: string | null
  created_at: string
  updated_at: string
}

export interface AiEmployeeTaskTraceResponse {
  task: Record<string, unknown>
  sessions: AiEmployeeTaskTraceSession[]
  runs: AiEmployeeTaskTraceRun[]
  versions: AgentLoopVersionRecord[]
}

export async function getAgentLoopVersions(): Promise<{ versions: AgentLoopVersionRecord[] }> {
  return requestJson('/api/ai-employees/versions')
}

export interface AiEmployeeManualRunReceipt {
  status: 'accepted'
  version: string
  job_id: string
}

export interface AiEmployeeManualRunObservation {
  job_id: string
  state: string
  result_status: string | null
  run_id: string | null
}

export async function runAiEmployeeTask(input: {
  taskId: string
  agent_loop_version?: string
  request_id: string
}): Promise<AiEmployeeManualRunReceipt> {
  const response = await requestJson<AiEmployeeManualRunReceipt | {
    accepted?: boolean; queue_job_id?: string; version: string
  }>(`/api/ai-employees/tasks/${encodeURIComponent(input.taskId)}/run`, {
    method: 'POST',
    body: JSON.stringify({
      agent_loop_version: input.agent_loop_version,
      request_id: input.request_id,
    }),
  })
  if ('status' in response && response.status === 'accepted' && response.job_id) return response
  if ('accepted' in response && response.accepted === true && response.queue_job_id) {
    return { status: 'accepted', job_id: response.queue_job_id, version: response.version }
  }
  throw new Error('The server did not acknowledge a durable manual run request.')
}

/** Observe the acknowledged durable request through the existing authorized trace endpoint. */
export async function getAiEmployeeManualRunStatus(input: {
  taskId: string
  jobId: string
}): Promise<{ manual_run: AiEmployeeManualRunObservation }> {
  const params = new URLSearchParams({ manual_job_id: input.jobId })
  const result = await requestJson<{ manual_run: AiEmployeeManualRunObservation }>(
    `/api/ai-employees/tasks/${encodeURIComponent(input.taskId)}/trace?${params}`
  )
  if (result.manual_run?.job_id !== input.jobId || typeof result.manual_run.state !== 'string') {
    throw new Error('The manual run status could not be verified.')
  }
  return result
}

export async function getAiEmployeeTaskTrace(input: {
  taskId: string
  agent_loop_version?: string
}): Promise<AiEmployeeTaskTraceResponse> {
  const params = new URLSearchParams()
  if (input.agent_loop_version) {
    params.set('agent_loop_version', input.agent_loop_version)
  }
  const suffix = params.toString() ? `?${params.toString()}` : ''
  return requestJson(`/api/ai-employees/tasks/${encodeURIComponent(input.taskId)}/trace${suffix}`)
}
