import type { Kysely } from 'kysely'

import { getDatabase } from '../../../config/database'
import {
  KyselyToolBrokerRolloutStore,
  ToolBrokerRolloutService,
  type InsertToolBrokerRolloutDecision,
  type RequestToolBrokerRolloutDecisionInput,
  type ToolBrokerRolloutDecisionResult,
  type ToolBrokerRolloutStore,
} from '../../../toolbroker/rollout/ToolBrokerRolloutService'
import { KyselyToolBrokerFallbackRetirementStore } from '../../../toolbroker/governance/KyselyToolBrokerFallbackRetirementStore'
import type {
  RequestFallbackRetirementDecisionInput,
  ToolBrokerFallbackRetirementDecisionResult,
} from '../../../toolbroker/governance/ToolBrokerFallbackRetirementContracts'
import { ToolBrokerFallbackRetirementService } from '../../../toolbroker/governance/ToolBrokerFallbackRetirementService'
import type {
  InsertFallbackRetirementDecision,
  ToolBrokerFallbackRetirementStore,
} from '../../../toolbroker/governance/ToolBrokerFallbackRetirementStore'

export interface ReviewCenterRolloutGovernanceOwner {
  getEffectiveRollouts: ToolBrokerRolloutService['getEffectiveRollouts']
  getCurrentAppliedDecision: ToolBrokerRolloutService['getCurrentAppliedDecision']
  previewDecision(
    input: RequestToolBrokerRolloutDecisionInput
  ): Promise<ToolBrokerRolloutDecisionResult>
  requestDecision(
    input: RequestToolBrokerRolloutDecisionInput
  ): Promise<ToolBrokerRolloutDecisionResult>
}

export interface ReviewCenterFallbackRetirementGovernanceOwner {
  getEffectiveStates: ToolBrokerFallbackRetirementService['getEffectiveStates']
  findLatestDecision: ToolBrokerFallbackRetirementStore['findLatestDecision']
  findLatestAppliedRollout: ToolBrokerFallbackRetirementStore['findLatestAppliedRollout']
  findScorecard: ToolBrokerFallbackRetirementStore['findScorecard']
  findArtifactsByIds: ToolBrokerFallbackRetirementStore['findArtifactsByIds']
  previewDecision(
    input: RequestFallbackRetirementDecisionInput
  ): Promise<ToolBrokerFallbackRetirementDecisionResult>
  requestDecision(
    input: RequestFallbackRetirementDecisionInput
  ): Promise<ToolBrokerFallbackRetirementDecisionResult>
}

/**
 * Uses the canonical rollout decision service as a side-effect-free validator.
 * Reads reach the real tenant-scoped store; only the append is replaced by a
 * synthetic row that is never persisted.
 */
class ReadOnlyRolloutPreviewStore implements ToolBrokerRolloutStore {
  constructor(
    private readonly source: ToolBrokerRolloutStore,
    private readonly now: () => Date
  ) {}

  async findDecisionByIdempotencyKey(): Promise<null> {
    return null
  }

  findLatestApplied(tenantId: string, capabilityId: string, capabilityVersion: string) {
    return this.source.findLatestApplied(tenantId, capabilityId, capabilityVersion)
  }

  findLatestAppliedMany(
    tenantId: string,
    capabilities: Parameters<ToolBrokerRolloutStore['findLatestAppliedMany']>[1]
  ) {
    return this.source.findLatestAppliedMany(tenantId, capabilities)
  }

  findScorecard(tenantId: string, scorecardId: string) {
    return this.source.findScorecard(tenantId, scorecardId)
  }

  findScorecardArtifacts(tenantId: string, scorecardId: string) {
    return this.source.findScorecardArtifacts(tenantId, scorecardId)
  }

  async insertDecision(input: InsertToolBrokerRolloutDecision): Promise<any> {
    return {
      id: `preview:${input.decisionHash}`,
      decision_sequence: '0',
      tenant_id: input.tenantId,
      capability_id: input.capabilityId,
      capability_version: input.capabilityVersion,
      idempotency_key: input.idempotencyKey,
      from_stage: input.fromStage,
      to_stage: input.toStage,
      decision: input.decision,
      emergency_disabled: input.emergencyDisabled,
      scorecard_id: input.scorecardId,
      reason: input.reason,
      evidence_json: input.evidence,
      decision_hash: input.decisionHash,
      created_at: this.now(),
    }
  }
}

class ReadOnlyFallbackRetirementPreviewStore implements ToolBrokerFallbackRetirementStore {
  constructor(
    private readonly source: ToolBrokerFallbackRetirementStore,
    private readonly now: () => Date
  ) {}

  async withCapabilityLock<T>(
    _tenantId: string,
    _capabilityId: string,
    _capabilityVersion: string,
    operation: (store: ToolBrokerFallbackRetirementStore) => Promise<T>
  ): Promise<T> {
    return operation(this)
  }

  async findDecisionByIdempotencyKey(): Promise<null> {
    return null
  }

  findLatestDecision(tenantId: string, capabilityId: string, capabilityVersion: string) {
    return this.source.findLatestDecision(tenantId, capabilityId, capabilityVersion)
  }

  findLatestAppliedRollout(tenantId: string, capabilityId: string, capabilityVersion: string) {
    return this.source.findLatestAppliedRollout(tenantId, capabilityId, capabilityVersion)
  }

  findScorecard(tenantId: string, scorecardId: string) {
    return this.source.findScorecard(tenantId, scorecardId)
  }

  findArtifactsByIds(tenantId: string, artifactIds: readonly string[]) {
    return this.source.findArtifactsByIds(tenantId, artifactIds)
  }

  async insertDecision(input: InsertFallbackRetirementDecision): Promise<any> {
    return {
      id: `preview:${input.decisionHash}`,
      decision_sequence: '0',
      tenant_id: input.tenantId,
      capability_id: input.capabilityId,
      capability_version: input.capabilityVersion,
      fallback_capability_id: input.fallbackCapabilityId,
      fallback_capability_version: input.fallbackCapabilityVersion,
      idempotency_key: input.idempotencyKey,
      action: input.action,
      prior_decision_id: input.priorDecisionId,
      rollout_decision_id: input.rolloutDecisionId,
      scorecard_id: input.scorecardId,
      evidence_json: input.evidence,
      reason: input.reason,
      decided_by: input.decidedBy,
      decision_hash: input.decisionHash,
      created_at: this.now(),
    }
  }
}

export class CanonicalRolloutGovernanceOwner implements ReviewCenterRolloutGovernanceOwner {
  private readonly authoritative: ToolBrokerRolloutService
  private readonly preview: ToolBrokerRolloutService

  constructor(store: ToolBrokerRolloutStore, db: Kysely<any>, now: () => Date = () => new Date()) {
    this.authoritative = new ToolBrokerRolloutService(db, store)
    this.preview = new ToolBrokerRolloutService(db, new ReadOnlyRolloutPreviewStore(store, now))
  }

  getEffectiveRollouts(...input: Parameters<ToolBrokerRolloutService['getEffectiveRollouts']>) {
    return this.authoritative.getEffectiveRollouts(...input)
  }

  getCurrentAppliedDecision(
    ...input: Parameters<ToolBrokerRolloutService['getCurrentAppliedDecision']>
  ) {
    return this.authoritative.getCurrentAppliedDecision(...input)
  }

  previewDecision(input: RequestToolBrokerRolloutDecisionInput) {
    return this.preview.requestDecision(input)
  }

  requestDecision(input: RequestToolBrokerRolloutDecisionInput) {
    return this.authoritative.requestDecision(input)
  }
}

export class CanonicalFallbackRetirementGovernanceOwner implements ReviewCenterFallbackRetirementGovernanceOwner {
  private readonly authoritative: ToolBrokerFallbackRetirementService
  private readonly preview: ToolBrokerFallbackRetirementService

  constructor(
    private readonly store: ToolBrokerFallbackRetirementStore,
    now: () => Date = () => new Date()
  ) {
    this.authoritative = new ToolBrokerFallbackRetirementService(store)
    this.preview = new ToolBrokerFallbackRetirementService(
      new ReadOnlyFallbackRetirementPreviewStore(store, now)
    )
  }

  getEffectiveStates(
    ...input: Parameters<ToolBrokerFallbackRetirementService['getEffectiveStates']>
  ) {
    return this.authoritative.getEffectiveStates(...input)
  }

  findLatestDecision(
    ...input: Parameters<ToolBrokerFallbackRetirementStore['findLatestDecision']>
  ) {
    return this.store.findLatestDecision(...input)
  }

  findLatestAppliedRollout(
    ...input: Parameters<ToolBrokerFallbackRetirementStore['findLatestAppliedRollout']>
  ) {
    return this.store.findLatestAppliedRollout(...input)
  }

  findScorecard(...input: Parameters<ToolBrokerFallbackRetirementStore['findScorecard']>) {
    return this.store.findScorecard(...input)
  }

  findArtifactsByIds(
    ...input: Parameters<ToolBrokerFallbackRetirementStore['findArtifactsByIds']>
  ) {
    return this.store.findArtifactsByIds(...input)
  }

  previewDecision(input: RequestFallbackRetirementDecisionInput) {
    return this.preview.requestDecision(input)
  }

  requestDecision(input: RequestFallbackRetirementDecisionInput) {
    return this.authoritative.requestDecision(input)
  }
}

export function createCanonicalGovernanceOwners(
  db: Kysely<any> = getDatabase() as any,
  now: () => Date = () => new Date()
): {
  rollout: ReviewCenterRolloutGovernanceOwner
  retirement: ReviewCenterFallbackRetirementGovernanceOwner
} {
  const rolloutStore = new KyselyToolBrokerRolloutStore(db)
  const retirementStore = new KyselyToolBrokerFallbackRetirementStore(db as any)
  return {
    rollout: new CanonicalRolloutGovernanceOwner(rolloutStore, db, now),
    retirement: new CanonicalFallbackRetirementGovernanceOwner(retirementStore, now),
  }
}
