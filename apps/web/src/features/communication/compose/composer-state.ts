import type {
  OutboundAddress,
  OutboundAttachment,
  OutboundDraftChanges,
  OutboundSendIntent,
} from '@/lib/api/outbound'

export interface ComposerFields {
  source_account_id: string
  to: string
  cc: string
  bcc: string
  subject: string
  /** Plain alternative of the body; the only body for the legacy textarea and for emptiness checks. */
  body: string
  /**
   * HTML body from the rich editor (and the draft's stored `body_html`), inside Core's mail
   * allowlist. null = plain text only: the draft is saved exactly as before.
   */
  bodyHtml?: string | null
  reply_message_id: string | null
  thread_id: string | null
  attachments: OutboundAttachment[]
}

export function parseAddresses(value: string): OutboundAddress[] {
  return value
    .split(/[,;\n]/)
    .map((email) => email.trim())
    .filter(Boolean)
    .map((email) => ({ email }))
}

export function draftChanges(
  fields: ComposerFields,
  contactId: string | null
): OutboundDraftChanges {
  return {
    source_account_id: fields.source_account_id || null,
    to_addrs: parseAddresses(fields.to),
    cc_addrs: parseAddresses(fields.cc),
    bcc_addrs: parseAddresses(fields.bcc),
    subject: fields.subject,
    body_text: fields.body,
    body_html: fields.bodyHtml ?? null,
    reply_message_id: fields.reply_message_id,
    thread_id: fields.thread_id,
    proposal_source_revision_id: null,
    contact_id: contactId,
    attachments: fields.attachments,
  }
}

export function sendIntent(
  existing: OutboundSendIntent | null,
  draftId: string,
  draftVersion: number,
  newRequestId: () => string
): OutboundSendIntent {
  if (existing?.draft_id === draftId && existing.draft_version === draftVersion) return existing
  return { draft_id: draftId, draft_version: draftVersion, request_id: newRequestId() }
}

/** "Re: " once, whatever prefix the original already carries (Re:, RE:, AW:, Aw:). */
export function replySubject(subject: string | null | undefined): string {
  const trimmed = (subject ?? '').trim()
  if (!trimmed) return ''
  return /^(re|aw)\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`
}

export function sameAttachment(a: OutboundAttachment, b: OutboundAttachment): boolean {
  return a.asset_id === b.asset_id && a.version === b.version
}

/** Core error codes the composer explains itself; anything else shows Core's message. */
const KNOWN_COMMAND_ERRORS = new Set([
  'DRAFT_INCOMPLETE',
  'DRAFT_VERSION_CONFLICT',
  'SENDER_NOT_PERMITTED',
  'SENDER_RECONNECT_REQUIRED',
  'DEFAULT_MAIL_ACCOUNT_REQUIRED',
  'ATTACHMENT_UNAVAILABLE',
  'REPLY_INVALID',
  'REPLY_ACCOUNT_MISMATCH',
  'REQUEST_ID_REUSED',
  'CANCEL_NOT_AVAILABLE',
  'SEND_NOT_CANCELLABLE',
  'RECONCILIATION_NOT_AVAILABLE',
  'RETRY_NOT_AVAILABLE',
  'REOPEN_NOT_AVAILABLE',
  'SEND_NOT_RETRYABLE',
  'SEND_NOT_REOPENABLE',
  'SEND_NOT_UNKNOWN',
  'DUPLICATE_RISK_NOT_ACKNOWLEDGED',
  'RECONCILIATION_EVIDENCE_INVALID',
])

export function commandErrorKey(code: string | null | undefined): string | null {
  return code && KNOWN_COMMAND_ERRORS.has(code) ? `commandError.${code}` : null
}

const KNOWN_DELIVERY_ERRORS = new Set([
  'PREFLIGHT_FAILED',
  'SENDER_REAUTH_REQUIRED',
  'SENDER_NOT_PERMITTED',
  'ATTACHMENT_UNAVAILABLE',
  'REPLY_TARGET_UNAVAILABLE',
  'TRANSPORT_UNAVAILABLE',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_INVALID_RECIPIENT',
  'PROVIDER_REJECTED',
  'PROVIDER_SERVER_ERROR',
  'PROVIDER_OUTCOME_UNKNOWN',
  'LEASE_EXPIRED',
  'RECONCILED_NOT_SENT',
  'MANUAL_RETRY_AFTER_UNKNOWN',
])

export function deliveryErrorKey(code: string | null | undefined): string {
  return code && KNOWN_DELIVERY_ERRORS.has(code) ? `deliveryError.${code}` : 'deliveryError.unknown'
}

export type ReconcileResolution = 'sent' | 'not_sent'
export type ReconcileSource = 'provider_sent_item' | 'provider_rejection' | 'human_investigation'

/** Evidence that can support each decision; Core rejects the contradictory pairs too. */
export function evidenceSourcesFor(resolution: ReconcileResolution): ReconcileSource[] {
  return resolution === 'sent'
    ? ['provider_sent_item', 'human_investigation']
    : ['provider_rejection', 'human_investigation']
}

/** `datetime-local` value (local wall clock) for a moment, and back to an ISO instant. */
export function toLocalInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

export function fromLocalInput(value: string): string | null {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}
