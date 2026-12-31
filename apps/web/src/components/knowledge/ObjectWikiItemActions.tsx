'use client'

/**
 * Confirm / Correct / Withdraw for one wiki item.
 *
 * Withdraw maps to `retract`: the statement stops being used, the history stays visible
 * (decided 2026-08-29). Correct stores the user's text verbatim.
 *
 * Desktop shows the three actions inline; at 390px they collapse into one dropdown menu. Both
 * surfaces drive the same dialog state, so the dialogs exist once.
 */

import { useState } from 'react'
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogContent,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  Spinner,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/design-system'
import { useTranslations } from 'next-intl'

import type { WikiItem, WikiItemAction } from '@sara/contracts'
import styles from './knowledge.module.css'

export const WIKI_CORRECTION_MAX_LENGTH = 4000

export type ObjectWikiActionPhase = 'idle' | 'in_flight' | 'applied' | 'conflict' | 'failed'

export interface ObjectWikiItemActionState {
  phase: ObjectWikiActionPhase
  action?: WikiItemAction
  message?: string | null
}

export interface ObjectWikiItemActionInput {
  itemKey: string
  action: WikiItemAction
  unitId: string
  unitHead: { head_key_hash: string; head_version: number }
  correctionText?: string
}

export interface ObjectWikiItemActionsProps {
  item: WikiItem
  enabled: boolean
  /** Machine reason the route gave for switching actions off, rendered verbatim when present. */
  disabledReason?: string | null
  /** True while the page is behind its units; acting on a stale page would be rejected anyway. */
  stale?: boolean
  state?: ObjectWikiItemActionState
  onAction: (input: ObjectWikiItemActionInput) => void
  onReload?: () => void
  onDismiss?: (itemKey: string) => void
}

export function ObjectWikiItemActions({
  item,
  enabled,
  disabledReason,
  stale = false,
  state = { phase: 'idle' },
  onAction,
  onReload,
  onDismiss,
}: ObjectWikiItemActionsProps) {
  const t = useTranslations('knowledge')
  const [correctOpen, setCorrectOpen] = useState(false)
  const [withdrawOpen, setWithdrawOpen] = useState(false)
  const [correction, setCorrection] = useState('')
  const [correctionError, setCorrectionError] = useState<string | null>(null)

  const target = item.unit_heads[0]
  const inFlight = state.phase === 'in_flight'
  const blocked = !enabled || stale || !target
  const controlsDisabled = blocked || inFlight

  // A wiki item built from historical units carries no head (`unit_heads: []`): the event is past
  // and there is no current version to confirm, correct or withdraw. Without this branch the three
  // controls sat permanently disabled with no reason at all.
  const historical = !target
  const blockedReason = !enabled
    ? disabledReason
      ? `${t('wiki.actions.disabledCapability')} ${t('wiki.status.reason', { reason: disabledReason })}`
      : t('wiki.actions.disabledCapability')
    : stale
      ? t('wiki.actions.disabledStale')
      : historical
        ? t('wiki.actions.disabledHistorical')
        : null

  function submit(action: WikiItemAction, correctionText?: string) {
    if (!target) return
    onAction({
      itemKey: item.item_key,
      action,
      unitId: target.unit_id,
      unitHead: { head_key_hash: target.head_key_hash, head_version: target.head_version },
      correctionText,
    })
  }

  function saveCorrection() {
    const text = correction.trim()
    if (!text) {
      setCorrectionError(t('wiki.actions.correctDialog.empty'))
      return
    }
    if (text.length > WIKI_CORRECTION_MAX_LENGTH) {
      setCorrectionError(
        t('wiki.actions.correctDialog.tooLong', { max: WIKI_CORRECTION_MAX_LENGTH })
      )
      return
    }
    setCorrectionError(null)
    setCorrectOpen(false)
    setCorrection('')
    submit('correct', text)
  }

  const actionLabels: Array<{ action: WikiItemAction; label: string; run: () => void }> = [
    { action: 'confirm', label: t('wiki.actions.confirm'), run: () => submit('confirm') },
    { action: 'correct', label: t('wiki.actions.correct'), run: () => setCorrectOpen(true) },
    { action: 'withdraw', label: t('wiki.actions.withdraw'), run: () => setWithdrawOpen(true) },
  ]

  const inlineControls = (
    <div className="hidden flex-wrap items-center gap-2 sm:flex">
      {actionLabels.map((entry) => (
        <Button
          variant={entry.action === 'confirm' ? 'neutral' : 'ghost'}
          size="sm"
          key={entry.action}
          type="button"
          disabled={controlsDisabled}
          onClick={entry.run}
          data-testid={`object-wiki-action-${entry.action}`}
        >
          {entry.label}
        </Button>
      ))}
    </div>
  )

  const menuControls = (
    <div className="sm:hidden">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            iconOnly
            icon="action.more"
            variant="neutral"
            size="sm"
            disabled={controlsDisabled}
            aria-label={t('wiki.actions.menuLabel')}
            data-testid="object-wiki-action-menu"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {actionLabels.map((entry) => (
            <DropdownMenuItem
              key={entry.action}
              onSelect={entry.run}
              data-testid={`object-wiki-menu-action-${entry.action}`}
            >
              {entry.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )

  return (
    <div className="flex flex-col gap-2" data-testid="object-wiki-item-actions">
      <div className="flex flex-wrap items-center gap-2">
        {blockedReason ? (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <span tabIndex={0} data-testid="object-wiki-actions-blocked">
                  {inlineControls}
                  {menuControls}
                </span>
              </TooltipTrigger>
              <TooltipContent>{blockedReason}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          <>
            {inlineControls}
            {menuControls}
          </>
        )}

        {inFlight ? (
          <span
            className={`${styles.meta} flex items-center gap-1 text-sara-color-text-muted`}
            role="status"
            data-testid="object-wiki-action-in-flight"
          >
            <Spinner decorative size="xs" />
            {t('wiki.actions.inFlight')}
          </span>
        ) : null}

        {state.phase === 'applied' ? (
          <span
            className={`${styles.meta} text-sara-color-text-muted`}
            role="status"
            data-testid="object-wiki-action-applied"
          >
            {t('wiki.actions.applied')}
          </span>
        ) : null}
      </div>

      {historical ? (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="object-wiki-actions-historical"
        >
          {t('wiki.actions.disabledHistorical')}
        </p>
      ) : null}

      {item.unit_heads.length > 1 ? (
        <p className={`${styles.meta} text-sara-color-text-muted`}>
          {t('wiki.actions.multiUnitNote', { count: item.unit_heads.length })}
        </p>
      ) : null}

      {state.phase === 'conflict' ? (
        <Alert tone="danger" data-testid="object-wiki-action-conflict">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{t('wiki.actions.conflict')}</span>
            {onReload ? (
              <Button variant="secondary" size="sm" type="button" onClick={onReload}>
                {t('wiki.actions.reload')}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {state.phase === 'failed' ? (
        <Alert tone="danger" data-testid="object-wiki-action-failed">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{state.message?.trim() || t('wiki.actions.failed')}</span>
            {onDismiss ? (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => onDismiss(item.item_key)}
              >
                {t('wiki.actions.dismiss')}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <Dialog open={correctOpen} onOpenChange={setCorrectOpen}>
        <DialogContent
          title={t('wiki.actions.correctDialog.title')}
          description={t('wiki.actions.correctDialog.description')}
          closeLabel={t('wiki.actions.correctDialog.cancel')}
        >
          <div className={styles.stack}>
            <Field
              label={t('wiki.actions.correctDialog.label')}
              error={correctionError ?? undefined}
              controlId={`wiki-correction-${item.item_key}`}
            >
              <Textarea
                value={correction}
                rows={5}
                maxLength={WIKI_CORRECTION_MAX_LENGTH}
                placeholder={t('wiki.actions.correctDialog.placeholder')}
                onChange={(event) => setCorrection(event.target.value)}
                data-testid="object-wiki-correction-input"
              />
            </Field>
            {target ? (
              <p className={`${styles.meta} text-sara-color-text-muted`}>
                {t('wiki.item.technical.actionTarget', { unit: target.unit_id })}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setCorrectOpen(false)}>
              {t('wiki.actions.correctDialog.cancel')}
            </Button>
            <Button onClick={saveCorrection} data-testid="object-wiki-correction-save">
              {t('wiki.actions.correctDialog.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={withdrawOpen} onOpenChange={setWithdrawOpen}>
        <AlertDialogContent
          title={t('wiki.actions.withdrawDialog.title')}
          description={t('wiki.actions.withdrawDialog.description')}
          cancelLabel={t('wiki.actions.withdrawDialog.cancel')}
          confirmLabel={
            <span data-testid="object-wiki-withdraw-confirm">
              {t('wiki.actions.withdrawDialog.confirm')}
            </span>
          }
          onConfirm={() => submit('withdraw')}
        />
      </AlertDialog>
    </div>
  )
}
