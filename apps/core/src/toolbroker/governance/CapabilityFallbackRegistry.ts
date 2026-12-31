import { getToolBrokerCapabilityOwner } from './CapabilityOwnershipRegistry'

export type ToolBrokerCohortStage = 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default'
export type ToolBrokerFallbackRestoreMode = 'normal' | 'emergency_restore' | 'admin_debug'
export type ToolBrokerFallbackRetirementAction = 'retire' | 'restore'

export interface ToolBrokerFallbackRetirementState {
  capability_id: string
  capability_version: string
  fallback_capability_id: string
  fallback_capability_version: string
  decision_id: string
  action: ToolBrokerFallbackRetirementAction
}

export interface ToolBrokerCapabilityFallback {
  capability_id: string
  capability_version: string
  fallback_capability_id: string
  fallback_capability_version: string
  fallback_entrypoint: string
  scope: 'capability_local'
  model_visible: false
  retirement: 'explicit_decision_required'
  minimum_zero_reader_window_ms: number
  restore_modes: readonly ['emergency_restore', 'admin_debug']
}

const ONE_DAY_MS = 24 * 60 * 60 * 1_000

export const toolBrokerCapabilityFallbacks: readonly ToolBrokerCapabilityFallback[] = [
  {
    capability_id: 'dolibarr.invoice.semantic',
    capability_version: '1.0.0',
    fallback_capability_id: 'dolibarr.invoice.latest_n',
    fallback_capability_version: 'legacy-baseline',
    fallback_entrypoint: 'uconnector_connection_action',
    scope: 'capability_local',
    model_visible: false,
    retirement: 'explicit_decision_required',
    minimum_zero_reader_window_ms: ONE_DAY_MS,
    restore_modes: ['emergency_restore', 'admin_debug'],
  },
  {
    capability_id: 'pipedrive.interaction.semantic',
    capability_version: '1.0.0',
    fallback_capability_id: 'pipedrive.interaction.search',
    fallback_capability_version: 'legacy-baseline',
    fallback_entrypoint: 'uconnector_connection_action',
    scope: 'capability_local',
    model_visible: false,
    retirement: 'explicit_decision_required',
    minimum_zero_reader_window_ms: ONE_DAY_MS,
    restore_modes: ['emergency_restore', 'admin_debug'],
  },
]

export function getToolBrokerCapabilityFallback(
  capabilityId: string,
  capabilityVersion: string
): ToolBrokerCapabilityFallback | null {
  return (
    toolBrokerCapabilityFallbacks.find(
      (fallback) =>
        fallback.capability_id === capabilityId && fallback.capability_version === capabilityVersion
    ) ?? null
  )
}

export interface ToolBrokerCohortSemantics {
  stage: ToolBrokerCohortStage
  shadow_evaluation_only: boolean
  user_execution_allowed: boolean
  semantic_primary: boolean
  semantic_default: boolean
}

export function resolveToolBrokerCohortSemantics(
  stage: ToolBrokerCohortStage
): ToolBrokerCohortSemantics {
  return {
    stage,
    shadow_evaluation_only: stage === 'shadow',
    user_execution_allowed: stage === 'canary' || stage === 'preferred' || stage === 'default',
    semantic_primary: stage === 'preferred' || stage === 'default',
    semantic_default: stage === 'default',
  }
}

export interface ToolBrokerFallbackAccess {
  lifecycle: 'active' | 'logically_retired'
  execution_allowed: boolean
  model_visible: false
  reason: string
}

export function resolveToolBrokerFallbackAccess(input: {
  fallback: ToolBrokerCapabilityFallback
  stage: ToolBrokerCohortStage
  retirementState?: ToolBrokerFallbackRetirementState | null
  restoreMode?: ToolBrokerFallbackRestoreMode
}): ToolBrokerFallbackAccess {
  const restoreMode = input.restoreMode ?? 'normal'
  const retired = input.retirementState?.action === 'retire'
  if (restoreMode === 'emergency_restore' || restoreMode === 'admin_debug') {
    return {
      lifecycle: retired ? 'logically_retired' : 'active',
      execution_allowed: input.fallback.restore_modes.includes(restoreMode),
      model_visible: false,
      reason: `${restoreMode}:operator_or_internal_only`,
    }
  }
  return {
    lifecycle: retired ? 'logically_retired' : 'active',
    execution_allowed: !retired && input.stage !== 'shadow' && input.stage !== 'disabled',
    model_visible: false,
    reason: retired
      ? 'explicit_logical_retirement'
      : input.stage === 'shadow'
        ? 'shadow_has_no_user_fallback'
        : input.stage === 'disabled'
          ? 'capability_disabled'
          : 'capability_local_internal_fallback',
  }
}

export interface ToolBrokerFallbackMetricInput {
  semantic_invocations: number
  fallback_invocations: number
  fallback_successes: number
  fallback_failures: number
  emergency_restorations: number
  debug_restorations: number
}

export function buildToolBrokerFallbackMetrics(input: ToolBrokerFallbackMetricInput) {
  const attempted = Math.max(0, input.fallback_invocations)
  const total = Math.max(0, input.semantic_invocations) + attempted
  return {
    ...input,
    fallback_rate: total === 0 ? 0 : attempted / total,
    fallback_success_rate: attempted === 0 ? 0 : Math.max(0, input.fallback_successes) / attempted,
    terminal_fallback_outcomes:
      Math.max(0, input.fallback_successes) + Math.max(0, input.fallback_failures),
  }
}

export function assertToolBrokerCapabilityFallbackRegistry(): void {
  const seen = new Set<string>()
  for (const fallback of toolBrokerCapabilityFallbacks) {
    const key = `${fallback.capability_id}@${fallback.capability_version}`
    if (seen.has(key)) throw new Error(`Duplicate capability-local fallback: ${key}.`)
    seen.add(key)
    if (!getToolBrokerCapabilityOwner(fallback.capability_id, fallback.capability_version)) {
      throw new Error(`Fallback semantic capability owner is missing: ${key}.`)
    }
    const legacyOwner = getToolBrokerCapabilityOwner(
      fallback.fallback_capability_id,
      fallback.fallback_capability_version
    )
    if (!legacyOwner || legacyOwner.exposure !== 'fixture_only') {
      throw new Error(`Fallback ${key} must point to a fixture-only compatibility owner.`)
    }
    if (fallback.model_visible !== false) {
      throw new Error(`Raw fallback ${key} cannot be model-facing.`)
    }
    if (
      !Number.isInteger(fallback.minimum_zero_reader_window_ms) ||
      fallback.minimum_zero_reader_window_ms < ONE_DAY_MS
    ) {
      throw new Error(`Fallback ${key} must require at least one full zero-reader day.`)
    }
  }
}
