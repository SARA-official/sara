'use client'

/**
 * One card.
 *
 * The v4 composition (`SARA Tasks & Boards v4.dc.html` 772–905): an optional context row
 * (milestone left, human ID right), the completion circle left of a 13.5/19 title, signal rows
 * indented to the title text, then the footer — with four rules that decide what may appear in it:
 *
 * - **Nothing on this card is computed.** The due tone comes from `dueTone`, which came from the
 *   backend's `label_keys` and never from comparing a date to now (`model/due.ts`). The progress
 *   line is `root(progress.labelKey, progress.labelParams)` — the catalogue's sentence, resolved
 *   with the backend's own params. Nothing here divides `completed` by `total`, and nothing here
 *   assembles "3/7" out of two numbers, because the grammar of that line belongs to the locale.
 * - **The priority chip is a shape before it is a colour.** Filled for urgent, ring for high, absent
 *   otherwise (v4 2846), and the priority is always carried as text — medium and low to assistive
 *   technology only — so a reader who cannot see the shape or the colour still gets the fact.
 * - **The selection mark is quiet until it matters.** It is drawn on hover, on focus-within, on
 *   coarse pointers, and permanently once anything on the board is selected — the moment a reader
 *   is selecting, every card has to say whether it is in the set. It is in the DOM and in the
 *   accessibility tree at all times; only its opacity changes, so it is never unreachable.
 * - **A move in flight is reported on the card, not on the board.** `aria-busy`, a dimmed frame and
 *   a sentence in the accessibility tree. The board stays operable: a slow move must not freeze the
 *   other four lanes.
 *
 * The `m` key opens this card's Move menu. It is a real shortcut with a printed vocabulary — the
 * board offers the sentence in help, the trigger carries `aria-keyshortcuts`, and the menu is reachable
 * without it by Tab. A shortcut is an accelerator here, never the only door.
 */

import {
  Children,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type HTMLAttributes,
  type ButtonHTMLAttributes,
  type Ref,
  type CSSProperties,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'

import type { TaskLabelKey } from '@sara/contracts'

import { TestMarkerInfo } from '@/components/shared/TestMarkerInfo'
import { Avatar, Button, Checkbox, PendingSlot, SaraIcon } from '@/design-system'
import { markdownToPlainText } from '@/components/markdown/markdown-renderer'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatNumber } from '@/i18n/formats'
import { useAuth } from '@/lib/supabase/auth-context'

import { useTaskExecutionControls } from '../../data/use-task-execution-controls'
import type { BoardColumnKey } from '../../model/board-model'
import { taskPriorityTranslationKey } from '../../model/priority'
import { assigneeAvatarSrc, type TaskCardView } from '../../model/read-model'
import { TaskMoveMenu, TASK_MOVE_MENU_KEY } from './TaskMoveMenu'
import { writeTaskDragData } from './board-drag'
import { cardSignal, type CardSignal } from './card-signal'
import { useTouchTaskDrag } from './use-touch-task-drag'
import type { TaskBoardDensity, TaskBoardConfiguration, TaskCardMeta } from './contract'
import styles from './TaskCard.module.css'

/**
 * The chip tone per backend label. Keyed on contract keys, never on the label's text.
 *
 * The canon draws a "needs you" amber chip and a "working" teal-dotted chip. Neither is a field the
 * read model publishes — 1B publishes `label_keys`, and this is the closest truthful rendering of
 * the same idea: the backend says what is remarkable about a task and the card draws it. The teal
 * dot belongs to the tone that means "something is happening", which is what `paused`/`stopped`
 * negate rather than assert; recorded as a deviation in the parity note rather than invented here.
 */
const LABEL_TONE: Readonly<Record<TaskLabelKey, string>> = {
  /* v4 draws lateness in amber (due text `#8A4B08`, 2396), never in red. */
  'tasks.labels.overdue': 'attention',
  'tasks.labels.dueSoon': 'attention',
  'tasks.labels.urgent': 'attention',
  'tasks.labels.paused': 'neutral',
  'tasks.labels.stopped': 'neutral',
  'tasks.labels.completed': 'success',
}

/** Flow is opt-in and the card deliberately treats it as untrusted optional projection data. */
/** A line made only of "key: value" segments joined by pipes, e.g. "Wo: Installation | Zustand: offen". */
const FIELD_LINE = /^[^|:]{1,40}:[^|]*(\s\|\s[^|:]{1,40}:[^|]*)+$/

/**
 * The card's one description line: the first line of the stored text that is not a machine field
 * line. Those lines are metadata of the import, not prose a reader can use on a card.
 */
export function cardExcerpt(description: string | null | undefined): string {
  if (!description?.trim()) return ''
  const line = markdownToPlainText(description)
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && !FIELD_LINE.test(entry))
  return line ?? ''
}

/** Shared Task presentation only: the caller retains its own open, selection and move authority. */
export function TaskCardContent({
  item,
  reserveControls = true,
  plain = false,
  detailed = false,
  compact = false,
  extra,
  meta,
  wholeTitle = false,
}: {
  item: TaskCardView
  reserveControls?: boolean
  /** A record that is not a task: no priority sentence for the screen reader. */
  plain?: boolean
  /** Detailed density: adds the description excerpt. */
  detailed?: boolean
  /** Compact density: no progress line. */
  compact?: boolean
  /** Chips below the title (a record's formatted field values), in the card's own chip style. */
  extra?: ReactNode
  /** A record card's key and quiet field rows (v7 966-975), in place of chips. */
  meta?: TaskCardMeta | null
  wholeTitle?: boolean
}) {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  // Cards show only published context. A UUID is never a human ID.
  const milestone = item.milestoneLabel?.trim() || null
  const displayId = item.displayId?.trim() || null
  const showContext = !meta && Boolean(milestone || displayId)
  const signal = plain ? null : cardSignal(item)
  const progress = item.progress
  const priorityShown = item.priorityMark !== 'none'
  /* v7 draws no label chips: lateness is the due date's colour, paused/stopped is the agent line,
     done is the column. A label is drawn only when nothing else on the card already says it. */
  const said = (labelKey: TaskLabelKey): boolean => {
    if (labelKey === 'tasks.labels.urgent') return item.priority === 'urgent'
    if (labelKey === 'tasks.labels.overdue' || labelKey === 'tasks.labels.dueSoon') return Boolean(item.dueDate)
    if (labelKey === 'tasks.labels.paused' || labelKey === 'tasks.labels.stopped') return signal?.kind === 'agentHeld'
    if (labelKey === 'tasks.labels.completed') return item.status === 'done'
    return false
  }
  const labelKeys = item.labelKeys.filter((labelKey) => !said(labelKey))
  const priorityLabel = root(taskPriorityTranslationKey(item.priority))
  /* The first prose line of the stored text, never a machine "k: v | k: v" header; the CSS clamps it to two lines. */
  const descriptionExcerpt = detailed ? cardExcerpt(item.description) : ''
  const childCount = item.childTaskCount > 0 ? item.childTaskCount : 0
  const hasFooter =
    !plain || item.assignee.present || Boolean(item.dueDate) || priorityShown || childCount > 0
  return (
    <span
      className={styles.content}
      data-reserve-controls={reserveControls}
    >
      {meta?.id ? (
        <span className={styles.context}>
          <span className={styles.contextId}>{meta.id}</span>
        </span>
      ) : null}
      {showContext ? (
        <span className={styles.context}>
          {milestone ? (
            <span className={styles.contextParent}>
              <span className={styles.contextLabel}>{milestone}</span>
              <span className={styles.contextChevron} aria-hidden="true">
                <SaraIcon decorative name="action.collapse" size="xs" />
              </span>
            </span>
          ) : null}
          {displayId ? <span className={styles.contextId}>{displayId}</span> : null}
        </span>
      ) : null}

      <span className={styles.titleRow}>
        <span className={styles.title} data-whole={wholeTitle || undefined}>{item.title}</span>
        {item.isTest ? (
          <TestMarkerInfo label={t('testData.label')} reasons={[item.testMarkerReason]} />
        ) : null}
        {/* Medium and low draw no chip; the priority is still said, in words. */}
        {priorityShown || plain ? null : (
          <span className={styles.visuallyHidden}>{priorityLabel}</span>
        )}
      </span>
      {meta && meta.fields.length > 0 ? (
        <span className={styles.fields}>
          {meta.fields.map((field) => (
            <span className={styles.field} key={field.key}>
              {field.label ? <span className={styles.fieldLabel}>{field.label}</span> : null}
              <span className={styles.fieldValue}>{field.value}</span>
            </span>
          ))}
        </span>
      ) : null}
      {!meta && extra && Children.toArray(extra).length > 0 ? <span className={styles.chips}>{extra}</span> : null}

      {descriptionExcerpt ? <span className={styles.description}>{descriptionExcerpt}</span> : null}

      {signal?.kind === 'needsYou' ? (
        <span className={styles.signalChip}>
          <span className={styles.signalIcon}>
            <SaraIcon decorative name="status.blocked" size="xs" />
          </span>
          <span>{signal.question ?? t('board.signal.reviewYou')}</span>
        </span>
      ) : null}
      {signal?.kind === 'waiting' ? (
        <span className={styles.signal}>
          <span className={styles.signalIcon}>
            <SaraIcon decorative name="status.blocked" size="xs" />
          </span>
          {signal.name ? (
            <span>{t('card.waitingOn', { name: signal.name })}</span>
          ) : (
            /* The reason (on whom or what) is not on the read model yet: its slot is pending. */
            <span className={styles.signalText}>
              {t('card.waitingOnPending')}{' '}
              <PendingSlot inline variant="quiet" label={t('card.pending.waitingReason')} />
            </span>
          )}
        </span>
      ) : null}
      {signal?.kind === 'notMoving' ? (
        <span className={styles.signalLine}>
          <span className={styles.signalDot} data-dot="danger" aria-hidden="true" />
          <span>
            {signal.since
              ? t('card.notMovingSince', {
                  date: formatDisplayDate(locale, signal.since, 'weekday', 'Europe/Vienna'),
                })
              : signal.days === null
                ? t('board.signal.notMoving')
                : t('board.signal.notMovingDays', { count: signal.days })}
          </span>
        </span>
      ) : null}
      {signal?.kind === 'agentWorking' || signal?.kind === 'agentHeld' ? (
        <span
          className={styles.signalLine}
          data-agent={signal.kind === 'agentWorking' ? '' : undefined}
          data-agent-held={signal.kind === 'agentHeld' ? '' : undefined}
        >
          <span
            className={styles.signalDot}
            data-pulse={signal.kind === 'agentWorking' || undefined}
            data-dot={signal.kind === 'agentWorking' ? 'agent' : undefined}
            aria-hidden="true"
          />
          {/* The run's start time is not on the board's read model: "since" is a pending slot. */}
          <span className={styles.signalText}>
            {signal.kind === 'agentWorking'
              ? t('card.agentWorking', { name: signal.name })
              : t(signal.state === 'paused' ? 'card.agentPaused' : 'card.agentStopped')}{' '}
            <PendingSlot inline variant="quiet" label={t('card.pending.since')} />
          </span>
          {/* Room for the Stop / Resume button TaskCard lays over this line (a button cannot sit
              inside the card's own button). */}
          {reserveControls ? (
            <span className={styles.agentActionAnchor} data-agent-action-anchor="" aria-hidden="true" />
          ) : null}
        </span>
      ) : null}

      {!compact && progress.total > 0 ? (
        <span
          className={styles.progressRow}
          title={t('card.stepsTip', { completed: progress.completed, total: progress.total })}
        >
          <span>{t('card.steps')}</span>
          <span className={styles.progressBar} aria-hidden="true">
            <span className={styles.progressFill} style={{ inlineSize: `${progress.percent}%` }} />
          </span>
          <span aria-hidden="true">
            {t('card.stepsCount', { completed: progress.completed, total: progress.total })}
          </span>
          <span className={styles.visuallyHidden}>{root(progress.labelKey, progress.labelParams)}</span>
        </span>
      ) : null}

      {labelKeys.length > 0 ? (
        <span className={styles.chips}>
          {labelKeys.map((labelKey) => (
            <span className={styles.chip} data-tone={LABEL_TONE[labelKey]} key={labelKey}>
              {root(labelKey)}
            </span>
          ))}
        </span>
      ) : null}

      {/* No hat line: v4's card carries none, and the hat ("CEO of the example company") repeated the same
          words on every card of a board. The drawer's property list still shows it. */}

      {hasFooter ? (
        <span className={styles.meta}>
          {/* No assignee, no slot. A face with no identity is read as a user the card declined to
              name rather than as the absence of one (UI-004); the drawer's property list is where
              the named "Unassigned" placeholder belongs. */}
          {item.assignee.present ? (
            <span className={styles.assignee}>
              <Avatar
                name={item.assignee.label}
                size="2xs"
                src={assigneeAvatarSrc(item.assignee)}
                title={item.assignee.label}
              />
              {/* The reference draws the face alone; the name and role stay in the accessibility tree
                  and in the avatar's title. */}
              <span className={styles.visuallyHidden}>
                {item.assignee.label}
                {item.assigneeRole ? `, ${item.assigneeRole}` : ''}
              </span>
            </span>
          ) : null}


          {item.dueDate ? (
            <span
              className={styles.due}
              data-due-tone={item.status === 'done' || item.status === 'cancelled' ? 'closed' : item.dueTone ?? 'normal'}
            >
              <span className={styles.visuallyHidden}>{t('detail.properties.due')}</span>
              {formatDisplayDate(locale, item.dueDate, 'weekday', 'Europe/Vienna')}
            </span>
          ) : null}

          {priorityShown ? (
            <span className={styles.priorityChip} data-mark={item.priorityMark}>
              {priorityLabel}
            </span>
          ) : null}

          {/* Right-aligned counts (v7 1004-1019): subtasks from Core; the comment count is not on
              the read model yet and is drawn as a pending slot in its place. */}
          {plain ? null : (
            <span className={styles.counts}>
              {childCount > 0 ? (
                <span className={styles.countItem} title={t('board.childCount', { count: childCount })}>
                  <span className={styles.countIcon} aria-hidden="true"><SaraIcon decorative name="action.branch" size="xs" /></span>
                  <span className={styles.visuallyHidden}>{t('board.childCount', { count: childCount })}</span>
                  <span aria-hidden="true">{formatNumber(locale, childCount)}</span>
                </span>
              ) : null}
              <span className={styles.countItem}>
                <span className={styles.countIcon} aria-hidden="true"><SaraIcon decorative name="navigation.chat" size="xs" /></span>
                <PendingSlot variant="dot" label={t('card.pending.comments')} />
              </span>
            </span>
          )}

        </span>
      ) : null}
    </span>
  )
}

/** The canonical card face; each board retains its own drag, open and move commands. */
export function TaskCardFrame({
  id,
  status,
  density,
  hasContext,
  waiting,
  moving,
  dragging,
  selected,
  selecting,
  containerRef,
  frameProps,
  bodyRef,
  bodyProps,
  children,
  completion,
  controls,
}: {
  readonly id: string
  readonly status?: string
  readonly density: TaskBoardDensity
  readonly hasContext?: boolean
  /** v7: a waiting task carries an amber 3px left edge. */
  readonly waiting?: boolean
  readonly moving?: boolean
  readonly dragging?: boolean
  readonly selected?: boolean
  readonly selecting?: boolean
  readonly containerRef?: Ref<HTMLLIElement>
  readonly frameProps?: HTMLAttributes<HTMLLIElement> & {
    readonly 'data-object-ref-id'?: string
    readonly 'data-pending'?: boolean
    readonly 'data-drop-over'?: boolean
    readonly style?: CSSProperties
  }
  readonly bodyRef?: Ref<HTMLButtonElement>
  readonly bodyProps?: ButtonHTMLAttributes<HTMLButtonElement>
  readonly children: ReactNode
  readonly completion?: ReactNode
  readonly controls?: ReactNode
}) {
  return (
    <li
      {...frameProps}
      aria-busy={moving || undefined}
      className={styles.card}
      data-density={density}
      data-dragging={dragging || undefined}
      data-has-context={hasContext || undefined}
      data-waiting={waiting || undefined}
      data-moving={moving || undefined}
      data-sara-tasks-card={id}
      data-selected={selected || undefined}
      data-selecting={selecting || undefined}
      data-status={status}
      ref={containerRef}
    >
      <button // design-guard-allow: existing canonical task card face extracted unchanged for both board types
        {...bodyProps}
        className={styles.body}
        ref={bodyRef}
        type="button"
      >
        {children}
      </button>
      {completion}
      {controls}
    </li>
  )
}

/**
 * Stop (running) or Resume (paused/stopped) for the agent on a card (v7 944). It cannot live in the
 * card's body, which is itself a button, so it sits over the card and follows the agent line's
 * anchor (`data-agent-action-anchor`, rendered by `TaskCardContent`).
 */
function CardAgentAction({
  taskId,
  signal,
  bodyRef,
}: {
  taskId: string
  signal: Extract<CardSignal, { kind: 'agentWorking' | 'agentHeld' }>
  bodyRef: { readonly current: HTMLButtonElement | null }
}) {
  const t = useTranslations('tasks')
  const { user } = useAuth()
  const { control } = useTaskExecutionControls(taskId, user?.id ?? null)
  const [top, setTop] = useState<number | null>(null)

  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const place = () => {
      const anchor = body.querySelector<HTMLElement>('[data-agent-action-anchor]')
      setTop(anchor ? body.offsetTop + anchor.offsetTop + anchor.offsetHeight / 2 : null)
    }
    place()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(body)
    return () => observer.disconnect()
  }, [bodyRef, signal.kind])

  if (top === null) return null
  const running = signal.kind === 'agentWorking'
  return (
    <span className={styles.agentAction} style={{ insetBlockStart: top }}>
      <Button
        aria-label={running ? t('card.stopTip', { name: signal.name }) : t('card.resumeTip', { name: signal.name })}
        disabled={control.isPending || !user?.id}
        onClick={(event) => {
          event.stopPropagation()
          control.mutate(running ? 'stop' : 'resume')
        }}
        size="3xs"
        title={running ? t('card.stopTip', { name: signal.name }) : t('card.resumeTip', { name: signal.name })}
        variant="neutral"
      >
        {running ? t('card.stop') : t('card.resume')}
      </Button>
    </span>
  )
}

export interface TaskCardProps<Status extends string = BoardColumnKey> {
  configuration?: TaskBoardConfiguration<Status>
  moveOptions?: readonly { key: Status; label: string; section?: string }[]
  item: TaskCardView
  columnStatus: Status
  density: TaskBoardDensity
  active: boolean
  selected: boolean
  selecting: boolean
  moving: boolean
  dragging: boolean
  hintId: string
  onOpenTask: (taskId: string) => void
  onToggleSelected: (taskId: string) => void
  onMoveTask: (taskId: string, toStatus: Status, position?: number) => void
  onDragStart: (taskId: string) => void
  onDragEnd: () => void
  onDragOver: (event: DragEvent<HTMLElement>) => void
  onDrop: (event: DragEvent<HTMLElement>) => void
}

export function TaskCard<Status extends string = BoardColumnKey>({
  configuration,
  moveOptions,
  item,
  columnStatus,
  density,
  active,
  selected,
  selecting,
  moving,
  dragging,
  hintId,
  onOpenTask,
  onToggleSelected,
  onMoveTask,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: TaskCardProps<Status>) {
  const t = useTranslations('tasks')

  const [menuOpen, setMenuOpen] = useState(false)
  const bodyRef = useRef<HTMLButtonElement>(null)
  const touchDrag = useTouchTaskDrag({
    taskId: item.id,
    status: columnStatus,
    bodyRef,
    disabled: moving || (configuration?.canMove ? !configuration.canMove(item.id) : false),
    destinationKeys: moveOptions?.map((option) => option.key),
    ghostClassName: styles.touchDragGhost,
    onDragStart,
    onDragEnd,
    onMoveTask,
  })

  /*
   * The drag ghost is the card and nothing else (decided 2026-10-26, iPhone: a black box around the
   * card). The platform snapshots the dragged element including transparent overflow, and the
   * board dims the source a moment later; so the image is an undimmed copy of the card's face,
   * taken off-screen, and the board learns about the drag one task later so the snapshot never
   * catches the dimmed state.
   */
  const handleDragStart = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (touchDrag.isActive() || (configuration?.canMove && !configuration.canMove(item.id))) {
        event.preventDefault()
        return
      }
      writeTaskDragData(event.dataTransfer, item.id)
      const face = bodyRef.current
      if (face && typeof event.dataTransfer.setDragImage === 'function') {
        const rect = face.getBoundingClientRect()
        const ghost = document.createElement('div')
        ghost.className = styles.dragGhost
        ghost.style.inlineSize = `${rect.width}px`
        ghost.setAttribute('aria-hidden', 'true')
        const card = document.createElement('div')
        card.className = styles.card
        card.dataset.density = density
        card.dataset.status = columnStatus
        card.appendChild(face.cloneNode(true))
        ghost.appendChild(card)
        document.body.appendChild(ghost)
        event.dataTransfer.setDragImage(
          ghost,
          Math.max(0, event.clientX - rect.left),
          Math.max(0, event.clientY - rect.top)
        )
        window.setTimeout(() => ghost.remove(), 0)
      }
      window.setTimeout(() => onDragStart(item.id), 0)
    },
    [columnStatus, density, item.id, onDragStart, touchDrag, configuration]
  )

  /* The accelerator. Modifier combinations are left alone — they belong to the browser and to the
     operating system — and a keystroke aimed at a field is never a board command. */
  const handleShortcut = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key.toLowerCase() !== TASK_MOVE_MENU_KEY) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, [contenteditable="true"]')) return
    event.preventDefault()
    setMenuOpen(true)
  }, [])

  /* No completion checkbox on a board card (spec section 7): completion is the Done lane, the
     drawer or this card's menu. */
  const closed = columnStatus === 'done' || columnStatus === 'cancelled'
  const signal = configuration?.plainCards ? null : cardSignal(item)

  return (
    <TaskCardFrame
      id={item.id}
      status={columnStatus}
      density={density}
      hasContext={Boolean(item.milestoneLabel?.trim() || item.displayId?.trim())}
      waiting={signal?.kind === 'waiting'}
      moving={moving}
      dragging={dragging}
      selected={selected}
      selecting={selecting}
      frameProps={{
        draggable: !configuration?.canMove || configuration.canMove(item.id),
        onDragEnd,
        onDragOver,
        onDragStart: handleDragStart,
        onDrop,
        onKeyDown: handleShortcut,
        onPointerDown: touchDrag.onPointerDown,
        onClickCapture: touchDrag.onClickCapture,
        onContextMenu: touchDrag.onContextMenu,
      }}
      bodyRef={bodyRef}
      bodyProps={{
        'aria-current': active ? 'true' : undefined,
        onClick: () => onOpenTask(item.id),
      }}
      controls={
        <>
          {signal?.kind === 'agentWorking' || signal?.kind === 'agentHeld' ? (
            <CardAgentAction bodyRef={bodyRef} signal={signal} taskId={item.id} />
          ) : null}
          {/* v4's hover quick bar (782): the selection mark sits left of "…", inside the card. On touch
          it appears only once something is selected; the "…" menu offers "Auswählen" there. */}
          <span className={styles.controls} data-closed={closed || undefined}>
            {configuration?.renderCardControls?.(item)}
            {configuration?.selectable === false ? null : (
              <Checkbox
                aria-label={t('board.select', { title: item.title })}
                checked={selected}
                className={styles.selectMark}
                onCheckedChange={() => onToggleSelected(item.id)}
              />
            )}

            {/* Never disabled while a bulk command runs: a move and a bulk command settle on the same
            key, so the board stays operable and the later invalidation wins (contract, `busy`). */}
            <TaskMoveMenu
              options={moveOptions}
              sectionLabels={configuration?.sectionLabels}
              flat={configuration?.flatMoveMenu}
              moveDisabled={configuration?.canMove ? !configuration.canMove(item.id) : false}
              currentStatus={columnStatus}
              hintId={hintId}
              onMoveTask={onMoveTask}
              onOpenChange={setMenuOpen}
              onToggleSelected={configuration?.selectable === false ? undefined : () => onToggleSelected(item.id)}
              selected={selected}
              open={menuOpen}
              taskId={item.id}
              title={item.title}
            />
          </span>
        </>
      }
    >
      <TaskCardContent
        item={item}
        plain={configuration?.plainCards}
        compact={density === 'compact'}
        detailed={density === 'detailed'}
        extra={configuration?.renderCardMeta ? undefined : configuration?.renderCardExtra?.(item)}
        meta={configuration?.renderCardMeta?.(item)}
        wholeTitle={configuration?.wholeTitles}
      />

      {moving ? (
        <span className={styles.visuallyHidden}>{t('board.moving', { title: item.title })}</span>
      ) : null}
    </TaskCardFrame>
  )
}
