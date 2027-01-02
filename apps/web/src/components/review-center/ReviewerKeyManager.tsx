'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Combobox,
  Dialog,
  DialogContent,
  DialogFooter,
  EmptyState,
  Field,
  SaraIcon,
  Textarea,
} from '@/design-system'
import {
  getReviewCenterAdminMe,
  enrollReviewerKey,
  listReviewerCandidates,
  listReviewerKeys,
  revokeReviewerKey,
  type ReviewCenterAdminMe,
  type ReviewerCandidate,
  type ReviewerKeyMetadata,
} from '@/lib/api/review-center-admin'
import { ReviewCenterState } from './ReviewCenterState'
import { TechnicalDisclosure, TechnicalValue } from './advanced/shared'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface ReviewerKeyManagerProps {
  /** False where the page above already carries the title; it then stays for assistive technology only. */
  titled?: boolean
  tenantId: string
}

type LoadState =
  | { status: 'loading' }
  | {
      status: 'ready'
      me: ReviewCenterAdminMe
      keys: ReviewerKeyMetadata[]
      reviewers: ReviewerCandidate[]
    }
  | { status: 'forbidden' }
  | { status: 'error'; message: string }

type PendingAction =
  | { kind: 'enroll' | 'rotate'; reviewer: ReviewerCandidate }
  | { kind: 'revoke'; reviewer: ReviewerCandidate; key: ReviewerKeyMetadata }
  | null

function formatDate(
  value: string | null,
  locale: string,
  notRecorded: string,
  unavailable: string
): string {
  if (!value) return notRecorded
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return unavailable
  return formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
}

function reviewerDescription(reviewer: ReviewerCandidate): string {
  return [reviewer.email, reviewer.role].filter(Boolean).join(' · ')
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

export function ReviewerKeyManager({ tenantId, titled = true }: ReviewerKeyManagerProps) {
  const t = useTranslations('settings.reviewCenter.reviewerKeys')
  const locale = useLocale()
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [selectedReviewerId, setSelectedReviewerId] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<PendingAction>(null)
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setState({ status: 'loading' })
    setNotice(null)

    getReviewCenterAdminMe(controller.signal)
      .then(async (me) => {
        if (!me.platformAdmin) {
          setState({ status: 'forbidden' })
          return
        }
        const [keys, reviewers] = await Promise.all([
          listReviewerKeys(tenantId, controller.signal),
          listReviewerCandidates(tenantId, controller.signal),
        ])
        if (controller.signal.aborted) return
        setState({ status: 'ready', me, keys, reviewers })
        setSelectedReviewerId((current) => {
          if (current && reviewers.some((reviewer) => reviewer.id === current)) return current
          return (
            reviewers.find((reviewer) => reviewer.id === me.user.id)?.id ?? reviewers[0]?.id ?? null
          )
        })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setState({ status: 'error', message: errorMessage(error, t('errors.operationFallback')) })
      })

    return () => controller.abort()
  }, [attempt, tenantId])

  const selectedReviewer = useMemo(
    () =>
      state.status === 'ready'
        ? (state.reviewers.find((reviewer) => reviewer.id === selectedReviewerId) ?? null)
        : null,
    [selectedReviewerId, state]
  )
  const selectedKeys = useMemo(
    () =>
      state.status === 'ready' && selectedReviewer
        ? state.keys.filter((key) => key.reviewerUserId === selectedReviewer.id)
        : [],
    [selectedReviewer, state]
  )
  const activeKey = selectedKeys.find((key) => key.revokedAt === null) ?? null

  const openAction = (action: PendingAction) => {
    setReason('')
    setNotice(null)
    setPendingAction(action)
  }

  const closeAction = () => {
    if (submitting) return
    setPendingAction(null)
    setReason('')
  }

  const submitAction = async () => {
    if (state.status !== 'ready' || !pendingAction || !reason.trim()) return
    setSubmitting(true)
    setNotice(null)
    try {
      if (pendingAction.kind === 'revoke') {
        await revokeReviewerKey({
          tenantId,
          keyEnvelopeId: pendingAction.key.id,
          reason: reason.trim(),
        })
      } else {
        await enrollReviewerKey({
          tenantId,
          reviewerUserId: pendingAction.reviewer.id,
          rotateExisting: pendingAction.kind === 'rotate',
          reason: reason.trim(),
        })
      }
      const keys = await listReviewerKeys(tenantId)
      setState({ ...state, keys })
      setNotice(
        pendingAction.kind === 'enroll'
          ? `A managed signing key is now active for ${pendingAction.reviewer.label}.`
          : pendingAction.kind === 'rotate'
            ? `The managed signing key for ${pendingAction.reviewer.label} was rotated.`
            : `The managed signing key for ${pendingAction.reviewer.label} was revoked.`
      )
      setPendingAction(null)
      setReason('')
    } catch (error) {
      setNotice(errorMessage(error, t('errors.operationFallback')))
    } finally {
      setSubmitting(false)
    }
  }

  if (state.status === 'loading') {
    return (
      <ReviewCenterState
        icon="entity.key"
        title={t('states.loadingTitle')}
        description={t('states.loadingDescription')}
        busy
      />
    )
  }

  if (state.status === 'forbidden') {
    return (
      <ReviewCenterState
        icon="status.securityWarning"
        title={t('states.unavailableTitle')}
        description={t('states.forbiddenDescription')}
        tone="warning"
      />
    )
  }

  if (state.status === 'error') {
    return (
      <ReviewCenterState
        icon="status.securityWarning"
        title={t('states.unavailableTitle')}
        description={state.message}
        tone="danger"
        onRetry={() => setAttempt((value) => value + 1)}
      />
    )
  }

  return (
    <section aria-labelledby="reviewer-key-heading" className="min-w-0">
      <div className="flex flex-col gap-4 border-b border-sara-color-border pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-sara-color-text-link">
            <SaraIcon name="entity.key" size="md" decorative />
            {t('eyebrow')}
          </div>
          <h1
            id="reviewer-key-heading"
            className={titled ? 'mt-2 text-xl font-semibold' : 'sr-only'}
          >
            {t('title')}
          </h1>
          <p className="mt-2 text-sm leading-6 text-sara-color-text-secondary">{t('description')}</p>
        </div>
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={() => setAttempt((value) => value + 1)}
        >
          {t('actions.refresh')}
        </Button>
      </div>

      <p className="mt-4 max-w-3xl text-sm leading-6 text-sara-color-text-secondary">{t('privacyNote')}</p>

      {notice ? (
        <Alert className="mt-4" density="compact" tone="info" icon="status.info" role="status" description={notice} />
      ) : null}

      {state.reviewers.length === 0 ? (
        <EmptyState
          className="mt-6"
          state="empty"
          title={t('states.noEligibleMembers')}
          description={t('states.noEligibleMembersDescription')}
        />
      ) : (
        <>
          <div className="mt-6 max-w-xl">
            <p id="reviewer-selector-label" className="text-sm font-medium">
              {t('fields.reviewer')}
            </p>
            <ReviewerSelector
              reviewers={state.reviewers}
              value={selectedReviewerId}
              onChange={setSelectedReviewerId}
            />
          </div>

          {selectedReviewer ? (
            <div className="mt-6 border-y border-sara-color-border">
              {selectedKeys.length === 0 ? (
                <EmptyState
                  className="my-6"
                  state="empty"
                  icon="entity.key"
                  title={t('states.noActiveKey')}
                  description={t('states.noActiveKeyDescription', {
                    reviewer: selectedReviewer.label,
                  })}
                  action={
                    <Button
                      size="sm"
                      leadingIcon="entity.key"
                      onClick={() => openAction({ kind: 'enroll', reviewer: selectedReviewer })}
                    >
                      {t('actions.enrollManagedKey')}
                    </Button>
                  }
                />
              ) : (
                <ul aria-label={t('labels.keyHistory', { reviewer: selectedReviewer.label })}>
                  {selectedKeys.map((key) => (
                    <li
                      key={key.id}
                      className="border-b border-sara-color-border py-5 last:border-b-0"
                    >
                      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-sm font-semibold">
                              {t('states.keyVersionHeading', {
                                reviewer: selectedReviewer.label,
                                version: key.keyVersion,
                              })}
                            </h2>
                            {key.revokedAt ? (
                              <Badge icon="action.reject">{t('states.revoked')}</Badge>
                            ) : (
                              <Badge tone="success">{t('states.active')}</Badge>
                            )}
                          </div>
                          <p className="mt-1 text-sm text-sara-color-text-secondary">
                            {reviewerDescription(selectedReviewer)}
                          </p>
                          <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                            <div>
                              <dt className="text-xs text-sara-color-text-secondary">
                                {t('fields.created')}
                              </dt>
                              <dd className="mt-1">
                                {formatDate(
                                  key.createdAt,
                                  locale,
                                  t('values.notRecorded'),
                                  t('values.unavailable')
                                )}
                              </dd>
                            </div>
                            {key.revokedAt ? (
                              <div>
                                <dt className="text-xs text-sara-color-text-secondary">
                                  {t('fields.revoked')}
                                </dt>
                                <dd className="mt-1">
                                  {formatDate(
                                    key.revokedAt,
                                    locale,
                                    t('values.notRecorded'),
                                    t('values.unavailable')
                                  )}
                                </dd>
                              </div>
                            ) : null}
                            {key.revocationReason ? (
                              <div className="sm:col-span-2">
                                <dt className="text-xs text-sara-color-text-secondary">
                                  {t('fields.revocationReason')}
                                </dt>
                                <dd className="mt-1 whitespace-pre-wrap">{key.revocationReason}</dd>
                              </div>
                            ) : null}
                          </dl>
                          <div className="mt-4">
                            <TechnicalDisclosure label={t('labels.technicalDetails')}>
                              <TechnicalValue label={t('fields.fingerprint')}>
                                {key.publicKeyFingerprint}
                              </TechnicalValue>
                            </TechnicalDisclosure>
                          </div>
                        </div>
                        {!key.revokedAt ? (
                          <div className="flex shrink-0 flex-wrap gap-2">
                            <Button
                              variant="neutral"
                              size="sm"
                              leadingIcon="action.refresh"
                              onClick={() =>
                                openAction({ kind: 'rotate', reviewer: selectedReviewer })
                              }
                            >
                              {t('actions.rotateShort')}
                            </Button>
                            <Button
                              variant="danger"
                              size="sm"
                              leadingIcon="action.reject"
                              onClick={() =>
                                openAction({ kind: 'revoke', reviewer: selectedReviewer, key })
                              }
                            >
                              {t('actions.revokeShort')}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
        </>
      )}

      {activeKey ? (
        <p className="mt-4 text-xs leading-5 text-sara-color-text-secondary">
          {t('messages.rotationNote')}
        </p>
      ) : null}

      <KeyActionDialog
        action={pendingAction}
        reason={reason}
        submitting={submitting}
        onReasonChange={setReason}
        onClose={closeAction}
        onConfirm={submitAction}
      />
    </section>
  )
}

function ReviewerSelector({
  reviewers,
  value,
  onChange,
}: {
  reviewers: ReviewerCandidate[]
  value: string | null
  onChange: (value: string) => void
}) {
  const t = useTranslations('settings.reviewCenter.reviewerKeys')
  const selected = reviewers.find((reviewer) => reviewer.id === value) ?? null

  return (
    <div className="mt-2 grid gap-sara-1">
      <Combobox
        label={t('fields.reviewer')}
        aria-labelledby="reviewer-selector-label"
        options={reviewers.map((reviewer) => ({
          value: reviewer.id,
          label: reviewer.label,
          description: reviewerDescription(reviewer),
          searchText: `${reviewer.label} ${reviewer.email ?? ''} ${reviewer.role}`,
        }))}
        value={value}
        onValueChange={(next) => {
          if (next) onChange(next)
        }}
        placeholder={t('fields.selectMember')}
        searchLabel={t('fields.searchPlaceholder')}
        searchPlaceholder={t('fields.searchPlaceholder')}
        emptyMessage={t('states.noMembersFound')}
      />
      {selected ? (
        <p className="text-xs text-sara-color-text-secondary">{reviewerDescription(selected)}</p>
      ) : null}
    </div>
  )
}

function KeyActionDialog({
  action,
  reason,
  submitting,
  onReasonChange,
  onClose,
  onConfirm,
}: {
  action: PendingAction
  reason: string
  submitting: boolean
  onReasonChange: (value: string) => void
  onClose: () => void
  onConfirm: () => void
}) {
  const t = useTranslations('settings.reviewCenter.reviewerKeys')
  const kind = action?.kind
  const reviewer = action?.reviewer.label ?? t('values.thisReviewer')
  const title =
    kind === 'enroll'
      ? t('actions.enrollTitle')
      : kind === 'rotate'
        ? t('actions.rotateTitle')
        : t('actions.revokeTitle')
  const description =
    kind === 'enroll'
      ? t('actions.enrollDescription', { reviewer })
      : kind === 'rotate'
        ? t('actions.rotateDescription', { reviewer })
        : t('actions.revokeDescription', { reviewer })
  const confirmLabel =
    kind === 'enroll'
      ? t('actions.enroll')
      : kind === 'rotate'
        ? t('actions.rotate')
        : t('actions.revoke')

  // A tap beside the dialog or Escape must not throw away the typed reason; Cancel and the X still close. While the
  // key service works, `onClose` itself refuses.
  const keepOpen = (event: Event) => {
    if (submitting || reason.trim()) event.preventDefault()
  }

  return (
    <Dialog open={action !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        role="alertdialog"
        title={title}
        description={description}
        closeLabel={t('actions.cancel')}
        onInteractOutside={keepOpen}
        onEscapeKeyDown={keepOpen}
      >
        <Field label={t('fields.reason')}>
          <Textarea
            id="reviewer-key-reason"
            value={reason}
            onChange={(event) => onReasonChange(event.target.value)}
            placeholder={t('fields.reasonPlaceholder')}
            maxLength={2000}
            disabled={submitting}
            rows={3}
            required
          />
        </Field>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            {t('actions.cancel')}
          </Button>
          <Button
            variant={kind === 'revoke' ? 'danger' : 'primary'}
            onClick={onConfirm}
            loading={submitting}
            disabled={!reason.trim()}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
