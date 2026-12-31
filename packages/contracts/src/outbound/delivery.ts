import { z } from 'zod'
import { OutboundDeliveryStateSchema } from './drafts'

/**
 * Delivery read model and human commands for one frozen outbound send.
 *
 * Core computes every availability flag. A command whose storage is not applied yet (migration
 * M2: `cancelled`, `cancelled_at`, `reconciliation_evidence`, one send per draft version) is
 * reported as `schema_pending`, never as a silent failure.
 */

/** Pending schema binding that unlocks cancel, reconciliation, retry-after-unknown and reopen. */
export const OUTBOUND_DELIVERY_SCHEMA_MIGRATION =
  'V20260919222000__outbound_send_cancel_reconciliation' as const

export const OutboundDeliveryErrorCodeSchema = z.enum([
  // Before provider contact: nothing reached the provider.
  'PREFLIGHT_FAILED',
  'OUTBOUND_BLOCKED',
  'SENDER_REAUTH_REQUIRED',
  'SENDER_NOT_PERMITTED',
  'ATTACHMENT_UNAVAILABLE',
  'REPLY_TARGET_UNAVAILABLE',
  'TRANSPORT_UNAVAILABLE',
  // Provider answered and did not accept the message.
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_INVALID_RECIPIENT',
  'PROVIDER_REJECTED',
  // Provider may have accepted the message: never retried automatically.
  'PROVIDER_SERVER_ERROR',
  'PROVIDER_OUTCOME_UNKNOWN',
  'LEASE_EXPIRED',
  // Human resolution.
  'RECONCILED_NOT_SENT',
  'MANUAL_RETRY_AFTER_UNKNOWN',
])
export type OutboundDeliveryErrorCode = z.infer<typeof OutboundDeliveryErrorCodeSchema>

export const OutboundCommandReasonSchema = z.enum([
  'schema_pending',
  'not_cancellable',
  'not_unknown',
  'not_retryable',
  'retry_limit_reached',
  'draft_changed',
  'not_reopenable',
])
export type OutboundCommandReason = z.infer<typeof OutboundCommandReasonSchema>

export interface OutboundCommandAvailability {
  available: boolean
  reason_code: OutboundCommandReason | null
}

export const OutboundReconciliationEvidenceSourceSchema = z.enum([
  'provider_sent_item',
  'provider_rejection',
  'human_investigation',
])

export const OutboundSendReconcileSchema = z
  .object({
    resolution: z.enum(['sent', 'not_sent']),
    evidence: z
      .object({
        source: OutboundReconciliationEvidenceSourceSchema,
        reference: z.string().trim().min(1).max(500),
        detail: z.string().trim().min(1).max(4000),
        observed_at: z.string().datetime({ offset: true }),
      })
      .strict(),
  })
  .strict()
export type OutboundSendReconcile = z.infer<typeof OutboundSendReconcileSchema>

export const OutboundSendRetrySchema = z
  .object({
    /** Required for `delivery_unknown`: the provider may already hold this message. */
    acknowledge_duplicate_risk: z.boolean().optional(),
  })
  .strict()
export type OutboundSendRetry = z.infer<typeof OutboundSendRetrySchema>

export const OutboundSendCommandSchema = z.object({}).strict()

export interface OutboundSendStatusRead {
  id: string
  draft_id: string | null
  draft_version: number | null
  state: z.infer<typeof OutboundDeliveryStateSchema>
  provider: string
  sender: { email: string; name: string | null } | null
  recipients: {
    to: Array<{ email: string; name: string | null }>
    cc: Array<{ email: string; name: string | null }>
    bcc: Array<{ email: string; name: string | null }>
  }
  subject: string
  attachments: Array<{ asset_id: string; version: number | null; filename: string | null }>
  created_at: string
  updated_at: string
  sent_at: string | null
  cancelled_at: string | null
  attempts: number
  next_retry_at: string | null
  /** Optional during a rolling Core publish; timing only, commands.cancel owns availability. */
  /** Minimum queued hold, not an estimated dispatch/delivery time. After remaining_ms=0,
   * the heartbeat may claim later; commands.cancel remains the sole cancel authority. */
  undo?: { hold_until: string | null; remaining_ms: number }
  server_time?: string
  retry_eligible: boolean
  provider_reference: string | null
  /** Authored human-readable notices from the accepted send, never raw provider payload. */
  warnings?: string[]
  /** Explicit true only while this accepted send is still handling its provider draft copy. */
  post_send_pending?: boolean
  error: {
    code: OutboundDeliveryErrorCode | string
    message: string
    retry_after_seconds: number | null
    http_status: number | null
  } | null
  /** A provider accepted an attempt after its lease had expired: evidence, not an automatic sent. */
  late_acceptance: { provider_reference: string | null; completed_at: string | null } | null
  reconciliation: Record<string, unknown> | null
  commands: {
    cancel: OutboundCommandAvailability
    reconcile: OutboundCommandAvailability
    retry: OutboundCommandAvailability & { duplicate_risk: boolean }
    reopen: OutboundCommandAvailability
  }
  binding: { schema: 'ready' | 'pending'; pending_migration: string | null }
}

export const OutboundCapabilityReasonSchema = z.enum([
  'outbound_unavailable',
  'contact_not_found',
  'contact_in_trash',
  'no_sender_account',
  'sender_reauth_required',
  'draft_not_editable',
  'attachment_not_ready',
  'attachment_unavailable',
])
export type OutboundCapabilityReason = z.infer<typeof OutboundCapabilityReasonSchema>

export const OutboundSenderStateSchema = z.enum([
  'ready',
  'reauth_required',
  'paused',
  'mail_disabled',
  'send_not_permitted',
  'no_address',
])

export interface OutboundCapabilitiesRead {
  can_compose: boolean
  compose_reason_code: OutboundCapabilityReason | null
  can_send: boolean
  send_reason_code: OutboundCapabilityReason | null
  senders: Array<{
    account_id: string
    provider: 'google' | 'microsoft'
    address: { email: string } | null
    label: string | null
    state: z.infer<typeof OutboundSenderStateSchema>
  }>
  draft: {
    id: string
    version: number
    state: 'draft' | 'discarded' | 'queued'
    attachments: Array<{
      asset_id: string
      version: number
      state: 'ready' | 'processing' | 'unavailable'
    }>
  } | null
  /** Whether queued sends are processed automatically here; measured from the heartbeat record. */
  delivery: {
    automatic: 'active' | 'inactive'
    reason_code: 'drain_not_enabled' | 'drain_failing' | 'no_recent_heartbeat' | null
    observed_at: string | null
  }
  commands: {
    cancel: OutboundCommandAvailability
    reconcile: OutboundCommandAvailability
    reopen: OutboundCommandAvailability
  }
  attachment_sources: Array<'dam' | 'upload'>
  binding: { schema: 'ready' | 'pending'; pending_migration: string | null }
}

export const OutboundCapabilitiesQuerySchema = z
  .object({
    contact_id: z.string().uuid().optional(),
    draft_id: z.string().uuid().optional(),
  })
  .strict()

export const OutboundAttachmentCandidatesQuerySchema = z
  .object({
    /** q is the FilePicker spelling; search remains a compatible alias. */
    q: z.string().trim().max(200).optional(),
    search: z.string().trim().max(200).optional(),
    type: z.enum(['all', 'images', 'pdf', 'documents', 'other']).optional(),
    scope: z.union([z.literal('recent'), z.string().regex(/^contact:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)]).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().regex(/^\d+$/).refine(value => Number.isSafeInteger(Number(value))).optional(),
  })
  .strict()
  .refine(value => value.q === undefined || value.search === undefined || value.q === value.search,
    { message: 'q and search must match when both are supplied' })

export type OutboundAttachmentCandidatesQuery = z.infer<typeof OutboundAttachmentCandidatesQuerySchema>

export interface OutboundAttachmentCandidate {
  asset_id: string
  version: number
  filename: string
  display_title: string
  created_at: string
  /** Present for scope=recent; based on actual owned draft/send attachment usage. */
  last_used_at?: string
  mime: string
  size_bytes: number | null
  state: 'ready' | 'processing' | 'unavailable'
  updated_at: string
}

export interface OutboundAttachmentCandidatesRead {
  items: OutboundAttachmentCandidate[]
  /** Exact count of the caller's own assets matching the search. */
  total: number
  next_cursor: string | null
}

export const OutboundDraftListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    contact_id: z.string().uuid().optional(),
    cursor: z.preprocess((value) => {
      if (typeof value !== 'string') return value
      try { return JSON.parse(value) } catch { return value }
    }, z.object({ updated_at: z.string().datetime({ offset: true }), id: z.string().uuid() }).strict()).optional(),
  })
  .strict()

/** Delivery states a person may still have to act on or wait for; `sent`/`cancelled` are final. */
export const OUTBOUND_OPEN_SEND_STATES = [
  'queued',
  'sending',
  'failed',
  'delivery_unknown',
  'blocked',
] as const

/**
 * `GET /api/outbound/send?contact_id=…`: the caller's sends drafted for one contact, newest first.
 * `states` narrows the list (comma separated); `total` is exact for that filter and `counts` holds
 * the exact number per state for the contact, so a page never hides how much it leaves out.
 */
export const OutboundSendListQuerySchema = z
  .object({
    limit: z.coerce.number().int().positive().max(200).optional(),
    contact_id: z.string().uuid().optional(),
    states: z
      .string()
      .trim()
      .transform((value) =>
        value
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      )
      .pipe(z.array(OutboundDeliveryStateSchema).min(1).max(OutboundDeliveryStateSchema.options.length))
      .optional(),
    cursor: z
      .string()
      .regex(/^\d{1,6}$/)
      .optional(),
  })
  .strict()
export type OutboundSendListQuery = z.infer<typeof OutboundSendListQuerySchema>

export interface OutboundSendListRead {
  items: OutboundSendStatusRead[]
  /** Exact number of sends for this contact matching `states` (all states when absent). */
  total: number
  /** Exact number of this contact's sends per state, independent of `states`. */
  counts: Record<z.infer<typeof OutboundDeliveryStateSchema>, number>
  next_cursor: string | null
}
