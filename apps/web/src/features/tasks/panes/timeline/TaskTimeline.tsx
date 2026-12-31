'use client'

/**
 * Timeline: tasks against dates (v7 spec section 5, prototype lines 1188-1247, logic 3580-3620).
 *
 * One card: a sticky head (task column, week ticks on Mondays, a 26px day strip with today in a
 * teal circle), then one group row per milestone and one 36px row per task with its bar. A teal
 * line marks today. Under the card: the status legend, and on the right the line that says which
 * tasks are not on the timeline (no due date) and, when the board has more tasks than the loaded
 * page, how many of them this view sees.
 *
 * Core publishes no start date and no milestones yet (NEEDS-CORE). A bar therefore runs from its
 * start when there is one, and otherwise the prototype's own fallback (due minus two days) is drawn
 * as a pending-data slot in front of a solid due-day segment, so a start-less bar never pretends to
 * know its start. Tasks without a milestone sit under a pending "Milestone" group label.
 */

import { useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import type { TaskCardView } from '../../model/read-model'
import { assigneeAvatarSrc } from '../../model/read-model'
import { Avatar, ListRow, PendingSlot } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'

import {
  civilDayOf,
  dateOfDay,
  dueDayOf,
  isClosedStatus,
  mondayIndex,
  shortDayLabel,
  startOfWeek,
  taskStatusMessageKey,
  weekTickLabel,
} from './civil-date'
import styles from './TaskTimeline.module.css'

/** v7: 26px per day, a fallback bar of three days (due minus two). */
const DAY_WIDTH = 26
const FALLBACK_START_DAYS = 2
const LEGEND_STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'] as const

interface Row {
  task: TaskCardView
  due: number
  /** Real start day, or null while Core publishes none. */
  start: number | null
}

export function TaskTimeline({
  tasks,
  total,
  onOpenTask,
}: {
  tasks: TaskCardView[]
  /** The board's real total. When it exceeds `tasks.length` the footer says so. */
  total?: number
  onOpenTask: (id: string) => void
}) {
  const t = useTranslations('tasks.timeline')
  const tasksT = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE

  const model = useMemo(() => {
    const today = civilDayOf(Date.now())
    const rows: Row[] = []
    let unscheduled = 0
    for (const task of tasks) {
      const due = dueDayOf(task.dueDate)
      if (due === null) unscheduled += 1
      else rows.push({ task, due, start: null })
    }
    const starts = rows.map((row) => row.start ?? row.due - FALLBACK_START_DAYS)
    const ends = rows.map((row) => row.due)
    // v7 shows two weeks back and five ahead; the range widens to every bar it has to draw.
    const first = startOfWeek(Math.min(today - 14, ...starts))
    const last = Math.max(today + 34, ...ends) + 1
    const count = last - first + 1
    const byMilestone = new Map<string, Row[]>()
    const pending: Row[] = []
    for (const row of rows) {
      const key = row.task.milestoneLabel?.trim()
      if (!key) pending.push(row)
      else byMilestone.set(key, [...(byMilestone.get(key) ?? []), row])
    }
    const byStart = (a: Row, b: Row) =>
      (a.start ?? a.due - FALLBACK_START_DAYS) - (b.start ?? b.due - FALLBACK_START_DAYS)
    const groups: { key: string; label: string | null; rows: Row[] }[] = [...byMilestone.entries()].map(
      ([label, list]) => ({ key: label, label, rows: list.sort(byStart) })
    )
    if (pending.length > 0) groups.push({ key: '\u0000pending', label: null, rows: pending.sort(byStart) })
    return { today, first, count, groups, unscheduled }
  }, [tasks])

  const { today, first, count } = model
  const trackWidth = count * DAY_WIDTH
  const style = {
    '--tl-day-width': `${DAY_WIDTH}px`,
    '--tl-track-width': `${trackWidth}px`,
    '--tl-today-x': `${(today - first) * DAY_WIDTH + DAY_WIDTH / 2 - 1}px`,
  } as React.CSSProperties

  const ticks: { x: number; label: string }[] = []
  const dayCells: { day: number; weekend: boolean; isToday: boolean; num: number }[] = []
  for (let i = 0; i < count; i += 1) {
    const day = first + i
    if (mondayIndex(day) === 0) ticks.push({ x: i * DAY_WIDTH, label: weekTickLabel(locale, day) })
    dayCells.push({
      day,
      weekend: mondayIndex(day) >= 5,
      isToday: day === today,
      num: dateOfDay(day).getUTCDate(),
    })
  }

  const dayWord = (day: number) => {
    if (day === today) return t('today')
    if (day === today + 1) return t('tomorrow')
    if (day === today - 1) return t('yesterday')
    return shortDayLabel(locale, day)
  }

  const renderRow = ({ task, due, start }: Row) => {
    const closed = isClosedStatus(task.status)
    const overdue = task.dueTone === 'overdue' && !closed
    const statusLabel = root(taskStatusMessageKey(task.status))
    const from = start ?? due - FALLBACK_START_DAYS
    const x = (from - first) * DAY_WIDTH + 3
    const fullWidth = Math.max(16, (due - from + 1) * DAY_WIDTH - 6)
    const dueLabel = dayWord(due)
    const summary = [
      task.title,
      statusLabel,
      start === null ? null : dayWord(start),
      t('dueOn', { date: dueLabel }),
    ]
      .filter(Boolean)
      .join(' · ')
    const title = (
      <span
        className={styles.rowTitle}
        data-closed={closed || undefined}
        data-first={!task.assignee.present || undefined}
      >
        {task.title}
      </span>
    )
    const lead = task.assignee.present ? (
      <span className={styles.rowLead}>
        <Avatar
          decorative
          name={task.assignee.label}
          size="2xs"
          src={assigneeAvatarSrc(task.assignee)}
        />
      </span>
    ) : undefined
    return (
      <li className={styles.row} key={task.id}>
        <div className={styles.rowLabel}>
          <ListRow
            density="compact"
            divider="none"
            leading={lead}
            onClick={() => onOpenTask(task.id)}
            title={title}
          />
        </div>
        <div className={styles.track}>
          <span
            className={styles.barGroup}
            style={{ insetInlineStart: `${x}px`, inlineSize: `${fullWidth}px` }}
          >
            {start === null ? (
              <span
                aria-label={t('pendingStart')}
                className={styles.startSlot}
                data-pending-slot=""
                role="img"
                title={t('pendingStart')}
              />
            ) : null}
            <button // design-guard-allow: timeline bar, a data-drawing target that opens the task
              aria-label={summary}
              className={styles.bar}
              data-status={task.status}
              onClick={() => onOpenTask(task.id)}
              title={summary}
              type="button"
            />
          </span>
          <span
            className={styles.barLabel}
            data-overdue={overdue || undefined}
            style={{ insetInlineStart: `${x + fullWidth + 8}px` }}
          >
            {overdue ? t('overdueLabel', { date: dueLabel }) : dueLabel}
          </span>
        </div>
      </li>
    )
  }

  const partial = total !== undefined && total > tasks.length

  return (
    <section aria-label={t('label')} className={styles.root}>
      <div className={styles.scroll} tabIndex={0} role="region" aria-label={t('scrollRegion')}>
        <div className={styles.canvas} style={style}>
          <div className={styles.head}>
            <div className={styles.corner}>{t('taskColumn')}</div>
            <div className={styles.axis}>
              {ticks.map((tick) => (
                <span className={styles.tick} key={tick.x} style={{ insetInlineStart: `${tick.x}px` }}>
                  {tick.label}
                </span>
              ))}
              <div className={styles.days} aria-hidden="true">
                {dayCells.map((cell) => (
                  <span className={styles.day} data-weekend={cell.weekend || undefined} key={cell.day}>
                    <span className={styles.dayNum} data-today={cell.isToday || undefined}>
                      {cell.num}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          </div>
          {model.groups.map((group) => (
            <div className={styles.group} key={group.key}>
              <div className={styles.groupHead}>
                <div className={styles.groupCell}>
                  {group.label === null ? (
                    <PendingSlot inline label={t('pendingMilestone')} variant="quiet" />
                  ) : (
                    <span className={styles.groupLabel}>{group.label}</span>
                  )}
                  <span className={styles.groupMeta}>{t('groupCount', { count: group.rows.length })}</span>
                </div>
                <div className={styles.track}>
                  {group.label === null ? null : (
                    <PendingSlot className={styles.diamondSlot} inline label={t('pendingMilestoneDate')} />
                  )}
                </div>
              </div>
              <ul className={styles.rows}>{group.rows.map(renderRow)}</ul>
            </div>
          ))}
        </div>
      </div>
      <div className={styles.footer}>
        <ul className={styles.legend}>
          {LEGEND_STATUSES.map((status) => (
            <li className={styles.legendItem} key={status}>
              <span className={styles.swatch} data-status={status} />
              {root(taskStatusMessageKey(status))}
            </li>
          ))}
        </ul>
        <p className={styles.note}>
          <span>{model.unscheduled > 0 ? t('unscheduled', { count: model.unscheduled }) : t('allDated')}</span>
          {partial ? (
            <span className={styles.noteSegment}>
              {tasksT('dateLayout.partial', { loaded: tasks.length, total })}
            </span>
          ) : null}
        </p>
      </div>
    </section>
  )
}
