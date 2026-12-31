/**
 * Public surface of the tasks feature. The route imports `TasksScreen` and nothing else.
 *
 * One convention holds across everything exported here: **every catalogue key this feature produces
 * is fully qualified** — `tasks.priority.high`, `tasks.relations.noBoard`, `errors.TASK_BULK_EMPTY`
 * — and is resolved with the root translator. A single sentence on this screen can draw from
 * `tasks.*`, `status.*` and `errors.*` at once, and a namespaced translator would resolve one of
 * the three and print the rest as their own names.
 */

export { TasksScreen } from './TasksScreen'

/* ---- model ------------------------------------------------------------------------------------ */

export {
  BOARD_COLUMN_KEYS,
  BOARD_EXCLUDED_STATUS_KEYS,
  clampBoardPosition,
  isBoardColumnKey,
  toBoardView,
  type BoardColumnKey,
  type BoardColumnView,
  type BoardView,
} from './model/board-model'
export {
  TASK_LABEL_ORDER,
  hasTaskLabel,
  orderTaskLabels,
  taskDueTone,
  type TaskDueTone,
} from './model/due'
export {
  TASK_PRIORITY_KEYS,
  isTaskPriorityKey,
  taskPriorityMark,
  taskPriorityTranslationKey,
  type TaskPriorityMark,
} from './model/priority'
export { taskKeys, type TaskKeys, type TaskListFilters } from './model/query-keys'
export {
  TASK_RELATION_PLACEHOLDER_KEY,
  findTaskCard,
  taskDetailPosition,
  toTaskCardView,
  toTaskCardViews,
  toTaskDetailView,
  toTaskPageInfoView,
  toTaskPageView,
  type TaskAssigneeView,
  type TaskCardView,
  type TaskDetailPosition,
  type TaskDetailPositionPageInfo,
  type TaskDetailView,
  type TaskPageInfoView,
  type TaskPageView,
  type TaskProgressView,
  type TaskRelationKind,
  type TaskRelationView,
} from './model/read-model'
export {
  EMPTY_TASK_SELECTION,
  TASK_BULK_MAX_IDS,
  checkSelectionForCommand,
  clearTaskSelection,
  isPageSelectionPartial,
  isTaskSelected,
  isWholePageSelected,
  retainLoaded,
  selectAllOnPage,
  toggleTaskSelection,
  type TaskSelectionCommandCheck,
  type TaskSelectionState,
} from './model/selection'
export { toTranslationValues, type TranslationValues } from './model/translation-values'
export {
  DEFAULT_TASKS_URL_STATE,
  TASKS_DEFAULT_DIRECTION,
  TASKS_DEFAULT_PAGE,
  TASKS_DEFAULT_PAGE_SIZE,
  TASKS_DEFAULT_SORT,
  TASKS_LENS_KEYS,
  TASKS_MAX_PAGE_SIZE,
  TASKS_MAX_SEARCH_LENGTH,
  TASKS_ROUTE,
  TASKS_URL_PARAM,
  TASKS_VIEWS,
  TASK_SORT_DIRECTIONS,
  TASK_SORT_KEYS,
  clearTaskFilters,
  hasActiveTaskFilters,
  parseTasksUrlState,
  serializeTasksUrlState,
  toTaskReadModelQuery,
  toTaskReadModelQueryPlan,
  toTasksHref,
  withTasksUrlState,
  type ReadableSearchParams,
  type TaskReadModelQueryPlan,
  type TasksLensKey,
  type TasksUrlState,
  type TasksView,
  type TasksViewer,
} from './model/url-state'

/* ---- data ------------------------------------------------------------------------------------- */

export { FORBIDDEN_ERROR_CODES, isForbiddenError, toTaskAppError } from './data/api-errors'
export {
  EMPTY_TASK_BULK_OUTCOME,
  TASK_BULK_COMMAND_KINDS,
  hasRetryableFailure,
  retryableFailureIds,
  taskBulkOutcomeMessageKey,
  taskBulkOutcomeValues,
  toTaskBulkOutcome,
  type TaskBulkCommandKind,
  type TaskBulkFailureView,
  type TaskBulkOutcome,
  type TaskBulkOutcomeKind,
} from './data/bulk-commands'
export {
  TASK_READ_MODEL_STALE_TIME_MS,
  useTaskReadModel,
  type UseTaskReadModelOptions,
} from './data/tasks-read-model'
export {
  TASK_ASSIGNEE_OPTIONS_STALE_TIME_MS,
  useTaskAssigneeOptions,
} from './data/use-task-assignee-options'
export { TASK_BOARDS_STALE_TIME_MS, useTaskBoards } from './data/use-task-boards'
export {
  useTaskBulkCommand,
  type TaskBulkResult,
  type TaskBulkVariables,
  type UseTaskBulkCommandOptions,
} from './data/use-task-bulk'
export {
  useTaskCreate,
  type TaskCreateVariables,
  type UseTaskCreateOptions,
} from './data/use-task-create'
export {
  TaskMoveRejectedError,
  applyOptimisticMove,
  createTaskMoveSequencer,
  toTaskMoveFailure,
  useTaskMove,
  type TaskMoveFailure,
  type TaskMoveSequencer,
  type TaskMoveVariables,
  type UseTaskMoveOptions,
} from './data/use-task-move'

/* ---- panes ------------------------------------------------------------------------------------ */

export { TaskBoard } from './panes/board/TaskBoard'
export type { TaskBoardColumnView, TaskBoardDensity, TaskBoardProps } from './panes/board/contract'
export { TaskDetail } from './panes/detail/TaskDetail'
export type {
  TaskAssigneeOption,
  TaskDetailFailure,
  TaskDetailProps,
} from './panes/detail/contract'
export { TaskSelectionBar } from './panes/selection/TaskSelectionBar'
export type { TaskSelectionBarProps } from './panes/selection/contract'
export { TasksStateNotice } from './panes/states/TasksStateNotice'
export {
  TASKS_STATE_KINDS,
  TASKS_STATE_MESSAGE_KEY,
  type TasksStateAction,
  type TasksStateKind,
  type TasksStateNoticeProps,
} from './panes/states/contract'
export { TasksTable } from './panes/table/TasksTable'
export { TASK_TABLE_SORTABLE_KEYS, type TasksTableProps } from './panes/table/contract'
export { TasksToolbar } from './panes/toolbar/TasksToolbar'
export type {
  TasksFilterOption,
  TasksFilterSelection,
  TasksLensView,
  TasksToolbarProps,
} from './panes/toolbar/contract'
