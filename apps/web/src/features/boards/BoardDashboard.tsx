'use client'

import type { BoardQueryMetricsSection } from '@sara/contracts'
import { useLocale, useTranslations } from 'next-intl'

import { StatTile } from '@/design-system'
import { formatCivilDate, isCivilDate } from '@/lib/boards/date-view/dateMath'
import styles from './calendar/BoardDateView.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export interface BoardDashboardProps {
  readonly metrics?: BoardQueryMetricsSection
  readonly fieldType: 'date' | 'datetime'
  readonly timeZone: string
}

function bucketLabel(
  key: string | null,
  fieldType: 'date' | 'datetime',
  locale: string,
  timeZone: string,
  emptyLabel: string
): string {
  if (key === null) return emptyLabel
  if (fieldType === 'date' && isCivilDate(key)) {
    return formatCivilDate(key, locale, { dateStyle: 'medium' })
  }

  const instant = new Date(key)
  if (Number.isNaN(instant.valueOf())) return key
  if (fieldType === 'datetime') return formatDisplayStamp(locale, instant, timeZone, { style: STAMP.medium, plain: true })
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone }).format(instant)
}

function metricValue(
  result: BoardQueryMetricsSection['global']['results'][number],
  unavailableLabel: string
): string {
  if (result.state === 'unavailable') return unavailableLabel
  return result.value ?? '—'
}

/** Displays only values disclosed by the existing Board Query aggregate result. */
export function BoardDashboard({ metrics, fieldType, timeZone }: BoardDashboardProps) {
  const locale = useLocale()
  const t = useTranslations('boards.dateView')
  if (!metrics) return null

  const descriptors = metrics.descriptors ?? []
  const globalResults = metrics.global?.results ?? []
  const groups = metrics.groups ?? []
  if (globalResults.length === 0 && groups.length === 0) return null

  return (
    <section
      aria-label={t('metrics')}
      className={styles.dashboard}
      data-testid="board-dashboard"
    >
      {globalResults.length > 0 ? (
        <div className={styles.metrics}>
          {globalResults.map((result) => {
            const descriptor = descriptors.find((candidate) => candidate.key === result.key)
            const label =
              result.key === 'date_view_total' && !descriptor?.field
                ? t('totalMetric')
                : (descriptor?.field?.name ?? result.key)
            return (
              <StatTile
                key={result.key}
                size="sm"
                label={label}
                value={metricValue(result, t('metricState.unavailable'))}
                {...{ 'data-metric-key': result.key, 'data-metric-state': result.state }}
              />
            )
          })}
        </div>
      ) : null}

      {groups.length > 0 ? (
        <ul
          aria-label={t('metrics')}
          className={styles.buckets}
        >
          {groups.map((group, index) => (
            <li
              key={`${group.key ?? 'empty'}:${index}`}
              className={styles.bucket}
              data-time-bucket={group.key ?? 'unscheduled'}
            >
              <span>
                {bucketLabel(group.key, fieldType, locale, timeZone, t('unscheduled'))}
              </span>
              <span>{group.population_count}</span>
            </li>
          ))}
          {metrics.groups_has_more ? (
            <li className={styles.note}>{t('more')}</li>
          ) : null}
        </ul>
      ) : null}
    </section>
  )
}
