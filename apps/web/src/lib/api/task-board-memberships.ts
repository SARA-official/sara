import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { TaskApiRequestError } from './tasks'

export type BoardMembershipEffect = 'include' | 'exclude'
export type BoardMembershipResolvedEffect = BoardMembershipEffect | 'none'
export type BoardMembershipOriginKind = 'legacy_primary' | 'explicit' | 'scope' | 'query' | 'pinned'

export interface BoardMembershipOriginSummary {
  id: string
  origin_kind: BoardMembershipOriginKind
  effect: BoardMembershipEffect
  origin_key: string
  board_scope_id: string | null
  created_by: string | null
}

export interface BoardMembershipSummary {
  id: string
  board_id: string
  object_ref_id: string
  is_active: boolean
  resolved_effect: BoardMembershipResolvedEffect
  winning_origin_kind: BoardMembershipOriginKind | null
  version: string
  board: {
    id: string
    name: string
    archived_at: string | null
  }
  origins: BoardMembershipOriginSummary[]
}

export type BoardMembershipMode = 'legacy' | 'dual_write' | 'membership'

export interface TaskBoardMembershipsResponse {
  task_id: string
  primary_board_id: string | null
  memberships: BoardMembershipSummary[]
  /**
   * Rollout mode the read was served under. Optional: a Core older than the read-side capability
   * fields omits both, and the caller then keeps its previous assumptions.
   */
  mode?: BoardMembershipMode
  /** False while Core answers the explicit-membership mutation routes with 503. */
  mutations_enabled?: boolean
}

export interface ExplicitBoardMembershipMutationResponse {
  membership: BoardMembershipSummary | null
  changed: boolean
}

type RawBoardMembershipSummary = Omit<BoardMembershipSummary, 'version'> & {
  version: string | number
}

type RawTaskBoardMembershipsResponse = Omit<TaskBoardMembershipsResponse, 'memberships'> & {
  memberships: RawBoardMembershipSummary[]
}

type RawExplicitBoardMembershipMutationResponse = Omit<
  ExplicitBoardMembershipMutationResponse,
  'membership'
> & {
  membership: RawBoardMembershipSummary | null
}

/**
 * Extends `TaskApiRequestError` rather than `Error` so `toTaskAppError`
 * (`features/tasks/data/api-errors.ts`) recognises it as a transport failure and reads its status
 * and parsed body through the shared envelope, instead of collapsing every membership failure —
 * including a 403 — to the generic unknown-error sentence.
 */
export class TaskBoardMembershipApiError extends TaskApiRequestError {
  readonly code: string | null

  constructor(message: string, status: number, code: string | null, payload: unknown = null) {
    super(message, status, payload)
    this.name = 'TaskBoardMembershipApiError'
    this.code = code
  }
}

export function isTaskBoardMembershipApiError(
  error: unknown
): error is TaskBoardMembershipApiError {
  return error instanceof TaskBoardMembershipApiError
}

function normalizeMembership(membership: RawBoardMembershipSummary): BoardMembershipSummary {
  return {
    ...membership,
    version: String(membership.version),
  }
}

async function readError(response: Response): Promise<TaskBoardMembershipApiError> {
  let message = response.statusText || 'Board membership request failed'
  let code: string | null = null
  let payload: unknown = null

  try {
    const body = await response.json()
    payload = body
    if (typeof body?.error === 'string') {
      message = body.error
    } else if (body?.error && typeof body.error === 'object') {
      if (typeof body.error.message === 'string') message = body.error.message
      if (typeof body.error.code === 'string') code = body.error.code
    }
    if (!code && typeof body?.code === 'string') code = body.code
  } catch {
    // Keep the status-derived fallback for non-JSON failures.
  }

  // The parsed body travels as `payload` so `toTaskAppError` can read the same envelope this
  // client already extracted `message`/`code` from, instead of every failure — a 403 included —
  // collapsing to the generic unknown-error sentence.
  return new TaskBoardMembershipApiError(message, response.status, code, payload)
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = {
    ...(await getAuthHeaders()),
    ...(init?.headers || {}),
  } as Record<string, string>
  const method = (init?.method || 'GET').toUpperCase()
  const hasBody = init?.body !== undefined && init.body !== null && String(init.body).length > 0

  if (!hasBody && ['PUT', 'DELETE'].includes(method)) {
    delete headers['Content-Type']
  }

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })

  if (!response.ok) throw await readError(response)
  return response.json()
}

export async function getTaskBoardMemberships(
  taskId: string
): Promise<TaskBoardMembershipsResponse> {
  const response = await requestJson<RawTaskBoardMembershipsResponse>(
    `/api/tasks/${encodeURIComponent(taskId)}/boards`
  )
  return {
    ...response,
    memberships: response.memberships.map(normalizeMembership),
  }
}

export async function setExplicitTaskBoardMembership(
  taskId: string,
  boardId: string,
  effect: BoardMembershipEffect
): Promise<ExplicitBoardMembershipMutationResponse> {
  const response = await requestJson<RawExplicitBoardMembershipMutationResponse>(
    `/api/tasks/${encodeURIComponent(taskId)}/boards/${encodeURIComponent(boardId)}/explicit`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ effect }),
    }
  )
  return {
    ...response,
    membership: response.membership ? normalizeMembership(response.membership) : null,
  }
}

export async function clearExplicitTaskBoardMembership(
  taskId: string,
  boardId: string
): Promise<ExplicitBoardMembershipMutationResponse> {
  const response = await requestJson<RawExplicitBoardMembershipMutationResponse>(
    `/api/tasks/${encodeURIComponent(taskId)}/boards/${encodeURIComponent(boardId)}/explicit`,
    { method: 'DELETE' }
  )
  return {
    ...response,
    membership: response.membership ? normalizeMembership(response.membership) : null,
  }
}

export interface BoardManualEntry {
  membershipId: string
  objectType: 'task' | 'custom_entity_record'
  objectId: string
  /** Null when the caller may not see the title. */
  title: string | null
}

type RawBoardMembershipListItem = RawBoardMembershipSummary & {
  object: { object_type: 'task' | 'custom_entity_record'; object_id: string; title: string | null }
}

/**
 * Every entry a Board holds because someone added it by hand (an active explicit include), Tasks and
 * records alike. Pages through the canonical Board membership list (`origin=explicit`) until its
 * cursor ends, so the list and its count are exact.
 */
export async function listBoardManualEntries(boardId: string): Promise<BoardManualEntry[]> {
  const entries: BoardManualEntry[] = []
  let cursor: string | null = null
  for (;;) {
    const query: string = `state=active&origin=explicit&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    const page: { items: RawBoardMembershipListItem[]; next_cursor: string | null } =
      await requestJson(`/api/boards/${encodeURIComponent(boardId)}/memberships?${query}`)
    for (const item of page.items) {
      entries.push({
        membershipId: item.id,
        objectType: item.object.object_type,
        objectId: item.object.object_id,
        title: item.object.title,
      })
    }
    if (!page.next_cursor) return entries
    cursor = page.next_cursor
  }
}

/** Take one entry off a Board by hand: a Task through the task route, a record through the object route. */
export async function removeBoardManualEntry(boardId: string, entry: BoardManualEntry): Promise<void> {
  if (entry.objectType === 'task') {
    await clearExplicitTaskBoardMembership(entry.objectId, boardId)
    return
  }
  await requestJson(
    `/api/objects/records/${encodeURIComponent(entry.objectId)}/boards/${encodeURIComponent(boardId)}`,
    { method: 'DELETE' }
  )
}
