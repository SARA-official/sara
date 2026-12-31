'use client'

import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Button } from '@/design-system'
import { outboundApi, OutboundHttpError, type OutboundDraft, type OutboundSendIntent, type OutboundSendReceipt } from '@/lib/api/outbound'
import { useOutboundCapabilities, useOutboundSendStatus } from '@/lib/queries/outbound'
import { sendIntent } from '@/features/communication/compose/composer-state'
import { openComposer } from '@/features/communication/compose/composer-host-store'
import type { MailComposePreviewView } from '../../model/read-model'
import styles from './MailComposePreviewCard.module.css'

type ShownMail = Pick<OutboundDraft, 'subject' | 'body_text' | 'body_html' | 'to_addrs' | 'cc_addrs' | 'bcc_addrs' | 'source_account_id' | 'reply_message_id' | 'thread_id' | 'attachments'> & {
  binding: { id: string; version: number } | null
  editable: boolean
}

function fromPreview(preview: MailComposePreviewView): ShownMail {
  return {
    ...preview, body_html: null, bcc_addrs: [], attachments: [], editable: true,
    binding: preview.draft_id && Number.isSafeInteger(preview.draft_version) && preview.draft_version! > 0
      ? { id: preview.draft_id, version: preview.draft_version! } : null,
  }
}

export function MailComposePreviewCard({ preview }: { preview: MailComposePreviewView }) {
  const t = useTranslations('chat.mailComposePreview')
  // Pin content and revision together. Rerenders/status reads must never substitute a newer
  // revision underneath the old approval button. A new tool preview has its own request-id key.
  const [original] = useState(preview)
  const [shown, setShown] = useState<ShownMail>(() => fromPreview(preview))
  const [busy, setBusy] = useState<'save' | 'send' | 'reload' | 'cancel' | null>(null)
  const inFlight = useRef(false)
  const intent = useRef<OutboundSendIntent | null>(null)
  const [receipt, setReceipt] = useState<OutboundSendReceipt | null>(null)
  const [conflict, setConflict] = useState(false)
  const [notice, setNotice] = useState<'updated' | 'cancelled' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const canApprove = original.send_available !== false && (Boolean(shown.binding) || original.send_available === true)
  const capabilities = useOutboundCapabilities(null, shown.binding?.id ?? null, canApprove)
  const automatic = capabilities.data?.delivery.automatic === 'active'
  const delivery = useOutboundSendStatus(receipt?.id ?? null, automatic)
  const deliveryState = delivery.data?.state ?? receipt?.state
  const sender = capabilities.data?.senders.find(item => item.account_id === shown.source_account_id)
  const formalitySourceLabels: Record<string, string> = {
    contact: t('formalitySource.contact'),
    confirmed_profile: t('formalitySource.confirmedProfile'),
    proposal: t('formalitySource.proposal'),
  }

  const adopt = (draft: OutboundDraft) => {
    setShown({ ...draft, binding: { id: draft.id, version: draft.version }, editable: draft.state === 'draft' })
    intent.current = null
    setConflict(false)
  }

  const reload = async (id: string) => {
    const draft = await outboundApi.draft(id)
    if (draft.id !== id) throw new Error('Draft identity was not confirmed')
    adopt(draft)
    setNotice('updated')
    // Permission may have changed while queued or edited. Its version is never adopted.
    void capabilities.refetch()
  }

  const command = async (kind: NonNullable<typeof busy>, run: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(kind)
    setError(null)
    try { await run() }
    catch (cause) {
      setError(cause instanceof OutboundHttpError && cause.code === 'SEND_NOT_CANCELLABLE'
        ? t('notCancellable') : t('commandFailed'))
      if (kind === 'cancel') void delivery.refetch()
    }
    finally { inFlight.current = false; setBusy(null) }
  }

  const create = () => outboundApi.createDraft(original.request_id, {
      to_addrs: shown.to_addrs, cc_addrs: shown.cc_addrs,
      subject: shown.subject, body_text: shown.body_text,
      reply_message_id: shown.reply_message_id, thread_id: shown.thread_id,
      ...(shown.source_account_id ? { source_account_id: shown.source_account_id } : {}),
    })

  const save = () => command('save', async () => {
    if (shown.binding) return
    const draft = await create()
    if (draft.state !== 'draft') throw new Error('Draft state was not confirmed')
    // Even an idempotent create may return an edited draft. Show that exact DTO first;
    // saving is never approval to send it.
    adopt(draft)
  })

  const send = () => command('send', async () => {
    if (!canApprove || conflict || receipt || !shown.editable || shown.body_html) return
    let approved = shown.binding
    if (!approved) {
      const draft = await create()
      // A retry may return a previously created, subsequently edited draft. The click only
      // approves the displayed fields, including sender and recipients, never that newer text.
      const addresses = (items: ShownMail['to_addrs']) => JSON.stringify(items.map(item => [item.email, item.name ?? null]))
      const unchanged = draft.state === 'draft' && draft.subject === shown.subject
        && draft.body_text === shown.body_text && !draft.body_html
        && draft.source_account_id === shown.source_account_id
        && draft.reply_message_id === shown.reply_message_id && draft.thread_id === shown.thread_id
        && addresses(draft.to_addrs) === addresses(shown.to_addrs)
        && addresses(draft.cc_addrs) === addresses(shown.cc_addrs)
        && !draft.bcc_addrs.length && !draft.attachments.length
      adopt(draft)
      if (!unchanged) { setNotice('updated'); return }
      approved = { id: draft.id, version: draft.version }
    }
    intent.current = sendIntent(intent.current, approved.id, approved.version, () => crypto.randomUUID())
    try {
      setReceipt(await outboundApi.sendDraft(intent.current))
      setNotice(null)
    } catch (cause) {
      if (cause instanceof OutboundHttpError && cause.status === 409 && cause.code === 'DRAFT_VERSION_CONFLICT') {
        setConflict(true)
        intent.current = null
        setNotice(null)
        // Recovery GET is AFTER rejection. It changes the visible content and requires a
        // fresh explicit click; no continuation from this old approval may send again.
        await reload(approved.id)
        return
      }
      throw cause
    }
  })

  const cancel = () => command('cancel', async () => {
    if (!receipt || !delivery.data?.commands?.cancel?.available) return
    const status = await outboundApi.cancelSend(receipt.id)
    if (status.state !== 'cancelled') {
      await delivery.refetch()
      return
    }
    setReceipt(null)
    setConflict(true)
    setNotice('cancelled')
    // Core may return the draft at a new version after cancellation; adopt before another send.
    if (shown.binding) await reload(shown.binding.id)
    setNotice('cancelled')
  })

  return (
    <section className={styles.root} aria-label={t('label')} data-mail-compose-preview={original.request_id}>
      <header className={styles.header}>
        <span className={styles.eyebrow}>{t('writer')}</span>
        <span className={styles.recipient}>{shown.to_addrs.map(address => address.email).join(', ')}</span>
      </header>
      {shown.cc_addrs.length ? <p className={styles.recipient}>Cc: {shown.cc_addrs.map(address => address.email).join(', ')}</p> : null}
      {shown.bcc_addrs.length ? <p className={styles.recipient}>Bcc: {shown.bcc_addrs.map(address => address.email).join(', ')}</p> : null}
      {sender?.address?.email ? <p className={styles.recipient}>{t('from')}: {sender.address.email}</p> : null}
      <h3 className={styles.subject}>{shown.subject || t('noSubject')}</h3>
      <div className={styles.body}>{shown.body_text}</div>
      {shown.attachments.length ? <p className={styles.recipient}>{t('attachments')}: {shown.attachments.map(item => item.filename || t('attachment')).join(', ')}</p> : null}
      {shown.body_html ? <p className={styles.error} role="alert">{t('formattedDraft')}</p> : null}
      {!shown.editable ? <p className={styles.error} role="alert">{t('draftNotReady')}</p> : null}
      <details className={styles.details}>
        <summary>{notice === 'updated' ? t('originalDetails') : t('details')}</summary>
        <dl className={styles.provenance}>
          <div><dt>{t('step')}</dt><dd>{t('stepValue')}</dd></div>
          <div><dt>{t('model')}</dt><dd>{original.composition.model}</dd></div>
          <div><dt>{t('provider')}</dt><dd>{original.composition.provider}</dd></div>
          <div><dt>{t('prompt')}</dt><dd>{original.composition.prompt_id}</dd></div>
          <div><dt>{t('formality')}</dt><dd>{formalitySourceLabels[original.composition.formality_source] ?? original.composition.formality_source}</dd></div>
          {original.composition.reference_warnings?.map((warning, index) => (
            <div key={`reference-warning-${index}`}><dt>{t('referenceWarning')}</dt><dd>{t(`referenceWarnings.${warning}`)}</dd></div>
          ))}
          {original.composition.intent_corrections?.map((correction, index) => (
            <div key={`intent-correction-${index}`}><dt>{t('intentCorrection')}</dt><dd>{correction}</dd></div>
          ))}
        </dl>
      </details>
      {original.send_available === false && original.send_unavailable_reason
        ? <p className={styles.recipient}>{original.send_unavailable_reason}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {notice ? <p className={styles.recipient} role="status">{t(notice)}</p> : null}
      {conflict ? <p className={styles.error} role="alert">{t('conflict')}</p> : null}
      {canApprove && !receipt && capabilities.isError ? <p className={styles.error} role="alert">{t('capabilityUnavailable')}</p> : null}
      {canApprove && !receipt && capabilities.data && !capabilities.data.can_send ? <p className={styles.recipient}>{t('sendingUnavailable')}</p> : null}
      {receipt ? <>
        <p className={styles.recipient} role="status">{t(`delivery.${deliveryState}`)}</p>
        {delivery.isError ? <p className={styles.error} role="alert">{t('statusUnavailable')}</p> : null}
        {delivery.data?.post_send_pending ? <p className={styles.recipient} role="status">Der Postfachentwurf wird geprüft.</p> : null}
        {delivery.data?.warnings?.map((warning, index) => (
          <p className={styles.recipient} role="status" key={`${index}:${warning}`}>{warning}</p>
        ))}
        {deliveryState === 'queued' && capabilities.data && !automatic ? <p className={styles.recipient}>{t('deliveryInactive')}</p> : null}
      </> : null}
      <div className={styles.actions}>
        {shown.binding && shown.editable && !receipt ? <Button variant="secondary" size="sm" disabled={Boolean(busy)}
          onClick={() => openComposer({ id: crypto.randomUUID(), contactId: null, draftId: shown.binding!.id,
            recipient: { name: shown.to_addrs.map(address => address.name || address.email).join(', ') } })}>
          {t('openInComposer')}
        </Button> : null}
        {!shown.binding ? <Button variant="primary" size="sm" disabled={Boolean(busy)} onClick={() => void save()}>
          {busy === 'save' ? t('saving') : t('save')}
        </Button> : null}
        {canApprove && !receipt ? <Button variant="primary" size="sm"
          disabled={Boolean(busy) || conflict || !shown.editable || Boolean(shown.body_html) || !capabilities.data?.can_send}
          onClick={() => void send()}>{busy === 'send' ? t('sending') : t('send')}</Button> : null}
        {conflict && shown.binding ? <Button variant="secondary" size="sm" disabled={Boolean(busy)}
          onClick={() => void command('reload', () => reload(shown.binding!.id))}>{t('reload')}</Button> : null}
        {canApprove && !receipt && capabilities.isError ? <Button variant="secondary" size="sm" disabled={Boolean(busy)}
          onClick={() => void capabilities.refetch()}>{t('checkPermission')}</Button> : null}
        {receipt && (deliveryState === 'queued' || deliveryState === 'sending') ? <Button variant="secondary" size="sm"
          disabled={Boolean(busy) || !delivery.data?.commands?.cancel?.available} onClick={() => void cancel()}>{t('undo')}</Button> : null}
        {receipt && (delivery.isError || delivery.pollStopped) ? <Button variant="secondary" size="sm" disabled={Boolean(busy)}
          onClick={() => void delivery.refetch()}>{t('refreshStatus')}</Button> : null}
      </div>
    </section>
  )
}
