'use client'

import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  Input,
  OptionSelect,
  Sheet,
  SheetContent,
  StateNotice,
  Textarea,
} from '@/design-system'
import { ComposerAttachmentPicker } from './ComposerAttachmentPicker'
import { ComposerDeliveryPanel } from './ComposerDeliveryPanel'
import { ComposerDraftList } from './ComposerDraftList'
import { sameAttachment } from './composer-state'
import type { ComposerProps } from './composer-types'
import { useMailComposer } from './useMailComposer'
import styles from './composer.module.css'

export type { ComposerProps, ComposerReply, MailComposerController } from './composer-types'

function ComposerNotice({
  message,
  tone = 'danger',
}: {
  message: string
  tone?: 'danger' | 'warning' | 'info'
}) {
  return (
    <Alert
      tone={tone}
      density="compact"
      icon={
        tone === 'info' ? 'status.info' : tone === 'warning' ? 'status.warning' : 'status.danger'
      }
      description={message}
    />
  )
}

/** One editor owns both responsive surfaces; it never hands mail to a provider in the browser. */
export function Composer(props: ComposerProps) {
  const c = useMailComposer(props)
  const {
    t,
    open,
    onOpenChange,
    inline,
    mobile,
    contactAddresses,
    onDraftChange,
    activeDraftId,
    setActiveDraftId,
    fields,
    fieldsRef,
    draft,
    capabilities,
    capability,
    loaded,
    phase,
    error,
    notice,
    defaultSenderStatus,
    offline,
    lossWarning,
    sendId,
    deliveryState,
    setDraftLimit,
    draftLimit,
    busy,
    send,
    drafts,
    showDraftList,
    locked,
    offered,
    attachmentState,
    adoptDraft,
    update,
    persist,
    run,
    saveSelectedSenderAsDefault,
    requestClose,
    onSend,
    onCancel,
    onReopen,
    onRetry,
    onReconcile,
    onDiscard,
    onReload,
  } = c

  /** What the reader must know before leaving or sending, in this order, above the buttons. */
  const closingNotices: Array<{ tone: 'danger' | 'warning'; message: string }> = []
  if (offline && phase !== 'saved')
    closingNotices.push({ tone: 'danger', message: t('offlineLoss') })
  if (lossWarning) closingNotices.push({ tone: 'warning', message: t('unsavedWarning') })
  if (error) closingNotices.push({ tone: 'danger', message: error })

  const content = (
    <div className={styles.editor}>
      {!inline ? (
        <>
          {capabilities.isLoading || (activeDraftId && loaded.isLoading) ? (
            <StateNotice kind="loading" message={t('loading')} />
          ) : null}
          {capabilities.isError ? <ComposerNotice message={t('capabilityUnavailable')} /> : null}
          {capability && !capability.can_compose ? (
            <ComposerNotice
              message={
                capability.compose_reason_code
                  ? t(`composeReason.${capability.compose_reason_code}`)
                  : t('unavailable')
              }
            />
          ) : null}
          {loaded.isError ? <ComposerNotice message={t('draftUnavailable')} /> : null}
          {draft?.state === 'discarded' ? <ComposerNotice message={t('draftDiscarded')} /> : null}
          {draft?.state === 'queued' && !sendId ? (
            <ComposerNotice tone="info" message={t('draftQueued')} />
          ) : null}
          {notice ? <ComposerNotice tone="info" message={t(`notice.${notice}`)} /> : null}
        </>
      ) : null}
      {showDraftList && drafts.data ? (
        <ComposerDraftList
          drafts={drafts.data.items}
          total={drafts.data.total}
          onResume={(saved) => {
            setActiveDraftId(saved.id)
            adoptDraft(saved)
            onDraftChange?.(saved.id)
          }}
          onShowMore={
            draftLimit < 200 ? () => setDraftLimit((value) => Math.min(200, value + 20)) : undefined
          }
        />
      ) : null}
      <Field label={t('from')}>
        <OptionSelect
          value={fields.source_account_id}
          disabled={locked}
          placeholder={t('chooseSender')}
          onValueChange={(value) => update({ source_account_id: value })}
          options={[
            { value: '', label: t('chooseSender') },
            ...(capability?.senders ?? []).map((sender) => ({
              value: sender.account_id,
              disabled: sender.state !== 'ready',
              label: `${sender.label ?? sender.address?.email ?? sender.account_id}${
                sender.label && sender.address ? ` <${sender.address.email}>` : ''
              }${sender.state !== 'ready' ? ` · ${t(`senderState.${sender.state}`)}` : ''}`,
            })),
          ]}
        />
      </Field>
      {fields.source_account_id && !inline ? (
        <div className={styles.senderDefault}>
          <Button
            type="button"
            variant="ghost"
            appearance="link"
            size="xs"
            flush
            disabled={locked}
            loading={defaultSenderStatus === 'saving'}
            onClick={() => void saveSelectedSenderAsDefault()}
          >
            {defaultSenderStatus === 'saving' ? t('savingDefaultSender') : t('saveSenderAsDefault')}
          </Button>
          {defaultSenderStatus === 'saved' ? (
            <span role="status" className={styles.hint}>
              {t('defaultSenderSaved')}
            </span>
          ) : null}
          {defaultSenderStatus === 'error' ? (
            <span role="alert" className={styles.failure}>
              {t('defaultSenderSaveFailed')}
            </span>
          ) : null}
        </div>
      ) : null}
      {contactAddresses.length > 0 ? (
        <Field label={t('contactAddress')}>
          <OptionSelect
            value=""
            disabled={locked}
            placeholder={t('chooseRecipient')}
            onValueChange={(value) =>
              update({
                to: [
                  ...new Set([
                    ...fields.to
                      .split(/[,;\n]/)
                      .map((part) => part.trim())
                      .filter(Boolean),
                    value,
                  ]),
                ].join(', '),
              })
            }
            options={contactAddresses.map((address) => ({ value: address, label: address }))}
          />
        </Field>
      ) : null}
      <Field label={t('to')}>
        <Input
          value={fields.to}
          disabled={locked}
          onChange={(event) => update({ to: event.target.value })}
          autoComplete="off"
        />
      </Field>
      <Field label={t('cc')}>
        <Input
          value={fields.cc}
          disabled={locked}
          onChange={(event) => update({ cc: event.target.value })}
          autoComplete="off"
        />
      </Field>
      <Field label={t('bcc')}>
        <Input
          value={fields.bcc}
          disabled={locked}
          onChange={(event) => update({ bcc: event.target.value })}
          autoComplete="off"
        />
      </Field>
      {fields.reply_message_id ? <p className={styles.hint}>{t('replyContext')}</p> : null}
      <Field label={t('subject')}>
        <Input
          value={fields.subject}
          disabled={locked}
          onChange={(event) => update({ subject: event.target.value })}
        />
      </Field>
      <Field label={t('body')}>
        <Textarea
          rows={8}
          value={fields.body}
          disabled={locked}
          onChange={(event) => update({ body: event.target.value, bodyHtml: null })}
        />
      </Field>
      <fieldset className={styles.group}>
        <legend className={styles.legend}>{t('attachments')}</legend>
        {fields.attachments.map((attachment) => {
          const state = attachmentState(attachment)
          return (
            <label
              key={`${attachment.asset_id}:${attachment.version}`}
              className={styles.attachment}
            >
              <Checkbox
                checked
                disabled={locked}
                onCheckedChange={() =>
                  update({
                    attachments: fields.attachments.filter(
                      (item) => !sameAttachment(item, attachment)
                    ),
                  })
                }
              />
              {attachment.filename ?? (inline ? t('attachments') : attachment.asset_id)} · v
              {attachment.version}
              {!inline && state && state !== 'ready' ? ` · ${t(`picker.state.${state}`)}` : ''}
            </label>
          )
        })}
        {offered.map((attachment) => (
          <label key={`${attachment.asset_id}:${attachment.version}`} className={styles.attachment}>
            <Checkbox
              checked={false}
              disabled={locked}
              onCheckedChange={() => update({ attachments: [...fields.attachments, attachment] })}
            />
            {attachment.filename ?? (inline ? t('attachments') : attachment.asset_id)} · v
            {attachment.version}
          </label>
        ))}
        {!fields.attachments.length && !offered.length ? (
          <p className={styles.hint}>{t('noAttachments')}</p>
        ) : null}
        {!inline ? (
          <ComposerAttachmentPicker
            attached={fields.attachments}
            disabled={locked || !capability?.can_compose}
            onAttach={(attachment) => {
              if (fieldsRef.current.attachments.some((item) => sameAttachment(item, attachment)))
                return
              update({ attachments: [...fieldsRef.current.attachments, attachment] })
            }}
          />
        ) : null}
      </fieldset>
      {!inline ? (
        <>
          <p role="status" className={styles.hint}>
            {offline
              ? t('offline')
              : !draft && phase === 'saved'
                ? t('saveState.new')
                : t(`saveState.${phase}`)}
            {draft ? ` · ${t('draftVersion', { version: draft.version })}` : ''}
          </p>
          {closingNotices.map((item) => (
            <ComposerNotice key={item.message} tone={item.tone} message={item.message} />
          ))}
        </>
      ) : null}
      {!inline &&
      capability &&
      capability.can_compose &&
      !capability.can_send &&
      !locked &&
      capability.send_reason_code ? (
        <p className={styles.hint}>{t(`sendReason.${capability.send_reason_code}`)}</p>
      ) : null}
      {sendId && deliveryState ? (
        <ComposerDeliveryPanel
          status={send.data}
          receiptState={deliveryState}
          statusError={send.isError}
          pollStopped={send.pollStopped}
          delivery={capability?.delivery}
          busy={busy}
          onRefresh={() => void send.refetch()}
          onCancel={onCancel}
          onRetry={onRetry}
          onReopen={onReopen}
          onReconcile={onReconcile}
        />
      ) : null}
      <div className={styles.actions}>
        {phase === 'conflict' && draft ? (
          <Button type="button" variant="secondary" disabled={busy} onClick={onReload}>
            {t('reload')}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          disabled={busy || offline || locked || !capability?.can_compose || phase === 'conflict'}
          title={inline && error ? error : undefined}
          onClick={() =>
            void run(async () => {
              if (!inline || phase !== 'saved') await persist()
              if (inline) onOpenChange(false)
            })
          }
        >
          {t('save')}
        </Button>
        {!inline ? (
          <>
            <Button
              type="button"
              disabled={busy || offline || locked || !capability?.can_send || phase === 'conflict'}
              onClick={onSend}
            >
              {t('send')}
            </Button>
            <Button type="button" variant="ghost" disabled={busy || locked} onClick={onDiscard}>
              {t('discard')}
            </Button>
          </>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          disabled={inline && phase !== 'saved' && !locked}
          onClick={() => requestClose(false)}
        >
          {t('close')}
        </Button>
      </div>
    </div>
  )

  if (inline) return open ? content : null

  return mobile ? (
    <Sheet open={open} onOpenChange={requestClose}>
      <SheetContent title={t('title')} closeLabel={t('close')} side="bottom" size="lg">
        {content}
      </SheetContent>
    </Sheet>
  ) : (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent title={t('title')} closeLabel={t('close')} width="wide">
        {content}
      </DialogContent>
    </Dialog>
  )
}
