import { createHash } from 'node:crypto'

export const TOOL_BROKER_PROMOTION_POLICY_SCHEMA = 'sara.toolbroker.promotion-policy.v1' as const
export const TOOL_BROKER_PROMOTION_POLICY_REGISTRY_SCHEMA =
  'sara.toolbroker.promotion-policy-registry.v1' as const

export const TOOL_BROKER_C12_FIXTURE_CASES = Object.freeze([
  'correction',
  'decision',
  'failure',
  'cancellation',
  'open-loop',
  'policy',
  'coverage',
] as const)

export const TOOL_BROKER_C12_FIXTURE_POLICY = Object.freeze({
  schema: 'sara.toolbroker.c12-fixture-policy.v1' as const,
  capability: Object.freeze({
    id: 'atomic-units.chat-assertion-delta-compaction' as const,
    version: '1.0.0' as const,
  }),
  cases: TOOL_BROKER_C12_FIXTURE_CASES,
  minimum_sample_size: TOOL_BROKER_C12_FIXTURE_CASES.length,
  minimum_pass_rate: 1,
})

export const TOOL_BROKER_C12_FIXTURE_POLICY_HASH = hashToolBrokerPromotionPolicy(
  TOOL_BROKER_C12_FIXTURE_POLICY
)

export interface ToolBrokerPromotionPolicyIdentity {
  policy_key: string
  policy_version: string
  policy_hash: string
}

export interface ToolBrokerPromotionPolicy {
  schema: typeof TOOL_BROKER_PROMOTION_POLICY_SCHEMA
  identity: ToolBrokerPromotionPolicyIdentity
  capability: {
    id: string
    version: string
  }
  sample_sizes: {
    minimum_eval_runs: number
    minimum_load_samples: number
    minimum_cancellation_samples: number
    minimum_calibration_samples: number
    minimum_error_classes: number
  }
  thresholds: {
    minimum_eval_pass_rate: number
    maximum_scorecard_p95_wall_clock_ms: number | null
    maximum_failure_rate: number
    maximum_p95_wall_clock_ms: number
    maximum_p95_first_useful_partial_ms: number
    maximum_persisted_result_bytes: number
    maximum_p95_cancellation_ack_ms: number
    calibration_bin_count: number
    maximum_expected_calibration_error: number
    maximum_brier_score: number
    maximum_cleanup_ms: number
    maximum_fixture_resources: number
    queue_slo: {
      maximum_oldest_waiting_age_ms: number
      maximum_waiting: number
      maximum_failed_delta: number
    }
  }
  required_window_count: 2
  critical_regression_gate_keys: readonly string[]
  human_review: {
    required_for_ambiguous_diffs: true
    minimum_approvals: number
    rejection_blocks_promotion: true
  }
}

type PolicyDefinition = Omit<ToolBrokerPromotionPolicy, 'identity'> & {
  identity: Omit<ToolBrokerPromotionPolicyIdentity, 'policy_hash'>
}

const criticalRegressionGateKeys = [
  'representative.policy.identity',
  'representative.build.immutable',
  'representative.workload.provenance',
  'representative.workload.live_observation',
  'representative.workload.two_immutable_windows',
  'representative.coverage.ledger_complete',
  'representative.load.lifecycle_integrity',
  'representative.performance.maximum_persisted_result_bytes',
  'representative.calibration.mode_integrity',
  'representative.cancellation.lifecycle_integrity',
  'representative.claim_state.semantic_integrity',
  'representative.error_taxonomy.normalization',
  'representative.security.invariant_coverage',
  'representative.security.zero_violations',
  'representative.rollback.disable_restore_cas',
  'representative.cleanup.bounded_complete',
  'representative.human_review.ambiguous_diffs',
] as const

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Policy JSON contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Policy JSON contains a non-JSON value.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

export function hashToolBrokerPromotionPolicy(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function policy(
  capabilityId: string,
  capabilityVersion: string,
  latency: {
    wallClockMs: number
    firstUsefulPartialMs: number
    queueAgeMs: number
  }
): ToolBrokerPromotionPolicy {
  const definition: PolicyDefinition = {
    schema: TOOL_BROKER_PROMOTION_POLICY_SCHEMA,
    identity: {
      policy_key: `toolbroker.${capabilityId}.${capabilityVersion}.promotion`,
      policy_version: '1.0.0',
    },
    capability: { id: capabilityId, version: capabilityVersion },
    sample_sizes: {
      minimum_eval_runs: 1,
      minimum_load_samples: 30,
      minimum_cancellation_samples: 10,
      minimum_calibration_samples: 200,
      minimum_error_classes: 5,
    },
    thresholds: {
      minimum_eval_pass_rate: 1,
      maximum_scorecard_p95_wall_clock_ms: latency.wallClockMs,
      maximum_failure_rate: 0,
      maximum_p95_wall_clock_ms: latency.wallClockMs,
      maximum_p95_first_useful_partial_ms: latency.firstUsefulPartialMs,
      maximum_persisted_result_bytes: 65_536,
      maximum_p95_cancellation_ack_ms: 1_000,
      calibration_bin_count: 10,
      maximum_expected_calibration_error: 0.05,
      maximum_brier_score: 0.05,
      maximum_cleanup_ms: 60_000,
      maximum_fixture_resources: 10_000,
      queue_slo: {
        maximum_oldest_waiting_age_ms: latency.queueAgeMs,
        maximum_waiting: 100,
        maximum_failed_delta: 0,
      },
    },
    required_window_count: 2,
    critical_regression_gate_keys: criticalRegressionGateKeys,
    human_review: {
      required_for_ambiguous_diffs: true,
      minimum_approvals: 1,
      rejection_blocks_promotion: true,
    },
  }
  const identity = {
    ...definition.identity,
    policy_hash: hashToolBrokerPromotionPolicy(definition),
  }
  return deepFreeze({ ...definition, identity }) as ToolBrokerPromotionPolicy
}

const policies = [
  policy('moco.invoice.latest_n', '1.0.0', {
    wallClockMs: 30_000,
    firstUsefulPartialMs: 5_000,
    queueAgeMs: 10_000,
  }),
  policy('moco.invoice.semantic', '2.0.0', {
    wallClockMs: 30_000,
    firstUsefulPartialMs: 5_000,
    queueAgeMs: 10_000,
  }),
  policy('dolibarr.invoice.semantic', '1.0.0', {
    wallClockMs: 30_000,
    firstUsefulPartialMs: 5_000,
    queueAgeMs: 10_000,
  }),
  policy('dolibarr.customer.semantic', '1.0.0', {
    wallClockMs: 30_000,
    firstUsefulPartialMs: 5_000,
    queueAgeMs: 10_000,
  }),
  policy('pipedrive.interaction.semantic', '1.0.0', {
    wallClockMs: 30_000,
    firstUsefulPartialMs: 5_000,
    queueAgeMs: 10_000,
  }),
  policy('pipedrive.contact.semantic', '1.0.0', {
    wallClockMs: 30_000,
    firstUsefulPartialMs: 5_000,
    queueAgeMs: 10_000,
  }),
  policy('opportunity.research', '1.0.0', {
    wallClockMs: 120_000,
    firstUsefulPartialMs: 15_000,
    queueAgeMs: 30_000,
  }),
  policy('case.research', '1.0.0', {
    wallClockMs: 300_000,
    firstUsefulPartialMs: 30_000,
    queueAgeMs: 60_000,
  }),
  policy('toolbroker.brief', '1.0.0', {
    wallClockMs: 120_000,
    firstUsefulPartialMs: 15_000,
    queueAgeMs: 30_000,
  }),
  policy('sara.email_intelligence.signals', '1.0.0', {
    wallClockMs: 60_000,
    firstUsefulPartialMs: 10_000,
    queueAgeMs: 20_000,
  }),
  policy('sara.source_chain.trace', '1.0.0', {
    wallClockMs: 120_000,
    firstUsefulPartialMs: 15_000,
    queueAgeMs: 30_000,
  }),
] as const

function capabilityKey(capabilityId: string, capabilityVersion: string): string {
  return `${capabilityId.trim()}\u001f${capabilityVersion.trim()}`
}

const policyByCapability = new Map(
  policies.map((entry) => [capabilityKey(entry.capability.id, entry.capability.version), entry])
)

export const TOOL_BROKER_PROMOTION_POLICY_REGISTRY_HASH = hashToolBrokerPromotionPolicy({
  schema: TOOL_BROKER_PROMOTION_POLICY_REGISTRY_SCHEMA,
  policies: policies.map((entry) => entry.identity),
})

export function listToolBrokerPromotionPolicies(): readonly ToolBrokerPromotionPolicy[] {
  return policies
}

export function getToolBrokerPromotionPolicy(
  capabilityId: string,
  capabilityVersion: string
): ToolBrokerPromotionPolicy {
  const resolved = policyByCapability.get(capabilityKey(capabilityId, capabilityVersion))
  if (!resolved) {
    throw new Error(
      `No prelocked Tool Broker promotion policy exists for ${capabilityId}@${capabilityVersion}.`
    )
  }
  return resolved
}

export function assertToolBrokerPromotionPolicyIdentity(
  capabilityId: string,
  capabilityVersion: string,
  identity: ToolBrokerPromotionPolicyIdentity
): ToolBrokerPromotionPolicy {
  const resolved = getToolBrokerPromotionPolicy(capabilityId, capabilityVersion)
  if (
    identity.policy_key !== resolved.identity.policy_key ||
    identity.policy_version !== resolved.identity.policy_version ||
    identity.policy_hash !== resolved.identity.policy_hash
  ) {
    throw new Error(
      `Promotion policy identity does not match the prelocked policy for ${capabilityId}@${capabilityVersion}.`
    )
  }
  return resolved
}
