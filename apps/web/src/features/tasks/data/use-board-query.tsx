'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import {
  type BoardQuery,
  type BoardQueryGroupOrder,
  type BoardQueryMetric,
  type BoardQueryResultRead,
  type BoardQueryRuntimeFieldRef,
  type BoardViewQuery,
} from '@sara/contracts'

import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import { BoardQueryApiRequestError, runBoardQuery } from '@/lib/api/board-query'
import { resolveClientTimezone } from '@/lib/locale-cookie'
import { toast } from '@/lib/toast'
import type { TaskCardView } from '../model/read-model'


import {
  buildKanbanModel,
  isKanbanBuildError,
  type KanbanGroupFieldCandidate,
  type KanbanModel,
  mergeProjectedPages,
} from '@/features/boards/boardKanbanModel'
import {
  type BoardPresentationColumn,
  type BoardPresentationRow,
  formatBoardNumber,
} from '@/features/boards/boardPresentation'
import {
  type BoardProjectionColumnOptions,
  type BoardQueryProjectedResult,
  formatBoardComputedCell,
  isBoardProjectedOptionFieldType,
  isProjectedBoardQueryResult,
  projectedResultToPresentation,
} from '@/features/boards/boardQueryProjectionAdapter'
import { TASK_QUERY_ENTITY_TYPE_KEY } from '@/features/boards/TaskQueryTable'
import type { KanbanMoveViewState } from '@/features/boards/useBoardLegacyKanbanView'
import { BoardOptionValue } from '@/features/boards/BoardOptionValue'
import { boardKanbanLaneLabel } from '@/features/boards/boardKanbanLaneLabel'
import {
  type RecordDetailSubject,
} from '@/features/boards/RecordDetailPanel'
import type { BoardEntitySchemaState } from '@/features/boards/useBoardEntitySchema'
import { type BoardFieldOptionCatalog, EMPTY_BOARD_FIELD_OPTION_CATALOG } from '@/features/boards/boardFieldOptions'
import { useBoardPropertyVisibility } from '@/features/boards/useBoardPropertyVisibility'
import { useBoardCellEdits, type BoardCellFailureAnnouncementKind } from '@/features/boards/useBoardCellEdits'
import { isBoardCellEditable } from '@/features/boards/boardCellEditing'
import {
  type KanbanMoveCommand,
  type KanbanMoveOutcome,
  type KanbanMoveSource,
  useBoardKanbanMoves,
} from '@/features/boards/useBoardKanbanMoves'


export const KANBAN_DEFAULT_METRICS: readonly BoardQueryMetric[] = [
  { key: 'cards', operation: 'count_all', field: null, filter: null },
]
const EMPTY_HIDDEN_GROUP_KEYS: readonly (string | null)[] = []

/**
 * One Kanban lane read page by page on its own (`group` on the query request): its pages, its own
 * cursor, and whether more exist. A lane absent from the map is complete in the ungrouped read.
 */
interface LanePaging {
  readonly key: string | null
  readonly pages: readonly BoardQueryProjectedResult[]
  readonly cursor: string | null
  readonly hasMore: boolean
  readonly loading: boolean
}
const EMPTY_LANES: ReadonlyMap<string, LanePaging> = new Map()
const laneIdOf = (key: string | null) => JSON.stringify([key])
/** A cursor that no longer describes its lane: that lane, and only it, restarts from its first page. */
const RESTART_LANE_CODES: ReadonlySet<string> = new Set([
  'QUERY_SNAPSHOT_STALE',
  'CURSOR_EXPIRED',
  'CURSOR_INVALID',
])

/** Object refs per lane of an ungrouped read, and the lanes it does not hold completely. */
function lanesOfRead(page: BoardQueryProjectedResult, query: BoardQuery) {
  const grouping = query.grouping
  if (!grouping || !page.metrics?.grouping) return null
  let model: KanbanModel
  try {
    model = buildKanbanModel(page, grouping.field, {}, grouping.subgroup?.field)
  } catch (error) {
    if (isKanbanBuildError(error)) return null
    throw error
  }
  const members = new Map<string, string[]>()
  const incomplete: (string | null)[] = []
  for (const lane of model.lanes) {
    const ids = new Set([
      ...lane.cards.map((card) => card.objectRefId),
      ...(lane.subgroups ?? []).flatMap((subgroup) => subgroup.cards.map((card) => card.objectRefId)),
    ])
    for (const id of ids) members.set(id, [...(members.get(id) ?? []), laneIdOf(lane.key)])
    if (page.has_more && ids.size < Number(lane.populationCount)) incomplete.push(lane.key)
  }
  return { members, incomplete }
}

export interface BoardQueryOptions {
  readonly onDetailsChange?: (details: ReactNode) => void
  readonly enabled?: boolean
  /** Rich Task presentation only; the canonical Board renderer still owns movement. */
  readonly taskCards?: boolean
  /** Opens the create dialog of a custom type's board (the column "+" and the header). */
  readonly onCreateRecord?: (laneKey: string | null) => void
  readonly collapsedTaskGroups?: readonly string[]
  /** Board-wide Test mode: items flagged `isTest` are shown in their normal position. */
  readonly showTestData?: boolean
  readonly onTaskGroupCollapsedChange?: (key: string, collapsed: boolean) => void
  readonly onOpenTask?: (taskId: string) => void
  readonly onCreateTask?: () => void
  readonly boardId: string
  readonly entityTypeKey?: string
  /** Card fields, in order (the `?field=` refs). The grouping field is added when absent. */
  readonly fields: readonly BoardQueryRuntimeFieldRef[]
  readonly groupField: KanbanGroupFieldCandidate
  /** The portable filter and sort restored from a saved view. */
  readonly savedQuery?: BoardViewQuery
  /** Saved view metrics and display-only hidden groups, resolved against the loaded schema. */
  readonly savedMetrics?: readonly BoardQueryMetric[]
  readonly savedMetricLabels?: Readonly<Record<string, string>>
  readonly hiddenGroupKeys?: readonly (string | null)[]
  readonly onHideGroup?: (key: string) => void
  readonly onManageColumns?: () => void
  readonly onMoveColumn?: (key: string, offset: -1 | 1) => void
  readonly columnMoveBusy?: boolean
  readonly columnOrder?: readonly string[]
  readonly subgroupField?: BoardQueryRuntimeFieldRef | null
  readonly groupOrder?: BoardQueryGroupOrder
  readonly groupMetricKey?: string | null
  readonly showEmptyGroups?: boolean
  readonly subgroupLabel?: (key: string | null) => string
  readonly onQueryChange?: (query: BoardViewQuery) => void
  readonly density?: 'comfortable' | 'compact'
  /**
   * The view a move addresses (for Task Boards, the legacy Task Kanban) and its read state.
   * `null` — no view at all — shows moving as disabled, and so does any state but `ready`.
   */
  readonly moveView: KanbanMoveViewState | null
  /** Called after every settled move, so the caller re-reads the view's order token. */
  readonly onMoveSettled?: () => void
  readonly pageSize?: number
  /** Option labels from the screen's schema read, for option-backed card fields. */
  readonly optionCatalog?: BoardFieldOptionCatalog
  /** The screen's schema read. With it, each card offers "Open" (record detail). */
  readonly schema?: BoardEntitySchemaState
}


/** Build the one query this Kanban sends. */
export function buildTaskKanbanQuery(
  boardId: string,
  fields: readonly BoardQueryRuntimeFieldRef[],
  groupField: BoardQueryRuntimeFieldRef,
  mode: 'single' | 'explode' = 'single',
  entityTypeKey: string = TASK_QUERY_ENTITY_TYPE_KEY,
  savedQuery?: BoardViewQuery,
  savedMetrics?: readonly BoardQueryMetric[],
  hiddenGroupKeys: readonly (string | null)[] = EMPTY_HIDDEN_GROUP_KEYS,
  subgroupField: BoardQueryRuntimeFieldRef | null = null,
  groupOrder: BoardQueryGroupOrder = 'alphabetical',
  groupMetricKey: string | null = null,
  showEmptyGroups = false
): BoardQuery {
  const projectionFields = fields.some(
    (field) => field.scope === groupField.scope && field.field_id === groupField.field_id
  )
    ? [...fields]
    : [...fields, groupField]
  if (
    subgroupField &&
    !projectionFields.some(
      (field) => field.scope === subgroupField.scope && field.field_id === subgroupField.field_id
    )
  )
    projectionFields.push(subgroupField)
  return {
    scope: { entity_type_key: entityTypeKey, board_id: boardId },
    filter: savedQuery?.filter ?? null,
    sort: savedQuery?.sort ?? [],
    projection: {
      row_mode: 'projected',
      fields: projectionFields,
      // Each row then carries its Board membership id and version: the move's subject and
      // `expected_object_version`, read in the same join that made the row visible.
      include_membership: true,
    },
    // A multi-valued field groups with `explode`: a card joins every lane it names.
    grouping: {
      field: groupField,
      mode,
      hidden_group_keys: [...hiddenGroupKeys],
      ...(subgroupField ? { subgroup: { field: subgroupField, mode: 'single' as const } } : {}),
      group_order: groupOrder,
      ...(groupOrder === 'metric' ? { group_metric_key: groupMetricKey } : {}),
      show_empty_groups: showEmptyGroups,
    },
    metrics: savedMetrics && savedMetrics.length > 0 ? [...savedMetrics] : KANBAN_DEFAULT_METRICS,
  }
}

type LoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly message: string; readonly code: string | null }
  | { readonly status: 'read'; readonly envelope: BoardQueryResultRead }

export function useBoardQuery({
  enabled = true,
  taskCards = false,
  onCreateRecord,
  collapsedTaskGroups,
  onTaskGroupCollapsedChange,
  onOpenTask,
  onCreateTask,
  boardId,
  entityTypeKey = TASK_QUERY_ENTITY_TYPE_KEY,
  fields,
  groupField,
  savedQuery,
  savedMetrics,
  savedMetricLabels,
  hiddenGroupKeys = EMPTY_HIDDEN_GROUP_KEYS,
  onHideGroup,
  onManageColumns,
  onMoveColumn,
  columnMoveBusy,
  columnOrder,
  subgroupField = null,
  groupOrder = 'alphabetical',
  groupMetricKey = null,
  showEmptyGroups = false,
  subgroupLabel,
  onQueryChange,
  density = 'comfortable',
  moveView,
  onMoveSettled,
  pageSize = 50,
  optionCatalog = EMPTY_BOARD_FIELD_OPTION_CATALOG,
  schema,
}: BoardQueryOptions) {
  const router = useRouter()
  const t = useTranslations('boards.kanban')
  const tDetail = useTranslations('boards.detail')
  const tCellEdit = useTranslations('boards.cellEdit')
  const recordTypeName =
    schema?.status === 'read' && schema.read.read_state === 'loaded'
      ? (schema.read.data.entity_types.find((entry) => entry.entity_type.key === entityTypeKey)
          ?.entity_type.name_singular ?? '')
      : ''
  const [openSubject, setOpenSubject] = useState<RecordDetailSubject | null>(null)
  const tQuery = useTranslations('boards.query')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const groupRef = useMemo<BoardQueryRuntimeFieldRef>(
    () => ({ scope: groupField.scope, field_id: groupField.fieldId }),
    [groupField.scope, groupField.fieldId]
  )
  // The parent may reconstruct any of the arrays and objects below on each render. The complete
  // wire query is the identity that matters to both effects: an equivalent query must not notify
  // the parent and trigger another render/read indefinitely.
  const queryKey = JSON.stringify(
    buildTaskKanbanQuery(
      boardId,
      fields,
      groupRef,
      groupField.groupingMode,
      entityTypeKey,
      savedQuery,
      savedMetrics,
      hiddenGroupKeys,
      subgroupField,
      groupOrder,
      groupMetricKey,
      showEmptyGroups
    )
  )
  const query = useMemo(() => JSON.parse(queryKey) as BoardQuery, [queryKey])
  useEffect(() => {
    onQueryChange?.({ scope: query.scope, filter: query.filter, sort: [...query.sort] })
  }, [onQueryChange, query])

  const [state, setState] = useState<LoadState>({ status: 'loading' })
  /** The ungrouped read (metrics, lane totals) and, outside lane paging, its further pages. */
  const [basePages, setPages] = useState<readonly BoardQueryProjectedResult[]>([])
  /** Lanes the ungrouped first page does not hold completely, each paged on its own. */
  const [lanes, setLanes] = useState<ReadonlyMap<string, LanePaging>>(EMPTY_LANES)
  // Lane pages first, the ungrouped read last: its metrics are the section the model reads, and its
  // rows stand in for a lane until that lane's own first page has arrived.
  const pages = useMemo<readonly BoardQueryProjectedResult[]>(() => {
    const base = basePages[0]
    if (lanes.size === 0 || !base) return basePages
    const members = lanesOfRead(base, query)?.members
    const read = new Set([...lanes].filter(([, lane]) => lane.pages.length > 0).map(([id]) => id))
    const rows = base.rows.filter((row) => {
      const ids = members?.get(row.object_ref_id)
      return !ids || ids.some((id) => !read.has(id))
    })
    return [...[...lanes.values()].flatMap((lane) => lane.pages), { ...base, rows }]
  }, [basePages, lanes, query])
  const propertyVisibility = useBoardPropertyVisibility(boardId)
  const customRecordType = schema?.status === 'read' && schema.read.read_state === 'loaded'
    ? schema.read.data.entity_types.find(entry => entry.entity_type.key === entityTypeKey &&
        entry.entity_type.entity_kind === 'custom')?.entity_type
    : undefined
  const cellEdits = useBoardCellEdits({
    boardId,
    customRecords: customRecordType !== undefined,
    readKey: pages,
    describeFailure: (kind: BoardCellFailureAnnouncementKind, column: BoardPresentationColumn) =>
      tCellEdit(`failure.${kind}`, { column: column.header }),
  })
  const [loadingMore, setLoadingMore] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const reload = useCallback(() => setReloadToken((token) => token + 1), [])

  const projectionOptions = useMemo<BoardProjectionColumnOptions>(() => {
    const renderInstant =
      (timeZone: string | undefined): BoardPresentationColumn['renderCell'] =>
      (value) =>
        typeof value === 'string' ? (
          <time dateTime={value}>{formatDisplayDate(locale, value, 'dense', timeZone)}</time>
        ) : (
          '—'
        )
    return {
      renderComputedCell: (cell) =>
        formatBoardComputedCell(cell, {
          unavailable: tQuery('projection.computedUnavailable'),
          empty: tQuery('projection.computedEmpty'),
          checked: tQuery('projection.checked'),
          unchecked: tQuery('projection.unchecked'),
          formatDate: (value) => formatDisplayDate(locale, value, 'dense', 'UTC'),
        }),
      locale,
      configFor: (field) => optionCatalog.configs?.get(field.field.field_id),
      optionsFor: (field) => optionCatalog.options.get(field.field.field_id),
      renderCell: (fieldType, field) => {
        if (isBoardProjectedOptionFieldType(fieldType)) {
          const options = optionCatalog.options.get(field.field.field_id)
          return (value) => <BoardOptionValue value={value} options={options} />
        }
        if (fieldType === 'date') return renderInstant('UTC')
        if (fieldType === 'datetime') return renderInstant(resolveClientTimezone())
        if (fieldType === 'checkbox') {
          return (value) =>
            typeof value === 'boolean'
              ? tQuery(value ? 'projection.checked' : 'projection.unchecked')
              : '—'
        }
        if (fieldType === 'number') {
          return (value) => (typeof value === 'number' ? formatBoardNumber(locale, value) : '—')
        }
        return undefined
      },
    }
  }, [locale, optionCatalog, tQuery])

  const built = useMemo<
    | { readonly state: 'none' }
    | { readonly state: 'invalid' }
    | { readonly state: 'ready'; readonly model: KanbanModel }
  >(() => {
    if (pages.length === 0) return { state: 'none' }
    try {
      return {
        state: 'ready',
        model: buildKanbanModel(
          mergeProjectedPages(pages),
          groupRef,
          projectionOptions,
          subgroupField ?? undefined
        ),
      }
    } catch (error) {
      if (isKanbanBuildError(error)) return { state: 'invalid' }
      throw error
    }
  }, [pages, groupRef, projectionOptions, subgroupField])
  const model = built.state === 'ready' ? built.model : null
  const recordStatusGroup = customRecordType !== undefined && !groupField.isNative &&
    groupField.scope === 'object' && (groupField.fieldType === 'select' || groupField.fieldType === 'status')
  // Card presentation intentionally omits the grouping field; its CAS value remains in pages.
  const recordValues = useMemo(() => recordStatusGroup && pages.length > 0
    ? projectedResultToPresentation(mergeProjectedPages(pages), projectionOptions)
    : null, [recordStatusGroup, pages, projectionOptions])
  const recordStatusColumn = recordValues?.columns.find(column =>
    column.field?.scope === 'object' && column.field.field_id === groupField.fieldId)
  const recordStatusWritable = recordStatusGroup && groupField.moveCapability === 'movable' &&
    groupField.unavailable === null && model !== null && model.grouping.subgroup === undefined &&
    recordStatusColumn?.writable === true
  const recordDestinations = Object.keys(groupField.optionLabels).filter(key =>
    !groupField.archivedOptionKeys.includes(key) && !hiddenGroupKeys.includes(key))
  // Preserve the existing optional empty bucket when the server actually lists one.
  const recordAllowEmpty = !optionCatalog.required.has(groupField.fieldId) &&
    !hiddenGroupKeys.includes(null) && (model?.lanes.some(lane => lane.key === null) ?? false)
  const recordCards = model?.lanes.flatMap(lane => lane.cards) ?? []
  const recordPending = new Set(recordStatusColumn ? recordCards.filter(card =>
    cellEdits.statusOf(card.objectRefId, recordStatusColumn.key) === 'saving').map(card => card.objectRefId) : [])
  const canMoveRecord = (objectRefId: string) => {
    const row = recordValues?.rows.find(row => row.object_ref_id === objectRefId)
    return recordStatusWritable && row?.recordId !== undefined && recordStatusColumn !== undefined &&
      isBoardCellEditable(row, recordStatusColumn) && !recordPending.has(objectRefId)
  }
  const requestRecordMove = async (command: KanbanMoveCommand) => {
    const card = model?.lanes.find(lane => lane.key === command.sourceLaneKey)?.cards.find(
      card => card.objectRefId === command.objectRefId)
    const row = card ? recordValues?.rows.find(row => row.object_ref_id === card.objectRefId) : undefined
    if (!customRecordType || !recordStatusColumn || !row?.recordId || !canMoveRecord(command.objectRefId) ||
        command.sourceLaneKey === command.targetLaneKey ||
        (command.targetLaneKey === null ? !recordAllowEmpty : !recordDestinations.includes(command.targetLaneKey))) return
    try {
      await cellEdits.commit(row, recordStatusColumn, {
        input: command.targetLaneKey === null ? null : { option_key: command.targetLaneKey },
        display: command.targetLaneKey,
        objectSource: { recordId: row.recordId, schemaVersion: customRecordType.schema_version },
      })
    } finally {
      // Success and the controller's silent 409 refresh both reload authoritative lanes/counts.
      reload()
    }
  }


  // Native Task status and priority lanes reuse the Task surface's own labels (`status.*`,
  // `tasks.priority.*`); any other key shows its option label, or the key itself.
  const laneLabelOf = useCallback(
    (key: string) => boardKanbanLaneLabel(groupField, key, root),
    [
      groupField.archivedOptionKeys,
      groupField.fieldType,
      groupField.isNative,
      groupField.nativeColumn,
      groupField.optionLabels,
      root,
    ]
  )

  const describe = useCallback(
    (outcome: KanbanMoveOutcome): string => {
      const title = kanbanCardTitle(model, outcome.command.objectRefId) ?? t('untitledCard')
      const lane =
        outcome.command.targetLaneKey === null
          ? t('emptyLane')
          : laneLabelOf(outcome.command.targetLaneKey)
      if (outcome.status === 'moved') return t('announce.moved', { card: title, lane })
      if (outcome.status === 'not_sent') return t('announce.not_sent', { card: title })
      const error = outcome.error
      if (error.kind === 'denied' && error.denialReason !== null) {
        return t('announce.denied', {
          card: title,
          reason: t(`move.disabled.${error.denialReason}`, { field: groupField.name }),
        })
      }
      if (error.kind === 'object_version_conflict' && error.currentGroupKey !== null) {
        const separator = error.currentGroupKey.indexOf(':')
        const currentKey =
          separator < 0 ? error.currentGroupKey : error.currentGroupKey.slice(separator + 1)
        return t('announce.object_version_conflict_in', {
          card: title,
          lane: laneLabelOf(currentKey),
        })
      }
      return t(`announce.${error.kind}`, { card: title })
    },
    [groupField.name, laneLabelOf, model, t]
  )

  // The move subject of each loaded card, from the rows themselves (`include_membership`).
  const subjects = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly membershipId: string
        readonly objectVersion: string
        readonly cellToken?: { readonly value_id: string; readonly value_revision: string } | null
      }
    >()
    for (const page of pages) {
      for (const row of page.rows) {
        if (row.board_membership_id && row.membership_version) {
          map.set(row.object_ref_id, {
            membershipId: row.board_membership_id,
            objectVersion: row.membership_version,
            ...(groupField.isNative ||
            !Object.prototype.hasOwnProperty.call(row.cell_tokens ?? {}, groupField.fieldId)
              ? {}
              : { cellToken: row.cell_tokens![groupField.fieldId] }),
          })
        }
      }
    }
    return map
  }, [pages, groupField.fieldId, groupField.isNative])

  const view = moveView?.status === 'ready' ? moveView.view : null
  // A view moves by its own grouping: lanes grouped by anything else are no move targets.
  const groupingMatchesView =
    view !== null &&
    model !== null &&
    model.grouping.subgroup === undefined &&
    model.grouping.fieldKey === view.grouping.fieldKey &&
    (view.grouping.fieldId === undefined || view.grouping.fieldId === groupField.fieldId) &&
    (view.grouping.nativeColumn === null ||
      (groupField.isNative && groupField.nativeColumn === view.grouping.nativeColumn))
  const moveSource = useMemo<KanbanMoveSource | null>(
    () =>
      view !== null && groupingMatchesView
        ? {
            boardId: view.boardId,
            viewId: view.viewId,
            viewKind: view.viewKind,
            orderVersion: view.orderVersion,
            groupFieldKey: view.grouping.fieldKey,
            customFieldId: view.grouping.fieldId ?? null,
            subjectFor: (objectRefId) => subjects.get(objectRefId) ?? null,
          }
        : null,
    [groupingMatchesView, subjects, view]
  )
  const onSettled = useCallback(() => {
    reload()
    onMoveSettled?.()
  }, [onMoveSettled, reload])

  const moves = useBoardKanbanMoves({
    source: moveSource,
    resetKey: [
      boardId,
      moveSource?.boardId ?? '',
      moveSource?.viewId ?? '',
      moveSource?.viewKind ?? '',
      moveSource?.groupFieldKey ?? '',
      moveSource?.customFieldId ?? '',
      groupField.param,
    ].join('|'),
    onSettled,
    describe,
  })
  const { reconcile } = moves

  const loadedQuery = useRef<BoardQuery | null>(null)
  /**
   * Bumped by every first-page read (a query change or a re-read). A "Load more" page carries the
   * generation it was asked under and is dropped when it answers late, so page 2 of an old Board,
   * grouping or field set — or of a read that has since been replaced — never joins the lanes.
   */
  const generation = useRef(0)
  const laneLabel = useRef<(key: string | null) => string>(() => '')
  laneLabel.current = (key) => (key === null ? t('emptyLane') : boardKanbanLaneLabel(groupField, key, root))

  /**
   * Read one lane's page: its first page (`cursor` null, replacing what the lane holds) or the next
   * one. A cursor the server no longer accepts for this lane restarts this lane alone, says so, and
   * re-reads the ungrouped first page for current lane totals; other lanes keep their pages.
   */
  const readLane = useRef<(key: string | null, cursor: string | null, asked: number) => void>(() => {})
  const readBase = useRef<(asked: number, keepLanes: boolean) => void>(() => {})
  readLane.current = (key, cursor, asked) => {
    const id = laneIdOf(key)
    setLanes((current) => {
      const lane = current.get(id)
      if (!lane) return current
      const next = new Map(current)
      next.set(id, { ...lane, loading: true })
      return next
    })
    runBoardQuery(boardId, { query, limit: pageSize, cursor, group: { key } })
      .then((envelope) => {
        if (generation.current !== asked) return
        const data =
          envelope.read_state === 'loaded' && isProjectedBoardQueryResult(envelope.data)
            ? envelope.data
            : null
        setLanes((current) => {
          const lane = current.get(id)
          if (!lane) return current
          const next = new Map(current)
          next.set(id, {
            ...lane,
            pages: data === null ? lane.pages : cursor === null ? [data] : [...lane.pages, data],
            cursor: data?.next_cursor ?? null,
            hasMore: data?.has_more ?? false,
            loading: false,
          })
          return next
        })
      })
      .catch((error: unknown) => {
        if (generation.current !== asked) return
        const code = error instanceof BoardQueryApiRequestError ? error.code : null
        if (cursor !== null && code !== null && RESTART_LANE_CODES.has(code)) {
          toast.info({ title: t('laneReloaded', { lane: laneLabel.current(key) }) })
          readLane.current(key, null, asked)
          readBase.current(asked, true)
          return
        }
        toast.error({
          title: t('laneLoadFailed', {
            lane: laneLabel.current(key),
            message:
              error instanceof BoardQueryApiRequestError
                ? error.message
                : tQuery('transportFallback'),
          }),
        })
        setLanes((current) => {
          const lane = current.get(id)
          if (!lane) return current
          const next = new Map(current)
          next.set(id, { ...lane, loading: false })
          return next
        })
      })
  }

  /**
   * The ungrouped first page: metrics, lane totals and every lane it holds completely. Each lane
   * it holds only partly is then read on its own, so every lane opens with its own first page.
   * `keepLanes` (after a lane restarted) keeps the lanes already paged and adds newly partial ones.
   */
  readBase.current = (asked, keepLanes) => {
    runBoardQuery(boardId, { query, limit: pageSize, cursor: null })
      .then((envelope) => {
        if (generation.current !== asked) return
        loadedQuery.current = query
        setState({ status: 'read', envelope })
        const data =
          envelope.read_state === 'loaded' && isProjectedBoardQueryResult(envelope.data)
            ? envelope.data
            : null
        setPages(data === null ? [] : [data])
        const partial = data === null ? [] : (lanesOfRead(data, query)?.incomplete ?? [])
        const opened = partial.filter((key) => !keepLanes || !lanesRef.current.has(laneIdOf(key)))
        setLanes((current) => {
          const next = new Map(keepLanes ? current : EMPTY_LANES)
          for (const key of opened) {
            next.set(laneIdOf(key), { key, pages: [], cursor: null, hasMore: true, loading: true })
          }
          return next
        })
        for (const key of opened) readLane.current(key, null, asked)
        if (!keepLanes) reconcile()
      })
      .catch((error: unknown) => {
        if (generation.current !== asked) return
        if (keepLanes) return
        setState({
          status: 'failed',
          message:
            error instanceof BoardQueryApiRequestError
              ? error.message
              : tQuery('transportFallback'),
          code: error instanceof BoardQueryApiRequestError ? error.code : null,
        })
        setPages([])
        setLanes(EMPTY_LANES)
      })
  }
  const lanesRef = useRef(lanes)
  lanesRef.current = lanes

  // The first page: every query change and every settled move re-reads from the top.
  useEffect(() => {
    if (!enabled) return
    generation.current += 1
    const asked = generation.current
    setLoadingMore(false)
    // A re-read of the same query keeps the lanes on screen; a different query (another grouping
    // or card field set) must never be built from the previous query's pages.
    if (loadedQuery.current !== query) {
      setState({ status: 'loading' })
      setPages([])
      setLanes(EMPTY_LANES)
    }
    readBase.current(asked, false)
    return () => {
      // A later read (or unmount) supersedes every answer of this one.
      if (generation.current === asked) generation.current += 1
    }
  }, [enabled, boardId, query, pageSize, reconcile, reloadToken, tQuery])

  // Outside lane paging (no grouping metrics, or every listed lane complete), the ungrouped read
  // continues page by page as before.
  const lanePaging = lanes.size > 0
  const lastPage = lanePaging ? undefined : basePages[basePages.length - 1]
  const loadMore = () => {
    if (!lastPage?.has_more || !lastPage.next_cursor) return
    const asked = generation.current
    setLoadingMore(true)
    runBoardQuery(boardId, { query, limit: pageSize, cursor: lastPage.next_cursor })
      .then((envelope) => {
        if (generation.current !== asked) return
        if (envelope.read_state === 'loaded' && isProjectedBoardQueryResult(envelope.data)) {
          const data = envelope.data
          setPages((current) => [...current, data])
        }
      })
      // A page that cannot be read (a stale cursor included) restarts from the first page.
      .catch(() => {
        if (generation.current === asked) reload()
      })
      .finally(() => {
        if (generation.current === asked) setLoadingMore(false)
      })
  }
  /** Per-lane "Load more": only lanes paged on their own have more; the rest are complete. */
  const laneHasMore = (key: string | null) => {
    if (lanePaging) return lanes.get(laneIdOf(key))?.hasMore ?? false
    const lane = model?.lanes.find((entry) => entry.key === key)
    const loaded = lane
      ? new Set([
          ...lane.cards.map((card) => card.objectRefId),
          ...(lane.subgroups ?? []).flatMap((group) => group.cards.map((card) => card.objectRefId)),
        ]).size
      : 0
    return Boolean(lastPage?.has_more) && (!lane || loaded < Number(lane.populationCount))
  }
  const laneLoading = (key: string | null) =>
    lanePaging ? (lanes.get(laneIdOf(key))?.loading ?? false) : loadingMore
  const loadMoreLane = (key: string | null) => {
    if (!lanePaging) return loadMore()
    const lane = lanes.get(laneIdOf(key))
    if (!lane || lane.loading || !lane.hasMore) return
    readLane.current(key, lane.cursor, generation.current)
  }

  return { router, t, tDetail, tQuery, root, recordTypeName, openSubject, setOpenSubject, query, state, pages, model, built, customRecordType, cellEdits, propertyVisibility, projectionOptions, recordStatusGroup, recordValues, recordStatusColumn, recordStatusWritable, recordDestinations, recordAllowEmpty, recordPending, canMoveRecord, requestRecordMove, laneLabelOf, moves, moveSource, reload, lastPage, loadMore, loadingMore, lanePaging, laneHasMore, laneLoading, loadMoreLane }
}

/** The first card field's text for a loaded card, from the server rows. */
function kanbanCardTitle(model: KanbanModel | null, objectRefId: string): string | null {
  const column = model?.columns[0]
  if (!model || !column) return null
  for (const lane of model.lanes) {
    const card = lane.cards.find((candidate) => candidate.objectRefId === objectRefId)
    if (card) {
      const value = card.row.cells[column.key]
      return typeof value === 'string' && value ? value : null
    }
  }
  return null
}


export function recordTitle(row: BoardPresentationRow, titleKey: string | undefined): string {
  const value = titleKey ? row.cells[titleKey] : null
  return typeof value === 'string' ? value.trim() : ''
}

/** The test marker convention of the 10.7x plans: a record titled "TEST ...". */
function isTestRecordTitle(title: string): boolean {
  return /^test\b/i.test(title)
}

/**
 * A record of a custom type, shaped as the task card's view so it draws with the very same card
 * (insets, title, context row, footer). Nothing a record does not have is invented: no assignee,
 * no priority mark, no progress.
 */
export function recordCardView(row: BoardPresentationRow, titleKey: string | undefined): TaskCardView {
  const none = { present: false as const, placeholderKey: '' }
  return {
    id: row.recordId ?? row.object_ref_id,
    title: recordTitle(row, titleKey),
    status: 'todo',
    priority: 'medium',
    priorityMark: 'none',
    dueDate: null,
    waitingForPersonName: null,
    dueTone: null,
    labelKeys: [],
    progress: {
      completed: 0,
      total: 0,
      percent: 0,
      labelKey: 'tasks.progress.completed',
      labelParams: { completed: 0, total: 0, percent: 0 },
    },
    assignee: none,
    board: none,
    project: none,
    company: null,
    initiative: none,
    parentTaskId: null,
    childTaskCount: 0,
    person: null,
    updatedAt: '',
    isTest: isTestRecordTitle(recordTitle(row, titleKey)),
  }
}
