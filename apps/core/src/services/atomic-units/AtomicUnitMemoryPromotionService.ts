import type { AtomicUnitMemoryPromotionState } from '../../config/database'
import type {
  AtomicUnitMemoryFirewallPostPrimaryInput,
  AtomicUnitMemoryFirewallShadowResult,
} from './AtomicUnitMemoryFirewallPilotService'
import type {
  AtomicUnitEffectiveRollout,
  AtomicUnitRolloutService,
} from './AtomicUnitRolloutService'
import {
  type AtomicUnitCandidateRecord,
  type AtomicUnitMaterializationResult,
} from './AtomicUnitStore'

export interface AtomicUnitMemoryPromotionLink {
  readonly id: string
  readonly tenantId: string
  readonly workspaceKey: string
  readonly preparedMemoryCandidateId: string
  readonly legacyKnowledgeRecordId: string
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly materializationRolloutDecisionId: string
  readonly materializationRolloutDecisionRevision: string
  readonly materializationRolloutEvidenceHash: string
  readonly readRolloutDecisionId: string | null
  readonly readRolloutDecisionRevision: string | null
  readonly readRolloutEvidenceHash: string | null
  readonly sourceHash: string
  readonly atomicCandidateId: string
  readonly atomicCandidateCreatedAt: Date
  readonly atomicMaterializationOperationId: string | null
  readonly atomicUnitId: string | null
  readonly state: AtomicUnitMemoryPromotionState
  readonly readPrimary: 'legacy' | 'atomic'
  readonly rollbackGeneration: string
  readonly rollbackReason: string | null
  readonly rolledBackAt: Date | null
  readonly lastErrorCode: string | null
  readonly createdAt: Date
  readonly updatedAt: Date
}

export interface AtomicUnitMemoryPromotionLinkStore {
  createCandidateLink(input: {
    readonly tenantId: string
    readonly preparedMemoryCandidateId: string
    readonly legacyKnowledgeRecordId: string
    readonly sourceHash: string
    readonly candidate: AtomicUnitCandidateRecord
    readonly rollout: AtomicUnitEffectiveRollout
  }): Promise<AtomicUnitMemoryPromotionLink>
  completeMaterialization(input: {
    readonly link: AtomicUnitMemoryPromotionLink
    readonly materialization: AtomicUnitMaterializationResult
    readonly readRollout: AtomicUnitEffectiveRollout | null
  }): Promise<AtomicUnitMemoryPromotionLink>
  markTerminal(input: {
    readonly link: AtomicUnitMemoryPromotionLink
    readonly state: 'source_invalidated' | 'cancelled' | 'failed'
    readonly errorCode: string
    readonly materializationOperationId?: string
  }): Promise<AtomicUnitMemoryPromotionLink>
  findByMemoryCandidate(
    tenantId: string,
    preparedMemoryCandidateId: string
  ): Promise<AtomicUnitMemoryPromotionLink | null>
  validateAtomicLineage(link: AtomicUnitMemoryPromotionLink): Promise<boolean>
  activateAtomicPrimary(
    link: AtomicUnitMemoryPromotionLink,
    rollout: AtomicUnitEffectiveRollout
  ): Promise<AtomicUnitMemoryPromotionLink>
  rollbackToLegacy(input: {
    readonly link: AtomicUnitMemoryPromotionLink
    readonly reason: string
  }): Promise<AtomicUnitMemoryPromotionLink>
}

export interface AtomicUnitMemoryPromotionInput {
  readonly pilotInput: AtomicUnitMemoryFirewallPostPrimaryInput
  readonly legacyKnowledgeRecordId: string
  readonly sourceHash: string
  readonly signal?: AbortSignal
}

export type AtomicUnitMemoryReadSelection =
  | {
      readonly primary: 'legacy'
      readonly legacyKnowledgeRecordId: string | null
      readonly reason:
        | 'link_missing'
        | 'rollout_not_consumer'
        | 'rollout_invalid'
        | 'atomic_not_materialized'
        | 'atomic_lineage_invalid'
        | 'rolled_back'
    }
  | {
      readonly primary: 'atomic'
      readonly atomicUnitId: string
      readonly legacyKnowledgeRecordId: string
      readonly rolloutDecisionId: string
    }

export type AtomicUnitMemoryConsumerReadSelection =
  | { readonly primary: 'legacy'; readonly reason: string }
  | {
      readonly primary: 'atomic'
      readonly atomicUnitId: string
      readonly preparedMemoryCandidateId: string
      readonly legacyKnowledgeRecordId: string
      readonly rolloutDecisionId: string
    }
  | {
      readonly primary: 'unavailable'
      readonly legacyKnowledgeRecordId: string
      readonly reason: 'source_authorization_or_lineage_unavailable'
    }

/**
 * Consumer-specific read selection. Unlike the Memory Firewall writer selector, this is
 * non-mutating: a missing or disabled consumer rollout keeps this consumer on legacy without
 * rolling back the shared producer link.
 */
export async function selectAtomicUnitMemoryForConsumer(input: {
  readonly tenantId: string
  readonly legacyKnowledgeRecordId: string
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly links: Pick<AtomicUnitMemoryPromotionLinkStore, 'validateAtomicLineage'> & {
    findByLegacyKnowledgeRecord(
      tenantId: string,
      legacyKnowledgeRecordId: string
    ): Promise<AtomicUnitMemoryPromotionLink | null>
  }
  readonly rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
}): Promise<AtomicUnitMemoryConsumerReadSelection> {
  const link = await input.links.findByLegacyKnowledgeRecord(
    input.tenantId,
    input.legacyKnowledgeRecordId
  )
  if (!link || link.tenantId !== input.tenantId)
    return { primary: 'legacy', reason: 'link_missing' }

  let rollout: AtomicUnitEffectiveRollout
  try {
    rollout = await input.rollout.getEffectiveRollout({
      tenant_id: input.tenantId,
      capability_id: input.capabilityId,
      capability_version: input.capabilityVersion,
    })
  } catch {
    return { primary: 'legacy', reason: 'rollout_unavailable' }
  }
  if (
    rollout.tenant_id !== input.tenantId ||
    rollout.capability_id !== input.capabilityId ||
    rollout.capability_version !== input.capabilityVersion ||
    rollout.state !== 'decision_applied' ||
    !rollout.consumer_read_enabled ||
    !completeDecisionEvidence(rollout)
  ) {
    return { primary: 'legacy', reason: 'consumer_rollout_not_enabled' }
  }

  if (
    !['atomic_shadow', 'atomic_primary'].includes(link.state) ||
    !link.atomicUnitId ||
    !link.atomicMaterializationOperationId
  ) {
    return { primary: 'legacy', reason: 'atomic_not_materialized' }
  }
  if (!(await input.links.validateAtomicLineage(link))) {
    return {
      primary: 'unavailable',
      legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
      reason: 'source_authorization_or_lineage_unavailable',
    }
  }
  return {
    primary: 'atomic',
    atomicUnitId: link.atomicUnitId,
    preparedMemoryCandidateId: link.preparedMemoryCandidateId,
    legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
    rolloutDecisionId: rollout.decision_id!,
  }
}

interface AtomicUnitMemoryPromotionDependencies {
  readonly pilot: {
    afterPrimaryWrite(
      input: AtomicUnitMemoryFirewallPostPrimaryInput
    ): Promise<AtomicUnitMemoryFirewallShadowResult>
  }
  readonly rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
  readonly links: AtomicUnitMemoryPromotionLinkStore
  readonly reconciler: {
    reconcile(candidate: AtomicUnitCandidateRecord): Promise<AtomicUnitMaterializationResult>
  }
}

/**
 * Deterministic AU4 boundary. The model and Tool Broker can propose semantic
 * candidates, but only the reviewed Memory Firewall path can invoke this
 * service after the compatibility write has committed.
 */
export class AtomicUnitMemoryPromotionService {
  constructor(private readonly dependencies: AtomicUnitMemoryPromotionDependencies) {}

  async promote(
    input: AtomicUnitMemoryPromotionInput
  ): Promise<AtomicUnitMemoryFirewallShadowResult> {
    if (input.signal?.aborted) return { status: 'skipped', reason: 'cancelled' }

    const shadow = await this.dependencies.pilot.afterPrimaryWrite({
      ...input.pilotInput,
      signal: input.signal ?? input.pilotInput.signal,
    })
    if (shadow.status !== 'persisted') return shadow

    const rollout = await this.dependencies.rollout.getEffectiveRollout(rolloutKey(input))
    if (!usableMaterializationRollout(rollout)) {
      return {
        status: 'failed',
        phase: 'rollout',
        error: new Error('The exact governed rollout decision changed before AU4 linkage.'),
      }
    }

    let link: AtomicUnitMemoryPromotionLink
    try {
      link = await this.dependencies.links.createCandidateLink({
        tenantId: input.pilotInput.reviewed_output.tenant_id,
        preparedMemoryCandidateId: input.pilotInput.reviewed_output.provenance.candidate_id,
        legacyKnowledgeRecordId: input.legacyKnowledgeRecordId,
        sourceHash: input.sourceHash,
        candidate: shadow.candidate,
        rollout,
      })
    } catch (error) {
      if (isUndefinedTableError(error)) return shadow
      return { status: 'failed', phase: 'linkage', error }
    }

    const existing = await this.existingPromotionResult(link, shadow.candidate)
    if (existing) return existing

    if (input.signal?.aborted) {
      await this.dependencies.links.markTerminal({
        link,
        state: 'cancelled',
        errorCode: 'PROMOTION_CANCELLED',
      })
      return { status: 'skipped', reason: 'cancelled' }
    }

    let materialization: AtomicUnitMaterializationResult
    try {
      materialization = await this.dependencies.reconciler.reconcile(shadow.candidate)
    } catch (error) {
      await this.dependencies.links.markTerminal({
        link,
        state: 'failed',
        errorCode: errorCode(error, 'RECONCILIATION_FAILED'),
      })
      return { status: 'failed', phase: 'reconciliation', error }
    }

    if (materialization.disposition !== 'accepted' || !materialization.unitId) {
      const sourceInvalidated = materialization.reasonCode === 'SOURCE_POLICY_CHANGED'
      await this.dependencies.links.markTerminal({
        link,
        state: sourceInvalidated ? 'source_invalidated' : 'failed',
        errorCode: materialization.reasonCode,
        materializationOperationId: materialization.operationId,
      })
      return {
        status: 'blocked',
        reason: sourceInvalidated ? 'source_invalidated' : 'materialization_rejected',
      }
    }

    if (input.signal?.aborted) {
      try {
        link = await this.dependencies.links.completeMaterialization({
          link,
          materialization,
          readRollout: null,
        })
        await this.dependencies.links.rollbackToLegacy({
          link,
          reason: 'promotion_cancelled_after_materialization',
        })
      } catch (error) {
        return { status: 'failed', phase: 'linkage', error }
      }
      return { status: 'skipped', reason: 'cancelled' }
    }

    const currentReadRollout = await this.dependencies.rollout.getEffectiveRollout(
      rolloutKey(input)
    )
    const readRollout =
      currentReadRollout.consumer_read_enabled && completeDecisionEvidence(currentReadRollout)
        ? currentReadRollout
        : null
    try {
      link = await this.dependencies.links.completeMaterialization({
        link,
        materialization,
        readRollout,
      })
    } catch (error) {
      return { status: 'failed', phase: 'linkage', error }
    }

    return {
      status: 'persisted',
      candidate: shadow.candidate,
      materialization_operation_id: materialization.operationId,
      atomic_unit_id: materialization.unitId,
      read_primary: link.readPrimary,
    }
  }

  private async existingPromotionResult(
    link: AtomicUnitMemoryPromotionLink,
    candidate: AtomicUnitCandidateRecord
  ): Promise<AtomicUnitMemoryFirewallShadowResult | null> {
    if (link.state === 'candidate_persisted') return null
    if (link.state === 'cancelled') return { status: 'skipped', reason: 'cancelled' }
    if (link.state === 'source_invalidated') {
      return { status: 'blocked', reason: 'source_invalidated' }
    }
    if (link.state === 'failed') {
      return { status: 'blocked', reason: 'materialization_rejected' }
    }
    if (link.state === 'rolled_back') {
      return persistedPromotion(candidate, link)
    }

    const selection = await this.selectReadPrimary({
      tenantId: link.tenantId,
      preparedMemoryCandidateId: link.preparedMemoryCandidateId,
    })
    return {
      ...persistedPromotion(candidate, link),
      read_primary: selection.primary,
    }
  }

  async selectReadPrimary(input: {
    readonly tenantId: string
    readonly preparedMemoryCandidateId: string
  }): Promise<AtomicUnitMemoryReadSelection> {
    const link = await this.dependencies.links.findByMemoryCandidate(
      input.tenantId,
      input.preparedMemoryCandidateId
    )
    if (!link) {
      return { primary: 'legacy', legacyKnowledgeRecordId: null, reason: 'link_missing' }
    }
    if (link.tenantId !== input.tenantId) {
      return { primary: 'legacy', legacyKnowledgeRecordId: null, reason: 'link_missing' }
    }
    if (link.state === 'rolled_back') {
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'rolled_back',
      }
    }
    if (link.state === 'source_invalidated') {
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'atomic_lineage_invalid',
      }
    }
    if (link.state === 'cancelled' || link.state === 'failed') {
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'atomic_not_materialized',
      }
    }

    let rollout: AtomicUnitEffectiveRollout
    try {
      rollout = await this.dependencies.rollout.getEffectiveRollout({
        tenant_id: link.tenantId,
        capability_id: link.capabilityId,
        capability_version: link.capabilityVersion,
      })
    } catch {
      // A transient read-side decision outage must not expose an Atomic Unit as primary. Keep
      // this capability's consumer on the legacy record without durably rolling the link back;
      // a later read must be able to retry the governed decision when the store recovers.
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'rollout_invalid',
      }
    }
    if (rollout.state !== 'decision_applied') {
      await this.rollbackAtomicPrimary(link, `governed_rollout:${rollout.state}`)
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'rollout_invalid',
      }
    }
    if (!rollout.consumer_read_enabled || !completeDecisionEvidence(rollout)) {
      await this.rollbackAtomicPrimary(link, `governed_rollout:${rollout.stage}`)
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'rollout_not_consumer',
      }
    }
    if (!link.atomicUnitId || !link.atomicMaterializationOperationId) {
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'atomic_not_materialized',
      }
    }
    if (!(await this.dependencies.links.validateAtomicLineage(link))) {
      await this.dependencies.links.markTerminal({
        link,
        state: 'source_invalidated',
        errorCode: 'SOURCE_POLICY_CHANGED',
        materializationOperationId: link.atomicMaterializationOperationId,
      })
      return {
        primary: 'legacy',
        legacyKnowledgeRecordId: link.legacyKnowledgeRecordId,
        reason: 'atomic_lineage_invalid',
      }
    }

    const active =
      link.state === 'atomic_primary' && link.readRolloutDecisionId === rollout.decision_id
        ? link
        : await this.dependencies.links.activateAtomicPrimary(link, rollout)
    return {
      primary: 'atomic',
      atomicUnitId: active.atomicUnitId!,
      legacyKnowledgeRecordId: active.legacyKnowledgeRecordId,
      rolloutDecisionId: rollout.decision_id!,
    }
  }

  private async rollbackAtomicPrimary(
    link: AtomicUnitMemoryPromotionLink,
    reason: string
  ): Promise<void> {
    if (link.state !== 'atomic_primary') return
    await this.dependencies.links.rollbackToLegacy({ link, reason })
  }

  async rollbackToLegacy(input: {
    readonly tenantId: string
    readonly preparedMemoryCandidateId: string
    readonly reason: string
  }): Promise<AtomicUnitMemoryReadSelection> {
    const link = await this.dependencies.links.findByMemoryCandidate(
      input.tenantId,
      input.preparedMemoryCandidateId
    )
    if (!link || link.tenantId !== input.tenantId) {
      return { primary: 'legacy', legacyKnowledgeRecordId: null, reason: 'link_missing' }
    }
    const rolledBack = await this.dependencies.links.rollbackToLegacy({
      link,
      reason: input.reason,
    })
    return {
      primary: 'legacy',
      legacyKnowledgeRecordId: rolledBack.legacyKnowledgeRecordId,
      reason: 'rolled_back',
    }
  }
}

export { KyselyAtomicUnitMemoryPromotionLinkStore } from '../../db/repositories/atomicUnitPromotion'

function rolloutKey(input: AtomicUnitMemoryPromotionInput) {
  return {
    tenant_id: input.pilotInput.reviewed_output.tenant_id,
    capability_id: input.pilotInput.capability_id,
    capability_version: input.pilotInput.capability_version,
  }
}

function usableMaterializationRollout(rollout: AtomicUnitEffectiveRollout): boolean {
  return rollout.shadow_evaluation_enabled && completeDecisionEvidence(rollout)
}

function completeDecisionEvidence(rollout: AtomicUnitEffectiveRollout): boolean {
  return Boolean(
    rollout.state === 'decision_applied' &&
    rollout.decision_id?.trim() &&
    rollout.decision_revision?.trim() &&
    rollout.scorecard_input_hash?.match(/^[a-f0-9]{64}$/)
  )
}

export function requireMaterializationDecision(rollout: AtomicUnitEffectiveRollout): void {
  if (!usableMaterializationRollout(rollout)) {
    throw new Error('A complete governed shadow-or-higher rollout decision is required.')
  }
}

export function requireConsumerDecision(rollout: AtomicUnitEffectiveRollout): void {
  if (!rollout.consumer_read_enabled || !completeDecisionEvidence(rollout)) {
    throw new Error('A complete governed consumer rollout decision is required.')
  }
}

export function requireTenant(expected: string, actual: string): void {
  if (!expected || expected !== actual) throw new Error('Atomic Unit promotion tenant mismatch.')
}

export function requireHash(value: string): string {
  const normalized = value.toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(normalized)) throw new Error('A 32-byte source hash is required.')
  return normalized
}

function errorCode(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '').trim()
    if (code) return code.slice(0, 160)
  }
  return fallback
}

function isUndefinedTableError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === '42P01'
  )
}


function persistedPromotion(
  candidate: AtomicUnitCandidateRecord,
  link: AtomicUnitMemoryPromotionLink
): AtomicUnitMemoryFirewallShadowResult {
  return {
    status: 'persisted',
    candidate,
    materialization_operation_id: link.atomicMaterializationOperationId ?? undefined,
    atomic_unit_id: link.atomicUnitId ?? undefined,
    read_primary: link.readPrimary,
  }
}
