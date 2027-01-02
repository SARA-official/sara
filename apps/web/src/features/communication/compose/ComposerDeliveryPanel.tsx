'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Checkbox,
  Field,
  Input,
  OptionSelect,
  RadioGroup,
  RadioGroupItem,
  SaraIcon,
  Textarea,
  type IconName,
} from '@/design-system'
import type {
  OutboundCapabilities,
  OutboundDeliveryState,
  OutboundReconcileInput,
  OutboundSendStatus,
} from '@/lib/api/outbound'
import {
  deliveryErrorKey,
  evidenceSourcesFor,
  fromLocalInput,
  toLocalInput,
  type ReconcileResolution,
  type ReconcileSource,
} from './composer-state'
import styles from './composer.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface Props {
  /** Core's read of the send; absent while it loads or when it could not be read. */
  status: OutboundSendStatus | undefined
  /** State from the 202 receipt, shown until the first status read arrives. */
  receiptState: OutboundDeliveryState
  statusError: boolean
  /** Status is no longer refreshed automatically (bound reached or no automatic delivery). */
  pollStopped: boolean
  delivery: OutboundCapabilities['delivery'] | undefined
  busy: boolean
  onRefresh: () => void
  onCancel: () => void
  onRetry: (acknowledgeDuplicateRisk: boolean) => void
  onReopen: () => void
  onReconcile: (input: OutboundReconcileInput) => void
  /** The host already draws the card: no frame of its own, an icon before the title, calmer copy. */
  bare?: boolean
}

/** Length of Core's hold window (OUTBOUND_SEND_UNDO_DELAY_MS): the bar is full at its start. */
const HOLD_SECONDS = 30

const STATE_ICON: Partial<Record<OutboundDeliveryState, IconName>> = {
  queued: 'status.pending',
  sending: 'status.pending',
  sent: 'status.success',
  failed: 'status.danger',
  delivery_unknown: 'status.warning',
  blocked: 'status.danger',
}

/**
 * What happened to one frozen send, and the human actions Core offers for it. Every availability
 * comes from Core's status read; this panel never infers that a send succeeded.
 */
export function ComposerDeliveryPanel({
  status,
  receiptState,
  statusError,
  pollStopped,
  delivery,
  busy,
  onRefresh,
  onCancel,
  onRetry,
  onReopen,
  onReconcile,
  bare = false,
}: Props) {
  const t = useTranslations('crm.contactsV2.compose')
  const state = status?.state ?? receiptState
  const [acknowledged, setAcknowledged] = useState(false)
  const commands = status?.commands
  const reason = (code: string | null | undefined) =>
    code === 'schema_pending' ? t('commandReason.schema_pending') : null

  const waiting = state === 'queued' || state === 'sending'

  /* Countdown to the end of the hold window, from Core's `undo.hold_until` corrected by `server_time`
     (this clock may be off). It is the hold only: after zero the send is picked up and the text says
     so instead of promising a time. */
  const holdUntil = status?.undo?.hold_until ?? null
  const clockOffset = useRef(0)
  useEffect(() => {
    clockOffset.current = status?.server_time ? Date.parse(status.server_time) - Date.now() : 0
  }, [status])
  const secondsLeft = () =>
    holdUntil ? Math.max(0, Math.ceil((Date.parse(holdUntil) - (Date.now() + clockOffset.current)) / 1000)) : null
  const [remaining, setRemaining] = useState<number | null>(() => secondsLeft())
  useEffect(() => {
    if (state !== 'queued' || !holdUntil) {
      setRemaining(null)
      return
    }
    setRemaining(secondsLeft())
    const timer = setInterval(() => setRemaining(secondsLeft()), 1000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, holdUntil, status])
  const counting = state === 'queued' && remaining !== null
  const canUndo = Boolean(commands?.cancel.available)
  const inactiveNotice =
    waiting && delivery && delivery.automatic === 'inactive'
      ? delivery.reason_code === 'no_recent_heartbeat'
        ? t('deliveryInactiveHeartbeat')
        : delivery.reason_code === 'drain_failing'
          ? t('deliveryFailing')
          : t('deliveryInactive')
      : null

  return (
    <section className={styles.delivery} data-bare={bare || undefined} aria-label={t('deliveryTitle')}>
      <p role="status" className={styles.deliveryState} data-state={state}>
        {(bare || state === 'sent') && STATE_ICON[state] ? <SaraIcon name={STATE_ICON[state]!} size="md" decorative /> : null}
        {state === 'sent' && status?.sent_at
          ? t('delivery.sentAt', { time: formatDisplayStamp(null, status.sent_at, undefined, { style: STAMP.clockShort, plain: true }) })
          : counting
            ? remaining! > 0
              ? t('delivery.countdown', { count: remaining })
              : t('delivery.sending')
            : t(`delivery.${state}`)}
        {counting && canUndo ? (
          <>
            <span aria-hidden="true">·</span>
            <Button type="button" variant="ghost" appearance="link" size="xs" disabled={busy} onClick={onCancel}>
              {t('delivery.undo')}
            </Button>
          </>
        ) : null}
      </p>
      {counting ? (
        <div className={styles.countdownBar} aria-hidden="true">
          <i style={{ transform: `scaleX(${Math.min(1, remaining! / HOLD_SECONDS)})` }} />
        </div>
      ) : null}
      {statusError ? <p role="alert">{t('statusUnavailable')}</p> : null}
      {inactiveNotice ? <p className={styles.hint}>{inactiveNotice}</p> : null}
      {status?.error && state !== 'sent' && state !== 'queued' ? (
        <p role={state === 'failed' || state === 'blocked' ? 'alert' : undefined}>
          {status.error.code === 'OUTBOUND_BLOCKED' && status.error.message
            ? status.error.message
            : t(deliveryErrorKey(status.error.code))}
        </p>
      ) : null}
      {status?.state === 'failed' && status.retry_eligible && status.next_retry_at ? (
        <p className={styles.hint}>
          {t('nextRetry', {
            time: formatDisplayStamp(null, status.next_retry_at, undefined, { style: STAMP.short, plain: true }),
          })}
        </p>
      ) : null}
      {status?.late_acceptance ? (
        <p role="alert">
          {t('lateAcceptance', {
            reference: status.late_acceptance.provider_reference ?? '—',
          })}
        </p>
      ) : null}

      <div className={styles.actions}>
        {state !== 'sent' && (pollStopped || statusError) ? (
          <Button type="button" variant="ghost" disabled={busy} onClick={onRefresh}>
            {t('refresh')}
          </Button>
        ) : null}
        {commands && ((state === 'queued' && !counting) || (state === 'failed' && status?.retry_eligible)) ? (
          <Button
            type="button"
            variant="neutral"
            disabled={busy || !commands.cancel.available}
            title={reason(commands.cancel.reason_code) ?? undefined}
            onClick={onCancel}
          >
            {t('cancelSend')}
          </Button>
        ) : null}
        {commands && state === 'failed' && !status?.retry_eligible ? (
          <>
            {commands.retry.available || commands.retry.reason_code === 'schema_pending' ? (
              <Button
                type="button"
                variant="neutral"
                disabled={busy || !commands.retry.available}
                onClick={() => onRetry(false)}
              >
                {t('retry')}
              </Button>
            ) : null}
            {commands.reopen.available || commands.reopen.reason_code === 'schema_pending' ? (
              <Button
                type="button"
                variant="neutral"
                disabled={busy || !commands.reopen.available}
                onClick={onReopen}
              >
                {t('reopen')}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {commands &&
      [commands.cancel, commands.retry, commands.reopen].some(
        (command) => command.reason_code === 'schema_pending'
      ) &&
      (state === 'queued' || state === 'failed') ? (
        <p className={styles.hint}>{t('commandReason.schema_pending')}</p>
      ) : null}
      {commands?.cancel.reason_code === 'not_cancellable' && state === 'sending' ? (
        <p className={styles.hint}>{t('commandReason.not_cancellable')}</p>
      ) : null}

      {status?.state === 'delivery_unknown' && commands ? (
        <>
          <ReconcileForm
            disabled={busy || !commands.reconcile.available}
            unavailableReason={reason(commands.reconcile.reason_code)}
            onSubmit={onReconcile}
          />
          <fieldset className={styles.retryAnyway}>
            <legend className={styles.legend}>{t('retryAnywayTitle')}</legend>
            <label className={styles.inline}>
              <Checkbox
                checked={acknowledged}
                disabled={busy || !commands.retry.available}
                onCheckedChange={(checked) => setAcknowledged(checked === true)}
              />
              {t('duplicateRiskAck')}
            </label>
            {commands.retry.reason_code ? (
              <p className={styles.hint}>
                {reason(commands.retry.reason_code) ??
                  t(`commandReason.${commands.retry.reason_code}`)}
              </p>
            ) : null}
            <Button
              type="button"
              variant="neutral"
              disabled={busy || !commands.retry.available || !acknowledged}
              onClick={() => onRetry(true)}
            >
              {t('retryAnyway')}
            </Button>
          </fieldset>
        </>
      ) : null}
    </section>
  )
}

function ReconcileForm({
  disabled,
  unavailableReason,
  onSubmit,
}: {
  disabled: boolean
  unavailableReason: string | null
  onSubmit: (input: OutboundReconcileInput) => void
}) {
  const t = useTranslations('crm.contactsV2.compose')
  const [resolution, setResolution] = useState<ReconcileResolution>('sent')
  const sources = useMemo(() => evidenceSourcesFor(resolution), [resolution])
  const [source, setSource] = useState<ReconcileSource>('provider_sent_item')
  const [reference, setReference] = useState('')
  const [detail, setDetail] = useState('')
  const [observedAt, setObservedAt] = useState(() => toLocalInput(new Date()))
  const effectiveSource = sources.includes(source) ? source : sources[0]!
  const observedIso = fromLocalInput(observedAt)
  const complete = Boolean(reference.trim() && detail.trim() && observedIso)

  return (
    <fieldset className={styles.reconcile}>
      <legend className={styles.legend}>{t('reconcile.title')}</legend>
      <p className={styles.hint}>{t('reconcile.intro')}</p>
      {unavailableReason ? <p className={styles.hint}>{unavailableReason}</p> : null}
      <RadioGroup
        aria-label={t('reconcile.resolution')}
        value={resolution}
        disabled={disabled}
        onValueChange={(value) => setResolution(value as ReconcileResolution)}
      >
        <div className={styles.choices}>
          {(['sent', 'not_sent'] as const).map((value) => (
            <label key={value} className={styles.inline}>
              <RadioGroupItem value={value} />
              {t(`reconcile.resolutions.${value}`)}
            </label>
          ))}
        </div>
      </RadioGroup>
      <Field label={t('reconcile.source')}>
        <OptionSelect
          value={effectiveSource}
          disabled={disabled}
          onValueChange={(value) => setSource(value as ReconcileSource)}
          options={sources.map((value) => ({ value, label: t(`reconcile.sources.${value}`) }))}
        />
      </Field>
      <Field label={t('reconcile.reference')}>
        <Input
          value={reference}
          disabled={disabled}
          maxLength={500}
          onChange={(event) => setReference(event.target.value)}
        />
      </Field>
      <Field label={t('reconcile.detail')}>
        <Textarea
          rows={3}
          value={detail}
          disabled={disabled}
          maxLength={4000}
          onChange={(event) => setDetail(event.target.value)}
        />
      </Field>
      <Field label={t('reconcile.observedAt')}>
        <Input
          type="datetime-local"
          value={observedAt}
          disabled={disabled}
          onChange={(event) => setObservedAt(event.target.value)}
        />
      </Field>
      <div className={styles.actions}>
        <Button
          type="button"
          disabled={disabled || !complete}
          onClick={() =>
            observedIso &&
            onSubmit({
              resolution,
              evidence: {
                source: effectiveSource,
                reference: reference.trim(),
                detail: detail.trim(),
                observed_at: observedIso,
              },
            })
          }
        >
          {t('reconcile.submit')}
        </Button>
      </div>
    </fieldset>
  )
}
