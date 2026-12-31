import {
  Button,
  Badge,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import { useLocale, useTranslations } from 'next-intl'

import { AI_USAGE_UNMATCHED_LIMIT } from '@/lib/api/ai-usage-accounting'
import type {
  AIUsageAccountingReport,
  AIUsageEffectivePriceVersion,
} from '@/lib/api/ai-usage-accounting'
import { QualityBadge } from './QualityBadge'
import { formatInteger, formatLag, formatMicros, formatUtcDateTime } from './format'

import { UsageCard } from './UsageCard'
import { usePagedList } from '@/lib/hooks/usePagedList'
import styles from './usage.module.css'

export function AIUsageBudgetAndReservations({ report }: { report: AIUsageAccountingReport }) {
  const t = useTranslations('settings.workspacePage.aiUsage')
  const locale = useLocale()
  const unknown = t('values.unknown')
  const budgets = report.budget_observation.statuses
  const reservations = report.reservation_observation.statuses
  return (
    <section className={styles.columns} aria-label={t('policy.ariaLabel')}>
      <UsageCard
        title={t('policy.budget.title')}
        icon="navigation.performance"
        description={
          <>
            <span className={styles.line}>
              {report.budget_observation.mode === 'enforce'
                ? t('policy.budget.mode.enforce')
                : report.budget_observation.mode === 'mixed'
                  ? t('policy.budget.mode.mixed')
                  : t('policy.budget.mode.observe')}
            </span>
            <span className={styles.line}>{t('policy.budget.planCoveredNotLimited')}</span>
          </>
        }
      >
        {budgets.length === 0 ? (
          <UnknownState>{t('policy.budget.none')}</UnknownState>
        ) : (
          budgets.map((budget) => (
            <div key={`${budget.tenant_id}:${budget.policy_version_id}`} className={styles.entry}>
              <div className={styles.between}>
                <p className={styles.strong}>
                  {budget.budget_key === 'ai-cost-test'
                    ? t('policy.budget.testLabel')
                    : budget.budget_key === 'ai-cost-total'
                      ? t('policy.budget.ownerLabel')
                      : t('policy.budget.title')}
                </p>
                <div className={styles.row}>
                  <Badge
                    size="xs"
                    tone={budget.enforcement_active ? 'info' : 'neutral'}
                    icon={false}
                  >
                    {budget.mode === 'enforce'
                      ? t('policy.budget.modeLabel.enforce')
                      : budget.mode === 'warn'
                        ? t('policy.budget.modeLabel.warn')
                        : t('policy.budget.modeLabel.observe')}
                  </Badge>
                  <Badge
                    size="xs"
                    tone={
                      budget.status === 'exceeded'
                        ? 'danger'
                        : budget.status === 'warning'
                          ? 'warning'
                          : budget.status === 'within'
                            ? 'success'
                            : 'neutral'
                    }
                    icon={
                      budget.status === 'exceeded' ||
                      budget.status === 'warning' ||
                      budget.status === 'within'
                        ? undefined
                        : 'navigation.help'
                    }
                  >
                    {budget.status === 'unknown'
                      ? unknown
                      : budget.status === 'exceeded'
                        ? t('values.exceeded')
                        : budget.status === 'warning'
                          ? t('policy.budget.status.warning')
                          : budget.status === 'within'
                            ? t('policy.budget.status.within')
                            : budget.status}
                  </Badge>
                </div>
              </div>
              <p className={styles.number}>
                {t('policy.budget.amountOfLimit', {
                  amount: formatMicros(
                    budget.known_amount_micros,
                    budget.currency,
                    locale,
                    unknown
                  ),
                  limit: formatMicros(budget.limit_micros, budget.currency, locale, unknown),
                })}
              </p>
              <div className={styles.row}>
                <span>
                  {t('policy.budget.currentKnownLiability', {
                    amount: formatMicros(
                      budget.known_liability_amount_micros,
                      budget.currency,
                      locale,
                      unknown
                    ),
                  })}
                </span>
                <QualityBadge quality={budget.liability_quality} />
              </div>
              <p className={styles.meta}>
                {budget.enforcement_active
                  ? budget.would_block
                    ? t('policy.budget.diagnostic.enforcementWouldBlock')
                    : budget.liability_quality === 'complete'
                      ? t('policy.budget.diagnostic.enforcementWithinLimit')
                      : t('policy.budget.diagnostic.enforcementPartial')
                  : budget.would_block
                    ? t('policy.budget.diagnostic.wouldBlockYes')
                    : budget.liability_quality === 'complete'
                      ? t('policy.budget.diagnostic.wouldBlockNo')
                      : t('policy.budget.diagnostic.wouldBlockUnknown')}
              </p>
              <p className={styles.meta}>
                {budget.policy_scope === 'tenant'
                  ? t('policy.budget.workspaceOverride')
                  : t('policy.budget.platformDefault')}{' '}
                · {t(`policy.budget.periods.${budget.period_kind}`)} ·{' '}
                {t('summary.unknownAttempts', {
                  count: formatInteger(budget.unknown_attempt_count, locale, unknown),
                })}{' '}
                ·{' '}
                {t('policy.budget.incompleteLiabilities', {
                  count: formatInteger(budget.unknown_liability_count, locale, unknown),
                })}
              </p>
              <p className={styles.metaBreak}>
                {t('policy.budget.policyVersions', {
                  current: budget.current_policy_version_id,
                  contributing:
                    budget.contributing_policy_version_ids.length > 0
                      ? budget.contributing_policy_version_ids.join(', ')
                      : t('values.none'),
                })}
              </p>
            </div>
          ))
        )}
      </UsageCard>

      <UsageCard
        title={t('policy.reservations.title')}
        icon="entity.cost"
        description={
          <>
            {t('policy.reservations.description')}
            {report.reservation_observation.enforcement_active
              ? ` ${t('policy.reservations.enforcementActive')}`
              : ''}{' '}
            {t('policy.reservations.noCoercion')}
          </>
        }
      >
        {reservations.length === 0 ? (
          <UnknownState>{t('policy.reservations.none')}</UnknownState>
        ) : (
          reservations.map((reservation) => (
            <div key={`${reservation.tenant_id}:${reservation.currency}`} className={styles.entry}>
              <div className={styles.between}>
                <p className={styles.strong}>
                  {t('policy.reservations.currencyLiability', { currency: reservation.currency })}
                </p>
                <QualityBadge quality={reservation.quality} />
              </div>
              <p className={styles.strong}>
                {formatMicros(
                  reservation.known_liability_amount_micros,
                  reservation.currency,
                  locale,
                  unknown
                )}
              </p>
              <div className={styles.metaRow}>
                <span>
                  {t('policy.reservations.lifecycle.reserved', {
                    count: formatInteger(reservation.lifecycle_counts.reserve, locale, unknown),
                  })}
                </span>
                <span>
                  {t('policy.reservations.lifecycle.settled', {
                    count: formatInteger(reservation.lifecycle_counts.settle, locale, unknown),
                  })}
                </span>
                <span>
                  {t('policy.reservations.lifecycle.released', {
                    count: formatInteger(reservation.lifecycle_counts.release, locale, unknown),
                  })}
                </span>
                <span>
                  {t('policy.reservations.lifecycle.expired', {
                    count: formatInteger(reservation.lifecycle_counts.expire, locale, unknown),
                  })}
                </span>
                <span>
                  {t('policy.reservations.lifecycle.unknown', {
                    count: formatInteger(
                      reservation.lifecycle_counts['unknown-liability'],
                      locale,
                      unknown
                    ),
                  })}
                </span>
              </div>
              <p className={styles.meta}>
                {t('policy.reservations.qualityCounts', {
                  known: formatInteger(reservation.liability_quality_counts.known, locale, unknown),
                  partial: formatInteger(
                    reservation.liability_quality_counts.partial,
                    locale,
                    unknown
                  ),
                  unknown: formatInteger(
                    reservation.liability_quality_counts.unknown,
                    locale,
                    unknown
                  ),
                })}
              </p>
            </div>
          ))
        )}
      </UsageCard>
    </section>
  )
}

export function AIUsagePricingVersions({ report }: { report: AIUsageAccountingReport }) {
  const t = useTranslations('settings.workspacePage.aiUsage')
  const locale = useLocale()
  const unknown = t('values.unknown')
  if (report.scope !== 'platform' || !report.platform_policy.available) return null
  const versions = report.platform_policy.pricing_versions
  return (
    <UsageCard
      title={t('pricing.title')}
      icon="entity.receipt"
      description={
        <>
          {t('pricing.descriptionPrefix')}{' '}
          {report.platform_policy.pricing_as_of
            ? formatUtcDateTime(report.platform_policy.pricing_as_of, locale)
            : t('values.unknownTime')}
          {t('pricing.precedenceDescription')}
        </>
      }
    >
      {versions.length === 0 ? (
        <UnknownState>{t('pricing.empty')}</UnknownState>
      ) : (
        <Table density="compact">
          <TableHeader>
            <TableRow>
              <TableHead className={styles.colName}>{t('pricing.columns.providerModel')}</TableHead>
              <TableHead>{t('pricing.columns.protocolCredential')}</TableHead>
              <TableHead>{t('pricing.columns.skuUnit')}</TableHead>
              <TableHead numeric>{t('pricing.columns.effectiveRate')}</TableHead>
              <TableHead className={styles.colName}>{t('pricing.columns.precedence')}</TableHead>
              <TableHead className={styles.colText}>{t('pricing.columns.versionSource')}</TableHead>
              <TableHead className={styles.colText}>
                {t('pricing.columns.effectiveWindow')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {versions.map((version) => (
              <TableRow key={version.price_version_id}>
                <TableCell>
                  <p className={styles.strong}>{version.provider}</p>
                  <p className={styles.meta}>{version.model}</p>
                </TableCell>
                <TableCell>
                  <p>{version.protocol}</p>
                  <p className={styles.muted}>{credentialLabel(version, t)}</p>
                </TableCell>
                <TableCell>
                  {version.sku} / {version.unit}
                </TableCell>
                <TableCell numeric>
                  {formatMicros(version.rate_micros, version.currency, locale, unknown)} /{' '}
                  {formatInteger(version.unit_quantity, locale, unknown)}
                </TableCell>
                <TableCell>{precedenceLabel(version, t)}</TableCell>
                <TableCell>
                  <p>{version.source_kind}</p>
                  <p className={styles.muted}>{version.source_revision}</p>
                </TableCell>
                <TableCell>
                  <p>{formatUtcDateTime(version.effective_from, locale)}</p>
                  <p className={styles.muted}>
                    {t('pricing.until', {
                      datetime: formatUtcDateTime(version.effective_until, locale),
                    })}
                  </p>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </UsageCard>
  )
}

function credentialLabel(
  version: AIUsageEffectivePriceVersion,
  t: ReturnType<typeof useTranslations>
): string {
  if (version.credential_scope === 'all_credentials') return t('pricing.allCredentials')
  const alias = version.credential_alias
  return alias
    ? t('pricing.specificCredential', { alias: alias.slice(-8) })
    : t('pricing.specificCredentialUnknown')
}

function precedenceLabel(
  version: AIUsageEffectivePriceVersion,
  t: ReturnType<typeof useTranslations>
): string {
  switch (version.precedence) {
    case 'tenant_credential_override':
      return t('pricing.precedence.tenantCredential')
    case 'tenant_default_override':
      return t('pricing.precedence.tenantDefault')
    case 'platform_credential_default':
      return t('pricing.precedence.platformCredential')
    case 'platform_default':
      return t('policy.budget.platformDefault')
  }
}

export function AIUsageUnmatchedEvidence({ report }: { report: AIUsageAccountingReport }) {
  const t = useTranslations('settings.workspacePage.aiUsage')
  const locale = useLocale()
  const unknown = t('values.unknown')
  // Newest first, as Core sends them.
  const paged = usePagedList(report.unmatched_records)
  if (report.scope !== 'platform') return null
  const loaded = report.unmatched_records.length
  // Core names no total. One workspace with fewer than asked for is complete; the platform view is filtered after
  // the limit, so it can never tell.
  const complete = report.query.tenant_id !== null && loaded < AI_USAGE_UNMATCHED_LIMIT
  return (
    <UsageCard
      title={t('unmatched.title')}
      icon="status.warning"
      description={t('unmatched.description')}
    >
      {complete ? null : (
        <p className={styles.meta}>
          {t('unmatched.newestOnly', { limit: AI_USAGE_UNMATCHED_LIMIT })}
        </p>
      )}
      {loaded === 0 ? (
        <StateNotice kind="empty" message={t('unmatched.empty')} />
      ) : (
        <>
          <div className={styles.between}>
            <p className={styles.meta}>
              {t('unmatched.shown', { shown: paged.visible.length, total: loaded })}
            </p>
            {paged.left > 0 ? (
              <Button variant="neutral" size="sm" onClick={paged.more}>
                {t('unmatched.showOlder', { count: paged.next, left: paged.left })}
              </Button>
            ) : null}
          </div>
          <Table density="compact">
            <TableHeader>
              <TableRow>
                <TableHead>{t('unmatched.columns.providerRecord')}</TableHead>
                <TableHead>{t('unmatched.columns.providerModel')}</TableHead>
                <TableHead>{t('unmatched.columns.skuAmount')}</TableHead>
                <TableHead>{t('unmatched.columns.state')}</TableHead>
                <TableHead numeric>{t('unmatched.columns.lag')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {paged.visible.map((record) => (
                <TableRow key={record.item_id}>
                  <TableCell>
                    <code className={styles.mono}>{record.provider_record_id}</code>
                  </TableCell>
                  <TableCell>
                    {record.provider} / {record.reported_model ?? t('values.unknown')}
                  </TableCell>
                  <TableCell>
                    {record.sku} ·{' '}
                    {formatMicros(record.amount_micros, record.currency, locale, unknown)}
                  </TableCell>
                  <TableCell>
                    {record.reconciliation_state} · {record.reason_code}
                  </TableCell>
                  <TableCell numeric>{formatLag(record.lag_seconds, unknown, locale)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </UsageCard>
  )
}

function UnknownState({ children }: { children: React.ReactNode }) {
  return (
    <div className={styles.unknown}>
      <div>
        <QualityBadge quality="unknown" />
      </div>
      {children}
    </div>
  )
}
