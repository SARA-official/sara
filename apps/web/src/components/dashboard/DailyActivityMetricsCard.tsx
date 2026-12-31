'use client'

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getDailyActivityMetrics, type DailyUserMetric } from '@/lib/api/activity-intelligence'
import {
  Alert,
  AlertDescription,
  Badge,
  PanelCard,
  Skeleton,
  StatTile,
  StateNotice,
} from '@/design-system'

import styles from './dashboard.module.css'

const DAYS_IN_RANGE = 7

function formatDurationMs(value: string | number | null | undefined): string {
  // `null` means the recorded-close coverage could not pair the events, so no duration was
  // measured. That is NOT zero minutes, and rendering it as `0m` states a measurement the system
  // does not have -- indistinguishable, from the outside, from a real zero. A measured zero stays
  // `0m`, because a measurement of nothing is still a measurement.
  if (value === null || value === undefined || value === '') return 'n/a'
  const ms = typeof value === 'string' ? Number(value) : value
  if (!Number.isFinite(ms) || ms < 0) return 'n/a'
  if (ms === 0) return '0m'
  const totalMinutes = Math.round(ms / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  if (minutes === 0) return `${hours}h`
  return `${hours}h ${minutes}m`
}

function formatDay(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

export function DailyActivityMetricsCard() {
  const { from, to } = useMemo(() => {
    const toDate = new Date()
    const fromDate = new Date(toDate)
    fromDate.setDate(fromDate.getDate() - (DAYS_IN_RANGE - 1))
    fromDate.setHours(0, 0, 0, 0)
    return { from: fromDate.toISOString(), to: toDate.toISOString() }
  }, [])

  const timezone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone
    } catch {
      return undefined
    }
  }, [])

  const metricsQuery = useQuery<DailyUserMetric[], Error>({
    queryKey: ['daily-activity-metrics', from, to, timezone],
    queryFn: () => getDailyActivityMetrics({ from, to, timezone }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const days = metricsQuery.data ?? []
  const latest = days[0]

  return (
    <PanelCard
      size="lg"
      title="Daily Activity"
      description={<>Your activity over the last {DAYS_IN_RANGE} days.</>}
    >
      <div className={styles.stack}>
        {metricsQuery.isLoading ? (
          <div className={styles.stack} role="status" aria-label="Daily Activity">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton size="lg" key={index} />
            ))}
          </div>
        ) : metricsQuery.error ? (
          <Alert tone="danger">
            <AlertDescription>Daily activity metrics could not be loaded.</AlertDescription>
          </Alert>
        ) : days.length === 0 ? (
          <StateNotice kind="empty" message="No activity recorded yet." />
        ) : (
          <>
            {latest ? (
              <div className={styles.kpis}>
                <StatTile
                  appearance="plain"
                  size="sm"
                  label="Active time"
                  value={formatDurationMs(latest.total_active_ms)}
                />
                <StatTile
                  appearance="plain"
                  size="sm"
                  label="Tasks completed"
                  value={latest.task_completed_count}
                />
                <StatTile
                  appearance="plain"
                  size="sm"
                  label="Suggestions accepted"
                  value={latest.sara_suggestion_accepted_count}
                />
              </div>
            ) : null}
            <div className={styles.rows}>
              {days.map((day) => (
                <div key={day.metric_date} className={styles.row}>
                  <span className={styles.truncate}>{formatDay(day.metric_date)}</span>
                  <div className={styles.inline}>
                    <span>{formatDurationMs(day.total_active_ms)} active</span>
                    <Badge size="xs" icon={false}>
                      {day.task_completed_count} tasks
                    </Badge>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </PanelCard>
  )
}
