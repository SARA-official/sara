'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import type { UiLocale } from '@sara/contracts/src/locale'
import { Button, Card, SectionHeading } from '@/design-system'
import { formatDisplayDate } from '@/i18n/formats'

import type { TodayBriefPage } from '../contract/brief'
import { formatStamp } from '../format'

import { StandInfo } from './StandInfo'
import styles from './ListCard.module.css'

type Absence = NonNullable<TodayBriefPage['absence']>
type Entry = Absence['other_entries'][number]

/**
 * "Since you were away": shown only when the server says the last recorded visit is more than 24 hours
 * back. Per day: the entries the server marked as top, the rest behind one button; older, future and
 * undated facts sit in a last group. Every entry is kept; the page never invents a date. Why the list
 * may be incomplete (and when you were last here) is told only in the (i).
 */
export function AbsenceBlock({ absence, id }: { absence: Absence; id: string }) {
  const t = useTranslations('today.absence')
  const tSections = useTranslations('today')
  const locale = useLocale() as UiLocale
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  if (!absence.show || absence.entry_count === 0) return null

  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const sectionLabel = (section: string) => (tSections.has(`sections.${section}.title`) ? tSections(`sections.${section}.title`) : section)
  const notes = [
    absence.last_visit_at ? t('lastVisit', { time: formatStamp(absence.last_visit_at, locale), days: absence.days_since ?? 0 }) : t('lastVisitUnknown'),
    ...(absence.complete ? [] : [t('incomplete')]),
    ...absence.limitations.map((limit) => {
      const source = limit.startsWith('INVENTORY_NOT_COMPLETE:') ? limit.slice('INVENTORY_NOT_COMPLETE:'.length) : null
      return source ? t('inventoryNotComplete', { source }) : limit
    }),
  ]

  const row = (entry: Entry) => {
    const when = entry.occurrences ? t('series', { count: entry.occurrences.count, first: formatStamp(entry.occurrences.first, locale),
      last: formatStamp(entry.occurrences.last, locale) }) : entry.at ? formatStamp(entry.at, locale) : ''
    const sub = [sectionLabel(entry.section), when, entry.deadline_label, entry.deadline_expired ? t('deadlineExpired') : '']
      .filter(Boolean)
      .join(' · ')
    return (
      <div key={entry.ref} className={styles.row}>
        <span className={styles.body}>
          <span className={styles.text}>{entry.href ? <Link href={entry.href}>{entry.title}</Link> : entry.title}</span>
          <span className={styles.sub}>{sub}</span>
        </span>
      </div>
    )
  }

  const group = (key: string, label: string, summary: string, entries: Entry[], top: ReadonlySet<string> | null) => {
    const shown = open.has(key) || !top ? entries : entries.filter((entry) => top.has(entry.ref))
    const hidden = entries.reduce((n, entry) => n + (entry.occurrences?.count ?? 1), 0) -
      shown.reduce((n, entry) => n + (entry.occurrences?.count ?? 1), 0)
    return (
      <Card key={key} data-absence-group={key}>
        <span className={styles.sub}>
          {label}
          {summary ? ` · ${summary}` : ''}
        </span>
        {shown.map(row)}
        {hidden > 0 || (top && open.has(key) && entries.length > top.size) ? (
          <div className={styles.row}>
            <Button size="xs" variant="ghost" aria-expanded={open.has(key)} onClick={() => toggle(key)}>
              {open.has(key) ? t('less') : t('more', { count: hidden })}
            </Button>
          </div>
        ) : null}
      </Card>
    )
  }

  return (
    <section id={id} aria-label={t('title')} className={styles.section}>
      <SectionHeading
        title={t('title')}
        aside={<>{absence.entry_count}<StandInfo parts={[]} note={notes.join(' · ')} /></>}
        description={t('description', { count: absence.days_since ?? 0 })}
      />
      {absence.days
        .filter((day) => day.entries.length > 0)
        .map((day) =>
          group(
            day.day,
            /^\d{4}-\d{2}-\d{2}$/.test(day.day) ? formatDisplayDate(locale, `${day.day}T12:00:00Z`, 'weekday') : day.day,
            Object.entries(day.counts)
              .filter(([, value]) => value > 0)
              .map(([section, value]) => `${value} ${sectionLabel(section)}`)
              .join(' · '),
            day.entries,
            new Set(day.top_refs.map((ref) => ref.ref))
          )
        )}
      {absence.other_entries.length > 0 ? group('other', t('other'), '', absence.other_entries, null) : null}
    </section>
  )
}
