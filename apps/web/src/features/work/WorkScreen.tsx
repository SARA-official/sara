'use client'

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useNarrowViewport } from '@/design-system/utilities/useNarrowViewport'
import { WorkRecentResults } from './WorkRecentResults'
import { WorkSaraInfo } from './WorkSaraInfo'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import type { BoardColumnKey } from '@/features/tasks/model/board-model'
import type {
  TaskSortDirection,
  TaskSortKey,
  WorkCapture,
  WorkCaptureAction,
  WorkCaptureDispositionRequest,
  WorkCaptureMediaSlot,
} from '@sara/contracts'
import { useFormatter, useTranslations } from 'next-intl'
import type { UseQueryResult } from '@tanstack/react-query'
import {
  STATUS_TRANSLATION_KEY,
  TASK_WORKFLOW_STATUS_KEYS,
  WorkCaptureRoutineCadenceSchema,
  type TaskWorkflowStatusKey,
} from '@sara/contracts'

import {
  Alert,
  Badge,
  Avatar,
  Button,
  Checkbox,
  Combobox,
  SegmentedControl,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  Skeleton,
  StateNotice,
  WorkspaceLayout,
  useToast,
  type ComboboxOption,
} from '@/design-system'
import { CurrentUserProfileContext } from '@/lib/current-user-profile'
import { useAuth } from '@/lib/supabase/auth-context'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'
import { readDeviceTimezone } from '@/lib/locale-cookie'
import { readTimezonePreference } from '@/i18n/timezone-preference'
import { instantCivilDate, zonedDayStartUtc } from '@/lib/boards/date-view/dateMath'
import { useTaskAssigneeOptions } from '@/features/tasks/data/use-task-assignee-options'
import type { TaskAssigneeOption } from '@/features/tasks/panes/detail/contract'
import type { TaskMoveFailure, TaskMoveVariables } from '@/features/tasks/data/use-task-move'
import { ProjectEntry } from '@/features/tasks/project/ProjectEntry'
import { isForbiddenError, toTaskAppError } from '@/features/tasks/data/api-errors'
import type { Initiative } from '@/lib/api/initiatives'
import type { AutomationListItem } from '@/lib/api/automations'
import type { WorkProject } from '@/lib/api/work-projects'

import {
  getWorkProfileId,
  useCreateWorkCapture,
  useArchiveWorkCapture,
  useAnalyzeWorkCapture,
  useDeferWorkCaptureTriage,
  useDisposeWorkCapture,
  useHandOverWorkCapture,
  useShareWorkCaptureAttachments,
  useUndoWorkCaptureHandover,
  useRestoreWorkCapture,
  useTrashWorkCapture,
  useWorkCapturePage,
  getWorkCaptureApiErrorCode,
  getWorkCaptureApiErrorReason,
  WorkCaptureApiError,
  useUpdateWorkTaskStatus,
  useWorkTaskPage,
  WORK_TASK_PAGE_SIZE,
  type WorkTaskPage,
  type WorkTaskPageQuery,
} from './work-data'
import {
  handoverFailure,
  readHandoverReceipts,
  type AcceptedAttachment,
  type HandoverInput,
  type HandoverReceipt,
} from './WorkHandover'
import { WORK_VIEW_PANEL_ID, WorkHeader, workViewTabId, type WorkView } from './WorkHeader'
import { ListLoading, TestDataFold } from './WorkParts'
import ui from './WorkUi.module.css'
import lists from './WorkLists.module.css'
import { useWorkSources } from './work-read-data'
import { Disclosure, routineDraftCadenceLabel, SectionHead, Unknown, WorkBoxV4 } from './WorkBoxV4'
import {
  AUDIO_UPLOAD_LIMIT_CODE,
  audioLimitLine,
  transcribeSavedRecordings,
  uploadWorkCaptureFiles,
  type CaptureMediaDraft,
  type CaptureUploadState,
} from './WorkCaptureMedia'
import { ProjectGoals, WorkProjectTimeline } from './WorkProjectTimeline'
import {
  RoutineSchedule,
  WorkActivity,
  WorkFlowProjects,
  WorkRealProjectsList,
  WorkRoutines,
} from './WorkReadSections'
import {
  dateOnlyZone,
  FlowHead,
  FlowRow,
  flowSignal,
  readFlowFacts,
  useShortDate,
  type FlowSignal,
  type FlowHeadSort,
} from './WorkTable'
import styles from './WorkScreen.module.css'

type WorkGroup = 'none' | 'state' | 'kind' | 'holder'
type WorkTranslator = ReturnType<typeof useTranslations<'work'>>
type RootTranslator = ReturnType<typeof useTranslations>
type WorkTaskItem = WorkTaskPage['items'][number]
type FlowTaskItem = WorkTaskItem
type FlowTaskSort = Extract<
  TaskSortKey,
  'title' | 'created_at' | 'due_date' | 'company' | 'assignee'
>
type FlowTypeFilter = 'all' | 'projects' | 'oneOffs' | 'routines'
type FlowPeekTarget =
  | { kind: 'task'; item: FlowTaskItem }
  | { kind: 'project'; item: Initiative }
  | { kind: 'companyProject'; item: WorkProject }
  | { kind: 'routine'; item: AutomationListItem }

interface TaskListFilters {
  search: string
  status: TaskWorkflowStatusKey | ''
  assigneeKey: string
}

interface TaskListProps {
  testTasksOpen: boolean
  onTestTasksOpenChange: (open: boolean) => void
  t: WorkTranslator
  root: RootTranslator
  page: UseQueryResult<WorkTaskPage, Error>
  pageNumber: number
  onPageChange: (page: number) => void
  onRetry: () => void
  onStatusChange: (taskId: string, status: BoardColumnKey) => void
  statusPending: boolean
  formatDueDate: (value: string | null) => string | null
  assignees: readonly TaskAssigneeOption[]
  assigneesLoading: boolean
  assigneesError: boolean
  onRetryAssignees: () => void
  filters: TaskListFilters
  onSearchChange: (value: string) => void
  onStatusFilterChange: (value: TaskWorkflowStatusKey | '') => void
  onAssigneeChange: (value: string) => void
  onRetryStatusChange: () => void
  moveFailure: { failure: TaskMoveFailure; variables: TaskMoveVariables } | null
  flowTaskSort?: FlowTaskSort
  flowTaskSortDirection?: TaskSortDirection
  onFlowTaskSortChange?: (sort: FlowTaskSort) => void
  onFlowTaskSortReset?: () => void
}

export function WorkScreen() {
  const t = useTranslations('work')
  const root = useTranslations()
  const formatter = useFormatter()
  const profile = useContext(CurrentUserProfileContext)
  const profileId = getWorkProfileId(profile)
  const { user, loading: authLoading } = useAuth()
  const userPreferences = useUserPreferencesQuery(user?.id ?? null, !authLoading)
  const assignees = useTaskAssigneeOptions()
  const [view, setView] = useState<WorkView>('box')
  const [group, setGroup] = useState<WorkGroup>('none')
  const [flowType, setFlowType] = useState<FlowTypeFilter>('all')
  const [showClosed, setShowClosed] = useState(true)
  const [doneDisclosureOpen, setDoneDisclosureOpen] = useState(false)
  const [notesDisclosureOpen, setNotesDisclosureOpen] = useState(false)
  const [archiveDisclosureOpen, setArchiveDisclosureOpen] = useState(false)
  const [testTasksOpen, setTestTasksOpen] = useState(false)
  const [archiveCapturePage, setArchiveCapturePage] = useState(1)
  const [trashDisclosureOpen, setTrashDisclosureOpen] = useState(false)
  const [receiptsOpen, setReceiptsOpen] = useState(false)
  const [flowProjection, setFlowProjection] = useState(true)
  const [captureText, setCaptureText] = useState('')
  const [captureMediaDrafts, setCaptureMediaDrafts] = useState<CaptureMediaDraft[]>([])
  const [captureMediaActivityPending, setCaptureMediaActivityPending] = useState(false)
  const [captureRetry, setCaptureRetry] = useState<{
    requestId: string
    rawText: string
    manifest: WorkCaptureMediaSlot[]
  } | null>(null)
  const [captureReceipt, setCaptureReceipt] = useState<{ href: string; label: string } | null>(null)
  const [captureFailure, setCaptureFailure] = useState(false)
  const [capturePartialFailure, setCapturePartialFailure] = useState(false)
  const [captureSaving, setCaptureSaving] = useState(false)
  const [savingCaptureId, setSavingCaptureId] = useState<string | null>(null)
  const [captureFailureCode, setCaptureFailureCode] = useState<string | null>(null)
  const [captureFailureQuota, setCaptureFailureQuota] = useState<{
    current: number
    maximum: number
  } | null>(null)
  const [captureUploads, setCaptureUploads] = useState<Record<string, CaptureUploadState>>({})
  const [captureActionPending, setCaptureActionPending] = useState<{
    id: string
    action: string
  } | null>(null)
  const [captureActionErrors, setCaptureActionErrors] = useState<Record<string, string>>({})
  const [inboxCapturePage, setInboxCapturePage] = useState(1)
  const [notesCapturePage, setNotesCapturePage] = useState(1)
  const [trashCapturePage, setTrashCapturePage] = useState(1)
  const [madeTodoCapturePage, setMadeTodoCapturePage] = useState(1)
  const [handedOverCapturePage, setHandedOverCapturePage] = useState(1)
  const [readyCaptureScope, setReadyCaptureScope] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<TaskWorkflowStatusKey | ''>('')
  const [assigneeKey, setAssigneeKey] = useState('')
  const [page, setPage] = useState(1)
  const [flowTaskSort, setFlowTaskSort] = useState<FlowTaskSort>('created_at')
  const [flowTaskSortDirection, setFlowTaskSortDirection] = useState<TaskSortDirection>('desc')
  const [doneTaskPageNumber, setDoneTaskPageNumber] = useState(1)
  const [flowPeek, setFlowPeek] = useState<FlowPeekTarget | null>(null)
  const flowPeekTrigger = useRef<HTMLElement | null>(null)
  const [moveFailure, setMoveFailure] = useState<{
    failure: TaskMoveFailure
    variables: TaskMoveVariables
  } | null>(null)
  const captureRef = useRef<HTMLTextAreaElement>(null)
  const captureEntryChecked = useRef(false)
  const handoverRequests = useRef(new Map<string, { signature: string; requestId: string }>())
  const captureCreateLock = useRef(false)
  const undoCaptureRef = useRef<WorkCapture | null>(null)
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const undoToastId = useRef<string | null>(null)
  const productInteractionVersion = useRef(0)
  const previousCaptureScope = useRef<string | null>(null)
  const currentCaptureScope = useRef<string | null>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const viewPositions = useRef<Record<WorkView, { scroll: number; page: number }>>({
    box: { scroll: 0, page: 1 },
    flow: { scroll: 0, page: 1 },
    timeline: { scroll: 0, page: 1 },
  })
  const restoreScroll = useRef(false)

  const selectedAssignee = assignees.data?.find(
    (option) => `${option.kind}:${option.id}` === assigneeKey
  )
  const doneTimezone = userPreferences.isSuccess
    ? (readTimezonePreference(userPreferences.data.additional_preferences) ?? readDeviceTimezone())
    : null
  const doneToday = doneTimezone ? instantCivilDate(new Date().toISOString(), doneTimezone) : null
  const doneDayRange = useMemo(() => {
    if (!doneTimezone || !doneToday) return null
    const [year, month, day] = doneToday.split('-').map(Number)
    const nextDay = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10)
    return {
      from: zonedDayStartUtc(doneToday, doneTimezone),
      to: zonedDayStartUtc(nextDay, doneTimezone),
    }
  }, [doneToday, doneTimezone])
  useEffect(() => {
    setDoneTaskPageNumber(1)
  }, [doneToday, doneTimezone])
  const taskQuery = useMemo<WorkTaskPageQuery>(
    () => ({
      page,
      page_size: WORK_TASK_PAGE_SIZE,
      sort: view === 'timeline' ? 'due_date' : view === 'flow' ? flowTaskSort : 'created_at',
      direction: view === 'timeline' ? 'asc' : view === 'flow' ? flowTaskSortDirection : 'desc',
      ...(search.trim() ? { search: search.trim() } : {}),
      ...(status ? { status } : {}),
      ...(view === 'flow' && flowType === 'oneOffs' ? { one_off_only: true } : {}),
      ...(view === 'flow' && flowProjection ? { flow_projection: true } : {}),
      ...((view === 'flow' || view === 'box' || view === 'timeline') && !status
        ? { open_only: true }
        : {}),
      ...(view === 'box' && profileId
        ? { assignee_user_profile_id: profileId }
        : view !== 'box' && selectedAssignee?.kind === 'user'
          ? { assignee_user_profile_id: selectedAssignee.id }
          : view !== 'box' && selectedAssignee?.kind === 'agent'
            ? { assigned_agent_id: selectedAssignee.id }
            : {}),
    }),
    [
      assigneeKey,
      assignees.data,
      flowProjection,
      flowType,
      flowTaskSort,
      flowTaskSortDirection,
      page,
      profileId,
      search,
      selectedAssignee,
      status,
      view,
    ]
  )
  const taskPage = useWorkTaskPage(taskQuery, { enabled: view !== 'box' || Boolean(profileId) })
  // A Core that does not know the opt-in flag refuses the strict query; ask once more without it
  // so the list still loads, with "?" in the projected cells.
  useEffect(() => {
    if (view === 'flow' && flowProjection && taskPage.isError) setFlowProjection(false)
  }, [flowProjection, taskPage.isError, view])
  const flowSignalCounts = useMemo(() => {
    if (view !== 'flow' || !taskPage.data || taskPage.isPlaceholderData) return null
    const counts: Record<FlowSignal, number> = {
      onYou: 0,
      notMoving: 0,
      onSomeoneElse: 0,
      moving: 0,
      unknownWait: 0,
    }
    let projected = false
    for (const item of taskPage.data.items) {
      const facts = readFlowFacts(item.flow)
      if (!facts) continue
      projected = true
      const signal = flowSignal(facts)
      if (signal) counts[signal] += 1
    }
    if (!projected) return null
    // Counted over the loaded page only: with more pages every number is a lower bound.
    return { counts, lowerBound: taskPage.data.pageInfo.totalPages > 1 }
  }, [taskPage.data, taskPage.isPlaceholderData, view])
  const workSources = useWorkSources(view, showClosed)
  const inboxCaptures = useWorkCapturePage('active', 'in_box', inboxCapturePage, true)
  const keptNoteCaptures = useWorkCapturePage(
    'active',
    'kept_note',
    notesCapturePage,
    view === 'box'
  )
  const archivedCaptures = useWorkCapturePage(
    'archive',
    'in_box',
    archiveCapturePage,
    view === 'box'
  )
  const trashedCaptures = useWorkCapturePage('trash', 'in_box', trashCapturePage, view === 'box')
  const madeTodoCaptures = useWorkCapturePage(
    'active',
    'made_todo',
    madeTodoCapturePage,
    view === 'box'
  )
  const handedOverCaptures = useWorkCapturePage(
    'active',
    'handed_over',
    handedOverCapturePage,
    view === 'box'
  )
  const handOverCapture = useHandOverWorkCapture()
  const undoCaptureHandover = useUndoWorkCaptureHandover()
  const shareCaptureAttachments = useShareWorkCaptureAttachments()
  const createCapture = useCreateWorkCapture()
  const disposeCapture = useDisposeWorkCapture()
  const analyzeCapture = useAnalyzeWorkCapture()
  const deferCaptureTriage = useDeferWorkCaptureTriage()
  const archiveCapture = useArchiveWorkCapture()
  const trashCapture = useTrashWorkCapture()
  const restoreCapture = useRestoreWorkCapture()
  const { toast, dismiss } = useToast()
  const captureScopeKey = inboxCaptures.scope ? JSON.stringify(inboxCaptures.scope) : null
  currentCaptureScope.current = captureScopeKey
  const captureReady = inboxCaptures.scopeReady && readyCaptureScope === captureScopeKey
  // Remember the archive disclosure and page per authenticated workspace/owner.
  useLayoutEffect(() => {
    let saved: { open?: boolean; page?: number } = {}
    try {
      saved = captureScopeKey
        ? JSON.parse(localStorage.getItem(`work:archive:${captureScopeKey}`) ?? '{}')
        : {}
      if (!saved || typeof saved !== 'object') saved = {}
    } catch {
      /* A blocked browser store does not prevent using the archive. */
    }
    let testsOpen = false
    try {
      testsOpen = Boolean(
        captureScopeKey && localStorage.getItem(`work:test-tasks:${captureScopeKey}`) === 'true'
      )
    } catch {
      /* Browser storage may be disabled. */
    }
    setTestTasksOpen(testsOpen)
    setArchiveDisclosureOpen(saved.open === true)
    setArchiveCapturePage(Number.isSafeInteger(saved.page) && saved.page! > 0 ? saved.page! : 1)
  }, [captureScopeKey])
  const rememberTestTasks = (open: boolean) => {
    setTestTasksOpen(open)
    if (captureScopeKey) {
      try {
        localStorage.setItem(`work:test-tasks:${captureScopeKey}`, String(open))
      } catch {
        /* Browser storage may be disabled. */
      }
    }
  }
  const rememberArchive = (open: boolean, page: number) => {
    setArchiveDisclosureOpen(open)
    setArchiveCapturePage(page)
    if (captureScopeKey) {
      try {
        localStorage.setItem(`work:archive:${captureScopeKey}`, JSON.stringify({ open, page }))
      } catch {
        /* Browser storage may be disabled. */
      }
    }
  }
  const captureSourcesPending =
    createCapture.isPending ||
    disposeCapture.isPending ||
    analyzeCapture.isPending ||
    deferCaptureTriage.isPending ||
    archiveCapture.isPending ||
    trashCapture.isPending ||
    restoreCapture.isPending ||
    (view === 'box' &&
      (inboxCaptures.isFetching ||
        (notesDisclosureOpen && keptNoteCaptures.isFetching) ||
        (archiveDisclosureOpen && archivedCaptures.isFetching) ||
        (trashDisclosureOpen && trashedCaptures.isFetching) ||
        madeTodoCaptures.isFetching))
  useLayoutEffect(() => {
    if (workSources.scopeReady) return
    setFlowPeek(null)
    flowPeekTrigger.current = null
  }, [workSources.scopeReady])
  const [restoredRoutineScope, setRestoredRoutineScope] = useState<string | null>(null)
  useEffect(() => {
    if (
      !workSources.scopeReady ||
      !captureScopeKey ||
      !workSources.routines.data ||
      restoredRoutineScope === captureScopeKey
    )
      return
    let id: string | null = null
    try {
      id =
        new URLSearchParams(window.location.search).get('routine') ??
        window.localStorage.getItem(`work:routine-peek:${captureScopeKey}`)
    } catch {
      /* Browser storage may be unavailable. */
    }
    const item = workSources.routines.data.find((routine) => routine.id === id)
    if (item) {
      setFlowPeek({ kind: 'routine', item })
      workSources.toggleRoutine(item.id, true)
    }
    setRestoredRoutineScope(captureScopeKey)
  }, [workSources.scopeReady, workSources.routines.data, captureScopeKey, restoredRoutineScope])
  useEffect(() => {
    setFlowPeek((current) => {
      if (current?.kind !== 'routine') return current
      const fresh = workSources.routines.data?.find((item) => item.id === current.item.id)
      return fresh && fresh !== current.item ? { kind: 'routine', item: fresh } : current
    })
  }, [workSources.routines.data])
  const doneTaskQuery = useMemo<WorkTaskPageQuery>(
    () => ({
      page: doneTaskPageNumber,
      page_size: WORK_TASK_PAGE_SIZE,
      status: 'done',
      sort: 'updated_at',
      direction: 'desc',
      ...(search.trim() ? { search: search.trim() } : {}),
      ...(profileId ? { assignee_user_profile_id: profileId } : {}),
      ...(doneDayRange
        ? {
            completed_at_from: doneDayRange.from,
            completed_at_to: doneDayRange.to,
          }
        : {}),
    }),
    [doneDayRange, doneTaskPageNumber, profileId, search]
  )
  const doneTaskPage = useWorkTaskPage(doneTaskQuery, {
    enabled: view === 'box' && Boolean(profileId) && Boolean(doneDayRange),
  })
  const statusUpdate = useUpdateWorkTaskStatus({
    onMoved: ({ taskId, toStatus }) => {
      setMoveFailure(null)
      setFlowPeek((current) =>
        current?.kind === 'task' && current.item.id === taskId
          ? { kind: 'task', item: { ...current.item, status: toStatus } }
          : current
      )
    },
    onFailure: (failure, variables) => setMoveFailure({ failure, variables }),
  })

  // The native workspace region owns scrolling. Wait for async rows to regain their height
  // before restoring a view's position, rather than accepting the browser's loading-state clamp.
  useLayoutEffect(() => {
    if (!restoreScroll.current) return
    const region = workspaceRef.current?.querySelector<HTMLElement>(
      '[data-sara-scroll-owner="workspace"]'
    )
    if (!region) return
    const restore = () => {
      if (!restoreScroll.current) return
      const target = viewPositions.current[view].scroll
      const maximum = Math.max(0, region.scrollHeight - region.clientHeight)
      // Read refresh indicators change height even when the target already fits. Restore only
      // after those rows settle, so native scroll anchoring cannot shift the saved position.
      if (captureSourcesPending || workSources.pending || doneTaskPage.isFetching) return
      if (maximum < target && (taskPage.isFetching || taskPage.isPlaceholderData)) return
      region.scrollTop = Math.min(target, maximum)
      restoreScroll.current = false
    }
    restore()
    const observer = new ResizeObserver(restore)
    if (region.firstElementChild) observer.observe(region.firstElementChild)
    return () => observer.disconnect()
  }, [
    view,
    taskPage.isFetching,
    taskPage.isPlaceholderData,
    doneTaskPage.isFetching,
    captureSourcesPending,
    workSources.pending,
  ])

  const chooseView = (nextView: WorkView) => {
    if (nextView === view) return
    const region = workspaceRef.current?.querySelector<HTMLElement>(
      '[data-sara-scroll-owner="workspace"]'
    )
    if (!restoreScroll.current) {
      viewPositions.current[view] = { scroll: region?.scrollTop ?? 0, page }
    }
    restoreScroll.current = true
    setView(nextView)
    setPage(viewPositions.current[nextView].page)
  }
  // Results and bell entries link to /work?routine=<id>; the inspector lives in the flow view.
  const routineLink = useSearchParams().get('routine')
  useEffect(() => {
    if (routineLink && view !== 'flow') chooseView('flow')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new link switches the view
  }, [routineLink])
  useEffect(() => {
    const item = workSources.routines.data?.find((routine) => routine.id === routineLink)
    if (!item) return
    setFlowPeek({ kind: 'routine', item })
    workSources.toggleRoutine(item.id, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs for a new link or its first data
  }, [routineLink, Boolean(workSources.routines.data)])
  const focusCapture = () => {
    chooseView('box')
    window.requestAnimationFrame(() => captureRef.current?.focus())
  }
  // The shell's New Thought entry only selects/focuses the existing capture; it never clears it.
  useEffect(() => {
    const focusFromHash = () => {
      if (window.location.hash === '#capture') focusCapture()
    }
    if (!captureEntryChecked.current) {
      captureEntryChecked.current = true
      focusFromHash()
    }
    window.addEventListener('hashchange', focusFromHash)
    window.addEventListener('sara:work-capture-focus', focusCapture)
    return () => {
      window.removeEventListener('hashchange', focusFromHash)
      window.removeEventListener('sara:work-capture-focus', focusCapture)
    }
  }, [focusCapture])
  const resetTaskPages = () => {
    for (const position of Object.values(viewPositions.current)) position.page = 1
    setPage(1)
    setDoneTaskPageNumber(1)
  }
  const updateSearch = (value: string) => {
    setSearch(value)
    resetTaskPages()
  }
  const updateStatus = (value: TaskWorkflowStatusKey | '') => {
    setStatus(value)
    resetTaskPages()
  }
  const updateAssignee = (value: string) => {
    setAssigneeKey(value)
    resetTaskPages()
  }
  const updateFlowTaskSort = (nextSort: FlowTaskSort) => {
    setFlowTaskSortDirection((current) =>
      flowTaskSort === nextSort
        ? current === 'asc'
          ? 'desc'
          : 'asc'
        : nextSort === 'created_at'
          ? 'desc'
          : 'asc'
    )
    setFlowTaskSort(nextSort)
    viewPositions.current.flow.page = 1
    if (view === 'flow') setPage(1)
  }
  const resetFlowTaskSort = () => {
    setFlowTaskSort('created_at')
    setFlowTaskSortDirection('desc')
    viewPositions.current.flow.page = 1
    if (view === 'flow') setPage(1)
  }
  const updateFlowType = (next: FlowTypeFilter) => {
    setFlowType(next)
    viewPositions.current.flow.page = 1
    if (view === 'flow') setPage(1)
  }

  const closeFlowPeek = () => {
    if (flowPeek?.kind === 'routine' && captureScopeKey) {
      try {
        window.localStorage.removeItem(`work:routine-peek:${captureScopeKey}`)
      } catch {
        /* Browser storage may be unavailable. */
      }
      const url = new URL(window.location.href)
      url.searchParams.delete('routine')
      window.history.replaceState(null, '', url)
    }
    setFlowPeek(null)
    window.requestAnimationFrame(() => flowPeekTrigger.current?.focus())
  }
  const openProjectPeek = (item: Initiative, trigger: HTMLElement) => {
    flowPeekTrigger.current = trigger
    setFlowPeek({ kind: 'project', item })
  }
  const openCompanyProjectPeek = (item: WorkProject, trigger: HTMLElement) => {
    flowPeekTrigger.current = trigger
    setFlowPeek({ kind: 'companyProject', item })
  }

  const saveCaptureToInbox = async (handOver = false) => {
    const rawText = captureText
    const drafts = captureMediaDrafts
    if (
      (!rawText.trim() && drafts.length === 0) ||
      !captureReady ||
      captureMediaActivityPending ||
      captureCreateLock.current
    )
      return
    const submittedScope = captureScopeKey
    const manifest = drafts.map((draft) => ({ slot_id: draft.slotId, kind: draft.kind }))
    const matchesRetry =
      captureRetry?.rawText === rawText &&
      JSON.stringify(captureRetry.manifest) === JSON.stringify(manifest)
    const request = matchesRetry
      ? captureRetry
      : { requestId: crypto.randomUUID(), rawText, manifest }
    captureCreateLock.current = true
    setCaptureSaving(true)
    setCaptureFailureCode(null)
    setCaptureFailureQuota(null)
    setCaptureUploads({})
    setCaptureRetry(request)
    setCaptureFailure(false)
    setCapturePartialFailure(false)
    setCaptureReceipt(null)
    try {
      const { capture } = await createCapture.mutateAsync({
        client_request_id: request.requestId,
        source_kind: manifest.length ? 'media' : 'text',
        ...(manifest.length ? { media_manifest: manifest } : {}),
        raw_text: request.rawText,
      })
      if (currentCaptureScope.current !== submittedScope) return
      if (manifest.length) {
        setSavingCaptureId(capture.id)
        const uploaded = await uploadWorkCaptureFiles(capture.id, drafts, (slotId, state) =>
          setCaptureUploads((current) => ({ ...current, [slotId]: state }))
        )
        if (!uploaded.complete) {
          setCaptureFailure(true)
          setCapturePartialFailure(true)
          setCaptureRetry(request)
          const failureCode = uploaded.failures[0]?.code ?? null
          const quota = uploaded.failures[0]?.quota ?? null
          setCaptureFailureCode(failureCode)
          setCaptureFailureQuota(quota)
          toast.error({
            title:
              failureCode === AUDIO_UPLOAD_LIMIT_CODE
                ? audioLimitLine(t, uploaded.failures[0]?.limitMb)
                : failureCode === 'UPLOAD_RESOURCE_QUOTA_EXCEEDED'
                  ? quota
                    ? t('media.codes.quotaCounted', quota)
                    : t('media.codes.quota')
                  : t('box.captures.mediaUploadIncomplete'),
          })
          return
        }
        // A recording is transcribed as soon as it is stored: the voice contract works on a
        // stored capture asset only, so this is the earliest possible moment.
        transcribeSavedRecordings(drafts, uploaded.receipts)
        await inboxCaptures.refetch()
      }
      if (captureText === request.rawText) {
        setCaptureText('')
        setCaptureMediaDrafts([])
        setCaptureUploads({})
        setCaptureMediaActivityPending(false)
        setCaptureRetry(null)
      }
      setInboxCapturePage(1)
      if (capture.deleted_at !== null) {
        setTrashDisclosureOpen(true)
        setTrashCapturePage(1)
        setCaptureReceipt({
          href: '#work-box-trash-title',
          label: t('box.captures.alreadyInTrash'),
        })
      } else if (capture.destination) {
        setCaptureReceipt({
          href: capture.destination.href,
          label:
            capture.state === 'made_todo'
              ? t('box.receipts.taskCreated', { title: capture.destination.label })
              : t('box.receipts.noteSaved', { title: capture.destination.label }),
        })
      } else {
        setCaptureReceipt({
          href: '#work-box-intake-title',
          label: t('box.captures.saved'),
        })
      }
      // "Save and hand over" asks SARA to read the capture that was just stored. Nothing is
      // created from it: her proposal waits under "SARA has read these" for a decision.
      if (handOver && capture.deleted_at === null && capture.state === 'in_box') {
        await analyzeCaptureRecord(capture)
      }
    } catch {
      if (currentCaptureScope.current === submittedScope) {
        setCaptureFailure(true)
        toast.error({ title: t('box.captures.saveFailed') })
      }
    } finally {
      captureCreateLock.current = false
      setCaptureSaving(false)
      setSavingCaptureId(null)
    }
  }

  // A recording lives only in this tab until its upload is finalised. Leaving mid-save would
  // lose it, so the browser asks first.
  useEffect(() => {
    if (!captureSaving) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [captureSaving])

  const clearUndoCapture = useCallback(() => {
    if (undoTimer.current) clearTimeout(undoTimer.current)
    undoTimer.current = null
    undoCaptureRef.current = null
    if (undoToastId.current) dismiss(undoToastId.current)
    undoToastId.current = null
  }, [dismiss])

  const restoreCaptureRecord = useCallback(
    async (capture: WorkCapture, fromUndo = false) => {
      const submittedScope = captureScopeKey
      setCaptureActionPending({ id: capture.id, action: 'restore' })
      try {
        await restoreCapture.mutateAsync({ id: capture.id })
        if (currentCaptureScope.current !== submittedScope) return
        setCaptureActionErrors((current) => {
          const next = { ...current }
          delete next[capture.id]
          return next
        })
        setTrashCapturePage(1)
        if (undoCaptureRef.current?.id === capture.id) {
          clearUndoCapture()
        }
        if (!fromUndo) {
          toast({ title: t('box.captures.restored') })
        }
      } catch (error) {
        if (currentCaptureScope.current === submittedScope) {
          const retained = getWorkCaptureApiErrorCode(error) === 'CAPTURE_RETAINED'
          setCaptureActionErrors((current) => ({
            ...current,
            [capture.id]: t(retained ? 'box.captures.retained' : 'box.captures.restoreFailed'),
          }))
        }
      } finally {
        setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
      }
    },
    [captureScopeKey, clearUndoCapture, restoreCapture, t, toast]
  )

  const trashCaptureRecord = async (capture: WorkCapture) => {
    const submittedScope = captureScopeKey
    const interactionAtStart = productInteractionVersion.current
    setCaptureActionPending({ id: capture.id, action: 'trash' })
    try {
      const { capture: trashed } = await trashCapture.mutateAsync({ id: capture.id })
      if (currentCaptureScope.current !== submittedScope) return
      setCaptureActionErrors((current) => {
        const next = { ...current }
        delete next[capture.id]
        return next
      })
      clearUndoCapture()
      if (productInteractionVersion.current !== interactionAtStart) {
        toast({ title: t('box.captures.trashed') })
        return
      }
      undoCaptureRef.current = trashed
      undoTimer.current = setTimeout(clearUndoCapture, 12_000)
      const undoToast = toast({
        title: t('box.captures.trashed'),
        action: (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-work-capture-undo="true"
            onClick={() => void restoreCaptureRecord(trashed, true)}
          >
            {t('box.captures.undo')}
          </Button>
        ),
        duration: 12_000,
      })
      undoToastId.current = undoToast.id
    } catch {
      if (currentCaptureScope.current === submittedScope) {
        setCaptureActionErrors((current) => ({
          ...current,
          [capture.id]: t('box.captures.trashFailed'),
        }))
      }
    } finally {
      setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
    }
  }

  const archiveCaptureRecord = async (capture: WorkCapture, archived: boolean) => {
    const submittedScope = captureScopeKey
    setCaptureActionPending({ id: capture.id, action: archived ? 'archive' : 'unarchive' })
    try {
      await archiveCapture.mutateAsync({ id: capture.id, archived })
      if (currentCaptureScope.current !== submittedScope) return
      setCaptureActionErrors((current) => {
        const next = { ...current }
        delete next[capture.id]
        return next
      })
      toast({
        title: t(archived ? 'box.captures.archived' : 'box.captures.unarchived'),
        action: (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => {
              if (currentCaptureScope.current === submittedScope)
                void archiveCaptureRecord(capture, !archived)
            }}
          >
            {t('box.captures.undo')}
          </Button>
        ),
      })
    } catch {
      if (currentCaptureScope.current === submittedScope) {
        setCaptureActionErrors((current) => ({
          ...current,
          [capture.id]: t(archived ? 'box.captures.archiveFailed' : 'box.captures.unarchiveFailed'),
        }))
        toast.error({
          title: t(archived ? 'box.captures.archiveFailed' : 'box.captures.unarchiveFailed'),
        })
      }
    } finally {
      setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
    }
  }

  const disposeCaptureRecord = async (
    capture: WorkCapture,
    action: WorkCaptureAction,
    routineDraft?: WorkCaptureDispositionRequest['routine_draft']
  ) => {
    const submittedScope = captureScopeKey
    setCaptureActionPending({ id: capture.id, action })
    setCaptureReceipt(null)
    try {
      const response = await disposeCapture.mutateAsync({
        id: capture.id,
        action,
        ...(routineDraft ? { routineDraft } : {}),
        ...(capture.triage.request_id
          ? { expectedTriageRequestId: capture.triage.request_id }
          : {}),
      })
      if (currentCaptureScope.current !== submittedScope) return
      setCaptureActionErrors((current) => {
        const next = { ...current }
        delete next[capture.id]
        return next
      })
      const destination = response.capture.destination
      if (destination) {
        const draft = response.capture.triage.result?.routine_draft
        const chatDraft = action === 'make_routine' && destination.kind === 'routine' &&
          draft && 'source' in draft && draft.approved_at ? draft : null
        const savedCadence = WorkCaptureRoutineCadenceSchema.safeParse(
          (routineDraft && 'cadence' in routineDraft ? routineDraft.cadence : undefined) ??
            capture.triage.result?.routine_draft?.cadence
        )
        const label = chatDraft
          ? t(chatDraft.target ? 'box.routineDraft.chatUpdated' : 'box.routineDraft.chatCreated', { name: destination.label })
          : action === 'make_routine' && response.routine
            ? t('box.routineDraft.created', {
                name: destination.label,
                cadence: savedCadence.success
                  ? routineDraftCadenceLabel(savedCadence.data, t, formatter)
                  : t('routine.noCadence'),
                date: formatter.dateTime(new Date(response.routine.next_run_at), {
                  dateStyle: 'medium', timeStyle: 'short',
                }),
              })
            : action === 'keep_note'
              ? t('box.receipts.noteSaved', { title: destination.label })
              : t('box.receipts.taskCreated', { title: destination.label })
        setCaptureReceipt({ href: destination.href, label })
      }
      if (response.post_commit_warning) {
        toast.warning({
          title: t('box.captures.destinationSaved'),
          description: t('box.captures.postCommitWarning'),
          duration: 10_000,
        })
      }
    } catch (error) {
      if (currentCaptureScope.current === submittedScope) {
        const errorCode = getWorkCaptureApiErrorCode(error)
        setCaptureActionErrors((current) => ({
          ...current,
          [capture.id]:
            errorCode === 'CAPTURE_TEXT_REQUIRED'
              ? t(
                  getWorkCaptureApiErrorReason(error) === 'voice_slot_transcript_unavailable'
                    ? 'box.captures.transcriptIncomplete'
                    : 'box.captures.mediaNeedsTextOrProposal'
                )
              : errorCode === 'CADENCE_UNSUPPORTED'
                ? t('box.routineDraft.unsupported')
                : errorCode === 'ROUTINE_DRAFT_STALE'
                  ? t('box.routineDraft.chatStale')
                  : errorCode === 'CAPTURE_MEDIA_INCOMPLETE'
                    ? t('box.captures.mediaIncomplete')
                    : t('box.captures.actionFailed'),
        }))
      }
    } finally {
      setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
    }
  }

  const analyzeCaptureRecord = async (capture: WorkCapture) => {
    const submittedScope = captureScopeKey
    const retry = capture.triage.status === 'failed' || capture.triage.status === 'processing'
    setCaptureActionPending({ id: capture.id, action: 'analyze' })
    setCaptureActionErrors((current) => {
      const next = { ...current }
      delete next[capture.id]
      return next
    })
    try {
      await analyzeCapture.mutateAsync({
        id: capture.id,
        request_id: crypto.randomUUID(),
        ...(retry && capture.triage.request_id
          ? { retry_of_request_id: capture.triage.request_id }
          : {}),
      })
    } catch {
      if (currentCaptureScope.current === submittedScope) {
        setCaptureActionErrors((current) => ({
          ...current,
          [capture.id]: t('box.captures.analysisRequestFailed'),
        }))
      }
    } finally {
      setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
    }
  }

  const handOverCaptureRecord = async (
    capture: WorkCapture,
    input: HandoverInput
  ): Promise<string | null> => {
    setCaptureActionPending({ id: capture.id, action: 'hand_over' })
    // The same selection keeps its request id until the server has answered definitely, so a
    // retry after an uncertain outcome is the same request and cannot hand over twice.
    const signature = JSON.stringify([
      capture.id,
      input.recipient,
      input.projectId,
      input.firstStep,
      input.acceptedAttachments,
    ])
    const pending = handoverRequests.current.get(capture.id)
    const requestId =
      pending && pending.signature === signature ? pending.requestId : crypto.randomUUID()
    handoverRequests.current.set(capture.id, { signature, requestId })
    try {
      const response = await handOverCapture.mutateAsync({
        id: capture.id,
        requestId,
        firstStep: input.firstStep,
        recipient: input.recipient,
        projectId: input.projectId,
        acceptedAttachments: input.acceptedAttachments,
        ...(capture.triage.request_id
          ? { expectedTriageRequestId: capture.triage.request_id }
          : {}),
      })
      handoverRequests.current.delete(capture.id)
      setHandedOverCapturePage(1)
      const receipt = readHandoverReceipts(response.capture).at(-1)
      toast({
        title: receipt
          ? t('handover.done', { recipient: receipt.recipientLabel })
          : t('handover.doneGeneric'),
        description: receipt ? handoverAttachmentSummary(receipt) : undefined,
      })
      return null
    } catch (error) {
      const code = getWorkCaptureApiErrorCode(error)
      const refused =
        error instanceof WorkCaptureApiError && error.status >= 400 && error.status < 500
      if (code && refused) {
        // A named refusal: nothing was handed over, the next attempt is a new request.
        handoverRequests.current.delete(capture.id)
        return code
      }
      // No definite answer (network, timeout, 5xx): the server may have committed. Re-read the
      // receipts and the box; the request id is kept for the retry.
      void handedOverCaptures.refetch()
      void inboxCaptures.refetch()
      return 'UNCERTAIN'
    } finally {
      setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
    }
  }

  /** "2 Anhänge mitgegeben · 1 Anhang nicht mitgegeben" from the receipt; zero parts are left out. */
  const handoverAttachmentSummary = (receipt: HandoverReceipt): string | undefined => {
    const total = receipt.attachmentCount ?? 0
    const held = receipt.attachmentsNotHandedOver ?? 0
    const shared = receipt.attachmentsShared ? Math.max(0, total - held) : 0
    const parts = [
      shared > 0
        ? t('handover.attachments.sharedCount', {
            count: shared,
            recipient: receipt.attachmentRecipientLabel ?? receipt.recipientLabel,
          })
        : null,
      held > 0 ? t('handover.attachmentsNotHandedOver', { count: held }) : null,
    ].filter((part): part is string => part !== null)
    return parts.length ? parts.join(' · ') : undefined
  }

  const shareAttachmentsRecord = async (
    capture: WorkCapture,
    receipt: HandoverReceipt,
    recipientProfileId: string,
    accepted: AcceptedAttachment[]
  ): Promise<string | null> => {
    // One explicit sharing intent = one request id. It is new for every new selection and kept
    // only while the outcome of the same selection is uncertain, so the retry is the same request.
    const key = `${capture.id}:share`
    const signature = JSON.stringify([receipt.requestId, recipientProfileId, accepted])
    const pending = handoverRequests.current.get(key)
    const requestId =
      pending && pending.signature === signature ? pending.requestId : crypto.randomUUID()
    handoverRequests.current.set(key, { signature, requestId })
    try {
      const response = await shareCaptureAttachments.mutateAsync({
        id: capture.id,
        requestId,
        handoverRequestId: receipt.requestId,
        recipientProfileId,
        acceptedAttachments: accepted,
      })
      handoverRequests.current.delete(key)
      const updated = readHandoverReceipts(response.capture).find(
        (entry) => entry.requestId === receipt.requestId
      )
      toast({
        title: t('handover.attachments.sharedDone'),
        description: updated ? handoverAttachmentSummary(updated) : undefined,
      })
      return null
    } catch (error) {
      const code = getWorkCaptureApiErrorCode(error)
      const refused =
        error instanceof WorkCaptureApiError && error.status >= 400 && error.status < 500
      if (code && refused) {
        handoverRequests.current.delete(key)
        void handedOverCaptures.refetch()
        return code === 'CAPTURE_HANDOVER_CONFLICT' ? 'SHARE_CONFLICT' : code
      }
      void handedOverCaptures.refetch()
      return 'SHARE_UNCERTAIN'
    }
  }

  const undoHandoverRecord = async (capture: WorkCapture, requestId: string) => {
    setCaptureActionPending({ id: capture.id, action: 'undo_handover' })
    const before = readHandoverReceipts(capture).find((entry) => entry.requestId === requestId)
    try {
      const response = await undoCaptureHandover.mutateAsync({ id: capture.id, requestId })
      setCaptureActionErrors((current) => {
        const next = { ...current }
        delete next[capture.id]
        return next
      })
      const outcome = readHandoverReceipts(response.capture).at(-1)?.undoOutcome
      toast({
        title:
          outcome === 'already_in_work'
            ? t('handover.outcomes.alreadyInWork')
            : outcome === 'task_already_deleted'
              ? t('handover.outcomes.taskAlreadyDeleted')
              : t('handover.outcomes.taskRemoved'),
        description:
          before && before.attachmentsShared
            ? t('handover.attachments.accessEndedNow', {
                recipient: before.attachmentRecipientLabel ?? before.recipientLabel,
              })
            : undefined,
      })
    } catch (error) {
      setCaptureActionErrors((current) => ({
        ...current,
        [capture.id]: handoverFailure(t, getWorkCaptureApiErrorCode(error)),
      }))
    } finally {
      setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
    }
  }

  const deferCaptureRecord = async (capture: WorkCapture) => {
    const requestId = capture.triage.request_id
    if (!requestId) return
    const submittedScope = captureScopeKey
    setCaptureActionPending({ id: capture.id, action: 'not_now' })
    try {
      await deferCaptureTriage.mutateAsync({ id: capture.id, expectedRequestId: requestId })
      if (currentCaptureScope.current === submittedScope) {
        setCaptureActionErrors((current) => {
          const next = { ...current }
          delete next[capture.id]
          return next
        })
      }
    } catch {
      if (currentCaptureScope.current === submittedScope) {
        setCaptureActionErrors((current) => ({
          ...current,
          [capture.id]: t('box.captures.decisionFailed'),
        }))
      }
    } finally {
      setCaptureActionPending((current) => (current?.id === capture.id ? null : current))
    }
  }

  useEffect(() => {
    if (captureScopeKey) {
      if (previousCaptureScope.current === captureScopeKey) return
      if (previousCaptureScope.current !== null) {
        setCaptureText('')
        setCaptureMediaDrafts([])
        setCaptureRetry(null)
        setCaptureReceipt(null)
        setCaptureFailure(false)
        setCapturePartialFailure(false)
        setInboxCapturePage(1)
        setNotesCapturePage(1)
        setTrashCapturePage(1)
        setMadeTodoCapturePage(1)
        setCaptureActionErrors({})
        setCaptureActionPending(null)
        clearUndoCapture()
      }
      previousCaptureScope.current = captureScopeKey
      setReadyCaptureScope(captureScopeKey)
      return
    }
    if (previousCaptureScope.current !== null) {
      setCaptureText('')
      setCaptureMediaDrafts([])
      setCaptureMediaActivityPending(false)
      setCaptureRetry(null)
      setCaptureReceipt(null)
      setCaptureFailure(false)
      setCapturePartialFailure(false)
      setInboxCapturePage(1)
      setNotesCapturePage(1)
      setTrashCapturePage(1)
      setMadeTodoCapturePage(1)
      setCaptureActionErrors({})
      setCaptureActionPending(null)
      clearUndoCapture()
    }
    previousCaptureScope.current = null
    setReadyCaptureScope(null)
  }, [captureScopeKey, clearUndoCapture])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      productInteractionVersion.current += 1
      if (!undoCaptureRef.current) return
      const target = event.target
      if (target instanceof Element && target.closest('[data-work-capture-undo]')) return
      clearUndoCapture()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!['Shift', 'Control', 'Meta', 'Alt'].includes(event.key)) {
        productInteractionVersion.current += 1
      }
      const armed = undoCaptureRef.current
      if (!armed) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[data-work-capture-undo]')) return
      const isUndoShortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z'
      const active = document.activeElement
      const textFocused =
        active instanceof HTMLElement &&
        (active.isContentEditable ||
          active.matches('input, textarea, [role="textbox"], [contenteditable="true"]'))
      if (isUndoShortcut && !textFocused) {
        event.preventDefault()
        void restoreCaptureRecord(armed, true)
        return
      }
      if (!['Shift', 'Control', 'Meta', 'Alt'].includes(event.key)) clearUndoCapture()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [clearUndoCapture, restoreCaptureRecord])

  const changeTaskStatus = (taskId: string, toStatus: BoardColumnKey) => {
    setMoveFailure(null)
    statusUpdate.mutate({ taskId, toStatus })
  }

  const formatDueDate = (value: string | null) => {
    if (!value) return null
    const date = new Date(value)
    return Number.isNaN(date.getTime())
      ? t('tasks.invalidDate')
      : formatter.dateTime(date, { dateStyle: 'medium' })
  }

  const taskListProps = {
    testTasksOpen,
    onTestTasksOpenChange: rememberTestTasks,
    t,
    root,
    page: taskPage,
    pageNumber: page,
    onPageChange: setPage,
    onRetry: () => void taskPage.refetch(),
    onStatusChange: changeTaskStatus,
    statusPending: statusUpdate.isPending,
    formatDueDate,
    assignees: assignees.data ?? [],
    assigneesLoading: assignees.isLoading,
    assigneesError: assignees.isError,
    onRetryAssignees: () => void assignees.refetch(),
    filters: { search, status, assigneeKey },
    flowTaskSort,
    flowTaskSortDirection,
    onFlowTaskSortChange: updateFlowTaskSort,
    onFlowTaskSortReset: resetFlowTaskSort,
    onSearchChange: updateSearch,
    onStatusFilterChange: updateStatus,
    onAssigneeChange: updateAssignee,
    onRetryStatusChange: () => {
      if (moveFailure) statusUpdate.mutate(moveFailure.variables)
    },
    moveFailure,
  }

  const doneTaskListProps = {
    ...taskListProps,
    page: doneTaskPage,
    pageNumber: doneTaskPageNumber,
    onPageChange: setDoneTaskPageNumber,
    onRetry: () => void doneTaskPage.refetch(),
    filters: { search, status: 'done' as const, assigneeKey: '' },
  }

  const flowTypeShowsTasks = flowType === 'all' || flowType === 'oneOffs'
  const timelineFilterCount = (status ? 1 : 0) + (assigneeKey ? 1 : 0)
  const flowFilterCount =
    (flowType !== 'all' ? 1 : 0) +
    (flowTypeShowsTasks ? timelineFilterCount + (group !== 'none' ? 1 : 0) : 0)

  return (
    <div className={styles.viewTabsRoot}>
      <WorkspaceLayout
        ref={workspaceRef}
        scrollRegionLabel={t('accessibility.scrollRegion')}
        header={
          <WorkHeader
            view={view}
            onViewChange={chooseView}
            searchValue={search}
            onSearchChange={updateSearch}
            inboxCount={inboxCaptures.data?.page_info.total ?? null}
            onAdd={focusCapture}
            signalCounts={flowSignalCounts}
            filterCount={view === 'flow' ? flowFilterCount : timelineFilterCount}
            filterControls={
              view === 'flow' ? (
                <FlowControlsPanel
                  flowType={flowType}
                  onFlowTypeChange={updateFlowType}
                  group={group}
                  onGroupChange={setGroup}
                  taskList={taskListProps}
                />
              ) : view === 'timeline' ? (
                <div className={styles.flowControlMenu}>
                  <TaskFilters
                    taskList={taskListProps}
                    showContact
                    allStatusesLabel={t('flow.allOpenStatuses')}
                  />
                </div>
              ) : undefined
            }
          />
        }
      >
        <div
          id={WORK_VIEW_PANEL_ID}
          role="tabpanel"
          aria-labelledby={workViewTabId(view)}
          tabIndex={0}
          className={styles.viewPanel}
        >
          <div className={styles.screen}>
            {view === 'box' ? (
              <>
                <h1 className={styles.srOnly}>{t('title')}</h1>
                <WorkBoxV4
                  infoSlot={<><WorkSaraInfo /><ProjectEntry /></>}
                  captureRef={captureRef}
                  text={captureReady ? captureText : ''}
                  mediaDrafts={captureReady ? captureMediaDrafts : []}
                  mediaActivityPending={captureMediaActivityPending}
                  onMediaActivityChange={setCaptureMediaActivityPending}
                  mediaUploads={captureUploads}
                  onMediaDraftsChange={(files) => {
                    setCaptureMediaDrafts(files)
                    setCaptureUploads({})
                    setCaptureReceipt(null)
                    setCaptureFailure(false)
                    setCapturePartialFailure(false)
                  }}
                  onTextChange={(value) => {
                    setCaptureText(value)
                    if (captureRetry && captureRetry.rawText !== value) setCaptureRetry(null)
                    setCaptureReceipt(null)
                    setCaptureFailure(false)
                    setCapturePartialFailure(false)
                  }}
                  onSaveCapture={() => void saveCaptureToInbox()}
                  onSaveAndHandOver={() => void saveCaptureToInbox(true)}
                  savePending={createCapture.isPending || captureSaving}
                  captureReady={captureReady}
                  receipt={captureReady ? captureReceipt : null}
                  captureFailure={captureReady && captureFailure}
                  capturePartialFailure={captureReady && capturePartialFailure}
                  captureFailureCode={captureFailureCode}
                  savingCaptureId={savingCaptureId}
                  captureFailureQuota={captureFailureQuota}
                  inbox={inboxCaptures}
                  keptNotes={keptNoteCaptures}
                  archive={archivedCaptures}
                  archivePage={archiveCapturePage}
                  archiveOpen={archiveDisclosureOpen}
                  onArchivePageChange={(page) => rememberArchive(archiveDisclosureOpen, page)}
                  onArchiveOpenChange={(open) => rememberArchive(open, archiveCapturePage)}
                  onRetryArchive={() => void archivedCaptures.refetch()}
                  onArchiveCapture={(capture, archived) =>
                    void archiveCaptureRecord(capture, archived)
                  }
                  trash={trashedCaptures}
                  madeTodoCaptures={madeTodoCaptures}
                  inboxPage={inboxCapturePage}
                  notesPage={notesCapturePage}
                  trashPage={trashCapturePage}
                  madeTodoPage={madeTodoCapturePage}
                  onInboxPageChange={setInboxCapturePage}
                  onNotesPageChange={setNotesCapturePage}
                  onTrashPageChange={setTrashCapturePage}
                  onMadeTodoPageChange={setMadeTodoCapturePage}
                  onRetryInbox={() => void inboxCaptures.refetch()}
                  onRetryNotes={() => void keptNoteCaptures.refetch()}
                  onRetryTrash={() => void trashedCaptures.refetch()}
                  onRetryMadeTodo={() => void madeTodoCaptures.refetch()}
                  onDisposition={(capture, action, routineDraft) => void disposeCaptureRecord(capture, action, routineDraft)}
                  onAnalyze={(capture) => void analyzeCaptureRecord(capture)}
                  onNotNow={(capture) => void deferCaptureRecord(capture)}
                  assignees={assignees.data ?? []}
                  assigneesLoading={assignees.isLoading}
                  assigneesError={assignees.isError}
                  onRetryAssignees={() => void assignees.refetch()}
                  onHandOver={handOverCaptureRecord}
                  handedOver={handedOverCaptures}
                  handedOverPage={handedOverCapturePage}
                  onHandedOverPageChange={setHandedOverCapturePage}
                  onRetryHandedOver={() => void handedOverCaptures.refetch()}
                  onShareAttachments={shareAttachmentsRecord}
                  onUndoHandover={(capture, requestId) =>
                    void undoHandoverRecord(capture, requestId)
                  }
                  onTrashCapture={(capture) => void trashCaptureRecord(capture)}
                  onRestoreCapture={(capture) => void restoreCaptureRecord(capture)}
                  pendingAction={captureReady ? captureActionPending : null}
                  actionErrors={captureReady ? captureActionErrors : {}}
                  onClearActionError={(id) =>
                    setCaptureActionErrors((current) => {
                      const next = { ...current }
                      delete next[id]
                      return next
                    })
                  }
                  mineCount={
                    taskPage.data && !taskPage.isPlaceholderData
                      ? taskPage.data.pageInfo.total
                      : null
                  }
                  mineTools={
                    <Popover>
                      <PopoverTrigger asChild>
                        <Button
                          variant="ghost"
                          size="3xs"
                          iconOnly
                          icon="action.filterList"
                          data-active={status ? 'true' : undefined}
                          aria-label={t('tasks.statusLabel')}
                          title={
                            status
                              ? `${t('tasks.statusLabel')}: ${root(STATUS_TRANSLATION_KEY[status])}`
                              : t('tasks.statusLabel')
                          }
                        />
                      </PopoverTrigger>
                      <PopoverContent align="end" sideOffset={6} width="lg">
                        <TaskFilters
                          taskList={taskListProps}
                          showContact={false}
                          allStatusesLabel={t('flow.allOpenStatuses')}
                        />
                      </PopoverContent>
                    </Popover>
                  }
                  receiptsOpen={receiptsOpen}
                  onReceiptsOpenChange={setReceiptsOpen}
                  doneCount={
                    doneTaskPage.data && !doneTaskPage.isPlaceholderData
                      ? doneTaskPage.data.pageInfo.total
                      : null
                  }
                  mineContent={
                    <TaskList
                      taskList={taskListProps}
                      emptyText={t('tasks.emptyMine')}
                      scopeReady={Boolean(profileId)}
                      boxActionStyle
                    />
                  }
                  doneOpen={doneDisclosureOpen}
                  onDoneOpenChange={setDoneDisclosureOpen}
                  notesOpen={notesDisclosureOpen}
                  onNotesOpenChange={setNotesDisclosureOpen}
                  trashOpen={trashDisclosureOpen}
                  onTrashOpenChange={setTrashDisclosureOpen}
                  doneContent={
                    <>
                      {doneDisclosureOpen ? (
                        <>
                          <div>
                            {authLoading || (Boolean(user) && userPreferences.isPending) ? (
                              <ListLoading label={t('tasks.loading')} />
                            ) : userPreferences.isError ? (
                              <StateNotice
                                kind="error"
                                message={t('flow.doneTimezoneLoadFailed')}
                                action={{
                                  label: t('tasks.retry'),
                                  onAction: () => void userPreferences.refetch(),
                                }}
                              />
                            ) : (
                              <TaskList
                                taskList={doneTaskListProps}
                                emptyText={t('box.v4.doneEmpty')}
                                scopeReady={Boolean(profileId)}
                                showCompletionDate
                                completionTimeZone={doneTimezone ?? undefined}
                                boxActionStyle
                              />
                            )}
                          </div>
                        </>
                      ) : null}
                    </>
                  }
                />
              </>
            ) : view === 'flow' ? (
              <FlowView
                t={t}
                group={group}
                flowType={flowType}
                workSources={workSources}
                showClosed={showClosed}
                onToggleClosed={() => setShowClosed((value) => !value)}
                taskList={taskListProps}
                onPeekTask={(item, trigger) => {
                  flowPeekTrigger.current = trigger
                  setFlowPeek({ kind: 'task', item })
                }}
                onPeekProject={openProjectPeek}
                onPeekCompanyProject={openCompanyProjectPeek}
                onPeekRoutine={(item, trigger) => {
                  flowPeekTrigger.current = trigger
                  setFlowPeek({ kind: 'routine', item })
                  if (captureScopeKey) {
                    try {
                      window.localStorage.setItem(`work:routine-peek:${captureScopeKey}`, item.id)
                    } catch {
                      /* Browser storage may be unavailable. */
                    }
                  }
                }}
                peek={workSources.scopeReady ? flowPeek : null}
                onClosePeek={closeFlowPeek}
                onTaskStatusChange={changeTaskStatus}
                statusPending={statusUpdate.isPending}
                onRetryStatusChange={taskListProps.onRetryStatusChange}
              />
            ) : (
              <TimelineView
                t={t}
                taskList={taskListProps}
                workSources={workSources}
                timezone={doneTimezone ?? readDeviceTimezone()}
                onPeekProject={openProjectPeek}
                onPeekCompanyProject={openCompanyProjectPeek}
                peek={workSources.scopeReady ? flowPeek : null}
                onClosePeek={closeFlowPeek}
                statusPending={statusUpdate.isPending}
                onTaskStatusChange={changeTaskStatus}
                onRetryStatusChange={taskListProps.onRetryStatusChange}
              />
            )}
          </div>
        </div>
      </WorkspaceLayout>
    </div>
  )
}

function FlowControlsPanel({
  flowType,
  onFlowTypeChange,
  group,
  onGroupChange,
  taskList,
}: {
  flowType: FlowTypeFilter
  onFlowTypeChange: (value: FlowTypeFilter) => void
  group: WorkGroup
  onGroupChange: (value: WorkGroup) => void
  taskList: TaskListProps
}) {
  const { t } = taskList
  const filters: FlowTypeFilter[] = ['all', 'projects', 'oneOffs', 'routines']
  const showTasks = flowType === 'all' || flowType === 'oneOffs'
  const sort = taskList.flowTaskSort ?? 'created_at'
  const direction = taskList.flowTaskSortDirection ?? 'desc'
  const nextDirection: TaskSortDirection = direction === 'asc' ? 'desc' : 'asc'
  const sortIntent = (key: FlowTaskSort, value: TaskSortDirection) => {
    const ascending = key === 'created_at' ? value === 'desc' : value === 'asc'
    return ascending ? 'ascending' : 'descending'
  }
  const sortLabel =
    sort === 'title'
      ? t('flow.table.item')
      : sort === 'created_at'
        ? t('flow.table.age')
        : sort === 'due_date'
          ? t('flow.table.due')
          : sort === 'company'
            ? t('flow.table.company')
            : t('flow.table.assignee')
  const nextSortIntent = sortIntent(sort, nextDirection)

  return (
    <div className={styles.flowControlMenu} data-work-el="flow-controls">
      <SegmentedControl
        fullWidth
        size="compact"
        label={t('flow.typeFilters')}
        value={flowType}
        onValueChange={(value) => onFlowTypeChange(value as FlowTypeFilter)}
        options={filters.map((filter) => ({ value: filter, label: t(`flow.filters.${filter}`) }))}
      />
      {showTasks ? (
        <>
          <TaskFilters
            taskList={taskList}
            showContact
            showScope={false}
            allStatusesLabel={t('flow.allOpenStatuses')}
          />
          <label className={styles.groupByControl}>
            <span>{t('flow.groupBy')}</span>
            <Select
              value={group}
              onValueChange={(value) => {
                if (
                  value === 'none' ||
                  value === 'state' ||
                  value === 'kind' ||
                  value === 'holder'
                ) {
                  onGroupChange(value)
                }
              }}
            >
              <SelectTrigger size="sm" fill aria-label={t('flow.groupBy')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t('flow.groups.none')}</SelectItem>
                {(['state', 'kind', 'holder'] as const).map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`flow.groups.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className={styles.groupByControl}>
            <span>{t('flow.sortLabel')}</span>
            <Select
              value={sort}
              onValueChange={(value) => {
                if (
                  value === 'title' ||
                  value === 'created_at' ||
                  value === 'due_date' ||
                  value === 'company' ||
                  value === 'assignee'
                ) {
                  taskList.onFlowTaskSortChange?.(value)
                }
              }}
            >
              <SelectTrigger size="sm" fill aria-label={t('flow.sortLabel')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="title">{t('flow.table.item')}</SelectItem>
                <SelectItem value="created_at">{t('flow.table.age')}</SelectItem>
                <SelectItem value="due_date">{t('flow.table.due')}</SelectItem>
                <SelectItem value="company">{t('flow.table.company')}</SelectItem>
                <SelectItem value="assignee">{t('flow.table.assignee')}</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <div className={styles.flowControlActions}>
            <Button
              variant="neutral"
              size="xs"
              title={t('flow.sortBy', {
                label: sortLabel,
                direction: t(`flow.sortDirection.${nextSortIntent}`),
              })}
              onClick={() => taskList.onFlowTaskSortChange?.(sort)}
            >
              {t(`flow.sortDirection.${sortIntent(sort, direction)}`)}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => taskList.onFlowTaskSortReset?.()}
              disabled={sort === 'created_at' && direction === 'desc'}
            >
              {t('flow.resetTaskSort')}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  )
}

function FlowView({
  t,
  group,
  flowType,
  showClosed,
  onToggleClosed,
  taskList,
  workSources,
  onPeekTask,
  onPeekProject,
  onPeekCompanyProject,
  onPeekRoutine,
  peek,
  onClosePeek,
  onTaskStatusChange,
  statusPending,
  onRetryStatusChange,
}: {
  t: WorkTranslator
  group: WorkGroup
  flowType: FlowTypeFilter
  showClosed: boolean
  onToggleClosed: () => void
  taskList: TaskListProps
  workSources: ReturnType<typeof useWorkSources>
  onPeekTask: (item: FlowTaskItem, trigger: HTMLElement) => void
  onPeekProject: (item: Initiative, trigger: HTMLElement) => void
  onPeekCompanyProject: (item: WorkProject, trigger: HTMLElement) => void
  onPeekRoutine: (item: AutomationListItem, trigger: HTMLElement) => void
  peek: FlowPeekTarget | null
  onClosePeek: () => void
  onTaskStatusChange: (taskId: string, status: BoardColumnKey) => void
  statusPending: boolean
  onRetryStatusChange: () => void
}) {
  const root = useTranslations()
  const formatter = useFormatter()
  const showTasks = flowType === 'all' || flowType === 'oneOffs'
  const showProjects = flowType === 'all' || flowType === 'projects'
  const showRoutines = flowType === 'all' || flowType === 'routines'
  const formatAge = (value?: string) => {
    if (!value || Number.isNaN(Date.parse(value))) return t('reads.unknown')
    return formatter.relativeTime(new Date(value), new Date())
  }
  const openRoutinePeek = (item: AutomationListItem, trigger: HTMLElement) => {
    // The peek shows the stored schedule and the run history; both load once the routine is open.
    workSources.toggleRoutine(item.id, true)
    onPeekRoutine(item, trigger)
  }

  return (
    <div className={ui.column} data-group={group} data-work-el="column">
      <h1 className={ui.srOnly}>{t('flow.headline')}</h1>
      {showTasks ? (
        <section aria-label={flowType === 'oneOffs' ? t('flow.sections.oneOffs') : t('flow.tasks')}>
          <FlowTaskTable
            taskList={taskList}
            group={group}
            onPeek={onPeekTask}
            emptyText={t(flowType === 'oneOffs' ? 'flow.noOneOffsOnPage' : 'tasks.empty')}
            scopeReady={workSources.scopeReady}
            scopeLoading={workSources.scopeLoading}
          />
          {group !== 'none' ? <p className={ui.note}>{t('flow.groupPageScope')}</p> : null}
          {flowType === 'oneOffs' ? <p className={ui.note}>{t('flow.oneOffsPageScope')}</p> : null}
        </section>
      ) : null}

      {showProjects ? (
        <>
          <WorkRealProjectsList sources={workSources} onPeek={onPeekCompanyProject} />
          <WorkFlowProjects sources={workSources} onPeek={onPeekProject} />
        </>
      ) : null}

      {showRoutines ? <WorkRoutines sources={workSources} onPeek={openRoutinePeek} /> : null}

      {flowType === 'all' ? <WorkActivity sources={workSources} /> : null}

      <div className={lists.closedSection} data-work-el="flow-closed">
        <Disclosure
          id="work-flow-closed"
          label={t('flow.closed')}
          count={0}
          countReason=""
          hint={showClosed ? t('recent.hint') : undefined}
          open={showClosed}
          onOpenChange={onToggleClosed}
        >
          <WorkRecentResults
            sources={workSources}
            testTasksOpen={taskList.testTasksOpen}
            onTestTasksOpenChange={taskList.onTestTasksOpenChange}
          />
        </Disclosure>
      </div>
      <WorkFlowPeek
        target={peek}
        sources={workSources}
        t={t}
        root={root}
        formatAge={formatAge}
        formatDueDate={taskList.formatDueDate}
        statusFailure={taskList.moveFailure}
        statusPending={statusPending}
        onStatusChange={onTaskStatusChange}
        onRetryStatusChange={onRetryStatusChange}
        onClose={onClosePeek}
      />
    </div>
  )
}

/** Loading, forbidden, failed and empty states of one task page, in the table's place. */
function TaskPageState({
  taskList,
  emptyText,
  scopeReady,
  scopeLoading,
}: {
  taskList: TaskListProps
  emptyText: string
  scopeReady: boolean
  scopeLoading: boolean
}): React.JSX.Element | null {
  const { t, root, page, onRetry } = taskList
  if (!scopeReady) {
    return scopeLoading ? (
      <ListLoading label={t('reads.loading')} rows={4} />
    ) : (
      <StateNotice kind="partial" message={t('reads.scopeUnavailable')} />
    )
  }
  if (page.isLoading) return <ListLoading label={t('tasks.loading')} rows={4} />
  const appError = page.isError ? toTaskAppError(page.error) : null
  if (appError && isForbiddenError(appError)) {
    return <StateNotice kind="forbidden" message={root('tasks.errors.forbidden')} />
  }
  if (page.isError || !page.data) {
    return (
      <StateNotice
        kind="error"
        message={t('tasks.loadFailed')}
        action={{ label: t('tasks.retry'), onAction: onRetry }}
      />
    )
  }
  if (page.data.pageInfo.total === 0) {
    return <StateNotice kind="empty" message={emptyText} />
  }
  return null
}

function FlowTaskTable({
  taskList,
  group,
  onPeek,
  emptyText,
  scopeReady,
  scopeLoading,
}: {
  taskList: TaskListProps
  group?: WorkGroup
  onPeek: (item: FlowTaskItem, trigger: HTMLElement) => void
  emptyText: string
  scopeReady: boolean
  scopeLoading: boolean
}) {
  const { t, root, page } = taskList
  const shortDate = useShortDate()
  const state = TaskPageState({ taskList, emptyText, scopeReady, scopeLoading })
  if (state || !page.data) return state

  const sortKey = taskList.flowTaskSort ?? 'created_at'
  const direction = taskList.flowTaskSortDirection ?? 'desc'
  // "Age ascending" means youngest first, i.e. the newest creation date first.
  const intent = (key: FlowTaskSort, value: TaskSortDirection): 'ascending' | 'descending' =>
    (key === 'created_at' ? value === 'desc' : value === 'asc') ? 'ascending' : 'descending'
  const sort: FlowHeadSort | undefined = taskList.onFlowTaskSortChange
    ? {
        state: (key) => (key === sortKey ? intent(key, direction) : 'none'),
        title: (key, label) =>
          t('flow.sortBy', {
            label,
            direction: t(
              `flow.sortDirection.${
                key === sortKey && intent(key, direction) === 'ascending'
                  ? 'descending'
                  : 'ascending'
              }`
            ),
          }),
        toggle: (key) => taskList.onFlowTaskSortChange?.(key),
      }
    : undefined

  const today = new Date()
  const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const pageItems = page.data.items as FlowTaskItem[]
  const testItems = pageItems.filter((item) => item.isTest)
  const renderGroups = (groupItems: FlowTaskItem[]) => {
    if (groupItems.length === 0) return null
    const groups = groupTasks(groupItems, group, t, root) as [string, string, FlowTaskItem[]][]
    return groups.map(([key, label, items]) => (
      <section key={key}>
        {group && group !== 'none' && groups.length > 1 ? (
          <div className={lists.groupHead}>
            <h3 className={ui.sectionLabel}>{label}</h3>
            <span className={ui.sectionCount}>{items.length}</span>
          </div>
        ) : null}
        <div
          role="table"
          aria-label={t('flow.tasks')}
          className={`${ui.card} ${lists.flowTable}`}
          data-work-el="flow-table"
        >
          <FlowHead sort={sort} />
          {items.map((item) => {
            const relationKind = item.project.present
              ? t('flow.taskRelations.project')
              : item.initiative.present
                ? t('flow.taskRelations.initiative')
                : t('flow.kinds.oneOff')
            const due = item.dueDate ? new Date(item.dueDate) : null
            const dueValid = due !== null && !Number.isNaN(due.getTime())
            const late =
              dueValid &&
              new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime() < dayStart
            const dueLabel = dueValid ? shortDate(item.dueDate) : null
            const facts = readFlowFacts(item.flow)
            const nextDueDate = facts?.nextTodo?.dueDate ? new Date(facts.nextTodo.dueDate) : null
            const nextDueValid = nextDueDate !== null && !Number.isNaN(nextDueDate.getTime())
            const nextDue = nextDueValid ? shortDate(facts?.nextTodo?.dueDate) : null
            const nextLate =
              nextDueValid &&
              new Date(
                nextDueDate.getFullYear(),
                nextDueDate.getMonth(),
                nextDueDate.getDate()
              ).getTime() < dayStart
            const parent = item.project.present
              ? item.project.label
              : item.initiative.present
                ? item.initiative.label
                : null
            return (
              <FlowRow
                key={item.id}
                company={item.company ? { label: item.company.label } : null}
                title={item.title}
                onOpen={(trigger) => onPeek(item, trigger)}
                kind={relationKind}
                facts={facts}
                sub={
                  <>
                    {root(STATUS_TRANSLATION_KEY[item.status])}
                    {parent ? (
                      <>
                        <span aria-hidden="true"> · </span>
                        {parent}
                      </>
                    ) : null}
                    <span aria-hidden="true"> · </span>
                    {facts && facts.movedMonth !== null ? (
                      <span title={t('flow.historyPartial')}>
                        {t('flow.recordedChanges', { count: facts.movedMonth })}
                      </span>
                    ) : (
                      <Unknown reason={t('flow.stateUnavailable')} />
                    )}
                  </>
                }
                createdAt={item.createdAt}
                person={
                  item.assignee.present
                    ? {
                        kind: 'person',
                        label: item.assignee.label,
                        avatarUrl: item.assignee.avatarUrl,
                      }
                    : { kind: 'nobody', label: t('flow.nobody') }
                }
                next={
                  facts?.nextTodo ? (
                    <span title={facts.nextTodo.title}>{facts.nextTodo.title}</span>
                  ) : facts && facts.undatedOpenSubtasks !== null ? (
                    facts.undatedOpenSubtasks > 0 ? (
                      t('flow.undatedSteps', { count: facts.undatedOpenSubtasks })
                    ) : (
                      t('flow.noOpenStep')
                    )
                  ) : (
                    <Unknown reason={t('flow.nextUnavailable')} />
                  )
                }
                nextDetail={
                  nextDue
                    ? nextLate
                      ? t('flow.wasDue', { date: nextDue })
                      : nextDue
                    : dueLabel
                      ? late
                        ? t('flow.wasDue', { date: dueLabel })
                        : dueLabel
                      : t('flow.table.noDueDate')
                }
                nextDetailTone={(nextDue ? nextLate : late) ? 'change' : undefined}
              />
            )
          })}
        </div>
      </section>
    ))
  }

  return (
    <div data-updating={page.isPlaceholderData || undefined} className={lists.listWrap}>
      {taskList.moveFailure ? (
        <Alert density="compact" tone="danger" icon="status.error">
          <span>
            {root(taskList.moveFailure.failure.messageKey, taskList.moveFailure.failure.params)}
          </span>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            onClick={taskList.onRetryStatusChange}
          >
            {t('tasks.retry')}
          </Button>
        </Alert>
      ) : null}
      {renderGroups(pageItems.filter((item) => !item.isTest))}
      {testItems.length ? (
        <TestDataFold
          label={t('box.captures.testData', { count: testItems.length })}
          marker="task-test-data"
          open={taskList.testTasksOpen}
          onOpenChange={taskList.onTestTasksOpenChange}
        >
          {renderGroups(testItems)}
        </TestDataFold>
      ) : null}
      <TaskPagination taskList={taskList} />
    </div>
  )
}

function WorkFlowPeek({
  target,
  sources,
  t,
  root,
  formatAge,
  formatDueDate,
  statusFailure,
  statusPending,
  onStatusChange,
  onRetryStatusChange,
  onClose,
  showGoals = false,
}: {
  target: FlowPeekTarget | null
  sources: ReturnType<typeof useWorkSources>
  t: WorkTranslator
  root: RootTranslator
  formatAge: (value?: string) => string
  formatDueDate: (value: string | null) => string | null
  statusFailure: TaskListProps['moveFailure']
  statusPending: boolean
  onStatusChange: (taskId: string, status: BoardColumnKey) => void
  onRetryStatusChange: () => void
  onClose: () => void
  /** Goal measurements load in the Timeline view only. */
  showGoals?: boolean
}) {
  const formatter = useFormatter()
  const phone = useNarrowViewport()
  if (!target) return null
  const waiting = t('reads.loading')
  const title = target.kind === 'task' ? target.item.title : target.item.name
  const date = (value?: string | null) =>
    value && !Number.isNaN(Date.parse(value))
      ? formatter.dateTime(new Date(value), {
          dateStyle: 'medium',
          timeZone: dateOnlyZone(value, readDeviceTimezone()),
        })
      : t('reads.unknown')
  const route =
    target.kind === 'task'
      ? `/tasks?task=${encodeURIComponent(target.item.id)}`
      : target.kind === 'companyProject'
        ? target.item.company
          ? `/companies/${encodeURIComponent(target.item.company.id)}`
          : null
        : target.kind === 'project'
          ? `/hats/${encodeURIComponent(target.item.hat_id)}/initiatives/${encodeURIComponent(target.item.id)}`
          : `/automations/${encodeURIComponent(target.item.id)}/builder`
  const routineQuery = target.kind === 'routine' ? sources.schedules[target.item.id] : null
  const failedStatus =
    target.kind === 'task' && statusFailure?.variables.taskId === target.item.id
      ? statusFailure
      : null
  const isClosedTask =
    target.kind === 'task' && (target.item.status === 'done' || target.item.status === 'cancelled')
  const nextTaskStatus: BoardColumnKey = isClosedTask ? 'todo' : 'done'
  const description =
    target.kind === 'project'
      ? target.item.definition
      : target.kind === 'routine'
        ? target.item.description
        : null

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        title={phone && target.kind === 'task' ? t('recent.kinds.task') : title}
        description={description ?? undefined}
        closeLabel={t('flow.peek.close')}
        side="right"
        size="sm"
      >
        <div className={styles.flowPeekBody}>
          {target.kind === 'task' ? (
            <>
              {phone ? <strong className={styles.flowPeekTitle}>{title}</strong> : null}
              {target.item.description ? (
                <p className={styles.flowPeekDescription}>{target.item.description}</p>
              ) : null}
              <dl className={styles.flowPeekFacts}>
                {target.item.project.present ? (
                  <div>
                    <dt>{t('flow.taskRelations.project')}</dt>
                    <dd>{target.item.project.label}</dd>
                  </div>
                ) : target.item.initiative.present ? (
                  <div>
                    <dt>{t('flow.taskRelations.initiative')}</dt>
                    <dd>{target.item.initiative.label}</dd>
                  </div>
                ) : null}
                {target.item.company ? (
                  <div>
                    <dt>{t('flow.table.company')}</dt>
                    <dd>{target.item.company.label}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>{t('flow.table.status')}</dt>
                  <dd>
                    <Badge size="xs" tone="neutral">
                      {root(STATUS_TRANSLATION_KEY[target.item.status])}
                    </Badge>
                  </dd>
                </div>
                <div>
                  <dt>{t('flow.table.assignee')}</dt>
                  <dd>
                    {target.item.assignee.present
                      ? target.item.assignee.label
                      : root(target.item.assignee.placeholderKey)}
                  </dd>
                </div>
                <div>
                  <dt>{t('flow.table.age')}</dt>
                  <dd>{`${formatAge(target.item.createdAt)} · ${date(target.item.createdAt)}`}</dd>
                </div>
                {target.item.dueDate ? (
                  <div>
                    <dt>{t('flow.table.due')}</dt>
                    <dd>{formatDueDate(target.item.dueDate)}</dd>
                  </div>
                ) : null}
                {isClosedTask && target.item.completedAt ? (
                  <div>
                    <dt>{t('flow.table.completed')}</dt>
                    <dd>{date(target.item.completedAt)}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>{t('flow.table.updated')}</dt>
                  <dd>{date(target.item.updatedAt)}</dd>
                </div>
              </dl>
            </>
          ) : target.kind === 'companyProject' ? (
            <dl className={styles.flowPeekFacts}>
              <div>
                <dt>{t('flow.table.company')}</dt>
                <dd>{target.item.company?.label ?? t('reads.noCompany')}</dd>
              </div>
              <div>
                <dt>{t('flow.table.status')}</dt>
                <dd>
                  <Badge size="xs" tone="neutral">
                    {t(`reads.persistedProjectStatuses.${target.item.status}`)}
                  </Badge>
                </dd>
              </div>
              <div>
                <dt>{t('flow.table.created')}</dt>
                <dd>{formatAge(target.item.created_at)}</dd>
              </div>
              <div>
                <dt>{t('flow.table.updated')}</dt>
                <dd>{date(target.item.updated_at)}</dd>
              </div>
            </dl>
          ) : target.kind === 'project' ? (
            <dl className={styles.flowPeekFacts}>
              <div>
                <dt>{t('flow.table.status')}</dt>
                <dd>
                  <Badge size="xs" tone="neutral">
                    {t(`reads.initiativeStatuses.${target.item.status}`)}
                  </Badge>
                </dd>
              </div>
              <div>
                <dt>{t('flow.table.created')}</dt>
                <dd>{formatAge(target.item.created_at)}</dd>
              </div>
              <div>
                <dt>{t('flow.table.updated')}</dt>
                <dd>{date(target.item.updated_at)}</dd>
              </div>
              {target.item.start_date ? (
                <div>
                  <dt>{t('flow.table.start')}</dt>
                  <dd>{date(target.item.start_date)}</dd>
                </div>
              ) : null}
              {target.item.target_date ? (
                <div>
                  <dt>{t('flow.table.due')}</dt>
                  <dd>{date(target.item.target_date)}</dd>
                </div>
              ) : null}
              {target.item.end_date ? (
                <div>
                  <dt>{t('flow.table.end')}</dt>
                  <dd>{date(target.item.end_date)}</dd>
                </div>
              ) : null}
            </dl>
          ) : (
            <dl className={styles.flowPeekFacts}>
              <div>
                <dt>{t('flow.table.status')}</dt>
                <dd>{t(target.item.is_enabled ? 'reads.enabled' : 'reads.disabled')}</dd>
              </div>
              <div>
                <dt>{t('flow.table.schedule')}</dt>
                <dd>
                  {routineQuery?.isError ? (
                    <StateNotice
                      kind="error"
                      message={t('reads.failed')}
                      action={{
                        label: t('tasks.retry'),
                        onAction: () => void routineQuery.refetch(),
                      }}
                    />
                  ) : routineQuery?.data ? (
                    routineQuery.data.trigger?.cadence ? (
                      t(`routine.${routineQuery.data.trigger.cadence.kind}`)
                    ) : (
                      t('routine.noCadence')
                    )
                  ) : (
                    <span role="status">
                      <span className={ui.srOnly}>{waiting}</span>
                      <Skeleton size="xs" />
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t('flow.table.lastRun')}</dt>
                <dd>
                  {target.item.last_run
                    ? t('reads.lastRun', {
                        status: t(`reads.runStatuses.${target.item.last_run.status}`),
                        trigger: target.item.last_run.trigger
                          ? t(`reads.runTriggers.${target.item.last_run.trigger}`)
                          : t('reads.triggerUnknown'),
                        date: date(
                          target.item.last_run.finished_at ?? target.item.last_run.started_at
                        ),
                      })
                    : t('reads.noRun')}
                </dd>
              </div>
              <div>
                <dt>{t('flow.table.scheduledSuccesses')}</dt>
                <dd>{target.item.consecutive_successful_scheduled_runs ?? t('reads.unknown')}</dd>
              </div>
              <div>
                <dt>{t('flow.table.created')}</dt>
                <dd>{formatAge(target.item.created_at)}</dd>
              </div>
              <div>
                <dt>{t('flow.table.updated')}</dt>
                <dd>{date(target.item.updated_at)}</dd>
              </div>
            </dl>
          )}
          {target.kind === 'routine' ? (
            <RoutineSchedule item={target.item} sources={sources} />
          ) : null}
          {target.kind === 'project' && showGoals ? (
            <ProjectGoals id={target.item.id} sources={sources} />
          ) : null}
          {failedStatus ? (
            <Alert density="compact" tone="danger" icon="status.error">
              <span>{root(failedStatus.failure.messageKey, failedStatus.failure.params)}</span>
              <Button
                variant="ghost"
                appearance="link"
                tone="accent"
                flush
                size="3xs"
                onClick={onRetryStatusChange}
              >
                {t('tasks.retry')}
              </Button>
            </Alert>
          ) : null}
          <div className={styles.flowPeekActions}>
            {route ? (
              <Button asChild type="button" variant="secondary" size="sm">
                <Link href={route}>
                  {target.kind === 'companyProject'
                    ? t('flow.peek.openCompany')
                    : t('flow.peek.openFull')}
                </Link>
              </Button>
            ) : null}
            {target.kind === 'task' ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={statusPending}
                onClick={() => onStatusChange(target.item.id, nextTaskStatus)}
              >
                {t(isClosedTask ? 'tasks.reopen' : 'tasks.complete')}
              </Button>
            ) : null}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}

function TimelineView({
  t,
  taskList,
  workSources,
  timezone,
  onPeekProject,
  onPeekCompanyProject,
  peek,
  onClosePeek,
  statusPending,
  onTaskStatusChange,
  onRetryStatusChange,
}: {
  t: WorkTranslator
  taskList: TaskListProps
  workSources: ReturnType<typeof useWorkSources>
  timezone: string | null
  onPeekProject: (item: Initiative, trigger: HTMLElement) => void
  onPeekCompanyProject: (item: WorkProject, trigger: HTMLElement) => void
  peek: FlowPeekTarget | null
  onClosePeek: () => void
  statusPending: boolean
  onTaskStatusChange: (taskId: string, status: BoardColumnKey) => void
  onRetryStatusChange: () => void
}) {
  const root = useTranslations()
  const formatter = useFormatter()
  const formatAge = (value?: string) =>
    !value || Number.isNaN(Date.parse(value))
      ? t('reads.unknown')
      : formatter.relativeTime(new Date(value), new Date())

  const dueRows = taskList.page.data?.items.filter((item) => item.dueDate !== null) ?? []
  const duePageInfo = taskList.page.data?.pageInfo
  // Tasks are paged as a whole, so the number of dated ones is only known on a single page.
  const dueCount =
    duePageInfo && !taskList.page.isPlaceholderData && duePageInfo.totalPages <= 1
      ? dueRows.length
      : null

  return (
    <>
      <div className={ui.column} data-work-el="column">
        <WorkProjectTimeline
          sources={workSources}
          timezone={timezone}
          onOpenProject={onPeekProject}
          onOpenCompanyProject={onPeekCompanyProject}
        />
        <section aria-labelledby="work-timeline-dates" data-work-el="timeline-dates">
          <SectionHead
            id="work-timeline-dates"
            label={t('timeline.datesHeldTo')}
            count={dueCount}
            countReason={t(duePageInfo ? 'timeline.dateCountPaged' : 'box.counts.loading')}
            hint={t('timeline.dateDescription')}
            hintAlign="end"
            tone="none"
            spacing="dates"
          />
          <TaskList
            taskList={taskList}
            emptyText={t('timeline.noDueDatesOnPage')}
            scopeReady={workSources.scopeReady}
            datedOnly
          />
        </section>
      </div>
      <WorkFlowPeek
        target={peek}
        sources={workSources}
        t={t}
        root={root}
        formatAge={formatAge}
        formatDueDate={taskList.formatDueDate}
        statusFailure={taskList.moveFailure}
        statusPending={statusPending}
        onStatusChange={onTaskStatusChange}
        onRetryStatusChange={onRetryStatusChange}
        onClose={onClosePeek}
        showGoals
      />
    </>
  )
}

function TaskFilters({
  taskList,
  showContact,
  showScope = true,
  allStatusesLabel,
}: {
  taskList: TaskListProps
  showContact: boolean
  showScope?: boolean
  allStatusesLabel?: string
}) {
  const { t, root, assignees, assigneesLoading, assigneesError, onRetryAssignees, filters } =
    taskList
  return (
    <div className={styles.taskFilters}>
      <Select
        className={styles.selectFilter}
        value={filters.status || 'all'}
        onValueChange={(value) => {
          if (value === 'all') taskList.onStatusFilterChange('')
          else {
            const status = TASK_WORKFLOW_STATUS_KEYS.find((key) => key === value)
            if (status) taskList.onStatusFilterChange(status)
          }
        }}
      >
        <SelectTrigger size="sm" fill aria-label={t('tasks.statusLabel')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{allStatusesLabel ?? t('tasks.allStatuses')}</SelectItem>
          {TASK_WORKFLOW_STATUS_KEYS.map((value) => (
            <SelectItem key={value} value={value}>
              {root(STATUS_TRANSLATION_KEY[value])}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {showContact ? (
        <div className={styles.assigneeFilter}>
          <Combobox
            disabled={assigneesLoading || assigneesError}
            emptyMessage={t('tasks.noAssignees')}
            label={t('tasks.assigneeLabel')}
            onValueChange={(value) =>
              taskList.onAssigneeChange(value === '__all__' ? '' : (value ?? ''))
            }
            options={[
              { value: '__all__', label: t('tasks.allAssignees') },
              ...assignees.map(
                (assignee): ComboboxOption => ({
                  value: `${assignee.kind}:${assignee.id}`,
                  label: assignee.label,
                  searchText: `${assignee.label} ${t(`tasks.assigneeKinds.${assignee.kind}`)}`,
                })
              ),
            ]}
            placeholder={
              filters.assigneeKey
                ? (assignees.find(
                    (assignee) => `${assignee.kind}:${assignee.id}` === filters.assigneeKey
                  )?.label ?? t('tasks.allAssignees'))
                : t('tasks.allAssignees')
            }
            searchLabel={t('tasks.assigneeLabel')}
            searchPlaceholder={t('tasks.assigneeSearch')}
            size="sm"
            value={filters.assigneeKey || '__all__'}
          />
        </div>
      ) : null}
      {showContact && assigneesError ? (
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          flush
          size="3xs"
          onClick={onRetryAssignees}
        >
          {t('tasks.retryAssignees')}
        </Button>
      ) : null}
      {showScope ? <span className={styles.filterScope}>{t('tasks.filtersScope')}</span> : null}
    </div>
  )
}

function TaskList({
  taskList,
  emptyText,
  scopeReady,
  datedOnly = false,
  showCompletionDate = false,
  completionTimeZone,
  boxActionStyle = false,
}: {
  taskList: TaskListProps
  emptyText: string
  scopeReady: boolean
  datedOnly?: boolean
  showCompletionDate?: boolean
  completionTimeZone?: string
  boxActionStyle?: boolean
}) {
  const { t, root, page, onRetry, onStatusChange, statusPending, formatDueDate } = taskList
  const formatter = useFormatter()
  const view = page.data
  const rows = view?.items.filter((item) => !datedOnly || item.dueDate !== null) ?? []

  if (!scopeReady) {
    return <StateNotice kind="partial" message={t('tasks.profileUnavailableDetail')} />
  }
  if (page.isLoading) return <ListLoading label={t('tasks.loading')} rows={3} />
  const appError = page.isError ? toTaskAppError(page.error) : null
  if (appError && isForbiddenError(appError)) {
    return <StateNotice kind="forbidden" message={root('tasks.errors.forbidden')} />
  }
  if (page.isError || !view) {
    return (
      <StateNotice
        kind="error"
        message={t('tasks.loadFailed')}
        action={{ label: t('tasks.retry'), onAction: onRetry }}
      />
    )
  }
  if (view.pageInfo.total === 0) return <StateNotice kind="empty" message={emptyText} />
  if (datedOnly && rows.length === 0) {
    return (
      <>
        <StateNotice kind="empty" message={t('timeline.noDueDatesDetail')} />
        <TaskPagination taskList={taskList} />
      </>
    )
  }

  const today = new Date()
  const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const realRows = rows.filter((item) => !item.isTest)
  const testRows = rows.filter((item) => item.isTest)
  const renderRows = (items: readonly WorkTaskItem[]) =>
    items.map((item) => {
      const isClosed = item.status === 'done' || item.status === 'cancelled'
      const nextStatus: BoardColumnKey = isClosed ? 'todo' : 'done'
      const actionLabel = t(isClosed ? 'tasks.reopenTask' : 'tasks.completeTask', {
        title: item.title,
      })
      const assigneeLabel = item.assignee.present ? item.assignee.label : t('flow.nobody')
      const statusLabel = root(STATUS_TRANSLATION_KEY[item.status])
      const href = `/tasks?task=${encodeURIComponent(item.id)}`

      if (datedOnly) {
        const due = item.dueDate ? new Date(item.dueDate) : null
        const dueValid = due !== null && !Number.isNaN(due.getTime())
        const dueStart = dueValid
          ? new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime()
          : null
        const late = dueStart !== null && dueStart < dayStart && !isClosed
        const isToday = dueStart === dayStart
        return (
          <li key={item.id} className={lists.dateRow} data-work-el="date-row">
            <span className={lists.dateDay} data-late={late || undefined}>
              <span>
                {isToday
                  ? t('timeline.today')
                  : dueValid
                    ? formatter.dateTime(due, { day: 'numeric', month: 'short' })
                    : t('tasks.invalidDate')}
              </span>
              {late ? <span className={lists.dateLate}>{t('timeline.late')}</span> : null}
            </span>
            <span className={lists.rowMain}>
              <Link href={href} className={lists.rowTitle} title={item.title}>
                {item.title}
              </Link>
              <span className={lists.rowSub}>
                {statusLabel}
                <span aria-hidden="true"> · </span>
                <Unknown reason={t('flow.stateUnavailable')} />
              </span>
            </span>
            <span className={lists.person}>
              {item.assignee.present ? (
                <Avatar
                  name={item.assignee.label}
                  src={item.assignee.avatarUrl ?? undefined}
                  size="2xs"
                />
              ) : (
                <span className={lists.faceEmpty} aria-hidden="true" />
              )}
              <span className={lists.personName}>{assigneeLabel}</span>
              <Checkbox
                flush
                size="sm"
                checked={isClosed}
                aria-label={actionLabel}
                title={actionLabel}
                disabled={statusPending}
                onCheckedChange={() => onStatusChange(item.id, nextStatus)}
              />
            </span>
          </li>
        )
      }

      return (
        <li key={item.id} className={lists.taskRow} data-work-el="task-row">
          <Checkbox
            flush
            size="sm"
            checked={isClosed}
            aria-label={actionLabel}
            disabled={statusPending}
            onCheckedChange={() => onStatusChange(item.id, nextStatus)}
          />
          <Link href={href} className={lists.taskTitle} title={item.title}>
            {item.title}
          </Link>
          <span className={lists.taskMeta}>
            <span>{statusLabel}</span>
            {boxActionStyle ? null : (
              <>
                <span aria-hidden="true"> · </span>
                <span>{assigneeLabel}</span>
              </>
            )}
            {item.dueDate ? (
              <>
                <span aria-hidden="true"> · </span>
                <time dateTime={item.dueDate}>{formatDueDate(item.dueDate)}</time>
              </>
            ) : null}
            {showCompletionDate ? (
              <>
                <span aria-hidden="true"> · </span>
                <span>
                  {t('flow.table.completed')}:{' '}
                  {item.completedAt && !Number.isNaN(Date.parse(item.completedAt)) ? (
                    <time dateTime={item.completedAt}>
                      {formatter.dateTime(new Date(item.completedAt), {
                        timeStyle: 'short',
                        timeZone: completionTimeZone ?? 'UTC',
                      })}
                    </time>
                  ) : (
                    <Unknown reason={t('reads.unknown')} />
                  )}
                </span>
              </>
            ) : null}
          </span>
          <Button
            variant="ghost"
            size="3xs"
            iconOnly
            icon="action.forwardMessage"
            className={lists.handOver}
            aria-label={t('box.captures.handItOver')}
            disabledReason={t('box.captures.taskHandoverUnavailable')}
          />
        </li>
      )
    })

  return (
    <div data-updating={page.isPlaceholderData || undefined} className={lists.listWrap}>
      {taskList.moveFailure ? (
        <Alert density="compact" tone="danger" icon="status.error">
          <span>
            {root(taskList.moveFailure.failure.messageKey, taskList.moveFailure.failure.params)}
          </span>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            onClick={taskList.onRetryStatusChange}
          >
            {t('tasks.retry')}
          </Button>
        </Alert>
      ) : null}
      {realRows.length ? (
        <ul
          className={`${ui.card} ${lists.rows}`}
          data-work-el={datedOnly ? 'dates-list' : 'task-list'}
        >
          {renderRows(realRows)}
        </ul>
      ) : null}
      {testRows.length ? (
        <TestDataFold
          label={t('box.captures.testData', { count: testRows.length })}
          marker="task-test-data"
          open={taskList.testTasksOpen}
          onOpenChange={taskList.onTestTasksOpenChange}
        >
          <ul className={`${ui.card} ${lists.rows}`}>{renderRows(testRows)}</ul>
        </TestDataFold>
      ) : null}
      <TaskPagination taskList={taskList} />
    </div>
  )
}

function groupTasks(
  items: readonly WorkTaskItem[],
  group: WorkGroup | undefined,
  t: WorkTranslator,
  root: RootTranslator
): [string, string, WorkTaskItem[]][] {
  if (!group || group === 'none') return [['all', '', [...items]]]
  const groups = new Map<string, { label: string; items: WorkTaskItem[] }>()
  for (const item of items) {
    let key: string
    let label: string
    if (group === 'state') {
      key = item.status
      label = root(STATUS_TRANSLATION_KEY[item.status])
    } else if (group === 'kind') {
      key = 'task'
      label = t('tasks.kindLabel')
    } else {
      key = item.assignee.present ? `${item.assignee.kind}:${item.assignee.id}` : 'unassigned'
      label = item.assignee.present ? item.assignee.label : root(item.assignee.placeholderKey)
    }
    const existing = groups.get(key)
    if (existing) existing.items.push(item)
    else groups.set(key, { label, items: [item] })
  }
  return [...groups.entries()].map(([key, value]) => [key, value.label, value.items])
}

function TaskPagination({ taskList }: { taskList: TaskListProps }) {
  const { t, page, pageNumber, onPageChange } = taskList
  const info = page.data?.pageInfo
  // One page needs no pager; the section header already carries the total.
  if (!info || page.isPlaceholderData || info.totalPages <= 1) return null
  const start = info.total === 0 ? 0 : (info.page - 1) * info.pageSize + 1
  const end = Math.min(info.page * info.pageSize, info.total)
  return (
    <nav className={ui.pager} aria-label={t('tasks.pagination')} data-work-el="pager">
      <span>
        {t('tasks.coverage', {
          start,
          end,
          total: info.total,
          page: info.page,
          pages: info.totalPages,
        })}
      </span>
      <div className={ui.pagerButtons}>
        <Button
          variant="neutral"
          size="xs"
          disabled={!info.hasPreviousPage || page.isFetching}
          onClick={() => onPageChange(pageNumber - 1)}
        >
          {t('tasks.previous')}
        </Button>
        <Button
          variant="neutral"
          size="xs"
          disabled={!info.hasNextPage || page.isFetching}
          onClick={() => onPageChange(pageNumber + 1)}
        >
          {t('tasks.next')}
        </Button>
      </div>
    </nav>
  )
}
