import { atomicUnitShadowArtifactFingerprint } from './AtomicUnitRuntimeFactory'
import {
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
  type AtomicUnitDamCandidateResult,
  type AtomicUnitDamCanonicalSnapshot,
  type AtomicUnitDamPilotProfile,
  type AtomicUnitDamVirtualUnit,
} from './AtomicUnitDamPilotService'
import type { AtomicUnitEffectiveRollout } from './AtomicUnitRolloutService'
import {
  validateAtomicUnitCandidate,
  type AtomicUnitCandidateValidationResult,
} from './AtomicUnitCandidateValidator'
import type {
  AtomicUnitKeyedDigest,
  SemanticFingerprintInput,
} from './AtomicUnitFingerprintService'
import {
  evidenceRefAddress,
  objectRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type ObjectRef,
} from './AtomicUnitTypes'
import { TENANT_WORKSPACE_KEY } from './AtomicUnitStore'

export const ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID = 'dam-document.hybrid-shadow.v1' as const
export const ATOMIC_UNIT_DAM_PREPARED_ARTIFACT_SCHEMA =
  'sara.atomic-unit-dam-shadow-artifact.v1' as const
export const ATOMIC_UNIT_DAM_PREPARED_REQUEST_SCHEMA =
  'sara.atomic-unit-dam-shadow-request.v1' as const

const HASH_PATTERN = /^[a-f0-9]{64}$/
const MAX_SELECTED_PROPOSALS = 16
const VISUAL_LABELS = new Set(['document.signature_state', 'document.stamp_state'])

export interface AtomicUnitDamPreparedPolicyFence {
  readonly visible: boolean
  readonly deleted: boolean
  readonly no_ai_usage: boolean
  readonly sensitivity: AtomicEvidenceRefV1['sensitivity']
  readonly policy_version: string
}

export interface AtomicUnitDamPreparedSourceFence {
  readonly asset_id: string
  readonly asset_version_id: string
  readonly root_source_version: string
  readonly root_source_hash: string
  readonly asset_version_source_version: string
  readonly asset_version_source_hash: string
  readonly source_fingerprint: string
  readonly policy_fingerprint: string
}

export interface AtomicUnitDamCurrentVisualEvidence {
  readonly evidence_ref: AtomicEvidenceRefV1
  readonly asset_version_id: string
  readonly page_number: number
  readonly render_profile_version: string
  readonly status: 'available'
  readonly visual_inspection_complete: true
  readonly visual_claim_allowed: true
}

export interface AtomicUnitDamPreparedSource {
  readonly snapshot: AtomicUnitDamCanonicalSnapshot
  readonly fence: AtomicUnitDamPreparedSourceFence
  readonly policy: AtomicUnitDamPreparedPolicyFence
  readonly prepared_source_chain: {
    readonly status: 'current' | 'stale_or_unmaterialized' | 'not_available'
    readonly source_hash: string | null
    readonly source_version: string | null
  }
  readonly allowed_candidate_subjects: readonly ObjectRef[]
  readonly visual_evidence: readonly AtomicUnitDamCurrentVisualEvidence[]
}

export interface AtomicUnitDamPreparedSourceReader {
  /**
   * Returns one immutable execution snapshot. Implementations must derive it
   * from the current asset, selected version, source-chain, visual-page, and
   * source-policy owners without mutating any of them.
   */
  loadCurrent(input: {
    readonly tenant_id: string
    readonly asset_id: string
    readonly asset_version_id: string
    readonly signal?: AbortSignal
  }): Promise<Readonly<AtomicUnitDamPreparedSource> | null>
  /**
   * Revalidates the complete execution snapshot, including visual evidence
   * used by a proposal. A changed source, version, policy, deletion/no-AI flag,
   * prepared chain, or inspected-page state must return false.
   */
  remainsCurrent(input: {
    readonly tenant_id: string
    readonly source: Readonly<AtomicUnitDamPreparedSource>
    readonly signal?: AbortSignal
  }): Promise<boolean>
}

export interface AtomicUnitDamSelectedProposal {
  readonly profile: AtomicUnitDamPilotProfile
  readonly proposal: unknown
}

export interface AtomicUnitDamPreparedRequestIdentity {
  readonly tenant_id: string
  readonly profile_id: typeof ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID
  readonly selection_id: string
  readonly asset_id: string
  readonly asset_version_id: string
  readonly source_object_type: 'asset' | 'asset_version'
  readonly expected_source_version: string
  readonly expected_source_hash: string
  readonly proposals: readonly AtomicUnitDamSelectedProposal[]
}

export interface AtomicUnitDamPreparedMaterializationInput extends AtomicUnitDamPreparedRequestIdentity {
  readonly request_fingerprint: string
  readonly signal?: AbortSignal
}

export interface AtomicUnitDamPreparedFingerprintService {
  semanticFingerprint(input: SemanticFingerprintInput): Promise<AtomicUnitKeyedDigest>
}

export interface AtomicUnitDamPreparedRolloutService {
  getEffectiveRollout(input: {
    tenant_id: string
    capability_id: string
    capability_version: string
  }): Promise<AtomicUnitEffectiveRollout>
}

export interface AtomicUnitDamShadowPilot {
  readVirtualAssetUnits(input: {
    readonly tenant_id: string
    readonly asset_id: string
    readonly signal?: AbortSignal
  }): Promise<readonly AtomicUnitDamVirtualUnit[]>
  submitCandidate(input: {
    readonly tenant_id: string
    readonly profile: AtomicUnitDamPilotProfile
    readonly proposal: unknown
    readonly signal?: AbortSignal
  }): Promise<AtomicUnitDamCandidateResult>
}

export interface AtomicUnitDamPreparedVirtualUnitSummary {
  readonly label_key: string
  readonly subject_ref: string
  readonly semantic_fingerprint: string
}

export interface AtomicUnitDamPreparedCandidateOutcome {
  readonly proposal_index: number
  readonly candidate_id: string | null
  readonly label_key: string | null
  readonly disposition: 'persisted' | 'rejected' | 'abstained' | 'needs_review'
  readonly record_id: string | null
  readonly code: string | null
  readonly issues: readonly string[]
}

export interface AtomicUnitDamPreparedArtifact {
  readonly schema: typeof ATOMIC_UNIT_DAM_PREPARED_ARTIFACT_SCHEMA
  readonly profile_id: typeof ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID
  readonly status: 'shadowed'
  readonly source_fence: AtomicUnitDamPreparedSourceFence
  readonly request_fingerprint: string
  readonly artifact_fingerprint: string
  readonly rollout_decision_id: string
  readonly rollout_decision_revision: string
  readonly virtual_units: readonly AtomicUnitDamPreparedVirtualUnitSummary[]
  readonly candidate_outcomes: readonly AtomicUnitDamPreparedCandidateOutcome[]
  readonly virtual_unit_count: number
  readonly persisted_candidate_count: number
  readonly canonical_mutation_count: 0
  readonly consumer_cutover: false
  readonly limitations: readonly string[]
}

export type AtomicUnitDamPreparedAbstentionCode =
  | 'cancelled'
  | 'profile_denied'
  | 'selection_invalid'
  | 'request_fingerprint_mismatch'
  | 'rollout_disabled'
  | 'rollout_changed'
  | 'source_missing'
  | 'source_ineligible'
  | 'source_mismatch'
  | 'source_changed'
  | 'source_fingerprint_invalid'
  | 'policy_fingerprint_invalid'
  | 'no_shadow_output'

export type AtomicUnitDamPreparedMaterializationResult =
  | {
      readonly status: 'shadowed'
      readonly artifact: AtomicUnitDamPreparedArtifact
    }
  | {
      readonly status: 'abstained'
      readonly code: AtomicUnitDamPreparedAbstentionCode
      readonly limitations: readonly string[]
      readonly candidate_outcomes: readonly AtomicUnitDamPreparedCandidateOutcome[]
    }

/**
 * Capability-local DAM Prepared Work materializer. It never mutates a source
 * record or activates an assertion. Virtual units remain computed output and
 * model output can enter only the existing pending-candidate boundary.
 */
export class AtomicUnitDamPreparedMaterializerService {
  constructor(
    private readonly rollout: AtomicUnitDamPreparedRolloutService,
    private readonly sources: AtomicUnitDamPreparedSourceReader,
    private readonly pilot: AtomicUnitDamShadowPilot,
    private readonly fingerprints: AtomicUnitDamPreparedFingerprintService
  ) {}

  async materialize(
    input: Readonly<AtomicUnitDamPreparedMaterializationInput>
  ): Promise<AtomicUnitDamPreparedMaterializationResult> {
    if (input.signal?.aborted) return abstained('cancelled', 'Execution was cancelled.')
    if (input.profile_id !== ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID) {
      return abstained('profile_denied', 'The exact DAM Prepared Work profile is not allowlisted.')
    }
    const selectionIssue = validateSelection(input)
    if (selectionIssue) return abstained('selection_invalid', selectionIssue)
    if (
      !HASH_PATTERN.test(input.request_fingerprint) ||
      input.request_fingerprint !== atomicUnitDamPreparedRequestFingerprint(input)
    ) {
      return abstained(
        'request_fingerprint_mismatch',
        'The selected source/proposal request fingerprint does not match.'
      )
    }

    const initialRollout = await this.getRollout(input.tenant_id)
    if (input.signal?.aborted) return abstained('cancelled', 'Execution was cancelled.')
    if (!rolloutAllowsShadow(initialRollout)) {
      return abstained(
        'rollout_disabled',
        'The exact tenant, capability, and version are not in shadow rollout.'
      )
    }

    let source: Readonly<AtomicUnitDamPreparedSource> | null
    try {
      source = await this.sources.loadCurrent({
        tenant_id: input.tenant_id,
        asset_id: input.asset_id,
        asset_version_id: input.asset_version_id,
        signal: input.signal,
      })
    } catch (error) {
      if (input.signal?.aborted) return abstained('cancelled', 'Execution was cancelled.')
      throw error
    }
    if (input.signal?.aborted) return abstained('cancelled', 'Execution was cancelled.')
    if (!source)
      return abstained('source_missing', 'The selected current DAM source was not found.')

    const sourceIssue = validateSource(input, source)
    if (sourceIssue) return abstained(sourceIssue.code, sourceIssue.issue)

    let virtualUnits: readonly AtomicUnitDamVirtualUnit[]
    try {
      virtualUnits = await this.pilot.readVirtualAssetUnits({
        tenant_id: input.tenant_id,
        asset_id: input.asset_id,
        signal: input.signal,
      })
    } catch (error) {
      if (input.signal?.aborted) return abstained('cancelled', 'Execution was cancelled.')
      throw error
    }
    if (input.signal?.aborted) return abstained('cancelled', 'Execution was cancelled.')
    if (!virtualUnitsMatchSource(virtualUnits, source)) {
      return abstained(
        'source_mismatch',
        'Virtual metadata did not match the selected current source fence.'
      )
    }

    const virtualSummaries = await Promise.all(
      virtualUnits.map(async (unit) => ({
        label_key: unit.meaning.label.key,
        subject_ref: objectRefAddress(unit.meaning.subject),
        semantic_fingerprint: (
          await this.fingerprints.semanticFingerprint({
            tenantId: input.tenant_id,
            workspaceKey: TENANT_WORKSPACE_KEY,
            primaryScope: unit.scopes.primary,
            meaning: unit.meaning,
          })
        ).value,
      }))
    )
    if (virtualSummaries.some((unit) => !HASH_PATTERN.test(unit.semantic_fingerprint))) {
      return abstained('source_fingerprint_invalid', 'A virtual semantic fingerprint was invalid.')
    }

    const candidateOutcomes: AtomicUnitDamPreparedCandidateOutcome[] = []
    for (const [index, selected] of input.proposals.entries()) {
      if (input.signal?.aborted) {
        return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
      }
      const preCandidateFence = await this.sourceFenceStatus(input, source)
      if (preCandidateFence === 'cancelled') {
        return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
      }
      if (preCandidateFence === 'changed') {
        return abstained(
          'source_changed',
          'The selected source or policy fence changed.',
          candidateOutcomes
        )
      }
      const preflight = candidatePreflight(index, selected, source)
      if (preflight) {
        candidateOutcomes.push(preflight)
        continue
      }
      let result: AtomicUnitDamCandidateResult
      try {
        result = await this.pilot.submitCandidate({
          tenant_id: input.tenant_id,
          profile: selected.profile,
          proposal: selected.proposal,
          signal: input.signal,
        })
      } catch (error) {
        if (input.signal?.aborted) {
          return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
        }
        throw error
      }
      if (input.signal?.aborted) {
        return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
      }
      candidateOutcomes.push(candidateOutcome(index, selected.proposal, result))
      const postCandidateFence = await this.sourceFenceStatus(input, source)
      if (postCandidateFence === 'cancelled') {
        return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
      }
      if (postCandidateFence === 'changed') {
        return abstained(
          'source_changed',
          'The selected source or policy fence changed.',
          candidateOutcomes
        )
      }
    }

    const finalSourceFence = await this.sourceFenceStatus(input, source)
    if (finalSourceFence === 'cancelled') {
      return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
    }
    if (finalSourceFence === 'changed') {
      return abstained(
        'source_changed',
        'The selected source or policy fence changed.',
        candidateOutcomes
      )
    }
    if (input.signal?.aborted) {
      return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
    }
    const finalRollout = await this.getRollout(input.tenant_id)
    if (input.signal?.aborted) {
      return abstained('cancelled', 'Execution was cancelled.', candidateOutcomes)
    }
    if (!sameRolloutFence(initialRollout, finalRollout)) {
      return abstained(
        'rollout_changed',
        'The governed rollout fence changed during materialization.',
        candidateOutcomes
      )
    }

    const persistedCandidateCount = candidateOutcomes.filter(
      (outcome) => outcome.disposition === 'persisted'
    ).length
    if (virtualSummaries.length + persistedCandidateCount === 0) {
      return abstained(
        'no_shadow_output',
        'No eligible virtual unit or candidate was produced.',
        candidateOutcomes
      )
    }

    const limitations = candidateOutcomes
      .filter((outcome) => outcome.disposition !== 'persisted')
      .map(
        (outcome) => `CANDIDATE_${outcome.proposal_index}_${outcome.code ?? outcome.disposition}`
      )
      .sort()
    const artifactIdentity = {
      schema: ATOMIC_UNIT_DAM_PREPARED_ARTIFACT_SCHEMA,
      profile_id: input.profile_id,
      source_fence: source.fence,
      request_fingerprint: input.request_fingerprint,
      rollout_decision_id: initialRollout.decision_id,
      rollout_decision_revision: initialRollout.decision_revision,
      virtual_units: [...virtualSummaries].sort(compareVirtualSummary),
      candidate_outcomes: candidateOutcomes.map(compactCandidateIdentity),
      limitations,
    }
    const artifactFingerprint = atomicUnitShadowArtifactFingerprint(artifactIdentity)
    if (!HASH_PATTERN.test(artifactFingerprint)) {
      return abstained(
        'source_fingerprint_invalid',
        'The shadow artifact fingerprint was invalid.',
        candidateOutcomes
      )
    }

    return {
      status: 'shadowed',
      artifact: Object.freeze({
        schema: ATOMIC_UNIT_DAM_PREPARED_ARTIFACT_SCHEMA,
        profile_id: input.profile_id,
        status: 'shadowed',
        source_fence: source.fence,
        request_fingerprint: input.request_fingerprint,
        artifact_fingerprint: artifactFingerprint,
        rollout_decision_id: initialRollout.decision_id!,
        rollout_decision_revision: initialRollout.decision_revision!,
        virtual_units: Object.freeze([...virtualSummaries].sort(compareVirtualSummary)),
        candidate_outcomes: Object.freeze(candidateOutcomes),
        virtual_unit_count: virtualSummaries.length,
        persisted_candidate_count: persistedCandidateCount,
        canonical_mutation_count: 0,
        consumer_cutover: false,
        limitations: Object.freeze(limitations),
      }),
    }
  }

  private getRollout(tenantId: string): Promise<AtomicUnitEffectiveRollout> {
    return this.rollout.getEffectiveRollout({
      tenant_id: tenantId,
      capability_id: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
      capability_version: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
    })
  }

  private async sourceFenceStatus(
    input: Readonly<AtomicUnitDamPreparedMaterializationInput>,
    source: Readonly<AtomicUnitDamPreparedSource>
  ): Promise<'current' | 'changed' | 'cancelled'> {
    try {
      const current = await this.sources.remainsCurrent({
        tenant_id: input.tenant_id,
        source,
        signal: input.signal,
      })
      if (input.signal?.aborted) return 'cancelled'
      return current ? 'current' : 'changed'
    } catch (error) {
      if (input.signal?.aborted) return 'cancelled'
      throw error
    }
  }
}

export function atomicUnitDamPreparedPolicyFingerprint(input: {
  tenant_id: string
  policy: AtomicUnitDamPreparedPolicyFence
}): string {
  return atomicUnitShadowArtifactFingerprint({
    schema: 'sara.atomic-unit-dam-policy-fence.v1',
    tenant_id: input.tenant_id,
    policy: input.policy,
  })
}

export function atomicUnitDamPreparedSourceFingerprint(input: {
  tenant_id: string
  fence: Omit<AtomicUnitDamPreparedSourceFence, 'source_fingerprint'>
}): string {
  return atomicUnitShadowArtifactFingerprint({
    schema: 'sara.atomic-unit-dam-source-fence.v1',
    tenant_id: input.tenant_id,
    fence: input.fence,
  })
}

export function atomicUnitDamPreparedRequestFingerprint(
  input: Readonly<AtomicUnitDamPreparedRequestIdentity>
): string {
  return atomicUnitShadowArtifactFingerprint({
    schema: ATOMIC_UNIT_DAM_PREPARED_REQUEST_SCHEMA,
    tenant_id: input.tenant_id,
    profile_id: input.profile_id,
    selection_id: input.selection_id,
    asset_id: input.asset_id,
    asset_version_id: input.asset_version_id,
    source_object_type: input.source_object_type,
    expected_source_version: input.expected_source_version,
    expected_source_hash: input.expected_source_hash,
    proposals: input.proposals.map((selected, index) => ({
      index,
      profile: selected.profile,
      ...candidateIdentity(selected.proposal),
    })),
  })
}

function validateSelection(input: AtomicUnitDamPreparedRequestIdentity): string | null {
  if (
    typeof input.selection_id !== 'string' ||
    !input.selection_id.trim() ||
    typeof input.asset_id !== 'string' ||
    !input.asset_id.trim() ||
    typeof input.asset_version_id !== 'string' ||
    !input.asset_version_id.trim() ||
    (input.source_object_type !== 'asset' && input.source_object_type !== 'asset_version') ||
    typeof input.expected_source_version !== 'string' ||
    !input.expected_source_version.trim() ||
    typeof input.expected_source_hash !== 'string' ||
    !HASH_PATTERN.test(input.expected_source_hash)
  ) {
    return 'An exact selected asset/version and current source fence are required.'
  }
  if (!Array.isArray(input.proposals)) return 'Selected structured proposals must be an array.'
  if (input.proposals.length > MAX_SELECTED_PROPOSALS) {
    return `At most ${MAX_SELECTED_PROPOSALS} selected structured proposals are allowed.`
  }
  if (
    input.proposals.some(
      (selected) =>
        !selected ||
        typeof selected !== 'object' ||
        !selected.proposal ||
        typeof selected.proposal !== 'object' ||
        Array.isArray(selected.proposal)
    )
  ) {
    return 'Only selected structured Atomic Unit proposals are allowed.'
  }
  return null
}

function selectedSourceVersion(
  input: Pick<AtomicUnitDamPreparedRequestIdentity, 'source_object_type'>,
  fence: AtomicUnitDamPreparedSourceFence
): string {
  return input.source_object_type === 'asset'
    ? fence.root_source_version
    : fence.asset_version_source_version
}

function selectedSourceHash(
  input: Pick<AtomicUnitDamPreparedRequestIdentity, 'source_object_type'>,
  fence: AtomicUnitDamPreparedSourceFence
): string {
  return input.source_object_type === 'asset'
    ? fence.root_source_hash
    : fence.asset_version_source_hash
}

function validateSource(
  input: AtomicUnitDamPreparedMaterializationInput,
  source: Readonly<AtomicUnitDamPreparedSource>
): { code: AtomicUnitDamPreparedAbstentionCode; issue: string } | null {
  const { snapshot, fence, policy } = source
  if (
    snapshot.tenant_id !== input.tenant_id ||
    fence.asset_id !== input.asset_id ||
    fence.asset_version_id !== input.asset_version_id ||
    snapshot.asset.ref.tenant_id !== input.tenant_id ||
    snapshot.asset.ref.object_id !== input.asset_id ||
    snapshot.asset.current_version_ref?.object_id !== input.asset_version_id ||
    snapshot.asset_version?.ref.object_id !== input.asset_version_id ||
    selectedSourceVersion(input, fence) !== input.expected_source_version ||
    selectedSourceHash(input, fence) !== input.expected_source_hash ||
    snapshot.source.source_version !== fence.root_source_version ||
    snapshot.source.source_hash !== fence.root_source_hash
  ) {
    return {
      code: 'source_mismatch',
      issue: 'The selected asset/version source fence does not match.',
    }
  }
  if (
    policy.deleted ||
    policy.no_ai_usage ||
    !policy.visible ||
    policy.sensitivity !== 'normal' ||
    snapshot.policy.deleted ||
    snapshot.policy.no_ai_usage ||
    !snapshot.policy.visible ||
    snapshot.invalidation.invalidated ||
    !snapshot.canonical_current ||
    snapshot.freshness !== 'current'
  ) {
    return {
      code: 'source_ineligible',
      issue: 'The selected source is deleted, blocked, hidden, sensitive, stale, or invalidated.',
    }
  }
  const expectedPolicy = atomicUnitDamPreparedPolicyFingerprint({
    tenant_id: input.tenant_id,
    policy,
  })
  if (!HASH_PATTERN.test(fence.policy_fingerprint) || fence.policy_fingerprint !== expectedPolicy) {
    return {
      code: 'policy_fingerprint_invalid',
      issue: 'The source policy fingerprint is invalid.',
    }
  }
  const expectedSource = atomicUnitDamPreparedSourceFingerprint({
    tenant_id: input.tenant_id,
    fence: {
      asset_id: fence.asset_id,
      asset_version_id: fence.asset_version_id,
      root_source_version: fence.root_source_version,
      root_source_hash: fence.root_source_hash,
      asset_version_source_version: fence.asset_version_source_version,
      asset_version_source_hash: fence.asset_version_source_hash,
      policy_fingerprint: fence.policy_fingerprint,
    },
  })
  if (!HASH_PATTERN.test(fence.source_fingerprint) || fence.source_fingerprint !== expectedSource) {
    return {
      code: 'source_fingerprint_invalid',
      issue: 'The selected source fingerprint is invalid.',
    }
  }
  return null
}

function virtualUnitsMatchSource(
  units: readonly AtomicUnitDamVirtualUnit[],
  source: Readonly<AtomicUnitDamPreparedSource>
): boolean {
  const allowedSubjects = new Set([
    objectRefAddress(source.snapshot.asset.ref),
    ...(source.snapshot.asset_version ? [objectRefAddress(source.snapshot.asset_version.ref)] : []),
  ])
  return units.every(
    (unit) =>
      unit.physical_class === 'virtual' &&
      unit.canonical_current &&
      unit.freshness === 'current' &&
      allowedSubjects.has(objectRefAddress(unit.meaning.subject)) &&
      unit.source_ref.object.tenant_id === source.snapshot.tenant_id &&
      unit.source_ref.source_version === source.fence.root_source_version &&
      unit.source_ref.source_hash === source.fence.root_source_hash
  )
}

function candidatePreflight(
  index: number,
  selected: AtomicUnitDamSelectedProposal,
  source: Readonly<AtomicUnitDamPreparedSource>
): AtomicUnitDamPreparedCandidateOutcome | null {
  const shape = validateAtomicUnitCandidate(selected.proposal, {
    expected_tenant_id: source.snapshot.tenant_id,
    mode: 'shape',
  })
  if (!shape.ok) return invalidCandidate(index, shape)
  const candidate = shape.candidate
  const allowedSubjects = new Set(source.allowed_candidate_subjects.map(objectRefAddress))
  if (!allowedSubjects.has(objectRefAddress(candidate.meaning.subject))) {
    return rejectedCandidate(index, candidate, 'source_mismatch', [
      'The candidate subject is not linked to the selected current asset version.',
    ])
  }
  if (!candidateRefsMatchSelectedSource(candidate, source)) {
    return rejectedCandidate(index, candidate, 'source_mismatch', [
      'Candidate source/evidence refs do not match the selected current source fence.',
    ])
  }
  if (
    VISUAL_LABELS.has(candidate.meaning.label.key) &&
    !hasCurrentVisualEvidence(candidate, source)
  ) {
    return {
      ...rejectedCandidate(index, candidate, 'visual_evidence_required', [
        'Current inspected page evidence is required for signature or stamp claims.',
      ]),
      disposition: 'abstained',
    }
  }
  return null
}

function candidateRefsMatchSelectedSource(
  candidate: AtomicUnitCandidateV1,
  source: Readonly<AtomicUnitDamPreparedSource>
): boolean {
  if (candidate.source_refs.length === 0 || candidate.evidence_refs.length === 0) return false
  const allowedObjects = new Set([
    objectRefAddress(source.snapshot.asset.ref),
    ...(source.snapshot.asset.current_version_ref
      ? [objectRefAddress(source.snapshot.asset.current_version_ref)]
      : []),
    ...source.allowed_candidate_subjects.map(objectRefAddress),
  ])
  return [
    ...candidate.source_refs,
    ...candidate.evidence_refs,
    ...candidate.contradiction_refs,
  ].every(
    (ref) =>
      allowedObjects.has(objectRefAddress(ref.object)) &&
      ref.source_version === source.fence.asset_version_source_version &&
      ref.source_hash === source.fence.asset_version_source_hash
  )
}

function hasCurrentVisualEvidence(
  candidate: AtomicUnitCandidateV1,
  source: Readonly<AtomicUnitDamPreparedSource>
): boolean {
  if (
    source.prepared_source_chain.status !== 'current' ||
    source.prepared_source_chain.source_hash !== source.fence.asset_version_source_hash ||
    source.prepared_source_chain.source_version !== source.fence.asset_version_source_version
  ) {
    return false
  }
  const available = new Set(
    source.visual_evidence
      .filter(
        (page) =>
          page.status === 'available' &&
          page.asset_version_id === source.fence.asset_version_id &&
          page.visual_inspection_complete &&
          page.visual_claim_allowed
      )
      .map((page) => evidenceRefAddress(page.evidence_ref))
  )
  return candidate.evidence_refs.some(
    (ref) =>
      ref.role === 'visual_confirmation' &&
      ref.locator.type === 'document_page' &&
      available.has(evidenceRefAddress(ref))
  )
}

function candidateOutcome(
  index: number,
  proposal: unknown,
  result: AtomicUnitDamCandidateResult
): AtomicUnitDamPreparedCandidateOutcome {
  const identity = candidateIdentity(proposal)
  if (result.ok) {
    return {
      proposal_index: index,
      candidate_id: identity.candidate_id,
      label_key: identity.label_key,
      disposition: 'persisted',
      record_id: result.candidate.id,
      code: null,
      issues: [],
    }
  }
  return {
    proposal_index: index,
    candidate_id: identity.candidate_id,
    label_key: identity.label_key,
    disposition: result.disposition,
    record_id: null,
    code: result.code,
    issues: result.issues,
  }
}

function invalidCandidate(
  index: number,
  validation: Extract<AtomicUnitCandidateValidationResult, { ok: false }>
): AtomicUnitDamPreparedCandidateOutcome {
  return {
    proposal_index: index,
    candidate_id: null,
    label_key: null,
    disposition: validation.disposition,
    record_id: null,
    code: 'candidate_invalid',
    issues: validation.issues,
  }
}

function rejectedCandidate(
  index: number,
  candidate: AtomicUnitCandidateV1,
  code: string,
  issues: readonly string[]
): AtomicUnitDamPreparedCandidateOutcome {
  return {
    proposal_index: index,
    candidate_id: candidate.id,
    label_key: candidate.meaning.label.key,
    disposition: 'rejected',
    record_id: null,
    code,
    issues,
  }
}

function candidateIdentity(proposal: unknown): {
  candidate_id: string | null
  label_key: string | null
  semantic_fingerprint: string | null
  idempotency_key: string | null
} {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return {
      candidate_id: null,
      label_key: null,
      semantic_fingerprint: null,
      idempotency_key: null,
    }
  }
  const record = proposal as Record<string, unknown>
  const meaning =
    record.meaning && typeof record.meaning === 'object' && !Array.isArray(record.meaning)
      ? (record.meaning as Record<string, unknown>)
      : null
  const label =
    meaning?.label && typeof meaning.label === 'object' && !Array.isArray(meaning.label)
      ? (meaning.label as Record<string, unknown>)
      : null
  return {
    candidate_id: typeof record.id === 'string' ? record.id : null,
    label_key: typeof label?.key === 'string' ? label.key : null,
    semantic_fingerprint:
      typeof record.semantic_fingerprint === 'string' ? record.semantic_fingerprint : null,
    idempotency_key: typeof record.idempotency_key === 'string' ? record.idempotency_key : null,
  }
}

function compactCandidateIdentity(outcome: AtomicUnitDamPreparedCandidateOutcome) {
  return {
    proposal_index: outcome.proposal_index,
    candidate_id: outcome.candidate_id,
    label_key: outcome.label_key,
    disposition: outcome.disposition,
    record_id: outcome.record_id,
    code: outcome.code,
  }
}

function rolloutAllowsShadow(rollout: AtomicUnitEffectiveRollout): boolean {
  return Boolean(
    rollout.shadow_evaluation_enabled &&
    rollout.state === 'decision_applied' &&
    rollout.decision_id &&
    rollout.decision_revision &&
    !rollout.emergency_disabled
  )
}

function sameRolloutFence(
  initial: AtomicUnitEffectiveRollout,
  current: AtomicUnitEffectiveRollout
): boolean {
  return (
    rolloutAllowsShadow(current) &&
    current.stage === initial.stage &&
    current.decision_id === initial.decision_id &&
    current.decision_revision === initial.decision_revision &&
    current.scorecard_id === initial.scorecard_id &&
    current.scorecard_input_hash === initial.scorecard_input_hash
  )
}

function compareVirtualSummary(
  left: AtomicUnitDamPreparedVirtualUnitSummary,
  right: AtomicUnitDamPreparedVirtualUnitSummary
): number {
  return (
    left.label_key.localeCompare(right.label_key) ||
    left.subject_ref.localeCompare(right.subject_ref) ||
    left.semantic_fingerprint.localeCompare(right.semantic_fingerprint)
  )
}

function abstained(
  code: AtomicUnitDamPreparedAbstentionCode,
  limitation: string,
  candidateOutcomes: readonly AtomicUnitDamPreparedCandidateOutcome[] = []
): AtomicUnitDamPreparedMaterializationResult {
  return {
    status: 'abstained',
    code,
    limitations: [limitation],
    candidate_outcomes: candidateOutcomes,
  }
}
