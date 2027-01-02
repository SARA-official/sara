'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  PanelCard,
  StatTile,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  type PrimitiveTone,
} from '@/design-system'
import {
  calendarAPI,
  type CalendarPreparedRefreshScope,
  type CalendarTriageStatus,
} from '@/lib/api/calendar'
import { LoadingRows, MetricGrid, OperationsPage, ops } from '../_parts/OperationsParts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatNumber(value: number | null | undefined): string {
  return new Intl.NumberFormat().format(value ?? 0)
}

function formatDate(value: string | null | undefined): string {
  if (!value) return 'Never'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Unknown'
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function formatDuration(value: number | null | undefined): string {
  if (!value) return '-'
  if (value < 1000) return `${value}ms`
  return `${(value / 1000).toFixed(1)}s`
}

function Metrics({
  items,
}: {
  items: Array<{ label: string; value: string | number; tone?: PrimitiveTone }>
}) {
  return (
    <MetricGrid>
      {items.map((item) => (
        <StatTile
          size="sm"
          key={item.label}
          label={item.label}
          value={item.value}
          tone={item.tone}
        />
      ))}
    </MetricGrid>
  )
}

export default function CalendarTriageSettingsPage() {
  const [status, setStatus] = useState<CalendarTriageStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshingScope, setRefreshingScope] = useState<CalendarPreparedRefreshScope | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const next = await calendarAPI.getCalendarTriageStatus()
      setStatus(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load calendar triage status')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const refresh = async (scope: CalendarPreparedRefreshScope) => {
    setRefreshingScope(scope)
    setError(null)
    try {
      await calendarAPI.refreshCalendarPreparedSemantics(scope)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh calendar triage data')
    } finally {
      setRefreshingScope(null)
    }
  }

  const coverageItems = useMemo(() => {
    const coverage = status?.coverage
    return [
      { label: 'Future events', value: formatNumber(coverage?.future_events) },
      {
        label: 'Enriched future',
        value: formatNumber(coverage?.future_enriched_events),
        tone: 'success' as const,
      },
      {
        label: 'Missing future',
        value: formatNumber(coverage?.future_missing_events),
        tone: coverage?.future_missing_events ? ('warning' as const) : ('neutral' as const),
      },
      { label: 'Stale rows', value: formatNumber(coverage?.stale_events) },
    ]
  }, [status])

  return (
    <OperationsPage
      title="Calendar Triage"
      description="Prepared calendar enrichment coverage, recurrence reuse, noise handling, and refresh state."
    >
      {error ? (
        <Alert tone="danger" icon="status.danger" description={`Calendar triage: ${error}`} />
      ) : null}

      {loading && !status ? (
        <LoadingRows label="Loading calendar triage status." rows={6} />
      ) : (
        <>
          <PanelCard title="Coverage" icon="navigation.calendar">
            <Metrics items={coverageItems} />
          </PanelCard>

          <PanelCard title="Recurrence" icon="status.recurring">
            <Metrics
              items={[
                { label: 'Future series', value: formatNumber(status?.recurrence.future_series) },
                {
                  label: 'Recurring occurrences',
                  value: formatNumber(status?.recurrence.future_recurring_occurrences),
                },
                {
                  label: 'Inherited occurrences',
                  value: formatNumber(status?.recurrence.inherited_occurrences),
                  tone: 'success',
                },
                {
                  label: 'Missing series',
                  value: formatNumber(status?.recurrence.missing_series),
                  tone: status?.recurrence.missing_series ? 'warning' : 'neutral',
                },
              ]}
            />
            <p className={ops.text}>
              Largest series: {formatNumber(status?.recurrence.largest_series_occurrence_count)}{' '}
              occurrences
            </p>
          </PanelCard>

          <PanelCard title="Noise" icon="action.filter">
            <Metrics
              items={[
                {
                  label: 'Subscription noise',
                  value: formatNumber(status?.noise.subscription_noise_rows),
                },
                {
                  label: 'Holiday rows',
                  value: formatNumber(status?.noise.holiday_calendar_rows),
                },
                {
                  label: 'Week-number rows',
                  value: formatNumber(status?.noise.week_number_rows),
                },
              ]}
            />
          </PanelCard>

          <PanelCard title="Quality" icon="status.success">
            <Metrics
              items={[
                {
                  label: 'Detail required',
                  value: formatNumber(status?.quality.detail_required_rows),
                },
                {
                  label: 'Safe overview',
                  value: formatNumber(status?.quality.safe_overview_rows),
                  tone: 'success',
                },
                {
                  label: 'Low confidence',
                  value: formatNumber(status?.quality.low_confidence_rows),
                  tone: status?.quality.low_confidence_rows ? 'warning' : 'neutral',
                },
                {
                  label: 'Avg confidence',
                  value: status?.quality.average_confidence_score.toFixed(2) ?? '0.00',
                },
              ]}
            />
            <div className={ops.facts} data-columns="4">
              <div>
                Contacts inferred: {formatNumber(status?.quality.rows_with_inferred_persons)}
              </div>
              <div>
                Companies inferred: {formatNumber(status?.quality.rows_with_inferred_companies)}
              </div>
              <div>Topics inferred: {formatNumber(status?.quality.rows_with_inferred_topics)}</div>
              <div>
                Semantic matches: {formatNumber(status?.quality.rows_with_semantic_matches)}
              </div>
            </div>
          </PanelCard>

          <PanelCard title="Runtime" icon="navigation.runtime">
            <div className={ops.facts}>
              <div>Method: {status?.runtime.enrichment_method ?? 'unknown'}</div>
              <div>
                Model-backed: {status?.runtime.model_backed_enabled ? 'enabled' : 'disabled'}
              </div>
              <div>Resolved model: {status?.runtime.default_model ?? 'deterministic only'}</div>
              <div>
                Series refresh: {status?.runtime.recurring_series_refresh_policy ?? 'monthly'}
              </div>
              <div>
                Noise shallow:{' '}
                {status?.runtime.subscription_noise_shallow_enabled ? 'enabled' : 'disabled'}
              </div>
              <div>Last run: {formatDate(status?.runtime.last_run_at)}</div>
            </div>
          </PanelCard>

          <PanelCard title="Refresh" icon="action.refresh">
            <div className={ops.row}>
              {[
                ['all_future', 'Refresh all future'],
                ['recurring_series', 'Refresh recurring series'],
                ['stale', 'Refresh stale only'],
                ['subscription_noise', 'Refresh subscription noise'],
              ].map(([scope, label]) => (
                <Button
                  key={scope}
                  type="button"
                  variant="neutral"
                  size="sm"
                  leadingIcon="action.refresh"
                  disabled={Boolean(refreshingScope)}
                  loading={refreshingScope === scope}
                  onClick={() => refresh(scope as CalendarPreparedRefreshScope)}
                >
                  {refreshingScope === scope ? 'Running' : label}
                </Button>
              ))}
            </div>
          </PanelCard>

          <PanelCard title="Recent Runs" icon="navigation.history">
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Scope</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Events</TableHead>
                  <TableHead>Series</TableHead>
                  <TableHead>Inherited</TableHead>
                  <TableHead>Noise</TableHead>
                  <TableHead>Duration</TableHead>
                  <TableHead>Started</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody
                emptyColumnCount={8}
                emptyState={{ state: 'empty', title: 'No runs recorded yet.', description: null }}
              >
                {(status?.recent_runs ?? []).map((run) => (
                  <TableRow key={run.id}>
                    <TableCell className={ops.nowrap}>{run.scope}</TableCell>
                    <TableCell className={ops.nowrap}>{run.status}</TableCell>
                    <TableCell className={ops.nowrap}>
                      {formatNumber(run.processed_events)}
                    </TableCell>
                    <TableCell className={ops.nowrap}>
                      {formatNumber(run.processed_series)}
                    </TableCell>
                    <TableCell className={ops.nowrap}>
                      {formatNumber(run.inherited_occurrences)}
                    </TableCell>
                    <TableCell className={ops.nowrap}>
                      {formatNumber(run.shallow_noise_rows)}
                    </TableCell>
                    <TableCell className={ops.nowrap}>{formatDuration(run.duration_ms)}</TableCell>
                    <TableCell className={ops.nowrap}>{formatDate(run.started_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </PanelCard>
        </>
      )}
    </OperationsPage>
  )
}
