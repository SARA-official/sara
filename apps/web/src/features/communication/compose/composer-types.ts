import type { useTranslations } from 'next-intl'
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import type {
  OutboundAttachment,
  OutboundDraft,
  OutboundDeliveryState,
  OutboundReconcileInput,
} from '@/lib/api/outbound'
import type {
  useOutboundCapabilities,
  useOutboundDraft,
  useOutboundDrafts,
  useOutboundSendStatus,
} from '@/lib/queries/outbound'
import type { ComposerFields } from './composer-state'

export interface ComposerReply {
  messageId: string
  threadId: string
  /** Subject of the message being answered; the composer proposes "Re: …". */
  subject?: string | null
  /** Addresses to answer, usually the original sender. */
  to?: string[]
  /**
   * Account that received the message. Core accepts a reply only from that account, so it is
   * proposed as the sender; the user can still change it.
   */
  accountId?: string | null
}

export interface ComposerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  contactId: string | null
  contactAddresses?: string[]
  /**
   * Addresses the To field starts with on a new mail (the contact's main address). Only the initial
   * value: it does not mark the draft dirty and is never saved until the user edits something.
   * `reply.to` takes precedence; a resumed draft brings its own recipients.
   */
  initialTo?: string[]
  /** Opens this saved draft (e.g. from `?compose=<draftId>` or a ready item). */
  draftId?: string | null
  reply?: ComposerReply | null
  /** Files the caller offers for this context, in addition to the DAM picker and upload. */
  availableAttachments?: OutboundAttachment[]
  /** Reports the draft being edited (created, resumed, reopened) or null after discard. */
  onDraftChange?: (draftId: string | null) => void
  /** Decide embeds the same editor and human save path. */
  inline?: boolean
  onSaved?: (draft: OutboundDraft) => void
  /**
   * Opens on this send's delivery panel (e.g. a failed send listed on the contact's
   * Communication tab); `draftId` is the draft it was frozen from.
   */
  send?: { id: string; state: OutboundDeliveryState } | null
}

type Translate = ReturnType<typeof useTranslations<'crm.contactsV2.compose'>>
type Capabilities = ReturnType<typeof useOutboundCapabilities>

/** Everything a composer view reads or calls; the hook owns all of it. */
export interface MailComposerController {
  t: Translate
  open: boolean
  onOpenChange: (open: boolean) => void
  inline: boolean
  mobile: boolean
  contactAddresses: string[]
  onDraftChange: ((draftId: string | null) => void) | undefined
  activeDraftId: string | null
  setActiveDraftId: Dispatch<SetStateAction<string | null>>
  fields: ComposerFields
  fieldsRef: MutableRefObject<ComposerFields>
  draft: OutboundDraft | null
  capabilities: ReturnType<typeof useOutboundCapabilities>
  capability: ReturnType<typeof useOutboundCapabilities>['data']
  loaded: ReturnType<typeof useOutboundDraft>
  phase: 'saved' | 'dirty' | 'saving' | 'conflict' | 'error'
  error: string | null
  notice: 'cancelled' | 'reopened' | 'reloaded' | null
  defaultSenderStatus: 'saving' | 'saved' | 'error' | null
  defaultMailAccountId: string | null
  offline: boolean
  lossWarning: boolean
  sendId: string | null
  deliveryState: OutboundDeliveryState | null
  draftLimit: number
  setDraftLimit: Dispatch<SetStateAction<number>>
  busy: boolean
  send: ReturnType<typeof useOutboundSendStatus>
  drafts: ReturnType<typeof useOutboundDrafts>
  showDraftList: boolean
  locked: boolean
  offered: OutboundAttachment[]
  attachmentState: (
    attachment: OutboundAttachment
  ) => NonNullable<NonNullable<Capabilities['data']>['draft']>['attachments'][number]['state'] | undefined
  adoptDraft: (next: OutboundDraft) => void
  update: (change: Partial<ComposerFields>) => void
  persist: () => Promise<OutboundDraft>
  run: (task: () => Promise<void>) => Promise<void>
  saveSelectedSenderAsDefault: () => Promise<void>
  requestClose: (next: boolean) => void
  onSend: () => void
  onCancel: () => void
  onReopen: () => void
  onRetry: (acknowledgeDuplicateRisk: boolean) => void
  onReconcile: (input: OutboundReconcileInput) => void
  onDiscard: () => void
  /** Nothing but the prefill and the sender is filled in. */
  isBlank: () => boolean
  onReload: () => void
  /** Every notice of the last SARA revision (Core's localized text); empty after the next edit. */
  saraNotices: string[]
  /** Set while the text before the last SARA revision can be put back; `version` is the SARA version. */
  saraUndo: { version: number } | null
  /**
   * The one plain line for a blocked send: Core's 409 OUTBOUND_BLOCKED answer to the last Send click, or the
   * `blocked_reason` of an opened draft. Null when nothing is blocked.
   */
  blockedLine: string | null
  /** The one plain line for a failed SARA request (any non-2xx or no answer at all); null when the last request did not fail. */
  saraFailure: string | null
  /** Asks SARA to write or revise the draft; true when Core answered. */
  reviseWithSara: (instruction: string) => Promise<boolean>
  undoSara: () => void
}
