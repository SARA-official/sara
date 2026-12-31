import type { RetrievalBudgetDefinition, RetrievalBudgetProfile } from './RetrievalGatewayContracts'

// The `atomic` branch (Atomic Unit representations, AU-M05 / C10) is a member of
// every profile except `fast`. Membership here is the budget's capability; the
// gateway withholds the branch unless the consumer's rollout cell admits it, so
// a withheld run executes exactly the pre-C10 branch set.
const DEFINITIONS: Record<RetrievalBudgetProfile, RetrievalBudgetDefinition> = {
  fast: {
    profile: 'fast',
    total_timeout_ms: 1_500,
    branch_timeout_ms: { sparse: 1_350, dense: 0, graph: 0, atomic: 0 },
    candidate_limit: 40,
    result_limit: 10,
    branches: ['sparse'],
    allow_raw_body_scan: false,
    allow_source_file_fallback: false,
    allow_visual_rendering: false,
    background_continuation: false,
  },
  balanced: {
    profile: 'balanced',
    total_timeout_ms: 5_000,
    branch_timeout_ms: { sparse: 3_000, dense: 4_000, graph: 0, atomic: 3_000 },
    candidate_limit: 80,
    result_limit: 20,
    branches: ['sparse', 'dense', 'atomic'],
    allow_raw_body_scan: false,
    allow_source_file_fallback: false,
    allow_visual_rendering: false,
    background_continuation: false,
  },
  deep: {
    profile: 'deep',
    total_timeout_ms: 30_000,
    branch_timeout_ms: { sparse: 8_000, dense: 12_000, graph: 8_000, atomic: 8_000 },
    candidate_limit: 200,
    result_limit: 50,
    branches: ['sparse', 'dense', 'graph', 'atomic'],
    allow_raw_body_scan: true,
    allow_source_file_fallback: true,
    allow_visual_rendering: false,
    background_continuation: true,
  },
  forensic: {
    profile: 'forensic',
    total_timeout_ms: 120_000,
    branch_timeout_ms: { sparse: 20_000, dense: 30_000, graph: 20_000, atomic: 20_000 },
    candidate_limit: 500,
    result_limit: 100,
    branches: ['sparse', 'dense', 'graph', 'atomic'],
    allow_raw_body_scan: true,
    allow_source_file_fallback: true,
    allow_visual_rendering: true,
    background_continuation: true,
  },
  background_exhaustive: {
    profile: 'background_exhaustive',
    total_timeout_ms: 30 * 60_000,
    branch_timeout_ms: { sparse: 120_000, dense: 180_000, graph: 120_000, atomic: 120_000 },
    candidate_limit: 2_000,
    result_limit: 250,
    branches: ['sparse', 'dense', 'graph', 'atomic'],
    allow_raw_body_scan: true,
    allow_source_file_fallback: true,
    allow_visual_rendering: true,
    background_continuation: true,
  },
}

export function getRetrievalBudgetProfile(
  profile: RetrievalBudgetProfile
): RetrievalBudgetDefinition {
  return {
    ...DEFINITIONS[profile],
    branch_timeout_ms: { ...DEFINITIONS[profile].branch_timeout_ms },
    branches: [...DEFINITIONS[profile].branches],
  }
}

export function constrainRetrievalResultLimit(
  profile: RetrievalBudgetProfile,
  requested: number | undefined
): number {
  const maximum = DEFINITIONS[profile].result_limit
  if (!Number.isSafeInteger(requested) || Number(requested) <= 0) return maximum
  return Math.min(Number(requested), maximum)
}
