'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  Card,
  ListRow,
  StateNotice,
} from '@/design-system'
import type {
  CapabilityChangeKind,
  CapabilityChangePreview,
  CapabilityDetail,
  CapabilityListItem,
  PermittedGovernedAction,
  RolloutTargetStage,
} from '@/lib/api/review-center-advanced'
import { isCasConflict } from '@/lib/api/review-center-advanced'
import { GovernedActionDialog } from './GovernedActionDialog'
import {
  EvidenceStatus,
  formatReviewDate,
  MissingEvidenceList,
  ReviewNotice,
  TechnicalDetails,
} from './shared'

interface CapabilityControlsProps {
  items: CapabilityListItem[]
  selected: CapabilityDetail | null
  onSelect: (reference: string) => void
  onPreviewChange: (input: {
    kind: CapabilityChangeKind
    targetStage?: RolloutTargetStage
  }) => Promise<CapabilityChangePreview>
  onConfirmChange: (preview: CapabilityChangePreview, reason: string) => Promise<void>
  onConfirmed?: () => void
}

function stageLabel(stage: { value: string; label: string }, t: (key: string) => string): string {
  const values: Record<string, string> = {
    shadow: 'stages.shadow',
    canary: 'stages.canary',
    preferred: 'stages.preferred',
    default: 'stages.default',
    disabled: 'stages.disabled',
    unconfigured: 'stages.unconfigured',
  }
  const expected = stage.value.replace(/_/g, ' ').toLowerCase()
  const label = stage.label.toLowerCase()
  return Object.prototype.hasOwnProperty.call(values, stage.value) &&
    (label === expected ||
      (stage.value === 'shadow' && label === 'evaluation only') ||
      (stage.value === 'unconfigured' && label === 'not configured'))
    ? t(values[stage.value])
    : stage.label
}

const stages: Array<{ value: RolloutTargetStage; key: string }> = [
  { value: 'shadow', key: 'stages.shadow' },
  { value: 'canary', key: 'stages.canary' },
  { value: 'preferred', key: 'stages.preferred' },
  { value: 'default', key: 'stages.default' },
]

export function CapabilityControls({
  items,
  selected,
  onSelect,
  onPreviewChange,
  onConfirmChange,
  onConfirmed,
}: CapabilityControlsProps) {
  const t = useTranslations('settings.reviewCenter.advanced.capability')
  const [dialogOpen, setDialogOpen] = useState(false)
  const actions = selected ? buildActions(selected, t) : []
  const preview = async (action: string) => {
    const requested = parseAction(action)
    const result = await onPreviewChange(requested)
    return {
      ...result,
      actionLabel: result.changeLabel,
      preconditions: [],
      confirmationNoteRequired: true as const,
    }
  }
  const confirm = async (capabilityPreview: CapabilityChangePreview, reason: string | null) => {
    try {
      await onConfirmChange(capabilityPreview, reason ?? '')
      onConfirmed?.()
    } catch (error) {
      if (isCasConflict(error)) {
        throw new Error(t('errors.stalePreview'))
      }
      throw error
    }
  }

  return (
    <section
      aria-label={t('labels.controls')}
      className="grid min-w-0 items-start gap-sara-4 lg:grid-cols-3"
    >
      <Card size="xs" className="min-w-0">
        <ul className="max-h-[var(--sara-measure-mobile-sheet-max-block-size)] overflow-y-auto">
          {items.map((item) => (
            <li key={item.reference}>
              <ListRow
                onClick={() => onSelect(item.reference)}
                selected={selected?.reference === item.reference}
                title={item.capabilityLabel}
                preview={`${item.providerLabel} · ${item.versionLabel}`}
                meta={`${stageLabel(item.stage, t)} · ${item.affectedScope}`}
              >
                <span className="flex flex-wrap gap-sara-1">
                  <EvidenceStatus status={item.status} />
                  {item.emergencyDisabled ? (
                    <Badge tone="danger" icon="status.warning">
                      {t('states.emergencyDisabled')}
                    </Badge>
                  ) : null}
                </span>
              </ListRow>
            </li>
          ))}
        </ul>
        {items.length === 0 ? <StateNotice kind="empty" message={t('states.none')} /> : null}
      </Card>
      <Card size="lg" className="min-w-0 lg:col-span-2">
        {selected ? (
          <CapabilityDetailView detail={selected} onReviewChange={() => setDialogOpen(true)} />
        ) : (
          <StateNotice kind="empty" message={t('states.selectVersion')} />
        )}
      </Card>
      {selected ? (
        <GovernedActionDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          title={t('actions.changeTitle', { capability: selected.capabilityLabel })}
          actions={actions}
          requireReason
          previewHeading={t('actions.reviewChange')}
          onPreview={preview}
          onConfirm={(capabilityPreview, reason) => confirm(capabilityPreview, reason)}
        />
      ) : null}
    </section>
  )
}

function buildActions(
  detail: CapabilityDetail,
  t: (key: string, values?: Record<string, string>) => string
): PermittedGovernedAction[] {
  const stageActions = detail.emergencyDisabled
    ? []
    : stages
        .filter((stage) => stage.value !== detail.stage.value)
        .map((stage) => ({
          value: `stage:${stage.value}`,
          label: t('actions.moveTo', { stage: t(stage.key) }),
          description: t('actions.moveToDescription', { stage: t(stage.key) }),
          available: true,
          unavailableReason: null,
        }))
  const fallbackAction: PermittedGovernedAction =
    detail.retirement.lifecycle === 'logically_retired'
      ? {
          value: 'fallback_restore',
          label: t('actions.restoreFallback'),
          description: t('actions.restoreFallbackDescription'),
          available: true,
          unavailableReason: null,
        }
      : {
          value: 'fallback_retirement',
          label: t('actions.retireFallback'),
          description: t('actions.retireFallbackDescription'),
          available: detail.retirement.available,
          unavailableReason: detail.retirement.unavailableReason,
        }
  return [
    ...stageActions,
    {
      value: detail.emergencyDisabled ? 'emergency_restore' : 'emergency_disable',
      label: detail.emergencyDisabled
        ? t('actions.restoreEmergency')
        : t('actions.emergencyDisable'),
      description: detail.emergencyDisabled
        ? t('actions.restoreEmergencyDescription')
        : t('actions.emergencyDisableDescription'),
      available: true,
      unavailableReason: null,
    },
    fallbackAction,
  ]
}

function parseAction(action: string): {
  kind: CapabilityChangeKind
  targetStage?: RolloutTargetStage
} {
  if (action.startsWith('stage:'))
    return { kind: 'stage_change', targetStage: action.slice(6) as RolloutTargetStage }
  if (action === 'emergency_restore') return { kind: 'emergency_restore' }
  if (action === 'fallback_retirement') return { kind: 'fallback_retirement' }
  if (action === 'fallback_restore') return { kind: 'fallback_restore' }
  return { kind: 'emergency_disable' }
}

function CapabilityDetailView({
  detail,
  onReviewChange,
}: {
  detail: CapabilityDetail
  onReviewChange: () => void
}) {
  const t = useTranslations('settings.reviewCenter.advanced.capability')
  const locale = useLocale()
  return (
    <article aria-labelledby="capability-detail-heading">
      <div className="flex flex-col items-start gap-4 border-b border-sara-color-border pb-5 sm:flex-row sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm text-sara-color-text-secondary">
            {detail.providerLabel} · {detail.versionLabel}
          </p>
          <h2 id="capability-detail-heading" className="mt-1 text-xl font-semibold">
            {detail.capabilityLabel}
          </h2>
          <p className="mt-2 text-sm text-sara-color-text-secondary">
            {t('labels.currentStage')}:{' '}
            <span className="font-medium text-sara-color-text-primary">{stageLabel(detail.stage, t)}</span>
          </p>
        </div>
        <EvidenceStatus status={detail.status} />
      </div>
      {detail.emergencyDisabled ? (
        <ReviewNotice className="mt-5" tone="danger">
          {t('states.emergencyDisabledDescription')}
        </ReviewNotice>
      ) : null}
      <dl className="grid border-b border-sara-color-border py-5 sm:grid-cols-2">
        <div className="border-b border-sara-color-border py-3 sm:border-b-0 sm:border-r sm:pr-5">
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.affectedScope')}</dt>
          <dd className="mt-1 text-sm font-medium">{detail.affectedScope}</dd>
        </div>
        <div className="py-3 sm:pl-5">
          <dt className="text-xs text-sara-color-text-secondary">{t('labels.expiration')}</dt>
          <dd className="mt-1 text-sm font-medium">
            {detail.expiresAt
              ? formatReviewDate(
                  detail.expiresAt,
                  locale,
                  t('values.noExpiration'),
                  t('values.unavailable')
                )
              : t('values.noExpiration')}
          </dd>
        </div>
      </dl>
      <section className="border-b border-sara-color-border py-5">
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-sm font-semibold">{t('labels.scorecard')}</h3>
          <EvidenceStatus status={detail.scorecard.status} />
        </div>
        <p className="mt-2 text-sm leading-6 text-sara-color-text-secondary">{detail.scorecard.summary}</p>
        <p className="mt-3 text-sm font-medium">
          {t('labels.representativeEvidence')}: {detail.scorecard.representativeEvidence}
        </p>
      </section>
      {detail.criticalFailures.length > 0 ? (
        <section className="border-b border-sara-color-border py-5">
          <h3 className="text-sm font-semibold">{t('labels.criticalFailures')}</h3>
          <ul className="mt-2 space-y-2 text-sm text-sara-color-text-secondary">
            {detail.criticalFailures.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="grid gap-5 border-b border-sara-color-border py-5 sm:grid-cols-2">
        <div>
          <h3 className="text-sm font-semibold">{t('labels.fallbackImpact')}</h3>
          <p className="mt-2 text-sm leading-6 text-sara-color-text-secondary">{detail.fallbackImpact}</p>
        </div>
        <div>
          <h3 className="text-sm font-semibold">{t('labels.rollbackPath')}</h3>
          <p className="mt-2 text-sm leading-6 text-sara-color-text-secondary">{detail.rollbackPath}</p>
        </div>
      </section>
      <div className="py-5">
        <MissingEvidenceList
          items={detail.retirement.blockedEvidence}
          heading={t('labels.retirementEvidence')}
        />
        <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-sara-color-text-secondary">{t('messages.previewConfirm')}</p>
          <div className="grid shrink-0">
            <Button onClick={onReviewChange}>{t('actions.reviewChange')}</Button>
          </div>
        </div>
      </div>
      <TechnicalDetails items={detail.technical} />
    </article>
  )
}
