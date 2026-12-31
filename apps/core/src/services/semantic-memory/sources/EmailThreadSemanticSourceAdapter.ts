import { createHash } from 'node:crypto'

import type {
  AtomicUnitSourceAdmissionPolicySnapshot,
  AtomicUnitSourceDiscoveryAdapter,
  AtomicUnitSourceDiscoveryCandidate,
  AtomicUnitSourceDiscoveryDispatch,
} from '../../atomic-units/AtomicUnitSourceDiscoveryAdapter'
import {
  EMAIL_THREAD_DELTA_SCHEMA,
  EMAIL_SOURCE_CONTINUATION_SCHEMA,
  EmailSemanticSourceGenerationSchema,
  EmailSourceContinuationSchema,
  EmailThreadDeltaSchema,
  EmailThreadGenerationSchema,
  deriveEmailThreadGeneration,
  type EmailMessageGenerationMember,
  type EmailSemanticSourceGeneration,
  type EmailSourceContinuation,
  type EmailThreadDelta,
  type EmailThreadGeneration,
} from './EmailSemanticSourceContracts'
import {
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
  type EmailSemanticSourceAdmissionTriggerResult,
} from './EmailSemanticSourceAdmissionTrigger'

export const EMAIL_THREAD_DISCOVERY_POLICY_REVISION = 'email-thread-source-discovery.v1'
export const EMAIL_THREAD_DISCOVERY_POLICY_HASH = createHash('sha256')
  .update(EMAIL_THREAD_DISCOVERY_POLICY_REVISION)
  .digest('hex')
export const EMAIL_THREAD_DISCOVERY_LOOKBACK_MS = 30 * 60 * 1_000

const MAX_DISCOVERY_TENANTS = 25
const MAX_DISCOVERY_CANDIDATES = 101
const MAX_INCLUDED_DELTA_MESSAGES = 100
const HASH_PATTERN = /^[a-f0-9]{64}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const POLICY_REVISION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,255}$/

export interface EmailThreadTenantDiscoveryInput {
  readonly scanFloorAt: Date
  readonly limit: number
  /** `null`/omitted means all rule-origin tenants; an empty scope means no discovery. */
  readonly tenantIds?: readonly string[] | null
}

export type EmailThreadAdmissionPolicyIdentity = AtomicUnitSourceAdmissionPolicySnapshot

export type EmailThreadGenerationCompleteness =
  | { readonly state: 'complete' }
  | {
      readonly state: 'incomplete'
      readonly reason: 'message_ref_missing' | 'message_limit_exceeded'
    }

/**
 * One current canonical thread snapshot. The repository must derive it from exact source rows,
 * never from a summary, message counter, or provider aggregate.
 */
export interface EmailThreadDiscoverySnapshot {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly scopeKind: 'tenant' | 'workspace' | 'user' | 'user_workspace'
  readonly ownerUserId: string | null
  readonly threadObjectRefId: string | null
  readonly threadObjectId: string
  readonly sourceAccountId: string
  readonly providerThreadId: string
  readonly sourceVersion: string | null
  readonly observedAt: string | null
  readonly recordedAt: string
  readonly deleted: boolean
  readonly noAiUsage: boolean
  readonly cursorAt: Date
  readonly admissionPolicy: EmailThreadAdmissionPolicyIdentity
  /** Exact canonical order, with each member's current object-ref generation identity. */
  readonly orderedMessages: readonly EmailMessageGenerationMember[]
  readonly generationCompleteness: EmailThreadGenerationCompleteness
  /** Exact generation last recorded with a terminal processing outcome, if one exists. */
  readonly previousTerminalGeneration: EmailThreadGeneration | null
}

export interface EmailThreadSourceDiscoveryRepository {
  /**
   * Returns only tenants originating from current, enabled, include `email_thread` rules. The
   * optional scope must be applied in the same bounded query, before candidate or checkpoint work.
   */
  listCurrentEnabledIncludeRuleTenantIds(input: {
    readonly sourceFamily: 'email_thread'
    readonly tenantIds: readonly string[] | null
    readonly limit: number
  }): Promise<readonly string[]>

  /** Current keyset candidates ordered by `(cursorAt, threadObjectId)` ascending. */
  readCurrentThreadCandidates(input: {
    readonly tenantId: string
    readonly scanFloorAt: Date
    readonly cursorAt: Date | null
    readonly cursorSourceId: string | null
    readonly limit: number
  }): Promise<readonly EmailThreadDiscoverySnapshot[]>

  /** Re-reads the exact current generation immediately before trigger dispatch. */
  readCurrentThread(input: {
    readonly tenantId: string
    readonly threadObjectId: string
  }): Promise<EmailThreadDiscoverySnapshot | null>

  /** Reads the current enabled include policy identity for the exact tenant and source family. */
  readCurrentEnabledIncludePolicy(input: {
    readonly tenantId: string
    readonly sourceFamily: 'email_thread'
  }): Promise<EmailThreadAdmissionPolicyIdentity | null>
}

export interface EmailThreadAdmissionTriggerPort {
  dispatch(input: {
    readonly tenantId: string
    readonly sourceFamily: 'email_thread'
    readonly sourceObjectId: string
    readonly traceId?: string | null
  }): Promise<EmailSemanticSourceAdmissionTriggerResult>
}

export interface EmailThreadDiscoveryCandidate extends AtomicUnitSourceDiscoveryCandidate {
  readonly sourceGeneration: Extract<
    EmailSemanticSourceGeneration,
    { sourceFamily: 'email_thread' }
  > | null
  readonly threadGeneration: EmailThreadGeneration | null
  readonly delta: EmailThreadDelta | null
  readonly admissionPolicy: EmailThreadAdmissionPolicyIdentity
  /** Exact pre-registration fence that does not require fabricating an object_ref identity. */
  readonly discoveryFingerprint: string
  /** Exact current message object IDs included in this bounded delta, in canonical order. */
  readonly includedMessageObjectIds: readonly string[]
  readonly incompleteReason: 'message_ref_missing' | 'message_limit_exceeded' | null
}

/**
 * Registered email-thread discovery with no database, queue, model, or backfill owner.
 *
 * The injected repository owns canonical reads. This adapter validates exact generation identity,
 * builds bounded metadata, re-fences source and policy at dispatch, and delegates scheduling to the
 * shared email admission trigger. It never writes source rows, checkpoints, or Atomic Units.
 */
export class EmailThreadSemanticSourceAdapter implements AtomicUnitSourceDiscoveryAdapter<EmailThreadDiscoveryCandidate> {
  readonly sourceFamily = 'email_thread'
  readonly admissionPolicyRevision = EMAIL_THREAD_DISCOVERY_POLICY_REVISION
  readonly admissionPolicyHash = EMAIL_THREAD_DISCOVERY_POLICY_HASH
  readonly lookbackMs = EMAIL_THREAD_DISCOVERY_LOOKBACK_MS

  constructor(
    private readonly repository: EmailThreadSourceDiscoveryRepository,
    private readonly trigger: EmailThreadAdmissionTriggerPort
  ) {}

  async listTenantIds(input: EmailThreadTenantDiscoveryInput): Promise<readonly string[]> {
    requireFiniteDate(input.scanFloorAt, 'EMAIL_THREAD_DISCOVERY_SCAN_FLOOR_INVALID')
    const limit = boundedLimit(input.limit, MAX_DISCOVERY_TENANTS)
    const requestedScope = normalizeTenantScope(input.tenantIds)
    if (requestedScope?.length === 0) return []

    const discovered = await this.repository.listCurrentEnabledIncludeRuleTenantIds({
      sourceFamily: 'email_thread',
      tenantIds: requestedScope,
      limit,
    })
    const allowed = requestedScope === null ? null : new Set(requestedScope)
    return [...new Set(discovered)]
      .filter(
        (tenantId) => UUID_PATTERN.test(tenantId) && (allowed === null || allowed.has(tenantId))
      )
      .sort()
      .slice(0, limit)
  }

  async readCandidates(input: {
    tenantId: string
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
  }): Promise<readonly EmailThreadDiscoveryCandidate[]> {
    requireUuid(input.tenantId, 'EMAIL_THREAD_DISCOVERY_TENANT_INVALID')
    requireFiniteDate(input.scanFloorAt, 'EMAIL_THREAD_DISCOVERY_SCAN_FLOOR_INVALID')
    requireCursor(input.cursorAt, input.cursorSourceId)
    const limit = boundedLimit(input.limit, MAX_DISCOVERY_CANDIDATES)
    const currentPolicy = await this.repository.readCurrentEnabledIncludePolicy({
      tenantId: input.tenantId,
      sourceFamily: 'email_thread',
    })
    if (!currentPolicy) return []
    requirePolicy(currentPolicy)

    const rows = await this.repository.readCurrentThreadCandidates({
      tenantId: input.tenantId,
      scanFloorAt: input.scanFloorAt,
      cursorAt: input.cursorAt,
      cursorSourceId: input.cursorSourceId,
      limit,
    })
    if (rows.length > limit) throw new Error('EMAIL_THREAD_DISCOVERY_LIMIT_VIOLATION')

    const candidates = rows.map((row) => buildCandidate(row))
    let previous: { cursorAt: Date; sourceId: string } | null =
      input.cursorAt && input.cursorSourceId
        ? { cursorAt: input.cursorAt, sourceId: input.cursorSourceId }
        : null
    const seen = new Set<string>()
    for (const candidate of candidates) {
      if (candidate.tenantId !== input.tenantId) {
        throw new Error('EMAIL_THREAD_DISCOVERY_CROSS_TENANT')
      }
      if (
        candidate.cursorAt < input.scanFloorAt ||
        (previous && compareCursor(candidate, previous) <= 0)
      ) {
        throw new Error('EMAIL_THREAD_DISCOVERY_KEYSET_INVALID')
      }
      if (seen.has(candidate.sourceId)) throw new Error('EMAIL_THREAD_DISCOVERY_DUPLICATE_SOURCE')
      seen.add(candidate.sourceId)
      previous = candidate
    }
    return candidates
  }

  readAdmissionPolicy(input: {
    tenantId: string
  }): Promise<EmailThreadAdmissionPolicyIdentity | null> {
    return this.repository.readCurrentEnabledIncludePolicy({
      tenantId: input.tenantId,
      sourceFamily: 'email_thread',
    })
  }

  async dispatch(
    candidate: EmailThreadDiscoveryCandidate
  ): Promise<AtomicUnitSourceDiscoveryDispatch> {
    if (candidate.incompleteReason) {
      return failedDispatch(
        `EMAIL_THREAD_GENERATION_${candidate.incompleteReason.toUpperCase()}`
      )
    }
    try {
      const [currentPolicy, currentSnapshot] = await Promise.all([
        this.repository.readCurrentEnabledIncludePolicy({
          tenantId: candidate.tenantId,
          sourceFamily: 'email_thread',
        }),
        this.repository.readCurrentThread({
          tenantId: candidate.tenantId,
          threadObjectId: candidate.sourceId,
        }),
      ])
      if (!currentPolicy || !samePolicy(currentPolicy, candidate.admissionPolicy)) {
        return failedDispatch('EMAIL_THREAD_ADMISSION_POLICY_CHANGED')
      }
      if (!currentSnapshot) return failedDispatch('EMAIL_THREAD_SOURCE_MISSING')
      const current = buildCandidate(currentSnapshot)
      if (
        current.tenantId !== candidate.tenantId ||
        current.sourceId !== candidate.sourceId ||
        current.discoveryFingerprint !== candidate.discoveryFingerprint
      ) {
        return failedDispatch('EMAIL_THREAD_SOURCE_CHANGED')
      }

      const result = await this.trigger.dispatch({
        tenantId: candidate.tenantId,
        sourceFamily: 'email_thread',
        sourceObjectId: candidate.sourceId,
      })
      if (result.status === 'skipped' && result.reason === 'source_deleted') {
        return { status: 'skipped', idempotent: false, reason: 'EMAIL_THREAD_SOURCE_DELETED' }
      }
      if (
        result.status !== 'queued' ||
        result.policyRevision !== candidate.admissionPolicy.revision ||
        result.policyHash !== candidate.admissionPolicy.hash
      ) {
        if (result.status === 'failed' || result.status === 'skipped') {
          return failedDispatch(admissionFailureReason(result.reason))
        }
        return failedDispatch('EMAIL_THREAD_ADMISSION_POLICY_CHANGED')
      }
      return { status: 'queued', idempotent: result.idempotent === true }
    } catch {
      return failedDispatch('EMAIL_THREAD_DISPATCH_ERROR')
    }
  }
}

function buildCandidate(snapshot: EmailThreadDiscoverySnapshot): EmailThreadDiscoveryCandidate {
  requireUuid(snapshot.tenantId, 'EMAIL_THREAD_DISCOVERY_TENANT_INVALID')
  requireUuid(snapshot.threadObjectId, 'EMAIL_THREAD_DISCOVERY_THREAD_INVALID')
  if (snapshot.threadObjectRefId !== null) {
    requireUuid(snapshot.threadObjectRefId, 'EMAIL_THREAD_DISCOVERY_OBJECT_REF_INVALID')
  }
  requireFiniteDate(snapshot.cursorAt, 'EMAIL_THREAD_DISCOVERY_CURSOR_INVALID')
  requirePolicy(snapshot.admissionPolicy)
  if (snapshot.deleted || snapshot.noAiUsage) {
    throw new Error('EMAIL_THREAD_DISCOVERY_SOURCE_UNAVAILABLE')
  }

  const incompleteReason =
    snapshot.generationCompleteness.state === 'incomplete'
      ? snapshot.generationCompleteness.reason
      : null
  if (!incompleteReason && snapshot.orderedMessages.length === 0) {
    throw new Error('EMAIL_THREAD_DISCOVERY_SOURCE_UNAVAILABLE')
  }

  const threadGeneration =
    !incompleteReason && snapshot.threadObjectRefId && snapshot.sourceVersion
      ? deriveEmailThreadGeneration({
          tenantId: snapshot.tenantId,
          threadObjectRefId: snapshot.threadObjectRefId,
          threadObjectId: snapshot.threadObjectId,
          orderedMessages: snapshot.orderedMessages,
        })
      : null
  const sourceGeneration = threadGeneration
    ? (EmailSemanticSourceGenerationSchema.parse({
        schema: 'sara.email-semantic-source-generation.v1',
        tenantId: snapshot.tenantId,
        workspaceKey: snapshot.workspaceKey,
        scopeKind: snapshot.scopeKind,
        ownerUserId: snapshot.ownerUserId,
        objectRefId: snapshot.threadObjectRefId,
        sourceHash: threadGeneration.generationHash,
        sourceVersion: snapshot.sourceVersion,
        processingRevision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
        observedAt: snapshot.observedAt,
        recordedAt: snapshot.recordedAt,
        deleted: snapshot.deleted,
        noAiUsage: snapshot.noAiUsage,
        admissionPolicyHash: snapshot.admissionPolicy.hash,
        admissionPolicyRevision: snapshot.admissionPolicy.revision,
        processingOutcome: 'eligible_unprocessed',
        sourceFamily: 'email_thread',
        sourceObjectType: 'email_thread',
        sourceObjectId: snapshot.threadObjectId,
        sourceAccountId: snapshot.sourceAccountId,
        providerThreadId: snapshot.providerThreadId,
      }) as Extract<EmailSemanticSourceGeneration, { sourceFamily: 'email_thread' }>)
    : null
  const previous = threadGeneration
    ? validatePreviousGeneration(snapshot.previousTerminalGeneration, threadGeneration)
    : null
  const changedMessages = threadGeneration ? changedMessagesSince(previous, threadGeneration) : []
  const included = changedMessages.slice(0, MAX_INCLUDED_DELTA_MESSAGES)
  const continuation =
    changedMessages.length > included.length
      ? deltaContinuation(sourceGeneration!, snapshot.cursorAt, included.at(-1)!.messageObjectId)
      : null
  const delta = threadGeneration
    ? EmailThreadDeltaSchema.parse({
        schema: EMAIL_THREAD_DELTA_SCHEMA,
        previousGenerationHash: previous?.generationHash ?? null,
        currentGeneration: threadGeneration,
        changedMessages: included,
        continuation,
      })
    : null
  return {
    tenantId: snapshot.tenantId,
    sourceId: snapshot.threadObjectId,
    cursorAt: snapshot.cursorAt,
    sourceGeneration,
    threadGeneration,
    delta,
    admissionPolicy: snapshot.admissionPolicy,
    discoveryFingerprint: deriveThreadDiscoveryFingerprint(snapshot),
    includedMessageObjectIds: Object.freeze(included.map((message) => message.messageObjectId)),
    incompleteReason,
  }
}

function validatePreviousGeneration(
  previous: EmailThreadGeneration | null,
  current: EmailThreadGeneration
): EmailThreadGeneration | null {
  if (!previous) return null
  const parsed = EmailThreadGenerationSchema.parse(previous)
  if (
    parsed.tenantId !== current.tenantId ||
    parsed.threadObjectRefId !== current.threadObjectRefId ||
    parsed.threadObjectId !== current.threadObjectId ||
    parsed.independenceGroupId !== current.independenceGroupId
  ) {
    throw new Error('EMAIL_THREAD_DISCOVERY_PREVIOUS_GENERATION_INVALID')
  }
  return parsed
}

function changedMessagesSince(
  previous: EmailThreadGeneration | null,
  current: EmailThreadGeneration
): EmailMessageGenerationMember[] {
  if (!previous) return [...current.orderedMessages]
  const previousByRef = new Map(
    previous.orderedMessages.map((message) => [message.messageObjectRefId, message])
  )
  const changed = current.orderedMessages.filter((message) => {
    const before = previousByRef.get(message.messageObjectRefId)
    return !before || canonicalJson(before) !== canonicalJson(message)
  })
  // Reordering or removal changes the thread generation even if every remaining message identity
  // is unchanged. Include the exact current generation in that case so downstream evidence stays
  // message-level and the delta never degrades to a summary/counter.
  return changed.length > 0 ? changed : [...current.orderedMessages]
}

function deltaContinuation(
  generation: Extract<EmailSemanticSourceGeneration, { sourceFamily: 'email_thread' }>,
  cursorAt: Date,
  lastIncludedMessageObjectId: string
): EmailSourceContinuation {
  return EmailSourceContinuationSchema.parse({
    schema: EMAIL_SOURCE_CONTINUATION_SCHEMA,
    tenantId: generation.tenantId,
    sourceFamily: 'email_thread',
    admissionPolicyRevision: generation.admissionPolicyRevision,
    admissionPolicyHash: generation.admissionPolicyHash,
    processingRevision: generation.processingRevision,
    cursor: {
      observedAt: cursorAt.toISOString(),
      sourceObjectId: lastIncludedMessageObjectId,
    },
    limit: MAX_INCLUDED_DELTA_MESSAGES,
  })
}

function normalizeTenantScope(
  tenantIds: readonly string[] | null | undefined
): readonly string[] | null {
  if (tenantIds == null) return null
  const normalized = [...new Set(tenantIds)]
  if (normalized.some((tenantId) => !UUID_PATTERN.test(tenantId))) {
    throw new Error('EMAIL_THREAD_DISCOVERY_TENANT_SCOPE_INVALID')
  }
  return normalized.sort()
}

function requirePolicy(policy: EmailThreadAdmissionPolicyIdentity): void {
  if (!POLICY_REVISION_PATTERN.test(policy.revision) || !HASH_PATTERN.test(policy.hash)) {
    throw new Error('EMAIL_THREAD_DISCOVERY_POLICY_INVALID')
  }
}

function deriveThreadDiscoveryFingerprint(snapshot: EmailThreadDiscoverySnapshot): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        tenantId: snapshot.tenantId,
        threadObjectId: snapshot.threadObjectId,
        threadObjectRefId: snapshot.threadObjectRefId,
        sourceAccountId: snapshot.sourceAccountId,
        providerThreadId: snapshot.providerThreadId,
        sourceVersion: snapshot.sourceVersion,
        observedAt: snapshot.observedAt,
        recordedAt: snapshot.recordedAt,
        deleted: snapshot.deleted,
        noAiUsage: snapshot.noAiUsage,
        admissionPolicy: snapshot.admissionPolicy,
        orderedMessages: snapshot.orderedMessages,
        generationCompleteness: snapshot.generationCompleteness,
        previousTerminalGeneration: snapshot.previousTerminalGeneration,
      })
    )
    .digest('hex')
}

function samePolicy(
  left: EmailThreadAdmissionPolicyIdentity,
  right: EmailThreadAdmissionPolicyIdentity
): boolean {
  return left.revision === right.revision && left.hash === right.hash
}

function requireCursor(cursorAt: Date | null, cursorSourceId: string | null): void {
  if ((cursorAt === null) !== (cursorSourceId === null)) {
    throw new Error('EMAIL_THREAD_DISCOVERY_CURSOR_INVALID')
  }
  if (cursorAt) requireFiniteDate(cursorAt, 'EMAIL_THREAD_DISCOVERY_CURSOR_INVALID')
  if (cursorSourceId) requireUuid(cursorSourceId, 'EMAIL_THREAD_DISCOVERY_CURSOR_INVALID')
}

function compareCursor(
  left: { cursorAt: Date; sourceId: string },
  right: { cursorAt: Date; sourceId: string }
): number {
  const time = left.cursorAt.getTime() - right.cursorAt.getTime()
  return time === 0 ? left.sourceId.localeCompare(right.sourceId) : time
}

function boundedLimit(value: number, maximum: number): number {
  if (!Number.isSafeInteger(value)) throw new Error('EMAIL_THREAD_DISCOVERY_LIMIT_INVALID')
  return Math.max(1, Math.min(value, maximum))
}

function requireFiniteDate(value: Date, code: string): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error(code)
}

function requireUuid(value: string, code: string): void {
  if (!UUID_PATTERN.test(value)) throw new Error(code)
}

function admissionFailureReason(reason: string): string {
  return `EMAIL_THREAD_ADMISSION_${reason.toUpperCase()}`
}

function failedDispatch(reason: string): AtomicUnitSourceDiscoveryDispatch {
  return { status: 'failed', idempotent: false, reason }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}
