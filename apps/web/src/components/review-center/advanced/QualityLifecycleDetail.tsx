'use client'

import { useLocale, useTranslations } from 'next-intl'
import {
  Button,
  StatTile,
} from '@/design-system'
import type { QualityLifecycleDetail as QualityLifecycleDetailData } from '@/lib/api/review-center-advanced'
import { EvidenceStatus, formatReviewDate, MissingEvidenceList, TechnicalDetails } from './shared'

export function QualityLifecycleDetail({ detail }: { detail: QualityLifecycleDetailData }) {
  const t = useTranslations('settings.reviewCenter.advanced.quality')
  const locale = useLocale()
  const hasExpectedCoverage = detail.coverage.expected !== null
  const hasMissingEvidence =
    detail.missingEvidence.length > 0 ||
    detail.dimensions.some((dimension) => dimension.missingEvidence.length > 0)
  const status =
    detail.status.value === 'pass' && hasMissingEvidence
      ? { value: 'blocked' as const, label: t('states.blockedByMissingEvidence') }
      : detail.status
  return (
    <section className="min-w-0" aria-labelledby="quality-lifecycle-heading">
      <div className="flex flex-col items-start gap-4 border-b border-sara-color-border pb-5 sm:flex-row sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm text-sara-color-text-secondary">{detail.capability.sourceLabel}</p>
          <h2 id="quality-lifecycle-heading" className="mt-1 text-xl font-semibold">
            {detail.capability.label}
          </h2>
          <p className="mt-2 max-w-3xl text-sm leading-6 text-sara-color-text-secondary">{detail.summary}</p>
        </div>
        <EvidenceStatus status={status} />
      </div>

      <div className="grid gap-sara-3 border-b border-sara-color-border py-5 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile size="sm" label={t('labels.coverage')} value={detail.coverage.label} />
        <StatTile
          size="sm"
          label={t('labels.reviewedExamples')}
          value={
            <>
              {detail.coverage.reviewed}
              {hasExpectedCoverage
                ? t('values.ofExpected', { expected: detail.coverage.expected! })
                : ''}
            </>
          }
        />
        <StatTile size="sm" label={t('labels.abstentions')} value={detail.coverage.abstained} />
        <StatTile
          size="sm"
          label={t('labels.assessed')}
          value={formatReviewDate(
            detail.capability.assessedAt,
            locale,
            t('values.notRecorded'),
            t('values.unavailable')
          )}
        />
      </div>

      <div className="divide-y divide-sara-color-border">
        {detail.dimensions.map((dimension) => (
          <section
            key={dimension.label}
            className="py-5"
            aria-labelledby={`quality-${dimension.label.replace(/\s+/g, '-').toLowerCase()}`}
          >
            <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between">
              <div className="min-w-0">
                <h3
                  id={`quality-${dimension.label.replace(/\s+/g, '-').toLowerCase()}`}
                  className="font-semibold"
                >
                  {dimension.label}
                </h3>
                <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">{dimension.summary}</p>
              </div>
              <EvidenceStatus
                status={
                  dimension.status.value === 'pass' && dimension.missingEvidence.length > 0
                    ? { value: 'blocked', label: t('states.blockedByMissingEvidence') }
                    : dimension.status
                }
              />
            </div>
            {dimension.metrics.length > 0 ? (
              <dl className="mt-4 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {dimension.metrics.map((metric) => (
                  <div key={metric.label}>
                    <dt className="text-xs text-sara-color-text-secondary">{metric.label}</dt>
                    <dd className="mt-1 font-medium">{metric.value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <div className="mt-4">
              <MissingEvidenceList
                items={dimension.missingEvidence}
                heading={t('labels.evidenceNeeded')}
              />
            </div>
          </section>
        ))}
      </div>

      <div className="grid gap-5 border-t border-sara-color-border py-5 lg:grid-cols-[minmax(0,1fr)_auto]">
        <div>
          <MissingEvidenceList items={detail.missingEvidence} />
          <p className="mt-4 text-sm font-medium">
            {detail.nextAction ?? t('states.noAdditionalAction')}
          </p>
        </div>
        {detail.artifactDownloadUrl ? (
          <Button asChild variant="neutral" size="sm" leadingIcon="action.download">
            <a href={detail.artifactDownloadUrl}>{t('actions.downloadArtifactBundle')}</a>
          </Button>
        ) : null}
      </div>
      <TechnicalDetails items={detail.technical} />
    </section>
  )
}
