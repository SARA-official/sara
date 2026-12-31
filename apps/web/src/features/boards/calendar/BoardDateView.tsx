'use client'

import { useEffect, useMemo, useState } from 'react'
import type {
  BoardQueryMetric,
  BoardQueryResultRead,
  BoardQueryRuntimeFieldRef,
  BoardViewQuery,
  BoardViewTimelineScale,
} from '@sara/contracts'
import {
  DndContext,
  KeyboardCode,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  defaultKeyboardCoordinateGetter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type KeyboardCoordinateGetter,
} from '@dnd-kit/core'
import { CSS } from '@dnd-kit/utilities'
import { useLocale, useTranslations } from 'next-intl'
import { Alert, Badge, Button, cn, Field, Input, ListRow, Skeleton } from '@/design-system'
import { BoardQueryApiRequestError, runBoardQuery } from '@/lib/api/board-query'
import { BoardCellWriteApiRequestError } from '@/lib/api/board-cell-write'
import {
  addCivilDays,
  addCivilMonths,
  formatCivilDate,
  isCivilDate,
  visibleWindow,
  windowDays,
} from '@/lib/boards/date-view/dateMath'
import {
  type BoardDateField,
  type BoardDateViewItem,
  buildBoardDateQuery,
  buildBoardTimelineQuery,
  dateViewItemsFromResult,
  moveBoardDateCell,
  moveBoardTimelineRange,
  serverDateViewTotal,
  timelineItemsFromResult,
} from '@/lib/boards/date-view/model'
import { BoardDashboard } from '@/features/boards/BoardDashboard'
import { RecordDetailPanel, type RecordDetailSubject } from '@/features/boards/RecordDetailPanel'
import type { BoardEntitySchemaState } from '@/features/boards/useBoardEntitySchema'
import type { BoardFieldOptionCatalog } from '@/features/boards/boardFieldOptions'
import styles from './BoardDateView.module.css'

export interface BoardDateViewProps {
  readonly boardId: string
  readonly entityTypeKey: string
  readonly mode: 'calendar' | 'timeline'
  readonly anchor: string
  readonly onAnchorChange: (date: string) => void
  readonly timeZone: string
  readonly dateField?: BoardDateField
  readonly startField?: BoardDateField
  readonly endField?: BoardDateField
  readonly calendarMode?: 'month' | 'week' | 'agenda'
  readonly rangeEndExclusive?: string
  readonly timelineScale?: BoardViewTimelineScale
  readonly onTimelineRangeChange?: (start: string, endExclusive: string) => void
  readonly titleField?: BoardQueryRuntimeFieldRef | null
  readonly relationGrouping?: BoardQueryRuntimeFieldRef | null
  readonly savedQuery?: BoardViewQuery
  readonly metrics?: readonly BoardQueryMetric[]
  readonly schema?: BoardEntitySchemaState
  readonly optionCatalog?: BoardFieldOptionCatalog
}

interface DropTarget {
  readonly kind: 'date' | 'timeline-day'
  readonly day: string | null
}

interface DragPayload {
  readonly kind: 'board-date-item'
  readonly item: BoardDateViewItem
}

const PAGE_SIZE = 100
const DAY_MS = 86_400_000
// A separate title rail keeps one-day ranges at their true date width.
const TIMELINE_TITLE_WIDTH = 192

function daysBetween(start: string, end: string): number {
  return (Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / DAY_MS
}

function dateDropTarget(value: unknown): DropTarget | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    (value.kind !== 'date' && value.kind !== 'timeline-day')
  ) {
    return null
  }
  if (!('day' in value) || (value.day !== null && typeof value.day !== 'string')) return null
  return value as DropTarget
}

const timelineKeyboardCoordinateGetter: KeyboardCoordinateGetter = (
  event,
  { active, context, currentCoordinates }
) => {
  if (event.code !== KeyboardCode.Left && event.code !== KeyboardCode.Right) {
    return defaultKeyboardCoordinateGetter(event, { active, context, currentCoordinates })
  }

  const payload = context.active?.data.current as DragPayload | undefined
  if (!payload || payload.kind !== 'board-date-item' || payload.item.day === null) {
    return currentCoordinates
  }

  const overTarget = dateDropTarget(context.over?.data.current)
  const currentDay =
    overTarget?.kind === 'timeline-day' && overTarget.day !== null
      ? overTarget.day
      : payload.item.day
  const targetDay = addCivilDays(currentDay, event.code === KeyboardCode.Right ? 1 : -1)
  const targetRect = context.droppableRects.get(`timeline-day-${targetDay}`)
  const activeRect = context.collisionRect
  if (!targetRect || !activeRect) return currentCoordinates

  return {
    x: targetRect.left + targetRect.width / 2 - activeRect.width / 2,
    y: targetRect.top + targetRect.height / 2 - activeRect.height / 2,
  }
}

function DateDropZone({
  day,
  children,
  className,
  label,
}: {
  readonly day: string | null
  readonly children: React.ReactNode
  readonly className: string
  readonly label: string
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: day ?? 'board-date-unscheduled',
    data: { kind: 'date', day } satisfies DropTarget,
  })
  return (
    <section
      ref={setNodeRef}
      aria-label={label}
      className={cn(className, isOver && styles.over)}
    >
      {children}
    </section>
  )
}

function DateItem({
  item,
  relationLabels,
  canMove,
  onOpen,
  timeZone,
  locale,
  moveLabel,
  dragTitle,
}: {
  readonly item: BoardDateViewItem
  readonly relationLabels: readonly string[]
  readonly canMove: boolean
  readonly onOpen: () => void
  readonly timeZone: string
  readonly locale: string
  readonly moveLabel: string
  readonly dragTitle: string
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: item.objectRefId,
    data: { kind: 'board-date-item', item } satisfies DragPayload,
    disabled: !canMove,
  })
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform) }}
      className={cn(styles.item, isDragging && styles.dragging)}
    >
      {canMove ? (
        <Button
          {...attributes}
          {...listeners}
          variant="ghost"
          size="2xs"
          iconOnly
          icon="action.drag"
          aria-label={moveLabel}
          title={dragTitle}
        />
      ) : null}
      <div className={styles.itemOpen}>
        <ListRow
          density="compact"
          divider="none"
          title={item.title}
          tooltip={item.title}
          onClick={onOpen}
        />
      </div>
      {item.instant ? (
        <time dateTime={item.instant} className={styles.itemTime}>
          {new Intl.DateTimeFormat(locale, {
            timeZone,
            hour: 'numeric',
            minute: '2-digit',
          }).format(new Date(item.instant))}
        </time>
      ) : null}
      {relationLabels.length > 0 ? (
        <span className={styles.itemLabels} aria-label={relationLabels.join(', ')}>
          {relationLabels.map((label) => (
            <Badge key={label} size="xs" icon={false}>
              {label}
            </Badge>
          ))}
        </span>
      ) : null}
    </li>
  )
}

function TimelineBar({
  item,
  dragId,
  start,
  endExclusive,
  dayWidth,
  onOpen,
  timeZone,
  locale,
  canMove,
  moveLabel,
  dragTitle,
}: {
  readonly item: BoardDateViewItem
  readonly dragId: string
  readonly start: string
  readonly endExclusive: string
  readonly dayWidth: number
  readonly onOpen: () => void
  readonly timeZone: string
  readonly locale: string
  readonly canMove: boolean
  readonly moveLabel: string
  readonly dragTitle: string
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: dragId,
    data: { kind: 'board-date-item', item } satisfies DragPayload,
    disabled: !canMove,
  })
  const startsBefore = item.day! < start
  const endsAfter = item.endDay! >= endExclusive
  const left = Math.max(0, daysBetween(start, item.day!))
  const occupied = Math.max(1, daysBetween(item.day!, addCivilDays(item.endDay!, 1)))
  const width = Math.max(1, Math.min(daysBetween(start, endExclusive) - left, occupied))
  return (
    <div
      className={styles.timelineRow}
      role="row"
      aria-label={`${item.title}: ${item.day} – ${item.endDay}`}
      style={{ minWidth: TIMELINE_TITLE_WIDTH + daysBetween(start, endExclusive) * dayWidth }}
    >
      <div className={styles.timelineTitle} style={{ width: TIMELINE_TITLE_WIDTH }}>
        <ListRow
          density="compact"
          divider="none"
          title={item.title}
          tooltip={item.title}
          onClick={onOpen}
        />
      </div>
      <div
        className={cn(styles.timelineBar, isDragging && styles.dragging)}
        role="gridcell"
        aria-label={`${item.title}: ${item.day} – ${item.endDay}`}
        style={{ left: TIMELINE_TITLE_WIDTH + left * dayWidth, width: width * dayWidth }}
        data-range-start-clipped={startsBefore || undefined}
        data-range-end-clipped={endsAfter || undefined}
        title={`${item.title}: ${item.day} – ${item.endDay}`}
      >
        {canMove ? (
          <Button
            {...attributes}
            {...listeners}
            ref={setNodeRef}
            variant="ghost"
            size="2xs"
            iconOnly
            icon="action.drag"
            aria-label={moveLabel}
            title={dragTitle}
          />
        ) : null}
        {item.instant ? (
          <time className="sr-only" dateTime={item.instant}>
            {new Intl.DateTimeFormat(locale, {
              timeZone,
              dateStyle: 'medium',
              timeStyle: 'short',
            }).format(new Date(item.instant))}
          </time>
        ) : null}
      </div>
    </div>
  )
}

function TimelineDayDropZone({
  day,
  dayWidth,
  label,
  tickLabel,
  tickWidth,
}: {
  readonly day: string
  readonly dayWidth: number
  readonly label: string
  readonly tickLabel: string | null
  readonly tickWidth: number
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `timeline-day-${day}`,
    data: { kind: 'timeline-day', day } satisfies DropTarget,
  })
  return (
    <div
      ref={setNodeRef}
      role="gridcell"
      aria-label={label}
      className={cn(styles.timelineDay, isOver && styles.over)}
      style={{ width: dayWidth }}
    >
      {tickLabel ? (
        <span
          aria-hidden="true"
          className={styles.timelineTick}
          style={{ width: tickWidth }}
        >
          {tickLabel}
        </span>
      ) : null}
    </div>
  )
}

const SCALE_DAYS: Record<BoardViewTimelineScale, number> = {
  day: 1,
  week: 7,
  month: 30,
  quarter: 90,
}

const SCALE_DAY_WIDTH: Record<BoardViewTimelineScale, number> = {
  day: 38,
  week: 24,
  month: 14,
  quarter: 8,
}

export function BoardDateView(props: BoardDateViewProps) {
  const locale = useLocale()
  const t = useTranslations('boards.dateView')
  const calendarMode = props.calendarMode ?? 'month'
  const timelineWindow = {
    start: props.anchor,
    endExclusive: props.rangeEndExclusive ?? addCivilDays(props.anchor, 30),
  }
  const window = useMemo(
    () =>
      props.mode === 'calendar'
        ? visibleWindow('calendar', props.anchor, calendarMode)
        : timelineWindow,
    [props.anchor, calendarMode, props.mode, props.rangeEndExclusive]
  )
  const days = useMemo(
    () => windowDays(window, props.mode === 'timeline' ? 366 : 62),
    [window, props.mode]
  )
  const query = useMemo(() => {
    if (props.mode === 'calendar') {
      if (!props.dateField) return null
      return {
        ...buildBoardDateQuery({
          boardId: props.boardId,
          entityTypeKey: props.entityTypeKey,
          field: props.dateField,
          titleField: props.titleField,
          window,
          timeZone: props.timeZone,
          savedQuery: props.savedQuery,
          metrics: props.metrics,
          relationGrouping: props.relationGrouping,
        }),
        grouping: {
          field: props.dateField.field,
          mode: 'single' as const,
          hidden_group_keys: [],
        },
      }
    }
    if (!props.startField || !props.endField) return null
    return {
      ...buildBoardTimelineQuery({
        boardId: props.boardId,
        entityTypeKey: props.entityTypeKey,
        startField: props.startField,
        endField: props.endField,
        titleField: props.titleField,
        window,
        timeZone: props.timeZone,
        savedQuery: props.savedQuery,
        metrics: props.metrics,
        relationGrouping: props.relationGrouping,
      }),
      grouping: {
        field: props.startField.field,
        mode: 'single' as const,
        hidden_group_keys: [],
      },
    }
  }, [
    props.boardId,
    props.entityTypeKey,
    props.mode,
    props.dateField,
    props.startField,
    props.endField,
    props.titleField,
    props.relationGrouping,
    props.timeZone,
    props.savedQuery,
    props.metrics,
    window,
  ])
  const [cursor, setCursor] = useState<string | null>(null)
  const [history, setHistory] = useState<(string | null)[]>([])
  const [result, setResult] = useState<BoardQueryResultRead | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [openSubject, setOpenSubject] = useState<RecordDetailSubject | null>(null)
  const queryKey = query ? JSON.stringify(query) : 'missing-date-config'
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 5 } }),
    useSensor(
      KeyboardSensor,
      props.mode === 'timeline' ? { coordinateGetter: timelineKeyboardCoordinateGetter } : {}
    )
  )

  useEffect(() => {
    setCursor(null)
    setHistory([])
    setResult(null)
  }, [queryKey])

  useEffect(() => {
    if (!query) return
    let cancelled = false
    setLoading(true)
    setError(null)
    runBoardQuery(props.boardId, { query, limit: PAGE_SIZE, cursor })
      .then((read) => {
        if (!cancelled) setResult(read)
      })
      .catch((failure: unknown) => {
        if (cancelled) return
        setResult(null)
        setError(
          failure instanceof BoardQueryApiRequestError
            ? failure.message
            : 'The Board date view could not load.'
        )
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [props.boardId, queryKey, cursor, refresh])

  const data = result?.read_state === 'loaded' ? result.data : null
  const projectionError = data && !('row_mode' in data) ? t('projectionError') : null
  const projected = data && 'row_mode' in data ? data : null
  let items: BoardDateViewItem[] = []
  let valueError: string | null = null
  if (projected && query) {
    try {
      items =
        props.mode === 'calendar' && props.dateField
          ? dateViewItemsFromResult(
              projected,
              props.dateField,
              props.titleField,
              props.timeZone,
              props.relationGrouping
            )
          : props.mode === 'timeline' && props.startField && props.endField
            ? timelineItemsFromResult(
                projected,
                props.startField,
                props.endField,
                props.titleField,
                props.timeZone,
                props.relationGrouping
              )
            : []
      if (
        props.mode === 'calendar' &&
        items.some(
          (item) =>
            item.day !== null && (item.day < window.start || item.day >= window.endExclusive)
        )
      ) {
        throw new Error(t('outsideWindow'))
      }
      if (
        props.mode === 'timeline' &&
        items.some(
          (item) =>
            item.day !== null &&
            (item.day >= window.endExclusive || (item.endDay ?? item.day) < window.start)
        )
      ) {
        throw new Error(t('outsideWindow'))
      }
    } catch (failure) {
      valueError = failure instanceof Error ? failure.message : t('invalidDates')
    }
  }
  const byDay = new Map(days.map((day) => [day, items.filter((item) => item.day === day)]))
  const unscheduled = items.filter((item) => item.day === null)
  const total = projected ? serverDateViewTotal(projected) : null
  const relationGroups = projected?.relation_grouping?.groups ?? []
  const relationGroupByKey = new Map(relationGroups.map((group) => [group.key, group]))
  const relationGroupLabel = (key: string | null) => {
    const group = relationGroupByKey.get(key)
    if (!group) return ''
    if (group.kind === 'unassigned') return t('unassignedRelation')
    if (group.kind === 'overflow') return t('moreRelatedRecords')
    return group.label
  }
  const relationGroupingOverflow = projected?.relation_grouping?.groups_has_more ?? false
  const page = history.length + 1
  const scale = props.timelineScale ?? 'week'
  const dayWidth = SCALE_DAY_WIDTH[scale]
  const tickDays = SCALE_DAYS[scale]
  const movableField = props.mode === 'calendar' ? props.dateField : props.startField
  const canMove = (item: BoardDateViewItem) => {
    if (!movableField?.writable || !item.boardMembershipId || !('cellToken' in item)) return false
    if (props.mode === 'calendar' || !item.endPresent) return true
    return Boolean(
      item.day !== null &&
      typeof item.endDay === 'string' &&
      props.endField?.writable &&
      'endCellToken' in item
    )
  }
  const moveWindow = (direction: -1 | 1) => {
    if (props.mode === 'calendar') {
      const next =
        calendarMode === 'month'
          ? addCivilMonths(props.anchor, direction)
          : addCivilDays(props.anchor, direction * (calendarMode === 'week' ? 7 : 30))
      props.onAnchorChange(next)
      return
    }
    const duration = daysBetween(window.start, window.endExclusive)
    const nextStart = addCivilDays(window.start, direction * duration)
    props.onTimelineRangeChange?.(nextStart, addCivilDays(nextStart, duration))
    if (!props.onTimelineRangeChange) props.onAnchorChange(nextStart)
  }
  const onDragEnd = async (event: DragEndEvent) => {
    const payload = event.active.data.current as DragPayload | undefined
    const target = dateDropTarget(event.over?.data.current)
    if (
      !payload ||
      payload.kind !== 'board-date-item' ||
      !target ||
      !movableField ||
      !canMove(payload.item)
    )
      return
    const targetDay = target.day
    if (payload.item.day === targetDay) return
    try {
      setMoveError(null)
      if (props.mode === 'timeline' && props.startField && props.endField) {
        await moveBoardTimelineRange({
          boardId: props.boardId,
          item: payload.item,
          startField: props.startField,
          endField: props.endField,
          targetDay,
          timeZone: props.timeZone,
        })
      } else {
        await moveBoardDateCell({
          boardId: props.boardId,
          item: payload.item,
          field: movableField,
          targetDay,
          timeZone: props.timeZone,
        })
      }
      setRefresh((version) => version + 1)
    } catch (failure) {
      setMoveError(
        failure instanceof BoardCellWriteApiRequestError && failure.kind === 'conflict'
          ? t('staleConflict')
          : failure instanceof Error
            ? failure.message
            : t('moveFailed')
      )
      if (failure instanceof BoardCellWriteApiRequestError && failure.kind === 'conflict') {
        setRefresh((version) => version + 1)
      }
    }
  }
  const openItem = (item: BoardDateViewItem) =>
    setOpenSubject({
      objectRefId: item.objectRefId,
      membershipId: item.boardMembershipId ?? null,
      recordId: item.recordId,
      title: item.title,
    })
  const renderItem = (item: BoardDateViewItem) => (
    <DateItem
      key={item.objectRefId}
      item={item}
      relationLabels={(item.relationGroupKeys ?? []).map(relationGroupLabel).filter(Boolean)}
      canMove={canMove(item)}
      onOpen={() => openItem(item)}
      timeZone={props.timeZone}
      locale={locale}
      moveLabel={t('moveItem', { title: item.title })}
      dragTitle={t('dragToMove')}
    />
  )

  return (
    <DndContext sensors={sensors} onDragEnd={(event) => void onDragEnd(event)}>
      <section
        aria-label={props.mode === 'calendar' ? t('calendarLabel') : t('timelineLabel')}
        className={styles.root}
      >
        <div className={styles.bar}>
          <div className={styles.barGroup} role="group" aria-label={t('moveWindow')}>
            <Button
              variant="neutral"
              size="sm"
              iconOnly
              icon="navigation.chevronLeft"
              aria-label={t('previousWindow')}
              onClick={() => moveWindow(-1)}
            />
            <Button
              variant="neutral"
              size="sm"
              iconOnly
              icon="navigation.chevronRight"
              aria-label={t('nextWindow')}
              onClick={() => moveWindow(1)}
            />
          </div>
          <Field label={props.mode === 'calendar' ? t(`mode.${calendarMode}`) : t('rangeStart')}>
            <Input
              type="date"
              size="sm"
              value={props.anchor}
              onChange={(event) => {
                if (isCivilDate(event.target.value)) props.onAnchorChange(event.target.value)
              }}
            />
          </Field>
          {props.mode === 'timeline' ? (
            <Field label={t('rangeEnd')}>
              <Input
                type="date"
                size="sm"
                value={addCivilDays(window.endExclusive, -1)}
                onChange={(event) => {
                  if (!isCivilDate(event.target.value) || event.target.value < window.start) return
                  props.onTimelineRangeChange?.(window.start, addCivilDays(event.target.value, 1))
                }}
              />
            </Field>
          ) : null}
          <p className={cn(styles.note, styles.barNote)}>
            {formatCivilDate(window.start, locale, { dateStyle: 'medium' })} –{' '}
            {formatCivilDate(addCivilDays(window.endExclusive, -1), locale, {
              dateStyle: 'medium',
            })}
            {' · '}
            {props.timeZone}
          </p>
        </div>

        {loading ? (
          <div role="status" aria-label={t('loading')} className={styles.loading}>
            <Skeleton size="lg" />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </div>
        ) : null}
        {error || projectionError || valueError ? (
          <Alert tone="danger" density="compact" icon="status.danger" description={error || projectionError || valueError} />
        ) : null}
        {moveError ? (
          <Alert tone="danger" density="compact" icon="status.danger" description={moveError} />
        ) : null}
        {!query ? (
          <Alert tone="danger" density="compact" icon="status.danger" description={t('missingFields')} />
        ) : null}
        {result?.read_state === 'not_loaded' ? (
          <Alert tone="neutral">
            {result.disclosure_lines.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </Alert>
        ) : null}
        {projected && !valueError ? (
          <>
            <BoardDashboard
              metrics={projected.metrics}
              fieldType={
                props.mode === 'calendar'
                  ? (props.dateField?.fieldType ?? 'date')
                  : (props.startField?.fieldType ?? 'date')
              }
              timeZone={props.timeZone}
            />
            <p role="status" className={styles.note}>
              {total === null ? t('countUnavailable') : t('count', { count: total })}
              {' · '}
              {t('page', { page })}
              {projected.has_more ? ` · ${t('more')}` : ''}
            </p>
            {relationGroupingOverflow ? (
              <p role="status" className={styles.note}>
                {t('relationOverflowNotice', { limit: 50 })}
              </p>
            ) : null}
            {props.mode === 'calendar' ? (
              <div className={styles.stack}>
                <div
                  className={calendarMode === 'agenda' ? styles.agenda : styles.grid}
                  data-calendar-grid={calendarMode}
                >
                  {days.map((day) => (
                    <DateDropZone
                      key={day}
                      day={day}
                      label={formatCivilDate(day, locale, { dateStyle: 'full' })}
                      className={styles.day}
                    >
                      <h3 className={styles.heading}>
                        <time dateTime={day}>
                          {formatCivilDate(day, locale, {
                            weekday: 'short',
                            day: 'numeric',
                            month: 'short',
                          })}
                        </time>
                      </h3>
                      {(byDay.get(day) ?? []).length ? (
                        <ol className={styles.items}>{(byDay.get(day) ?? []).map(renderItem)}</ol>
                      ) : (
                        <p className={styles.note}>{t('emptyDay')}</p>
                      )}
                    </DateDropZone>
                  ))}
                </div>
                <DateDropZone
                  day={null}
                  label={t('unscheduled')}
                  className={styles.unscheduled}
                >
                  <h3 className={styles.heading}>{t('unscheduled')}</h3>
                  {unscheduled.length ? (
                    <ol className={cn(styles.items, styles.itemsWide)}>
                      {unscheduled.map(renderItem)}
                    </ol>
                  ) : (
                    <p className={styles.note}>{t('unscheduledEmpty')}</p>
                  )}
                </DateDropZone>
              </div>
            ) : (
              <div className={styles.stack}>
                <p className={styles.note}>{t('timelineDropHint')}</p>
                <div
                  className={styles.timeline}
                  role="region"
                  aria-label={t('timelineScale', { scale: t(`scale.${scale}`) })}
                >
                  <div
                    className={styles.timelineGrid}
                    style={{ width: TIMELINE_TITLE_WIDTH + days.length * dayWidth }}
                    role="grid"
                    aria-label={t('timelineLabel')}
                  >
                    <div
                      className={styles.timelineHead}
                      role="row"
                      aria-label={t('timelineDropHint')}
                    >
                      <div
                        className={styles.timelineCorner}
                        style={{ width: TIMELINE_TITLE_WIDTH }}
                        aria-hidden
                      />
                      {days.map((day, index) => (
                        <TimelineDayDropZone
                          key={day}
                          day={day}
                          dayWidth={dayWidth}
                          label={formatCivilDate(day, locale, { dateStyle: 'full' })}
                          tickLabel={
                            index % tickDays === 0
                              ? formatCivilDate(
                                  day,
                                  locale,
                                  scale === 'day'
                                    ? { month: 'short', day: 'numeric' }
                                    : { month: 'short', year: '2-digit' }
                                )
                              : null
                          }
                          tickWidth={tickDays * dayWidth}
                        />
                      ))}
                    </div>
                    {projected.relation_grouping ? (
                      <div>
                        {relationGroups.map((group) => {
                          const groupItems = items.filter(
                            (item) =>
                              item.day !== null &&
                              item.relationGroupKeys?.includes(group.key) === true
                          )
                          const groupLabel = relationGroupLabel(group.key)
                          return (
                            <section
                              key={`${group.kind}:${group.key ?? 'unassigned'}`}
                              role="rowgroup"
                              aria-label={groupLabel}
                              className={styles.timelineGroup}
                            >
                              <h3 className={styles.heading}>{groupLabel}</h3>
                              {groupItems.map((item) => {
                                const dragId = JSON.stringify([
                                  item.objectRefId,
                                  group.kind,
                                  group.key,
                                ])
                                return (
                                  <TimelineBar
                                    key={dragId}
                                    dragId={dragId}
                                    item={item}
                                    start={window.start}
                                    endExclusive={window.endExclusive}
                                    dayWidth={dayWidth}
                                    onOpen={() => openItem(item)}
                                    timeZone={props.timeZone}
                                    locale={locale}
                                    canMove={canMove(item)}
                                    moveLabel={t('moveItem', { title: item.title })}
                                    dragTitle={t('dragToMove')}
                                  />
                                )
                              })}
                              {groupItems.length === 0 ? (
                                <p className={styles.note}>
                                  {t('emptyRelationGroup')}
                                </p>
                              ) : null}
                            </section>
                          )
                        })}
                      </div>
                    ) : (
                      items
                        .filter((item) => item.day !== null)
                        .map((item) => (
                          <TimelineBar
                            key={item.objectRefId}
                            dragId={item.objectRefId}
                            item={item}
                            start={window.start}
                            endExclusive={window.endExclusive}
                            dayWidth={dayWidth}
                            onOpen={() => openItem(item)}
                            timeZone={props.timeZone}
                            locale={locale}
                            canMove={canMove(item)}
                            moveLabel={t('moveItem', { title: item.title })}
                            dragTitle={t('dragToMove')}
                          />
                        ))
                    )}
                  </div>
                </div>
                <DateDropZone
                  day={null}
                  label={t('unscheduled')}
                  className={styles.unscheduled}
                >
                  <h3 className={styles.heading}>{t('unscheduled')}</h3>
                  {unscheduled.length ? (
                    <ol className={styles.items}>{unscheduled.map(renderItem)}</ol>
                  ) : (
                    <p className={styles.note}>{t('unscheduledEmpty')}</p>
                  )}
                </DateDropZone>
              </div>
            )}
            <nav aria-label={t('pages')} className={styles.barGroup}>
              <Button
                variant="secondary"
                size="sm"
                disabled={loading || history.length === 0}
                onClick={() => {
                  setCursor(history[history.length - 1] ?? null)
                  setHistory((current) => current.slice(0, -1))
                }}
              >
                {t('previousPage')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={loading || !projected.next_cursor}
                onClick={() => {
                  setHistory((current) => [...current, cursor])
                  setCursor(projected.next_cursor)
                }}
              >
                {t('nextPage')}
              </Button>
            </nav>
          </>
        ) : null}
        {props.schema ? (
          <RecordDetailPanel
            boardId={props.boardId}
            subject={openSubject}
            onClose={() => setOpenSubject(null)}
            schema={props.schema}
            entityTypeKey={props.entityTypeKey}
            optionCatalog={props.optionCatalog}
            readOnly
          />
        ) : null}
      </section>
    </DndContext>
  )
}
