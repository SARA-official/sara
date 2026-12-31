'use client'

import { BoardQueryFilterEditor, isFilterEditorFieldType, type FilterEditorFieldType } from './BoardQueryFilterEditor'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'
import { DEFAULT_TASKS_URL_STATE } from '@/features/tasks/model/url-state'
import type { TasksToolbarProps } from '@/features/tasks/panes/toolbar/contract'
import { useBoardHeaderActions } from '@/features/tasks/data/use-board-header-actions'
import {
  BOARD_QUERY_SORT_FIELD_TYPES_V1,
  TASK_WORKFLOW_STATUS_KEYS,
  STATUS_TRANSLATION_KEY,
  BoardQueryProjectionSchema,
  type BoardEntityField,
  type BoardEntitySchemaResponse,
  type BoardViewConfig,
  type BoardViewDateConfig,
  type BoardViewMetric,
  type BoardQueryGroupOrder,
  type BoardQueryGrouping,
  type BoardQueryProjection,
  type BoardViewListEntry,
  type BoardViewRead,
  type BoardViewColumn,
  type BoardViewFieldRef,
  type BoardViewTimelineScale,
  type BoardViewQuery,
  type BoardQueryFilter,
  type BoardQueryFilterCondition,
  type BoardQueryRuntimeFieldRef,
} from '@sara/contracts'
import {
  Alert,
  Button,
  Checkbox,
  Field,
  Input,
  Label,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import {
  readBoards,
  readBoardPrimaryEntity,
  readBoardScopeTargetOptions,
  readBoardSettings,
  type BoardScopeTargetOptions,
  type BoardSettings,
} from '@/lib/api/boards'
import {
  BoardViewsApiRequestError,
  createBoardView,
  listBoardViews,
  saveBoardView,
  setDefaultBoardView,
} from '@/lib/api/board-views'
import { replaceBoardFieldOptions } from '@/lib/api/board-fields'
import { replaceObjectFieldOptions } from '@/lib/api/objects'
import type { TaskBoardDensity } from '@/features/tasks/panes/board/contract'
import { BoardKanbanGroupPicker, useKanbanGroupFields } from './BoardKanbanGroupPicker'
import { BoardFieldAuthoringDialog } from './BoardFieldAuthoringDialog'
import { BoardQueryFieldPicker } from './BoardQueryFieldPicker'
import { defaultKanbanGroupField, type KanbanGroupFieldCandidate } from '@/features/boards/boardKanbanModel'
import { withoutBoardLocalFieldParams } from '@/features/boards/boardQueryFieldPicker'
import { isBoardProjectionFieldType } from '@/features/boards/boardQueryFieldPicker'
import { QueryTaskBoard } from '@/features/tasks/panes/board/QueryTaskBoard'
import { boardKanbanLaneLabel } from '@/features/boards/boardKanbanLaneLabel'
import { useBoardLegacyKanbanView, type KanbanMoveViewState } from '@/features/boards/useBoardLegacyKanbanView'
import { useBoardEntitySchema } from '@/features/boards/useBoardEntitySchema'
import { boardFieldOptionCatalog, EMPTY_BOARD_FIELD_OPTION_CATALOG } from '@/features/boards/boardFieldOptions'
import { TASK_QUERY_ENTITY_TYPE_KEY, TaskQueryTable } from '@/features/boards/TaskQueryTable'
import { BoardRecordCreateDialog } from './BoardRecordCreateDialog'
import { toast } from '@/lib/toast'
import { useTaskBoardPreferences } from '@/features/tasks/data/use-task-board-preferences'
import { BoardSettingsPanel } from './BoardSettingsPanel'
import { BoardDateView } from '@/features/boards/calendar/BoardDateView'
import formStyles from '@/features/boards/BoardForm.module.css'
import { OptionSelect } from '@/features/boards/OptionSelect'
import queryToolbarStyles from '@/features/boards/TaskQueryToolbar.module.css'
import { addCivilDays, isCivilDate, isTimeZone } from '@/lib/boards/date-view/dateMath'
import {
  configFromPreview,
  dateViewMetricsFromSavedConfig,
  kanbanQuerySettingsFromSavedConfig,
  paramsFromSavedConfig,
  queryFromSavedConfig,
} from '@/features/boards/boardSavedViewAdapter'

/** URL search narrows the existing query; the view's filter and sort remain authoritative. */
function boardQueryWithTitleSearch(query: BoardViewQuery, search: string, titleFieldKey: string): BoardViewQuery {
  const term = search.trim()
  if (!term) return query
  const searchFilter: BoardQueryFilterCondition = {
    kind: 'condition', field_key: titleFieldKey, field_type: 'text', operator: 'contains', value: term,
  }
  return {
    ...query,
    filter: query.filter ? { kind: 'group', operator: 'and', filters: [query.filter, searchFilter] } : searchFilter,
  }
}

function dateFieldRefKey(field: BoardViewFieldRef): string {
  return `${field.field_key}:${field.field_type}`
}

function todayInTimeZone(timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

const BOARD_VIEW_METRIC_OPERATIONS: readonly BoardViewMetric['operation'][] = [
  'count_all',
  'count_values',
  'count_empty',
  'count_distinct',
  'sum',
  'average',
  'min',
  'max',
]


function metricFieldSupportsOperation(
  operation: BoardViewMetric['operation'],
  fieldType: string
): boolean {
  if (operation === 'count_all') return false
  if (operation === 'sum' || operation === 'average') return fieldType === 'number'
  if (operation === 'min' || operation === 'max')
    return ['number', 'date', 'datetime'].includes(fieldType)
  return true
}

/** Bind a saved move to its actual grouping, with native Task and custom select fences. */
function savedKanbanMoveView(
  boardId: string,
  selectedView: BoardViewListEntry | null,
  entityTypeKey: string | null,
  groupField: KanbanGroupFieldCandidate | null,
  schemaFieldKey: string | null
): KanbanMoveViewState | null {
  if (
    !selectedView ||
    selectedView.board_id !== boardId ||
    selectedView.config?.view_type !== 'kanban' ||
    entityTypeKey === null
  )
    return null

  const { config } = selectedView
  const grouping = config.grouping
  if (
    config.query.scope.board_id !== boardId ||
    config.query.scope.entity_type_key !== entityTypeKey ||
    config.order_mode !== 'sorted' ||
    grouping === null ||
    grouping.subgroup_by !== null ||
    groupField === null ||
    groupField.moveCapability !== 'movable' ||
    (entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY
      ? !(
          (groupField.isNative &&
            (groupField.nativeColumn === 'status' || groupField.nativeColumn === 'priority')) ||
          (!groupField.isNative &&
            groupField.scope === 'board_membership' &&
            groupField.fieldType === 'select' &&
            groupField.unavailable === null)
        )
      : groupField.isNative ||
        groupField.scope !== 'board_membership' ||
        groupField.fieldType !== 'select' ||
        groupField.unavailable !== null) ||
    grouping.group_by.field_key !==
      (groupField.isNative ? groupField.nativeColumn : schemaFieldKey) ||
    grouping.group_by.field_type !== groupField.fieldType
  )
    return null

  return {
    status: 'ready',
    view: {
      boardId,
      viewId: selectedView.id,
      viewKind: 'saved_sorted',
      orderVersion: selectedView.version,
      grouping: {
        fieldKey: grouping.group_by.field_key,
        nativeColumn: groupField.nativeColumn ?? null,
        ...(groupField.isNative ? {} : { fieldId: groupField.fieldId }),
      },
    },
  }
}

export type TaskQueryProjectionRequest =
  | { readonly state: 'legacy' }
  | { readonly state: 'projected'; readonly projection: BoardQueryProjection }
  | { readonly state: 'invalid' }

/**
 * BRD6 — read the runtime field refs to project from repeated `?field=<scope>:<field_id>` params.
 *
 * The refs are taken verbatim and validated against the canonical `BoardQueryProjectionSchema`;
 * this screen resolves no portable field key and picks no field on its own. No `field` param keeps
 * the legacy request (no `projection`) exactly as before.
 */
export function projectionRequestFromFieldParams(
  values: readonly string[]
): TaskQueryProjectionRequest {
  if (values.length === 0) return { state: 'legacy' }
  const fields = values.map((value) => {
    const separator = value.indexOf(':')
    return separator < 0
      ? { scope: value, field_id: '' }
      : { scope: value.slice(0, separator), field_id: value.slice(separator + 1) }
  })
  const parsed = BoardQueryProjectionSchema.safeParse({ row_mode: 'projected', fields })
  return parsed.success ? { state: 'projected', projection: parsed.data } : { state: 'invalid' }
}

export type TaskQueryPreviewView = 'table' | 'list' | 'kanban' | 'calendar' | 'timeline'

export interface TaskQueryPreviewViewParams {
  readonly view: TaskQueryPreviewView
  /** `scope:field_id` of the Kanban grouping field, verbatim; `null` when absent. */
  readonly group: string | null
  readonly density: 'compact' | 'comfortable'
}

/**
 * Read the selected Board view from the URL. Unknown views use Table; unknown density uses
 * comfortable. `group` is kept verbatim so an unknown ref is reported rather than replaced.
 */
export function viewParamsFromSearch(params: URLSearchParams): TaskQueryPreviewViewParams {
  return {
    view: ['list', 'kanban', 'calendar', 'timeline'].includes(params.get('view') ?? '')
      ? (params.get('view') as TaskQueryPreviewView)
      : 'table',
    group: params.get('group') || null,
    density: params.get('density') === 'compact' ? 'compact' : 'comfortable',
  }
}

function savedFieldRefForRuntime(
  schema: BoardEntitySchemaResponse,
  entityTypeKey: string,
  ref: BoardQueryRuntimeFieldRef
): BoardViewFieldRef | null {
  const entity = schema.entity_types.find((entry) => entry.entity_type.key === entityTypeKey)
  const matches = entity?.fields.filter(
    (field) =>
      field.scope === ref.scope &&
      field.id === ref.field_id &&
      field.readable &&
      field.archived_at === null &&
      field.retired_in_schema_version === null
  )
  if (!matches || matches.length !== 1) return null
  return { field_key: matches[0]!.key, field_type: matches[0]!.field_type }
}

function savedFieldRefForParam(
  schema: BoardEntitySchemaResponse,
  entityTypeKey: string,
  param: string
): BoardViewFieldRef | null {
  const entity = schema.entity_types.find((entry) => entry.entity_type.key === entityTypeKey)
  const matches = entity?.fields.filter(
    (field) =>
      `${field.scope}:${field.id}` === param &&
      field.readable &&
      field.archived_at === null &&
      field.retired_in_schema_version === null
  )
  if (!matches || matches.length !== 1) return null
  return { field_key: matches[0]!.key, field_type: matches[0]!.field_type }
}

/**
 * Query state and editor commands for the one TasksScreen. Board selection comes from its
 * canonical toolbar and route; this module mounts no screen, toolbar or portal host.
 * Field, grouping and saved-view URL parameters retain their existing schema validation.
 */
export interface BoardQueryWorkspaceProps {
  boardId?: string
  taskCards?: boolean
  /** Mount the existing column dialogs without replacing the native board or toolbar. */
  columnsEditorOnly?: boolean
  manageColumnsRequest?: number
  nativeTaskColumnOrder?: readonly (typeof TASK_WORKFLOW_STATUS_KEYS)[number][]
  onColumnsManagerCancel?: () => void
  onColumnsSaved?: (view: BoardViewRead) => void
  onNativeStatusColumnsCopied?: (fieldId: string) => void
  collapsedTaskGroups?: readonly string[]
  onTaskGroupCollapsedChange?: (group: string, collapsed: boolean) => void
  /** Board-wide Test mode: items flagged `isTest` are shown in their normal position. */
  showTestData?: boolean
  onOpenTask?: (taskId: string) => void
  onCreateTask?: () => void
  /** The host's toolbar already switches layouts, so the Display panel omits its own view select. */
  layoutSwitchOwnsView?: boolean
  searchExpanded?: boolean
  onSearchExpandedChange?: (expanded: boolean) => void
}

export function useBoardQueryWorkspace({
  boardId: routeBoardId,
  taskCards = true,
  layoutSwitchOwnsView = false,
  columnsEditorOnly = false,
  manageColumnsRequest = 0,
  nativeTaskColumnOrder,
  onColumnsManagerCancel,
  onColumnsSaved,
  onNativeStatusColumnsCopied,
  collapsedTaskGroups,
  onTaskGroupCollapsedChange,
  showTestData,
  onOpenTask,
  onCreateTask,
  searchExpanded,
  onSearchExpandedChange,
}: BoardQueryWorkspaceProps = {}) {
  const t = useTranslations('boards.query')
  const rootT = useTranslations()
  const dateT = useTranslations('boards.dateView')
  const router = useRouter()
  const pathname = usePathname()
  // Board and date views fill the pane; a state line in their place brings the pane's inset itself.
  const inlineStatus = (node: ReactNode): ReactNode =>
    view === 'table' || view === 'list' ? node : <div className={formStyles.inset}>{node}</div>
  const disclosure = inlineStatus
  const searchParams = useSearchParams()
  const initialBoardId = routeBoardId ?? searchParams.get('boardId') ?? ''
  const [previewBoardId, setPreviewBoardId] = useState(initialBoardId)
  const activeBoardId = routeBoardId ?? previewBoardId
  const boardPreferences = useTaskBoardPreferences(
    () => toast.error({ title: rootT('tasks.toolbar.board.preferenceError') }),
    activeBoardId || null
  )
  const [boardBinding, setBoardBinding] = useState<{
    readonly boardId: string
    readonly primaryEntityTypeId: string | null
  } | null>(null)
  const [boardReadFailed, setBoardReadFailed] = useState<string | null>(null)
  const [savedViews, setSavedViews] = useState<{
    boardId: string
    entries: BoardViewListEntry[]
  } | null>(null)
  const [savedViewError, setSavedViewError] = useState<string | null>(null)
  const [savingView, setSavingView] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [localSearchExpanded, setLocalSearchExpanded] = useState(false)
  const searchTerm = searchParams.get('q') ?? ''
  const [columnFieldOpen, setColumnFieldOpen] = useState(false)
  const columnFieldSaved = useRef(false)
  const pendingNativeStatusView = useRef<string | null>(null)
  const [displayOpen, setDisplayOpen] = useState(false)
  const [queryDetails, setQueryDetails] = useState<ReactNode>(null)
  const boardDirectory = useQuery({ queryKey: ['boards', 'directory'], queryFn: () => readBoards() })
  const [boardSettings, setBoardSettings] = useState<{
    boardId: string
    settings: BoardSettings | null
  } | null>(null)
  const [scopeTargets, setScopeTargets] = useState<{
    boardId: string
    scopeType: 'initiative' | 'goal'
    scopeObjectId: string
    options: BoardScopeTargetOptions | null
  } | null>(null)
  const [scopeRevision, setScopeRevision] = useState(0)
  const [createRecordOpen, setCreateRecordOpen] = useState(false)
  const [createPreset, setCreatePreset] = useState<Readonly<Record<string, string>> | undefined>()
  const [laneOptionsTarget, setLaneOptionsTarget] = useState<{
    readonly boardId: string
    readonly field: BoardEntityField
    readonly schemaVersion: number
  } | null>(null)
  const [queryDraft, setQueryDraft] = useState<{ key: string; query: BoardViewQuery } | null>(null)
  const [groupDraft, setGroupDraft] = useState<{ key: string; group: string | null } | null>(null)
  const [headerSortRevision, setHeaderSortRevision] = useState(0)
  const [columnLayoutDraft, setColumnLayoutDraft] = useState<{
    key: string
    layout: BoardViewColumn[]
  } | null>(null)
  const appliedViewKey = useRef<string | null>(null)
  const staleReloadedFor = useRef<string | null>(null)
  const pendingSavedViewId = useRef<string | null>(null)
  const savedViewsSelectRef = useRef<HTMLButtonElement | null>(null)
  const fieldPickerRef = useRef<HTMLDivElement | null>(null)
  const selectedViewId = searchParams.get('savedView')
  const savedViewsReady = savedViews?.boardId === activeBoardId
  const visibleSavedViews = savedViewsReady ? savedViews.entries : []
  const selectedView = visibleSavedViews.find((entry) => entry.id === selectedViewId) ?? null
  const refreshSavedViews = useCallback(async (boardId: string, signal?: AbortSignal) => {
    try {
      const entries = await listBoardViews(boardId, signal)
      if (!signal?.aborted) {
        setSavedViews({ boardId, entries })
        setSavedViewError(null)
      }
    } catch (error) {
      if (!signal?.aborted)
        setSavedViewError(
          error instanceof BoardViewsApiRequestError ? (error.code ?? 'SERVER') : 'SERVER'
        )
    }
  }, [])
  useEffect(() => {
    if (!activeBoardId) return
    const controller = new AbortController()
    void refreshSavedViews(activeBoardId, controller.signal)
    return () => controller.abort()
  }, [activeBoardId, refreshSavedViews])
  useEffect(() => {
    if (!activeBoardId) return
    const controller = new AbortController()
    setBoardReadFailed(null)
    // The existing canonical settings read owns the Board name and creation context.
    void readBoardSettings(activeBoardId, { signal: controller.signal })
      .then((board) => {
        if (!controller.signal.aborted)
          setBoardSettings({ boardId: activeBoardId, settings: board })
      })
      .catch(() => {
        if (!controller.signal.aborted) setBoardSettings({ boardId: activeBoardId, settings: null })
      })
    readBoardPrimaryEntity(activeBoardId, { signal: controller.signal })
      .then((board) => {
        if (!controller.signal.aborted)
          setBoardBinding({
            boardId: activeBoardId,
            primaryEntityTypeId: board.primaryEntityTypeId,
          })
      })
      .catch(() => {
        if (!controller.signal.aborted) setBoardReadFailed(activeBoardId)
      })
    return () => controller.abort()
  }, [activeBoardId, scopeRevision])
  const currentBoardSettings =
    boardSettings?.boardId === activeBoardId ? boardSettings.settings : null
  const defaultCreationScope = currentBoardSettings?.scopes.find(
    (scope) => scope.mode === 'include' && scope.isDefaultCreationContext
  )
  useEffect(() => {
    if (!activeBoardId || !defaultCreationScope) return
    const controller = new AbortController()
    const { scopeType, scopeObjectId } = defaultCreationScope
    setScopeTargets(null)
    void readBoardScopeTargetOptions({ signal: controller.signal })
      .then((options) => {
        if (!controller.signal.aborted)
          setScopeTargets({ boardId: activeBoardId, scopeType, scopeObjectId, options })
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setScopeTargets({ boardId: activeBoardId, scopeType, scopeObjectId, options: null })
      })
    return () => controller.abort()
  }, [activeBoardId, defaultCreationScope?.scopeType, defaultCreationScope?.scopeObjectId])
  const scopeTargetsReady =
    defaultCreationScope &&
    scopeTargets?.boardId === activeBoardId &&
    scopeTargets.scopeType === defaultCreationScope.scopeType &&
    scopeTargets.scopeObjectId === defaultCreationScope.scopeObjectId
  let creationContext = t('workspace.contextLoading')
  if (boardSettings?.boardId === activeBoardId) {
    if (currentBoardSettings === null) {
      creationContext = t('workspace.contextUnavailable')
    } else if (!defaultCreationScope) {
      creationContext = t('workspace.contextNone')
    } else if (scopeTargetsReady) {
      const target =
        defaultCreationScope.scopeType === 'initiative'
          ? scopeTargets.options?.initiatives.find(
              (option) => option.id === defaultCreationScope.scopeObjectId
            )?.name
          : scopeTargets.options?.goals.find(
              (option) => option.id === defaultCreationScope.scopeObjectId
            )
      creationContext =
        typeof target === 'string'
          ? target
          : target
            ? `${target.title} · ${target.initiativeName}`
            : t('workspace.contextUnavailable')
    }
  }
  // A string key keeps the parsed projection referentially stable across renders.
  const fieldParamsKey = JSON.stringify(searchParams.getAll('field'))
  const projectionRequest = useMemo(
    () => projectionRequestFromFieldParams(JSON.parse(fieldParamsKey) as string[]),
    [fieldParamsKey]
  )
  const selectedFieldParams = useMemo(
    () => JSON.parse(fieldParamsKey) as string[],
    [fieldParamsKey]
  )

  const { view: requestedView, group: urlGroupParam, density } = viewParamsFromSearch(searchParams)
  const view =
    taskCards && (!searchParams.get('view') || searchParams.get('view') === 'board')
      ? 'kanban'
      : requestedView
  const groupDraftKey = `${activeBoardId}:${selectedView?.id ?? ''}:${selectedView?.version ?? ''}:${view}`
  useEffect(() => setGroupDraft(null), [activeBoardId, selectedViewId, selectedView?.version, view])
  // One schema read for the screen: the field picker, the group picker and option labels share it.
  const schema = useBoardEntitySchema(activeBoardId || null)
  const savedViewParams =
    selectedView?.config?.view_type === view &&
    schema.state.status === 'read' &&
    schema.state.read.read_state === 'loaded'
      ? paramsFromSavedConfig(selectedView.config, schema.state.read.data)
      : null
  // A fieldless Kanban view (migration-seeded Task views, or the one a new board of any record
  // type is created with) has no stored fields or grouping. Its lanes still come from the
  // URL/default group, never from an empty stored one; a view with explicit grouping stays authoritative.
  const legacyFieldlessKanban =
    selectedView?.config?.view_type === 'kanban' &&
    selectedView.config.grouping === null &&
    selectedView.config.card_fields.length === 0
  // The stored view, not a stale URL override, owns the grouping a move may address.
  const groupParam =
    groupDraft?.key === groupDraftKey
      ? groupDraft.group
      : savedViewParams && !legacyFieldlessKanban
        ? savedViewParams.group
        : urlGroupParam
  const canSelectDefaultView = Boolean(
    routeBoardId &&
    !selectedViewId &&
    !searchParams.has('field') &&
    !(searchParams.has('view') && !(taskCards && searchParams.get('view') === 'board')) &&
    !searchParams.has('group') &&
    !searchParams.has('density')
  )
  const preferredView =
    visibleSavedViews.find((entry) => entry.visibility === 'private' && entry.is_default) ??
    visibleSavedViews.find((entry) => entry.visibility === 'shared' && entry.is_default)
  // Automatic grouping must not race the saved-default navigation with a competing URL write.
  // An empty, successfully read view list still permits the native grouping fallback.
  const savedViewSelectionPending = Boolean(
    routeBoardId && (!savedViewsReady || (canSelectDefaultView && preferredView))
  )
  useEffect(() => {
    if (!canSelectDefaultView || !preferredView) return
    const params = new URLSearchParams(searchParams.toString())
    params.set('savedView', preferredView.id)
    router.replace(`${pathname}?${params}`, { scroll: false })
  }, [canSelectDefaultView, pathname, preferredView, router, searchParams])
  const currentBinding = boardBinding?.boardId === activeBoardId ? boardBinding : null
  const primaryType =
    currentBinding?.primaryEntityTypeId &&
    schema.state.status === 'read' &&
    schema.state.read.read_state === 'loaded' &&
    schema.state.read.data.storage_present
      ? schema.state.read.data.entity_types.find(
          (entry) =>
            entry.entity_type.id === currentBinding.primaryEntityTypeId &&
            entry.entity_type.status === 'active' &&
            entry.disclosure.resolved
        )
      : undefined
  // Terminal reads keep the existing recovery controls reachable, rather than locking the row.
  const queryToolbarSchema = schema.state.status === 'read' && schema.state.read.read_state === 'loaded'
    ? schema.state.read.data : null
  const querySchemaUnavailable = schema.state.status === 'failed' ||
    (schema.state.status === 'read' && schema.state.read.read_state !== 'loaded') ||
    (queryToolbarSchema && (!queryToolbarSchema.storage_present ||
      (currentBinding?.primaryEntityTypeId && !primaryType)))
  const queryToolbarReady = Boolean(
    savedViewError || boardReadFailed === activeBoardId || querySchemaUnavailable ||
    (currentBinding && queryToolbarSchema && !savedViewSelectionPending &&
      (!selectedView?.config || selectedView.config.view_type === view))
  )
  const entityTypeKey = currentBinding
    ? currentBinding.primaryEntityTypeId === null
      ? TASK_QUERY_ENTITY_TYPE_KEY
      : (primaryType?.entity_type.key ?? null)
    : null
  const defaultField =
    entityTypeKey !== null && entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY && primaryType
      ? (primaryType.fields.find(
          (field) =>
            field.id === primaryType.entity_type.title_field_id &&
            field.readable &&
            field.archived_at === null &&
            field.retired_in_schema_version === null &&
            isBoardProjectionFieldType(field.field_type)
        ) ??
        primaryType.fields.find(
          (field) =>
            field.readable &&
            field.archived_at === null &&
            field.retired_in_schema_version === null &&
            isBoardProjectionFieldType(field.field_type)
        ))
      : undefined
  const defaultFieldParam = defaultField ? `${defaultField.scope}:${defaultField.id}` : null
  const effectiveFieldParams =
    projectionRequest.state === 'legacy' && defaultFieldParam
      ? [defaultFieldParam]
      : selectedFieldParams
  const effectiveProjection = useMemo<BoardQueryProjection | undefined>(
    () =>
      projectionRequest.state === 'projected'
        ? projectionRequest.projection
        : projectionRequest.state === 'legacy' && defaultField
          ? {
              row_mode: 'projected',
              fields: [{ scope: defaultField.scope, field_id: defaultField.id }],
            }
          : undefined,
    [projectionRequest, defaultField]
  )
  const queryDraftKey = `${activeBoardId}:${selectedView?.id ?? 'preview'}:${selectedView?.version ?? ''}:${view}`
  const queryContextKey = `${activeBoardId}:${selectedView?.id ?? 'preview'}:${selectedView?.version ?? ''}`
  const queryFilterFields = useMemo(
    () =>
      (primaryType?.fields ?? [])
        .filter(
          (field) =>
            field.readable &&
            field.archived_at === null &&
            field.retired_in_schema_version === null &&
            isFilterEditorFieldType(field.field_type)
        )
        .map((field) => ({ ...field, field_type: field.field_type as FilterEditorFieldType })),
    [primaryType]
  )
  const selectedSavedQuery = useMemo(() => {
    if (
      !selectedView?.config ||
      !activeBoardId ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded'
    )
      return null
    const currentSchema = schema.state.read.data
    if (!paramsFromSavedConfig(selectedView.config, currentSchema)) return null
    if (
      selectedView.config.view_type === 'kanban' &&
      kanbanQuerySettingsFromSavedConfig(selectedView.config, currentSchema)?.state !== 'ready'
    )
      return null
    return queryFromSavedConfig(
      selectedView.config,
      currentSchema,
      activeBoardId,
      entityTypeKey ?? TASK_QUERY_ENTITY_TYPE_KEY
    )
  }, [activeBoardId, entityTypeKey, schema.state, selectedView])
  const activeQuery = queryDraft?.key === queryContextKey ? queryDraft.query : selectedSavedQuery
  const savedFilter = activeQuery?.filter ?? null
  const activeFilter = savedFilter
  const searchTitleField = primaryType?.fields.find((field) => field.id === primaryType.entity_type.title_field_id)
  const customSavedQuery = useMemo<BoardViewQuery | undefined>(
    () =>
      activeBoardId && entityTypeKey && entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY
        ? boardQueryWithTitleSearch({
            ...(activeQuery ?? {
              scope: { entity_type_key: entityTypeKey, board_id: activeBoardId },
              filter: null,
              sort: [],
            }),
            filter: activeFilter,
          }, searchTerm, searchTitleField?.key ?? '')
        : (selectedSavedQuery ?? undefined),
    [activeBoardId, activeFilter, activeQuery, entityTypeKey, searchTerm, searchTitleField?.key, selectedSavedQuery]
  )
  const updateCustomFilter = useCallback(
    (condition: BoardQueryFilterCondition | null) => {
      if (!entityTypeKey || !activeBoardId) return
      const baseQuery =
        queryDraft?.key === queryContextKey
          ? queryDraft.query
          : (selectedSavedQuery ?? {
              scope: { entity_type_key: entityTypeKey, board_id: activeBoardId },
              filter: null,
              sort: [],
            })
      setQueryDraft({ key: queryContextKey, query: { ...baseQuery, filter: condition } })
    },
    [activeBoardId, entityTypeKey, queryContextKey, queryDraft, selectedSavedQuery]
  )
  const dateFieldOptions = useMemo(() => {
    if (
      !entityTypeKey ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded' ||
      !schema.state.read.data.storage_present
    )
      return []
    const entry = schema.state.read.data.entity_types.find(
      (candidate) => candidate.entity_type.key === entityTypeKey
    )
    return (entry?.fields ?? []).filter(
      (field) =>
        (field.field_type === 'date' || field.field_type === 'datetime') &&
        field.readable &&
        field.archived_at === null &&
        field.retired_in_schema_version === null
    )
  }, [entityTypeKey, schema.state])
  const relationGroupOptions = useMemo(() => {
    if (
      !entityTypeKey ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded' ||
      !schema.state.read.data.storage_present
    )
      return []
    const entry = schema.state.read.data.entity_types.find(
      (candidate) => candidate.entity_type.key === entityTypeKey
    )
    return (entry?.fields ?? [])
      .filter(
        (field) =>
          field.scope === 'object' &&
          field.field_type === 'relation' &&
          field.readable &&
          field.archived_at === null &&
          field.retired_in_schema_version === null
      )
      .map((field) => ({
        param: `${field.scope}:${field.id}`,
        name: field.name,
        ref: { scope: field.scope, field_id: field.id } satisfies BoardQueryRuntimeFieldRef,
      }))
  }, [entityTypeKey, schema.state])
  const relationGroupingField =
    relationGroupOptions.find((candidate) => candidate.param === groupParam)?.ref ?? null
  const dateTitleField = useMemo(() => {
    if (
      !entityTypeKey ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded' ||
      !schema.state.read.data.storage_present
    )
      return null
    const entry = schema.state.read.data.entity_types.find(
      (candidate) => candidate.entity_type.key === entityTypeKey
    )
    const field = entry?.fields.find(
      (candidate) =>
        candidate.id === entry.entity_type.title_field_id &&
        candidate.readable &&
        candidate.archived_at === null &&
        candidate.retired_in_schema_version === null
    )
    return field ? { scope: field.scope, field_id: field.id } : null
  }, [entityTypeKey, schema.state])
  const defaultDateView = useMemo<BoardViewDateConfig | null>(() => {
    const timeZone = 'UTC'
    const anchor = todayInTimeZone(timeZone)
    const candidates = dateFieldOptions.map((field) => ({
      field_key: field.key,
      field_type: field.field_type as 'date' | 'datetime',
    }))
    if (view === 'calendar' && candidates[0]) {
      return {
        kind: 'calendar',
        date_field: candidates[0],
        time_zone: timeZone,
        anchor_date: anchor,
        mode: 'month',
      }
    }
    if (view === 'timeline' && candidates.length > 1) {
      return {
        kind: 'timeline',
        start_field: candidates[0]!,
        end_field: candidates[1]!,
        time_zone: timeZone,
        range_start: anchor,
        range_end_exclusive: addCivilDays(anchor, 31),
        scale: 'week',
      }
    }
    return null
  }, [dateFieldOptions, view])
  const [dateViewDraft, setDateViewDraft] = useState<{
    readonly key: string
    readonly config: BoardViewDateConfig
  } | null>(null)
  const selectedDateConfig =
    selectedView?.config?.view_type === view ? selectedView.config.date_view : undefined
  const dateViewConfig =
    dateViewDraft?.key === queryDraftKey
      ? dateViewDraft.config
      : (selectedDateConfig ?? defaultDateView)
  const timelineEndOptions =
    dateViewConfig?.kind === 'timeline'
      ? dateFieldOptions.filter(
          (field) =>
            `${field.key}:${field.field_type}` !== dateFieldRefKey(dateViewConfig.start_field)
        )
      : []
  const selectedTimelineEndKey =
    dateViewConfig?.kind === 'timeline' ? dateFieldRefKey(dateViewConfig.end_field) : ''
  const timelineEndSelectionAvailable = timelineEndOptions.some(
    (field) => `${field.key}:${field.field_type}` === selectedTimelineEndKey
  )
  const dateViewMetrics = useMemo(() => {
    if (
      selectedView?.config?.view_type !== view ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded'
    )
      return []
    return dateViewMetricsFromSavedConfig(selectedView.config, schema.state.read.data)
  }, [schema.state, selectedView, view])
  const resolveDateField = (ref: BoardViewFieldRef | undefined) => {
    if (!ref) return null
    const field = dateFieldOptions.find(
      (candidate) => candidate.key === ref.field_key && candidate.field_type === ref.field_type
    )
    if (!field) return null
    return {
      field: { scope: field.scope, field_id: field.id },
      fieldKey: field.key,
      fieldType: field.field_type as 'date' | 'datetime',
      name: field.name,
      writable: field.writable,
      required: field.is_required,
    }
  }
  const dateViewFields =
    dateViewConfig?.kind === 'calendar'
      ? { dateField: resolveDateField(dateViewConfig.date_field), startField: null, endField: null }
      : dateViewConfig?.kind === 'timeline'
        ? {
            dateField: null,
            startField: resolveDateField(dateViewConfig.start_field),
            endField: resolveDateField(dateViewConfig.end_field),
          }
        : { dateField: null, startField: null, endField: null }
  const invalidDateSettings =
    (view === 'calendar' && (dateViewConfig?.kind !== 'calendar' || !dateViewFields.dateField)) ||
    (view === 'timeline' &&
      (dateViewConfig?.kind !== 'timeline' ||
        !dateViewFields.startField ||
        !dateViewFields.endField ||
        (dateViewConfig.start_field.field_key === dateViewConfig.end_field.field_key &&
          dateViewConfig.start_field.field_type === dateViewConfig.end_field.field_type) ||
        !isTimeZone(dateViewConfig?.time_zone ?? '') ||
        !isCivilDate(dateViewConfig?.range_start ?? '') ||
        !isCivilDate(dateViewConfig?.range_end_exclusive ?? '') ||
        dateViewConfig.range_start >= dateViewConfig.range_end_exclusive ||
        Date.parse(`${dateViewConfig.range_end_exclusive}T00:00:00.000Z`) -
          Date.parse(`${dateViewConfig.range_start}T00:00:00.000Z`) >
          366 * 86_400_000)) ||
    (view === 'calendar' &&
      (dateViewConfig?.kind !== 'calendar' ||
        !isTimeZone(dateViewConfig?.time_zone ?? '') ||
        !isCivilDate(dateViewConfig?.anchor_date ?? ''))) ||
    ((view === 'calendar' || view === 'timeline') &&
      groupParam !== null &&
      relationGroupingField === null) ||
    ((view === 'calendar' || view === 'timeline') &&
      selectedView?.config?.view_type === view &&
      dateViewMetrics === null)
  const handleQueryChange = useCallback(
    (query: BoardViewQuery) => {
      // A custom view echoes the effective query including URL search. Do not turn that
      // derived search into the editable base filter (typing/clearing must not accumulate it).
      const nextQuery = entityTypeKey && entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY
        ? { ...query, filter: activeFilter }
        : query
      setQueryDraft((current) => current?.key === queryContextKey && JSON.stringify(current.query) === JSON.stringify(nextQuery) ? current : { key: queryContextKey, query: nextQuery })
    },
    [activeFilter, entityTypeKey, queryContextKey]
  )
  const handleColumnLayoutChange = useCallback(
    (layout: BoardViewColumn[]) => setColumnLayoutDraft({ key: queryDraftKey, layout }),
    [queryDraftKey]
  )
  const savedHeaderSorting = useMemo(() => {
    if (!activeQuery) return []
    const entity =
      schema.state.status === 'read' && schema.state.read.read_state === 'loaded'
        ? schema.state.read.data.entity_types.find(
            (entry) => entry.entity_type.key === entityTypeKey
          )
        : null
    return activeQuery.sort.map((sort) => {
      const field = entity?.fields.find(
        (candidate) => candidate.key === sort.field_key && candidate.field_type === sort.field_type
      )
      return {
        id: effectiveProjection ? (field?.id ?? sort.field_key) : sort.field_key,
        desc: sort.direction === 'desc',
      }
    })
  }, [activeQuery, effectiveProjection, entityTypeKey, schema.state])
  const savedKanbanQuerySettings = useMemo(
    () =>
      selectedView?.config &&
      schema.state.status === 'read' &&
      schema.state.read.read_state === 'loaded'
        ? kanbanQuerySettingsFromSavedConfig(selectedView.config, schema.state.read.data)
        : null,
    [schema.state, selectedView]
  )
  const [kanbanSettingsDraft, setKanbanSettingsDraft] = useState<{
    readonly key: string
    readonly subgroup: string | null
    readonly groupOrder: BoardQueryGroupOrder
    readonly groupMetricKey: string | null
    readonly showEmptyGroups: boolean
    readonly metrics: BoardViewConfig['metrics']
    readonly hiddenGroupKeys: readonly string[]
  } | null>(null)
  const savedKanbanSettings =
    savedKanbanQuerySettings?.state === 'ready' ? savedKanbanQuerySettings : null
  const savedSubgroup = savedKanbanSettings?.subgroupField
  const kanbanSettings = {
    subgroup:
      kanbanSettingsDraft?.key === queryDraftKey
        ? kanbanSettingsDraft.subgroup
        : savedSubgroup
          ? `${savedSubgroup.scope}:${savedSubgroup.field_id}`
          : null,
    groupOrder:
      kanbanSettingsDraft?.key === queryDraftKey
        ? kanbanSettingsDraft.groupOrder
        : (savedKanbanSettings?.groupOrder ?? 'alphabetical'),
    groupMetricKey:
      kanbanSettingsDraft?.key === queryDraftKey
        ? kanbanSettingsDraft.groupMetricKey
        : (savedKanbanSettings?.groupMetricKey ?? null),
    showEmptyGroups:
      kanbanSettingsDraft?.key === queryDraftKey
        ? kanbanSettingsDraft.showEmptyGroups
        : entityTypeKey !== null &&
            entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY &&
            (legacyFieldlessKanban || savedKanbanSettings === null)
          ? // Every option of a custom type's Status is a column, filled or not (task board look).
            true
          : (savedKanbanSettings?.showEmptyGroups ?? false),
    metrics:
      kanbanSettingsDraft?.key === queryDraftKey
        ? kanbanSettingsDraft.metrics
        : selectedView?.config?.view_type === view
          ? selectedView.config.metrics
          : [],
    hiddenGroupKeys:
      kanbanSettingsDraft?.key === queryDraftKey
        ? kanbanSettingsDraft.hiddenGroupKeys
        : (savedKanbanSettings?.hiddenGroupKeys ?? []),
  }
  const groupFields = useKanbanGroupFields(
    ['kanban', 'table', 'list'].includes(view) && entityTypeKey ? schema.state : { status: 'idle' },
    entityTypeKey ?? TASK_QUERY_ENTITY_TYPE_KEY
  )
  const metricFields = useMemo(() => {
    if (
      !entityTypeKey ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded' ||
      !schema.state.read.data.storage_present
    )
      return []
    const entity = schema.state.read.data.entity_types.find(
      (entry) => entry.entity_type.key === entityTypeKey
    )
    return (entity?.fields ?? [])
      .filter(
        (field) =>
          field.readable && field.archived_at === null && field.retired_in_schema_version === null
      )
      .map((field) => ({
        field: { field_key: field.key, field_type: field.field_type },
        name: field.name,
      }))
  }, [entityTypeKey, schema.state])
  const optionCatalog = useMemo(
    () =>
      schema.state.status === 'read' &&
      schema.state.read.read_state === 'loaded' &&
      schema.state.read.data.storage_present
        ? boardFieldOptionCatalog(schema.state.read.data)
        : EMPTY_BOARD_FIELD_OPTION_CATALOG,
    [schema.state]
  )
  const legacyView = useBoardLegacyKanbanView(
    view === 'kanban' && entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? activeBoardId : null
  )

  /** The URL stays the source of truth: every Board and field choice is written back to it. */
  const writeParams = useCallback(
    (next: {
      readonly boardId?: string
      readonly fields?: readonly string[]
      readonly view?: TaskQueryPreviewView
      readonly group?: string | null
      readonly density?: TaskBoardDensity
      readonly savedView?: string | null
      readonly search?: string | null
    }) => {
      const params = new URLSearchParams(searchParams.toString())
      if (routeBoardId) params.delete('boardId')
      if (next.boardId !== undefined) {
        if (next.boardId) params.set('boardId', next.boardId)
        else params.delete('boardId')
      }
      if (next.fields !== undefined) {
        params.delete('field')
        next.fields.forEach((field) => params.append('field', field))
      }
      if (next.view !== undefined) {
        params.set('view', next.view)
      }
      if (next.group !== undefined) {
        if (next.group) params.set('group', next.group)
        else params.delete('group')
      }
      if (next.density !== undefined) {
        if (next.density === 'compact') params.set('density', 'compact')
        else params.delete('density')
      }
      if (next.search !== undefined) {
        if (next.search?.trim()) params.set('q', next.search.trim())
        else params.delete('q')
      }
      if (next.savedView !== undefined) {
        if (next.savedView) params.set('savedView', next.savedView)
        else params.delete('savedView')
      }
      const query = params.toString()
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
    },
    [pathname, routeBoardId, router, searchParams]
  )

  const chooseGroup = useCallback(
    (group: string | null) => {
      if (selectedViewId !== null && selectedView) setGroupDraft({ key: groupDraftKey, group })
      if (taskCards && groupFields.status === 'ready') {
        const candidate = groupFields.candidates.find((entry) => entry.param === group)
        if (
          candidate &&
          !candidate.isNative &&
          candidate.scope === 'board_membership' &&
          candidate.fieldType === 'select'
        )
          setKanbanSettingsDraft({
            key: queryDraftKey,
            ...kanbanSettings,
            groupOrder: 'option',
            showEmptyGroups: true,
            subgroup: null,
            hiddenGroupKeys: [],
          })
      }
      writeParams({ group })
    },
    [
      groupDraftKey,
      selectedView,
      selectedViewId,
      writeParams,
      taskCards,
      groupFields,
      queryDraftKey,
      kanbanSettings,
    ]
  )

  useEffect(() => {
    if (pendingSavedViewId.current !== null) {
      if (selectedViewId !== pendingSavedViewId.current) return
      pendingSavedViewId.current = null
    }
    if (
      !selectedView ||
      selectedView.config === null ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded'
    )
      return
    const applyKey = `${activeBoardId}:${selectedView.id}:${selectedView.version}`
    if (appliedViewKey.current === applyKey) return
    const resolved = paramsFromSavedConfig(selectedView.config, schema.state.read.data)
    const query = activeBoardId
      ? queryFromSavedConfig(
          selectedView.config,
          schema.state.read.data,
          activeBoardId,
          entityTypeKey ?? TASK_QUERY_ENTITY_TYPE_KEY
        )
      : null
    const kanbanSettings =
      selectedView.config.view_type === 'kanban'
        ? savedKanbanQuerySettings
        : { state: 'ready' as const }
    if (!resolved || !query || !kanbanSettings || kanbanSettings.state !== 'ready') {
      /* A saved view that no longer fits the schema is re-read once, silently; the sentence is never
         shown (owner rule: no inline error). */
      if (staleReloadedFor.current !== applyKey) {
        staleReloadedFor.current = applyKey
        schema.reload()
      }
      return
    }
    appliedViewKey.current = applyKey
    writeParams({
      view: selectedView.config.view_type,
      density: selectedView.config.density,
      group: resolved.group ?? (legacyFieldlessKanban ? urlGroupParam : null),
      fields: resolved.fields,
    })
  }, [
    activeBoardId,
    entityTypeKey,
    legacyFieldlessKanban,
    schema.state,
    savedKanbanQuerySettings,
    selectedView,
    urlGroupParam,
    writeParams,
  ])

  const saveCurrentView = useCallback(
    async (replace: boolean) => {
      if (
        !activeBoardId ||
        !entityTypeKey ||
        schema.state.status !== 'read' ||
        schema.state.read.read_state !== 'loaded'
      )
        return
      if (
        selectedView?.config?.view_type === 'kanban' &&
        kanbanSettingsDraft?.key !== queryDraftKey &&
        (savedKanbanQuerySettings === null || savedKanbanQuerySettings.state !== 'ready')
      )
        return
      if ((view === 'calendar' || view === 'timeline') && invalidDateSettings) return
      const nextBase = configFromPreview({
        boardId: activeBoardId,
        entityTypeKey,
        schema: schema.state.read.data,
        view,
        density,
        group: groupParam,
        fields: effectiveFieldParams,
        query:
          queryDraft?.key === queryContextKey
            ? queryDraft.query
            : (selectedSavedQuery ?? {
                scope: { entity_type_key: entityTypeKey, board_id: activeBoardId },
                filter: null,
                sort: [],
              }),
        columnLayout:
          columnLayoutDraft?.key === queryDraftKey ? columnLayoutDraft.layout : undefined,
        base: replace && selectedView?.config ? selectedView.config : undefined,
        dateView:
          view === 'calendar' || view === 'timeline' ? (dateViewConfig ?? undefined) : undefined,
        metrics: kanbanSettings.metrics,
        kanban: {
          ...kanbanSettings,
          metrics: view === 'kanban' ? kanbanSettings.metrics : undefined,
          hiddenGroupKeys: [...(kanbanSettings.hiddenGroupKeys ?? [])],
        },
      })
      const next =
        nextBase && (view === 'table' || view === 'list')
          ? (() => {
              const groupRef = groupParam
                ? savedFieldRefForParam(schema.state.read.data, entityTypeKey, groupParam)
                : null
              if (groupParam && !groupRef) return null
              const savedGroupParam =
                selectedView?.config?.view_type === view
                  ? paramsFromSavedConfig(selectedView.config, schema.state.read.data)?.group
                  : null
              const sameSavedGroup = groupRef !== null && savedGroupParam === groupParam
              const savedTableListSettings =
                sameSavedGroup && savedKanbanQuerySettings?.state === 'ready'
                  ? savedKanbanQuerySettings
                  : null
              const tableListSettings =
                savedTableListSettings && kanbanSettingsDraft?.key === queryDraftKey
                  ? {
                      ...savedTableListSettings,
                      groupOrder: kanbanSettings.groupOrder,
                      groupMetricKey: kanbanSettings.groupMetricKey,
                      showEmptyGroups: kanbanSettings.showEmptyGroups,
                      hiddenGroupKeys: kanbanSettings.hiddenGroupKeys,
                    }
                  : savedTableListSettings
              const subgroupRef = tableListSettings?.subgroupField
                ? savedFieldRefForRuntime(
                    schema.state.read.data,
                    entityTypeKey,
                    tableListSettings.subgroupField
                  )
                : null
              if (tableListSettings?.subgroupField && !subgroupRef) return null
              const groupOrder = tableListSettings?.groupOrder ?? 'alphabetical'
              return {
                ...nextBase,
                grouping: groupRef
                  ? {
                      group_by: groupRef,
                      subgroup_by: subgroupRef,
                      group_order: groupOrder,
                      group_metric_key:
                        groupOrder === 'metric'
                          ? (tableListSettings?.groupMetricKey ?? null)
                          : null,
                    }
                  : null,
                hidden_group_keys: groupRef ? [...(tableListSettings?.hiddenGroupKeys ?? [])] : [],
                show_empty_groups: groupRef ? (tableListSettings?.showEmptyGroups ?? false) : false,
              }
            })()
          : nextBase
      if (!next) {
        setSavedViewError('STALE_SCHEMA')
        return
      }
      setSavingView(true)
      try {
        const replacingInvalid = replace && selectedView?.config === null
        let saved =
          replace && selectedView && !replacingInvalid
            ? await saveBoardView(activeBoardId, selectedView.id, selectedView.version, next)
            : await createBoardView(activeBoardId, taskCards ? 'shared' : 'private', next)
        // Default selection advances the view revision; retain the canonical returned version.
        if (replacingInvalid || taskCards)
          saved = await setDefaultBoardView(activeBoardId, saved.id)
        if (replace && selectedView) {
          await refreshSavedViews(activeBoardId)
        } else {
          pendingSavedViewId.current = saved.id
          setSavedViews((current) => {
            const entries = current?.boardId === activeBoardId ? current.entries : []
            return {
              boardId: activeBoardId,
              entries: [...entries.filter((entry) => entry.id !== saved.id), saved],
            }
          })
        }
        appliedViewKey.current = `${activeBoardId}:${saved.id}:${saved.version}`
        setGroupDraft(null)
        writeParams({ savedView: saved.id, view: saved.config.view_type })
        setSavedViewError(null)
        if (taskCards) onColumnsSaved?.(saved)
      } catch (error) {
        setSavedViewError(
          error instanceof BoardViewsApiRequestError ? (error.code ?? 'SERVER') : 'SERVER'
        )
      } finally {
        setSavingView(false)
      }
    },
    [
      activeBoardId,
      taskCards,
      onColumnsSaved,
      density,
      effectiveFieldParams,
      entityTypeKey,
      groupParam,
      kanbanSettings,
      kanbanSettingsDraft,
      queryDraft,
      queryContextKey,
      queryDraftKey,
      columnLayoutDraft,
      dateViewConfig,
      invalidDateSettings,
      refreshSavedViews,
      schema.state,
      savedKanbanQuerySettings,
      selectedView,
      view,
      writeParams,
    ]
  )

  // Activate the copied column source only after its schema is readable. A failed save stays
  // visible with the existing explicit Save control; this is not an automatic retry loop.
  useEffect(() => {
    const fieldId = pendingNativeStatusView.current
    if (
      !fieldId ||
      groupParam !== `board_membership:${fieldId}` ||
      schema.state.status !== 'read' ||
      schema.state.read.read_state !== 'loaded'
    )
      return
    if (!primaryType?.fields.some((field) => field.id === fieldId)) return
    pendingNativeStatusView.current = null
    void saveCurrentView(false)
  }, [groupParam, primaryType, saveCurrentView, schema.state])

  // Kanban without a chosen field groups by native status when the Board lists it (the Tasks
  // default), written to the URL so the link reproduces the same lanes.
  const defaultGroup =
    groupFields.status === 'ready' ? defaultKanbanGroupField(groupFields.candidates) : null
  useEffect(() => {
    if (savedViewSelectionPending) return
    if (view === 'kanban' && groupParam === null && defaultGroup !== null) {
      writeParams({ group: defaultGroup.param })
    }
  }, [defaultGroup, groupParam, savedViewSelectionPending, view, writeParams])
  const groupCandidate =
    groupFields.status === 'ready' && groupParam !== null
      ? (groupFields.candidates.find((candidate) => candidate.param === groupParam) ?? null)
      : null
  const columnSchemaForOptions =
    (entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY) &&
    schema.state.status === 'read' &&
    schema.state.read.read_state === 'loaded' &&
    schema.state.read.data.storage_present
      ? schema.state.read.data.entity_types.find(
          (entry) => entry.entity_type.key === entityTypeKey
        )
      : undefined
  const laneOptionsField =
    view === 'kanban' &&
    groupCandidate !== null &&
    !groupCandidate.isNative &&
    groupCandidate.scope === 'board_membership' &&
    (groupCandidate.fieldType === 'status' || groupCandidate.fieldType === 'select')
      ? (columnSchemaForOptions?.fields.find(
          (field) =>
            field.id === groupCandidate.fieldId &&
            field.scope === groupCandidate.scope &&
            field.board_id === (field.scope === 'object' ? null : activeBoardId) &&
            field.entity_type_id === columnSchemaForOptions.entity_type.id &&
            !field.is_system &&
            field.writable &&
            field.archived_at === null &&
            field.retired_in_schema_version === null &&
            (field.field_type === 'status' || field.field_type === 'select')
        ) ?? null)
      : null
  const nativeTaskStatusSeed = useMemo(() => {
    if (
      !taskCards ||
      entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY ||
      groupCandidate?.isNative === false ||
      primaryType?.fields.some(
        (field) =>
          field.scope === 'board_membership' &&
          field.board_id === activeBoardId &&
          field.config_json.native_task_status_seed === true &&
          field.archived_at === null &&
          field.retired_in_schema_version === null
      )
    )
      return undefined
    const tokens = {
      backlog: '--sara-color-border-strong',
      todo: '--sara-color-text-muted',
      in_progress: '--sara-color-agent-accent',
      review: '--sara-color-workflow-review',
      done: '--sara-color-action-primary',
      cancelled: '--sara-color-text-meta',
    } as const
    return {
      name: 'Status',
      options: [...new Set([...(nativeTaskColumnOrder ?? []), ...TASK_WORKFLOW_STATUS_KEYS])].map(
        (key, sort_order) => ({
          key,
          label: rootT(STATUS_TRANSLATION_KEY[key]),
          sort_order,
          color: `hsl(var(${tokens[key]}))`,
          is_default: false,
        })
      ),
    }
  }, [
    taskCards,
    entityTypeKey,
    groupCandidate?.isNative,
    primaryType,
    activeBoardId,
    rootT,
    nativeTaskColumnOrder,
  ])
  const [columnMoveBusy, setColumnMoveBusy] = useState(false)
  const handledColumnRequest = useRef(0)
  useEffect(() => {
    if (
      !taskCards ||
      !manageColumnsRequest ||
      handledColumnRequest.current === manageColumnsRequest ||
      !activeBoardId ||
      !primaryType
    )
      return
    handledColumnRequest.current = manageColumnsRequest
    openStatusColumns()
  }, [
    taskCards,
    manageColumnsRequest,
    activeBoardId,
    primaryType,
    chooseGroup,
    groupParam,
    nativeTaskStatusSeed,
  ])

  // Both entry points open the same board-local status editor, including native-status copying.
  function openStatusColumns() {
    if (!activeBoardId || !primaryType) return
    const available = primaryType.fields.filter(
      (entry) =>
        (entry.scope === 'board_membership' && entry.board_id === activeBoardId) &&
        (entry.field_type === 'select' || entry.field_type === 'status') &&
        !entry.is_system &&
        entry.writable &&
        entry.archived_at === null &&
        entry.retired_in_schema_version === null
    )
    const field =
      available.find((entry) => `${entry.scope}:${entry.id}` === groupParam) ??
      available.find((entry) => entry.config_json.native_task_status_seed === true) ??
      (nativeTaskStatusSeed ? undefined : available[0])
    if (field) {
      chooseGroup(`${field.scope}:${field.id}`)
      setLaneOptionsTarget({
        boardId: activeBoardId,
        field,
        schemaVersion: primaryType.entity_type.schema_version,
      })
    } else setColumnFieldOpen(true)
  }

  const orderedColumnOptions = (laneOptionsField?.options ?? [])
    .filter((option) => option.archived_at === null)
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order || a.key.localeCompare(b.key))

  async function moveStatusColumn(key: string, offset: -1 | 1) {
    if (!laneOptionsField || !columnSchemaForOptions || columnMoveBusy) return
    const options = [...orderedColumnOptions]
    const index = options.findIndex((option) => option.key === key)
    const target = index + offset
    if (index < 0 || target < 0 || target >= options.length) return
    ;[options[index], options[target]] = [options[target]!, options[index]!]
    setColumnMoveBusy(true)
    setSavedViewError(null)
    try {
      const reordered = options.map(({ key, label, color, is_default }, sort_order) => ({
        key, label, color, is_default, sort_order,
      }))
      const result = laneOptionsField.scope === 'object'
        ? await replaceObjectFieldOptions(laneOptionsField.id, columnSchemaForOptions.entity_type.schema_version, reordered)
        : await replaceBoardFieldOptions(activeBoardId, laneOptionsField.id, columnSchemaForOptions.entity_type.schema_version, reordered)
      schema.reload()
      setKanbanSettingsDraft({ key: queryDraftKey, ...kanbanSettings, groupOrder: 'option' })
      if (selectedView?.config?.view_type === 'kanban' && selectedView.config.grouping) {
        const saved = await saveBoardView(activeBoardId, selectedView.id, selectedView.version, {
          ...selectedView.config,
          schema_version: result.entity_type.schema_version,
          grouping: {
            ...selectedView.config.grouping,
            group_order: 'option',
            group_metric_key: null,
          },
        })
        setSavedViews((current) =>
          current?.boardId === activeBoardId
            ? {
                ...current,
                entries: current.entries.map((entry) => (entry.id === saved.id ? saved : entry)),
              }
            : current
        )
        onColumnsSaved?.(saved)
      }
    } catch {
      setSavedViewError('SERVER')
      schema.reload()
    } finally {
      setColumnMoveBusy(false)
    }
  }

  const moveView =
    selectedViewId === null
      ? entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY
        ? legacyView.state
        : null
      : savedKanbanMoveView(
          activeBoardId,
          selectedView,
          entityTypeKey,
          groupCandidate,
          primaryType?.fields.find(
            (field) =>
              field.id === groupCandidate?.fieldId &&
              field.scope === groupCandidate.scope &&
              field.archived_at === null &&
              field.retired_in_schema_version === null &&
              field.readable &&
              field.writable &&
              !field.is_system &&
              field.field_type === 'select' &&
              field.board_id === activeBoardId
          )?.key ?? null
        )
  const subgroupCandidate =
    groupFields.status === 'ready' && kanbanSettings.subgroup !== null
      ? (groupFields.candidates.find((candidate) => candidate.param === kanbanSettings.subgroup) ??
        null)
      : null
  const savedTableListGroupParam =
    (view === 'table' || view === 'list') &&
    selectedView?.config?.view_type === view &&
    schema.state.status === 'read' &&
    schema.state.read.read_state === 'loaded'
      ? (paramsFromSavedConfig(selectedView.config, schema.state.read.data)?.group ?? null)
      : null
  const savedTableListGroupingMatches =
    groupCandidate !== null &&
    selectedView?.config?.view_type === view &&
    selectedView.config.grouping !== null &&
    savedTableListGroupParam === groupCandidate.param
  const savedTableListSettings =
    savedTableListGroupingMatches && savedKanbanQuerySettings?.state === 'ready'
      ? savedKanbanQuerySettings
      : null
  const supportsOptionGroupOrder =
    groupCandidate !== null &&
    !groupCandidate.isNative &&
    (groupCandidate.fieldType === 'select' || groupCandidate.fieldType === 'status')
  /* A custom type's board with no stored grouping lists its Status lanes in the order of the
     options (Neu, Kontaktiert, ...), not alphabetically. A stored or chosen order always wins. */
  const kanbanGroupOrder: BoardQueryGroupOrder =
    kanbanSettings.groupOrder === 'alphabetical' &&
    entityTypeKey !== null &&
    entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY &&
    kanbanSettingsDraft?.key !== queryDraftKey &&
    (legacyFieldlessKanban || savedKanbanSettings === null) &&
    supportsOptionGroupOrder
      ? 'option'
      : kanbanSettings.groupOrder
  const tableListUnsupportedGroupOrder =
    (view === 'table' || view === 'list') &&
    savedTableListSettings?.groupOrder === 'option' &&
    !supportsOptionGroupOrder
  const subgroupLabel = useCallback(
    (key: string | null) => {
      if (key === null) return t('kanban.emptyLane')
      if (subgroupCandidate?.optionLabels[key]) return subgroupCandidate.optionLabels[key]!
      return key
    },
    [subgroupCandidate, t]
  )
  // Without `?field=`, cards show the native title so they are not all "Untitled".
  const titleField = groupFields.status === 'ready' ? groupFields.titleField : null
  /* A custom type's card shows its first three plain fields as chips (Firma, Wert, Nächster
     Schritt), never the grouping field itself or a relation; a chosen projection always wins. */
  const recordCardExtras = useMemo(
    () =>
      entityTypeKey !== null &&
      entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY &&
      !effectiveProjection &&
      primaryType
        ? primaryType.fields
            .filter(
              (field) =>
                field.id !== primaryType.entity_type.title_field_id &&
                field.archived_at === null &&
                field.retired_in_schema_version === null &&
                field.field_type !== 'relation' &&
                field.id !== groupCandidate?.fieldId
            )
            .sort((a, b) => a.sort_order - b.sort_order)
            .slice(0, 3)
            .map((field) => ({ scope: field.scope, field_id: field.id }))
        : [],
    [effectiveProjection, entityTypeKey, groupCandidate?.fieldId, primaryType]
  )
  const cardFields = useMemo(
    () =>
      effectiveProjection
        ? effectiveProjection.fields
        : titleField
          ? [titleField, ...recordCardExtras]
          : recordCardExtras,
    [effectiveProjection, recordCardExtras, titleField]
  )
  const tableListGrouping = useMemo<BoardQueryGrouping | undefined>(() => {
    if ((view !== 'table' && view !== 'list') || !groupCandidate) return undefined
    const grouping: BoardQueryGrouping = {
      field: { scope: groupCandidate.scope, field_id: groupCandidate.fieldId },
      mode: groupCandidate.groupingMode,
      hidden_group_keys: [...(savedTableListSettings?.hiddenGroupKeys ?? [])],
      group_order: savedTableListSettings?.groupOrder ?? 'alphabetical',
      show_empty_groups: savedTableListSettings?.showEmptyGroups ?? false,
      ...(savedTableListSettings?.subgroupField
        ? {
            subgroup: {
              field: savedTableListSettings.subgroupField,
              mode: 'single' as const,
            },
          }
        : {}),
      ...(savedTableListSettings?.groupOrder === 'metric' && savedTableListSettings.groupMetricKey
        ? { group_metric_key: savedTableListSettings.groupMetricKey }
        : {}),
    }
    return grouping
  }, [groupCandidate, savedTableListSettings, view])
  const tableListProjection = useMemo<BoardQueryProjection | undefined>(() => {
    if (!tableListGrouping || !groupCandidate) return effectiveProjection
    const nativeTaskGrouping =
      entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY &&
      groupCandidate.isNative &&
      (groupCandidate.nativeColumn === 'status' || groupCandidate.nativeColumn === 'priority')
    if (nativeTaskGrouping && !effectiveProjection) return undefined
    const requestedFields = effectiveProjection?.fields ?? (titleField ? [titleField] : [])
    const groupFieldsToProject = [
      tableListGrouping.field,
      ...(tableListGrouping.subgroup ? [tableListGrouping.subgroup.field] : []),
    ]
    const fields = [...requestedFields]
    for (const groupField of groupFieldsToProject) {
      if (
        !fields.some(
          (field) => field.scope === groupField.scope && field.field_id === groupField.field_id
        )
      )
        fields.push(groupField)
    }
    return { row_mode: 'projected', fields }
  }, [effectiveProjection, entityTypeKey, groupCandidate, tableListGrouping, titleField])
  const tableListSettingsForValidation =
    savedTableListSettings && kanbanSettingsDraft?.key === queryDraftKey
      ? kanbanSettings
      : savedTableListSettings
  const tableListMetricOrderInvalid =
    tableListSettingsForValidation?.groupOrder === 'metric' &&
    (!tableListSettingsForValidation.groupMetricKey ||
      !kanbanSettings.metrics.some(
        (metric) => metric.key === tableListSettingsForValidation.groupMetricKey
      ))
  const tableListGroupingSettingsInvalid =
    savedTableListGroupingMatches &&
    (savedTableListSettings === null ||
      tableListUnsupportedGroupOrder ||
      tableListMetricOrderInvalid)
  const tableListGroupPending =
    (view === 'table' || view === 'list') && groupParam !== null && groupFields.status !== 'ready'

  const groupInvalid =
    groupFields.status === 'ready' && groupParam !== null && groupCandidate === null
  const unsupportedCurrentGroupOrder =
    view === 'kanban' &&
    kanbanSettings.groupOrder === 'option' &&
    groupCandidate !== null &&
    !supportsOptionGroupOrder
  const unsupportedKanbanSetting = unsupportedCurrentGroupOrder
    ? 'OPTION_ORDER_UNSUPPORTED'
    : savedKanbanQuerySettings?.state === 'unsupported'
      ? savedKanbanQuerySettings.code
      : null
  const invalidKanbanSettings =
    unsupportedCurrentGroupOrder ||
    (view === 'kanban' &&
      selectedView?.config?.view_type === 'kanban' &&
      kanbanSettingsDraft?.key !== queryDraftKey &&
      (savedKanbanQuerySettings === null || savedKanbanQuerySettings.state !== 'ready'))
  const metricKeys = new Set(kanbanSettings.metrics.map((metric) => metric.key))
  const invalidViewMetrics =
    kanbanSettings.metrics.length > 6 ||
    metricKeys.size !== kanbanSettings.metrics.length ||
    kanbanSettings.metrics.some(
      (metric) =>
        metric.label.trim().length === 0 ||
        metric.label.trim().length > 120 ||
        (metric.operation === 'count_all'
          ? metric.field !== null
          : metric.field === null ||
            !metricFieldSupportsOperation(metric.operation, metric.field.field_type) ||
            !metricFields.some(
              (candidate) =>
                candidate.field.field_key === metric.field?.field_key &&
                candidate.field.field_type === metric.field?.field_type
            ))
    )
  const canEditViewMetrics =
    (view === 'kanban' || view === 'table' || view === 'list') &&
    selectedView?.config?.view_type === view
  const updateViewMetrics = (metrics: BoardViewConfig['metrics']) => {
    setKanbanSettingsDraft({ key: queryDraftKey, ...kanbanSettings, metrics })
  }
  const updateHiddenGroup = (key: string, hidden: boolean) => {
    setKanbanSettingsDraft((current) => {
      const draft =
        current?.key === queryDraftKey ? current : { key: queryDraftKey, ...kanbanSettings }
      if (hidden && (draft.hiddenGroupKeys.includes(key) || draft.hiddenGroupKeys.length >= 500)) {
        return current
      }
      if (!hidden && !draft.hiddenGroupKeys.includes(key)) return current
      return {
        ...draft,
        hiddenGroupKeys: hidden
          ? [...draft.hiddenGroupKeys, key]
          : draft.hiddenGroupKeys.filter((groupKey) => groupKey !== key),
      }
    })
  }
  const nextKanbanMetricKey = () => {
    let suffix = 1
    while (metricKeys.has(`metric_${suffix}`)) suffix += 1
    return `metric_${suffix}`
  }
  const filterEditor = <BoardQueryFilterEditor value={activeFilter} fields={primaryType?.fields ?? []} onChange={updateCustomFilter} />

  const sortContents = (<>

                <div className={formStyles.field}><span className={formStyles.legend}>{t('filterAuthoring.field')}</span>
                  <Select value={customSavedQuery?.sort[0]?.field_key ?? '__none__'} onValueChange={(key) => {
                    const field = queryFilterFields.find((field) => field.key === key)
                    handleQueryChange({ ...customSavedQuery!, sort: field ? [{ field_key: field.key, field_type: field.field_type as (typeof BOARD_QUERY_SORT_FIELD_TYPES_V1)[number], direction: 'asc', nulls: null }] : [] })
                    setHeaderSortRevision((revision) => revision + 1)
                  }}>
                    <SelectTrigger size="sm" fill aria-label={t('sortAuthoring.field')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">{t('sortAuthoring.none')}</SelectItem>
                      {queryFilterFields.filter((field) => BOARD_QUERY_SORT_FIELD_TYPES_V1.some((type) => type === field.field_type)).map((field) => <SelectItem key={field.key} value={field.key}>{field.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                {customSavedQuery?.sort.length ? (
                  <Select value={customSavedQuery.sort[0]!.direction} onValueChange={(direction) => { handleQueryChange({ ...customSavedQuery, sort: customSavedQuery.sort.map((sort, index) => index === 0 ? { ...sort, direction: direction as 'asc' | 'desc' } : sort) }); setHeaderSortRevision((revision) => revision + 1) }}>
                    <SelectTrigger size="sm" fill aria-label={t('sortAuthoring.direction')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="asc">{t('sortAuthoring.ascending')}</SelectItem>
                      <SelectItem value="desc">{t('sortAuthoring.descending')}</SelectItem>
                    </SelectContent>
                  </Select>
                ) : null}
  </>)

  const kanban = savedViewSelectionPending ? null : groupInvalid ? (
    inlineStatus(<Alert tone="danger" icon="status.danger" description={t('group.invalid')} />)
  ) : invalidKanbanSettings ? null : groupCandidate ? (
    <QueryTaskBoard
      taskCards={taskCards}
      onDetailsChange={setQueryDetails}
      collapsedTaskGroups={collapsedTaskGroups}
      onTaskGroupCollapsedChange={onTaskGroupCollapsedChange}
      showTestData={showTestData}
      onOpenTask={onOpenTask}
      onManageColumns={taskCards ? openStatusColumns : undefined}
      onMoveColumn={taskCards && laneOptionsField ? moveStatusColumn : undefined}
      columnMoveBusy={columnMoveBusy}
      columnOrder={orderedColumnOptions.map((option) => option.key)}
      onCreateTask={entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? onCreateTask : undefined}
      onCreateRecord={
        entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY
          ? (laneKey) => {
              setCreatePreset(
                laneKey !== null && !groupCandidate.isNative && groupCandidate.scope === 'object'
                  ? { [groupCandidate.fieldId]: laneKey }
                  : undefined
              )
              setCreateRecordOpen(true)
            }
          : undefined
      }
      key={`${activeBoardId}:${selectedView?.id ?? 'preview'}:${scopeRevision}:${primaryType?.entity_type.schema_version ?? 0}`}
      boardId={activeBoardId}
      entityTypeKey={entityTypeKey ?? TASK_QUERY_ENTITY_TYPE_KEY}
      fields={cardFields}
      groupField={groupCandidate}
      savedQuery={customSavedQuery}
      savedMetrics={savedKanbanSettings?.metrics}
      savedMetricLabels={
        selectedView?.config?.view_type === 'kanban'
          ? Object.fromEntries(selectedView.config.metrics.map(({ key, label }) => [key, label]))
          : undefined
      }
      hiddenGroupKeys={kanbanSettings.hiddenGroupKeys}
      onHideGroup={
        kanbanSettings.hiddenGroupKeys.length < 500
          ? (key) => updateHiddenGroup(key, true)
          : undefined
      }
      subgroupField={
        subgroupCandidate
          ? { scope: subgroupCandidate.scope, field_id: subgroupCandidate.fieldId }
          : null
      }
      groupOrder={kanbanGroupOrder}
      groupMetricKey={kanbanSettings.groupMetricKey}
      showEmptyGroups={kanbanSettings.showEmptyGroups}
      subgroupLabel={subgroupLabel}
      onQueryChange={handleQueryChange}
      density={density}
      optionCatalog={optionCatalog}
      schema={schema.state}
      // An explicit saved view owns its identity and revision; the legacy Task view remains the
      // move target only when no saved view is selected.
      moveView={moveView}
      onMoveSettled={selectedViewId === null ? legacyView.reload : undefined}
    />
  ) : null

  const currentDirectoryEntry = boardDirectory.data?.find((entry) => entry.id === activeBoardId)
  const headerActions = useBoardHeaderActions({ onArchived: () => router.replace('/boards') })
  const toolbarProps: TasksToolbarProps & { createDisabled?: boolean } = {
    layoutPending: Boolean(activeBoardId && !queryToolbarReady),
    showLenses: false,
    lenses: [],
    activeLens: 'everything',
    onLensChange: () => {},
    view: view === 'kanban' ? 'board' : 'table',
    onViewChange: (next) => writeParams({ view: next === 'board' ? 'kanban' : 'table' }),
    search: searchTerm,
    onSearchChange: (search) => writeParams({ search }),
    searchExpanded: (searchExpanded ?? localSearchExpanded) || Boolean(searchTerm),
    onSearchExpandedChange: onSearchExpandedChange ?? setLocalSearchExpanded,
    filters: { ...DEFAULT_TASKS_URL_STATE, boardId: activeBoardId || null },
    onFiltersChange: (change) => {
      if (!('boardId' in change)) return
      const nextBoardId = change.boardId ?? ''
      const switchesBoard = activeBoardId !== '' && nextBoardId !== activeBoardId
      setPreviewBoardId(nextBoardId)
      if (routeBoardId && nextBoardId !== routeBoardId) {
        const next = new URLSearchParams(searchParams)
        next.delete('savedView')
        next.delete('group')
        next.delete('field')
        next.set(pathname.startsWith('/tasks') ? 'board' : 'boardId', nextBoardId)
        router.push(pathname.startsWith('/boards/query')
          ? `/boards/query?${next}`
          : pathname.startsWith('/tasks') ? `/tasks?${next}` : `/boards/${encodeURIComponent(nextBoardId)}`)
        return
      }
      writeParams({ boardId: nextBoardId,
        ...(switchesBoard ? { fields: withoutBoardLocalFieldParams(selectedFieldParams), savedView: null } : {}),
        ...(switchesBoard && groupParam?.startsWith('board_membership:') ? { group: null } : {}),
      })
    },
    boardOptions: (boardDirectory.data ?? []).map((entry) => ({ id: entry.id, label: entry.name,
      count: entry.itemCount, isTest: entry.isTest,
      isFavorite: boardPreferences.favoriteBoardIds.includes(entry.id),
    })),
    statusOptions: [],
    priorityOptions: [],
    sort: DEFAULT_TASKS_URL_STATE.sort,
    onSortChange: () => {},
    onManageColumns: openStatusColumns,
    manageColumnsBusy: !queryToolbarReady || columnMoveBusy,
    onBoardSettings: () => setSettingsOpen(true),
    onRenameBoard: headerActions.rename,
    onArchiveBoard: (id) => headerActions.archive(id),
    onCreateTask: () => {
      if (entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY) onCreateTask?.()
      else { setCreatePreset(undefined); setCreateRecordOpen(true) }
    },
    createDisabled: !queryToolbarReady || (entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY
      ? !onCreateTask : !primaryType?.entity_type.title_field_id),
    favoriteBusy: boardPreferences.saving || !boardPreferences.ready,
    onToggleFavorite: (id) => boardPreferences.save({ tasks_favorite_board_ids:
      boardPreferences.favoriteBoardIds.includes(id)
        ? boardPreferences.favoriteBoardIds.filter((entry) => entry !== id)
        : [...boardPreferences.favoriteBoardIds, id],
    }),
    recordControls: {
      filterContent: filterEditor,
      filterCount: activeFilter ? 1 : 0,
      filterDisabled: !queryToolbarReady || queryFilterFields.length === 0,
      sortContent: sortContents,
      sortDisabled: !queryToolbarReady || !customSavedQuery,
      displayOpen,
      onDisplayOpenChange: setDisplayOpen,
      createLabel: entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? rootT('tasks.actions.createTask')
        : t('recordCreate.newOf', { type: primaryType?.entity_type.name_singular ?? '' }),
      createShortLabel: entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? undefined : rootT('tasks.actions.createShort'),
      searchLabel: t('searchTitle'),
      displayContent: null,
    },
  }
  const saveViewDisabled = savingView || invalidKanbanSettings ||
    (canEditViewMetrics && invalidViewMetrics) ||
    ((view === 'table' || view === 'list') && (tableListGroupPending || groupInvalid || tableListGroupingSettingsInvalid)) ||
    ((view === 'calendar' || view === 'timeline') && invalidDateSettings) ||
    schema.state.status !== 'read' || schema.state.read.read_state !== 'loaded'
  const displayContent = (
    <div className={formStyles.stack}>
      {view === 'kanban' ? (
        <BoardKanbanGroupPicker state={groupFields} selected={groupParam}
          onChange={(param) => {
            chooseGroup(param)
            const next = groupFields.status === 'ready' ? groupFields.candidates.find((entry) => entry.param === param) : null
            if (next?.groupingMode === 'explode' || param === kanbanSettings.subgroup)
              setKanbanSettingsDraft({ key: queryDraftKey, ...kanbanSettings, subgroup: null })
          }}
          onManageOptions={laneOptionsField && columnSchemaForOptions && activeBoardId
            ? () => setLaneOptionsTarget({ boardId: activeBoardId, field: laneOptionsField,
              schemaVersion: columnSchemaForOptions.entity_type.schema_version }) : undefined}
        />
      ) : (view === 'table' || view === 'list') && groupFields.status === 'ready' ? (
        <div className={formStyles.field}><span className={formStyles.legend}>{t('group.tableList.label')}</span>
          <Select value={groupCandidate?.param ?? '__none__'} onValueChange={(param) => chooseGroup(param === '__none__' ? null : param)}>
            <SelectTrigger size="sm" fill aria-label={t('group.tableList.label')}><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="__none__">{t('group.tableList.none')}</SelectItem>
              {groupFields.candidates.map((entry) => <SelectItem key={entry.param} value={entry.param}>{entry.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      <div className={formStyles.field}><span className={formStyles.legend}>{t('savedView.label')}</span>
        <Select value={selectedViewId ?? '__unsaved__'} onValueChange={(id) => {
          appliedViewKey.current = null
          writeParams({ savedView: id === '__unsaved__' ? null : id })
        }}>
          <SelectTrigger size="sm" fill ref={savedViewsSelectRef} aria-label={t('savedView.label')}><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="__unsaved__">{t('savedView.unsaved')}</SelectItem>
            {visibleSavedViews.map((entry, index) => <SelectItem key={entry.id} value={entry.id}>
              {entry.visibility === 'private' ? t('savedView.private') : t('savedView.shared')}
              {entry.is_default ? ` · ${t('savedView.default')}` : ''}
              {entry.config === null ? ` · ${t('savedView.invalid')}` : ''}
              {` · ${t('savedView.ordinal', { number: index + 1 })}`}
            </SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div className={formStyles.row}>
      <Button size="sm" variant="neutral" disabled={saveViewDisabled} onClick={() => void saveCurrentView(false)}>{t('savedView.saveAsPrivate')}</Button>
      {selectedView ? <>
        <Button size="sm" variant="neutral" disabled={saveViewDisabled} onClick={() => void saveCurrentView(true)}>
          {selectedView.config === null ? t('savedView.replaceInvalid') : t('savedView.save')}
        </Button>
        {selectedView.config !== null ? <Button size="sm" variant="neutral" disabled={savingView} onClick={() => {
          setSavingView(true)
          void setDefaultBoardView(activeBoardId, selectedView.id).then(() => refreshSavedViews(activeBoardId))
            .catch((error: unknown) => setSavedViewError(error instanceof BoardViewsApiRequestError ? error.code ?? 'SERVER' : 'SERVER'))
            .finally(() => setSavingView(false))
        }}>{t('savedView.setDefault')}</Button> : null}
      </> : null}
      </div>
      {selectedView?.config === null ? <p className={formStyles.hint}>{t('savedView.invalidDetail')}</p> : null}
      {invalidKanbanSettings && unsupportedKanbanSetting ? <p className={formStyles.hint}>{t(`group.refusal.${unsupportedKanbanSetting}`)}</p> : null}
      {savedViewError && savedViewError !== 'STALE_SCHEMA' ? <p className={formStyles.hint}>{t('savedView.saveFailed')}</p> : null}
      {activeBoardId ? <>
        <p className={formStyles.hint}>{t('workspace.creationContext', { context: creationContext })}</p>
        {currentBoardSettings?.description ? <p className={formStyles.hint}>{currentBoardSettings.description}</p> : null}
      </> : null}
      {queryDetails}
      {/* Task boards switch layout with the toolbar's layout switch; a host without one keeps this select. */}
      {layoutSwitchOwnsView ? null : (
      <div className={formStyles.field}><span className={formStyles.legend}>{t('view.label')}</span>
        <Select value={view} onValueChange={(next) => writeParams({ view: next as TaskQueryPreviewView })}>
          <SelectTrigger size="sm" fill aria-label={t('view.label')}><SelectValue /></SelectTrigger>
          <SelectContent>{(['table', 'list', 'kanban', 'calendar', 'timeline'] as const).map((next) =>
            <SelectItem key={next} value={next}>{t(`view.${next}`)}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      )}
<section
          aria-label={t('workspace.display')}
          className={queryToolbarStyles.displayPanel}
        >
          <div className={queryToolbarStyles.displaySections}>
            {activeBoardId &&
            entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY &&
            !taskCards &&
            (view === 'table' || view === 'list') &&
            queryFilterFields.length > 0 ? (
              filterEditor
            ) : null}
            {(view === 'calendar' || view === 'timeline') && dateViewConfig ? (
              <fieldset className={formStyles.group}>
                <legend>{dateT('settings')}</legend>
                {relationGroupOptions.length > 0 ? (
                  <OptionSelect
                    label={dateT('groupByRelation')}
                    value={groupParam ?? ''}
                    onChange={(param) => chooseGroup(param || null)}
                    options={[
                      { value: '', label: dateT('noRelationGrouping') },
                      ...relationGroupOptions.map((field) => ({
                        value: field.param,
                        label: field.name,
                      })),
                    ]}
                  />
                ) : null}
                <OptionSelect
                  label={dateT(view === 'calendar' ? 'dateField' : 'startField')}
                  value={
                    dateViewConfig.kind === 'calendar'
                      ? dateFieldRefKey(dateViewConfig.date_field)
                      : dateFieldRefKey(dateViewConfig.start_field)
                  }
                  onChange={(key) => {
                    const field = dateFieldOptions.find(
                      (candidate) => `${candidate.key}:${candidate.field_type}` === key
                    )
                    if (!field) return
                    const ref: BoardViewFieldRef = {
                      field_key: field.key,
                      field_type: field.field_type as BoardViewFieldRef['field_type'],
                    }
                    const config =
                      dateViewConfig.kind === 'calendar'
                        ? { ...dateViewConfig, date_field: ref }
                        : { ...dateViewConfig, start_field: ref }
                    setDateViewDraft({ key: queryDraftKey, config })
                  }}
                  options={dateFieldOptions.map((field) => ({
                    value: `${field.key}:${field.field_type}`,
                    label: field.name,
                  }))}
                />
                {dateViewConfig.kind === 'calendar' ? (
                  <>
                    <OptionSelect
                      label={dateT('calendarMode')}
                      value={dateViewConfig.mode}
                      onChange={(mode) =>
                        setDateViewDraft({ key: queryDraftKey, config: { ...dateViewConfig, mode } })
                      }
                      options={(['month', 'week', 'agenda'] as const).map((mode) => ({
                        value: mode,
                        label: dateT(`mode.${mode}`),
                      }))}
                    />
                    <Field label={dateT('anchor')}>
                      <Input
                        type="date"
                        size="sm"
                        value={dateViewConfig.anchor_date}
                        onChange={(event) => {
                          if (isCivilDate(event.target.value))
                            setDateViewDraft({
                              key: queryDraftKey,
                              config: { ...dateViewConfig, anchor_date: event.target.value },
                            })
                        }}
                      />
                    </Field>
                  </>
                ) : (
                  <>
                    <OptionSelect
                      label={dateT('endField')}
                      placeholder={dateT('chooseEndField')}
                      value={timelineEndSelectionAvailable ? selectedTimelineEndKey : ''}
                      onChange={(key) => {
                        const field = dateFieldOptions.find(
                          (candidate) => `${candidate.key}:${candidate.field_type}` === key
                        )
                        if (field)
                          setDateViewDraft({
                            key: queryDraftKey,
                            config: {
                              ...dateViewConfig,
                              end_field: {
                                field_key: field.key,
                                field_type: field.field_type as BoardViewFieldRef['field_type'],
                              },
                            },
                          })
                      }}
                      options={timelineEndOptions.map((field) => ({
                        value: `${field.key}:${field.field_type}`,
                        label: field.name,
                      }))}
                    />
                    <OptionSelect<BoardViewTimelineScale>
                      label={dateT('timelineScale')}
                      value={dateViewConfig.scale}
                      onChange={(scale) =>
                        setDateViewDraft({
                          key: queryDraftKey,
                          config: { ...dateViewConfig, scale },
                        })
                      }
                      options={(['day', 'week', 'month', 'quarter'] as const).map((scale) => ({
                        value: scale,
                        label: dateT(`scale.${scale}`),
                      }))}
                    />
                    <div className={formStyles.pair}>
                      <Field label={dateT('rangeStart')}>
                        <Input
                          type="date"
                          size="sm"
                          value={dateViewConfig.range_start}
                          onChange={(event) => {
                            if (isCivilDate(event.target.value))
                              setDateViewDraft({
                                key: queryDraftKey,
                                config: { ...dateViewConfig, range_start: event.target.value },
                              })
                          }}
                        />
                      </Field>
                      <Field label={dateT('rangeEnd')}>
                        <Input
                          type="date"
                          size="sm"
                          value={
                            isCivilDate(dateViewConfig.range_end_exclusive)
                              ? addCivilDays(dateViewConfig.range_end_exclusive, -1)
                              : ''
                          }
                          onChange={(event) => {
                            if (isCivilDate(event.target.value))
                              setDateViewDraft({
                                key: queryDraftKey,
                                config: {
                                  ...dateViewConfig,
                                  range_end_exclusive: addCivilDays(event.target.value, 1),
                                },
                              })
                          }}
                        />
                      </Field>
                    </div>
                  </>
                )}
                <Field label={dateT('timeZone')}>
                  <Input
                    type="text"
                    size="sm"
                    value={dateViewConfig.time_zone}
                    onChange={(event) =>
                      setDateViewDraft({
                        key: queryDraftKey,
                        config: { ...dateViewConfig, time_zone: event.target.value },
                      })
                    }
                    autoComplete="off"
                  />
                </Field>
              </fieldset>
            ) : null}
            {(view === 'calendar' || view === 'timeline') && invalidDateSettings ? (
              <p role="alert" className={formStyles.error}>
                {dateT('invalidSettings')}
              </p>
            ) : null}
            {view === 'kanban' ? (
              <>
                <SegmentedControl
                  label={t('density.label')}
                  semantics="group"
                  size="sm"
                  fullWidth
                  value={density}
                  onValueChange={(option) => writeParams({ density: option as typeof density })}
                  options={(['comfortable', 'compact'] as const).map((option) => ({
                    value: option,
                    label: t(`density.${option}`),
                  }))}
                />
                {groupCandidate ? (
                  <fieldset className={formStyles.group}>
                    <legend>{t('group.savedSettings')}</legend>
                    <OptionSelect
                      label={t('group.subgroup.label')}
                      value={kanbanSettings.subgroup ?? ''}
                      disabled={groupCandidate.groupingMode === 'explode'}
                      onChange={(subgroup) =>
                        setKanbanSettingsDraft({
                          key: queryDraftKey,
                          ...kanbanSettings,
                          subgroup: subgroup || null,
                        })
                      }
                      options={[
                        { value: '', label: t('group.subgroup.none') },
                        ...(groupFields.status === 'ready' ? groupFields.candidates : [])
                          .filter(
                            (candidate) =>
                              candidate.groupingMode === 'single' &&
                              candidate.param !== groupCandidate.param
                          )
                          .map((candidate) => ({ value: candidate.param, label: candidate.name })),
                      ]}
                    />
                    <OptionSelect<BoardQueryGroupOrder>
                      label={t('group.order.label')}
                      value={kanbanSettings.groupOrder}
                      onChange={(groupOrder) =>
                        setKanbanSettingsDraft({
                          key: queryDraftKey,
                          ...kanbanSettings,
                          groupOrder,
                          groupMetricKey:
                            groupOrder === 'metric'
                              ? (kanbanSettings.groupMetricKey ??
                                kanbanSettings.metrics[0]?.key ??
                                null)
                              : null,
                        })
                      }
                      options={(['option', 'alphabetical', 'count', 'metric'] as const).map(
                        (order) => ({
                          value: order,
                          label: t(`group.order.${order}`),
                          disabled:
                            (order === 'option' && !supportsOptionGroupOrder) ||
                            (order === 'metric' && kanbanSettings.metrics.length === 0),
                        })
                      )}
                    />
                    {kanbanSettings.groupOrder === 'metric' ? (
                      <OptionSelect
                        label={t('group.order.metricKey')}
                        value={kanbanSettings.groupMetricKey ?? ''}
                        onChange={(metricKey) =>
                          setKanbanSettingsDraft({
                            key: queryDraftKey,
                            ...kanbanSettings,
                            groupMetricKey: metricKey || null,
                          })
                        }
                        options={kanbanSettings.metrics.map((metric) => ({
                          value: metric.key,
                          label: metric.label,
                        }))}
                      />
                    ) : null}
                    <div className={formStyles.check}>
                      <Checkbox
                        id={`${queryDraftKey}-show-empty`}
                        size="sm"
                        checked={kanbanSettings.showEmptyGroups}
                        disabled={
                          !['select', 'status', 'checkbox'].includes(groupCandidate.fieldType)
                        }
                        onCheckedChange={(checked) =>
                          setKanbanSettingsDraft({
                            key: queryDraftKey,
                            ...kanbanSettings,
                            showEmptyGroups: checked === true,
                          })
                        }
                      />
                      <Label htmlFor={`${queryDraftKey}-show-empty`}>{t('group.showEmpty')}</Label>
                    </div>
                    {kanbanSettings.hiddenGroupKeys.length > 0 ? (
                      <div className={formStyles.field}>
                        <p className={formStyles.hint}>{t('group.hiddenLanes.label')}</p>
                        <div className={formStyles.row}>
                          {kanbanSettings.hiddenGroupKeys.map((key) => {
                            const label = boardKanbanLaneLabel(groupCandidate, key, rootT)
                            return (
                              <Button
                                key={key}
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => updateHiddenGroup(key, false)}
                              >
                                {t('group.hiddenLanes.show', { lane: label })}
                              </Button>
                            )
                          })}
                        </div>
                      </div>
                    ) : null}
                  </fieldset>
                ) : null}
              </>
            ) : null}
            {canEditViewMetrics ? (
              <fieldset className={formStyles.group}>
                <legend>{t('group.metrics.label')}</legend>
                {kanbanSettings.metrics.map((metric, index) => {
                  const number = index + 1
                  const fieldsForOperation = metricFields.filter((candidate) =>
                    metricFieldSupportsOperation(metric.operation, candidate.field.field_type)
                  )
                  const operations = BOARD_VIEW_METRIC_OPERATIONS.filter(
                    (operation) =>
                      operation === 'count_all' ||
                      metricFields.some((candidate) =>
                        metricFieldSupportsOperation(operation, candidate.field.field_type)
                      )
                  )
                  return (
                    <div key={metric.key} className={queryToolbarStyles.displayMetricRow}>
                      <Field
                        label={t('group.metrics.labelInput', { number })}
                        invalid={metric.label.trim().length === 0}
                      >
                        <Input
                          type="text"
                          size="sm"
                          maxLength={120}
                          value={metric.label}
                          onChange={(event) =>
                            updateViewMetrics(
                              kanbanSettings.metrics.map((entry) =>
                                entry.key === metric.key
                                  ? { ...entry, label: event.target.value }
                                  : entry
                              )
                            )
                          }
                        />
                      </Field>
                      <OptionSelect<BoardViewMetric['operation']>
                        label={t('group.metrics.operationInput', { number })}
                        value={metric.operation}
                        onChange={(operation) => {
                          const compatibleFields = metricFields.filter((candidate) =>
                            metricFieldSupportsOperation(operation, candidate.field.field_type)
                          )
                          const selectedField: BoardViewMetric['field'] =
                            operation === 'count_all'
                              ? null
                              : (compatibleFields.find(
                                  (candidate) =>
                                    candidate.field.field_key === metric.field?.field_key &&
                                    candidate.field.field_type === metric.field?.field_type
                                )?.field ??
                                compatibleFields[0]?.field ??
                                null)
                          if (operation !== 'count_all' && !selectedField) return
                          updateViewMetrics(
                            kanbanSettings.metrics.map((entry) =>
                              entry.key === metric.key
                                ? { ...entry, operation, field: selectedField }
                                : entry
                            )
                          )
                        }}
                        options={operations.map((operation) => ({
                          value: operation,
                          label: t(`group.metrics.operations.${operation}`),
                        }))}
                      />
                      {metric.operation !== 'count_all' ? (
                        <OptionSelect
                          label={t('group.metrics.fieldInput', { number })}
                          value={
                            metric.field
                              ? `${metric.field.field_key}:${metric.field.field_type}`
                              : ''
                          }
                          onChange={(key) => {
                            const field = fieldsForOperation.find(
                              (candidate) =>
                                `${candidate.field.field_key}:${candidate.field.field_type}` === key
                            )?.field
                            if (!field) return
                            updateViewMetrics(
                              kanbanSettings.metrics.map((entry) =>
                                entry.key === metric.key ? { ...entry, field } : entry
                              )
                            )
                          }}
                          options={fieldsForOperation.map((candidate) => ({
                            value: `${candidate.field.field_key}:${candidate.field.field_type}`,
                            label: candidate.name,
                          }))}
                        />
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="neutral"
                        aria-label={t('group.metrics.remove', { metric: metric.label })}
                        onClick={() => {
                          const metrics = kanbanSettings.metrics.filter(
                            (entry) => entry.key !== metric.key
                          )
                          const removesOrderMetric = kanbanSettings.groupMetricKey === metric.key
                          setKanbanSettingsDraft({
                            key: queryDraftKey,
                            ...kanbanSettings,
                            metrics,
                            ...(removesOrderMetric
                              ? { groupMetricKey: null, groupOrder: 'alphabetical' as const }
                              : {}),
                          })
                        }}
                      >
                        {t('group.metrics.removeButton')}
                      </Button>
                    </div>
                  )
                })}
                <Button
                  type="button"
                  size="sm"
                  variant="neutral"
                  disabled={kanbanSettings.metrics.length >= 6}
                  onClick={() => {
                    const number = kanbanSettings.metrics.length + 1
                    updateViewMetrics([
                      ...kanbanSettings.metrics,
                      {
                        key: nextKanbanMetricKey(),
                        operation: 'count_all',
                        field: null,
                        filter: null,
                        label: t('group.metrics.newMetric', { number }),
                        format: null,
                        placement: 'header',
                      },
                    ])
                  }}
                >
                  {t('group.metrics.add')}
                </Button>
              </fieldset>
            ) : null}
          </div>
          {activeBoardId && entityTypeKey ? (
            <div ref={fieldPickerRef} tabIndex={-1}>
              <BoardQueryFieldPicker
                embedded
                boardId={activeBoardId}
                queryEntityTypeKey={entityTypeKey ?? TASK_QUERY_ENTITY_TYPE_KEY}
                selected={effectiveFieldParams}
                schema={schema}
                onChange={(fields) => writeParams({ fields })}
              />
            </div>
          ) : null}
        </section>
    </div>
  )
  toolbarProps.recordControls!.displayContent = displayContent
  const overlays = (
    <>
      {activeBoardId && settingsOpen ? (
        <BoardSettingsPanel
          boardId={activeBoardId}
          primaryTypeName={primaryType?.entity_type.name_plural ?? null}
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          onManageFields={() => {
            setDisplayOpen(true)
            requestAnimationFrame(() => {
              fieldPickerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
              fieldPickerRef.current?.focus({ preventScroll: true })
            })
          }}
          onScopesChanged={() => setScopeRevision((revision) => revision + 1)}
          onArchived={() => router.replace('/boards')}
        />
      ) : null}

      {activeBoardId &&
      primaryType?.entity_type.entity_kind === 'custom' &&
      primaryType.entity_type.title_field_id ? (
        <>
          <BoardRecordCreateDialog
            boardId={activeBoardId}
            entityType={primaryType.entity_type}
            fields={primaryType.fields}
            open={createRecordOpen}
            onOpenChange={setCreateRecordOpen}
            presetDrafts={createPreset}
            onCreated={(recordId) => {
              router.push(
                `/boards/${encodeURIComponent(activeBoardId)}/records/${encodeURIComponent(recordId)}`
              )
            }}
          />
        </>
      ) : null}

      {laneOptionsTarget ? (
        <BoardFieldAuthoringDialog
          {...(laneOptionsTarget.field.scope === 'object' && entityTypeKey
            ? { objectTypeKey: entityTypeKey }
            : { boardId: laneOptionsTarget.boardId })}
          entityTypeId={laneOptionsTarget.field.entity_type_id}
          field={laneOptionsTarget.field}
          schemaVersion={laneOptionsTarget.schemaVersion}
          columnStatus
          open
          onOpenChange={(open) => {
            if (!open) {
              setLaneOptionsTarget(null)
              if (!columnFieldSaved.current) onColumnsManagerCancel?.()
              columnFieldSaved.current = false
            }
          }}
          onSaved={async (result) => {
            columnFieldSaved.current = true
            setLaneOptionsTarget(null)
            schema.reload()
            if (
              selectedView?.config?.view_type === 'kanban' &&
              selectedView.config.grouping?.group_by.field_key === laneOptionsTarget.field.key
            ) {
              try {
                const saved = await saveBoardView(
                  activeBoardId,
                  selectedView.id,
                  selectedView.version,
                  { ...selectedView.config, schema_version: result.entity_type.schema_version }
                )
                setSavedViews((current) =>
                  current?.boardId === activeBoardId
                    ? {
                        ...current,
                        entries: current.entries.map((entry) =>
                          entry.id === saved.id ? saved : entry
                        ),
                      }
                    : current
                )
                setSavedViewError(null)
                if (taskCards) onColumnsSaved?.(saved)
              } catch {
                setSavedViewError('SERVER')
              }
            }
          }}
        />
      ) : null}
      {taskCards && activeBoardId && primaryType ? (
        <BoardFieldAuthoringDialog
          boardId={activeBoardId}
          entityTypeId={primaryType.entity_type.id}
          schemaVersion={primaryType.entity_type.schema_version}
          initialScope="board_membership"
          columnStatus
          nativeTaskStatusSeed={nativeTaskStatusSeed}
          open={columnFieldOpen}
          onOpenChange={(open) => {
            setColumnFieldOpen(open)
            if (!open) {
              if (!columnFieldSaved.current) onColumnsManagerCancel?.()
              columnFieldSaved.current = false
            }
          }}
          onSaved={(_result, field) => {
            if (field && nativeTaskStatusSeed) {
              pendingNativeStatusView.current = field.id
              onNativeStatusColumnsCopied?.(field.id)
            }
            columnFieldSaved.current = true
            setColumnFieldOpen(false)
            schema.reload()
            if (field) {
              chooseGroup(`board_membership:${field.id}`)
              setKanbanSettingsDraft({
                key: queryDraftKey,
                ...kanbanSettings,
                groupOrder: 'option',
                showEmptyGroups: true,
                subgroup: null,
                hiddenGroupKeys: [],
              })
            }
          }}
        />
      ) : null}

    </>
  )
  const content = columnsEditorOnly ? null : (
    <>
{activeBoardId && !currentBinding && boardReadFailed !== activeBoardId ? null : activeBoardId && boardReadFailed === activeBoardId ? (
        inlineStatus(<Alert tone="danger" icon="status.danger" description={t('boardUnavailable')} />)
      ) : currentBinding?.primaryEntityTypeId &&
        (schema.state.status === 'loading' || schema.state.status === 'idle') ? null : currentBinding?.primaryEntityTypeId &&
        schema.state.status === 'read' &&
        schema.state.read.read_state !== 'loaded' ? (
        disclosure(<div className={queryToolbarStyles.disclosure}>
          {schema.state.read.disclosure_lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>)
      ) : currentBinding?.primaryEntityTypeId && schema.state.status === 'failed' ? (
        inlineStatus(<Alert tone="danger" icon="status.danger" description={t('primaryTypeUnavailable')} />)
      ) : activeBoardId && entityTypeKey === null ? (
        inlineStatus(<Alert tone="danger" icon="status.danger" description={t('primaryTypeUnavailable')} />)
      ) : entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY && !effectiveProjection ? (
        inlineStatus(<Alert tone="danger" icon="status.danger" description={t('primaryTypeUnavailable')} />)
      ) : projectionRequest.state === 'invalid' ? (
        inlineStatus(<Alert tone="danger" icon="status.danger" description={t('projection.fieldsInvalid')} />)
      ) : activeBoardId && (view === 'calendar' || view === 'timeline') && invalidDateSettings ? (
        displayOpen ? null : (
          inlineStatus(
            <Alert tone="warning" icon="status.warning" description={dateT('invalidSettings')} />
          )
        )
      ) : activeBoardId &&
        (view === 'calendar' || view === 'timeline') &&
        entityTypeKey &&
        dateViewConfig ? (
        <BoardDateView
          key={`${activeBoardId}:${selectedView?.id ?? 'preview'}:${view}:${scopeRevision}`}
          boardId={activeBoardId}
          entityTypeKey={entityTypeKey}
          mode={view}
          anchor={
            dateViewConfig.kind === 'calendar'
              ? dateViewConfig.anchor_date
              : dateViewConfig.range_start
          }
          onAnchorChange={(anchor) => {
            if (dateViewConfig.kind === 'calendar') {
              setDateViewDraft({
                key: queryDraftKey,
                config: { ...dateViewConfig, anchor_date: anchor },
              })
            } else {
              const length =
                Date.parse(`${dateViewConfig.range_end_exclusive}T00:00:00.000Z`) -
                Date.parse(`${dateViewConfig.range_start}T00:00:00.000Z`)
              setDateViewDraft({
                key: queryDraftKey,
                config: {
                  ...dateViewConfig,
                  range_start: anchor,
                  range_end_exclusive: new Date(Date.parse(`${anchor}T00:00:00.000Z`) + length)
                    .toISOString()
                    .slice(0, 10),
                },
              })
            }
          }}
          timeZone={dateViewConfig.time_zone}
          dateField={dateViewFields.dateField ?? undefined}
          startField={dateViewFields.startField ?? undefined}
          endField={dateViewFields.endField ?? undefined}
          calendarMode={dateViewConfig.kind === 'calendar' ? dateViewConfig.mode : undefined}
          rangeEndExclusive={
            dateViewConfig.kind === 'timeline' ? dateViewConfig.range_end_exclusive : undefined
          }
          timelineScale={dateViewConfig.kind === 'timeline' ? dateViewConfig.scale : undefined}
          onTimelineRangeChange={(start, endExclusive) => {
            if (dateViewConfig.kind === 'timeline') {
              setDateViewDraft({
                key: queryDraftKey,
                config: {
                  ...dateViewConfig,
                  range_start: start,
                  range_end_exclusive: endExclusive,
                },
              })
            }
          }}
          titleField={dateTitleField}
          relationGrouping={relationGroupingField}
          savedQuery={customSavedQuery}
          metrics={dateViewMetrics ?? []}
          schema={schema.state}
          optionCatalog={optionCatalog}
        />
      ) : activeBoardId && view === 'kanban' ? (
        kanban
      ) : activeBoardId && tableListGroupPending ? (
        groupFields.status === 'failed' ? (
          inlineStatus(<Alert tone="danger" icon="status.danger" description={t('group.tableList.failed')} />)
        ) : groupFields.status === 'disclosed' ? (
          disclosure(<div className={queryToolbarStyles.disclosure}>
            {groupFields.lines.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>)
        ) : (
          inlineStatus(<p className={formStyles.hint} role="status">
            {t('group.tableList.loading')}
          </p>)
        )
      ) : activeBoardId &&
        (view === 'table' || view === 'list') &&
        (groupInvalid || tableListGroupingSettingsInvalid) ? (
        inlineStatus(<Alert tone="danger" icon="status.danger" description={tableListUnsupportedGroupOrder
            ? t('group.refusal.OPTION_ORDER_UNSUPPORTED')
            : tableListGroupingSettingsInvalid && unsupportedKanbanSetting
              ? t(`group.refusal.${unsupportedKanbanSetting}`)
              : t('group.invalid')} />)
      ) : activeBoardId ? (
        <TaskQueryTable
          key={`${queryDraftKey}:${scopeRevision}:${headerSortRevision}`}
          boardId={activeBoardId}
          entityTypeKey={entityTypeKey ?? TASK_QUERY_ENTITY_TYPE_KEY}
          view={view === 'list' ? 'list' : 'table'}
          optionCatalog={optionCatalog}
          schema={schema.state}
          projection={tableListProjection}
          grouping={tableListGrouping}
          metrics={dateViewMetrics ?? []}
          savedMetrics={selectedView?.config?.view_type === view ? selectedView.config.metrics : []}
          savedQuery={customSavedQuery}
          savedColumnLayout={
            columnLayoutDraft?.key === queryDraftKey
              ? columnLayoutDraft.layout
              : selectedView?.config?.column_layout
          }
          initialSorting={savedHeaderSorting}
          onQueryChange={handleQueryChange}
          onColumnLayoutChange={handleColumnLayoutChange}
        />
      ) : (
        <p className={formStyles.hint}>{t('enterBoard')}</p>
      )}
    </>
  )
  return {
    activeBoardId,
    entityTypeKey,
    heading: currentDirectoryEntry?.name ?? currentBoardSettings?.name ?? t('workspace.board'),
    ready: queryToolbarReady,
    toolbarProps,
    content,
    contentKind: view === 'kanban' ? 'board' as const
      : view === 'calendar' || view === 'timeline' ? 'date' as const : 'table' as const,
    overlays,
  }
}
