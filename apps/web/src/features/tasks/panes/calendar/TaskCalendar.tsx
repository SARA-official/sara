'use client'

/**
 * Calendar: tasks on their due day (v7 spec section 5, prototype lines 1248-1311, logic 3622-3660).
 *
 * A bar row (month title, previous / next, Today, and on the right the quiet line the prototype
 * uses for its hint), then the month grid, Monday first, beside the "No date" tray. A day shows up
 * to three tasks and "+N more" opens the full list for that day. On a phone the grid becomes an
 * agenda list of the days that have tasks, and the tray follows it at full width.
 *
 * The right-hand line of the bar carries what the view cannot show: when the board holds more
 * tasks than the loaded page, it says how many this calendar sees. Rescheduling by drag needs a
 * due-date write path from the screen and is not part of this pane.
 */

import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import type { TaskCardView } from '../../model/read-model'
import { Button, ListRow, Popover, PopoverContent, PopoverTrigger } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { createCalendarDateFormatters } from '@/i18n/formats'

import {
  addMonths,
  civilDayOf,
  dateOfDay,
  daysInMonth,
  dueDayOf,
  firstOfMonth,
  isClosedStatus,
  mondayIndex,
  startOfWeek,
  taskStatusMessageKey,
  weekTickLabel,
} from '../timeline/civil-date'
import styles from './TaskCalendar.module.css'

const MAX_PER_DAY = 3

export function TaskCalendar({
  tasks,
  total,
  onOpenTask,
}: {
  tasks: TaskCardView[]
  /** The board's real total. When it exceeds `tasks.length` the bar says so. */
  total?: number
  onOpenTask: (id: string) => void
}) {
  const t = useTranslations('tasks.calendar')
  const tasksT = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const formatters = useMemo(
    () => createCalendarDateFormatters(locale === 'de' ? 'de-AT' : 'en', 'UTC'),
    [locale]
  )
  const today = civilDayOf(Date.now())
  const [monthStart, setMonthStart] = useState(() => firstOfMonth(today))
  const [openDay, setOpenDay] = useState<number | null>(null)
  const [showClosedNoDate, setShowClosedNoDate] = useState(false)

  const { byDay, noDate } = useMemo(() => {
    const map = new Map<number, TaskCardView[]>()
    const none: TaskCardView[] = []
    for (const task of tasks) {
      const day = dueDayOf(task.dueDate)
      if (day === null) none.push(task)
      else map.set(day, [...(map.get(day) ?? []), task])
    }
    return { byDay: map, noDate: none }
  }, [tasks])
  // v7 lists only open work in the tray; finished and cancelled tasks without a date stay one click
  // away behind a counted line, never silently gone.
  const openNoDate = noDate.filter((task) => !isClosedStatus(task.status))
  const closedNoDate = noDate.filter((task) => isClosedStatus(task.status))

  const gridStart = startOfWeek(monthStart)
  const length = daysInMonth(monthStart)
  const weeks = Math.ceil((mondayIndex(monthStart) + length) / 7)
  const monthEnd = monthStart + length - 1
  const cells = Array.from({ length: weeks * 7 }, (_, i) => gridStart + i)
  const agendaDays = [...byDay.keys()].filter((d) => d >= monthStart && d <= monthEnd).sort((a, b) => a - b)

  const chip = (task: TaskCardView) => {
    const closed = isClosedStatus(task.status)
    const label = `${task.title} · ${root(taskStatusMessageKey(task.status))}`
    return (
      <button // design-guard-allow: calendar day chip, a data-drawing target that opens the task
        aria-label={label}
        className={styles.chip}
        key={task.id}
        onClick={() => onOpenTask(task.id)}
        title={label}
        type="button"
      >
        <span className={styles.dot} data-status={task.status} />
        <span className={styles.chipTitle} data-closed={closed || undefined}>
          {task.title}
        </span>
      </button>
    )
  }

  const listRow = (task: TaskCardView) => {
    const closed = isClosedStatus(task.status)
    const label = `${task.title} · ${root(taskStatusMessageKey(task.status))}`
    return (
      <li key={task.id}>
        <ListRow
          aria-label={label}
          density="compact"
          divider="none"
          leading={<span className={styles.dot} data-status={task.status} />}
          onClick={() => onOpenTask(task.id)}
          tooltip={label}
        >
          <span className={styles.listTitle} data-closed={closed || undefined}>
            {task.title}
          </span>
        </ListRow>
      </li>
    )
  }

  const dayName = (day: number) => formatters.fullDate(dateOfDay(day))
  const partial = total !== undefined && total > tasks.length

  return (
    <section aria-label={t('label')} className={styles.root}>
      <div className={styles.bar}>
        <h2 className={styles.title} aria-live="polite">
          {formatters.monthYear(dateOfDay(monthStart))}
        </h2>
        <span className={styles.nav}>
          <Button
            aria-label={t('previous')}
            icon="navigation.chevronLeft"
            appearance="toolbar"
            iconOnly
            onClick={() => setMonthStart(addMonths(monthStart, -1))}
            variant="ghost"
          />
          <Button
            aria-label={t('next')}
            icon="navigation.chevronRight"
            appearance="toolbar"
            iconOnly
            onClick={() => setMonthStart(addMonths(monthStart, 1))}
            variant="ghost"
          />
        </span>
        <Button appearance="toolbar" onClick={() => setMonthStart(firstOfMonth(today))} variant="neutral">
          {t('today')}
        </Button>
        {partial ? (
          <span className={styles.hint}>{tasksT('dateLayout.partial', { loaded: tasks.length, total })}</span>
        ) : null}
      </div>

      <div className={styles.body}>
        <div className={styles.grid}>
          <div className={styles.dows}>
            {Array.from({ length: 7 }, (_, i) => (
              <span className={styles.dow} key={i}>
                {formatters.weekdayShort(dateOfDay(gridStart + i)).replace(/\.$/, '')}
              </span>
            ))}
          </div>
          <div className={styles.cells}>
            {cells.map((day, i) => {
              const items = byDay.get(day) ?? []
              const date = dateOfDay(day)
              const inMonth = day >= monthStart && day <= monthEnd
              const rest = items.length - MAX_PER_DAY
              return (
                <div
                  className={styles.cell}
                  data-outside={!inMonth || undefined}
                  data-weekend={i % 7 >= 5 || undefined}
                  key={day}
                >
                  <span className={styles.num} data-today={day === today || undefined}>
                    {date.getUTCDate() === 1 ? weekTickLabel(locale, day) : formatters.dayNumber(date)}
                  </span>
                  {items.slice(0, MAX_PER_DAY).map(chip)}
                  {rest > 0 ? (
                    <Popover open={openDay === day} onOpenChange={(open) => setOpenDay(open ? day : null)}>
                      <PopoverTrigger asChild>
                        <Button
                          aria-label={t('moreLabel', { count: items.length, date: dayName(day) })}
                          size="2xs"
                          variant="ghost"
                        >
                          {t('more', { count: rest })}
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="start" onClick={() => setOpenDay(null)}>
                        <p className={styles.popoverTitle}>{dayName(day)}</p>
                        <ul className={styles.list}>{items.map(listRow)}</ul>
                      </PopoverContent>
                    </Popover>
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>

        <div className={styles.agenda}>
          {agendaDays.length === 0 ? <p className={styles.empty}>{t('emptyMonth')}</p> : null}
          {agendaDays.map((day) => (
            <section aria-label={dayName(day)} className={styles.agendaDay} key={day}>
              <h3 className={styles.agendaHead} data-today={day === today || undefined}>
                {dayName(day)}
              </h3>
              <ul className={styles.list}>{(byDay.get(day) ?? []).map(listRow)}</ul>
            </section>
          ))}
        </div>

        <aside aria-label={t('noDate')} className={styles.noDate}>
          <h3 className={styles.noDateHead}>
            <span>{t('noDate')}</span>
            <span className={styles.count}>{openNoDate.length}</span>
          </h3>
          {noDate.length === 0 ? (
            <p className={styles.empty}>{t('noDateEmpty')}</p>
          ) : openNoDate.length === 0 ? null : (
            <ul className={styles.list}>{openNoDate.map(listRow)}</ul>
          )}
          {closedNoDate.length > 0 ? (
            <>
              <span className={styles.closedToggle}>
                <Button
                  appearance="link"
                  aria-expanded={showClosedNoDate}
                  flush
                  onClick={() => setShowClosedNoDate((value) => !value)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {showClosedNoDate
                    ? t('closedNoDateHide', { count: closedNoDate.length })
                    : t('closedNoDateShow', { count: closedNoDate.length })}
                </Button>
              </span>
              {showClosedNoDate ? <ul className={styles.list}>{closedNoDate.map(listRow)}</ul> : null}
            </>
          ) : null}
        </aside>
      </div>
    </section>
  )
}
