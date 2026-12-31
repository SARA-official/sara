import { createHash } from 'node:crypto'

import {
  requireAtomicUnitAu7Decision,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import { canonicalJson, stableOperationId } from './AtomicUnitStore'

export const ATOMIC_UNIT_DURABLE_MEMORY_LINEAGE_SCHEMA =
  'sara.atomic-unit-durable-memory-lineage.v1' as const

export interface AtomicUnitDurableMemoryAddress {
  readonly tenantId: string
  readonly objectRefId: string
  readonly sourceVersion: string
  readonly sourceHash: string
  readonly addressHash: string
  readonly policyVersion: number
  readonly deleted: boolean
  readonly noAiUsage: boolean
}

export interface AtomicUnitDurableMemoryReviewEvent {
  readonly id: string
  readonly tenantId: string
  readonly candidateId: string
  readonly action: 'proposed' | 'accepted' | 'promoted'
  readonly actorUserId: string | null
  readonly occurredAt: Date
}

export interface AtomicUnitDurableMemoryRolloutLineage {
  readonly decisionId: string
  readonly decisionRevision: string
  readonly evidenceHash: string
  readonly stage: string
}

export interface AtomicUnitDurableMemoryLineageInput {
  readonly scope: AtomicUnitAu7Scope
  readonly tenantId: string
  readonly preparedMemoryCandidateId: string
  readonly legacyKnowledgeRecordId: string
  readonly atomicCandidate: {
    readonly id: string
    readonly createdAt: Date
    readonly producerIdempotencyKey: string
    readonly semanticFingerprint: string
    readonly sourceSetHash: string
    readonly evidenceSetHash: string
    readonly sources: readonly AtomicUnitDurableMemoryAddress[]
    readonly evidence: readonly AtomicUnitDurableMemoryAddress[]
  }
  readonly reviewPolicy: {
    readonly policyId: string
    readonly policyVersion: string
    readonly required: true
    readonly outcome: 'accepted'
    readonly reviewedBy: string
    readonly reviewedAt: Date
  }
  readonly reviewEvents: readonly AtomicUnitDurableMemoryReviewEvent[]
  readonly materialization: {
    readonly operationId: string
    readonly unitId: string
    readonly outcome: 'activated' | 'duplicate_merged' | 'historical_only' | 'no_head'
  }
  readonly materializationRollout: AtomicUnitDurableMemoryRolloutLineage
  readonly readRollout: AtomicUnitDurableMemoryRolloutLineage | null
  readonly readPrimary: 'legacy' | 'atomic'
  readonly recordedAt: Date
}

export interface AtomicUnitDurableMemoryLineageRecord extends AtomicUnitDurableMemoryLineageInput {
  readonly schema: typeof ATOMIC_UNIT_DURABLE_MEMORY_LINEAGE_SCHEMA
  readonly operationId: string
  readonly lineageHash: string
  readonly governanceDecision: AtomicUnitAu7Decision
}

export interface AtomicUnitDurableMemoryLineageStore {
  findByOperation(operationId: string, tenantId: string): Promise<AtomicUnitDurableMemoryLineageRecord | null>
  append(record: AtomicUnitDurableMemoryLineageRecord): Promise<'inserted' | 'exists'>
}

export class AtomicUnitDurableMemoryLineageService {
  constructor(
    private readonly gate: AtomicUnitAu7GovernanceGate,
    private readonly store: AtomicUnitDurableMemoryLineageStore
  ) {}

  async record(
    input: AtomicUnitDurableMemoryLineageInput
  ): Promise<AtomicUnitDurableMemoryLineageRecord> {
    validateLineage(input)
    const governanceDecision = await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: input.scope,
      operation: 'durable_memory',
      minimumStage: 'shadow',
    })
    requireRolloutDecision(input.materializationRollout, governanceDecision)
    validateRolloutLineage(input.materializationRollout)
    if (input.readRollout) validateRolloutLineage(input.readRollout)
    if (input.readPrimary === 'atomic' && !input.readRollout) {
      throw new Error('Atomic-primary memory requires exact read-rollout lineage.')
    }
    if (
      input.readPrimary === 'atomic' &&
      input.readRollout &&
      !['canary_read', 'preferred_with_fallback', 'default'].includes(input.readRollout.stage)
    ) {
      throw new Error('Atomic-primary memory requires a consumer-stage read decision.')
    }

    const operationIdentity = {
      tenantId: input.tenantId,
      preparedMemoryCandidateId: input.preparedMemoryCandidateId,
      atomicCandidateId: input.atomicCandidate.id,
      atomicCandidateCreatedAt: input.atomicCandidate.createdAt,
      materializationOperationId: input.materialization.operationId,
    }
    const operationId = stableOperationId(
      'atomic-unit-durable-memory-lineage-v1',
      input.readPrimary === 'atomic' && input.readRollout
        ? {
            ...operationIdentity,
            readPrimary: input.readPrimary,
            readDecisionId: input.readRollout.decisionId,
          }
        : operationIdentity
    )
    const recordWithoutHash = {
      schema: ATOMIC_UNIT_DURABLE_MEMORY_LINEAGE_SCHEMA,
      operationId,
      ...input,
      governanceDecision,
    }
    const record: AtomicUnitDurableMemoryLineageRecord = {
      ...recordWithoutHash,
      lineageHash: sha256(recordWithoutHash),
    }
    const existing = await this.store.findByOperation(operationId, input.tenantId)
    if (existing) return requireSameLineage(existing, record)
    await this.store.append(record)
    const persisted = await this.store.findByOperation(operationId, input.tenantId)
    if (!persisted) throw new Error('Durable memory lineage append was not observable.')
    return requireSameLineage(persisted, record)
  }
}

function validateLineage(input: AtomicUnitDurableMemoryLineageInput): void {
  if (input.tenantId !== input.scope.tenantId) throw new Error('Memory lineage tenant mismatch.')
  if (!input.preparedMemoryCandidateId || !input.legacyKnowledgeRecordId) {
    throw new Error('Memory lineage requires prepared and compatibility record identities.')
  }
  if (!input.atomicCandidate.id || !input.atomicCandidate.producerIdempotencyKey.trim()) {
    throw new Error('Memory lineage requires the exact candidate operation identity.')
  }
  if (!input.atomicCandidate.sources.length || !input.atomicCandidate.evidence.length) {
    throw new Error('Durable memory requires exact source and evidence lineage.')
  }
  for (const address of [...input.atomicCandidate.sources, ...input.atomicCandidate.evidence]) {
    if (
      address.tenantId !== input.tenantId ||
      address.deleted ||
      address.noAiUsage ||
      !address.sourceVersion ||
      !isHash(address.sourceHash) ||
      !isHash(address.addressHash)
    ) {
      throw new Error('Durable memory lineage contains an ineligible or cross-tenant address.')
    }
  }
  if (
    !isHash(input.atomicCandidate.semanticFingerprint) ||
    !isHash(input.atomicCandidate.sourceSetHash) ||
    !isHash(input.atomicCandidate.evidenceSetHash)
  ) {
    throw new Error('Durable memory candidate hashes are incomplete.')
  }
  if (
    !input.reviewPolicy.required ||
    input.reviewPolicy.outcome !== 'accepted' ||
    !input.reviewPolicy.policyId.trim() ||
    !input.reviewPolicy.policyVersion.trim() ||
    !input.reviewPolicy.reviewedBy.trim()
  ) {
    throw new Error('Durable memory requires an exact accepted human-review policy snapshot.')
  }
  const actions = new Set<string>()
  for (const event of input.reviewEvents) {
    if (
      !event.id.trim() ||
      event.tenantId !== input.tenantId ||
      event.candidateId !== input.preparedMemoryCandidateId
    ) {
      throw new Error('Memory review audit lineage crossed a candidate or tenant boundary.')
    }
    actions.add(event.action)
  }
  if (!['proposed', 'accepted', 'promoted'].every((action) => actions.has(action))) {
    throw new Error('Memory review audit lineage is incomplete.')
  }
  const accepted = input.reviewEvents.find((event) => event.action === 'accepted')
  if (
    !accepted ||
    accepted.actorUserId !== input.reviewPolicy.reviewedBy ||
    accepted.occurredAt.getTime() !== input.reviewPolicy.reviewedAt.getTime()
  ) {
    throw new Error('Memory review event does not match the human-review policy snapshot.')
  }
}

function validateRolloutLineage(rollout: AtomicUnitDurableMemoryRolloutLineage): void {
  if (
    !rollout.decisionId.trim() ||
    !rollout.decisionRevision.trim() ||
    !rollout.stage.trim() ||
    !isHash(rollout.evidenceHash)
  ) {
    throw new Error('Memory rollout lineage is incomplete.')
  }
}

function requireRolloutDecision(
  rollout: AtomicUnitDurableMemoryRolloutLineage,
  decision: AtomicUnitAu7Decision
): void {
  if (
    rollout.decisionId !== decision.decisionId ||
    rollout.decisionRevision !== decision.decisionRevision ||
    rollout.evidenceHash !== decision.evidenceHash ||
    rollout.stage !== decision.stage
  ) {
    throw new Error('Memory materialization rollout lineage changed before persistence.')
  }
}

function requireSameLineage(
  actual: AtomicUnitDurableMemoryLineageRecord,
  expected: AtomicUnitDurableMemoryLineageRecord
): AtomicUnitDurableMemoryLineageRecord {
  if (
    actual.lineageHash !== expected.lineageHash ||
    canonicalJson(actual) !== canonicalJson(expected)
  ) {
    throw new Error('Durable memory lineage idempotency conflict.')
  }
  return actual
}

function isHash(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value)
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}
