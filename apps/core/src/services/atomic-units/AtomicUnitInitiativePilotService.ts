import type { AtomicUnitCandidateRecordFactoryInput } from './AtomicUnitCandidateRecordFactory'
import type { SemanticFingerprintInput } from './AtomicUnitFingerprintService'
import { requireAtomicLabelDefinition } from './AtomicLabelRegistry'
import type {
  AssertionMeaning,
  AtomicEvidenceRefV1,
  AtomicUnitCandidateV1,
  ScopeSet,
} from './AtomicUnitTypes'
import { TENANT_WORKSPACE_KEY, type AtomicUnitCandidateRecord } from './AtomicUnitStore'
import {
  initiativeSourceIsEligible,
  initiativeVirtualFields,
  initiativeVirtualMeaning,
  type InitiativeCanonicalSnapshot,
} from './InitiativeVirtualUnitMapping'
import type {
  AtomicUnitEffectiveRollout,
  AtomicUnitRolloutService,
} from './AtomicUnitRolloutService'

export const ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID = 'atomic-units.initiative-shadow' as const
export const ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION = '1.0.0' as const
export const ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID = 'initiative.hybrid-shadow.v1' as const

const CANDIDATE_LABELS = new Set([
  'initiative.proposed_target_date',
  'initiative.decision',
  'initiative.conditional_decision',
  'initiative.requirement',
  'initiative.blocker',
  'initiative.risk',
  'initiative.next_action',
  'initiative.open_question',
  'initiative.relationship',
])

// The snapshot and the field mapping moved to `InitiativeVirtualUnitMapping` so the AU6 wiki
// provider shares them (Wave-1 spec §12.2); the pilot's contract is unchanged.
export type { InitiativeCanonicalSnapshot } from './InitiativeVirtualUnitMapping'

export interface AtomicUnitVirtualUnitV1 {
  readonly schema: 'sara.atomic-unit-virtual.v1'
  readonly storage_kind: 'virtual'
  readonly tenant_id: string
  readonly workspace_key: typeof TENANT_WORKSPACE_KEY
  readonly semantic_fingerprint: string
  readonly canonical_meaning_hash: string
  readonly meaning: AssertionMeaning
  readonly scopes: ScopeSet
  readonly source_ref: AtomicEvidenceRefV1
  readonly source_version: string
  readonly observed_at: string
}

export type InitiativeVirtualShadowResult =
  | {
      readonly status: 'shadowed'
      readonly profile_id: typeof ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID
      readonly rollout: AtomicUnitEffectiveRollout
      readonly units: readonly AtomicUnitVirtualUnitV1[]
      readonly limitations: readonly string[]
    }
  | {
      readonly status: 'disabled' | 'cancelled' | 'source_ineligible'
      readonly profile_id: typeof ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID
      readonly rollout?: AtomicUnitEffectiveRollout
      readonly units: readonly []
      readonly limitations: readonly string[]
    }

export type InitiativeCandidateShadowResult =
  | {
      readonly status: 'persisted'
      readonly profile_id: typeof ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID
      readonly rollout: AtomicUnitEffectiveRollout
      readonly candidate: AtomicUnitCandidateRecord
    }
  | {
      readonly status: 'disabled' | 'cancelled' | 'rejected'
      readonly profile_id: typeof ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID
      readonly rollout?: AtomicUnitEffectiveRollout
      readonly reason: string
    }

export interface InitiativeCandidateShadowInput {
  readonly tenant_id: string
  readonly initiative_id: string
  readonly profile_id: typeof ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID
  readonly candidate: AtomicUnitCandidateV1
  readonly record_context: Omit<
    AtomicUnitCandidateRecordFactoryInput,
    'candidate' | 'tenantId' | 'workspaceKey'
  >
  readonly signal?: AbortSignal
}

interface InitiativePilotFingerprints {
  semanticFingerprint(input: SemanticFingerprintInput): Promise<{ readonly value: string }>
  canonicalMeaningHash(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly meaning: AssertionMeaning
    readonly scopes: ScopeSet
  }): Promise<{ readonly value: string }>
}

interface InitiativePilotCandidateFactory {
  create(input: AtomicUnitCandidateRecordFactoryInput): Promise<AtomicUnitCandidateRecord>
}

interface InitiativePilotCandidateStore {
  intakeCandidate(candidate: AtomicUnitCandidateRecord): Promise<AtomicUnitCandidateRecord>
}

export class AtomicUnitInitiativePilotService {
  constructor(
    private readonly rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>,
    private readonly fingerprints: InitiativePilotFingerprints,
    private readonly candidateFactory: InitiativePilotCandidateFactory,
    private readonly candidateStore: InitiativePilotCandidateStore
  ) {}

  async virtualUnits(
    snapshot: Readonly<InitiativeCanonicalSnapshot>,
    signal?: AbortSignal
  ): Promise<InitiativeVirtualShadowResult> {
    if (signal?.aborted) return cancelledVirtual()
    const rollout = await this.effectiveRollout(snapshot.tenant_id)
    if (!rollout.shadow_evaluation_enabled) {
      return {
        status: 'disabled',
        profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
        rollout,
        units: [],
        limitations: ['GOVERNED_SHADOW_ROLLOUT_DISABLED'],
      }
    }
    if (signal?.aborted) return cancelledVirtual(rollout)
    if (!initiativeSourceIsEligible(snapshot)) {
      return {
        status: 'source_ineligible',
        profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
        rollout,
        units: [],
        limitations: ['CANONICAL_SOURCE_NOT_CURRENT_OR_VISIBLE'],
      }
    }

    const mapped = initiativeVirtualFields(snapshot)
    const units: AtomicUnitVirtualUnitV1[] = []
    for (const field of mapped.fields) {
      if (signal?.aborted) return cancelledVirtual(rollout)
      const { meaning, scopes, source_ref: sourceRef } = initiativeVirtualMeaning(snapshot, field)
      const [semantic, canonical] = await Promise.all([
        this.fingerprints.semanticFingerprint({
          tenantId: snapshot.tenant_id,
          workspaceKey: TENANT_WORKSPACE_KEY,
          primaryScope: scopes.primary,
          meaning,
        }),
        this.fingerprints.canonicalMeaningHash({
          tenantId: snapshot.tenant_id,
          workspaceKey: TENANT_WORKSPACE_KEY,
          meaning,
          scopes,
        }),
      ])
      units.push({
        schema: 'sara.atomic-unit-virtual.v1',
        storage_kind: 'virtual',
        tenant_id: snapshot.tenant_id,
        workspace_key: TENANT_WORKSPACE_KEY,
        semantic_fingerprint: semantic.value,
        canonical_meaning_hash: canonical.value,
        meaning,
        scopes,
        source_ref: sourceRef,
        source_version: snapshot.source_version,
        observed_at: snapshot.observed_at,
      })
    }

    return {
      status: 'shadowed',
      profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
      rollout,
      units,
      limitations: [...mapped.limitations],
    }
  }

  async persistProposal(
    input: Readonly<InitiativeCandidateShadowInput>
  ): Promise<InitiativeCandidateShadowResult> {
    if (input.signal?.aborted) return cancelledCandidate()
    if (input.profile_id !== ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID) {
      return rejected('The proposal profile is not allowlisted for this pilot.')
    }
    const rollout = await this.effectiveRollout(input.tenant_id)
    if (!rollout.shadow_evaluation_enabled) {
      return {
        status: 'disabled',
        profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
        rollout,
        reason: 'Governed shadow rollout is disabled.',
      }
    }
    if (input.signal?.aborted) return cancelledCandidate(rollout)

    const rejection = proposalRejection(input)
    if (rejection) return rejected(rejection, rollout)

    const record = await this.candidateFactory.create({
      ...input.record_context,
      candidate: input.candidate,
      tenantId: input.tenant_id,
      workspaceKey: TENANT_WORKSPACE_KEY,
    })
    if (input.signal?.aborted) return cancelledCandidate(rollout)
    const persisted = await this.candidateStore.intakeCandidate(record)
    return {
      status: 'persisted',
      profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
      rollout,
      candidate: persisted,
    }
  }

  private effectiveRollout(tenantId: string): Promise<AtomicUnitEffectiveRollout> {
    return this.rollout.getEffectiveRollout({
      tenant_id: tenantId,
      capability_id: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
      capability_version: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
    })
  }
}

function proposalRejection(input: Readonly<InitiativeCandidateShadowInput>): string | null {
  const { candidate } = input
  if (candidate.tenant_id !== input.tenant_id) return 'Candidate tenant does not match the pilot.'
  if (candidate.meaning.subject.object_type !== 'initiative') {
    return 'Candidate subject must be an initiative.'
  }
  if (candidate.meaning.subject.object_id !== input.initiative_id) {
    return 'Candidate subject does not match the selected initiative.'
  }
  if (!CANDIDATE_LABELS.has(candidate.meaning.label.key)) {
    return 'Candidate label is not allowlisted for the Initiative shadow pilot.'
  }
  const definition = requireAtomicLabelDefinition(
    candidate.meaning.label.key,
    candidate.meaning.label.version
  )
  if (definition.persistence_policy === 'virtual_only') {
    return 'Canonical Initiative fields must remain virtual and cannot be persisted as proposals.'
  }
  if (candidate.persistence_intent !== 'object_scoped') {
    return 'Initiative proposals must remain object-scoped during the shadow pilot.'
  }
  if (candidate.origin.kind !== 'model') {
    return 'This pilot accepts only structured model proposals; explicit chat has a separate pilot.'
  }
  return null
}

function cancelledVirtual(rollout?: AtomicUnitEffectiveRollout): InitiativeVirtualShadowResult {
  return {
    status: 'cancelled',
    profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
    rollout,
    units: [],
    limitations: ['CANCELLED_BEFORE_PERSISTENCE'],
  }
}

function cancelledCandidate(rollout?: AtomicUnitEffectiveRollout): InitiativeCandidateShadowResult {
  return {
    status: 'cancelled',
    profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
    rollout,
    reason: 'Cancellation was observed before candidate persistence.',
  }
}

function rejected(
  reason: string,
  rollout?: AtomicUnitEffectiveRollout
): InitiativeCandidateShadowResult {
  return {
    status: 'rejected',
    profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
    rollout,
    reason,
  }
}
