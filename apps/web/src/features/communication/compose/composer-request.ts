import type { OutboundAttachment, OutboundDeliveryState } from '@/lib/api/outbound'

import type { ComposerReply } from './composer-types'

/**
 * What a route asks the one app-wide composer to open (`openComposer(request)`), see ComposerHost.
 * It mirrors the props the old `Composer` took, so the same controller (`useMailComposer`) serves it.
 * Exactly one request is open at a time (owner decision: one draft open, several later).
 */
export interface ComposerRequest {
  /** New id per opening; a changed id resets the composer (same role as `key`). */
  id: string
  contactId: string | null
  contactAddresses?: string[]
  /** Prefills To on a new mail (the contact's main address); `reply.to` wins, a resumed draft ignores it. */
  initialTo?: string[]
  /** Opens this saved draft (also a draft SARA prepared). */
  draftId?: string | null
  /** Reply, reply all or forward context; `kind` only labels the title until the core supports more. */
  reply?: ComposerReply | null
  kind?: 'new' | 'reply' | 'replyAll' | 'forward'
  /** Opens on this send's delivery panel (failed send lists). */
  send?: { id: string; state: OutboundDeliveryState } | null
  availableAttachments?: OutboundAttachment[]
  /** Title block: who the mail goes to (display name and line below). */
  recipient?: { name: string; subtitle?: string | null; company?: string | null }
}

/** Props of the drawer view `MailComposer` (placement 'drawer'); other placements come later. */
export interface MailComposerProps {
  request: ComposerRequest
  onClose: () => void
  onDraftChange?: (draftId: string | null) => void
  onSaved?: (draftId: string) => void
}
