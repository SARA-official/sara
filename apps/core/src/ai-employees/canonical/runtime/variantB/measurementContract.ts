/**
 * Variant B A/B/C measurement contract.
 *
 * Offline tests can validate the experiment shape and aggregation; they never claim live latency,
 * token, Main-call or quality-in-run results. Those stay `live-testaccount` and not-measured until
 * a real test-account A/B run.
 */
export const VARIANT_B_ARMS = [
  { id: 'A', label: 'current_injection' },
  { id: 'B', label: 'minimal_prompt_parallel_prewarm_on_demand' },
  { id: 'C', label: 'minimal_prompt_without_prewarm' },
] as const

export const VARIANT_B_PROMPT_CASES = [
  'b5-image',
  '5kw',
  'rule-agreement',
  'no-knowledge',
  'rules-could-match-changes',
] as const

export const VARIANT_B_REQUIRED_METRICS = [
  'first_llm_request_ms',
  'request_bytes',
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'prep_ms',
  'warm_ms',
  'tool_wait_ms',
  'first_token_ms',
  'first_text_ms',
  'answer_ms',
  'e2e_ms',
  'main_calls',
  'jev_calls',
  'tool_calls',
  'reads',
  'read_duplicates',
  'image_facts',
  'rule1_ok',
  'rules_used',
  'agreements_used',
  'rls_s83_noai_source_ok',
  's18_jev_receipts_ok',
] as const

export const VARIANT_B_METRIC_CLASSIFICATION: Readonly<Record<string, 'offline' | 'live-testaccount'>> = {
  prompt_body_exclusion: 'offline',
  on_demand_source_provenance: 'offline',
  empty_display_not_absence: 'offline',
  no_silent_fallback: 'offline',
  cursor_full_access: 'offline',
  rls_tenant_s83_noai_visibility_source_deleted_trash_revision: 'offline',
  preparing_state: 'offline',
  parallel_start_order: 'offline',
  measurement_contract: 'offline',
  main_calls: 'live-testaccount',
  jev_calls: 'live-testaccount',
  tool_calls: 'live-testaccount',
  reads: 'live-testaccount',
  read_duplicates: 'live-testaccount',
  input_tokens: 'live-testaccount',
  cached_input_tokens: 'live-testaccount',
  output_tokens: 'live-testaccount',
  reasoning_tokens: 'live-testaccount',
  first_llm_request_ms: 'live-testaccount',
  first_token_ms: 'live-testaccount',
  first_text_ms: 'live-testaccount',
  answer_ms: 'live-testaccount',
  e2e_ms: 'live-testaccount',
  prep_ms: 'live-testaccount',
  warm_ms: 'live-testaccount',
  tool_wait_ms: 'live-testaccount',
  image_facts: 'live-testaccount',
  rule1_ok: 'live-testaccount',
  rules_used: 'live-testaccount',
  agreements_used: 'live-testaccount',
  rls_s83_noai_source_ok: 'live-testaccount',
  s18_jev_receipts_ok: 'live-testaccount',
}

export type VariantBMetricClassification = 'offline' | 'live-testaccount'

export interface VariantBRun {
  id?: string
  arm: string
  prompt_case: string
  account: string
  metrics: Record<string, unknown>
}

export interface VariantBMetricSummary {
  median: number | null
  p90: number | null
}

export interface VariantBGroupSummary {
  arm: string
  prompt_case: string
  account: string
  runs: number
  metrics: Record<string, VariantBMetricSummary>
}

export interface VariantBExperimentSummary {
  groups: VariantBGroupSummary[]
}

export interface VariantBExperimentValidation {
  ok: boolean
  errors: string[]
}

export function classifyVariantBMetric(metric: string): VariantBMetricClassification {
  return VARIANT_B_METRIC_CLASSIFICATION[metric] ?? 'live-testaccount'
}

function nearestRankP90(sorted: readonly number[]): number | null {
  if (!sorted.length) return null
  const rank = Math.ceil(0.9 * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null
}

function median(sorted: readonly number[]): number | null {
  if (!sorted.length) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2
}

function groupKey(run: VariantBRun): string {
  return `${run.arm}|${run.prompt_case}|${run.account}`
}

function numericMetrics(runs: readonly VariantBRun[]): string[] {
  const keys = new Set<string>()
  for (const run of runs) {
    for (const [key, value] of Object.entries(run.metrics ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value)) keys.add(key)
    }
  }
  return [...keys].sort()
}

export function summarizeVariantBRuns(runs: readonly VariantBRun[]): VariantBExperimentSummary {
  const groups = new Map<string, VariantBRun[]>()
  for (const run of runs) {
    const key = groupKey(run)
    const group = groups.get(key)
    if (group) group.push(run)
    else groups.set(key, [run])
  }
  return {
    groups: [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, groupRuns]) => {
        const first = groupRuns[0]!
        const metrics: Record<string, VariantBMetricSummary> = {}
        for (const metric of numericMetrics(groupRuns)) {
          const values = groupRuns
            .map(run => run.metrics?.[metric])
            .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
            .sort((a, b) => a - b)
          metrics[metric] = { median: median(values), p90: nearestRankP90(values) }
        }
        return {
          arm: first.arm,
          prompt_case: first.prompt_case,
          account: first.account,
          runs: groupRuns.length,
          metrics,
        }
      }),
  }
}

export function validateVariantBExperiment(runs: readonly VariantBRun[]): VariantBExperimentValidation {
  const errors: string[] = []
  const arms = new Set<string>(VARIANT_B_ARMS.map(arm => arm.id))
  for (const arm of arms) {
    if (!runs.some(run => run.arm === arm)) errors.push(`missing arm ${arm}: the experiment requires arms A, B and C`)
  }
  const cells = new Map<string, VariantBRun[]>()
  for (const run of runs) {
    if (!arms.has(run.arm)) errors.push(`run ${run.id ?? '(unnamed)'} has unknown arm ${run.arm}`)
    if (!run.prompt_case) errors.push(`run ${run.id ?? '(unnamed)'} is missing prompt_case`)
    if (!run.account) errors.push(`run ${run.id ?? '(unnamed)'} is missing account`)
    const key = groupKey(run)
    const cell = cells.get(key)
    if (cell) cell.push(run)
    else cells.set(key, [run])
  }
  for (const [key, cell] of cells) {
    if (cell.length < 3 || cell.length > 5) {
      errors.push(`cell ${key} has ${cell.length} runs; each arm|prompt_case|account cell requires 3-5 runs`)
    }
    for (const run of cell) {
      for (const metric of VARIANT_B_REQUIRED_METRICS) {
        const value = run.metrics?.[metric]
        if (value === undefined || value === null) {
          errors.push(`run ${run.id ?? '(unnamed)'} is missing required metric ${metric}`)
        }
      }
    }
  }
  return { ok: errors.length === 0, errors }
}
