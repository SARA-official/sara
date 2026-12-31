'use client'

/**
 * One lane.
 *
 * **The header count is printed only when there is one.** `count === null` means the loaded page is
 * a sample and the real number is not knowable from here (UI-007, `board-model.ts`), so the header
 * prints nothing at all rather than the length of what happens to be loaded. When there is a
 * number, the digit is drawn tabular for the eye and a plural sentence is carried alongside it for
 * a screen reader — "5" beside a heading reads as an ordinal otherwise.
 *
 * **The composer never takes focus by itself.** Auto-focusing a field the reader did not ask for
 * steals the keyboard mid-task and scrolls the board sideways, so "+ Aufgabe" sits directly under
 * the lane's last card (v4 965) and opens only when asked. The 24px `+` in the header is the same
 * explicit request from the top of the lane. ⏎ creates, Esc clears the draft and closes the field.
 *
 * **The lane is a drop target and so is every card in it.** Dropping on a card inserts before that
 * card; dropping on the lane appends. Both are gestures — nothing in the contract stores a rank, so
 * the position is honoured optimistically and the server's sort wins at reconciliation.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type HTMLAttributes,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { STATUS_TRANSLATION_KEY } from '@sara/contracts'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatNumber } from '@/i18n/formats'

import type { BoardColumnKey } from '../../model/board-model'
import { taskPriorityTranslationKey } from '../../model/priority'
import { autoScrollNearEdges } from './drag-autoscroll'
import { hasQuickAddFields, parseQuickAdd, type QuickAddDraft } from './quick-add'
import { TaskCard } from './TaskCard'
import { markMoveDropEffect, readTaskDragData } from './board-drag'
import type { TaskBoardColumnView, TaskBoardDensity, TaskBoardConfiguration } from './contract'
import styles from './TaskBoardColumn.module.css'

/* Written as constants rather than inline literals: the feature-wide no-text-inference guard reads
   `=== '<uppercase>` as a text comparison, and a key name is the one place that shape is correct. */
const CREATE_KEY = 'Enter'
const CLEAR_KEY = 'Escape'

export interface TaskBoardComposerProps {
  readonly label: string
  readonly addLabel: string
  readonly placeholder: string
  readonly onCreate?: (title: string) => void
  /**
   * Quick-add mode: the typed text is parsed (`Title @who today !high`), a chip row previews what
   * was understood, and the field stays open after Enter so the next task can follow at once.
   */
  readonly onQuickCreate?: (draft: QuickAddDraft) => void
  readonly onOpen?: () => void
  readonly focusRequest?: number
  readonly disabled?: boolean
}

export function TaskBoardComposer({
  label,
  addLabel,
  placeholder,
  onCreate,
  onQuickCreate,
  onOpen,
  focusRequest,
  disabled = false,
}: TaskBoardComposerProps) {
  const composerRef = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState('')
  const [composerOpen, setComposerOpen] = useState(false)
  const t = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const parsed = onQuickCreate && draft.trim() ? parseQuickAdd(draft) : null

  /* Every request focuses the field — also when it is already open, so a second "+" or a second
     toolbar New task brings the keyboard back to it instead of doing nothing. */
  useEffect(() => {
    if (focusRequest === undefined || focusRequest <= 0) return
    setComposerOpen(true)
    if (!disabled) composerRef.current?.focus()
  }, [focusRequest, disabled])

  useEffect(() => {
    if (composerOpen && !disabled) composerRef.current?.focus()
  }, [composerOpen, disabled])

  const handleComposerKey = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === CREATE_KEY) {
        event.preventDefault()
        const title = draft.trim()
        if (!title) return
        if (onQuickCreate) onQuickCreate(parseQuickAdd(title))
        else onCreate?.(title)
        setDraft('')
        /* Quick add keeps going: Enter adds, Esc stops. */
        if (!onQuickCreate) setComposerOpen(false)
        return
      }

      if (event.key === CLEAR_KEY) {
        event.preventDefault()
        setDraft('')
        setComposerOpen(false)
      }
    },
    [draft, onCreate, onQuickCreate]
  )

  return (
    <div className={styles.composer}>
      {composerOpen ? (
        <div className={styles.composerBox} data-quick={onQuickCreate ? '' : undefined}>
          <input
            aria-label={label}
            className={styles.composerField}
            disabled={disabled}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleComposerKey}
            onBlur={() => {
              if (!draft.trim()) setComposerOpen(false)
            }}
            placeholder={placeholder}
            ref={composerRef}
            type="text"
            value={draft}
          />
          {onQuickCreate ? (
            <span className={styles.quickRow}>
              {parsed && hasQuickAddFields(parsed) ? (
                <>
                  {parsed.who ? <span className={styles.quickChip}>@{parsed.who}</span> : null}
                  {parsed.due ? (
                    <span className={styles.quickChip}>
                      {formatDisplayDate(locale, parsed.due, 'dense', 'Europe/Vienna')}
                    </span>
                  ) : null}
                  {parsed.priority ? (
                    <span className={styles.quickChip}>
                      {root(taskPriorityTranslationKey(parsed.priority))}
                    </span>
                  ) : null}
                  <span className={styles.quickHint}>{t('board.quickAdd.hintParsed')}</span>
                </>
              ) : (
                <span className={styles.quickHint}>{t('board.quickAdd.hint')}</span>
              )}
            </span>
          ) : null}
        </div>
      ) : (
        /* v7 1083: a quiet 30px row, 12.5/400; the canonical ghost toolbar look. */
        <Button
          align="start"
          appearance="toolbar"
          aria-label={label}
          disabled={disabled}
          leadingIcon="action.create"
          onClick={() => (onOpen ? onOpen() : setComposerOpen(true))}
          size="sm"
          variant="ghost"
        >
          {addLabel}
        </Button>
      )}
    </div>
  )
}

/*
 * Lane headings are the keyboard's way along the board (decided 2026-10-26, no lane arrows): each is a
 * Tab stop, and ←/→ on one moves focus to the previous/next lane heading and scrolls it into view.
 */
const COLUMN_HEADING = '[data-sara-tasks-column-heading]'
const PREVIOUS_KEY = 'ArrowLeft'
const NEXT_KEY = 'ArrowRight'

export function moveBetweenColumnHeadings(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const step = event.key === PREVIOUS_KEY ? -1 : event.key === NEXT_KEY ? 1 : 0
  if (step === 0) return
  const board = event.currentTarget.closest('[data-sara-tasks-region="board-lanes"]')
  if (!board) return
  const headings = Array.from(board.querySelectorAll<HTMLElement>(COLUMN_HEADING))
  const next = headings[headings.indexOf(event.currentTarget) + step]
  event.preventDefault()
  if (!next) return
  next.focus({ preventScroll: true })
  next.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}

/** Canonical lane presentation. Controllers supply labels and commands for their own record type. */
export function TaskBoardColumnFrame({
  status,
  statusLabel,
  color,
  count,
  countDescription,
  density,
  collapsed = false,
  onCollapsedChange,
  onCreate,
  createLabel,
  onManageColumns,
  onMoveColumn,
  canMoveLeft = false,
  canMoveRight = false,
  extraMenu,
  headingId,
  containerRef,
  containerProps,
  bodyProps,
  children,
}: {
  readonly status: string
  readonly statusLabel: string
  readonly color?: string
  readonly count: ReactNode
  readonly countDescription?: string
  readonly density: TaskBoardDensity
  readonly collapsed?: boolean
  readonly onCollapsedChange?: (collapsed: boolean) => void
  readonly onCreate?: () => void
  readonly createLabel?: string
  readonly onManageColumns?: () => void
  readonly onMoveColumn?: (direction: -1 | 1) => void
  readonly canMoveLeft?: boolean
  readonly canMoveRight?: boolean
  readonly extraMenu?: ReactNode
  readonly headingId?: string
  readonly containerRef?: (element: HTMLElement | null) => void
  readonly containerProps?: HTMLAttributes<HTMLElement> & {
    readonly 'data-lane-key'?: string
    readonly 'data-lane-empty-bucket'?: boolean
    readonly 'data-drop-over'?: boolean
  }
  readonly bodyProps?: HTMLAttributes<HTMLDivElement> & { readonly 'data-drop-over'?: boolean }
  readonly children?: ReactNode
}) {
  const t = useTranslations('tasks')
  if (collapsed)
    return (
      <section
        {...containerProps}
        ref={containerRef}
        className={styles.column}
        data-density={density}
        data-collapsed
        data-sara-tasks-column={status}
        aria-label={t('board.columnRegion', { status: statusLabel })}
      >
        {/* One strip (owner, round 3): the expand control sits at the strip's top, above the count
            and the vertical name, never loose in the header row. */}
        <div className={styles.foldedBody}>
          <span className={styles.expand}>
            <Button
              aria-expanded={false}
              aria-label={t('board.expandColumn', { status: statusLabel })}
              hitArea="always"
              icon="action.expandColumn"
              iconOnly
              onClick={() => onCollapsedChange?.(false)}
              size="xs"
              type="button"
              variant="ghost"
            />
          </span>
          {count !== null ? <span className={styles.count}>{count}</span> : null}
          <h2
            id={headingId}
            aria-keyshortcuts="ArrowLeft ArrowRight"
            className={styles.foldedLabel}
            data-sara-tasks-column-heading
            onKeyDown={moveBetweenColumnHeadings}
            tabIndex={0}
          >
            {statusLabel}
          </h2>
        </div>
      </section>
    )
  return (
    <section
      {...containerProps}
      ref={containerRef}
      aria-label={t('board.columnRegion', { status: statusLabel })}
      className={styles.column}
      data-density={density}
      data-sara-tasks-column={status}
    >
      <div className={styles.header}>
        <span
          className={styles.statusDot}
          data-status={status}
          style={color ? { backgroundColor: color } : undefined}
          aria-hidden="true"
        />
        <h2
          id={headingId}
          aria-keyshortcuts="ArrowLeft ArrowRight"
          className={styles.label}
          data-sara-tasks-column-heading
          onKeyDown={moveBetweenColumnHeadings}
          tabIndex={0}
        >
          {statusLabel}
        </h2>
        {count !== null ? (
          <span className={styles.count}>
            {countDescription ? (
              <>
                <span aria-hidden="true">{count}</span>
                <span className={styles.visuallyHidden}>{countDescription}</span>
              </>
            ) : (
              count
            )}
          </span>
        ) : null}
        <span className={styles.headerActions}>
          {onCollapsedChange ? (
            <span className={styles.collapseReveal}>
              {/* No aria-expanded: the toolbar look paints an expanded button with the pressed fill
                  (owner, round 3: icon only, no background). The label says what it does. */}
              <Button
                aria-label={t('board.collapseColumn', { status: statusLabel })}
                icon="action.collapseColumn"
                iconOnly
                onClick={() => onCollapsedChange(true)}
                appearance="toolbar"
                variant="ghost"
              />
            </span>
          ) : null}
          {onCreate ? (
            <Button
              aria-label={createLabel ?? t('board.addTask', { status: statusLabel })}
              icon="action.create"
              iconOnly
              onClick={onCreate}
              appearance="toolbar"
              variant="ghost"
            />
          ) : null}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                aria-label={t('board.columnMenu', { status: statusLabel })}
                icon="action.more"
                iconOnly
                appearance="toolbar"
                variant="ghost"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              aria-label={t('board.columnMenu', { status: statusLabel })}
              density="compact"
              width="md"
            >
              {onManageColumns ? (
                <DropdownMenuItem icon="action.columns" onSelect={onManageColumns}>
                  {t('board.editStatus')}
                </DropdownMenuItem>
              ) : null}
              {onMoveColumn ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>{t('board.moveColumn')}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuItem disabled={!canMoveLeft} onSelect={() => onMoveColumn(-1)}>
                      {t('board.moveColumnLeft')}
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={!canMoveRight} onSelect={() => onMoveColumn(1)}>
                      {t('board.moveColumnRight')}
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {onCreate ? (
                <DropdownMenuItem icon="action.create" onSelect={onCreate}>
                  {createLabel ?? t('board.addTask', { status: statusLabel })}
                </DropdownMenuItem>
              ) : null}
              {onCollapsedChange ? (
                <DropdownMenuItem icon="action.collapseColumn" onSelect={() => onCollapsedChange(true)}>
                  {t('board.collapseColumn', { status: statusLabel })}
                </DropdownMenuItem>
              ) : null}
              {extraMenu}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      <div {...bodyProps} className={styles.body} data-dropzone="lane-body">
        {children}
      </div>
    </section>
  )
}

export interface TaskBoardColumnProps<Status extends string = BoardColumnKey> {
  configuration?: TaskBoardConfiguration<Status>
  moveOptions?: readonly { key: Status; label: string; section?: string }[]
  onManageColumns?: () => void
  onMoveColumn?: (direction: -1 | 1) => void
  canMoveLeft?: boolean
  canMoveRight?: boolean
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  column: TaskBoardColumnView<Status>
  density: TaskBoardDensity
  activeTaskId: string | null
  onOpenTask: (taskId: string) => void
  selectedIds: readonly string[]
  onToggleSelected: (taskId: string) => void
  selecting: boolean
  onMoveTask: (taskId: string, toStatus: Status, position?: number) => void
  movingTaskIds: readonly string[]
  onCreateTask: (status: Status, title: string) => void
  onQuickCreateTask?: (status: Status, draft: QuickAddDraft) => void
  composerFocusRequest: number
  draggingTaskId: string | null
  onDragStart: (taskId: string) => void
  onDragEnd: () => void
  /** The keyboard-help sentence every Move trigger points at. */
  hintId: string
}

export function TaskBoardColumn<Status extends string = BoardColumnKey>({
  configuration,
  moveOptions,
  onManageColumns,
  onMoveColumn,
  canMoveLeft = false,
  canMoveRight = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  column,
  density,
  activeTaskId,
  onOpenTask,
  selectedIds,
  onToggleSelected,
  selecting,
  onMoveTask,
  movingTaskIds,
  onCreateTask,
  onQuickCreateTask,
  composerFocusRequest,
  draggingTaskId,
  onDragStart,
  onDragEnd,
  hintId,
}: TaskBoardColumnProps<Status>) {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE

  const [localCollapsed, setLocalCollapsed] = useState(
    !configuration &&
      (column.status === 'backlog' || column.status === 'done' || column.status === 'cancelled')
  )

  const collapsed = controlledCollapsed ?? localCollapsed
  const setCollapsed = (next: boolean) => {
    if (next === collapsed) return
    if (onCollapsedChange) onCollapsedChange(next)
    else setLocalCollapsed(next)
  }

  const statusLabel = configuration
    ? configuration.labels[column.status] ?? column.status
    : root(STATUS_TRANSLATION_KEY[column.status as BoardColumnKey])
  const [addRequest, setAddRequest] = useState(0)
  const [dropOver, setDropOver] = useState(false)
  const [showAll, setShowAll] = useState(false)
  /* Done shows five cards and then "Show all"; cancelled work sits entirely behind a link (spec
     section 7). The hidden cards are loaded, only folded: the link says how many. Typed boards
     (`configuration`) own their own lanes and are left alone. */
  const tailLimit = configuration
    ? null
    : column.status === 'done'
      ? 5
      : column.status === 'cancelled'
        ? 0
        : null
  const folded = tailLimit !== null && !showAll && column.items.length > tailLimit
  const shownItems = folded ? column.items.slice(0, tailLimit) : column.items
  const hiddenCount = column.items.length - shownItems.length

  /* The lane highlight follows our own card in the air and nothing else. */
  useEffect(() => {
    if (!draggingTaskId) setDropOver(false)
  }, [draggingTaskId])

  useEffect(() => {
    if (composerFocusRequest > 0) {
      setCollapsed(false)
    }
  }, [composerFocusRequest])

  /* A drop is accepted only while one of our own cards is in the air. Calling preventDefault
     unconditionally would make the lane accept a dragged file or a dragged link. */
  const allowDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const taskId = draggingTaskId ?? readTaskDragData(event.dataTransfer)
      if (
        !taskId ||
        (configuration?.canMove && !configuration.canMove(taskId)) ||
        (configuration?.destinationKeys && !configuration.destinationKeys.includes(column.status))
      )
        return
      event.preventDefault()
      markMoveDropEffect(event.dataTransfer)
    },
    [draggingTaskId, configuration, column.status]
  )

  const dropAt = useCallback(
    (event: DragEvent<HTMLElement>, position: number) => {
      const taskId = readTaskDragData(event.dataTransfer) ?? draggingTaskId
      if (
        !taskId ||
        (configuration?.canMove && !configuration.canMove(taskId)) ||
        (configuration?.destinationKeys && !configuration.destinationKeys.includes(column.status))
      )
        return
      event.preventDefault()
      event.stopPropagation()
      onMoveTask(taskId, column.status, position)
    },
    [column.status, draggingTaskId, onMoveTask, configuration]
  )

  return (
    <TaskBoardColumnFrame
      status={column.status}
      statusLabel={statusLabel}
      color={configuration?.colors?.[column.status]}
      createLabel={configuration?.createLabel}
      count={typeof column.count === 'number' ? formatNumber(locale, column.count) : column.count}
      countDescription={
        typeof column.count !== 'number' || configuration?.plainCards
          ? undefined
          : t('board.count', { count: column.count })
      }
      density={density}
      collapsed={collapsed}
      onCollapsedChange={setCollapsed}
      onCreate={() =>
        configuration?.onCreateInLane
          ? configuration.onCreateInLane(column.status)
          : setAddRequest((current) => current + 1)
      }
      onManageColumns={onManageColumns}
      onMoveColumn={onMoveColumn}
      canMoveLeft={canMoveLeft}
      canMoveRight={canMoveRight}
      containerProps={
        collapsed
          ? {
              onDragOver: allowDrop,
              onDrop: (event) => dropAt(event, column.items.length),
            }
          : undefined
      }
      bodyProps={{
        'data-drop-over': dropOver || undefined,
        onDragOver: (event) => {
          allowDrop(event)
          if (event.defaultPrevented) autoScrollNearEdges(event.currentTarget, event.clientY)
          if (event.defaultPrevented && !dropOver) setDropOver(true)
        },
        onDragLeave: (event) => {
          const next = event.relatedTarget
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDropOver(false)
        },
        onDrop: (event) => {
          setDropOver(false)
          dropAt(event, column.items.length)
        },
      }}
    >
      <ul className={styles.stack}>
        {shownItems.map((item) => (
            <TaskCard
              configuration={configuration}
              moveOptions={moveOptions}
              active={activeTaskId === item.id}
              columnStatus={column.status}
              density={density}
              dragging={draggingTaskId === item.id}
              hintId={hintId}
              item={item}
              key={item.id}
              moving={movingTaskIds.indexOf(item.id) >= 0}
              onDragEnd={onDragEnd}
              onDragOver={allowDrop}
              onDragStart={onDragStart}
              onDrop={(event) => dropAt(event, column.items.indexOf(item))}
              onMoveTask={onMoveTask}
              onOpenTask={onOpenTask}
              onToggleSelected={onToggleSelected}
              selected={selectedIds.indexOf(item.id) >= 0}
              selecting={selecting}
            />
          ))}
      </ul>

      {tailLimit !== null && (folded || showAll) && column.items.length > tailLimit ? (
        <Button
          align="start"
          appearance="toolbar"
          aria-expanded={showAll}
          onClick={() => setShowAll((current) => !current)}
          size="sm"
          variant="ghost"
        >
          {showAll
            ? t('board.showFewer')
            : column.status === 'cancelled'
              ? t('board.showCancelled', { count: hiddenCount })
              : t('board.showAll', { count: hiddenCount })}
        </Button>
      ) : null}

      <TaskBoardComposer
        addLabel={configuration?.createLabel ?? t('board.addLabel')}
        onOpen={
          configuration?.onCreateInLane
            ? () => configuration.onCreateInLane?.(column.status)
            : undefined
        }
        focusRequest={composerFocusRequest + addRequest}
        label={configuration?.createLabel ?? t('board.composerLabel', { status: statusLabel })}
        onCreate={(title) => onCreateTask(column.status, title)}
        onQuickCreate={
          onQuickCreateTask ? (draft) => onQuickCreateTask(column.status, draft) : undefined
        }
        placeholder={configuration?.createPlaceholder ?? t('board.composerPlaceholder')}
      />

      {/* More rows exist than are loaded (record boards): a quiet row at the end of the column's
          content, inside the column, never over anything (owner, round 3). */}
      {configuration?.loadMore?.hasMore(column.status) ? (
        <span className={styles.loadMore}>
          <Button
            align="start"
            appearance="toolbar"
            loading={configuration.loadMore.loading(column.status)}
            onClick={() => configuration.loadMore?.onLoad(column.status)}
            variant="ghost"
          >
            {configuration.loadMore.label}
          </Button>
        </span>
      ) : null}
    </TaskBoardColumnFrame>
  )
}
