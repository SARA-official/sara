import { z } from 'zod'
import {
  inboundEmailExpertIntakeValuesSchema,
  inboundEmailExpertRatingValuesSchema,
  inboundEmailExpertTopicValuesSchema,
} from './inbound-email-expert-settings'

/**
 * Contract for the canonical inbound email rating surface.
 *
 * Specified in `docs/email-inbound/specs/ui/inbound-email-rating.md` (§7 data contract).
 * These endpoints are a presentation layer over the existing gate services: they merge the
 * intake check, the topic match and the rating server-side, resolve ids to display names, and
 * report absence explicitly. They must never recompute a decision.
 *
 * Vocabulary rule from the spec: the product word is **rating**, never "ranking", and the
 * internal lane names never cross this boundary. Every field below is already translated.
 */

export const INBOUND_EMAIL_API_BASE = '/api/users/settings/inbound-email' as const

export const INBOUND_EMAIL_SUMMARY_SCHEMA = 'sara.inbound-email-summary.v1' as const
export const INBOUND_EMAIL_MESSAGES_SCHEMA = 'sara.inbound-email-messages.v1' as const
export const INBOUND_EMAIL_MESSAGE_DETAIL_SCHEMA = 'sara.inbound-email-message-detail.v1' as const
export const INBOUND_EMAIL_RULES_SCHEMA = 'sara.inbound-email-rules.v1' as const
export const INBOUND_EMAIL_RULES_MUTATION_SCHEMA = 'sara.inbound-email-rules-mutation.v1' as const
export const INBOUND_EMAIL_SIMULATION_SCHEMA = 'sara.inbound-email-simulation.v1' as const

/* ------------------------------------------------------------------------------------------- *
 * Shared vocabulary
 * ------------------------------------------------------------------------------------------- */

/**
 * One verdict per message. Maps from `email_qualification.gate_decision`:
 * keep_high/keep_normal/keep_low -> accepted (with confidence), drop -> blocked,
 * quarantine -> held_back, review_fallback -> needs_review. A message with no qualification row
 * is `unrated`, never silently defaulted to one of the others.
 */
export const INBOUND_EMAIL_VERDICTS = [
  'accepted',
  'blocked',
  'held_back',
  'needs_review',
  'unrated',
] as const
export const inboundEmailVerdictSchema = z.enum(INBOUND_EMAIL_VERDICTS)
export type InboundEmailVerdict = z.infer<typeof inboundEmailVerdictSchema>

export const INBOUND_EMAIL_CONFIDENCES = ['high', 'normal', 'low'] as const
export const inboundEmailConfidenceSchema = z.enum(INBOUND_EMAIL_CONFIDENCES)
export type InboundEmailConfidence = z.infer<typeof inboundEmailConfidenceSchema>

/** `importance_band` / `urgency_band` as stored by the rating stage. */
export const INBOUND_EMAIL_BANDS = ['high', 'normal', 'low'] as const
export const inboundEmailBandSchema = z.enum(INBOUND_EMAIL_BANDS)
export type InboundEmailBand = z.infer<typeof inboundEmailBandSchema>

/** Sender trust, translated from `trust_status`. */
export const INBOUND_EMAIL_TRUST_LEVELS = ['trusted', 'mixed', 'untrusted', 'unknown'] as const
export const inboundEmailTrustLevelSchema = z.enum(INBOUND_EMAIL_TRUST_LEVELS)
export type InboundEmailTrustLevel = z.infer<typeof inboundEmailTrustLevelSchema>

/**
 * Why a block is absent. Absence is always carried by one of these codes plus a `null` payload —
 * never by an omitted key, and never by falling back to a neighbouring stage's values.
 * This is D4 invariant 2 expressed at the API boundary.
 */
export const INBOUND_EMAIL_ABSENCE_REASONS = [
  /** No row exists for this stage at all. */
  'not_processed',
  /** A row exists but the stage did not complete (`decision_status`/`semantic_status` != complete). */
  'incomplete',
  /** The stage deliberately did not run for this message. */
  'skipped',
  /** The stage was enabled but its dependency was unavailable. */
  'unavailable',
  /** The stage is switched off in the user's rules. */
  'disabled',
  /** The stage recorded an error. */
  'failed',
] as const
export const inboundEmailAbsenceReasonSchema = z.enum(INBOUND_EMAIL_ABSENCE_REASONS)
export type InboundEmailAbsenceReason = z.infer<typeof inboundEmailAbsenceReasonSchema>

export const inboundEmailAbsenceSchema = z
  .object({
    reason: inboundEmailAbsenceReasonSchema,
    /** Raw status the reason was derived from, for the advanced disclosure. Never display text. */
    source_status: z.string().nullable(),
  })
  .strict()
export type InboundEmailAbsence = z.infer<typeof inboundEmailAbsenceSchema>

export const inboundEmailSenderSchema = z
  .object({
    address: z.string().nullable(),
    /** Display name from the message header or a resolved contact; never invented. */
    name: z.string().nullable(),
  })
  .strict()
export type InboundEmailSender = z.infer<typeof inboundEmailSenderSchema>

/** An id already resolved to its display name by the server (§7: the client never maps ids). */
export const inboundEmailNamedRefSchema = z.object({ id: z.string(), name: z.string() }).strict()
export type InboundEmailNamedRef = z.infer<typeof inboundEmailNamedRefSchema>

/**
 * A named factor behind a score — `reason_codes_json`, `trust_components_json` and
 * `relevance_components_json` are rendered as these, never as raw JSON.
 */
export const inboundEmailFactorSchema = z
  .object({
    /** Stable machine code; the client maps it to a message key. */
    code: z.string(),
    /** Signed contribution where the stored component carries one, else null. */
    value: z.number().nullable(),
  })
  .strict()
export type InboundEmailFactor = z.infer<typeof inboundEmailFactorSchema>

export const INBOUND_EMAIL_WINDOWS = ['7d', '30d', '90d'] as const
export const inboundEmailWindowSchema = z.enum(INBOUND_EMAIL_WINDOWS)
export type InboundEmailWindow = z.infer<typeof inboundEmailWindowSchema>

export const inboundEmailResolvedWindowSchema = z
  .object({
    key: inboundEmailWindowSchema,
    from: z.string(),
    to: z.string(),
  })
  .strict()
export type InboundEmailResolvedWindow = z.infer<typeof inboundEmailResolvedWindowSchema>

/* ------------------------------------------------------------------------------------------- *
 * GET /summary
 * ------------------------------------------------------------------------------------------- */

export const inboundEmailSummaryQuerySchema = z
  .object({ window: inboundEmailWindowSchema.default('7d') })
  .strict()
export type InboundEmailSummaryQuery = z.infer<typeof inboundEmailSummaryQuerySchema>

/** Fixed product order; configuration state is independent of worker liveness. */
export const INBOUND_EMAIL_PART_IDS = [
  'security', 'intake', 'sender_visibility', 'topic', 'rating', 'intent', 'classification',
] as const
export const inboundEmailPartSchema = z.object({
  id: z.enum(INBOUND_EMAIL_PART_IDS),
  state: z.enum(['on', 'off', 'unknown']),
  cost_kind: z.enum(['no_provider_call', 'usage_based', 'unknown']),
  settings_href: z.string().startsWith('/').refine((href) => !href.startsWith('//')).nullable(),
  configuration: z.enum([
    'available', 'with_sender_visibility', 'with_classification', 'with_intent_provider',
  ]),
}).strict()
export type InboundEmailPart = z.infer<typeof inboundEmailPartSchema>

export const inboundEmailSummarySchema = z
  .object({
    schema: z.literal(INBOUND_EMAIL_SUMMARY_SCHEMA),
    /** Optional during rollout; when present, every part appears once in product order. */
    parts: z.array(inboundEmailPartSchema).length(INBOUND_EMAIL_PART_IDS.length)
      .refine((parts) => parts.every((part, index) => part.id === INBOUND_EMAIL_PART_IDS[index]), {
        message: 'Include all inbound email parts in product order',
      }).optional(),
    window: inboundEmailResolvedWindowSchema,
    /** Messages received in the window, regardless of how far they got. */
    total: z.number().int().nonnegative(),
    counts: z
      .object({
        accepted: z.number().int().nonnegative(),
        blocked: z.number().int().nonnegative(),
        held_back: z.number().int().nonnegative(),
        needs_review: z.number().int().nonnegative(),
        unrated: z.number().int().nonnegative(),
      })
      .strict(),
    /**
     * Drives the empty state: a user with no connected mailbox gets the empty state with a route
     * to integrations, not an error (§8).
     */
    mailbox: z
      .object({
        connected: z.boolean(),
        count: z.number().int().nonnegative(),
      })
      .strict(),
    generated_at: z.string(),
  })
  .strict()
export type InboundEmailSummary = z.infer<typeof inboundEmailSummarySchema>

/* ------------------------------------------------------------------------------------------- *
 * GET /messages
 * ------------------------------------------------------------------------------------------- */

export const INBOUND_EMAIL_MESSAGES_MAX_LIMIT = 100
export const INBOUND_EMAIL_MESSAGES_DEFAULT_LIMIT = 25

export const inboundEmailMessagesQuerySchema = z
  .object({
    window: inboundEmailWindowSchema.default('7d'),
    /** Filter set by the counts in the summary block. */
    verdict: inboundEmailVerdictSchema.optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(INBOUND_EMAIL_MESSAGES_MAX_LIMIT)
      .default(INBOUND_EMAIL_MESSAGES_DEFAULT_LIMIT),
    /** Opaque keyset cursor returned by the previous page. */
    cursor: z.string().min(1).optional(),
  })
  .strict()
export type InboundEmailMessagesQuery = z.infer<typeof inboundEmailMessagesQuerySchema>

/** The rating as carried by the list row. Present only when the rating stage completed. */
export const inboundEmailListRatingSchema = z
  .object({
    importance: inboundEmailBandSchema.nullable(),
    urgency: inboundEmailBandSchema.nullable(),
    handled_by: inboundEmailNamedRefSchema.nullable(),
  })
  .strict()
export type InboundEmailListRating = z.infer<typeof inboundEmailListRatingSchema>

/** Stored judgment projection; unknown is explicit when start/admission history is unavailable. */
export const inboundEmailIntentSchema = z.object({
  status: z.enum(['complete', 'unclear', 'unavailable', 'not_eligible', 'not_started', 'discarded', 'unknown']),
  intent: z.enum(['wants_to_buy_from_us', 'wants_to_sell_to_us', 'spam', 'automated', 'newsletter', 'payment', 'other']).nullable(),
  probability: z.number().finite().min(0).max(1).nullable(),
  excerpt_chars: z.number().int().nonnegative().nullable(),
  excerpt_incomplete: z.boolean().nullable(),
  kind: z.enum(['customer_inquiry', 'existing_business', 'partner_or_peer', 'vendor_pitch',
    'scam_phishing', 'newsletter_marketing', 'automated', 'personal_other', 'payment_or_invoice']).nullable().optional(),
  deal_direction: z.enum(['owner_gets_paid', 'owner_would_pay', 'no_deal', 'fraud']).nullable().optional(),
  is_inquiry: z.boolean().nullable().optional(),
  inquiry_confidence: z.number().finite().min(0).max(1).nullable().optional(),
}).strict()
export type InboundEmailIntent = z.infer<typeof inboundEmailIntentSchema>

export const inboundEmailListItemSchema = z
  .object({
    id: z.string(),
    received_at: z.string().nullable(),
    sender: inboundEmailSenderSchema,
    subject: z.string().nullable(),
    verdict: inboundEmailVerdictSchema,
    confidence: inboundEmailConfidenceSchema.nullable(),
    /** Null whenever the rating stage produced nothing; then `rating_absence` says why. */
    rating: inboundEmailListRatingSchema.nullable(),
    rating_absence: inboundEmailAbsenceSchema.nullable(),
    /** Optional only for rollout compatibility; no inferred pre-feature timestamps. */
    intent: inboundEmailIntentSchema.optional(),
  })
  .strict()
export type InboundEmailListItem = z.infer<typeof inboundEmailListItemSchema>

export const inboundEmailMessagesSchema = z
  .object({
    schema: z.literal(INBOUND_EMAIL_MESSAGES_SCHEMA),
    window: inboundEmailResolvedWindowSchema,
    items: z.array(inboundEmailListItemSchema),
    next_cursor: z.string().nullable(),
    mailbox: z
      .object({
        connected: z.boolean(),
        count: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict()
export type InboundEmailMessages = z.infer<typeof inboundEmailMessagesSchema>

/* ------------------------------------------------------------------------------------------- *
 * GET /messages/:id
 * ------------------------------------------------------------------------------------------- */

export const INBOUND_EMAIL_AUTH_RESULTS = ['verified', 'partial', 'failed', 'unknown'] as const
export const inboundEmailAuthResultSchema = z.enum(INBOUND_EMAIL_AUTH_RESULTS)
export type InboundEmailAuthResult = z.infer<typeof inboundEmailAuthResultSchema>

/** Step 2 of the explanation view: the security check, in plain facts. */
export const inboundEmailSecurityBlockSchema = z
  .object({
    /** `email_message.spam_state` reached its terminal value. */
    checked: z.boolean(),
    score: z.number().nullable(),
    action: z.string().nullable(),
    authentication: z
      .object({
        result: inboundEmailAuthResultSchema,
        /** Per-mechanism outcomes (spf/dkim/dmarc) as stored in `auth_summary_json`. */
        mechanisms: z.array(z.object({ name: z.string(), result: z.string() }).strict()),
      })
      .strict(),
  })
  .strict()
export type InboundEmailSecurityBlock = z.infer<typeof inboundEmailSecurityBlockSchema>

/** Step 3: the intake check. */
export const inboundEmailIntakeBlockSchema = z
  .object({
    verdict: inboundEmailVerdictSchema,
    confidence: inboundEmailConfidenceSchema.nullable(),
    trust: z
      .object({
        level: inboundEmailTrustLevelSchema,
        score: z.number().nullable(),
        factors: z.array(inboundEmailFactorSchema),
      })
      .strict(),
    relevance: z
      .object({
        score: z.number().nullable(),
        factors: z.array(inboundEmailFactorSchema),
      })
      .strict(),
    /** `reason_codes_json`, already flattened to codes. */
    reasons: z.array(z.string()),
    processed_at: z.string().nullable(),
  })
  .strict()
export type InboundEmailIntakeBlock = z.infer<typeof inboundEmailIntakeBlockSchema>

/** Step 4: the topic match. */
export const inboundEmailTopicBlockSchema = z
  .object({
    best_match: inboundEmailNamedRefSchema.nullable(),
    /** Similarity of the best match, as stored. Not rescaled. */
    score: z.number().nullable(),
    /** Runner-up matches, already name-resolved, best first. */
    candidates: z.array(
      z.object({ hat: inboundEmailNamedRefSchema, score: z.number().nullable() }).strict()
    ),
    /** `route_decision`, kept machine-shaped; the client maps it to a message key. */
    route_decision: z.string().nullable(),
    processed_at: z.string().nullable(),
  })
  .strict()
export type InboundEmailTopicBlock = z.infer<typeof inboundEmailTopicBlockSchema>

/** Step 5: the rating, including the autonomy suggestion. */
export const inboundEmailRatingBlockSchema = z
  .object({
    importance: z
      .object({ band: inboundEmailBandSchema.nullable(), score: z.number().nullable() })
      .strict(),
    urgency: z
      .object({ band: inboundEmailBandSchema.nullable(), score: z.number().nullable() })
      .strict(),
    handled_by: inboundEmailNamedRefSchema.nullable(),
    handled_by_score: z.number().nullable(),
    /**
     * Present only when the rating stage recorded a suggestion. `status` is
     * `email_lane_d_result.takeover_status`; `suggested` is the only status that offers an action.
     */
    takeover: z
      .object({
        status: z.enum(['none', 'suggested', 'deferred', 'unavailable']),
        confidence: z.number().nullable(),
        /** Recommended agent, already name-resolved. */
        agent: inboundEmailNamedRefSchema.nullable(),
        reasons: z.array(z.string()),
      })
      .strict()
      .nullable(),
    processed_at: z.string().nullable(),
  })
  .strict()
export type InboundEmailRatingBlock = z.infer<typeof inboundEmailRatingBlockSchema>

/**
 * Step 6: the advanced disclosure. Complete when opened — the effective values, the configuration
 * identity and the timings. Values are carried as recorded; the client renders them as key/value
 * without inventing labels.
 *
 * **`effective_values` are the mailbox owner's values as they stand now, which are not necessarily
 * the ones that produced this outcome.** Settings are stored per user, not per `config_hash`, so
 * once someone changes a rule the values that decided an older message are gone. Rather than
 * present current thresholds as the inputs to a historical verdict, each stage reports
 * `matches_current`, and the UI must say so when a stage's answer is `false`. This is the same
 * rule the rest of this contract follows: a value that cannot be recovered is declared missing,
 * never substituted.
 */
export const inboundEmailAdvancedBlockSchema = z
  .object({
    effective_values: z
      .object({
        blocking: z.record(z.string(), z.unknown()),
        importance: z.record(z.string(), z.unknown()),
        relevance: z.record(z.string(), z.unknown()),
        routing: z.record(z.string(), z.unknown()),
        autonomy: z.record(z.string(), z.unknown()),
        lean: z.record(z.string(), z.unknown()),
        read_only: z.record(z.string(), z.unknown()),
      })
      .strict(),
    /** Configuration identity per stage as stamped on the stored rows. */
    configuration: z.array(
      z
        .object({
          stage: z.enum(['intake', 'topic', 'rating']),
          config_hash: z.string().nullable(),
          config_version: z.string().nullable(),
          lane_version: z.string().nullable(),
          /**
           * Whether this stage's stored configuration is still the mailbox owner's current one.
           * `false` means `effective_values` describes today's rules and not the ones that
           * produced this stage's result. `null` when the stage stamped no hash, so the question
           * has no answer — which is not the same as "yes".
           */
          matches_current: z.boolean().nullable(),
        })
        .strict()
    ),
    timestamps: z
      .object({
        received_at: z.string().nullable(),
        intake_processed_at: z.string().nullable(),
        topic_processed_at: z.string().nullable(),
        rating_processed_at: z.string().nullable(),
      })
      .strict(),
  })
  .strict()
export type InboundEmailAdvancedBlock = z.infer<typeof inboundEmailAdvancedBlockSchema>

export const inboundEmailMessageDetailSchema = z
  .object({
    schema: z.literal(INBOUND_EMAIL_MESSAGE_DETAIL_SCHEMA),
    message: z
      .object({
        id: z.string(),
        received_at: z.string().nullable(),
        sender: inboundEmailSenderSchema,
        subject: z.string().nullable(),
        /** Short excerpt only. This surface explains decisions; it is not a mail reader. */
        excerpt: z.string().nullable(),
      })
      .strict(),
    verdict: inboundEmailVerdictSchema,
    confidence: inboundEmailConfidenceSchema.nullable(),
    security: inboundEmailSecurityBlockSchema,
    intake: inboundEmailIntakeBlockSchema.nullable(),
    intake_absence: inboundEmailAbsenceSchema.nullable(),
    topic: inboundEmailTopicBlockSchema.nullable(),
    topic_absence: inboundEmailAbsenceSchema.nullable(),
    rating: inboundEmailRatingBlockSchema.nullable(),
    rating_absence: inboundEmailAbsenceSchema.nullable(),
    advanced: inboundEmailAdvancedBlockSchema,
  })
  .strict()
export type InboundEmailMessageDetail = z.infer<typeof inboundEmailMessageDetailSchema>

/* ------------------------------------------------------------------------------------------- *
 * Rules
 * ------------------------------------------------------------------------------------------- *
 *
 * The five questions of §6.2 plus the leaning control, grouped exactly as the UI asks them.
 * Grouping is the whole point: it is what lets the server reject a write to an operational key
 * that this surface deliberately does not expose.
 *
 * Deviation from a literal reading of §7, recorded deliberately: the server reports *values*
 * only, and the frontend's `scales.ts` derives the matched position or `custom`. §6.1 requires
 * the position tuples to live in exactly one module; having the server also know them would be
 * a second copy that can drift. The endpoint therefore carries `values` + `defaults`, and the
 * named-scale vocabulary stays where the spec put it.
 */

export const inboundEmailBlockingValuesSchema = z
  .object({
    trust_drop_threshold: z.number(),
    trust_quarantine_threshold: z.number(),
    rspamd_score_multiplier: z.number(),
    rspamd_soft_reject_penalty: z.number(),
    rspamd_add_header_penalty: z.number(),
    rspamd_reject_penalty: z.number(),
  })
  .strict()
export type InboundEmailBlockingValues = z.infer<typeof inboundEmailBlockingValuesSchema>

export const inboundEmailImportanceValuesSchema = z
  .object({
    relevance_keep_high_threshold: z.number(),
    relevance_keep_normal_threshold: z.number(),
  })
  .strict()
export type InboundEmailImportanceValues = z.infer<typeof inboundEmailImportanceValuesSchema>

export const inboundEmailRelevanceValuesSchema = z
  .object({
    reply_thread_relevance_bonus: z.number(),
    known_correspondent_trust_bonus: z.number(),
  })
  .strict()
export type InboundEmailRelevanceValues = z.infer<typeof inboundEmailRelevanceValuesSchema>

export const inboundEmailRoutingValuesSchema = z
  .object({
    route_priority_threshold: z.number(),
    route_normal_threshold: z.number(),
    route_hold_threshold: z.number(),
  })
  .strict()
export type InboundEmailRoutingValues = z.infer<typeof inboundEmailRoutingValuesSchema>

export const inboundEmailAutonomyValuesSchema = z
  .object({
    ai_takeover_enabled: z.boolean(),
    ai_takeover_min_confidence: z.number(),
  })
  .strict()
export type InboundEmailAutonomyValues = z.infer<typeof inboundEmailAutonomyValuesSchema>

export const inboundEmailLeanValuesSchema = z
  .object({
    lane_a_trust_weight: z.number(),
    lane_a_relevance_weight: z.number(),
    lane_b_semantic_weight: z.number(),
    relationship_weight: z.number(),
    sent_volume_weight: z.number(),
    thread_reciprocity_weight: z.number(),
  })
  .strict()
export type InboundEmailLeanValues = z.infer<typeof inboundEmailLeanValuesSchema>

export const inboundEmailRuleGroupsSchema = z
  .object({
    blocking: inboundEmailBlockingValuesSchema,
    importance: inboundEmailImportanceValuesSchema,
    relevance: inboundEmailRelevanceValuesSchema,
    routing: inboundEmailRoutingValuesSchema,
    autonomy: inboundEmailAutonomyValuesSchema,
    lean: inboundEmailLeanValuesSchema,
  })
  .strict()
export type InboundEmailRuleGroups = z.infer<typeof inboundEmailRuleGroupsSchema>

export const INBOUND_EMAIL_RULE_GROUP_IDS = [
  'blocking',
  'importance',
  'relevance',
  'routing',
  'autonomy',
  'lean',
] as const
export type InboundEmailRuleGroupId = (typeof INBOUND_EMAIL_RULE_GROUP_IDS)[number]

export const inboundEmailRulesSchema = z
  .object({
    schema: z.literal(INBOUND_EMAIL_RULES_SCHEMA),
    /** Effective values in force for this user right now. */
    values: inboundEmailRuleGroupsSchema,
    /** Shipped defaults, verbatim from each service's normalizeSettings. */
    defaults: inboundEmailRuleGroupsSchema,
    /**
     * Operational values this surface shows but never offers to change (§6.2, read-only list).
     * Rendered in the advanced disclosure as key/value, with no invented label.
     */
    read_only: z.record(z.string(), z.unknown()),
    /** Configuration identity, so the advanced disclosure can show what a save would change. */
    configuration: z.array(
      z
        .object({
          stage: z.enum(['intake', 'topic', 'rating']),
          config_hash: z.string(),
          config_version: z.string(),
        })
        .strict()
    ),
    /**
     * How many already-processed messages a save would re-rate (§6.3). Null when the count is
     * not available — the UI must then state that history will be re-rated without a number,
     * and must never show zero in its place.
     */
    rerate_estimate: z.number().int().nonnegative().nullable(),
    /** True when the mailbox owner has no connected mailbox; drives the empty state. */
    mailbox: z.object({ connected: z.boolean(), count: z.number().int().nonnegative() }).strict(),
  })
  .strict()
export type InboundEmailRules = z.infer<typeof inboundEmailRulesSchema>

/**
 * PATCH body. Partial per group; unknown keys are rejected rather than ignored, which is what
 * keeps the read-only operational keys unwritable through this surface.
 */
export const inboundEmailRulesPatchSchema = z
  .object({
    blocking: inboundEmailBlockingValuesSchema.partial().optional(),
    importance: inboundEmailImportanceValuesSchema.partial().optional(),
    relevance: inboundEmailRelevanceValuesSchema.partial().optional(),
    routing: inboundEmailRoutingValuesSchema.partial().optional(),
    autonomy: inboundEmailAutonomyValuesSchema.partial().optional(),
    lean: inboundEmailLeanValuesSchema.partial().optional(),
  })
  .strict()
export type InboundEmailRulesPatch = z.infer<typeof inboundEmailRulesPatchSchema>

/* ------------------------------------------------------------------------------------------- *
 * POST /rules/simulate
 * ------------------------------------------------------------------------------------------- */

export const INBOUND_EMAIL_SIMULATE_MAX_SAMPLE = 50
export const INBOUND_EMAIL_SIMULATE_DEFAULT_SAMPLE = 20

export const inboundEmailSimulationDraftSettingsSchema = z
  .object({
    intake: inboundEmailExpertIntakeValuesSchema.partial().strict().optional(),
    topic: inboundEmailExpertTopicValuesSchema
      .omit({ assigned_cluster_bonus: true, high_similarity_cluster_bonus: true })
      .partial()
      .strict()
      .optional(),
    rating: inboundEmailExpertRatingValuesSchema.partial().strict().optional(),
  })
  .strict()
  .refine(
    (draft) => Object.values(draft).some((lane) => lane && Object.keys(lane).length > 0),
    'At least one changed draft setting is required'
  )
export type InboundEmailSimulationDraftSettings = z.infer<
  typeof inboundEmailSimulationDraftSettingsSchema
>

export const inboundEmailSimulateRequestSchema = z
  .object({
    /** Legacy Rules caller. Mutually exclusive with `draft_settings`. */
    rules: inboundEmailRulesPatchSchema.optional(),
    /** Complete Expert-mode draft, still normalized by each canonical lane owner. */
    draft_settings: inboundEmailSimulationDraftSettingsSchema.optional(),
    window: inboundEmailWindowSchema.default('7d'),
    sample_size: z.coerce
      .number()
      .int()
      .min(1)
      .max(INBOUND_EMAIL_SIMULATE_MAX_SAMPLE)
      .default(INBOUND_EMAIL_SIMULATE_DEFAULT_SAMPLE),
    /** Opaque cursor returned by the previous simulation page. */
    cursor: z.string().min(1).optional(),
    /** Required with a cursor, preventing pages from different drafts being combined. */
    draft_fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .superRefine((input, context) => {
    if (Boolean(input.rules) === Boolean(input.draft_settings)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide exactly one of rules or draft_settings',
      })
    }
    if (input.cursor && !input.draft_fingerprint) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['draft_fingerprint'],
        message: 'draft_fingerprint is required with cursor',
      })
    }
  })
export type InboundEmailSimulateRequest = z.infer<typeof inboundEmailSimulateRequestSchema>

export const inboundEmailSimulationOutcomeSchema = z
  .object({
    verdict: inboundEmailVerdictSchema,
    confidence: inboundEmailConfidenceSchema.nullable(),
    importance: inboundEmailBandSchema.nullable(),
    urgency: inboundEmailBandSchema.nullable(),
    handled_by: inboundEmailNamedRefSchema.nullable(),
  })
  .strict()
export type InboundEmailSimulationOutcome = z.infer<typeof inboundEmailSimulationOutcomeSchema>

export const inboundEmailSimulationStageStatusSchema = z.enum([
  'complete',
  'missing',
  'incomplete',
  'skipped',
  'unavailable',
  'failed',
])

export const inboundEmailSimulationFactsSchema = z
  .object({
    intake: z
      .object({
        status: inboundEmailSimulationStageStatusSchema,
        trust_score: z.number().nullable(),
        relevance_score: z.number().nullable(),
        verdict: inboundEmailVerdictSchema,
        confidence: inboundEmailConfidenceSchema.nullable(),
        reasons: z.array(z.string()),
        trust_factors: z.array(inboundEmailFactorSchema),
        relevance_factors: z.array(inboundEmailFactorSchema),
      })
      .strict(),
    topic: z
      .object({
        status: inboundEmailSimulationStageStatusSchema,
        score: z.number().nullable(),
        best_match: inboundEmailNamedRefSchema.nullable(),
        candidates: z.array(
          z.object({ hat: inboundEmailNamedRefSchema, score: z.number().nullable() }).strict()
        ),
        route_decision: z.string().nullable(),
        reasons: z.array(inboundEmailFactorSchema),
      })
      .strict(),
    rating: z
      .object({
        status: inboundEmailSimulationStageStatusSchema,
        importance: z
          .object({ band: inboundEmailBandSchema.nullable(), score: z.number().nullable() })
          .strict(),
        urgency: z
          .object({ band: inboundEmailBandSchema.nullable(), score: z.number().nullable() })
          .strict(),
        handled_by: inboundEmailNamedRefSchema.nullable(),
        handled_by_score: z.number().nullable(),
        takeover: z
          .object({
            status: z.string(),
            confidence: z.number().nullable(),
            agent_id: z.string().nullable(),
            reasons: z.array(z.string()),
          })
          .strict()
          .nullable(),
        reasons: z.array(z.string()),
      })
      .strict(),
  })
  .strict()
export type InboundEmailSimulationFacts = z.infer<typeof inboundEmailSimulationFactsSchema>

export const inboundEmailSimulationRowSchema = z
  .object({
    id: z.string(),
    received_at: z.string().nullable(),
    sender: inboundEmailSenderSchema,
    subject: z.string().nullable(),
    before: inboundEmailSimulationOutcomeSchema,
    after: inboundEmailSimulationOutcomeSchema.nullable(),
    /** Detailed measured/stage facts. `after_facts` is absent only when preview execution failed. */
    before_facts: inboundEmailSimulationFactsSchema,
    after_facts: inboundEmailSimulationFactsSchema.nullable(),
    availability: z
      .object({
        status: z.enum(['complete', 'unavailable']),
        stage: z.enum(['intake', 'topic', 'rating']).nullable(),
        reason: z.enum(['stage_unavailable']).nullable(),
      })
      .strict(),
    changed: z.boolean(),
  })
  .strict()
export type InboundEmailSimulationRow = z.infer<typeof inboundEmailSimulationRowSchema>

export const inboundEmailSimulationSchema = z
  .object({
    schema: z.literal(INBOUND_EMAIL_SIMULATION_SCHEMA),
    window: inboundEmailResolvedWindowSchema,
    sample_size: z.number().int().nonnegative(),
    changed_count: z.number().int().nonnegative(),
    rows: z.array(inboundEmailSimulationRowSchema),
    next_cursor: z.string().nullable(),
    draft_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    /**
     * Honesty requirement, not decoration. A simulation covers only the groups whose stage can
     * be re-run without persisting. Any requested group that cannot be simulated is listed here
     * with its reason, and the UI states that its effect is not shown — it never presents a
     * partial simulation as a complete one.
     */
    simulated_groups: z.array(z.enum(INBOUND_EMAIL_RULE_GROUP_IDS)),
    unsupported_groups: z.array(
      z
        .object({
          group: z.enum(INBOUND_EMAIL_RULE_GROUP_IDS),
          reason: z.enum(['stage_cannot_preview', 'stage_unavailable', 'no_sample']),
        })
        .strict()
    ),
  })
  .strict()
export type InboundEmailSimulation = z.infer<typeof inboundEmailSimulationSchema>
