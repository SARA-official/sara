'use client'

import { useEffect, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  EmptyState,
  PageHeader,
  SaraIcon,
  cn,
  Skeleton,
  StatTile,
} from '@/design-system'
import {
  getReviewCenterOverview,
  ReviewCenterRequestError,
  type HumanReadableQualitySummary,
  type ReviewCenterNextAction,
  type ReviewCenterOverview,
} from '@/lib/api/review-center'
import { ForbiddenReviewCenterState, ReviewCenterState } from './ReviewCenterState'
import { ReviewQueue } from './ReviewQueue'
import { ReviewerKeyManager } from './ReviewerKeyManager'
import { ReviewSourceDiscovery } from './ReviewSourceDiscovery'
import { LimitationList, ReviewNotice, TechnicalDisclosure, TechnicalValue } from './advanced/shared'
import {
  AtomicUnitReviewPanel,
  PlatformCapabilityReviewPanel,
  QualityReviewPanel,
} from './advanced/ReviewAdvancedPanels'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface ReviewCenterProps {
  scope: 'tenant' | 'platform'
  tenantId?: string
  tenantName?: string
}

type OverviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: ReviewCenterOverview }
  | { status: 'forbidden' }
  | { status: 'error'; message: string }

interface Metric {
  label: string
  value: string | number
  context?: string
}

const SECTION_LINKS = [
  { href: '#review-overview', key: 'sections.overview' },
  { href: '#review-queue', key: 'sections.queue' },
  { href: '#review-activity', key: 'sections.activity' },
  { href: '#review-quality', key: 'sections.quality' },
  { href: '#review-atomic-units', key: 'sections.atomicUnits' },
] as const

function formatTimestamp(
  value: string | null,
  format: ReturnType<typeof useFormatter>,
  t: (key: string) => string
): string {
  if (!value) return t('values.notRecorded')
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return t('values.unavailable')
  return formatDisplayStamp(null, date, undefined, { style: STAMP.medium, plain: true })
}

function statusTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  const normalized = status.trim().toLowerCase()
  if (['ready', 'pass', 'complete', 'available'].includes(normalized)) return 'success'
  if (['attention_required', 'partial', 'evaluation_only'].includes(normalized)) return 'warning'
  if (['blocked', 'fail', 'unavailable'].includes(normalized)) return 'danger'
  return 'neutral'
}

function StatusLabel({ status, label }: { status: string; label: string }) {
  const t = useTranslations('settings.reviewCenter.statuses')
  const labels: Record<string, string> = {
    ready: t('ready'),
    pass: t('pass'),
    complete: t('complete'),
    available: t('available'),
    attention_required: t('attentionRequired'),
    partial: t('partial'),
    evaluation_only: t('evaluationOnly'),
    blocked: t('blocked'),
    fail: t('fail'),
    unavailable: t('unavailable'),
    warning: t('warning'),
    not_configured: t('notConfigured'),
    missing: t('missing'),
  }
  const tone = statusTone(status)
  const localizedLabel = labels[status]
  const normalizedLabel = label.trim().toLowerCase()
  const genericAliases: Record<string, string[]> = {
    ready: ['ready'],
    pass: ['pass', 'passed'],
    complete: ['complete'],
    available: ['available'],
    attention_required: ['attention required'],
    partial: ['partial'],
    evaluation_only: ['evaluation only'],
    blocked: ['blocked'],
    fail: ['fail', 'failed'],
    unavailable: ['unavailable'],
    warning: ['warning'],
    not_configured: ['not configured'],
    missing: ['missing'],
  }
  const displayLabel =
    localizedLabel && genericAliases[status]?.includes(normalizedLabel)
      ? localizedLabel
      : label || localizedLabel || status
  return (
    <Badge tone={tone} icon={tone === 'neutral' ? 'status.notStarted' : undefined}>
      {displayLabel}
    </Badge>
  )
}

function MetricGrid({ metrics }: { metrics: Metric[] }) {
  return (
    <div className="mt-5 grid grid-cols-2 gap-sara-3 lg:grid-cols-4">
      {metrics.map((metric) => (
        <StatTile
          key={metric.label}
          label={metric.label}
          value={metric.value}
          hint={metric.context}
        />
      ))}
    </div>
  )
}

function Limitations({ items, t }: { items: string[]; t: (key: string) => string }) {
  return (
    <LimitationList
      className="mt-5"
      heading="h3"
      title={t('labels.evidenceLimitations')}
      items={items}
    />
  )
}

function NextActions({
  actions,
  t,
}: {
  actions: ReviewCenterNextAction[]
  t: (key: string) => string
}) {
  if (actions.length === 0) return null
  return (
    <div className="mt-5">
      <h3 className="text-sm font-medium">{t('labels.nextActions')}</h3>
      <ul className="mt-2 grid gap-2 md:grid-cols-2">
        {actions.map((action) => (
          <li
            key={`${action.kind}-${action.label}`}
            className="border-l-2 border-sara-color-border pl-3"
          >
            <div className="text-sm font-medium">{action.label}</div>
            <p className="mt-0.5 text-xs leading-5 text-sara-color-text-secondary">{action.description}</p>
          </li>
        ))}
      </ul>
    </div>
  )
}

function coverageLabel(
  status: HumanReadableQualitySummary['coverage']['status'],
  t: (key: string) => string
): string {
  if (status === 'complete') return t('coverage.complete')
  if (status === 'partial') return t('coverage.partial')
  return t('coverage.missing')
}

function QualitySummaryRow({
  summary,
  t,
  format,
}: {
  summary: HumanReadableQualitySummary
  t: (key: string) => string
  format: ReturnType<typeof useFormatter>
}) {
  return (
    <article className="border-b border-sara-color-border py-6 last:border-b-0">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between">
        <div className="min-w-0 max-w-3xl">
          <h3 className="font-medium">{summary.capabilityLabel}</h3>
          <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">{summary.summary}</p>
        </div>
        <StatusLabel status={summary.status} label={summary.statusLabel} />
      </div>

      <dl className="mt-4 grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.source')}</dt>
          <dd className="mt-1 font-medium">{summary.source.label}</dd>
        </div>
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.coverage')}</dt>
          <dd className="mt-1 font-medium">{coverageLabel(summary.coverage.status, t)}</dd>
        </div>
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.reviewedExamples')}</dt>
          <dd className="mt-1 font-medium tabular-nums">{summary.coverage.sampleCount}</dd>
        </div>
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.evidenceArtifacts')}</dt>
          <dd className="mt-1 font-medium tabular-nums">
            {summary.coverage.evidenceArtifactCount}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.evaluations')}</dt>
          <dd className="mt-1 font-medium tabular-nums">{summary.coverage.evaluationCount}</dd>
        </div>
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.availability')}</dt>
          <dd className="mt-1 font-medium">{summary.rollout.label}</dd>
        </div>
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.assessed')}</dt>
          <dd className="mt-1 font-medium">
            {formatTimestamp(summary.dates.assessedAt, format, t)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.latestEvaluation')}</dt>
          <dd className="mt-1 font-medium">
            {formatTimestamp(summary.dates.latestEvaluationAt, format, t)}
          </dd>
        </div>
      </dl>

      {summary.rollout.emergencyDisabled ? (
        <ReviewNotice className="mt-4" tone="danger">
          {t('messages.emergencyDisabled')}
        </ReviewNotice>
      ) : null}

      <Limitations items={summary.limitations} t={t} />
      <NextActions actions={summary.nextActions} t={t} />

      <div className="mt-5">
        <TechnicalDisclosure label={t('labels.technicalDetails')}>
          <TechnicalValue label={t('labels.capabilityIdentifier')}>
            {summary.technical.capabilityId}
          </TechnicalValue>
          <TechnicalValue label={t('labels.capabilityVersion')}>
            {summary.technical.capabilityVersion}
          </TechnicalValue>
        </TechnicalDisclosure>
      </div>
    </article>
  )
}

function ReviewCenterLoading({ t }: { t: (key: string) => string }) {
  return (
    <div
      className="grid gap-sara-6 p-sara-4 md:p-sara-6"
      role="status"
      aria-label={t('states.loadingReviewCenter')}
      aria-busy="true"
    >
      <div className="grid gap-sara-2">
        <Skeleton size="md" className="max-w-xs" />
        <Skeleton size="sm" className="max-w-2xl" />
      </div>
      <div className="grid grid-cols-2 gap-sara-3 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, index) => (
          <StatTile
            key={index}
            label={<Skeleton size="xs" className="w-sara-24" />}
            value={<Skeleton size="sm" className="w-sara-12" />}
          />
        ))}
      </div>
      <Skeleton size="lg" />
      <Skeleton size="lg" />
      <span className="sr-only">{t('states.loadingReviewData')}</span>
    </div>
  )
}

export function ReviewCenter({ scope, tenantId, tenantName }: ReviewCenterProps) {
  const t = useTranslations('settings.reviewCenter')
  const format = useFormatter()
  const [attempt, setAttempt] = useState(0)
  const [queueRevision, setQueueRevision] = useState(0)
  const [state, setState] = useState<OverviewState>({ status: 'idle' })
  const scopedTenantId = scope === 'platform' ? tenantId?.trim() || undefined : undefined

  useEffect(() => {
    if (scope === 'platform' && !scopedTenantId) {
      setState({ status: 'idle' })
      return
    }

    const controller = new AbortController()
    setState({ status: 'loading' })
    getReviewCenterOverview({ tenantId: scopedTenantId, signal: controller.signal })
      .then((data) => setState({ status: 'ready', data }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof ReviewCenterRequestError && error.status === 403) {
          setState({ status: 'forbidden' })
          return
        }
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : t('errors.loadFallback'),
        })
      })

    return () => controller.abort()
  }, [attempt, scope, scopedTenantId])

  if (state.status === 'idle') {
    return (
      <ReviewCenterState
        icon="navigation.inbox"
        title={t('states.selectWorkspaceTitle')}
        description={t('states.selectWorkspaceDescription')}
      />
    )
  }
  if (state.status === 'loading') return <ReviewCenterLoading t={t} />
  if (state.status === 'forbidden') return <ForbiddenReviewCenterState />
  if (state.status === 'error') {
    return (
      <ReviewCenterState
        title={t('states.unavailableTitle')}
        description={state.message}
        tone="danger"
        onRetry={() => setAttempt((value) => value + 1)}
      />
    )
  }

  const data = state.data
  const sectionLinks =
    scope === 'platform'
      ? [...SECTION_LINKS, { href: '#review-capabilities', key: 'sections.capabilities' }]
      : SECTION_LINKS
  return (
    <div className={cn('min-w-0', scope === 'tenant' && 'p-sara-4 md:p-sara-6')}>
      <PageHeader
        title={t('title')}
        description={t('description', { workspace: tenantName || t('values.currentWorkspace') })}
      />
      <div className="mt-sara-2 flex items-center justify-between gap-sara-3">
        <p className="flex min-w-0 flex-wrap items-center gap-sara-2 text-xs text-sara-color-text-secondary">
          <SaraIcon name="navigation.tasks" size="sm" decorative />
          {t('eyebrow')}
          <span aria-hidden="true">·</span>
          {t('values.updated', { date: formatTimestamp(data.generatedAt, format, t) })}
        </p>
        <Button
          variant="neutral"
          size="sm"
          iconOnly
          icon="action.refresh"
          onClick={() => setAttempt((value) => value + 1)}
          aria-label={t('actions.refresh')}
          title={t('actions.refresh')}
        />
      </div>

      <nav
        className="mt-sara-4 flex gap-sara-1 overflow-x-auto border-b border-sara-color-border pb-sara-2"
        aria-label={t('labels.sections')}
      >
        {sectionLinks.map((item) => (
          <Button key={item.href} asChild variant="ghost" size="sm" className="shrink-0">
            <a href={item.href}>{t(item.key)}</a>
          </Button>
        ))}
      </nav>

      <section id="review-overview" className="scroll-mt-32 py-7">
        <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between">
          <div className="max-w-3xl">
            <h2 className="text-base font-semibold">{t('sections.overview')}</h2>
            <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">
              {t('sections.overviewDescription')}
            </p>
          </div>
          <StatusLabel status={data.status} label={data.statusLabel} />
        </div>
        <MetricGrid
          metrics={[
            {
              label: t('metrics.awaitingDecision'),
              value: data.counts.reviewItemsAwaitingDecision,
            },
            { label: t('metrics.qualitySummaries'), value: data.counts.qualitySummaries },
            { label: t('metrics.activeEvaluations'), value: data.counts.activeEvaluations },
            { label: t('metrics.evidenceArtifacts'), value: data.counts.evaluationArtifacts },
          ]}
        />
        <Limitations items={data.limitations} t={t} />
        <NextActions actions={data.nextActions} t={t} />
      </section>

      <section
        id="review-queue"
        className="scroll-mt-32 border-t border-sara-color-border py-7"
      >
        <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex h-sara-6 shrink-0 items-center">
              <SaraIcon name="navigation.inbox" size="lg" decorative />
            </span>
            <div>
              <h2 className="text-base font-semibold">{t('sections.queue')}</h2>
              <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">
                {t('sections.queueDescription')}
              </p>
            </div>
          </div>
          <StatusLabel status={data.status} label={data.statusLabel} />
        </div>
        <MetricGrid
          metrics={[
            { label: t('metrics.reviewBatches'), value: data.counts.reviewBatches },
            {
              label: t('metrics.awaitingDecision'),
              value: data.counts.reviewItemsAwaitingDecision,
            },
          ]}
        />
        <div className="mt-6 border-y border-sara-color-border py-6">
          <ReviewSourceDiscovery
            scope={scope}
            tenantId={scopedTenantId}
            onMaterialized={() => {
              setQueueRevision((value) => value + 1)
              setAttempt((value) => value + 1)
            }}
          />
        </div>
        <ReviewQueue key={queueRevision} tenantId={scopedTenantId} />
      </section>

      {scope === 'platform' && scopedTenantId ? (
        <section className="border-t border-sara-color-border py-7">
          <ReviewerKeyManager tenantId={scopedTenantId} />
        </section>
      ) : null}

      <section
        id="review-activity"
        className="scroll-mt-32 border-t border-sara-color-border py-7"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-sara-6 shrink-0 items-center">
            <SaraIcon name="navigation.history" size="lg" decorative />
          </span>
          <div>
            <h2 className="text-base font-semibold">{t('sections.activity')}</h2>
            <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">
              {t('sections.activityDescription')}
            </p>
          </div>
        </div>
        {data.operationalActivity && data.operationalActivity.length > 0 ? (
          <div className="mt-5 divide-y divide-sara-color-border border-y border-sara-color-border">
            {data.operationalActivity.map((activity) => (
              <article key={activity.id} className="py-4">
                <div className="flex flex-col items-start gap-2 sm:flex-row sm:justify-between">
                  <div className="min-w-0">
                    <h3 className="text-sm font-medium">{activity.title}</h3>
                    <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">
                      {activity.description}
                    </p>
                  </div>
                  <StatusLabel status={activity.status} label={activity.statusLabel} />
                </div>
                <p className="mt-2 text-xs text-sara-color-text-secondary">
                  {activity.sourceLabel} · {formatTimestamp(activity.occurredAt, format, t)}
                </p>
              </article>
            ))}
          </div>
        ) : (
          <EmptyState
            className="mt-5"
            density="compact"
            state="empty"
            title={t('states.activityUnavailable')}
            description={t('states.activityUnavailableDescription')}
          />
        )}
      </section>

      <section
        id="review-quality"
        className="scroll-mt-32 border-t border-sara-color-border py-7"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-sara-6 shrink-0 items-center">
            <SaraIcon name="navigation.analytics" size="lg" decorative />
          </span>
          <div>
            <h2 className="text-base font-semibold">{t('sections.quality')}</h2>
            <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">
              {t('sections.qualityDescription')}
            </p>
          </div>
        </div>
        <MetricGrid
          metrics={[
            { label: t('metrics.passing'), value: data.counts.qualityPassing },
            { label: t('metrics.needsAttention'), value: data.counts.qualityNeedingAttention },
            { label: t('metrics.blocked'), value: data.counts.qualityBlocked },
            { label: t('metrics.available'), value: data.counts.capabilitiesAvailable },
          ]}
        />
        {data.qualitySummaries.length > 0 ? (
          <div className="mt-6 border-y border-sara-color-border">
            {data.qualitySummaries.map((summary) => (
              <QualitySummaryRow
                key={`${summary.technical.capabilityId}-${summary.technical.capabilityVersion}`}
                summary={summary}
                t={t}
                format={format}
              />
            ))}
          </div>
        ) : (
          <EmptyState
            className="mt-5"
            density="compact"
            state="empty"
            title={t('states.noQualitySummaries')}
            description={t('states.noQualitySummariesDescription')}
          />
        )}
        <div className="mt-7 border-t border-sara-color-border pt-6">
          <QualityReviewPanel tenantId={scopedTenantId} />
        </div>
      </section>

      <section
        id="review-atomic-units"
        className="scroll-mt-32 border-t border-sara-color-border py-7"
      >
        <div className="mb-6 flex min-w-0 items-start gap-3">
          <span className="flex h-sara-6 shrink-0 items-center">
            <SaraIcon name="action.structureGrouped" size="lg" decorative />
          </span>
          <div>
            <h2 className="text-base font-semibold">{t('sections.atomicUnits')}</h2>
            <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">
              {t('sections.atomicUnitsDescription')}
            </p>
          </div>
        </div>
        <AtomicUnitReviewPanel tenantId={scopedTenantId} />
      </section>

      {scope === 'platform' && scopedTenantId ? (
        <section
          id="review-capabilities"
          className="scroll-mt-32 border-t border-sara-color-border py-7"
        >
          <PlatformCapabilityReviewPanel tenantId={scopedTenantId} />
        </section>
      ) : null}

      <div className="py-sara-5">
        <TechnicalDisclosure label={t('labels.technicalDetails')}>
          <TechnicalValue label={t('labels.presentationSchema')}>{data.schema}</TechnicalValue>
          {scopedTenantId ? (
            <TechnicalValue label={t('labels.workspaceIdentifier')}>{scopedTenantId}</TechnicalValue>
          ) : null}
          <TechnicalValue label={t('labels.generatedAt')}>{data.generatedAt}</TechnicalValue>
          <TechnicalValue label={t('labels.emergencyDisabledCapabilities')}>
            {data.counts.capabilitiesEmergencyDisabled}
          </TechnicalValue>
        </TechnicalDisclosure>
      </div>
    </div>
  )
}
