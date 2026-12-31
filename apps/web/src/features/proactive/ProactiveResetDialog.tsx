'use client'

import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, AlertDialog, AlertDialogContent, Button } from '@/design-system'
import { cancelActiveChatRun } from '@/lib/chat-queries'
import { proactiveApi, ProactiveApiError, type ProactiveEnvelope } from '@/lib/api/proactive'
import { toast } from '@/lib/toast'

export interface ProactiveResetTarget {
  scope: string
  threadId: string
  sessionId: string
}
interface Props {
  target: ProactiveResetTarget
  isCurrent: (target: ProactiveResetTarget) => boolean
  currentEnvelope: () => ProactiveEnvelope | undefined
  refresh: () => Promise<ProactiveEnvelope | undefined>
  onApplied: (envelope: ProactiveEnvelope) => void
  onClose: () => void
}
function sameBinding(
  envelope: ProactiveEnvelope | undefined,
  target: ProactiveResetTarget
): envelope is ProactiveEnvelope {
  return (
    envelope?.settings.thread_id === target.threadId &&
    envelope.settings.session_id === target.sessionId
  )
}

export function ProactiveResetDialog({
  target,
  isCurrent,
  currentEnvelope,
  refresh,
  onApplied,
  onClose,
}: Props) {
  const t = useTranslations('settings.proactive')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [uncertain, setUncertain] = useState(false)
  const inFlight = useRef(false)

  const confirm = async () => {
    if (inFlight.current || uncertain || !isCurrent(target)) return
    const current = currentEnvelope()
    if (!sameBinding(current, target)) return
    inFlight.current = true
    setPending(true)
    setFailure(null)
    let resetSubmitted = false
    try {
      if (!isCurrent(target)) return
      let next = await proactiveApi.pause(current.config_revision)
      if (!isCurrent(target) || !sameBinding(next, target)) return
      onApplied(next)
      if (next.session.active_run_id) {
        if (!isCurrent(target)) return
        await cancelActiveChatRun(target.threadId)
        if (!isCurrent(target)) return
        const refreshed = await refresh()
        if (!isCurrent(target) || !sameBinding(refreshed, target)) return
        next = refreshed
      }
      if (next.settings.enabled) throw new ProactiveApiError('PROACTIVE_RESET_REQUIRES_PAUSE', 409)
      if (next.session.active_run_id) throw new ProactiveApiError('PROACTIVE_RESET_BUSY', 409)
      if (!isCurrent(target)) return
      resetSubmitted = true
      const reset = await proactiveApi.reset(next.config_revision)
      if (!isCurrent(target)) return
      onApplied(reset)
      toast.confirmation({ title: t('resetDone') })
      onClose()
    } catch (cause) {
      if (!isCurrent(target)) return
      if (resetSubmitted && (!(cause instanceof ProactiveApiError) || cause.status >= 500)) {
        setUncertain(true)
        setFailure('resetUncertain')
      } else {
        setFailure(
          cause instanceof ProactiveApiError
            ? cause.code === 'PROACTIVE_STALE_REVISION'
              ? 'conflict'
              : cause.code === 'PROACTIVE_RESET_BUSY'
                ? 'resetBusy'
                : cause.code === 'PROACTIVE_RESET_REQUIRES_PAUSE'
                  ? 'resetRequiresPause'
                  : cause.code === 'PROACTIVE_NOT_INITIALIZED'
                    ? 'resetUnavailable'
                    : cause.status === 401
                      ? 'unauthorized'
                      : cause.status === 403
                        ? 'forbidden'
                        : 'failed'
            : 'failed'
        )
      }
    } finally {
      inFlight.current = false
      if (isCurrent(target)) setPending(false)
    }
  }
  return (
    <AlertDialog
      open={isCurrent(target)}
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
    >
      <AlertDialogContent
        title={t('resetSession')}
        verb={t('resetVerb')}
        target={t('resetPreserves')}
        consequence={t('resetConsequence')}
        cancelLabel={t('cancelReset')}
        confirmLabel={pending ? t('resetting') : t('resetSession')}
        confirmDisabled={pending || uncertain}
        onConfirm={(event) => {
          event.preventDefault()
          void confirm()
        }}
      >
        {failure ? <Alert tone="danger" density="compact" description={t(failure)} /> : null}
        {uncertain ? (
          <Button
            variant="neutral"
            leadingIcon="action.refresh"
            onClick={() => {
              if (!isCurrent(target)) return
              void refresh().catch(() => {
                if (isCurrent(target)) setFailure('resetUncertain')
              })
            }}
          >
            {t('reload')}
          </Button>
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  )
}
