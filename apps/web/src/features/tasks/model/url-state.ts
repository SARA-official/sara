/**
 * The URL is the filter state (§17.5).
 *
 * Everything a reader can narrow the screen with — the lens, the view, the filters, the sort, the
 * page, and the task whose drawer is open — lives in the query string, so a filtered view is a
 * link, a refresh keeps it, and the back button undoes exactly one narrowing. No other store holds
 * any of it.
 *
 * Two rules make the parse total:
 *
 * - **Invalid becomes default, never an error.** A hand-edited `?priority=urgen` renders the
 *   unfiltered screen; it does not throw inside a render and blank the route (6B.2). Every reader
 *   below returns the default for anything it does not recognise.
 * - **Default is absent.** `serializeTasksUrlState` writes only what differs from the default, so
 *   the plain screen is `/tasks` and a shared link contains exactly the narrowings its sender made.
 *   A URL that repeated every default would make two identical views look like two different ones.
 *
 * The parameter names are short because a reader sees them. The values are machine keys, never
 * display labels — a sort by `due_date` is the same link in both locales.
 */

import type { TaskPriorityKey, TaskReadModelQuery, TaskSortDirection, TaskSortKey } from '@sara/contracts'
import { TASK_WORKFLOW_STATUS_KEYS, type TaskWorkflowStatusKey } from '@sara/contracts/src/task-keys'

import { isTaskPriorityKey } from './priority'

// Read-only virtual view; never pass this sentinel to a board mutation.
export const UNASSIGNED_TASK_BOARD = 'none'

/** Which of the two renderings of the one query is showing. */
export type TasksView = 'board' | 'table'

/**
 * The toolbar's three lenses.
 *
 * A lens is a saved question, expressed entirely in read-model parameters — it is not a second
 * filter mechanism. `needsMe` and `agents` need one parameter each that the reader's identity
 * supplies, which is why `toTaskReadModelQuery` takes a viewer.
 */
export type TasksLensKey = 'everything' | 'needsMe' | 'agents'

export const TASKS_VIEWS = ['board', 'table'] as const
export const TASKS_LENS_KEYS = ['everything', 'needsMe', 'agents'] as const
export const TASK_SORT_KEYS = [
  'created_at',
  'updated_at',
  'title',
  'due_date',
  'priority',
  'status',
  'assignee',
] as const
export const TASK_SORT_DIRECTIONS = ['asc', 'desc'] as const

/** The backend's own defaults, restated so the client can omit what it would only repeat. */
export const TASKS_DEFAULT_SORT: TaskSortKey = 'created_at'
export const TASKS_DEFAULT_DIRECTION: TaskSortDirection = 'desc'
export const TASKS_DEFAULT_PAGE = 1
export const TASKS_DEFAULT_PAGE_SIZE = 50
/** `page_size` ceiling from the read-model schema. A larger request is a 400, not a bigger page. */
export const TASKS_MAX_PAGE_SIZE = 100
/** `search` ceiling from the read-model schema. */
export const TASKS_MAX_SEARCH_LENGTH = 200

export interface TasksUrlState {
  view: TasksView
  lens: TasksLensKey
  /** A single status. The read model takes one; there is no exclude-expression (see `board-model`). */
  status: TaskWorkflowStatusKey | null
  /** A status to leave out (`status_not`). Meaningless next to `status`, which wins. */
  statusNot: TaskWorkflowStatusKey | null
  priority: TaskPriorityKey | null
  boardId: string | null
  projectId: string | null
  initiativeId: string | null
  assigneeUserProfileId: string | null
  assignedAgentId: string | null
  /** Free text, sent to the backend. The client never searches a loaded page. */
  search: string | null
  sort: TaskSortKey
  direction: TaskSortDirection
  page: number
  pageSize: number
  /** The task whose drawer is open, or null. Shareable: a link can open a drawer. */
  taskId: string | null
}

export const DEFAULT_TASKS_URL_STATE: TasksUrlState = {
  view: 'board',
  lens: 'everything',
  status: null,
  statusNot: null,
  priority: null,
  boardId: null,
  projectId: null,
  initiativeId: null,
  assigneeUserProfileId: null,
  assignedAgentId: null,
  search: null,
  sort: TASKS_DEFAULT_SORT,
  direction: TASKS_DEFAULT_DIRECTION,
  page: TASKS_DEFAULT_PAGE,
  pageSize: TASKS_DEFAULT_PAGE_SIZE,
  taskId: null,
}

/** The parameter names, in one place, so the parser and the serialiser cannot drift. */
export const TASKS_URL_PARAM = {
  view: 'view',
  lens: 'lens',
  status: 'status',
  statusNot: 'status_not',
  priority: 'priority',
  boardId: 'board',
  projectId: 'project',
  initiativeId: 'initiative',
  assigneeUserProfileId: 'assignee',
  assignedAgentId: 'agent',
  search: 'q',
  sort: 'sort',
  direction: 'dir',
  page: 'page',
  pageSize: 'size',
  taskId: 'task',
} as const

/** Whatever `useSearchParams` returns, and a plain `URLSearchParams`, both satisfy this. */
export interface ReadableSearchParams {
  get(name: string): string | null
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

function readEnum<T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T {
  if (typeof raw !== 'string') return fallback
  return allowed.indexOf(raw as T) >= 0 ? (raw as T) : fallback
}

function readOptionalUuid(raw: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return UUID_PATTERN.test(trimmed) ? trimmed : null
}

function readOptionalSearch(raw: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.slice(0, TASKS_MAX_SEARCH_LENGTH)
}

function readBoundedInteger(
  raw: string | null,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) return fallback
  const value = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(value) || value < minimum || value > maximum) return fallback
  return value
}

function readOptionalStatus(raw: string | null): TaskWorkflowStatusKey | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return TASK_WORKFLOW_STATUS_KEYS.indexOf(trimmed as TaskWorkflowStatusKey) >= 0
    ? (trimmed as TaskWorkflowStatusKey)
    : null
}

function readOptionalPriority(raw: string | null): TaskPriorityKey | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return isTaskPriorityKey(trimmed) ? trimmed : null
}

/** Reads the whole state out of a query string. Total: every input produces a renderable state. */
export function parseTasksUrlState(params: ReadableSearchParams | null): TasksUrlState {
  if (!params) return DEFAULT_TASKS_URL_STATE

  return {
    view: readEnum(params.get(TASKS_URL_PARAM.view), TASKS_VIEWS, DEFAULT_TASKS_URL_STATE.view),
    lens: readEnum(params.get(TASKS_URL_PARAM.lens), TASKS_LENS_KEYS, DEFAULT_TASKS_URL_STATE.lens),
    status: readOptionalStatus(params.get(TASKS_URL_PARAM.status)),
    statusNot: readOptionalStatus(params.get(TASKS_URL_PARAM.statusNot)),
    priority: readOptionalPriority(params.get(TASKS_URL_PARAM.priority)),
    boardId:
      params.get(TASKS_URL_PARAM.boardId) === UNASSIGNED_TASK_BOARD
        ? UNASSIGNED_TASK_BOARD
        : readOptionalUuid(params.get(TASKS_URL_PARAM.boardId)),
    projectId: readOptionalUuid(params.get(TASKS_URL_PARAM.projectId)),
    initiativeId: readOptionalUuid(params.get(TASKS_URL_PARAM.initiativeId)),
    assigneeUserProfileId: readOptionalUuid(params.get(TASKS_URL_PARAM.assigneeUserProfileId)),
    assignedAgentId: readOptionalUuid(params.get(TASKS_URL_PARAM.assignedAgentId)),
    search: readOptionalSearch(params.get(TASKS_URL_PARAM.search)),
    sort: readEnum(params.get(TASKS_URL_PARAM.sort), TASK_SORT_KEYS, TASKS_DEFAULT_SORT),
    direction: readEnum(
      params.get(TASKS_URL_PARAM.direction),
      TASK_SORT_DIRECTIONS,
      TASKS_DEFAULT_DIRECTION
    ),
    page: readBoundedInteger(
      params.get(TASKS_URL_PARAM.page),
      TASKS_DEFAULT_PAGE,
      1,
      Number.MAX_SAFE_INTEGER
    ),
    pageSize: readBoundedInteger(
      params.get(TASKS_URL_PARAM.pageSize),
      TASKS_DEFAULT_PAGE_SIZE,
      1,
      TASKS_MAX_PAGE_SIZE
    ),
    taskId: readOptionalUuid(params.get(TASKS_URL_PARAM.taskId)),
  }
}

/** Writes only what differs from the default. Round-trips with `parseTasksUrlState`. */
export function serializeTasksUrlState(state: TasksUrlState): URLSearchParams {
  const params = new URLSearchParams()
  const write = (name: string, value: string | number | null, fallback: unknown): void => {
    if (value === null || value === fallback) return
    params.set(name, String(value))
  }

  write(TASKS_URL_PARAM.view, state.view, DEFAULT_TASKS_URL_STATE.view)
  write(TASKS_URL_PARAM.lens, state.lens, DEFAULT_TASKS_URL_STATE.lens)
  write(TASKS_URL_PARAM.status, state.status, null)
  write(TASKS_URL_PARAM.statusNot, state.statusNot, null)
  write(TASKS_URL_PARAM.priority, state.priority, null)
  write(TASKS_URL_PARAM.boardId, state.boardId, null)
  write(TASKS_URL_PARAM.projectId, state.projectId, null)
  write(TASKS_URL_PARAM.initiativeId, state.initiativeId, null)
  write(TASKS_URL_PARAM.assigneeUserProfileId, state.assigneeUserProfileId, null)
  write(TASKS_URL_PARAM.assignedAgentId, state.assignedAgentId, null)
  write(TASKS_URL_PARAM.search, state.search, null)
  write(TASKS_URL_PARAM.sort, state.sort, TASKS_DEFAULT_SORT)
  write(TASKS_URL_PARAM.direction, state.direction, TASKS_DEFAULT_DIRECTION)
  write(TASKS_URL_PARAM.page, state.page, TASKS_DEFAULT_PAGE)
  write(TASKS_URL_PARAM.pageSize, state.pageSize, TASKS_DEFAULT_PAGE_SIZE)
  write(TASKS_URL_PARAM.taskId, state.taskId, null)

  return params
}

/** The canonical route. The drawer travels in the query string, like the chat conversation (D-8). */
export const TASKS_ROUTE = '/tasks'

export function toTasksHref(state: TasksUrlState): string {
  const query = serializeTasksUrlState(state).toString()
  return query ? `${TASKS_ROUTE}?${query}` : TASKS_ROUTE
}

/**
 * Applies a change and resets the page when the change makes the old page number meaningless.
 *
 * Page 4 of a filter is not page 4 of a different filter, and keeping the number is how a reader
 * ends up on an empty screen that has results. Only an explicit page change keeps the page.
 */
export function withTasksUrlState(
  state: TasksUrlState,
  change: Partial<TasksUrlState>
): TasksUrlState {
  const next = { ...state, ...change }
  const pageWasSet = Object.prototype.hasOwnProperty.call(change, 'page')
  const narrowingChanged =
    next.lens !== state.lens ||
    next.status !== state.status ||
    next.statusNot !== state.statusNot ||
    next.priority !== state.priority ||
    next.boardId !== state.boardId ||
    next.projectId !== state.projectId ||
    next.initiativeId !== state.initiativeId ||
    next.assigneeUserProfileId !== state.assigneeUserProfileId ||
    next.assignedAgentId !== state.assignedAgentId ||
    next.search !== state.search ||
    next.sort !== state.sort ||
    next.direction !== state.direction ||
    next.pageSize !== state.pageSize

  if (pageWasSet || !narrowingChanged) return next
  return { ...next, page: TASKS_DEFAULT_PAGE }
}

/** True when anything narrows the result — what tells "no matches" from "nothing exists". */
export function hasActiveTaskFilters(state: TasksUrlState): boolean {
  return (
    state.lens !== DEFAULT_TASKS_URL_STATE.lens ||
    state.status !== null ||
    state.statusNot !== null ||
    state.priority !== null ||
    state.boardId !== null ||
    state.projectId !== null ||
    state.initiativeId !== null ||
    state.assigneeUserProfileId !== null ||
    state.assignedAgentId !== null ||
    state.search !== null
  )
}

/** Clears every narrowing, keeping the rendering choices. The reset the empty state offers. */
export function clearTaskFilters(state: TasksUrlState): TasksUrlState {
  return {
    ...DEFAULT_TASKS_URL_STATE,
    view: state.view,
    sort: state.sort,
    direction: state.direction,
    pageSize: state.pageSize,
    taskId: state.taskId,
  }
}

/** Who is looking. A lens needs it; nothing else does. */
export interface TasksViewer {
  userProfileId: string | null
}

/**
 * The read-model query for a state.
 *
 * The only place URL state becomes backend parameters, so there is exactly one answer to "what did
 * the screen ask for". Two properties matter:
 *
 * - The lens is applied here, in parameters, and never as a filter over loaded rows. `needsMe`
 *   narrows to the reader's own assigned tasks; with no viewer it narrows nothing, because a lens
 *   that silently showed everyone's work would be worse than one that is unavailable.
 * - `agents` has no parameter to express it. `assigned_agent_id` names one AI employee and there is
 *   no "assigned to any agent" predicate in the read model — so the lens cannot be honoured and
 *   `lensSupported` says so. The toolbar renders the truth rather than a filter that does nothing.
 *   Blocker against 1B.
 */
export interface TaskReadModelQueryPlan {
  query: TaskReadModelQuery
  /** False when the active lens has no backend expression. The surface must disclose it. */
  lensSupported: boolean
}

export function toTaskReadModelQueryPlan(
  state: TasksUrlState,
  viewer: TasksViewer
): TaskReadModelQueryPlan {
  const query: TaskReadModelQuery = {
    page: state.page,
    page_size: state.pageSize,
    sort: state.sort,
    direction: state.direction,
  }

  if (state.search) query.search = state.search
  if (state.status) query.status = state.status
  if (state.statusNot) query.status_not = state.statusNot
  if (state.priority) query.priority = state.priority
  if (state.boardId) query.board_id = state.boardId
  if (state.projectId) query.project_id = state.projectId
  if (state.initiativeId) query.initiative_id = state.initiativeId
  if (state.assigneeUserProfileId) query.assignee_user_profile_id = state.assigneeUserProfileId
  if (state.assignedAgentId) query.assigned_agent_id = state.assignedAgentId

  let lensSupported = true

  if (state.lens === 'needsMe') {
    if (viewer.userProfileId) query.assignee_user_profile_id = viewer.userProfileId
    else lensSupported = false
  }

  if (state.lens === 'agents') lensSupported = false

  return { query, lensSupported }
}

/** The query alone, for callers that have already dealt with the lens. */
export function toTaskReadModelQuery(
  state: TasksUrlState,
  viewer: TasksViewer
): TaskReadModelQuery {
  return toTaskReadModelQueryPlan(state, viewer).query
}
