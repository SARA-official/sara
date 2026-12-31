'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  Field,
  Input,
  Label,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
} from '@/design-system'

import { AIUsageBreakdownTable } from '@/components/usage/AIUsageBreakdownTable'
import { AIUsageBudgetEditor } from '@/components/usage/AIUsageBudgetEditor'
import {
  AIUsageBudgetAndReservations,
  AIUsagePricingVersions,
  AIUsageUnmatchedEvidence,
} from '@/components/usage/AIUsagePolicySections'
import { AIUsageSummary } from '@/components/usage/AIUsageSummary'
import { AIUsageTokenCounts } from '@/components/usage/AIUsageTokenCounts'
import { UsageCard, UsageFrameContext } from '@/components/usage/UsageCard'
import { formatUtcDateTime } from '@/components/usage/format'

import {
  AIUsageAccountingRequestError,
  downloadAIUsageAccountingCsv,
  getAIUsageAccountingReport,
  AI_USAGE_UNMATCHED_LIMIT,
  type AIUsageAccountingFilters,
  type AIUsageAccountingReport,
  type AIUsageAccountingScope,
} from '@/lib/api/ai-usage-accounting'

import styles from './usage.module.css'

type LoadReport = typeof getAIUsageAccountingReport
type DownloadReport = typeof downloadAIUsageAccountingCsv

export interface AIUsageAccountingPanelProps {
  scope: AIUsageAccountingScope
  tenantId?: string | null
  initialReport?: AIUsageAccountingReport | null
  initialFilters?: AIUsageAccountingFilters
  autoLoad?: boolean
  loadReport?: LoadReport
  downloadReport?: DownloadReport
}

function startOfUtcDate(value: string): string {
  return `${value}T00:00:00.000Z`
}

export function defaultAIUsageFilters(now = new Date()): AIUsageAccountingFilters {
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
  const from = new Date(to)
  from.setUTCDate(from.getUTCDate() - 30)
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    bucket: 'day',
    unmatchedLimit: AI_USAGE_UNMATCHED_LIMIT,
  }
}

function withTenant(
  filters: AIUsageAccountingFilters,
  scope: AIUsageAccountingScope,
  tenantId?: string | null
): AIUsageAccountingFilters {
  return { ...filters, tenantId: scope === 'platform' ? tenantId?.trim() || null : null }
}

export function AIUsageAccountingPanel({
  scope,
  tenantId = null,
  initialReport = null,
  initialFilters,
  autoLoad = true,
  loadReport = getAIUsageAccountingReport,
  downloadReport = downloadAIUsageAccountingCsv,
}: AIUsageAccountingPanelProps) {
  const t = useTranslations('settings.workspacePage.aiUsage')
  const locale = useLocale()
  const startingFilters = useMemo(
    () => withTenant(initialFilters ?? defaultAIUsageFilters(), scope, tenantId),
    [initialFilters, scope, tenantId]
  )
  const [draft, setDraft] = useState(startingFilters)
  const [filters, setFilters] = useState(startingFilters)
  const [report, setReport] = useState(initialReport)
  const [loading, setLoading] = useState(autoLoad && !initialReport)
  const [error, setError] = useState<unknown>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const normalizedTarget = scope === 'platform' ? tenantId?.trim() || null : null
  const visibleReport =
    scope === 'platform' && report?.query.tenant_id !== normalizedTarget ? null : report

  useEffect(() => {
    const target = scope === 'platform' ? tenantId?.trim() || null : null
    setDraft((current) => ({ ...current, tenantId: target }))
    setFilters((current) => ({ ...current, tenantId: target }))
    setReport((current) =>
      scope === 'platform' && current?.query.tenant_id !== target ? null : current
    )
  }, [scope, tenantId])

  useEffect(() => {
    if (!autoLoad) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void loadReport(scope, filters, controller.signal)
      .then(setReport)
      .catch((caught) => {
        if (!controller.signal.aborted) setError(caught)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [autoLoad, filters, loadReport, refreshVersion, scope])

  const applyFilters = (event: React.FormEvent) => {
    event.preventDefault()
    setFilters(withTenant(draft, scope, tenantId))
  }

  const exportCsv = useCallback(async () => {
    setExporting(true)
    setExportError(null)
    try {
      await downloadReport(scope, withTenant(filters, scope, tenantId))
    } catch (caught) {
      setExportError(caught instanceof Error ? caught.message : t('errors.exportFailed'))
    } finally {
      setExporting(false)
    }
  }, [downloadReport, filters, scope, tenantId, t])

  const authorizationState = authorizationError(error, t)

  const actions = (
    <>
      <Button
        variant="neutral"
        size="sm"
        leadingIcon="action.refresh"
        onClick={() => setRefreshVersion((value) => value + 1)}
        loading={loading}
      >
        {t('actions.refresh')}
      </Button>
      <Button
        variant="neutral"
        size="sm"
        leadingIcon="action.download"
        onClick={() => void exportCsv()}
        loading={exporting}
      >
        {t('actions.downloadCsv')}
      </Button>
    </>
  )

  return (
    <UsageFrameContext.Provider value={scope === 'tenant' ? 'settings' : 'admin'}>
      <section
        data-frame={scope === 'tenant' ? 'settings' : undefined}
        className={`${styles.section} ${styles.root}`}
        aria-labelledby={`${scope}-ai-usage-heading`}
      >
        {scope === 'tenant' ? (
          <div className={styles.groupHead}>
            <h2 id={`${scope}-ai-usage-heading`} className={styles.groupTitle}>
              {t('title')}
            </h2>
            <div className={styles.row}>{actions}</div>
            <p className={styles.groupDescription}>
              {t('scope.workspace')} · {t('workspaceDescription')}
            </p>
          </div>
        ) : (
          <div className={styles.heading}>
            <p className={styles.eyebrow}>{t('scope.platform')}</p>
            <PageHeader
              as="h2"
              titleId={`${scope}-ai-usage-heading`}
              title={t('title')}
              description={tenantId ? t('platformTarget', { tenantId }) : t('platformDescription')}
              actions={actions}
            />
          </div>
        )}

        <div id={scope === 'tenant' ? 'ai-budget-policy' : undefined} className={styles.section}>
          {!authorizationState && visibleReport ? (
            <>
              {scope === 'tenant' ? (
                <div className={styles.editors}>
                  <AIUsageBudgetEditor
                    onChanged={() => setRefreshVersion((version) => version + 1)}
                  />
                  <AIUsageBudgetEditor
                    budgetKey="ai-cost-test"
                    onChanged={() => setRefreshVersion((version) => version + 1)}
                  />
                </div>
              ) : null}
              <AIUsageBudgetAndReservations report={visibleReport} />
            </>
          ) : null}
        </div>

        <FilterCard
          draft={draft}
          setDraft={setDraft}
          apply={applyFilters}
          loading={loading}
          t={t}
        />

        {exportError ? (
          <Alert tone="danger" icon="status.error" role="alert">
            <AlertTitle>{t('errors.exportUnavailable')}</AlertTitle>
            <AlertDescription>{exportError}</AlertDescription>
          </Alert>
        ) : null}

        {authorizationState ? (
          <Alert tone="danger" icon="status.error" role="alert">
            <AlertTitle>{authorizationState.title}</AlertTitle>
            <AlertDescription>{authorizationState.message}</AlertDescription>
          </Alert>
        ) : loading && !visibleReport ? (
          <Card>
            <div className={styles.stack} role="status" aria-label={t('loading')}>
              {[0, 1, 2, 3, 4].map((row) => (
                <Skeleton key={row} size="md" />
              ))}
            </div>
          </Card>
        ) : visibleReport ? (
          <>
            <AIUsageSummary report={visibleReport} />
            {scope === 'tenant' ? <AIUsageTokenCounts refreshVersion={refreshVersion} /> : null}
            <AIUsageBreakdownTable report={visibleReport} />
            <AIUsagePricingVersions report={visibleReport} />
            <AIUsageUnmatchedEvidence report={visibleReport} />
            <p className={styles.meta}>
              {t('generatedNote', {
                datetime: formatUtcDateTime(visibleReport.generated_at, locale),
                schema: visibleReport.schema,
              })}
            </p>
          </>
        ) : null}
      </section>
    </UsageFrameContext.Provider>
  )
}

function authorizationError(
  error: unknown,
  t: ReturnType<typeof useTranslations>
): { title: string; message: string } | null {
  if (!error) return null
  if (error instanceof AIUsageAccountingRequestError && error.status === 401) {
    return { title: t('errors.signInRequired'), message: t('errors.signInAgain') }
  }
  if (error instanceof AIUsageAccountingRequestError && error.status === 403) {
    return {
      title: t('errors.accessDenied'),
      message: t('errors.accessDeniedDescription'),
    }
  }
  return {
    title: t('errors.unavailable'),
    message: error instanceof Error ? error.message : t('errors.loadFailed'),
  }
}

function FilterCard({
  draft,
  setDraft,
  apply,
  loading,
  t,
}: {
  draft: AIUsageAccountingFilters
  setDraft: React.Dispatch<React.SetStateAction<AIUsageAccountingFilters>>
  apply: (event: React.FormEvent) => void
  loading: boolean
  t: ReturnType<typeof useTranslations>
}) {
  return (
    <UsageCard
      title={t('filters.title')}
      icon="action.filterList"
      description={t('filters.description')}
    >
      <form onSubmit={apply} className={styles.filters}>
        <FilterInput
          id="ai-usage-from"
          label={t('filters.from')}
          type="date"
          value={draft.from.slice(0, 10)}
          onChange={(value) => setDraft((current) => ({ ...current, from: startOfUtcDate(value) }))}
        />
        <FilterInput
          id="ai-usage-to"
          label={t('filters.toExclusive')}
          type="date"
          value={draft.to.slice(0, 10)}
          onChange={(value) => setDraft((current) => ({ ...current, to: startOfUtcDate(value) }))}
        />
        <div className={styles.tight}>
          <Label htmlFor="ai-usage-bucket">{t('filters.timeBucket')}</Label>
          <Select
            value={draft.bucket}
            onValueChange={(value) =>
              setDraft((current) => ({
                ...current,
                bucket: value as AIUsageAccountingFilters['bucket'],
              }))
            }
          >
            <SelectTrigger id="ai-usage-bucket" size="sm" fill>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="hour">{t('filters.buckets.hour')}</SelectItem>
              <SelectItem value="day">{t('filters.buckets.day')}</SelectItem>
              <SelectItem value="month">{t('filters.buckets.month')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <FilterInput
          id="ai-usage-provider"
          label={t('filters.provider')}
          placeholder={t('filters.providerPlaceholder')}
          value={draft.provider ?? ''}
          onChange={(value) => setDraft((current) => ({ ...current, provider: value }))}
        />
        <FilterInput
          id="ai-usage-model"
          label={t('filters.model')}
          placeholder={t('filters.modelPlaceholder')}
          value={draft.model ?? ''}
          onChange={(value) => setDraft((current) => ({ ...current, model: value }))}
        />
        <FilterInput
          id="ai-usage-workload"
          label={t('filters.workload')}
          placeholder={t('filters.workloadPlaceholder')}
          value={draft.workload ?? ''}
          onChange={(value) => setDraft((current) => ({ ...current, workload: value }))}
        />
        <FilterInput
          id="ai-usage-currency"
          label={t('filters.currency')}
          placeholder={t('filters.currencyPlaceholder')}
          value={draft.currency ?? ''}
          maxLength={3}
          onChange={(value) => setDraft((current) => ({ ...current, currency: value }))}
        />
        <div className={styles.apply}>
          <Button variant="neutral" size="sm" type="submit" disabled={loading}>
            {t('filters.apply')}
          </Button>
        </div>
      </form>
    </UsageCard>
  )
}

function FilterInput({
  id,
  label,
  value,
  onChange,
  ...inputProps
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
} & Omit<React.ComponentProps<typeof Input>, 'id' | 'value' | 'onChange'>) {
  return (
    <Field label={label}>
      <Input
        size="sm"
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        {...inputProps}
      />
    </Field>
  )
}
