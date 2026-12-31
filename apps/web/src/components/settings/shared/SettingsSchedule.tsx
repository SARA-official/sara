'use client'

import { Button, Input } from '@/design-system'

import styles from './SettingsControls.module.css'

/** Monday-first, as the day buttons show them. Values are JavaScript `getDay()` numbers. */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const

/** 2024-01-07 is a Sunday, so day `n` of `getDay()` is that date plus `n`. */
export function weekdayName(
  locale: string,
  day: number,
  width: 'narrow' | 'short' | 'long'
): string {
  return new Intl.DateTimeFormat(locale, { weekday: width, timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, 0, 7 + day))
  )
}

/**
 * "Mon–Fri" for a run of three or more consecutive days, otherwise "Mon, Wed". `null` for no day
 * and `'every'` for all seven, so the caller can use its own translated wording for both.
 */
export function describeWeekdays(locale: string, days: readonly number[]): string | 'every' | null {
  const selected = WEEKDAY_ORDER.filter((day) => days.includes(day))
  if (selected.length === 0) return null
  if (selected.length === 7) return 'every'
  const positions = selected.map((day) => WEEKDAY_ORDER.indexOf(day))
  const isRun =
    selected.length > 2 &&
    positions.every((position, index) => index === 0 || position === positions[index - 1] + 1)
  const short = (day: number) => weekdayName(locale, day, 'short')
  return isRun
    ? `${short(selected[0])}–${short(selected[selected.length - 1])}`
    : selected.map(short).join(', ')
}

/** Seven day buttons and a from–to time pair: working hours, quiet hours. */
export function DayTimeRange({
  locale,
  days,
  from,
  to,
  daysLabel,
  fromLabel,
  toLabel,
  separator,
  disabled,
  onDaysChange,
  onFromChange,
  onToChange,
}: {
  locale: string
  days: readonly number[]
  from: string
  to: string
  daysLabel: string
  fromLabel: string
  toLabel: string
  /** The word between the two times ("to"). */
  separator: string
  disabled?: boolean
  onDaysChange: (days: number[]) => void
  onFromChange: (value: string) => void
  onToChange: (value: string) => void
}) {
  return (
    <div className={styles.schedule}>
      <div role="group" aria-label={daysLabel} className={styles.days}>
        {WEEKDAY_ORDER.map((day) => {
          const selected = days.includes(day)
          return (
            <span key={day} className={styles.day}>
              <Button
                variant="neutral"
                tone="muted"
                size="sm"
                disabled={disabled}
                aria-pressed={selected}
                aria-label={weekdayName(locale, day, 'long')}
                title={weekdayName(locale, day, 'long')}
                onClick={() =>
                  onDaysChange(selected ? days.filter((item) => item !== day) : [...days, day])
                }
              >
                {weekdayName(locale, day, 'narrow')}
              </Button>
            </span>
          )
        })}
      </div>
      <span className={styles.times}>
        <Input
          type="time"
          size="sm"
          aria-label={fromLabel}
          value={from}
          disabled={disabled}
          onChange={(event) => onFromChange(event.target.value)}
        />
        <span className={styles.separator}>{separator}</span>
        <Input
          type="time"
          size="sm"
          aria-label={toLabel}
          value={to}
          disabled={disabled}
          onChange={(event) => onToChange(event.target.value)}
        />
      </span>
    </div>
  )
}
