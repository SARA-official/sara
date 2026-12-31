'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Card,
  ListRow,
  SearchField,
  Skeleton,
  StateNotice,
} from '@/design-system'
import type {
  AtomicAssertion,
  AtomicEvidence,
  AtomicRelationCandidate,
  AtomicSupport,
  AtomicTransition,
  AtomicUnitDetail,
  AtomicUnitListItem,
  GovernedActionPreview,
  PermittedGovernedAction,
} from '@/lib/api/review-center-advanced'
import { GovernedActionDialog, type GovernedActionInput } from './GovernedActionDialog'
import { formatReviewDate, LimitationList, ReviewNotice, TechnicalDetails } from './shared'

const ATOMIC_STATE_VALUES = new Set([
  'scope',
  'tenant',
  'restricted',
  'audit_only',
  'pending',
  'needs_review',
  'accepted',
  'rejected',
  'abstained',
  'expired',
  'superseded',
  'supported',
  'partially_supported',
  'unknown',
  'contradicted',
  'not_supported',
  'current',
  'stale',
  'retracted',
  'deleted',
  'unreviewed',
  'system_confirmed',
  'user_confirmed',
  'user_rejected',
  'review_required',
  'inactive',
  'active',
  'invalidated',
  'archived',
  'contested',
  'hidden',
  'mixed',
])

function atomicStateLabel(
  item: { value: string; label: string },
  t: (key: string) => string
): string {
  const canonical = item.value
    .replace(/[._-]+/g, ' ')
    .trim()
    .toLowerCase()
  return ATOMIC_STATE_VALUES.has(item.value) && item.label.trim().toLowerCase() === canonical
    ? t(`finiteStates.${item.value}`)
    : item.label
}

interface AtomicUnitExplorerProps {
  items: AtomicUnitListItem[]
  selected: AtomicUnitDetail | null
  searchValue: string
  onSearchChange: (value: string) => void
  onSelect: (reference: string) => void
  onPreviewAction: (
    action: string,
    targetReference: string,
    input: GovernedActionInput
  ) => Promise<GovernedActionPreview>
  onConfirmAction: (preview: GovernedActionPreview) => Promise<void>
  onConfirmed?: () => void
  loading?: boolean
  detailLoading?: boolean
  detailMessage?: string | null
  limitations?: string[]
  nextCursor?: string | null
  onLoadMore?: () => void
}

interface ActionContext {
  title: string
  actions: PermittedGovernedAction[]
}

export function AtomicUnitExplorer({
  items,
  selected,
  searchValue,
  onSearchChange,
  onSelect,
  onPreviewAction,
  onConfirmAction,
  onConfirmed,
  loading = false,
  detailLoading = false,
  detailMessage = null,
  limitations = [],
  nextCursor = null,
  onLoadMore,
}: AtomicUnitExplorerProps) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  const locale = useLocale()
  const [actionContext, setActionContext] = useState<ActionContext | null>(null)

  return (
    <section
      aria-label={t('labels.explorer')}
      className="grid min-w-0 items-start gap-sara-4 lg:grid-cols-3"
    >
      <Card size="xs" className="min-w-0">
        <SearchField
          id="atomic-unit-search"
          aria-label={t('fields.searchLabel')}
          value={searchValue}
          onChange={onSearchChange}
          placeholder={t('fields.searchPlaceholder')}
          clearLabel={t('actions.clearSearch')}
          loading={loading}
          loadingLabel={t('states.loading')}
        />
        <ul aria-label={t('labels.results')} className="mt-sara-2 max-h-[var(--sara-measure-mobile-sheet-max-block-size)] overflow-y-auto">
          {items.map((item) => (
            <li key={item.reference}>
              <ListRow
                onClick={() => onSelect(item.reference)}
                selected={selected?.reference === item.reference}
                title={item.name}
                preview={
                  item.description ? `${item.type.label} · ${item.description}` : item.type.label
                }
                meta={
                  <>
                    {t('values.assertionCount', { count: item.assertionCount })} ·{' '}
                    {atomicStateLabel(item.freshness, t)} · {atomicStateLabel(item.visibility, t)}
                    <br />
                    {t('values.updated', {
                      date: formatReviewDate(
                        item.updatedAt,
                        locale,
                        t('values.notRecorded'),
                        t('values.unavailable')
                      ),
                    })}
                  </>
                }
              />
            </li>
          ))}
        </ul>
        {!loading && items.length === 0 ? (
          <StateNotice className="p-sara-2" kind="filteredEmpty" message={t('states.noMatches')} />
        ) : null}
        {loading && items.length === 0 ? (
          <div className="mt-sara-2 grid gap-sara-2" aria-hidden="true">
            {[0, 1, 2, 3].map((row) => (
              <Skeleton key={row} size="lg" />
            ))}
          </div>
        ) : null}
        {nextCursor && onLoadMore ? (
          <Button
            className="mt-sara-2 w-full"
            variant="neutral"
            size="sm"
            loading={loading}
            onClick={onLoadMore}
          >
            {t('actions.loadMore')}
          </Button>
        ) : null}
        <Limitations items={limitations} />
      </Card>

      <Card size="lg" className="min-w-0 lg:col-span-2">
        {detailLoading ? (
          <div className="grid gap-sara-3" role="status" aria-busy="true">
            <span className="sr-only">{t('states.loadingDetail')}</span>
            <Skeleton size="md" className="max-w-xs" />
            <Skeleton size="sm" />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </div>
        ) : detailMessage ? (
          <Alert density="compact" tone="danger" icon="status.error" description={detailMessage} />
        ) : selected ? (
          <AtomicObjectDetail detail={selected} onReviewActions={setActionContext} />
        ) : (
          <StateNotice kind="empty" message={t('states.selectObject')} />
        )}
      </Card>

      {actionContext ? (
        <GovernedActionDialog
          open
          onOpenChange={(open) => {
            if (!open) setActionContext(null)
          }}
          title={actionContext.title}
          actions={actionContext.actions}
          onPreview={(action, input) => {
            const selectedAction = actionContext.actions.find((item) => item.value === action)
            if (!selectedAction?.available || !selectedAction.targetReference) {
              return Promise.reject(new Error('This action is not currently available.'))
            }
            return onPreviewAction(action, selectedAction.targetReference, input)
          }}
          onConfirm={async (preview) => {
            await onConfirmAction(preview as GovernedActionPreview)
            onConfirmed?.()
          }}
        />
      ) : null}
    </section>
  )
}

function AtomicObjectDetail({
  detail,
  onReviewActions,
}: {
  detail: AtomicUnitDetail
  onReviewActions: (context: ActionContext) => void
}) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  return (
    <article aria-labelledby="atomic-object-detail-heading">
      <div className="border-b border-sara-color-border pb-5">
        <p className="text-sm text-sara-color-text-secondary">{detail.object.type.label}</p>
        <h2 id="atomic-object-detail-heading" className="mt-1 text-xl font-semibold">
          {detail.object.name}
        </h2>
        {detail.object.description ? (
          <p className="mt-2 text-sm leading-6 text-sara-color-text-secondary">
            {detail.object.description}
          </p>
        ) : null}
      </div>

      <dl className="grid border-b border-sara-color-border sm:grid-cols-2 lg:grid-cols-4">
        <SummaryValue label={t('labels.state')} value={atomicStateLabel(detail.state, t)} />
        <SummaryValue label={t('labels.support')} value={atomicStateLabel(detail.support, t)} />
        <SummaryValue label={t('labels.freshness')} value={atomicStateLabel(detail.freshness, t)} />
        <SummaryValue
          label={t('labels.visibility')}
          value={atomicStateLabel(detail.visibility, t)}
        />
      </dl>

      <section className="py-5" aria-labelledby="atomic-assertions-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="atomic-assertions-heading" className="font-semibold">
            {t('labels.assertions')}
          </h3>
          <span className="text-xs text-sara-color-text-secondary">{detail.coverage.state.label}</span>
        </div>
        <div className="mt-3 divide-y divide-sara-color-border border-y border-sara-color-border">
          {detail.assertions.map((assertion, index) => (
            <AssertionDetail
              key={`${assertion.label.value}-${index}`}
              assertion={assertion}
              onReviewActions={onReviewActions}
            />
          ))}
          {detail.assertions.length === 0 ? (
            <p className="py-4 text-sm text-sara-color-text-secondary">
              {t('states.noAssertions')}
            </p>
          ) : null}
        </div>
        {detail.coverage.omittedCount > 0 ? (
          <p className="mt-3 text-sm text-sara-color-status-warning-text">
            {t('states.omittedAssertions', { count: detail.coverage.omittedCount })}
          </p>
        ) : null}
      </section>

      <section
        className="border-t border-sara-color-border py-5"
        aria-labelledby="relation-candidates-heading"
      >
        <h3 id="relation-candidates-heading" className="font-semibold">
          {t('labels.relationCandidates')}
        </h3>
        <div className="mt-3 divide-y divide-sara-color-border border-y border-sara-color-border">
          {detail.relationCandidates.map((relation, index) => (
            <RelationDetail
              key={`${relation.relation.value}-${relation.source.name}-${relation.target.name}-${index}`}
              relation={relation}
              onReviewActions={onReviewActions}
            />
          ))}
          {detail.relationCandidates.length === 0 ? (
            <p className="py-4 text-sm text-sara-color-text-secondary">
              {t('states.noRelations')}
            </p>
          ) : null}
        </div>
      </section>

      <Limitations items={detail.limitations} />
      <div className="mt-5">
        <TechnicalDetails items={detail.technical} />
      </div>
    </article>
  )
}

function AssertionDetail({
  assertion,
  onReviewActions,
}: {
  assertion: AtomicAssertion
  onReviewActions: (context: ActionContext) => void
}) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  const locale = useLocale()
  return (
    <article className="py-5">
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:justify-between">
        <div className="min-w-0">
          <p className="text-xs font-medium text-sara-color-text-secondary">{assertion.label.label}</p>
          <h4 className="mt-1 font-semibold">
            {assertion.assertion?.text ?? t('states.noAssertionValue')}
          </h4>
          {assertion.assertion ? (
            <p className="mt-1 text-xs text-sara-color-text-secondary">{assertion.assertion.kind.label}</p>
          ) : null}
        </div>
        <Badge icon={false}>{atomicStateLabel(assertion.state, t)}</Badge>
      </div>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <SupportDetail support={assertion.support} />
        <div>
          <h5 className="text-xs font-semibold text-sara-color-text-secondary">{t('labels.freshness')}</h5>
          <p className="mt-1 text-sm">{atomicStateLabel(assertion.freshness.state, t)}</p>
          <p className="mt-1 text-xs text-sara-color-text-secondary">
            {t('values.observedUpdated', {
              observed: formatReviewDate(
                assertion.freshness.observedAt,
                locale,
                t('values.notRecorded'),
                t('values.unavailable')
              ),
              updated: formatReviewDate(
                assertion.freshness.headUpdatedAt,
                locale,
                t('values.notRecorded'),
                t('values.unavailable')
              ),
            })}
          </p>
          <p className="mt-1 text-xs text-sara-color-text-secondary">
            {t('values.validRange', {
              from: formatReviewDate(
                assertion.freshness.validFrom,
                locale,
                t('values.notRecorded'),
                t('values.unavailable')
              ),
              until: formatReviewDate(
                assertion.freshness.validUntil,
                locale,
                t('values.notRecorded'),
                t('values.unavailable')
              ),
            })}
          </p>
        </div>
      </div>
      <EvidenceList items={assertion.evidence} />
      {assertion.contradictions.length > 0 ? (
        <ReviewNotice className="mt-4" tone="danger" heading="h5" title={t('labels.contradictions')}>
          {assertion.contradictions.map((item, index) => (
            <div key={`${item.assertion.text}-${index}`} className="mt-2 text-sm">
              <p>{item.assertion.text}</p>
              <p className="text-xs text-sara-color-text-secondary">
                {atomicStateLabel(item.support.state, t)}
              </p>
              <Limitations items={item.limitations} compact />
            </div>
          ))}
        </ReviewNotice>
      ) : null}
      <TransitionList items={assertion.transitions} />
      <p className="mt-4 text-xs text-sara-color-text-secondary">
        {t('labels.visibility')}: {atomicStateLabel(assertion.visibility, t)}
      </p>
      <Limitations items={assertion.limitations} compact />
      {assertion.technical && assertion.technical.length > 0 ? (
        <div className="mt-4">
          <TechnicalDetails items={assertion.technical} />
        </div>
      ) : null}
      <ActionButton
        title={t('titles.reviewAssertion', { label: assertion.label.label })}
        actions={assertion.actions}
        onReviewActions={onReviewActions}
      />
    </article>
  )
}

function RelationDetail({
  relation,
  onReviewActions,
}: {
  relation: AtomicRelationCandidate
  onReviewActions: (context: ActionContext) => void
}) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  const locale = useLocale()
  return (
    <article className="py-5">
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:justify-between">
        <div>
          <p className="text-xs text-sara-color-text-secondary">{relation.relation.label}</p>
          <h4 className="mt-1 font-semibold">
            {t('values.transitionFromTo', { from: relation.source.name, to: relation.target.name })}
          </h4>
          <p className="mt-1 text-xs text-sara-color-text-secondary">
            {t('values.relationTypes', {
              source: relation.source.type.label,
              target: relation.target.type.label,
            })}
          </p>
        </div>
        <Badge icon={false}>{atomicStateLabel(relation.state, t)}</Badge>
      </div>
      <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
        <LabelValue label={t('labels.supportSource')} value={relation.support.source.label} />
        <LabelValue label={t('labels.policy')} value={relation.support.policy.label} />
        <LabelValue
          label={t('labels.confidence')}
          value={`${Math.round(relation.support.confidence * 100)}%`}
        />
        <LabelValue
          label={t('labels.updated')}
          value={formatReviewDate(
            relation.freshness.updatedAt,
            locale,
            t('values.notRecorded'),
            t('values.unavailable')
          )}
        />
        <LabelValue
          label={t('labels.expires')}
          value={formatReviewDate(
            relation.freshness.expiresAt,
            locale,
            t('values.notRecorded'),
            t('values.unavailable')
          )}
        />
        <LabelValue
          label={t('labels.visibility')}
          value={atomicStateLabel(relation.visibility, t)}
        />
      </dl>
      <EvidenceList items={relation.evidence} />
      {relation.contradictions.length > 0 ? (
        <ReviewNotice className="mt-4" tone="danger" heading="h5" title={t('labels.contradictions')}>
          <ul className="mt-2 space-y-1 text-sm text-sara-color-text-secondary">
            {relation.contradictions.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </ReviewNotice>
      ) : null}
      <TransitionList items={relation.transitions} />
      <Limitations items={relation.limitations} compact />
      {relation.technical && relation.technical.length > 0 ? (
        <div className="mt-4">
          <TechnicalDetails items={relation.technical} />
        </div>
      ) : null}
      <ActionButton
        title={t('titles.reviewRelation', { label: relation.relation.label })}
        actions={relation.actions}
        onReviewActions={onReviewActions}
      />
    </article>
  )
}

function SupportDetail({ support }: { support: AtomicSupport | null }) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  if (!support) {
    return (
      <div>
        <h5 className="text-xs font-semibold text-sara-color-text-secondary">{t('labels.support')}</h5>
        <p className="mt-1 text-sm">{t('states.noSupport')}</p>
      </div>
    )
  }
  return (
    <div>
      <h5 className="text-xs font-semibold text-sara-color-text-secondary">{t('labels.support')}</h5>
      <p className="mt-1 text-sm">{atomicStateLabel(support.state, t)}</p>
      <p className="mt-1 text-xs text-sara-color-text-secondary">
        {atomicStateLabel(support.confirmation, t)} · {support.authority.label} ·{' '}
        {support.confidence.kind.label}
        {support.confidence.score === null
          ? ''
          : ` (${Math.round(support.confidence.score * 100)}%)`}
      </p>
    </div>
  )
}

function EvidenceList({ items }: { items: AtomicEvidence[] }) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  const locale = useLocale()
  return (
    <section className="mt-4">
      <h5 className="text-xs font-semibold text-sara-color-text-secondary">{t('labels.evidence')}</h5>
      {items.length > 0 ? (
        <ul className="mt-2 space-y-2">
          {items.map((item, index) => (
            <li key={`${item.label}-${item.source.name}-${index}`} className="text-sm">
              <p className="font-medium">{item.label}</p>
              <p className="text-xs text-sara-color-text-secondary">
                {item.source.name} · {item.source.type.label} · {item.role.label} ·{' '}
                {item.trust.label}
              </p>
              <p className="mt-1 text-xs text-sara-color-text-secondary">
                {t('values.evidenceObserved', {
                  date: formatReviewDate(
                    item.observedAt,
                    locale,
                    t('values.notRecorded'),
                    t('values.unavailable')
                  ),
                  visibility: atomicStateLabel(item.visibility, t),
                })}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-sara-color-text-secondary">{t('states.noEvidence')}</p>
      )}
    </section>
  )
}

function TransitionList({ items }: { items: AtomicTransition[] }) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  const locale = useLocale()
  if (items.length === 0) return null
  return (
    <section className="mt-4">
      <h5 className="text-xs font-semibold text-sara-color-text-secondary">{t('labels.transitions')}</h5>
      <ol className="mt-2 space-y-2">
        {items.map((item, index) => (
          <li key={`${item.transition.value}-${item.effectiveAt}-${index}`} className="text-sm">
            <p className="font-medium">{item.transition.label}</p>
            <p className="text-xs text-sara-color-text-secondary">
              {t('values.transitionFromTo', {
                from: item.from ? atomicStateLabel(item.from, t) : t('values.noPriorState'),
                to: atomicStateLabel(item.to, t),
              })}{' '}
              ·{' '}
              {formatReviewDate(
                item.effectiveAt,
                locale,
                t('values.notRecorded'),
                t('values.unavailable')
              )}
            </p>
            <p className="mt-1 text-xs text-sara-color-text-secondary">{item.reason}</p>
          </li>
        ))}
      </ol>
    </section>
  )
}

function ActionButton({
  title,
  actions,
  onReviewActions,
}: {
  title: string
  actions: PermittedGovernedAction[]
  onReviewActions: (context: ActionContext) => void
}) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  if (actions.length === 0) return null
  return (
    <div className="mt-4 flex justify-end">
      <Button variant="secondary" size="sm" onClick={() => onReviewActions({ title, actions })}>
        {t('actions.review')}
      </Button>
    </div>
  )
}

function SummaryValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 border-b border-sara-color-border px-4 py-4 last:border-b-0 sm:border-b-0 sm:border-r sm:last:border-r-0">
      <dt className="text-xs text-sara-color-text-secondary">{label}</dt>
      <dd className="mt-1 break-words text-sm font-medium">{value}</dd>
    </div>
  )
}

function LabelValue({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-sara-color-text-secondary">{label}</dt>
      <dd className="mt-1 font-medium">{value}</dd>
    </div>
  )
}

function Limitations({ items }: { items: string[]; compact?: boolean }) {
  const t = useTranslations('settings.reviewCenter.advanced.atomic')
  return <LimitationList className="mt-4" title={t('labels.limitations')} items={items} />
}
