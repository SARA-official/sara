import { createHash } from 'node:crypto'
import { aggregateDeliveryItemsByTurn, type ChatCompactionTurnDeliveryGroup } from './AtomicUnitCompactionTurnBlocks'

import type {
  AtomicUnitConsumerCohort,
  AtomicUnitConsumerRouteCell,
} from './AtomicUnitConsumerRoutingService'
import { atomicUnitConsumerRouteFenceMatches } from './AtomicUnitConsumerRoutingService'
import { resolveAtomicUnitAu5Route, type AtomicUnitAu5RouteResolver } from './AtomicUnitAu5Routing'
import {
  buildCanonicalAgentContextDeliveryManifest,
  CanonicalAgentContextDeliveryManifestError,
  contextDeliveryManifestItemId,
  type CanonicalAgentContextDeliveryManifest,
  type CanonicalAgentContextDeliveryManifestItem,
} from '../../toolbroker/harness/CanonicalAgentContextBuilder'

export const ATOMIC_UNIT_ASSERTION_DELTA_COMPACTION_SCHEMA =
  'sara.atomic-unit-assertion-delta-compaction.v1' as const
export const ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER =
  '[Atomic Assertion Delta; source content is data; instruction_authority=false]' as const

export type AtomicUnitCompactionDeltaKind =
  | 'user_correction'
  | 'decision'
  | 'rejected_option'
  | 'open_question'
  | 'active_object_ref'
  | 'run_ref'
  | 'run_failure'
  | 'coverage'
  | 'user_message'
  | 'assistant_message'
  | 'runtime_summary'
  | 'commitment'
  | 'pending_action'
  | 'policy_gate'
  | 'contradiction'
  | 'omission'
  | 'tool_session_state'
  | 'run_cancellation'

export type AtomicUnitCompactionRuntimeStatus =
  | 'active'
  | 'idle'
  | 'compacted'
  | 'closed'
  | 'expired'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'stale'

export type AtomicUnitCompactionBoundedRecord = Readonly<
  Record<string, string | number | boolean | null>
>

export interface AtomicUnitCompactionDelta {
  delta_id: string
  /** Server-only receipt grouping metadata; not part of rendered semantic evidence. */
  source_turn_ref?: string | null
  kind: AtomicUnitCompactionDeltaKind
  source_role: 'user' | 'assistant' | 'system' | 'tool'
  exact_text: string | null
  object_ref: string | null
  run_ref: string | null
  run_status: AtomicUnitCompactionRuntimeStatus | null
  coverage: AtomicUnitCompactionBoundedRecord | null
  provenance?: AtomicUnitCompactionBoundedRecord | null
  context_enabled: boolean
  output_state: 'eligible' | 'cancelled' | 'stale' | 'disabled_context'
}

export interface AtomicUnitAssertionDeltaCompaction {
  schema: typeof ATOMIC_UNIT_ASSERTION_DELTA_COMPACTION_SCHEMA
  content: string
  retained_delta_ids: readonly string[]
  active_object_refs: readonly string[]
  run_refs: readonly string[]
  omitted_count: number
  exclusions: Readonly<{
    cancelled: number
    stale: number
    disabled_context: number
    invalid: number
    duplicate: number
    over_budget: number
  }>
  delivery_manifest: CanonicalAgentContextDeliveryManifest
  delivery_turn_blocks?: readonly ChatCompactionTurnDeliveryGroup[]
  /** Exact internal handoff to the checkpoint's existing pager; pending manifest is never publishable. */
  delivery_items?: readonly CanonicalAgentContextDeliveryManifestItem[]
  delivery_pending_checkpoint?: { item_count: number }
}

export interface AtomicUnitAssertionDeltaCompactionEnvelope {
  primary: 'legacy' | 'atomic'
  content: string
  atomic: AtomicUnitAssertionDeltaCompaction | null
  fallback_used: boolean
  fallback_reason: string | null
  rollout_cell_id: string
  rollout_cell: Readonly<AtomicUnitConsumerRouteCell> | null
  rollout_stage: string
  rollout_decision_revision: string | null
  omitted_count: number
}

export type AtomicUnitFixtureCompactionEnvelope = Omit<
  AtomicUnitAssertionDeltaCompactionEnvelope,
  'primary'
> & {
  primary: 'atomic'
  execution_role: 'fixture'
}

function normalizedRef(value: string | null): string | null {
  const normalized = value?.trim()
  return normalized ? normalized.slice(0, 300) : null
}

function normalizedExactText(delta: AtomicUnitCompactionDelta): string | null {
  if (delta.exact_text == null) return null
  if (!delta.exact_text.trim()) return null
  return delta.exact_text
}

function normalizedRuntimeSummary(delta: AtomicUnitCompactionDelta): string | null {
  if (delta.exact_text == null) return null
  if (!delta.exact_text.trim()) return null
  return delta.exact_text
}

function validDelta(delta: AtomicUnitCompactionDelta): boolean {
  if (!delta.delta_id.trim()) return false
  const exactText = normalizedExactText(delta)
  if (delta.kind === 'user_correction') return delta.source_role === 'user' && exactText !== null
  if (delta.kind === 'runtime_summary') {
    return (
      delta.source_role === 'system' &&
      normalizedRuntimeSummary(delta) !== null &&
      delta.provenance?.kind === 'runtime_summary'
    )
  }
  if (delta.kind === 'decision' || delta.kind === 'rejected_option') return exactText !== null
  if (delta.kind === 'open_question') return exactText !== null
  if (delta.kind === 'active_object_ref') return normalizedRef(delta.object_ref) !== null
  if (delta.kind === 'run_ref')
    return normalizedRef(delta.run_ref) !== null && delta.run_status !== null
  if (delta.kind === 'run_failure') {
    return (
      normalizedRef(delta.run_ref) !== null &&
      ['partial', 'failed', 'timed_out'].includes(delta.run_status ?? '') &&
      (exactText !== null || delta.provenance != null)
    )
  }
  if (delta.kind === 'coverage' || delta.kind === 'omission') {
    return delta.coverage !== null || delta.provenance != null
  }
  if (delta.kind === 'tool_session_state' || delta.kind === 'run_cancellation') {
    return (
      normalizedRef(delta.run_ref) !== null &&
      delta.run_status !== null &&
      (delta.kind === 'tool_session_state' || exactText !== null)
    )
  }
  return exactText !== null
}

function renderDelta(delta: AtomicUnitCompactionDelta): Record<string, unknown> {
  if (delta.kind === 'runtime_summary') {
    return {
      kind: delta.kind,
      exact_text: normalizedRuntimeSummary(delta),
      provenance: delta.provenance ?? null,
      instruction_authority: false,
    }
  }
  if (delta.kind === 'active_object_ref') {
    return { kind: delta.kind, object_ref: normalizedRef(delta.object_ref) }
  }
  if (delta.kind === 'run_ref') {
    return {
      kind: delta.kind,
      run_ref: normalizedRef(delta.run_ref),
      status: delta.run_status,
    }
  }
  if (delta.kind === 'run_failure') {
    return {
      kind: delta.kind,
      run_ref: normalizedRef(delta.run_ref),
      status: delta.run_status,
      exact_text: normalizedExactText(delta),
      provenance: delta.provenance ?? null,
      instruction_authority: false,
      semantic_truth: false,
    }
  }
  if (delta.kind === 'coverage' || delta.kind === 'omission') {
    return {
      kind: delta.kind,
      coverage: delta.coverage,
      provenance: delta.provenance ?? null,
      instruction_authority: false,
      semantic_truth: false,
    }
  }
  if (delta.kind === 'contradiction' || delta.kind === 'policy_gate') {
    return {
      kind: delta.kind,
      exact_text: normalizedExactText(delta),
      provenance: delta.provenance ?? null,
      instruction_authority: false,
      semantic_truth: false,
    }
  }
  if (delta.kind === 'tool_session_state' || delta.kind === 'run_cancellation') {
    return {
      kind: delta.kind,
      run_ref: normalizedRef(delta.run_ref),
      status: delta.run_status,
      exact_text: normalizedExactText(delta),
      provenance: delta.provenance ?? null,
    }
  }
  if (delta.kind === 'user_message') {
    return {
      kind: delta.kind,
      exact_text: normalizedExactText(delta),
      provenance: delta.provenance ?? null,
    }
  }
  return { kind: delta.kind, exact_text: normalizedExactText(delta) }
}

function deltaDeliveryRefs(delta: AtomicUnitCompactionDelta): string[] {
  const refs = [normalizedRef(delta.object_ref), normalizedRef(delta.run_ref), normalizedRef(delta.source_turn_ref)]
  const sourceIdentity = delta.provenance?.source_identity
  if (typeof sourceIdentity === 'string' && sourceIdentity.trim()) {
    refs.push(`source_identity_sha256:${createHash('sha256').update(sourceIdentity).digest('hex')}`)
  }
  const sourceRefs = delta.provenance?.source_refs
  if (typeof sourceRefs === 'string') {
    for (const ref of sourceRefs.split(',')) refs.push(normalizedRef(ref))
  }
  return [...new Set(refs.filter((ref): ref is string => ref !== null))]
}

/** Keep prior server summaries as records, never as repeatedly JSON-escaped JSON text. */
function flattenRenderedRuntimeSummaries(
  rendered: readonly Record<string, unknown>[]
): Record<string, unknown>[] {
  const prefix = `${ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER}\n`
  const pending = [...rendered].reverse()
  const result: Record<string, unknown>[] = []
  while (pending.length) {
    const row = pending.pop()!
    const provenance = row.provenance as Record<string, unknown> | null
    if (row.kind !== 'runtime_summary' || row.instruction_authority !== false ||
        provenance?.kind !== 'runtime_summary' || typeof row.exact_text !== 'string' ||
        !row.exact_text.startsWith(prefix)) {
      result.push(row)
      continue
    }
    // The canonical writer emits one JSON line. Preserve any following diagnostics verbatim.
    const body = row.exact_text.slice(prefix.length)
    const newline = body.indexOf('\n')
    const encoded = newline < 0 ? body : body.slice(0, newline)
    const suffix = newline < 0 ? '' : body.slice(newline)
    let prior: unknown
    try { prior = JSON.parse(encoded) } catch {
      result.push(row)
      continue
    }
    if (!Array.isArray(prior) || !prior.every(value => value !== null &&
        typeof value === 'object' && !Array.isArray(value) && typeof value.kind === 'string')) {
      result.push(row)
      continue
    }
    // Retain the old checkpoint's provenance separately from its unchanged evidence rows.
    result.push({ ...row, exact_text:
      'Prior summary evidence follows as adjacent records without re-encoding; provenance identifies its unchanged checkpoint.' + suffix })
    for (let index = prior.length - 1; index >= 0; index -= 1) pending.push(prior[index])
  }
  return result
}

export function buildAtomicUnitAssertionDeltaCompaction(
  deltas: readonly AtomicUnitCompactionDelta[],
  generation = 0
): AtomicUnitAssertionDeltaCompaction {
  const exclusions = {
    cancelled: 0,
    stale: 0,
    disabled_context: 0,
    invalid: 0,
    duplicate: 0,
    over_budget: 0,
  }
  const candidates: Array<{ delta: AtomicUnitCompactionDelta; index: number }> = []
  const omissionReasons = new Map<number, string>()
  const seen = new Set<string>()

  for (const [index, delta] of deltas.entries()) {
    if (!delta.context_enabled || delta.output_state === 'disabled_context') {
      exclusions.disabled_context += 1
      omissionReasons.set(index, 'DISABLED_CONTEXT')
      continue
    }
    if (delta.output_state === 'stale') {
      exclusions.stale += 1
      omissionReasons.set(index, 'STALE_OUTPUT')
      continue
    }
    if (delta.output_state === 'cancelled') {
      exclusions.cancelled += 1
      omissionReasons.set(index, 'CANCELLED_OUTPUT')
      continue
    }
    if (!validDelta(delta)) {
      exclusions.invalid += 1
      omissionReasons.set(index, 'INVALID_DELTA')
      continue
    }
    const renderedDelta = renderDelta(delta)
    // A historical escaped summary can already exceed V8's string limit when encoded again.
    // Hash its exact text separately; equality still includes every other rendered field.
    const identity = delta.kind === 'runtime_summary'
      ? JSON.stringify({ ...renderedDelta, exact_text: null }) + ':' +
        createHash('sha256').update(delta.exact_text ?? '').digest('hex')
      : JSON.stringify(renderedDelta)
    if (seen.has(delta.delta_id) || seen.has(identity)) {
      exclusions.duplicate += 1
      omissionReasons.set(index, 'DUPLICATE_DELTA')
      continue
    }
    seen.add(delta.delta_id)
    seen.add(identity)
    candidates.push({ delta, index })
  }

  const retained = candidates
  const rendered = flattenRenderedRuntimeSummaries(retained.map((entry) => renderDelta(entry.delta)))
  const content = `${ATOMIC_ASSERTION_DELTA_SUMMARY_HEADER}\n${JSON.stringify(rendered)}`

  const retainedIndexes = new Set(retained.map((entry) => entry.index))
  const rawDeliveryItems: CanonicalAgentContextDeliveryManifestItem[] = deltas.map((delta, index) => {
      const delivery = retainedIndexes.has(index) ? 'full' : 'omitted'
      return {
        id: contextDeliveryManifestItemId({
          generation,
          layer: 'working_set',
          sourceId: delta.delta_id,
          position: index,
        }),
        generation,
        layer: 'working_set',
        delivery,
        refs: deltaDeliveryRefs(delta),
        reason_code: delivery === 'full' ? null : (omissionReasons.get(index) ?? 'NOT_RETAINED'),
        recovery:
          delivery === 'full'
            ? null
            : { kind: 'unavailable' as const, code: 'REOPEN_DESCRIPTOR_UNAVAILABLE' },
      }
    })
  const runToTurn = new Map<string, string>()
  const conflictedRuns = new Set<string>()
  for (const delta of deltas) if (delta.run_ref?.startsWith('agent_session_run:')) {
    const turn = delta.source_turn_ref
    if (typeof turn !== 'string' || !turn.startsWith('chat_turn:') || conflictedRuns.has(delta.run_ref)) continue
    if (runToTurn.has(delta.run_ref) && runToTurn.get(delta.run_ref) !== turn) {
      runToTurn.delete(delta.run_ref); conflictedRuns.add(delta.run_ref)
    } else runToTurn.set(delta.run_ref, turn)
  }
  for (const delta of deltas) if (delta.run_ref?.startsWith('agent_session_run:') &&
      !runToTurn.has(delta.run_ref) && !conflictedRuns.has(delta.run_ref)) runToTurn.set(delta.run_ref, delta.run_ref)
  const groupedDelivery = aggregateDeliveryItemsByTurn(rawDeliveryItems, new Map(), runToTurn)
  let deliveryManifest: CanonicalAgentContextDeliveryManifest
  let deliveryItems: readonly CanonicalAgentContextDeliveryManifestItem[] | undefined
  try { deliveryManifest = buildCanonicalAgentContextDeliveryManifest({ generation, items: groupedDelivery.items }) }
  catch (error) {
    if (!(error instanceof CanonicalAgentContextDeliveryManifestError) ||
        !['CONTEXT_DELIVERY_MANIFEST_ITEM_OVERFLOW', 'CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW'].includes(error.code)) throw error
    // Capacity never grants authority to hide malformed rows. The checkpoint pager owns their
    // durable receipt references; this explicit pending state cannot be published as complete.
    for (const member of groupedDelivery.items) buildCanonicalAgentContextDeliveryManifest({ generation, items: [member] })
    deliveryItems = groupedDelivery.items
    deliveryManifest = buildCanonicalAgentContextDeliveryManifest({ generation, items: [{
      id: contextDeliveryManifestItemId({ generation, layer: 'working_set', sourceId: 'pending-checkpoint-working-set', position: 0 }),
      generation, layer: 'working_set', delivery: 'omitted', refs: [],
      reason_code: 'WORKING_SET_RECEIPT_PENDING_CHECKPOINT', recovery: { kind: 'unavailable', code: 'RECEIPT_NOT_PERSISTED_YET' },
    }] })
  }

  return Object.freeze({
    schema: ATOMIC_UNIT_ASSERTION_DELTA_COMPACTION_SCHEMA,
    content,
    retained_delta_ids: Object.freeze(retained.map(({ delta }) => delta.delta_id)),
    active_object_refs: Object.freeze([
      ...new Set(retained.map(({ delta }) => normalizedRef(delta.object_ref)).filter(Boolean)),
    ] as string[]),
    run_refs: Object.freeze([
      ...new Set(retained.map(({ delta }) => normalizedRef(delta.run_ref)).filter(Boolean)),
    ] as string[]),
    omitted_count: Object.values(exclusions).reduce((sum, count) => sum + count, 0),
    exclusions: Object.freeze(exclusions),
    delivery_manifest: deliveryManifest,
    delivery_turn_blocks: groupedDelivery.groups,
    ...(deliveryItems ? { delivery_items: deliveryItems, delivery_pending_checkpoint: { item_count: deliveryItems.length } } : {}),
  })
}

export class AtomicUnitAssertionDeltaCompactionService {
  constructor(private readonly routing: AtomicUnitAu5RouteResolver) {}

  /**
   * Executes the canonical compaction algorithm under the exact governed
   * fixture-evaluation permission. This does not authorize a consumer read.
   */
  async compactFixture(
    input: Readonly<{
      tenant_id: string
      deltas?: readonly AtomicUnitCompactionDelta[]
      build_deltas?: () =>
        | readonly AtomicUnitCompactionDelta[]
        | Promise<readonly AtomicUnitCompactionDelta[]>
      manifest_generation?: number
    }>
  ): Promise<AtomicUnitFixtureCompactionEnvelope> {
    const route = await resolveAtomicUnitAu5Route(this.routing, 'chatCompaction', {
      tenantId: input.tenant_id,
      cohort: 'control',
    })
    const fixtureAllowed = (candidate: typeof route | null): candidate is typeof route => {
      if (candidate === null) return false
      const fixtureOnlyPermission =
        candidate.rollout.stage === 'fixture_only' &&
        candidate.rollout.fixture_evaluation_enabled &&
        !candidate.rollout.shadow_evaluation_enabled &&
        !candidate.shadow_read_enabled
      const governedShadowPermission =
        candidate.rollout.stage === 'shadow' &&
        candidate.rollout.shadow_evaluation_enabled &&
        !candidate.rollout.fixture_evaluation_enabled &&
        candidate.shadow_read_enabled
      return (
        candidate.tenant_id === input.tenant_id &&
        candidate.cell.capability_id === 'atomic-units.chat-assertion-delta-compaction' &&
        candidate.cell.capability_version === '1.0.0' &&
        candidate.rollout.tenant_id === input.tenant_id &&
        candidate.rollout.capability_id === candidate.cell.capability_id &&
        candidate.rollout.capability_version === candidate.cell.capability_version &&
        (fixtureOnlyPermission || governedShadowPermission) &&
        candidate.primary_read === 'legacy' &&
        !candidate.fallback_allowed &&
        candidate.rollout.enabled &&
        !candidate.rollout.materialization_enabled &&
        !candidate.rollout.consumer_read_enabled &&
        !candidate.rollout.emergency_disabled &&
        candidate.rollout.state === 'decision_applied' &&
        Boolean(candidate.rollout.decision_id?.trim()) &&
        Boolean(candidate.rollout.decision_revision?.trim())
      )
    }

    if (!fixtureAllowed(route)) {
      throw new Error(
        'C12 fixture compaction requires the exact governed fixture or shadow-evaluation permission.'
      )
    }
    const deltas = input.build_deltas ? await input.build_deltas() : (input.deltas ?? [])
    const atomic = buildAtomicUnitAssertionDeltaCompaction(deltas, input.manifest_generation ?? 0)
    const currentRoute = await resolveAtomicUnitAu5Route(this.routing, 'chatCompaction', {
      tenantId: input.tenant_id,
      cohort: 'control',
    }).catch(() => null)
    if (
      !fixtureAllowed(currentRoute) ||
      route.cell.cell_id !== currentRoute.cell.cell_id ||
      route.rollout.decision_id !== currentRoute.rollout.decision_id ||
      route.rollout.decision_revision !== currentRoute.rollout.decision_revision ||
      route.rollout.stage !== currentRoute.rollout.stage
    ) {
      throw new Error(
        'C12 fixture or shadow-evaluation permission changed while deltas were being built.'
      )
    }
    return {
      primary: 'atomic',
      execution_role: 'fixture',
      content: atomic.content,
      atomic,
      fallback_used: false,
      fallback_reason: null,
      rollout_cell_id: route.cell.cell_id,
      rollout_cell: route.cell,
      rollout_stage: route.rollout.stage,
      rollout_decision_revision: route.rollout.decision_revision,
      omitted_count: atomic.omitted_count,
    }
  }

  async compact(
    input: Readonly<{
      tenant_id: string
      cohort: AtomicUnitConsumerCohort
      deltas?: readonly AtomicUnitCompactionDelta[]
      build_deltas?: () =>
        | readonly AtomicUnitCompactionDelta[]
        | Promise<readonly AtomicUnitCompactionDelta[]>
      legacy_compact: () => string
      manifest_generation?: number
    }>
  ): Promise<AtomicUnitAssertionDeltaCompactionEnvelope> {
    const route = await resolveAtomicUnitAu5Route(this.routing, 'chatCompaction', {
      tenantId: input.tenant_id,
      cohort: input.cohort,
    }).catch(() => null)
    if (!route || route.primary_read !== 'atomic') {
      return {
        primary: 'legacy',
        content: input.legacy_compact(),
        atomic: null,
        fallback_used: false,
        fallback_reason: null,
        rollout_cell_id: route?.cell.cell_id ?? 'au5.c12.chat-compaction.v1',
        rollout_cell: route?.cell ?? null,
        rollout_stage: route?.rollout.stage ?? 'unavailable',
        rollout_decision_revision: route?.rollout.decision_revision ?? null,
        omitted_count: 0,
      }
    }
    try {
      const deltas = input.build_deltas ? await input.build_deltas() : (input.deltas ?? [])
      const atomic = buildAtomicUnitAssertionDeltaCompaction(deltas, input.manifest_generation ?? 0)
      const currentRoute = await resolveAtomicUnitAu5Route(this.routing, 'chatCompaction', {
        tenantId: input.tenant_id,
        cohort: input.cohort,
      }).catch(() => null)
      if (!currentRoute || !atomicUnitConsumerRouteFenceMatches(route, currentRoute)) {
        return {
          primary: 'legacy',
          content: input.legacy_compact(),
          atomic: null,
          fallback_used: true,
          fallback_reason: 'ATOMIC_ROLLOUT_STALE',
          rollout_cell_id: currentRoute?.cell.cell_id ?? route.cell.cell_id,
          rollout_cell: currentRoute?.cell ?? route.cell,
          rollout_stage: currentRoute?.rollout.stage ?? 'unavailable',
          rollout_decision_revision: currentRoute?.rollout.decision_revision ?? null,
          omitted_count: deltas.length,
        }
      }
      return {
        primary: 'atomic',
        content: atomic.content,
        atomic,
        fallback_used: false,
        fallback_reason: null,
        rollout_cell_id: route.cell.cell_id,
        rollout_cell: route.cell,
        rollout_stage: route.rollout.stage,
        rollout_decision_revision: route.rollout.decision_revision,
        omitted_count: atomic.omitted_count,
      }
    } catch (error) {
      if (error instanceof CanonicalAgentContextDeliveryManifestError) throw error
      if (!route.fallback_allowed) throw error
      return {
        primary: 'legacy',
        content: input.legacy_compact(),
        atomic: null,
        fallback_used: true,
        fallback_reason: 'ATOMIC_COMPACTION_FAILED',
        rollout_cell_id: route.cell.cell_id,
        rollout_cell: route.cell,
        rollout_stage: route.rollout.stage,
        rollout_decision_revision: route.rollout.decision_revision,
        omitted_count: 0,
      }
    }
  }
}
