'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  RadioGroup,
  RadioGroupItem,
  StateNotice,
  Textarea,
} from '@/design-system'
import {
  type GovernedActionPreview,
  type PermittedGovernedAction,
} from '@/lib/api/review-center-advanced'
import { formatReviewDate, MissingEvidenceList } from './shared'

type Preview = Pick<
  GovernedActionPreview,
  | 'title'
  | 'actionLabel'
  | 'summary'
  | 'affectedScope'
  | 'preconditions'
  | 'blockedEvidence'
  | 'expiresAt'
> & {
  confirmationNoteRequired: boolean
  confirmationAvailable?: boolean
  confirmationBlockers?: string[]
}

export interface GovernedActionInput {
  correctionText?: string
  proposedScope?: Record<string, string>
}

interface GovernedActionDialogProps<TPreview extends Preview> {
  open: boolean
  title: string
  actions: PermittedGovernedAction[]
  onOpenChange: (open: boolean) => void
  onPreview: (action: string, input: GovernedActionInput) => Promise<TPreview>
  onConfirm: (preview: TPreview, note: string | null) => Promise<void>
  requireReason?: boolean
  previewHeading?: string
}

export function GovernedActionDialog<TPreview extends Preview = Preview>({
  open,
  title,
  actions,
  onOpenChange,
  onPreview,
  onConfirm,
  requireReason = false,
  previewHeading,
}: GovernedActionDialogProps<TPreview>) {
  const t = useTranslations('settings.reviewCenter.advanced.governedAction')
  const locale = useLocale()
  const [action, setAction] = useState<string>('')
  const [preview, setPreview] = useState<TPreview | null>(null)
  const [note, setNote] = useState('')
  const [correctionText, setCorrectionText] = useState('')
  const [proposedScope, setProposedScope] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const atomicActions = new Set([
    'confirm',
    'reject',
    'correct',
    'invalidate',
    'retract',
    'forget',
    'promote_scope',
  ])
  const actionLabel = (value: string, fallback: string) =>
    atomicActions.has(value) && fallback.trim().toLowerCase() === value.replace(/_/g, ' ')
      ? t(`atomicActions.${value}.label`)
      : fallback
  const atomicEffects: Record<string, string> = {
    confirm: 'Accept this canonical relation candidate through the Memory Firewall owner.',
    reject: 'Reject this canonical relation candidate through the Memory Firewall owner.',
    correct: 'Block the current assertion and create a correction candidate for governed review.',
    invalidate: 'Invalidate the current assertion and block stale reads.',
    retract: 'Retract the current assertion and block stale reads.',
    forget: 'Hide the current assertion and block stale reads.',
    promote_scope: 'Create a governed scope-promotion candidate; it is not promoted immediately.',
  }
  const requireNote = requireReason || preview?.confirmationNoteRequired === true

  const reset = () => {
    setAction('')
    setPreview(null)
    setNote('')
    setCorrectionText('')
    setProposedScope('')
    setBusy(false)
    setFailure(null)
  }
  const close = (nextOpen: boolean) => {
    if (!nextOpen) reset()
    onOpenChange(nextOpen)
  }
  // While the action runs nothing closes the dialog.
  const cancel = () => {
    if (!busy) close(false)
  }
  // A tap beside the dialog or Escape must not throw away typed text or the preview; Cancel and the X still close.
  const keepOpen = (event: Event) => {
    if (busy || preview || correctionText.trim() || proposedScope.trim() || note.trim()) {
      event.preventDefault()
    }
  }
  const selectedAction = actions.find((item) => item.value === action)
  const needsCorrection = action === 'correct'
  const needsScope = action === 'promote_scope'
  const actionInputMissing =
    (needsCorrection && !correctionText.trim()) || (needsScope && !proposedScope.trim())
  const confirmationBlocked =
    preview?.confirmationAvailable === false ||
    (preview?.confirmationAvailable !== true && (preview?.blockedEvidence.length ?? 0) > 0) ||
    (preview?.confirmationBlockers?.length ?? 0) > 0
  const informationalEvidence =
    preview?.confirmationAvailable === true ? preview.blockedEvidence : []
  const blockingEvidence =
    preview?.confirmationAvailable === true ? [] : (preview?.blockedEvidence ?? [])

  const loadPreview = async () => {
    if (!action || !selectedAction?.available || actionInputMissing) return
    setBusy(true)
    setFailure(null)
    try {
      setPreview(
        await onPreview(action, {
          ...(correctionText.trim() ? { correctionText: correctionText.trim() } : {}),
          ...(proposedScope.trim() ? { proposedScope: { scope: proposedScope.trim() } } : {}),
        })
      )
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : t('errors.previewFallback'))
    } finally {
      setBusy(false)
    }
  }
  const confirm = async () => {
    if (!preview || confirmationBlocked || (requireNote && !note.trim())) return
    setBusy(true)
    setFailure(null)
    try {
      await onConfirm(preview, note.trim() || null)
      close(false)
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : t('errors.confirmFallback'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : cancel())}>
      <DialogContent
        title={preview?.title ?? title}
        description={preview ? preview.summary : t('description')}
        closeLabel={t('actions.cancel')}
        onInteractOutside={keepOpen}
        onEscapeKeyDown={keepOpen}
      >
        {!preview ? (
          <div className="space-y-5">
            <fieldset className="grid gap-sara-3">
              <legend className="text-sm font-medium">{t('labels.availableActions')}</legend>
              <RadioGroup
                name="governed-action"
                value={action}
                disabled={busy}
                aria-label={t('labels.availableActions')}
                onValueChange={(value) => {
                  setAction(value)
                  setCorrectionText('')
                  setProposedScope('')
                }}
              >
                {actions.map((item) => (
                  <label
                    key={item.value}
                    className="flex cursor-pointer items-start gap-sara-3 border-b border-sara-color-border py-sara-3 last:border-b-0"
                  >
                    <RadioGroupItem flush value={item.value} disabled={!item.available || busy} />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">
                        {actionLabel(item.value, item.label)}
                      </span>
                      <span className="mt-0.5 block text-xs text-sara-color-text-secondary">
                        {item.available
                          ? atomicActions.has(item.value) &&
                            item.description === atomicEffects[item.value]
                            ? t(`atomicActions.${item.value}.description`)
                            : item.description
                          : item.unavailableReason}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </fieldset>
            {needsCorrection ? (
              <Field label={t('fields.correctedAssertion')}>
                <Textarea
                  id="governed-action-correction"
                  value={correctionText}
                  onChange={(event) => setCorrectionText(event.target.value)}
                  placeholder={t('fields.correctedAssertionPlaceholder')}
                  disabled={busy}
                  rows={3}
                />
              </Field>
            ) : null}
            {needsScope ? (
              <Field label={t('fields.proposedScope')}>
                <Textarea
                  id="governed-action-scope"
                  value={proposedScope}
                  onChange={(event) => setProposedScope(event.target.value)}
                  placeholder={t('fields.proposedScopePlaceholder')}
                  disabled={busy}
                  rows={3}
                />
              </Field>
            ) : null}
          </div>
        ) : (
          <div className="space-y-5">
            <section>
              <h3 className="text-sm font-semibold">
                {previewHeading ?? t('labels.previewHeading')}
              </h3>
              <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-sara-color-text-secondary">{t('labels.action')}</dt>
                  <dd className="mt-1 font-medium">{actionLabel(action, preview.actionLabel)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-sara-color-text-secondary">{t('labels.affectedScope')}</dt>
                  <dd className="mt-1 font-medium">{preview.affectedScope}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-xs text-sara-color-text-secondary">{t('labels.validUntil')}</dt>
                  <dd className="mt-1 font-medium">
                    {formatReviewDate(
                      preview.expiresAt,
                      locale,
                      t('values.notRecorded'),
                      t('values.unavailable')
                    )}
                  </dd>
                </div>
              </dl>
            </section>
            {preview.preconditions.length > 0 ? (
              <section>
                <h3 className="text-sm font-semibold">{t('labels.requiredBeforeConfirmation')}</h3>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-sara-color-text-secondary">
                  {preview.preconditions.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </section>
            ) : null}
            <MissingEvidenceList items={blockingEvidence} heading={t('labels.blockedEvidence')} />
            <MissingEvidenceList
              items={informationalEvidence}
              heading={t('labels.informationalLimitations')}
            />
            {preview.confirmationBlockers && preview.confirmationBlockers.length > 0 ? (
              <section>
                <h3 className="text-sm font-semibold">{t('states.confirmationUnavailable')}</h3>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-sara-color-text-secondary">
                  {preview.confirmationBlockers.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </section>
            ) : null}
            {requireNote ? (
              <Field label={t('fields.reason')}>
                <Textarea
                  id="governed-action-reason"
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  placeholder={t('fields.reasonPlaceholder')}
                  disabled={busy}
                  rows={3}
                />
              </Field>
            ) : null}
          </div>
        )}
        {failure ? <StateNotice className="mt-4" kind="error" message={failure} /> : null}
        <DialogFooter>
          <Button variant="ghost" onClick={cancel} disabled={busy}>
            {t('actions.cancel')}
          </Button>
          {preview ? (
            <Button
              onClick={confirm}
              loading={busy}
              disabled={confirmationBlocked || (requireNote && !note.trim())}
            >
              {t('actions.confirm')}
            </Button>
          ) : (
            <Button
              onClick={loadPreview}
              loading={busy}
              disabled={!selectedAction?.available || actionInputMissing}
            >
              {t('actions.review')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
