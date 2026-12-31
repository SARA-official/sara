import type { CSSProperties, ReactNode } from 'react'

import { layoutLanes } from '@/lib/calendar/grid-math'
import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './DayTimeline.module.css'

export interface DayTimelineEvent {
  id: string
  label: string
  /** Minutes since midnight. */
  start: number
  end: number
  done?: boolean
  /** `declined`: light grey and struck through. `open`: unanswered invite. */
  tone?: 'declined' | 'open'
  /** Small tag after the label (for example "offen"). */
  tag?: string
  /** Leading mark (for example the provider logo). */
  lead?: ReactNode
  /** Full text on hover (for example the account). */
  title?: string
}

export interface DayTimelineFreeSlot {
  start: number
  end: number
  title: string
  hint: string
}

export interface DayTimelineProps extends BasePrimitiveProps {
  /** Visible window, minutes since midnight. */
  from: number
  to: number
  /** Minutes since midnight of the "now" line. */
  now: number
  nowLabel: string
  events: readonly DayTimelineEvent[]
  freeSlot?: DayTimelineFreeSlot
  /** Formats minutes since midnight as a clock label in the user's locale. */
  formatTime: (minutes: number) => string
}

function pct(value: number, from: number, to: number): string {
  return `${(Math.min(Math.max(value, from), to) - from) / (to - from) * 100}%`
}

/** One day as an hour grid with events, the current time and a free stretch. */
export function DayTimeline({ from, to, now, nowLabel, events, freeSlot, formatTime, className, 'data-testid': testId }: DayTimelineProps) {
  const placed = layoutLanes(events.map(item => ({ item, top: item.start, height: item.end - item.start })))
  const hours: number[] = []
  const step = to - from > 12 * 60 ? 180 : 120
  for (let minute = Math.ceil(from / 60) * 60; minute <= to; minute += step) hours.push(minute)
  const box = (start: number, end: number): CSSProperties => ({
    insetBlockStart: pct(start, from, to),
    blockSize: `calc(${pct(end, from, to)} - ${pct(start, from, to)})`,
  })
  return (
    <div data-testid={testId} className={cn(styles.root, className)} style={{ '--day-hours': (to - from) / 60 + 1 } as CSSProperties}>
      <ol className={styles.hours} aria-hidden="true">
        {hours.map((minute) => (
          <li key={minute} className={styles.hour} style={{ insetBlockStart: pct(minute, from, to) }}>
            {formatTime(minute)}
          </li>
        ))}
      </ol>
      <div className={styles.lane}>
        {placed.map(({ item: event, lane, lanes, span }) => (
          <div key={event.id} className={cn(styles.event, event.done && styles.done, event.tone === 'declined' && styles.declined)} data-tone={event.tone} title={event.title} style={{
            ...box(event.start, event.end),
            ...(lanes > 1 && {
              insetInlineStart: `calc(${lane / lanes * 100}% + var(--sara-space-1))`,
              insetInlineEnd: `calc(${(lanes - lane - span) / lanes * 100}% + var(--sara-space-1))`,
            }),
          }}>
            {event.done ? <SaraIcon name="action.approve" size="xs" decorative /> : null}
            {event.lead ? <span className={styles.eventLead}>{event.lead}</span> : null}
            <span className={styles.eventLabel}>{event.label}</span>
            {event.tag ? <span className={styles.eventTag}>{event.tag}</span> : null}
          </div>
        ))}
        {freeSlot ? (
          <div className={styles.free} style={box(freeSlot.start, freeSlot.end)}>
            <span className={styles.freeTitle}>{freeSlot.title}</span>
            <span className={styles.freeHint}>{freeSlot.hint}</span>
          </div>
        ) : null}
        <div className={styles.now} data-edge={now - from < 40 ? 'start' : undefined} style={{ insetBlockStart: pct(now, from, to) }}>
          <span className={styles.nowLabel}>{nowLabel}</span>
        </div>
      </div>
    </div>
  )
}
