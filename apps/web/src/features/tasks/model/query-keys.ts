/**
 * Query keys for the tasks screen.
 *
 * The factory is §17.2's, verbatim in shape: `all` → `lists()` → `list(filters)` → `detail(id)`.
 * Two things are added and nothing is replaced — `readModel(query)` for the single 1B query the
 * three views share, and `boards()` for the board list the filter menu reads.
 *
 * Every key nests under `all`, so one `invalidateQueries({ queryKey: taskKeys.all })` after a
 * mutation reaches every view. Nothing in this feature writes an ad hoc string array.
 */

import type { TaskReadModelQuery } from '@sara/contracts'

/**
 * The filter identity of a list query.
 *
 * The read-model query itself is the filter: two queries with the same parameters are the same
 * cache entry, and a query with one parameter more is a different one. It is passed as an object
 * rather than a serialised string because TanStack Query hashes keys structurally, and a string
 * would make `page: 2` and `page: '2'` two entries for one page.
 */
export type TaskListFilters = TaskReadModelQuery

export const taskKeys = {
  all: ['tasks'] as const,
  lists: () => [...taskKeys.all, 'list'] as const,
  list: (filters: TaskListFilters) => [...taskKeys.lists(), filters] as const,
  /**
   * One task, read back through the read model by id.
   *
   * The drawer normally has no entry of its own — it reads the task out of the loaded page. This
   * one exists for the case where that is not possible: a task edited off the filtered page is no
   * longer on any page, and a copy of it does not refresh. `data/use-task-read-model-item.ts` fills
   * it, and every mutation the drawer can issue invalidates it exactly, beside `lists()`.
   */
  detail: (id: string) => [...taskKeys.all, 'detail', id] as const,
  /** One raw Task entity, used only where the read model publishes an id without its name. */
  entity: (id: string) => [...taskKeys.all, 'entity', id] as const,
  runDetails: (runId: string, scopeKey: string) => [...taskKeys.all, 'run-details', scopeKey, runId] as const,
  runTrace: (taskId: string, scopeKey: string) => [...taskKeys.detail(taskId), 'run-trace', scopeKey] as const,
  manualRun: (id: string, jobId: string) => [...taskKeys.detail(id), 'manual-run', jobId] as const,
  /** Normal Tasks whose canonical parent is this Task. This is separate from checklist rows. */
  children: (id: string) => [...taskKeys.entity(id), 'children'] as const,
  /** One page of the 1B read model. Board, table and detail all read this entry. */
  readModel: (query: TaskReadModelQuery) => [...taskKeys.lists(), 'read-model', query] as const,
  /** The task boards behind the board filter and the shell's context list. */
  boards: () => [...taskKeys.all, 'boards'] as const,
  /**
   * What a board may be owned by: the workspace's initiatives and goals.
   *
   * A separate entry from `boards()` because it is a separate published answer — the board list
   * says which boards exist, `GET /api/task-boards/owner-options` says what one may be attached
   * to — and a mutation that changes the first does not change the second.
   */
  boardOwnerOptions: () => [...taskKeys.all, 'board-owner-options'] as const,
  /** Who a task can be assigned to: the workspace's users and its active AI employees. */
  assignees: () => [...taskKeys.all, 'assignees'] as const,
  /**
   * One task's comment thread.
   *
   * Per task rather than per page: the drawer asks for the open task's comments and nothing else,
   * so the list's read model stays the same size whether a task has no comments or forty. It nests
   * under `all` like every other key here, so a mutation that invalidates the feature reaches it.
   */
  comments: (taskId: string) => [...taskKeys.all, 'comments', taskId] as const,
  /**
   * One task's steps, fetched on demand by the open drawer.
   *
   * Nested under `detail(id)` rather than beside it: the steps of a task are part of that task's
   * detail, and nesting means the same `invalidateQueries({ queryKey: taskKeys.all })` that reaches
   * every list also reaches every step list — no second invalidation to remember.
   */
  subtasks: (id: string) => [...taskKeys.detail(id), 'subtasks'] as const,
  /** What has happened to one task: the drawer's "What happened" section. */
  history: (id: string) => [...taskKeys.all, 'history', id] as const,
  /** The results one task has produced. The drawer draws the newest final one. */
  results: (id: string) => [...taskKeys.all, 'results', id] as const,
  /** The backend's judgement on a task's result: what is still missing from it. */
  resultValidation: (id: string) => [...taskKeys.all, 'result-validation', id] as const,
} as const

export type TaskKeys = typeof taskKeys
