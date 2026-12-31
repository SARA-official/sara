export type ReplayMode = 'strict' | 'tolerant'

export interface ReplayArtifact {
  label: string
  intent: unknown
  anchors: unknown
  policy_gate: 'instant' | 'confirm' | 'proposal_required'
  tool_calls: Array<{ type: string; payload?: unknown }>
  execution_status: 'noop' | 'queued' | 'executed' | 'error'
  semantic_keys?: string[]
}

export interface ReplayComparisonResult {
  ok: boolean
  reasons: string[]
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
}

export function compareReplayArtifacts(
  baseline: ReplayArtifact,
  candidate: ReplayArtifact,
  mode: ReplayMode
): ReplayComparisonResult {
  const reasons: string[] = []

  if (stableJson(baseline.intent) !== stableJson(candidate.intent)) {
    reasons.push('intent_mismatch')
  }
  if (stableJson(baseline.anchors) !== stableJson(candidate.anchors)) {
    reasons.push('anchor_resolution_mismatch')
  }
  if (baseline.policy_gate !== candidate.policy_gate) {
    reasons.push('policy_gate_mismatch')
  }

  if (mode === 'strict') {
    if (stableJson(baseline.tool_calls) !== stableJson(candidate.tool_calls)) {
      reasons.push('tool_sequence_mismatch')
    }
    if (baseline.execution_status !== candidate.execution_status) {
      reasons.push('execution_status_mismatch')
    }
  } else {
    const baselineTypes = baseline.tool_calls.map((item) => item.type)
    const candidateTypes = candidate.tool_calls.map((item) => item.type)
    if (stableJson(baselineTypes) !== stableJson(candidateTypes)) {
      reasons.push('tool_decision_class_mismatch')
    }
    const baselineSemantic = (baseline.semantic_keys || []).slice().sort()
    const candidateSemantic = (candidate.semantic_keys || []).slice().sort()
    if (stableJson(baselineSemantic) !== stableJson(candidateSemantic)) {
      reasons.push('semantic_result_mismatch')
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
  }
}
