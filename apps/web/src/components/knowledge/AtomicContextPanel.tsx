'use client'

import {
  Alert,
  Card,
  Badge,
  StateNotice,
  Button,
  PanelCard,
  SaraIcon,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/design-system'
import { useLocale, useTranslations } from 'next-intl'
import {
  atomicContextContradictions,
  atomicContextEvents,
  atomicContextUnits,
  isAtomicContextV2,
  type AtomicContextAssertion,
  type AtomicContextEvidenceReference,
  type AtomicContextResult,
} from '@/lib/api/atomic-context'
import { cn } from '@/lib/utils'
import { Disclosure } from './Disclosure'
import styles from './knowledge.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export type AtomicContextPanelMode = 'loading' | 'ready' | 'error' | 'disabled'
export type AtomicContextPanelVariant = 'card' | 'embedded'

export interface AtomicContextPanelProps {
  mode: AtomicContextPanelMode
  context?: AtomicContextResult | null
  message?: string | null
  onRetry?: () => void
  onLoadMore?: () => void
  loadingMore?: boolean
  continuationError?: string | null
  variant?: AtomicContextPanelVariant
  className?: string
}

type ContentCondition = 'success' | 'empty' | 'partial' | 'stale'

// Accepts either envelope version. Units and contradictions are read through the accessors because
// v2 nests them under `current`; every other field this panel touches is identical across versions.
export function getAtomicContextCondition(context: AtomicContextResult): ContentCondition {
  const empty =
    atomicContextUnits(context).length === 0 && atomicContextContradictions(context).length === 0
  if (empty) return 'empty'
  if (
    context.freshness.state === 'stale' ||
    context.freshness.state === 'mixed' ||
    context.prepared_generation.state === 'stale' ||
    context.prepared_generation.state === 'mixed'
  ) {
    return 'stale'
  }
  if (context.status !== 'success' || context.coverage.status !== 'complete') return 'partial'
  return 'success'
}

function humanize(value: string): string {
  const spaced = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const normalized = spaced === spaced.toUpperCase() ? spaced.toLowerCase() : spaced
  return normalized.replace(/^./, (character) => character.toUpperCase())
}

function formatDateTime(value: string | null | undefined, locale: string, unknown: string): string {
  if (!value) return unknown
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return unknown
  return formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
}

function formatValue(value: unknown, unknown: string): string {
  if (value === null || value === undefined) return unknown
  if (typeof value === 'string') return value.length > 0 ? value : unknown
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value, null, 2) ?? unknown
}

function collectAssertions(context: AtomicContextResult): AtomicContextAssertion[] {
  return [
    ...atomicContextUnits(context).map((unit) => unit.assertion),
    ...atomicContextContradictions(context).flatMap((contradiction) => contradiction.assertions),
    // v2's timeline assertions carry their own evidence and limitations; excluding them would make
    // the evidence and limitation counts below understate a v2 response.
    ...atomicContextEvents(context).map((event) => event.assertion),
  ]
}

function collectEvidence(context: AtomicContextResult): AtomicContextEvidenceReference[] {
  const evidence = new Map<string, AtomicContextEvidenceReference>()
  for (const assertion of collectAssertions(context)) {
    for (const reference of assertion.lineage.evidence_refs) {
      evidence.set(reference.address_hash, reference)
    }
  }
  return [...evidence.values()]
}

function collectLimitations(context: AtomicContextResult): string[] {
  return [
    ...context.limitations,
    ...context.coverage.limitations,
    ...(isAtomicContextV2(context) ? (context.relations?.limitations ?? []) : []),
    ...collectAssertions(context).flatMap((assertion) => assertion.assessment.limitations),
  ].filter((value, index, all) => value && all.indexOf(value) === index)
}

function StatusBadge({ condition }: { condition: ContentCondition }) {
  const t = useTranslations('knowledge.atomicContextPanel')
  if (condition === 'success') {
    return (
      <Badge size="xs" tone="success" icon="status.success">
        {t('condition.current')}
      </Badge>
    )
  }
  if (condition === 'stale') {
    return (
      <Badge size="xs" tone="warning" icon="status.pending">
        {t('condition.stale')}
      </Badge>
    )
  }
  if (condition === 'partial') {
    return (
      <Badge size="xs" tone="info" icon="status.notStarted">
        {t('condition.partial')}
      </Badge>
    )
  }
  return (
    <Badge size="xs" tone="neutral" icon="status.notStarted">
      {t('condition.empty')}
    </Badge>
  )
}

function PanelHeader({ children }: { children?: React.ReactNode }) {
  const t = useTranslations('knowledge.atomicContextPanel')
  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0">
        <div className={`${styles.heading} flex items-center gap-2`}>
          <SaraIcon name="action.structureGrouped" size="md" decorative className="shrink-0" />
          <span>{t('title')}</span>
        </div>
        <p className={`${styles.text} mt-1 text-sara-color-text-muted`}>{t('description')}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

function RetryButton({ onRetry }: { onRetry?: () => void }) {
  const t = useTranslations('knowledge.atomicContextPanel')
  if (!onRetry) return null
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="neutral"
            size="sm"
            iconOnly
            icon="action.refresh"
            onClick={onRetry}
            aria-label={t('retry')}
          />
        </TooltipTrigger>
        <TooltipContent>{t('retry')}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function StateMessage({
  mode,
  message,
  onRetry,
}: {
  mode: Exclude<AtomicContextPanelMode, 'ready'>
  message?: string | null
  onRetry?: () => void
}) {
  const t = useTranslations('knowledge.atomicContextPanel')
  if (mode === 'loading') {
    const notice = t('loading.message')
    return (
      <div
        className="space-y-3"
        role="status"
        aria-live="polite"
        aria-label={t('loading.ariaLabel')}
      >
        <p className={`${styles.meta} text-sara-color-text-muted`}>{notice}</p>
        <Skeleton size="lg" />
        <Skeleton size="lg" />
      </div>
    )
  }

  const disabled = mode === 'disabled'
  return (
    <Alert
      tone={disabled ? 'neutral' : 'danger'}
      icon={disabled ? 'status.securityWarning' : 'status.danger'}
      role={disabled ? 'status' : 'alert'}
      aria-live={disabled ? 'polite' : 'assertive'}
      title={disabled ? t('state.disabledTitle') : t('state.unavailableTitle')}
      description={
        message || (disabled ? t('state.disabledDescription') : t('state.unavailableDescription'))
      }
    >
      <RetryButton onRetry={onRetry} />
    </Alert>
  )
}

function ReadyContent({
  context,
  onLoadMore,
  loadingMore,
  continuationError,
}: {
  context: AtomicContextResult
  onLoadMore?: () => void
  loadingMore?: boolean
  continuationError?: string | null
}) {
  const t = useTranslations('knowledge.atomicContextPanel')
  const locale = useLocale()
  const stateLabel = (value: string) => {
    const labels: Record<string, string> = {
      success: t('values.success'),
      partial: t('values.partial'),
      unknown: t('values.unknown'),
      unavailable: t('values.unavailable'),
      current: t('values.current'),
      stale: t('values.stale'),
      mixed: t('values.mixed'),
      complete: t('values.complete'),
      preparing: t('values.preparing'),
      blocked: t('values.blocked'),
      error: t('values.error'),
      missing: t('values.missing'),
      expired: t('values.expired'),
      unprepared: t('values.unprepared'),
      ready: t('values.ready'),
      tombstoned: t('values.tombstoned'),
      supported: t('values.supported'),
      partially_supported: t('values.partiallySupported'),
      contradicted: t('values.contradicted'),
      not_supported: t('values.notSupported'),
      supersedes: t('values.supersedes'),
      superseded_by: t('values.supersededBy'),
      invalidated: t('values.invalidated'),
      derived_from: t('values.derivedFrom'),
      supports: t('values.supports'),
      contradicts: t('values.contradicts'),
      inferred_business_relation: t('values.inferredBusinessRelation'),
      object_link: t('values.objectLink'),
      transition: t('values.transition'),
      derivation_source: t('values.derivationSource'),
      evidence: t('values.evidence'),
      relation_candidate: t('values.relationCandidate'),
      none: t('values.none'),
      detected: t('values.detected'),
    }
    return Object.prototype.hasOwnProperty.call(labels, value) ? labels[value] : humanize(value)
  }
  const condition = getAtomicContextCondition(context)
  const units = atomicContextUnits(context)
  const contradictions = atomicContextContradictions(context)
  const events = atomicContextEvents(context)
  const evidence = collectEvidence(context)
  const relations = isAtomicContextV2(context) ? context.relations : undefined
  const limitations = collectLimitations(context)
  const omissions = Object.entries(context.omissions).filter(
    ([key, value]) => key !== 'total_count' && value > 0
  )

  return (
    <div className="space-y-5">
      <p className="sr-only" role="status" aria-live="polite">
        {t('loadedAnnouncement', {
          state: stateLabel(condition),
          coverage: stateLabel(context.coverage.status),
          freshness: stateLabel(context.freshness.state),
        })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge size="xs" icon={false}>
          {t('coverageBadge', { value: stateLabel(context.coverage.status) })}
        </Badge>
        <Badge size="xs" icon={false}>
          {t('freshnessBadge', { value: stateLabel(context.freshness.state) })}
        </Badge>
        <Badge size="xs" icon={false}>
          {t('evidenceRefs', { count: context.coverage.evidence_ref_count })}
        </Badge>
      </div>

      {condition === 'empty' ? <StateNotice kind="empty" message={t('emptyContext')} /> : null}

      {condition === 'stale' ? (
        <Alert
          tone="warning"
          density="compact"
          icon="status.pending"
          role="note"
          description={t('staleWarning')}
        />
      ) : null}

      {units.length > 0 ? (
        <section aria-labelledby="atomic-current-units" className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <h4 id="atomic-current-units" className={styles.strong}>
              {t('sections.currentUnits')}
            </h4>
            <span className={`${styles.meta} text-sara-color-text-muted`}>
              {t('shown', { count: units.length })}
            </span>
          </div>
          <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
            {units.map(({ head, assertion }) => (
              <Card key={assertion.unit_id} size="sm" className="min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className={`${styles.smallStrong} text-sara-color-text-muted`}>
                    {humanize(head.label_key)}
                  </div>
                  <Badge size="xs" icon={false}>
                    {stateLabel(assertion.assessment.support_state)}
                  </Badge>
                </div>
                <p className={`${styles.text} mt-2 whitespace-pre-wrap break-words`}>
                  {formatValue(assertion.value, t('values.unknown'))}
                </p>
                <div
                  className={`${styles.meta} mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sara-color-text-muted`}
                >
                  <span>
                    {t('observed', {
                      datetime: formatDateTime(assertion.observed_at, locale, t('values.unknown')),
                    })}
                  </span>
                  <span>
                    {t('evidenceRefs', { count: assertion.lineage.evidence_refs.length })}
                  </span>
                </div>
              </Card>
            ))}
          </div>
        </section>
      ) : null}

      {isAtomicContextV2(context) ? (
        <section aria-labelledby="atomic-relations" className="min-w-0 space-y-2">
          <h4 id="atomic-relations" className={styles.strong}>
            {t('sections.derivedRelations')}
          </h4>
          {relations ? (
            <>
              <p className={`${styles.meta} text-sara-color-text-muted`}>
                {t('relations.coverage', { state: stateLabel(relations.coverage.state) })}{' '}
                {relations.coverage.state === 'complete'
                  ? t('relations.coverageComplete')
                  : t('relations.coverageIncomplete')}
              </p>
              {relations.coverage.state === 'unknown' ? (
                <p role="status" className={`${styles.meta} text-sara-color-status-warning-text`}>
                  {t('relations.unchecked')}
                </p>
              ) : relations.entries.length === 0 ? (
                <StateNotice
                  kind="empty"
                  message={
                    relations.coverage.state === 'complete'
                      ? t('relations.emptyComplete')
                      : t('relations.emptyIncomplete')
                  }
                />
              ) : (
                <ul className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
                  {relations.entries.map((relation, index) => (
                    <li
                      key={`${relation.relation_class}-${relation.observed_at}-${index}`}
                      className="min-w-0"
                    >
                      <Card size="sm">
                        <div className={styles.meta}>
                          <div className={styles.strong}>{stateLabel(relation.relation_class)}</div>
                          <div className="mt-1 break-words text-sara-color-text-muted">
                            {humanize(relation.reason_code)} · {stateLabel(relation.owner)}
                          </div>
                        </div>
                      </Card>
                    </li>
                  ))}
                </ul>
              )}
              {relations.coverage.state === 'partial' ? (
                <p role="status" className={`${styles.meta} text-sara-color-status-warning-text`}>
                  {t('relations.partialWarning')}
                </p>
              ) : null}
            </>
          ) : (
            <StateNotice kind="empty" message={t('relations.notLoaded')} />
          )}
        </section>
      ) : null}

      {contradictions.length > 0 ? (
        <section aria-labelledby="atomic-contradictions" className="space-y-2">
          <div className="flex items-center gap-2 text-sara-color-status-warning-text">
            <SaraIcon name="status.fileWarning" size="md" decorative />
            <h4 id="atomic-contradictions" className={styles.strong}>
              {t('sections.contradictions')}
            </h4>
          </div>
          {contradictions.map((contradiction) => (
            <Card key={contradiction.contradiction_group_id} size="sm" role="article">
              <div className={`${styles.smallStrong} text-sara-color-status-warning-text`}>
                {humanize(contradiction.head.label_key)}
              </div>
              <div className="mt-2 space-y-2">
                {contradiction.assertions.map((assertion) => (
                  <div
                    key={assertion.unit_id}
                    className="border-t border-sara-color-border-quiet pt-2"
                  >
                    <div className={`${styles.text} whitespace-pre-wrap break-words`}>
                      {formatValue(assertion.value, t('values.unknown'))}
                    </div>
                    <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                      {t('assertionEvidenceAndObserved', {
                        count: assertion.lineage.evidence_refs.length,
                        datetime: formatDateTime(
                          assertion.observed_at,
                          locale,
                          t('values.unknown')
                        ),
                      })}
                    </div>
                  </div>
                ))}
              </div>
              {contradiction.omitted_assertion_count > 0 ? (
                <p className={`${styles.meta} mt-2 text-sara-color-status-warning-text`}>
                  {t('additionalAssertionsOmitted', {
                    count: contradiction.omitted_assertion_count,
                  })}
                </p>
              ) : null}
            </Card>
          ))}
        </section>
      ) : null}

      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        <section aria-labelledby="atomic-evidence" className="min-w-0 space-y-2">
          <h4 id="atomic-evidence" className={styles.strong}>
            {t('sections.evidenceReferences')}
          </h4>
          {evidence.length > 0 ? (
            <div className="space-y-2">
              {evidence.slice(0, 12).map((reference) => (
                <Card key={reference.address_hash} size="sm">
                  <div className={styles.meta}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={styles.strong}>{humanize(reference.object_type)}</span>
                      <Badge size="xs" icon={false}>
                        {humanize(reference.role)}
                      </Badge>
                      <Badge size="xs" icon={false}>
                        {humanize(reference.trust_tier)}
                      </Badge>
                    </div>
                    <div className="mt-1 text-sara-color-text-muted">
                      {humanize(reference.locator_type)} -{' '}
                      {t('observed', {
                        datetime: formatDateTime(
                          reference.observed_at,
                          locale,
                          t('values.unknown')
                        ),
                      })}
                    </div>
                  </div>
                </Card>
              ))}
              {evidence.length > 12 ? (
                <p className={`${styles.meta} text-sara-color-text-muted`}>
                  {t('moreEvidenceRefs', { count: evidence.length - 12 })}
                </p>
              ) : null}
            </div>
          ) : (
            <StateNotice kind="empty" message={t('noEvidenceRefs')} />
          )}
        </section>

        <section aria-labelledby="atomic-coverage" className="min-w-0 space-y-2">
          <h4 id="atomic-coverage" className={styles.strong}>
            {t('sections.coverageAndOmissions')}
          </h4>
          <dl className={`${styles.meta} grid grid-cols-2 gap-2`}>
            <Card size="sm">
              <dt className="text-sara-color-text-muted">{t('sections.currentUnits')}</dt>
              <dd className={`${styles.strong} mt-1`}>{context.coverage.current_unit_count}</dd>
            </Card>
            <Card size="sm">
              <dt className="text-sara-color-text-muted">{t('sections.contradictions')}</dt>
              <dd className={`${styles.strong} mt-1`}>{context.coverage.contradiction_count}</dd>
            </Card>
            <Card size="sm">
              <dt className="text-sara-color-text-muted">{t('metrics.headsScanned')}</dt>
              <dd className={`${styles.strong} mt-1`}>{context.coverage.scanned_head_count}</dd>
            </Card>
            <Card size="sm">
              <dt className="text-sara-color-text-muted">{t('metrics.omittedTotal')}</dt>
              <dd className={`${styles.strong} mt-1`}>
                {Math.max(context.omissions.total_count, context.omitted_count)}
              </dd>
            </Card>
            {/* v2 only. v1 has no timeline section, so the tile is absent rather than showing a
                zero that would read as "no history found" when the version simply cannot report
                one. The events themselves are not listed here -- a timeline view is its own
                surface -- but their count and their evidence are no longer invisible. */}
            {events.length > 0 || isAtomicContextV2(context) ? (
              <Card size="sm">
                <dt className="text-sara-color-text-muted">{t('metrics.timelineEvents')}</dt>
                <dd className={`${styles.strong} mt-1`}>{events.length}</dd>
              </Card>
            ) : null}
          </dl>
          {omissions.length > 0 ? (
            <ul className={`${styles.meta} space-y-1 text-sara-color-text-muted`}>
              {omissions.map(([key, count]) => (
                <li key={key} className="flex justify-between gap-3">
                  <span>{humanize(key.replace(/_count$/, ''))}</span>
                  <span className={`${styles.strong} text-sara-color-text-primary`}>{count}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className={`${styles.meta} text-sara-color-text-muted`}>{t('noOmissions')}</p>
          )}
          {context.coverage.missing_sources.map((source) => (
            <div
              key={source.reason_code}
              className={`${styles.meta} text-sara-color-status-warning-text`}
            >
              {humanize(source.reason_code)}: {source.count}
            </div>
          ))}
        </section>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        <section aria-labelledby="atomic-freshness" className="space-y-2">
          <h4 id="atomic-freshness" className={styles.strong}>
            {t('sections.freshness')}
          </h4>
          <Card size="sm">
            <div className={`${styles.meta} text-sara-color-text-muted`}>
              <div className={`${styles.strong} text-sara-color-text-primary`}>
                {stateLabel(context.freshness.state)}
              </div>
              <div className="mt-1">
                {t('latestUnitUpdate', {
                  datetime: formatDateTime(
                    context.freshness.latest_head_updated_at,
                    locale,
                    t('values.unknown')
                  ),
                })}
              </div>
              <div className="mt-1">
                {t('oldestSourceObserved', {
                  datetime: formatDateTime(
                    context.freshness.oldest_source_observed_at,
                    locale,
                    t('values.unknown')
                  ),
                })}
              </div>
            </div>
          </Card>
        </section>

        <section aria-labelledby="atomic-generation" className="space-y-2">
          <h4 id="atomic-generation" className={styles.strong}>
            {t('sections.preparedGeneration')}
          </h4>
          <Card size="sm">
            <div className={`${styles.meta} text-sara-color-text-muted`}>
              <div className={`${styles.strong} text-sara-color-text-primary`}>
                {stateLabel(context.prepared_generation.state)}
              </div>
              <div className="mt-1">
                {t('latestGeneration', {
                  value:
                    context.prepared_generation.latest_generation_number ?? t('values.unknown'),
                })}
              </div>
              <div className="mt-1">
                {t('requirementsReported', {
                  count: context.prepared_generation.requirements.length,
                })}
              </div>
              {context.prepared_generation.omitted_count > 0 ? (
                <div className="mt-1">
                  {t('requirementsOmitted', { count: context.prepared_generation.omitted_count })}
                </div>
              ) : null}
            </div>
          </Card>
        </section>
      </div>

      <section aria-labelledby="atomic-limitations" className="space-y-2">
        <h4 id="atomic-limitations" className={styles.strong}>
          {t('sections.limitations')}
        </h4>
        {limitations.length > 0 ? (
          <Alert tone="info" density="compact" icon="status.info">
            <ul className={`${styles.meta} space-y-1`}>
              {limitations.map((limitation) => (
                <li key={limitation}>{humanize(limitation)}</li>
              ))}
            </ul>
          </Alert>
        ) : (
          <StateNotice kind="empty" message={t('noLimitations')} />
        )}
      </section>

      {context.continuation_ref ? (
        <Card
          size="sm"
          className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className={`${styles.text} min-w-0`}>
            <div className={styles.strong}>{t('continuation.availableTitle')}</div>
            <div className={`${styles.meta} text-sara-color-text-muted`}>
              {t('continuation.availableDescription')}
            </div>
          </div>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.structureGrouped"
            onClick={onLoadMore}
            loading={loadingMore}
            disabled={!onLoadMore}
          >
            {loadingMore ? t('continuation.loading') : t('continuation.loadMore')}
          </Button>
        </Card>
      ) : (
        <p className={`${styles.meta} text-sara-color-text-muted`}>{t('continuation.none')}</p>
      )}

      {continuationError ? (
        <Alert
          tone="danger"
          density="compact"
          icon="status.danger"
          description={t('continuation.error', { error: continuationError })}
        />
      ) : null}

      <Disclosure label={t('technicalDetails.title')}>
        <div className={styles.stack}>
          <dl className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="min-w-0">
              <dt>{t('technicalDetails.schema')}</dt>
              <dd className={`${styles.mono} break-all text-sara-color-text-primary`}>
                {context.schema}
              </dd>
            </div>
            <div className="min-w-0">
              <dt>{t('technicalDetails.unitSetHash')}</dt>
              <dd className={`${styles.mono} break-all text-sara-color-text-primary`}>
                {context.unit_set_hash}
              </dd>
            </div>
            <div className="min-w-0">
              <dt>{t('technicalDetails.preparedGenerationRef')}</dt>
              <dd className={`${styles.mono} break-all text-sara-color-text-primary`}>
                {context.prepared_generation.generation_ref}
              </dd>
            </div>
            <div className="min-w-0">
              <dt>{t('technicalDetails.continuationRef')}</dt>
              <dd className={`${styles.mono} break-all text-sara-color-text-primary`}>
                {context.continuation_ref || t('values.none')}
              </dd>
            </div>
          </dl>
          {context.prepared_generation.requirements.length > 0 ? (
            <div>
              <div className={`${styles.strong} text-sara-color-text-primary`}>
                {t('technicalDetails.preparedRequirements')}
              </div>
              <ul className="mt-1 space-y-1">
                {context.prepared_generation.requirements.map((requirement) => (
                  <li key={`${requirement.profile_key}:${requirement.lane_id}`}>
                    {humanize(requirement.profile_key)} - {stateLabel(requirement.readiness_status)}{' '}
                    - {stateLabel(requirement.freshness_status)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {evidence.length > 0 ? (
            <div>
              <div className={`${styles.strong} text-sara-color-text-primary`}>
                {t('technicalDetails.evidenceAddresses')}
              </div>
              <ul className="mt-1 space-y-1">
                {evidence.map((reference) => (
                  <li key={reference.address_hash} className={`${styles.mono} break-all`}>
                    {t('technicalDetails.evidenceAddress', {
                      address: reference.address_hash,
                      version: reference.source_version,
                    })}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </Disclosure>
    </div>
  )
}

export function AtomicContextPanel({
  mode,
  context,
  message,
  onRetry,
  onLoadMore,
  loadingMore = false,
  continuationError,
  variant = 'card',
  className,
}: AtomicContextPanelProps) {
  const t = useTranslations('knowledge.atomicContextPanel')
  const content =
    mode === 'ready' && context ? (
      <ReadyContent
        context={context}
        onLoadMore={onLoadMore}
        loadingMore={loadingMore}
        continuationError={continuationError}
      />
    ) : (
      <StateMessage mode={mode === 'ready' ? 'error' : mode} message={message} onRetry={onRetry} />
    )

  if (variant === 'embedded') {
    return (
      <section data-testid="atomic-context-panel" className={cn('min-w-0 space-y-4', className)}>
        <PanelHeader>
          {mode === 'ready' ? (
            <StatusBadge condition={getAtomicContextCondition(context!)} />
          ) : null}
        </PanelHeader>
        {content}
      </section>
    )
  }

  return (
    <PanelCard
      data-testid="atomic-context-panel"
      className={className}
      title={t('title')}
      description={t('description')}
      icon="action.structureGrouped"
      actions={
        mode === 'ready' ? (
          <StatusBadge condition={getAtomicContextCondition(context!)} />
        ) : undefined
      }
    >
      <div className="min-w-0">{content}</div>
    </PanelCard>
  )
}
