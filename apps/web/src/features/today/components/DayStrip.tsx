'use client'

import { useTranslations } from 'next-intl'

import { Badge, Button } from '@/design-system'

import type { TodayBriefDay } from '../contract/brief'
import { accountText, eventMeta, statusTag } from '../event-source'

import { ProviderMark } from './ProviderMark'

import styles from './DayStrip.module.css'

const pct = (value: number, from: number, to: number) =>
  `${((Math.min(Math.max(value, from), to) - from) / (to - from)) * 100}%`

/** Phone version of the working-day axis, the clamped now marker and the day as a short list. */
export function DayStrip({
  day,
  formatTime,
  held = false,
  onHold,
}: {
  day: TodayBriefDay
  formatTime: (minutes: number) => string
  held?: boolean
  onHold?: () => void
}) {
  const t = useTranslations('today')
  const ticks: number[] = []
  const step = day.to - day.from > 12 * 60 ? 180 : 120
  for (let minute = Math.ceil(day.from / 60) * 60; minute <= day.to; minute += step) ticks.push(minute)
  const hour = (minute: number) => String(Math.floor(minute / 60)).padStart(2, '0')
  const box = (start: number, end: number) => ({
    insetInlineStart: pct(start, day.from, day.to),
    inlineSize: `calc(${pct(end, day.from, day.to)} - ${pct(start, day.from, day.to)})`,
  })
  const rows = [
    ...day.events.map((event) => ({ key: event.id, start: event.start, title: event.label, note: undefined, done: !!event.done, meta: eventMeta(event) })),
    ...(day.freeSlot
      ? [{ key: 'free', start: day.freeSlot.start, title: day.freeSlot.title, note: day.freeSlot.hint, done: false, meta: eventMeta(null) }]
      : []),
  ].sort((a, b) => a.start - b.start)

  return (
    <div className={styles.root}>
      <div className={styles.head} style={{ '--now': pct(day.now, day.from, day.to) } as React.CSSProperties}>
        <span className={styles.now}>{t('day.now', { time: formatTime(day.now) })}</span>
      </div>
      <div className={styles.strip} aria-hidden="true">
        <span className={styles.line} />
        {day.events.map((event) => (
          <span key={event.id} className={styles.block} style={box(event.start, event.end)} />
        ))}
        {day.freeSlot ? <span className={styles.free} style={box(day.freeSlot.start, day.freeSlot.end)} /> : null}
        <span className={styles.marker} style={{ insetInlineStart: pct(day.now, day.from, day.to) }} />
        {ticks.map((minute) => (
          <span
            key={minute}
            className={styles.tick}
            style={minute === day.to ? { insetInlineEnd: 0 } : { insetInlineStart: pct(minute, day.from, day.to) }}
          >
            {hour(minute)}
          </span>
        ))}
      </div>
      <ul className={styles.list}>
        {rows.map((row) => (
          <li key={row.key} className={styles.item} data-done={row.done || undefined} data-status={statusTag(row.meta.own_response_status) ?? undefined}>
            <span className={styles.time}>{formatTime(row.start)}</span>
            <span className={styles.body}>
              <span className={row.key === 'free' ? styles.title : `${styles.title} ${styles.eventTitle}`}>
                {row.title}
                {row.key === 'free' ? (
                  <Badge size="xs" tone="success">
                    {held ? t('day.held') : t('day.suggested')}
                  </Badge>
                ) : null}
              </span>
              {row.key !== 'free' && (row.meta.source?.provider || statusTag(row.meta.own_response_status)) ? (
                <span className={styles.origin}>
                  {row.meta.source?.provider ? <ProviderMark provider={row.meta.source.provider} /> : null}
                  {accountText(row.meta.source) ? <span className={styles.originAccount}>{accountText(row.meta.source)}</span> : null}
                  {statusTag(row.meta.own_response_status) ? <span>{t(`day.status.${statusTag(row.meta.own_response_status)}`)}</span> : null}
                </span>
              ) : null}
              {row.note ? (
                <span className={styles.note}>{held && row.key === 'free' ? t('day.heldNote', { time: formatTime(day.freeSlot?.end ?? day.to) }) : row.note}</span>
              ) : null}
              {row.key === 'free' && !held ? (
                <Button size="lg" compactPadding variant="secondary" className={styles.hold} onClick={onHold}>
                  {t('day.blockFocus')}
                </Button>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
