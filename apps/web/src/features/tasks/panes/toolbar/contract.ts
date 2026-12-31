/**
 * The 64px page toolbar's prop contract.
 *
 * The toolbar is the first sticky child of the `WorkspaceLayout` scroll owner (OD-3), not a header
 * slot — the board scrolls horizontally underneath it while the lens segments, the view switcher,
 * the search and New task stay put.
 *
 * **The lens counts are the truthful-display rule in miniature.** A count is `number | null`, and
 * `null` is not zero: it means the real number is not published and the segment therefore shows no
 * number at all. The tempting implementation counts the loaded page, which is a sample, and prints
 * "Needs me 12" beside a filter that would return 340. The read model publishes one total per
 * query, so a per-lens count costs one extra query per lens or it costs the truth. A segment with
 * no number is correct; a segment with a plausible number is not.
 *
 * `supported` carries the second truth: `agents` has no read-model parameter at all (see
 * `model/url-state.ts`), so the segment exists, says it cannot be applied, and does not silently
 * render an unfiltered list as if it were filtered.
 */

import type { TasksLayout } from './layout'
import type { SavedViewsModel } from './ViewsMenu'
import type { ReactNode } from 'react'
import type { TasksAssigneeOption } from './filter-state'
import type { TasksGroupMenuProps } from './popovers/TasksGroupMenu'
import type { TasksDisplayMenuProps } from './popovers/TasksDisplayMenu'

import type {
  TaskWorkflowStatusKey,
  TaskPriorityKey,
  TaskSortDirection,
  TaskSortKey,
} from '@sara/contracts'

import type { TasksLensKey, TasksUrlState, TasksView } from '../../model/url-state'

/** One lens segment. */
export interface TasksLensView {
  key: TasksLensKey
  /** The real number of matches, or null when it is not published. Never a loaded-page length. */
  count: number | null
  /** False when the lens has no backend expression and cannot be honoured. */
  supported: boolean
}

/** The subset of URL state the filter menu writes. */
export type TasksFilterSelection = Pick<
  TasksUrlState,
  | 'status'
  | 'priority'
  | 'boardId'
  | 'projectId'
  | 'initiativeId'
  | 'assigneeUserProfileId'
  | 'assignedAgentId'
>

/**
 * One choice in the filter menu.
 *
 * `label` is user content — a board name, a user's name — and is never translated. A choice with
 * no label is not rendered as its id (UI-004); it is not rendered.
 */
export interface TasksFilterOption {
  isTest?: boolean
  testMarkerReason?: string
  isFavorite?: boolean
  id: string
  label: string
  /**
   * How many tasks the board holds, when the board list publishes it.
   *
   * Optional and nullable for the same reason a lens count is: `null` is not zero. The board
   * endpoint sends a real `task_count`, so the board header prints it; a surface handed options
   * without one prints no number rather than a plausible one.
   */
  count?: number | null
}

/** Custom records keep their query semantics while using the same toolbar controls. */
export interface RecordBoardToolbarControls {
  filterContent: ReactNode
  filterCount?: number
  filterDisabled?: boolean
  sortContent: ReactNode
  sortDisabled?: boolean
  displayContent: ReactNode
  displayOpen?: boolean
  onDisplayOpenChange?: (open: boolean) => void
  createLabel: string
  /** Visible text of the create button when the full label is only the accessible name. */
  createShortLabel?: string
  searchLabel?: string
  /** Saved views of this record board, drawn in the Views dropdown. */
  savedViews?: SavedViewsModel
}

/** One removable active-filter chip. The label is already translated. */
export interface TasksFilterChip {
  id: string
  label: string
  onRemove: () => void
}

/** One status group of the header progress bar. */
export interface BoardProgressSegment {
  key: 'done' | 'review' | 'inProgress' | 'todo'
  count: number
}

/**
 * The header bar's numbers. Only built when they are real counts of the whole board (never a
 * loaded page); the header draws no bar otherwise.
 */
export interface BoardProgress {
  segments: readonly BoardProgressSegment[]
  total: number
  completed: number
}

export interface BoardTestModeControl {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}

export interface TasksToolbarProps {
  /** The board-wide Test mode switch inside the Display panel. */
  testMode?: BoardTestModeControl
  recordControls?: RecordBoardToolbarControls
  /** @deprecated Ignored: the board header moved to `panes/header/BoardHeader.tsx`. */
  showBoardHeader?: boolean
  /** Fixed scopes may omit viewer lenses that would change the owning route's authority scope. */
  showLenses?: boolean
  /** Reserve the toolbar's boxes without exposing an unresolved board or control mode. */
  layoutPending?: boolean
  /** @deprecated Ignored: the board picker moved to the rail/header switcher. */
  openBoardMenuRequest?: boolean
  onManageColumns?: () => void
  manageColumnsBusy?: boolean
  /** The Group popover replaces the single "edit columns" button when the host can regroup. */
  groupControls?: TasksGroupMenuProps
  /** The Display popover (density and properties); the Test mode switch is added to it. */
  displayControls?: Omit<TasksDisplayMenuProps, 'extra'>
  /** @deprecated Ignored: the favourite star moved to `panes/header/BoardHeader.tsx`. */
  onToggleFavorite?: (boardId: string) => void
  /** @deprecated Ignored (header moved). */
  favoriteBusy?: boolean
  /** @deprecated Ignored: the board picker moved to the rail/header switcher. */
  testBoardsExpanded?: boolean
  /** @deprecated Ignored: the board picker moved to the rail/header switcher. */
  onTestBoardsExpandedChange?: (expanded: boolean) => void

  /** Saved views for hosts that have them (record boards pass them through `recordControls`). */
  savedViews?: SavedViewsModel
  /** The layout drawn. Defaults to the one the URL view implies. Timeline and Calendar are not URL views. */
  layout?: TasksLayout
  onLayoutChange?: (layout: TasksLayout) => void
  /** Removable chips for the filters that are on. */
  chips?: readonly TasksFilterChip[]
  /** Something differs from the plain layout, so Reset (and Save view) are offered. */
  filtersDirty?: boolean
  onResetFilters?: () => void
  /** @deprecated Ignored: the meta line moved to `panes/header/BoardHeader.tsx`. */
  boardMeta?: string | null
  /** @deprecated Ignored: the progress bar moved to `panes/header/BoardHeader.tsx`. */
  progress?: BoardProgress | null

  lenses: readonly TasksLensView[]
  activeLens: TasksLensKey
  onLensChange: (lens: TasksLensKey) => void

  view: TasksView
  onViewChange: (view: TasksView) => void

  /** The search term in the URL. The backend searches; this feature never filters loaded rows. */
  search: string
  onSearchChange: (search: string) => void
  /** The collapsing field: 28px closed, 206px open. */
  searchExpanded: boolean
  onSearchExpandedChange: (expanded: boolean) => void

  filters: TasksFilterSelection
  onFiltersChange: (change: Partial<TasksFilterSelection>) => void
  /** The excluded status (`status_not`) and its setter; both offer the "is not" operator in the filter menu. */
  statusNot?: TaskWorkflowStatusKey | null
  onStatusNotChange?: (status: TaskWorkflowStatusKey | null) => void
  /** People and AI employees the assignee condition can pick. */
  assigneeOptions?: readonly TasksAssigneeOption[]
  /** The signed-in profile. Present: the "Assigned to me" quick filter works. */
  viewerUserProfileId?: string | null
  /** The published total of the current query. Absent or null: the filter menu prints no count. */
  resultCount?: number | null
  /** The unfiltered total of the board when Core publishes it. Absent or null: no "of N". */
  resultTotal?: number | null
  /** Boards with their task counts; only used for the "of N" total. The board is chosen in the header. */
  boardOptions: readonly TasksFilterOption[]
  /** Statuses offered by the filter menu — including `cancelled`, which is a filter, not a lane. */
  statusOptions: readonly TaskWorkflowStatusKey[]
  priorityOptions: readonly TaskPriorityKey[]

  /** Table-view sort. Machine keys only; a display label is never a sort key (6B.2). */
  sort: TaskSortKey
  onSortChange: (sort: TaskSortKey) => void

  /**
   * The direction the sort currently runs in (W2-B extension, optional).
   *
   * A sort key without a direction is half a sort: "by due date" does not say whether the overdue
   * work is at the top or at the bottom, and a menu that shows the key but not the direction
   * describes the query inaccurately. Both members are optional so a surface that offers no
   * direction control — the wave-0 screen does not — keeps compiling and simply renders the key
   * list without a direction group, rather than rendering a direction it cannot change.
   */
  direction?: TaskSortDirection
  onDirectionChange?: (direction: TaskSortDirection) => void

  /** @deprecated Ignored: Add task moved to `panes/header/BoardHeader.tsx`. */
  onCreateTask?: () => void
  /** @deprecated Ignored: creating moved with Add task to the header. */
  createDisabled?: boolean

  /** @deprecated Ignored: the gear moved to `panes/header/BoardHeader.tsx`. */
  onBoardSettings?: () => void
  /** @deprecated Ignored: rename moved with the board header. */
  onRenameBoard?: (boardId: string, name: string) => void | Promise<void>
  /** @deprecated Ignored: archive moved with the board header. */
  onArchiveBoard?: (boardId: string, name: string) => void | Promise<void>
  /** The name of the field the board is grouped by, shown on the grouping control. Defaults to "Status". */
  groupLabel?: string
  /** @deprecated Ignored: the board switcher moved to the rail/header. */
  onCreateBoard?: () => void
  /** @deprecated Ignored: the board switcher moved to the rail/header. */
  recordBoardOptions?: readonly TasksFilterOption[]
  /** @deprecated Ignored: the board switcher moved to the rail/header. */
  onOpenRecordBoard?: (boardId: string) => void
  /** @deprecated Ignored: the board switcher moved to the rail/header. */
  currentRecordBoardId?: string | null
  /** @deprecated Ignored: dropping a task on a board lived in the removed board picker. */
  onDropTaskOnBoard?: (taskId: string, boardId: string) => void

  /** True while a command is in flight. Reported, never used to hide the controls. */
  busy?: boolean
}
