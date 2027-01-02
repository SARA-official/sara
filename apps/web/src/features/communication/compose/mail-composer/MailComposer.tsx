'use client'

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { EditorContent } from '@tiptap/react'
import {
  Alert,
  Avatar,
  Button,
  cn,
  DrawerHeader,
  FilePicker,
  Input,
  MobileDrawer,
  Popover,
  PopoverContent,
  PopoverTrigger,
  RichTextToolbar,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SaraIcon,
  SideDrawer,
  Skeleton,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  type DrawerPoint,
  type FilePickerItem,
  type FilePickerSection,
  type RichTextToolbarCopy,
} from '@/design-system'
import type { OutboundAttachment } from '@/lib/api/outbound'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import { ComposerDeliveryPanel } from '../ComposerDeliveryPanel'
import { sameAttachment } from '../composer-state'
import type { MailComposerProps } from '../composer-request'
import type { ComposerReply } from '../composer-types'
import { resolveComposerKey } from '@/features/chat/panes/composer/composer-keys'
import { usePointerKind } from '@/features/chat/panes/composer/pointer-kind'
import { useOutboundDrafts } from '@/lib/queries/outbound'
import { useMailComposer } from '../useMailComposer'
import { capabilityOf, type ComposerCapabilityId } from './composerCapabilities'
import { MailNotices, type MailNotice } from './MailNotices'
import { MarkedHint } from './MarkedHint'
import { RecipientField, splitRecipientList, type RecipientDirectory, type RecipientInfo } from './RecipientField'
import { attachmentId, useAttachmentPickerData } from './useAttachmentPickerData'
import { hasWrittenText } from './mailBodyHtml'
import { useMailBodyEditor } from './useMailBodyEditor'
import styles from './MailComposer.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const TOOLBAR_KEYS = [
  'toolbar', 'bold', 'italic', 'underline', 'strike', 'block', 'paragraph', 'h1', 'h2', 'h3',
  'bulletList', 'orderedList', 'alignLeft', 'alignCenter', 'alignRight', 'alignJustify', 'indent',
  'outdent', 'link', 'linkUrl', 'linkPlaceholder', 'linkApply', 'linkCancel', 'linkRemove', 'more',
  'undo', 'redo', 'fontFamily', 'fontSize', 'textColor', 'highlight', 'table', 'image',
  'horizontalRule', 'clearFormatting',
] as const

const WIRED_MORE_ITEMS = {
  fontFamily: false,
  fontSize: false,
  textColor: false,
  highlight: false,
  table: false,
  image: false,
  horizontalRule: true,
  clearFormatting: true,
} as const

const PROVIDER_NAME = { google: 'Google', microsoft: 'Microsoft' } as const
const splitAddresses = splitRecipientList

/** What a freshly started session replaces from the original request (new mail, other draft). */
interface Restart {
  n: number
  draftId: string | null
  reply: ComposerReply | null
}

/**
 * The contact mail composer as a drawer. A new request id resets it (same role as `key`); "new mail"
 * and "open another draft" restart the controller through a key, because the controller has no reset.
 */
export function MailComposer(props: MailComposerProps) {
  return <MailComposerSession key={props.request.id} {...props} />
}

function MailComposerSession(props: MailComposerProps) {
  const [restart, setRestart] = useState<Restart | null>(null)
  const request = restart
    ? { ...props.request, draftId: restart.draftId, reply: restart.reply, send: null, kind: 'new' as const }
    : props.request
  return (
    <MailComposerView
      key={restart?.n ?? 0}
      {...props}
      request={request}
      onStartNew={() => setRestart((value) => ({ n: (value?.n ?? 0) + 1, draftId: null, reply: null }))}
      onOpenDraft={(draftId) => {
        // The page keeps its URL in step with the draft being edited.
        props.onDraftChange?.(draftId)
        setRestart((value) => ({ n: (value?.n ?? 0) + 1, draftId, reply: null }))
      }}
    />
  )
}

interface ViewProps extends MailComposerProps {
  onStartNew: () => void
  onOpenDraft: (draftId: string) => void
}

function MailComposerView({
  request,
  onClose,
  onDraftChange,
  onSaved,
  onStartNew,
  onOpenDraft,
}: ViewProps) {
  const tm = useTranslations('crm.contactsV2.compose.mail')
  const tNav = useTranslations('navigation')
  // The same breakpoint SideDrawer uses to render its phone slot (760 px).
  const isPhone = useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia('(max-width: 759.98px)')
      query.addEventListener('change', notify)
      return () => query.removeEventListener('change', notify)
    },
    () => window.matchMedia('(max-width: 759.98px)').matches,
    () => false
  )
  const pointLabels: Record<DrawerPoint, string> = {
    compact: tNav('chatFooter.sizeCompact'),
    half: tNav('chatFooter.sizeHalf'),
    full: tNav('chatFooter.sizeFull'),
  }
  const format = useFormatter()
  const c = useMailComposer({
    open: true,
    onOpenChange: (next) => {
      if (!next) onClose()
    },
    contactId: request.contactId,
    contactAddresses: request.contactAddresses,
    initialTo: request.initialTo,
    draftId: request.draftId ?? null,
    reply: request.reply ?? null,
    send: request.send ?? null,
    availableAttachments: request.availableAttachments,
    onDraftChange,
    onSaved: (saved) => onSaved?.(saved.id),
  })
  const {
    t,
    fields,
    draft,
    capability,
    capabilities,
    loaded,
    activeDraftId,
    phase,
    error,
    saraFailure,
    notice,
    offline,
    lossWarning,
    sendId,
    deliveryState,
    busy,
    send,
    locked,
    offered,
    update,
    run,
    persist,
    onSend,
    onDiscard,
    onReload,
    defaultSenderStatus,
    defaultMailAccountId,
    saraNotices,
    saraUndo,
    blockedLine,
  } = c

  /** Tooltip copy of a marked element, keyed by its entry in composerCapabilities. */
  const reason = (id: ComposerCapabilityId) => tm(`capability.${capabilityOf(id).reasonKey ?? id}`)

  const [minimized, setMinimized] = useState(false)
  const [stop, setStop] = useState<string | undefined>(undefined)
  const [fromOpen, setFromOpen] = useState(false)
  const [senderChanged, setSenderChanged] = useState(false)
  const [ccOpen, setCcOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  // The SARA bar: what is typed, and whether the field has focus (focus or text opens it to full width).
  const [ask, setAsk] = useState('')
  const [askFocused, setAskFocused] = useState(false)
  const askRef = useRef<HTMLTextAreaElement>(null)
  // The same key grammar as the chat composer: a mouse sends on Enter, a finger opens a line.
  const pointer = usePointerKind()
  // The field grows with its lines up to the cap set in CSS.
  useLayoutEffect(() => {
    const field = askRef.current
    if (!field) return
    field.style.blockSize = 'auto'
    field.style.blockSize = `${field.scrollHeight}px`
  }, [ask, askFocused])
  const picker = useAttachmentPickerData(pickerOpen)
  // The view loads the contact's other drafts itself: the row shows whenever there are any.
  const drafts = useOutboundDrafts(request.contactId, Boolean(request.contactId))

  // SideDrawer leaves Escape to the consumer. MobileDrawer dispatches it through its own handler. A layer that
  // already used the key (select, popover) has called preventDefault, so it is not closed twice.
  const escapeRef = useRef<() => void>(() => undefined)
  useEffect(() => {
    if (isPhone) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      escapeRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [isPhone])

  // Only a live composer keeps a discard question open; a sent or locked one has nothing to discard.
  useEffect(() => {
    if (locked) setConfirmDiscard(false)
  }, [locked])

  const [learned, setLearned] = useState<RecipientDirectory>({})
  const learn = (address: string, info: RecipientInfo) =>
    setLearned((current) => ({ ...current, [address.toLowerCase()]: info }))
  // Who the mail goes to: the contact this composer was opened for, then contacts picked in the search.
  const directory: RecipientDirectory = (() => {
    const known: Record<string, RecipientInfo> = {}
    const ownName = request.recipient?.name?.trim()
    if (ownName) {
      const info = { name: ownName, company: request.recipient?.company?.trim() || null }
      for (const address of [...(request.contactAddresses ?? []), ...(request.recipient?.subtitle ? [request.recipient.subtitle] : [])]) {
        known[address.toLowerCase()] = info
      }
    }
    return { ...known, ...learned }
  })()
  const toList = splitAddresses(fields.to)
  const firstInfo = toList[0] ? directory[toList[0].toLowerCase()] : undefined
  // Header: no recipient is a new mail; one or more follow the To field (name only when it is known).
  const name = toList[0] ? (firstInfo?.name ?? toList[0]) : tm('titleNew')
  const subtitle = !toList[0] ? null : firstInfo ? [toList[0], firstInfo.company].filter(Boolean).join(' · ') : null
  const title = !toList[0]
    ? tm('titleNew')
    : toList.length > 1
      ? tm('labelMany', { name, count: toList.length - 1 })
      : tm('label', { name })
  const senders = capability?.senders ?? []
  const loading = capabilities.isLoading || Boolean(activeDraftId && !draft && loaded.isLoading)
  const sent = deliveryState === 'sent'
  const composeBlocked = !capability?.can_compose
  const selectedSender = senders.find((sender) => sender.account_id === fields.source_account_id)
  // Core's own answer plus the minimum of a mail: a recipient, a subject and a body (prototype footHTML).
  const sendReady =
    Boolean(capability?.can_send) && toList.length > 0 && Boolean(fields.subject.trim() && fields.body.trim())

  // Label only when it says more than the address itself.
  const senderText = (sender: (typeof senders)[number]) => {
    const email = sender.address?.email
    const label = sender.label?.trim()
    if (label && email && label.toLowerCase() !== email.toLowerCase()) return `${label} <${email}>`
    return email ?? label ?? sender.account_id
  }
  // The Ändern list names the provider after the address, with a middle dot; a state that needs action follows the same way.
  const senderOption = (sender: (typeof senders)[number]) =>
    [senderText(sender), PROVIDER_NAME[sender.provider], sender.state !== 'ready' ? t(`senderState.${sender.state}`) : null]
      .filter(Boolean)
      .join(' · ')
  // The save link only offers itself once the sender differs from the saved default.
  const showSaveDefault =
    senderChanged &&
    Boolean(fields.source_account_id) &&
    fields.source_account_id !== defaultMailAccountId &&
    defaultSenderStatus !== 'saved'
  const saveDefaultLink = (
    <Button
      type="button"
      variant="ghost"
      appearance="link"
      size="xs"
      disabled={locked || defaultSenderStatus === 'saving'}
      onClick={() => void c.saveSelectedSenderAsDefault()}
    >
      {defaultSenderStatus === 'saving' ? t('savingDefaultSender') : t('saveSenderAsDefault')}
    </Button>
  )

  const otherDrafts = (drafts.data?.items ?? []).filter(
    (item) => item.id !== draft?.id && item.id !== activeDraftId
  )

  const close = () => {
    // Untouched or emptied: close without a question; an empty draft that exists is discarded.
    if (!locked && c.isBlank()) return c.onDiscard()
    // A version conflict cannot be saved (the server refuses): the X leaves the editor, the draft stays as the
    // server has it, and the delete button discards it. Before, the X only showed the unsaved warning again.
    if (phase === 'saved' || phase === 'conflict' || locked) return c.onOpenChange(false)
    // The X keeps the draft: save first, and only warn when saving is not possible.
    void persist()
      .then(() => c.onOpenChange(false))
      .catch(() => c.requestClose(false))
  }

  escapeRef.current = () => {
    if (minimized) return
    if (confirmDiscard) setConfirmDiscard(false)
    else if (pickerOpen) setPickerOpen(false)
    else close()
  }

  const openOtherDraft = (id: string) => {
    if (phase === 'saved' || locked) return onOpenDraft(id)
    void persist()
      .then(() => onOpenDraft(id))
      .catch(() => c.requestClose(false))
  }

  const startNew = () => {
    if (phase === 'saved' || locked) return onStartNew()
    void persist()
      .then(() => onStartNew())
      .catch(() => c.requestClose(false))
  }

  const addContactAddress = (address: string) =>
    update({
      to: [
        ...new Set([
          ...c.fieldsRef.current.to
            .split(/[,;\n]/)
            .map((part) => part.trim())
            .filter(Boolean),
          address,
        ]),
      ].join(', '),
    })

  const toggleAttachment = (attachment: OutboundAttachment) => {
    const current = c.fieldsRef.current.attachments
    update({
      attachments: current.some((item) => sameAttachment(item, attachment))
        ? current.filter((item) => !sameAttachment(item, attachment))
        : [...current, attachment],
    })
  }

  // Alignment and indent are not part of the mail editor, so they are not offered; the rest of the
  // "More" list stays visible and says so.
  const body = useMailBodyEditor({
    html: fields.bodyHtml ?? null,
    text: fields.body,
    disabled: locked,
    ariaLabel: t('body'),
    onChange: (html, text) => update({ bodyHtml: html, body: text }),
  })

  const ccVisible = ccOpen || Boolean(fields.cc || fields.bcc)
  const focusById = (id: string) => document.getElementById(id)?.focus()
  // Tab order: An (Cc, Bcc) -> Betreff -> message editor, and back with Shift+Tab. Cc / Bcc stays a
  // mouse and shortcut control (tabIndex -1) so it is never a stop between An and Betreff.
  const onSubjectKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.shiftKey) {
      event.preventDefault()
      focusById(ccVisible ? 'mail-composer-bcc' : 'mail-composer-to')
    } else if (body.editor && !locked) {
      event.preventDefault()
      body.editor.commands.focus('start')
    }
  }
  const onEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || !event.shiftKey || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    // Inside a list Shift+Tab outdents; the editor only hands focus back from a plain block.
    if (body.editor?.isActive('listItem')) return
    event.preventDefault()
    focusById('mail-composer-subject')
  }
  // Ctrl/Cmd+Shift+C opens Cc and Bcc and moves into Cc (the link itself is not a tab stop).
  const onShellKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.key.toLowerCase() !== 'c') return
    event.preventDefault()
    setCcOpen(true)
    window.setTimeout(() => focusById('mail-composer-cc'), 0)
  }

  const toolbarCopy = {
    ...Object.fromEntries(TOOLBAR_KEYS.map((key) => [key, tm(`toolbar.${key}`)])),
    unavailable: tm('toolbar.unavailable'),
  } as unknown as RichTextToolbarCopy

  const formatBytes = (bytes: number) =>
    bytes >= 1024 * 1024
      ? format.number(bytes / (1024 * 1024), {
          style: 'unit',
          unit: 'megabyte',
          maximumFractionDigits: 1,
        })
      : format.number(Math.max(bytes, 1) / 1024, {
          style: 'unit',
          unit: 'kilobyte',
          maximumFractionDigits: 0,
        })

  const pickerSections: FilePickerSection[] | undefined =
    offered.length > 0 && !picker.query.trim()
      ? [
          {
            id: 'offered',
            label: tm('picker.offered'),
            items: offered.map<FilePickerItem>((item) => ({
              id: attachmentId(item),
              title: item.filename ?? tm('picker.untitled'),
              ext: (item.filename?.split('.').pop() ?? '').toLowerCase(),
              sizeBytes: 0,
              createdAt: new Date(0),
            })),
          },
          { id: 'files', label: tm('picker.files'), items: picker.rows.map((row) => row.item) },
        ]
      : undefined

  const selectedIds = fields.attachments.map(attachmentId)
  const selectedTotalBytes = selectedIds.reduce(
    (sum, id) => sum + (picker.lookup(id)?.item.sizeBytes ?? 0),
    0
  )

  const filePicker = (
    <div className={styles.pickerHost}>
      <FilePicker
        layout="layer"
        onBack={() => setPickerOpen(false)}
        items={picker.rows.map((row) => row.item)}
        sections={pickerSections}
        selectedIds={selectedIds}
        selectedTotalBytes={selectedTotalBytes}
        onToggle={(id) => {
          const known = picker.lookup(id)
          if (known) return toggleAttachment(known.attachment)
          const attached = fields.attachments.find((item) => attachmentId(item) === id)
          if (attached) toggleAttachment(attached)
          else {
            const [asset_id, version] = [id.slice(0, id.lastIndexOf(':')), Number(id.slice(id.lastIndexOf(':') + 1))]
            toggleAttachment({ asset_id, version })
          }
        }}
        query={picker.query}
        onQueryChange={picker.setQuery}
        placeholder={
          picker.total !== null
            ? tm('picker.searchPlaceholder', { total: picker.total })
            : tm('picker.searchPlaceholderUnknown')
        }
        hasMore={picker.hasMore}
        loading={picker.loading}
        onLoadMore={picker.loadMore}
        onUpload={picker.upload}
        onDone={() => setPickerOpen(false)}
        formatMeta={(item) => {
          const row = picker.lookup(item.id)
          return [
            item.ext.toUpperCase(),
            item.sizeBytes > 0 ? formatBytes(item.sizeBytes) : null,
            format.relativeTime(new Date(item.createdAt)),
            row?.processing ? tm('picker.processing') : null,
          ]
            .filter(Boolean)
            .join(', ')
        }}
        labels={{
          title: tm('picker.title'),
          back: tm('picker.back'),
          clearSearch: tm('picker.clearSearch'),
          list: tm('picker.list'),
          upload: tm('picker.upload'),
          uploaded: tm('picker.uploaded'),
          done: tm('picker.done'),
          trayEmpty: tm('picker.trayEmpty'),
          tray: (count, bytes) => tm('picker.tray', { count, size: formatBytes(bytes) }),
          empty: picker.failed ? tm('picker.loadFailed') : tm('picker.empty'),
          filteredEmpty: tm('picker.filteredEmpty'),
        }}
      />
    </div>
  )

  const first = fields.attachments[0]
  const more = fields.attachments.length - 1
  const attachmentChip = (attachment: OutboundAttachment) => {
    const state = c.attachmentState(attachment)
    const size = picker.lookup(attachmentId(attachment))?.item.sizeBytes ?? 0
    return (
      <span className={styles.chip} key={attachmentId(attachment)}>
        <span className={styles.chipType} aria-hidden="true">
          {(attachment.filename?.split('.').pop() ?? '').slice(0, 4).toUpperCase()}
        </span>
        <span className={styles.chipName}>{attachment.filename ?? tm('picker.untitled')}</span>
        {size > 0 ? <span className={styles.chipSize}>{formatBytes(size)}</span> : null}
        {state && state !== 'ready' ? <span>{t(`picker.state.${state}`)}</span> : null}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          iconOnly
          icon="action.close"
          aria-label={tm('attachRemove', { name: attachment.filename ?? tm('picker.untitled') })}
          disabled={locked}
          onClick={() => toggleAttachment(attachment)}
        />
      </span>
    )
  }

  // Desktop keeps its original two notice groups. The phone renders the same notices
  // together above the actions, with the full descriptions available on demand.
  const statusLines: MailNotice[] = []
  const line = (
    key: string, tone: MailNotice['tone'], icon: MailNotice['icon'], text: string, summary: string,
    action?: MailNotice['action']
  ) => statusLines.push({ key, tone, icon, text, summary, action })
  if (capabilities.isError)
    line('capError', 'danger', 'status.error', t('capabilityUnavailable'), tm('status.unavailable'))
  if (capability && !capability.can_compose)
    line(
      'compose', 'warning', 'action.lock',
      capability.compose_reason_code ? t(`composeReason.${capability.compose_reason_code}`) : t('unavailable'),
      tm('status.composeBlocked')
    )
  if (loaded.isError) line('loadError', 'danger', 'status.fileWarning', t('draftUnavailable'), tm('status.loadError'))
  if (draft?.state === 'discarded') line('discarded', 'warning', 'action.delete', t('draftDiscarded'), tm('status.discarded'))
  if (draft?.state === 'queued' && !sendId) line('queued', 'info', 'status.pending', t('draftQueued'), t('delivery.queued'))
  if (notice)
    line('notice', 'info', notice === 'cancelled' ? 'action.undo' : 'action.refresh', t(`notice.${notice}`), tm(`status.${notice}`))
  if (offline) line('offline', 'warning', 'status.offline', phase !== 'saved' ? t('offlineLoss') : t('offline'), t('offline'))
  if (lossWarning && phase !== 'saved') line('loss', 'warning', 'action.save', t('unsavedWarning'), tm('status.unsaved'))
  if (isPhone && phase === 'conflict') {
    line('conflict', 'danger', 'status.danger', t('conflict'), tm('status.conflict'),
      draft ? { label: tm('status.reload'), disabled: busy, run: onReload } : undefined)
  }
  if (error && (!isPhone || phase !== 'conflict' || error !== t('conflict')))
    line('error', 'danger', 'status.error', error, tm('status.error'))
  if (defaultSenderStatus === 'saved')
    line('defaultSaved', 'success', 'status.success', t('defaultSenderSaved'), tm('status.senderSaved'))
  if (defaultSenderStatus === 'error')
    line('defaultFailed', 'danger', 'entity.mailbox', t('defaultSenderSaveFailed'), tm('status.senderFailed'))
  if (capability && capability.can_compose && !capability.can_send && !locked && capability.send_reason_code) {
    const reason = capability.send_reason_code
    const attachment = reason === 'attachment_not_ready' || reason === 'attachment_unavailable'
    line('sendReason', 'info', attachment ? 'entity.attachment' : 'status.blocked', t(`sendReason.${reason}`),
      attachment ? tm(`status.${reason}`) : tm('status.sendBlocked'))
  }

  const saraLines: MailNotice[] = []
  if (saraFailure)
    saraLines.push({ key: 'saraFailure', tone: 'danger', icon: 'status.failed', text: saraFailure, summary: tm('status.saraFailed') })
  if (blockedLine)
    saraLines.push({ key: 'sendBlocked', tone: 'warning', icon: 'status.blocked', text: blockedLine, summary: tm('status.sendBlocked') })
  if (saraUndo)
    saraLines.push({
      key: 'saraVersion', tone: 'info', icon: 'status.prepared',
      text: tm('saraVersion', { version: saraUndo.version }),
      summary: tm('status.version', { version: saraUndo.version }),
      action: { label: tm('toolbar.undo'), disabled: busy || locked || phase === 'conflict', run: c.undoSara },
    })
  saraNotices.forEach((text, index) =>
    saraLines.push({ key: `saraNotice${index}`, tone: 'warning', icon: 'entity.contact', text, summary: tm('status.saraNotice') })
  )

  const desktopNotice = ({ key, tone, text, action }: MailNotice) => (
    <Alert key={key} tone={tone} description={
      key === 'saraVersion' && action ? (
        <>
          {text}{' '}
          <Button type="button" variant="ghost" appearance="link" size="xs" disabled={busy || locked} onClick={action.run}>
            {action.label}
          </Button>
        </>
      ) : text
    } />
  )

  const savedText = offline
    ? t('offline')
    : phase === 'saving'
      ? t('saveState.saving')
      : phase === 'dirty'
        ? t('saveState.dirty')
        : phase === 'conflict'
          ? t('saveState.conflict')
          : phase === 'error'
            ? t('saveState.error')
            : draft
              ? tm('savedAt', {
                  time: formatDisplayStamp(null, draft.updated_at, undefined, { style: STAMP.clockShort, plain: true }),
                })
              : ''

  // The prefilled recipient alone is not content worth a discard question.
  const prefilledTo = (request.reply?.to?.length ? request.reply.to : (request.initialTo ?? [])).join(', ')
  const hasContent = Boolean(
    draft ||
      fields.subject.trim() ||
      fields.body.trim() ||
      (fields.to.trim() && fields.to !== prefilledTo) ||
      fields.attachments.length
  )

  // The bar says what the mail is doing, from the controller: sending, sent, saved at a time, or a draft.
  const minimizedText = sent
    ? tm('minimized.sent')
    : sendId
      ? tm('minimized.sending')
      : phase === 'saved' && draft
        ? tm('savedAt', { time: formatDisplayStamp(null, draft.updated_at, undefined, { style: STAMP.clockShort, plain: true }) })
        : tm('minimized.draft')

  const form = (
    <div className={styles.shell} onKeyDown={onShellKeyDown}>
      {loading ? (
        <div className={styles.loading} aria-busy="true">
          <Skeleton className={styles.skeleton} />
          <Skeleton className={styles.skeleton} />
          <Skeleton className={styles.skeleton} />
        </div>
      ) : (
        <>
          {otherDrafts.length > 0 ? (
            <div className={`${styles.row} ${styles.draftsRow}`}>
              <span className={styles.draftsLabel}>{tm('draftsLabel')}</span>
              <div className={styles.draftChips}>
                {otherDrafts.map((item) => (
                  <Button
                    key={item.id}
                    type="button"
                    variant="neutral"
                    shape="pill"
                    size="xs"
                    disabled={busy}
                    onClick={() => openOtherDraft(item.id)}
                  >
                    {item.subject.trim() || t('drafts.noSubject')}
                  </Button>
                ))}
                {draft ? (
                  <Button
                    type="button"
                    variant="neutral"
                    shape="pill"
                    size="xs"
                    leadingIcon="action.create"
                    disabled={busy}
                    onClick={startNew}
                  >
                    {tm('newMail')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {senders.length > 1 ? (
            <div className={styles.row}>
              <span className={styles.label}>{t('from')}</span>
              <div className={styles.value}>
                {selectedSender && !fromOpen ? (
                  <>
                    <span className={styles.fromText}>
                      {selectedSender.address?.email ?? selectedSender.label ?? selectedSender.account_id}
                    </span>
                    {showSaveDefault ? saveDefaultLink : null}
                    <span className={styles.ccLink}>
                      <Button
                        type="button"
                        variant="ghost"
                        appearance="link"
                        size="xs"
                        disabled={locked}
                        onClick={() => setFromOpen(true)}
                      >
                        {tm('fromChange')}
                      </Button>
                    </span>
                  </>
                ) : (
                <Select
                  value={selectedSender ? fields.source_account_id : ''}
                  disabled={locked}
                  onValueChange={(value) => {
                    update({ source_account_id: value })
                    setSenderChanged(true)
                    setFromOpen(false)
                  }}
                >
                  <SelectTrigger size="sm" aria-label={t('from')}>
                    <SelectValue placeholder={t('chooseSender')} />
                  </SelectTrigger>
                  <SelectContent>
                    {senders.map((sender) => (
                      <SelectItem
                        key={sender.account_id}
                        value={sender.account_id}
                        density="compact"
                        disabled={sender.state !== 'ready'}
                      >
                        {senderOption(sender)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                )}
                {fromOpen && showSaveDefault ? saveDefaultLink : null}
              </div>
            </div>
          ) : null}

          <div className={cn(styles.row, styles.recipientRow)}>
            <label className={styles.label} htmlFor="mail-composer-to">
              {t('to')}
            </label>
            <div className={cn(styles.value, styles.recipientValue)}>
              <RecipientField
                id="mail-composer-to"
                label={t('to')}
                placeholder={tm('toPlaceholder')}
                value={fields.to}
                onChange={(next) => update({ to: next })}
                directory={directory}
                onLearn={learn}
                disabled={locked}
                maxLines={2}
              />
              {!fields.to.trim() && request.contactAddresses && request.contactAddresses.length > 1 ? (
                <Select value="" disabled={locked} onValueChange={addContactAddress}>
                  <SelectTrigger size="sm" aria-label={tm('pickAddress')}>
                    <SelectValue placeholder={tm('pickAddress')} />
                  </SelectTrigger>
                  <SelectContent>
                    {request.contactAddresses.map((address) => (
                      <SelectItem key={address} value={address}>
                        {address}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              <span className={styles.ccLink}>
                <Button
                  type="button"
                  variant="ghost"
                  appearance="link"
                  size="xs"
                  tabIndex={-1}
                  aria-expanded={ccVisible}
                  aria-keyshortcuts="Control+Shift+C Meta+Shift+C"
                  onClick={() => setCcOpen((value) => !value)}
                >
                  {tm('ccToggle')}
                </Button>
              </span>
            </div>
          </div>
          {ccVisible ? (
            <>
              {(['cc', 'bcc'] as const).map((key) => (
                <div key={key} className={cn(styles.row, styles.recipientRow)}>
                  <label className={styles.label} htmlFor={`mail-composer-${key}`}>
                    {t(key)}
                  </label>
                  <div className={cn(styles.value, styles.recipientValue)}>
                    <RecipientField
                      id={`mail-composer-${key}`}
                      label={t(key)}
                      placeholder={tm('ccPlaceholder')}
                      value={fields[key]}
                      onChange={(next) => update({ [key]: next })}
                      directory={directory}
                      onLearn={learn}
                      disabled={locked}
                      maxLines={2}
                    />
                  </div>
                </div>
              ))}
            </>
          ) : null}

          <div className={styles.row}>
            <label className={styles.label} htmlFor="mail-composer-subject">
              {t('subject')}
            </label>
            <div className={`${styles.fieldWrap} ${styles.subject}`}>
              <Input
                id="mail-composer-subject"
                appearance="bare"
                value={fields.subject}
                disabled={locked}
                placeholder={tm('subjectPlaceholder')}
                onChange={(event) => update({ subject: event.target.value })}
                onKeyDown={onSubjectKeyDown}
              />
            </div>
          </div>

          <div className={styles.row}>
            <span className={styles.label}>{tm('attachRow')}</span>
            <div className={`${styles.value} ${styles.scroll}`}>
              <Button
                type="button"
                variant="neutral"
                size="xs"
                leadingIcon="navigation.files"
                disabled={locked || composeBlocked}
                onClick={() => setPickerOpen(true)}
              >
                {first ? tm('attachMore') : tm('attachAdd')}
              </Button>
              {first ? attachmentChip(first) : null}
              {more > 0 ? (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant="neutral"
                      shape="pill"
                      size="xs"
                      aria-label={tm('attachListLabel')}
                    >
                      {tm('attachCount', { count: more })}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent>
                    <div className={styles.attachSummary}>
                      {tm('attachSummary', { count: fields.attachments.length, size: formatBytes(selectedTotalBytes) })}
                    </div>
                    <div className={styles.attachList} role="list" aria-label={tm('attachListLabel')}>
                      {fields.attachments.map((item) => (
                        <div role="listitem" className={styles.attachItem} key={attachmentId(item)}>
                          {attachmentChip(item)}
                        </div>
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>
              ) : null}
            </div>
          </div>

          {!isPhone && saraLines.length > 0 ? <div className={styles.status}>{saraLines.map(desktopNotice)}</div> : null}

          <div className={styles.toolbarSlot}>
            <RichTextToolbar
              {...body.toolbarProps}
              copy={toolbarCopy}
              density={stop === 'wide' || stop === 'full' ? 'wide' : 'compact'}
              appearance="plain"
              features={{ align: false, indent: false, block: !isPhone }}
              implemented={WIRED_MORE_ITEMS}
            />
          </div>

          <div className={styles.messageWrap} onKeyDown={onEditorKeyDown}>
            <EditorContent
              editor={body.editor}
              className={styles.editor}
              data-disabled={locked ? 'true' : undefined}
              style={{ '--mail-body-placeholder': JSON.stringify(tm('messagePlaceholder')) } as CSSProperties}
            />
          </div>
          {fields.reply_message_id ? (
            <div className={styles.quoteRow}>
              <MarkedHint hint={reason('quote')}>
                <Button type="button" variant="ghost" size="xs" disabled aria-label={tm('quoteLabel')}>
                  {tm('quoteDots')}
                </Button>
              </MarkedHint>
            </div>
          ) : null}

          {sendId && deliveryState ? (
            <div className={styles.status}>
              <div
                className={styles.deliveryCard}
                data-card={
                  deliveryState === 'delivery_unknown'
                    ? 'warning'
                    : deliveryState === 'failed' || deliveryState === 'blocked'
                      ? 'danger'
                      : undefined
                }
              >
                <ComposerDeliveryPanel
                  bare
                  status={send.data}
                  receiptState={deliveryState}
                  statusError={send.isError}
                  pollStopped={send.pollStopped}
                  delivery={capability?.delivery}
                  busy={busy}
                  onRefresh={() => void send.refetch()}
                  onCancel={c.onCancel}
                  onRetry={c.onRetry}
                  onReopen={c.onReopen}
                  onReconcile={c.onReconcile}
                />
              </div>
            </div>
          ) : null}
          {!isPhone && statusLines.length > 0 ? <div className={styles.status}>{statusLines.map(desktopNotice)}</div> : null}
        </>
      )}
    </div>
  )


  // Chips, stage 1: from structure only, no model call. Empty draft: an answer offers yes and no, a new
  // mail follows up; text present: ways to change it. Order and set follow, decision 6.
  const hasText = hasWrittenText(fields.bodyHtml ?? null, fields.body)
  const chipKeys = hasText
    ? (['saraChip.shorter', 'saraChip.friendlier', 'saraChip.deadline'] as const)
    : fields.reply_message_id
      ? (['saraStarter.thanks', 'saraStarter.yes', 'saraStarter.no', 'saraStarter.meeting'] as const)
      : (['saraStarter.thanks', 'saraStarter.meeting', 'saraStarter.followUp'] as const)
  // While SARA works the field stays focused and read-only; it is disabled only when nothing can be asked.
  const askLocked = locked || offline || composeBlocked || phase === 'conflict'
  const askDisabled = busy || askLocked
  const askOpen = askFocused || ask.trim() !== ''
  const sendAsk = async (instruction: string) => {
    if (askDisabled || !instruction.trim()) return
    if (await c.reviseWithSara(instruction)) setAsk('')
  }
  const onAskKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (resolveComposerKey(event, { value: ask, pointer }).type !== 'submit') return
    event.preventDefault()
    void sendAsk(ask)
  }
  const saraDock = (
    <div className={styles.saraDock}>
      <div className={styles.saraCard} data-open={askOpen ? 'true' : undefined}>
        <Avatar name="SARA" src={SARA_PORTRAIT_SRC ?? undefined} size="compact" decorative />
        <div className={styles.saraField}>
          <Textarea
            ref={askRef}
            appearance="bare"
            rows={1}
            value={ask}
            disabled={askLocked}
            readOnly={busy}
            placeholder={hasText ? tm('saraPlaceholder') : tm('saraStarterPlaceholder')}
            aria-label={hasText ? tm('saraLabel') : tm('saraStarterLabel')}
            onChange={(event) => setAsk(event.target.value)}
            onKeyDown={onAskKeyDown}
            onFocus={() => setAskFocused(true)}
            onBlur={() => setAskFocused(false)}
          />
          <span className={styles.saraClear}>
            <Button
              type="button"
              variant="ghost"
              appearance="quiet"
              size="2xs"
              iconOnly
              icon="action.close"
              tabIndex={-1}
              aria-label={tm('saraClear')}
              disabled={askDisabled}
              disabledLook="dimmed"
              // Keep the focus in the field: the bar must not collapse while the text is cleared.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setAsk('')
                askRef.current?.focus()
              }}
            />
          </span>
        </div>
        <span className={styles.saraChips}>
          {chipKeys.map((key) => (
            <Button
              key={key}
              type="button"
              variant="neutral"
              shape="pill"
              size="2xs"
              disabled={askDisabled}
              onClick={() => void sendAsk(tm(key))}
            >
              {tm(key)}
            </Button>
          ))}
        </span>
        <span className={styles.saraGo}>
          <Button
            type="button"
            variant="primary"
            tone="ink"
            shape="pill"
            size="compact"
            iconOnly
            icon="action.sendUp"
            aria-label={tm('saraSend')}
            loading={busy}
            disabled={askDisabled || !ask.trim()}
            disabledLook="dimmed"
            onClick={() => void sendAsk(ask)}
          />
        </span>
      </div>
    </div>
  )

  const footer = confirmDiscard ? (
    <div className={styles.footer}>
      <span className={`${styles.saved} ${styles.confirm}`} role="alert">
        {tm('discardConfirm')}
      </span>
      <Button type="button" variant="neutral" size="sm" onClick={() => setConfirmDiscard(false)}>
        {tm('discardCancel')}
      </Button>
      <Button
        type="button"
        variant="danger"
        size="sm"
        disabled={busy}
        onClick={() => {
          setConfirmDiscard(false)
          onDiscard()
        }}
      >
        {tm('discardDo')}
      </Button>
    </div>
  ) : sendId || sent ? (
    /* Once a send exists the mail is read-only: Close only, no save text or save/send buttons. */
    <div className={styles.footer}>
      <span className={styles.saved} />
      <Button type="button" variant="primary" size="sm" onClick={close}>
        {t('close')}
      </Button>
    </div>
  ) : (
    <div className={styles.footer}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        iconOnly
        icon="action.delete"
        aria-label={tm('discardLabel')}
        disabled={busy || locked}
        onClick={() => (hasContent ? setConfirmDiscard(true) : onDiscard())}
      />
      <span className={styles.saved} role="status" aria-live="polite">
        {savedText && !offline && phase === 'saved' ? <SaraIcon name="status.success" size="sm" decorative /> : null}
        {isPhone && (phase === 'conflict' || offline) ? null : savedText}
      </span>
      {!isPhone && phase === 'conflict' && draft ? (
        <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onReload}>
          {t('reload')}
        </Button>
      ) : null}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={busy || offline || locked || composeBlocked || phase === 'conflict'}
        onClick={() => void run(async () => void (await persist()))}
      >
        {t('save')}
      </Button>
      <Button
        type="button"
        variant="primary"
        size="sm"
        leadingIcon="action.send"
        disabledLook="dimmed"
        disabled={busy || offline || locked || !sendReady || phase === 'conflict'}
        onClick={onSend}
      >
        {t('send')}
      </Button>
    </div>
  )

  const content = pickerOpen ? filePicker : form
  const shownFooter = pickerOpen ? undefined : footer

  const titleNode = (
    <div className={styles.titleBlock}>
      <Avatar name={name} size="sm" decorative />
      <div className={styles.titleText}>
        <span className={styles.title}>{title}</span>
        {subtitle ? <span className={styles.subtitle}>{subtitle}</span> : null}
      </div>
    </div>
  )

  const phoneFooter = (
    <div className={styles.phoneBottom}>
      {!pickerOpen && !loading ? (
        <>
          {saraDock}
          <MailNotices notices={[...saraLines, ...statusLines]} />
        </>
      ) : null}
      {shownFooter}
    </div>
  )

  // Phone: the same body in the canonical bottom drawer (handle, stops 40 / 70 / 100 %, opens at 100 %).
  const phone = (
    <MobileDrawer
      open
      title={title}
      initialPoint="full"
      expandOnKeyboard
      resizeLabel={tm('handle')}
      pointLabels={pointLabels}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      onEscapeKeyDown={(event) => {
        event.preventDefault()
        escapeRef.current()
      }}
      header={<DrawerHeader title={title} closeLabel={t('close')} onClose={close} />}
      footer={phoneFooter}
    >
      <div className={styles.phoneBody} data-sara-scroll="">
        {content}
      </div>
    </MobileDrawer>
  )

  return (
    <SideDrawer
      open
      layer="window"
      onOpenChange={(next) => {
        if (!next) close()
      }}
      label={title}
      handleLabel={tm('handle')}
      stopLabels={{
        standard: tm('stop.standard'),
        wide: tm('stop.wide'),
        full: tm('stop.full'),
      }}
      minimized={minimized}
      onMinimize={() => setMinimized(true)}
      onRestore={() => setMinimized(false)}
      minimizedTitle={title}
      minimizedSubtitle={minimizedText}
      restoreLabel={tm('restore')}
      closeLabel={t('close')}
      headerTone="panel"
      title={titleNode}
      stop={stop}
      onStopChange={setStop}
      actions={
        <TooltipProvider delayDuration={300}>
          {[
            {
              key: 'size',
              label: stop === 'full' ? tm('shrink') : tm('expand'),
              icon: stop === 'full' ? ('action.restoreSize' as const) : ('action.maximize' as const),
              onClick: () => setStop(stop === 'full' ? 'standard' : 'full'),
            },
            { key: 'min', label: tm('minimize'), icon: 'action.minimize' as const, onClick: () => setMinimized(true) },
            { key: 'close', label: t('close'), icon: 'action.close' as const, onClick: close },
          ].map((action) => (
            <Tooltip key={action.key}>
              <TooltipTrigger asChild appearance="bare">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon={action.icon}
                  aria-label={action.label}
                  onClick={action.onClick}
                />
              </TooltipTrigger>
              <TooltipContent>{action.label}</TooltipContent>
            </Tooltip>
          ))}
        </TooltipProvider>
      }
      dock={pickerOpen || loading ? undefined : saraDock}
      footer={shownFooter}
      phone={phone}
    >
      {content}
    </SideDrawer>
  )
}
