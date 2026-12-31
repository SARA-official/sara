import { z } from 'zod'

export const OutboundAddressSchema = z
  .object({
    name: z.string().max(200).nullable().optional(),
    email: z.string().email().max(320),
  })
  .strict()

export const OutboundAttachmentSchema = z
  .object({
    asset_id: z.string().uuid(),
    version: z.number().int().positive(),
    filename: z.string().max(255).optional(),
  })
  .strict()

/** Prepared choices are immutable, version-bound suggestions, never draft receipt data. */
export const DecisionAlternativeSchema = z.object({
  label: z.string().min(1).max(40), subject: z.string().min(1).max(998), body_text: z.string().min(1),
}).strict()
export const DecisionOptionSetSchema = z.object({
  id: z.string().uuid(), target_type: z.literal('outbound_draft'), target_id: z.string().uuid(),
  target_version: z.number().int().positive(),
  alternatives: z.array(DecisionAlternativeSchema).max(2),
  rejection_reasons: z.array(z.string().min(1).max(60)).max(3),
  producer: z.enum(['chat', 'background']), prompt_id: z.string(), trace_id: z.string().uuid().nullable(),
  model: z.string(), created_at: z.string(),
}).strict()
export const DecisionReasonChipSchema = z.object({
  source: z.enum(['standard', 'sara']), key: z.string().min(1), text: z.string().min(1).max(60),
}).strict()
export const DecisionChoiceSchema = z.object({
  choice: z.enum(['accepted_as_is', 'alternative', 'rejected']),
  option_set_id: z.string().uuid().nullable().optional(),
  alternative_index: z.number().int().min(0).max(1).nullable().optional(),
  alternative_label: z.string().max(40).nullable().optional(),
  reason_chips: z.array(DecisionReasonChipSchema).max(5).default([]),
}).strict()
export const DECISION_STANDARD_REASONS = {
  de: { not_needed: 'Nicht mehr nötig', redundant: 'Redundant' },
  en: { not_needed: 'No longer needed', redundant: 'Redundant' },
} as const
export type DecisionAlternative = z.infer<typeof DecisionAlternativeSchema>
export type DecisionOptionSet = z.infer<typeof DecisionOptionSetSchema>
export type DecisionReasonChip = z.infer<typeof DecisionReasonChipSchema>
export type DecisionChoice = z.infer<typeof DecisionChoiceSchema>

export const OutboundDraftContentSchema = z
  .object({
    source_account_id: z.string().uuid().nullable(),
    to_addrs: z.array(OutboundAddressSchema).max(100),
    cc_addrs: z.array(OutboundAddressSchema).max(100),
    bcc_addrs: z.array(OutboundAddressSchema).max(100),
    subject: z.string().max(998),
    body_text: z.string().nullable(),
    body_html: z.string().nullable(),
    reply_message_id: z.string().uuid().nullable(),
    forward_message_id: z.string().uuid().nullable().optional(),
    thread_id: z.string().uuid().nullable(),
    proposal_source_revision_id: z.string().uuid().nullable(),
    contact_id: z.string().uuid().nullable(),
    attachments: z.array(OutboundAttachmentSchema).max(25),
  })
  .strict()

export const OutboundDraftCreateSchema = OutboundDraftContentSchema.partial()
  .extend({
    request_id: z.string().uuid(),
  })
  .strict()

export const OutboundDraftPatchSchema = OutboundDraftContentSchema.partial()
  .extend({
    expected_version: z.number().int().positive().optional(),
    version: z.number().int().positive().optional(),
    request_id: z.string().uuid(),
    option_set_id: z.string().uuid().optional(),
    alternative_index: z.number().int().min(0).max(1).optional(),
  })
  .strict().superRefine((value, context) => {
    if (!value.expected_version && !value.version || value.expected_version && value.version && value.expected_version !== value.version)
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'One matching draft version is required' })
    if (value.option_set_id !== undefined || value.alternative_index !== undefined) {
      if (!value.option_set_id || value.alternative_index === undefined
        || Object.keys(value).some(key => !['request_id', 'expected_version', 'version', 'option_set_id', 'alternative_index'].includes(key)))
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'Choose a stored alternative without client content' })
    } else if (value.version !== undefined || !value.expected_version) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Use expected_version for content edits' })
    }
  }).transform(({ version, ...value }) => ({ ...value, expected_version: value.expected_version ?? version! }))

export const OutboundDraftDiscardSchema = z
  .object({
    expected_version: z.number().int().positive(),
    request_id: z.string().uuid(),
  })
  .strict()

export const OutboundDraftSendSchema = OutboundDraftDiscardSchema

export type OutboundDraftContent = z.infer<typeof OutboundDraftContentSchema>
export type OutboundDraftCreate = z.infer<typeof OutboundDraftCreateSchema>
export type OutboundDraftPatch = z.infer<typeof OutboundDraftPatchSchema>

export const OutboundDeliveryStateSchema = z.enum([
  'queued',
  'sending',
  'sent',
  'failed',
  'delivery_unknown',
  'blocked',
  // Stored only once migration M2 adds the enum value; Core refuses cancel until then.
  'cancelled',
])

export const OutboundAttemptContractSchema = z
  .object({
    attempt_id: z.string().regex(/^[0-9a-f]{64}$/),
    lease_until: z.string().datetime().nullable(),
    state: OutboundDeliveryStateSchema,
  })
  .strict()

// Retry policy, decided 2026-09-19 (owner decision D6, confirmed by the dev orchestrator):
// confirmed pre-acceptance failures are retried automatically at most three times, after 5, 15
// and 45 minutes; one frozen send gets at most ten provider attempts in total, human retries
// included. Ambiguous acceptance always enters delivery_unknown for explicit human
// reconciliation and never receives an automatic retry. Core: `services/outbound/delivery/retryPolicy.ts`.
export const OutboundRetryPolicyProposal = {
  max_attempts: 3,
  delays_seconds: [300, 900, 2700],
  max_total_attempts: 10,
  owner_status: 'decided',
  decided_on: '2026-09-19',
} as const

/** Authorship comes from server-written receipts, never a client/model declaration. */
export interface OutboundDraftProvenance {
  author: 'user' | 'sara' | 'unknown'
  created_by: 'user' | 'sara' | 'unknown'
  reason: string | null
  version: number
  authored_version: number | null
  authored_at: string | null
}
export interface OutboundDraftVersionRead {
  version: number
  author: OutboundDraftProvenance['author']
  reason: string | null
  created_at: string
  draft: OutboundDraftContent & { id: string; version: number; state: 'draft' | 'discarded' | 'queued' }
}
export interface OutboundDraftVersionsRead {
  items: OutboundDraftVersionRead[]
  total: number
  next_cursor: string | null
  current_version: number
  coverage: 'stored_create_patch_receipts'
}
