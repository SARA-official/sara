import { EMAIL_MESSAGE_NORMALIZER_VERSION } from '../../EmailMessageNormalizationService'
import { semanticSourceInfrastructureCode } from '../admission/SemanticSourceFailure'
import { createHash } from 'node:crypto'

import type {
  AtomicUnitSourceDiscoveryAdapter,
  AtomicUnitSourceAdmissionPolicySnapshot,
  AtomicUnitSourceDiscoveryCandidate,
  AtomicUnitSourceDiscoveryDispatch,
} from '../../atomic-units/AtomicUnitSourceDiscoveryAdapter'
import type {
  EmailInboundGateRefusal,
  EmailSemanticSourceAdmissionTriggerResult,
} from './EmailSemanticSourceAdmissionTrigger'

export const EMAIL_MESSAGE_DISCOVERY_POLICY_REVISION =
  'email-message-current-enabled-include.v1' as const
export const EMAIL_MESSAGE_DISCOVERY_LOOKBACK_MS = 30 * 60 * 1_000

const INBOUND_GATE_SOURCE_REASONS: Readonly<Record<EmailInboundGateRefusal, string>> = Object.freeze({
  pending: 'EMAIL_MESSAGE_GATE_PENDING',
  noise: 'EMAIL_MESSAGE_VERDICT_NOISE',
  drop: 'EMAIL_MESSAGE_GATE_DROPPED',
  quarantine: 'EMAIL_MESSAGE_GATE_QUARANTINED',
  review_fallback: 'EMAIL_MESSAGE_GATE_REVIEW_REQUIRED',
  bulk: 'EMAIL_MESSAGE_GATE_BULK',
})

const EMAIL_MESSAGE_DISCOVERY_POLICY_PAYLOAD = Object.freeze({
  schema: 'sara.email-message-discovery-policy.v1',
  source_family: 'email_message',
  current_rule: true,
  enabled: true,
  admission_action: 'include',
})

export const EMAIL_MESSAGE_DISCOVERY_POLICY_HASH = createHash('sha256')
  .update(JSON.stringify(EMAIL_MESSAGE_DISCOVERY_POLICY_PAYLOAD))
  .digest('hex')

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH_PATTERN = /^[a-f0-9]{64}$/
const REVISION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,255}$/
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ENVELOPE_PARTICIPANT_ROLES = new Set<EmailMessageEnvelopeParticipantRole>([
  'sender',
  'to',
  'cc',
  'bcc',
  'reply_to',
])
const MAX_DISCOVERY_TENANTS = 25
const MAX_DISCOVERY_CANDIDATES = 101
const MAX_EXTERNAL_CONTAINERS = 100
const MAX_ENVELOPE_PARTICIPANTS = 200
const MAX_PROVIDER_ID_LENGTH = 998
const MAX_PROVIDER_LENGTH = 128

export type EmailMessageEnvelopeParticipantRole = 'sender' | 'to' | 'cc' | 'bcc' | 'reply_to'

export interface EmailMessageEnvelopeParticipant {
  readonly role: EmailMessageEnvelopeParticipantRole
  readonly addressNorm: string
}

/** Content-free metadata required to bind one exact canonical message generation. */
export interface EmailMessageDiscoveryRecord {
  readonly id: string
  readonly tenantId: string
  readonly threadObjectId: string
  readonly sourceProvider: string
  readonly sourceAccountId: string
  readonly sourceObjectId: string
  readonly providerMessageId: string
  readonly externalContainerIds: readonly string[]
  readonly subjectGenerationHash: string
  readonly cleanBodyGenerationHash: string
  readonly envelopeParticipants: readonly EmailMessageEnvelopeParticipant[]
  readonly direction: 'inbound' | 'outbound'
  readonly receivedAt: Date | null
  readonly sentAt: Date | null
  readonly ingestedAt: Date
  /** Canonical row lifecycle time used only for bounded rediscovery keysets. */
  readonly sourceUpdatedAt: Date
  readonly sourceDeleted: boolean
  readonly noAiUsage: boolean
}

export interface EmailMessageDiscoveryObjectRef {
  readonly id: string
  readonly tenantId: string
  readonly objectType: 'email_message'
  readonly objectId: string
  readonly sourceAccountId: string
  readonly sourceHash: string
  readonly sourceVersion: number
  readonly deleted: boolean
  readonly noAiUsage: boolean
}

export interface EmailMessageDiscoveryCandidate extends AtomicUnitSourceDiscoveryCandidate {
  readonly message: EmailMessageDiscoveryRecord
  /** Repository keyset position, including verdict writes and replay. */
  readonly discoveryCursorAt: Date
  /** Existing exact ref when present. Registration owns creation or exact-hash replacement. */
  readonly objectRef: EmailMessageDiscoveryObjectRef | null
  readonly admissionPolicyRevision: string
  readonly admissionPolicyHash: string
}

/** Durable no-content provenance, tied to the canonical cleaner version. */
export const EMAIL_MESSAGE_NO_CONTENT_REASON =
  `EMAIL_MESSAGE_NO_CONTENT_NORMALIZER_${EMAIL_MESSAGE_NORMALIZER_VERSION}` as const

/** An incomplete source is not AI-ready, but must not pin the discovery keyset. */
export interface EmailMessageDiscoverySkippedCandidate extends AtomicUnitSourceDiscoveryCandidate {
  readonly skipReason: typeof EMAIL_MESSAGE_NO_CONTENT_REASON | 'EMAIL_MESSAGE_CANONICAL_SOURCE_INCOMPLETE' | 'EMAIL_MESSAGE_KIND_UNCLASSIFIED' | 'EMAIL_MESSAGE_BODY_NOT_PREPARED' | 'EMAIL_MESSAGE_SENDER_MISSING'
  readonly admissionPolicyRevision: string
  readonly admissionPolicyHash: string
}

export type EmailMessageDiscoveryReadCandidate =
  | EmailMessageDiscoveryCandidate
  | EmailMessageDiscoverySkippedCandidate

export interface EmailMessageSemanticSourceRepositoryPort {
  /**
   * Returns only tenants selected by a current, enabled `include` rule for `email_message`.
   * `tenantIds` must be applied in the same repository read, before candidate or checkpoint
   * work can begin.
   */
  listCurrentEnabledIncludeRuleTenantIds(input: {
    readonly sourceFamily: 'email_message'
    readonly scanFloorAt: Date
    readonly tenantIds: readonly string[] | null
    readonly limit: number
  }): Promise<readonly string[]>

  /** Revalidates one explicitly scoped tenant before any candidate/source row is read. */
  hasCurrentEnabledIncludeRuleForTenant(input: {
    readonly sourceFamily: 'email_message'
    readonly tenantId: string
    readonly current: true
    readonly enabled: true
    readonly admissionAction: 'include'
  }): Promise<boolean>

  /** Exact current tenant rule-set identity and requested history boundary. */
  readCurrentEnabledIncludePolicy(input: {
    readonly tenantId: string
    readonly sourceFamily: 'email_message'
  }): Promise<AtomicUnitSourceAdmissionPolicySnapshot | null>

  /** Reads a bounded keyset page already intersected with the same current rule predicate. */
  readCurrentEnabledIncludeCandidates(input: {
    readonly sourceFamily: 'email_message'
    readonly tenantId: string
    readonly scanFloorAt: Date
    readonly cursorAt: Date | null
    readonly cursorSourceId: string | null
    readonly orderBy: 'coalesced_message_time_source_id_asc'
    readonly limit: number
  }): Promise<readonly EmailMessageDiscoveryReadCandidate[]>
}

export interface EmailMessageSemanticSourceTriggerPort {
  dispatch(input: {
    readonly tenantId: string
    readonly sourceFamily: 'email_message'
    readonly sourceObjectId: string
    readonly priorityClass?: 'p1' | 'p2'
  }): Promise<EmailSemanticSourceAdmissionTriggerResult>
}

export type EmailMessageSemanticSourceAdapterErrorCode =
  | 'EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID'
  | 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID'
  | 'EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID'

export class EmailMessageSemanticSourceAdapterError extends Error {
  constructor(readonly code: EmailMessageSemanticSourceAdapterErrorCode) {
    super(code)
    this.name = 'EmailMessageSemanticSourceAdapterError'
  }
}

/**
 * Port-only discovery adapter for canonical email messages.
 *
 * The repository owns data access and must never return body or log content through this contract.
 * The adapter validates bounded provenance metadata, then delegates admission exclusively to the
 * shared email trigger. It has no backfill horizon and writes no source, checkpoint, queue, or AU
 * state itself.
 */
export class EmailMessageSemanticSourceAdapter implements AtomicUnitSourceDiscoveryAdapter<EmailMessageDiscoveryReadCandidate> {
  readonly sourceFamily = 'email_message'
  readonly admissionPolicyRevision = EMAIL_MESSAGE_DISCOVERY_POLICY_REVISION
  readonly admissionPolicyHash = EMAIL_MESSAGE_DISCOVERY_POLICY_HASH
  readonly lookbackMs = EMAIL_MESSAGE_DISCOVERY_LOOKBACK_MS

  constructor(
    private readonly repository: EmailMessageSemanticSourceRepositoryPort,
    private readonly trigger: EmailMessageSemanticSourceTriggerPort
  ) {}

  async listTenantIds(input: {
    readonly scanFloorAt: Date
    readonly limit: number
    readonly tenantIds?: readonly string[] | null
  }): Promise<readonly string[]> {
    assertDate(input.scanFloorAt, 'EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID')
    const requestedTenantIds = normalizeTenantScope(input.tenantIds)
    if (requestedTenantIds?.length === 0) return []
    if (requestedTenantIds?.some((tenantId) => !UUID_PATTERN.test(tenantId))) {
      fail('EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID')
    }
    const limit = boundedLimit(input.limit, MAX_DISCOVERY_TENANTS)
    const discoveredTenantIds = await this.repository.listCurrentEnabledIncludeRuleTenantIds({
      sourceFamily: 'email_message',
      scanFloorAt: input.scanFloorAt,
      tenantIds: requestedTenantIds,
      limit,
    })
    if (
      discoveredTenantIds.length > limit ||
      discoveredTenantIds.some((tenantId) => !UUID_PATTERN.test(tenantId))
    ) {
      fail('EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID')
    }
    const allowed = requestedTenantIds === null ? null : new Set(requestedTenantIds)
    const exact =
      allowed === null
        ? [...discoveredTenantIds]
        : discoveredTenantIds.filter((id) => allowed.has(id))
    if (!isStrictlyAscendingUnique(exact)) {
      fail('EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID')
    }
    return exact
  }

  async readCandidates(input: {
    readonly tenantId: string
    readonly scanFloorAt: Date
    readonly cursorAt: Date | null
    readonly cursorSourceId: string | null
    readonly limit: number
  }): Promise<readonly EmailMessageDiscoveryReadCandidate[]> {
    assertReadInput(input)
    const eligible = await this.repository.hasCurrentEnabledIncludeRuleForTenant({
      sourceFamily: 'email_message',
      tenantId: input.tenantId,
      current: true,
      enabled: true,
      admissionAction: 'include',
    })
    if (eligible !== true) return []

    const limit = boundedLimit(input.limit, MAX_DISCOVERY_CANDIDATES)
    const candidates = await this.repository.readCurrentEnabledIncludeCandidates({
      sourceFamily: 'email_message',
      tenantId: input.tenantId,
      scanFloorAt: input.scanFloorAt,
      cursorAt: input.cursorAt,
      cursorSourceId: input.cursorSourceId,
      orderBy: 'coalesced_message_time_source_id_asc',
      limit,
    })
    if (candidates.length > limit) {
      fail('EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID')
    }

    let previous =
      input.cursorAt === null || input.cursorSourceId === null
        ? null
        : { cursorAt: input.cursorAt, sourceId: input.cursorSourceId }
    for (const candidate of candidates) {
      if (!isExactCandidate(candidate, input.tenantId, input.scanFloorAt)) {
        fail('EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID')
      }
      if (previous && compareCursor(candidate, previous) <= 0) {
        fail('EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID')
      }
      previous = candidate
    }
    return candidates
  }

  readAdmissionPolicy(input: {
    tenantId: string
  }): Promise<AtomicUnitSourceAdmissionPolicySnapshot | null> {
    return this.repository.readCurrentEnabledIncludePolicy({
      tenantId: input.tenantId,
      sourceFamily: 'email_message',
    })
  }

  async dispatch(
    candidate: EmailMessageDiscoveryReadCandidate
  ): Promise<AtomicUnitSourceDiscoveryDispatch> {
    if (!isExactCandidate(candidate, candidate.tenantId, null)) {
      return {
        status: 'failed',
        idempotent: false,
        reason: 'EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID',
      }
    }
    if ('skipReason' in candidate) {
      return { status: 'skipped', idempotent: false, reason: candidate.skipReason }
    }
    let result: EmailSemanticSourceAdmissionTriggerResult
    try {
      result = await this.trigger.dispatch({
        tenantId: candidate.tenantId,
        sourceFamily: 'email_message',
        sourceObjectId: candidate.sourceId,
        priorityClass: Date.now() - (candidate.message.receivedAt ?? candidate.message.sentAt ?? candidate.message.ingestedAt).getTime() <= EMAIL_MESSAGE_DISCOVERY_LOOKBACK_MS ? 'p1' : 'p2',
      })
    } catch (error) {
      return { status: 'failed', idempotent: false, reason: semanticSourceInfrastructureCode(error)
        ? 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' : 'SOURCE_SYSTEM_FAILURE' }
    }
    if (result.status === 'queued') {
      if (
        result.policyRevision !== candidate.admissionPolicyRevision ||
        result.policyHash !== candidate.admissionPolicyHash
      ) {
        return {
          status: 'failed',
          idempotent: false,
          reason: 'EMAIL_MESSAGE_ADMISSION_POLICY_CHANGED',
        }
      }
      return { status: 'queued', idempotent: result.idempotent }
    }
    if (result.status === 'skipped' && result.reason === 'source_deleted') {
      return { status: 'skipped', idempotent: false, reason: 'EMAIL_MESSAGE_SOURCE_DELETED' }
    }
    if (result.status === 'skipped' && result.reason === 'policy_denied') {
      return {
        status: 'skipped',
        idempotent: false,
        reason: (result.inboundGate && INBOUND_GATE_SOURCE_REASONS[result.inboundGate]) ?? 'SOURCE_POLICY_BLOCKED',
      }
    }
    if (result.status === 'skipped' && result.reason === 'source_already_scheduled') {
      return { status: 'skipped', idempotent: true }
    }
    return {
      status: result.status === 'skipped' || result.reason === 'source_or_policy_drift' ? 'skipped' : 'failed',
      idempotent: false,
      reason: result.status === 'failed' ? (result.reason === 'source_or_policy_drift'
        ? 'SOURCE_STATE_CHANGED' : result.failureKind === 'infrastructure'
          ? 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' : 'SOURCE_SYSTEM_FAILURE') : admissionFailureReason(result.reason),
    }
  }
}

function admissionFailureReason(reason: string): string {
  return `EMAIL_MESSAGE_ADMISSION_${reason.toUpperCase()}`
}

/** Distinguishes a missing subject from an intentionally empty subject without retaining text. */
export function deriveEmailMessageSubjectGenerationHash(subject: string | null): string {
  return createHash('sha256').update(JSON.stringify(subject)).digest('hex')
}

export function deriveEmailMessageSemanticSourceHash(message: EmailMessageDiscoveryRecord): string {
  return deriveMessageHash(message, false)
}

/** Exact pre-subject identity, exclusively for validating persisted historical body evidence. */
export function deriveEmailMessageLegacyBodySourceHash(
  message: EmailMessageDiscoveryRecord
): string {
  return deriveMessageHash(message, true)
}

function deriveMessageHash(message: EmailMessageDiscoveryRecord, legacyBody: boolean): string {
  if (!isExactMessageRecord(message)) fail('EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID')
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: legacyBody
          ? 'sara.email-message-semantic-source-hash.v1'
          : 'sara.email-message-semantic-source-hash.v2',
        tenant_id: message.tenantId,
        message_object_id: message.id,
        thread_object_id: message.threadObjectId,
        source_provider: message.sourceProvider,
        source_account_id: message.sourceAccountId,
        source_object_id: message.sourceObjectId,
        provider_message_id: message.providerMessageId,
        external_container_ids: message.externalContainerIds,
        ...(legacyBody ? {} : { subject_generation_hash: message.subjectGenerationHash }),
        clean_body_generation_hash: message.cleanBodyGenerationHash,
        envelope_participants: message.envelopeParticipants.map((participant) => ({
          role: participant.role,
          address_norm: participant.addressNorm,
        })),
        direction: message.direction,
        occurred_at: messageTime(message).toISOString(),
        source_deleted: message.sourceDeleted,
        no_ai_usage: message.noAiUsage,
      })
    )
    .digest('hex')
}

function assertReadInput(input: {
  tenantId: string
  scanFloorAt: Date
  cursorAt: Date | null
  cursorSourceId: string | null
}): void {
  if (!UUID_PATTERN.test(input.tenantId)) fail('EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID')
  assertDate(input.scanFloorAt, 'EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID')
  if ((input.cursorAt === null) !== (input.cursorSourceId === null)) {
    fail('EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID')
  }
  if (input.cursorAt !== null) assertDate(input.cursorAt, 'EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID')
  if (input.cursorSourceId !== null && !UUID_PATTERN.test(input.cursorSourceId)) {
    fail('EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID')
  }
}

function isExactCandidate(
  candidate: EmailMessageDiscoveryReadCandidate,
  tenantId: string,
  scanFloorAt: Date | null
): boolean {
  try {
    if ('skipReason' in candidate) {
      return [EMAIL_MESSAGE_NO_CONTENT_REASON, 'EMAIL_MESSAGE_CANONICAL_SOURCE_INCOMPLETE', 'EMAIL_MESSAGE_KIND_UNCLASSIFIED',
        'EMAIL_MESSAGE_BODY_NOT_PREPARED', 'EMAIL_MESSAGE_SENDER_MISSING'].includes(candidate.skipReason) &&
        candidate.tenantId === tenantId && UUID_PATTERN.test(candidate.sourceId) &&
        candidate.cursorAt instanceof Date && Number.isFinite(candidate.cursorAt.getTime()) &&
        (scanFloorAt === null || candidate.cursorAt.getTime() >= scanFloorAt.getTime()) &&
        REVISION_PATTERN.test(candidate.admissionPolicyRevision) && HASH_PATTERN.test(candidate.admissionPolicyHash)
    }
    const discoveryAt = candidate.discoveryCursorAt.getTime()
    return (
      UUID_PATTERN.test(candidate.sourceId) &&
      candidate.tenantId === tenantId &&
      candidate.message.tenantId === tenantId &&
      candidate.sourceId === candidate.message.id &&
      candidate.cursorAt.getTime() === discoveryAt &&
      discoveryAt >= messageDiscoveryTime(candidate.message).getTime() &&
      (scanFloorAt === null || candidate.cursorAt.getTime() >= scanFloorAt.getTime()) &&
      (candidate.objectRef === null ||
        (candidate.objectRef.tenantId === tenantId &&
          UUID_PATTERN.test(candidate.objectRef.id) &&
          candidate.objectRef.objectType === 'email_message' &&
          candidate.objectRef.objectId === candidate.message.id &&
          candidate.objectRef.sourceAccountId === candidate.message.sourceAccountId &&
          candidate.objectRef.sourceHash ===
            deriveEmailMessageSemanticSourceHash(candidate.message) &&
          Number.isSafeInteger(candidate.objectRef.sourceVersion) &&
          candidate.objectRef.sourceVersion > 0 &&
          candidate.objectRef.deleted === candidate.message.sourceDeleted &&
          candidate.objectRef.noAiUsage === candidate.message.noAiUsage)) &&
      REVISION_PATTERN.test(candidate.admissionPolicyRevision) &&
      HASH_PATTERN.test(candidate.admissionPolicyHash)
    )
  } catch {
    return false
  }
}

function normalizeTenantScope(
  tenantIds: readonly string[] | null | undefined
): readonly string[] | null {
  if (tenantIds == null) return null
  return [...new Set(tenantIds)].sort()
}

function isExactMessageRecord(message: EmailMessageDiscoveryRecord): boolean {
  const participants = message.envelopeParticipants
  const containers = message.externalContainerIds
  return (
    UUID_PATTERN.test(message.id) &&
    UUID_PATTERN.test(message.tenantId) &&
    UUID_PATTERN.test(message.threadObjectId) &&
    UUID_PATTERN.test(message.sourceAccountId) &&
    Boolean(message.sourceProvider.trim()) &&
    message.sourceProvider.length <= MAX_PROVIDER_LENGTH &&
    Boolean(message.sourceObjectId.trim()) &&
    message.sourceObjectId.length <= MAX_PROVIDER_ID_LENGTH &&
    Boolean(message.providerMessageId.trim()) &&
    message.providerMessageId.length <= MAX_PROVIDER_ID_LENGTH &&
    HASH_PATTERN.test(message.subjectGenerationHash) &&
    HASH_PATTERN.test(message.cleanBodyGenerationHash) &&
    containers.length <= MAX_EXTERNAL_CONTAINERS &&
    containers.every((containerId) => UUID_PATTERN.test(containerId)) &&
    isStrictlyAscendingUnique(containers) &&
    participants.length >= 2 &&
    participants.length <= MAX_ENVELOPE_PARTICIPANTS &&
    participants.filter((participant) => participant.role === 'sender').length === 1 &&
    participants.some((participant) => participant.role !== 'sender') &&
    participants.every(isExactParticipant) &&
    (message.direction === 'inbound' || message.direction === 'outbound') &&
    validNullableDate(message.receivedAt) &&
    validNullableDate(message.sentAt) &&
    Number.isFinite(message.ingestedAt.getTime()) &&
    Number.isFinite(message.sourceUpdatedAt.getTime())
  )
}

function isExactParticipant(participant: EmailMessageEnvelopeParticipant): boolean {
  const normalized = participant.addressNorm.trim().toLocaleLowerCase('en-US')
  return (
    ENVELOPE_PARTICIPANT_ROLES.has(participant.role) &&
    participant.addressNorm === normalized &&
    EMAIL_PATTERN.test(normalized) &&
    normalized.length <= 320
  )
}

function messageTime(message: EmailMessageDiscoveryRecord): Date {
  const occurredAt = message.sentAt ?? message.receivedAt ?? message.ingestedAt
  if (!Number.isFinite(occurredAt.getTime())) fail('EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID')
  return occurredAt
}

function messageDiscoveryTime(message: EmailMessageDiscoveryRecord): Date {
  const occurredAt = messageTime(message)
  return message.sourceUpdatedAt > occurredAt ? message.sourceUpdatedAt : occurredAt
}

function compareCursor(
  left: Pick<AtomicUnitSourceDiscoveryCandidate, 'cursorAt' | 'sourceId'>,
  right: Pick<AtomicUnitSourceDiscoveryCandidate, 'cursorAt' | 'sourceId'>
): number {
  return (
    left.cursorAt.getTime() - right.cursorAt.getTime() ||
    left.sourceId.localeCompare(right.sourceId)
  )
}

function boundedLimit(value: number, maximum: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(1, Math.min(Math.trunc(value), maximum))
}

function isStrictlyAscendingUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1] < value)
}

function validNullableDate(value: Date | null): boolean {
  return value === null || Number.isFinite(value.getTime())
}

function assertDate(value: Date, code: EmailMessageSemanticSourceAdapterErrorCode): void {
  if (!Number.isFinite(value.getTime())) fail(code)
}

function fail(code: EmailMessageSemanticSourceAdapterErrorCode): never {
  throw new EmailMessageSemanticSourceAdapterError(code)
}
