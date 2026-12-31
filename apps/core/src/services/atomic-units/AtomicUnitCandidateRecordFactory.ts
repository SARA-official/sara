import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import type {
  AtomicUnitKeyedDigest,
  CanonicalMeaningHashInput,
  ProducerIdempotencyKeyInput,
  SemanticFingerprintInput,
} from './AtomicUnitFingerprintService'
import {
  validateAtomicUnitCandidate,
  type AtomicUnitCandidateValidationContext,
} from './AtomicUnitCandidateValidator'
import {
  evidenceRefAddress,
  objectRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type ObjectRef,
} from './AtomicUnitTypes'
import {
  TENANT_WORKSPACE_KEY,
  type AtomicObjectRef,
  type AtomicUnitCandidateRecord,
  type AtomicUnitEvidenceAddress,
  type AtomicUnitOriginFence,
  type AtomicUnitSourceAddress,
} from './AtomicUnitStore'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH_PATTERN = /^[a-f0-9]{64}$/

export type AtomicUnitStorageSensitivity =
  | 'public'
  | 'internal'
  | 'confidential'
  | 'sensitive'
  | 'restricted'

export type AtomicUnitCandidateSourceRole =
  | 'origin'
  | 'derivation'
  | 'context'
  | 'canonical_snapshot'
  | 'prepared_observation'
  | 'terminal_artifact'

export type AtomicUnitCandidateCanonicalMeaningHashInput = CanonicalMeaningHashInput
export type AtomicUnitCandidateProducerIdempotencyInput = ProducerIdempotencyKeyInput

/**
 * AtomicUnitFingerprintService owns every identity operation. Keeping this
 * narrow structural contract makes the candidate boundary independently testable
 * without permitting callers to substitute an unkeyed digest.
 */
export interface AtomicUnitCandidateFingerprintService {
  semanticFingerprint(input: SemanticFingerprintInput): Promise<AtomicUnitKeyedDigest>
  canonicalMeaningHash(
    input: AtomicUnitCandidateCanonicalMeaningHashInput
  ): Promise<AtomicUnitKeyedDigest>
  producerIdempotencyKey(
    input: AtomicUnitCandidateProducerIdempotencyInput
  ): Promise<AtomicUnitKeyedDigest>
  sourceSetHash(
    tenantId: string,
    sourceRefs: readonly AtomicEvidenceRefV1[]
  ): Promise<AtomicUnitKeyedDigest>
  evidenceSetHash(
    tenantId: string,
    evidenceRefs: readonly AtomicEvidenceRefV1[]
  ): Promise<AtomicUnitKeyedDigest>
  evidenceAddressHash(
    tenantId: string,
    evidenceRef: AtomicEvidenceRefV1
  ): Promise<AtomicUnitKeyedDigest>
}

export interface ResolvedAtomicUnitSourceContext {
  readonly sourceVersion: string
  readonly sourceHash: string
  readonly observedAt: Date
  readonly sourceRole: AtomicUnitCandidateSourceRole
  readonly policyVersion: number
  readonly policySnapshot: Readonly<Record<string, unknown>>
  readonly exists: boolean
  readonly visible: boolean
  readonly deleted: boolean
  readonly noAiUsage: boolean
  readonly sensitivity: AtomicUnitStorageSensitivity
  readonly trustTier: AtomicEvidenceRefV1['trust_tier']
  readonly visibilityScope: AtomicEvidenceRefV1['visibility_scope']
  readonly allowedUse: readonly AtomicEvidenceRefV1['allowed_use'][number][]
}

export interface AtomicUnitCandidateRecordFactoryInput {
  readonly candidate: AtomicUnitCandidateV1
  readonly tenantId: string
  readonly workspaceKey: string
  readonly createdAt: Date
  readonly expiresAt: Date
  readonly inheritedPolicy: Readonly<Record<string, unknown>>
  readonly originFence?: AtomicUnitOriginFence
  readonly validationContext?: Omit<
    AtomicUnitCandidateValidationContext,
    'expected_tenant_id' | 'mode'
  >
  readonly resolveObjectRef: (ref: ObjectRef) => Promise<AtomicObjectRef | undefined>
  readonly resolveSourceContext: (
    ref: AtomicEvidenceRefV1,
    kind: 'source' | 'evidence'
  ) => Promise<ResolvedAtomicUnitSourceContext | undefined>
}

export type AtomicUnitCandidateRecordFactoryErrorCode =
  | 'CANDIDATE_INVALID'
  | 'CANDIDATE_NOT_PENDING'
  | 'TENANT_MISMATCH'
  | 'WORKSPACE_UNSUPPORTED'
  | 'OBJECT_REF_UNRESOLVED'
  | 'OBJECT_REF_MISMATCH'
  | 'SOURCE_CONTEXT_MISSING'
  | 'SOURCE_CONTEXT_MISMATCH'
  | 'SOURCE_POLICY_BLOCKED'
  | 'FUTURE_TIMESTAMP'
  | 'TIMESTAMP_INVALID'
  | 'DUPLICATE_ADDRESS'
  | 'FINGERPRINT_MISMATCH'
  | 'FINGERPRINT_CONTRACT_MISMATCH'
  | 'CONDITION_PERSISTENCE_UNAVAILABLE'
  | 'ADDITIONAL_SCOPE_PERSISTENCE_UNAVAILABLE'
  | 'ENCRYPTION_BOUNDARY_REQUIRED'
  | 'ORIGIN_FENCE_INVALID'
  | 'JSON_INVALID'

export class AtomicUnitCandidateRecordFactoryError extends Error {
  constructor(
    readonly code: AtomicUnitCandidateRecordFactoryErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'AtomicUnitCandidateRecordFactoryError'
  }
}

export class AtomicUnitCandidateRecordFactory {
  constructor(
    private readonly fingerprints: AtomicUnitCandidateFingerprintService,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async create(input: AtomicUnitCandidateRecordFactoryInput): Promise<AtomicUnitCandidateRecord> {
    const tenantId = normalizeUuid(input.tenantId, 'tenant id')
    if (input.workspaceKey.toLowerCase() !== TENANT_WORKSPACE_KEY) {
      fail(
        'WORKSPACE_UNSUPPORTED',
        'AU1 candidate intake accepts only the tenant-scope workspace sentinel.'
      )
    }
    const workspaceKey = TENANT_WORKSPACE_KEY
    const now = validDate(this.clock(), 'factory clock')
    const createdAt = validDate(input.createdAt, 'candidate creation time')
    const expiresAt = validDate(input.expiresAt, 'candidate expiry time')
    if (createdAt.getTime() > now.getTime()) {
      fail('FUTURE_TIMESTAMP', 'Candidate creation time cannot be in the future.')
    }
    if (expiresAt.getTime() <= createdAt.getTime()) {
      fail('TIMESTAMP_INVALID', 'Candidate expiry must be later than candidate creation.')
    }

    const validation = validateAtomicUnitCandidate(input.candidate, {
      ...input.validationContext,
      expected_tenant_id: tenantId,
      mode: 'shape',
    })
    if (!validation.ok) {
      fail(
        'CANDIDATE_INVALID',
        `Atomic Unit candidate validation failed: ${validation.issues.join('; ')}`
      )
    }
    const candidate = validation.candidate
    if (candidate.tenant_id !== tenantId) {
      fail('TENANT_MISMATCH', 'Candidate tenant does not match the boundary tenant.')
    }
    if (candidate.state !== 'pending') {
      fail('CANDIDATE_NOT_PENDING', 'Candidate intake requires pending semantic state.')
    }
    if (candidate.scopes.additional.length > 0) {
      fail(
        'ADDITIONAL_SCOPE_PERSISTENCE_UNAVAILABLE',
        'The AU1 physical candidate contract cannot preserve additional scopes.'
      )
    }
    if (candidate.meaning.condition) {
      fail(
        'CONDITION_PERSISTENCE_UNAVAILABLE',
        'The AU1 physical candidate contract cannot preserve a condition expression.'
      )
    }
    assertNotFuture(candidate.meaning.observed_at, now, 'candidate observation')

    const logicalRefs = collectCandidateObjectRefs(candidate)
    const resolvedRefs = new Map<string, AtomicObjectRef>()
    for (const ref of logicalRefs) {
      const address = objectRefAddress(ref)
      if (resolvedRefs.has(address)) continue
      const resolved = await input.resolveObjectRef(ref)
      if (!resolved) {
        fail('OBJECT_REF_UNRESOLVED', `No physical object_ref exists for ${address}.`)
      }
      assertResolvedObjectRef(ref, resolved)
      resolvedRefs.set(address, resolved)
    }

    const sourceRefs = normalizeRefSet(candidate.source_refs, 'source')
    const evidenceRefs = normalizeRefSet(
      [...candidate.evidence_refs, ...candidate.contradiction_refs],
      'evidence'
    )
    const [semanticFingerprint, canonicalMeaningHash, sourceSetHash, evidenceSetHash] =
      await Promise.all([
        this.fingerprints.semanticFingerprint({
          tenantId,
          workspaceKey,
          primaryScope: candidate.scopes.primary,
          meaning: candidate.meaning,
        }),
        this.fingerprints.canonicalMeaningHash({
          tenantId,
          workspaceKey,
          meaning: candidate.meaning,
          scopes: candidate.scopes,
        }),
        this.fingerprints.sourceSetHash(tenantId, sourceRefs),
        this.fingerprints.evidenceSetHash(tenantId, evidenceRefs),
      ])
    assertDigest(semanticFingerprint, 'semantic fingerprint')
    assertDigest(canonicalMeaningHash, 'canonical meaning hash')
    assertDigest(sourceSetHash, 'source-set hash')
    assertDigest(evidenceSetHash, 'evidence-set hash')
    assertSameContract(semanticFingerprint, canonicalMeaningHash, sourceSetHash, evidenceSetHash)
    if (candidate.semantic_fingerprint !== semanticFingerprint.value) {
      fail(
        'FINGERPRINT_MISMATCH',
        'Producer semantic fingerprint does not match the canonical keyed fingerprint.'
      )
    }

    const producerIdempotencyKey = await this.fingerprints.producerIdempotencyKey({
      tenantId,
      workspaceKey,
      producer: candidate.origin,
      producerKey: candidate.idempotency_key,
      semanticFingerprint: semanticFingerprint.value,
      sourceSetHash: sourceSetHash.value,
      evidenceSetHash: evidenceSetHash.value,
    })
    assertDigest(producerIdempotencyKey, 'producer idempotency key')
    assertSameContract(semanticFingerprint, producerIdempotencyKey)

    const sources = await Promise.all(
      sourceRefs.map((ref) => this.materializeSource(tenantId, ref, input, resolvedRefs, now))
    )
    const evidence = await Promise.all(
      evidenceRefs.map((ref) => this.materializeEvidence(tenantId, ref, input, resolvedRefs, now))
    )
    sources.sort(comparePhysicalAddress)
    evidence.sort(comparePhysicalAddress)

    const sensitivity = mostRestrictiveSensitivity([
      labelSensitivity(validation.label.sensitivity),
      ...sources.map((source) => normalizeStorageSensitivity(source.sensitivity)),
      ...evidence.map((item) => normalizeStorageSensitivity(item.sensitivity)),
    ])
    if (sensitivity === 'sensitive' || sensitivity === 'restricted') {
      fail(
        'ENCRYPTION_BOUNDARY_REQUIRED',
        'Sensitive or restricted candidates require the explicit encrypted payload boundary.'
      )
    }

    const originFence = normalizeOriginFence(candidate, input.originFence, resolvedRefs)
    const subject = requireResolved(candidate.meaning.subject, resolvedRefs)
    const primaryScope = requireResolved(candidate.scopes.primary.ref, resolvedRefs)
    const valueObjectRef =
      candidate.meaning.value.type === 'object_ref'
        ? requireResolved(candidate.meaning.value.value, resolvedRefs)
        : undefined
    const terminalArtifact = candidate.terminal_artifact
      ? requireResolved(candidate.terminal_artifact, resolvedRefs)
      : undefined

    return {
      id: normalizeUuid(candidate.id, 'candidate id'),
      tenantId,
      workspaceKey,
      schemaVersion: 1,
      status: 'pending',
      statusVersion: 0,
      producerIdempotencyKey: producerIdempotencyKey.value,
      semanticFingerprint: semanticFingerprint.value,
      canonicalMeaningHash: canonicalMeaningHash.value,
      subject,
      primaryScope,
      unitType: candidate.meaning.unit_type,
      labelKey: candidate.meaning.label.key,
      labelSchemaVersion: candidate.meaning.label.version,
      valueType: candidate.meaning.value.type,
      value: cloneJson(candidate.meaning.value, 'candidate value'),
      valueObjectRef,
      qualifierSchemaVersion: candidate.meaning.qualifiers.schema_version,
      qualifiers: cloneJson(candidate.meaning.qualifiers, 'candidate qualifiers'),
      assertionGroupId: candidate.meaning.assertion_group_id,
      conditionGroupId: undefined,
      observedAt: candidate.meaning.observed_at
        ? new Date(candidate.meaning.observed_at)
        : undefined,
      validFrom: candidate.meaning.valid_time?.from
        ? new Date(candidate.meaning.valid_time.from)
        : undefined,
      validUntil: candidate.meaning.valid_time?.until
        ? new Date(candidate.meaning.valid_time.until)
        : undefined,
      extractorKind: candidate.origin.kind,
      extractorVersion: candidate.origin.version,
      modelProvider: candidate.origin.model_provider,
      modelName: candidate.origin.model_name,
      promptVersion: candidate.origin.prompt_version,
      originRunId: candidate.origin_run?.object_id,
      originTurnId: candidate.origin_turn?.object_id,
      terminalArtifact,
      supportProposal: candidate.proposed_support,
      persistenceIntent: candidate.persistence_intent,
      proposalReasonCode: candidate.reason_code,
      limitations: {
        schema: 'sara.atomic-unit.candidate-limitations.v1',
        items: cloneJson(candidate.limitations, 'candidate limitations'),
      },
      sensitivity,
      inheritedPolicy: cloneJsonRecord(input.inheritedPolicy, 'inherited policy'),
      trustTier: leastTrustedTier([
        ...sourceRefs.map((ref) => ref.trust_tier),
        ...evidenceRefs.map((ref) => ref.trust_tier),
      ]),
      sourceSetHash: sourceSetHash.value,
      evidenceSetHash: evidenceSetHash.value,
      fingerprintContractVersion: semanticFingerprint.contractVersion,
      sources,
      evidence,
      originFence,
      expiresAt,
      createdAt,
    }
  }

  private async materializeSource(
    tenantId: string,
    ref: AtomicEvidenceRefV1,
    input: AtomicUnitCandidateRecordFactoryInput,
    resolvedRefs: ReadonlyMap<string, AtomicObjectRef>,
    now: Date
  ): Promise<AtomicUnitSourceAddress> {
    const context = await requireSourceContext(input, ref, 'source')
    assertSourceContext(ref, context, now)
    const addressHash = await this.fingerprints.evidenceAddressHash(tenantId, ref)
    assertDigest(addressHash, 'source address hash')
    return {
      object: requireResolved(ref.object, resolvedRefs),
      sourceVersion: context.sourceVersion,
      sourceHash: context.sourceHash.toLowerCase(),
      addressHash: addressHash.value,
      role: context.sourceRole,
      policyVersion: context.policyVersion,
      sensitivity: context.sensitivity,
      observedAt: new Date(context.observedAt),
      policySnapshot: normalizedSourcePolicySnapshot(context),
      noAiUsage: false,
    }
  }

  private async materializeEvidence(
    tenantId: string,
    ref: AtomicEvidenceRefV1,
    input: AtomicUnitCandidateRecordFactoryInput,
    resolvedRefs: ReadonlyMap<string, AtomicObjectRef>,
    now: Date
  ): Promise<AtomicUnitEvidenceAddress> {
    const context = await requireSourceContext(input, ref, 'evidence')
    assertSourceContext(ref, context, now)
    const addressHash = await this.fingerprints.evidenceAddressHash(tenantId, ref)
    assertDigest(addressHash, 'evidence address hash')
    return {
      object: requireResolved(ref.object, resolvedRefs),
      sourceVersion: context.sourceVersion,
      sourceHash: context.sourceHash.toLowerCase(),
      addressHash: addressHash.value,
      role: ref.role,
      policyVersion: context.policyVersion,
      sensitivity: context.sensitivity,
      observedAt: new Date(context.observedAt),
      policySnapshot: { ...normalizedSourcePolicySnapshot(context),
        ...(ref.provenance ? { provenance: cloneJson(ref.provenance, 'evidence provenance') } : {}) },
      noAiUsage: false,
      locatorType: ref.locator.type,
      locator: cloneJson(ref.locator, 'evidence locator'),
      quote: ref.quote ? redactSensitiveText(ref.quote) : undefined,
      visibilityScope: context.visibilityScope,
      trustTier: context.trustTier,
    }
  }
}

function normalizedSourcePolicySnapshot(
  context: ResolvedAtomicUnitSourceContext
): Readonly<Record<string, unknown>> {
  return cloneJsonRecord(
    {
      ...context.policySnapshot,
      policy_version: context.policyVersion,
      no_ai_usage: context.noAiUsage,
    },
    'source policy snapshot'
  )
}

async function requireSourceContext(
  input: AtomicUnitCandidateRecordFactoryInput,
  ref: AtomicEvidenceRefV1,
  kind: 'source' | 'evidence'
): Promise<ResolvedAtomicUnitSourceContext> {
  const context = await input.resolveSourceContext(ref, kind)
  if (!context) {
    fail(
      'SOURCE_CONTEXT_MISSING',
      `No current ${kind} context exists for ${evidenceRefAddress(ref)}.`
    )
  }
  return context
}

function assertSourceContext(
  ref: AtomicEvidenceRefV1,
  context: ResolvedAtomicUnitSourceContext,
  now: Date
): void {
  if (!ref.source_version || !ref.source_hash || !ref.observed_at) {
    fail(
      'SOURCE_CONTEXT_MISSING',
      'Candidate source and evidence addresses require version, hash, and observation time.'
    )
  }
  if (
    !context.sourceVersion.trim() ||
    context.sourceVersion !== ref.source_version ||
    !HASH_PATTERN.test(context.sourceHash.toLowerCase()) ||
    context.sourceHash.toLowerCase() !== ref.source_hash
  ) {
    fail(
      'SOURCE_CONTEXT_MISMATCH',
      'Candidate source version or hash does not match current source context.'
    )
  }
  const observedAt = validDate(context.observedAt, 'source observation')
  if (observedAt.toISOString() !== new Date(ref.observed_at).toISOString()) {
    fail('SOURCE_CONTEXT_MISMATCH', 'Candidate observation time does not match source context.')
  }
  if (observedAt.getTime() > now.getTime()) {
    fail('FUTURE_TIMESTAMP', 'Source and evidence observations cannot be in the future.')
  }
  if (!Number.isSafeInteger(context.policyVersion) || context.policyVersion < 1) {
    fail('SOURCE_CONTEXT_MISMATCH', 'Source policy version must be a positive integer.')
  }
  if (!context.exists || !context.visible || context.deleted || context.noAiUsage) {
    fail('SOURCE_POLICY_BLOCKED', 'Source is absent, hidden, deleted, or blocked from AI use.')
  }
  if (
    context.trustTier !== ref.trust_tier ||
    context.visibilityScope !== ref.visibility_scope ||
    normalizeStorageSensitivity(context.sensitivity) !==
      normalizeStorageSensitivity(ref.sensitivity)
  ) {
    fail(
      'SOURCE_CONTEXT_MISMATCH',
      'Candidate trust, visibility, or sensitivity does not match current source policy.'
    )
  }
  if (
    !ref.allowed_use.includes('candidate_generation') ||
    !context.allowedUse.includes('candidate_generation') ||
    ref.allowed_use.some((use) => !context.allowedUse.includes(use))
  ) {
    fail('SOURCE_POLICY_BLOCKED', 'Current source policy does not allow candidate generation.')
  }
  cloneJsonRecord(context.policySnapshot, 'source policy snapshot')
}

function normalizeRefSet(
  refs: readonly AtomicEvidenceRefV1[],
  kind: 'source' | 'evidence'
): AtomicEvidenceRefV1[] {
  const normalized = [...refs].sort((left, right) => {
    const addressComparison = evidenceRefAddress(left).localeCompare(evidenceRefAddress(right))
    return addressComparison || left.role.localeCompare(right.role)
  })
  const seen = new Set<string>()
  for (const ref of normalized) {
    const identity = `${evidenceRefAddress(ref)}\0${kind === 'source' ? 'source' : ref.role}`
    if (seen.has(identity)) {
      fail('DUPLICATE_ADDRESS', `Duplicate ${kind} address is not a valid candidate set.`)
    }
    seen.add(identity)
  }
  return normalized
}

function collectCandidateObjectRefs(candidate: AtomicUnitCandidateV1): ObjectRef[] {
  const refs: ObjectRef[] = [candidate.meaning.subject, candidate.scopes.primary.ref]
  for (const binding of candidate.scopes.additional) refs.push(binding.scope.ref)
  collectObjectRefs(candidate.meaning.value, refs)
  collectObjectRefs(candidate.meaning.qualifiers, refs)
  collectObjectRefs(candidate.meaning.condition, refs)
  for (const evidence of [
    ...candidate.source_refs,
    ...candidate.evidence_refs,
    ...candidate.contradiction_refs,
  ]) {
    refs.push(evidence.object)
    collectObjectRefs(evidence.locator, refs)
  }
  if (candidate.origin_run) refs.push(candidate.origin_run)
  if (candidate.origin_turn) refs.push(candidate.origin_turn)
  if (candidate.terminal_artifact) refs.push(candidate.terminal_artifact)
  return refs
}

function collectObjectRefs(value: unknown, refs: ObjectRef[]): void {
  if (!value || typeof value !== 'object') return
  if (isObjectRef(value)) {
    refs.push(value)
    return
  }
  for (const child of Object.values(value)) collectObjectRefs(child, refs)
}

function isObjectRef(value: object): value is ObjectRef {
  return (
    'tenant_id' in value &&
    'object_type' in value &&
    'object_id' in value &&
    typeof value.tenant_id === 'string' &&
    typeof value.object_type === 'string' &&
    typeof value.object_id === 'string'
  )
}

function assertResolvedObjectRef(ref: ObjectRef, resolved: AtomicObjectRef): void {
  normalizeUuid(resolved.objectRefId, 'object_ref id')
  if (resolved.objectType !== ref.object_type || resolved.objectId !== ref.object_id) {
    fail('OBJECT_REF_MISMATCH', `Resolved object_ref does not match ${objectRefAddress(ref)}.`)
  }
}

function requireResolved(
  ref: ObjectRef,
  refs: ReadonlyMap<string, AtomicObjectRef>
): AtomicObjectRef {
  const resolved = refs.get(objectRefAddress(ref))
  if (!resolved)
    fail('OBJECT_REF_UNRESOLVED', `No physical object_ref exists for ${objectRefAddress(ref)}.`)
  return resolved
}

function normalizeOriginFence(
  candidate: AtomicUnitCandidateV1,
  supplied: AtomicUnitOriginFence | undefined,
  refs: ReadonlyMap<string, AtomicObjectRef>
): AtomicUnitOriginFence {
  const terminalDependent = ['model', 'extractor', 'dossier_adapter'].includes(
    candidate.origin.kind
  )
  if (
    terminalDependent &&
    (!candidate.origin_run || !candidate.origin_turn || !candidate.terminal_artifact)
  ) {
    fail(
      'ORIGIN_FENCE_INVALID',
      'Model, extractor, and dossier candidates require run, turn, and terminal artifact provenance.'
    )
  }
  const originRunId = candidate.origin_run?.object_id
  const terminalArtifactId = candidate.terminal_artifact
    ? requireResolved(candidate.terminal_artifact, refs).objectRefId
    : undefined
  if (originRunId) normalizeUuid(originRunId, 'origin run id')
  if (candidate.origin_turn) normalizeUuid(candidate.origin_turn.object_id, 'origin turn id')
  if (
    (supplied?.originRunId && supplied.originRunId !== originRunId) ||
    (supplied?.terminalArtifactId && supplied.terminalArtifactId !== terminalArtifactId)
  ) {
    fail('ORIGIN_FENCE_INVALID', 'Supplied origin fence does not match candidate provenance.')
  }
  if (terminalDependent && (!supplied || supplied.originRunId !== originRunId)) {
    fail('ORIGIN_FENCE_INVALID', 'Terminal-derived candidates require an exact origin fence.')
  }
  return {
    ...supplied,
    originRunId,
    terminalArtifactId,
  }
}

function assertDigest(digest: AtomicUnitKeyedDigest, field: string): void {
  if (
    digest.algorithm !== 'HMAC-SHA-256' ||
    !Number.isSafeInteger(digest.contractVersion) ||
    digest.contractVersion < 1 ||
    !Number.isSafeInteger(digest.keyVersion) ||
    digest.keyVersion < 1 ||
    !HASH_PATTERN.test(digest.value)
  ) {
    fail('FINGERPRINT_CONTRACT_MISMATCH', `Invalid keyed ${field} result.`)
  }
}

function assertSameContract(...digests: readonly AtomicUnitKeyedDigest[]): void {
  const [first, ...rest] = digests
  if (
    !first ||
    rest.some(
      (digest) =>
        digest.contractVersion !== first.contractVersion || digest.keyVersion !== first.keyVersion
    )
  ) {
    fail(
      'FINGERPRINT_CONTRACT_MISMATCH',
      'Candidate keyed identities do not share one fingerprint contract and tenant key version.'
    )
  }
}

function comparePhysicalAddress(
  left: AtomicUnitSourceAddress | AtomicUnitEvidenceAddress,
  right: AtomicUnitSourceAddress | AtomicUnitEvidenceAddress
): number {
  return left.addressHash.localeCompare(right.addressHash) || left.role.localeCompare(right.role)
}

function mostRestrictiveSensitivity(
  values: readonly AtomicUnitStorageSensitivity[]
): AtomicUnitStorageSensitivity {
  const rank: Record<AtomicUnitStorageSensitivity, number> = {
    public: 0,
    internal: 1,
    confidential: 2,
    sensitive: 3,
    restricted: 4,
  }
  return values.reduce(
    (current, value) => (rank[value] > rank[current] ? value : current),
    'public'
  )
}

function normalizeStorageSensitivity(value: string): AtomicUnitStorageSensitivity {
  if (value === 'normal') return 'internal'
  if (['public', 'internal', 'confidential', 'sensitive', 'restricted'].includes(value)) {
    return value as AtomicUnitStorageSensitivity
  }
  fail('SOURCE_CONTEXT_MISMATCH', 'Source sensitivity is not a registered storage class.')
}

function labelSensitivity(
  value: 'normal' | 'sensitive' | 'restricted'
): AtomicUnitStorageSensitivity {
  return normalizeStorageSensitivity(value)
}

function leastTrustedTier(
  values: readonly AtomicEvidenceRefV1['trust_tier'][]
): AtomicEvidenceRefV1['trust_tier'] {
  const order: readonly AtomicEvidenceRefV1['trust_tier'][] = [
    'malicious_suspected',
    'untrusted',
    'external',
    'connected_provider',
    'tenant_internal',
    'first_party',
    'system',
  ]
  return order.find((tier) => values.includes(tier)) ?? 'untrusted'
}

function assertNotFuture(value: string | undefined, now: Date, field: string): void {
  if (!value) return
  const timestamp = new Date(value)
  if (Number.isNaN(timestamp.getTime())) fail('TIMESTAMP_INVALID', `${field} is invalid.`)
  if (timestamp.getTime() > now.getTime())
    fail('FUTURE_TIMESTAMP', `${field} cannot be in the future.`)
}

function validDate(value: Date, field: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    fail('TIMESTAMP_INVALID', `${field} is invalid.`)
  }
  return new Date(value)
}

function normalizeUuid(value: string, field: string): string {
  const normalized = value.toLowerCase()
  if (!UUID_PATTERN.test(normalized)) fail('OBJECT_REF_MISMATCH', `${field} must be a UUID.`)
  return normalized
}

function cloneJson<T>(value: T, field: string): T {
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) fail('JSON_INVALID', `${field} is not JSON serializable.`)
    return JSON.parse(encoded) as T
  } catch (error) {
    if (error instanceof AtomicUnitCandidateRecordFactoryError) throw error
    fail('JSON_INVALID', `${field} is not JSON serializable.`)
  }
}

function cloneJsonRecord(
  value: Readonly<Record<string, unknown>>,
  field: string
): Readonly<Record<string, unknown>> {
  const cloned = cloneJson(value, field)
  if (!cloned || Array.isArray(cloned) || typeof cloned !== 'object') {
    fail('JSON_INVALID', `${field} must be a JSON object.`)
  }
  return cloned
}

function fail(code: AtomicUnitCandidateRecordFactoryErrorCode, message: string): never {
  throw new AtomicUnitCandidateRecordFactoryError(code, message)
}
