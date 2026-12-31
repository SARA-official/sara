/**
 * Tasks API Client
 *
 * Provides methods for interacting with the tasks API.
 * Supports CRUD operations and Kanban board functionality.
 */

import type {
  TaskBulkAssignmentRequest,
  TaskBulkCommandResponse,
  TaskBulkIdsRequest,
  TaskBulkMoveRequest,
  TaskBulkPriorityRequest,
  TaskBulkStatusRequest,
  TaskReadModelPage,
  TaskReadModelQuery,
} from '@sara/contracts'

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { getCurrentTenantId } from './current-tenant'

/**
 * The sentence a failed response carries, read from a body that has already been parsed.
 *
 * Unchanged in what it produces — the backend's own `error` string, or its `error.message`, or the
 * fallback with the status text. What changed is that it no longer consumes the body: a response
 * body can be read once, and the envelope underneath that sentence is the only place the backend
 * names a *code*, which is what a translated surface renders. So the body is parsed by the caller
 * and handed here, and handed on to `TaskApiRequestError` beside it.
 */
function failureMessage(payload: unknown, statusText: string, fallback: string): string {
  const body = payload as { error?: unknown } | null | undefined
  const message =
    typeof body?.error === 'string'
      ? body.error
      : typeof (body?.error as { message?: unknown } | undefined)?.message === 'string'
        ? ((body?.error as { message: string }).message as string)
        : null
  if (message) return message
  return statusText ? `${fallback}: ${statusText}` : fallback
}

/**
 * The failure every task request throws.
 *
 * `TaskApiRequestError` extends `Error` and carries the same `message` the bare `Error` here used
 * to carry, so nothing that already caught this changes behaviour. What it adds is the status and
 * the unparsed body, which is what `features/tasks/data/api-errors.ts` needs to turn a failure into
 * the backend's own code rather than `UNKNOWN` — a drawer section that says "could not be loaded"
 * without saying why is the disclosure without its receiver.
 */
async function taskRequestFailure(
  response: Response,
  fallback: string
): Promise<TaskApiRequestError> {
  const payload = await readJsonBody(response)
  return new TaskApiRequestError(
    failureMessage(payload, response.statusText, fallback),
    response.status,
    payload
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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
    throw await taskRequestFailure(response, 'Request failed')
  }

  return response.json()
}

function normalizeAssigneeId(
  value: string | null | undefined,
  prefix: 'user:' | 'agent:'
): string | null | undefined {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed) return null
  if (!trimmed.startsWith(prefix)) return trimmed
  const normalized = trimmed.slice(prefix.length).trim()
  return normalized || null
}

export async function getTenantId(): Promise<string | null> {
  return getCurrentTenantId()
}

// Task interfaces matching backend
export interface Task {
  runs_per_day_limit?: number
  runs_today_count?: number
  runs_per_day_limit_active?: boolean
  id: string
  parent_task_id: string | null
  contact_id?: string | null
  company_id?: string | null
  assignee_user_profile_id?: string | null
  assigned_agent_id?: string | null
  ai_assignment_mode?: 'explicit' | 'team_queue'
  ai_routing_keys?: string[]
  ai_assignment_source?: 'explicit' | 'delegated' | 'self_claim'
  ai_assignment_version?: string
  created_by_user_profile_id?: string | null
  created_by_agent_id?: string | null
  opened_by_type?: 'user' | 'agent' | 'system' | null
  opened_by_label?: string | null
  opened_by_avatar_url?: string | null
  opened_by_subtitle?: string | null
  board_id: string | null
  goal_id: string | null
  project_id: string | null
  initiative_id: string | null
  hat_id: string | null
  origin_proposal_id: string | null
  agent_loop_version?: string | null
  title: string
  description: string | null
  status: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'
  control_state?: 'active' | 'paused' | 'stopped'
  paused_at?: string | null
  stopped_at?: string | null
  due_date: string | null
  priority: 'low' | 'medium' | 'high' | 'urgent'
  completed_at: string | null
  tenant_id: string
  subtask_total?: number
  completed_subtask_count?: number
  child_task_count?: number
  comment_count?: number
  ai_employee_active?: boolean
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export interface TaskControlStateResult {
  task: Task
  affected_task_ids: string[]
  affected_subtask_ids: string[]
  archived_task_ids: string[]
}

export interface CreateTaskInput {
  tenant_id?: string
  parent_task_id?: string | null
  contact_id?: string
  company_id?: string | null
  assignee_user_profile_id?: string | null
  assigned_agent_id?: string | null
  ai_assignment_mode?: 'explicit' | 'team_queue'
  ai_routing_keys?: string[]
  board_id?: string | null
  goal_id?: string | null
  project_id?: string
  initiative_id?: string
  hat_id?: string
  agent_loop_version?: string | null
  title: string
  description?: string
  status?: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'
  due_date?: string
  priority?: 'low' | 'medium' | 'high' | 'urgent'
}

export interface UpdateTaskInput {
  runs_per_day_limit?: number
  title?: string
  description?: string
  status?: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'
  due_date?: string | null
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  completed_at?: string
  contact_id?: string | null
  company_id?: string | null
  assignee_user_profile_id?: string | null
  assigned_agent_id?: string | null
  ai_assignment_mode?: 'explicit' | 'team_queue'
  ai_routing_keys?: string[]
  board_id?: string | null
  parent_task_id?: string | null
  goal_id?: string | null
  project_id?: string | null
  initiative_id?: string | null
  hat_id?: string | null
  agent_loop_version?: string | null
}

export interface TaskFilters {
  status?: string
  board_id?: string
  without_board?: boolean
  parent_task_id?: string
  project_id?: string
  initiative_id?: string
  contact_id?: string
  priority?: string
  search?: string
}

export interface KanbanTasks {
  backlog: Task[]
  todo: Task[]
  in_progress: Task[]
  review: Task[]
  done: Task[]
}

export interface TaskSubtask {
  id: string
  task_id: string
  tenant_id: string
  title: string
  completed: boolean
  status:
    | 'pending'
    | 'in_progress'
    | 'waiting_for_human'
    | 'waiting_for_ai'
    | 'blocked'
    | 'completed'
  control_state?: 'active' | 'paused' | 'stopped'
  paused_at?: string | null
  stopped_at?: string | null
  blocked_reason: string | null
  sort_order: number
  assignee_user_profile_id: string | null
  due_date: string | null
  started_at: string | null
  completed_at: string | null
  created_at: string
  updated_at: string
}

export interface TaskCommentMention {
  id: string
  type: 'user' | 'agent'
  user_profile_id: string | null
  agent_id: string | null
  label: string
  avatar_url: string | null
  subtitle: string | null
}

/**
 * What the endpoint says about telling the agent runtime that this comment exists.
 *
 * The comment is stored before the runtime is notified, and the runtime's durability fence refuses
 * wherever agent-runtime activation is off. The endpoint therefore stores the comment, answers 201
 * and states here whether the notification landed — the drawer turns `delivered: false` into a line
 * the reader can act on instead of leaving them to assume SARA has been asked.
 *
 * Optional on the type because it rides on the create response only; a comment read back from the
 * thread carries no such statement.
 */
export interface TaskCommentRuntimeNotification {
  delivered: boolean
  /** The backend's reason for a refusal, e.g. `activation_disabled`; `null` when delivered. */
  reason: string | null
}

export interface TaskComment {
  id: string
  task_id: string
  tenant_id: string
  parent_comment_id: string | null
  body: string
  author_type: 'user' | 'agent'
  author_user_profile_id: string | null
  author_agent_id: string | null
  author_label: string
  author_avatar_url: string | null
  author_subtitle: string | null
  mentions: TaskCommentMention[]
  created_at: string
  updated_at: string
  /** Present on the row returned by a create; never on a row read back from the thread. */
  runtime_notification?: TaskCommentRuntimeNotification
}

export interface TaskHistoryEntry {
  id: string
  activity_id: string
  principal_mail_provenance?: {
    kind: 'principal_mail'
    principal_user_id: string
    principal_display_name: string | null
    session_id: string | null
    run_id: string | null
    step_id: string | null
    tool_name: string
    source_mail_refs: Array<{ kind: string; entity_type?: string; entity_id?: string }>
  } | null
  entity: 'task' | 'subtask'
  entity_id: string
  label: string
  action: 'create' | 'update' | 'delete' | 'soft_delete' | 'restore'
  op: 'I' | 'U' | 'D'
  actor_type: 'user' | 'agent' | 'system'
  actor_label: string
  actor_avatar_url: string | null
  actor_subtitle: string | null
  changed_fields: string[]
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  patch: Record<string, unknown>
  created_at: string
}

/** DB vocabulary of `artifact_output_state_check` (K1); never a receipt projection. */
export type TaskArtifactRefOutputState = 'pending' | 'ready' | 'failed' | 'retired'

export type TaskArtifactRefPresentation =
  | {
      availability: 'available'
      artifact_ref: string
      revision_ref: string
      title: string
      artifact_type: 'chart' | 'diagram' | 'document' | 'presentation' | 'page'
      revision_number: string
      outputs: Array<{ format: string; role: string; state: TaskArtifactRefOutputState }>
    }
  | {
      availability: 'unavailable'
      artifact_ref: string
      revision_ref: string
    }
  | {
      availability: 'invalid_payload'
      artifact_ref: null
      revision_ref: null
    }

export interface TaskResult {
  id: string
  task_id: string
  subtask_id: string | null
  tenant_id: string
  result_type: 'text' | 'markdown' | 'json' | 'link' | 'file' | 'proposal' | 'artifact_ref'
  title: string
  content: string | null
  content_json: Record<string, unknown> | null
  metadata_json: Record<string, unknown>
  status: 'draft' | 'final' | 'superseded'
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  agent_session_step_id: string | null
  created_at: string
  updated_at: string
}

export interface TaskResultValidation {
  task_id: string
  result_id: string | null
  protocol: TaskProtocolResolution
  result_status: 'draft' | 'final' | 'superseded' | null
  result_type: TaskResult['result_type'] | null
  /** PPW-301 bridge projection of an `artifact_ref` result (null for every other type and
      whenever the validated result is not the latest one). Mirrors the core presentation. */
  artifact_ref_view: TaskArtifactRefPresentation | null
  is_valid: boolean
  can_finalize: boolean
  missing_context_sources: string[]
  missing_result_fields: string[]
  missing_sections: string[]
  reasons: string[]
  warnings: string[]
  recommended_next_tools: string[]
}

export type TaskProtocolName =
  | 'plan'
  | 'research'
  | 'analysis'
  | 'draft'
  | 'execution'
  | 'coordination'

export interface TaskProtocolResolution {
  protocol: TaskProtocolName
  source: 'policy' | 'heuristic' | 'fallback'
  reason: string
  confidence: number
  required_context_sources: string[]
  recommended_completion_rule: string
  recommended_next_tools: string[]
}

export interface TaskContextBundle {
  task: Task
  protocol: TaskProtocolResolution
  policy: {
    name: string
    enabled: boolean
    role_mode: string
    autonomy_level: string
    action_rules_json: Record<string, unknown>
    readiness_rules_json: Record<string, unknown>
    followup_rules_json: Record<string, unknown>
    collaboration_rules_json: Record<string, unknown>
    prompt_overlay: string | null
  }
  sources: {
    hat: Record<string, unknown> | null
    resolved_prompt_preview?: Record<string, unknown> | null
    board: Record<string, unknown> | null
    goal: Record<string, unknown> | null
    initiative: Record<string, unknown> | null
    project: Record<string, unknown> | null
    company: Record<string, unknown> | null
    contact: Record<string, unknown> | null
    workspace_brief: Record<string, unknown> | null
    latest_result: TaskResult | null
    recent_comments: Array<Record<string, unknown>>
    recent_timeline_events: Array<Record<string, unknown>>
  }
  available_context_sources: string[]
  context_gaps: string[]
  close_readiness: {
    can_finalize: boolean
    reasons: string[]
  }
}

export interface TaskAssigneeUser {
  is_test?: boolean
  id: string
  tenant_id: string
  display_name: string | null
  full_name: string | null
  email: string | null
  avatar_url: string | null
}

export interface TaskAssigneeAgent {
  agent_key: string | null
  id: string
  tenant_id: string
  name: string | null
  display_name: string | null
  role: string | null
  role_name: string | null
  status: 'active' | 'disabled' | 'archived'
  avatar_url: string | null
}

export interface TaskAssigneeOptions {
  users: TaskAssigneeUser[]
  agents: TaskAssigneeAgent[]
}

/**
 * Get all tasks with optional filters
 */
export async function getTasks(filters?: TaskFilters): Promise<Task[]> {
  const params = new URLSearchParams()
  if (filters?.status) params.set('status', filters.status)
  if (filters?.board_id) params.set('board_id', filters.board_id)
  if (filters?.without_board !== undefined)
    params.set('without_board', String(filters.without_board))
  if (filters?.parent_task_id) params.set('parent_task_id', filters.parent_task_id)
  if (filters?.project_id) params.set('project_id', filters.project_id)
  if (filters?.initiative_id) params.set('initiative_id', filters.initiative_id)
  if (filters?.contact_id) params.set('contact_id', filters.contact_id)
  if (filters?.priority) params.set('priority', filters.priority)
  if (filters?.search) params.set('search', filters.search)
  const query = params.toString()

  const response = await fetch(`${getApiBaseUrl()}/api/tasks${query ? `?${query}` : ''}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch tasks')
  }

  return response.json()
}

/**
 * Get tasks grouped by status (for Kanban board)
 */
export async function getKanbanTasks(
  filters?: Pick<TaskFilters, 'board_id' | 'without_board' | 'project_id' | 'initiative_id'>
): Promise<KanbanTasks> {
  const params = new URLSearchParams()
  if (filters?.board_id) params.set('board_id', filters.board_id)
  if (filters?.without_board !== undefined)
    params.set('without_board', String(filters.without_board))
  if (filters?.project_id) params.set('project_id', filters.project_id)
  if (filters?.initiative_id) params.set('initiative_id', filters.initiative_id)
  const query = params.toString()

  const fetchKanban = async (): Promise<Response> =>
    fetch(`${getApiBaseUrl()}/api/tasks/kanban${query ? `?${query}` : ''}`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })

  let response: Response
  try {
    response = await fetchKanban()
  } catch (firstError) {
    await sleep(250)
    try {
      response = await fetchKanban()
    } catch {
      throw firstError
    }
  }

  if (!response.ok && [401, 500, 502, 503].includes(response.status)) {
    await sleep(250)
    try {
      response = await fetchKanban()
    } catch {
      // keep the original response below
    }
  }

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch kanban tasks')
  }

  return response.json()
}

/**
 * Get a single task by ID
 */
export async function getTaskById(
  id: string,
  options: { includeDeleted?: boolean } = {}
): Promise<Task> {
  const query = options.includeDeleted ? '?include_deleted=true' : ''
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${id}${query}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch task')
  }

  return response.json()
}

export async function getTaskResults(id: string): Promise<TaskResult[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${id}/results`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch task results')
  }

  return response.json()
}

export async function getTaskResultValidation(
  id: string,
  resultId?: string,
  agentId?: string
): Promise<TaskResultValidation> {
  const queryParts = new URLSearchParams()
  if (resultId) queryParts.set('resultId', resultId)
  if (agentId) queryParts.set('agentId', agentId)
  const query = queryParts.toString() ? `?${queryParts.toString()}` : ''
  return requestJson(`/api/tasks/${id}/result-validation${query}`)
}

export async function getTaskProtocol(
  id: string,
  agentId?: string
): Promise<TaskProtocolResolution> {
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
  return requestJson(`/api/tasks/${id}/protocol${query}`)
}

export async function getTaskContextBundle(
  id: string,
  agentId?: string
): Promise<TaskContextBundle> {
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
  return requestJson(`/api/tasks/${id}/context-bundle${query}`)
}

export async function getTaskContextGaps(
  id: string,
  agentId?: string
): Promise<{
  task_id: string
  protocol: TaskProtocolResolution
  missing_context_sources: string[]
  recommended_next_tools: string[]
  reasons: string[]
}> {
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
  return requestJson(`/api/tasks/${id}/context-gaps${query}`)
}

export async function getTaskCloseReadiness(
  id: string,
  agentId?: string
): Promise<{
  task_id: string
  protocol: TaskProtocolResolution
  can_finalize: boolean
  reasons: string[]
  result_status: string | null
  open_subtask_count: number
}> {
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
  return requestJson(`/api/tasks/${id}/close-readiness${query}`)
}

/**
 * Create a new task
 */
export async function createTask(input: CreateTaskInput): Promise<Task> {
  const body: Record<string, unknown> = {
    ...input,
    assignee_user_profile_id: normalizeAssigneeId(input.assignee_user_profile_id, 'user:'),
    assigned_agent_id: normalizeAssigneeId(input.assigned_agent_id, 'agent:'),
  }
  const response = await fetch(`${getApiBaseUrl()}/api/tasks`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to create task')
  }

  return response.json()
}

/**
 * Clone an existing task, including its subtasks and assignee fields.
 */
export async function cloneTask(id: string): Promise<Task> {
  /* The governed envelope rather than `requestJson`: a clone that is refused has to name its own
     code, and a plain `Error` carrying a message is a failure the drawer can only render as an
     unknown one. The route answers 201 with the new task and an error envelope otherwise. */
  return requestTaskEnvelope<Task>(`/api/tasks/${id}/clone`, {
    method: 'POST',
  })
}

/**
 * Update an existing task
 */
export async function updateTask(id: string, input: UpdateTaskInput): Promise<Task> {
  const body: Record<string, unknown> = {
    ...input,
    assignee_user_profile_id: normalizeAssigneeId(input.assignee_user_profile_id, 'user:'),
    assigned_agent_id: normalizeAssigneeId(input.assigned_agent_id, 'agent:'),
  }
  return requestTaskEnvelope<Task>(`/api/tasks/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

/**
 * Move a task to a new status (for Kanban drag-and-drop)
 */
export async function moveTask(id: string, status: Task['status']): Promise<Task> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${id}/move`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ status }),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to move task')
  }

  return response.json()
}

export async function pauseTask(id: string): Promise<TaskControlStateResult> {
  return requestJson(`/api/tasks/${id}/pause`, {
    method: 'POST',
  })
}

export async function resumeTask(id: string): Promise<TaskControlStateResult> {
  return requestJson(`/api/tasks/${id}/resume`, {
    method: 'POST',
  })
}

export async function stopTask(
  id: string,
  input: { archive?: boolean } = {}
): Promise<TaskControlStateResult> {
  return requestJson(`/api/tasks/${id}/stop`, {
    method: 'POST',
    body: JSON.stringify({ archive: Boolean(input.archive) }),
  })
}

/**
 * Delete a task (soft delete)
 */
export async function deleteTask(id: string): Promise<void> {
  const headers = await getAuthHeaders()
  const normalizedHeaders = new Headers(headers as HeadersInit)
  normalizedHeaders.delete('Content-Type')

  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${id}`, {
    method: 'DELETE',
    headers: normalizedHeaders,
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to delete task')
  }
}

export async function getTaskSubtasks(taskId: string): Promise<TaskSubtask[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/subtasks`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch subtasks')
  }

  return response.json()
}

export async function getTaskChildren(taskId: string): Promise<Task[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/children`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch child tasks')
  }

  return response.json()
}

export async function createTaskSubtask(
  taskId: string,
  input: {
    title: string
    assignee_user_profile_id?: string | null
    due_date?: string | null
  }
): Promise<TaskSubtask> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/subtasks`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      title: input.title,
      assignee_user_profile_id: normalizeAssigneeId(input.assignee_user_profile_id, 'user:'),
      due_date: input.due_date ?? null,
    }),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to create subtask')
  }

  return response.json()
}

export async function updateTaskSubtask(
  taskId: string,
  subtaskId: string,
  input: {
    title?: string
    completed?: boolean
    status?:
      | 'pending'
      | 'in_progress'
      | 'waiting_for_human'
      | 'waiting_for_ai'
      | 'blocked'
      | 'completed'
    blocked_reason?: string | null
    sort_order?: number
    assignee_user_profile_id?: string | null
    due_date?: string | null
  }
): Promise<TaskSubtask> {
  const assignee_user_profile_id = normalizeAssigneeId(input.assignee_user_profile_id, 'user:')
  const normalizedInput = {
    ...input,
    assignee_user_profile_id,
  }

  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/subtasks/${subtaskId}`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify(normalizedInput),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to update subtask')
  }

  return response.json()
}

export async function deleteTaskSubtask(taskId: string, subtaskId: string): Promise<void> {
  const headers = new Headers(await getAuthHeaders())
  headers.delete('Content-Type')

  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/subtasks/${subtaskId}`, {
    method: 'DELETE',
    headers,
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to delete subtask')
  }
}

export async function getTaskComments(taskId: string): Promise<TaskComment[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/comments`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch task comments')
  }

  return response.json()
}

export async function getTaskHistory(taskId: string): Promise<TaskHistoryEntry[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/history`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch task history')
  }

  return response.json()
}

export async function createTaskComment(
  taskId: string,
  input: {
    body: string
    parent_comment_id?: string | null
    mentions?: Array<{ user_profile_id?: string | null; agent_id?: string | null }>
  }
): Promise<TaskComment> {
  const response = await fetch(`${getApiBaseUrl()}/api/tasks/${taskId}/comments`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  })

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to create task comment')
  }

  const data = await response.json()
  if (!data || typeof data !== 'object' || typeof data.id !== 'string') {
    /* A 2xx whose body is not a comment is still a failed request, and the drawer's error path only
       recognises the transport's own error: a plain Error collapses to UNKNOWN and loses the
       status. */
    throw new TaskApiRequestError(
      'Task comment response was incomplete',
      response.status,
      data ?? null
    )
  }
  return data as TaskComment
}

export async function getTaskAssigneeOptions(): Promise<TaskAssigneeOptions> {
  const fetchAssignees = async (): Promise<Response> =>
    fetch(`${getApiBaseUrl()}/api/tasks/assignees`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })

  let response: Response
  try {
    response = await fetchAssignees()
  } catch (firstError) {
    await sleep(250)
    try {
      response = await fetchAssignees()
    } catch {
      throw firstError
    }
  }

  if (!response.ok && [401, 500, 502, 503].includes(response.status)) {
    await sleep(250)
    try {
      response = await fetchAssignees()
    } catch {
      // keep the original response below
    }
  }

  if (!response.ok) {
    throw await taskRequestFailure(response, 'Failed to fetch task assignees')
  }

  return response.json()
}

/* -------------------------------------------------------------------------------------------------
 * 1B read model and governed task commands (6B, OD-7)
 *
 * Added beside the existing client rather than inside it. Most legacy functions above throw a
 * plain `Error` carrying an English sentence, which is exactly what a translated surface cannot
 * render. Canonical Tasks surfaces therefore use `requestTaskEnvelope`, which throws
 * `TaskApiRequestError` and preserves the HTTP status and unparsed body.
 * `features/tasks/data/api-errors.ts` puts those two back together into one `AppError`, the same
 * way `features/chat` does with `ChatApiRequestError`.
 *
 * No signature above changed. A caller of `getTasks` or `moveTask` still gets what it always got.
 * ---------------------------------------------------------------------------------------------- */

/**
 * A task request that failed, with everything needed to name the failure.
 *
 * Mirrors `ChatApiRequestError` in `lib/chat-queries.ts` deliberately: two transports that report a
 * failure differently produce two error vocabularies on the surface, and the second one is always
 * the one that is missing a case.
 */
export class TaskApiRequestError extends Error {
  constructor(
    message: string,
    /** The HTTP status of the failed response. */
    readonly status: number,
    /** The parsed response body, or null when it carried none. */
    readonly payload: unknown
  ) {
    super(message)
    this.name = 'TaskApiRequestError'
  }
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/**
 * Request helper for the read model and governed Tasks commands.
 *
 * The body is read once, whether or not the response was ok, because the envelope is the only place
 * the backend names a code. A body that parses to nothing still leaves the status, and the status
 * alone is enough for `normalizeApiError` to tell a denial from a fault.
 */
async function requestTaskEnvelope<T>(path: string, init?: RequestInit): Promise<T> {
  const authHeaders = (await getAuthHeaders()) as Record<string, string>
  const headers = new Headers(authHeaders)

  if (!init?.body) headers.delete('Content-Type')
  else if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })

  const payload = await readJsonBody(response)

  if (!response.ok) {
    throw new TaskApiRequestError(
      response.statusText || `Task request failed with status ${response.status}`,
      response.status,
      payload
    )
  }

  return payload as T
}

/**
 * Serialises a read-model query.
 *
 * The backend schema is `.strict()`, so an unknown parameter is a 400 rather than a value the server
 * ignores. Only the keys the contract names are written, and an absent key is absent rather than
 * empty — `?search=` is not the same request as no search.
 */
function taskReadModelSearchParams(query: TaskReadModelQuery): URLSearchParams {
  const params = new URLSearchParams()
  const write = (name: string, value: string | number | undefined): void => {
    if (value === undefined) return
    const text = String(value)
    if (!text) return
    params.set(name, text)
  }

  write('page', query.page)
  write('page_size', query.page_size)
  write('search', query.search)
  write('status', query.status)
  write('status_not', query.status_not)
  if (query.open_only) params.set('open_only', 'true')
  write('priority', query.priority)
  /* One name, comma-separated: the route accepts a repeated parameter too, and a single request
     line is the cheaper of the two to read in a log. An empty array writes nothing rather than an
     empty parameter, which the route would refuse. */
  write('task_ids', query.task_ids?.join(','))
  write('board_id', query.board_id)
  write('company_id', query.company_id)
  write('project_id', query.project_id)
  write('initiative_id', query.initiative_id)
  if (query.one_off_only) params.set('one_off_only', 'true')
  write('assignee_user_profile_id', query.assignee_user_profile_id)
  write('assigned_agent_id', query.assigned_agent_id)
  write('completed_at_from', query.completed_at_from)
  write('completed_at_to', query.completed_at_to)
  write('sort', query.sort)
  write('direction', query.direction)
  /* Opt-in Flow projection (movement, next todo, ownership). Only Work asks for it; the flag is
     written only when set, so every other caller's request line is unchanged. */
  if ((query as { flow_projection?: boolean }).flow_projection) {
    params.set('flow_projection', 'true')
  }

  return params
}

/**
 * Reads one page of the task read model — the single query behind board, table and detail.
 *
 * `signal` is honoured so a superseded query is cancelled rather than raced (§17.1).
 */
export async function getTaskReadModel(
  query: TaskReadModelQuery = {},
  signal?: AbortSignal
): Promise<TaskReadModelPage> {
  return requestTaskEnvelope<TaskReadModelPage>(taskReadModelPath(query), signal ? { signal } : undefined)
}

export function taskReadModelPath(query: TaskReadModelQuery): string {
  const search = taskReadModelSearchParams(query).toString()
  return `/api/tasks/read-model${search ? `?${search}` : ''}`
}

/** Sets one status on up to 200 tasks in one command. Per-item outcomes come back in `results`. */
export async function bulkTaskStatus(
  input: TaskBulkStatusRequest,
  signal?: AbortSignal
): Promise<TaskBulkCommandResponse> {
  return requestTaskEnvelope<TaskBulkCommandResponse>('/api/tasks/bulk/status', {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  })
}

/** Sets one priority on up to 200 tasks in one command. Per-item outcomes come back in `results`. */
export async function bulkTaskPriority(
  input: TaskBulkPriorityRequest,
  signal?: AbortSignal
): Promise<TaskBulkCommandResponse> {
  return requestTaskEnvelope<TaskBulkCommandResponse>('/api/tasks/bulk/priority', {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  })
}

/** Assigns up to 200 tasks to one user or one AI employee, or unassigns them explicitly. */
export async function bulkTaskAssignment(
  input: TaskBulkAssignmentRequest,
  signal?: AbortSignal
): Promise<TaskBulkCommandResponse> {
  return requestTaskEnvelope<TaskBulkCommandResponse>('/api/tasks/bulk/assignment', {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  })
}

/** Moves up to 200 tasks to one board, optionally setting a status with the same command. */
export async function bulkTaskMove(
  input: TaskBulkMoveRequest,
  signal?: AbortSignal
): Promise<TaskBulkCommandResponse> {
  return requestTaskEnvelope<TaskBulkCommandResponse>('/api/tasks/bulk/move', {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  })
}

/** Deletes up to 200 tasks in one command. Per-item denials arrive as per-item errors. */
export async function bulkTaskDelete(
  input: TaskBulkIdsRequest,
  signal?: AbortSignal
): Promise<TaskBulkCommandResponse> {
  return requestTaskEnvelope<TaskBulkCommandResponse>('/api/tasks/bulk/delete', {
    method: 'POST',
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  })
}
