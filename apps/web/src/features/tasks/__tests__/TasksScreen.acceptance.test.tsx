import companion from '../../../../messages/en/companion.json'
import navigation from '../../../../messages/en/navigation.json'
import taskMessages from '../../../../messages/en/tasks.json'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { errorMessagesDe as deErrors, errorMessagesEn as enErrors } from '@/i18n/error-catalogues'
import type { TaskPageView } from '../model/read-model'
import type { TaskBoardProps } from '../panes/board/contract'
import type { TaskDetailProps } from '../panes/detail/contract'
import type { TaskSelectionBarProps } from '../panes/selection/contract'
import { DEFAULT_TASK_BOARD_LAYOUT } from '../model/board-layout'
import type { TasksToolbarProps } from '../panes/toolbar/contract'
import type { UseTaskBulkCommandOptions } from '../data/use-task-bulk'
import type { UseTaskCloneOptions } from '../data/use-task-clone'
import type { UseTaskMoveOptions } from '../data/use-task-move'
import type { UseTaskUpdateOptions } from '../data/use-task-update'

import { taskItem, taskPage } from '../model/__tests__/fixtures'
import { toTaskPageView } from '../model/read-model'

/* The `detail.*` entries are verbatim from `messages/en/tasks.json`: the sentences a drawer command
   and a Board move earn are composed on this screen, so the screen's own suite has to read them. */
const TASKS_MESSAGES = {
  detail: {
    actions: {
      deleted: '{count, plural, one {# task deleted} other {# tasks deleted}}',
      duplicated: 'Copy created',
    },
    board: {
      moved: '{title} is now on {board} and has left this Board view.',
      none: 'No board',
    },
  },
  board: {
    moved: '{title} is now in {status}',
  },
  boards: {
    manage: {
      archived: '{name} is archived',
      archivedActiveNotice: '{name} is archived, so you are looking at all boards',
    },
  },
  toolbar: { board: { unassigned: 'Unassigned' } },
  screen: {
    scrollRegion: 'Tasks workspace',
    title: 'Tasks',
  },
}

const mocks = vi.hoisted(() => ({
  lastBoardId: null as string | null,
  favoriteBoardIds: [] as string[],
  saveBoardPreferences: vi.fn(),
  taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  locale: 'en' as 'de' | 'en',
  page: null as TaskPageView | null,
  searchParams: new URLSearchParams(),
  replace: vi.fn(),
  boardLayout: null as typeof DEFAULT_TASK_BOARD_LAYOUT | null,
  updateBoardLayout: vi.fn(),
  listBoardViews: vi.fn(),
  cancelColumnsManager: vi.fn(),
  refetch: vi.fn(),
  bulkMutate: vi.fn(),
  /* Every `useTaskBulkCommand` the screen builds, in the order it builds them: the selection bar's
     first, the drawer's delete second. They issue the same governed command and differ only in
     where the answer is reported, so the test has to be able to reach each one. */
  bulkOptionsAll: [] as UseTaskBulkCommandOptions[],
  bulkOptions: null as UseTaskBulkCommandOptions | null,
  cloneMutate: vi.fn(),
  cloneOptions: null as UseTaskCloneOptions | null,
  createMutate: vi.fn(),
  moveMutate: vi.fn(),
  moveOptions: null as UseTaskMoveOptions | null,
  updateMutate: vi.fn(),
  updateOptions: null as UseTaskUpdateOptions | null,
  toast: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  activityDestinations: [] as unknown[],
  /* The transport, not a hook: the off-page re-read is exercised through the real
     `useTaskReadModelItem`, so what this file stubs is the request it makes. */
  getTaskReadModel: vi.fn(),
}))

const TASK_ID = mocks.taskId
const CHILD_TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const AGENT_ID = '44444444-4444-4444-8444-444444444444'
const BOARD_WEBSITE = '11111111-1111-4111-8111-111111111111'
const BOARD_LAUNCH = '22222222-2222-4222-8222-222222222222'
const LEGACY_TASK_VIEW = '33333333-3333-4333-8333-333333333333'
const MODERN_TASK_VIEW = '55555555-5555-4555-8555-555555555555'

function taskViewEntry(
  id: string,
  grouping: null | Record<string, unknown>,
  orderMode: 'manual' | 'sorted' = 'manual'
) {
  return {
    id,
    board_id: BOARD_WEBSITE,
    owner_user_id: null,
    visibility: 'private',
    is_default: true,
    version: '1',
    config: {
      view_type: 'kanban',
      schema_version: 1,
      config_version: 1,
      query: {
        scope: { entity_type_key: 'task', board_id: BOARD_WEBSITE },
        filter: null,
        sort: [],
      },
      order_mode: orderMode,
      grouping,
      visible_fields: [],
      card_fields: [],
      column_layout: [],
      density: 'comfortable',
      metrics: [],
      hidden_group_keys: [],
      show_empty_groups: true,
    },
  }
}

const LEGACY_TASK_VIEW_ENTRY = taskViewEntry(LEGACY_TASK_VIEW, null)
const MODERN_TASK_VIEW_ENTRY = taskViewEntry(
  MODERN_TASK_VIEW,
  {
    group_by: { field_key: 'work_stage', field_type: 'select' },
    subgroup_by: null,
    group_order: 'option',
    group_metric_key: null,
  },
  'sorted'
)

// The test renders the screen without AppShell. The real phone footer still
// needs the shell's companion action and the optional mobile menu.
vi.mock('@/components/layout/ShellNavigationContext', () => ({
  useShellNavigation: () => ({ openCompanion: vi.fn() }),
  useShellMobileMenu: () => null,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => '/tasks',
  useSearchParams: () => mocks.searchParams,
}))

/* Only the read-model request is replaced. `api-errors.ts` reads `TaskApiRequestError` from the
   same module and the drawer's failure sentence is derived from it, so the rest stays real. */
vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  getTaskReadModel: mocks.getTaskReadModel,
}))

vi.mock('@/lib/api/board-views', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/board-views')>()),
  listBoardViews: mocks.listBoardViews,
}))

vi.mock('@/features/boards/TaskQueryPreviewScreen', () => ({
  useBoardQueryWorkspace: (props: {
    boardId: string
    columnsEditorOnly?: boolean
    manageColumnsRequest?: number
    onColumnsManagerCancel?: () => void
  }) => {
    const editor = <section data-testid="query-board">
      <output data-testid="query-board-id">{props.boardId}</output>
      <output data-testid="columns-manager-request">{props.manageColumnsRequest ?? 0}</output>
      <button onClick={() => { props.onColumnsManagerCancel?.(); mocks.cancelColumnsManager() }} type="button">Cancel columns manager</button>
    </section>
    return { heading: 'Tasks', toolbarProps: {}, contentKind: 'board', content: props.columnsEditorOnly ? null : editor, overlays: props.columnsEditorOnly ? editor : null }
  },
}))

vi.mock('@/lib/api/boards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/boards')>()),
  readBoards: vi.fn(async () => [
    { id: '11111111-1111-4111-8111-111111111111', name: 'Website', isTaskBoard: true, primaryEntityTypeId: null },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Launch', isTaskBoard: true, primaryEntityTypeId: null },
    { id: '33333333-3333-4333-8333-333333333333', name: 'Karten', isTaskBoard: false, primaryEntityTypeId: 'type-1' },
  ]),
}))

vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  WorkspaceLayout: ({ children }: { children: ReactNode }) => <>{children}</>,
  Skeleton: () => null,
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/lib/activity/destination', () => ({
  useActivityDestination: (destination: unknown) => {
    mocks.activityDestinations.push(destination)
  },
}))

/* Partial: the page hook is stubbed, but `TASK_READ_MODEL_STALE_TIME_MS` beside it is the real
   read model's freshness and the by-id re-read shares it rather than carrying a second number. */
vi.mock('../data/tasks-read-model', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../data/tasks-read-model')>()),
  useTaskReadModel: () => ({
    data: mocks.page,
    error: null,
    isError: false,
    isLoading: false,
    isPlaceholderData: false,
    refetch: mocks.refetch,
  }),
}))

vi.mock('../data/use-task-assignee-options', () => ({
  useTaskAssigneeOptions: () => ({ data: [] }),
}))

vi.mock('../data/use-task-board-preferences', () => ({
  useTaskBoardPreferences: () => ({
    layout: mocks.boardLayout ?? DEFAULT_TASK_BOARD_LAYOUT,
    getLayout: () => mocks.boardLayout ?? DEFAULT_TASK_BOARD_LAYOUT,
    updateLayout: mocks.updateBoardLayout,
    userId: 'owner',
    ready: true,
    readError: false,
    lastBoardId: mocks.lastBoardId,
    favoriteBoardIds: mocks.favoriteBoardIds,
    save: mocks.saveBoardPreferences,
    saving: false,
  }),
}))

vi.mock('../data/use-task-boards', () => ({
  useTaskBoards: () => ({
    refetch: vi.fn(),
    isSuccess: true,
    data: [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Website' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Launch' },
    ],
  }),
}))

vi.mock('../data/use-task-bulk', () => ({
  useTaskBulkCommand: (options: UseTaskBulkCommandOptions) => {
    mocks.bulkOptionsAll.push(options)
    mocks.bulkOptions ??= options
    return { isPending: false, mutate: mocks.bulkMutate }
  },
}))

vi.mock('../data/use-task-clone', () => ({
  useTaskClone: (options: UseTaskCloneOptions) => {
    mocks.cloneOptions = options
    return { isPending: false, mutate: mocks.cloneMutate }
  },
}))

vi.mock('../data/use-task-create', () => ({
  useTaskCreate: () => ({ isPending: false, mutate: mocks.createMutate }),
}))

vi.mock('../data/use-task-move', () => ({
  useTaskMove: (options: UseTaskMoveOptions) => {
    mocks.moveOptions = options
    return { isPending: false, mutate: mocks.moveMutate, variables: undefined }
  },
}))

vi.mock('@/lib/toast', () => ({
  toast: Object.assign(mocks.toast, {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  }),
}))

vi.mock('../data/use-task-update', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../data/use-task-update')>()),
  useTaskUpdate: (options: UseTaskUpdateOptions) => {
    mocks.updateOptions = options
    return { isPending: false, mutate: mocks.updateMutate }
  },
}))

vi.mock('../panes/toolbar/TasksToolbar', () => ({
  TasksToolbar: (props: TasksToolbarProps) => (
    <section>
      <output data-testid="board-options">
        {props.boardOptions.map((option) => option.label).join('|')}
      </output>
      <button onClick={props.onCreateTask} type="button">
        Open new task
      </button>
      <button onClick={props.onManageColumns} type="button">
        Manage columns
      </button>
      <button onClick={() => props.onArchiveBoard?.(BOARD_LAUNCH, 'Launch')} type="button">
        Archive Launch
      </button>
    </section>
  ),
}))

vi.mock('../panes/board/TaskBoard', () => ({
  TaskBoard: (props: TaskBoardProps) => (
    <section data-testid="legacy-task-board">
      <output data-testid="composer-focus-request">{props.composerFocusRequest}</output>
      <button onClick={() => props.onCreateTask('backlog', 'New board task')} type="button">
        Create board task
      </button>
      <button onClick={() => props.onToggleSelected(mocks.taskId)} type="button">
        Select task
      </button>
    </section>
  ),
}))

vi.mock('../panes/selection/TaskSelectionBar', () => ({
  TaskSelectionBar: (props: TaskSelectionBarProps) =>
    props.selectedCount > 0 || props.requestFailure ? (
      <section>
        <output data-testid="bulk-request-failure">
          {props.requestFailure?.messageKey ?? 'none'}
        </output>
        {props.selectedCount > 0 ? (
          <button onClick={() => props.onSetPriority('urgent')} type="button">
            Set selected priority
          </button>
        ) : null}
      </section>
    ) : null,
}))

vi.mock('../panes/detail/TaskDetail', () => ({
  TaskDetail: (props: TaskDetailProps) =>
    props.task ? (
      <section>
        <output data-testid="detail-failure">{props.failure?.messageKey ?? 'none'}</output>
        <output data-testid="detail-retryable">{String(props.failure?.retryable ?? false)}</output>
        <output data-testid="detail-priority">{props.task.priority}</output>
        <output data-testid="detail-title">{props.task.title}</output>
        <output data-testid="board-announcement">{props.boardAnnouncement ?? 'none'}</output>
        <button onClick={() => props.onBoardChange(BOARD_LAUNCH)} type="button">
          Move drawer task to Launch
        </button>
        <button onClick={() => props.onPriorityChange('high')} type="button">
          Set drawer priority
        </button>
        <button onClick={() => props.onDueDateChange('2026-09-01T00:00:00.000Z')} type="button">
          Set drawer due date
        </button>
        <button onClick={() => props.onDueDateChange(null)} type="button">
          Clear drawer due date
        </button>
        <button onClick={props.onClose} type="button">
          Close drawer
        </button>
        <button onClick={() => props.onNavigate(mocks.taskId)} type="button">
          Next drawer task
        </button>
        <output data-testid="detail-announcement">{props.announcement ?? 'none'}</output>
        <button onClick={props.onDuplicate} type="button">
          Duplicate drawer task
        </button>
        <button onClick={props.onDelete} type="button">
          Delete drawer task
        </button>
        <button
          onClick={() => props.onAssigneeChange({ kind: 'agent', id: AGENT_ID })}
          type="button"
        >
          Assign drawer task to the AI employee
        </button>
      </section>
    ) : null,
}))

/* The archive command itself is the hook's; the screen answers its result with the Board sentence. */
vi.mock('../data/use-task-board-mutations', () => ({
  useTaskBoardMutations: (options: {
    onArchived?: (board: unknown, variables: { boardId: string; name: string }) => void
  }) => ({
    update: { mutate: () => undefined },
    archive: {
      mutate: (variables: { boardId: string; name: string }) => options.onArchived?.({}, variables),
    },
  }),
}))
vi.mock('../panes/states/TasksStateNotice', () => ({ TasksStateNotice: () => null }))
vi.mock('../panes/table/TasksTable', () => ({ TasksTable: () => null }))

import { TasksScreen } from '../TasksScreen'

function screenTree() {
  const errors = mocks.locale === 'de' ? deErrors : enErrors
  return (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <NextIntlClientProvider
        locale={mocks.locale}
        messages={{
          companion,
          navigation,
          tasks: { ...taskMessages, ...TASKS_MESSAGES },
          status: { backlog: 'Backlog' },
          errors: { ...errors, TASK_UPDATE_FORBIDDEN: 'This move is not allowed' },
        }}
      >
        <TasksScreen />
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

function renderScreen() {
  return render(screenTree())
}

// jsdom does not implement scrolling. Keep the footer mounted and provide
// its DOM method only for this suite, without changing browser behavior.
const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')
beforeAll(() => {
  if (!HTMLElement.prototype.scrollTo)
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
})
afterAll(() => {
  if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
})

beforeEach(() => {
  mocks.lastBoardId = null
  mocks.favoriteBoardIds = []
  mocks.boardLayout = null
  mocks.updateBoardLayout.mockReset()
  mocks.updateBoardLayout.mockImplementation((patch: Partial<typeof DEFAULT_TASK_BOARD_LAYOUT>) => {
    mocks.boardLayout = { ...(mocks.boardLayout ?? DEFAULT_TASK_BOARD_LAYOUT), ...patch }
  })
  mocks.listBoardViews.mockReset()
  mocks.listBoardViews.mockResolvedValue([])
  mocks.cancelColumnsManager.mockReset()
  mocks.saveBoardPreferences.mockReset()
  mocks.page = toTaskPageView(taskPage([taskItem({ id: TASK_ID })]))
  mocks.locale = 'en'
  mocks.searchParams = new URLSearchParams(`task=${TASK_ID}`)
  mocks.replace.mockReset()
  mocks.bulkMutate.mockReset()
  mocks.bulkOptionsAll = []
  mocks.bulkOptions = null
  mocks.cloneMutate.mockReset()
  mocks.cloneOptions = null
  mocks.createMutate.mockReset()
  mocks.moveMutate.mockReset()
  mocks.moveOptions = null
  mocks.updateMutate.mockReset()
  mocks.updateOptions = null
  mocks.toast.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  mocks.activityDestinations = []
  mocks.getTaskReadModel.mockReset()
  mocks.getTaskReadModel.mockResolvedValue(taskPage([taskItem({ id: TASK_ID })]))
})

describe('Tasks screen acceptance wiring', () => {
  it('returns to the native board on manager cancel and does not make that choice sticky', async () => {
    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}`)
    mocks.listBoardViews.mockResolvedValue([LEGACY_TASK_VIEW_ENTRY] as never)
    const view = renderScreen()

    expect(await screen.findByTestId('legacy-task-board')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Manage columns' }))
    expect(await screen.findByTestId('query-board')).toBeInTheDocument()
    expect(screen.getByTestId('columns-manager-request')).toHaveTextContent('1')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel columns manager' }))
    expect(mocks.cancelColumnsManager).toHaveBeenCalledOnce()
    expect(await screen.findByTestId('legacy-task-board')).toBeInTheDocument()
    expect(
      mocks.updateBoardLayout.mock.calls.some(([patch]) => patch?.useBoardColumns === true)
    ).toBe(false)

    view.unmount()
    renderScreen()

    expect(await screen.findByTestId('legacy-task-board')).toBeInTheDocument()
    expect(screen.queryByTestId('query-board')).not.toBeInTheDocument()
    expect(
      mocks.updateBoardLayout.mock.calls.some(([patch]) => patch?.useBoardColumns === true)
    ).toBe(false)
  })

  it('cleans a legacy saved-view URL and ignores its old sticky preference', async () => {
    mocks.searchParams = new URLSearchParams(
      `board=${BOARD_WEBSITE}&savedView=${LEGACY_TASK_VIEW}&group=object:work_stage`
    )
    mocks.boardLayout = { ...DEFAULT_TASK_BOARD_LAYOUT, useBoardColumns: true }
    mocks.listBoardViews.mockResolvedValue([LEGACY_TASK_VIEW_ENTRY] as never)

    renderScreen()

    expect(await screen.findByTestId('legacy-task-board')).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.replace).toHaveBeenCalledWith(`/tasks?board=${BOARD_WEBSITE}`, { scroll: false })
    })
    expect(screen.queryByTestId('query-board')).not.toBeInTheDocument()
  })

  it('keeps a modern grouped saved view in the query board', async () => {
    mocks.searchParams = new URLSearchParams(
      `board=${BOARD_WEBSITE}&savedView=${MODERN_TASK_VIEW}&group=object:work_stage`
    )
    mocks.listBoardViews.mockResolvedValue([MODERN_TASK_VIEW_ENTRY] as never)

    renderScreen()

    expect(await screen.findByTestId('query-board')).toBeInTheDocument()
    expect(screen.getByTestId('query-board-id')).toHaveTextContent(BOARD_WEBSITE)
    expect(screen.queryByTestId('legacy-task-board')).not.toBeInTheDocument()
  })

  it('loads a directly linked task that is outside the current page', async () => {
    mocks.searchParams = new URLSearchParams(`task=${CHILD_TASK_ID}`)
    mocks.getTaskReadModel.mockResolvedValue(
      taskPage([taskItem({ id: CHILD_TASK_ID, title: 'Linked child task' })])
    )

    renderScreen()

    expect(await screen.findByTestId('detail-title')).toHaveTextContent('Linked child task')
    expect(mocks.getTaskReadModel.mock.calls[0][0]).toEqual({
      task_ids: [CHILD_TASK_ID],
      page_size: 1,
    })
  })

  it('keeps a successful Board lane move free of success toasts', () => {
    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}`)
    renderScreen()

    act(() => {
      mocks.moveOptions?.onMoved?.({ taskId: TASK_ID, toStatus: 'backlog' })
    })

    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('shows a refused Board lane move as a destructive toast', () => {
    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}`)
    renderScreen()

    act(() => {
      mocks.moveOptions?.onFailure?.(
        {
          code: 'TASK_UPDATE_FORBIDDEN',
          messageKey: 'errors.TASK_UPDATE_FORBIDDEN',
          params: {},
          retryable: false,
        },
        { taskId: TASK_ID, toStatus: 'backlog' }
      )
    })

    expect(mocks.toastError).toHaveBeenCalledWith({ title: 'This move is not allowed' })
  })

  it('shows a localized artifact-readiness reason without exposing private error prose', () => {
    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}`)
    mocks.locale = 'de'
    renderScreen()

    act(() => {
      mocks.moveOptions?.onFailure?.(
        {
          code: 'TASK_ARTIFACT_NOT_READY',
          messageKey: 'errors.TASK_ARTIFACT_NOT_READY',
          params: { missing_formats: 'PDF/PPTX' },
          retryable: false,
        },
        { taskId: TASK_ID, toStatus: 'done' }
      )
      mocks.moveOptions?.onFailure?.(
        {
          code: 'TASK_ARTIFACT_NOT_READY',
          messageKey: 'errors.TASK_ARTIFACT_NOT_READY',
          params: { missing_formats: 'unknown' },
          retryable: false,
        },
        { taskId: TASK_ID, toStatus: 'done' }
      )
    })

    expect(mocks.toastError).toHaveBeenNthCalledWith(1, {
      title: 'PDF/PPTX noch nicht fertig',
    })
    expect(mocks.toastError).toHaveBeenNthCalledWith(2, {
      title: 'Die erforderliche Ausgabe ist noch nicht fertig',
    })
  })

  it('restores the last opened available board on a bare tasks visit', async () => {
    mocks.searchParams = new URLSearchParams()
    mocks.lastBoardId = BOARD_LAUNCH
    renderScreen()
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith(`/tasks?board=${BOARD_LAUNCH}`, { scroll: false })
    )
  })

  it('opens a remembered record board on its own route', async () => {
    mocks.searchParams = new URLSearchParams()
    mocks.lastBoardId = '33333333-3333-4333-8333-333333333333'
    renderScreen()
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/boards/33333333-3333-4333-8333-333333333333', { scroll: false })
    )
  })

  it('keeps explicit board links and records the board actually opened', () => {
    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}`)
    mocks.lastBoardId = BOARD_LAUNCH
    renderScreen()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.saveBoardPreferences).toHaveBeenCalledWith({ tasks_last_board_id: BOARD_WEBSITE })
  })

  it('falls back to an available favorite when the remembered board is gone', async () => {
    mocks.searchParams = new URLSearchParams()
    mocks.lastBoardId = 'gone'
    mocks.favoriteBoardIds = [BOARD_LAUNCH]
    renderScreen()
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith(`/tasks?board=${BOARD_LAUNCH}`, { scroll: false })
    )
  })

  it('offers the same board inventory query in the toolbar filter', () => {
    renderScreen()

    expect(screen.getByTestId('board-options')).toHaveTextContent('Website|Launch')
  })

  it('tracks a concrete board separately from its task detail', () => {
    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}`)
    const view = renderScreen()

    expect(mocks.activityDestinations.at(-1)).toMatchObject({
      objectType: 'task_board',
      objectId: BOARD_WEBSITE,
      objectTitle: 'Website',
      canonicalHref: `/tasks?board=${BOARD_WEBSITE}`,
    })

    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}&task=${TASK_ID}`)
    view.rerender(screenTree())

    expect(mocks.activityDestinations.at(-1)).toMatchObject({
      objectType: 'task',
      objectId: TASK_ID,
      canonicalHref: `/tasks?task=${TASK_ID}`,
    })
  })

  it('keeps an empty Board usable and creates the task on that Board', () => {
    mocks.page = toTaskPageView(taskPage([]))
    mocks.searchParams = new URLSearchParams(`board=${BOARD_WEBSITE}`)
    renderScreen()

    expect(screen.getByTestId('composer-focus-request')).toHaveTextContent('0')
    fireEvent.click(screen.getByRole('button', { name: 'Create board task' }))

    expect(mocks.createMutate).toHaveBeenCalledWith({
      title: 'New board task',
      status: 'backlog',
      boardId: BOARD_WEBSITE,
    })
  })

  it('opens the canonical board composer from the toolbar New task command', () => {
    renderScreen()

    expect(screen.getByTestId('composer-focus-request')).toHaveTextContent('0')
    fireEvent.click(screen.getByRole('button', { name: 'Open new task' }))
    expect(screen.getByTestId('composer-focus-request')).toHaveTextContent('1')
  })

  it('sends selection priority as one bulk command over the selected ids', () => {
    renderScreen()

    fireEvent.click(screen.getByRole('button', { name: 'Select task' }))
    fireEvent.click(screen.getByRole('button', { name: 'Set selected priority' }))

    expect(mocks.bulkMutate).toHaveBeenCalledWith({
      kind: 'priority',
      ids: [TASK_ID],
      priority: 'urgent',
    })
  })

  it('surfaces a whole-request priority failure through the selection bar', () => {
    renderScreen()

    fireEvent.click(screen.getByRole('button', { name: 'Select task' }))
    act(() => {
      mocks.bulkOptions?.onFailure?.(
        {
          code: 'TASK_UPDATE_FORBIDDEN',
          messageKey: 'errors.TASK_UPDATE_FORBIDDEN',
          params: {},
          retryable: false,
        },
        { kind: 'priority', ids: [TASK_ID], priority: 'urgent' }
      )
    })

    expect(screen.getByTestId('bulk-request-failure')).toHaveTextContent(
      'errors.TASK_UPDATE_FORBIDDEN'
    )
  })

  it('honours drawer priority, due-date set, and due-date clear through one update hook', () => {
    renderScreen()

    fireEvent.click(screen.getByRole('button', { name: 'Set drawer priority' }))
    fireEvent.click(screen.getByRole('button', { name: 'Set drawer due date' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear drawer due date' }))

    expect(mocks.updateMutate.mock.calls).toEqual([
      [{ taskId: TASK_ID, patch: { priority: 'high' } }],
      [{ taskId: TASK_ID, patch: { due_date: '2026-09-01T00:00:00.000Z' } }],
      [{ taskId: TASK_ID, patch: { due_date: null } }],
    ])
  })

  /**
   * The Board move sentence, and when the reader is allowed to hear it.
   *
   * It used to be published beside `mutate`, so a refused move left "X is now on Y" standing next
   * to the failure alert — two statements about one move, and only one of them true. Nothing is
   * announced until the backend says the move happened.
   */
  describe('the Board move announcement', () => {
    function openTaskFilteredToWebsite() {
      mocks.searchParams = new URLSearchParams(`task=${TASK_ID}&board=${BOARD_WEBSITE}`)
      renderScreen()
      fireEvent.click(screen.getByRole('button', { name: 'Move drawer task to Launch' }))
    }

    it('says nothing while the move is still in flight', () => {
      openTaskFilteredToWebsite()

      expect(mocks.updateMutate).toHaveBeenCalledWith({
        taskId: TASK_ID,
        patch: { board_id: BOARD_LAUNCH },
      })
      expect(screen.getByTestId('board-announcement')).toHaveTextContent('none')
    })

    it('announces the move once the backend has made it, naming the task and the Board', () => {
      openTaskFilteredToWebsite()

      act(() => {
        mocks.updateOptions?.onUpdated?.({} as never, {
          taskId: TASK_ID,
          patch: { board_id: BOARD_LAUNCH },
        })
      })

      /* The title comes from the loaded page, not from a literal here: the point of the fix is
         that the sentence names the task the reader had open. */
      const title = mocks.page!.items[0]!.title
      expect(screen.getByTestId('board-announcement')).toHaveTextContent(
        `${title} is now on Launch and has left this Board view.`
      )
    })

    it('announces nothing when the move was refused', () => {
      openTaskFilteredToWebsite()

      act(() => {
        mocks.updateOptions?.onFailure?.(
          { messageKey: 'errors.TASK_UPDATE_FORBIDDEN', params: {}, retryable: false },
          { taskId: TASK_ID, patch: { board_id: BOARD_LAUNCH } }
        )
      })

      /* The failure is the whole message. A reader must never be told the task moved and that the
         move failed in the same breath. */
      expect(screen.getByTestId('detail-failure')).toHaveTextContent('errors.TASK_UPDATE_FORBIDDEN')
      expect(screen.getByTestId('board-announcement')).toHaveTextContent('none')
    })
  })

  /**
   * One region owns the Board sentence, and which one depends on where the reader is.
   *
   * It used to be rendered at screen level *and* passed into the drawer, so a reader with the
   * drawer open heard "X is now on Y" from two live regions — the drawer is `aria-modal`, so the
   * screen-level one is a region they are not even in.
   */
  describe('the Board sentence has exactly one live region', () => {
    /** Every live region on screen, including the drawer's own, that is saying `sentence`. */
    function announcing(sentence: string): string[] {
      return Array.from(document.querySelectorAll<HTMLElement>('[role="status"], output'))
        .map((node) => node.textContent ?? '')
        .filter((text) => text.includes(sentence))
    }

    it('announces a Board move in the drawer only, never also behind it', () => {
      mocks.searchParams = new URLSearchParams(`task=${TASK_ID}&board=${BOARD_WEBSITE}`)
      renderScreen()
      fireEvent.click(screen.getByRole('button', { name: 'Move drawer task to Launch' }))
      act(() => {
        mocks.updateOptions?.onUpdated?.({} as never, {
          taskId: TASK_ID,
          patch: { board_id: BOARD_LAUNCH },
        })
      })

      const title = mocks.page!.items[0]!.title
      const sentence = `${title} is now on Launch and has left this Board view.`
      expect(screen.getByTestId('board-announcement')).toHaveTextContent(sentence)
      expect(announcing(sentence)).toHaveLength(1)
    })

    it('announces an archived Board at screen level when no drawer is open', () => {
      mocks.searchParams = new URLSearchParams()
      renderScreen()

      fireEvent.click(screen.getByRole('button', { name: 'Archive Launch' }))

      const sentence = 'Launch is archived'
      /* The screen's own region, and it is the only one: the drawer is not there to take it. */
      expect(announcing(sentence)).toStrictEqual([sentence])
      expect(screen.queryByTestId('board-announcement')).not.toBeInTheDocument()
    })

    it('announces an archived Board once when the drawer is open over the list', () => {
      renderScreen()

      fireEvent.click(screen.getByRole('button', { name: 'Archive Launch' }))

      const sentence = 'Launch is archived'
      expect(screen.getByTestId('board-announcement')).toHaveTextContent(sentence)
      expect(announcing(sentence)).toHaveLength(1)
    })
  })

  it.each([
    ['close', 'Close drawer'],
    ['next-task navigation', 'Next drawer task'],
  ])('clears a drawer failure on %s', (_, actionName) => {
    renderScreen()
    act(() => {
      mocks.updateOptions?.onFailure?.(
        { messageKey: 'errors.TASK_CONFLICT', params: {}, retryable: true },
        { taskId: TASK_ID, patch: { priority: 'high' } }
      )
    })
    expect(screen.getByTestId('detail-failure')).toHaveTextContent('errors.TASK_CONFLICT')

    fireEvent.click(screen.getByRole('button', { name: actionName }))

    expect(screen.getByTestId('detail-failure')).toHaveTextContent('none')
  })
  it('duplicates the open task through the clone hook and moves the drawer to the copy', () => {
    renderScreen()

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate drawer task' }))
    expect(mocks.cloneMutate).toHaveBeenCalledWith({ taskId: TASK_ID })

    /* The backend owns the copy's id, so the drawer follows what came back rather than guessing. */
    const copyId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    act(() => {
      mocks.cloneOptions?.onCloned?.({ id: copyId } as never, { taskId: TASK_ID })
    })

    expect(mocks.replace).toHaveBeenCalledWith(`/tasks?task=${copyId}`, { scroll: false })
    expect(screen.getByTestId('detail-announcement')).toHaveTextContent('Copy created')
  })

  it('names the reason in the drawer when a duplicate is refused', () => {
    renderScreen()

    act(() => {
      mocks.cloneOptions?.onFailure?.(
        { messageKey: 'errors.TASK_UPDATE_FORBIDDEN', params: {}, retryable: false },
        { taskId: TASK_ID }
      )
    })

    expect(screen.getByTestId('detail-failure')).toHaveTextContent('errors.TASK_UPDATE_FORBIDDEN')
    expect(screen.getByTestId('detail-announcement')).toHaveTextContent('none')
  })

  it('deletes the open task as the same governed bulk command, over one id', () => {
    renderScreen()

    fireEvent.click(screen.getByRole('button', { name: 'Delete drawer task' }))

    expect(mocks.bulkMutate).toHaveBeenCalledWith({ kind: 'delete', ids: [TASK_ID] })
  })

  it('closes the drawer and says what was deleted', () => {
    renderScreen()
    const detailDelete = mocks.bulkOptionsAll[1]

    act(() => {
      detailDelete?.onOutcome?.(
        {
          issued: true,
          outcome: {
            kind: 'allSucceeded',
            command: 'delete',
            requested: 1,
            succeeded: 1,
            failed: 0,
            succeededIds: [TASK_ID],
            failures: [],
            summaryFailure: null,
            traceId: null,
            countsDisagree: false,
          },
        },
        { kind: 'delete', ids: [TASK_ID] }
      )
    })

    expect(mocks.replace).toHaveBeenCalledWith('/tasks', { scroll: false })
    expect(screen.getByText('1 task deleted')).toBeInTheDocument()
  })

  it('keeps the drawer open and names the reason when the one item was refused', () => {
    renderScreen()
    const detailDelete = mocks.bulkOptionsAll[1]

    act(() => {
      detailDelete?.onOutcome?.(
        {
          issued: true,
          outcome: {
            kind: 'allFailed',
            command: 'delete',
            requested: 1,
            succeeded: 0,
            failed: 1,
            succeededIds: [],
            failures: [
              {
                taskId: TASK_ID,
                code: 'TASK_DELETE_FORBIDDEN',
                messageKey: 'errors.TASK_DELETE_FORBIDDEN',
                params: {},
                retryable: false,
              },
            ],
            summaryFailure: null,
            traceId: null,
            countsDisagree: false,
          },
        },
        { kind: 'delete', ids: [TASK_ID] }
      )
    })

    expect(screen.getByTestId('detail-failure')).toHaveTextContent('errors.TASK_DELETE_FORBIDDEN')
    expect(screen.queryByText('1 task deleted')).not.toBeInTheDocument()
  })

  /**
   * Assigning from the drawer, and the failure path it did not have.
   *
   * The drawer used to issue this command through the selection bar's mutation, whose `onFailure`
   * writes `bulkFailure` -- and the drawer reads `detailFailure`. So a refused assignment reached
   * a surface the reader was not in, or none at all, and the drawer simply redrew the old
   * assignee. It has its own instance now, and these are the two ways it can fail.
   */
  describe('assigning the open task from the drawer', () => {
    /** The drawer's own bulk mutation: `bulk`, then `detailDelete`, then `detailAssign`. */
    const detailAssignOptions = () => mocks.bulkOptionsAll[2]

    it('sends both sides of the exclusive assignment for the open task', () => {
      renderScreen()

      fireEvent.click(screen.getByRole('button', { name: 'Assign drawer task to the AI employee' }))

      expect(mocks.bulkMutate).toHaveBeenCalledWith({
        kind: 'assignment',
        ids: [TASK_ID],
        assigneeUserProfileId: null,
        assignedAgentId: AGENT_ID,
      })
    })

    it('names a whole-request failure in the drawer, not behind it', () => {
      renderScreen()
      const variables = {
        kind: 'assignment' as const,
        ids: [TASK_ID],
        assigneeUserProfileId: null,
        assignedAgentId: AGENT_ID,
      }

      act(() => {
        detailAssignOptions()?.onFailure?.(
          {
            code: 'TASK_BULK_FAILED',
            messageKey: 'errors.TASK_BULK_FAILED',
            params: {},
            retryable: true,
          },
          variables
        )
      })

      expect(screen.getByTestId('detail-failure')).toHaveTextContent('errors.TASK_BULK_FAILED')
      expect(screen.getByTestId('detail-retryable')).toHaveTextContent('true')
      /* And nowhere else: the bar behind an `aria-modal` drawer is not where this is read. */
      expect(screen.queryByTestId('bulk-request-failure')).not.toBeInTheDocument()
    })

    it('names a per-item refusal in the drawer', () => {
      renderScreen()
      const variables = {
        kind: 'assignment' as const,
        ids: [TASK_ID],
        assigneeUserProfileId: null,
        assignedAgentId: AGENT_ID,
      }

      act(() => {
        detailAssignOptions()?.onOutcome?.(
          {
            issued: true,
            outcome: {
              kind: 'allFailed',
              command: 'assignment',
              requested: 1,
              succeeded: 0,
              failed: 1,
              succeededIds: [],
              failures: [
                {
                  taskId: TASK_ID,
                  code: 'TASK_UPDATE_FORBIDDEN',
                  messageKey: 'errors.TASK_UPDATE_FORBIDDEN',
                  params: {},
                  retryable: false,
                },
              ],
              summaryFailure: null,
              traceId: null,
              countsDisagree: false,
            },
          },
          variables
        )
      })

      expect(screen.getByTestId('detail-failure')).toHaveTextContent('errors.TASK_UPDATE_FORBIDDEN')
    })
  })

  /**
   * The open task after an edit has taken it off the filtered page.
   *
   * Keeping the last loaded copy is what stops the drawer vanishing mid-edit. On its own it also
   * froze the drawer: nothing refreshes a copy, so a PATCH that the backend accepted was drawn as
   * the values the card held before it — the reader's own change looking like it never happened.
   * The task is re-read by id through the same read model, so the drawer keeps showing the
   * backend's classification of it rather than a locally patched projection.
   */
  describe('an open task that has left the filtered page', () => {
    /** Renders with the task on the page, then re-renders with a page that no longer carries it. */
    function moveTaskOffPage() {
      mocks.searchParams = new URLSearchParams(`task=${TASK_ID}&board=${BOARD_WEBSITE}`)
      const view = renderScreen()
      expect(screen.getByTestId('detail-priority')).toHaveTextContent('medium')

      fireEvent.click(screen.getByRole('button', { name: 'Set drawer priority' }))
      act(() => {
        mocks.page = toTaskPageView(taskPage([]))
      })
      view.rerender(screenTree())
      return view
    }

    it('re-reads it by id through the read model and draws the server’s answer', async () => {
      mocks.getTaskReadModel.mockResolvedValue(
        taskPage([taskItem({ id: TASK_ID, priority: 'high', title: 'Renamed by the server' })])
      )

      moveTaskOffPage()

      await waitFor(() => expect(screen.getByTestId('detail-priority')).toHaveTextContent('high'))
      expect(screen.getByTestId('detail-title')).toHaveTextContent('Renamed by the server')
      expect(mocks.getTaskReadModel.mock.calls[0][0]).toEqual({
        task_ids: [TASK_ID],
        page_size: 1,
      })
    })

    it('keeps the last copy and says why when the re-read fails, rather than blanking', async () => {
      const retainedTitle = mocks.page!.items[0]!.title
      mocks.getTaskReadModel.mockRejectedValue(new Error('the read model did not answer'))

      moveTaskOffPage()

      await waitFor(() =>
        expect(screen.getByTestId('detail-failure')).not.toHaveTextContent('none')
      )
      /* The drawer is still there, still showing the task the reader opened. */
      expect(screen.getByTestId('detail-title')).toHaveTextContent(retainedTitle)
      expect(screen.getByTestId('detail-priority')).toHaveTextContent('medium')
    })

    it('lets a failed edit speak before a stale refresh does', async () => {
      mocks.getTaskReadModel.mockRejectedValue(new Error('the read model did not answer'))

      moveTaskOffPage()
      await waitFor(() =>
        expect(screen.getByTestId('detail-failure')).not.toHaveTextContent('none')
      )

      act(() => {
        mocks.updateOptions?.onFailure?.(
          { messageKey: 'errors.TASK_CONFLICT', params: {}, retryable: true },
          { taskId: TASK_ID, patch: { priority: 'high' } }
        )
      })

      expect(screen.getByTestId('detail-failure')).toHaveTextContent('errors.TASK_CONFLICT')
      expect(screen.getByTestId('detail-retryable')).toHaveTextContent('true')
    })

    it('asks for nothing while the task is still on the loaded page', () => {
      renderScreen()

      expect(mocks.getTaskReadModel).not.toHaveBeenCalled()
    })
  })
})
