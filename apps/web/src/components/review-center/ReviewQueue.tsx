'use client'

import { useEffect, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import {
  cn,
  Alert,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  Checkbox,
  Combobox,
  Field,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  Textarea,
} from '@/design-system'
import {
  confirmBulkReview,
  finalizeReviewItem,
  getReviewItem,
  getReviewQueue,
  previewBulkReview,
  saveReviewDraft,
  type ReviewBulkPreview,
  type ReviewDecision,
  type ReviewItemPresentation,
  type ReviewObservationField,
  type ReviewObservationForm,
  type ReviewQueueFilters,
  type ReviewQueueItemSummary,
  type ReviewQueueResponse,
  ReviewCenterRequestError,
} from '@/lib/api/review-center'
import { ReviewCenterState } from './ReviewCenterState'
import { ReviewNotice, TechnicalDisclosure, TechnicalValue } from './advanced/shared'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface ReviewQueueProps {
  tenantId?: string
}

type QueueState =
  | { status: 'loading' }
  | { status: 'ready'; data: ReviewQueueResponse }
  | { status: 'error'; message: string; unavailable: boolean }

type ItemState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: ReviewItemPresentation }
  | { status: 'error'; message: string; unavailable: boolean }

const DATE_RANGES = [
  { value: 'all', key: 'dateRange.all' },
  { value: 'today', key: 'dateRange.today' },
  { value: '7d', key: 'dateRange.days7' },
  { value: '30d', key: 'dateRange.days30' },
] as const

function ageLabel(
  value: string,
  t: (key: string, values?: Record<string, number>) => string
): string {
  const createdAt = new Date(value).getTime()
  if (Number.isNaN(createdAt)) return t('states.ageUnavailable')
  const hours = Math.max(0, Math.floor((Date.now() - createdAt) / 3_600_000))
  if (hours < 1) return t('values.lessThanHour')
  if (hours < 24) return t('values.hoursOld', { count: hours })
  const days = Math.floor(hours / 24)
  return t('values.daysOld', { count: days })
}

function ownerLabel(owner: string | null, t: (key: string) => string): string {
  if (!owner) return t('values.unassigned')
  if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(owner)) {
    return t('values.assignedReviewer')
  }
  return owner
}

function formatQueueTimestamp(
  value: string | null | undefined,
  format: ReturnType<typeof useFormatter>,
  t: (key: string) => string
): string {
  if (!value) return t('states.dateUnavailable')
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return t('states.dateUnavailable')
  return formatDisplayStamp(null, date, undefined, { style: STAMP.medium, plain: true })
}

function dateRangeBounds(
  range: (typeof DATE_RANGES)[number]['value']
): Pick<ReviewQueueFilters, 'from' | 'to'> {
  if (range === 'all') return {}
  const now = new Date()
  const from = new Date(now)
  if (range === 'today') from.setHours(0, 0, 0, 0)
  if (range === '7d') from.setDate(now.getDate() - 7)
  if (range === '30d') from.setDate(now.getDate() - 30)
  return { from: from.toISOString(), to: now.toISOString() }
}

function queueStatusTone(status: string): 'success' | 'danger' | 'warning' | 'neutral' {
  if (status === 'approved' || status === 'operational') return 'success'
  if (status === 'blocked') return 'danger'
  if (status === 'evidence_needed') return 'warning'
  return 'neutral'
}

function StatusBadge({ value, label }: { value: string; label: string }) {
  const t = useTranslations('settings.reviewCenter.statuses')
  const labels: Record<string, string> = {
    operational: t('draftSaved'),
    evidence_needed: t('evidenceNeeded'),
    awaiting_review: t('awaitingReview'),
    approved: t('finalized'),
    blocked: t('blocked'),
  }
  return (
    <Badge
      tone={queueStatusTone(value)}
      icon={
        value === 'blocked'
          ? 'status.warning'
          : value === 'approved'
            ? 'status.success'
            : 'status.notStarted'
      }
    >
      {labels[value] &&
      [
        value.replace(/_/g, ' '),
        ...(value === 'operational' ? ['draft saved'] : value === 'approved' ? ['finalized'] : []),
      ].includes(label.trim().toLowerCase())
        ? labels[value]
        : label}
    </Badge>
  )
}

function decisionLabel(
  value: ReviewDecision,
  fallback: string,
  t: (key: string) => string
): string {
  const labels: Record<ReviewDecision, string> = {
    correct_as_shown: t('decisions.correctAsShown'),
    correct_with_changes: t('decisions.correctWithChanges'),
    incorrect: t('decisions.incorrect'),
    cannot_determine: t('decisions.cannotDetermine'),
    exclude_by_policy: t('decisions.excludeByPolicy'),
  }
  return labels[value] || fallback
}

function isUnavailableError(error: unknown): boolean {
  return error instanceof ReviewCenterRequestError && [404, 405, 501].includes(error.status)
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return crypto.randomUUID()
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function setNestedValue(
  source: Record<string, unknown>,
  path: string,
  value: unknown
): Record<string, unknown> {
  const result = structuredClone(source)
  const segments = path.split('.')
  let cursor = result
  segments.forEach((segment, index) => {
    if (index === segments.length - 1) {
      cursor[segment] = value
      return
    }
    const current = cursor[segment]
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      cursor[segment] = {}
    }
    cursor = cursor[segment] as Record<string, unknown>
  })
  return result
}

function getNestedValue(source: Record<string, unknown>, path: string): unknown {
  let cursor: unknown = source
  for (const segment of path.split('.')) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

function observationDefaults(form: ReviewObservationForm | null): Record<string, unknown> | null {
  if (!form) return null
  return form.fields.reduce<Record<string, unknown>>(
    (result, field) => setNestedValue(result, field.key, field.proposedValue),
    {}
  )
}

function observationComplete(
  form: ReviewObservationForm | null,
  value: Record<string, unknown> | null
): boolean {
  if (!form || !value) return false
  return form.fields.every((field) => {
    if (!field.required) return true
    const current = getNestedValue(value, field.key)
    return current !== undefined && !(typeof current === 'string' && current.trim().length === 0)
  })
}

function ObservationControl({
  field,
  value,
  disabled,
  onChange,
}: {
  field: ReviewObservationField
  value: unknown
  disabled: boolean
  onChange: (value: unknown) => void
}) {
  const t = useTranslations('settings.reviewCenter.queue')
  if (field.controlKind === 'boolean') {
    return (
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          flush
          checked={value === true}
          disabled={disabled}
          onCheckedChange={(checked) => onChange(checked === true)}
          aria-label={field.label}
        />
        <span>{value === true ? t('values.yes') : t('values.no')}</span>
      </label>
    )
  }
  if (field.controlKind === 'tri-state') {
    const selected = value === null ? '__unknown__' : value === true ? '__yes__' : '__no__'
    return (
      <Select
        value={selected}
        disabled={disabled}
        onValueChange={(next) => onChange(next === '__unknown__' ? null : next === '__yes__')}
      >
        <SelectTrigger className="max-w-sm" fill aria-label={field.label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__yes__">{t('values.yes')}</SelectItem>
          <SelectItem value="__no__">{t('values.no')}</SelectItem>
          <SelectItem value="__unknown__">{t('values.cannotDetermine')}</SelectItem>
        </SelectContent>
      </Select>
    )
  }
  if (field.controlKind === 'select') {
    return (
      <Select
        value={typeof value === 'string' ? value : '__none__'}
        disabled={disabled}
        onValueChange={(next) => onChange(next === '__none__' ? null : next)}
      >
        <SelectTrigger className="max-w-sm" fill aria-label={field.label}>
          <SelectValue placeholder={t('values.noGroupSelected')} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__none__">{t('values.noGroupSelected')}</SelectItem>
          {(field.options ?? []).map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }
  const textValue = Array.isArray(value) ? value.join('\n') : typeof value === 'string' ? value : ''
  return (
    <Textarea
      value={textValue}
      disabled={disabled}
      onChange={(event) =>
        onChange(
          Array.isArray(field.proposedValue)
            ? event.target.value
                .split('\n')
                .map((entry) => entry.trim())
                .filter(Boolean)
            : event.target.value
        )
      }
      className="max-w-2xl"
      rows={2}
      aria-label={field.label}
    />
  )
}

function FilterSelect({
  label,
  value,
  onValueChange,
  options,
}: {
  label: string
  value: string
  onValueChange: (value: string) => void
  options: Array<{ value: string; label: string }>
}) {
  const t = useTranslations('settings.reviewCenter.queue')
  const allLabel = t('filters.all', { filter: label.toLowerCase() })
  const allOption = { value: '', label: allLabel }
  if (options.length > 10) {
    return (
      <Field className="min-w-0" label={label}>
        <Combobox
          label={label}
          size="sm"
          options={[allOption, ...options].map((option) => ({
            ...option,
            value: option.value || '__all__',
            searchText: `${option.label} ${option.value}`,
          }))}
          value={value || '__all__'}
          onValueChange={(next) => onValueChange(!next || next === '__all__' ? '' : next)}
          placeholder={allLabel}
          searchLabel={t('filters.search', { filter: label.toLowerCase() })}
          searchPlaceholder={t('filters.search', { filter: label.toLowerCase() })}
          emptyMessage={t('filters.noMatching', { filter: label.toLowerCase() })}
        />
      </Field>
    )
  }

  return (
    <div className="grid min-w-0 gap-sara-1">
      <span className="text-xs font-medium text-sara-color-text-secondary" aria-hidden="true">
        {label}
      </span>
      <Select
        value={value || '__all__'}
        onValueChange={(next) => onValueChange(next === '__all__' ? '' : next)}
      >
        <SelectTrigger size="sm" fill aria-label={label}>
          <SelectValue placeholder={allLabel} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__all__">{allLabel}</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function queueValueLabel(
  kind: string,
  item: { value: string; label: string },
  t: (key: string) => string
): string {
  const values: Record<string, string[]> = {
    status: ['awaiting_review', 'operational', 'approved', 'blocked'],
    source: ['au3', 'm11_identity', 'm11_memory', 'tool_broker'],
    risk: ['low', 'medium', 'high', 'critical'],
    type: ['representative_evidence', 'tool_broker_ambiguous_diff'],
  }
  const expected: Record<string, string> = {
    au3: 'Atomic Unit evaluation',
    m11_identity: 'Identity evaluation',
    m11_memory: 'Memory evaluation',
    tool_broker: 'Tool Broker evaluation',
    awaiting_review: 'Awaiting review',
    operational: 'Draft saved',
    approved: 'Finalized',
    blocked: 'Blocked',
    representative_evidence: 'Representative evidence',
    tool_broker_ambiguous_diff: 'Ambiguous capability comparison',
  }
  const canonical = expected[item.value] ?? item.value.replace(/_/g, ' ')
  return values[kind]?.includes(item.value) &&
    item.label.trim().toLowerCase() === canonical.toLowerCase()
    ? t(`finite.${kind}.${item.value}`)
    : item.label
}

function QueueRow({
  item,
  selected,
  checked,
  onOpen,
  onToggle,
}: {
  item: ReviewQueueItemSummary
  selected: boolean
  checked: boolean
  onOpen: () => void
  onToggle: (checked: boolean) => void
}) {
  const t = useTranslations('settings.reviewCenter.queue')
  return (
    <article
      className={cn(
        'border-b border-sara-color-border',
        selected && 'bg-sara-color-selection-bg'
      )}
    >
      <div className="flex min-w-0 gap-2 px-3 py-3">
        <Checkbox
          flush
          checked={checked}
          disabled={!item.bulk.compatible}
          onCheckedChange={(value) => onToggle(value === true)}
          aria-label={t('actions.selectForBulkReview', { title: item.title })}
        />
        <button
          type="button"
          onClick={onOpen}
          className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sara-color-border-focus"
          aria-current={selected ? 'true' : undefined}
        >
          <div className="flex items-start justify-between gap-2">
            <h3 className="min-w-0 break-words text-sm font-medium">{item.title}</h3>
            <StatusBadge value={item.status.value} label={item.status.label} />
          </div>
          <p className="mt-1 line-clamp-2 text-xs leading-5 text-sara-color-text-secondary">
            {item.reviewReason}
          </p>
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-sara-color-text-secondary">
            <div>
              <dt className="sr-only">{t('fields.source')}</dt>
              <dd>{queueValueLabel('source', item.source, t)}</dd>
            </div>
            <div>
              <dt className="sr-only">{t('fields.risk')}</dt>
              <dd>{queueValueLabel('risk', item.risk, t)}</dd>
            </div>
            <div>
              <dt className="sr-only">{t('fields.reviewType')}</dt>
              <dd>{queueValueLabel('type', item.reviewType, t)}</dd>
            </div>
            <div>
              <dt className="sr-only">{t('fields.age')}</dt>
              <dd>{ageLabel(item.createdAt, t)}</dd>
            </div>
          </dl>
          {!item.bulk.compatible && item.bulk.reason ? (
            <p className="mt-2 text-xs text-sara-color-text-secondary">
              {t('messages.bulkUnavailable', { reason: item.bulk.reason })}
            </p>
          ) : null}
        </button>
      </div>
    </article>
  )
}

function DetailLoading() {
  const t = useTranslations('settings.reviewCenter.queue')
  return (
    <div
      className="space-y-4 p-5"
      role="status"
      aria-busy="true"
      aria-label={t('states.loadingItem')}
    >
      <Skeleton size="md" className="max-w-sm" />
      <Skeleton size="lg" />
      <Skeleton size="lg" />
    </div>
  )
}

function PredictionCaptureNotice({
  capture,
  showStatus = false,
  showDisclosure = true,
  t,
}: {
  capture?: ReviewItemPresentation['predictionCapture']
  showStatus?: boolean
  showDisclosure?: boolean
  t: (key: string) => string
}) {
  return (
    <Alert role="note" tone="info" icon="status.info">
      {showDisclosure ? <p>{t('prediction.disclosure')}</p> : null}
      {showStatus ? <p aria-live="polite">{predictionCaptureStatusMessage(capture, t)}</p> : null}
    </Alert>
  )
}

function predictionCaptureStatusMessage(
  capture: ReviewItemPresentation['predictionCapture'],
  t: (key: string) => string
): string {
  if (!capture) return t('prediction.unavailable')
  if (capture.status === 'not_eligible') {
    return t('prediction.notEligible')
  }
  if (capture.status === 'scheduled') {
    return t('prediction.scheduled')
  }
  if (capture.status === 'recorded') return t('prediction.recorded')
  return t('prediction.unavailable')
}

function DetailView({
  data,
  position,
  total,
  onPrevious,
  onNext,
  onSkip,
  onRefresh,
  onFinalized,
  tenantId,
}: {
  data: ReviewItemPresentation
  position: number
  total: number
  onPrevious: () => void
  onNext: () => void
  onSkip: () => void
  onRefresh: () => void
  onFinalized: () => void
  tenantId?: string
}) {
  const t = useTranslations('settings.reviewCenter.queue')
  const format = useFormatter()
  const [decision, setDecision] = useState<ReviewDecision | null>(data.draft?.decision ?? null)
  const [notes, setNotes] = useState(data.draft?.notes ?? '')
  const [changes, setChanges] = useState(data.draft?.changes ?? '')
  const defaultObservation = observationDefaults(data.observationForm)
  const [observation, setObservation] = useState<Record<string, unknown> | null>(
    data.draft?.observation ?? defaultObservation
  )
  const [revision, setRevision] = useState(data.revision)
  const [dirty, setDirty] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'conflict' | 'error'>(
    'idle'
  )
  const [saveMessage, setSaveMessage] = useState('')
  const [finalizing, setFinalizing] = useState(false)
  const [confirming, setConfirming] = useState(false)

  useEffect(() => {
    setDecision(data.draft?.decision ?? null)
    setNotes(data.draft?.notes ?? '')
    setChanges(data.draft?.changes ?? '')
    setObservation(data.draft?.observation ?? observationDefaults(data.observationForm))
    setRevision(data.revision)
    setDirty(false)
    setSaveState('idle')
    setSaveMessage('')
  }, [data])

  useEffect(() => {
    if (
      data.item.status.value === 'approved' ||
      !dirty ||
      saveState === 'conflict' ||
      saveState === 'saving'
    )
      return
    const timeout = window.setTimeout(() => {
      setSaveState('saving')
      saveReviewDraft(
        data.item.id,
        { decision, notes, changes, observation, revision },
        { tenantId }
      )
        .then((result) => {
          setRevision(result.revision)
          setDirty(false)
          setSaveState('saved')
          setSaveMessage(
            result.draft.savedAt
              ? t('messages.savedAt', {
                  date: formatQueueTimestamp(result.draft.savedAt, format, t),
                })
              : t('messages.draftSaved')
          )
        })
        .catch((error: unknown) => {
          if (error instanceof ReviewCenterRequestError && error.status === 409) {
            setSaveState('conflict')
            setSaveMessage(t('errors.staleDraft'))
            return
          }
          setSaveState('error')
          setSaveMessage(error instanceof Error ? error.message : t('errors.draftSaveFallback'))
        })
    }, 750)
    return () => window.clearTimeout(timeout)
  }, [changes, data.item.id, decision, dirty, notes, observation, revision, saveState, tenantId])

  const readOnly = data.item.status.value === 'approved'

  const updateDraft = (
    next: Partial<{ decision: ReviewDecision | null; notes: string; changes: string }>
  ) => {
    if (readOnly) return
    if ('decision' in next) setDecision(next.decision ?? null)
    if ('notes' in next) setNotes(next.notes ?? '')
    if ('changes' in next) setChanges(next.changes ?? '')
    setDirty(true)
    setSaveState('idle')
  }

  const updateObservation = (field: ReviewObservationField, value: unknown) => {
    if (readOnly) return
    setObservation((current) => setNestedValue(current ?? {}, field.key, value))
    setDirty(true)
    setSaveState('idle')
  }

  const selectedDecision = data.decisions.find((option) => option.value === decision)
  const changesRequired = selectedDecision?.requiresChanges === true
  const usesObservationForm = decision === 'correct_as_shown' || decision === 'correct_with_changes'
  const observationIsComplete = observationComplete(data.observationForm, observation)
  const observationChanged = JSON.stringify(observation) !== JSON.stringify(defaultObservation)
  const observationMatchesDecision =
    !usesObservationForm ||
    (decision === 'correct_as_shown' ? !observationChanged : observationChanged)
  const canFinalize =
    !readOnly &&
    selectedDecision?.available === true &&
    !dirty &&
    saveState !== 'saving' &&
    saveState !== 'conflict' &&
    (!changesRequired || changes.trim().length > 0) &&
    (!usesObservationForm || (observationIsComplete && observationMatchesDecision))

  const finalize = async () => {
    if (!decision || readOnly) return
    setFinalizing(true)
    setSaveMessage('')
    try {
      await finalizeReviewItem(
        data.item.id,
        {
          decision,
          notes,
          changes,
          observation,
          revision,
          idempotencyKey: newIdempotencyKey(),
        },
        { tenantId }
      )
      setConfirming(false)
      onFinalized()
    } catch (error) {
      if (error instanceof ReviewCenterRequestError && error.status === 409) {
        setSaveState('conflict')
        setSaveMessage(t('errors.staleFinalize'))
      } else {
        setSaveState('error')
        setSaveMessage(error instanceof Error ? error.message : t('errors.finalizeFallback'))
      }
      setConfirming(false)
    } finally {
      setFinalizing(false)
    }
  }

  return (
    <div className="min-w-0">
      <div className="sticky top-0 z-10 border-b border-sara-color-border bg-sara-color-bg-surface px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs text-sara-color-text-secondary">
              {t('values.itemPosition', { position, total })}
            </p>
            <h2 className="mt-1 break-words text-base font-semibold">{data.item.title}</h2>
          </div>
          <StatusBadge value={data.item.status.value} label={data.item.status.label} />
        </div>
        <div className="mt-3 flex items-center justify-between gap-2">
          <span className="text-xs text-sara-color-text-secondary">
            {t('values.ownerAndNextAction', {
              owner: ownerLabel(data.item.owner, t),
              nextAction: data.item.nextAction ?? t('values.noNextAction'),
            })}
          </span>
          <div className="flex shrink-0 gap-1">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="navigation.chevronLeft"
              onClick={onPrevious}
              disabled={position <= 1}
              aria-label={t('actions.previousItem')}
              title={t('actions.previousItem')}
            />
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="navigation.chevronRight"
              onClick={onNext}
              disabled={position >= total}
              aria-label={t('actions.nextItem')}
              title={t('actions.nextItem')}
            />
          </div>
        </div>
      </div>

      <div className="space-y-6 p-4 md:p-5">
        <PredictionCaptureNotice
          capture={data.predictionCapture}
          showStatus
          showDisclosure={data.item.status.value !== 'approved'}
          t={t}
        />

        {data.injectionWarning ? (
          <ReviewNotice title={t('labels.untrustedWarning')}>{data.injectionWarning}</ReviewNotice>
        ) : null}

        <section>
          <h3 className="text-sm font-semibold">{t('fields.reviewQuestion')}</h3>
          <p className="mt-2 text-sm leading-6">{data.reviewQuestion}</p>
        </section>

        <section>
          <h3 className="text-sm font-semibold">{t('fields.redactedContext')}</h3>
          <p className="mt-2 whitespace-pre-wrap border-l-2 border-sara-color-border pl-3 text-sm leading-6 text-sara-color-text-secondary">
            {data.redactedContext}
          </p>
        </section>

        <section>
          <h3 className="text-sm font-semibold">{t('fields.evidenceExcerpts')}</h3>
          {data.evidenceExcerpts.length ? (
            <div className="mt-3 space-y-3">
              {data.evidenceExcerpts.map((excerpt) => (
                <Card key={excerpt.id} size="sm" role="article">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium">{excerpt.label}</span>
                    <span className="text-sara-color-text-secondary">{excerpt.sourceLabel}</span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-sara-color-text-secondary">
                    {excerpt.excerpt}
                  </p>
                </Card>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-sm text-sara-color-text-secondary">{t('states.noEvidenceExcerpts')}</p>
          )}
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          <div>
            <h3 className="text-sm font-semibold">{t('fields.ambiguity')}</h3>
            {data.ambiguity.length ? (
              <ul className="mt-2 space-y-1 text-sm leading-6 text-sara-color-text-secondary">
                {data.ambiguity.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm text-sara-color-text-secondary">{t('states.noAmbiguity')}</p>
            )}
          </div>
          <div>
            <h3 className="text-sm font-semibold">{t('fields.coverage')}</h3>
            <p className="mt-2 text-sm leading-6 text-sara-color-text-secondary">{data.coverage}</p>
          </div>
        </section>

        <section>
          <h3 className="text-sm font-semibold">{t('fields.limitations')}</h3>
          {data.limitations.length ? (
            <ul className="mt-2 space-y-1 text-sm leading-6 text-sara-color-text-secondary">
              {data.limitations.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-sara-color-text-secondary">{t('states.noLimitations')}</p>
          )}
        </section>

        {data.observationForm ? (
          <section className="border-t border-sara-color-border pt-5">
            <h3 className="text-sm font-semibold">{data.observationForm.title}</h3>
            <p className="mt-1 text-xs leading-5 text-sara-color-text-secondary">
              {t('messages.observationInstruction')}
            </p>
            <div className="mt-4 divide-y divide-sara-color-border border-y border-sara-color-border">
              {data.observationForm.fields.map((field) => (
                <div
                  key={field.key}
                  className="grid gap-3 py-4 sm:grid-cols-[minmax(12rem,0.7fr)_minmax(0,1.3fr)]"
                >
                  <div>
                    <p className="text-sm font-medium">{field.label}</p>
                    <p className="mt-1 text-xs leading-5 text-sara-color-text-secondary">
                      {field.description}
                    </p>
                  </div>
                  <ObservationControl
                    field={field}
                    value={observation ? getNestedValue(observation, field.key) : undefined}
                    disabled={readOnly}
                    onChange={(value) => updateObservation(field, value)}
                  />
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <section
          className="border-t border-sara-color-border pt-5"
          aria-labelledby="review-decision-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="review-decision-heading" className="text-sm font-semibold">
              {t('fields.decision')}
            </h3>
            <span className="text-xs text-sara-color-text-secondary" role="status">
              {saveState === 'saving' ? t('actions.savingDraft') : saveMessage}
            </span>
          </div>
          {readOnly ? (
            <ReviewNotice className="mt-3" tone="success">
              {t('messages.approvedReadOnly')}
            </ReviewNotice>
          ) : (
            <>
              <RadioGroup
                value={decision ?? ''}
                onValueChange={(value) => {
                  const option = data.decisions.find((candidate) => candidate.value === value)
                  if (option?.available) updateDraft({ decision: value as ReviewDecision })
                }}
                className="mt-3"
              >
                {data.decisions.map((option) => (
                  <label
                    key={option.value}
                    className={cn(
                      'flex items-start gap-sara-3 rounded-sara-md border p-sara-3',
                      option.available ? 'cursor-pointer' : 'cursor-not-allowed',
                      decision === option.value
                        ? 'border-sara-color-border-focus bg-sara-color-selection-bg'
                        : 'border-sara-color-border'
                    )}
                  >
                    <RadioGroupItem
                      flush
                      value={option.value}
                      aria-label={decisionLabel(option.value, option.label, t)}
                      disabled={!option.available}
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">
                        {decisionLabel(option.value, option.label, t)}
                      </span>
                      <span className="mt-1 block text-xs leading-5 text-sara-color-text-secondary">
                        {option.description}
                      </span>
                      {!option.available ? (
                        <span className="mt-2 block text-xs leading-5 text-sara-color-status-warning-text">
                          {option.unavailableReason ?? t('errors.decisionUnavailable')}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </RadioGroup>
              {changesRequired ? (
                <Field className="mt-4" label={t('fields.changesMade')}>
                  <Textarea
                    value={changes}
                    onChange={(event) => updateDraft({ changes: event.target.value })}
                    placeholder={t('fields.changesPlaceholder')}
                    rows={3}
                  />
                </Field>
              ) : null}
              <Field className="mt-4" label={t('fields.reviewNotes')}>
                <Textarea
                  value={notes}
                  onChange={(event) => updateDraft({ notes: event.target.value })}
                  placeholder={t('fields.auditNotesPlaceholder')}
                  rows={3}
                />
              </Field>

              {saveState === 'conflict' ? (
                <Alert className="mt-4" tone="danger" icon="status.fileWarning" role="status">
                  <p>{saveMessage}</p>
                  <Button
                    className="mt-sara-2"
                    size="sm"
                    variant="neutral"
                    leadingIcon="action.refresh"
                    onClick={onRefresh}
                  >
                    {t('actions.reloadItem')}
                  </Button>
                </Alert>
              ) : null}
              {saveState === 'error' ? (
                <Alert className="mt-4" density="compact" tone="danger" icon="status.error" role="status" description={saveMessage} />
              ) : null}

              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <Button variant="ghost" size="sm" leadingIcon="action.skip" onClick={onSkip}>
                  {t('actions.skipItem')}
                </Button>
                <Button size="sm" onClick={() => setConfirming(true)} disabled={!canFinalize}>
                  {t('actions.finalize')}
                </Button>
              </div>
              {selectedDecision && !selectedDecision.available ? (
                <p className="mt-2 text-xs text-sara-color-status-warning-text">
                  {selectedDecision.unavailableReason ?? t('errors.decisionUnavailable')}
                </p>
              ) : null}
              {usesObservationForm && !observationIsComplete ? (
                <p className="mt-2 text-xs text-sara-color-status-warning-text">
                  {t('errors.requiredObservation')}
                </p>
              ) : null}
              {decision === 'correct_as_shown' && observationChanged ? (
                <p className="mt-2 text-xs text-sara-color-status-warning-text">
                  {t('errors.observationChanged')}
                </p>
              ) : null}
              {decision === 'correct_with_changes' && !observationChanged ? (
                <p className="mt-2 text-xs text-sara-color-status-warning-text">
                  {t('errors.observationCorrectionRequired')}
                </p>
              ) : null}
              {!canFinalize && selectedDecision?.available ? (
                <p className="mt-2 text-xs text-sara-color-text-secondary">{t('errors.draftSaving')}</p>
              ) : null}
            </>
          )}
        </section>

        <TechnicalDisclosure label={t('labels.technicalDetails')}>
          {data.technical.map((entry) => (
            <TechnicalValue key={entry.label} label={entry.label}>
              {entry.value}
            </TechnicalValue>
          ))}
        </TechnicalDisclosure>
      </div>

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !finalizing) setConfirming(false)
        }}
      >
        <AlertDialogContent
          title={t('confirmation.title')}
          description={t('confirmation.body')}
          cancelLabel={t('confirmation.cancel')}
          confirmLabel={t('confirmation.finalize')}
          confirmTone="primary"
          confirmLoading={finalizing}
          onConfirm={(event) => {
            // The dialog stays open until the review has been written.
            event.preventDefault()
            void finalize()
          }}
        />
      </AlertDialog>
    </div>
  )
}

export function ReviewQueue({ tenantId }: ReviewQueueProps) {
  const t = useTranslations('settings.reviewCenter.queue')
  const format = useFormatter()
  const [filters, setFilters] = useState<ReviewQueueFilters>({ limit: 25 })
  const [dateRange, setDateRange] = useState<(typeof DATE_RANGES)[number]['value']>('all')
  const [queueState, setQueueState] = useState<QueueState>({ status: 'loading' })
  const [itemState, setItemState] = useState<ItemState>({ status: 'idle' })
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [queueAttempt, setQueueAttempt] = useState(0)
  const [itemAttempt, setItemAttempt] = useState(0)
  const [bulkDecision, setBulkDecision] = useState<ReviewDecision | ''>('')
  const [bulkPreview, setBulkPreview] = useState<ReviewBulkPreview | null>(null)
  const [bulkState, setBulkState] = useState<'idle' | 'previewing' | 'confirming' | 'error'>('idle')
  const [bulkMessage, setBulkMessage] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setQueueState({ status: 'loading' })
    getReviewQueue(
      { ...filters, ...dateRangeBounds(dateRange) },
      { tenantId, signal: controller.signal }
    )
      .then((data) => {
        setQueueState({ status: 'ready', data })
        setSelectedIds(
          (current) =>
            new Set(
              [...current].filter((id) =>
                data.items.some((item) => item.id === id && item.bulk.compatible)
              )
            )
        )
        setSelectedItemId((current) =>
          current && data.items.some((item) => item.id === current)
            ? current
            : (data.items[0]?.id ?? null)
        )
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setQueueState({
          status: 'error',
          unavailable: isUnavailableError(error),
          message: error instanceof Error ? error.message : t('errors.queueLoadFallback'),
        })
      })
    return () => controller.abort()
  }, [dateRange, filters, queueAttempt, tenantId])

  useEffect(() => {
    if (!selectedItemId) {
      setItemState({ status: 'idle' })
      return
    }
    const controller = new AbortController()
    setItemState({ status: 'loading' })
    getReviewItem(selectedItemId, { tenantId, signal: controller.signal })
      .then((data) => setItemState({ status: 'ready', data }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setItemState({
          status: 'error',
          unavailable: isUnavailableError(error),
          message: error instanceof Error ? error.message : t('errors.itemLoadFallback'),
        })
      })
    return () => controller.abort()
  }, [itemAttempt, selectedItemId, tenantId])

  const queue = queueState.status === 'ready' ? queueState.data : null
  const itemIndex =
    queue && selectedItemId ? queue.items.findIndex((item) => item.id === selectedItemId) : -1
  const selectedQueueItem = queue && itemIndex >= 0 ? queue.items[itemIndex] : null
  const compatibleSelection =
    queue?.items.filter((item) => selectedIds.has(item.id) && item.bulk.compatible) ?? []
  const bulkOptions =
    itemState.status === 'ready'
      ? itemState.data.decisions.filter((option) => option.available)
      : []

  const updateFilter = (key: 'status' | 'source' | 'risk' | 'type', value: string) => {
    setFilters((current) => ({ ...current, [key]: value || undefined, cursor: undefined }))
    setBulkPreview(null)
  }
  const toggleSelected = (id: string, checked: boolean) =>
    setSelectedIds((current) => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  const navigate = (offset: -1 | 1) => {
    if (!queue || itemIndex < 0) return
    const next = queue.items[itemIndex + offset]
    if (next) setSelectedItemId(next.id)
  }
  const previewBulk = async () => {
    if (
      !bulkDecision ||
      compatibleSelection.length === 0 ||
      !bulkOptions.some((option) => option.value === bulkDecision)
    )
      return
    setBulkState('previewing')
    setBulkMessage('')
    setBulkPreview(null)
    try {
      const preview = await previewBulkReview(
        {
          itemIds: compatibleSelection.map((item) => item.id),
          decision: bulkDecision,
          notes: '',
          changes: '',
        },
        { tenantId }
      )
      setBulkPreview(preview)
      setBulkState('idle')
    } catch (error) {
      setBulkState('error')
      setBulkMessage(error instanceof Error ? error.message : t('errors.bulkPreviewFallback'))
    }
  }
  const confirmBulk = async () => {
    if (!bulkPreview) return
    setBulkState('confirming')
    setBulkMessage('')
    try {
      const result = await confirmBulkReview(bulkPreview, {
        tenantId,
        idempotencyKey: newIdempotencyKey(),
      })
      setBulkState('idle')
      setBulkPreview(null)
      setSelectedIds(new Set())
      setBulkDecision('')
      setBulkMessage(
        result.conflicts.length
          ? t('messages.bulkFinalizedWithConflicts', {
              count: result.processedCount,
              conflicts: result.conflicts.length,
            })
          : t('messages.bulkFinalized', { count: result.processedCount })
      )
      setQueueAttempt((value) => value + 1)
    } catch (error) {
      setBulkState('error')
      setBulkMessage(error instanceof Error ? error.message : t('errors.bulkConfirmFallback'))
    }
  }

  if (queueState.status === 'error') {
    return (
      <ReviewCenterState
        className="mt-5"
        icon="navigation.inbox"
        title={queueState.unavailable ? t('states.unavailableTitle') : t('errors.queueLoadTitle')}
        description={queueState.unavailable ? t('states.endpointUnavailable') : queueState.message}
        tone={queueState.unavailable ? 'warning' : 'danger'}
        onRetry={() => setQueueAttempt((value) => value + 1)}
      />
    )
  }
  if (queueState.status === 'loading')
    return (
      <div className="mt-5 grid gap-sara-3" role="status" aria-busy="true">
        <span className="sr-only">{t('states.loadingQueue')}</span>
        {[0, 1, 2, 3].map((row) => (
          <Skeleton key={row} size="lg" />
        ))}
      </div>
    )
  if (!queue)
    return (
      <ReviewCenterState
        className="mt-5"
        icon="navigation.inbox"
        title={t('states.unavailableTitle')}
        description={t('states.unusableResponse')}
        tone="danger"
        onRetry={() => setQueueAttempt((value) => value + 1)}
      />
    )
  if (queue.items.length === 0)
    return (
      <ReviewCenterState
        className="mt-5"
        icon="navigation.inbox"
        title={t('states.noMatchesTitle')}
        description={t('states.noMatchesDescription')}
        onRetry={() => setQueueAttempt((value) => value + 1)}
      />
    )

  return (
    <div className="mt-5">
      <div className="grid grid-cols-2 items-end gap-sara-2 border-y border-sara-color-border py-3 md:grid-cols-3 lg:grid-cols-6">
        <FilterSelect
          label={t('filters.status')}
          value={filters.status ?? ''}
          onValueChange={(value) => updateFilter('status', value)}
          options={queue.filters.status.map((item) => ({
            ...item,
            label: queueValueLabel('status', item, t),
          }))}
        />
        <FilterSelect
          label={t('filters.source')}
          value={filters.source ?? ''}
          onValueChange={(value) => updateFilter('source', value)}
          options={queue.filters.source.map((item) => ({
            ...item,
            label: queueValueLabel('source', item, t),
          }))}
        />
        <FilterSelect
          label={t('filters.risk')}
          value={filters.risk ?? ''}
          onValueChange={(value) => updateFilter('risk', value)}
          options={queue.filters.risk.map((item) => ({
            ...item,
            label: queueValueLabel('risk', item, t),
          }))}
        />
        <FilterSelect
          label={t('filters.reviewType')}
          value={filters.type ?? ''}
          onValueChange={(value) => updateFilter('type', value)}
          options={queue.filters.type.map((item) => ({
            ...item,
            label: queueValueLabel('type', item, t),
          }))}
        />
        <FilterSelect
          label={t('filters.date')}
          value={dateRange}
          onValueChange={(value) => setDateRange(value as (typeof DATE_RANGES)[number]['value'])}
          options={DATE_RANGES.map((range) => ({ value: range.value, label: t(range.key) }))}
        />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="action.refresh"
          onClick={() => setQueueAttempt((value) => value + 1)}
          aria-label={t('actions.refresh')}
          title={t('actions.refresh')}
        />
      </div>

      <div className="mt-3 overflow-clip rounded-sara-lg border border-sara-color-border bg-sara-color-bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-sara-color-border px-3 py-2">
          <p className="text-xs text-sara-color-text-secondary">
            {t('values.queueCount', {
              count: queue.page.totalCount,
              selected: compatibleSelection.length,
            })}
          </p>
          {compatibleSelection.length ? (
            <div className="flex items-center gap-2">
              <div className="w-fit shrink-0">
              <Select
                value={bulkDecision || '__none__'}
                onValueChange={(value) => {
                  setBulkDecision(value === '__none__' ? '' : (value as ReviewDecision))
                  setBulkPreview(null)
                }}
              >
                <SelectTrigger size="xs" aria-label={t('fields.bulkDecision')}>
                  <SelectValue placeholder={t('fields.bulkDecision')} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">{t('fields.chooseCompatibleDecision')}</SelectItem>
                  {bulkOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {decisionLabel(option.value, option.label, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              </div>
              {bulkPreview ? (
                <Button size="xs" onClick={confirmBulk} loading={bulkState === 'confirming'}>
                  {t('actions.confirmCount', { count: bulkPreview.eligibleCount })}
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={previewBulk}
                  loading={bulkState === 'previewing'}
                  disabled={!bulkDecision}
                >
                  {t('actions.previewBulk')}
                </Button>
              )}
            </div>
          ) : null}
        </div>
        {bulkPreview ? (
          <ReviewNotice
            className="m-sara-3"
            title={t('messages.bulkPreview', {
              count: bulkPreview.eligibleCount,
              decision: decisionLabel(bulkPreview.decision.value, bulkPreview.decision.label, t),
            })}
          >
            {bulkPreview.incompatible.length ? (
              <p>{t('messages.bulkExcluded', { count: bulkPreview.incompatible.length })}</p>
            ) : null}
            <p>
              {t('messages.bulkExpires', {
                date: formatQueueTimestamp(bulkPreview.expiresAt, format, t),
              })}
            </p>
          </ReviewNotice>
        ) : null}
        {bulkMessage ? (
          <Alert
            className="m-sara-3"
            density="compact"
            tone={bulkState === 'error' ? 'danger' : 'neutral'}
            icon={bulkState === 'error' ? 'status.error' : 'status.info'}
            role="status"
            description={bulkMessage}
          />
        ) : null}
        <div className="grid lg:grid-cols-3">
          <div className="min-w-0 border-b border-sara-color-border lg:max-h-[var(--sara-measure-mobile-sheet-max-block-size)] lg:overflow-y-auto lg:border-b-0 lg:border-r">
            {queue.items.map((item) => (
              <QueueRow
                key={item.id}
                item={item}
                selected={item.id === selectedItemId}
                checked={selectedIds.has(item.id)}
                onOpen={() => setSelectedItemId(item.id)}
                onToggle={(checked) => toggleSelected(item.id, checked)}
              />
            ))}
            <div className="flex items-center justify-between gap-2 px-3 py-3">
              <Button
                variant="ghost"
                size="sm"
                leadingIcon="navigation.chevronLeft"
                disabled={!queue.page.previousCursor}
                onClick={() =>
                  setFilters((current) => ({
                    ...current,
                    cursor: queue.page.previousCursor ?? undefined,
                  }))
                }
              >
                {t('actions.previousPage')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                trailingIcon="navigation.chevronRight"
                disabled={!queue.page.nextCursor}
                onClick={() =>
                  setFilters((current) => ({
                    ...current,
                    cursor: queue.page.nextCursor ?? undefined,
                  }))
                }
              >
                {t('actions.nextPage')}
              </Button>
            </div>
          </div>
          <div className="min-w-0 lg:col-span-2 lg:max-h-[var(--sara-measure-mobile-sheet-max-block-size)] lg:overflow-y-auto">
            {selectedQueueItem &&
            selectedQueueItem.status.value !== 'approved' &&
            itemState.status !== 'ready' ? (
              <div className="px-4 pt-4">
                <PredictionCaptureNotice t={t} />
              </div>
            ) : null}
            {itemState.status === 'loading' ? <DetailLoading /> : null}
            {itemState.status === 'idle' ? (
              <StateNotice
                className="p-sara-4"
                kind="empty"
                message={`${t('states.selectItemTitle')}. ${t('states.selectItemDescription')}`}
              />
            ) : null}
            {itemState.status === 'error' ? (
              <ReviewCenterState
                icon={itemState.unavailable ? 'status.fileWarning' : 'status.warning'}
                title={
                  itemState.unavailable
                    ? t('states.detailUnavailableTitle')
                    : t('errors.detailLoadTitle')
                }
                description={
                  itemState.unavailable ? t('states.detailEndpointUnavailable') : itemState.message
                }
                tone={itemState.unavailable ? 'warning' : 'danger'}
                onRetry={() => setItemAttempt((value) => value + 1)}
                className="m-sara-4"
              />
            ) : null}
            {itemState.status === 'ready' ? (
              <DetailView
                data={itemState.data}
                position={itemIndex + 1}
                total={queue.items.length}
                onPrevious={() => navigate(-1)}
                onNext={() => navigate(1)}
                onSkip={() => navigate(1)}
                onRefresh={() => setItemAttempt((value) => value + 1)}
                onFinalized={() => {
                  setItemAttempt((value) => value + 1)
                  setQueueAttempt((value) => value + 1)
                }}
                tenantId={tenantId}
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
