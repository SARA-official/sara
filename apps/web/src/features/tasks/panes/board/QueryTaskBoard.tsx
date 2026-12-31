'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import { TASK_READ_MODEL_MAX_TASK_IDS, type TaskReadModelQuery } from '@sara/contracts'

import { Button, InfoPopover, StateNotice } from '@/design-system'
import { BoardEditableCell } from '@/features/boards/BoardEditableCell'
import { isBoardCellEditable } from '@/features/boards/boardCellEditing'
import {
  applyKanbanPlacements,
  kanbanMetricDisplays,
  type KanbanMetricFormatters,
} from '@/features/boards/boardKanbanModel'
import { kanbanCommandForDrop } from '@/features/boards/boardKanbanDnd'
import type { KanbanMoveAnnouncement } from '@/features/boards/useBoardKanbanMoves'
import {
  formatBoardCellValue,
  type BoardPresentationRow,
} from '@/features/boards/boardPresentation'
import {
  RecordDetailPanel,
  recordDetailSubjectOf,
  taskDetailHref,
} from '@/features/boards/RecordDetailPanel'
import { TASK_QUERY_ENTITY_TYPE_KEY } from '@/features/boards/TaskQueryTable'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import { getTaskReadModel } from '@/lib/api/tasks'
import { resolveClientTimezone } from '@/lib/locale-cookie'
import { toast } from '@/lib/toast'
import { useBoardQuery, recordCardView, type BoardQueryOptions } from '../../data/use-board-query'
import { TASK_READ_MODEL_STALE_TIME_MS } from '../../data/tasks-read-model'
import { useTaskBoardRealtime } from '../../data/use-task-board-realtime'
import { useTaskMove } from '../../data/use-task-move'
import { DEFAULT_TASK_BOARD_LAYOUT } from '../../model/board-layout'
import { taskKeys } from '../../model/query-keys'
import { toTaskPageView, type TaskCardView } from '../../model/read-model'
import { BoardColumnsSkeleton } from './BoardLoadingSkeleton'
import { TaskBoard } from './TaskBoard'
import styles from './TaskBoard.module.css'
import type { TaskBoardColumnView } from './contract'

/** Query data and commands adapted to the one TaskBoard; no board markup lives here. */
export function QueryTaskBoard(props: BoardQueryOptions) {
  const data = useBoardQuery(props)
  const { t, tQuery, root, state, model, moves, moveSource, propertyVisibility, cellEdits } = data
  const taskT = useTranslations('tasks')
  const propertiesT = useTranslations('boards.kanban.properties')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const nativeTasks =
    props.entityTypeKey === undefined || props.entityTypeKey === TASK_QUERY_ENTITY_TYPE_KEY
  useTaskBoardRealtime(nativeTasks, data.reload)
  const [selection, setSelection] = useState<readonly string[]>([])
  const [collapsed, setCollapsed] = useState<readonly string[]>([])
  const loadedIdsKey = JSON.stringify(
    model?.lanes.flatMap((lane) => lane.cards.map((card) => card.objectRefId)) ?? []
  )
  useEffect(() => {
    const loaded = new Set<string>(JSON.parse(loadedIdsKey))
    setSelection((current) =>
      current.every((id) => loaded.has(id)) ? current : current.filter((id) => loaded.has(id))
    )
  }, [loadedIdsKey])
  const ids = useMemo(
    () =>
      nativeTasks && props.taskCards && model
        ? [
            ...new Set(
              model.lanes.flatMap((lane) =>
                lane.cards.flatMap((card) => (card.row.recordId ? [card.row.recordId] : []))
              )
            ),
          ]
        : [],
    [nativeTasks, props.taskCards, model]
  )
  const chunks = useMemo(() => {
    const queries: TaskReadModelQuery[] = []
    for (let offset = 0; offset < ids.length; offset += TASK_READ_MODEL_MAX_TASK_IDS) {
      const taskIds = ids.slice(offset, offset + TASK_READ_MODEL_MAX_TASK_IDS)
      queries.push({ task_ids: taskIds, page: 1, page_size: taskIds.length, flow_projection: true })
    }
    return queries
  }, [ids])
  const reads = useQueries({
    queries: chunks.map((query) => ({
      queryKey: taskKeys.readModel(query),
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        toTaskPageView(await getTaskReadModel(query, signal)),
      staleTime: TASK_READ_MODEL_STALE_TIME_MS,
    })),
  })
  const taskModels = new Map<string, TaskCardView>()
  for (const read of reads) for (const item of read.data?.items ?? []) taskModels.set(item.id, item)
  const completion = useTaskMove({
    onMoved: data.reload,
    onFailure: (failure) => toast.error({ title: root(failure.messageKey, failure.params) }),
  })
  const announcement: KanbanMoveAnnouncement | null = data.recordStatusGroup
    ? cellEdits.announcement
    : moves.announcement
  useEffect(() => {
    if (!announcement) return
    if (
      data.recordStatusGroup ||
      announcement.status === 'failed' ||
      announcement.status === 'not_sent'
    )
      toast.error({ title: announcement.message })
    else if (announcement.status === 'moved') toast.success({ title: announcement.message })
    else toast.info({ title: announcement.message })
  }, [announcement?.id, announcement?.message])
  useEffect(() => {
    if (state.status === 'failed')
      toast.error({
        title: state.code === 'CONTRACT_INVALID' ? tQuery('contractInvalid') : state.message,
      })
    if (propertyVisibility.error) toast.error({ title: propertiesT('preferenceUnavailable') })
  }, [state, propertyVisibility.error, propertiesT, tQuery])
  const retry = () => {
    data.reload()
    for (const read of reads) void read.refetch()
  }
  /* Said where the columns would start, not only behind the details button. */
  const failure = (message: string) => (
    <div className={styles.failure}>
      <StateNotice action={{ label: t('retry'), onAction: retry }} kind="error" message={message} />
    </div>
  )
  const detailsRef = useRef<ReactNode>(null)
  detailsRef.current = null
  // Semantic identity, not reconstructed field/model object identities: publishing details into
  // the parent must not turn a subgroup object rebuilt on render into a render loop.
  const detailsKey = JSON.stringify({
    state: state.status === 'read' ? { read: state.envelope.read_state, storage: state.envelope.storage_state,
      disclosures: state.envelope.disclosure_lines,
      metrics: state.envelope.read_state === 'loaded' ? state.envelope.data.metrics : null } : state,
    placements: [...moves.placements], denial: moves.denial, source: moveSource,
    group: props.groupField, moveView: props.moveView?.status,
    hidden: props.hiddenGroupKeys, labels: props.savedMetricLabels, locale: rawLocale,
    nativeReads: reads.map((read) => read.status), taskModels: taskModels.size,
  })
  useEffect(() => {
    props.onDetailsChange?.(detailsRef.current)
  }, [props.onDetailsChange, detailsKey])
  useEffect(() => () => props.onDetailsChange?.(null), [props.onDetailsChange])
  if (state.status === 'loading' || reads.some((read) => read.isPending)) return <BoardColumnsSkeleton />
  if (state.status === 'failed') {
    return failure(state.code === 'CONTRACT_INVALID' ? tQuery('contractInvalid') : state.message)
  }
  if (state.envelope.read_state !== 'loaded' || state.envelope.storage_state !== 'present') {
    detailsRef.current = <>{state.envelope.disclosure_lines.map((line) => <p key={line}>{line}</p>)}</>
    return null
  }
  if (!model) {
    return failure(t('invalid'))
  }
  if (reads.some((read) => read.isError) || ids.some((id) => !taskModels.has(id)) ||
    (nativeTasks && props.taskCards && model.lanes.some((lane) => lane.cards.some((card) => !card.row.recordId)))) {
    return failure(taskT('board.cardDetailsUnavailable'))
  }

  const placed = applyKanbanPlacements(model, moves.placements)
  const rows = new Map<string, BoardPresentationRow>()
  for (const lane of placed.lanes)
    for (const card of lane.cards) rows.set(card.objectRefId, card.row)
  const labelOf = (key: string | null) => (key === null ? t('emptyLane') : data.laneLabelOf(key))
  const collapseKey = (key: string | null) =>
    `${model.grouping.field.scope}:${model.grouping.field.field_id}:${key ?? '\\u0000empty'}`
  const keys = new Map<string, { parent: string | null; child?: string | null }>()
  const columns: TaskBoardColumnView<string>[] = []
  const labels: Record<string, string> = {}
  const cardView = (row: BoardPresentationRow): TaskCardView => {
    const task = row.recordId ? taskModels.get(row.recordId) : undefined
    if (task) return { ...task, id: row.object_ref_id }
    return { ...recordCardView(row, model.columns[0]?.key), id: row.object_ref_id }
  }
  for (const lane of placed.lanes) {
    const parts = lane.subgroups ?? [lane]
    for (const part of parts) {
      const key = JSON.stringify(lane.subgroups ? [lane.key, part.key] : [lane.key])
      keys.set(key, { parent: lane.key, ...(lane.subgroups ? { child: part.key } : {}) })
      labels[key] = lane.subgroups
        ? `${labelOf(lane.key)} · ${(props.subgroupLabel ?? labelOf)(part.key)}`
        : labelOf(lane.key)
      columns.push({
        status: key,
        count: part.populationCount,
        items: part.cards.map((card) => cardView(card.row)),
      })
    }
  }
  const pending = data.recordStatusGroup ? data.recordPending : moves.pendingObjectRefIds
  const moveReason = data.recordStatusGroup
    ? data.recordStatusWritable
      ? null
      : 'readonly_group_field'
    : props.groupField.moveCapability === 'multivalue'
      ? 'multivalue_group_field'
      : !props.moveView
        ? 'no_saved_view'
        : props.moveView.status !== 'ready'
          ? `move_view_${props.moveView.status}`
          : !moveSource
            ? 'view_grouped_differently'
            : props.groupField.moveCapability === 'readonly'
              ? 'readonly_group_field'
              : moves.denial
  const allowEmpty = data.recordStatusGroup
    ? data.recordAllowEmpty
    : moveSource !== null &&
      moveSource.customFieldId !== null &&
      !(props.hiddenGroupKeys ?? []).includes(null)
  const destinationKeys = [...keys]
    .filter(
      ([, key]) =>
        key.child === undefined &&
        (key.parent === null
          ? allowEmpty
          : data.recordStatusGroup
            ? data.recordDestinations.includes(key.parent)
            : !props.groupField.archivedOptionKeys.includes(key.parent) &&
              (props.groupField.isNative ||
                props.groupField.fieldType !== 'select' ||
                Object.prototype.hasOwnProperty.call(props.groupField.optionLabels, key.parent)))
    )
    .map(([key]) => key)
  const canMove = (id: string) =>
    !moveReason &&
    !model.grouping.subgroup &&
    !pending.has(id) &&
    (data.recordStatusGroup
      ? data.canMoveRecord(id)
      : Boolean(
          moveSource?.subjectFor(id) &&
          (moveSource.customFieldId === null || moveSource.subjectFor(id)?.cellToken !== undefined)
        ))
  const formatters: KanbanMetricFormatters = {
    locale,
    formatDate: (value, kind) =>
      formatDisplayDate(locale, value, 'dense', kind === 'date' ? 'UTC' : resolveClientTimezone()),
    label: (descriptor) =>
      props.savedMetricLabels?.[descriptor.key]?.trim() ||
      (descriptor.field === null
        ? t(`metric.${descriptor.operation}`)
        : t(`metric.${descriptor.operation}`, { field: descriptor.field.name })),
    explanation: (result) =>
      result.state === 'unavailable'
        ? t(`metricReason.${result.unavailable_reason}`)
        : result.empty_reason !== null
          ? t(`metricReason.${result.empty_reason}`)
          : null,
  }
  const metrics = (results: Readonly<typeof model.global.results>, stale = false) => (
    <dl>
      {kanbanMetricDisplays(model.descriptors, results, stale, formatters).map((metric) => (
        <div key={metric.key}>
          <dt>{metric.label}</dt>
          <dd data-metric-state={metric.state}>
            {metric.state === 'unavailable'
              ? t('metricState.unavailable')
              : (metric.displayValue ?? t('metricEmpty'))}
            {metric.state !== 'complete' ? ` · ${t(`metricState.${metric.state}`)}` : null}
            {metric.explanation ? <p>{metric.explanation}</p> : null}
          </dd>
        </div>
      ))}
    </dl>
  )
  const showProperties = (item: TaskCardView) => {
    const row = rows.get(item.id)
    if (!row || model.columns.length <= 1) return null
    const current = cellEdits.applyTo([row])[0] ?? row
    return (
      <InfoPopover label={propertiesT('more', { count: model.columns.length - 1 })}>
        {model.columns.slice(1).map((column) => {
          const visible = !propertyVisibility.hidden.has(column.key)
          const render = (value: unknown) =>
            column.renderCell ? column.renderCell(value, current) : formatBoardCellValue(value)
          return (
            <div key={column.key}>
              <strong>{column.header}</strong>
              {column.fieldType && isBoardCellEditable(current, column) ? (
                <BoardEditableCell
                  column={{ ...column, fieldType: column.fieldType }}
                  row={current}
                  display={render(current.cells[column.key])}
                  renderValue={render}
                  status={cellEdits.statusOf(current.object_ref_id, column.key)}
                  conflictDraft={cellEdits.conflictDraftOf(current.object_ref_id, column.key)}
                  onCommit={(change) => void cellEdits.commit(current, column, change)}
                  onResolveConflict={(choice) =>
                    void cellEdits.resolveConflict(current, column, choice)
                  }
                />
              ) : (
                render(current.cells[column.key])
              )}
              <Button
                variant="ghost"
                size="xs"
                disabled={!propertyVisibility.ready || propertyVisibility.saving}
                onClick={() => void propertyVisibility.setVisible(column.key, !visible)}
              >
                {propertiesT(visible ? 'hide' : 'show', { name: column.header })}
              </Button>
            </div>
          )
        })}
      </InfoPopover>
    )
  }
  detailsRef.current = (
    <>

        <p>{t('groupedBy', { field: model.grouping.name })}</p>
        {model.grouping.subgroup ? (
          <p>{t('subgroupedBy', { field: model.grouping.subgroup.name })}</p>
        ) : null}
        {metrics(model.global.results)}
        {placed.lanes.map((lane) => (
          <section key={lane.key ?? ''}>
            <h3>{labelOf(lane.key)}</h3>
            {metrics(lane.results, lane.metricsStale)}
            {lane.subgroups?.map((subgroup) => (
              <section key={subgroup.key ?? ''}>
                <h4>{(props.subgroupLabel ?? labelOf)(subgroup.key)}</h4>
                {metrics(subgroup.results)}
              </section>
            ))}
            {props.onHideGroup && lane.key !== null ? (
              <Button variant="ghost" size="sm" onClick={() => props.onHideGroup?.(lane.key!)}>
                {t('hideLane', { lane: labelOf(lane.key) })}
              </Button>
            ) : null}
          </section>
        ))}
        {model.sectionState === 'unavailable' ? (
          <p>{t('sectionUnavailable')}</p>
        ) : model.sectionState === 'partial' ? (
          <p>{t('sectionPartial')}</p>
        ) : null}
        {!model.groupsAreAdditive ? <p>{t('nonAdditive')}</p> : null}
        {model.hiddenGroupCount !== null && model.hiddenGroupCount !== '0' ? (
          <p>{t('hiddenLanes', { count: Number(model.hiddenGroupCount) })}</p>
        ) : null}
        {model.groupsHasMore ? (
          <p>
            {model.groupTotal === null
              ? t('moreLanesUnknown')
              : t('moreLanes', { listed: model.lanes.length, total: model.groupTotal })}
          </p>
        ) : null}
        {model.unplacedObjectRefIds.length > 0 ? (
          <p>{t('unplaced', { count: model.unplacedObjectRefIds.length })}</p>
        ) : null}
        {moveReason ? (
          <p>{t(`move.disabled.${moveReason}`, { field: model.grouping.name })}</p>
        ) : null}
    </>
  )
  return (
    <>
      {model.sectionState !== 'unavailable' ? (
        <TaskBoard<string>
          columns={columns}
          showTestData={props.showTestData}
          density={props.density ?? 'comfortable'}
          activeTaskId={data.openSubject?.objectRefId ?? null}
          selectedIds={selection}
          onToggleSelected={(id) =>
            setSelection((current) =>
              current.includes(id) ? current.filter((key) => key !== id) : [...current, id]
            )
          }
          onOpenTask={(id) => {
            const row = rows.get(id)
            if (!row) return
            const subject = recordDetailSubjectOf(row, model.columns[0]?.key)
            if (nativeTasks && subject.recordId) {
              if (props.onOpenTask) props.onOpenTask(subject.recordId)
              else data.router.push(taskDetailHref(subject.recordId))
            } else data.setOpenSubject(subject)
          }}
          movingTaskIds={[...pending]}
          moveAnnouncement={announcement?.message ?? null}
          composerFocusRequest={0}
          excludedCount={0}
          onShowList={() => undefined}
          onManageColumns={props.onManageColumns}
          onCreateTask={() => undefined}
          layout={{
            ...DEFAULT_TASK_BOARD_LAYOUT,
            columnOrder: [...keys.keys()],
            collapsedColumns: [...keys]
              .filter(([, key]) =>
                (props.collapsedTaskGroups ?? collapsed).includes(collapseKey(key.parent))
              )
              .map(([key]) => key),
            expandedTestColumns: [],
          }}
          onLayoutChange={(patch) => {
            if (patch.collapsedColumns) {
              const next = patch.collapsedColumns.map((key) => collapseKey(keys.get(key)!.parent))
              setCollapsed(next)
              for (const [, value] of keys)
                props.onTaskGroupCollapsedChange?.(
                  collapseKey(value.parent),
                  next.includes(collapseKey(value.parent))
                )
            }
          }}
          configuration={{
            labels,
            // Lane paging: each lane loads its own next page (a sub-lane loads its parent lane's).
            ...(data.lanePaging
              ? {
                  loadMore: {
                    label: t('loadMore'),
                    hasMore: (key: string) => data.laneHasMore(keys.get(key)?.parent ?? null),
                    loading: (key: string) => data.laneLoading(keys.get(key)?.parent ?? null),
                    onLoad: (key: string) => data.loadMoreLane(keys.get(key)?.parent ?? null),
                  },
                }
              : {}),
            plainCards: !nativeTasks || !props.taskCards,
            canMove,
            destinationKeys,
            createLabel: nativeTasks ? taskT('board.addLabel') : data.recordTypeName,
            onMoveColumn:
              props.onMoveColumn && !props.columnMoveBusy
                ? (key, direction) => {
                    const value = keys.get(key)
                    if (value?.parent) props.onMoveColumn?.(value.parent, direction)
                  }
                : undefined,
            onCreateInLane: (key) =>
              props.onCreateRecord
                ? props.onCreateRecord(keys.get(key)?.parent ?? null)
                : props.onCreateTask?.(),
            onCompleteTask:
              nativeTasks && props.taskCards
                ? (id, status) => {
                    const recordId = rows.get(id)?.recordId
                    if (recordId) completion.mutate({ taskId: recordId, toStatus: status })
                  }
                : undefined,
            renderCardControls: showProperties,
            renderCardExtra: (item) => {
              const row = rows.get(item.id)
              if (!row || !propertyVisibility.ready) return null
              return model.columns
                .slice(1)
                .filter((column) => !propertyVisibility.hidden.has(column.key))
                .map((column) => (
                  <span key={column.key} title={column.header}>
                    {column.renderCell
                      ? column.renderCell(row.cells[column.key], row)
                      : formatBoardCellValue(row.cells[column.key])}
                  </span>
                ))
            },
          }}
          onMoveTask={(id, key, position) => {
            if (!canMove(id)) return
            const destination = keys.get(key)
            const source = placed.lanes
              .flatMap((lane) => lane.cards)
              .find((card) => card.objectRefId === id)
            if (!destination || !source) return
            const lane = placed.lanes.find((candidate) => candidate.key === destination.parent)
            const target =
              position === undefined || !lane?.cards[position]
                ? { kind: 'lane' as const, laneKey: destination.parent }
                : {
                    kind: 'card' as const,
                    laneKey: destination.parent,
                    objectRefId: lane.cards[position]!.objectRefId,
                  }
            const command = kanbanCommandForDrop(
              placed,
              data.recordStatusGroup ? 'saved_sorted' : (moveSource?.viewKind ?? 'saved_sorted'),
              source,
              target,
              canMove,
              allowEmpty
            )
            if (command) {
              if (data.recordStatusGroup) void data.requestRecordMove(command)
              else void moves.requestMove(command)
            }
          }}
        />
      ) : null}
      {props.schema ? (
        <RecordDetailPanel
          boardId={props.boardId}
          subject={data.openSubject}
          onClose={() => data.setOpenSubject(null)}
          schema={props.schema}
          entityTypeKey={props.entityTypeKey ?? TASK_QUERY_ENTITY_TYPE_KEY}
          optionCatalog={props.optionCatalog}
        />
      ) : null}
      {data.lastPage?.has_more ? (
        <Button variant="secondary" size="sm" loading={data.loadingMore} onClick={data.loadMore}>
          {t('loadMore')}
        </Button>
      ) : null}
    </>
  )
}
