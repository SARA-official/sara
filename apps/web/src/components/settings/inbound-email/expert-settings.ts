import type { InboundEmailExpertLane } from '@/lib/api/settings-inbound-email'

export type ExpertValue = boolean | number | string | null

export interface ExpertFieldDefinition {
  kind: 'boolean' | 'number' | 'text' | 'select' | 'mailbox'
  min?: number
  max?: number
  step?: number
  options?: readonly ExpertValue[]
}

const BOOLEAN: ExpertFieldDefinition = { kind: 'boolean' }
const SCORE_100: ExpertFieldDefinition = { kind: 'number', min: 0, max: 100, step: 1 }
const FRACTION: ExpertFieldDefinition = { kind: 'number', min: 0, max: 1, step: 0.01 }
const WEIGHT_2: ExpertFieldDefinition = { kind: 'number', min: 0, max: 2, step: 0.01 }
const BONUS_50: ExpertFieldDefinition = { kind: 'number', min: 0, max: 50, step: 1 }

export const EXPERT_FIELD_DEFINITIONS: Readonly<Record<string, ExpertFieldDefinition>> = {
  enabled: BOOLEAN,
  trust_drop_threshold: SCORE_100,
  trust_quarantine_threshold: SCORE_100,
  relevance_keep_high_threshold: SCORE_100,
  relevance_keep_normal_threshold: SCORE_100,
  salvage_min_relevance: SCORE_100,
  rspamd_score_multiplier: { kind: 'number', min: 0, max: 5, step: 0.01 },
  rspamd_soft_reject_penalty: BONUS_50,
  rspamd_add_header_penalty: BONUS_50,
  rspamd_reject_penalty: BONUS_50,
  known_correspondent_trust_bonus: BONUS_50,
  reply_thread_relevance_bonus: BONUS_50,
  allow_salvage: BOOLEAN,
  include_auto_generated: BOOLEAN,
  bulk_band_enabled: BOOLEAN,
  sender_policy_deny_decisive: BOOLEAN,
  processing_lookback_days: { kind: 'number', min: 0, max: 3650, step: 1 },
  abandoned_lease_recovery_days: { kind: 'number', min: 0, max: 3650, step: 1 },
  embedding_provider: { kind: 'text' },
  embedding_model: { kind: 'text' },
  embedding_version: { kind: 'text' },
  top_hat_count: { kind: 'number', min: 1, max: 20, step: 1 },
  route_priority_threshold: FRACTION,
  route_normal_threshold: FRACTION,
  route_hold_threshold: FRACTION,
  cluster_margin_threshold: FRACTION,
  lane_a_keep_normal_bonus: FRACTION,
  lane_a_keep_high_bonus: FRACTION,
  known_sender_route_bonus: FRACTION,
  reply_route_bonus: FRACTION,
  invitation_route_bonus: FRACTION,
  transactional_route_bonus: FRACTION,
  high_similarity_threshold: FRACTION,
  cold_outreach_penalty: FRACTION,
  newsletter_penalty: FRACTION,
  low_confidence_lane_a_penalty: FRACTION,
  lane_a_relevance_weight: WEIGHT_2,
  lane_a_trust_weight: WEIGHT_2,
  lane_b_semantic_weight: WEIGHT_2,
  relationship_weight: WEIGHT_2,
  sent_volume_weight: FRACTION,
  thread_reciprocity_weight: FRACTION,
  exclusion_penalty_weight: FRACTION,
  lane_a_drop_blocks: BOOLEAN,
  lane_a_quarantine_blocks: BOOLEAN,
  sent_reference_window: {
    kind: 'select',
    options: ['7d', '30d', '90d', '180d', '365d', 'all'],
  },
  relationship_count_cap: { kind: 'number', min: 1, max: 100, step: 1 },
  sent_reference_max_emails: { kind: 'select', options: [100, 250, 500, 1000] },
  sent_reference_mailbox_mode: { kind: 'select', options: ['scope', 'all', 'selected'] },
  sent_reference_mailbox_id: { kind: 'mailbox' },
  ai_takeover_enabled: BOOLEAN,
  ai_takeover_min_confidence: FRACTION,
}

export function getExpertFieldDefinition(
  lane: InboundEmailExpertLane,
  field: string
): ExpertFieldDefinition | undefined {
  if (field === 'preview_limit') {
    return { kind: 'number', min: 10, max: lane === 'rating' ? 500 : 200, step: 1 }
  }
  return EXPERT_FIELD_DEFINITIONS[field]
}

export type ExpertConfirmation =
  | 'disableStage'
  | 'unlimitedProcessingHistory'
  | 'unlimitedLeaseRecovery'
  | 'embeddingIdentityChange'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function diffExpertValues(
  stored: Record<string, ExpertValue>,
  draft: Record<string, ExpertValue>,
  editableFields: readonly string[]
): Record<string, ExpertValue> {
  return Object.fromEntries(
    editableFields
      .filter((field) => !Object.is(stored[field], draft[field]))
      .map((field) => [field, draft[field]])
  )
}

export interface ExpertDraftRebase {
  draft: Record<string, ExpertValue>
  conflictingFields: string[]
}

/**
 * Rebase a local draft onto a freshly fetched canonical lane. Locally dirty allowlisted fields are
 * preserved. A field changed both locally and remotely is called out for explicit review; nothing
 * is retried or silently discarded.
 */
export function rebaseExpertDraft(input: {
  previousStored: Record<string, ExpertValue>
  latestStored: Record<string, ExpertValue>
  draft: Record<string, ExpertValue>
  editableFields: readonly string[]
}): ExpertDraftRebase {
  const dirtyFields = input.editableFields.filter(
    (field) => !Object.is(input.previousStored[field], input.draft[field])
  )
  const rebasedDraft = { ...input.latestStored }
  const conflictingFields: string[] = []
  for (const field of dirtyFields) {
    rebasedDraft[field] = input.draft[field]
    if (!Object.is(input.previousStored[field], input.latestStored[field])) {
      conflictingFields.push(field)
    }
  }
  return { draft: rebasedDraft, conflictingFields }
}

export function validateExpertDraft(
  lane: InboundEmailExpertLane,
  draft: Record<string, ExpertValue>
): 'selectedMailboxRequired' | null {
  if (
    lane === 'rating' &&
    draft.sent_reference_mailbox_mode === 'selected' &&
    !isUuid(draft.sent_reference_mailbox_id)
  ) {
    return 'selectedMailboxRequired'
  }
  return null
}

export function getExpertConfirmations(
  lane: InboundEmailExpertLane,
  stored: Record<string, ExpertValue>,
  changes: Record<string, ExpertValue>
): ExpertConfirmation[] {
  const confirmations: ExpertConfirmation[] = []
  if (stored.enabled === true && changes.enabled === false) confirmations.push('disableStage')
  if (lane === 'intake' && changes.processing_lookback_days === 0) {
    confirmations.push('unlimitedProcessingHistory')
  }
  if (lane === 'intake' && changes.abandoned_lease_recovery_days === 0) {
    confirmations.push('unlimitedLeaseRecovery')
  }
  if (
    lane === 'topic' &&
    ['embedding_provider', 'embedding_model', 'embedding_version'].some((field) => field in changes)
  ) {
    confirmations.push('embeddingIdentityChange')
  }
  return confirmations
}

export function parseExpertInput(definition: ExpertFieldDefinition, rawValue: string): ExpertValue {
  if (definition.kind === 'number') return Number(rawValue)
  if (definition.kind === 'mailbox') return rawValue.trim() || null
  if (
    definition.kind === 'select' &&
    definition.options?.some((value) => typeof value === 'number')
  ) {
    return Number(rawValue)
  }
  return rawValue
}
