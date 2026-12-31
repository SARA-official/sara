import type {
  AtomicUnitCandidateRecordFactory,
  AtomicUnitCandidateRecordFactoryInput,
} from './AtomicUnitCandidateRecordFactory'
import {
  validateAtomicUnitCandidate,
  type AtomicUnitCandidateValidationContext,
  type AtomicUnitCandidateValidationResult,
} from './AtomicUnitCandidateValidator'
import type {
  AtomicUnitRolloutExecutionRole,
  AtomicUnitRolloutService,
} from './AtomicUnitRolloutService'
import type { AtomicUnitCandidateRecord, AtomicUnitStore } from './AtomicUnitStore'
import type { AtomicUnitCandidateV1 } from './AtomicUnitTypes'

export const MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY =
  'atomic-units.memory-firewall-shadow' as const

export type MemoryFirewallPilotLifecycleState =
  | 'accepted'
  | 'pending'
  | 'rejected'
  | 'expired'
  | 'superseded'
  | 'invalidated'

export interface ReviewedMemoryFirewallSemanticOutput {
  readonly tenant_id: string
  readonly lifecycle_state: MemoryFirewallPilotLifecycleState
  readonly reviewed_by: string | null
  readonly reviewed_at: Date | null
  readonly invalidated_at?: Date | null
  readonly superseded_at?: Date | null
  readonly expires_at?: Date | null
  readonly semantic_proposal: AtomicUnitCandidateV1
  readonly provenance: {
    readonly candidate_id: string
    readonly promotion_idempotency_key: string
    readonly source_hash: string
    readonly source_refs: readonly string[]
    readonly evidence_refs: readonly string[]
    readonly policy_state: 'accepted'
    readonly review_required: true
  }
  readonly validation_context: Omit<
    AtomicUnitCandidateValidationContext,
    'expected_tenant_id' | 'mode' | 'confirmation' | 'policy_gate_satisfied'
  >
}

export interface AtomicUnitMemoryFirewallPilotAllowlistEntry {
  readonly capability_id: string
  readonly capability_version: string
  readonly profile_id: string
}

export interface AtomicUnitMemoryFirewallPrimaryWrite<T> {
  readonly idempotency_key: string
  write(input: {
    readonly idempotency_key: string
    readonly reviewed_output: ReviewedMemoryFirewallSemanticOutput
  }): Promise<T>
}

export interface AtomicUnitMemoryFirewallPilotInput<T> {
  readonly capability_id: string
  readonly capability_version: string
  readonly profile_id: string
  readonly reviewed_output: ReviewedMemoryFirewallSemanticOutput
  readonly primary: AtomicUnitMemoryFirewallPrimaryWrite<T>
  readonly candidate_record: Omit<
    AtomicUnitCandidateRecordFactoryInput,
    'candidate' | 'tenantId' | 'validationContext'
  >
  readonly signal?: AbortSignal
}

export interface AtomicUnitMemoryFirewallPostPrimaryInput {
  readonly capability_id: string
  readonly capability_version: string
  readonly profile_id: string
  readonly primary_idempotency_key: string
  readonly reviewed_output: ReviewedMemoryFirewallSemanticOutput
  readonly candidate_record: Omit<
    AtomicUnitCandidateRecordFactoryInput,
    'candidate' | 'tenantId' | 'validationContext'
  >
  readonly signal?: AbortSignal
}

export type AtomicUnitMemoryFirewallShadowResult =
  | {
      readonly status: 'persisted'
      readonly candidate: AtomicUnitCandidateRecord
      readonly materialization_operation_id?: string
      readonly atomic_unit_id?: string
      readonly read_primary?: 'legacy' | 'atomic'
    }
  | {
      readonly status: 'skipped'
      readonly reason: 'not_allowlisted' | 'rollout_not_shadow' | 'cancelled'
    }
  | {
      readonly status: 'blocked'
      readonly reason:
        | 'ineligible_review_state'
        | 'invalid_semantic_proposal'
        | 'source_invalidated'
        | 'materialization_rejected'
      readonly validation?: Extract<AtomicUnitCandidateValidationResult, { ok: false }>
    }
  | {
      readonly status: 'failed'
      readonly phase:
        | 'rollout'
        | 'validation'
        | 'factory'
        | 'persistence'
        | 'linkage'
        | 'reconciliation'
      readonly error: unknown
    }

export type AtomicUnitMemoryFirewallPilotResult<T> =
  | { readonly status: 'blocked'; readonly reason: 'ineligible_review_state' | 'cancelled' }
  | { readonly status: 'primary_failed'; readonly error: unknown }
  | {
      readonly status: 'primary_succeeded'
      readonly primary: T
      readonly shadow: AtomicUnitMemoryFirewallShadowResult
    }

export interface AtomicUnitMemoryFirewallPilotObservation {
  readonly tenant_id: string
  readonly capability_id: string
  readonly capability_version: string
  readonly profile_id: string
  readonly primary_succeeded: true
  readonly shadow_status: AtomicUnitMemoryFirewallShadowResult['status']
  readonly shadow_reason?: string
}

interface AtomicUnitMemoryFirewallPilotDependencies {
  readonly rollout: Pick<AtomicUnitRolloutService, 'isExecutionAllowed'>
  readonly candidateFactory: Pick<AtomicUnitCandidateRecordFactory, 'create'>
  readonly candidateStore: Pick<AtomicUnitStore, 'intakeCandidate'>
  readonly allowlist: readonly AtomicUnitMemoryFirewallPilotAllowlistEntry[]
  readonly validateCandidate?: typeof validateAtomicUnitCandidate
  readonly observe?: (event: AtomicUnitMemoryFirewallPilotObservation) => void | Promise<void>
  readonly clock?: () => Date
}

export class AtomicUnitMemoryFirewallPilotService {
  private readonly validateCandidate: typeof validateAtomicUnitCandidate
  private readonly clock: () => Date

  constructor(private readonly dependencies: AtomicUnitMemoryFirewallPilotDependencies) {
    this.validateCandidate = dependencies.validateCandidate ?? validateAtomicUnitCandidate
    this.clock = dependencies.clock ?? (() => new Date())
  }

  async dualWrite<T>(
    input: AtomicUnitMemoryFirewallPilotInput<T>
  ): Promise<AtomicUnitMemoryFirewallPilotResult<T>> {
    if (input.signal?.aborted) return { status: 'blocked', reason: 'cancelled' }
    if (!reviewIsEligible(input.reviewed_output, this.clock())) {
      return { status: 'blocked', reason: 'ineligible_review_state' }
    }

    let primary: T
    try {
      primary = await input.primary.write({
        idempotency_key: input.primary.idempotency_key,
        reviewed_output: input.reviewed_output,
      })
    } catch (error) {
      return { status: 'primary_failed', error }
    }

    const shadow = await this.afterPrimaryWrite({
      capability_id: input.capability_id,
      capability_version: input.capability_version,
      profile_id: input.profile_id,
      primary_idempotency_key: input.primary.idempotency_key,
      reviewed_output: input.reviewed_output,
      candidate_record: input.candidate_record,
      signal: input.signal,
    })
    await this.observe(input, shadow)
    return { status: 'primary_succeeded', primary, shadow }
  }

  async afterPrimaryWrite(
    input: AtomicUnitMemoryFirewallPostPrimaryInput
  ): Promise<AtomicUnitMemoryFirewallShadowResult> {
    return this.persistReviewed(input, 'shadow')
  }

  async materializeReviewed(
    input: AtomicUnitMemoryFirewallPostPrimaryInput
  ): Promise<AtomicUnitMemoryFirewallShadowResult> {
    return this.persistReviewed(input, 'materializer')
  }

  private async persistReviewed(
    input: AtomicUnitMemoryFirewallPostPrimaryInput,
    executionRole: Extract<AtomicUnitRolloutExecutionRole, 'shadow' | 'materializer'>
  ): Promise<AtomicUnitMemoryFirewallShadowResult> {
    if (input.signal?.aborted) return { status: 'skipped', reason: 'cancelled' }
    if (!this.isAllowlisted(input)) return { status: 'skipped', reason: 'not_allowlisted' }

    const rolloutKey = {
      tenant_id: input.reviewed_output.tenant_id,
      capability_id: input.capability_id,
      capability_version: input.capability_version,
    }
    let rolloutAllowed: boolean
    try {
      rolloutAllowed = await this.dependencies.rollout.isExecutionAllowed(
        rolloutKey,
        executionRole
      )
    } catch (error) {
      return { status: 'failed', phase: 'rollout', error }
    }
    if (!rolloutAllowed) {
      if (executionRole === 'materializer') {
        return {
          status: 'failed',
          phase: 'rollout',
          error: new Error('POLICY_BLOCKED: Atomic Unit memory materialization is disabled.'),
        }
      }
      return { status: 'skipped', reason: 'rollout_not_shadow' }
    }
    if (input.signal?.aborted) return { status: 'skipped', reason: 'cancelled' }

    const proposal = input.reviewed_output.semantic_proposal
    if (
      !proposalMatchesReviewedMemory(proposal, input.reviewed_output, input.primary_idempotency_key)
    ) {
      return { status: 'blocked', reason: 'invalid_semantic_proposal' }
    }

    const validationContext: AtomicUnitCandidateValidationContext = {
      ...input.reviewed_output.validation_context,
      expected_tenant_id: input.reviewed_output.tenant_id,
      mode: 'activation',
      confirmation: 'user_confirmed',
      policy_gate_satisfied: true,
    }
    let validation: AtomicUnitCandidateValidationResult
    try {
      validation = this.validateCandidate(proposal, validationContext)
    } catch (error) {
      return { status: 'failed', phase: 'validation', error }
    }
    if (!validation.ok) {
      return { status: 'blocked', reason: 'invalid_semantic_proposal', validation }
    }
    if (input.signal?.aborted) return { status: 'skipped', reason: 'cancelled' }

    let record: AtomicUnitCandidateRecord
    try {
      const factoryValidationContext = {
        ...input.reviewed_output.validation_context,
        confirmation: 'user_confirmed' as const,
        policy_gate_satisfied: true,
      }
      record = await this.dependencies.candidateFactory.create({
        ...input.candidate_record,
        inheritedPolicy: {
          ...input.candidate_record.inheritedPolicy,
          memory_firewall: reviewedPolicySnapshot(input.reviewed_output),
        },
        candidate: validation.candidate,
        tenantId: input.reviewed_output.tenant_id,
        validationContext: factoryValidationContext,
      })
    } catch (error) {
      return { status: 'failed', phase: 'factory', error }
    }
    if (input.signal?.aborted) return { status: 'skipped', reason: 'cancelled' }

    try {
      const candidate = await this.dependencies.candidateStore.intakeCandidate(record)
      return { status: 'persisted', candidate }
    } catch (error) {
      return { status: 'failed', phase: 'persistence', error }
    }
  }

  private isAllowlisted(input: AtomicUnitMemoryFirewallPostPrimaryInput): boolean {
    return this.dependencies.allowlist.some(
      (entry) =>
        entry.capability_id === input.capability_id &&
        entry.capability_version === input.capability_version &&
        entry.profile_id === input.profile_id
    )
  }

  private async observe<T>(
    input: AtomicUnitMemoryFirewallPilotInput<T>,
    shadow: AtomicUnitMemoryFirewallShadowResult
  ): Promise<void> {
    if (!this.dependencies.observe) return
    const shadowReason =
      'reason' in shadow ? shadow.reason : shadow.status === 'failed' ? shadow.phase : undefined
    try {
      await this.dependencies.observe({
        tenant_id: input.reviewed_output.tenant_id,
        capability_id: input.capability_id,
        capability_version: input.capability_version,
        profile_id: input.profile_id,
        primary_succeeded: true,
        shadow_status: shadow.status,
        shadow_reason: shadowReason,
      })
    } catch {
      // Shadow telemetry is best effort and cannot alter the authoritative write result.
    }
  }
}

function reviewIsEligible(output: ReviewedMemoryFirewallSemanticOutput, now: Date): boolean {
  const reviewTime = output.reviewed_at?.getTime()
  const expiresAt = output.expires_at?.getTime()
  return (
    output.lifecycle_state === 'accepted' &&
    Boolean(output.reviewed_by) &&
    Number.isFinite(reviewTime) &&
    reviewTime! <= now.getTime() &&
    !output.invalidated_at &&
    !output.superseded_at &&
    (!output.expires_at || (Number.isFinite(expiresAt) && expiresAt! > now.getTime())) &&
    output.provenance.policy_state === 'accepted' &&
    output.provenance.review_required === true &&
    Boolean(output.provenance.candidate_id.trim()) &&
    Boolean(output.provenance.promotion_idempotency_key.trim()) &&
    /^[a-f0-9]{64}$/i.test(output.provenance.source_hash) &&
    output.provenance.source_refs.length > 0 &&
    output.provenance.evidence_refs.length > 0
  )
}

function proposalMatchesReviewedMemory(
  proposal: AtomicUnitCandidateV1,
  output: ReviewedMemoryFirewallSemanticOutput,
  primaryIdempotencyKey: string
): boolean {
  return (
    proposal.tenant_id === output.tenant_id &&
    proposal.state === 'pending' &&
    proposal.origin.kind === 'memory_firewall' &&
    proposal.reason_code === 'memory_firewall_promotion' &&
    proposal.persistence_intent === 'cross_scope_candidate' &&
    proposal.meaning.subject.tenant_id === output.tenant_id &&
    proposal.scopes.primary.ref.tenant_id === output.tenant_id &&
    proposal.idempotency_key === output.provenance.promotion_idempotency_key &&
    primaryIdempotencyKey === output.provenance.promotion_idempotency_key
  )
}

function reviewedPolicySnapshot(
  output: ReviewedMemoryFirewallSemanticOutput
): Readonly<Record<string, unknown>> {
  return {
    candidate_id: output.provenance.candidate_id,
    promotion_idempotency_key: output.provenance.promotion_idempotency_key,
    source_hash: output.provenance.source_hash,
    source_refs: [...output.provenance.source_refs],
    evidence_refs: [...output.provenance.evidence_refs],
    policy_state: output.provenance.policy_state,
    review_required: output.provenance.review_required,
    reviewed_by: output.reviewed_by,
    reviewed_at: output.reviewed_at?.toISOString() ?? null,
    primary_scope_class: output.semantic_proposal.scopes.primary.class,
  }
}
