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

export type TaskPromptRevisionStatus = 'draft' | 'published' | 'archived'

export interface TaskPromptRevision {
  id: string
  tenant_id: string
  revision_number: number
  status: TaskPromptRevisionStatus
  name: string
  description: string | null
  global_prompt: string
  overlay_prompt: string | null
  protocol_policy_json: {
    default_protocol: 'plan' | 'research' | 'analysis' | 'draft' | 'execution' | 'coordination'
    overlays: Record<string, string>
    required_sections: Record<string, string[]>
  }
  tool_policy_json: {
    injected_tools: string[]
    blocked_tools: string[]
    allowed_categories: string[]
    blocked_categories: string[]
  }
  context_policy_json: {
    enabled_sources: string[]
    required_sources: string[]
    blocked_sources: string[]
  }
  revision_hash: string
  published_at: string | null
  created_by_user_profile_id: string | null
  updated_by_user_profile_id: string | null
  created_at: string
  updated_at: string
}

export interface TaskPromptManifestSegment {
  slot: string
  title: string
  text: string
  included: boolean
  source: string
  reason: string
}

export interface TaskPromptManifestTool {
  tool_key: string
  display_name: string
  description: string
  category: string
  risk_level: string
  read_only: boolean
  requires_approval: boolean
  status: 'injected' | 'available' | 'blocked' | 'excluded'
  reason: string
}

export interface TaskPromptManifestContextSource {
  source: string
  label: string
  included: boolean
  reason: string
}

export interface TaskPromptManifest {
  preview_protocol: string
  active_revision_id: string | null
  active_revision_hash: string | null
  prompt_segments: TaskPromptManifestSegment[]
  context_sources: TaskPromptManifestContextSource[]
  tool_matrix: TaskPromptManifestTool[]
  final_prompt: string
}

export interface TaskPromptState {
  draft_revision: TaskPromptRevision | null
  published_revision: TaskPromptRevision | null
  active_revision: TaskPromptRevision | null
  revisions: TaskPromptRevision[]
  manifest: TaskPromptManifest
}

export async function getTaskPromptState(protocol?: string) {
  const params = new URLSearchParams()
  if (protocol) params.set('protocol', protocol)
  const suffix = params.toString() ? `?${params.toString()}` : ''
  return requestJson<TaskPromptState>(`/api/system/task-prompt${suffix}`)
}

export async function updateTaskPromptDraft(input: {
  name?: string
  description?: string | null
  global_prompt?: string
  overlay_prompt?: string | null
  protocol_policy_json?: Record<string, unknown>
  tool_policy_json?: Record<string, unknown>
  context_policy_json?: Record<string, unknown>
}) {
  return requestJson<{ draft_revision: TaskPromptRevision; state: TaskPromptState }>(
    '/api/system/task-prompt',
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    }
  )
}

export async function publishTaskPromptDraft() {
  return requestJson<{
    published_revision: TaskPromptRevision
    draft_revision: TaskPromptRevision
    state: TaskPromptState
  }>('/api/system/task-prompt/publish', {
    method: 'POST',
  })
}
