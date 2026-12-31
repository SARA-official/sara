import { Progress, StatTile } from '@/design-system'
import { useLocale, useTranslations } from 'next-intl'

import type { AIUsageAccountingReport } from '@/lib/api/ai-usage-accounting'
import { QualityBadge } from './QualityBadge'
import {
  aggregateEffectiveCosts,
  costSourceDetails,
  formatCoverage,
  formatInteger,
  formatLag,
  formatMicros,
  formatTokens,
  formatUtcDateTime,
} from './format'

import { UsageCard } from './UsageCard'
import styles from './usage.module.css'

export function AIUsageSummary({ report }: { report: AIUsageAccountingReport }) {
  const t = useTranslations('settings.workspacePage.aiUsage')
  const locale = useLocale()
  const unknown = t('values.unknown')
  const tokenTotal = report.groups.reduce((sum, group) => sum + BigInt(group.tokens.total), 0n)
  const effectiveCosts = aggregateEffectiveCosts(report)
  const itemCount = report.groups.reduce(
    (sum, group) =>
      sum + (group.other_units.item_count === null ? 0n : BigInt(group.other_units.item_count)),
    0n
  )
  const costText =
    report.coverage.cost_quality === 'unknown' || effectiveCosts.length === 0
      ? unknown
      : effectiveCosts
          .map((cost) => formatMicros(cost.amountMicros, cost.currency, locale, unknown))
          .join(' + ')
  const costEvidence = effectiveCosts.flatMap((cost) =>
    costSourceDetails(cost, {
      estimated: t('costSources.estimated'),
      providerReported: t('costSources.providerReported'),
      reconciled: t('costSources.reconciled'),
      adjustment: t('costSources.adjustment'),
      unknownEvent: t('costSources.unknownEvent'),
      locale,
      unknown,
    })
  )

  return (
    <>
      <section className={styles.tiles} aria-label={t('summary.ariaLabel')}>
        <SummaryCard
          label={t('summary.providerAttempts')}
          value={formatInteger(report.coverage.attempt_count, locale, unknown)}
          detail={t('summary.terminalKnown', {
            count: formatInteger(report.coverage.terminal_known_count, locale, unknown),
          })}
          t={t}
        />
        <SummaryCard
          label={t('summary.measuredTokens')}
          value={formatTokens(
            tokenTotal.toString(),
            report.coverage.usage_quality,
            locale,
            unknown
          )}
          detail={t('summary.unknownUsage', {
            count: formatInteger(report.coverage.usage_unknown_count, locale, unknown),
            otherUnits:
              itemCount > 0n
                ? t('summary.otherUnits', { count: formatInteger(itemCount, locale, unknown) })
                : '',
          })}
          quality={report.coverage.usage_quality}
          t={t}
        />
        <SummaryCard
          label={t('summary.effectiveKnownCost')}
          value={costText}
          detail={
            costEvidence.length > 0
              ? costEvidence.join(' · ')
              : t('summary.unknownCost', {
                  count: formatInteger(report.coverage.cost_unknown_count, locale, unknown),
                })
          }
          quality={report.coverage.cost_quality}
          t={t}
        />
        <SummaryCard
          label={t('summary.reconciliationLag')}
          value={formatLag(report.reconciliation.lag_seconds, unknown, locale)}
          detail={
            report.reconciliation.unresolved_since
              ? t('summary.unresolvedSince', {
                  datetime: formatUtcDateTime(report.reconciliation.unresolved_since, locale),
                })
              : report.reconciliation.reconciled_through
                ? t('summary.latestResolvedEvidence', {
                    datetime: formatUtcDateTime(report.reconciliation.reconciled_through, locale),
                  })
                : t('summary.noReconciledTimestamp')
          }
          quality={report.reconciliation.quality}
          t={t}
        />
      </section>

      <UsageCard title={t('summary.coverageTitle')}>
        <div className={styles.coverage}>
          <CoverageRow
            label={t('summary.usage')}
            quality={report.coverage.usage_quality}
            bps={report.coverage.usage_coverage_bps}
            unknown={report.coverage.usage_unknown_count}
            t={t}
          />
          <CoverageRow
            label={t('summary.cost')}
            quality={report.coverage.cost_quality}
            bps={report.coverage.cost_coverage_bps}
            unknown={report.coverage.cost_unknown_count}
            t={t}
          />
          <CoverageRow
            label={t('summary.reconciliation')}
            quality={report.reconciliation.quality}
            bps={report.coverage.reconciliation_coverage_bps}
            unknown={report.coverage.reconciliation_unknown_count}
            t={t}
          />
        </div>
      </UsageCard>
    </>
  )
}

function SummaryCard({
  label,
  value,
  detail,
  quality,
  t,
}: {
  label: string
  value: string
  detail: string
  quality?: AIUsageAccountingReport['coverage']['usage_quality']
  t: ReturnType<typeof useTranslations>
}) {
  return (
    <StatTile
      label={label}
      value={value}
      hint={
        <div className={styles.tight}>
          <span>{detail}</span>
          {quality ? (
            <span>
              <QualityBadge
                quality={quality}
                ariaLabel={t('quality.namedAria', { label, quality: t(`quality.${quality}`) })}
              />
            </span>
          ) : null}
        </div>
      }
    />
  )
}

function CoverageRow({
  label,
  quality,
  bps,
  unknown,
  t,
}: {
  label: string
  quality: AIUsageAccountingReport['coverage']['usage_quality']
  bps: number
  unknown: number
  t: ReturnType<typeof useTranslations>
}) {
  const locale = useLocale()
  const unknownLabel = t('values.unknown')
  return (
    <div className={styles.stack}>
      <div className={styles.between}>
        <p className={styles.strong}>{label}</p>
        <QualityBadge
          quality={quality}
          ariaLabel={t('quality.coverageAria', { label, quality: t(`quality.${quality}`) })}
        />
      </div>
      <Progress
        label={t('quality.coverageValueAria', { label, coverage: formatCoverage(bps, locale) })}
        statusText={formatCoverage(bps, locale)}
        value={bps / 100}
        size="sm"
        visuallyHiddenHeader
      />
      <p className={styles.meta}>
        {formatCoverage(bps, locale)} ·{' '}
        {t('summary.unknownAttempts', { count: formatInteger(unknown, locale, unknownLabel) })}
      </p>
    </div>
  )
}
