'use client'

import { type OnChangeFn, type SortingState, functionalUpdate } from '@tanstack/react-table'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Badge, Button, Input, SaraIcon, StatusBadge } from '@/design-system'
import { useLocale, useTranslations } from 'next-intl'
import type {
  BoardQuery,
  BoardQueryFilter,
  BoardQueryGrouping,
  BoardQueryMetric,
  BoardQueryMetricResult,
  BoardQueryProjectedField,
  BoardQueryProjection,
  BoardQueryResultResponse,
  BoardQueryResultRead,
  BoardQuerySort,
  BoardViewColumn,
  BoardViewMetric,
  BoardViewQuery,
} from '@sara/contracts'
import {
  isTaskPriorityKey,
  taskPriorityMark,
  taskPriorityTranslationKey,
} from '@/features/tasks/model/priority'
import { BoardQueryApiRequestError, runBoardQuery } from '@/lib/api/board-query'
import { TaskRowsSkeleton } from '@/features/tasks/panes/board/BoardLoadingSkeleton'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import { resolveClientTimezone } from '@/lib/locale-cookie'
import {
  BoardTable,
  type BoardTableColumnLayout,
  type BoardTableColumnLayoutLabels,
  type BoardTableEditing,
} from './BoardTable'
import { BoardList } from './BoardList'
import { legacyTaskQueryToListPresentation } from './TaskQueryBoardListAdapter'
import { type BoardCellFailureAnnouncementKind, useBoardCellEdits } from './useBoardCellEdits'
import { BoardOptionValue } from './BoardOptionValue'
import {
  runtimeColumnLayoutFromSavedConfig,
  savedColumnLayoutFromRuntime,
} from './boardSavedViewAdapter'
import {
  type RecordDetailEditing,
  RecordDetailPanel,
  type RecordDetailSubject,
  recordDetailSubjectOf,
  taskDetailHref,
} from './RecordDetailPanel'
import type { BoardEntitySchemaState } from './useBoardEntitySchema'
import { type BoardFieldOptionCatalog, EMPTY_BOARD_FIELD_OPTION_CATALOG } from './boardFieldOptions'
import { OptionSelect } from './OptionSelect'
import styles from './TaskQueryTable.module.css'
import views from './BoardViews.module.css'
import {
  type BoardPresentationColumn,
  type BoardPresentationRow,
  formatBoardNumber,
} from './boardPresentation'
import { buildKanbanModel, isKanbanBuildError } from './boardKanbanModel'
import type { BoardSelectionConfig } from './boardSelection'
import {
  type BoardProjectionColumnOptions,
  type BoardProjectionPresentation,
  BoardQueryProjectionAdapterError,
  formatBoardComputedCell,
  isBoardProjectedOptionFieldType,
  isProjectedBoardQueryResult,
  projectedResultToPresentation,
  sortingStateToBoardQuerySort,
} from './boardQueryProjectionAdapter'

/**
 * BRD4 Query Engine (Phase 4) — the first Table/List web consumer of `POST /api/boards/:boardId/query`.
 *
 * `task`-scoped, using the shared Board Table/List presentation renderers. Sorting is
 * **server-driven**: every filter and sort this component sends is built as a `BoardQuery` AST and
 * handed unchanged to `runBoardQuery` — there is no client-side row filter or row sorting.
 *
 * Pagination is keyset (`has_more` / `next_cursor`), matching `BOARD_QUERY_PAGINATION_CONTRACT` in
 * `BoardQueryCompiler.ts` — there is no page-number/total-count UI here because the compiler does
 * not compute one (see that contract's own docblock for why).
 *
 * This component sits behind the same `SARA_BOARD_ENTITY_SCHEMA_MODE` rollout flag the route
 * enforces server-side. It does not re-check the flag itself: it renders whatever
 * `read_state`/`storage_state`/`content_state` the envelope reports, honestly, the same
 * disclosure-first contract every other BRD3/BRD4 surface in this codebase already follows. Today,
 * with the flag pinned to `legacy` everywhere, that means every render shows the "not loaded"
 * disclosure rather than a table — which is the correct behaviour for inert, flagged-off code, not
 * a bug in this component.
 */

export interface TaskQueryRow {
  readonly id: string
  readonly title?: string | null
  readonly status?: string | null
  readonly priority?: string | null
  readonly due_date?: string | null
}

/** The entity type every query from this view is scoped to. */
export const TASK_QUERY_ENTITY_TYPE_KEY = 'task'

/** The native `task` field kinds this view sorts and filters by. Not every native field needs a
 * column here — this is a first Table/List consumer, not the whole adapter surface. */
const SORTABLE_FIELDS: Record<string, BoardQuerySort['field_type']> = {
  title: 'text',
  status: 'text',
  priority: 'text',
  due_date: 'datetime',
}

const STATUS_OPTIONS = ['all', 'todo', 'in_progress', 'review', 'done'] as const
type StatusFilterValue = (typeof STATUS_OPTIONS)[number]
const EMPTY_SORTING: SortingState = []
/** One identity for "no saved layout", so the derived table layout stays memoised. */
const EMPTY_COLUMN_LAYOUT: readonly BoardViewColumn[] = []

function asRow(value: Record<string, unknown>): TaskQueryRow {
  const pick = (key: string): string | null =>
    typeof value[key] === 'string' ? (value[key] as string) : null
  return {
    id: String(value.id ?? ''),
    title: pick('title'),
    status: pick('status'),
    priority: pick('priority'),
    due_date: pick('due_date'),
  }
}

/**
 * Builds the one `BoardQuery` this component ever sends — the sole query-building contract.
 *
 * With a `projection`, the sort is the one already translated from the echoed `fields` of the last
 * projected response (`sortingStateToBoardQuerySort`); without one, the legacy native-key mapping
 * below applies unchanged and the request carries no `projection` at all.
 */
function buildQuery(
  boardId: string,
  entityTypeKey: string,
  search: string,
  status: StatusFilterValue,
  sorting: SortingState,
  projection: BoardQueryProjection | undefined,
  projectedSort: readonly BoardQuerySort[],
  savedQuery?: BoardViewQuery,
  sortWasEdited = false,
  grouping?: BoardQueryGrouping
): BoardQuery {
  const parts: BoardQueryFilter[] = []
  const trimmedSearch = search.trim()
  if (entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY && trimmedSearch) {
    parts.push({
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'contains',
      value: trimmedSearch,
    })
  }
  if (entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY && status !== 'all') {
    parts.push({
      kind: 'condition',
      field_key: 'status',
      field_type: 'text',
      operator: 'eq',
      value: status,
    })
  }
  const localFilter: BoardQueryFilter | null =
    parts.length === 0
      ? null
      : parts.length === 1
        ? parts[0]
        : { kind: 'group', operator: 'and', filters: parts }
  const filter: BoardQueryFilter | null =
    savedQuery?.filter && localFilter
      ? { kind: 'group', operator: 'and', filters: [savedQuery.filter, localFilter] }
      : (savedQuery?.filter ?? localFilter)

  if (projection) {
    return {
      scope: { entity_type_key: entityTypeKey, board_id: boardId },
      filter,
      sort: sortWasEdited ? projectedSort : (savedQuery?.sort ?? projectedSort),
      projection,
      ...(grouping ? { grouping } : {}),
    }
  }

  const sort: BoardQuerySort[] = sorting
    .filter((entry) => entry.id in SORTABLE_FIELDS)
    .map((entry) => ({
      field_key: entry.id,
      field_type: SORTABLE_FIELDS[entry.id],
      direction: entry.desc ? 'desc' : 'asc',
      nulls: null,
    }))

  return {
    scope: { entity_type_key: entityTypeKey, board_id: boardId },
    filter,
    sort: sortWasEdited ? sort : (savedQuery?.sort ?? sort),
    ...(grouping ? { grouping } : {}),
  }
}

export interface TaskQueryTableProps {
  readonly boardId: string
  /** The authenticated Board primary type key resolved from its canonical Board and schema reads. */
  readonly entityTypeKey?: string
  readonly view?: 'table' | 'list'
  readonly pageSize?: number
  /** Runtime field refs to project. Absent keeps the legacy loose Task rows request unchanged. */
  readonly projection?: BoardQueryProjection
  /** Runtime metric descriptors resolved from the selected saved view and the current schema. */
  readonly metrics?: readonly BoardQueryMetric[]
  /** Saved labels for the selected view's metric descriptors. */
  readonly savedMetrics?: readonly BoardViewMetric[]
  /** The portable query reloaded from the canonical saved-view contract. */
  readonly savedQuery?: BoardViewQuery
  /** Authenticated query grouping selected by the Board view. */
  readonly grouping?: BoardQueryGrouping
  readonly initialSorting?: SortingState
  readonly onQueryChange?: (query: BoardViewQuery) => void
  readonly savedColumnLayout?: readonly BoardViewColumn[]
  readonly onColumnLayoutChange?: (layout: BoardViewColumn[]) => void
  /** Option labels and required flags from the screen's schema read, for option-backed cells. */
  readonly optionCatalog?: BoardFieldOptionCatalog
  /** The screen's schema read. With it, each projected row offers "Open" (record detail). */
  readonly schema?: BoardEntitySchemaState
}

/** A translated sort, kept with the runtime field id its column was keyed by. */
interface ProjectedSortEntry {
  readonly fieldId: string
  readonly sort: BoardQuerySort
}

type ProjectedView =
  | { readonly state: 'none' }
  | { readonly state: 'invalid' }
  | {
      readonly state: 'ready'
      readonly presentation: BoardProjectionPresentation
      readonly fields: readonly BoardQueryProjectedField[]
    }

interface QueryGroupSection {
  readonly key: string | null
  readonly populationCount: string
  readonly results: readonly BoardQueryMetricResult[]
  readonly rows: readonly BoardPresentationRow[]
  readonly subgroups?: readonly QueryGroupSection[]
}

type TableListGroupingView =
  | { readonly state: 'none' }
  | { readonly state: 'invalid' }
  | {
      readonly state: 'ready'
      readonly sections: readonly QueryGroupSection[]
      readonly unplacedRows: readonly BoardPresentationRow[]
      readonly groupsAreAdditive: boolean
      readonly groupTotal: string | null
      readonly hiddenGroupCount: string | null
      readonly groupsHasMore: boolean
    }

function sameFieldRef(
  left: { readonly scope: string; readonly field_id: string },
  right: { readonly scope: string; readonly field_id: string }
): boolean {
  return left.scope === right.scope && left.field_id === right.field_id
}

function queryGroupsFromResponse(
  data: BoardQueryResultResponse | null | undefined,
  presentation: BoardProjectionPresentation | null,
  legacyRows: readonly BoardPresentationRow[],
  grouping: BoardQueryGrouping | undefined,
  projectionOptions: BoardProjectionColumnOptions
): TableListGroupingView {
  if (!grouping) return { state: 'none' }
  const metrics = data?.metrics
  if (
    !metrics?.grouping ||
    !sameFieldRef(metrics.grouping.field, grouping.field) ||
    metrics.grouping.mode !== grouping.mode
  ) {
    return { state: 'invalid' }
  }

  if (data && isProjectedBoardQueryResult(data)) {
    if (!presentation) return { state: 'invalid' }
    try {
      const model = buildKanbanModel(
        data,
        grouping.field,
        projectionOptions,
        grouping.subgroup?.field
      )
      const rowsById = new Map(presentation.rows.map((row) => [row.object_ref_id, row]))
      const section = (
        key: string | null,
        populationCount: string,
        results: readonly BoardQueryMetricResult[],
        objectRefIds: readonly string[],
        subgroups?: readonly QueryGroupSection[]
      ): QueryGroupSection => ({
        key,
        populationCount,
        results,
        rows: objectRefIds.flatMap((id) => {
          const row = rowsById.get(id)
          return row ? [row] : []
        }),
        ...(subgroups ? { subgroups } : {}),
      })
      const sections = model.lanes.map((lane) =>
        section(
          lane.key,
          lane.populationCount,
          lane.results,
          lane.cards.map((card) => card.objectRefId),
          lane.subgroups?.map((subgroup) =>
            section(
              subgroup.key,
              subgroup.populationCount,
              subgroup.results,
              subgroup.cards.map((card) => card.objectRefId)
            )
          )
        )
      )
      const placedIds = new Set(
        sections.flatMap((entry) => [
          ...entry.rows.map((row) => row.object_ref_id),
          ...(entry.subgroups ?? []).flatMap((child) => child.rows.map((row) => row.object_ref_id)),
        ])
      )
      const unplacedIds = new Set([
        ...model.unplacedObjectRefIds,
        ...data.rows.map((row) => row.object_ref_id).filter((id) => !placedIds.has(id)),
      ])
      return {
        state: 'ready',
        sections,
        unplacedRows: presentation.rows.filter((row) => unplacedIds.has(row.object_ref_id)),
        groupsAreAdditive: model.groupsAreAdditive,
        groupTotal: model.groupTotal,
        hiddenGroupCount: model.hiddenGroupCount,
        groupsHasMore: model.groupsHasMore,
      }
    } catch (error) {
      if (isKanbanBuildError(error)) return { state: 'invalid' }
      throw error
    }
  }

  if (
    grouping.subgroup ||
    !['status', 'priority'].includes(metrics.grouping.field_key) ||
    !['status', 'text'].includes(metrics.grouping.field_type)
  ) {
    return { state: 'invalid' }
  }
  const rowsByKey = new Map<string | null, BoardPresentationRow[]>()
  for (const row of legacyRows) {
    const value = row.cells[metrics.grouping.field_key]
    if (value !== null && typeof value !== 'string') return { state: 'invalid' }
    const key = value === '' || value === undefined ? null : value
    const bucket = rowsByKey.get(key) ?? []
    bucket.push(row)
    rowsByKey.set(key, bucket)
  }
  const sections = metrics.groups.map((group) => ({
    key: group.key,
    populationCount: group.population_count,
    results: group.results,
    rows: rowsByKey.get(group.key) ?? [],
  }))
  const listedKeys = new Set(metrics.groups.map((group) => group.key))
  return {
    state: 'ready',
    sections,
    unplacedRows: legacyRows.filter((row) => {
      const value = row.cells[metrics.grouping!.field_key]
      const key = typeof value === 'string' && value !== '' ? value : null
      return !listedKeys.has(key)
    }),
    groupsAreAdditive: metrics.groups_are_additive,
    groupTotal: metrics.group_total,
    hiddenGroupCount: metrics.hidden_group_count,
    groupsHasMore: metrics.groups_has_more,
  }
}

/** The task list's own row shape while a page loads, so the frames before it and this one look the same. */
function QueryLoading({ label }: { readonly label: string }) {
  return (
    <div role="status">
      <span className="sr-only">{label}</span>
      <TaskRowsSkeleton />
    </div>
  )
}

export function TaskQueryTable({
  boardId,
  entityTypeKey = TASK_QUERY_ENTITY_TYPE_KEY,
  view = 'table',
  pageSize = 50,
  projection,
  grouping,
  metrics,
  savedMetrics,
  savedQuery,
  initialSorting = EMPTY_SORTING,
  onQueryChange,
  savedColumnLayout = EMPTY_COLUMN_LAYOUT,
  onColumnLayoutChange,
  optionCatalog = EMPTY_BOARD_FIELD_OPTION_CATALOG,
  schema,
}: TaskQueryTableProps) {
  const router = useRouter()
  const tDetail = useTranslations('boards.detail')
  const tRoot = useTranslations()
  const [openSubject, setOpenSubject] = useState<RecordDetailSubject | null>(null)
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const t = useTranslations('boards.query')
  const tDateView = useTranslations('boards.dateView')
  const tKanban = useTranslations('boards.kanban')
  const tSelection = useTranslations('boards.query.selection')
  const tQueryGroup = useTranslations('boards.query.group')
  const renderTaskStatus = useCallback(
    (value: unknown): ReactNode =>
      typeof value === 'string' ? (
        <StatusBadge
          size="xs"
          status={value}
          translate={(translationKey) => tRoot(translationKey)}
        />
      ) : (
        <span className={views.muted}>—</span>
      ),
    [tRoot]
  )
  const renderTaskPriority = useCallback(
    (value: unknown): ReactNode => {
      if (!isTaskPriorityKey(value)) return <span className={views.muted}>—</span>
      const mark = taskPriorityMark(value)
      return (
        <Badge size="xs" tone="neutral">
          {mark !== 'none' ? (
            <span aria-hidden="true" className={styles.priorityMark} data-mark={mark} />
          ) : null}
          {tRoot(taskPriorityTranslationKey(value))}
        </Badge>
      )
    },
    [tRoot]
  )
  const nativeTaskColumns = useMemo(() => {
    if (
      entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY ||
      schema?.status !== 'read' ||
      schema.read.read_state !== 'loaded'
    ) {
      return new Map<string, string>()
    }
    const taskType = schema.read.data.entity_types.find(
      (entry) => entry.entity_type.key === TASK_QUERY_ENTITY_TYPE_KEY
    )
    return new Map(
      (taskType?.fields ?? [])
        .filter((field) => field.is_system && field.native_column !== null)
        .map((field) => [field.id, field.native_column] as const)
    )
  }, [entityTypeKey, schema])
  const columnLayoutLabels = useMemo<BoardTableColumnLayoutLabels>(
    () => ({
      title: t('layout.title'),
      show: (column) => t('layout.show', { column }),
      hide: (column) => t('layout.hide', { column }),
      moveEarlier: (column) => t('layout.moveEarlier', { column }),
      moveLater: (column) => t('layout.moveLater', { column }),
      moveEarlierButton: t('layout.moveEarlierButton'),
      moveLaterButton: t('layout.moveLaterButton'),
      width: (column) => t('layout.width', { column }),
      pin: (column) => t('layout.pin', { column }),
      pinNone: t('layout.pinNone'),
      pinLeft: t('layout.pinLeft'),
      pinRight: t('layout.pinRight'),
    }),
    [t]
  )
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<StatusFilterValue>('all')
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])
  const [sorting, setSorting] = useState<SortingState>(initialSorting)
  const [sortWasEdited, setSortWasEdited] = useState(false)
  const [projectedSort, setProjectedSort] = useState<readonly ProjectedSortEntry[]>([])
  const [sortRefused, setSortRefused] = useState(false)
  const initialSortingKey = JSON.stringify(initialSorting)
  useEffect(() => {
    if (sortWasEdited) return
    setSorting((current) =>
      JSON.stringify(current) === initialSortingKey ? current : initialSorting
    )
  }, [initialSorting, initialSortingKey, sortWasEdited])

  // A sort belongs to the Board and the field set it was chosen for. When either changes, drop it
  // during render — not in an effect — so not even one request carries a sort for a field that is
  // no longer projected (Core would order by a hidden field, or refuse a field that is gone).
  const projectionKey = projection
    ? projection.fields.map((field) => `${field.scope}:${field.field_id}`).join(',')
    : ''
  const sortScopeKey = `${boardId}|${entityTypeKey}|${projectionKey}`
  const [sortScope, setSortScope] = useState(sortScopeKey)
  if (sortScope !== sortScopeKey) {
    setSortScope(sortScopeKey)
    setSorting(initialSorting)
    setProjectedSort([])
    setSortWasEdited(false)
    setSortRefused(false)
  }

  // Second guard: only sort entries for a field the current projection requests reach the query.
  const effectiveProjectedSort = useMemo<readonly BoardQuerySort[]>(() => {
    if (!projection) return []
    const requested = new Set(projection.fields.map((field) => field.field_id))
    return projectedSort.filter((entry) => requested.has(entry.fieldId)).map((entry) => entry.sort)
  }, [projection, projectedSort])
  const [cursorHistory, setCursorHistory] = useState<(string | null)[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [envelope, setEnvelope] = useState<BoardQueryResultRead | null>(null)
  const [loading, setLoading] = useState(false)
  const [transportError, setTransportError] = useState<string | null>(null)
  const [transportErrorCode, setTransportErrorCode] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  const query = useMemo(() => {
    const baseQuery = buildQuery(
      boardId,
      entityTypeKey,
      search,
      status,
      sorting,
      projection,
      effectiveProjectedSort,
      savedQuery,
      sortWasEdited,
      grouping
    )
    return metrics?.length ? { ...baseQuery, metrics } : baseQuery
  }, [
    boardId,
    entityTypeKey,
    search,
    status,
    sorting,
    projection,
    effectiveProjectedSort,
    savedQuery,
    sortWasEdited,
    grouping,
    metrics,
  ])
  useEffect(() => {
    onQueryChange?.({ scope: query.scope, filter: query.filter, sort: [...query.sort] })
  }, [onQueryChange, query])

  // Any change to what the query asks for invalidates the current cursor — the compiler ties a
  // cursor to the exact query-shape fingerprint it was minted against (`cursor_query_mismatch`), so
  // this view always starts a shape change from page one rather than sending a cursor the route
  // would refuse.
  useEffect(() => {
    setCursor(null)
    setCursorHistory([])
    setTransportError(null)
    setTransportErrorCode(null)
  }, [boardId, entityTypeKey, search, status, sorting, projection, grouping, metrics])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setTransportError(null)
    setTransportErrorCode(null)
    runBoardQuery(boardId, { query, limit: pageSize, cursor })
      .then((result) => {
        if (!cancelled) setEnvelope(result)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setEnvelope(null)
        setTransportError(
          error instanceof BoardQueryApiRequestError ? error.message : t('transportFallback')
        )
        setTransportErrorCode(error instanceof BoardQueryApiRequestError ? error.code : null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [boardId, query, cursor, pageSize, reloadToken, t])

  const rows = useMemo(
    () =>
      envelope?.read_state === 'loaded' &&
      envelope.data &&
      !isProjectedBoardQueryResult(envelope.data)
        ? envelope.data.rows.map(asRow)
        : [],
    [envelope]
  )

  const listPresentation = useMemo(() => {
    const presentation = legacyTaskQueryToListPresentation(
      rows,
      {
        title: t('columns.title'),
        status: t('columns.status'),
        priority: t('columns.priority'),
        dueDate: t('columns.dueDate'),
        untitled: t('untitled'),
        sort: (column) => t('sort', { column }),
        sortedAscending: (column) => t('projection.sortedAscending', { column }),
        sortedDescending: (column) => t('projection.sortedDescending', { column }),
      },
      (value) => formatDisplayDate(locale, value, 'dense', resolveClientTimezone())
    )
    if (entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY) return presentation
    return {
      ...presentation,
      columns: presentation.columns.map((column) =>
        column.key === 'status'
          ? { ...column, renderCell: renderTaskStatus }
          : column.key === 'priority'
            ? { ...column, renderCell: renderTaskPriority }
            : column
      ),
    }
  }, [entityTypeKey, locale, renderTaskPriority, renderTaskStatus, rows, t])

  // One zone for both the date-time renderer and its editor, so a cell reads and edits the same time.
  const clientTimeZone = useMemo(() => resolveClientTimezone(), [])
  const projectionOptions = useMemo<BoardProjectionColumnOptions>(() => {
    const renderEmpty = () => <span className={views.muted}>-</span>
    const renderInstant =
      (timeZone: string | undefined): BoardPresentationColumn['renderCell'] =>
      (value) =>
        typeof value === 'string' ? (
          <time dateTime={value}>{formatDisplayDate(locale, value, 'dense', timeZone)}</time>
        ) : (
          renderEmpty()
        )
    return {
      renderComputedCell: (cell) =>
        formatBoardComputedCell(cell, {
          unavailable: t('projection.computedUnavailable'),
          empty: t('projection.computedEmpty'),
          checked: t('projection.checked'),
          unchecked: t('projection.unchecked'),
          formatDate: (value) => formatDisplayDate(locale, value, 'dense', 'UTC'),
        }),
      sortLabels: {
        sort: (column) => t('sort', { column }),
        ascending: (column) => t('projection.sortedAscending', { column }),
        descending: (column) => t('projection.sortedDescending', { column }),
      },
      locale,
      configFor: (field) => optionCatalog.configs?.get(field.field.field_id),
      optionsFor: (field) => optionCatalog.options.get(field.field.field_id),
      requiredFor: (field) => optionCatalog.required.has(field.field.field_id),
      renderCell: (fieldType, field) => {
        const nativeColumn = nativeTaskColumns.get(field.field.field_id)
        if (nativeColumn === 'status') return renderTaskStatus
        if (nativeColumn === 'priority') return renderTaskPriority
        if (isBoardProjectedOptionFieldType(fieldType)) {
          const options = optionCatalog.options.get(field.field.field_id)
          return (value) => <BoardOptionValue value={value} options={options} />
        }
        // A date-only value is a calendar day, not an instant: format it in UTC so it never shifts.
        if (fieldType === 'date') return renderInstant('UTC')
        if (fieldType === 'datetime') return renderInstant(clientTimeZone)
        if (fieldType === 'checkbox') {
          return (value) =>
            typeof value === 'boolean'
              ? t(value ? 'projection.checked' : 'projection.unchecked')
              : renderEmpty()
        }
        if (fieldType === 'number') {
          return (value) =>
            typeof value === 'number' ? formatBoardNumber(locale, value) : renderEmpty()
        }
        return undefined
      },
    }
  }, [
    clientTimeZone,
    locale,
    nativeTaskColumns,
    optionCatalog,
    renderTaskPriority,
    renderTaskStatus,
    t,
  ])

  // Rendering is decided by the response shape, not by what was asked for: a projected page always
  // goes through the adapter, and a projection request answered with legacy rows fails closed.
  const projectedView = useMemo<ProjectedView>(() => {
    if (envelope?.read_state !== 'loaded' || !envelope.data) return { state: 'none' }
    if (!isProjectedBoardQueryResult(envelope.data)) {
      return projection ? { state: 'invalid' } : { state: 'none' }
    }
    try {
      return {
        state: 'ready',
        presentation: projectedResultToPresentation(envelope.data, projectionOptions),
        fields: envelope.data.fields,
      }
    } catch (error) {
      if (error instanceof BoardQueryProjectionAdapterError) return { state: 'invalid' }
      throw error
    }
  }, [envelope, projection, projectionOptions])
  const tableColumnLayout = useMemo(
    () =>
      projectedView.state === 'ready'
        ? runtimeColumnLayoutFromSavedConfig(savedColumnLayout, projectedView.fields)
        : null,
    [projectedView, savedColumnLayout]
  )
  const handleColumnLayoutChange = useCallback(
    (layout: readonly BoardTableColumnLayout[]) => {
      if (projectedView.state !== 'ready') return
      const portable = savedColumnLayoutFromRuntime({
        layout,
        fields: projectedView.fields,
        base: savedColumnLayout,
      })
      if (portable) onColumnLayoutChange?.(portable)
    },
    [onColumnLayoutChange, projectedView, savedColumnLayout]
  )

  const tEdit = useTranslations('boards.cellEdit')
  const describeCellFailure = useCallback(
    (kind: BoardCellFailureAnnouncementKind, column: BoardPresentationColumn) =>
      tEdit(`failure.${kind}`, { column: column.header }),
    [tEdit]
  )
  const cellEdits = useBoardCellEdits({
    boardId,
    customRecords: schema?.status === 'read' && schema.read.read_state === 'loaded' &&
      schema.read.data.entity_types.some(entry => entry.entity_type.key === entityTypeKey &&
        entry.entity_type.entity_kind === 'custom'),
    readKey: envelope,
    describeFailure: describeCellFailure,
  })
  // Editing exists only where the server sent its writable hint and the rows carry tokens and
  // memberships (today no environment has the value-revision migration, so nothing new shows).
  const editableRows = useMemo(() => {
    if (projectedView.state !== 'ready') return null
    const { columns, rows } = projectedView.presentation
    const offered =
      columns.some((column) => column.writable === true) &&
      rows.some((row) => row.membershipId !== undefined && row.cellTokens !== undefined)
    return offered ? cellEdits.applyTo(rows) : null
  }, [cellEdits, projectedView])
  const editing = useMemo<BoardTableEditing | undefined>(
    () =>
      editableRows === null
        ? undefined
        : {
            statusOf: cellEdits.statusOf,
            conflictDraftOf: cellEdits.conflictDraftOf,
            onCommit: (row, column, change) => void cellEdits.commit(row, column, change),
            onResolveConflict: (row, column, choice) =>
              void cellEdits.resolveConflict(row, column, choice),
            announcement: cellEdits.announcement,
            timeZone: clientTimeZone,
          },
    [cellEdits, clientTimeZone, editableRows]
  )

  // The record detail edits through the same controller, against the row it was opened from.
  const openRow =
    openSubject && editableRows
      ? (editableRows.find((row) => row.object_ref_id === openSubject.objectRefId) ?? null)
      : null
  const detailEditing = useMemo<RecordDetailEditing | undefined>(
    () =>
      editableRows === null || projectedView.state !== 'ready'
        ? undefined
        : {
            row: openRow,
            columns: projectedView.presentation.columns,
            statusOf: cellEdits.statusOf,
            conflictDraftOf: cellEdits.conflictDraftOf,
            commit: cellEdits.commit,
            resolveConflict: cellEdits.resolveConflict,
            announcement: cellEdits.announcement,
            timeZone: clientTimeZone,
          },
    [cellEdits, clientTimeZone, editableRows, openRow, projectedView]
  )

  const handleProjectedSortingChange: OnChangeFn<SortingState> = (updater) => {
    if (projectedView.state !== 'ready') return
    const nextSorting = functionalUpdate(updater, sorting)
    try {
      // The only field_key source is the `fields` echoed by the same last response.
      const nextSort = sortingStateToBoardQuerySort(nextSorting, projectedView.fields)
      setSortRefused(false)
      setProjectedSort(
        nextSort.map((sort, index) => ({ fieldId: nextSorting[index]?.id ?? '', sort }))
      )
      setSorting(nextSorting)
      setSortWasEdited(true)
    } catch (error) {
      if (!(error instanceof BoardQueryProjectionAdapterError)) throw error
      setSortRefused(true)
    }
  }

  const selection = useMemo<BoardSelectionConfig>(
    () => ({
      labels: {
        clearPage: tSelection('clearPage'),
        selectPage: tSelection('selectPage'),
        row: (objectRefId) => tSelection('row', { id: objectRefId }),
      },
      selectedIds,
      onChange: setSelectedIds,
    }),
    [selectedIds, tSelection]
  )

  const goToNextPage = () => {
    if (envelope?.read_state !== 'loaded' || !envelope.data?.next_cursor) return
    setCursorHistory((history) => [...history, cursor])
    setCursor(envelope.data!.next_cursor)
  }
  const goToPreviousPage = () => {
    setCursorHistory((history) => {
      if (history.length === 0) return history
      const next = [...history]
      const previousCursor = next.pop() ?? null
      setCursor(previousCursor)
      return next
    })
  }

  const staleCursor =
    transportErrorCode === 'stale_cursor' || transportErrorCode === 'QUERY_SNAPSHOT_STALE'
  const serverMetrics = envelope?.read_state === 'loaded' ? envelope.data?.metrics : undefined
  const savedMetricLabels = useMemo(
    () => new Map(savedMetrics?.map((metric) => [metric.key, metric.label])),
    [savedMetrics]
  )
  const groupingView = useMemo(
    () =>
      grouping && envelope?.read_state === 'loaded' && envelope.data
        ? queryGroupsFromResponse(
            envelope.data,
            projectedView.state === 'ready' ? projectedView.presentation : null,
            listPresentation.rows,
            grouping,
            projectionOptions
          )
        : { state: 'none' as const },
    [envelope, grouping, listPresentation.rows, projectedView, projectionOptions]
  )
  const groupSelection = useMemo<BoardSelectionConfig>(
    () => ({
      ...selection,
      labels: {
        clearPage: tSelection('clearGroup'),
        selectPage: tSelection('selectGroup'),
        row: selection.labels.row,
      },
    }),
    [selection, tSelection]
  )
  const renderPage = (
    pageRows: readonly BoardPresentationRow[],
    pageColumns: readonly BoardPresentationColumn[],
    caption: string,
    onSortingChange: OnChangeFn<SortingState> | undefined,
    grouped = false,
    groupPopulationCount?: string
  ) => {
    const rowById = new Map((editableRows ?? []).map((row) => [row.object_ref_id, row]))
    const rowsForView = pageRows.map((row) => rowById.get(row.object_ref_id) ?? row)
    const emptyState = {
      title:
        grouped && pageRows.length === 0
          ? groupPopulationCount === '0'
            ? t(entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? 'empty' : 'emptyGeneric')
            : tQueryGroup('pageEmpty')
          : t(entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? 'empty' : 'emptyGeneric'),
      description: t('projection.emptyDescription'),
    }
    const openRecord =
      schema && projectedView.state === 'ready'
        ? {
            text: tDetail('open'),
            label: (row: BoardPresentationRow) =>
              tDetail('openLabel', {
                title: recordDetailSubjectOf(row, pageColumns[0]?.key).title ?? tDetail('untitled'),
              }),
            onOpen: (row: BoardPresentationRow) => {
              const subject = recordDetailSubjectOf(row, pageColumns[0]?.key)
              if (entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY && subject.recordId !== null) {
                router.push(taskDetailHref(subject.recordId))
                return
              }
              setOpenSubject(subject)
            },
          }
        : undefined
    return view === 'list' ? (
      <div className={views.page}>
        <BoardList
          caption={caption}
          columns={pageColumns}
          editing={editing}
          openRecord={openRecord}
          emptyState={emptyState}
          onSortingChange={onSortingChange}
          rows={rowsForView}
          selection={grouped ? groupSelection : selection}
          sorting={sorting}
        />
      </div>
    ) : (
      <div className={views.page}>
        <BoardTable
          quiet={entityTypeKey !== TASK_QUERY_ENTITY_TYPE_KEY}
          caption={caption}
          columns={pageColumns}
          columnLayout={
            projectedView.state === 'ready' ? (tableColumnLayout ?? undefined) : undefined
          }
          onColumnLayoutChange={
            projectedView.state === 'ready' ? handleColumnLayoutChange : undefined
          }
          columnLayoutLabels={projectedView.state === 'ready' ? columnLayoutLabels : undefined}
          editing={editing}
          openRecord={openRecord}
          emptyState={emptyState}
          onSortingChange={onSortingChange}
          rows={rowsForView}
          selection={grouped ? groupSelection : selection}
          sorting={sorting}
        />
      </div>
    )
  }
  const renderMetricResults = (results: readonly BoardQueryMetricResult[]) => {
    if (!serverMetrics || serverMetrics.descriptors.length === 0) return null
    return (
      <dl className={views.metrics}>
        {serverMetrics.descriptors.map((descriptor) => {
          const result = results.find((entry) => entry.key === descriptor.key)
          if (!result) return null
          const value =
            result.state === 'unavailable'
              ? tKanban('metricState.unavailable')
              : (result.value ?? tKanban('metricEmpty'))
          return (
            <div key={descriptor.key}>
              <dt>
                {savedMetricLabels.get(descriptor.key) ?? descriptor.field?.name ?? descriptor.key}
              </dt>
              <dd>{value}</dd>
            </div>
          )
        })}
      </dl>
    )
  }
  const renderGroupedPage = (
    pageColumns: readonly BoardPresentationColumn[],
    onSortingChange: OnChangeFn<SortingState> | undefined
  ) => {
    if (!grouping || groupingView.state === 'none') return null
    if (groupingView.state === 'invalid') {
      return (
        <Alert tone="danger" icon="status.danger" description={tQueryGroup('invalidResult')} />
      )
    }
    const responseGrouping = serverMetrics?.grouping
    if (!responseGrouping) return null
    const renderGroup = (
      section: QueryGroupSection,
      fieldName: string,
      parentLabel?: string
    ): ReactNode => {
      const valueLabel = section.key ?? tKanban('emptyLane')
      const currentLabel = tQueryGroup('heading', { field: fieldName, value: valueLabel })
      const caption = parentLabel ? `${parentLabel} / ${currentLabel}` : currentLabel
      return (
        <section
          key={`${parentLabel ?? responseGrouping.name}:${section.key ?? '<empty>'}`}
          aria-label={caption}
          className={views.group}
          data-population-count={section.populationCount}
          data-testid="board-query-group"
        >
          {entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? (
            <h3 className={views.groupTitle}>
              {caption}{' '}
              <span>
                {tQueryGroup('population', { count: section.populationCount })}
              </span>
            </h3>
          ) : null}
          {renderMetricResults(section.results)}
          {section.subgroups?.length ? (
            <div className={views.page}>
              {section.subgroups.map((subgroup) =>
                renderGroup(
                  subgroup,
                  responseGrouping.subgroup?.name ?? responseGrouping.name,
                  caption
                )
              )}
            </div>
          ) : (
            renderPage(
              section.rows,
              pageColumns,
              caption,
              onSortingChange,
              true,
              section.populationCount
            )
          )}
        </section>
      )
    }
    return (
      <div className={views.groups} data-groups-additive={groupingView.groupsAreAdditive}>
        <div
          data-testid="board-query-group-summary"
          data-group-total={groupingView.groupTotal ?? ''}
          data-hidden-group-count={groupingView.hiddenGroupCount ?? ''}
          data-groups-has-more={groupingView.groupsHasMore}
        >
          {groupingView.groupTotal !== null && entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? (
            <p className={views.hint}>
              {tQueryGroup('total', { count: groupingView.groupTotal })}
            </p>
          ) : null}
          {groupingView.hiddenGroupCount !== null && groupingView.hiddenGroupCount !== '0' ? (
            <p className={views.hint}>
              {tQueryGroup('hidden', { count: groupingView.hiddenGroupCount })}
            </p>
          ) : null}
          {groupingView.groupsHasMore ? (
            <p className={views.hint}>{tQueryGroup('more')}</p>
          ) : null}
          {!groupingView.groupsAreAdditive ? (
            <p className={views.hint}>{tQueryGroup('nonAdditive')}</p>
          ) : null}
        </div>
        {groupingView.sections.length ? (
          groupingView.sections.map((section) => renderGroup(section, responseGrouping.name))
        ) : (
          <p className={views.hint}>{tKanban('noLanesDescription')}</p>
        )}
        {groupingView.unplacedRows.length ? (
          <section
            className={views.page}
            aria-label={tQueryGroup('unplaced', { count: groupingView.unplacedRows.length })}
          >
            <p className={views.hint}>
              {tQueryGroup('unplaced', { count: groupingView.unplacedRows.length })}
            </p>
            {renderPage(
              groupingView.unplacedRows,
              pageColumns,
              tQueryGroup('unplaced', { count: groupingView.unplacedRows.length }),
              onSortingChange,
              true
            )}
          </section>
        ) : null}
      </div>
    )
  }
  const restartQuery = () => {
    setCursor(null)
    setCursorHistory([])
    setTransportError(null)
    setTransportErrorCode(null)
    setReloadToken((token) => token + 1)
  }

  return (
    <div className={views.root}>
      {entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY ? (
        <div className={views.toolbar}>
          <div className={views.search}>
            <Input
              type="text"
              size="sm"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('searchTitle')}
              leadingAdornment={<SaraIcon name="action.search" size="sm" decorative />}
              aria-label={t('searchTitle')}
            />
          </div>
          <div>
            <OptionSelect<StatusFilterValue>
              bare
              label={t('statusFilter')}
              value={status}
              onChange={setStatus}
              options={STATUS_OPTIONS.map((option) => ({
                value: option,
                label: t(`status.${option}`),
              }))}
            />
          </div>
        </div>
      ) : null}

      {transportError ? (
        staleCursor ? (
          <Alert tone="danger" icon="status.danger" title={t('refreshTitle')} description={t('refreshBody')}>
            <Button type="button" variant="neutral" size="sm" onClick={restartQuery}>
              {t('refresh')}
            </Button>
          </Alert>
        ) : (
          <Alert
            tone="danger"
            icon="status.danger"
            description={
              transportErrorCode === 'CONTRACT_INVALID' ? t('contractInvalid') : transportError
            }
          />
        )
      ) : null}

      {envelope && envelope.read_state !== 'loaded' ? (
        <Alert tone="neutral">
          {envelope.disclosure_lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </Alert>
      ) : envelope && envelope.read_state === 'loaded' && envelope.storage_state !== 'present' ? (
        <Alert tone="neutral">
          {envelope.disclosure_lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </Alert>
      ) : projection || projectedView.state !== 'none' ? (
        <div className={views.page}>
          {sortRefused ? (
            <Alert
              tone="danger"
              density="compact"
              icon="status.danger"
              description={t('projection.sortRefused')}
            />
          ) : null}
          {loading ? (
            <QueryLoading label={t('loading')} />
          ) : projectedView.state === 'ready' ? (
            grouping ? (
              renderGroupedPage(projectedView.presentation.columns, handleProjectedSortingChange)
            ) : (
              renderPage(
                projectedView.presentation.rows,
                projectedView.presentation.columns,
                t('title'),
                handleProjectedSortingChange
              )
            )
          ) : projectedView.state === 'invalid' ? (
            <Alert tone="danger" icon="status.danger" description={t('projection.invalid')} />
          ) : null}
        </div>
      ) : view === 'list' ? (
        loading ? (
          <QueryLoading label={t('loading')} />
        ) : grouping ? (
          renderGroupedPage(listPresentation.columns, (updater) => {
            setSorting(updater)
            setSortWasEdited(true)
          })
        ) : (
          renderPage(listPresentation.rows, listPresentation.columns, t('title'), (updater) => {
            setSorting(updater)
            setSortWasEdited(true)
          })
        )
      ) : loading ? (
        <QueryLoading label={t('loading')} />
      ) : grouping ? (
        renderGroupedPage(listPresentation.columns, (updater) => {
          setSorting(updater)
          setSortWasEdited(true)
        })
      ) : (
        renderPage(listPresentation.rows, listPresentation.columns, t('title'), (updater) => {
          setSorting(updater)
          setSortWasEdited(true)
        })
      )}

      {serverMetrics && serverMetrics.descriptors.length > 0 ? (
        <section
          aria-label={tDateView('metrics')}
          className={views.metricFooter}
          data-testid="board-query-metric-footer"
        >
          <dl className={views.metrics}>
            {serverMetrics.descriptors.map((descriptor) => {
              const result = serverMetrics.global.results.find(
                (entry) => entry.key === descriptor.key
              )
              const value =
                result?.state === 'unavailable'
                  ? tDateView('metricState.unavailable')
                  : (result?.value ?? '—')
              return (
                <div key={descriptor.key}>
                  <dt>
                    {savedMetricLabels.get(descriptor.key) ??
                      descriptor.field?.name ??
                      descriptor.key}
                  </dt>
                  <dd>{value}</dd>
                </div>
              )
            })}
          </dl>
        </section>
      ) : null}

      <div className={views.pager}>
        <Button
          type="button"
          aria-label={t('previous')}
          title={t('previous')}
          variant="ghost"
          size="md"
          onClick={goToPreviousPage}
          disabled={cursorHistory.length === 0 || loading}
          iconOnly
          icon="navigation.back"
        />
        <Button
          type="button"
          aria-label={t('next')}
          title={t('next')}
          variant="ghost"
          size="md"
          onClick={goToNextPage}
          disabled={envelope?.read_state !== 'loaded' || !envelope.data?.has_more || loading}
          iconOnly
          icon="navigation.forward"
        />
      </div>
      {schema ? (
        <RecordDetailPanel
          boardId={boardId}
          subject={openSubject}
          onClose={() => setOpenSubject(null)}
          schema={schema}
          entityTypeKey={entityTypeKey}
          optionCatalog={optionCatalog}
          {...(detailEditing ? { editing: detailEditing } : {})}
        />
      ) : null}
    </div>
  )
}
