import type { ExactMailSource } from './ExactMailContextSource'
import { createHash } from 'node:crypto'
import type {
  CandidateState,
  ConfidenceValue,
  ConfirmationState,
  ObjectRef,
  SourceClass,
  SupportState,
} from './AtomicUnitTypes'
import type { AtomicUnitEffectiveRollout, AtomicUnitRolloutKey } from './AtomicUnitRolloutService'

export const TENANT_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'

export type CandidateStatus = CandidateState

export type UnitLifecycleState =
  | 'inactive'
  | 'active'
  | 'contradicted'
  | 'superseded'
  | 'invalidated'
  | 'expired'
  | 'archived'

export type HeadExposureState = 'active' | 'inactive' | 'contested' | 'hidden'

export interface AtomicObjectRef {
  objectRefId: string
  objectType: ObjectRef['object_type']
  objectId: ObjectRef['object_id']
}

export interface AtomicUnitHeadKey {
  tenantId: string
  workspaceKey: string
  subject: AtomicObjectRef
  primaryScope: AtomicObjectRef
  labelKey: string
  labelMajorVersion: number
  cardinalityKey: string
  headKeyHash: string
}

export interface AtomicUnitOriginFence {
  originRunId?: string
  terminalArtifactId?: string
  terminalSequence?: number
  cancellationVersion?: number
  ownershipEpoch?: number
}

export type AtomicSourceReadState = 'available' | 'no_longer_available' | 'blocked'
export type AtomicContextSourceState = 'active' | 'inactive' | 'all'

export interface AtomicUnitSourceSummary {
  sourceState: 'active' | 'inactive'
  sourcesAvailable: number
  sourcesTotal: number
}

export interface AtomicSourceOrigin {
  occurredAt: Date | null
  sender: string | null
  provider: string | null
}

export function atomicUnitSourceState(states: ReadonlyMap<string, AtomicSourceReadState>):
  AtomicUnitSourceSummary | (Omit<AtomicUnitSourceSummary, 'sourceState'> & { sourceState: 'withheld' }) {
  const values = [...states.values()]
  const sourcesAvailable = values.filter(state => state === 'available').length
  const sourceState = !values.length || values.includes('blocked') ? 'withheld'
    : sourcesAvailable > 0 ? 'active' : 'inactive'
  return { sourceState, sourcesAvailable, sourcesTotal: values.length }
}

export function servedSourceState(
  requested: 'auto' | 'active' | 'inactive',
  activeFound: boolean,
  inactiveMatching: number
): 'active' | 'inactive' {
  return requested === 'inactive' || (requested === 'auto' && !activeFound && inactiveMatching > 0)
    ? 'inactive' : 'active'
}

export interface AtomicUnitSourceAddress {
  object: AtomicObjectRef
  sourceVersion: string
  sourceHash: string
  addressHash: string
  role: string
  policyVersion: number
  sensitivity: string
  observedAt: Date
  policySnapshot: Readonly<Record<string, unknown>>
  noAiUsage?: boolean
  sourceState?: Exclude<AtomicSourceReadState, 'blocked'>
  sourceOrigin?: AtomicSourceOrigin
  /** Native ownership was checked against the reference after the mail row disappeared. */
  nativeSourceMissing?: boolean
}

export interface AtomicUnitEvidenceAddress extends Omit<AtomicUnitSourceAddress, 'role'> {
  role: string
  locatorType: string
  locator: unknown
  quote?: string
  visibilityScope: string
  trustTier: string
}

export interface AtomicUnitCandidateRecord {
  id: string
  tenantId: string
  workspaceKey: string
  schemaVersion: number
  status: CandidateStatus
  statusVersion: number
  producerIdempotencyKey: string
  semanticFingerprint: string
  canonicalMeaningHash: string
  subject: AtomicObjectRef
  primaryScope: AtomicObjectRef
  unitType: string
  labelKey: string
  labelSchemaVersion: number
  valueType: string
  value: unknown
  valueObjectRef?: AtomicObjectRef
  qualifierSchemaVersion: number
  qualifiers: unknown
  assertionGroupId?: string
  conditionGroupId?: string
  observedAt?: Date
  validFrom?: Date
  validUntil?: Date
  extractorKind: string
  extractorVersion: string
  modelProvider?: string
  modelName?: string
  promptVersion?: string
  originRunId?: string
  originTurnId?: string
  terminalArtifact?: AtomicObjectRef
  supportProposal: SupportState
  persistenceIntent:
    | 'ephemeral'
    | 'run_scoped'
    | 'thread_scoped'
    | 'object_scoped'
    | 'cross_scope_candidate'
  proposalReasonCode: string
  limitations: Readonly<Record<string, unknown>>
  sensitivity: 'public' | 'internal' | 'confidential' | 'sensitive' | 'restricted'
  inheritedPolicy: Readonly<Record<string, unknown>>
  trustTier: string
  sourceSetHash: string
  evidenceSetHash: string
  fingerprintContractVersion: number
  sources: readonly AtomicUnitSourceAddress[]
  evidence: readonly AtomicUnitEvidenceAddress[]
  originFence: AtomicUnitOriginFence
  expiresAt: Date
  sealedAt?: Date
  createdAt: Date
  decidedAt?: Date
  decisionReason?: string
  materializationOperationId?: string
}

export interface AtomicUnitRecord {
  id: string
  tenantId: string
  workspaceKey: string
  schemaVersion: number
  semanticFingerprint: string
  canonicalMeaningHash: string
  subject: AtomicObjectRef
  primaryScope: AtomicObjectRef
  unitType: string
  labelKey: string
  labelSchemaVersion: number
  valueType: string
  value: unknown
  valueObjectRef?: AtomicObjectRef
  qualifierSchemaVersion: number
  qualifiers: unknown
  assertionGroupId?: string
  conditionGroupId?: string
  fingerprintContractVersion: number
  originKind: string
  originRef: string
  creationOperationId: string
  sensitivity: string
  retentionClass: string
  observedAt: Date
  validFrom?: Date
  validUntil?: Date
  createdAt: Date
}

export interface AtomicUnitAssessmentRecord {
  id: string
  unitId: string
  tenantId: string
  workspaceKey: string
  supportState: SupportState
  confirmationState: ConfirmationState
  authorityClass: SourceClass
  confidenceKind: ConfidenceValue['kind']
  calibratedScore?: number
  limitations: readonly string[]
  sourceSetHash: string
  evidenceSetHash: string
  authorityPolicyVersion: string
  labelPolicyVersion: string
  assessorKind: string
  assessorVersion: string
  operationId: string
  createdAt: Date
}

export interface AtomicUnitTransitionRecord {
  id: string
  tenantId: string
  workspaceKey: string
  unitId: string
  sequence: number
  previousState?: UnitLifecycleState
  nextState: UnitLifecycleState
  transitionType: string
  reasonCode: string
  reasonText?: string
  actorType: string
  actorObjectRef?: AtomicObjectRef
  operationId: string
  headKey?: AtomicUnitHeadKey
  supersedingUnitId?: string
  priorHeadUnitId?: string
  nextHeadUnitId?: string
  priorAssessmentId?: string
  nextAssessmentId?: string
  contradictionGroupId?: string
  priorContradictionGroupId?: string
  nextContradictionGroupId?: string
  priorHeadExposureState?: HeadExposureState
  nextHeadExposureState?: HeadExposureState
  expectedHeadVersion?: number
  resultingHeadVersion?: number
  originRunId?: string
  originTurnId?: string
  /** A source instant may have finer precision than a JavaScript Date. */
  effectiveAt?: Date | string
  createdAt: Date
}

export interface AtomicUnitHeadRecord {
  key: AtomicUnitHeadKey
  currentUnitId?: string
  currentAssessmentId?: string
  contradictionGroupId?: string
  exposureState: HeadExposureState
  headVersion: number
  winningOperationId: string
  owningRunFence?: AtomicUnitOriginFence
  updatedAt: Date
}

export interface AtomicUnitMaterializationResult {
  operationId: string
  tenantId: string
  workspaceKey: string
  candidateId: string
  candidateCreatedAt: Date
  reconciliationPolicyVersion: string
  targetHeadKeyHash: string
  outcome:
    | 'activated'
    | 'duplicate_merged'
    | 'rejected'
    | 'abstained'
    | 'needs_review'
    | 'contested'
    | 'historical_only'
    | 'no_head'
  outcomeHash: string
  disposition: CandidateStatus
  reasonCode: string
  unitId?: string
  assessmentId?: string
  head?: AtomicUnitHeadRecord
  duplicateMerged: boolean
  outbox: {
    eventType: 'heads_changed' | 'source_invalidated' | 'candidate_decided'
    changedHeadKeyHashes: readonly string[]
    sourceObjectRefIds: readonly string[]
    projectionDependencyKeyHashes: readonly string[]
    eventHash: string
  }
  createdAt: Date
}

export interface SourcePolicySnapshot {
  sourceState?: AtomicSourceReadState
  sourceOrigin?: AtomicSourceOrigin
  ownerUserId?: string | null
  sourceAccountId?: string | null
  nativeSourceMissing?: boolean
  admissionPolicyRevision?: string
  admissionPolicyHash?: string
  exists: boolean
  visible: boolean
  noAiUsage: boolean
  deleted: boolean
  sourceVersion?: string
  sourceHash?: string
  policyVersion: number
}

export function sourceReadState(
  source: AtomicUnitSourceAddress,
  policy: SourcePolicySnapshot | undefined
): AtomicSourceReadState {
  if (!policy?.exists || source.noAiUsage || policy.noAiUsage || policy.sourceState === 'blocked' ||
      policy.sourceVersion !== source.sourceVersion || policy.sourceHash !== source.sourceHash) {
    return 'blocked'
  }
  if (policy.sourceState === 'no_longer_available' ||
      (policy.sourceState === undefined && policy.visible && policy.deleted)) {
    return 'no_longer_available'
  }
  return policy.visible && !policy.deleted && policy.policyVersion === source.policyVersion
    ? 'available' : 'blocked'
}

export interface SourceMailboxOwner {
  owner_user_id: unknown
  source_account_id: unknown
}

export function unavailableSourceMatchesIncomingOwner(
  objectType: string,
  policy: SourcePolicySnapshot | undefined,
  incoming: readonly SourceMailboxOwner[]
): boolean {
  if (!policy?.ownerUserId) return false
  return incoming.some(row => row.owner_user_id === policy.ownerUserId &&
    (!objectType.startsWith('email_') || Boolean(policy.sourceAccountId &&
      row.source_account_id === policy.sourceAccountId)))
}

export interface AtomicUnitHydratedAssertion extends Partial<AtomicUnitSourceSummary> {
  authorizationSnapshotHash?: string
  unit: AtomicUnitRecord
  assessment: AtomicUnitAssessmentRecord
  sources: readonly AtomicUnitSourceAddress[]
  evidence: readonly AtomicUnitEvidenceAddress[]
}

export interface CurrentContextRow extends Partial<AtomicUnitSourceSummary> {
  inactiveAssertionCount?: number
  activeAssertionCount?: number
  authorizationSnapshotHash?: string
  head: AtomicUnitHeadRecord
  unit?: AtomicUnitRecord
  assessment?: AtomicUnitAssessmentRecord
  sources: readonly AtomicUnitSourceAddress[]
  evidence: readonly AtomicUnitEvidenceAddress[]
  contestedAssertions?: readonly AtomicUnitHydratedAssertion[]
  contestedUnits?: readonly AtomicUnitRecord[]
  contestedOmittedCount?: number
  lineagePolicyState?: 'current'
}

export type CurrentContextOmissionReason =
  | 'SOURCE_POLICY_FILTERED'
  | 'OTHER_SOURCE_STATE'
  | 'MISSING_LINEAGE'
  | 'LINEAGE_BOUND_EXCEEDED'
  | 'INCOMPLETE_HEAD'
  | 'INVALID_CONTRADICTION'

/** Shared reads for one actor's Chat memory load in a repeatable-read transaction. */
export interface AtomicReadSnapshot {
  readonly labelKeys: readonly string[]
  readonly reads: Map<string, Promise<unknown>>
}

export function atomicSnapshotRead<T>(
  snapshot: AtomicReadSnapshot | undefined,
  key: string,
  read: () => Promise<T>
): Promise<T> {
  if (!snapshot) return read()
  const pending = snapshot.reads.get(key) as Promise<T> | undefined
  if (pending) return pending
  const result = read()
  snapshot.reads.set(key, result)
  return result
}

export interface CurrentContextPageEntry {
  cursor: string
  labelKey?: string
  row?: CurrentContextRow
  omissionReason?: CurrentContextOmissionReason
}

export interface LinkedHeadScope {
  unitIds: readonly string[]
  groupIds: readonly string[]
}

export interface CurrentContextPage {
  // Production pages return the scope; legacy persistence adapters may omit it.
  linkedScope?: LinkedHeadScope
  entries: readonly CurrentContextPageEntry[]
  exhausted: boolean
}

export interface HistoricalContextRow {
  assertion: AtomicUnitHydratedAssertion
}

export interface HistoricalContextPageEntry {
  cursor: string
  row?: HistoricalContextRow
  omissionReason?: CurrentContextOmissionReason
}

export interface HistoricalContextPage {
  entries: readonly HistoricalContextPageEntry[]
  exhausted: boolean
}

export interface CurrentContextQuery {
  snapshot?: AtomicReadSnapshot
  sourceState?: AtomicContextSourceState
  userId?: string
  linkedScope?: LinkedHeadScope
  exactUnitIds?: readonly string[]
  exactMailSources?: readonly ExactMailSource[]
  tenantId: string
  workspaceKey: string
  subjects: readonly AtomicObjectRef[]
  scope?: AtomicObjectRef
  labelKeys?: readonly string[]
  profileSelection?: {
    readonly profile: string
    readonly exposureStates: readonly ('active' | 'contested')[]
    readonly updatedSince?: Date
    readonly requiresEvidence: boolean
  }
  limit: number
  after?: string
}

export interface HistoricalContextQuery {
  sourceState?: AtomicContextSourceState
  userId?: string
  exactUnitIds?: readonly string[]
  exactMailSources?: readonly ExactMailSource[]
  tenantId: string
  workspaceKey: string
  subjects: readonly AtomicObjectRef[]
  labelKeys?: readonly string[]
  limit: number
  after?: string
}

/**
 * One persisted lineage row, flattened across derivation sources and evidence.
 *
 * This is the address-level view: the canonical address hash, role, version and hash that the
 * lineage tables actually retain. The original evidence locator is not persisted, so a lineage
 * entry cannot reproduce a candidate-time evidence tuple and the two hash families are not
 * comparable.
 */
export interface AtomicUnitLineageEntry {
  readonly kind: 'derivation' | 'evidence'
  readonly objectRefId: string
  readonly addressHash: string
  readonly role: string
  readonly sourceVersion: string
  readonly sourceHash: string
}

export interface AtomicUnitLatestTransition {
  readonly nextState: UnitLifecycleState
  readonly sequence: number
}

export interface AtomicUnitTransaction {
  /**
   * Holds the canonical Tool Broker rollout fence until this transaction settles, then reads the
   * exact effective Atomic Unit materializer decision through the canonical rollout owner.
   * Ordinary disabled states are returned; an unavailable decision store rejects the transaction.
   */
  lockAndReadMaterializationAllowed(
    key: Readonly<AtomicUnitRolloutKey>
  ): Promise<Readonly<AtomicUnitEffectiveRollout>>
  getCandidate(candidateId: string): Promise<AtomicUnitCandidateRecord | undefined>
  getCandidateByProducerKey(
    tenantId: string,
    workspaceKey: string,
    producerIdempotencyKey: string
  ): Promise<AtomicUnitCandidateRecord | undefined>
  insertCandidate(candidate: AtomicUnitCandidateRecord): Promise<'inserted' | 'exists'>
  compareAndSetCandidateStatus(input: {
    candidateId: string
    expectedStatus: 'pending' | 'needs_review'
    expectedVersion: number
    nextStatus: CandidateStatus
    operationId: string
    reasonCode: string
    decidedAt: Date
  }): Promise<boolean>
  getMaterialization(operationId: string): Promise<AtomicUnitMaterializationResult | undefined>
  recordMaterialization(result: AtomicUnitMaterializationResult): Promise<'inserted' | 'exists'>
  getUnit(unitId: string): Promise<AtomicUnitRecord | undefined>
  findEligibleUnitByFingerprint(input: {
    tenantId: string
    workspaceKey: string
    semanticFingerprint: string
    incomingSourceRefIds?: readonly string[]
  }): Promise<AtomicUnitRecord | undefined>
  insertUnit(unit: AtomicUnitRecord): Promise<'inserted' | 'exists'>
  appendDerivation(input: {
    tenantId: string
    workspaceKey: string
    unitId: string
    source: AtomicUnitSourceAddress
    operationId: string
    createdAt: Date
  }): Promise<'inserted' | 'exists'>
  appendEvidence(input: {
    tenantId: string
    workspaceKey: string
    unitId: string
    evidence: AtomicUnitEvidenceAddress
    operationId: string
    createdAt: Date
  }): Promise<'inserted' | 'exists'>
  appendAssessment(assessment: AtomicUnitAssessmentRecord): Promise<'inserted' | 'exists'>
  getAssessmentByOperation(operationId: string): Promise<AtomicUnitAssessmentRecord | undefined>
  appendTransition(transition: AtomicUnitTransitionRecord): Promise<'inserted' | 'exists'>
  nextTransitionSequence(unitId: string): Promise<number>
  getHead(key: AtomicUnitHeadKey): Promise<AtomicUnitHeadRecord | undefined>
  compareAndSetHead(input: {
    key: AtomicUnitHeadKey
    expectedVersion: number
    next: Omit<AtomicUnitHeadRecord, 'key' | 'headVersion'>
  }): Promise<AtomicUnitHeadRecord | undefined>
  listHeadsForUnit(unitId: string): Promise<readonly AtomicUnitHeadRecord[]>
  /**
   * The unit's persisted lineage, derivation rows and evidence rows together.
   *
   * Deterministic reassessment has to recompute support without a changed source, which is not
   * possible from the unit record alone. Rows are returned in canonical address order and bounded
   * by the same lineage limit the context read path uses.
   */
  listUnitLineage(unitId: string): Promise<readonly AtomicUnitLineageEntry[]>
  /** The unit's current lifecycle state, or `undefined` when it has no transition history yet. */
  getLatestTransition(unitId: string): Promise<AtomicUnitLatestTransition | undefined>
  /** The unit's most recent assessment, the carry-forward source for reassessment. */
  getLatestAssessment(unitId: string): Promise<AtomicUnitAssessmentRecord | undefined>
  getSourcePolicy(
    tenantId: string,
    workspaceKey: string,
    source: AtomicUnitSourceAddress
  ): Promise<SourcePolicySnapshot | undefined>
  getOriginFence(candidate: AtomicUnitCandidateRecord): Promise<AtomicUnitOriginFence | undefined>
}

export interface AtomicUnitPersistenceAdapter {
  transaction<T>(work: (transaction: AtomicUnitTransaction) => Promise<T>): Promise<T>
  readCurrentContext(query: CurrentContextQuery): Promise<readonly CurrentContextRow[]>
  readCurrentContextPage?(query: CurrentContextQuery): Promise<CurrentContextPage>
  readCurrentContextPages?(queries: readonly CurrentContextQuery[]): Promise<readonly CurrentContextPage[]>
  readHistoricalContextPage?(query: HistoricalContextQuery): Promise<HistoricalContextPage>
  listDependentUnitIds(input: {
    tenantId: string
    workspaceKey: string
    source: AtomicObjectRef
    afterUnitId?: string
    limit: number
  }): Promise<readonly string[]>
  readSourcePolicy(
    tenantId: string,
    workspaceKey: string,
    source: AtomicUnitSourceAddress
  ): Promise<SourcePolicySnapshot | undefined>
}

export class AtomicUnitConflictError extends Error {
  readonly code = 'ATOMIC_UNIT_IDEMPOTENCY_CONFLICT'

  constructor(message: string) {
    super(message)
    this.name = 'AtomicUnitConflictError'
  }
}

export class AtomicUnitFenceError extends Error {
  readonly code = 'ATOMIC_UNIT_FENCE_LOST'

  constructor(message: string) {
    super(message)
    this.name = 'AtomicUnitFenceError'
  }
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
}

export function stableOperationId(namespace: string, value: unknown): string {
  const digest = createHash('sha256')
    .update(namespace)
    .update('\0')
    .update(canonicalJson(value))
    .digest('hex')
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

export function stableHash(namespace: string, value: unknown): string {
  return createHash('sha256')
    .update(namespace)
    .update('\0')
    .update(canonicalJson(value))
    .digest('hex')
}

export function serializeHeadKey(key: AtomicUnitHeadKey): string {
  return canonicalJson(key)
}

function sameImmutablePayload(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

export class AtomicUnitStore {
  constructor(readonly adapter: AtomicUnitPersistenceAdapter) {}

  transaction<T>(work: (transaction: AtomicUnitTransaction) => Promise<T>): Promise<T> {
    return this.adapter.transaction(work)
  }

  async intakeCandidate(candidate: AtomicUnitCandidateRecord): Promise<AtomicUnitCandidateRecord> {
    return this.withIntakeCandidate(candidate, async (_, persisted) => persisted)
  }

  async withIntakeCandidate<T>(
    candidate: AtomicUnitCandidateRecord,
    consume: (tx: AtomicUnitTransaction, persisted: AtomicUnitCandidateRecord, inserted: boolean) => Promise<T>
  ): Promise<T> {
    if (candidate.status !== 'pending' || candidate.statusVersion !== 0) {
      throw new AtomicUnitConflictError('Candidate intake requires pending status version zero.')
    }
    if (candidate.workspaceKey !== TENANT_WORKSPACE_KEY) {
      throw new AtomicUnitConflictError(
        'Atomic Unit intake requires the canonical tenant workspace key.'
      )
    }
    if (candidate.sources.length === 0 || candidate.sources.some((source) => !source.addressHash)) {
      throw new AtomicUnitConflictError('Candidate intake requires normalized source children.')
    }
    if (candidate.createdAt.getTime() > Date.now() || candidate.expiresAt <= candidate.createdAt) {
      throw new AtomicUnitConflictError('Candidate intake timestamps are invalid.')
    }
    const observations = [
      candidate.observedAt,
      ...candidate.sources.map((source) => source.observedAt),
      ...candidate.evidence.map((evidence) => evidence.observedAt),
    ].filter((value): value is Date => Boolean(value))
    if (
      observations.some(
        (observation) =>
          Number.isNaN(observation.getTime()) ||
          observation.getTime() > candidate.createdAt.getTime()
      ) ||
      (candidate.validFrom &&
        candidate.validUntil &&
        candidate.validFrom.getTime() > candidate.validUntil.getTime())
    ) {
      throw new AtomicUnitConflictError('Candidate observation or validity timestamps are invalid.')
    }
    const objectRefs = [
      candidate.subject,
      candidate.primaryScope,
      candidate.valueObjectRef,
      candidate.terminalArtifact,
      ...candidate.sources.map((source) => source.object),
      ...candidate.evidence.map((evidence) => evidence.object),
    ].filter((value): value is AtomicObjectRef => Boolean(value))
    if (objectRefs.some((reference) => !reference.objectRefId)) {
      throw new AtomicUnitConflictError(
        'Candidate intake requires resolved object_ref identifiers.'
      )
    }

    return this.transaction(async (transaction) => {
      const existing = await transaction.getCandidateByProducerKey(
        candidate.tenantId,
        candidate.workspaceKey,
        candidate.producerIdempotencyKey
      )
      if (existing) {
        if (!sameImmutablePayload(candidatePayload(existing), candidatePayload(candidate))) {
          const changedFields = immutablePayloadChangedFields(
            candidatePayload(existing),
            candidatePayload(candidate)
          )
          throw new AtomicUnitConflictError(
            `The producer idempotency key was retried with a different candidate payload. Changed fields: ${changedFields.join(', ') || 'unknown'}.`
          )
        }
        return consume(transaction, existing, false)
      }

      const result = await transaction.insertCandidate(candidate)
      if (result === 'inserted') {
        const persisted = await transaction.getCandidate(candidate.id)
        if (!persisted?.sealedAt) {
          throw new AtomicUnitConflictError('Candidate intake did not persist a sealed candidate.')
        }
        return consume(transaction, persisted, true)
      }

      const raced = await transaction.getCandidateByProducerKey(
        candidate.tenantId,
        candidate.workspaceKey,
        candidate.producerIdempotencyKey
      )
      if (!raced || !sameImmutablePayload(candidatePayload(raced), candidatePayload(candidate))) {
        throw new AtomicUnitConflictError('Candidate intake lost an unequal idempotency race.')
      }
      return consume(transaction, raced, false)
    })
  }
}

function candidatePayload(candidate: AtomicUnitCandidateRecord): unknown {
  const {
    status,
    statusVersion,
    sealedAt,
    decidedAt,
    decisionReason,
    materializationOperationId,
    ...immutable
  } = candidate
  void status
  void statusVersion
  void sealedAt
  void decidedAt
  void decisionReason
  void materializationOperationId
  return immutable
}

function immutablePayloadChangedFields(left: unknown, right: unknown): string[] {
  const paths: string[] = []
  collectImmutablePayloadDiff(left, right, '', paths, 0)
  return paths.sort()
}

function collectImmutablePayloadDiff(
  left: unknown,
  right: unknown,
  path: string,
  paths: string[],
  depth: number
): void {
  if (canonicalJson(left) === canonicalJson(right)) return
  if (depth >= 5 || !left || !right || typeof left !== 'object' || typeof right !== 'object') {
    paths.push(path || 'payload')
    return
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      paths.push(path || 'payload')
      return
    }
    left.forEach((value, index) =>
      collectImmutablePayloadDiff(value, right[index], `${path}[${index}]`, paths, depth + 1)
    )
    return
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  for (const key of new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)])) {
    collectImmutablePayloadDiff(
      leftRecord[key],
      rightRecord[key],
      path ? `${path}.${key}` : key,
      paths,
      depth + 1
    )
  }
}
