import { z } from 'zod'

export const INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA = 'sara.inbound-email-expert-settings.v1' as const

export const INBOUND_EMAIL_EXPERT_LANES = ['intake', 'topic', 'rating'] as const
export const inboundEmailExpertLaneSchema = z.enum(INBOUND_EMAIL_EXPERT_LANES)
export type InboundEmailExpertLane = z.infer<typeof inboundEmailExpertLaneSchema>

export const INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS = [
  'enabled',
  'trust_drop_threshold',
  'trust_quarantine_threshold',
  'relevance_keep_high_threshold',
  'relevance_keep_normal_threshold',
  'salvage_min_relevance',
  'rspamd_score_multiplier',
  'rspamd_soft_reject_penalty',
  'rspamd_add_header_penalty',
  'rspamd_reject_penalty',
  'known_correspondent_trust_bonus',
  'reply_thread_relevance_bonus',
  'allow_salvage',
  'include_auto_generated',
  'bulk_band_enabled',
  'sender_policy_deny_decisive',
  'processing_lookback_days',
  'abandoned_lease_recovery_days',
  'preview_limit',
] as const

export const INBOUND_EMAIL_EXPERT_INTAKE_READ_ONLY_FIELDS = [] as const

export const INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS = [
  'enabled',
  'embedding_provider',
  'embedding_model',
  'embedding_version',
  'top_hat_count',
  'route_priority_threshold',
  'route_normal_threshold',
  'route_hold_threshold',
  'cluster_margin_threshold',
  'lane_a_keep_normal_bonus',
  'lane_a_keep_high_bonus',
  'known_sender_route_bonus',
  'reply_route_bonus',
  'invitation_route_bonus',
  'transactional_route_bonus',
  'high_similarity_threshold',
  'cold_outreach_penalty',
  'newsletter_penalty',
  'low_confidence_lane_a_penalty',
  'preview_limit',
] as const

export const INBOUND_EMAIL_EXPERT_TOPIC_READ_ONLY_FIELDS = [
  // Runtime deliberately forces these legacy knobs to zero.
  'assigned_cluster_bonus',
  'high_similarity_cluster_bonus',
] as const

export const INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS = [
  'enabled',
  'preview_limit',
  'lane_a_relevance_weight',
  'lane_a_trust_weight',
  'lane_b_semantic_weight',
  'relationship_weight',
  'relationship_count_cap',
  'sent_volume_weight',
  'thread_reciprocity_weight',
  'exclusion_penalty_weight',
  'lane_a_drop_blocks',
  'lane_a_quarantine_blocks',
  'sent_reference_window',
  'sent_reference_max_emails',
  'sent_reference_mailbox_mode',
  'sent_reference_mailbox_id',
  'ai_takeover_enabled',
  'ai_takeover_min_confidence',
] as const

export const INBOUND_EMAIL_EXPERT_RATING_READ_ONLY_FIELDS = [] as const

export const inboundEmailExpertIntakeValuesSchema = z
  .object({
    enabled: z.boolean(),
    trust_drop_threshold: z.number().min(0).max(100),
    trust_quarantine_threshold: z.number().min(0).max(100),
    relevance_keep_high_threshold: z.number().min(0).max(100),
    relevance_keep_normal_threshold: z.number().min(0).max(100),
    salvage_min_relevance: z.number().min(0).max(100),
    rspamd_score_multiplier: z.number().min(0).max(5),
    rspamd_soft_reject_penalty: z.number().min(0).max(50),
    rspamd_add_header_penalty: z.number().min(0).max(50),
    rspamd_reject_penalty: z.number().min(0).max(50),
    known_correspondent_trust_bonus: z.number().min(0).max(50),
    reply_thread_relevance_bonus: z.number().min(0).max(50),
    allow_salvage: z.boolean(),
    include_auto_generated: z.boolean(),
    bulk_band_enabled: z.boolean(),
    sender_policy_deny_decisive: z.boolean(),
    processing_lookback_days: z.number().int().min(0).max(3650),
    abandoned_lease_recovery_days: z.number().int().min(0).max(3650),
    preview_limit: z.number().int().min(10).max(200),
  })
  .strict()
export type InboundEmailExpertIntakeValues = z.infer<typeof inboundEmailExpertIntakeValuesSchema>

export const inboundEmailExpertTopicValuesSchema = z
  .object({
    enabled: z.boolean(),
    embedding_provider: z.string(),
    embedding_model: z.string(),
    embedding_version: z.string(),
    top_hat_count: z.number().int().min(1).max(20),
    route_priority_threshold: z.number().min(0).max(1),
    route_normal_threshold: z.number().min(0).max(1),
    route_hold_threshold: z.number().min(0).max(1),
    cluster_margin_threshold: z.number().min(0).max(1),
    lane_a_keep_normal_bonus: z.number().min(0).max(1),
    lane_a_keep_high_bonus: z.number().min(0).max(1),
    known_sender_route_bonus: z.number().min(0).max(1),
    reply_route_bonus: z.number().min(0).max(1),
    invitation_route_bonus: z.number().min(0).max(1),
    transactional_route_bonus: z.number().min(0).max(1),
    assigned_cluster_bonus: z.number().min(0).max(1),
    high_similarity_cluster_bonus: z.number().min(0).max(1),
    high_similarity_threshold: z.number().min(0).max(1),
    cold_outreach_penalty: z.number().min(0).max(1),
    newsletter_penalty: z.number().min(0).max(1),
    low_confidence_lane_a_penalty: z.number().min(0).max(1),
    preview_limit: z.number().int().min(10).max(200),
  })
  .strict()
export type InboundEmailExpertTopicValues = z.infer<typeof inboundEmailExpertTopicValuesSchema>

const inboundEmailExpertSentReferenceWindowSchema = z.enum([
  '7d',
  '30d',
  '90d',
  '180d',
  '365d',
  'all',
])
const inboundEmailExpertSentReferenceMaxEmailsSchema = z.union([
  z.literal(100),
  z.literal(250),
  z.literal(500),
  z.literal(1000),
])

export const inboundEmailExpertRatingValuesSchema = z
  .object({
    enabled: z.boolean(),
    preview_limit: z.number().int().min(10).max(500),
    lane_a_relevance_weight: z.number().min(0).max(2),
    lane_a_trust_weight: z.number().min(0).max(2),
    lane_b_semantic_weight: z.number().min(0).max(2),
    relationship_weight: z.number().min(0).max(2),
    relationship_count_cap: z.number().int().min(1).max(100),
    sent_volume_weight: z.number().min(0).max(1),
    thread_reciprocity_weight: z.number().min(0).max(1),
    exclusion_penalty_weight: z.number().min(0).max(1),
    lane_a_drop_blocks: z.boolean(),
    lane_a_quarantine_blocks: z.boolean(),
    sent_reference_window: inboundEmailExpertSentReferenceWindowSchema,
    // The normalizer emits one of the supported presets, while its service type remains numeric.
    sent_reference_max_emails: z.number().int().min(100).max(1000),
    sent_reference_mailbox_mode: z.enum(['scope', 'all', 'selected']),
    sent_reference_mailbox_id: z.string().nullable(),
    ai_takeover_enabled: z.boolean(),
    ai_takeover_min_confidence: z.number().min(0).max(1),
  })
  .strict()
export type InboundEmailExpertRatingValues = z.infer<typeof inboundEmailExpertRatingValuesSchema>

function requireDirtyChanges<T extends z.ZodRawShape>(shape: T) {
  return z
    .object(shape)
    .partial()
    .strict()
    .refine((changes) => Object.keys(changes).length > 0, 'At least one changed field is required')
}

export const inboundEmailExpertIntakeChangesSchema = requireDirtyChanges({
  enabled: z.boolean(),
  trust_drop_threshold: z.number().min(0).max(100),
  trust_quarantine_threshold: z.number().min(0).max(100),
  relevance_keep_high_threshold: z.number().min(0).max(100),
  relevance_keep_normal_threshold: z.number().min(0).max(100),
  salvage_min_relevance: z.number().min(0).max(100),
  rspamd_score_multiplier: z.number().min(0).max(5),
  rspamd_soft_reject_penalty: z.number().min(0).max(50),
  rspamd_add_header_penalty: z.number().min(0).max(50),
  rspamd_reject_penalty: z.number().min(0).max(50),
  known_correspondent_trust_bonus: z.number().min(0).max(50),
  reply_thread_relevance_bonus: z.number().min(0).max(50),
  allow_salvage: z.boolean(),
  include_auto_generated: z.boolean(),
  bulk_band_enabled: z.boolean(),
  sender_policy_deny_decisive: z.boolean(),
  processing_lookback_days: z.number().int().min(0).max(3650),
  abandoned_lease_recovery_days: z.number().int().min(0).max(3650),
  preview_limit: z.number().int().min(10).max(200),
})

export const inboundEmailExpertTopicChangesSchema = requireDirtyChanges({
  enabled: z.boolean(),
  embedding_provider: z.string().trim().min(1),
  embedding_model: z.string().trim().min(1),
  embedding_version: z.string().trim().min(1),
  top_hat_count: z.number().int().min(1).max(20),
  route_priority_threshold: z.number().min(0).max(1),
  route_normal_threshold: z.number().min(0).max(1),
  route_hold_threshold: z.number().min(0).max(1),
  cluster_margin_threshold: z.number().min(0).max(1),
  lane_a_keep_normal_bonus: z.number().min(0).max(1),
  lane_a_keep_high_bonus: z.number().min(0).max(1),
  known_sender_route_bonus: z.number().min(0).max(1),
  reply_route_bonus: z.number().min(0).max(1),
  invitation_route_bonus: z.number().min(0).max(1),
  transactional_route_bonus: z.number().min(0).max(1),
  high_similarity_threshold: z.number().min(0).max(1),
  cold_outreach_penalty: z.number().min(0).max(1),
  newsletter_penalty: z.number().min(0).max(1),
  low_confidence_lane_a_penalty: z.number().min(0).max(1),
  preview_limit: z.number().int().min(10).max(200),
})

export const inboundEmailExpertRatingChangesSchema = requireDirtyChanges({
  enabled: z.boolean(),
  preview_limit: z.number().int().min(10).max(500),
  lane_a_relevance_weight: z.number().min(0).max(2),
  lane_a_trust_weight: z.number().min(0).max(2),
  lane_b_semantic_weight: z.number().min(0).max(2),
  relationship_weight: z.number().min(0).max(2),
  relationship_count_cap: z.number().int().min(1).max(100),
  sent_volume_weight: z.number().min(0).max(1),
  thread_reciprocity_weight: z.number().min(0).max(1),
  exclusion_penalty_weight: z.number().min(0).max(1),
  lane_a_drop_blocks: z.boolean(),
  lane_a_quarantine_blocks: z.boolean(),
  sent_reference_window: inboundEmailExpertSentReferenceWindowSchema,
  sent_reference_max_emails: inboundEmailExpertSentReferenceMaxEmailsSchema,
  sent_reference_mailbox_mode: z.enum(['scope', 'all', 'selected']),
  sent_reference_mailbox_id: z.string().uuid().nullable(),
  ai_takeover_enabled: z.boolean(),
  ai_takeover_min_confidence: z.number().min(0).max(1),
})

export const inboundEmailExpertSettingsPatchRequestSchema = z.discriminatedUnion('lane', [
  z
    .object({
      lane: z.literal('intake'),
      expected_revision: z.string().min(1).max(256),
      changes: inboundEmailExpertIntakeChangesSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('topic'),
      expected_revision: z.string().min(1).max(256),
      changes: inboundEmailExpertTopicChangesSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('rating'),
      expected_revision: z.string().min(1).max(256),
      changes: inboundEmailExpertRatingChangesSchema,
    })
    .strict(),
])
export type InboundEmailExpertSettingsPatchRequest = z.infer<
  typeof inboundEmailExpertSettingsPatchRequestSchema
>

const inboundEmailExpertRevisionSchema = z.string().min(1).max(256)

export const inboundEmailExpertIntakeLaneSchema = z
  .object({
    lane: z.literal('intake'),
    /** Current configuration hash, exposed as an opaque optimistic-concurrency revision. */
    revision: inboundEmailExpertRevisionSchema,
    config_version: z.string().min(1),
    /** Normalized value persisted for this mailbox owner. */
    values: inboundEmailExpertIntakeValuesSchema,
    /** Value the runtime actually consumes after lane-specific effective resolution. */
    effective_values: inboundEmailExpertIntakeValuesSchema,
    /** Canonical shipped defaults before user persistence. */
    defaults: inboundEmailExpertIntakeValuesSchema,
    editable_fields: z.array(z.enum(INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS)),
    read_only_fields: z.array(z.enum(INBOUND_EMAIL_EXPERT_INTAKE_READ_ONLY_FIELDS)),
  })
  .strict()
export type InboundEmailExpertIntakeLane = z.infer<typeof inboundEmailExpertIntakeLaneSchema>

export const inboundEmailExpertTopicLaneSchema = z
  .object({
    lane: z.literal('topic'),
    /** Current configuration hash, exposed as an opaque optimistic-concurrency revision. */
    revision: inboundEmailExpertRevisionSchema,
    config_version: z.string().min(1),
    /** Normalized value persisted for this mailbox owner. */
    values: inboundEmailExpertTopicValuesSchema,
    /** Value the runtime actually consumes; legacy cluster bonuses are forced to zero here. */
    effective_values: inboundEmailExpertTopicValuesSchema,
    /** Canonical shipped defaults before user persistence. */
    defaults: inboundEmailExpertTopicValuesSchema,
    editable_fields: z.array(z.enum(INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS)),
    read_only_fields: z.array(z.enum(INBOUND_EMAIL_EXPERT_TOPIC_READ_ONLY_FIELDS)),
  })
  .strict()
export type InboundEmailExpertTopicLane = z.infer<typeof inboundEmailExpertTopicLaneSchema>

export const inboundEmailExpertRatingLaneSchema = z
  .object({
    lane: z.literal('rating'),
    /** Current configuration hash, exposed as an opaque optimistic-concurrency revision. */
    revision: inboundEmailExpertRevisionSchema,
    config_version: z.string().min(1),
    /** Normalized value persisted for this mailbox owner. */
    values: inboundEmailExpertRatingValuesSchema,
    /** Value the runtime actually consumes after lane-specific effective resolution. */
    effective_values: inboundEmailExpertRatingValuesSchema,
    /** Canonical shipped defaults before user persistence. */
    defaults: inboundEmailExpertRatingValuesSchema,
    editable_fields: z.array(z.enum(INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS)),
    read_only_fields: z.array(z.enum(INBOUND_EMAIL_EXPERT_RATING_READ_ONLY_FIELDS)),
  })
  .strict()
export type InboundEmailExpertRatingLane = z.infer<typeof inboundEmailExpertRatingLaneSchema>

export const inboundEmailExpertLaneResponseValueSchema = z.discriminatedUnion('lane', [
  inboundEmailExpertIntakeLaneSchema,
  inboundEmailExpertTopicLaneSchema,
  inboundEmailExpertRatingLaneSchema,
])
export type InboundEmailExpertLaneResponseValue = z.infer<
  typeof inboundEmailExpertLaneResponseValueSchema
>

export const inboundEmailExpertQualificationSchema = z
  .object({
    security: z
      .object({
        method: z.literal('rspamd'),
        fallback: z.literal('deterministic'),
        llm_usage: z.literal('never'),
      })
      .strict(),
    intake: z
      .object({ method: z.literal('deterministic'), llm_usage: z.literal('never') })
      .strict(),
    topic: z.object({ method: z.literal('embeddings'), llm_usage: z.literal('never') }).strict(),
    rating: z
      .object({ method: z.literal('deterministic'), llm_usage: z.literal('never') })
      .strict(),
    post_keep_enrichment: z
      .object({
        method: z.literal('deterministic_extraction'),
        llm_usage: z.literal('optional_post_keep'),
      })
      .strict(),
  })
  .strict()
export type InboundEmailExpertQualification = z.infer<typeof inboundEmailExpertQualificationSchema>

export const inboundEmailExpertSettingsResponseSchema = z
  .object({
    schema: z.literal(INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA),
    qualification: inboundEmailExpertQualificationSchema,
    /** True when the authenticated mailbox owner has at least one active email integration. */
    mailbox: z
      .object({
        connected: z.boolean(),
        count: z.number().int().nonnegative(),
      })
      .strict(),
    lanes: z
      .object({
        intake: inboundEmailExpertIntakeLaneSchema,
        topic: inboundEmailExpertTopicLaneSchema,
        rating: inboundEmailExpertRatingLaneSchema,
      })
      .strict(),
  })
  .strict()
export type InboundEmailExpertSettingsResponse = z.infer<
  typeof inboundEmailExpertSettingsResponseSchema
>

export const inboundEmailExpertLaneResponseSchema = z
  .object({
    schema: z.literal(INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA),
    lane: inboundEmailExpertLaneResponseValueSchema,
  })
  .strict()
export type InboundEmailExpertLaneResponse = z.infer<typeof inboundEmailExpertLaneResponseSchema>
