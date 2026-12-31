'use client'

/**
 * The board: five lanes, one move command, and two ways to issue it.
 *
 * Four decisions are made here and are the reason the file looks the way it does.
 *
 * **Lane order is a board-local display choice.** The saved layout controls order; missing lanes
 * are appended in the model's default order. A caller that shuffles `columns`, or omits a lane
 * because the loaded page happened to contain nothing for it, does not change that display choice.
 * A lane the caller did not supply renders empty with a `null` count, which is the truthful reading
 * of "nothing was said about this lane" rather than "this lane is empty".
 *
 * **Keyboard help does not occupy the board.** The shortcuts live in the toolbar's "Tastaturkürzel"
 * dialog (opened with "?"); here the sentence stays as a visually hidden description that every
 * Move trigger points at, and each trigger carries `aria-keyshortcuts` (decided 2026-10-26).
 *
 * **The live region is always in the DOM and visually hidden.** A region inserted at the moment it
 * has something to say is a region assistive technology has not been observing, so the sentence is
 * missed. The visible confirmation is delivered by the shared toast surface.
 *
 * **Drag state lives here, not in the card.** A drop target has to know which card is in the air,
 * and the dragged card and the drop target are in different lanes by definition. `dataTransfer`
 * carries the id for the platform; this state is what answers when the platform will not (see
 * `board-drag.ts`).
 *
 * **The lanes fill the screen.** Inside the shell's scroll owner the lane scroller is measured to
 * end exactly where the scroll owner ends — the top of the mobile tab bar, the viewport bottom on
 * desktop — so every lane is a full-height drop target, a long lane scrolls inside itself, and the
 * horizontal scrollbar sits at the bottom edge instead of under the last card (decided 2026-10-26).
 * "+ Aufgabe" still follows the last card. Without a scroll owner (tests, embedded uses) the lanes
 * keep their content height.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  forwardRef,
  type HTMLAttributes,
} from 'react'
import { useTranslations } from 'next-intl'

import { Button } from '@/design-system'

import { BOARD_COLUMN_KEYS, type BoardColumnKey } from '../../model/board-model'
import { TaskBoardColumn } from './TaskBoardColumn'
import { useBoardLanes } from './use-board-lanes'
import type { TaskBoardColumnView, TaskBoardProps } from './contract'
import { visibleColumns } from './visible-columns'
import styles from './TaskBoard.module.css'

/** The one board surface used by native tasks and record-board projections. */
export const TaskBoardSurface = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & {
    readonly density?: TaskBoardProps['density']
    readonly busy?: boolean
  }
>(function TaskBoardSurface({ density = 'comfortable', busy, children, ...props }, ref) {
  return (
    <div
      {...props}
      className={styles.root}
      data-busy={busy || undefined}
      data-density={density}
      data-sara-tasks-pane="board"
      ref={ref}
    >
      {children}
    </div>
  )
})

/** The canonical horizontal scroll owner; each controller retains its measured lane state. */
export const TaskBoardLanes = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & {
    readonly 'data-card-dragging'?: string | boolean
  }
>(function TaskBoardLanes({ children, ...props }, ref) {
  return (
    <div {...props} className={styles.lanes} data-sara-tasks-region="board-lanes" ref={ref}>
      {children}
    </div>
  )
})

/** A lane the caller said nothing about: no items, and a count that is unknown rather than zero. */
function absentColumn<Status extends string>(status: Status): TaskBoardColumnView<Status> {
  return { status, items: [], count: null }
}

export function TaskBoard<Status extends string = BoardColumnKey>({
  configuration,
  layout,
  onLayoutChange,
  onManageColumns,
  columns,
  density = 'standard',
  activeTaskId,
  onOpenTask,
  selectedIds,
  onToggleSelected,
  onMoveTask,
  movingTaskIds,
  moveAnnouncement,
  moveFailureAnnouncement = null,
  onCreateTask,
  onQuickCreateTask,
  composerFocusRequest,
  excludedCount,
  onShowList,
  busy = false,
  showTestData = false,
}: TaskBoardProps<Status>) {
  const t = useTranslations('tasks')
  const hintId = useId()

  /* The card currently in the air. Cleared on drop and on dragend, so an abandoned drag does not
     leave a lane willing to accept the next unrelated drop. */
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null)
  const lanesRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  /* Full height, bottom gap and drag-to-scroll for every configured board type. */
  const lanesShell = useBoardLanes(lanesRef, {
    fallbackShell: () => rootRef.current?.parentElement ?? null,
  })
  /* Folding a lane can add or drop the horizontal scrollbar, which the bottom gap accounts for. */
  const collapsedKey = layout?.collapsedColumns.join(',')
  const { remeasure } = lanesShell
  useEffect(() => {
    remeasure()
  }, [collapsedKey, remeasure])

  const scrollSaveRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastScrollLeftRef = useRef(layout?.scrollLeft ?? 0)
  const layoutRef = useRef({ layout, onLayoutChange })
  layoutRef.current = { layout, onLayoutChange }

  /*
   * The board remembers its horizontal position per board (owner decision, round 3). A restored
   * value is clamped to what the board can scroll now (fewer or folded lanes must not open past
   * their content) and lands on the nearest lane start at the gutter inset, so no lane is ever cut
   * at the left edge after a restore.
   */
  useEffect(() => {
    const lanes = lanesRef.current
    if (!lanes || !layout) return
    const max = Math.max(0, lanes.scrollWidth - lanes.clientWidth)
    const wanted = Math.min(Math.max(0, layout.scrollLeft), max)
    const inset = parseFloat(getComputedStyle(lanes).scrollPaddingInlineStart) || 0
    const origin = lanes.getBoundingClientRect().left - lanes.scrollLeft
    const starts = Array.from(lanes.querySelectorAll<HTMLElement>('[data-sara-tasks-column]')).map(
      (lane) => Math.min(max, Math.max(0, lane.getBoundingClientRect().left - origin - inset))
    )
    const target = starts.reduce(
      (best, start) => (Math.abs(start - wanted) < Math.abs(best - wanted) ? start : best),
      wanted === max ? max : 0
    )
    lanes.scrollLeft = target
    lastScrollLeftRef.current = target
  }, [layout?.scrollLeft])
  useEffect(
    () => () => {
      if (scrollSaveRef.current !== null) clearTimeout(scrollSaveRef.current)
      const current = layoutRef.current
      if (current.layout && lastScrollLeftRef.current !== current.layout.scrollLeft)
        current.onLayoutChange?.({ scrollLeft: lastScrollLeftRef.current })
    },
    []
  )
  const handleLanesScroll = () => {
    lastScrollLeftRef.current = lanesRef.current?.scrollLeft ?? lastScrollLeftRef.current
    if (scrollSaveRef.current !== null) clearTimeout(scrollSaveRef.current)
    scrollSaveRef.current = setTimeout(() => {
      const current = layoutRef.current
      if (
        lanesRef.current &&
        current.layout &&
        lanesRef.current.scrollLeft !== current.layout.scrollLeft
      )
        current.onLayoutChange?.({ scrollLeft: lanesRef.current.scrollLeft })
    }, 300)
  }

  const byStatus = useMemo(() => {
    const map = new Map<Status, TaskBoardColumnView<Status>>()
    for (const column of visibleColumns(columns, showTestData)) map.set(column.status, column)
    return map
  }, [columns, showTestData])

  const handleMoveTask = useCallback(
    (taskId: string, toStatus: Status, position?: number) => {
      setDraggingTaskId(null)
      onMoveTask(taskId, toStatus, position)
    },
    [onMoveTask]
  )

  const handleDragStart = useCallback((taskId: string) => setDraggingTaskId(taskId), [])
  const handleDragEnd = useCallback(() => setDraggingTaskId(null), [])

  /* Esc cancels a drag. The platform already aborts a native drag on Esc and fires dragend; this
     also clears the board's own state for a touch drag and keeps the footer honest. */
  useEffect(() => {
    if (!draggingTaskId) return
    const cancel = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setDraggingTaskId(null)
    }
    window.addEventListener('keydown', cancel)
    return () => window.removeEventListener('keydown', cancel)
  }, [draggingTaskId])

  /* Once anything is selected the marks stay drawn on every card: a reader mid-selection needs to
     see what is and is not selected without hovering each card to find out. */
  const selecting = selectedIds.length > 0
  const defaultOrder = configuration
    ? columns.map((column) => column.status)
    : BOARD_COLUMN_KEYS.map((key) => key as Status)
  const columnOrder = [...new Set([...(layout?.columnOrder ?? []), ...defaultOrder])]
  const moveColumn = (status: Status, direction: -1 | 1) => {
    const index = columnOrder.indexOf(status)
    const target = index + direction
    if (!layout || !onLayoutChange || index < 0 || target < 0 || target >= columnOrder.length)
      return
    const next = [...columnOrder]
    ;[next[index], next[target]] = [next[target]!, next[index]!]
    onLayoutChange({ columnOrder: next })
  }

  /* Bands (swimlanes): the columns grouped by the band the host encodes in their status. */
  const bands = (() => {
    const laneOf = configuration?.lanes?.of
    if (!laneOf) return null
    const byLane = new Map<string, { status: Status; index: number }[]>()
    columnOrder.forEach((status, index) => {
      const lane = laneOf(status)
      byLane.set(lane, [...(byLane.get(lane) ?? []), { status, index }])
    })
    return [...byLane].map(([lane, statuses]) => ({ lane, statuses }))
  })()

  const renderColumn = (status: Status, index: number) => (
    <TaskBoardColumn
      configuration={configuration}
      moveOptions={
        configuration?.moveTargets
          ? configuration.moveTargets(status)
          : configuration
          ? columnOrder
              .filter(
                (key) =>
                  !configuration.destinationKeys ||
                  configuration.destinationKeys.includes(key)
              )
              .map((key) => ({ key, label: configuration.labels[key] ?? key }))
          : undefined
      }
      onManageColumns={onManageColumns}
      onMoveColumn={
        configuration
          ? configuration.onMoveColumn
            ? (direction) => configuration.onMoveColumn?.(status, direction)
            : undefined
          : layout && onLayoutChange
            ? (direction) => moveColumn(status, direction)
            : undefined
      }
      canMoveLeft={index > 0}
      canMoveRight={index < columnOrder.length - 1}
      collapsed={layout ? layout.collapsedColumns.indexOf(status) >= 0 : undefined}
      onCollapsedChange={
        layout && onLayoutChange
          ? (collapsed) => {
              const next = layout.collapsedColumns.filter((key) => key !== status)
              onLayoutChange({ collapsedColumns: collapsed ? [...next, status] : next })
            }
          : undefined
      }
      activeTaskId={activeTaskId}
      column={byStatus.get(status) ?? absentColumn(status)}
      composerFocusRequest={
        (configuration ? index === 0 : status === 'backlog') ? composerFocusRequest : 0
      }
      density={density}
      draggingTaskId={draggingTaskId}
      hintId={hintId}
      key={status}
      movingTaskIds={movingTaskIds}
      onCreateTask={onCreateTask}
      onQuickCreateTask={onQuickCreateTask}
      onDragEnd={handleDragEnd}
      onDragStart={handleDragStart}
      onMoveTask={handleMoveTask}
      onOpenTask={onOpenTask}
      onToggleSelected={onToggleSelected}
      selectedIds={selectedIds}
      selecting={selecting}
    />
  )

  return (
    <TaskBoardSurface busy={busy} density={density} ref={rootRef}>
      {/* The Move triggers' description: read, not seen. The visible list of shortcuts is the
          toolbar's "Tastaturkürzel" dialog. */}
      <p className={styles.visuallyHidden} data-sara-tasks-region="board-keyboard-hint" id={hintId}>
        {t('board.keyboardHint')}
      </p>

      {/* Quiet, factual, and it says where the missing tasks are — OD-4. Silent at zero. */}
      {excludedCount > 0 ? (
        <div className={styles.meta}>
          <Button
            appearance="link"
            data-sara-tasks-region="board-excluded"
            onClick={onShowList}
            size="xs"
            type="button"
            variant="ghost"
          >
            {t('board.excluded', { count: excludedCount })}
          </Button>
        </div>
      ) : null}

      {/* Always present, so the region is being observed before it has anything to say. */}
      <p
        aria-live="polite"
        className={`${styles.announcement} ${styles.visuallyHidden}`}
        data-sara-tasks-region="move-announcer"
        role="status"
      >
        {moveFailureAnnouncement ?? moveAnnouncement}
      </p>

      <TaskBoardLanes
        aria-label={t('board.lanesRegion')}
        {...lanesShell.lanesProps}
        {...(bands ? { 'data-sara-tasks-fill': undefined, style: undefined, 'data-sara-tasks-bands': '' } : {})}
        data-card-dragging={draggingTaskId ? '' : undefined}
        onScroll={handleLanesScroll}
        ref={lanesRef}
        role="region"
        tabIndex={0}
      >
        {bands ? (
          <div className={styles.bands}>
            {bands.map(({ lane, statuses }) => (
              <section
                aria-label={configuration?.lanes?.label(lane)}
                className={styles.band}
                data-sara-tasks-lane={lane}
                key={lane}
              >
                <div className={styles.bandHead}>{configuration?.lanes?.header(lane)}</div>
                {configuration?.lanes?.collapsed(lane) ? null : (
                  <div className={styles.bandRow}>{statuses.map(({ status, index }) => renderColumn(status, index))}</div>
                )}
              </section>
            ))}
          </div>
        ) : (
          columnOrder.map((status, index) => renderColumn(status, index))
        )}
      </TaskBoardLanes>

      {/* The only footer the board has, and only while a card is in the air (spec section 4.5). */}
      {draggingTaskId ? (
        <p className={styles.dragFooter} data-sara-tasks-region="board-drag-footer" role="status">
          {configuration ? t('board.dragFooterGeneric') : t('board.dragFooter')}
        </p>
      ) : null}
    </TaskBoardSurface>
  )
}
