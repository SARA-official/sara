/**
 * The canonical-agent injection outcome, made observable (AU5 C13-a).
 *
 * `AtomicUnitCanonicalAgentContextInjectionService` decides, once per chat turn, whether the
 * verified-facts bundle reaches the prompt and what it had to leave out. Until this module that
 * whole envelope was discarded at `loop.ts` — only `enabled` and `items` were read — so the exact
 * cell that ran, the stage it ran at, the reason it did not run, and every count it produced were
 * unprovable after the fact.
 *
 * The envelope travels on the channel AU5 C11 already built: ONE `tool_broker_run` per turn whose
 * `coverage_json` is this object. It is content-free by construction — counts, statuses, reason
 * codes, identifiers and one opaque continuation cursor. It never carries item text, prompt text,
 * provider text, or anything derived from them, and the projection that reads it back emits this
 * whitelist and nothing else.
 *
 * Prompt composition is not a provider execution, so this run adds no provider call: it is written
 * after the injection has already been decided, from numbers the service produced in memory.
 */

import type { AtomicUnitCanonicalAgentContextInjection } from './AtomicUnitCanonicalAgentContextInjectionService'
import type { AtomicUnitConsumerCohort } from './AtomicUnitConsumerRoutingService'

export const ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA =
  'sara.atomic-unit-canonical-agent-injection.v1' as const

/**
 * A second adapter key on C11's recorder rather than a second recorder. The semantic resolution
 * and the injection are two different verdicts about one turn — the read, and what the prompt was
 * allowed to carry — and the projection tells them apart by the coverage schema above.
 */
export const ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_KEY =
  'atomic-units.canonical-agent-context'
export const ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_VERSION = '1.0.0'

/** A continuation cursor is an opaque scope string, never content. Bounded like every other ref. */
const MAX_CONTINUATION_REF_CHARS = 300
const MAX_REASON_CHARS = 120
const MAX_IDENTIFIER_CHARS = 200

/**
 * Content-free disclosure fields for one injection.
 *
 * The envelope lands in `tool_broker_run.coverage_json`. The chat runtime projection reads
 * the fields it needs from this envelope.
 */
export interface AtomicUnitCanonicalAgentInjectionCoverage {
  schema: typeof ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA
  scope: 'atomic_canonical_agent_injection'
  /** Whether the verified-facts bundle reached the prompt on this turn. */
  enabled: boolean
  rollout_cell_id: string
  rollout_stage: string
  rollout_decision_revision: string | null
  fallback_reason: string | null
  included_unit_count: number
  omitted_item_count: number
  omitted_unit_count: number
  omission_reason?: AtomicUnitCanonicalAgentContextInjection['omission_reason']
  continuation_ref: string | null
  prompt_budget_cap_chars: number
}

function boundedString(value: string | null | undefined, maxChars: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars)
}

function boundedCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(value)
}

/**
 * The content-free coverage of one injection.
 *
 * Every field is copied from the service's own envelope; nothing is re-derived and nothing is read
 * off the items. `items` themselves are deliberately not reachable from here — the parameter type
 * carries them, this function never touches them.
 */
export function canonicalAgentInjectionCoverage(
  injection: Readonly<AtomicUnitCanonicalAgentContextInjection>
): AtomicUnitCanonicalAgentInjectionCoverage {
  return Object.freeze({
    schema: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
    scope: 'atomic_canonical_agent_injection' as const,
    enabled: injection.enabled === true,
    rollout_cell_id: boundedString(injection.rollout_cell_id, MAX_IDENTIFIER_CHARS) ?? '',
    rollout_stage: boundedString(injection.rollout_stage, MAX_IDENTIFIER_CHARS) ?? 'unavailable',
    rollout_decision_revision: boundedString(
      injection.rollout_decision_revision,
      MAX_IDENTIFIER_CHARS
    ),
    fallback_reason: boundedString(injection.fallback_reason, MAX_REASON_CHARS),
    included_unit_count: boundedCount(injection.included_unit_count),
    omitted_item_count: boundedCount(injection.omitted_item_count),
    omitted_unit_count: boundedCount(injection.omitted_unit_count),
    ...(injection.omission_reason === 'claim_disclosure_changed' ? { omission_reason: injection.omission_reason } : {}),
    continuation_ref: boundedString(injection.continuation_ref, MAX_CONTINUATION_REF_CHARS),
    prompt_budget_cap_chars: boundedCount(injection.prompt_budget_cap_chars),
  })
}

/**
 * The Broker status of the injection run.
 *
 * `failed` only for a fallback the injection itself named — the cell being off is a governed
 * decision, not a failure, and marking it failed would make every un-granted tenant look broken.
 * `partial` whenever the bundle reached the prompt but left something behind.
 */
export function canonicalAgentInjectionBrokerStatus(
  coverage: Readonly<AtomicUnitCanonicalAgentInjectionCoverage>
): 'completed' | 'partial' | 'failed' {
  if (coverage.fallback_reason) return 'failed'
  if (!coverage.enabled) return 'completed'
  if (
    coverage.omitted_item_count > 0 ||
    coverage.omitted_unit_count > 0 ||
    coverage.continuation_ref
  ) {
    return 'partial'
  }
  return 'completed'
}

/** Content-free intent for the injection run: identities, the cohort, and the applied cap. */
export function canonicalAgentInjectionIntent(
  input: Readonly<{
    cohort: AtomicUnitConsumerCohort
    prompt_budget_chars: number
    coverage: Readonly<AtomicUnitCanonicalAgentInjectionCoverage>
  }>
): Record<string, unknown> {
  return {
    operation: 'atomic_canonical_agent_injection',
    coverage_schema: input.coverage.schema,
    cohort: input.cohort,
    rollout_cell_id: input.coverage.rollout_cell_id,
    rollout_stage: input.coverage.rollout_stage,
    rollout_decision_revision: input.coverage.rollout_decision_revision,
    prompt_budget_chars: boundedCount(input.prompt_budget_chars),
    prompt_budget_cap_chars: input.coverage.prompt_budget_cap_chars,
  }
}

/** The status message of the injection run. A closed vocabulary, never prose about content. */
export function canonicalAgentInjectionStatusMessage(
  coverage: Readonly<AtomicUnitCanonicalAgentInjectionCoverage>
): string {
  return coverage.enabled
    ? `atomic canonical-agent injection applied at ${coverage.rollout_stage}`
    : `atomic canonical-agent injection disabled at ${coverage.rollout_stage}`
}
