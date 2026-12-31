/**
 * useMailComposer: the controller of the contact mail composer.
 *
 * It owns, and views must not duplicate:
 * - the draft (create, resume, adopt, reload) and its editable fields,
 * - autosave with a local revision counter, a saved revision and idempotent request ids
 *   (a retried save or create reuses its request id while the payload is unchanged),
 * - version conflicts (409) and the explicit reload that resolves them,
 * - offline detection and the unsaved-changes warning on close,
 * - the send intent (one request id per draft version) and the send itself,
 * - SARA revisions of the draft (one request id per instruction and version), their notices and
 *   the one-click return to the text before the revision,
 * - delivery status polling, cancel, reopen, retry and reconcile of a send,
 * - the default sender preference and the list of saved drafts.
 *
 * A view (dialog, sheet, inline, a future shell) only renders what this hook returns and calls
 * its handlers. No view may keep its own copy of this state.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  outboundApi,
  OutboundHttpError,
  type OutboundAttachment,
  type OutboundDraft,
  type OutboundDeliveryState,
  type OutboundReconcileInput,
  type OutboundSendIntent,
  type OutboundRevisedDraft,
} from '@/lib/api/outbound'
import { defaultIntegrationAccountsApi } from '@/lib/api/default-integration-accounts'
import {
  invalidateOutbound,
  outboundKeys,
  useOutboundCapabilities,
  useOutboundDraft,
  useOutboundDrafts,
  useOutboundSends,
  useOutboundSendStatus,
} from '@/lib/queries/outbound'
import {
  commandErrorKey,
  draftChanges,
  replySubject,
  sameAttachment,
  sendIntent,
  type ComposerFields,
} from './composer-state'
import type { ComposerProps, MailComposerController } from './composer-types'

/** The prefill (`initialTo`) is only a starting value of `to`; it never touches the dirty tracking. */
const emptyFields = (
  reply?: ComposerProps['reply'],
  initialTo?: ComposerProps['initialTo']
): ComposerFields => ({
  source_account_id: reply?.accountId ?? '',
  to: (reply?.to?.length ? reply.to : (initialTo ?? [])).join(', '),
  cc: '',
  bcc: '',
  subject: replySubject(reply?.subject),
  body: '',
  bodyHtml: null,
  reply_message_id: reply?.messageId ?? null,
  thread_id: reply?.threadId ?? null,
  attachments: [],
})

function fieldsFromDraft(draft: OutboundDraft): ComposerFields {
  return {
    source_account_id: draft.source_account_id ?? '',
    to: draft.to_addrs.map((item) => item.email).join(', '),
    cc: draft.cc_addrs.map((item) => item.email).join(', '),
    bcc: draft.bcc_addrs.map((item) => item.email).join(', '),
    subject: draft.subject,
    body: draft.body_text ?? '',
    bodyHtml: draft.body_html,
    reply_message_id: draft.reply_message_id,
    thread_id: draft.thread_id,
    attachments: draft.attachments,
  }
}

function attachmentSignature(attachments: OutboundAttachment[]): string {
  return attachments.map((item) => `${item.asset_id}:${item.version}`).join('|')
}

function useMobile(): boolean {
  const [mobile, setMobile] = useState(false)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 639px)')
    const update = () => setMobile(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  return mobile
}

/** Reason codes of Core's outbound send gate (OutboundHardGate); each has a line under `compose.blocked`. */
const BLOCKED_REASON_CODES = new Set([
  'human_click_required',
  'approval_hash_mismatch',
  'hard_off',
  'mode_off',
  'state_unreadable',
  'no_recipients',
  'recipient_invalid',
  'recipient_not_own',
])

/** One editor owns both responsive surfaces; it never hands mail to a provider in the browser. */
export function useMailComposer({
  open,
  onOpenChange,
  contactId,
  contactAddresses = [],
  initialTo,
  draftId = null,
  reply,
  availableAttachments = [],
  onDraftChange,
  inline = false,
  onSaved,
  send: initialSend = null,
}: ComposerProps): MailComposerController {
  const t = useTranslations('crm.contactsV2.compose')
  const queryClient = useQueryClient()
  const mobile = useMobile()
  const [activeDraftId, setActiveDraftId] = useState<string | null>(draftId)
  const [fields, setFields] = useState<ComposerFields>(() => emptyFields(reply, initialTo))
  const fieldsRef = useRef(fields)
  const [draft, setDraft] = useState<OutboundDraft | null>(null)
  const draftRef = useRef<OutboundDraft | null>(null)
  const capabilities = useOutboundCapabilities(contactId, draft?.id ?? null, open)
  const loaded = useOutboundDraft(open ? activeDraftId : null)
  const [phase, setPhase] = useState<'saved' | 'dirty' | 'saving' | 'conflict' | 'error'>('saved')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'cancelled' | 'reopened' | 'reloaded' | null>(null)
  const [defaultSenderStatus, setDefaultSenderStatus] = useState<
    'saving' | 'saved' | 'error' | null
  >(null)
  const [offline, setOffline] = useState(false)
  const [lossWarning, setLossWarning] = useState(false)
  const [sendId, setSendId] = useState<string | null>(null)
  const [receiptState, setReceiptState] = useState<OutboundDeliveryState | null>(null)
  const [draftLimit, setDraftLimit] = useState(20)
  // Every notice of the last SARA revision, as Core wrote it; cleared by the next edit or revision.
  const [saraNotices, setSaraNotices] = useState<string[]>([])
  // Why the last SARA request failed, as one line for the SARA notice container; cleared by the next edit or request.
  const [saraFailure, setSaraFailure] = useState<string | null>(null)
  // Why the last Send click was refused by the send gate (8.34); cleared by the next edit or Send click.
  const [sendBlocked, setSendBlocked] = useState<string | null>(null)
  // The text before the last SARA revision, kept for one click back; null when nothing changed.
  const [saraUndo, setSaraUndo] = useState<{ previous: OutboundDraft; version: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const createRequestId = useRef<string | null>(null)
  const pendingSave = useRef<{ signature: string; requestId: string } | null>(null)
  const pendingRevision = useRef<{ signature: string; requestId: string } | null>(null)
  const intentRef = useRef<OutboundSendIntent | null>(null)
  const inFlight = useRef<Promise<OutboundDraft> | null>(null)
  const revision = useRef(0)
  const savedRevision = useRef(0)
  const savedAttachments = useRef('')
  const automaticDelivery = capabilities.data?.delivery.automatic === 'active'
  const send = useOutboundSendStatus(open ? sendId : null, automaticDelivery)
  const deliveryState = send.data?.state ?? receiptState
  const locked = Boolean(sendId) || (draft !== null && draft.state !== 'draft')
  const showDraftList = open && Boolean(contactId) && !draft && !activeDraftId && phase === 'saved'
  const drafts = useOutboundDrafts(contactId, showDraftList, draftLimit)
  const sends = useOutboundSends(contactId, open && draft?.state === 'queued' && !sendId)

  useEffect(() => {
    if (!open) return
    const update = () => setOffline(!navigator.onLine)
    update()
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [open])

  const adoptDraft = useCallback((next: OutboundDraft) => {
    if (draftRef.current?.id !== next.id) {
      setSaraNotices([])
      setSaraUndo(null)
    }
    draftRef.current = next
    setDraft(next)
    const nextFields = fieldsFromDraft(next)
    fieldsRef.current = nextFields
    setFields(nextFields)
    revision.current += 1
    savedRevision.current = revision.current
    savedAttachments.current = attachmentSignature(next.attachments)
    pendingSave.current = null
    intentRef.current = null
    setPhase('saved')
    setError(null)
  }, [])

  useEffect(() => {
    if (open) setActiveDraftId(draftId ?? null)
  }, [open, draftId])

  useEffect(() => {
    if (!open) return
    if (draftId) return
    const initial = emptyFields(reply, initialTo)
    fieldsRef.current = initial
    setFields(initial)
    draftRef.current = null
    setDraft(null)
    setPhase('saved')
    setError(null)
    setNotice(null)
    setDefaultSenderStatus(null)
    setSendId(null)
    setReceiptState(null)
    revision.current = 0
    savedRevision.current = 0
    savedAttachments.current = ''
    createRequestId.current = null
    pendingSave.current = null
    intentRef.current = null
    // `initialTo` only seeds a fresh session, like `reply` it is not a trigger of its own.
    // `reply` is compared by identity of the message it answers, not by object identity.
  }, [open, draftId, reply?.messageId, reply?.threadId])

  // Sender proposal: the saved default mail account, else the only ready one. Like `initialTo` it only
  // seeds a fresh mail (no draft, nothing chosen) and never touches the dirty tracking.
  const defaultAccounts = useQuery({
    queryKey: ['integrations', 'default-accounts'],
    queryFn: () => defaultIntegrationAccountsApi.get(),
    enabled: open,
    staleTime: 60_000,
  })
  const defaultMailAccountId = defaultAccounts.data?.defaults.mail.account_id ?? null
  const offeredSenders = capabilities.data?.senders
  useEffect(() => {
    if (!open || !offeredSenders || draftRef.current || activeDraftId) return
    const chosen = fieldsRef.current.source_account_id
    const ready = offeredSenders.filter((sender) => sender.state === 'ready')
    const isReply = Boolean(fieldsRef.current.reply_message_id)
    if (chosen && ready.some((sender) => sender.account_id === chosen)) return
    // A receiving account without send capability uses the owner's ready saved default.
    // Core independently validates this human choice and returns its receipt metadata.
    const pick = ready.find((sender) => sender.account_id === defaultMailAccountId) ??
      (!isReply && ready.length === 1 ? ready[0] : undefined)
    if (!pick) return
    const next = { ...fieldsRef.current, source_account_id: pick.account_id }
    fieldsRef.current = next
    setFields(next)
  }, [open, offeredSenders, defaultMailAccountId, activeDraftId, fields.source_account_id])

  useEffect(() => {
    if (!loaded.data || !open || !activeDraftId || draftRef.current?.id === loaded.data.id) return
    adoptDraft(loaded.data)
  }, [loaded.data, open, activeDraftId, adoptDraft])

  // Opened on a known send: show its delivery state right away instead of looking it up.
  useEffect(() => {
    if (!open || !initialSend) return
    setSendId(initialSend.id)
    setReceiptState(initialSend.state)
    // The send's identity is what matters; its state is refreshed by the status read.
  }, [open, initialSend?.id])

  // A draft that is already queued belongs to a send: show that send instead of an editor.
  useEffect(() => {
    if (!draft || draft.state !== 'queued' || sendId) return
    const match = sends.data?.items.find(
      (item) => item.draft_id === draft.id && item.draft_version === draft.version - 1
    )
    if (match) {
      setSendId(match.id)
      setReceiptState(match.state)
    }
  }, [draft, sends.data, sendId])

  // Blank = nothing but the prefill (reply recipient/subject, initialTo) and the sender choice.
  const isBlank = useCallback(
    (f: ComposerFields = fieldsRef.current) => {
      // A saved draft that has not been loaded yet is not blank, whatever the empty fields say.
      if (activeDraftId && !draftRef.current) return false
      const base = emptyFields(reply, initialTo)
      return (
        f.to.trim() === base.to.trim() &&
        f.subject.trim() === base.subject.trim() &&
        !f.cc.trim() &&
        !f.bcc.trim() &&
        !f.body.trim() &&
        f.attachments.length === 0
      )
    },
    // Like the reset effect: `reply` counts by the message it answers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reply?.messageId, reply?.threadId, initialTo, activeDraftId]
  )

  const update = useCallback((change: Partial<ComposerFields>) => {
    const next = { ...fieldsRef.current, ...change }
    fieldsRef.current = next
    setFields(next)
    revision.current += 1
    intentRef.current = null
    // No draft exists until there is real content: an untouched composer never autosaves.
    setPhase(!draftRef.current && isBlank(next) ? 'saved' : 'dirty')
    setError(null)
    setNotice(null)
    setSaraNotices([])
    setSaraFailure(null)
    setSendBlocked(null)
    if (change.source_account_id !== undefined) setDefaultSenderStatus(null)
  }, [isBlank])

  const persist = useCallback(async (): Promise<OutboundDraft> => {
    if (inFlight.current) {
      await inFlight.current
      if (revision.current === savedRevision.current) return draftRef.current!
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setOffline(true)
      throw new Error(t('offline'))
    }
    const atRevision = revision.current
    const changes = draftChanges(fieldsRef.current, contactId)
    const signature = JSON.stringify({
      id: draftRef.current?.id,
      version: draftRef.current?.version,
      changes,
    })
    const requestId =
      pendingSave.current?.signature === signature
        ? pendingSave.current.requestId
        : crypto.randomUUID()
    pendingSave.current = { signature, requestId }
    setPhase('saving')
    const created = !draftRef.current
    const operation = draftRef.current
      ? outboundApi.saveDraft(draftRef.current.id, draftRef.current.version, requestId, changes)
      : outboundApi.createDraft((createRequestId.current ??= requestId), changes)
    inFlight.current = operation
    try {
      const saved = await operation
      draftRef.current = saved
      setDraft(saved)
      savedRevision.current = atRevision
      pendingSave.current = null
      setPhase(revision.current === atRevision ? 'saved' : 'dirty')
      setError(null)
      const attachments = attachmentSignature(saved.attachments)
      if (created) {
        if (saved.source_account_id && saved.source_account_id !== fieldsRef.current.source_account_id) {
          const nextFields = { ...fieldsRef.current, source_account_id: saved.source_account_id }
          fieldsRef.current = nextFields
          setFields(nextFields)
        }
        // Seed the cache first so the new id never shows a loading state that would unmount the editor.
        queryClient.setQueryData(outboundKeys.draft(saved.id), saved)
        setActiveDraftId(saved.id)
        onDraftChange?.(saved.id)
        if (saved.reused_empty_reply) setSaraNotices([t('saraReusedEmptyReply')])
        void queryClient.invalidateQueries({ queryKey: ['outbound', 'drafts'] })
      } else if (attachments !== savedAttachments.current) {
        // Readiness of newly attached files is Core's answer; ask again.
        void queryClient.invalidateQueries({
          queryKey: outboundKeys.capabilities(contactId, saved.id),
        })
      }
      savedAttachments.current = attachments
      onSaved?.(saved)
      return saved
    } catch (cause) {
      const conflict = cause instanceof OutboundHttpError && cause.code === 'DRAFT_VERSION_CONFLICT'
      const codeKey = cause instanceof OutboundHttpError ? commandErrorKey(cause.code) : null
      setPhase(conflict ? 'conflict' : 'error')
      setError(
        codeKey
          ? t(codeKey)
          : conflict
            ? t('conflict')
            : t('saveFailed')
      )
      throw cause
    } finally {
      inFlight.current = null
    }
  }, [contactId, onDraftChange, onSaved, queryClient, t])

  useEffect(() => {
    if (!open || phase !== 'dirty' || busy || offline || locked || !capabilities.data?.can_compose)
      return
    const timeout = window.setTimeout(() => {
      void persist().catch(() => undefined)
    }, 900)
    return () => window.clearTimeout(timeout)
  }, [open, phase, busy, offline, locked, capabilities.data?.can_compose, fields, persist])

  const run = useCallback(async (task: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await task()
    } catch {
      /* persist and command paths render their own error */
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [])

  /** The send gate's refusal as one line: the known reason code in the UI language, else Core's own text. */
  const blockedReasonLine = (cause: OutboundHttpError): string => {
    const reason = cause.reasonCode
    if (reason && BLOCKED_REASON_CODES.has(reason)) {
      const offending = cause.details?.offending
      const addresses = Array.isArray(offending) ? offending.filter((item) => typeof item === 'string').join(', ') : ''
      return t(`blocked.${reason}`, { addresses })
    }
    return cause.message
  }

  const commandError = useCallback(
    (cause: unknown, fallback: string) => {
      if (cause instanceof OutboundHttpError) {
        const key = commandErrorKey(cause.code)
        return key ? t(key) : cause.message
      }
      return cause instanceof Error ? cause.message : fallback
    },
    [t]
  )

  const saveSelectedSenderAsDefault = async () => {
    const accountId = fieldsRef.current.source_account_id
    if (!accountId || defaultSenderStatus === 'saving') return
    setDefaultSenderStatus('saving')
    try {
      await defaultIntegrationAccountsApi.update({ mail_account_id: accountId })
      setDefaultSenderStatus('saved')
    } catch {
      setDefaultSenderStatus('error')
    }
  }

  const requestClose = (next: boolean) => {
    if (next) return onOpenChange(true)
    // Keep a saved empty reply available after a failed SARA request; closing is not a discard.
    if (!locked && isBlank() && draftRef.current?.reply_message_id) return onOpenChange(false)
    // Other untouched or emptied composers retain their existing close behavior.
    if (!locked && isBlank()) return onDiscard()
    if (phase !== 'saved' && !locked) {
      setLossWarning(true)
      return
    }
    onOpenChange(false)
  }

  const reloadDraft = async (expectedRevision?: number) => {
    if (!draftRef.current) return
    const current = await outboundApi.draft(draftRef.current.id)
    if (expectedRevision !== undefined && revision.current !== expectedRevision) {
      // Typing can continue while a send/read is pending. Preserve those local edits;
      // the existing Reload button lets the user explicitly adopt the server version.
      setPhase('conflict')
      setError(t('conflict'))
      return
    }
    adoptDraft(current)
    setNotice('reloaded')
  }

  const onSend = () =>
    void run(async () => {
      const approvedRevision = revision.current
      const saved = phase === 'saved' && draftRef.current ? draftRef.current : await persist()
      const intent = sendIntent(intentRef.current, saved.id, saved.version, () =>
        crypto.randomUUID()
      )
      intentRef.current = intent
      setSendBlocked(null)
      try {
        const receipt = await outboundApi.sendDraft(intent)
        setSendId(receipt.id)
        setReceiptState(receipt.state)
        setError(null)
        setNotice(null)
        const current = await outboundApi.draft(saved.id).catch(() => null)
        if (current) {
          draftRef.current = current
          setDraft(current)
        }
        await invalidateOutbound(queryClient)
      } catch (cause) {
        if (cause instanceof OutboundHttpError && cause.status === 409 &&
            cause.code === 'DRAFT_VERSION_CONFLICT') {
          setPhase('conflict')
          setError(t('conflict'))
          try {
            // Refresh only after Core rejected the displayed version; never send this one
            // until the user reviews it and explicitly clicks Send again.
            await reloadDraft(approvedRevision)
          } catch {
            setPhase('conflict')
            setError(t('draftUnavailable'))
          }
        } else if (cause instanceof OutboundHttpError && cause.status === 409 && cause.code === 'OUTBOUND_BLOCKED') {
          setError(null)
          setSendBlocked(blockedReasonLine(cause))
        } else {
          setError(commandError(cause, t('sendFailed')))
        }
      }
    })

  /** After cancel or reopen Core hands the draft back at a new version; edit that one. */
  const takeDraftBack = async (id: string | null, kind: 'cancelled' | 'reopened') => {
    if (id) adoptDraft(await outboundApi.draft(id))
    setSendId(null)
    setReceiptState(null)
    setNotice(kind)
    await invalidateOutbound(queryClient)
  }

  const onCancel = () =>
    void run(async () => {
      if (!sendId) return
      try {
        const status = await outboundApi.cancelSend(sendId)
        queryClient.setQueryData(outboundKeys.send(sendId), status)
        if (status.state === 'cancelled') await takeDraftBack(status.draft_id, 'cancelled')
      } catch (cause) {
        setError(commandError(cause, t('commandFailed')))
        await send.refetch()
      }
    })

  const onReopen = () =>
    void run(async () => {
      if (!sendId) return
      try {
        const result = await outboundApi.reopenDraft(sendId)
        await takeDraftBack(result.draft_id, 'reopened')
      } catch (cause) {
        setError(commandError(cause, t('commandFailed')))
      }
    })

  const onRetry = (acknowledgeDuplicateRisk: boolean) =>
    void run(async () => {
      if (!sendId) return
      try {
        const status = await outboundApi.retrySend(sendId, acknowledgeDuplicateRisk)
        queryClient.setQueryData(outboundKeys.send(sendId), status)
        setError(null)
      } catch (cause) {
        setError(commandError(cause, t('commandFailed')))
      }
    })

  const onReconcile = (input: OutboundReconcileInput) =>
    void run(async () => {
      if (!sendId) return
      try {
        const status = await outboundApi.reconcileSend(sendId, input)
        queryClient.setQueryData(outboundKeys.send(sendId), status)
        setError(null)
        await invalidateOutbound(queryClient)
      } catch (cause) {
        setError(commandError(cause, t('commandFailed')))
      }
    })

  const onDiscard = () =>
    void run(async () => {
      try {
        if (draftRef.current) {
          // In a version conflict the held version is stale and the server would refuse the discard (409), so the
          // user could neither close nor delete. An explicit discard (already confirmed) takes the current version.
          const version =
            phase === 'conflict'
              ? (await outboundApi.draft(draftRef.current.id)).version
              : draftRef.current.version
          await outboundApi.discardDraft(draftRef.current.id, version, crypto.randomUUID())
        }
        onDraftChange?.(null)
        await invalidateOutbound(queryClient)
        onOpenChange(false)
      } catch (cause) {
        setError(commandError(cause, t('discardFailed')))
      }
    })

  /**
   * Asks SARA to write or revise the draft. The saved version is what Core revises, so unsaved edits
   * are saved first; Core answers with the new version (or the unchanged one plus a notice). Resolves
   * true when Core answered, so the bar can empty its field only then.
   */
  const reviseWithSara = async (instruction: string): Promise<boolean> => {
    let answered = false
    await run(async () => {
      const text = instruction.trim()
      if (!text || locked || phase === 'conflict') return
      try {
        const base = phase === 'saved' && draftRef.current ? draftRef.current : await persist()
        const sentRevision = revision.current
        const signature = JSON.stringify({ id: base.id, version: base.version, text })
        const requestId =
          pendingRevision.current?.signature === signature
            ? pendingRevision.current.requestId
            : crypto.randomUUID()
        pendingRevision.current = { signature, requestId }
        setError(null)
        setSaraNotices([])
        setSaraFailure(null)
        const { composer_revision: receipt, previous_version: previous, ...next }: OutboundRevisedDraft =
          await outboundApi.reviseDraft(base.id, {
            expected_version: base.version,
            request_id: requestId,
            instruction: text,
          })
        pendingRevision.current = null
        answered = true
        const kept = Boolean(receipt?.revision_check?.kept_previous)
        // Every notice, whole; the check's own notice is added only when the list lacks it.
        const notices = [...(base.reused_empty_reply ? [t('saraReusedEmptyReply')] : []), ...(receipt?.draft_notices ?? [])]
        const checkNotice = receipt?.revision_check?.notice
        if (checkNotice && !notices.includes(checkNotice)) notices.push(checkNotice)
        if (revision.current !== sentRevision) {
          // Typing went on while SARA worked: keep those edits, the Reload button adopts the new version.
          setSaraNotices(notices)
          setPhase('conflict')
          setError(t('conflict'))
          return
        }
        adoptDraft(next)
        setSaraNotices(notices)
        setSaraUndo(kept || !previous ? null : { previous, version: next.version })
        if (!kept) onSaved?.(next)
      } catch (cause) {
        const code = cause instanceof OutboundHttpError ? cause.code : null
        // A save that failed on the way here already wrote its own line; the SARA failure replaces it, never doubles it.
        setError(null)
        if (code === 'DRAFT_REVISION_BUSY') {
          setSaraFailure(t('saraError.busy'))
          return
        }
        if (code === 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE' && cause instanceof OutboundHttpError && cause.status === 403) {
          setSaraFailure(t('saraError.contextNotPermitted'))
          return
        }
        const key = commandErrorKey(code)
        const reason = key ? t(key)
          : code === 'MAIL_COMPOSE_REPLY_RECIPIENT_MISMATCH' ? t('saraError.replyRecipientMismatch')
          : code === 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE' ? t('saraError.contextUnavailable')
          : code === 'PROVIDER_REQUEST_FAILED' ? t('saraError.providerUnavailable')
          // No answer at all (network, gateway page, 5xx without a Core code): one generic line, never silence.
          : !(cause instanceof OutboundHttpError) || cause.status >= 500 ? t('saraError.generic')
          : t('saraError.unavailable')
        if (code === 'DRAFT_VERSION_CONFLICT') setPhase('conflict')
        // A prior create/save is never described as absent: this is one localized failure line, shown with SARA's other notices.
        setSaraFailure(t(draftRef.current ? 'saraFailedDraftKept' : 'saraFailedTextKept', { reason }))
      }
    })
    return answered
  }

  /** Puts the text, subject and HTML from before SARA's revision back, as a new saved version. */
  const undoSara = () =>
    void run(async () => {
      if (!saraUndo || locked || phase === 'conflict') return
      const { previous } = saraUndo
      update({ subject: previous.subject, body: previous.body_text ?? '', bodyHtml: previous.body_html })
      setSaraUndo(null)
      await persist()
    })

  const onReload = () =>
    void run(async () => {
      if (!draftRef.current) return
      try {
        await reloadDraft()
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : t('draftUnavailable'))
      }
    })

  const capability = capabilities.data
  const attachmentState = (attachment: OutboundAttachment) =>
    capability?.draft?.attachments.find((item) => sameAttachment(item, attachment))?.state
  const offered = availableAttachments.filter(
    (candidate) => !fields.attachments.some((item) => sameAttachment(item, candidate))
  )

  return {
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
    defaultMailAccountId,
    offline,
    lossWarning,
    sendId,
    deliveryState,
    draftLimit,
    setDraftLimit,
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
    isBlank,
    onReload,
    saraNotices: [...new Set([
      ...(draft?.reply_sender_choice ? [t('replySenderFallback', { account: draft.reply_sender_choice.account_email })]
        : offeredSenders && fields.reply_message_id && reply?.accountId && fields.source_account_id && fields.source_account_id !== reply.accountId &&
          !offeredSenders?.some(sender => sender.account_id === reply.accountId && sender.state === 'ready')
          ? [t('replySenderFallback', { account: offeredSenders?.find(sender => sender.account_id === fields.source_account_id)?.address?.email ?? '' })]
          : []),
      ...saraNotices,
    ])],
    saraFailure,
    blockedLine: sendBlocked ?? (draft?.state === 'draft' && draft.blocked_reason?.trim() ? draft.blocked_reason.trim() : null),
    saraUndo: saraUndo ? { version: saraUndo.version } : null,
    reviseWithSara,
    undoSara,
  }
}
