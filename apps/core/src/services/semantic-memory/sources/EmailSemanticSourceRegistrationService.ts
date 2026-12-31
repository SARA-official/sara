import { semanticSourceDataCode, semanticSourceInfrastructureCode } from '../admission/SemanticSourceFailure'
import type { ObjectRefSourceKind } from '../../../config/database'
import type { EmailSemanticSourceFamily } from './EmailSemanticSourceContracts'

const HASH_PATTERN = /^[a-f0-9]{64}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_EXTERNAL_CONTAINERS = 100
const FAMILY_OBJECT_TYPE: Readonly<Record<EmailSemanticSourceFamily, string>> = Object.freeze({
  email_message: 'email_message',
  email_thread: 'email_thread',
  email_attachment: 'email_attachment',
})

interface CanonicalEmailSemanticSourceBase {
  readonly tenantId: string
  readonly sourceFamily: EmailSemanticSourceFamily
  readonly sourceObjectType: EmailSemanticSourceFamily
  readonly sourceObjectId: string
  readonly sourceKind: ObjectRefSourceKind
  readonly sourceProvider: string
  readonly sourceExternalId: string
  readonly sourceAccountId: string
  readonly workspaceId: string | null
  readonly ownerUserId: string | null
  readonly creatorUserId: string | null
  readonly visibilityScope: 'scope' | 'tenant'
  readonly noAiUsage: boolean
  readonly deletedAt: Date | null
  readonly observedAt: Date
  readonly sourceHash: string
}

export type CanonicalEmailSemanticSource =
  | (CanonicalEmailSemanticSourceBase & {
      readonly sourceFamily: 'email_message'
      readonly sourceObjectType: 'email_message'
      readonly providerMessageId: string
      readonly threadObjectId: string
      readonly externalContainerIds: readonly string[]
      readonly parentMessageObjectId: null
    })
  | (CanonicalEmailSemanticSourceBase & {
      readonly sourceFamily: 'email_thread'
      readonly sourceObjectType: 'email_thread'
      readonly providerThreadId: string
      readonly externalContainerIds: readonly string[]
      readonly parentMessageObjectId: null
    })
  | (CanonicalEmailSemanticSourceBase & {
      readonly sourceFamily: 'email_attachment'
      readonly sourceObjectType: 'email_attachment'
      readonly providerAttachmentId: string
      readonly externalContainerIds: readonly string[]
      readonly parentMessageObjectId: string
    })

export interface RegisteredEmailSemanticObjectRef {
  readonly id: string
  readonly tenantId: string
  readonly objectType: EmailSemanticSourceFamily
  readonly objectId: string
  readonly sourceHash: string
  readonly sourceVersion: number
  readonly sourceAccountId: string
  readonly noAiUsage: boolean
  readonly deletedAt: Date | null
  readonly created: boolean
  readonly sourceChanged: boolean
}

export interface EmailSemanticSourceReaderPort {
  readCurrent(input: {
    readonly tenantId: string
    readonly sourceFamily: EmailSemanticSourceFamily
    readonly sourceObjectId: string
  }): Promise<CanonicalEmailSemanticSource | undefined>
}

export interface EmailSemanticObjectRefWriterPort {
  /**
   * Upserts exactly one tenant/family/object identity. Implementations own the transaction and must
   * increment sourceVersion only when sourceHash changes.
   */
  upsertExact(source: CanonicalEmailSemanticSource): Promise<RegisteredEmailSemanticObjectRef>
}

export type EmailSemanticSourceRegistrationResult =
  | {
      readonly status: 'registered'
      readonly source: CanonicalEmailSemanticSource
      readonly objectRef: RegisteredEmailSemanticObjectRef
      readonly idempotent: boolean
    }
  | {
      readonly status: 'skipped'
      readonly reason: 'source_missing' | 'source_invalid' | 'source_deleted' | 'object_ref_identity_mismatch'
    }
  | {
      readonly status: 'failed'
      readonly reason: 'source_read_failed' | 'object_ref_write_failed'
      readonly failureKind?: 'infrastructure' | 'system'
      readonly detail?: string
    }

// Content-safety boundary: reader/writer errors may carry provider or source content, so only
// internal invariant codes (SCREAMING_SNAKE, e.g. EMAIL_SOURCE_STALE_SETTLEMENT_CLAIM_LOST) may
// cross into the result; every other message is dropped, never truncated or paraphrased.
const INTERNAL_FAILURE_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/

function internalFailureCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  return INTERNAL_FAILURE_CODE_PATTERN.test(error.message) ? error.message : undefined
}

/**
 * Registers a derivative object_ref for one exact canonical email source generation.
 *
 * The injected reader remains the authority for provider data. This service never accepts source
 * content or provenance from a trigger caller and never mutates canonical email rows.
 */
export class EmailSemanticSourceRegistrationService {
  constructor(
    private readonly reader: EmailSemanticSourceReaderPort,
    private readonly writer: EmailSemanticObjectRefWriterPort
  ) {}

  async register(input: {
    readonly tenantId: string
    readonly sourceFamily: EmailSemanticSourceFamily
    readonly sourceObjectId: string
  }): Promise<EmailSemanticSourceRegistrationResult> {
    let source: CanonicalEmailSemanticSource | undefined
    try {
      source = await this.reader.readCurrent(input)
    } catch (error) {
      if (semanticSourceDataCode(error)) return { status: 'skipped', reason: 'source_invalid' }
      return { status: 'failed', reason: 'source_read_failed', detail: internalFailureCode(error), ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
    }
    if (!source) return { status: 'skipped', reason: 'source_missing' }
    if (!isExactSource(input, source)) return { status: 'skipped', reason: 'source_invalid' }
    // Deletion is an authoritative terminal source observation, not a missing ref. Do not write
    // a tombstone hash or try to reconcile equal-time active/deleted generations as live work.
    if (source.deletedAt !== null) return { status: 'skipped', reason: 'source_deleted' }

    let objectRef: RegisteredEmailSemanticObjectRef
    try {
      objectRef = await this.writer.upsertExact(source)
    } catch (error) {
      return {
        status: 'failed',
        reason: 'object_ref_write_failed',
        detail: internalFailureCode(error), ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}),
      }
    }
    if (!isExactObjectRef(source, objectRef)) {
      return { status: 'skipped', reason: 'object_ref_identity_mismatch' }
    }
    let current: CanonicalEmailSemanticSource | undefined
    try {
      current = await this.reader.readCurrent(input)
    } catch (error) {
      if (semanticSourceDataCode(error)) return { status: 'skipped', reason: 'source_invalid' }
      return { status: 'failed', reason: 'source_read_failed', detail: internalFailureCode(error), ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
    }
    // Fence a canonical update that committed while registration was writing. The stale ref may be
    // corrected by the next bounded retry, but it must never be admitted or queued as current.
    if (!current || !isExactSource(input, current) || !sameSourceObservation(source, current)) {
      return { status: 'skipped', reason: 'source_invalid' }
    }
    return {
      status: 'registered',
      source: current,
      objectRef,
      idempotent: !objectRef.created && !objectRef.sourceChanged,
    }
  }
}

function sameSourceObservation(
  left: CanonicalEmailSemanticSource,
  right: CanonicalEmailSemanticSource
): boolean {
  return (
    left.sourceHash === right.sourceHash &&
    left.observedAt.getTime() === right.observedAt.getTime() &&
    left.sourceAccountId === right.sourceAccountId &&
    left.noAiUsage === right.noAiUsage &&
    sameInstant(left.deletedAt, right.deletedAt)
  )
}

function isExactSource(
  input: {
    readonly tenantId: string
    readonly sourceFamily: EmailSemanticSourceFamily
    readonly sourceObjectId: string
  },
  source: CanonicalEmailSemanticSource
): boolean {
  if (
    source.tenantId !== input.tenantId ||
    source.sourceFamily !== input.sourceFamily ||
    source.sourceObjectType !== FAMILY_OBJECT_TYPE[input.sourceFamily] ||
    source.sourceObjectId !== input.sourceObjectId ||
    !UUID_PATTERN.test(source.tenantId) ||
    !UUID_PATTERN.test(source.sourceObjectId) ||
    !UUID_PATTERN.test(source.sourceAccountId) ||
    (source.workspaceId !== null && !UUID_PATTERN.test(source.workspaceId)) ||
    (source.ownerUserId !== null && !UUID_PATTERN.test(source.ownerUserId)) ||
    (source.creatorUserId !== null && !UUID_PATTERN.test(source.creatorUserId)) ||
    !source.sourceProvider.trim() ||
    source.sourceProvider.length > 128 ||
    !source.sourceExternalId.trim() ||
    source.sourceExternalId.length > 998 ||
    !HASH_PATTERN.test(source.sourceHash) ||
    !Number.isFinite(source.observedAt.getTime()) ||
    (source.deletedAt !== null && !Number.isFinite(source.deletedAt.getTime())) ||
    source.externalContainerIds.length > MAX_EXTERNAL_CONTAINERS ||
    source.externalContainerIds.some((id) => !id.trim() || id.length > 998) ||
    new Set(source.externalContainerIds).size !== source.externalContainerIds.length
  ) {
    return false
  }
  switch (source.sourceFamily) {
    case 'email_message':
      return (
        Boolean(source.providerMessageId.trim()) &&
        source.providerMessageId.length <= 998 &&
        UUID_PATTERN.test(source.threadObjectId) &&
        source.parentMessageObjectId === null
      )
    case 'email_thread':
      return (
        Boolean(source.providerThreadId.trim()) &&
        source.providerThreadId.length <= 998 &&
        source.parentMessageObjectId === null
      )
    case 'email_attachment':
      return (
        Boolean(source.providerAttachmentId.trim()) &&
        source.providerAttachmentId.length <= 998 &&
        UUID_PATTERN.test(source.parentMessageObjectId)
      )
  }
}

function isExactObjectRef(
  source: CanonicalEmailSemanticSource,
  objectRef: RegisteredEmailSemanticObjectRef
): boolean {
  return (
    UUID_PATTERN.test(objectRef.id) &&
    objectRef.tenantId === source.tenantId &&
    objectRef.objectType === source.sourceObjectType &&
    objectRef.objectId === source.sourceObjectId &&
    objectRef.sourceHash === source.sourceHash &&
    Number.isSafeInteger(objectRef.sourceVersion) &&
    objectRef.sourceVersion > 0 &&
    objectRef.sourceAccountId === source.sourceAccountId &&
    objectRef.noAiUsage === source.noAiUsage &&
    sameInstant(objectRef.deletedAt, source.deletedAt)
  )
}

function sameInstant(left: Date | null, right: Date | null): boolean {
  return left === null ? right === null : right !== null && left.getTime() === right.getTime()
}
