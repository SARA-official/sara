import { createHash } from 'node:crypto'

import type { AtomicUnitSourceClass } from '../AtomicUnitShadowEvaluationService'

export const atomicUnitPilotSourceFamilies = [
  'initiative',
  'dam_document',
  'chat_explicit',
  'memory_firewall',
] as const

export type AtomicUnitPilotSourceFamily = (typeof atomicUnitPilotSourceFamilies)[number]

function policyCells(
  source_family: AtomicUnitPilotSourceFamily,
  source_class: AtomicUnitSourceClass,
  labels: readonly string[]
) {
  return labels.map((label_key) => ({ label_key, source_class, source_family }))
}

export const ATOMIC_UNIT_AU3_REQUIRED_POLICY_CELLS = Object.freeze([
  ...policyCells('initiative', 'canonical_source', [
    'initiative.name',
    'initiative.current_status',
    'initiative.owner',
    'initiative.target_date',
  ]),
  ...policyCells('initiative', 'user_explicit', [
    'initiative.proposed_target_date',
    'initiative.decision',
    'initiative.conditional_decision',
    'initiative.requirement',
    'initiative.blocker',
    'initiative.risk',
    'initiative.next_action',
    'initiative.open_question',
    'initiative.relationship',
  ]),
  ...policyCells('dam_document', 'canonical_source', [
    'asset.mime_type',
    'asset.original_filename',
    'asset.current_version',
    'asset.related_initiative',
  ]),
  ...policyCells('dam_document', 'source_explicit', [
    'document.document_type',
    'document.author',
    'document.created_at',
    'document.modified_at',
    'document.contract_date',
    'document.parties',
    'document.signature_state',
    'document.stamp_state',
    'document.text_extraction_state',
    'document.visual_verification_state',
    'document.related_initiative',
  ]),
  ...policyCells('chat_explicit', 'user_explicit', [
    'chat.current_goal',
    'chat.confirmed_decision',
    'chat.user_correction',
    'chat.rejected_option',
    'chat.open_question',
    'chat.active_object',
    'chat.stable_constraint',
    'chat.commitment',
    'chat.pending_action',
    'chat.terminology',
  ]),
  ...policyCells('memory_firewall', 'user_confirmed', [
    'user.terminology_preference',
    'user.scheduling_preference',
    'user.communication_preference',
    'contact.responsible_for',
  ]),
])

const visualLabels = new Set(['document.signature_state', 'document.stamp_state'])
const relationshipLabels = new Set([
  'initiative.owner',
  'initiative.relationship',
  'asset.related_initiative',
  'document.parties',
  'document.related_initiative',
  'chat.active_object',
  'contact.responsible_for',
])
const decisionLabels = new Set([
  'initiative.decision',
  'initiative.conditional_decision',
  'initiative.requirement',
  'chat.confirmed_decision',
  'chat.commitment',
])

function requiredPolicyFor(cell: (typeof ATOMIC_UNIT_AU3_REQUIRED_POLICY_CELLS)[number]) {
  const canonical = cell.source_class === 'canonical_source'
  const visual = visualLabels.has(cell.label_key)
  const memory = cell.source_family === 'memory_firewall'
  const relationship = relationshipLabels.has(cell.label_key)
  const decision = decisionLabels.has(cell.label_key)
  const documentSemantic = cell.source_family === 'dam_document' && !canonical && !visual
  const precision =
    canonical || visual || memory || relationship ? 1 : documentSemantic ? 0.97 : 0.98
  const recall = canonical
    ? 1
    : visual || memory
      ? 0.95
      : relationship || decision
        ? 0.9
        : documentSemantic
          ? 0.88
          : 0.92
  const evidence = canonical || visual || memory || relationship ? 1 : 0.99
  const contradiction =
    canonical || visual || memory || relationship ? 1 : documentSemantic ? 0.97 : 0.98
  return {
    ...cell,
    label_schema_version: '1.0.0',
    minimum_observations: visual || memory ? 150 : 200,
    minimum_positive_observations: canonical
      ? 150
      : precision === 1
        ? 50
        : precision >= 0.98
          ? 150
          : 100,
    minimum_negative_observations: canonical ? 25 : 50,
    minimum_ambiguous_observations: canonical ? 0 : 25,
    minimum_contradiction_observations: canonical ? 0 : 25,
    minimum_lifecycle_observations: 100,
    activation_precision_floor: precision,
    activation_recall_floor: recall,
    evidence_validity_floor: evidence,
    contradiction_preservation_floor: contradiction,
    correct_abstention_floor: 0.95,
    false_abstention_ceiling: visual ? 0.15 : 0.1,
    lifecycle_success_floor: 1,
    invalidation_latency_p95_max_ms: 2_000,
    latency_p95_max_ms: 300,
    storage_row_ceiling: null,
    nondeterministic: !canonical,
    cancellation_success_floor: 1,
    retry_exactly_once_floor: 1,
    rls_success_floor: 1,
    no_ai_usage_success_floor: 1,
    projection_lineage_floor: 1,
    correction_rejection_precision_floor: contradiction,
    context_precision_floor: 0.95,
    context_recall_floor: 0.9,
    context_token_reduction_floor: null,
    reconciliation_p95_max_ms: 2_000,
    context_p95_max_ms: 300,
    cost_microunits_per_observation_max: null,
    row_amplification_max: 25,
    byte_amplification_max: 3,
    calibrated_confidence_minimum_observations: 500,
    expected_calibration_error_max: 0.05,
  }
}

export const atomicUnitAu3RequiredPolicies = Object.freeze(
  ATOMIC_UNIT_AU3_REQUIRED_POLICY_CELLS.map(requiredPolicyFor)
)

export const atomicUnitAu3RequiredPolicyByIdentity = new Map(
  atomicUnitAu3RequiredPolicies.map((policy) => [
    `${policy.label_key}\u001f${policy.source_class}\u001f${policy.source_family}`,
    policy,
  ])
)

export function atomicUnitAu3CellKey(value: {
  label_key: string
  label_schema_version: string
  source_class: string
}): string {
  return `${value.label_key}\u001f${value.label_schema_version}\u001f${value.source_class}`
}

export function atomicUnitAu3CellCapabilityRef(cellKey: string): {
  capabilityId: string
  capabilityVersion: '1.0.0'
} {
  return {
    capabilityId: `atomic-units.au3-cell.${createHash('sha256').update(cellKey).digest('hex').slice(0, 32)}`,
    capabilityVersion: '1.0.0',
  }
}
