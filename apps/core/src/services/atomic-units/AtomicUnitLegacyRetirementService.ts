import { createHash } from 'node:crypto'

import {
  requireAtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import type { AtomicUnitLegacyRetirementEvidenceVerifier } from './AtomicUnitLegacyRetirementEvidence'
import { canonicalJson, stableOperationId } from './AtomicUnitStore'

export const ATOMIC_UNIT_LEGACY_RETIREMENT_SCHEMA = 'sara.atomic-unit-legacy-retirement.v1' as const

export type AtomicUnitLegacyInventoryKind =
  | 'direct_reader'
  | 'direct_writer'
  | 'export'
  | 'deletion'
  | 'dashboard'
  | 'failure_injection'
  | 'fallback_restore'

export interface AtomicUnitLegacyInventoryEntry {
  readonly id: string
  readonly kind: AtomicUnitLegacyInventoryKind
  readonly owner: string
  readonly path: string
  readonly status: 'active' | 'migrated' | 'logically_retired'
  readonly directAccessCount: number
  readonly parity: 'passed' | 'failed' | 'not_measured'
  readonly evidenceRef: string
  readonly verifiedAt: Date
  readonly restorationAvailable: boolean
}

export interface AtomicUnitLegacyRetirementRecord {
  readonly schema: typeof ATOMIC_UNIT_LEGACY_RETIREMENT_SCHEMA
  readonly scope: AtomicUnitAu7Scope
  readonly state: 'active' | 'logically_retired' | 'restored'
  readonly revision: number
  readonly operationId: string
  readonly inventoryHash: string
  readonly inventory: readonly AtomicUnitLegacyInventoryEntry[]
  readonly fallbackAvailable: true
  readonly physicalDeletionPerformed: false
  readonly reasonCode: string
  readonly actorId: string
  readonly retiredAt: Date | null
  readonly restoredAt: Date | null
  readonly createdAt: Date
}

export interface AtomicUnitLegacyRetirementStore {
  get(scope: AtomicUnitAu7Scope): Promise<AtomicUnitLegacyRetirementRecord | null>
  compareAndAppend(input: {
    readonly expectedRevision: number
    readonly record: AtomicUnitLegacyRetirementRecord
  }): Promise<AtomicUnitLegacyRetirementRecord | null>
}

export interface AtomicUnitLegacyRetirementResult {
  readonly record: AtomicUnitLegacyRetirementRecord
  readonly exactRetry: boolean
}

export class AtomicUnitLegacyRetirementService {
  constructor(
    private readonly gate: AtomicUnitAu7GovernanceGate,
    private readonly store: AtomicUnitLegacyRetirementStore,
    private readonly evidenceVerifier: AtomicUnitLegacyRetirementEvidenceVerifier,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async retire(input: {
    readonly scope: AtomicUnitAu7Scope
    readonly requestId: string
    readonly expectedRevision: number
    readonly evidenceRefs: readonly string[]
    readonly actorId: string
    readonly reasonCode: string
  }): Promise<AtomicUnitLegacyRetirementResult> {
    validateReasonAndActor(input.reasonCode, input.actorId, input.requestId)
    const governanceDecision = await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: input.scope,
      operation: 'logical_retirement',
      minimumStage: 'default',
    })
    if (!this.evidenceVerifier) {
      throw new Error('C15 durable evidence verifier is unavailable.')
    }
    const now = this.clock()
    const evidence = await this.evidenceVerifier.verify({
      scope: input.scope,
      retirementRevision: input.expectedRevision + 1,
      evidenceRefs: input.evidenceRefs,
      now,
    })
    if (
      evidence.retirementRevision !== input.expectedRevision + 1 ||
      !/^[a-f0-9]{64}$/.test(evidence.evidencePacketHash) ||
      !/^[a-f0-9]{64}$/.test(evidence.buildIdentityHash)
    ) {
      throw new Error('C15 durable evidence verifier returned an invalid decision binding.')
    }
    validateZeroReaderInventory(evidence.inventory)
    const operationId = stableOperationId('atomic-unit-c15-logical-retirement-v1', {
      scope: input.scope,
      requestId: input.requestId,
    })
    const inventoryHash = sha256({
      inventory: evidence.inventory,
      evidencePacketHash: evidence.evidencePacketHash,
      buildIdentityHash: evidence.buildIdentityHash,
      retirementRevision: evidence.retirementRevision,
      governanceDecision: {
        decisionId: governanceDecision.decisionId,
        decisionRevision: governanceDecision.decisionRevision,
        evidenceHash: governanceDecision.evidenceHash,
      },
    })
    const persistenceDecision = await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: input.scope,
      operation: 'logical_retirement',
      minimumStage: 'default',
    })
    if (canonicalJson(persistenceDecision) !== canonicalJson(governanceDecision)) {
      throw new Error('C15 logical-retirement rollout decision changed before persistence.')
    }
    const existing = await this.store.get(input.scope)
    if (existing?.operationId === operationId) {
      if (existing.inventoryHash !== inventoryHash) {
        throw new Error('C15 logical-retirement idempotency conflict.')
      }
      return { record: existing, exactRetry: true }
    }
    if ((existing?.revision ?? 0) !== input.expectedRevision) {
      throw new Error('C15 logical retirement used a stale inventory revision.')
    }
    const record: AtomicUnitLegacyRetirementRecord = {
      schema: ATOMIC_UNIT_LEGACY_RETIREMENT_SCHEMA,
      scope: input.scope,
      state: 'logically_retired',
      revision: input.expectedRevision + 1,
      operationId,
      inventoryHash,
      inventory: evidence.inventory.map((entry) => ({ ...entry })),
      fallbackAvailable: true,
      physicalDeletionPerformed: false,
      reasonCode: input.reasonCode,
      actorId: input.actorId,
      retiredAt: now,
      restoredAt: null,
      createdAt: now,
    }
    const persisted = await this.store.compareAndAppend({
      expectedRevision: input.expectedRevision,
      record,
    })
    if (!persisted) throw new Error('C15 logical retirement lost its revision fence.')
    return { record: persisted, exactRetry: false }
  }

  async restore(input: {
    readonly scope: AtomicUnitAu7Scope
    readonly requestId: string
    readonly expectedRevision: number
    readonly actorId: string
    readonly reasonCode: string
  }): Promise<AtomicUnitLegacyRetirementResult> {
    validateReasonAndActor(input.reasonCode, input.actorId, input.requestId)
    await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: input.scope,
      operation: 'logical_retirement',
      minimumStage: 'default',
    })
    const existing = await this.store.get(input.scope)
    if (!existing) throw new Error('C15 restoration has no retirement record.')
    const operationId = stableOperationId('atomic-unit-c15-legacy-restoration-v1', {
      scope: input.scope,
      requestId: input.requestId,
    })
    if (existing.operationId === operationId) return { record: existing, exactRetry: true }
    if (existing.revision !== input.expectedRevision || existing.state !== 'logically_retired') {
      throw new Error('C15 restoration used a stale or non-retired revision.')
    }
    if (!existing.fallbackAvailable || existing.physicalDeletionPerformed) {
      throw new Error('C15 restoration is unavailable because retained fallback state is missing.')
    }
    const now = this.clock()
    const restored: AtomicUnitLegacyRetirementRecord = {
      ...existing,
      state: 'restored',
      revision: existing.revision + 1,
      operationId,
      reasonCode: input.reasonCode,
      actorId: input.actorId,
      restoredAt: now,
      createdAt: now,
    }
    const persisted = await this.store.compareAndAppend({
      expectedRevision: input.expectedRevision,
      record: restored,
    })
    if (!persisted) throw new Error('C15 restoration lost its revision fence.')
    return { record: persisted, exactRetry: false }
  }

  async resolveAccess(input: {
    readonly scope: AtomicUnitAu7Scope
    readonly mode: 'normal' | 'emergency_restore'
  }): Promise<'legacy_allowed' | 'legacy_logically_retired'> {
    const record = await this.store.get(input.scope)
    if (!record || record.state !== 'logically_retired') return 'legacy_allowed'
    if (input.mode === 'emergency_restore' && record.fallbackAvailable) return 'legacy_allowed'
    return 'legacy_logically_retired'
  }
}

function validateZeroReaderInventory(inventory: readonly AtomicUnitLegacyInventoryEntry[]): void {
  const requiredKinds: AtomicUnitLegacyInventoryKind[] = [
    'direct_reader',
    'direct_writer',
    'export',
    'deletion',
    'dashboard',
    'failure_injection',
    'fallback_restore',
  ]
  const kinds = new Set(inventory.map((entry) => entry.kind))
  if (
    inventory.length !== requiredKinds.length ||
    kinds.size !== requiredKinds.length ||
    !requiredKinds.every((kind) => kinds.has(kind))
  ) {
    throw new Error('C15 inventory is missing a required reader, writer, parity, or restore class.')
  }
  if (
    inventory.some(
      (entry) =>
        !entry.id.trim() ||
        !entry.owner.trim() ||
        !entry.path.trim() ||
        !entry.evidenceRef.trim() ||
        entry.directAccessCount !== 0 ||
        entry.status === 'active' ||
        entry.parity !== 'passed'
    )
  ) {
    throw new Error('C15 requires zero direct access and passing parity for every inventory row.')
  }
  const restore = inventory.find((entry) => entry.kind === 'fallback_restore')
  if (!restore?.restorationAvailable) throw new Error('C15 requires a retained restoration path.')
}

function validateReasonAndActor(reasonCode: string, actorId: string, requestId: string): void {
  if (!/^[A-Z0-9_]{1,80}$/.test(reasonCode) || !actorId.trim() || !requestId.trim()) {
    throw new Error('Retirement operations require an actor, request id, and bounded reason code.')
  }
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}
