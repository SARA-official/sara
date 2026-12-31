import type {
  CanonicalAgentContextItem,
  CanonicalAgentContextTrust,
} from '../../toolbroker/harness/CanonicalAgentContextBuilder'
import type {
  AtomicUnitConsumerCohort,
  AtomicUnitConsumerRouteCell,
  AtomicUnitConsumerRouteDecision,
} from './AtomicUnitConsumerRoutingService'
import { atomicUnitConsumerRouteFenceMatches } from './AtomicUnitConsumerRoutingService'
import {
  ATOMIC_UNIT_AU5_CAPABILITIES,
  resolveAtomicUnitAu5Route,
  type AtomicUnitAu5RouteResolver,
} from './AtomicUnitAu5Routing'

export const ATOMIC_UNIT_CANONICAL_AGENT_CONTEXT_SCHEMA =
  'sara.atomic-unit-canonical-agent-context.v1' as const

const MAX_ATOMIC_CONTEXT_ITEMS = 12
const MAX_ATOMIC_CONTEXT_CHARS = 12_000
const CANONICAL_AGENT_CONTEXT_HEADER = '\n[VERIFIED FACTS BUNDLE]'

interface BuiltCanonicalAgentContextItems {
  items: readonly CanonicalAgentContextItem[]
  included_unit_count: number
  omitted_item_count: number
  omitted_unit_count: number
  continuation_ref: string | null
}

export interface AtomicUnitCanonicalAgentAssertion {
  unit_id: string
  label_key: string
  rendered_value: string
  trust: CanonicalAgentContextTrust
  source_refs: readonly string[]
}

export interface AtomicUnitCanonicalAgentHistoricalEvent {
  event_id: string
  /** Null when the producing contract carries no event timestamp (the frozen semantic result). */
  observed_at: string | null
  label_key: string
  rendered_value: string
  trust: CanonicalAgentContextTrust
  source_refs: readonly string[]
}

export interface AtomicUnitCanonicalAgentContextInput {
  schema: 'sara.atomic-context-result.v1' | 'sara.atomic-context-result.v2'
  units: readonly AtomicUnitCanonicalAgentAssertion[]
  events?: readonly AtomicUnitCanonicalAgentHistoricalEvent[]
  contradictions: readonly {
    contradiction_group_id: string
    rendered_values: readonly string[]
    source_refs: readonly string[]
  }[]
  coverage: {
    status: 'complete' | 'partial' | 'unavailable'
    limitations: readonly string[]
  }
  omissions: {
    total_count: number
  }
  continuation_ref: string | null
  recovery_ref?: string | null
}

export interface AtomicUnitCanonicalAgentContextInjection {
  schema: typeof ATOMIC_UNIT_CANONICAL_AGENT_CONTEXT_SCHEMA
  enabled: boolean
  items: readonly CanonicalAgentContextItem[]
  included_unit_count: number
  omitted_item_count: number
  omitted_unit_count: number
  omission_reason?: 'claim_disclosure_changed'
  continuation_ref: string | null
  prompt_budget_cap_chars: number
  rollout_cell_id: string
  fallback_reason: string | null
  rollout_cell: Readonly<AtomicUnitConsumerRouteCell> | null
  rollout_stage: string
  rollout_decision_revision: string | null
}

function normalizedRefs(refs: readonly string[]): string[] {
  return [...new Set(refs.map((ref) => ref.trim().slice(0, 300)).filter(Boolean))]
    .sort()
    .slice(0, 32)
}

function renderedItemChars(item: CanonicalAgentContextItem, index: number): number {
  const refs = item.refs?.length ? `; refs=${item.refs.join(',')}` : ''
  return `\n  - ${index + 1} [trust=${item.trust}; kind=${item.kind}; instruction_authority=false${refs}]:\n${item.content}`
    .length
}

function buildItems(
  input: AtomicUnitCanonicalAgentContextInput,
  charBudget: number
): BuiltCanonicalAgentContextItems {
  type Candidate = CanonicalAgentContextItem & {
    unit: boolean
    omission_category: 'current' | 'historical' | 'contradiction' | 'coverage' | 'upstream'
  }
  const units: Candidate[] = []
  const events: Candidate[] = []
  const safety: Candidate[] = []
  let omittedUnits = 0
  let invalidCurrent = 0
  let invalidHistorical = 0

  for (const unit of input.units) {
    const refs = normalizedRefs(unit.source_refs)
    if (
      !unit.unit_id.trim() ||
      !unit.label_key.trim() ||
      !unit.rendered_value.trim() ||
      !refs.length
    ) {
      omittedUnits += 1
      invalidCurrent += 1
      continue
    }
    units.push({
      kind: 'verified_fact',
      trust: unit.trust,
      content: `[${unit.label_key}] ${unit.rendered_value}`,
      refs: [`atomic_unit:${unit.unit_id}`, ...refs],
      unit: true,
      omission_category: 'current',
    })
  }

  for (const event of input.events ?? []) {
    const refs = normalizedRefs(event.source_refs)
    if (
      !event.event_id.trim() ||
      !event.label_key.trim() ||
      !event.rendered_value.trim() ||
      !refs.length
    ) {
      omittedUnits += 1
      invalidHistorical += 1
      continue
    }
    events.push({
      kind: 'verified_fact',
      trust: event.trust,
      content: `[historical_event${event.observed_at ? ` ${event.observed_at}` : ''}] [${event.label_key}] ${event.rendered_value}`,
      refs: [`atomic_event:${event.event_id}`, ...refs],
      unit: true,
      omission_category: 'historical',
    })
  }

  const possibleOmissions =
    input.units.length + (input.events?.length ?? 0) + input.contradictions.length + 2
  const omissionPlaceholder = {
    item_count: possibleOmissions,
    current_fact_count: possibleOmissions,
    historical_event_count: possibleOmissions,
    contradiction_count: possibleOmissions,
    other_count: possibleOmissions,
    invalid_item_count: possibleOmissions,
    recovery_ref: input.recovery_ref ?? null,
  }
  const coverageContent = (omissions?: typeof omissionPlaceholder) =>
    JSON.stringify({
      status: omissions && input.coverage.status === 'complete' ? 'partial' : input.coverage.status,
      limitations: input.coverage.limitations,
      ...(omissions
        ? {
            ...(omissions.item_count > 0
              ? {
                  prompt_budget_omissions: {
                    item_count: omissions.item_count,
                    current_fact_count: omissions.current_fact_count,
                    historical_event_count: omissions.historical_event_count,
                    contradiction_count: omissions.contradiction_count,
                    other_count: omissions.other_count,
                    ...(omissions.recovery_ref &&
                    omissions.current_fact_count + omissions.historical_event_count > 0
                      ? { claim_recovery_ref: omissions.recovery_ref }
                      : {}),
                  },
                }
              : {}),
            ...(omissions.invalid_item_count > 0
              ? {
                  invalid_item_omissions: {
                    item_count: omissions.invalid_item_count,
                    reason: 'invalid_item_or_missing_source_lineage',
                  },
                }
              : {}),
          }
        : {}),
    })

  // Reserve the maximum-size local omission receipt before admitting any other item. If coverage
  // is complete after selection, its original concise representation is restored below.
  safety.push({
    kind: 'coverage',
    trust: 'system_derived',
    content: coverageContent(omissionPlaceholder),
    refs: input.continuation_ref ? [`continuation:${input.continuation_ref}`] : [],
    unit: false,
    omission_category: 'coverage',
  })

  for (const contradiction of input.contradictions) {
    const refs = normalizedRefs(contradiction.source_refs)
    if (contradiction.rendered_values.length < 2 || refs.length === 0) continue
    safety.push({
      kind: 'warning',
      trust: 'system_derived',
      content: `Unresolved contradiction ${contradiction.contradiction_group_id}: ${contradiction.rendered_values.join(' | ')}`,
      refs,
      unit: false,
      omission_category: 'contradiction',
    })
  }
  if (input.omissions.total_count > 0) {
    safety.push({
      kind: 'reference',
      trust: 'system_derived',
      content: `${input.omissions.total_count} Atomic Context item(s) were omitted upstream.`,
      refs: input.continuation_ref ? [`continuation:${input.continuation_ref}`] : [],
      unit: false,
      omission_category: 'upstream',
    })
  }

  const items: CanonicalAgentContextItem[] = []
  let usedChars = CANONICAL_AGENT_CONTEXT_HEADER.length
  let omittedItems = 0
  let omittedCurrent = 0
  let omittedHistorical = 0
  let omittedContradictions = 0
  let omittedOther = 0
  let coverageItemIndex: number | null = null
  let coverageUnavailable = false
  for (const candidate of [...safety, ...events, ...units]) {
    const item: CanonicalAgentContextItem = {
      kind: candidate.kind,
      trust: candidate.trust,
      content: candidate.content,
      refs: candidate.refs,
    }
    const renderedChars = renderedItemChars(item, items.length)
    if (
      coverageUnavailable ||
      items.length >= MAX_ATOMIC_CONTEXT_ITEMS ||
      usedChars + renderedChars > charBudget
    ) {
      omittedItems += 1
      if (candidate.unit) omittedUnits += 1
      if (candidate.omission_category === 'current') omittedCurrent += 1
      else if (candidate.omission_category === 'historical') omittedHistorical += 1
      else if (candidate.omission_category === 'contradiction') omittedContradictions += 1
      else omittedOther += 1
      if (candidate.omission_category === 'coverage') coverageUnavailable = true
      continue
    }
    if (candidate.omission_category === 'coverage') coverageItemIndex = items.length
    items.push(item)
    usedChars += renderedChars
  }

  if (coverageItemIndex !== null) {
    const hasOmissions = omittedItems + invalidCurrent + invalidHistorical > 0
    items[coverageItemIndex] = {
      ...items[coverageItemIndex],
      content: coverageContent(
        hasOmissions
          ? {
              item_count: omittedItems,
              current_fact_count: omittedCurrent,
              historical_event_count: omittedHistorical,
              contradiction_count: omittedContradictions,
              other_count: omittedOther,
              invalid_item_count: invalidCurrent + invalidHistorical,
              recovery_ref: input.recovery_ref ?? null,
            }
          : undefined
      ),
    }
  }

  return {
    items: Object.freeze(items),
    included_unit_count: items.filter((item) => item.refs?.[0]?.startsWith('atomic_unit:')).length,
    omitted_item_count: omittedItems,
    omitted_unit_count: omittedUnits,
    continuation_ref: input.continuation_ref,
  }
}

export class AtomicUnitCanonicalAgentContextInjectionService {
  constructor(private readonly routing: AtomicUnitAu5RouteResolver) {}

  async build(
    input: Readonly<{
      tenant_id: string
      cohort: AtomicUnitConsumerCohort
      prompt_budget_chars: number
      context: AtomicUnitCanonicalAgentContextInput
    }>
  ): Promise<AtomicUnitCanonicalAgentContextInjection> {
    const route = await this.resolveRoute(input.tenant_id, input.cohort)
    return this.buildWithRoute(input, route)
  }

  async buildFromReader(
    input: Readonly<{
      tenant_id: string
      cohort: AtomicUnitConsumerCohort
      prompt_budget_chars: number
      /** Called only when the route is Atomic-primary; receives the route the fence was taken on. */
      read_context: (
        route: Readonly<AtomicUnitConsumerRouteDecision>
      ) => Promise<AtomicUnitCanonicalAgentContextInput>
    }>
  ): Promise<AtomicUnitCanonicalAgentContextInjection> {
    const route = await this.resolveRoute(input.tenant_id, input.cohort)
    if (!route || route.primary_read !== 'atomic') {
      return this.disabled(route, 0, null)
    }
    const context = await input.read_context(route)
    const currentRoute = await this.resolveRoute(input.tenant_id, input.cohort)
    if (!currentRoute || !atomicUnitConsumerRouteFenceMatches(route, currentRoute)) {
      return this.disabled(
        currentRoute,
        context.units.length,
        context.continuation_ref,
        'ATOMIC_ROLLOUT_STALE'
      )
    }
    return this.buildWithRoute({ ...input, context }, currentRoute)
  }

  async resolveRoute(tenantId: string, cohort: AtomicUnitConsumerCohort) {
    try {
      return await resolveAtomicUnitAu5Route(this.routing, 'canonicalAgentContext', {
        tenantId,
        cohort,
      })
    } catch {
      console.warn('[Chat knowledge]', { event: 'failure', phase: 'route', reason: 'route_resolution_failed', tenant_id: tenantId })
      return null
    }
  }

  private disabled(
    route: Awaited<ReturnType<typeof resolveAtomicUnitAu5Route>> | null,
    omittedUnitCount: number,
    continuationRef: string | null,
    fallbackReason: string | null = null
  ): AtomicUnitCanonicalAgentContextInjection {
    return Object.freeze({
      schema: ATOMIC_UNIT_CANONICAL_AGENT_CONTEXT_SCHEMA,
      enabled: false,
      items: [],
      included_unit_count: 0,
      omitted_item_count: 0,
      omitted_unit_count: omittedUnitCount,
      continuation_ref: continuationRef,
      prompt_budget_cap_chars: 0,
      rollout_cell_id:
        route?.cell.cell_id ?? ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.cellId,
      fallback_reason: fallbackReason ?? (route ? null : 'ATOMIC_ROUTE_UNAVAILABLE'),
      rollout_cell: route?.cell ?? null,
      rollout_stage: route?.rollout.stage ?? 'unavailable',
      rollout_decision_revision: route?.rollout.decision_revision ?? null,
    })
  }

  private buildWithRoute(
    input: Readonly<{
      tenant_id: string
      cohort: AtomicUnitConsumerCohort
      prompt_budget_chars: number
      context: AtomicUnitCanonicalAgentContextInput
    }>,
    route: Awaited<ReturnType<typeof resolveAtomicUnitAu5Route>> | null
  ): AtomicUnitCanonicalAgentContextInjection {
    if (!route || route.primary_read !== 'atomic') {
      return this.disabled(route, input.context.units.length, input.context.continuation_ref)
    }

    const charBudget = Math.min(
      MAX_ATOMIC_CONTEXT_CHARS,
      Math.max(0, Math.trunc(input.prompt_budget_chars * 0.25))
    )
    return Object.freeze({
      schema: ATOMIC_UNIT_CANONICAL_AGENT_CONTEXT_SCHEMA,
      enabled: true,
      ...buildItems(input.context, charBudget),
      prompt_budget_cap_chars: charBudget,
      rollout_cell_id: route.cell.cell_id,
      fallback_reason: null,
      rollout_cell: route.cell,
      rollout_stage: route.rollout.stage,
      rollout_decision_revision: route.rollout.decision_revision,
    })
  }
}
