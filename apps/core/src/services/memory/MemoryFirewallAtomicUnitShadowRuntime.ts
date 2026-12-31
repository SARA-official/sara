import type { Kysely, Selectable } from 'kysely'

import type { Database } from '../../config/database'
import {
  AtomicUnitCandidateRecordFactory,
  type AtomicUnitCandidateRecordFactoryInput,
  type ResolvedAtomicUnitSourceContext,
} from '../atomic-units/AtomicUnitCandidateRecordFactory'
import {
  AtomicUnitMemoryFirewallPilotService,
  MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
  type AtomicUnitMemoryFirewallPostPrimaryInput,
} from '../atomic-units/AtomicUnitMemoryFirewallPilotService'
import {
  AtomicUnitMemoryPromotionService,
  KyselyAtomicUnitMemoryPromotionLinkStore,
} from '../atomic-units/AtomicUnitMemoryPromotionService'
import { createAtomicUnitDurableMemoryProductionRuntime } from '../atomic-units/AtomicUnitDurableMemoryProductionRuntime'
import {
  MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
  MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID,
} from '../atomic-units/AtomicUnitMemoryFirewallProductionContract'
import {
  AtomicUnitReconciler,
  type AtomicUnitAuthorityDecision,
  type AtomicUnitRegistryResolution,
} from '../atomic-units/AtomicUnitReconciler'
import { AtomicUnitToolBrokerDecisionStore } from '../atomic-units/AtomicUnitRolloutDecisionStore'
import { AtomicUnitRolloutService } from '../atomic-units/AtomicUnitRolloutService'
import {
  ATOMIC_LABEL_REGISTRY_VERSION,
  getAtomicLabelDefinition,
} from '../atomic-units/AtomicLabelRegistry'
import {
  evaluateAtomicUnitAuthority,
  getAtomicUnitAuthorityPolicy,
} from '../atomic-units/policies/AtomicUnitAuthorityPolicy'
import { createAtomicUnitFingerprintRuntime } from '../atomic-units/AtomicUnitRuntimeFactory'
import {
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  TENANT_WORKSPACE_KEY,
  canonicalJson,
  type AtomicObjectRef,
  type AtomicUnitCandidateRecord,
  type AtomicUnitMaterializationResult,
  type SourcePolicySnapshot,
} from '../atomic-units/AtomicUnitStore'
import {
  evidenceRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type LabelDefinition,
  type ObjectRef,
} from '../atomic-units/AtomicUnitTypes'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import type {
  MemoryFirewallAtomicUnitCanonicalPromotion,
  MemoryFirewallAtomicUnitShadowHook,
  MemoryFirewallAtomicUnitShadowPromotion,
} from './MemoryFirewallService'

export { MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION, MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID }

interface AtomicUnitRuntimeComponents {
  readonly factory: AtomicUnitCandidateRecordFactory
  readonly store: AtomicUnitStore
  readonly fingerprints: ReturnType<typeof createAtomicUnitFingerprintRuntime>['fingerprints']
  ensureTenantKey(tenantId: string): Promise<void>
}

type AtomicPersistenceDatabase = ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0]
type ObjectRefRow = Selectable<Database['object_ref']>

export class MemoryFirewallAtomicUnitShadowRuntime implements MemoryFirewallAtomicUnitShadowHook {
  private runtime: AtomicUnitRuntimeComponents | null = null
  private readonly rollout: AtomicUnitRolloutService
  private readonly pilot: AtomicUnitMemoryFirewallPilotService
  private readonly promotion: AtomicUnitMemoryPromotionService

  constructor(private readonly db: Kysely<Database>) {
    this.rollout = new AtomicUnitRolloutService(
      new AtomicUnitToolBrokerDecisionStore(new ToolBrokerRolloutService(db as any))
    )
    this.pilot = new AtomicUnitMemoryFirewallPilotService({
      rollout: this.rollout,
      candidateFactory: {
        create: (input) => this.createCandidateRecord(input),
      },
      candidateStore: {
        intakeCandidate: (candidate) => this.intakeCandidate(candidate),
      },
      allowlist: [
        {
          capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
          capability_version: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
          profile_id: MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID,
        },
      ],
    })
    this.promotion = new AtomicUnitMemoryPromotionService({
      pilot: {
        afterPrimaryWrite: (input) => this.pilot.afterPrimaryWrite(input),
      },
      rollout: this.rollout,
      links: new KyselyAtomicUnitMemoryPromotionLinkStore(db),
      reconciler: {
        reconcile: (candidate) => this.reconcileCandidate(candidate),
      },
    })
  }

  async afterPrimaryPromotion(input: MemoryFirewallAtomicUnitShadowPromotion) {
    const pilotInput = this.buildPilotInput(
      input,
      input.primary.completedAt,
      {
        schema: 'sara.memory-firewall.atomic-unit-shadow.v1',
        primary_knowledge_record_id: input.primary.knowledgeRecordId,
      }
    )
    return this.promotion.promote({
      pilotInput,
      legacyKnowledgeRecordId: input.primary.knowledgeRecordId,
      sourceHash: input.sourceHash,
    })
  }

  async promoteCanonical(input: MemoryFirewallAtomicUnitCanonicalPromotion) {
    const shadow = await this.pilot.materializeReviewed(
      this.buildPilotInput(input, input.reviewedAt, {
        schema: 'sara.memory-firewall.atomic-unit-primary.v1',
      })
    )
    if (shadow.status !== 'persisted') return shadow

    let materialization: AtomicUnitMaterializationResult
    try {
      materialization = await this.reconcileCandidate(shadow.candidate)
    } catch (error) {
      return { status: 'failed' as const, phase: 'reconciliation' as const, error }
    }
    const current =
      materialization.disposition === 'accepted' &&
      Boolean(materialization.unitId) &&
      materialization.head?.currentUnitId === materialization.unitId &&
      materialization.head?.exposureState === 'active' &&
      ['activated', 'duplicate_merged'].includes(materialization.outcome)
    if (!current) {
      return {
        status: 'blocked' as const,
        reason:
          materialization.reasonCode === 'SOURCE_POLICY_CHANGED'
            ? ('source_invalidated' as const)
            : ('materialization_rejected' as const),
      }
    }
    return {
      status: 'persisted' as const,
      candidate: shadow.candidate,
      materialization_operation_id: materialization.operationId,
      atomic_unit_id: materialization.unitId!,
    }
  }

  private buildPilotInput(
    input: MemoryFirewallAtomicUnitCanonicalPromotion,
    createdAt: Date,
    inheritedPolicy: Readonly<Record<string, unknown>>
  ): AtomicUnitMemoryFirewallPostPrimaryInput {
    const semanticProposal = stampServerOwnedPromotionEnvelope(input)
    return {
      capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
      capability_version: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
      profile_id: MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID,
      primary_idempotency_key: input.promotionIdempotencyKey,
      reviewed_output: {
        tenant_id: input.tenantId,
        lifecycle_state: 'accepted',
        reviewed_by: input.reviewedBy,
        reviewed_at: input.reviewedAt,
        expires_at: input.validUntil,
        semantic_proposal: semanticProposal,
        provenance: {
          candidate_id: input.candidateId,
          promotion_idempotency_key: input.promotionIdempotencyKey,
          source_hash: input.sourceHash,
          source_refs: [...input.sourceRefs],
          evidence_refs: [...input.evidenceRefs],
          policy_state: 'accepted',
          review_required: true,
        },
        validation_context: {
          subject_resolution: 'resolved',
          scope_resolution: 'resolved',
          evidence: reviewedEvidenceContext(semanticProposal, input.sourceHash),
          coverage: 'complete',
          temporal_applicability: 'current',
          actor_competent: true,
          canonical_state_current: false,
        },
      },
      candidate_record: {
        workspaceKey: TENANT_WORKSPACE_KEY,
        createdAt,
        expiresAt: candidateExpiry(input, createdAt),
        inheritedPolicy,
        resolveObjectRef: (ref: ObjectRef) => this.resolveObjectRef(input.tenantId, ref),
        resolveSourceContext: (ref: AtomicEvidenceRefV1, kind: 'source' | 'evidence') =>
          this.resolveSourceContext(input.tenantId, ref, kind),
      },
    }
  }

  private async reconcileCandidate(candidate: AtomicUnitCandidateRecord) {
    const runtime = await this.getRuntime(candidate.tenantId)
    const label = getAtomicLabelDefinition(candidate.labelKey, candidate.labelSchemaVersion)
    if (!label || label.persistence_policy !== 'memory_firewall') {
      throw new Error('AU4 accepts only active Memory Firewall label definitions.')
    }
    const authorityPolicy = getAtomicUnitAuthorityPolicy(label.authority_policy_id)
    if (!authorityPolicy || authorityPolicy.confirmation_policy !== 'memory_firewall') {
      throw new Error('AU4 requires the registered Memory Firewall authority policy.')
    }

    const cardinalityKey = deriveCardinalityKey(candidate, label.cardinality)
    const [targetHead, projectionDependency] = await Promise.all([
      runtime.fingerprints.headKey({
        tenantId: candidate.tenantId,
        workspaceKey: candidate.workspaceKey,
        subject: logicalObjectRef(candidate.tenantId, candidate.subject),
        primaryScope: {
          class: scopeClass(candidate),
          ref: logicalObjectRef(candidate.tenantId, candidate.primaryScope),
        },
        labelKey: candidate.labelKey,
        labelSemanticMajorVersion: candidate.labelSchemaVersion,
        cardinalityKey,
      }),
      runtime.fingerprints.cardinalityKeyHash(
        candidate.tenantId,
        `projection.memory.${candidate.labelKey}`,
        cardinalityKey
      ),
    ])
    const registry: AtomicUnitRegistryResolution = {
      labelMajorVersion: candidate.labelSchemaVersion,
      cardinality: label.cardinality.kind,
      cardinalityKey: label.cardinality.kind === 'historical_event' ? undefined : cardinalityKey,
      targetHeadKeyHash: targetHead.value,
      projectionDependencyKeyHashes: [projectionDependency.value],
      authorityPolicyVersion: `${authorityPolicy.id}@${authorityPolicy.version}`,
      labelPolicyVersion: `atomic-label-registry@${ATOMIC_LABEL_REGISTRY_VERSION}:${label.key}@${label.version}`,
      retentionClass: 'tenant_memory',
      sensitivity: label.sensitivity,
    }
    const reconciler = new AtomicUnitReconciler(
      runtime.store,
      {
        resolve: (record) => {
          if (
            record.tenantId !== candidate.tenantId ||
            record.id !== candidate.id ||
            record.createdAt.getTime() !== candidate.createdAt.getTime()
          ) {
            throw new Error('AU4 registry resolution is candidate-bound.')
          }
          return registry
        },
      },
      {
        revalidateForCommit: async ({ candidate: record }) =>
          memoryCommitValidation(record, authorityPolicy.id),
      },
      {
        resolve: async ({ candidate: record }) => memoryAuthorityDecision(record, authorityPolicy),
      },
      { fingerprints: runtime.fingerprints }
    )
    return reconciler.reconcile(candidate.id)
  }

  private async createCandidateRecord(
    input: AtomicUnitCandidateRecordFactoryInput
  ): Promise<AtomicUnitCandidateRecord> {
    const runtime = await this.getRuntime(input.tenantId)
    const fingerprint = await runtime.fingerprints.semanticFingerprint({
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      primaryScope: input.candidate.scopes.primary,
      meaning: input.candidate.meaning,
    })
    return runtime.factory.create({
      ...input,
      candidate: {
        ...input.candidate,
        semantic_fingerprint: fingerprint.value,
      },
    })
  }

  private async intakeCandidate(
    candidate: AtomicUnitCandidateRecord
  ): Promise<AtomicUnitCandidateRecord> {
    const runtime = await this.getRuntime(candidate.tenantId)
    return runtime.store.intakeCandidate(candidate)
  }

  private async getRuntime(tenantId: string): Promise<AtomicUnitRuntimeComponents> {
    if (!this.runtime) {
      const fingerprintRuntime = createAtomicUnitFingerprintRuntime(this.db)
      const adapter = new KyselyAtomicUnitPersistenceAdapter(
        this.db as unknown as AtomicPersistenceDatabase,
        {
          readSourcePolicy: ({ tenantId: boundaryTenantId, source }) =>
            this.readSourcePolicy(boundaryTenantId, source.object.objectRefId),
          readOriginFence: ({ candidate }) => Promise.resolve(candidate.originFence),
        }
      )
      this.runtime = {
        fingerprints: fingerprintRuntime.fingerprints,
        factory: new AtomicUnitCandidateRecordFactory(fingerprintRuntime.fingerprints),
        store: new AtomicUnitStore(adapter),
        ensureTenantKey: (boundaryTenantId) => fingerprintRuntime.ensureTenantKey(boundaryTenantId),
      }
    }
    await this.runtime.ensureTenantKey(tenantId)
    return this.runtime
  }

  private async resolveObjectRef(
    tenantId: string,
    ref: ObjectRef
  ): Promise<AtomicObjectRef | undefined> {
    if (ref.tenant_id !== tenantId) return undefined
    const row = await this.db
      .selectFrom('object_ref')
      .select(['id', 'object_type', 'object_id'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', ref.object_type)
      .where('object_id', '=', ref.object_id)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .executeTakeFirst()
    if (!row || row.object_type !== ref.object_type || row.object_id !== ref.object_id) {
      return undefined
    }
    return {
      objectRefId: row.id,
      objectType: ref.object_type,
      objectId: ref.object_id,
    }
  }

  private async resolveSourceContext(
    tenantId: string,
    ref: AtomicEvidenceRefV1,
    kind: 'source' | 'evidence'
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    const resolved = await this.resolveObjectRef(tenantId, ref.object)
    if (!resolved) return undefined
    const row = await this.db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', resolved.objectRefId)
      .executeTakeFirst()
    if (!row) return undefined
    return {
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      observedAt: row.updated_at,
      sourceRole: kind === 'source' ? 'derivation' : 'prepared_observation',
      policyVersion: 1,
      policySnapshot: sourcePolicySnapshot(row),
      exists: true,
      visible: row.deleted_at === null && !row.no_ai_usage,
      deleted: row.deleted_at !== null,
      noAiUsage: row.no_ai_usage,
      sensitivity: sourceSensitivity(row.privacy_flags),
      trustTier: sourceTrustTier(row.source_kind),
      visibilityScope: sourceVisibility(row.visibility_scope),
      allowedUse: ['candidate_generation', 'memory'],
    }
  }

  private async readSourcePolicy(
    tenantId: string,
    objectRefId: string
  ): Promise<SourcePolicySnapshot | undefined> {
    const row = await this.db
      .selectFrom('object_ref')
      .select(['source_version', 'source_hash', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .executeTakeFirst()
    if (!row) return undefined
    return {
      exists: true,
      visible: row.deleted_at === null && !row.no_ai_usage,
      noAiUsage: row.no_ai_usage,
      deleted: row.deleted_at !== null,
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      policyVersion: 1,
    }
  }
}

export function createMemoryFirewallAtomicUnitShadowHook(
  db: Kysely<Database>
): MemoryFirewallAtomicUnitShadowHook {
  const base = new MemoryFirewallAtomicUnitShadowRuntime(db)
  return Object.assign(createAtomicUnitDurableMemoryProductionRuntime(db, base).hook, {
    promoteCanonical: (input: MemoryFirewallAtomicUnitCanonicalPromotion) =>
      base.promoteCanonical(input),
  })
}

function stampServerOwnedPromotionEnvelope(
  input: MemoryFirewallAtomicUnitCanonicalPromotion
): AtomicUnitCandidateV1 {
  return {
    ...input.semanticProposal,
    tenant_id: input.tenantId,
    state: 'pending',
    persistence_intent: 'cross_scope_candidate',
    origin: {
      kind: 'memory_firewall',
      key: `reviewed-memory.${input.candidateId}`,
      version: '1',
    },
    idempotency_key: input.promotionIdempotencyKey,
    reason_code: 'memory_firewall_promotion',
    origin_run: undefined,
    origin_turn: undefined,
    terminal_artifact: undefined,
  }
}

function reviewedEvidenceContext(candidate: AtomicUnitCandidateV1, sourceHash: string) {
  return Object.fromEntries(
    [...candidate.source_refs, ...candidate.evidence_refs, ...candidate.contradiction_refs].map(
      (ref) => [
        evidenceRefAddress(ref),
        {
          source_class: 'user_confirmed' as const,
          freshness: 'current' as const,
          source_lineage: sourceHash,
          no_ai_usage: false,
          locator_valid: true,
          visual_inspection_complete: ref.role === 'visual_confirmation' ? true : undefined,
        },
      ]
    )
  )
}

function candidateExpiry(
  input: MemoryFirewallAtomicUnitCanonicalPromotion,
  createdAt: Date
): Date {
  if (input.validUntil && input.validUntil > createdAt) {
    return new Date(input.validUntil)
  }
  return new Date(createdAt.getTime() + 30 * 24 * 60 * 60 * 1_000)
}

function logicalObjectRef(tenantId: string, ref: AtomicObjectRef) {
  return {
    tenant_id: tenantId,
    object_type: ref.objectType,
    object_id: ref.objectId,
  }
}

function scopeClass(candidate: AtomicUnitCandidateRecord) {
  const snapshot = candidate.inheritedPolicy.memory_firewall as
    | { primary_scope_class?: unknown }
    | undefined
  const value = snapshot?.primary_scope_class
  if (
    value === 'message' ||
    value === 'turn' ||
    value === 'thread' ||
    value === 'object' ||
    value === 'user' ||
    value === 'hat' ||
    value === 'session' ||
    value === 'run' ||
    value === 'tenant'
  ) {
    return value
  }
  return candidate.primaryScope.objectType === 'user' ? ('user' as const) : ('tenant' as const)
}

function deriveCardinalityKey(
  candidate: AtomicUnitCandidateRecord,
  cardinality: LabelDefinition['cardinality']
): string {
  if (cardinality.kind === 'single_current') return cardinality.key
  if (cardinality.kind === 'historical_event') {
    return `historical:${candidate.semanticFingerprint}`
  }
  const root = { value: candidate.value, qualifiers: candidate.qualifiers }
  const dimensions = cardinality.dimensions.map((path) => {
    const value = path.split('.').reduce<unknown>((current, segment) => {
      if (!current || typeof current !== 'object' || !(segment in current)) return undefined
      return (current as Record<string, unknown>)[segment]
    }, root)
    if (value === undefined) {
      throw new Error(`AU4 cardinality dimension is unavailable: ${path}`)
    }
    return `${path}=${canonicalJson(value)}`
  })
  return dimensions.join('|')
}

function memoryCommitValidation(candidate: AtomicUnitCandidateRecord, authorityPolicyId: string) {
  const snapshot = candidate.inheritedPolicy.memory_firewall as Record<string, unknown> | undefined
  const reviewedAt =
    typeof snapshot?.reviewed_at === 'string' ? Date.parse(snapshot.reviewed_at) : NaN
  const eligible = Boolean(
    candidate.extractorKind === 'memory_firewall' &&
    candidate.persistenceIntent === 'cross_scope_candidate' &&
    authorityPolicyId === 'memory-preference-v1' &&
    snapshot?.policy_state === 'accepted' &&
    snapshot?.review_required === true &&
    typeof snapshot?.reviewed_by === 'string' &&
    snapshot.reviewed_by.trim() &&
    Number.isFinite(reviewedAt) &&
    candidate.sources.length > 0 &&
    candidate.evidence.length > 0
  )
  return Promise.resolve({
    eligible,
    disposition: eligible ? undefined : ('rejected' as const),
    reasonCode: eligible ? 'MEMORY_FIREWALL_REVIEW_CONFIRMED' : 'MEMORY_FIREWALL_REVIEW_INVALID',
  })
}

function memoryAuthorityDecision(
  candidate: AtomicUnitCandidateRecord,
  policy: NonNullable<ReturnType<typeof getAtomicUnitAuthorityPolicy>>
): AtomicUnitAuthorityDecision {
  const decision = evaluateAtomicUnitAuthority(policy, {
    source_classes: ['user_confirmed'],
    freshness: ['current'],
    confirmation: 'user_confirmed',
    temporal_applicability: 'current',
    actor_competent: true,
    policy_gate_satisfied: true,
    authority_tied: false,
    canonical_state_current: false,
  })
  return {
    activation: decision.decision,
    headAction: decision.head_action,
    strictWinner: false,
    reasonCodes:
      decision.reason_codes.length > 0
        ? decision.reason_codes
        : ['MEMORY_FIREWALL_REVIEW_CONFIRMED'],
    authorityClass: 'user_confirmed',
    supportState: candidate.supportProposal,
    confirmationState: 'user_confirmed',
    confidenceKind: 'deterministic',
    limitations: [],
  }
}

function sourcePolicySnapshot(row: ObjectRefRow): Readonly<Record<string, unknown>> {
  return {
    object_ref_id: row.id,
    source_version: row.source_version,
    source_hash: row.source_hash,
    visibility_scope: row.visibility_scope,
    no_ai_usage: row.no_ai_usage,
    deleted: row.deleted_at !== null,
  }
}

function sourceSensitivity(
  privacyFlags: Record<string, unknown>
): ResolvedAtomicUnitSourceContext['sensitivity'] {
  const value = privacyFlags?.sensitivity
  return value === 'sensitive' || value === 'restricted' ? value : 'internal'
}

function sourceVisibility(value: string): ResolvedAtomicUnitSourceContext['visibilityScope'] {
  return value === 'scope' || value === 'tenant' || value === 'restricted' || value === 'audit_only'
    ? value
    : 'restricted'
}

function sourceTrustTier(
  sourceKind: ObjectRefRow['source_kind']
): ResolvedAtomicUnitSourceContext['trustTier'] {
  if (sourceKind === 'system_created') return 'system'
  if (sourceKind === 'user_created') return 'first_party'
  if (sourceKind === 'provider_synced') return 'connected_provider'
  if (sourceKind === 'agent_created') return 'tenant_internal'
  if (sourceKind === 'imported') return 'external'
  return 'untrusted'
}
