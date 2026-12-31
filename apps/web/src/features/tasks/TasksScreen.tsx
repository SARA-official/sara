'use client'

/**
 * The `/tasks` screen.
 *
 * `WorkspaceLayout` owns the route's vertical scroll; the board lanes own horizontal scroll, and
 * the 44px toolbar is that
 * container's first sticky child (OD-3, `TasksScreen.module.css`).
 *
 * Five decisions are made here and nowhere else:
 *
 * - **One query.** `useTaskReadModel` is called once. Board, table and drawer are three renderings
 *   of the same `TaskPageView`; switching between them changes no request (6B.1).
 * - **The URL is the state.** Every narrowing round-trips through `parseTasksUrlState` and
 *   `toTasksHref`, so a filtered board is a link and the back button undoes one narrowing. Nothing
 *   filter-shaped lives in React state.
 * - **Selection is the loaded page, and it is pruned when the page changes.** `retainLoaded` runs
 *   whenever the loaded ids change, so a selection cannot survive a page change and then be acted
 *   on. The bar says the scope out loud.
 * - **Empty has three different meanings and three different renderings.** No tasks, no matches,
 *   and no access are separate states; a denial is never drawn as emptiness.
 * - **Nothing is requested here.** `@/lib/api/tasks` owns the transport and `data/` owns the hooks.
 *
 * The toolbar and shell share the task-board query, bulk priority is one governed command over the
 * selected ids, and the drawer's priority and due-date fields use the canonical single-task PATCH.
 * These are commands rather than local projections: the read-model page is invalidated after each
 * mutation and remains the one answer rendered by board, table and drawer.
 *
 * What the screen cannot do yet, stated rather than faked: it has no `user_profile_id`. The
 * Supabase session carries an auth id, the read model filters on a profile id, and the only place
 * the mapping exists is `GET /api/user/profile` — which this screen does not read to draw a
 * toolbar. So the "Needs me" lens is reported unsupported instead of quietly returning everyone's
 * work, and "Agents" is unsupported because the read model has no "assigned to any agent"
 * predicate at all. Both are blockers against 1B, not omissions here.
 */

import { useAuth } from '@/lib/supabase/auth-context'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'

import {
  STATUS_TRANSLATION_KEY,
  type TaskWorkflowStatusKey,
  type BoardViewRead,
} from '@sara/contracts'

import { ToastAction } from '@/design-system'
import { useBoardQueryWorkspace, type BoardQueryWorkspaceProps } from '@/features/boards/TaskQueryPreviewScreen'
import { isLegacyTaskKanbanView } from '@/features/boards/boardSavedViewAdapter'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { BoardRoute } from '@/components/boards/BoardRoute'
import { readBoards } from '@/lib/api/boards'
import { BoardColumnsSkeleton, BoardToolbarSkeleton, TaskRowsSkeleton } from './panes/board/BoardLoadingSkeleton'
import { taskKeys } from './model/query-keys'
import { listBoardViews } from '@/lib/api/board-views'
import { useActivityDestination } from '@/lib/activity/destination'
import { toast } from '@/lib/toast'

import { toTaskAppError, isForbiddenError } from './data/api-errors'
import type { TaskBulkOutcome } from './data/bulk-commands'
import { useTaskAssigneeOptions } from './data/use-task-assignee-options'
import { useTaskBoards } from './data/use-task-boards'
import { useTaskBoardPreferences } from './data/use-task-board-preferences'
import {
  useTaskBulkCommand,
  type TaskBulkRequestFailure,
  type TaskBulkVariables,
} from './data/use-task-bulk'
import { useTaskClone } from './data/use-task-clone'
import { useTaskCreate } from './data/use-task-create'
import { useBoardTestMode } from './data/use-board-test-mode'
import { useRecordBoard } from './data/use-record-board'
import { useBoardSwitcher } from './data/use-board-switcher'
import { useTaskMove, type TaskMoveFailure, type TaskMoveVariables } from './data/use-task-move'
import { toTaskDetailFailure, useTaskUpdate } from './data/use-task-update'
import { useTaskReadModel } from './data/tasks-read-model'
import { useTaskReadModelItem } from './data/use-task-read-model-item'
import { toBoardView, type BoardColumnKey } from './model/board-model'
import { findTaskCard, taskDetailPosition, type TaskCardView, type TaskDetailView } from './model/read-model'
import {
  EMPTY_TASK_SELECTION,
  TASK_BULK_MAX_IDS,
  isPageSelectionPartial,
  isWholePageSelected,
  retainLoaded,
  selectAllOnPage,
  toggleTaskSelection,
} from './model/selection'
import {
  DEFAULT_TASKS_URL_STATE,
  TASKS_LENS_KEYS,
  TASKS_URL_PARAM,
  clearTaskFilters,
  hasActiveTaskFilters,
  parseTasksUrlState,
  toTaskReadModelQueryPlan,
  toTasksHref,
  UNASSIGNED_TASK_BOARD,
  withTasksUrlState,
  type TasksUrlState,
  type TasksViewer,
} from './model/url-state'
import { TaskBoard } from './panes/board/TaskBoard'
import { resolveQuickAddAssignee, type QuickAddDraft } from './panes/board/quick-add'
import { TaskTimeline } from './panes/timeline/TaskTimeline'
import { TaskCalendar } from './panes/calendar/TaskCalendar'
import { useTaskBoardRealtime } from './data/use-task-board-realtime'
import { BoardSettingsPanel } from '@/features/boards/BoardSettingsPanel'
import { useTaskBoardMutations } from './data/use-task-board-mutations'
import { TaskDetail } from './panes/detail/TaskDetail'
import { NewTaskDrawer } from './panes/detail/NewTaskDrawer'
import { useNewTaskShortcut } from './panes/detail/useNewTaskShortcut'
import type { TaskDetailFailure } from './panes/detail/contract'
import { TaskSelectionBar } from './panes/selection/TaskSelectionBar'
import { TasksStateNotice } from './panes/states/TasksStateNotice'
import type { TasksStateKind } from './panes/states/contract'
import { TasksTable } from './panes/table/TasksTable'
import { TasksToolbar } from './panes/toolbar/TasksToolbar'
import { BoardHeader } from './panes/header/BoardHeader'
import { TasksPhoneFooter } from './panes/header/TasksPhoneFooter'
import { ProjectRail } from './panes/rail/ProjectRail'
import { ProjectSwitcher } from './panes/rail/ProjectSwitcher'
import { useProjectChrome } from './panes/rail/use-project-chrome'
import { useTaskFilterChips } from './panes/toolbar/popovers/useTaskFilterChips'
import type { BoardProgress, TasksFilterChip, TasksLensView, TasksToolbarProps } from './panes/toolbar/contract'
import { isDateLayout, layoutOfView, viewOfLayout, type TasksDateLayout, type TasksLayout } from './panes/toolbar/layout'
import { TasksScreenFrame } from './TasksScreenFrame'
import { ProjectScreen } from './project/ProjectScreen'
import { useOrderProjectOfBoard } from './data/use-project'
import styles from './TasksScreen.module.css'

/** No viewer identity is available on this route yet. See the file header. */
const ANONYMOUS_VIEWER: TasksViewer = { userProfileId: null }

/** Every workflow status is offered as a filter — including cancelled, which is a filter (OD-4). */
const STATUS_FILTER_OPTIONS: readonly TaskWorkflowStatusKey[] = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
]

const PRIORITY_FILTER_OPTIONS = ['low', 'medium', 'high', 'urgent'] as const

/**
 * One assignment command's variables, for a set of ids.
 *
 * Both sides are always sent, because assignment is exclusive: handing a task to a user takes it
 * off the AI employee that held it, and sending only the side that was chosen would leave a task
 * claiming two holders. `null` on both is explicit unassignment.
 *
 * It is a function beside the screen rather than a callback inside it because two mutations issue
 * this same command -- the selection bar's and the drawer's -- and the shape they send has to be
 * one thing, not two that happen to agree today.
 */
function assignmentVariables(
  ids: readonly string[],
  assignee: { kind: 'user' | 'agent'; id: string } | null
): TaskBulkVariables {
  return {
    kind: 'assignment',
    ids,
    assigneeUserProfileId: assignee?.kind === 'user' ? assignee.id : null,
    assignedAgentId: assignee?.kind === 'agent' ? assignee.id : null,
  }
}

/**
 * The project header and rail for every board type and every loading frame: built from the board
 * list alone, so they never wait for the board's content and look the same on each board (round 3).
 */
function useShellChrome(
  boardId: string | null,
  actions: {
    onAddTask?: () => void
    addTaskDisabled?: boolean
    progress?: BoardProgress | null
    onSettings?: () => void
    onManageFields?: () => void
    onArchive?: (boardId: string, name: string) => void | Promise<void>
  }
) {
  const t = useTranslations('tasks')
  const chrome = useProjectChrome(boardId)
  const allLabel = chrome.isRecordBoard ? t('rail.allEntries') : t('rail.allWork')
  const aside = chrome.railOpen ? (
    <ProjectRail
      allLabel={allLabel}
      onCollapse={() => chrome.setRailOpen(false)}
      switcher={chrome.switcherProps}
      taskCount={chrome.taskCount}
    />
  ) : null
  const header = (
    <BoardHeader
      title={allLabel}
      favorite={chrome.favorite}
      favoriteDisabled={chrome.favoriteBusy}
      onToggleFavorite={chrome.toggleFavorite}
      onSettings={actions.onSettings}
      onManageFields={actions.onManageFields}
      onArchive={boardId && actions.onArchive ? () => void actions.onArchive?.(boardId, chrome.switcherProps.activeName) : undefined}
      boardName={chrome.switcherProps.activeName}
      onAddTask={actions.onAddTask ?? (() => {})}
      addTaskDisabled={actions.addTaskDisabled ?? !actions.onAddTask}
      progress={actions.progress ?? null}
      railClosed={!chrome.railOpen}
      onOpenRail={() => chrome.setRailOpen(true)}
      switcher={<ProjectSwitcher {...chrome.switcherProps} compact subline={null} />}
    />
  )
  const footer = (
    <TasksPhoneFooter
      newDisabled={actions.addTaskDisabled ?? !actions.onAddTask}
      onNew={actions.onAddTask ?? (() => {})}
    />
  )
  return { header, aside, footer, dialog: chrome.createDialog }
}

export function TasksScreen({ boardId, queryWorkspace = false }: { boardId?: string; queryWorkspace?: boolean } = {}) {
  const searchParams = useSearchParams()
  const selectedBoardId = boardId ?? parseTasksUrlState(searchParams).boardId
  if (queryWorkspace) {
    const queryBoardId = searchParams.get('boardId') ?? searchParams.get('board')
    return queryBoardId ? <ConfiguredBoardTasksScreen key={queryBoardId} boardId={queryBoardId} queryWorkspace /> : <NativeTasksScreen restoreLastBoard={false} />
  }
  return selectedBoardId && selectedBoardId !== UNASSIGNED_TASK_BOARD
    /* A board that does not exist is one card, on this address as on /boards/<id>. */
    ? <BoardRoute key={selectedBoardId} boardId={selectedBoardId}><ConfiguredBoardTasksScreen boardId={selectedBoardId} /></BoardRoute>
    : <NativeTasksScreen />
}

/**
 * The Timeline / Calendar mount point. The layout switch sets `layout`; both panes draw the same
 * loaded page the board draws. When the board has more tasks than that page holds, the sentence
 * says so: a date view never implies it shows everything.
 */
function DateLayoutSlot({ layout, tasks, total, onOpenTask }: {
  layout: TasksDateLayout
  tasks: TaskCardView[]
  total: number
  onOpenTask: (taskId: string) => void
}) {
  /* The "loaded N of M" note lives inside each pane, where the prototype puts such a line. */
  return (
    <div className={`${styles.content} ${styles.dateContent}`} data-sara-tasks-layout={layout}>
      {layout === 'timeline'
        ? <TaskTimeline tasks={tasks} total={total} onOpenTask={onOpenTask} />
        : <TaskCalendar tasks={tasks} total={total} onOpenTask={onOpenTask} />}
    </div>
  )
}

function QueryConfiguredTasksScreen({ options, renderToolbar, auxiliary, intro, dateLayoutContent = null, header, aside, footer }: {
  options: BoardQueryWorkspaceProps
  dateLayoutContent?: ReactNode
  renderToolbar?: (props: TasksToolbarProps) => ReactNode
  auxiliary?: ReactNode
  intro?: ReactNode
  /** The project header and rail of the native task board; absent, the board's own title is drawn. */
  header?: ReactNode
  aside?: ReactNode
  footer?: ReactNode
}) {
  const testMode = useBoardTestMode()
  const query = useBoardQueryWorkspace({ ...options, showTestData: testMode.showTestData })
  const toolbarProps = {
    ...query.toolbarProps,
    testMode: { checked: testMode.showTestData, onCheckedChange: testMode.setShowTestData },
  }
  const chrome = useShellChrome(options.boardId ?? null, {
    onAddTask: toolbarProps.onCreateTask,
    progress: toolbarProps.progress ?? null,
    onSettings: toolbarProps.onBoardSettings,
    onManageFields: toolbarProps.onManageColumns,
    onArchive: toolbarProps.onArchiveBoard,
  })
  return (
    <TasksScreenFrame
      heading={query.heading}
      intro={intro}
      aside={header ? aside : chrome.aside}
      header={header ?? chrome.header}
      footer={footer ?? chrome.footer}
      toolbarPending={toolbarProps.layoutPending}
      toolbar={renderToolbar ? renderToolbar(toolbarProps) : <TasksToolbar {...toolbarProps} />}
    >
      {dateLayoutContent ?? <div className={styles.content}>
        <div className={query.contentKind === 'board' ? styles.board : query.contentKind === 'table' ? styles.table : undefined}
          data-sara-tasks-board-shell={query.contentKind === 'board' || undefined}>
          {query.content}
        </div>
      </div>}
      {query.overlays}
      {auxiliary}
      {header ? null : chrome.dialog}
    </TasksScreenFrame>
  )
}

function BoardColumnsEditor({ options }: { options: BoardQueryWorkspaceProps }) {
  return useBoardQueryWorkspace({ ...options, columnsEditorOnly: true }).overlays
}

/** Loading content in the shape of the view the address asks for, in the shell the real view uses. */
function BoardLoadingContent() {
  const view = useSearchParams().get('view')
  if (view === 'table' || view === 'list')
    return (
      <div className={styles.content}>
        <div className={styles.table}>
          <TaskRowsSkeleton />
        </div>
      </div>
    )
  return (
    <div className={styles.content}>
      <div className={styles.board} data-sara-tasks-board-shell>
        <BoardColumnsSkeleton />
      </div>
    </div>
  )
}

/** Board type supplies data and commands to the same screen, toolbar and board panes. */
function ConfiguredBoardTasksScreen({ boardId, queryWorkspace = false }: { boardId: string; queryWorkspace?: boolean }) {
  const directory = useQuery({ queryKey: ['boards', 'directory'], queryFn: () => readBoards() })
  /* Read beside the directory: a board of an order project draws the project screen in this shell. */
  const orderProject = useOrderProjectOfBoard(boardId)
  const t = useTranslations('tasks')
  const entry = directory.data?.find(board => board.id === boardId)
  /* While the directory decides the board type, the header and rail are already the real ones;
     only the content area is a skeleton. */
  const chrome = useShellChrome(boardId, { addTaskDisabled: true })
  if (orderProject.project) return <ProjectScreen project={orderProject.project} />
  if (directory.isPending || orderProject.pending) return <TasksScreenFrame heading={t('screen.title')} header={chrome.header} aside={chrome.aside} footer={chrome.footer} toolbar={<BoardToolbarSkeleton />}><BoardLoadingContent /></TasksScreenFrame>
  if (entry?.isTaskBoard === true || entry?.primaryEntityTypeId === null) return <NativeTasksScreen boardId={boardId} />
  return queryWorkspace ? <QueryConfiguredTasksScreen options={{ boardId }} /> : <RecordConfiguredTasksScreen boardId={boardId} />
}

function RecordConfiguredTasksScreen({ boardId }: { boardId: string }) {
  const board = useRecordBoard(boardId)
  const chrome = useShellChrome(boardId, {
    onAddTask: board.toolbarProps.onCreateTask,
    progress: board.toolbarProps.progress ?? null,
    onSettings: board.toolbarProps.onBoardSettings,
    onManageFields: board.toolbarProps.onManageColumns,
    onArchive: board.toolbarProps.onArchiveBoard,
  })
  if (board.isTaskBoard) return <NativeTasksScreen boardId={boardId} />
  return (
    <TasksScreenFrame
      heading={board.heading}
      header={chrome.header}
      aside={chrome.aside}
      footer={chrome.footer}
      toolbarPending={board.toolbarProps.layoutPending}
      toolbar={<TasksToolbar {...board.toolbarProps} />}
    >
      <div className={styles.content}>
        {board.view === 'board' ? (
          <div className={styles.board} data-sara-tasks-board-shell>
            {board.boardProps ? <TaskBoard {...board.boardProps} /> : board.loading ? <BoardColumnsSkeleton /> : null}
          </div>
        ) : (
          <div className={styles.table}>{board.table ?? (board.loading ? <TaskRowsSkeleton /> : null)}</div>
        )}
        {board.notice}
      </div>
      {board.overlays}
      {chrome.dialog}
    </TasksScreenFrame>
  )
}

function NativeTasksScreen({ boardId, restoreLastBoard = true }: { boardId?: string; restoreLastBoard?: boolean } = {}) {
  const pathname = usePathname()
  const testMode = useBoardTestMode()
  const t = useTranslations('tasks')
  const root = useTranslations()
  const router = useRouter()
  const searchParams = useSearchParams()
  const [pendingTaskId, setPendingTaskId] = useState<string | null | undefined>(undefined)
  const [initialSelectionResolved, setInitialSelectionResolved] = useState(
    () => !restoreLastBoard || Boolean(boardId) || Boolean(searchParams.toString())
  )

  const urlState = useMemo(() => {
    const state = parseTasksUrlState(searchParams)
    state.taskId = pendingTaskId !== undefined ? pendingTaskId : state.taskId
    return boardId ? { ...state, boardId } : state
  }, [searchParams, boardId, pendingTaskId])
  useEffect(() => {
    if (pendingTaskId !== undefined && parseTasksUrlState(searchParams).taskId === pendingTaskId) {
      setPendingTaskId(undefined)
    }
  }, [searchParams, pendingTaskId])

  /* The shell sidebar and this filter read one cache entry. The endpoint already excludes archived
     boards; the menu drops an unnamed option rather than rendering its id. */
  const boardsQuery = useTaskBoards()
  const boardPreferences = useTaskBoardPreferences(
    () => toast.error({ title: t('toolbar.board.preferenceError') }),
    urlState.boardId
  )
  /* While restoring the saved board, keep the skeleton up and wait to fetch the selected tasks. */
  const initialSelectionPending =
    !initialSelectionResolved && !boardPreferences.readError && !boardsQuery.isError
  const plan = useMemo(() => toTaskReadModelQueryPlan(urlState, ANONYMOUS_VIEWER), [urlState])
  const taskQuery = useMemo(() => ({ ...plan.query, flow_projection: true }), [plan.query])
  const query = useTaskReadModel(taskQuery, { enabled: !initialSelectionPending })

  /* Bound once, and named without the transport verb: the route-wide guard forbids that call
     shape in `features/` and re-reading a cache entry is not the thing it forbids. */
  const refetchTasks = query.refetch

  const items = useMemo(() => query.data?.items ?? [], [query.data])
  const pageInfo = query.data?.pageInfo ?? null
  const loadedIds = useMemo(() => items.map((item) => item.id), [items])

  const [selection, setSelection] = useState(EMPTY_TASK_SELECTION)
  const [moveAnnouncement, setMoveAnnouncement] = useState<string | null>(null)
  const [moveFailure, setMoveFailure] = useState<TaskMoveFailure | null>(null)
  /* What just happened to a Board, said out loud once. Two things write it: a Board change that
     takes the task out of the Board the route is filtered by (a card still on screen needs no
     sentence explaining that it is), and an archive from the Board manager. Both are the same kind
     of sentence about the same subject, so they share one piece of state rather than racing two. */
  const [boardAnnouncement, setBoardAnnouncement] = useState<string | null>(null)
  const [bulkOutcome, setBulkOutcome] = useState<TaskBulkOutcome | null>(null)
  const [bulkFailure, setBulkFailure] = useState<TaskBulkRequestFailure | null>(null)
  const [detailFailure, setDetailFailure] = useState<TaskDetailFailure | null>(null)
  /* What the drawer's own commands just did, in the reader's language. It is said inside the
     drawer, not on the screen behind it: the drawer is `aria-modal`, so a live region out here is
     one the reader is not in. Delete is the exception and says so where it lands — see below. */
  const [detailAnnouncement, setDetailAnnouncement] = useState<string | null>(null)
  const [columnsManageRequest, setColumnsManageRequest] = useState(0)
  /* The Add task drawer: the header button, the C key and an empty board's create action open it. */
  const [newTaskOpen, setNewTaskOpen] = useState(false)
  const [workspaceRevision, setWorkspaceRevision] = useState(0)
  const [columnsEditingBoardId, setColumnsEditingBoardId] = useState<string | null>(null)
  const columnsCommittedViewId = useRef<string | null>(null)
  const [ownColumnDefaults, setOwnColumnDefaults] = useState<
    Record<
      string,
      | {
          queryDefault: boolean
          legacyViewIds: string[]
        }
      | 'error'
    >
  >({})
  /* Whether the collapsing search field is open. It is not URL state: a link carries the term
     (`?q=`), not the shape of the control that typed it, and a URL that recorded "the search box is
     open" would make two identical result lists two different links. A shared link that does carry
     a term opens the field anyway — see the `searchExpanded` prop below. */
  const [searchExpanded, setSearchExpanded] = useState(false)
  /* Timeline and Calendar are layout state, not URL views; Board and List stay URL views. */
  const [dateLayout, setDateLayout] = useState<TasksDateLayout | null>(null)
  /* Board settings is the one window of the board menu ("Einstellungen"). */
  const [boardSettingsOpen, setBoardSettingsOpen] = useState(false)
  /* Archive from the header's board menu (the gear). */
  const boardMutations = useTaskBoardMutations({
    onArchived: (_board, variables) => {
      if (urlState.boardId === variables.boardId) navigate({ boardId: null })
      setBoardAnnouncement(t('boards.manage.archived', { name: variables.name }))
    },
    onFailure: () => toast.error({ title: t('toolbar.board.commandFailed') }),
  })
  const queryClient = useQueryClient()
  /* What a drawer command did after the drawer was gone. Delete is the only one: it closes the
     drawer, so its sentence cannot be said inside it. */
  const [taskActionAnnouncement, setTaskActionAnnouncement] = useState<string | null>(null)

  /* Who the loaded tasks can be handed to. A separate published answer from a separate endpoint:
     the read model says who holds a task, never who could. Empty until it answers — and empty is
     what makes the assign control absent rather than empty. */
  const assigneeQuery = useTaskAssigneeOptions()
  const assigneeOptions = useMemo(() => assigneeQuery.data ?? [], [assigneeQuery.data])
  /* "Mir zugewiesen": the signed-in reader is the assignee option with the login e-mail. */
  const { user: authUser } = useAuth()
  const viewerUserProfileId = useMemo(() => {
    const email = authUser?.email?.trim().toLowerCase()
    if (!email) return null
    return assigneeOptions.find((option) => option.kind === 'user' && option.email?.trim().toLowerCase() === email)?.id ?? null
  }, [assigneeOptions, authUser?.email])

  /* One switcher source for /tasks and /boards/<id>: task boards (own task count first), record
     boards, and the single function that opens either kind. */
  const switcher = useBoardSwitcher(boardPreferences)
  const boardOptions = switcher.taskBoards
  const recordBoardOptions = switcher.recordBoards

  const boardFilterOptions = useMemo(
    () => [
      {
        id: UNASSIGNED_TASK_BOARD,
        label: t('toolbar.board.unassigned'),
        count: query.isPlaceholderData ? null : query.data?.unassignedCount,
      },
      ...boardOptions,
    ],
    [boardOptions, query.data?.unassignedCount, query.isPlaceholderData, t]
  )

  /* A board destination is the selected, server-published Board — never the unfiltered task
     screen. The URL may contain an id that is stale, foreign, or archived; until the authoritative
     board list contains it, there is no destination metadata to expose. */
  const selectedBoard = useMemo(
    () =>
      urlState.boardId
        ? ((boardsQuery.data ?? []).find((board) => board.id === urlState.boardId) ?? null)
        : null,
    [boardsQuery.data, urlState.boardId]
  )

  useEffect(() => {
    if (!selectedBoard) return
    const controller = new AbortController()
    void listBoardViews(selectedBoard.id, controller.signal)
      .then((views) => {
        if (controller.signal.aborted) return
        const preferred =
          views.find((entry) => entry.visibility === 'private' && entry.is_default) ??
          views.find((entry) => entry.visibility === 'shared' && entry.is_default)
        setOwnColumnDefaults((current) => ({
          ...current,
          [selectedBoard.id]: {
            queryDefault: Boolean(preferred?.config && !isLegacyTaskKanbanView(preferred.config)),
            legacyViewIds: views
              .filter((view) => isLegacyTaskKanbanView(view.config))
              .map((view) => view.id),
          },
        }))
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setOwnColumnDefaults((current) => ({ ...current, [selectedBoard.id]: 'error' }))
      })
    return () => controller.abort()
  }, [selectedBoard?.id, workspaceRevision])
  const columnViews = selectedBoard ? ownColumnDefaults[selectedBoard.id] : undefined
  const columnViewsReady = columnViews !== undefined && columnViews !== 'error'
  const selectedQueryViewId = searchParams.get('savedView')
  const legacyQueryView =
    columnViewsReady &&
    selectedQueryViewId !== null &&
    columnViews.legacyViewIds.includes(selectedQueryViewId)
  const explicitQueryView = columnViewsReady && selectedQueryViewId !== null && !legacyQueryView
  const editingColumns = selectedBoard !== null && columnsEditingBoardId === selectedBoard.id
  // Editing native columns keeps the existing board and toolbar mounted behind the dialog.
  const usingBoardColumns = Boolean(
    selectedBoard && columnViewsReady && (columnViews.queryDefault || explicitQueryView)
  )
  // QueryTaskBoard owns the subscription when the configured columns are rendered instead.
  useTaskBoardRealtime(!usingBoardColumns)
  useEffect(() => {
    if (
      editingColumns &&
      selectedQueryViewId === columnsCommittedViewId.current &&
      selectedQueryViewId !== null
    ) {
      setColumnsEditingBoardId(null)
      columnsCommittedViewId.current = null
    }
  }, [editingColumns, selectedQueryViewId, columnViews])

  const columnsSaved = (saved: BoardViewRead) => {
    if (!selectedBoard || !saved.is_default) return
    columnsCommittedViewId.current = saved.id
    setOwnColumnDefaults((current) => {
      const previous = current[selectedBoard.id]
      return {
        ...current,
        [selectedBoard.id]: {
          queryDefault: !isLegacyTaskKanbanView(saved.config),
          legacyViewIds: previous && previous !== 'error' ? previous.legacyViewIds : [],
        },
      }
    })
  }

  /* Selection is the loaded page. When the page changes, whatever is no longer on it is gone —
     which is what makes the scope a property of the state rather than a promise in a comment. */
  useEffect(() => {
    setSelection((current) => retainLoaded(current, loadedIds))
  }, [loadedIds])

  const wholePageSelected = isWholePageSelected(selection, loadedIds)

  const navigate = useCallback(
    (change: Partial<TasksUrlState>) => {
      if (Object.keys(change).length === 1 && 'taskId' in change) {
        setPendingTaskId(change.taskId)
      }
      const href = toTasksHref(withTasksUrlState(urlState, change))
      const params = new URLSearchParams(searchParams.toString())
      const next = new URLSearchParams(href.split('?')[1] ?? '')
      for (const key of Object.values(TASKS_URL_PARAM)) params.delete(key)
      next.forEach((value, key) => params.append(key, value))
      const rawView = searchParams.get('view')
      if (
        change.view === undefined &&
        rawView &&
        (rawView === 'kanban' ||
          rawView === 'list' ||
          rawView === 'calendar' ||
          rawView === 'timeline')
      )
        params.set('view', rawView)
      const path = pathname
      router.replace(params.size ? `${path}?${params}` : path, { scroll: false })
    },
    [router, urlState, searchParams, pathname]
  )

  /* One filter edit can be two URL changes (clear `status`, set `status_not`). Each `navigate` is
     computed from the URL the screen last rendered, so two in a row would drop the first. They are
     merged and applied as one. */
  const batchedChangeRef = useRef<Partial<TasksUrlState> | null>(null)
  const navigateBatched = useCallback(
    (change: Partial<TasksUrlState>) => {
      if (batchedChangeRef.current) {
        Object.assign(batchedChangeRef.current, change)
        return
      }
      batchedChangeRef.current = { ...change }
      queueMicrotask(() => {
        const merged = batchedChangeRef.current
        batchedChangeRef.current = null
        if (merged) navigate(merged)
      })
    },
    [navigate]
  )

  const restoreBoardRef = useRef(false)
  const rememberedBoardRef = useRef<string | null>(null)
  const preferenceReadErrorRef = useRef(false)
  useEffect(() => {
    if (boardPreferences.readError && !preferenceReadErrorRef.current) {
      preferenceReadErrorRef.current = true
      /* A read that fails once (the host answered a 502 window) is read again, silently; only a
         second failure is told to the reader. */
      void boardPreferences.refetch().then((result) => {
        if (result.isError) toast.error({ title: t('toolbar.board.preferenceError') })
      })
    }
  }, [boardPreferences, t])
  useEffect(() => {
    if (restoreBoardRef.current) {
      if (searchParams.toString()) setInitialSelectionResolved(true)
      return
    }
    // Explicit links keep their complete query, including all-boards/filter/detail links.
    if (!restoreLastBoard || boardId || searchParams.toString()) {
      restoreBoardRef.current = true
      setInitialSelectionResolved(true)
      return
    }
    if (!boardPreferences.ready || !boardsQuery.isSuccess) return
    // The directory tells a record board from a task board; a failed read falls back to task boards.
    if (switcher.directoryPending) return
    restoreBoardRef.current = true
    const rememberedRecordBoard = recordBoardOptions.find((entry) => entry.id === boardPreferences.lastBoardId)
    if (rememberedRecordBoard) {
      router.replace(`/boards/${rememberedRecordBoard.id}`, { scroll: false })
      return
    }
    const boards = boardsQuery.data ?? []
    const remembered = boards.find((board) => board.id === boardPreferences.lastBoardId)
    const fallback =
      boards.find(
        (board) => !board.is_test && boardPreferences.favoriteBoardIds.indexOf(board.id) >= 0
      ) ?? boards.find((board) => !board.is_test)
    const board = remembered ?? fallback
    if (board) {
      const saved = boardPreferences.getLayout(board.id).urlState
      const params = new URLSearchParams(saved ?? '')
      params.set('board', board.id)
      params.delete('task')
      /* Next supplies its own history state and updates useSearchParams without navigation. */
      window.history.replaceState(null, '', `/tasks?${params}`)
    } else {
      setInitialSelectionResolved(true)
    }
  }, [
    switcher.directoryPending,
    recordBoardOptions,
    searchParams,
    boardPreferences.ready,
    restoreLastBoard,
    boardPreferences.lastBoardId,
    boardPreferences.favoriteBoardIds,
    boardsQuery.isSuccess,
    boardsQuery.data,
    navigate,
  ])
  useEffect(() => {
    if (!selectedBoard || !boardPreferences.ready) return
    const key = `${boardPreferences.userId}:${selectedBoard.id}`
    if (rememberedBoardRef.current === key || boardPreferences.lastBoardId === selectedBoard.id)
      return
    rememberedBoardRef.current = key
    boardPreferences.save({ tasks_last_board_id: selectedBoard.id })
  }, [
    selectedBoard,
    boardPreferences.ready,
    boardPreferences.userId,
    boardPreferences.lastBoardId,
    boardPreferences.save,
  ])

  const rememberedParams = new URLSearchParams(searchParams.toString())
  rememberedParams.delete('task')
  const rememberedView = rememberedParams.toString()
  useEffect(() => {
    if (!selectedBoard || !boardPreferences.ready || !columnViewsReady || editingColumns) return
    const params = new URLSearchParams(rememberedView)
    // Heal old editor URLs as well as the sticky flag. Keep task filters/other view settings.
    const orphanGroup = !columnViews.queryDefault && !explicitQueryView && params.has('group')
    if (legacyQueryView || orphanGroup) {
      params.delete('savedView')
      params.delete('group')
      if (params.get('view') === 'kanban') params.set('view', 'board')
    }
    const urlState = params.toString()
    if (
      boardPreferences.layout.useBoardColumns !== usingBoardColumns ||
      boardPreferences.layout.urlState !== urlState
    ) {
      boardPreferences.updateLayout({ useBoardColumns: usingBoardColumns, urlState })
    }
    if (urlState !== rememberedView) router.replace(`/tasks?${urlState}`, { scroll: false })
  }, [
    selectedBoard,
    boardPreferences.ready,
    boardPreferences.layout.useBoardColumns,
    boardPreferences.layout.urlState,
    rememberedView,
    columnViewsReady,
    editingColumns,
    columnViews,
    explicitQueryView,
    legacyQueryView,
    usingBoardColumns,
    router,
  ])

  const move = useTaskMove({
    onMoved: (variables: TaskMoveVariables) => {
      const card = findTaskCard(items, variables.taskId)
      setMoveFailure(null)
      const message = t('board.moved', {
        title: card?.title ?? '',
        status: root(STATUS_TRANSLATION_KEY[variables.toStatus]),
      })
      setMoveAnnouncement(message)
    },
    onFailure: (failure, variables) => {
      setMoveAnnouncement(null)
      setMoveFailure(failure)
      toast.error({
        title: root(failure.messageKey, failure.params),
        ...(failure.retryable
          ? {
              duration: Infinity,
              action: (
                <ToastAction
                  altText={root('tasks.actions.retry')}
                  onClick={() => move.mutate(variables)}
                >
                  {root('tasks.actions.retry')}
                </ToastAction>
              ),
            }
          : {}),
      })
    },
  })

  const bulk = useTaskBulkCommand({
    onOutcome: (result) => {
      setBulkFailure(null)
      setBulkOutcome(result.outcome)
    },
    onFailure: (failure) => {
      setBulkOutcome(null)
      setBulkFailure(failure)
    },
  })

  const create = useTaskCreate()
  useNewTaskShortcut(() => setNewTaskOpen(true), !newTaskOpen && urlState.taskId === null)

  /* Duplicating is one command over one task, so it is its own hook rather than a sixth bulk kind.
     The backend owns the copy's id, and the drawer moves to it — which is the whole reason the
     hook reports the task it made rather than just succeeding. */
  const clone = useTaskClone({
    onCloned: (task) => {
      setDetailFailure(null)
      setDetailAnnouncement(t('detail.actions.duplicated'))
      navigate({ taskId: task.id })
    },
    onFailure: (failure) => {
      setDetailAnnouncement(null)
      setDetailFailure(failure)
    },
  })

  /*
   * The drawer's delete: the same command the selection bar issues, over one id.
   *
   * A second instance of the same hook rather than a second delete path — one transport, one
   * governed `POST /api/tasks/bulk/delete`, one consequence sentence — but its own reporting,
   * because the two land in different places. The bar's outcome block is where a bulk delete is
   * answered; a drawer delete closes the drawer first, so the sentence has to be said out here,
   * and routing it through the bar as well would tell the reader the same thing twice.
   */
  const detailDelete = useTaskBulkCommand({
    onOutcome: (result) => {
      /* One id is never empty and never over the ceiling, so a refusal here would mean the command
         never left — and a drawer that closed on it would claim a deletion that did not happen. */
      if (!result.issued) return

      /* The whole request succeeded only if the one item in it did. A per-item refusal arrives with
         the backend's own reason and belongs in the drawer, which stays open to show it. */
      const [itemFailure] = result.outcome.failures
      if (itemFailure) {
        setDetailAnnouncement(null)
        setDetailFailure({
          messageKey: itemFailure.messageKey,
          params: itemFailure.params,
          retryable: itemFailure.retryable,
        })
        return
      }

      setDetailFailure(null)
      setDetailAnnouncement(null)
      setTaskActionAnnouncement(t('detail.actions.deleted', { count: result.outcome.succeeded }))
      navigate({ taskId: DEFAULT_TASKS_URL_STATE.taskId })
    },
    onFailure: (failure) => {
      setDetailAnnouncement(null)
      setDetailFailure({
        messageKey: failure.messageKey,
        params: failure.params,
        retryable: failure.retryable,
      })
    },
  })

  /*
   * The drawer's assignment: the same governed command the selection bar issues, over one id.
   *
   * A second instance of the same hook, for the reason `detailDelete` is one -- the bar owns the
   * outcome block, and the drawer is `aria-modal`, so a failure written out there is one the
   * reader is not in. Sharing the bar's instance is how this command came to have no failure path
   * at all from the drawer: `onFailure` wrote `bulkFailure`, the drawer reads `detailFailure`, and
   * the two never met. Its reporting lands in the drawer instead.
   */
  const detailAssign = useTaskBulkCommand({
    onOutcome: (result) => {
      /* One id is never empty and never over the ceiling, so a refusal here would mean the command
         never left -- and a drawer that cleared its failure on it would claim a change that was
         never attempted. */
      if (!result.issued) return

      /* The whole request succeeded only if the one item in it did. A per-item refusal arrives with
         the backend's own reason and belongs in the drawer, which is where the reader chose. */
      const [itemFailure] = result.outcome.failures
      if (itemFailure) {
        setDetailAnnouncement(null)
        setDetailFailure({
          messageKey: itemFailure.messageKey,
          params: itemFailure.params,
          retryable: itemFailure.retryable,
        })
        return
      }

      setDetailFailure(null)
    },
    onFailure: (failure) => {
      setDetailAnnouncement(null)
      setDetailFailure({
        messageKey: failure.messageKey,
        params: failure.params,
        retryable: failure.retryable,
      })
    },
  })

  /**
   * The sentence a Board move earns, held until the move actually happened.
   *
   * It used to be published beside `mutate`, which announced a move that the very next render might
   * report as failed — "X is now on Y" and a failure alert in the same drawer, and nothing ever took
   * the first one back. It is composed here (this is the only place that knows the route's Board
   * filter) and published from `onUpdated`.
   */
  const pendingBoardAnnouncementRef = useRef<string | null>(null)

  /* The open task, readable from a callback declared above the render that computes it. Assigned
     once per render beside `detailTask` itself. */
  const detailTaskRef = useRef<TaskDetailView | null>(null)

  const update = useTaskUpdate({
    onUpdated: (_task, variables) => {
      setDetailFailure(null)
      if (variables.patch.board_id === undefined) return
      void boardsQuery.refetch()
      setBoardAnnouncement(pendingBoardAnnouncementRef.current)
      pendingBoardAnnouncementRef.current = null
    },
    onFailure: (failure, variables) => {
      setDetailFailure(failure)
      if (variables.patch.board_id === undefined) return
      toast.error({ title: root(failure.messageKey, failure.params) })
      /* A move that did not happen is not announced as one. The failure alert is the whole
         message. */
      pendingBoardAnnouncementRef.current = null
      setBoardAnnouncement(null)
    },
  })

  const handleMoveTask = useCallback(
    (taskId: string, toStatus: BoardColumnKey, position?: number) => {
      move.mutate({ taskId, toStatus, position })
    },
    [move]
  )

  /**
   * The open task's primary Board.
   *
   * `PATCH /api/tasks/:id` is the command: its update schema types `board_id` as a uuid or null, so
   * one task's Board — including taking it off every Board — is one request. The bulk move endpoint
   * is the selection bar's, it carries no null, and using it for a single task would report a
   * per-item outcome the drawer has nowhere to draw.
   *
   * The sentence is composed here rather than in the drawer because this is the one place that
   * knows the route's Board filter: only a move *out of* the filtered Board takes the card off the
   * page, and that is the only case the reader is owed an explanation for.
   */
  const handleBoardChange = useCallback(
    (boardId: string | null, draggedTaskId?: string) => {
      const taskId = draggedTaskId ?? urlState.taskId
      if (!taskId) return
      setDetailFailure(null)

      /* The retained copy, not the filtered page: a task already moved off the page has no card
         left to read a title from, and the sentence would have named the move of "". */
      const leavingFilteredBoard = urlState.boardId !== null && urlState.boardId !== boardId
      const board =
        boardId === null ? null : (boardsQuery.data ?? []).find((entry) => entry.id === boardId)
      setBoardAnnouncement(null)
      pendingBoardAnnouncementRef.current = leavingFilteredBoard
        ? t('detail.board.moved', {
            title: draggedTaskId
              ? (findTaskCard(items, draggedTaskId)?.title ?? '')
              : (detailTaskRef.current?.title ?? ''),
            board: board ? board.name : t('detail.board.none'),
          })
        : null

      update.mutate({ taskId, patch: { board_id: boardId } })
    },
    [boardsQuery.data, items, t, update, urlState.boardId, urlState.taskId]
  )

  const handleCreateTask = useCallback(
    (status: BoardColumnKey, title: string) => {
      const trimmed = title.trim()
      if (!trimmed) return
      /* A task created from a filtered Board belongs to that Board. Keep the field omitted on the
         unfiltered screen so the backend can retain its normal default-board behaviour. */
      create.mutate({
        title: trimmed,
        status,
        ...(urlState.boardId
          ? { boardId: urlState.boardId === UNASSIGNED_TASK_BOARD ? null : urlState.boardId }
          : {}),
      })
    },
    [create, urlState.boardId]
  )

  const handleQuickCreateTask = useCallback(
    (status: BoardColumnKey, draft: QuickAddDraft) => {
      const base = draft.title.trim()
      if (!base) return
      /* `@who` resolves against the people and AI employees the screen already knows. A handle
         that does not name exactly one of them stays in the title instead of being dropped. */
      const assignee = draft.who ? resolveQuickAddAssignee(draft.who, assigneeOptions) : null
      const title = draft.who && !assignee ? `${base} @${draft.who}` : base
      create.mutate({
        title,
        status,
        ...(urlState.boardId
          ? { boardId: urlState.boardId === UNASSIGNED_TASK_BOARD ? null : urlState.boardId }
          : {}),
        ...(draft.priority ? { priority: draft.priority } : {}),
        ...(draft.due ? { dueDate: `${draft.due}T00:00:00.000Z` } : {}),
        ...(assignee?.kind === 'user' ? { assigneeUserProfileId: assignee.id } : {}),
        ...(assignee?.kind === 'agent' ? { assignedAgentId: assignee.id } : {}),
      })
    },
    [assigneeOptions, create, urlState.boardId]
  )

  const handleDeleteSelected = useCallback(() => {
    bulk.mutate({ kind: 'delete', ids: selection.ids })
  }, [bulk, selection.ids])

  /* Titles for the ids a bulk command can fail on. The failures carry a `task_id` and no name, and
     the loaded page is where the names are — a list of UUIDs with reasons beside them would be a
     raw id as primary user-facing content (UI-004). */
  const failureTitles = useMemo(() => {
    const titles: Record<string, string> = {}
    for (const item of items) titles[item.id] = item.title
    return titles
  }, [items])

  /* --- Which of the six states, if any, replaces the content ---------------------------------- */

  const appError = query.isError ? toTaskAppError(query.error) : null

  /* An empty Board is still a usable Board: its five lanes and their composers are the creation
     surface for the first task. Other empty filters remain the explicit "no matches" state. */
  const isEmptyBoard =
    urlState.view === 'board' &&
    urlState.lens === 'everything' &&
    urlState.boardId !== null &&
    urlState.status === null &&
    urlState.statusNot === null &&
    urlState.priority === null &&
    urlState.projectId === null &&
    urlState.initiativeId === null &&
    urlState.assigneeUserProfileId === null &&
    urlState.assignedAgentId === null &&
    urlState.search === null

  let stateKind: TasksStateKind | null = null
  if (appError) stateKind = isForbiddenError(appError) ? 'forbidden' : 'error'
  else if (selectedBoard && ownColumnDefaults[selectedBoard.id] === 'error' && !usingBoardColumns)
    stateKind = 'error'
  else if (
    query.isLoading ||
    initialSelectionPending ||
    (!boardPreferences.ready && !boardPreferences.readError) ||
    (selectedBoard && ownColumnDefaults[selectedBoard.id] === undefined && !usingBoardColumns)
  )
    stateKind = 'loading'
  else if (items.length === 0 && !isEmptyBoard) {
    stateKind = hasActiveTaskFilters(urlState) ? 'filteredEmpty' : 'empty'
  }

  const board = useMemo(() => toBoardView(items, pageInfo), [items, pageInfo])
  /* "Show empty groups" off drops only lanes that are known to be empty: a lane whose count is
     unknown stays, because an unknown count is not zero. */
  const visibleBoardColumns = useMemo(
    () =>
      boardPreferences.layout.showEmptyColumns
        ? board.columns
        : board.columns.filter((column) => column.items.length > 0 || column.count !== 0),
    [board.columns, boardPreferences.layout.showEmptyColumns]
  )
  // Each terminal read settles its own gate; an error must not hide the board picker forever.
  const toolbarLayoutPending = (
    initialSelectionPending ||
    (!boardPreferences.ready && !boardPreferences.readError) ||
    (!boardsQuery.isSuccess && !boardsQuery.isError) ||
    Boolean(selectedBoard && columnViews === undefined)
  )

  const lenses = useMemo<TasksLensView[]>(
    () =>
      TASKS_LENS_KEYS.map((key) => ({
        key,
        /* No per-lens total is published, and the loaded page is a sample rather than a count.
           Null prints no number, which is the only truthful rendering available. */
        count: null,
        supported: key === 'everything' || (key === urlState.lens && plan.lensSupported),
      })),
    [plan.lensSupported, urlState.lens]
  )

  /* Header progress bar: real counts of the whole board only. A filtered or partial page has no
     honest "7 of 25", so no bar is drawn then. */
  const narrowed =
    urlState.lens !== 'everything' ||
    urlState.status !== null ||
    urlState.statusNot !== null ||
    urlState.priority !== null ||
    urlState.projectId !== null ||
    urlState.initiativeId !== null ||
    urlState.assigneeUserProfileId !== null ||
    urlState.assignedAgentId !== null ||
    urlState.search !== null
  const headerProgress = useMemo<BoardProgress | null>(() => {
    if (!selectedBoard || narrowed || !board.countsAreComplete) return null
    const count = (key: string) => board.columns.find((column) => column.status === key)?.count ?? 0
    const segments: BoardProgress['segments'] = [
      { key: 'done', count: count('done') },
      { key: 'review', count: count('review') },
      { key: 'inProgress', count: count('in_progress') },
      { key: 'todo', count: count('todo') + count('backlog') },
    ]
    const total = segments.reduce((sum, segment) => sum + segment.count, 0)
    return { segments, total, completed: segments[0]!.count }
  }, [board, narrowed, selectedBoard])
  /* The board is the destination the header names, not a condition of the list, so it is left
     out of the chips (it stays a row in the filter menu). */
  const conditionChips = useTaskFilterChips({
    filters: { ...urlState, boardId: null },
    statusNot: urlState.statusNot,
    assigneeOptions,
    boardOptions: boardFilterOptions,
  })
  const filterChips: TasksFilterChip[] = [
    ...(urlState.lens !== 'everything'
      ? [{ id: 'lens', label: t(`lenses.${urlState.lens}`), onRemove: () => navigate({ lens: 'everything' }) }]
      : []),
    ...conditionChips.map((chip) => ({
      id: chip.key,
      label: chip.label,
      onRemove: () => navigate(chip.clearsStatusNot ? { statusNot: null } : chip.clear),
    })),
  ]
  const resetFilters = () =>
    navigate({
      lens: 'everything',
      status: null,
      statusNot: null,
      priority: null,
      projectId: null,
      initiativeId: null,
      assigneeUserProfileId: null,
      assignedAgentId: null,
      search: null,
    })

  /* The drawer reuses the loaded page whenever it can. `TaskPageView` items are already detail
     views, so a task in the drawer is the same object the board is drawing. */
  const activeTask = useMemo(() => findTaskCard(items, urlState.taskId), [items, urlState.taskId])

  /*
   * The open task, kept until the drawer is closed.
   *
   * A task moved off the filtered Board leaves the page the drawer reads, and the drawer would then
   * be handed `null` and vanish mid-edit — the reader's own change closing the thing they made it
   * in. The last loaded copy stands in until the drawer is closed or moved to another task, which
   * is what stops the vanishing; what it is not is the answer, and the re-read below is. Widening
   * the URL instead (dropping `?board=`) was the alternative and is the more surprising one: it
   * would silently rewrite the filter the reader chose, and leave it rewritten after the drawer is
   * gone.
   */
  const retainedTaskRef = useRef<TaskDetailView | null>(null)
  if (activeTask) retainedTaskRef.current = activeTask
  else if (retainedTaskRef.current?.id !== urlState.taskId) retainedTaskRef.current = null

  /*
   * The open task, re-read by id while it is off the page.
   *
   * The retained copy above keeps the drawer from vanishing mid-edit; on its own it also keeps the
   * drawer from ever changing again, because nothing refreshes a copy. A successful edit then
   * snapped back to the values the card held when it left the page — the reader's own change
   * appearing not to have happened, which is the exact failure the retention was added to prevent.
   *
   * So while — and only while — the task is off the page, it is asked for by id through the same
   * read model the page comes from. The alternative was applying the patch to the copy, and this
   * feature may not do that: `dueTone`, `labelKeys`, `progress.labelKey` and the relation labels
   * are the backend's classification of the task, not a projection of the fields that were sent.
   */
  const offPageTaskId = activeTask ? null : urlState.taskId
  const offPageTask = useTaskReadModelItem(offPageTaskId)
  const refetchOffPageTask = offPageTask.refetch

  const detailTask =
    activeTask ??
    offPageTask.data ??
    (retainedTaskRef.current?.id === urlState.taskId ? retainedTaskRef.current : null)
  detailTaskRef.current = detailTask

  /*
   * Why the drawer is not showing a fresher answer, when it is not.
   *
   * Three states, and the one that is never available is blank: the re-read succeeded and the
   * drawer draws the server's task; it failed and the drawer keeps the last copy *and* says so; or
   * nothing is off-page and there is nothing to say. A refused refresh that silently left the old
   * values standing would be indistinguishable from an edit that did not save.
   *
   * Memoised on the error itself because the drawer treats a new `failure` identity as a new
   * failure and drops its drafts for it — rebuilding the object every render would clear the field
   * the reader is typing in, once per render.
   */
  const refreshFailure = useMemo(
    () => (offPageTask.isError ? toTaskDetailFailure(offPageTask.error) : null),
    [offPageTask.error, offPageTask.isError]
  )
  /* An edit that failed is what the reader just did; a stale refresh is the background. The edit
     wins, and the refresh failure is what is left to say once the edit has been acknowledged. */
  const drawerFailure = detailFailure ?? refreshFailure

  /* A move that did not happen, in the reader's language, for the board's live region. It is
     announced there and nowhere else: the board performed the move, and announcing the same
     failure from two regions is how a reader hears it twice and trusts neither. */
  const moveFailureAnnouncement = moveFailure
    ? root(moveFailure.messageKey, moveFailure.params)
    : null

  /*
   * Which region owns the Board sentence — one of them, never both.
   *
   * The sentence used to be rendered at screen level *and* passed into the drawer, so a reader with
   * the drawer open heard "X is now on Y" twice from two live regions. The drawer is `aria-modal`,
   * which settles the question rather than leaving it to taste: while it is open it is the region
   * the reader is in, and the screen behind it is one they are not. So the drawer announces it
   * while open and the screen announces it while closed — which is also where the Board manager's
   * archive sentence lands, since archiving happens with no task open.
   */
  const drawerOpen = detailTask !== null

  const activityDestination =
    detailTask && detailTask.id === urlState.taskId
      ? {
          objectType: 'task' as const,
          objectId: detailTask.id,
          objectTitle: detailTask.title,
          canonicalHref: `/tasks?task=${encodeURIComponent(detailTask.id)}`,
          surface: 'tasks',
          parentObjectType: detailTask.board.present ? 'task_board' : null,
          parentObjectId: detailTask.board.present ? detailTask.board.id : null,
        }
      : !urlState.taskId && selectedBoard && selectedBoard.name.trim()
        ? {
            objectType: 'task_board' as const,
            objectId: selectedBoard.id,
            objectTitle: selectedBoard.name.trim(),
            canonicalHref: `/tasks?board=${encodeURIComponent(selectedBoard.id)}`,
            surface: 'tasks',
          }
        : null

  useActivityDestination(activityDestination)

  const queryWorkspaceOptions: BoardQueryWorkspaceProps | null = selectedBoard ? {
    boardId: selectedBoard.id,
    taskCards: true,
    layoutSwitchOwnsView: true,
    searchExpanded: searchExpanded || Boolean(urlState.search),
    onSearchExpandedChange: setSearchExpanded,
    manageColumnsRequest: editingColumns ? columnsManageRequest : 0,
    nativeTaskColumnOrder: boardPreferences.layout.columnOrder,
    onColumnsManagerCancel: () => {
      columnsCommittedViewId.current = null
      setColumnsEditingBoardId(null)
    },
    onColumnsSaved: columnsSaved,
    onNativeStatusColumnsCopied: (fieldId) => boardPreferences.updateLayout({
      collapsedQueryGroups: boardPreferences.layout.collapsedColumns.map(status => `board_membership:${fieldId}:${status}`),
    }),
    collapsedTaskGroups: boardPreferences.layout.collapsedQueryGroups,
    onTaskGroupCollapsedChange: (group, collapsed) => {
      const current = boardPreferences.layout.collapsedQueryGroups
      boardPreferences.updateLayout({ collapsedQueryGroups: collapsed ? [...new Set([...current, group])] : current.filter(key => key !== group) })
    },
    onOpenTask: taskId => navigate({ taskId }),
    onCreateTask: () => setNewTaskOpen(true),
  } : null
  /* The project shell: rail (desktop) and header (spec 2-4, 12). A project is a task board. */
  const chrome = useProjectChrome(urlState.boardId)
  const railOpen = chrome.railOpen
  const setRailOpen = chrome.setRailOpen
  const switcherProps = chrome.switcherProps
  const projectRail = railOpen ? (
    <ProjectRail
      onCollapse={() => setRailOpen(false)}
      switcher={switcherProps}
      taskCount={selectedBoard ? selectedBoard.task_count : chrome.taskCount}
    />
  ) : null
  const isFavorite = selectedBoard ? boardPreferences.favoriteBoardIds.indexOf(selectedBoard.id) >= 0 : false
  const renderHeader = (queryProps?: TasksToolbarProps) => (
    <BoardHeader
      title={t('rail.allWork')}
      favorite={isFavorite}
      favoriteDisabled={boardPreferences.saving || !boardPreferences.ready}
      onToggleFavorite={selectedBoard ? () =>
        boardPreferences.save({
          tasks_favorite_board_ids: isFavorite
            ? boardPreferences.favoriteBoardIds.filter((id) => id !== selectedBoard.id)
            : [...boardPreferences.favoriteBoardIds, selectedBoard.id],
        }) : undefined}
      onSettings={urlState.boardId ? () => setBoardSettingsOpen(true) : undefined}
      onManageFields={
        selectedBoard && boardPreferences.ready && columnViewsReady
          ? () => {
              columnsCommittedViewId.current = null
              setColumnsEditingBoardId(selectedBoard.id)
              setColumnsManageRequest((current) => current + 1)
            }
          : undefined
      }
      onArchive={
        selectedBoard
          ? () => boardMutations.archive.mutate({ boardId: selectedBoard.id, name: selectedBoard.name })
          : undefined
      }
      boardName={selectedBoard?.name ?? ''}
      onAddTask={queryProps?.onCreateTask ?? (() => setNewTaskOpen(true))}
      addTaskDisabled={create.isPending}
      /* The native read model counts the whole board in both hosts; a configured board with its
         own filter on has no honest whole-board bar. */
      progress={queryProps?.recordControls?.filterCount ? null : headerProgress}
      railClosed={!railOpen}
      onOpenRail={() => setRailOpen(true)}
      switcher={<ProjectSwitcher {...switcherProps} compact subline={null} />}
    />
  )
  const nativeFooter = (
    <TasksPhoneFooter
      activeFilterCount={filterChips.length}
      newDisabled={create.isPending}
      onNew={() => setNewTaskOpen(true)}
    />
  )
  const renderToolbar = (queryProps?: TasksToolbarProps) => {
    /* Group and Display are the native board's own controls. A configured (query) board and a
       record board bring their own through `recordControls`, so they are left alone. */
    const nativeBoardControls = !queryProps && urlState.view === 'board' && dateLayout === null
    return (
          <TasksToolbar
            layoutPending={queryProps?.layoutPending ?? toolbarLayoutPending}
            recordControls={queryProps?.recordControls}
            testMode={queryProps?.testMode ?? { checked: testMode.showTestData, onCheckedChange: testMode.setShowTestData }}
            showLenses={false}
            manageColumnsBusy={queryProps?.manageColumnsBusy ?? (!selectedBoard || !boardPreferences.ready || !columnViewsReady)}
            onManageColumns={queryProps?.onManageColumns ?? (() => {
              if (!selectedBoard) return
              columnsCommittedViewId.current = null
              setColumnsEditingBoardId(selectedBoard.id)
              setColumnsManageRequest((current) => current + 1)
            })}
            groupControls={nativeBoardControls ? {
              groupBy: 'status',
              onGroupByChange: () => {},
              groupOptions: ['status'],
              showEmptyGroups: boardPreferences.layout.showEmptyColumns,
              onShowEmptyGroupsChange: (showEmptyColumns) => boardPreferences.updateLayout({ showEmptyColumns }),
              disabled: !boardPreferences.ready,
            } : undefined}
            displayControls={nativeBoardControls ? {
              density: boardPreferences.layout.density,
              onDensityChange: (density) => boardPreferences.updateLayout({ density }),
              properties: [],
              onPropertyToggle: () => {},
              onManageFields: selectedBoard && boardPreferences.ready && columnViewsReady
                ? () => {
                    columnsCommittedViewId.current = null
                    setColumnsEditingBoardId(selectedBoard.id)
                    setColumnsManageRequest((current) => current + 1)
                  }
                : undefined,
            } : undefined}
            activeLens={urlState.lens}
            chips={queryProps ? undefined : filterChips}
            filtersDirty={queryProps ? false : narrowed}
            onResetFilters={queryProps ? undefined : resetFilters}
            layout={dateLayout ?? layoutOfView(queryProps?.view ?? urlState.view)}
            onLayoutChange={(next: TasksLayout) => {
              if (isDateLayout(next)) {
                setDateLayout(next)
                return
              }
              setDateLayout(null)
              ;(queryProps?.onViewChange ?? ((view) => navigate({ view })))(viewOfLayout(next))
            }}
            boardOptions={boardFilterOptions}
            busy={bulk.isPending || move.isPending || update.isPending}
            filters={urlState}
            lenses={lenses}
            onFiltersChange={(change) => {
              if (change.boardId && change.boardId !== urlState.boardId) {
                const saved = boardPreferences.getLayout(change.boardId).urlState
                const params = new URLSearchParams(saved ?? '')
                params.set('board', change.boardId)
                params.delete('task')
                setColumnsManageRequest(0)
                router.replace(`/tasks?${params}`, { scroll: false })
              } else navigateBatched(change)
            }}
            statusNot={urlState.statusNot}
            onStatusNotChange={(statusNot) => navigateBatched({ statusNot })}
            assigneeOptions={assigneeOptions}
            viewerUserProfileId={viewerUserProfileId}
            resultCount={!query.isPlaceholderData && pageInfo ? pageInfo.total : null}
            resultTotal={narrowed && urlState.boardId ? (boardFilterOptions.find((option) => option.id === urlState.boardId)?.count ?? null) : null}
            onLensChange={(lens) => navigate({ lens })}
            onSearchChange={queryProps?.onSearchChange ?? ((search) => navigate({ search: search.trim() || null }))}
            onSearchExpandedChange={setSearchExpanded}
            onSortChange={(sort) => navigate({ sort })}
            direction={urlState.direction}
            onDirectionChange={(direction) => navigate({ direction })}
            onViewChange={queryProps?.onViewChange ?? ((view) => navigate({ view }))}
            priorityOptions={PRIORITY_FILTER_OPTIONS}
            search={queryProps?.search ?? urlState.search ?? ''}
            /* Open because the reader opened it, or because the link they followed carries a term:
               a shared `?q=` that arrived with the field collapsed would hide the narrowing that is
               being applied. */
            searchExpanded={searchExpanded || Boolean(urlState.search)}
            sort={urlState.sort}
            statusOptions={STATUS_FILTER_OPTIONS}
            view={queryProps?.view ?? urlState.view}
          />
    )
  }
  const auxiliary = (
    <>
      {!usingBoardColumns && editingColumns && queryWorkspaceOptions && boardPreferences.ready ? <BoardColumnsEditor options={queryWorkspaceOptions} /> : null}
        {/* An archived board leaves the lists rather than showing a state, so the change is said
            out loud. Polite: it follows an action the reader took and interrupts nothing. Silent
            while the drawer is open: the same sentence is announced in there, and the region stays
            mounted so the next sentence arrives in a region the reader was already told about. */}
        <p aria-live="polite" className={styles.announcement} role="status">
          {drawerOpen ? null : boardAnnouncement}
        </p>

        {/* A task the drawer deleted. Its own region rather than the board one above: two unrelated
            sentences sharing a live region overwrite each other, and the reader hears whichever
            arrived last. */}
        <p aria-live="polite" className={styles.announcement} role="status">
          {taskActionAnnouncement}
        </p>

        {chrome.createDialog}

        {urlState.boardId && boardSettingsOpen ? (
          <BoardSettingsPanel
            boardId={urlState.boardId}
            primaryTypeName={null}
            open={boardSettingsOpen}
            onOpenChange={setBoardSettingsOpen}
            onManageFields={() => {
              setBoardSettingsOpen(false)
              columnsCommittedViewId.current = null
              if (selectedBoard) setColumnsEditingBoardId(selectedBoard.id)
              setColumnsManageRequest((current) => current + 1)
            }}
            onScopesChanged={() => {
              void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
              void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
            }}
            onArchived={() => {
              void queryClient.invalidateQueries({ queryKey: ['boards', 'directory'] })
              void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
              navigate({ boardId: null })
            }}
          />
        ) : null}

        {/* The bar is `position: fixed` in its own stylesheet, so it needs no positioned wrapper
            here; one that looked like it placed the bar would be read as the thing to change when
            the bar is in the wrong place. */}
        <TaskSelectionBar
          assigneeOptions={assigneeOptions}
          boardOptions={boardOptions}
          busy={bulk.isPending}
          failureTitles={failureTitles}
          maxSelectable={TASK_BULK_MAX_IDS}
          onAssign={(assignee) => bulk.mutate(assignmentVariables(selection.ids, assignee))}
          onClear={() => setSelection(EMPTY_TASK_SELECTION)}
          onDelete={handleDeleteSelected}
          onDismissOutcome={() => setBulkOutcome(null)}
          onMoveToBoard={(boardId) => bulk.mutate({ kind: 'move', ids: selection.ids, boardId })}
          onSetPriority={(priority) =>
            bulk.mutate({ kind: 'priority', ids: selection.ids, priority })
          }
          onSetStatus={(status) => bulk.mutate({ kind: 'status', ids: selection.ids, status })}
          outcome={bulkOutcome}
          requestFailure={bulkFailure}
          onDismissRequestFailure={() => setBulkFailure(null)}
          /* The scope sentence says the number it covers, and the number is the loaded page's
             length — the only count this screen may claim a command will act on. */
          scopeMessageKey="tasks.selection.scopeLoaded"
          scopeMessageParams={{ count: loadedIds.length }}
          selectedCount={selection.ids.length}
        />

      <TaskDetail
        announcement={detailAnnouncement}
        assigneeOptions={assigneeOptions}
        busy={
          bulk.isPending ||
          update.isPending ||
          clone.isPending ||
          detailDelete.isPending ||
          detailAssign.isPending
        }
        failure={drawerFailure}
        boardAnnouncement={boardAnnouncement}
        onAssigneeChange={(assignee) => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          detailAssign.mutate(assignmentVariables([urlState.taskId], assignee))
        }}
        onBoardChange={handleBoardChange}
        onClose={() => {
          setDetailFailure(null)
          setBoardAnnouncement(null)
          setDetailAnnouncement(null)
          navigate({ taskId: DEFAULT_TASKS_URL_STATE.taskId })
        }}
        onDelete={() => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          detailDelete.mutate({ kind: 'delete', ids: [urlState.taskId] })
        }}
        onDescriptionChange={(description) => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          update.mutate({ taskId: urlState.taskId, patch: { description } })
        }}
        onDuplicate={() => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          setDetailAnnouncement(null)
          setTaskActionAnnouncement(null)
          clone.mutate({ taskId: urlState.taskId })
        }}
        onDueDateChange={(dueDate) => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          update.mutate({ taskId: urlState.taskId, patch: { due_date: dueDate } })
        }}
        onNavigate={(taskId) => {
          setDetailFailure(null)
          setBoardAnnouncement(null)
          setDetailAnnouncement(null)
          navigate({ taskId })
        }}
        onMembershipsChange={() => {
          void refetchTasks()
          /* The membership editor writes through its own transport, so nothing invalidated the
             single-task entry the drawer may be reading. Idle when the task is on the page. */
          void refetchOffPageTask()
        }}
        onPriorityChange={(priority) => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          update.mutate({ taskId: urlState.taskId, patch: { priority } })
        }}
        onRunsPerDayLimitChange={(limit) => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          update.mutate({ taskId: urlState.taskId, patch: { runs_per_day_limit: limit } })
        }}
        onStatusChange={(status) =>
          urlState.taskId && bulk.mutate({ kind: 'status', ids: [urlState.taskId], status })
        }
        onTitleChange={(title) => {
          if (!urlState.taskId) return
          setDetailFailure(null)
          update.mutate({ taskId: urlState.taskId, patch: { title } })
        }}
        position={taskDetailPosition(items, urlState.taskId, pageInfo)}
        task={detailTask}
      />

      <NewTaskDrawer
        open={newTaskOpen}
        /* No board publishes a default status for new tasks, so the workflow's first working
           state is the default. */
        status="todo"
        {...(urlState.boardId
          ? { boardId: urlState.boardId === UNASSIGNED_TASK_BOARD ? null : urlState.boardId }
          : {})}
        onClose={() => setNewTaskOpen(false)}
        onCreated={(task) => {
          if (usingBoardColumns) setWorkspaceRevision((current) => current + 1)
          navigate({ taskId: task.id })
        }}
      />

    </>
  )
  const dateLayoutContent = dateLayout ? (
    <DateLayoutSlot
      layout={dateLayout}
      tasks={items}
      total={pageInfo?.total ?? items.length}
      onOpenTask={(taskId) => navigate({ taskId })}
    />
  ) : null
  if (usingBoardColumns && queryWorkspaceOptions && boardPreferences.ready) return (
    <QueryConfiguredTasksScreen key={`${selectedBoard!.id}:${workspaceRevision}`} dateLayoutContent={dateLayoutContent} options={queryWorkspaceOptions} renderToolbar={renderToolbar} auxiliary={auxiliary} header={renderHeader()} aside={projectRail} footer={nativeFooter} />
  )
  return (
    <TasksScreenFrame heading={t('screen.title')} header={renderHeader()} aside={projectRail} footer={nativeFooter} toolbarPending={toolbarLayoutPending} toolbar={renderToolbar()}>


        {dateLayoutContent ?? <div className={styles.content}>
          {stateKind === 'loading' ? (
            /* Loading is shown by shape, never by an inline status line (owner rule). */
            urlState.view === 'board' ? (
              <div className={styles.board} data-sara-tasks-board-shell>
                <BoardColumnsSkeleton />
              </div>
            ) : (
              <div className={styles.table}>
                <TaskRowsSkeleton />
              </div>
            )
          ) : stateKind ? (
            <div className={styles.states}>
              <TasksStateNotice
                action={
                  stateKind === 'filteredEmpty'
                    ? {
                        labelKey: 'tasks.actions.clearFilters',
                        onAction: () => navigate(clearTaskFilters(urlState)),
                      }
                    : stateKind === 'error'
                      ? {
                          labelKey: 'tasks.actions.retry',
                          onAction: () => {
                            void refetchTasks()
                            if (selectedBoard)
                              setOwnColumnDefaults((current) => {
                                const next = { ...current }
                                delete next[selectedBoard.id]
                                return next
                              })
                            setWorkspaceRevision((current) => current + 1)
                          },
                        }
                      : null
                }
                kind={stateKind}
                messageKey={appError?.messageKey}
                params={appError?.params}
                traceId={appError?.traceId ?? null}
              />
            </div>
          ) : urlState.view === 'board' ? (
            <div className={styles.board} data-sara-tasks-board-shell>
              <TaskBoard
                key={urlState.boardId ?? 'all'}
                onManageColumns={
                  selectedBoard && boardPreferences.ready && columnViewsReady
                    ? () => {
                        columnsCommittedViewId.current = null
                        setColumnsEditingBoardId(selectedBoard.id)
                        setColumnsManageRequest((current) => current + 1)
                      }
                    : undefined
                }
                layout={boardPreferences.layout}
                onLayoutChange={boardPreferences.updateLayout}
                showTestData={testMode.showTestData}
                activeTaskId={urlState.taskId}
                busy={bulk.isPending}
                columns={visibleBoardColumns}
                composerFocusRequest={0}
                density={boardPreferences.layout.density}
                excludedCount={board.excludedCount}
                moveAnnouncement={moveAnnouncement}
                moveFailureAnnouncement={moveFailureAnnouncement}
                movingTaskIds={move.isPending && move.variables ? [move.variables.taskId] : []}
                onCreateTask={handleCreateTask}
                onQuickCreateTask={handleQuickCreateTask}
                onMoveTask={handleMoveTask}
                onOpenTask={(taskId) => navigate({ taskId })}
                onShowList={() => navigate({ view: 'table' })}
                onToggleSelected={(taskId) =>
                  setSelection((current) => toggleTaskSelection(current, taskId))
                }
                selectedIds={selection.ids}
              />
            </div>
          ) : pageInfo ? (
            <div className={styles.table}>
              <TasksTable
                showTestData={testMode.showTestData}
                activeTaskId={urlState.taskId}
                direction={urlState.direction}
                items={items}
                onOpenTask={(taskId) => navigate({ taskId })}
                onPageChange={(page) => navigate({ page })}
                onSortChange={(sort) => navigate({ sort })}
                onToggleLoadedPage={() =>
                  setSelection(
                    wholePageSelected ? EMPTY_TASK_SELECTION : selectAllOnPage(loadedIds)
                  )
                }
                onToggleSelected={(taskId) =>
                  setSelection((current) => toggleTaskSelection(current, taskId))
                }
                pageInfo={pageInfo}
                pageSelectionPartial={isPageSelectionPartial(selection, loadedIds)}
                selectedIds={selection.ids}
                sort={urlState.sort}
                stale={query.isPlaceholderData}
                wholePageSelected={wholePageSelected}
              />
            </div>
          ) : null}
        </div>}

      {auxiliary}
    </TasksScreenFrame>
  )
}
