import { KyselyAtomicUnitRelationCandidateStore, KyselyAtomicUnitRelationshipUnitStore, lockCurrentRelationshipHead } from '../../db/repositories/atomicUnitRelations'
export { KyselyAtomicUnitRelationCandidateStore, KyselyAtomicUnitRelationshipUnitStore } from '../../db/repositories/atomicUnitRelations'
import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import {
  MemoryFirewallService,
  type ProposeIdentityCandidateInput,
  type ProposeUnresolvedIdentityCandidateInput,
} from '../memory/MemoryFirewallService'
import { ObjectIdentityResolverService } from '../memory/ObjectIdentityResolverService'
import { RelationshipStructuredValueSchema } from './AtomicUnitTypes'
import { getAtomicLabelDefinition } from './AtomicLabelRegistry'
import { AtomicUnitPayloadCipherAdapter } from './AtomicUnitPayloadCipherAdapter'
import { AtomicUnitPayloadRowCodec } from './AtomicUnitPayloadRowCodec'
import {
  AtomicUnitAu7GovernanceError,
  KyselyAtomicUnitAu7GovernanceGate,
  normalizeAtomicUnitAu7Scope,
  requireAtomicUnitAu7Decision,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import { createAtomicUnitProductionRollout } from './AtomicUnitProductionRollout'
import type { AtomicUnitRolloutService } from './AtomicUnitRolloutService'
import { canonicalJson, stableHash, stableOperationId } from './AtomicUnitStore'

export type AtomicUnitRelationIdentityTier =
  | 'deterministic'
  | 'structured_match'
  | 'contextual_link'

export interface AtomicUnitRelationIdentityMatch {
  readonly object_ref_id: string
  readonly object_type: string
  readonly object_id: string
  readonly tier: AtomicUnitRelationIdentityTier
  readonly score: number
  readonly deterministic_key: string | null
  readonly evidence_refs: readonly string[]
  readonly conflict_flags: readonly string[]
}

export interface AtomicUnitRelationIdentityPort {
  resolve(input: {
    readonly tenantId: string
    readonly objectType: string
    readonly sourceProvider?: string | null
    readonly sourceExternalId?: string | null
    readonly structuredSignals?: readonly {
      readonly key: string
      readonly value: string
      readonly weight?: number
    }[]
    readonly contextualCandidateRefs?: readonly string[]
    readonly limit?: number
  }): Promise<{
    readonly matches: readonly AtomicUnitRelationIdentityMatch[]
    readonly ambiguous: boolean
  }>
}

export interface AtomicUnitRelationObjectMetadata {
  readonly objectRefId: string
  readonly tenantId: string
  readonly objectType: string
  readonly objectId: string
  readonly sourceKind: string
  readonly sourceVersion: string
  readonly sourceHash: string
  readonly deleted: boolean
  readonly noAiUsage: boolean
}

export interface AtomicUnitRelationObjectMetadataPort {
  resolve(input: {
    readonly tenantId: string
    readonly objectRefId: string
  }): Promise<AtomicUnitRelationObjectMetadata | null>
}

export class KyselyAtomicUnitRelationObjectMetadataStore implements AtomicUnitRelationObjectMetadataPort {
  constructor(private readonly db: Kysely<Database>) {}

  async resolve(input: {
    readonly tenantId: string
    readonly objectRefId: string
  }): Promise<AtomicUnitRelationObjectMetadata | null> {
    const rows = await this.db
      .selectFrom('object_ref')
      .select([
        'id',
        'tenant_id',
        'object_type',
        'object_id',
        'source_kind',
        'source_version',
        'source_hash',
        'deleted_at',
        'no_ai_usage',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectRefId)
      .limit(2)
      .execute()
    if (rows.length !== 1) return null
    const row = rows[0]!
    return {
      objectRefId: row.id,
      tenantId: row.tenant_id,
      objectType: row.object_type,
      objectId: row.object_id,
      sourceKind: row.source_kind,
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash,
      deleted: row.deleted_at !== null,
      noAiUsage: row.no_ai_usage,
    }
  }
}

export type AtomicUnitRelationCandidateProducer = 'model' | 'tool' | 'deterministic_source' | 'user'

export interface AtomicUnitRelationEvidenceFence {
  readonly tenantId: string
  readonly objectRefId: string
  readonly sourceVersion: string
  readonly sourceHash: string
  readonly policyVersion: number
  readonly deleted: boolean
  readonly noAiUsage: boolean
}

export interface AtomicUnitRelationCandidatePort {
  proposeIdentityCandidate(input: {
    readonly operationId: string
    readonly tenantId: string
    readonly producer: AtomicUnitRelationCandidateProducer
    readonly sourceObjectRefId: string
    readonly sourceObjectType: string
    readonly targetObjectRefId: string
    readonly targetObjectType: string
    readonly relationType: string
    readonly relationLabel: string
    readonly resolutionTier: AtomicUnitRelationIdentityTier
    readonly evidenceRefs: string[]
    readonly evidenceFences: readonly AtomicUnitRelationEvidenceFence[]
    readonly confidenceScore: number | null
    readonly deterministicKey: string | null
    readonly candidateSource: AtomicUnitRelationCandidateSource
    readonly conflictFlags: string[]
    readonly reasoningSummary: string | null
    readonly evidenceMetadata: Readonly<Record<string, unknown>>
    readonly rolloutScope: AtomicUnitAu7Scope
    readonly governanceDecision: AtomicUnitAu7Decision
    readonly candidatePayloadHash: string
    readonly unitProvenance?: {
      readonly unitId: string
      readonly meaningHash: string
      readonly headVersion: string
      readonly lineageRefs: readonly string[]
    }
  }): Promise<{
    readonly candidate: { readonly id: string; readonly tenant_id: string } | null
    readonly auditId: string | null
    readonly decision: { readonly disposition: string; readonly reason: string }
  }>
  proposeUnresolvedIdentityCandidate(input: {
    readonly operationId: string
    readonly tenantId: string
    readonly producer: AtomicUnitRelationCandidateProducer
    readonly sourceObjectRefId: string
    readonly targetObjectType: string | null
    readonly targetObjectId?: string | null
    readonly targetLabel?: string | null
    readonly relationType: string
    readonly relationLabel: string
    readonly resolutionTier: AtomicUnitRelationIdentityTier
    readonly evidenceRefs: string[]
    readonly evidenceFences: readonly AtomicUnitRelationEvidenceFence[]
    readonly confidenceScore: number | null
    readonly candidateSource: AtomicUnitRelationCandidateSource
    readonly conflictFlags: string[]
    readonly reasoningSummary: string | null
    readonly evidenceMetadata: Readonly<Record<string, unknown>>
  }): Promise<{
    readonly candidate: { readonly id: string; readonly tenant_id: string } | null
    readonly auditId: string | null
    readonly decision: { readonly disposition: string; readonly reason: string }
  }>
}

type PersistedCandidateInput = Parameters<
  AtomicUnitRelationCandidatePort['proposeIdentityCandidate']
>[0]
type PersistedAbstentionInput = Parameters<
  AtomicUnitRelationCandidatePort['proposeUnresolvedIdentityCandidate']
>[0]

export interface AtomicUnitRelationCandidateAuditPort {
  recordIdentityCandidate(
    input: PersistedCandidateInput & { readonly canonicalCandidateId: string }
  ): Promise<{ readonly auditId: string }>
}


export interface AtomicUnitRelationPolicyPort {
  proposeIdentityCandidate(input: ProposeIdentityCandidateInput): Promise<{
    readonly candidate: { readonly id: string; readonly tenant_id: string } | null
    readonly decision: { readonly disposition: string; readonly reason: string }
  }>
  proposeUnresolvedIdentityCandidate(input: ProposeUnresolvedIdentityCandidateInput): Promise<{
    readonly candidate: { readonly id: string; readonly tenant_id: string } | null
    readonly decision: { readonly disposition: string; readonly reason: string }
  }>
}

/**
 * Runs the existing Memory Firewall relation policy before recording the AU7
 * candidate audit. The AU7 marker forces review and therefore cannot enqueue a
 * canonical object_relationship promotion.
 */
export class MemoryFirewallAtomicUnitRelationCandidateStore implements AtomicUnitRelationCandidatePort {
  constructor(
    private readonly policy: AtomicUnitRelationPolicyPort,
    private readonly audit: AtomicUnitRelationCandidateAuditPort
  ) {}

  async proposeIdentityCandidate(input: PersistedCandidateInput) {
    const decision = await this.policy.proposeIdentityCandidate({
      tenantId: input.tenantId,
      sourceObjectRefId: input.sourceObjectRefId,
      targetObjectRefId: input.targetObjectRefId,
      relationType: input.relationType,
      relationLabel: input.relationLabel,
      resolutionTier: input.resolutionTier,
      evidenceRefs: input.evidenceRefs,
      confidenceScore: input.confidenceScore,
      deterministicKey: null,
      candidateSource: input.candidateSource,
      conflictFlags: unique([...input.conflictFlags, 'au7_candidate_only']),
      reasoningSummary: input.reasoningSummary,
      evidenceMetadata: {
        ...input.evidenceMetadata,
        au7_operation_id: input.operationId,
        au7_evidence_fences: input.evidenceFences,
        au7_rollout_scope: input.rolloutScope,
        au7_governance_decision: input.governanceDecision,
        au7_candidate_payload_hash: input.candidatePayloadHash,
        canonical_relationship_created: false,
      },
    })
    if (!decision.candidate) {
      return { candidate: null, auditId: null, decision: decision.decision }
    }
    const persisted = await this.audit.recordIdentityCandidate({
      ...input,
      canonicalCandidateId: decision.candidate.id,
    })
    return {
      candidate: decision.candidate,
      auditId: persisted.auditId,
      decision: decision.decision,
    }
  }

  async proposeUnresolvedIdentityCandidate(input: PersistedAbstentionInput) {
    const decision = await this.policy.proposeUnresolvedIdentityCandidate(input)
    return { candidate: decision.candidate, auditId: null, decision: decision.decision }
  }
}

export type AtomicUnitRelationCandidateSource =
  | 'sara_inferred'
  | 'tool_lookup'
  | 'deterministic'
  | 'user_explicit'

export interface AtomicUnitRelationCandidateInput {
  readonly tenantId: string
  readonly producer: AtomicUnitRelationCandidateProducer
  readonly sourceObjectRefId: string
  readonly relationType: string
  readonly relationLabel: string
  readonly target: {
    readonly objectType: string
    readonly label?: string | null
    readonly sourceProvider?: string | null
    readonly sourceExternalId?: string | null
    readonly structuredSignals?: readonly {
      readonly key: string
      readonly value: string
      readonly weight?: number
    }[]
    readonly contextualCandidateRefs?: readonly string[]
    readonly limit?: number
  }
  readonly evidenceRefs: readonly string[]
  readonly evidenceFences: readonly AtomicUnitRelationEvidenceFence[]
  readonly confidenceScore?: number | null
  readonly reasoningSummary?: string | null
  readonly unitProvenance?: {
    readonly unitId: string
    readonly meaningHash: string
    readonly headVersion: string
    readonly lineageRefs: readonly string[]
  }
}

export interface AtomicUnitRelationshipRow {
  readonly id: string
  readonly tenantId: string
  readonly subjectObjectRefId: string
  readonly labelKey: string
  readonly labelSchemaVersion: number
  readonly valueType: string
  readonly valueObjectRefId: string | null
  readonly valueJson: unknown
  readonly payloadRow: Readonly<Record<string, unknown>>
  readonly workspaceKey: string
  readonly schemaVersion: number
  readonly qualifierSchemaVersion: number
  readonly sensitivity: string
  readonly meaningHash: string
  readonly headVersion: string | null
  readonly evidence: readonly AtomicUnitRelationEvidenceRow[]
}

export interface AtomicUnitRelationEvidenceRow {
  readonly kind: 'derivation' | 'evidence'
  readonly id: string
  readonly objectRefId: string
  readonly sourceVersion: string
  readonly sourceHash: string
  readonly policyVersion: unknown
  readonly noAiUsage: unknown
}

export interface AtomicUnitRelationshipUnitPort {
  listPage(input: {
    tenantId: string
    scope: AtomicUnitAu7Scope
    afterUnitId?: string
    pageSize: number
  }): Promise<{
    rows: readonly AtomicUnitRelationshipRow[]
    nextCursor: string | null
  }>
  findExactRefId(input: {
    tenantId: string
    objectType: string
    objectId: string
  }): Promise<string | null>
  isSourceAdmitted(input: {
    tenantId: string
    objectRefId: string
    sourceVersion: string
    sourceHash: string
  }): Promise<boolean>
  isCurrent(input: { tenantId: string; unitId: string; headVersion: string }): Promise<boolean>
}


export interface AtomicUnitRelationshipProducerSummary {
  readonly schema: 'sara.atomic-unit-relationship-producer-summary.v1'
  readonly scanned: number
  readonly proposed: number
  readonly abstainedByReason: Readonly<Record<string, number>>
  readonly nextCursor: string | null
  readonly complete: boolean
  readonly coverage: 'complete' | 'unknown'
  readonly haltedReason?: 'governance_changed'
  readonly haltedUnitId?: string
}

export interface AtomicUnitRelationCandidateResult {
  readonly schema: 'sara.atomic-unit-relation-candidate-result.v1'
  readonly status: 'candidate_only' | 'abstained_candidate'
  /** Backward-compatible alias for the canonical Memory Firewall candidate id. */
  readonly candidateId: string | null
  readonly canonicalCandidateId: string | null
  readonly auditId: string | null
  readonly resolvedTargetObjectRefId: string | null
  readonly disposition: string
  readonly reason: string
  readonly canonicalRelationshipCreated: false
}

/**
 * AU7 relation output boundary. It deliberately has no canonical relationship
 * writer dependency; model/tool output is always forced through human review.
 */
export class AtomicUnitRelationCandidateService {
  constructor(
    private readonly gate: AtomicUnitAu7GovernanceGate,
    private readonly identity: AtomicUnitRelationIdentityPort,
    private readonly metadata: AtomicUnitRelationObjectMetadataPort,
    private readonly candidates: AtomicUnitRelationCandidatePort,
    private readonly units?: AtomicUnitRelationshipUnitPort,
    private readonly db?: Kysely<Database>,
    private readonly memoryFirewallRollout?: Pick<AtomicUnitRolloutService, 'isExecutionAllowed'>
  ) {}

  async propose(
    input: AtomicUnitRelationCandidateInput
  ): Promise<AtomicUnitRelationCandidateResult> {
    validateEvidence(input)

    const source = await this.metadata.resolve({
      tenantId: input.tenantId,
      objectRefId: input.sourceObjectRefId,
    })
    if (!eligibleMetadata(source, input.tenantId)) {
      return abstainedResult('source_identity_unresolved')
    }

    const resolution = await this.identity.resolve({ ...input.target, tenantId: input.tenantId })
    const selected = selectUnambiguousMatch(resolution.matches, resolution.ambiguous)
    if (!selected) {
      return abstainedResult(
        resolution.matches.length ? 'identity_resolution_ambiguous' : 'identity_target_unresolved'
      )
    }
    const target = await this.metadata.resolve({
      tenantId: input.tenantId,
      objectRefId: selected.object_ref_id,
    })
    if (!eligibleMetadata(target, input.tenantId)) {
      return abstainedResult('target_metadata_unresolved')
    }
    if (
      selected.object_type !== target.objectType ||
      selected.object_id !== target.objectId ||
      input.target.objectType !== target.objectType
    ) {
      throw new Error('Relation target identity does not match authoritative object metadata.')
    }

    return this.persistResolved(input, source, target, selected)
  }

  async proposeFromRelationshipUnits(input: {
    tenantId: string
    scope: AtomicUnitAu7Scope
    cursor?: string
    pageSize: number
  }): Promise<AtomicUnitRelationshipProducerSummary> {
    if (!this.units) throw new Error('Relationship Unit reader is unavailable.')
    if (!Number.isInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > 100) {
      throw new Error('Relationship Unit page size must be 1 through 100.')
    }
    if (input.scope.tenantId !== input.tenantId)
      throw new Error('Relationship Unit tenant scope mismatch.')
    const decision = await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: input.scope,
      operation: 'relation_candidate',
      minimumStage: 'shadow',
    })
    if (decision.decidedBy !== 'operator')
      throw new Error('Relationship Unit producer requires an operator decision.')
    const scope = decision.scope
    const afterUnitId = input.cursor ? decodeProducerCursor(input.cursor, scope) : undefined
    const page = await this.units.listPage({ ...input, scope, afterUnitId })
    const abstainedByReason: Record<string, number> = {}
    let proposed = 0
    let lastProcessed = afterUnitId
    for (const unit of page.rows) {
      let result: AtomicUnitRelationCandidateResult
      try {
        result = this.db
          ? await this.db.transaction().execute(async (transaction) => {
              const locked = await lockCurrentRelationshipHead(transaction, input.tenantId, unit.id)
              if (!locked || String(locked.head_version) !== unit.headVersion) {
                return abstainedResult('unit_revision_changed')
              }
              return createAtomicUnitRelationCandidateService(
                transaction
              ).proposeFromRelationshipUnit(unit, input.tenantId, scope, decision)
            })
          : await this.proposeFromRelationshipUnit(unit, input.tenantId, scope, decision)
      } catch (error) {
        if (!isGovernanceChange(error)) throw error
        return {
          schema: 'sara.atomic-unit-relationship-producer-summary.v1',
          scanned:
            proposed + Object.values(abstainedByReason).reduce((sum, count) => sum + count, 0),
          proposed,
          abstainedByReason,
          nextCursor: lastProcessed ? encodeProducerCursor(lastProcessed, scope) : null,
          complete: false,
          coverage: producerCoverage(abstainedByReason, Boolean(input.cursor)),
          haltedReason: 'governance_changed',
          haltedUnitId: unit.id,
        }
      }
      if (result.status === 'candidate_only') proposed++
      else abstainedByReason[result.reason] = (abstainedByReason[result.reason] ?? 0) + 1
      lastProcessed = unit.id
    }
    const coverage = producerCoverage(abstainedByReason, Boolean(input.cursor))
    return {
      schema: 'sara.atomic-unit-relationship-producer-summary.v1',
      scanned: page.rows.length,
      proposed,
      abstainedByReason,
      nextCursor: page.nextCursor ? encodeProducerCursor(page.nextCursor, scope) : null,
      complete: !input.cursor && page.nextCursor === null && coverage === 'complete',
      coverage,
    }
  }

  private async proposeFromRelationshipUnit(
    unit: AtomicUnitRelationshipRow,
    tenantId: string,
    requestedScope: AtomicUnitAu7Scope,
    expectedDecision: AtomicUnitAu7Decision
  ): Promise<AtomicUnitRelationCandidateResult> {
    if (unit.tenantId !== tenantId) return abstainedResult('unit_tenant_mismatch')
    if (!unit.headVersion) return abstainedResult('unit_not_current')
    const label = getAtomicLabelDefinition(unit.labelKey, unit.labelSchemaVersion)
    if (!label || !label.allowed_unit_types.includes('relationship'))
      return abstainedResult('relation_label_unregistered')
    const source = await this.metadata.resolve({ tenantId, objectRefId: unit.subjectObjectRefId })
    if (!eligibleMetadata(source, tenantId)) return abstainedResult('source_identity_unresolved')
    if (
      !(await this.units!.isSourceAdmitted({
        tenantId,
        objectRefId: source.objectRefId,
        sourceVersion: source.sourceVersion,
        sourceHash: source.sourceHash,
      }))
    )
      return abstainedResult('source_policy_filtered')
    let targetRefId: string
    let relationType: string
    if (unit.valueType === 'object_ref' && unit.valueObjectRefId) {
      targetRefId = unit.valueObjectRefId
      relationType = unit.labelKey
    } else if (unit.valueType === 'structured') {
      let decodedValue: unknown
      try {
        const codec = new AtomicUnitPayloadRowCodec(
          unit.valueJson === null ? new AtomicUnitPayloadCipherAdapter() : undefined
        )
        decodedValue = codec.decodePayload({
          tenantId,
          workspaceKey: unit.workspaceKey,
          recordId: unit.id,
          recordKind: 'unit',
          schemaVersion: String(unit.schemaVersion),
          qualifierSchemaVersion: String(unit.qualifierSchemaVersion),
          valueType: unit.valueType,
          sensitivity: unit.sensitivity,
          hasObjectReference: false,
          row: unit.payloadRow,
        }).value
      } catch {
        return abstainedResult('target_descriptor_unavailable')
      }
      const parsed = RelationshipStructuredValueSchema.safeParse(decodedValue)
      if (!parsed.success || parsed.data.fields.target.tenant_id !== tenantId) {
        return abstainedResult('target_descriptor_unavailable')
      }
      targetRefId =
        (await this.units!.findExactRefId({
          tenantId,
          objectType: parsed.data.fields.target.object_type,
          objectId: parsed.data.fields.target.object_id,
        })) ?? ''
      if (!targetRefId) return abstainedResult('target_descriptor_unavailable')
      relationType = parsed.data.fields.relation_type
    } else return abstainedResult('target_descriptor_unavailable')
    if (!relationType) return abstainedResult('relation_type_unavailable')
    const target = await this.metadata.resolve({ tenantId, objectRefId: targetRefId })
    if (!eligibleMetadata(target, tenantId)) return abstainedResult('target_identity_unresolved')
    if (
      canonicalJson(deriveRelationRolloutScope({ tenantId, relationType }, source, target)) !==
      canonicalJson(normalizeAtomicUnitAu7Scope(requestedScope))
    ) {
      return abstainedResult('outside_requested_scope')
    }
    if (
      !(await this.units!.isSourceAdmitted({
        tenantId,
        objectRefId: target.objectRefId,
        sourceVersion: target.sourceVersion,
        sourceHash: target.sourceHash,
      }))
    ) {
      return abstainedResult('target_policy_filtered')
    }
    const sourceMatch = await this.resolveExactUnitRef(tenantId, source)
    if (!sourceMatch) return abstainedResult('source_identity_ambiguous')
    const targetMatch = await this.resolveExactUnitRef(tenantId, target)
    if (!targetMatch) return abstainedResult('target_identity_ambiguous')
    if (!unit.evidence.length) return abstainedResult('evidence_missing')
    const fences: AtomicUnitRelationEvidenceFence[] = []
    for (const evidence of unit.evidence) {
      if (
        !Number.isInteger(evidence.policyVersion) ||
        Number(evidence.policyVersion) < 0 ||
        evidence.noAiUsage !== false
      )
        return abstainedResult('evidence_policy_snapshot_invalid')
      const current = await this.metadata.resolve({ tenantId, objectRefId: evidence.objectRefId })
      if (
        !eligibleMetadata(current, tenantId) ||
        evidence.noAiUsage ||
        current.sourceVersion !== evidence.sourceVersion ||
        current.sourceHash !== evidence.sourceHash
      ) {
        return abstainedResult('evidence_policy_or_revision_changed')
      }
      if (
        !(await this.units!.isSourceAdmitted({
          tenantId,
          objectRefId: evidence.objectRefId,
          sourceVersion: evidence.sourceVersion,
          sourceHash: evidence.sourceHash,
        }))
      ) {
        return abstainedResult('evidence_source_policy_filtered')
      }
      fences.push({
        tenantId,
        objectRefId: evidence.objectRefId,
        sourceVersion: evidence.sourceVersion,
        sourceHash: evidence.sourceHash,
        policyVersion: Number(evidence.policyVersion),
        deleted: false,
        noAiUsage: false,
      })
    }
    if (
      !(await this.units!.isCurrent({ tenantId, unitId: unit.id, headVersion: unit.headVersion }))
    ) {
      return abstainedResult('unit_revision_changed')
    }
    return this.persistResolved(
      {
        tenantId,
        producer: 'deterministic_source',
        sourceObjectRefId: source.objectRefId,
        relationType,
        relationLabel: unit.labelKey,
        target: { objectType: target.objectType, contextualCandidateRefs: [target.objectRefId] },
        evidenceRefs: unique(unit.evidence.map((evidence) => `object_ref:${evidence.objectRefId}`)),
        evidenceFences: fences,
        unitProvenance: {
          unitId: unit.id,
          meaningHash: unit.meaningHash,
          headVersion: unit.headVersion,
          lineageRefs: unit.evidence.map(
            (evidence) =>
              `${evidence.kind === 'derivation' ? 'atomic_unit_derivation_source' : 'atomic_unit_evidence'}:${evidence.id}`
          ),
        },
      },
      source,
      target,
      targetMatch,
      expectedDecision
    )
  }

  private async resolveExactUnitRef(
    tenantId: string,
    expected: AtomicUnitRelationObjectMetadata
  ): Promise<AtomicUnitRelationIdentityMatch | null> {
    const resolution = await this.identity.resolve({
      tenantId,
      objectType: expected.objectType,
      contextualCandidateRefs: [expected.objectRefId],
    })
    if (resolution.ambiguous || resolution.matches.length !== 1) return null
    const selected = resolution.matches[0]!
    if (
      selected.object_ref_id !== expected.objectRefId ||
      selected.object_type !== expected.objectType ||
      selected.object_id !== expected.objectId ||
      selected.conflict_flags.some((flag) => flag !== 'contextual_match_requires_review')
    )
      return null
    return selected
  }

  private async persistResolved(
    input: AtomicUnitRelationCandidateInput,
    source: AtomicUnitRelationObjectMetadata,
    target: AtomicUnitRelationObjectMetadata,
    selected: AtomicUnitRelationIdentityMatch,
    expectedDecision?: AtomicUnitAu7Decision
  ): Promise<AtomicUnitRelationCandidateResult> {
    validateEvidence(input)
    const rolloutScope = deriveRelationRolloutScope(input, source, target)
    const candidatePayload = {
      tenantId: input.tenantId,
      producer: input.producer,
      source,
      target,
      relationType: input.relationType,
      relationLabel: input.relationLabel,
      identity: selected,
      evidenceRefs: unique([...input.evidenceRefs, ...selected.evidence_refs]),
      evidenceFences: input.evidenceFences,
      confidenceScore: input.confidenceScore ?? selected.score,
      reasoningSummary: input.reasoningSummary ?? null,
      rolloutScope,
      ...(input.unitProvenance ? { unitProvenance: input.unitProvenance } : {}),
    }
    const candidatePayloadHash = stableHash(
      'atomic-unit-relation-candidate-authoritative-payload-v1',
      candidatePayload
    )
    const governanceDecision = await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: rolloutScope,
      operation: 'relation_candidate',
      minimumStage: 'shadow',
    })
    if (expectedDecision && canonicalJson(governanceDecision) !== canonicalJson(expectedDecision)) {
      throw new Error('Relation candidate rollout decision changed before persistence.')
    }
    // The production Memory Firewall candidate store has effects before its AU7 audit write.
    // Consult the existing capability-local rollout before the final AU7 scope/revision check,
    // so that check remains the last asynchronous guard immediately before either write.
    if (this.candidates instanceof MemoryFirewallAtomicUnitRelationCandidateStore) {
      let shadowAllowed = false
      try {
        shadowAllowed = Boolean(
          await this.memoryFirewallRollout?.isExecutionAllowed(
            {
              tenant_id: input.tenantId,
              capability_id: 'atomic-units.memory-firewall-shadow',
              capability_version: '1.0.0',
            },
            'shadow'
          )
        )
      } catch {
        return abstainedResult('memory_firewall_shadow_unavailable')
      }
      if (!shadowAllowed) return abstainedResult('memory_firewall_shadow_disabled')
    }

    const persistenceDecision = await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: rolloutScope,
      operation: 'relation_candidate',
      minimumStage: 'shadow',
    })
    if (canonicalJson(persistenceDecision) !== canonicalJson(governanceDecision)) {
      throw new Error('Relation candidate rollout decision changed before persistence.')
    }

    const modelGovernanceFlags =
      input.producer === 'model' || input.producer === 'tool'
        ? ['model_relation_requires_policy_review']
        : []
    const result = await this.candidates.proposeIdentityCandidate({
      operationId: stableOperationId('atomic-unit-relation-candidate-v2', {
        candidatePayloadHash,
        decisionId: governanceDecision.decisionId,
        decisionRevision: governanceDecision.decisionRevision,
        decisionEvidenceHash: governanceDecision.evidenceHash,
      }),
      tenantId: input.tenantId,
      producer: input.producer,
      sourceObjectRefId: input.sourceObjectRefId,
      sourceObjectType: source.objectType,
      targetObjectRefId: selected.object_ref_id,
      targetObjectType: target.objectType,
      relationType: input.relationType,
      relationLabel: input.relationLabel,
      resolutionTier: modelGovernanceFlags.length ? 'contextual_link' : selected.tier,
      evidenceRefs: unique([...input.evidenceRefs, ...selected.evidence_refs]),
      evidenceFences: input.evidenceFences,
      confidenceScore: input.confidenceScore ?? selected.score,
      deterministicKey: modelGovernanceFlags.length ? null : selected.deterministic_key,
      candidateSource: candidateSource(input.producer),
      conflictFlags: unique([...selected.conflict_flags, ...modelGovernanceFlags]),
      reasoningSummary: input.reasoningSummary ?? null,
      evidenceMetadata: {
        au7_candidate_only: true,
        producer: input.producer,
        ...(input.unitProvenance ? { unit_provenance: input.unitProvenance } : {}),
        identity_resolution_schema: 'sara.object-identity-resolution.v1',
        source_object_metadata: source,
        target_object_metadata: target,
      },
      rolloutScope,
      governanceDecision: persistenceDecision,
      candidatePayloadHash,
      ...(input.unitProvenance ? { unitProvenance: input.unitProvenance } : {}),
    })
    return resultEnvelope(result, selected.object_ref_id, 'candidate_only')
  }
}

export function createAtomicUnitRelationCandidateService(
  db: Kysely<Database> = getDatabase(),
  memoryFirewallRollout: Pick<
    AtomicUnitRolloutService,
    'isExecutionAllowed'
  > = createAtomicUnitProductionRollout(db)
): AtomicUnitRelationCandidateService {
  return new AtomicUnitRelationCandidateService(
    new KyselyAtomicUnitAu7GovernanceGate(db),
    new ObjectIdentityResolverService(db),
    new KyselyAtomicUnitRelationObjectMetadataStore(db),
    new MemoryFirewallAtomicUnitRelationCandidateStore(
      new MemoryFirewallService(db),
      new KyselyAtomicUnitRelationCandidateStore(db)
    ),
    new KyselyAtomicUnitRelationshipUnitStore(db),
    db,
    memoryFirewallRollout
  )
}

export function deriveRelationRolloutScope(
  input: Pick<AtomicUnitRelationCandidateInput, 'tenantId' | 'relationType'>,
  source: AtomicUnitRelationObjectMetadata,
  target: AtomicUnitRelationObjectMetadata
): AtomicUnitAu7Scope {
  const relationType = rolloutDimension(input.relationType, 'relation type')
  const sourceType = rolloutDimension(source.objectType, 'source object type')
  const targetType = rolloutDimension(target.objectType, 'target object type')
  const sourceClass = rolloutDimension(source.sourceKind, 'source class')
  return {
    tenantId: input.tenantId,
    consumerId: 'atomic-unit-relation-candidate',
    objectFamily: targetType,
    profileId: `${sourceType}-to-${targetType}-relation-v1`,
    labelKey: relationType.startsWith(`${sourceType}.`)
      ? relationType
      : `${sourceType}.${relationType}`,
    sourceClass,
    capabilityId: 'atomic-units.relation-candidate',
    capabilityVersion: '1.0.0',
  }
}

function rolloutDimension(value: string, field: string): string {
  const normalized = value.trim().toLowerCase()
  if (!/^[a-z][a-z0-9_.-]{0,159}$/.test(normalized)) {
    throw new Error(`Relation ${field} cannot form an authoritative rollout dimension.`)
  }
  return normalized
}

function eligibleMetadata(
  metadata: AtomicUnitRelationObjectMetadata | null,
  tenantId: string
): metadata is AtomicUnitRelationObjectMetadata {
  return Boolean(
    metadata &&
    metadata.tenantId === tenantId &&
    metadata.objectRefId &&
    metadata.objectType &&
    metadata.objectId &&
    metadata.sourceKind &&
    metadata.sourceVersion &&
    /^[a-f0-9]{64}$/.test(metadata.sourceHash) &&
    !metadata.deleted &&
    !metadata.noAiUsage
  )
}

function abstainedResult(reason: string): AtomicUnitRelationCandidateResult {
  return {
    schema: 'sara.atomic-unit-relation-candidate-result.v1',
    status: 'abstained_candidate',
    candidateId: null,
    canonicalCandidateId: null,
    auditId: null,
    resolvedTargetObjectRefId: null,
    disposition: 'abstain',
    reason,
    canonicalRelationshipCreated: false,
  }
}

function encodeProducerCursor(unitId: string, scope: AtomicUnitAu7Scope): string {
  return Buffer.from(
    canonicalJson({
      unitId,
      scopeHash: stableHash('atomic-unit-relationship-producer-scope-v1', scope),
    })
  ).toString('base64url')
}

function decodeProducerCursor(cursor: string, scope: AtomicUnitAu7Scope): string {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new Error('Relationship Unit cursor is invalid.')
  }
  if (!value || typeof value !== 'object') throw new Error('Relationship Unit cursor is invalid.')
  const parsed = value as { unitId?: unknown; scopeHash?: unknown }
  if (
    typeof parsed.unitId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      parsed.unitId
    ) ||
    parsed.scopeHash !== stableHash('atomic-unit-relationship-producer-scope-v1', scope)
  ) {
    throw new Error('Relationship Unit cursor does not match the exact scope.')
  }
  return parsed.unitId
}

function producerCoverage(
  reasons: Readonly<Record<string, number>>,
  suffixOnly: boolean
): 'complete' | 'unknown' {
  return suffixOnly ||
    reasons.target_descriptor_unavailable ||
    reasons.relation_type_unavailable ||
    reasons.relation_label_unregistered
    ? 'unknown'
    : 'complete'
}

function isGovernanceChange(error: unknown): boolean {
  return (
    error instanceof AtomicUnitAu7GovernanceError ||
    (error instanceof Error &&
      error.message === 'Relation candidate rollout decision changed before persistence.') ||
    (error instanceof Error &&
      error.message === 'Relation candidate governance decision changed before persistence.')
  )
}

function validateEvidence(input: AtomicUnitRelationCandidateInput): void {
  if (!input.sourceObjectRefId || !input.relationType.trim() || !input.relationLabel.trim()) {
    throw new Error('Relation candidate identity and type are required.')
  }
  if (!input.evidenceRefs.length || !input.evidenceFences.length) {
    throw new Error('Relation candidates require current evidence lineage.')
  }
  for (const fence of input.evidenceFences) {
    if (
      fence.tenantId !== input.tenantId ||
      fence.deleted ||
      fence.noAiUsage ||
      !fence.sourceVersion ||
      !/^[a-f0-9]{64}$/.test(fence.sourceHash)
    ) {
      throw new Error('Relation candidate evidence is deleted, no-AI, stale, or cross-tenant.')
    }
  }
}

function selectUnambiguousMatch(
  matches: readonly AtomicUnitRelationIdentityMatch[],
  ambiguous: boolean
): AtomicUnitRelationIdentityMatch | null {
  if (ambiguous || matches.length !== 1 || matches[0]!.conflict_flags.length) return null
  return matches[0]!
}

function candidateSource(
  producer: AtomicUnitRelationCandidateProducer
): AtomicUnitRelationCandidateSource {
  switch (producer) {
    case 'model':
      return 'sara_inferred'
    case 'tool':
      return 'tool_lookup'
    case 'deterministic_source':
      return 'deterministic'
    case 'user':
      return 'user_explicit'
  }
}

function resultEnvelope(
  result: Awaited<ReturnType<AtomicUnitRelationCandidatePort['proposeIdentityCandidate']>>,
  resolvedTargetObjectRefId: string | null,
  status: AtomicUnitRelationCandidateResult['status']
): AtomicUnitRelationCandidateResult {
  if (!result.candidate) throw new Error('Relation policy rejected candidate persistence.')
  if (!result.auditId) throw new Error('Relation candidate audit reference is missing.')
  return {
    schema: 'sara.atomic-unit-relation-candidate-result.v1',
    status,
    candidateId: result.candidate.id,
    canonicalCandidateId: result.candidate.id,
    auditId: result.auditId,
    resolvedTargetObjectRefId,
    disposition: result.decision.disposition,
    reason: result.decision.reason,
    canonicalRelationshipCreated: false,
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}
