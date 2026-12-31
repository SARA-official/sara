'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'

import type { UiLocale } from '@sara/contracts/src/locale'

import { Button, Card, SaraIcon, SectionHeading } from '@/design-system'

import type { TodayResponse } from '@sara/contracts'
import type { TodayBriefWork } from '../contract/brief'

import { StandInfo } from './StandInfo'
import { readableWhen } from '../hygiene'
import styles from './ListCard.module.css'

const BUCKETS = ['running', 'since_last_visit'] as const
const bucketFor=(row:TodayBriefWork)=>row.status==='running'?'running':'since_last_visit'
const statusIcon=(status:TodayBriefWork['status'])=>status==='running'?'status.running':status==='completed'?'status.success':status==='failed'?'status.failed':status==='paused'?'status.paused':status==='needs_input'?'status.warning':'status.info'

/** "SARA at work": what runs in the background right now. */
export function WorkSection({ rows: all, id, bare = false, counts, pending = false, total, bucketTotals, onMore }: { rows: TodayBriefWork[]; id: string; bare?: boolean; pending?: boolean; counts?: NonNullable<TodayResponse['source_counts']>['workforce']; total?: number; bucketTotals?: { running: number; since_last_visit: number }; onMore?: () => Promise<void> }) {
  const t = useTranslations('today')
  const locale = useLocale() as UiLocale
  const rows = all.filter(row=>row.status==='running'||row.is_since_last_visit===true)
  const [expanded, setExpanded] = useState(false)
  const shownRows = expanded ? rows : rows.slice(0, 5)
  const totalRows = total ?? rows.length
  const hidden = totalRows - shownRows.length
  if (pending || rows.length === 0) return null
  const reasons = [
    t('stand.languageUnknown'),
    ...(counts && counts.excluded_count > 0 ? [t('stand.workExcluded', { count: counts.excluded_count })] : []),
    ...(counts && counts.provenance_unknown_count > 0 ? [t('stand.originUnknown', { count: counts.provenance_unknown_count })] : []),
  ].join(' · ')
  return (
    <section id={id} aria-label={t('work.title')} className={styles.section} data-bare={bare || undefined} data-today-section={bare ? undefined : 'work'}>
      {bare ? null : (
        <SectionHeading title={t('work.title')} aside={<>{totalRows > 0 ? totalRows : null}<StandInfo parts={['start_workforce']} note={reasons}>{counts?.earlier_count ? <Link href="/today-legacy">{t('work.bucket.earlier')} ({counts.earlier_count})</Link> : null}</StandInfo></>} description={t('work.description')} />
      )}
      {BUCKETS.map((bucket) => {
        const group = shownRows.filter((row) => bucketFor(row) === bucket)
        if (group.length === 0) return null
        return (
          <Card key={bucket} data-work-bucket={bucket}>
            <span className={styles.sub}>{t(`work.bucket.${bucket}`, { count: bucketTotals?.[bucket] ?? rows.filter((row) => bucketFor(row) === bucket).length })}</span>
            {group.map((row) => (
              <div key={row.id} className={styles.row}>
                <span className={`${styles.lead} ${row.status==='failed'?styles.failed:''} ${bucket === 'running' ? styles.spin : ''}`} data-work-status={row.status}>
                  <SaraIcon name={statusIcon(row.status)} size="sm" {...(row.status==='failed'?{label:t('work.failed')}:{decorative:true as const})} />
                </span>
                <span className={styles.body}>
                  <span className={styles.text}>{row.line}</span>
                </span>
                <span className={styles.when}>{readableWhen(row.since, locale)}</span>
              </div>
            ))}
          </Card>
        )
      })}
      {hidden > 0 || expanded ? (
        <Button size="sm" variant="ghost" appearance="link" flush className={styles.more} onClick={() => { if (rows.length < totalRows && onMore) { setExpanded(true); void onMore() } else setExpanded(value => !value) }}>
          {hidden > 0 ? t('showMore', { count: hidden }) : t('showLess')}
        </Button>
      ) : null}
    </section>
  )
}
