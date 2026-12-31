'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Skeleton,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'

import {
  getAIUsageTokenCounts,
  type AIUsageTokenCountsView,
  type AIUsageTokenPeriod,
  type AIUsageTokenPeriodCounts,
} from '@/lib/api/ai-usage-accounting'
import { formatInteger, formatMicros, formatUtcDateTime } from './format'

import { UsageCard } from './UsageCard'
import styles from './usage.module.css'

type ReadState = 'loading' | 'ready' | 'failed'

const PERIODS: AIUsageTokenPeriod[] = ['today', 'days_7', 'days_30']
const TOKEN_COLUMNS = [
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'total_tokens',
] as const

export interface AIUsageTokenCountsProps {
  /** Changes when the surrounding report is refreshed, so both show the same moment. */
  refreshVersion?: number
  loadCounts?: typeof getAIUsageTokenCounts
}

export function AIUsageTokenCounts({
  refreshVersion = 0,
  loadCounts = getAIUsageTokenCounts,
}: AIUsageTokenCountsProps) {
  const t = useTranslations('settings.workspacePage.aiUsage.tokenCounts')
  const locale = useLocale()
  const [state, setState] = useState<ReadState>('loading')
  const [view, setView] = useState<AIUsageTokenCountsView | null>(null)
  const [readError, setReadError] = useState<string | null>(null)

  const read = useCallback(
    async (signal?: AbortSignal) => {
      setState('loading')
      setReadError(null)
      try {
        setView(await loadCounts(signal))
        setState('ready')
      } catch (error) {
        if (signal?.aborted) return
        // A failed read shows no numbers at all rather than stale or assumed ones.
        setView(null)
        setReadError(error instanceof Error ? error.message : '')
        setState('failed')
      }
    },
    [loadCounts]
  )

  useEffect(() => {
    const controller = new AbortController()
    void read(controller.signal)
    return () => controller.abort()
  }, [read, refreshVersion])

  /** Unknown is "?", a measured zero is left empty, everything else is the number. */
  const tokenCell = (counts: AIUsageTokenPeriodCounts, column: (typeof TOKEN_COLUMNS)[number]) => {
    if (counts.calls_counted === 0) return '?'
    const value = counts[column]
    return value === '0' ? '' : formatInteger(value, locale, '?')
  }

  const costCell = (counts: AIUsageTokenPeriodCounts, planCovered: boolean) => {
    if (planCovered)
      return (
        <Badge size="xs" icon={false}>
          {t('planCovered')}
        </Badge>
      )
    if (counts.calls_cost_known === 0) return '?'
    const amount = formatMicros(counts.known_cost_micros, 'USD', locale, '?')
    if (counts.calls_cost_known < counts.calls) {
      return (
        <>
          {amount} + ?
          <span className={styles.metaBlock}>
            {t('costPartlyUnknown', { count: counts.calls - counts.calls_cost_known })}
          </span>
        </>
      )
    }
    return counts.known_cost_micros === '0' ? '' : amount
  }

  const rows =
    view?.models.flatMap((model) =>
      PERIODS.flatMap((period) => {
        const counts = model.periods[period]
        return counts && counts.calls > 0 ? [{ model, period, counts }] : []
      })
    ) ?? []

  return (
    <UsageCard title={t('title')} icon="field.number" description={t('description')}>
      {state === 'loading' ? (
        <div className={styles.stack} role="status" aria-label={t('loading')}>
          {[0, 1, 2, 3].map((row) => (
            <Skeleton key={row} size="md" />
          ))}
        </div>
      ) : state === 'failed' || !view ? (
        <Alert
          tone="danger"
          icon="status.error"
          title={t('readFailed')}
          description={readError || undefined}
        >
          <div className={styles.alertAction}>
            <Button variant="neutral" size="sm" onClick={() => void read()}>
              {t('retry')}
            </Button>
          </div>
        </Alert>
      ) : rows.length === 0 ? (
        <StateNotice kind="empty" message={t('empty')} />
      ) : (
        <>
          <Table density="compact">
            <TableHeader>
              <TableRow>
                <TableHead className={styles.colName}>{t('columns.model')}</TableHead>
                <TableHead className={styles.colDate}>{t('columns.period')}</TableHead>
                <TableHead numeric>{t('columns.calls')}</TableHead>
                <TableHead numeric>{t('columns.input')}</TableHead>
                <TableHead numeric>{t('columns.cachedInput')}</TableHead>
                <TableHead numeric>{t('columns.output')}</TableHead>
                <TableHead numeric>{t('columns.reasoning')}</TableHead>
                <TableHead numeric>{t('columns.total')}</TableHead>
                <TableHead numeric className={styles.colDate}>
                  {t('columns.cost')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(({ model, period, counts }) => (
                <TableRow key={`${model.provider}:${model.model}:${period}`}>
                  <TableCell>
                    <p className={styles.strong}>{model.model}</p>
                    <p className={styles.meta}>{model.provider}</p>
                  </TableCell>
                  <TableCell>{t(`periods.${period}`)}</TableCell>
                  <TableCell numeric>
                    {formatInteger(counts.calls, locale, '?')}
                    {counts.calls_counted < counts.calls ? (
                      <span className={styles.metaBlock}>
                        {t('callsUncounted', {
                          count: counts.calls - counts.calls_counted,
                        })}
                      </span>
                    ) : null}
                  </TableCell>
                  {TOKEN_COLUMNS.map((column) => (
                    <TableCell numeric key={column}>
                      {tokenCell(counts, column)}
                    </TableCell>
                  ))}
                  <TableCell numeric>{costCell(counts, model.plan_covered)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className={styles.meta}>
            {t('legend', {
              today: formatUtcDateTime(view.period_from.today, locale),
              days7: formatUtcDateTime(view.period_from.days_7, locale),
              days30: formatUtcDateTime(view.period_from.days_30, locale),
              readAt: formatUtcDateTime(view.read_at, locale),
            })}
          </p>
          {view.control_plane_calls_30d > 0 ? (
            <p className={styles.meta}>
              {t('controlPlane', { count: view.control_plane_calls_30d })}
            </p>
          ) : null}
        </>
      )}
    </UsageCard>
  )
}
