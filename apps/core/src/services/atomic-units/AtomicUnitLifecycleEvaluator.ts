import { requireAtomicLabelDefinition, ATOMIC_LABEL_REGISTRY_VERSION } from './AtomicLabelRegistry'
import type {
  AtomicUnitLifecycleDecision,
  AtomicUnitLifecycleEvaluatorContract,
  AtomicUnitSourceLifecycleEvent,
} from './AtomicUnitLifecycleService'
import type { AtomicUnitLineageAddress } from './AtomicUnitFingerprintService'
import {
  AtomicUnitConflictError,
  type AtomicUnitLineageEntry,
  type AtomicUnitRecord,
  type AtomicUnitTransaction,
  type UnitLifecycleState,
} from './AtomicUnitStore'
import { getAtomicUnitAuthorityPolicy } from './policies/AtomicUnitAuthorityPolicy'
import type { SupportState } from './AtomicUnitTypes'

/** Evidence roles that count towards support. Contradicting and contextual rows do not. */
const SUPPORTING_EVIDENCE_ROLES = new Set([
  'supporting',
  'independent_confirmation',
  'visual_confirmation',
])

/**
 * Contraction withdraws a source's eligibility to back an assertion; it does not establish that the
 * assertion is wrong. Since `invalidated` is terminal, invalidating here would make an admission
 * rule permanently destructive, so this event never changes lifecycle state or clears a head.
 * Exposure is already denied by the read-time source-policy fence.
 */
const NON_DESTRUCTIVE_EVENT_TYPES = new Set(['admission_policy_contracted'])

/** Set-hash computation over persisted lineage addresses, injected so this stays transaction-pure. */
export interface AtomicUnitLineageHasher {
  lineageAddressSetHash(
    tenantId: string,
    kind: 'derivation' | 'evidence',
    entries: readonly AtomicUnitLineageAddress[]
  ): Promise<{ value: string }>
}

/**
 * The AU1-B deterministic lifecycle evaluator.
 *
 * Implements the reassessment decision fixed by AU0 §10.1. It owns no policy of its own: support
 * comes from the label's evidence policy, authority and label policy versions come from the
 * registries, and confirmation state and authority class are carried forward because the authority
 * contract forbids a universal source-class precedence list and therefore offers no deterministic
 * recomputation.
 *
 * It never guesses. An unreadable lineage fails the unit's transaction rather than resolving to a
 * support state, because an unreadable lineage is not evidence of support.
 */
export class AtomicUnitLifecycleEvaluator implements AtomicUnitLifecycleEvaluatorContract {
  constructor(private readonly hasher: AtomicUnitLineageHasher) {}

  async reassess(input: {
    transaction: AtomicUnitTransaction
    event: AtomicUnitSourceLifecycleEvent
    unit: AtomicUnitRecord
  }): Promise<AtomicUnitLifecycleDecision> {
    const { transaction, event, unit } = input
    const label = requireAtomicLabelDefinition(unit.labelKey, unit.labelSchemaVersion)
    const authorityPolicy = getAtomicUnitAuthorityPolicy(label.authority_policy_id)
    if (!authorityPolicy) {
      throw new AtomicUnitConflictError(
        `Label ${label.key} references unregistered authority policy ${label.authority_policy_id}.`
      )
    }

    const lineage = await transaction.listUnitLineage(unit.id)
    if (lineage.length === 0) {
      throw new AtomicUnitConflictError('A unit under reassessment has no persisted lineage.')
    }
    const previous = await transaction.getLatestAssessment(unit.id)
    if (!previous) {
      throw new AtomicUnitConflictError('A unit under reassessment has no prior assessment.')
    }

    const previousState = (await transaction.getLatestTransition(unit.id))?.nextState ?? 'active'
    const carried = {
      previousState,
      nextState: previousState,
      supportState: previous.supportState,
      confirmationState: previous.confirmationState,
      authorityClass: previous.authorityClass,
      confidenceKind: 'deterministic' as const,
      sourceSetHash: previous.sourceSetHash,
      evidenceSetHash: previous.evidenceSetHash,
      authorityPolicyVersion: `${authorityPolicy.id}@${authorityPolicy.version}`,
      labelPolicyVersion: `atomic-label-registry@${ATOMIC_LABEL_REGISTRY_VERSION}:${label.key}@${label.version}`,
      removeFromCurrentHead: false,
    }

    const remaining = lineage.filter((entry) => entry.objectRefId !== event.source.objectRefId)
    // Nothing in this unit's lineage referenced the changed source. Reporting a change would append
    // history for a unit the event did not touch, so report the prior state verbatim.
    if (remaining.length === lineage.length) {
      return {
        ...carried,
        changed: false,
        limitations: previous.limitations,
        reasonCode: 'NO_LINEAGE_MATCH',
      }
    }

    const supportState = deriveSupportState(remaining, label.evidence_policy)
    const nextState = resolveNextState(previousState, supportState, event.type)

    const [sourceSetHash, evidenceSetHash] = await Promise.all([
      this.hasher.lineageAddressSetHash(
        unit.tenantId,
        'derivation',
        addressesOf(remaining, 'derivation')
      ),
      this.hasher.lineageAddressSetHash(
        unit.tenantId,
        'evidence',
        addressesOf(remaining, 'evidence')
      ),
    ])

    return {
      ...carried,
      // Step 6 of the invalidation algorithm: append only when the outcome actually changed.
      changed:
        supportState !== previous.supportState ||
        nextState !== previousState ||
        sourceSetHash.value !== previous.sourceSetHash ||
        evidenceSetHash.value !== previous.evidenceSetHash,
      nextState,
      supportState,
      limitations: deriveLimitations(supportState, event.type),
      sourceSetHash: sourceSetHash.value,
      evidenceSetHash: evidenceSetHash.value,
      reasonCode: reasonCodeFor(event.type),
      removeFromCurrentHead:
        nextState !== previousState && !NON_DESTRUCTIVE_EVENT_TYPES.has(event.type),
    }
  }
}

function addressesOf(
  lineage: readonly AtomicUnitLineageEntry[],
  kind: 'derivation' | 'evidence'
): readonly AtomicUnitLineageAddress[] {
  return lineage
    .filter((entry) => entry.kind === kind)
    .map((entry) => ({
      addressHash: entry.addressHash,
      role: entry.role,
      sourceVersion: entry.sourceVersion,
      sourceHash: entry.sourceHash,
    }))
}

/**
 * Support recomputed from the lineage that survives the event, against the label's evidence policy.
 *
 * Support may only fall here. Removing a source withdraws support; it never introduces
 * counter-evidence, so this never yields `contradicted`.
 */
function deriveSupportState(
  remaining: readonly AtomicUnitLineageEntry[],
  evidencePolicy: { minimum_supporting: number; require_independent_lineages: number }
): SupportState {
  const supporting = remaining.filter(
    (entry) => entry.kind === 'derivation' || SUPPORTING_EVIDENCE_ROLES.has(entry.role)
  )
  if (supporting.length === 0) return 'not_supported'
  const independentLineages = new Set(supporting.map((entry) => entry.objectRefId)).size
  if (
    supporting.length < evidencePolicy.minimum_supporting ||
    independentLineages < evidencePolicy.require_independent_lineages
  ) {
    return 'partially_supported'
  }
  return 'supported'
}

function resolveNextState(
  previousState: UnitLifecycleState,
  supportState: SupportState,
  eventType: string
): UnitLifecycleState {
  if (NON_DESTRUCTIVE_EVENT_TYPES.has(eventType)) return previousState
  if (supportState !== 'not_supported') return previousState
  // `invalidated` is only reachable from these; anything else is already terminal for exposure.
  return previousState === 'active' ||
    previousState === 'contradicted' ||
    previousState === 'inactive'
    ? 'invalidated'
    : previousState
}

function deriveLimitations(supportState: SupportState, eventType: string): readonly string[] {
  const limitations: string[] = []
  if (NON_DESTRUCTIVE_EVENT_TYPES.has(eventType)) limitations.push('policy_restricted')
  if (supportState === 'partially_supported' || supportState === 'not_supported') {
    limitations.push('coverage_partial')
  }
  return limitations
}

function reasonCodeFor(eventType: string): string {
  return eventType === 'admission_policy_contracted'
    ? 'SOURCE_ADMISSION_CONTRACTED'
    : `SOURCE_${eventType.toUpperCase()}`
}
