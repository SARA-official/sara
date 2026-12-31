'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  BOARD_QUERY_SORT_FIELD_TYPES_V1,
  type BoardQueryFilter,
  type BoardViewQuery,
} from '@sara/contracts'
import { Button, Checkbox, InfoPopover, StateNotice } from '@/design-system'
import { readBoardPrimaryEntity, readBoardSettings } from '@/lib/api/boards'
import { archiveBoardView, BoardViewsApiRequestError, createBoardView, listBoardViews, patchBoardView, saveBoardView, setDefaultBoardView } from '@/lib/api/board-views'
import { toast } from '@/lib/toast'
import { useBoardSwitcher } from './use-board-switcher'
import { useBoardEntitySchema } from '@/features/boards/useBoardEntitySchema'
import { useKanbanGroupFields } from '@/features/boards/BoardKanbanGroupPicker'
import { boardFieldOptionCatalog, describeBoardOption, EMPTY_BOARD_FIELD_OPTION_CATALOG } from '@/features/boards/boardFieldOptions'
import { defaultKanbanGroupField, type KanbanGroupFieldCandidate } from '@/features/boards/boardKanbanModel'
import { queryFromSavedConfig } from '@/features/boards/boardSavedViewAdapter'
import { isBoardProjectionFieldType } from '@/features/boards/boardQueryFieldPicker'
import { RecordDetailPanel, recordDetailSubjectOf } from '@/features/boards/RecordDetailPanel'
import { BoardQueryFilterEditor } from '@/features/boards/BoardQueryFilterEditor'
import { BoardCreateDialog } from '@/features/boards/BoardCreateDialog'
import { BoardRecordCreateDialog } from '@/features/boards/BoardRecordCreateDialog'
import { BoardFieldAuthoringDialog } from '@/features/boards/BoardFieldAuthoringDialog'
import { BoardSettingsPanel } from '@/features/boards/BoardSettingsPanel'
import { TaskQueryTable } from '@/features/boards/TaskQueryTable'
import { formatBoardCellValue } from '@/features/boards/boardPresentation'
import { useBoardQuery, recordCardView } from './use-board-query'
import { useTaskBoardPreferences } from './use-task-board-preferences'
import { taskKeys } from '../model/query-keys'
import { useBoardHeaderActions } from './use-board-header-actions'
import { DEFAULT_TASKS_URL_STATE } from '../model/url-state'
import type { TaskBoardProps } from '../panes/board/contract'
import { visibleBoardTotal } from '../panes/board/visible-columns'
import type { TasksToolbarProps } from '../panes/toolbar/contract'
import { SortMenuBody } from '../panes/toolbar/TasksSortMenu'
import { useBoardTestMode } from './use-board-test-mode'
import fieldStyles from './use-record-board.module.css'

type BoardQuerySort = BoardViewQuery['sort'][number]

const EMPTY_GROUP: KanbanGroupFieldCandidate = {
  param: '', scope: 'object', fieldId: '', name: '', fieldType: 'status', isNative: false,
  nativeColumn: null, optionLabels: {}, archivedOptionKeys: [], groupingMode: 'single',
  moveCapability: 'readonly', unavailable: null,
}
const EMPTY_LANE = '__record_empty_lane__'

/** Record identity and commands configure the canonical task screen; no board UI lives here. */
export function useRecordBoard(boardId: string) {
  const t = useTranslations('boards.query')
  const kt = useTranslations('boards.kanban')
  const root = useTranslations()
  const router = useRouter()
  const testMode = useBoardTestMode()
  const queryClient = useQueryClient()
  const pathname = usePathname()
  const params = useSearchParams()
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [boardCreateOpen, setBoardCreateOpen] = useState(false)
  const [createLane, setCreateLane] = useState<string | null>(null)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [draftQuery, setDraftQuery] = useState<BoardViewQuery | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const binding = useQuery({ queryKey: ['record-board-binding', boardId], queryFn: () => readBoardPrimaryEntity(boardId) })
  const settings = useQuery({ queryKey: ['record-board-settings', boardId], queryFn: () => readBoardSettings(boardId) })
  const schema = useBoardEntitySchema(boardId)
  const data = schema.state.status === 'read' && schema.state.read.read_state === 'loaded' ? schema.state.read.data : null
  const type = data?.entity_types.find(entry => entry.entity_type.id === binding.data?.primaryEntityTypeId &&
    entry.entity_type.status === 'active' && entry.disclosure.resolved)
  const entityTypeKey = type?.entity_type.key ?? ''
  const groupFields = useKanbanGroupFields(schema.state, entityTypeKey)
  const defaultGroup = groupFields.status === 'ready' ? defaultKanbanGroupField(groupFields.candidates) : null
  const group = groupFields.status === 'ready'
    /* An explicit "Columns by" choice (`?group=`) wins; otherwise the object's status field, then
       the default. The status field used to win over the choice, which made the choice inert. */
    ? groupFields.candidates.find(candidate => candidate.param === params.get('group')) ??
      groupFields.candidates.find(candidate => candidate.fieldType === 'status' && candidate.scope === 'object') ?? defaultGroup
    : null
  const groupField = type?.fields.find(field => field.id === group?.fieldId && field.scope === group.scope)
  const titleField = type?.fields.find(field => field.id === type.entity_type.title_field_id && field.readable && field.archived_at === null && field.retired_in_schema_version === null)
  const fields = useMemo(() => (type?.fields ?? []).filter(field => field.readable && field.archived_at === null &&
    field.retired_in_schema_version === null && isBoardProjectionFieldType(field.field_type)).sort((a, b) =>
    a.id === titleField?.id ? -1 : b.id === titleField?.id ? 1 : a.sort_order - b.sort_order), [type, titleField?.id])
  const optionCatalog = useMemo(() => data ? boardFieldOptionCatalog(data) : EMPTY_BOARD_FIELD_OPTION_CATALOG, [data])
  const viewId = params.get('savedView') ?? settings.data?.defaultViewId
  const views = useQuery({ queryKey: ['record-board-views', boardId], queryFn: () => listBoardViews(boardId), enabled: binding.isSuccess && binding.data.primaryEntityTypeId !== null && entityTypeKey !== 'task' })
  const savedView = (viewId ? views.data?.find(view => view.id === viewId) :
    views.data?.find(view => view.visibility === 'private' && view.is_default) ?? views.data?.find(view => view.visibility === 'shared' && view.is_default)) ?? null
  const savedQuery = data && savedView?.config ? queryFromSavedConfig(savedView.config, data, boardId, entityTypeKey) : null
  // A saved query is unresolved while its schema is loading, not invalid.
  const invalidView = views.isError || Boolean(views.isSuccess && settings.isSuccess && data && type &&
    ((viewId && !savedView) || (savedView && !savedQuery)))
  const baseQuery = draftQuery ?? savedQuery ?? { scope: { entity_type_key: entityTypeKey, board_id: boardId }, filter: null, sort: [] }
  const search = params.get('search') ?? params.get('q') ?? ''
  const clauses: BoardQueryFilter[] = baseQuery.filter ? [baseQuery.filter] : []
  if (search.trim() && titleField)
    clauses.push({ kind: 'condition', field_key: titleField.key, field_type: 'text', operator: 'contains', value: search.trim() })
  const query: BoardViewQuery = { ...baseQuery, filter: clauses.length > 1 ? { kind: 'group', operator: 'and', filters: clauses } : clauses[0] ?? null }
  // The table echoes the effective query (base filter plus URL title search). Keep the base filter so the
  // search is applied exactly once per request and clearing it returns to the base filter.
  const handleTableQueryChange = (echoed: BoardViewQuery) => {
    const next: BoardViewQuery = { ...echoed, filter: baseQuery.filter }
    setDraftQuery(current => current && JSON.stringify(current) === JSON.stringify(next) ? current : next)
  }
  const isTaskBoard = binding.data?.primaryEntityTypeId === null || entityTypeKey === 'task'
  const ready = Boolean(!isTaskBoard && type && titleField && group && group.unavailable === null && !invalidView && views.isSuccess && settings.isSuccess)
  const board = useBoardQuery({
    enabled: ready,
    boardId, entityTypeKey, fields: fields.map(field => ({ scope: field.scope, field_id: field.id })),
    groupField: group ?? EMPTY_GROUP, savedQuery: query, groupOrder: 'option', showEmptyGroups: true,
    moveView: null, optionCatalog, schema: schema.state,
  })
  const [viewBusy, setViewBusy] = useState(false)
  const preferences = useTaskBoardPreferences(() => toast.error({ title: t('savedView.saveFailed') }), boardId)
  const writeParams = useCallback((patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params)
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value)
      else next.delete(key)
    }
    if (pathname === '/tasks') next.set('board', boardId)
    if (pathname === '/boards/query') next.set('boardId', boardId)
    router.replace(`${pathname}?${next}`, { scroll: false })
  }, [boardId, params, pathname, router])
  const rememberedBoard = useRef<string | null>(null)
  useEffect(() => {
    if (!ready || !preferences.ready || rememberedBoard.current === boardId || preferences.lastBoardId === boardId) return
    rememberedBoard.current = boardId
    preferences.save({ tasks_last_board_id: boardId })
  }, [ready, preferences.ready, preferences.lastBoardId, preferences.save, boardId])
  const viewDirty = Boolean(draftQuery && savedQuery && JSON.stringify(draftQuery) !== JSON.stringify(savedQuery))
  const runViewAction = async (action: () => Promise<string | null>) => {
    setViewBusy(true)
    try {
      const nextViewId = await action()
      await queryClient.invalidateQueries({ queryKey: ['record-board-views', boardId] })
      await queryClient.invalidateQueries({ queryKey: ['record-board-settings', boardId] })
      setDraftQuery(null)
      if (nextViewId) writeParams({ savedView: nextViewId })
    } catch (error) {
      toast.error({ title: error instanceof BoardViewsApiRequestError && error.status === 403 ? t('savedView.forbidden')
        : error instanceof BoardViewsApiRequestError && error.code === 'BOARD_VIEW_VERSION_CONFLICT' ? t('savedView.conflict') : t('savedView.saveFailed') })
    } finally {
      setViewBusy(false)
    }
  }
  const savedViewTabs = (views.data ?? []).map((entry, index) => {
    const config = entry.config
    const name = entry.name?.trim() ?? ''
    return {
      id: entry.id,
      label: name || t('savedView.ordinal', { number: index + 1 }),
      isDefault: entry.is_default,
      isPrivate: entry.visibility === 'private',
      renameValue: name,
      onRename: (next: string) => void runViewAction(async () => { await patchBoardView(boardId, entry.id, entry.version, { name: next || null }); return null }),
      visibilityLabel: entry.visibility === 'private' ? t('savedView.makeShared') : t('savedView.makePrivate'),
      onToggleVisibility: () => void runViewAction(async () => {
        await patchBoardView(boardId, entry.id, entry.version, { visibility: entry.visibility === 'private' ? 'shared' : 'private' }); return null }),
      onDelete: () => void runViewAction(async () => {
        await archiveBoardView(boardId, entry.id, entry.version)
        if (entry.id === savedView?.id) writeParams({ savedView: null })
        return null }),
      dirty: entry.id === savedView?.id && viewDirty,
      onSelect: () => { setDraftQuery(null); writeParams({ savedView: entry.id }) },
      onDuplicate: config ? () => void runViewAction(async () =>
        (await createBoardView(boardId, 'private', { ...config, query: entry.id === savedView?.id ? baseQuery : config.query })).id) : undefined,
      onSetDefault: config && !entry.is_default ? () => void runViewAction(async () => { await setDefaultBoardView(boardId, entry.id); return null }) : undefined,
      setDefaultLabel: entry.visibility === 'private' ? t('savedView.setMyDefault') : t('savedView.setBoardDefault'),
      onSave: config && entry.id === savedView?.id ? () => void runViewAction(async () => {
        await saveBoardView(boardId, entry.id, entry.version, { ...config, query: baseQuery }); return null
      }) : undefined,
    }
  })
  const openCreate = (lane: string | null = null) => { setCreateLane(lane); setCreateOpen(true) }
  const rows = board.recordValues?.rows ?? []
  const titleKey = titleField?.id
  const labels: Record<string, string> = { [EMPTY_LANE]: kt('emptyLane'), ...(group?.optionLabels ?? {}) }
  const colors = Object.fromEntries((groupField?.options ?? []).flatMap(option => option.color ? [[option.key, option.color]] : []))
  const columns = (board.model?.lanes ?? []).map(lane => ({
    status: lane.key ?? EMPTY_LANE,
    count: lane.populationCount,
    items: lane.cards.map(card => ({ ...recordCardView(card.row, titleKey), id: card.objectRefId })),
  }))
  const moveRecord = async (id: string, target: string) => {
    const lane = board.model?.lanes.find(entry => entry.cards.some(card => card.objectRefId === id))
    if (!lane) return
    await board.requestRecordMove({ objectRefId: id, sourceLaneKey: lane.key, targetLaneKey: target === EMPTY_LANE ? null : target, beforeObjectRefId: null })
  }
  const error = binding.isError || settings.isError ? t('boardUnavailable') : schema.state.status === 'failed' ||
    (binding.isSuccess && data && !isTaskBoard && (!type || !group || group.unavailable !== null || !titleField)) ? t('primaryTypeUnavailable') : invalidView ? t('savedView.invalidDetail') :
    board.state.status === 'failed' ? board.state.message : ready && board.state.status === 'read' &&
      board.state.envelope.read_state === 'loaded' && !board.model ? kt('invalid') : null
  useEffect(() => { if (error) toast.error({ title: error }) }, [error])
  useEffect(() => { setSelectedIds(current => current.filter(id => rows.some(row => row.object_ref_id === id))) }, [board.pages])
  const disclosure = board.state.status === 'read' && board.state.envelope.read_state !== 'loaded'
    ? board.state.envelope.disclosure_lines : schema.state.status === 'read' && schema.state.read.read_state !== 'loaded'
      ? schema.state.read.disclosure_lines : []
  const notice = <>
    {error ? <div className={fieldStyles.failure}><StateNotice kind="error" message={error} action={{ label: kt('retry'), onAction: () => {
      void binding.refetch(); void settings.refetch(); schema.reload(); board.reload()
    } }} /></div> : null}
    {disclosure.length ? <InfoPopover label={kt('caption')}>{disclosure.map(line => <p key={line}>{line}</p>)}</InfoPopover> : null}
    {board.model && (board.model.groupsHasMore || board.model.sectionState !== 'complete' || board.model.unplacedObjectRefIds.length > 0 || Number(board.model.hiddenGroupCount ?? '0') > 0) ?
      <InfoPopover label={kt('caption')}>
        {board.model.groupsHasMore ? <p>{kt('moreLanesUnknown')}</p> : null}
        {board.model.sectionState !== 'complete' ? <p>{kt(board.model.sectionState === 'unavailable' ? 'sectionUnavailable' : 'sectionPartial')}</p> : null}
        {board.model.unplacedObjectRefIds.length > 0 ? <p>{kt('unplaced', { count: board.model.unplacedObjectRefIds.length })}</p> : null}
        {board.model.hiddenGroupCount && board.model.hiddenGroupCount !== '0' ? <p>{t('group.hidden', { count: board.model.hiddenGroupCount })}</p> : null}
        <Button variant="secondary" size="sm" onClick={() => writeParams({ view: 'table' })}>{root('tasks.views.table')}</Button>
      </InfoPopover> : null}
    {/* On the board the columns end with their own quiet load-more row (configuration.loadMore). */}
    {board.lastPage?.has_more && (params.get('view') === 'table' || params.get('view') === 'list') ? <Button variant="secondary" size="sm" loading={board.loadingMore} onClick={board.loadMore}>{kt('loadMore')}</Button> : null}
  </>
  const setSort = (sort: BoardQuerySort[]) => setDraftQuery({ ...baseQuery, sort })
  const view = params.get('view') === 'table' || params.get('view') === 'list' ? 'table' as const : 'board' as const
  const resolving = binding.isPending || schema.state.status === 'loading' || schema.state.status === 'idle' || settings.isPending || Boolean(!isTaskBoard && views.isPending)
  const switcher = useBoardSwitcher(preferences)
  /* One number for the same set: the open board's count in the picker and next to its title is the
     body's own total for the current Test mode, never the server total that includes hidden items. */
  const bodyTotal = board.model ? visibleBoardTotal(columns, testMode.showTestData) : undefined
  const recordBoardOptions = switcher.recordBoards.map(entry =>
    entry.id === boardId && bodyTotal !== undefined ? { ...entry, count: bodyTotal } : entry)
  if (settings.data && !recordBoardOptions.some(entry => entry.id === boardId) && !switcher.taskBoards.some(entry => entry.id === boardId)) {
    recordBoardOptions.push({
      id: boardId, label: settings.data.name, count: null, isTest: undefined,
      isFavorite: preferences.favoriteBoardIds.includes(boardId),
    })
  }
  const headerActions = useBoardHeaderActions({ onArchived: () => router.replace('/boards') })
  const toolbarProps: TasksToolbarProps & { createDisabled?: boolean } = {
    testMode: { checked: testMode.showTestData, onCheckedChange: testMode.setShowTestData },
    layoutPending: resolving, showLenses: false, lenses: [], activeLens: 'everything', onLensChange: () => {},
    view, onViewChange: next => writeParams({ view: next === 'board' ? 'kanban' : 'table' }),
    search, onSearchChange: value => writeParams({ search: value, q: null }), searchExpanded: searchExpanded || Boolean(search), onSearchExpandedChange: setSearchExpanded,
    filters: { ...DEFAULT_TASKS_URL_STATE, boardId }, onFiltersChange: change => {
      if ('boardId' in change && change.boardId !== boardId) {
        if (!change.boardId) router.push('/tasks?view=board')
        else switcher.openBoard(change.boardId)
      }
    },
    boardOptions: switcher.taskBoards, recordBoardOptions, onOpenRecordBoard: switcher.openBoard, currentRecordBoardId: boardId,
    statusOptions: [], priorityOptions: [], sort: DEFAULT_TASKS_URL_STATE.sort, onSortChange: () => {},
    onCreateTask: () => openCreate(), createDisabled: !ready || type?.entity_type.entity_kind !== 'custom',
    onManageColumns: () => setColumnsOpen(true), manageColumnsBusy: !ready || !groupField,
    /* "Columns by" (prototype v7): the board's own groupable fields. The property editor stays in
       the board menu ("Manage fields"); this control only chooses what forms the columns. */
    groupControls: {
      groupBy: 'status', onGroupByChange: () => {}, disabled: !ready,
      fieldOptions: {
        options: groupFields.status === 'ready' ? groupFields.candidates.map(candidate => ({ key: candidate.param, label: candidate.name })) : [],
        value: group?.param ?? null,
        onValueChange: key => writeParams({ group: key }),
      },
    },
    onCreateBoard: () => setBoardCreateOpen(true),
    onBoardSettings: () => setSettingsOpen(true), onRenameBoard: headerActions.rename,
    onArchiveBoard: id => headerActions.archive(id), groupLabel: groupField?.name, favoriteBusy: preferences.saving || !preferences.ready,
    onToggleFavorite: id => preferences.save({ tasks_favorite_board_ids: preferences.favoriteBoardIds.includes(id)
      ? preferences.favoriteBoardIds.filter(entry => entry !== id) : [...preferences.favoriteBoardIds, id] }),
    recordControls: {
      createLabel: t('recordCreate.newOf', { type: type?.entity_type.name_singular ?? '' }), createShortLabel: root('tasks.actions.createShort'), searchLabel: t('searchTitle'),
      savedViews: { groupLabel: t('savedView.label'), dirtyLabel: t('savedView.unsavedChanges'), defaultLabel: t('savedView.default'), privateLabel: t('savedView.private'),
        addLabel: t('savedView.add'),
        onAdd: savedView?.config ? () => void runViewAction(async () => (await createBoardView(boardId, 'private', { ...savedView.config!, query: baseQuery })).id) : undefined, duplicateLabel: t('savedView.duplicate'),
        saveLabel: t('savedView.save'), renameLabel: t('savedView.rename'), deleteLabel: t('savedView.delete'),
        deleteTitle: t('savedView.deleteTitle'), deleteVerb: t('savedView.deleteVerb'), deleteConsequence: t('savedView.deleteConsequence'),
        cancelLabel: t('savedView.cancel'), activeId: savedView?.id ?? null, busy: viewBusy, tabs: savedViewTabs,
        onLeave: () => writeParams({ savedView: null }), onReset: () => setDraftQuery(null) },
      filterDisabled: !ready, filterCount: clauses.length,
      filterContent: <BoardQueryFilterEditor value={baseQuery.filter} fields={type?.fields ?? []} onChange={filter => setDraftQuery({ ...baseQuery, filter })} />,
      sortDisabled: !ready,
      sortContent: <SortMenuBody
        options={[{ key: '__none__', label: t('sortAuthoring.none') },
          ...fields.filter(field => BOARD_QUERY_SORT_FIELD_TYPES_V1.some(kind => kind === field.field_type)).map(field => ({ key: field.key, label: field.name }))]}
        value={baseQuery.sort[0]?.field_key ?? '__none__'}
        onValueChange={key => {
          const field = fields.find(field => field.key === key)
          setSort(field ? [{ field_key: field.key, field_type: field.field_type as BoardQuerySort['field_type'], direction: baseQuery.sort[0]?.direction ?? 'asc', nulls: null }] : [])
        }}
        direction={baseQuery.sort[0]?.direction ?? null}
        onDirectionChange={direction => setSort(baseQuery.sort.map((sort, index) => index === 0 ? { ...sort, direction } : sort))}
      />,
      displayContent: <>
        <p className={fieldStyles.groupTitle}>{t('displayFields')}</p>
        <div className={fieldStyles.fieldList}>{fields.filter(field => field.id !== titleKey && field.id !== group?.fieldId).map(field => <label className={fieldStyles.fieldRow} key={field.id}>
          <span className={fieldStyles.fieldName}>{field.name}</span>
          <Checkbox checked={!board.propertyVisibility.hidden.has(field.id)} disabled={!board.propertyVisibility.ready || board.propertyVisibility.saving}
            onCheckedChange={checked => { void board.propertyVisibility.setVisible(field.id, checked === true) }} />
        </label>)}</div>
      </>,
    },
  }
  const boardProps: TaskBoardProps<string> = {
    columns, showTestData: testMode.showTestData, density: 'comfortable', activeTaskId: board.openSubject?.objectRefId ?? null, selectedIds,
    onToggleSelected: id => setSelectedIds(current => current.includes(id) ? current.filter(entry => entry !== id) : [...current, id]),
    onOpenTask: id => { const row = rows.find(row => row.object_ref_id === id); if (row) board.setOpenSubject(recordDetailSubjectOf(row, titleKey)) },
    onMoveTask: (id, target) => { void moveRecord(id, target) }, movingTaskIds: [...board.recordPending],
    moveAnnouncement: board.cellEdits.announcement?.message ?? null, onCreateTask: lane => openCreate(lane), composerFocusRequest: 0,
    excludedCount: board.model?.unplacedObjectRefIds.length ?? 0, onShowList: () => writeParams({ view: 'table' }),
    configuration: { labels, colors, plainCards: true, createLabel: type?.entity_type.name_singular,
      canMove: board.canMoveRecord, destinationKeys: [...board.recordDestinations, ...(board.recordAllowEmpty ? [EMPTY_LANE] : [])],
      onCreateInLane: lane => openCreate(lane === EMPTY_LANE ? null : lane),
      /* v7 card slots (round 3): the record's key (a unique field that is not the title) on the meta
         line right, every other shown field as a quiet row. Option, status and person values say what
         they are and stand alone; numbers and text carry their field name. */
      renderCardMeta: item => {
        const row = rows.find(row => row.object_ref_id === item.id)
        const model = board.model
        if (!row || !model) return null
        const keyField = fields.find(field => field.is_unique && field.id !== titleKey)
        const textOf = (column: (typeof model.columns)[number], value: unknown): ReactNode => {
          const optionBacked = column.fieldType === 'select' || column.fieldType === 'status' || column.fieldType === 'multi_select'
          if (optionBacked) {
            const keys = Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : typeof value === 'string' ? [value] : []
            return keys.map(key => describeBoardOption(column.options, key).label).join(', ')
          }
          return column.renderCell ? column.renderCell(value, row) : formatBoardCellValue(value)
        }
        const shown = model.columns.filter(column => column.key !== titleKey && !board.propertyVisibility.hidden.has(column.key))
        const filled = (value: unknown) => !(value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0))
        const keyColumn = keyField ? shown.find(column => column.key === keyField.id) : undefined
        return {
          id: keyColumn && filled(row.cells[keyColumn.key]) ? textOf(keyColumn, row.cells[keyColumn.key]) : null,
          fields: shown.filter(column => column !== keyColumn && filled(row.cells[column.key])).map(column => {
            const selfExplaining = column.fieldType === 'select' || column.fieldType === 'status' || column.fieldType === 'multi_select' || column.fieldType === 'user'
            return { key: column.key, label: selfExplaining ? undefined : column.header, value: textOf(column, row.cells[column.key]) }
          }),
        }
      },
      loadMore: {
        label: kt('loadMore'),
        hasMore: status => board.laneHasMore(status === EMPTY_LANE ? null : status),
        loading: status => board.laneLoading(status === EMPTY_LANE ? null : status),
        onLoad: status => board.loadMoreLane(status === EMPTY_LANE ? null : status),
      },
    },
    layout: { ...preferences.layout, columnOrder: columns.map(column => column.status),
      collapsedColumns: preferences.layout.collapsedQueryGroups, expandedTestColumns: preferences.layout.expandedQueryTestGroups },
    onLayoutChange: patch => preferences.updateLayout({
      ...(patch.collapsedColumns ? { collapsedQueryGroups: patch.collapsedColumns } : {}),
      ...(patch.expandedTestColumns ? { expandedQueryTestGroups: patch.expandedTestColumns } : {}),
      ...(patch.scrollLeft !== undefined ? { scrollLeft: patch.scrollLeft } : {}),
    }),
    onManageColumns: () => setColumnsOpen(true),
  }
  const overlays: ReactNode = <>
    <BoardCreateDialog open={boardCreateOpen} onOpenChange={setBoardCreateOpen} onCreated={createdBoard => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'directory'] })
      void queryClient.invalidateQueries({ queryKey: ['boards', 'directory'] })
      void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      router.push(`/tasks?board=${encodeURIComponent(createdBoard.id)}`)
      toast.success({ title: root('boards.directory.boardCreated', { name: createdBoard.name }) })
    }} />
    <RecordDetailPanel boardId={boardId} subject={board.openSubject} onClose={() => board.setOpenSubject(null)} schema={schema.state}
      entityTypeKey={entityTypeKey} optionCatalog={optionCatalog} />
    {type?.entity_type.entity_kind === 'custom' && type.entity_type.title_field_id ? <BoardRecordCreateDialog boardId={boardId}
      entityType={type.entity_type} fields={type.fields} open={createOpen} onOpenChange={setCreateOpen}
      presetDrafts={group && createLane !== null ? { [group.fieldId]: createLane } : undefined}
      onCreated={() => { setCreateOpen(false); board.reload() }} /> : null}
    {type && groupField ? <BoardFieldAuthoringDialog objectTypeKey={entityTypeKey} entityTypeId={type.entity_type.id}
      entityTypeName={type.entity_type.name_singular} schemaVersion={type.entity_type.schema_version} field={groupField} columnStatus
      open={columnsOpen} onOpenChange={setColumnsOpen} onSaved={() => { schema.reload(); board.reload() }} /> : null}
    <BoardSettingsPanel boardId={boardId} primaryTypeName={type?.entity_type.name_singular ?? null}
      open={settingsOpen} onOpenChange={setSettingsOpen} onManageFields={() => { setSettingsOpen(false); setColumnsOpen(true) }}
      onScopesChanged={() => board.reload()} fieldCount={fields.length} onArchived={() => router.replace('/boards')} />
  </>
  const table = ready ? <TaskQueryTable boardId={boardId} entityTypeKey={entityTypeKey} view="table"
    projection={{ row_mode: 'projected', fields: fields.map(field => ({ scope: field.scope, field_id: field.id })), include_membership: true }}
    savedQuery={query} onQueryChange={handleTableQueryChange} schema={schema.state} optionCatalog={optionCatalog} /> : null
  return { toolbarProps, boardProps: ready && board.model && board.model.sectionState !== 'unavailable' ? boardProps : null, overlays, notice, table, view, heading: settings.data?.name ?? '',
    /* The first page of the board counts as loading too, so no blank area stands between schema and cards. */
    loading: resolving || (ready && board.state.status === 'loading'), isTaskBoard }
}
