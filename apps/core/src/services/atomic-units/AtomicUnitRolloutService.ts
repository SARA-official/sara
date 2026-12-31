import { timeLogolytics } from '../../observability/logolytics'

export const ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA = 'sara.atomic-unit-effective-rollout.v1' as const

export type AtomicUnitRolloutStage =
  | 'disabled'
  | 'fixture_only'
  | 'shadow'
  | 'canary_read'
  | 'preferred_with_fallback'
  | 'default'
  | 'retired'

export type AtomicUnitRolloutExecutionRole = 'fixture' | 'shadow' | 'materializer' | 'consumer'

const ATOMIC_UNIT_ROLLOUT_STAGES = new Set<AtomicUnitRolloutStage>([
  'disabled',
  'fixture_only',
  'shadow',
  'canary_read',
  'preferred_with_fallback',
  'default',
  'retired',
])

export interface AtomicUnitRolloutKey {
  tenant_id: string
  capability_id: string
  capability_version: string
}

export interface AtomicUnitGovernedRolloutDecision extends AtomicUnitRolloutKey {
  decision_id: string
  decision_revision: string
  stage: AtomicUnitRolloutStage
  governed: true
  active: boolean
  emergency_disabled: boolean
  reason: string
  scorecard_id: string | null
  scorecard_input_hash: string | null
  /** False only when the immutable rollout decision records owner-approved operator activation. */
  scorecard_required?: boolean
}

export interface AtomicUnitGovernedDecisionStore {
  findEffectiveDecision(
    key: Readonly<AtomicUnitRolloutKey>
  ): Promise<Readonly<AtomicUnitGovernedRolloutDecision> | null>
}

export interface AtomicUnitEffectiveRollout extends AtomicUnitRolloutKey {
  schema: typeof ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA
  stage: AtomicUnitRolloutStage
  enabled: boolean
  shadow_evaluation_enabled: boolean
  fixture_evaluation_enabled: boolean
  /** Real candidate-to-unit writes are enabled only at a governed canary stage or later. */
  materialization_enabled: boolean
  consumer_read_enabled: boolean
  fallback_allowed: boolean
  emergency_disabled: boolean
  decision_id: string | null
  decision_revision: string | null
  scorecard_id: string | null
  scorecard_input_hash: string | null
  state:
    | 'decision_applied'
    | 'decision_missing'
    | 'decision_invalid'
    | 'decision_store_unavailable'
    | 'emergency_disabled'
  reason: string
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function normalizeKey(key: Readonly<AtomicUnitRolloutKey>): AtomicUnitRolloutKey {
  const normalized = {
    tenant_id: key.tenant_id.trim(),
    capability_id: key.capability_id.trim(),
    capability_version: key.capability_version.trim(),
  }
  if (!normalized.tenant_id || !normalized.capability_id || !normalized.capability_version) {
    throw new Error('Tenant, capability id, and capability version are required.')
  }
  return normalized
}

function sameKey(
  decision: Readonly<AtomicUnitGovernedRolloutDecision>,
  key: Readonly<AtomicUnitRolloutKey>
): boolean {
  return (
    decision.tenant_id === key.tenant_id &&
    decision.capability_id === key.capability_id &&
    decision.capability_version === key.capability_version
  )
}

function disabled(
  key: AtomicUnitRolloutKey,
  state: AtomicUnitEffectiveRollout['state'],
  reason: string,
  decision?: Readonly<AtomicUnitGovernedRolloutDecision>
): AtomicUnitEffectiveRollout {
  return deepFreeze({
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    ...key,
    stage: 'disabled',
    enabled: false,
    shadow_evaluation_enabled: false,
    fixture_evaluation_enabled: false,
    materialization_enabled: false,
    consumer_read_enabled: false,
    fallback_allowed: false,
    emergency_disabled: decision?.emergency_disabled ?? false,
    decision_id: decision?.decision_id ?? null,
    decision_revision: decision?.decision_revision ?? null,
    scorecard_id: decision?.scorecard_id ?? null,
    scorecard_input_hash: decision?.scorecard_input_hash ?? null,
    state,
    reason,
  })
}

function applied(
  key: AtomicUnitRolloutKey,
  decision: Readonly<AtomicUnitGovernedRolloutDecision>
): AtomicUnitEffectiveRollout {
  const stage = decision.stage
  const enabled = stage !== 'disabled' && stage !== 'retired'
  return deepFreeze({
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    ...key,
    stage,
    enabled,
    shadow_evaluation_enabled: [
      'shadow',
      'canary_read',
      'preferred_with_fallback',
      'default',
    ].includes(stage),
    fixture_evaluation_enabled: stage === 'fixture_only',
    materialization_enabled: ['canary_read', 'preferred_with_fallback', 'default'].includes(stage),
    consumer_read_enabled: ['canary_read', 'preferred_with_fallback', 'default'].includes(stage),
    fallback_allowed: stage === 'preferred_with_fallback',
    emergency_disabled: false,
    decision_id: decision.decision_id,
    decision_revision: decision.decision_revision,
    scorecard_id: decision.scorecard_id,
    scorecard_input_hash: decision.scorecard_input_hash,
    state: 'decision_applied',
    reason: decision.reason,
  })
}

function decisionIsComplete(decision: Readonly<AtomicUnitGovernedRolloutDecision>): boolean {
  if (!decision.governed || !decision.active) return false
  if (!ATOMIC_UNIT_ROLLOUT_STAGES.has(decision.stage)) return false
  if (
    !decision.decision_id.trim() ||
    !decision.decision_revision.trim() ||
    !decision.reason.trim()
  ) {
    return false
  }
  if (
    ['canary_read', 'preferred_with_fallback', 'default'].includes(decision.stage) &&
    ((!decision.scorecard_id?.trim() && decision.scorecard_required !== false) ||
      !decision.scorecard_input_hash?.trim())
  ) {
    return false
  }
  return true
}

export class AtomicUnitRolloutService {
  constructor(private readonly decisionStore: AtomicUnitGovernedDecisionStore) {}

  async getEffectiveRollout(
    input: Readonly<AtomicUnitRolloutKey>
  ): Promise<AtomicUnitEffectiveRollout> {
    const key = normalizeKey(input)
    let decision: Readonly<AtomicUnitGovernedRolloutDecision> | null
    try {
      decision = await timeLogolytics('sara.knowledge.rollout',
        () => this.decisionStore.findEffectiveDecision(deepFreeze({ ...key })))
    } catch {
      return disabled(
        key,
        'decision_store_unavailable',
        'Atomic Units are disabled because the governed decision store is unavailable.'
      )
    }

    if (!decision) {
      return disabled(
        key,
        'decision_missing',
        'Atomic Units are disabled until a governed decision enables this exact tenant, capability, and version.'
      )
    }
    if (!sameKey(decision, key) || !decisionIsComplete(decision)) {
      return disabled(
        key,
        'decision_invalid',
        'Atomic Units are disabled because the governed decision is incomplete or does not match the exact rollout key.',
        decision
      )
    }
    if (decision.emergency_disabled) {
      return disabled(
        key,
        'emergency_disabled',
        'Atomic Units are emergency-disabled by the governed decision.',
        decision
      )
    }
    return applied(key, decision)
  }

  async isExecutionAllowed(
    input: Readonly<AtomicUnitRolloutKey>,
    role: AtomicUnitRolloutExecutionRole
  ): Promise<boolean> {
    const rollout = await this.getEffectiveRollout(input)
    if (role === 'fixture') return rollout.fixture_evaluation_enabled
    if (role === 'shadow') return rollout.shadow_evaluation_enabled
    if (role === 'materializer') return rollout.materialization_enabled
    return rollout.consumer_read_enabled
  }
}
