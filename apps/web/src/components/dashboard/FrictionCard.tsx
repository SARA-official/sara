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

interface FrictionDay {
  metricDate: string
  blocked: number
  postponed: number
  reopened: number
  suggestionsRejected: number
  permissionsDenied: number
  toolFailures: number
  total: number
}

function toFrictionDay(metric: DailyUserMetric): FrictionDay {
  const blocked = metric.task_blocked_count
  const postponed = metric.task_postponed_count
  const reopened = metric.task_reopened_count
  const suggestionsRejected = metric.sara_suggestion_rejected_count
  const permissionsDenied = metric.permission_denied_count
  const toolFailures = metric.tool_execution_failed_count
  return {
    metricDate: metric.metric_date,
    blocked,
    postponed,
    reopened,
    suggestionsRejected,
    permissionsDenied,
    toolFailures,
    total: blocked + postponed + reopened + suggestionsRejected + permissionsDenied + toolFailures,
  }
}

function formatDay(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

export function FrictionCard() {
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
    queryKey: ['friction-daily-metrics', from, to, timezone],
    queryFn: () => getDailyActivityMetrics({ from, to, timezone }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const days = (metricsQuery.data ?? []).map(toFrictionDay)
  const latest = days[0]

  return (
    <PanelCard
      size="lg"
      title="Friction"
      description={<>Where work is getting stuck, over the last {DAYS_IN_RANGE} days.</>}
    >
      <div className={styles.stack}>
        {metricsQuery.isLoading ? (
          <div className={styles.stack} role="status" aria-label="Friction">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton size="lg" key={index} />
            ))}
          </div>
        ) : metricsQuery.error ? (
          <Alert tone="danger">
            <AlertDescription>Friction signals could not be loaded.</AlertDescription>
          </Alert>
        ) : days.length === 0 ? (
          <StateNotice kind="empty" message="No friction signals recorded yet." />
        ) : (
          <>
            {latest ? (
              <div className={styles.kpis}>
                <StatTile
                  appearance="plain"
                  size="sm"
                  label="Blocked tasks"
                  value={latest.blocked}
                />
                <StatTile
                  appearance="plain"
                  size="sm"
                  label="Postponed tasks"
                  value={latest.postponed}
                />
                <StatTile
                  appearance="plain"
                  size="sm"
                  label="Reopened tasks"
                  value={latest.reopened}
                />
              </div>
            ) : null}
            <div className={styles.rows}>
              {days.map((day) => (
                <div key={day.metricDate} className={styles.row}>
                  <span className={styles.truncate}>{formatDay(day.metricDate)}</span>
                  <div className={styles.inline}>
                    <span>{day.total} friction events</span>
                    <Badge
                      size="xs"
                      tone={day.blocked > 0 ? 'danger' : 'neutral'}
                      icon={day.blocked > 0 ? 'status.danger' : false}
                    >
                      {day.blocked} blocked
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
