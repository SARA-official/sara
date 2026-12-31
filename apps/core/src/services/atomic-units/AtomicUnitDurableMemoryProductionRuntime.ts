import { readMaterializationOperation } from '../../db/repositories/atomicUnitLookups'
import type { Kysely, Selectable } from 'kysely'

import type { Database } from '../../config/database'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import type {
  MemoryFirewallAtomicUnitShadowHook,
  MemoryFirewallAtomicUnitShadowPromotion,
} from '../memory/MemoryFirewallService'
import {
  AtomicUnitAu7GovernanceError,
  DisabledAtomicUnitAu7GovernanceGate,
  KyselyAtomicUnitAu7GovernanceGate,
  requireAtomicUnitAu7Decision,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import { KyselyAtomicUnitDurableMemoryLineageStore } from './AtomicUnitAu7Persistence'
import {
  AtomicUnitDurableMemoryLineageService,
  type AtomicUnitDurableMemoryAddress,
  type AtomicUnitDurableMemoryLineageInput,
  type AtomicUnitDurableMemoryLineageRecord,
} from './AtomicUnitDurableMemoryLineageService'
import type { AtomicUnitMemoryFirewallShadowResult } from './AtomicUnitMemoryFirewallPilotService'
import { MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY } from './AtomicUnitMemoryFirewallPilotService'
import {
  KyselyAtomicUnitMemoryPromotionLinkStore,
  type AtomicUnitMemoryPromotionLink,
} from './AtomicUnitMemoryPromotionService'
import {
  MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
  MEMORY_FIREWALL_ATOMIC_UNIT_CONSUMER_ID,
  MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID,
  MEMORY_FIREWALL_ATOMIC_UNIT_SOURCE_CLASS,
} from './AtomicUnitMemoryFirewallProductionContract'
import { AtomicUnitToolBrokerDecisionStore } from './AtomicUnitRolloutDecisionStore'
import { AtomicUnitRolloutService } from './AtomicUnitRolloutService'

type PersistedShadowResult = Extract<AtomicUnitMemoryFirewallShadowResult, { status: 'persisted' }>
type MaterializationSnapshot = Pick<
  Selectable<Database['atomic_unit_materialization_operation']>,
  'operation_id' | 'candidate_id' | 'candidate_created_at' | 'unit_id' | 'outcome' | 'created_at'
>

export interface AtomicUnitDurableMemorySnapshotReader {
  load(input: {
    readonly promotion: MemoryFirewallAtomicUnitShadowPromotion
    readonly shadow: PersistedShadowResult
    readonly scope: AtomicUnitAu7Scope
    readonly decision: AtomicUnitAu7Decision
  }): Promise<AtomicUnitDurableMemoryLineageInput>
}

export interface AtomicUnitDurableMemoryRecorder {
  record(input: {
    readonly promotion: MemoryFirewallAtomicUnitShadowPromotion
    readonly shadow: PersistedShadowResult
  }): Promise<AtomicUnitDurableMemoryLineageRecord | null>
}

export interface AtomicUnitDurableMemoryProductionRuntime {
  readonly hook: MemoryFirewallAtomicUnitShadowHook
  readonly recorder: AtomicUnitDurableMemoryRecorder
}

export class GovernedAtomicUnitDurableMemoryRecorder implements AtomicUnitDurableMemoryRecorder {
  constructor(
    private readonly gate: AtomicUnitAu7GovernanceGate,
    private readonly lineage: Pick<AtomicUnitDurableMemoryLineageService, 'record'>,
    private readonly snapshots: AtomicUnitDurableMemorySnapshotReader
  ) {}

  async record(input: {
    readonly promotion: MemoryFirewallAtomicUnitShadowPromotion
    readonly shadow: PersistedShadowResult
  }): Promise<AtomicUnitDurableMemoryLineageRecord | null> {
    const scope = durableMemoryScope(input.promotion, input.shadow)
    let decision: AtomicUnitAu7Decision
    try {
      decision = await requireAtomicUnitAu7Decision({
        gate: this.gate,
        scope,
        operation: 'durable_memory',
        minimumStage: 'shadow',
      })
    } catch (error) {
      if (error instanceof AtomicUnitAu7GovernanceError && error.code === 'AU7_DEFAULT_OFF') {
        return null
      }
      throw error
    }
    const snapshot = await this.snapshots.load({ ...input, scope, decision })
    return this.lineage.record(snapshot)
  }
}

export class AtomicUnitDurableMemoryShadowHook implements MemoryFirewallAtomicUnitShadowHook {
  constructor(
    private readonly base: MemoryFirewallAtomicUnitShadowHook,
    private readonly recorder: AtomicUnitDurableMemoryRecorder
  ) {}

  async afterPrimaryPromotion(input: MemoryFirewallAtomicUnitShadowPromotion) {
    const shadow = await this.base.afterPrimaryPromotion(input)
    if (
      shadow.status !== 'persisted' ||
      !shadow.materialization_operation_id ||
      !shadow.atomic_unit_id ||
      !shadow.read_primary
    ) {
      return shadow
    }
    try {
      await this.recorder.record({ promotion: input, shadow })
      return shadow
    } catch (error) {
      return { status: 'failed' as const, phase: 'linkage' as const, error }
    }
  }
}

export function createAtomicUnitDurableMemoryProductionRuntime(
  db: Kysely<Database>,
  base: MemoryFirewallAtomicUnitShadowHook
): AtomicUnitDurableMemoryProductionRuntime {
  const gate = new MissingTableDefaultOffAu7Gate(new KyselyAtomicUnitAu7GovernanceGate(db))
  const lineage = new AtomicUnitDurableMemoryLineageService(
    gate,
    new KyselyAtomicUnitDurableMemoryLineageStore(db)
  )
  const rollout = new AtomicUnitRolloutService(
    new AtomicUnitToolBrokerDecisionStore(new ToolBrokerRolloutService(db))
  )
  const recorder = new GovernedAtomicUnitDurableMemoryRecorder(
    gate,
    lineage,
    new KyselyAtomicUnitDurableMemorySnapshotReader(db, rollout)
  )
  return Object.freeze({
    recorder,
    hook: new AtomicUnitDurableMemoryShadowHook(base, recorder),
  })
}

class MissingTableDefaultOffAu7Gate implements AtomicUnitAu7GovernanceGate {
  private readonly disabled = new DisabledAtomicUnitAu7GovernanceGate()

  constructor(private readonly persisted: AtomicUnitAu7GovernanceGate) {}

  async resolve(scope: AtomicUnitAu7Scope): Promise<AtomicUnitAu7Decision> {
    try {
      return await this.persisted.resolve(scope)
    } catch (error) {
      if (postgresErrorCode(error) === '42P01') return this.disabled.resolve(scope)
      throw error
    }
  }
}

class KyselyAtomicUnitDurableMemorySnapshotReader implements AtomicUnitDurableMemorySnapshotReader {
  private readonly links: KyselyAtomicUnitMemoryPromotionLinkStore

  constructor(
    private readonly db: Kysely<Database>,
    private readonly rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
  ) {
    this.links = new KyselyAtomicUnitMemoryPromotionLinkStore(db)
  }

  async load(input: {
    readonly promotion: MemoryFirewallAtomicUnitShadowPromotion
    readonly shadow: PersistedShadowResult
    readonly scope: AtomicUnitAu7Scope
    readonly decision: AtomicUnitAu7Decision
  }): Promise<AtomicUnitDurableMemoryLineageInput> {
    const operationId = input.shadow.materialization_operation_id!
    const unitId = input.shadow.atomic_unit_id!
    const [link, operation, reviewEvents] = await Promise.all([
      this.links.findByMemoryCandidate(input.promotion.tenantId, input.promotion.candidateId),
      readMaterializationOperation(this.db, input.promotion.tenantId, operationId),
      this.db
        .selectFrom('prepared_candidate_review_event')
        .select(['id', 'tenant_id', 'candidate_id', 'action', 'actor_user_id', 'created_at'])
        .where('tenant_id', '=', input.promotion.tenantId)
        .where('candidate_kind', '=', 'memory')
        .where('candidate_id', '=', input.promotion.candidateId)
        .where('action', 'in', ['proposed', 'accepted', 'promoted'])
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ])
    requirePromotionSnapshot(input, link, operation)
    const readRollout = await this.readRollout(input.shadow, link!)
    const candidate = input.shadow.candidate

    return {
      scope: input.scope,
      tenantId: input.promotion.tenantId,
      preparedMemoryCandidateId: input.promotion.candidateId,
      legacyKnowledgeRecordId: input.promotion.primary.knowledgeRecordId,
      atomicCandidate: {
        id: candidate.id,
        createdAt: candidate.createdAt,
        producerIdempotencyKey: candidate.producerIdempotencyKey,
        semanticFingerprint: candidate.semanticFingerprint,
        sourceSetHash: candidate.sourceSetHash,
        evidenceSetHash: candidate.evidenceSetHash,
        sources: candidate.sources.map((address) => durableAddress(candidate.tenantId, address)),
        evidence: candidate.evidence.map((address) => durableAddress(candidate.tenantId, address)),
      },
      reviewPolicy: {
        policyId: 'memory-firewall-human-review',
        policyVersion: 'sara.memory-candidate.v1',
        required: true,
        outcome: 'accepted',
        reviewedBy: input.promotion.reviewedBy,
        reviewedAt: input.promotion.reviewedAt,
      },
      reviewEvents: reviewEvents.map((event) => ({
        id: event.id,
        tenantId: event.tenant_id,
        candidateId: event.candidate_id,
        action: event.action as 'proposed' | 'accepted' | 'promoted',
        actorUserId: event.actor_user_id,
        occurredAt: event.created_at,
      })),
      materialization: {
        operationId,
        unitId,
        outcome: operation!
          .outcome as AtomicUnitDurableMemoryLineageInput['materialization']['outcome'],
      },
      materializationRollout: {
        decisionId: input.decision.decisionId!,
        decisionRevision: input.decision.decisionRevision!,
        evidenceHash: input.decision.evidenceHash!,
        stage: input.decision.stage,
      },
      readRollout,
      readPrimary: input.shadow.read_primary!,
      recordedAt: operation!.created_at,
    }
  }

  private async readRollout(
    shadow: PersistedShadowResult,
    link: AtomicUnitMemoryPromotionLink
  ): Promise<AtomicUnitDurableMemoryLineageInput['readRollout']> {
    if (shadow.read_primary !== 'atomic') return null
    const current = await this.rollout.getEffectiveRollout({
      tenant_id: link.tenantId,
      capability_id: link.capabilityId,
      capability_version: link.capabilityVersion,
    })
    if (
      current.state !== 'decision_applied' ||
      !current.consumer_read_enabled ||
      current.decision_id !== link.readRolloutDecisionId ||
      current.decision_revision !== link.readRolloutDecisionRevision ||
      current.scorecard_input_hash !== link.readRolloutEvidenceHash ||
      !current.decision_id ||
      !current.decision_revision ||
      !current.scorecard_input_hash
    ) {
      throw new Error('Durable memory read rollout changed before lineage persistence.')
    }
    return {
      decisionId: current.decision_id,
      decisionRevision: current.decision_revision,
      evidenceHash: current.scorecard_input_hash,
      stage: current.stage,
    }
  }
}

function durableMemoryScope(
  promotion: MemoryFirewallAtomicUnitShadowPromotion,
  shadow: PersistedShadowResult
): AtomicUnitAu7Scope {
  return {
    tenantId: promotion.tenantId,
    consumerId: MEMORY_FIREWALL_ATOMIC_UNIT_CONSUMER_ID,
    objectFamily: shadow.candidate.subject.objectType,
    profileId: MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID,
    labelKey: shadow.candidate.labelKey,
    sourceClass: MEMORY_FIREWALL_ATOMIC_UNIT_SOURCE_CLASS,
    capabilityId: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
    capabilityVersion: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
  }
}

function durableAddress(
  tenantId: string,
  address: PersistedShadowResult['candidate']['sources'][number]
): AtomicUnitDurableMemoryAddress {
  const policy = address.policySnapshot as Record<string, unknown>
  return {
    tenantId,
    objectRefId: address.object.objectRefId,
    sourceVersion: address.sourceVersion,
    sourceHash: address.sourceHash,
    addressHash: address.addressHash,
    policyVersion: address.policyVersion,
    deleted: policy.deleted === true,
    noAiUsage: address.noAiUsage === true || policy.no_ai_usage === true,
  }
}

function requirePromotionSnapshot(
  input: {
    readonly promotion: MemoryFirewallAtomicUnitShadowPromotion
    readonly shadow: PersistedShadowResult
  },
  link: AtomicUnitMemoryPromotionLink | null,
  operation: MaterializationSnapshot | undefined
): void {
  const candidate = input.shadow.candidate
  if (
    !link ||
    link.legacyKnowledgeRecordId !== input.promotion.primary.knowledgeRecordId ||
    link.atomicCandidateId !== candidate.id ||
    link.atomicCandidateCreatedAt.getTime() !== candidate.createdAt.getTime() ||
    link.atomicMaterializationOperationId !== input.shadow.materialization_operation_id ||
    link.atomicUnitId !== input.shadow.atomic_unit_id ||
    link.readPrimary !== input.shadow.read_primary ||
    !operation ||
    operation.candidate_id !== candidate.id ||
    operation.candidate_created_at.getTime() !== candidate.createdAt.getTime() ||
    operation.unit_id !== input.shadow.atomic_unit_id ||
    !['activated', 'duplicate_merged', 'historical_only', 'no_head'].includes(operation.outcome)
  ) {
    throw new Error('Durable memory lineage snapshot does not match the completed promotion.')
  }
}

function postgresErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null
  return typeof error.code === 'string' ? error.code : null
}
