import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { TaskApiRequestError } from './tasks'

export type TaskBoardOwnerType = 'none' | 'initiative' | 'goal'

export interface TaskBoard {
  is_test?: boolean
  test_marker_reason?: string
  id: string
  tenant_id: string
  name: string
  description: string | null
  owner_type: TaskBoardOwnerType
  initiative_id: string | null
  initiative_name: string | null
  goal_id: string | null
  goal_title: string | null
  hat_id: string | null
  task_count: number
  archived_at: string | null
  created_at: string
  updated_at: string
}

export interface TaskBoardOwnerOptions {
  initiatives: Array<{
    id: string
    name: string
    hat_id: string
    status: string
  }>
  goals: Array<{
    id: string
    title: string
    initiative_id: string
    initiative_name: string
    hat_id: string
    status: string
  }>
}

export interface CreateTaskBoardInput {
  name: string
  description?: string | null
  owner_type?: TaskBoardOwnerType
  initiative_id?: string | null
  goal_id?: string | null
}

export interface UpdateTaskBoardInput {
  name?: string
  description?: string | null
  owner_type?: TaskBoardOwnerType
  initiative_id?: string | null
  goal_id?: string | null
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function getErrorMessage(body: unknown, fallback: string, statusText: string): string {
  const message =
    typeof (body as any)?.error === 'string'
      ? (body as any).error
      : typeof (body as any)?.error?.message === 'string'
        ? (body as any).error.message
        : null
  if (message) return message
  return statusText ? `${fallback}: ${statusText}` : fallback
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = {
    ...(await getAuthHeaders()),
    ...(init?.headers || {}),
  } as Record<string, string>

  /*
   * A mutation with no body must not claim to carry JSON.
   *
   * `getAuthHeaders` sets `Content-Type: application/json` on everything, which is right for the
   * calls that send an object and wrong for the ones that send nothing: Fastify reads the header,
   * looks for the body it promises, finds none, and answers 400 `FST_ERR_CTP_EMPTY_JSON_BODY`.
   * Archiving a Board is that request, and it failed every time.
   *
   * The two sibling transports in `lib/api/tasks.ts` already drop the header the same way. This is
   * that rule, applied where it was missing rather than worked around at one call site.
   */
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
    // Read the body once and reuse it for both the human-readable message (backward compatible
    // with every existing `error.message` consumer) and the envelope carried on the thrown error,
    // so a caller that wants the backend's code doesn't have to re-fetch or re-parse anything.
    const payload = await readJsonBody(response)
    throw new TaskApiRequestError(
      getErrorMessage(payload, 'Task board request failed', response.statusText),
      response.status,
      payload
    )
  }

  return response.json()
}

export async function getTaskBoards(options: { includeArchived?: boolean } = {}) {
  const params = new URLSearchParams()
  if (options.includeArchived !== undefined) {
    params.set('include_archived', String(options.includeArchived))
  }
  const query = params.toString()
  return requestJson<TaskBoard[]>(`/api/task-boards${query ? `?${query}` : ''}`)
}

export async function getTaskBoardOwnerOptions() {
  return requestJson<TaskBoardOwnerOptions>('/api/task-boards/owner-options')
}

export async function createTaskBoard(input: CreateTaskBoardInput) {
  return requestJson<TaskBoard>('/api/task-boards', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
}

export async function updateTaskBoard(id: string, input: UpdateTaskBoardInput) {
  return requestJson<TaskBoard>(`/api/task-boards/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
}

export async function archiveTaskBoard(id: string) {
  return requestJson<TaskBoard>(`/api/task-boards/${id}/archive`, {
    method: 'POST',
  })
}
