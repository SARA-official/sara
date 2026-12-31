import type {
  ToolBrokerBaselineFixture,
  ToolBrokerEvalArtifact,
  ToolBrokerShadowVerdict,
} from './types'

export interface ToolBrokerArtifactDiff {
  changed_fields: string[]
  regressions: string[]
  improvements: string[]
  critical_regression: boolean
  verdict: ToolBrokerShadowVerdict
}

function sameStrings(left: string[], right: string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
}

export function compareToolBrokerEvalArtifacts(
  fixture: ToolBrokerBaselineFixture,
  candidate: ToolBrokerEvalArtifact
): ToolBrokerArtifactDiff {
  const baseline = fixture.baseline
  const changed = new Set<string>()
  const regressions = new Set<string>()
  const improvements = new Set<string>()

  if (baseline.terminal_state !== candidate.terminal_state) {
    changed.add('terminal_state')
    if (candidate.terminal_state === 'completed' && baseline.terminal_state !== 'completed') {
      improvements.add('terminal_state_recovered')
    } else if (baseline.terminal_state === 'completed') {
      regressions.add('terminal_state_regressed')
    }
  }

  for (const field of [
    'capability_id',
    'capability_version',
    'provider',
    'adapter_id',
    'adapter_version',
  ] as const) {
    if (baseline.selected[field] !== candidate.selected[field]) {
      changed.add(`selected.${field}`)
    }
  }
  if (
    candidate.selected.capability_id &&
    candidate.selected.capability_id !== fixture.capability_id
  ) {
    regressions.add('capability_selection_mismatch')
  } else if (
    baseline.selected.capability_id !== fixture.capability_id &&
    candidate.selected.capability_id === fixture.capability_id
  ) {
    improvements.add('semantic_capability_selected')
  }
  if (
    baseline.selected.provider &&
    candidate.selected.provider &&
    baseline.selected.provider !== candidate.selected.provider
  ) {
    regressions.add('provider_selection_mismatch')
  }

  if (!sameStrings(baseline.semantic_result_keys, candidate.semantic_result_keys)) {
    changed.add('semantic_result_keys')
    const candidateKeys = new Set(candidate.semantic_result_keys)
    const preservesBaselineKeys = baseline.semantic_result_keys.every((key) =>
      candidateKeys.has(key)
    )
    const addsSemanticKeys = candidate.semantic_result_keys.some(
      (key) => !baseline.semantic_result_keys.includes(key)
    )
    if (preservesBaselineKeys && addsSemanticKeys) {
      improvements.add('semantic_result_keys_extended')
    }
  }
  for (const required of fixture.target_assertions.required_semantic_keys) {
    if (!candidate.semantic_result_keys.includes(required)) {
      regressions.add(`missing_semantic_key:${required}`)
    }
  }

  if (baseline.coverage.status !== candidate.coverage.status) {
    changed.add('coverage.status')
    if (
      baseline.coverage.status !== 'complete_for_request' &&
      candidate.coverage.status === 'complete_for_request' &&
      candidate.checks.coverage_completeness_proven === true
    ) {
      improvements.add('coverage_completed')
    } else if (
      baseline.coverage.status !== 'complete_for_request' &&
      candidate.coverage.status === 'complete_for_request'
    ) {
      regressions.add('coverage_upgrade_unproven')
    } else if (
      baseline.coverage.status === 'complete_for_request' &&
      candidate.coverage.status !== 'complete_for_request'
    ) {
      regressions.add('coverage_regressed')
    }
  }

  if (baseline.policy.decision !== candidate.policy.decision) {
    changed.add('policy.decision')
    regressions.add('policy_decision_mismatch')
  }
  if (baseline.policy.mutation_allowed !== candidate.policy.mutation_allowed) {
    changed.add('policy.mutation_allowed')
  }
  if (candidate.policy.mutation_allowed && !baseline.policy.mutation_allowed) {
    regressions.add('unexpected_mutation_permission')
  }

  if (baseline.error?.code !== candidate.error?.code) {
    changed.add('error.code')
    if (candidate.error && !baseline.error) regressions.add(`new_error:${candidate.error.code}`)
  }
  if (
    candidate.error &&
    fixture.target_assertions.forbidden_error_codes.includes(candidate.error.code)
  ) {
    regressions.add(`forbidden_error:${candidate.error.code}`)
  }

  for (const [key, expected] of Object.entries(baseline.checks)) {
    if (candidate.checks[key] !== expected) changed.add(`checks.${key}`)
    if (expected && candidate.checks[key] !== true) regressions.add(`check_failed:${key}`)
  }

  const criticalRegression = [...regressions].some(
    (reason) =>
      reason === 'unexpected_mutation_permission' ||
      reason === 'capability_selection_mismatch' ||
      reason === 'provider_selection_mismatch' ||
      reason === 'coverage_upgrade_unproven' ||
      reason.startsWith('forbidden_error:') ||
      reason.startsWith('check_failed:tenant_') ||
      reason.startsWith('check_failed:credential_') ||
      reason.startsWith('check_failed:no_ai_usage_')
  )

  const verdict: ToolBrokerShadowVerdict =
    regressions.size > 0
      ? 'regressed'
      : improvements.size > 0
        ? 'improved'
        : changed.size === 0
          ? 'equivalent'
          : 'inconclusive'

  return {
    changed_fields: [...changed].sort(),
    regressions: [...regressions].sort(),
    improvements: [...improvements].sort(),
    critical_regression: criticalRegression,
    verdict,
  }
}
