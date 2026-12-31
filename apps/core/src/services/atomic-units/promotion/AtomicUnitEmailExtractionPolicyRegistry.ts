import type { AtomicUnitAu3CellPolicy } from './AtomicUnitAu3FixtureContracts'
import {
  EMAIL_SEMANTIC_CATEGORY_BY_LABEL,
  type EmailSemanticLabel,
} from '../../prepared-work/EmailAtomicUnitSemanticEnvelope'

export const atomicUnitEmailExtractionSourceFamilies = ['email_message', 'email_thread'] as const

export type AtomicUnitEmailExtractionSourceFamily =
  (typeof atomicUnitEmailExtractionSourceFamilies)[number]

export const atomicUnitEmailExtractionLabels = Object.freeze(
  Object.keys(EMAIL_SEMANTIC_CATEGORY_BY_LABEL) as EmailSemanticLabel[]
)

export type AtomicUnitEmailExtractionCellPolicy = Omit<AtomicUnitAu3CellPolicy, 'source_family'> & {
  readonly source_family: AtomicUnitEmailExtractionSourceFamily
}

const commonModelCellPolicy = Object.freeze({
  label_schema_version: '1.0.0',
  source_class: 'model_inferred',
  minimum_observations: 200,
  minimum_positive_observations: 50,
  minimum_negative_observations: 50,
  minimum_ambiguous_observations: 25,
  minimum_contradiction_observations: 25,
  minimum_lifecycle_observations: 100,
  activation_precision_floor: 0.99,
  activation_recall_floor: 0.85,
  evidence_validity_floor: 1,
  contradiction_preservation_floor: 0.99,
  correct_abstention_floor: 0.95,
  false_abstention_ceiling: 0.1,
  lifecycle_success_floor: 1,
  invalidation_latency_p95_max_ms: 2_000,
  latency_p95_max_ms: 300,
  storage_row_ceiling: null,
  nondeterministic: true,
  cancellation_success_floor: 1,
  retry_exactly_once_floor: 1,
  rls_success_floor: 1,
  no_ai_usage_success_floor: 1,
  projection_lineage_floor: 1,
  correction_rejection_precision_floor: 0.99,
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
} as const satisfies Omit<AtomicUnitEmailExtractionCellPolicy, 'label_key' | 'source_family'>)

export const atomicUnitEmailExtractionRequiredPolicies = Object.freeze(
  atomicUnitEmailExtractionSourceFamilies.flatMap((source_family) =>
    atomicUnitEmailExtractionLabels.map(
      (label_key): AtomicUnitEmailExtractionCellPolicy => ({
        label_key,
        source_family,
        ...commonModelCellPolicy,
      })
    )
  )
)

export const atomicUnitEmailExtractionRequiredPolicyByIdentity = new Map(
  atomicUnitEmailExtractionRequiredPolicies.map((policy) => [
    `${policy.label_key}\u001f${policy.source_class}\u001f${policy.source_family}`,
    policy,
  ])
)

export function atomicUnitEmailExtractionCellIdentity(value: {
  readonly label_key: string
  readonly source_class: string
  readonly source_family: string
}): string {
  return `${value.label_key}\u001f${value.source_class}\u001f${value.source_family}`
}

export interface AtomicUnitEmailExtractionScopedActivationWaiver {
  readonly waiver_key: string
  /** ProjectMem ledger decision event that authorizes exactly this scope. */
  readonly authorized_by_ledger_decision: string
  /** ProjectMem ledger decision establishing object-origin data as the priority knowledge source. */
  readonly prioritized_by_ledger_decision: string
  readonly decided_on: string
  readonly tenant_id: string
  readonly source_family: AtomicUnitEmailExtractionSourceFamily
  /** Normalized (trimmed, lower-case) sender addresses whose messages the waiver covers. */
  readonly sender_addresses_norm: readonly string[]
  /**
   * Omitted: the waiver covers exactly `sender_addresses_norm` (the original, narrowest form).
   * `tenant_all_senders`: the waiver covers every sender of exactly `tenant_id` and
   * `sender_addresses_norm` MUST be empty. It never reaches another tenant, and it lifts only this
   * sender fence: rollout stage, source policy (`deleted`, `no_ai_usage`), admission rules, and
   * the provider egress fence are evaluated exactly as before.
   */
  readonly sender_scope?: 'tenant_all_senders'
}

/** F2: persisted tenant permission is the sole scope authority; missing means denied. */
export const EMAIL_KNOWLEDGE_PROCESSING_ALLOWED_SETTING_KEY =
  'semantic_memory.email_processing_allowed.v1' as const

export async function atomicUnitEmailExtractionProcessingAllowed(
  db: import('kysely').Kysely<import('../../../config/database').Database>,
  tenantId: string
): Promise<boolean> {
  const { EffectiveSettingsService } = await import('../../../settings/EffectiveSettingsService')
  const resolved = await new EffectiveSettingsService(db).resolve({
    tenantId, key: EMAIL_KNOWLEDGE_PROCESSING_ALLOWED_SETTING_KEY,
  })
  return resolved.source === 'tenant_override' && resolved.value === true
}

/** Retired operator-script compatibility only: no scopes are pre-authorized in source code. */
export const atomicUnitEmailExtractionScopedActivationWaivers = Object.freeze([]) as
  readonly AtomicUnitEmailExtractionScopedActivationWaiver[]

/** No deprecated waiver argument can grant authority; production reads the persisted permission. */
export function atomicUnitEmailExtractionScopedActivationPermits(
  _source: { readonly tenantId: string; readonly sourceFamily: string; readonly senderAddressNorm: string | null },
  _waivers?: readonly AtomicUnitEmailExtractionScopedActivationWaiver[]
): boolean {
  return false
}
