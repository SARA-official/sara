import { semanticSourceDataCode, semanticSourceInfrastructureCode } from '../admission/SemanticSourceFailure'
import type {
  AtomicUnitSourceAdmissionPolicySnapshot,
  AtomicUnitSourceDiscoveryAdapter,
  AtomicUnitSourceDiscoveryDispatch,
} from '../../atomic-units/AtomicUnitSourceDiscoveryAdapter'
import type {
  EmailAttachmentDiscoveryCandidate,
  EmailAttachmentDiscoveryScope,
  EmailAttachmentIncludeRuleScope,
  EmailAttachmentPolicySnapshot,
  EmailAttachmentPreparedAssetReadinessPort,
  EmailAttachmentSemanticSourceRepositoryPort,
  EmailAttachmentSemanticSourceTriggerPort,
} from './EmailAttachmentSemanticSourceContracts'
import { EmailAttachmentSemanticSourceAdapterError } from './EmailAttachmentSemanticSourceContracts'
import type { EmailSemanticSourceAdmissionTriggerResult } from './EmailSemanticSourceAdmissionTrigger'
import {
  EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_HASH,
  EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_REVISION,
  assertDate,
  assertUuid,
  bounded,
  comparePosition,
  eligibleRules,
  fail,
  intersectScopes,
  matchesDiscoveryScope,
  matchesIncludeRule,
  normalizeScope,
  normalizedUuidSet,
  sameCurrent,
  type NormalizedDiscoveryScope,
  validateCandidate,
  validateSource,
} from './EmailAttachmentSemanticSourceIdentity'
import {
  isCompleteCanonicalAssetChain,
  resolveEmailAttachmentPreparation,
} from './EmailAttachmentSemanticSourcePreparation'

export * from './EmailAttachmentSemanticSourceContracts'
export {
  EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_HASH,
  EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_REVISION,
  deriveEmailAttachmentSemanticSourceHash,
} from './EmailAttachmentSemanticSourceIdentity'

const EMAIL_ATTACHMENT_DISCOVERY_LOOKBACK_MS = 30 * 60 * 1_000
const MAX_DISCOVERY_TENANTS = 25
const MAX_DISCOVERY_CANDIDATES = 101

/**
 * Discovers independent email-attachment sources without owning provider reads, persistence, OCR,
 * or materialization. Raw attachment content is intentionally absent from every contract here.
 */
export class EmailAttachmentSemanticSourceAdapter implements AtomicUnitSourceDiscoveryAdapter<EmailAttachmentDiscoveryCandidate> {
  readonly sourceFamily = 'email_attachment'
  readonly admissionPolicyRevision = EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_REVISION
  readonly admissionPolicyHash = EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_HASH
  readonly lookbackMs = EMAIL_ATTACHMENT_DISCOVERY_LOOKBACK_MS
  // No backfillHorizonMs: activation must never imply a historical attachment sweep.

  private readonly scope: NormalizedDiscoveryScope

  constructor(
    private readonly repository: EmailAttachmentSemanticSourceRepositoryPort,
    private readonly trigger: EmailAttachmentSemanticSourceTriggerPort,
    private readonly readiness: EmailAttachmentPreparedAssetReadinessPort,
    private readonly options: { readonly scope?: EmailAttachmentDiscoveryScope; readonly ensureParentMessage?: (tenantId: string, messageId: string) => Promise<void>; readonly unavailableReason?: (tenantId: string, versionId: string) => Promise<string | null> } = {}
  ) {
    this.scope = normalizeScope(options.scope)
  }

  async listTenantIds(input: {
    scanFloorAt: Date
    limit: number
    tenantIds?: readonly string[] | null
  }): Promise<readonly string[]> {
    assertDate(input.scanFloorAt, 'EMAIL_ATTACHMENT_POLICY_INVALID')
    const limit = bounded(input.limit, MAX_DISCOVERY_TENANTS)
    const requested = normalizedUuidSet(input.tenantIds ?? undefined)
    if (requested?.size === 0) return []
    const scopedTenantIds = intersectScopes(this.scope.tenantIds, requested)
    if (scopedTenantIds?.size === 0) return []
    const snapshots = await this.repository.listCurrentPolicySnapshots({
      sourceFamily: 'email_attachment',
      currentOnly: true,
      enabledOnly: true,
      admissionAction: 'include',
      attachmentInclusion: 'not_disabled',
      tenantIds: scopedTenantIds ? [...scopedTenantIds].sort() : null,
      limit,
    })
    const tenantIds = new Set<string>()
    for (const snapshot of snapshots) {
      const rules = eligibleRules(snapshot, this.scope)
      if (rules.length === 0) continue
      tenantIds.add(snapshot.tenantId)
    }
    return [...tenantIds].sort().slice(0, limit)
  }

  async readCandidates(input: {
    tenantId: string
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
  }): Promise<readonly EmailAttachmentDiscoveryCandidate[]> {
    assertUuid(input.tenantId, 'EMAIL_ATTACHMENT_POLICY_INVALID')
    assertDate(input.scanFloorAt, 'EMAIL_ATTACHMENT_POLICY_INVALID')
    if (input.cursorAt) assertDate(input.cursorAt, 'EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID')
    if ((input.cursorAt === null) !== (input.cursorSourceId === null)) {
      fail('EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID')
    }
    if (input.cursorSourceId)
      assertUuid(input.cursorSourceId, 'EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID')
    if (this.scope.tenantIds && !this.scope.tenantIds.has(input.tenantId)) return []

    const eligiblePolicy = await this.readExactCurrentEligiblePolicy(input.tenantId)
    if (!eligiblePolicy) return []
    const { snapshot, rules } = eligiblePolicy

    const limit = bounded(input.limit, MAX_DISCOVERY_CANDIDATES)
    const records = await this.repository.readCandidates({
      tenantId: input.tenantId,
      scanFloorAt: input.scanFloorAt,
      cursorAt: input.cursorAt,
      cursorSourceId: input.cursorSourceId,
      limit,
      policyRevision: snapshot.policyRevision,
      policyHash: snapshot.policyHash,
      eligibleRules: rules,
    })
    if (records.length > limit) fail('EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID')

    const candidates: EmailAttachmentDiscoveryCandidate[] = []
    let previous: { cursorAt: Date; sourceId: string } | null = null
    for (const source of records) {
      assertDate(source.cursorAt, 'EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID')
      assertUuid(source.sourceObjectId, 'EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID')
      const position = { cursorAt: source.cursorAt, sourceId: source.sourceObjectId }
      if (
        source.cursorAt < input.scanFloorAt ||
        (input.cursorAt &&
          comparePosition(position, {
            cursorAt: input.cursorAt,
            sourceId: input.cursorSourceId!,
          }) <= 0) ||
        (previous && comparePosition(position, previous) <= 0)
      ) {
        fail('EMAIL_ATTACHMENT_SOURCE_ORDER_INVALID')
      }
      previous = position
      // Ordering/tenant identity comes from the SQL keyset even if this row cannot be mapped.
      if (source.tenantId !== input.tenantId) fail('EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH')
      if ('skipReason' in source) {
        candidates.push({ tenantId: source.tenantId, sourceId: source.sourceObjectId,
          cursorAt: source.cursorAt, policy: snapshot, skipReason: source.skipReason })
        continue
      }
      try { validateSource(source) }
      catch (error) {
        if (!(error instanceof EmailAttachmentSemanticSourceAdapterError)) throw error
        candidates.push({ tenantId: source.tenantId, sourceId: source.sourceObjectId,
          cursorAt: source.cursorAt, policy: snapshot, skipReason: error.code })
        continue
      }
      if (source.tenantId !== input.tenantId || !matchesDiscoveryScope(source, this.scope)) {
        fail('EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH')
      }
      if (!rules.some((rule) => matchesIncludeRule(rule, source))) {
        fail('EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH')
      }
      candidates.push({
        tenantId: source.tenantId,
        sourceId: source.sourceObjectId,
        cursorAt: source.cursorAt,
        source, sourceHash: source.sourceHash,
        sourceVersion: source.objectRef ? String(source.objectRef.sourceVersion) : null,
        policy: snapshot,
      })
    }
    return candidates
  }

  /**
   * Rechecks the exact tenant's current include-rule intersection for direct/scoped recovery.
   * `AtomicUnitSourceDiscoveryService` may receive explicit tenant ids and bypass `listTenantIds`,
   * so this fence must run before the repository can read any attachment or asset source state.
   */
  private async readExactCurrentEligiblePolicy(tenantId: string): Promise<
    | {
        readonly snapshot: EmailAttachmentPolicySnapshot
        readonly rules: readonly EmailAttachmentIncludeRuleScope[]
      }
    | undefined
  > {
    const snapshots = await this.repository.listCurrentPolicySnapshots({
      sourceFamily: 'email_attachment',
      currentOnly: true,
      enabledOnly: true,
      admissionAction: 'include',
      attachmentInclusion: 'not_disabled',
      tenantIds: [tenantId],
      limit: 1,
    })
    if (snapshots.length > 1) fail('EMAIL_ATTACHMENT_POLICY_INVALID')
    const snapshot = snapshots[0]
    if (!snapshot) return undefined
    if (snapshot.tenantId !== tenantId) fail('EMAIL_ATTACHMENT_POLICY_INVALID')
    const rules = eligibleRules(snapshot, this.scope)
    return rules.length === 0 ? undefined : { snapshot, rules }
  }

  async readAdmissionPolicy(input: {
    tenantId: string
  }): Promise<AtomicUnitSourceAdmissionPolicySnapshot | null> {
    const current = await this.readExactCurrentEligiblePolicy(input.tenantId)
    if (!current) return null
    const starts = current.rules.flatMap((rule) =>
      rule.historyStartAt === null ? [] : [new Date(rule.historyStartAt)]
    )
    const ends = current.rules.flatMap((rule) =>
      rule.historyEndAt === null ? [] : [new Date(rule.historyEndAt)]
    )
    return {
      revision: current.snapshot.policyRevision,
      hash: current.snapshot.policyHash,
      historyStartAt:
        starts.length === 0
          ? null
          : new Date(Math.min(...starts.map((instant) => instant.getTime()))),
      historyEndAt:
        ends.length === 0 ? null : new Date(Math.max(...ends.map((instant) => instant.getTime()))),
      unboundedHistory: current.rules.some((rule) => rule.historyStartAt === null),
    }
  }

  async dispatch(
    candidate: EmailAttachmentDiscoveryCandidate
  ): Promise<AtomicUnitSourceDiscoveryDispatch> {
    try {
      if ('skipReason' in candidate) return { status: 'skipped', idempotent: false, reason: candidate.skipReason }
      validateCandidate(candidate, this.scope)
      if (candidate.source.sourceAvailability.state === 'incomplete' &&
          candidate.source.sourceAvailability.reason === 'parent_message_ref_missing' && this.options.ensureParentMessage) {
        await this.options.ensureParentMessage(candidate.tenantId, candidate.source.parentMessage.messageObjectId)
        const current = await this.repository.readCurrent({ tenantId: candidate.tenantId, sourceObjectId: candidate.sourceId })
        if (current && current.policy.policyHash === candidate.policy.policyHash &&
            current.source.cursorAt.getTime() === candidate.cursorAt.getTime() &&
            (current.source.sourceAvailability.state === 'complete' ||
              current.source.sourceAvailability.reason !== 'parent_message_ref_missing')) {
          return this.dispatch({ ...candidate, source: current.source })
        }
      }
      // A canonical attachment row without a file is metadata, not failed extraction.
      // Re-read before advancing: a concurrently attached file must be processed normally.
      if (candidate.source.sourceAvailability.state === 'incomplete' &&
          candidate.source.sourceAvailability.reason === 'asset_link_missing') {
        const current = await this.repository.readCurrent({
          tenantId: candidate.tenantId, sourceObjectId: candidate.sourceId,
        })
        if (!sameCurrent(candidate, current, this.scope)) {
          return { status: 'skipped', idempotent: false, reason: 'SOURCE_STATE_CHANGED' }
        }
        return { status: 'skipped', idempotent: false, reason: 'EMAIL_ATTACHMENT_ASSET_LINK_MISSING' }
      }
      if (candidate.source.sourceAvailability.state === 'incomplete') {
        return { status: 'skipped', idempotent: false,
          reason: `EMAIL_ATTACHMENT_${candidate.source.sourceAvailability.reason.toUpperCase()}` }
      }
      if (!isCompleteCanonicalAssetChain(candidate.source.assetChain)) {
        return { status: 'skipped', idempotent: false, reason: 'EMAIL_ATTACHMENT_TEXT_CHAIN_INCOMPLETE' }
      }
      const before = await this.repository.readCurrent({
        tenantId: candidate.tenantId,
        sourceObjectId: candidate.sourceId,
      })
      if (!sameCurrent(candidate, before, this.scope)) {
        return { status: 'skipped', idempotent: false, reason: 'SOURCE_STATE_CHANGED' }
      }

      if (this.options.unavailableReason && candidate.source.assetChain.state === 'available') {
        const reason = await this.options.unavailableReason(candidate.tenantId, candidate.source.assetChain.assetVersionId)
        if (reason) return { status: 'skipped', idempotent: false, reason }
      }
      const preparation = await resolveEmailAttachmentPreparation(candidate.source, this.readiness)

      const after = await this.repository.readCurrent({
        tenantId: candidate.tenantId,
        sourceObjectId: candidate.sourceId,
      })
      if (!sameCurrent(candidate, after, this.scope)) {
        return { status: 'skipped', idempotent: false, reason: 'SOURCE_STATE_CHANGED' }
      }

      const result = await this.trigger.dispatch({
        tenantId: candidate.tenantId,
        sourceFamily: 'email_attachment',
        sourceObjectId: candidate.sourceId,
        preparation,
      })
      return mapTriggerResult(candidate.policy, result)
    } catch (error) {
      const dataCode = semanticSourceDataCode(error) ??
        (error instanceof EmailAttachmentSemanticSourceAdapterError ? error.code : null)
      if (dataCode) return { status: 'skipped', idempotent: false, reason: dataCode }
      return failedDispatch(semanticSourceInfrastructureCode(error)
        ? 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' : 'SOURCE_SYSTEM_FAILURE')
    }
  }
}

function mapTriggerResult(
  policy: EmailAttachmentPolicySnapshot,
  result: EmailSemanticSourceAdmissionTriggerResult
): AtomicUnitSourceDiscoveryDispatch {
  if (result.status === 'queued') {
    if (
      result.policyRevision !== policy.policyRevision ||
      result.policyHash !== policy.policyHash
    ) {
      return failedDispatch('EMAIL_ATTACHMENT_ADMISSION_POLICY_CHANGED')
    }
    return { status: 'queued', idempotent: result.idempotent }
  }
  if (result.status === 'skipped') {
    if (result.reason === 'source_already_scheduled') {
      return { status: 'skipped', idempotent: true }
    }
    if (result.reason === 'source_deleted') {
      return { status: 'skipped', idempotent: false, reason: 'EMAIL_ATTACHMENT_SOURCE_DELETED' }
    }
    if (result.reason === 'policy_denied') return { status: 'skipped', idempotent: false, reason: 'SOURCE_POLICY_BLOCKED' }
    return { status: 'skipped', idempotent: false, reason: admissionFailureReason(result.reason) }
  }
  return result.reason === 'source_or_policy_drift'
    ? { status: 'skipped', idempotent: false, reason: 'SOURCE_STATE_CHANGED' }
    : failedDispatch(result.failureKind === 'infrastructure' ? 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' : 'SOURCE_SYSTEM_FAILURE')
}

function admissionFailureReason(reason: string): string {
  return `EMAIL_ATTACHMENT_ADMISSION_${reason.toUpperCase()}`
}

function failedDispatch(reason: string): AtomicUnitSourceDiscoveryDispatch {
  return { status: 'failed', idempotent: false, reason }
}
