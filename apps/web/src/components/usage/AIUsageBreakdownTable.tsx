import {
  Button,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import { useLocale, useTranslations } from 'next-intl'

import { usePagedList } from '@/lib/hooks/usePagedList'
import type { AIUsageAccountingReport } from '@/lib/api/ai-usage-accounting'
import { QualityBadge } from './QualityBadge'
import {
  buildAIUsageDisplayRows,
  costSourceDetails,
  formatInteger,
  formatMicros,
  formatTokens,
  formatUtcDateTime,
} from './format'

import { UsageCard } from './UsageCard'
import styles from './usage.module.css'

export function AIUsageBreakdownTable({ report }: { report: AIUsageAccountingReport }) {
  const t = useTranslations('settings.workspacePage.aiUsage')
  const locale = useLocale()
  const unknown = t('values.unknown')
  const rows = buildAIUsageDisplayRows(report)
  // Oldest first, as before; the page holds the newest rows and earlier ones are added above them.
  const paged = usePagedList([...rows].reverse())
  const visible = [...paged.visible].reverse()
  return (
    <UsageCard title={t('breakdown.title')} description={t('breakdown.description')}>
      {rows.length === 0 ? (
        <StateNotice kind="empty" message={t('breakdown.empty')} />
      ) : (
        <>
          <div className={styles.between}>
            <p className={styles.meta}>
              {t('breakdown.shownOfTotal', {
                shown: formatInteger(visible.length, locale, unknown),
                total: formatInteger(rows.length, locale, unknown),
              })}
            </p>
            {paged.left > 0 ? (
              <Button variant="neutral" size="sm" onClick={paged.more}>
                {t('breakdown.showEarlier', { count: paged.next, left: paged.left })}
              </Button>
            ) : null}
          </div>
          <p className={styles.scrollHint}>{t('breakdown.scrollHint')}</p>
          <Table density="compact">
            <TableHeader>
              <TableRow>
                <TableHead>
                  <span className={styles.colMedium}>{t('breakdown.columns.utcBucket')}</span>
                </TableHead>
                <TableHead>
                  <span className={styles.colWide}>
                    {t('breakdown.columns.providerModelWorkload')}
                  </span>
                </TableHead>
                <TableHead>
                  <span className={styles.colMedium}>{t('breakdown.columns.attempts')}</span>
                </TableHead>
                <TableHead>
                  <span className={styles.colShort}>{t('breakdown.columns.tokens')}</span>
                </TableHead>
                <TableHead>
                  <span className={styles.colWide}>{t('breakdown.columns.costEvidence')}</span>
                </TableHead>
                <TableHead>
                  <span className={styles.colWide}>
                    {t('breakdown.columns.qualityReconciliation')}
                  </span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((row) => (
                <TableRow key={row.key}>
                  <TableCell>{formatUtcDateTime(row.bucketStart, locale)}</TableCell>
                  <TableCell>
                    <p className={styles.strong}>{row.provider}</p>
                    <p className={styles.meta}>{row.model}</p>
                    <p>{row.workload}</p>
                  </TableCell>
                  <TableCell>
                    <p className={styles.strong}>{formatInteger(row.attempts, locale, unknown)}</p>
                    <p className={styles.meta}>
                      {t('breakdown.attemptOutcome', {
                        succeeded: formatInteger(row.succeeded, locale, unknown),
                        failed: formatInteger(row.failed, locale, unknown),
                        timedOut: formatInteger(row.timedOut, locale, unknown),
                      })}
                    </p>
                  </TableCell>
                  <TableCell>
                    <p>
                      {t('breakdown.tokensLabel')}:{' '}
                      {formatTokens(row.totalTokens, row.usageQuality, locale, unknown)}
                    </p>
                    {row.otherUnitItemCount !== null ? (
                      <p className={styles.meta}>
                        {t('summary.otherUnits', {
                          count: formatInteger(row.otherUnitItemCount, locale, unknown),
                        })}
                      </p>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <p className={styles.strong}>
                      {t('breakdown.knownEffectiveSubtotal', {
                        amount:
                          row.costs.length === 0
                            ? t('values.unknown')
                            : row.costs
                                .map((cost) =>
                                  formatMicros(cost.amountMicros, cost.currency, locale, unknown)
                                )
                                .join(' + '),
                      })}{' '}
                    </p>
                    <div className={styles.meta}>
                      {row.costs
                        .flatMap((cost) =>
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
                        .map((detail, index) => (
                          <p key={`${index}:${detail}`}>{detail}</p>
                        ))}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className={styles.badges}>
                      <QualityBadge
                        quality={row.usageQuality}
                        ariaLabel={t('quality.usageAria', {
                          quality: t(`quality.${row.usageQuality}`),
                        })}
                      />
                      <QualityBadge
                        quality={row.costQuality}
                        ariaLabel={t('quality.costAria', {
                          quality: t(`quality.${row.costQuality}`),
                        })}
                      />
                      <QualityBadge
                        quality={row.reconciliationQuality}
                        ariaLabel={t('quality.reconciliationAria', {
                          quality: t(`quality.${row.reconciliationQuality}`),
                        })}
                      />
                    </div>
                    <p className={styles.meta}>
                      {t('breakdown.reconciliation', {
                        details:
                          (
                            Object.entries(row.reconciliation) as Array<
                              [keyof typeof row.reconciliation, number]
                            >
                          )
                            .filter(([, count]) => count > 0)
                            .map(([state, count]) => t(`reconciliation.states.${state}`, { count }))
                            .join(' · ') || t('breakdown.noEvidence'),
                      })}
                    </p>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </UsageCard>
  )
}
