'use client'

import { useEffect, useId, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Card, ListRow, cn } from '@/design-system'
import {
  AIUsageAccountingRequestError,
  getAIUsageAccountingReport,
  type AIBudgetObservationStatus,
} from '@/lib/api/ai-usage-accounting'
import type { ProcessCatalogEntry } from '@/lib/api/process-catalog'
import { AdjustMarker, Field, executorText, triggerText } from './ProcessCard'
import styles from './processes.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const UNKNOWN = '?'
const NOT_APPLICABLE = '–'
const BUDGET_KEY = 'ai-cost-total'

type Load =
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'error' }
  | {
      kind: 'ready'
      day: AIBudgetObservationStatus | null
      month: AIBudgetObservationStatus | null
    }

function hasUnknown(budget: AIBudgetObservationStatus): boolean {
  return (
    budget.unknown_attempt_count > 0 ||
    budget.unknown_liability_count > 0 ||
    budget.liability_quality !== 'complete'
  )
}

/**
 * The workspace's AI cost limit as one entry of the processes list. Every figure comes from the
 * usage accounting report the workspace settings panel reads (`GET /api/usage/ai`); nothing is
 * recomputed here. An amount that is only partly known is shown as the known part plus a question
 * mark, never as one exact number.
 */
export function CostLimitCard({ entry }: { entry: ProcessCatalogEntry }) {
  const t = useTranslations('settings.processesPage')
  const locale = useLocale()
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [open, setOpen] = useState(false)
  const detailId = useId()

  useEffect(() => {
    const controller = new AbortController()
    const to = new Date()
    const from = new Date(to.getTime() - 24 * 60 * 60 * 1000)
    getAIUsageAccountingReport(
      'tenant',
      { from: from.toISOString(), to: to.toISOString(), bucket: 'day', unmatchedLimit: 1 },
      controller.signal
    )
      .then((report) => {
        const budgets = report.budget_observation.statuses.filter(
          (status) => status.budget_key === BUDGET_KEY
        )
        setLoad({
          kind: 'ready',
          day: budgets.find((status) => status.period_kind === 'day') ?? null,
          month: budgets.find((status) => status.period_kind === 'month') ?? null,
        })
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setLoad({
          kind:
            error instanceof AIUsageAccountingRequestError && error.status === 403
              ? 'forbidden'
              : 'error',
        })
      })
    return () => controller.abort()
  }, [])

  const money = (micros: string, currency: string): string => {
    const value = Number(micros) / 1_000_000
    if (!Number.isFinite(value)) return UNKNOWN
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value)
  }
  const used = (budget: AIBudgetObservationStatus): string => {
    const known = money(budget.known_amount_micros, budget.currency)
    return hasUnknown(budget) ? `${known} + ${UNKNOWN}` : known
  }
  const committed = (budget: AIBudgetObservationStatus): string => {
    const known = money(budget.known_liability_amount_micros, budget.currency)
    return budget.liability_quality === 'complete' ? known : `${known} + ${UNKNOWN}`
  }
  const usedOfLimit = (budget: AIBudgetObservationStatus | null): string =>
    budget
      ? t('costLimit.usedOfLimit', {
          used: used(budget),
          limit: money(budget.limit_micros, budget.currency),
        })
      : UNKNOWN
  const percent = (bps: number): string =>
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
      bps / 10_000
    )
  const period = (budget: AIBudgetObservationStatus): string => {
    return t('costLimit.period', {
      from: formatDisplayStamp(locale, budget.period_from, undefined, { style: STAMP.medium, plain: true }),
      until: formatDisplayStamp(locale, budget.period_until, undefined, { style: STAMP.medium, plain: true }),
    })
  }

  const ready = load.kind === 'ready' ? load : null
  const lead = ready ? (ready.day ?? ready.month) : null
  const mode = lead?.mode ?? null
  const subline = ready
    ? lead
      ? t('costLimit.summary', { day: usedOfLimit(ready.day), month: usedOfLimit(ready.month) })
      : t('costLimit.missing')
    : t(`costLimit.${load.kind}`)

  const editHint = (budget: AIBudgetObservationStatus | null) =>
    budget?.policy_scope === 'tenant' &&
    budget.currency === 'USD' &&
    budget.period_timezone === 'UTC' ? (
      <Link href="/settings/workspace#ai-budget-policy">
        {t('costLimit.editInWorkspace')}
      </Link>
    ) : budget ? (
      <span>{t('costLimit.notAdjustable')}</span>
    ) : null

  const limitField = (
    label: string,
    usedLabel: string,
    utilisationLabel: string,
    budget: AIBudgetObservationStatus | null
  ) => (
    <>
      <Field
        label={label}
        value={
          budget ? (
            <>
              {money(budget.limit_micros, budget.currency)} <code>{period(budget)}</code>
            </>
          ) : (
            UNKNOWN
          )
        }
      >
        {editHint(budget)}
      </Field>
      <Field label={usedLabel} value={budget ? used(budget) : UNKNOWN} />
      <Field
        label={utilisationLabel}
        value={
          budget
            ? t('costLimit.utilisationKnown', { percent: percent(budget.utilization_bps) })
            : UNKNOWN
        }
      />
    </>
  )

  return (
    <div data-process-row={entry.id}>
      <ListRow
        divider="none"
        density="compact"
        expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={styles.columns}>
          <span className={styles.nameBlock}>
            <span className={styles.name}>{t('costLimit.name')}</span>
            <span className={styles.subline}>{subline}</span>
          </span>
          <span
            className={cn(styles.cell, styles.state)}
            data-state={mode === 'enforce' ? 'on' : ''}
            data-empty={mode === null}
          >
            {mode ? t(`costLimit.state.${mode}`) : UNKNOWN}
          </span>
          <span className={cn(styles.cell, styles.optional)}>{triggerText(t, entry, false)}</span>
          <span className={cn(styles.cell, styles.optional)}>{executorText(t, entry)}</span>
          <span className={cn(styles.cell, styles.optional)}>{NOT_APPLICABLE}</span>
          <span className={cn(styles.cell, styles.optional)}>{NOT_APPLICABLE}</span>
        </span>
      </ListRow>
      <div id={detailId} hidden={!open}>
        {open ? (
          <Card size="sm" className={styles.detail} data-process-detail={entry.id}>
            <Field label={t('fields.purpose')} value={t('costLimit.purpose')} />
            <Field
              label={t('costLimit.fields.mode')}
              value={
                lead ? (
                  <>
                    {t(`costLimit.mode.${lead.mode}`)}{' '}
                    <code>{t(`costLimit.scope.${lead.policy_scope}`)}</code>
                  </>
                ) : (
                  UNKNOWN
                )
              }
            >
              {editHint(lead)}
            </Field>
            {limitField(
              t('costLimit.fields.dayLimit'),
              t('costLimit.fields.dayUsed'),
              t('costLimit.fields.dayUtilisation'),
              ready?.day ?? null
            )}
            {limitField(
              t('costLimit.fields.monthLimit'),
              t('costLimit.fields.monthUsed'),
              t('costLimit.fields.monthUtilisation'),
              ready?.month ?? null
            )}
            <Field
              label={t('costLimit.fields.committed')}
              value={
                ready?.day && ready.month
                  ? t('costLimit.committedValue', {
                      day: committed(ready.day),
                      month: committed(ready.month),
                    })
                  : UNKNOWN
              }
            />
            <Field
              label={t('costLimit.fields.unknown')}
              value={
                ready?.day && ready.month
                  ? hasUnknown(ready.day) || hasUnknown(ready.month)
                    ? t('costLimit.unknownValue', {
                        dayAttempts: ready.day.unknown_attempt_count,
                        dayReservations: ready.day.unknown_liability_count,
                        monthAttempts: ready.month.unknown_attempt_count,
                        monthReservations: ready.month.unknown_liability_count,
                      })
                    : t('costLimit.unknownNone')
                  : UNKNOWN
              }
            />
            <Field
              label={t('costLimit.fields.warning')}
              value={lead ? percent(lead.warning_threshold_bps) : UNKNOWN}
            >
              {editHint(lead)}
            </Field>
            <Field
              label={t('costLimit.fields.whenReached')}
              value={
                <>
                  {t('costLimit.whenReachedText')} {t('costLimit.whenReachedUser')}
                </>
              }
            >
              <span>{t('adjust.code')}</span>
            </Field>
            <Field label={t('fields.trigger')} value={triggerText(t, entry, true)}>
              <AdjustMarker adjust={entry.trigger.adjust} t={t} />
            </Field>
            <Field label={t('costLimit.fields.full')} value={NOT_APPLICABLE}>
              <AdjustMarker adjust={{ mode: 'link', href: '/settings/workspace' }} t={t} />
            </Field>
            <Field label={t('fields.definedIn')} value={<code>{entry.defined_in}</code>} />
          </Card>
        ) : null}
      </div>
    </div>
  )
}
