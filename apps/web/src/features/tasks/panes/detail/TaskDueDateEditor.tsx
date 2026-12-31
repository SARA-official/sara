'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  addDays,
  addMonths,
  eachDayOfInterval,
  endOfMonth,
  endOfWeek,
  isSameDay,
  isSameMonth,
  startOfMonth,
  startOfWeek,
  subMonths,
} from 'date-fns'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { createCalendarDateFormatters } from '@/i18n/formats'
import styles from './TaskDueDateEditor.module.css'

interface TaskDueDateEditorProps {
  value: string
  disabled?: boolean
  onChange: (value: string | null) => void
}

const WEEK_STARTS_ON = 1 as const

function localDate(year: number, month: number, day: number) {
  return new Date(year, month, day, 12)
}

function parseDateOnly(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2]) - 1
  const day = Number(match[3])
  const parsed = localDate(year, month, day)
  return parsed.getFullYear() === year && parsed.getMonth() === month && parsed.getDate() === day
    ? parsed
    : null
}

function toDateOnly(date: Date) {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function TaskDueDateEditor({ value, disabled = false, onChange }: TaskDueDateEditorProps) {
  const t = useTranslations('tasks')
  const requestedLocale = useLocale()
  const locale = isUiLocale(requestedLocale) ? requestedLocale : DEFAULT_UI_LOCALE
  const intlLocale = locale === 'de' ? 'de-AT' : locale
  const dateFormatters = useMemo(() => createCalendarDateFormatters(intlLocale), [intlLocale])
  const today = useMemo(() => {
    const now = new Date()
    return localDate(now.getFullYear(), now.getMonth(), now.getDate())
  }, [])
  const selectedDate = useMemo(() => parseDateOnly(value), [value])
  const [visibleMonth, setVisibleMonth] = useState(() => startOfMonth(selectedDate ?? today))

  useEffect(() => {
    setVisibleMonth(startOfMonth(selectedDate ?? today))
  }, [selectedDate, today])

  const monthStart = startOfMonth(visibleMonth)
  const firstCalendarDay = startOfWeek(monthStart, { weekStartsOn: WEEK_STARTS_ON })
  const lastCalendarDay = endOfWeek(endOfMonth(monthStart), { weekStartsOn: WEEK_STARTS_ON })
  const days = eachDayOfInterval({ start: firstCalendarDay, end: lastCalendarDay })
  const weekdays = Array.from({ length: 7 }, (_, index) => addDays(firstCalendarDay, index))
  const monthLabel = dateFormatters.monthYear(monthStart)

  function chooseDate(date: Date) {
    onChange(toDateOnly(date))
  }

  const quickDates = [
    { label: t('detail.dueDateEditor.today'), date: today },
    { label: t('detail.dueDateEditor.tomorrow'), date: addDays(today, 1) },
    { label: t('detail.dueDateEditor.nextWeek'), date: addDays(today, 7) },
    { label: t('detail.dueDateEditor.noDate'), date: null },
  ].map(({ label, date }) => ({
    label,
    pressed: date ? selectedDate !== null && isSameDay(selectedDate, date) : !selectedDate,
    choose: () => (date ? chooseDate(date) : onChange(null)),
  }))

  return (
    <div className={styles.editor}>
      <div
        className={styles.quickOptions}
        role="group"
        aria-label={t('detail.dueDateEditor.quickDates')}
      >
        {quickDates.map((option) => (
          <Button
            aria-pressed={option.pressed}
            disabled={disabled}
            disabledLook="dimmed"
            hitArea="always"
            key={option.label}
            onClick={option.choose}
            shape="pill"
            size="sm"
            type="button"
            variant="neutral"
          >
            {option.label}
          </Button>
        ))}
      </div>

      <div className={styles.calendar}>
        <div className={styles.monthHeader}>
          <Button
            aria-label={t('detail.dueDateEditor.previousMonth')}
            disabled={disabled}
            disabledLook="dimmed"
            hitArea="always"
            icon="navigation.chevronLeft"
            iconOnly
            onClick={() => setVisibleMonth((current) => subMonths(current, 1))}
            size="sm"
            type="button"
            variant="ghost"
          />
          <h3 className={styles.monthLabel}>{monthLabel}</h3>
          <Button
            aria-label={t('detail.dueDateEditor.nextMonth')}
            disabled={disabled}
            disabledLook="dimmed"
            hitArea="always"
            icon="navigation.chevronRight"
            iconOnly
            onClick={() => setVisibleMonth((current) => addMonths(current, 1))}
            size="sm"
            type="button"
            variant="ghost"
          />
        </div>

        <div className={styles.weekdays} aria-hidden="true">
          {weekdays.map((day) => (
            <span key={day.getDay()}>{dateFormatters.weekdayShort(day)}</span>
          ))}
        </div>
        <div
          className={styles.dayGrid}
          role="group"
          aria-label={t('detail.dueDateEditor.calendarLabel')}
        >
          {days.map((day) => {
            const isToday = isSameDay(day, today)
            const isSelected = selectedDate ? isSameDay(day, selectedDate) : false
            return (
              <Button
                key={toDateOnly(day)}
                appearance={isSelected || isToday ? undefined : isSameMonth(day, monthStart) ? 'toolbar' : 'link'}
                aria-label={dateFormatters.fullDate(day)}
                aria-current={isToday ? 'date' : undefined}
                aria-pressed={isSelected}
                disabled={disabled}
                disabledLook="dimmed"
                hitArea="always"
                onClick={() => chooseDate(day)}
                shape="pill"
                size="compact"
                type="button"
                variant={isSelected ? 'primary' : isToday ? 'secondary' : 'ghost'}
              >
                {dateFormatters.dayNumber(day)}
              </Button>
            )
          })}
        </div>
      </div>

      {value ? (
        <span className={styles.clearDate}>
          <Button
            disabled={disabled}
            disabledLook="dimmed"
            hitArea="always"
            onClick={() => onChange(null)}
            size="sm"
            tone="alert"
            type="button"
            variant="ghost"
          >
            {t('detail.clearDue')}
          </Button>
        </span>
      ) : null}
    </div>
  )
}
