'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Field,
  SaraIcon,
  StatTile,
  StateNotice,
  Textarea,
} from '@/design-system'
import { LimitationList, ReviewNotice } from './advanced/shared'
import {
  materializeReviewWork,
  getEvaluationHandoffSummary,
  processEvaluationHandoffs,
  type EvaluationHandoffSummary,
  type ReviewWorkMaterializationResult,
} from '@/lib/api/review-center-admin'

interface ReviewSourceDiscoveryProps {
  scope: 'tenant' | 'platform'
  tenantId?: string
  onMaterialized?: () => void
}

export function ReviewSourceDiscovery({
  scope,
  tenantId,
  onMaterialized,
}: ReviewSourceDiscoveryProps) {
  const t = useTranslations('settings.reviewCenter.sourceDiscovery')
  const [result, setResult] = useState<ReviewWorkMaterializationResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [handoff, setHandoff] = useState<EvaluationHandoffSummary | null>(null)
  const [handoffError, setHandoffError] = useState<string | null>(null)
  const [retryingHandoffs, setRetryingHandoffs] = useState(false)
  const [operatorNote, setOperatorNote] = useState('')
  const platformReasonReady = scope !== 'platform' || operatorNote.trim().length >= 3

  useEffect(() => {
    const controller = new AbortController()
    getEvaluationHandoffSummary({ tenantId, signal: controller.signal })
      .then(setHandoff)
      .catch((requestError: unknown) => {
        if (!controller.signal.aborted)
          setHandoffError(
            requestError instanceof Error ? requestError.message : t('errors.discoveryFallback')
          )
      })
    return () => controller.abort()
  }, [tenantId])

  const findReviewWork = async () => {
    setDiscovering(true)
    setError(null)
    try {
      const materialized = await materializeReviewWork({
        tenantId,
        limit: 25,
        ...(scope === 'platform' ? { reason: operatorNote.trim() } : {}),
      })
      setResult(materialized)
      if (materialized.registeredCount > 0) onMaterialized?.()
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : t('errors.discoveryFallback'))
    } finally {
      setDiscovering(false)
    }
  }

  const retryIncompleteHandoffs = async () => {
    setRetryingHandoffs(true)
    setHandoffError(null)
    try {
      const processed = await processEvaluationHandoffs({
        tenantId,
        limit: 10,
        ...(scope === 'platform' ? { reason: operatorNote.trim() } : {}),
      })
      setHandoff(processed.summary)
      onMaterialized?.()
    } catch (requestError) {
      setHandoffError(
        requestError instanceof Error ? requestError.message : t('errors.discoveryFallback')
      )
    } finally {
      setRetryingHandoffs(false)
    }
  }

  return (
    <section aria-labelledby="review-source-discovery-heading" className="min-w-0">
      <div className="flex flex-col gap-4 border-b border-sara-color-border pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-sara-color-text-link">
            <SaraIcon name="action.filter" size="md" decorative />
            {t('eyebrow')}
          </div>
          <h2 id="review-source-discovery-heading" className="mt-2 text-xl font-semibold">
            {t('title')}
          </h2>
          <p className="mt-2 max-w-3xl text-sm leading-6 text-sara-color-text-secondary">
            {t('description')}
          </p>
        </div>
        <Button
          size="sm"
          leadingIcon="action.filter"
          onClick={findReviewWork}
          loading={discovering}
          disabled={!platformReasonReady}
        >
          {t('actions.find')}
        </Button>
      </div>

      {scope === 'platform' ? (
        <Field
          className="mt-5 max-w-2xl"
          label={t('fields.operatorNote')}
          description={t('fields.operatorNoteHelp')}
        >
          <Textarea
            id="review-platform-operator-note"
            value={operatorNote}
            onChange={(event) => setOperatorNote(event.target.value)}
            minLength={3}
            maxLength={500}
            placeholder={t('fields.operatorNotePlaceholder')}
            rows={3}
          />
        </Field>
      ) : null}

      <aside className="mt-5" aria-label={t('labels.coverageLimitations')}>
        <ReviewNotice>{t('messages.limitation')}</ReviewNotice>
      </aside>

      {error ? (
        <StateNotice
          className="mt-5"
          kind="error"
          message={`${t('states.unavailable')}. ${error}`}
        />
      ) : null}

      {result ? <DiscoveryResult result={result} t={t} /> : null}

      <EvaluationHandoffStatus
        summary={handoff}
        failure={handoffError}
        retrying={retryingHandoffs}
        onRetry={retryIncompleteHandoffs}
        retryDisabled={!platformReasonReady}
      />
    </section>
  )
}

function EvaluationHandoffStatus({
  summary,
  failure,
  retrying,
  onRetry,
  retryDisabled,
}: {
  summary: EvaluationHandoffSummary | null
  failure: string | null
  retrying: boolean
  onRetry: () => void
  retryDisabled: boolean
}) {
  const t = useTranslations('settings.reviewCenter.sourceDiscovery')
  const incomplete = summary
    ? summary.counts.pending +
      summary.counts.processing +
      summary.counts.blocked +
      summary.counts.error
    : 0
  return (
    <section className="mt-6 border-t border-sara-color-border pt-5" aria-label={t('labels.handoffStatus')}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h3 className="text-sm font-semibold">{t('handoff.title')}</h3>
          <p className="mt-1 text-sm leading-6 text-sara-color-text-secondary">{t('handoff.description')}</p>
        </div>
        {summary && incomplete > 0 ? (
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={onRetry}
            loading={retrying}
            disabled={retryDisabled}
          >
            {t('handoff.retry')}
          </Button>
        ) : null}
      </div>
      {summary ? (
        <p className="mt-3 text-sm">
          <span className="font-medium">{summary.counts.materialized}</span>{' '}
          {t('handoff.delivered')}
          {' · '}
          <span className="font-medium">{incomplete}</span> {t('handoff.incomplete')}
        </p>
      ) : null}
      {failure ? (
        <StateNotice className="mt-3" kind="error" message={failure} />
      ) : null}
      {summary?.issues.length ? (
        <ReviewNotice className="mt-3">
          <ul className="grid gap-sara-2">
            {summary.issues.map((issue, index) => (
              <li key={`${issue.sourceLabel}-${issue.updatedAt}-${index}`}>
                <span className="font-medium">{issue.sourceLabel}</span>: {issue.message}
              </li>
            ))}
          </ul>
        </ReviewNotice>
      ) : null}
    </section>
  )
}

function DiscoveryResult({
  result,
  t,
}: {
  result: ReviewWorkMaterializationResult
  t: (key: string) => string
}) {
  return (
    <div className="mt-6 grid gap-sara-4" aria-live="polite">
      <div className="grid grid-cols-2 gap-sara-3 lg:grid-cols-4">
        <StatTile size="sm" label={t('results.discovered')} value={result.discoveredCount} />
        <StatTile size="sm" label={t('results.registered')} value={result.registeredCount} />
        <StatTile size="sm" label={t('results.alreadyPresent')} value={result.alreadyPresentCount} />
        <StatTile size="sm" label={t('results.failed')} value={result.failedCount} />
      </div>

      {result.discoveredCount === 0 ? (
        <p className="text-sm text-sara-color-text-secondary">{t('results.noneFound')}</p>
      ) : null}

      <LimitationList
        title={t('results.sourceLimitations')}
        items={result.limitations}
        heading="h3"
      />

      {result.failures.length > 0 ? (
        <div>
          <h3 className="text-sm font-semibold">{t('results.failedSources')}</h3>
          <ul className="mt-2 space-y-3 text-sm leading-6">
            {result.failures.map((failure, index) => (
              <li key={`${failure.sourceRef}-${index}`}>
                <p className="font-medium">{failure.message}</p>
                <p className="text-xs text-sara-color-text-secondary">
                  {t('results.referenceWithheld')} · {failure.code}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
