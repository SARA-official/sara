import { createHash } from 'node:crypto'

import type {
  EmailAttachmentAssetChain,
  EmailAttachmentDiscoveryCandidate,
  EmailAttachmentDiscoveryScope,
  EmailAttachmentEvidenceLocator,
  EmailAttachmentIncludeRuleScope,
  EmailAttachmentPolicySnapshot,
  EmailAttachmentSemanticSourceAdapterErrorCode,
  EmailAttachmentSemanticSourceRecord,
} from './EmailAttachmentSemanticSourceContracts'
import { EmailAttachmentSemanticSourceAdapterError } from './EmailAttachmentSemanticSourceContracts'

const TENANT_WIDE_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
const HASH_PATTERN = /^[a-f0-9]{64}$/
const REVISION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,255}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_REVISION =
  'email-attachment-discovery.v1' as const
export const EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_HASH = createHash('sha256')
  .update(
    JSON.stringify({
      schema: 'sara.email-attachment-source-discovery-policy.v1',
      source_family: 'email_attachment',
      revision: EMAIL_ATTACHMENT_SOURCE_ADMISSION_POLICY_REVISION,
      backfill: false,
      preparation_owner: 'prepared-asset-readiness.v1',
    })
  )
  .digest('hex')

export function deriveEmailAttachmentSemanticSourceHash(input: {
  readonly tenantId: string
  readonly sourceObjectId: string
  readonly sourceProvider: string
  readonly providerAttachmentId: string
  readonly attachmentChecksum: string | null
  readonly attachmentVersion: number
  readonly sourceAccountId: string
  readonly parentMessageObjectId: string
  readonly assetChain: EmailAttachmentAssetChain
}): string {
  const asset =
    input.assetChain.state === 'available'
      ? {
          state: input.assetChain.state,
          asset_id: input.assetChain.assetId,
          asset_version_id: input.assetChain.assetVersionId,
          asset_version_number: input.assetChain.assetVersionNumber,
          asset_version_checksum: input.assetChain.assetVersionChecksum,
          asset_version_text_hash: input.assetChain.assetVersionTextHash,
          extracted_text_source: input.assetChain.extractedTextSource,
        }
      : {
          state: input.assetChain.state,
          reason: input.assetChain.reason,
          asset_id: null,
          asset_version_id: null,
          asset_version_number: null,
          asset_version_checksum: null,
          asset_version_text_hash: null,
          extracted_text_source: null,
        }
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'sara.email-attachment-semantic-source-hash.v1',
        tenant_id: input.tenantId,
        source_object_id: input.sourceObjectId,
        source_provider: input.sourceProvider.trim().toLowerCase(),
        provider_attachment_id: input.providerAttachmentId,
        attachment_checksum: input.attachmentChecksum,
        attachment_version: input.attachmentVersion,
        source_account_id: input.sourceAccountId,
        parent_message_object_id: input.parentMessageObjectId,
        asset,
      })
    )
    .digest('hex')
}

export type NormalizedDiscoveryScope = {
  readonly tenantIds: ReadonlySet<string> | null
  readonly sourceAccountIds: ReadonlySet<string> | null
  readonly externalContainerIds: ReadonlySet<string> | null
  readonly sourceObjectRefIds: ReadonlySet<string> | null
}

export function normalizeScope(
  scope: EmailAttachmentDiscoveryScope | undefined
): NormalizedDiscoveryScope {
  return {
    tenantIds: normalizedUuidSet(scope?.tenantIds),
    sourceAccountIds: normalizedUuidSet(scope?.sourceAccountIds),
    externalContainerIds: normalizedUuidSet(scope?.externalContainerIds),
    sourceObjectRefIds: normalizedUuidSet(scope?.sourceObjectRefIds),
  }
}

export function normalizedUuidSet(
  values: readonly string[] | null | undefined
): ReadonlySet<string> | null {
  if (values == null) return null
  const result = new Set<string>()
  for (const value of values) {
    assertUuid(value, 'EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH')
    result.add(value.toLowerCase())
  }
  return result
}

export function eligibleRules(
  snapshot: EmailAttachmentPolicySnapshot,
  scope: NormalizedDiscoveryScope
): EmailAttachmentIncludeRuleScope[] {
  validatePolicySnapshot(snapshot)
  if (scope.tenantIds && !scope.tenantIds.has(snapshot.tenantId)) return []
  return snapshot.rules.filter(
    (rule) =>
      rule.isCurrent &&
      rule.sourceFamily === 'email_attachment' &&
      rule.enabled &&
      rule.admissionAction === 'include' &&
      rule.includeAttachments !== false &&
      intersectsOptionalScope(rule.sourceAccountId, scope.sourceAccountIds) &&
      intersectsOptionalScope(rule.externalContainerId, scope.externalContainerIds) &&
      intersectsOptionalScope(rule.sourceObjectRefId, scope.sourceObjectRefIds)
  )
}

function validatePolicySnapshot(snapshot: EmailAttachmentPolicySnapshot): void {
  assertUuid(snapshot.tenantId, 'EMAIL_ATTACHMENT_POLICY_INVALID')
  if (
    !REVISION_PATTERN.test(snapshot.policyRevision) ||
    !HASH_PATTERN.test(snapshot.policyHash) ||
    snapshot.rules.length === 0
  ) {
    fail('EMAIL_ATTACHMENT_POLICY_INVALID')
  }
  for (const rule of snapshot.rules) {
    assertUuid(rule.ruleId, 'EMAIL_ATTACHMENT_POLICY_INVALID')
    if (rule.sourceObjectRefId)
      assertUuid(rule.sourceObjectRefId, 'EMAIL_ATTACHMENT_POLICY_INVALID')
    if (rule.sourceAccountId) assertUuid(rule.sourceAccountId, 'EMAIL_ATTACHMENT_POLICY_INVALID')
    if (rule.externalContainerId)
      assertUuid(rule.externalContainerId, 'EMAIL_ATTACHMENT_POLICY_INVALID')
    if (
      (rule.partyRole === 'any') !==
      (rule.partyMatchType === null && rule.partyMatchValueNorm === null)
    ) {
      fail('EMAIL_ATTACHMENT_POLICY_INVALID')
    }
    if (rule.partyMatchType && !rule.partyMatchValueNorm) fail('EMAIL_ATTACHMENT_POLICY_INVALID')
    if (
      (rule.historyStartAt && !Number.isFinite(Date.parse(rule.historyStartAt))) ||
      (rule.historyEndAt && !Number.isFinite(Date.parse(rule.historyEndAt))) ||
      (rule.historyStartAt &&
        rule.historyEndAt &&
        Date.parse(rule.historyStartAt) > Date.parse(rule.historyEndAt)) ||
      (rule.maxAttachmentBytes !== null &&
        (!Number.isSafeInteger(rule.maxAttachmentBytes) || rule.maxAttachmentBytes < 1))
    ) {
      fail('EMAIL_ATTACHMENT_POLICY_INVALID')
    }
  }
}

function intersectsOptionalScope(
  ruleValue: string | null,
  allowed: ReadonlySet<string> | null
): boolean {
  return allowed === null || ruleValue === null || allowed.has(ruleValue)
}

export function matchesDiscoveryScope(
  source: EmailAttachmentSemanticSourceRecord,
  scope: NormalizedDiscoveryScope
): boolean {
  return (
    (!scope.tenantIds || scope.tenantIds.has(source.tenantId)) &&
    (!scope.sourceAccountIds || scope.sourceAccountIds.has(source.sourceAccountId)) &&
    (!scope.externalContainerIds ||
      source.parentMessage.externalContainerIds.some((id) =>
        scope.externalContainerIds!.has(id)
      )) &&
    (!scope.sourceObjectRefIds ||
      (source.objectRef !== null && scope.sourceObjectRefIds.has(source.objectRef.id)))
  )
}

export function matchesIncludeRule(
  rule: EmailAttachmentIncludeRuleScope,
  source: EmailAttachmentSemanticSourceRecord
): boolean {
  if (rule.sourceObjectRefId && source.objectRef?.id !== rule.sourceObjectRefId) return false
  if (rule.sourceAccountId && source.sourceAccountId !== rule.sourceAccountId) return false
  if (
    rule.externalContainerId &&
    !source.parentMessage.externalContainerIds.includes(rule.externalContainerId)
  )
    return false
  if (rule.direction !== 'any' && source.parentMessage.direction !== rule.direction) return false
  const occurredAt = source.parentMessage.occurredAt.getTime()
  if (rule.historyStartAt && occurredAt < Date.parse(rule.historyStartAt)) return false
  if (rule.historyEndAt && occurredAt > Date.parse(rule.historyEndAt)) return false
  if (rule.attachmentMimeAllowlist && !rule.attachmentMimeAllowlist.includes(source.mime))
    return false
  if (rule.maxAttachmentBytes !== null && source.byteSize > rule.maxAttachmentBytes) return false
  if (rule.partyRole === 'any') return true
  return source.parentMessage.parties.some((party) => {
    if (party.role !== rule.partyRole) return false
    if (rule.partyMatchType === 'exact_email') return party.emailNorm === rule.partyMatchValueNorm
    if (rule.partyMatchType === 'domain') {
      return (
        party.emailNorm.slice(party.emailNorm.lastIndexOf('@') + 1) === rule.partyMatchValueNorm
      )
    }
    return false
  })
}

export function validateCandidate(
  candidate: EmailAttachmentDiscoveryCandidate,
  scope: NormalizedDiscoveryScope
): void {
  validatePolicySnapshot(candidate.policy)
  if (!('source' in candidate)) return
  validateSource(candidate.source)
  if (
    candidate.tenantId !== candidate.source.tenantId ||
    candidate.sourceId !== candidate.source.sourceObjectId ||
    candidate.cursorAt.getTime() !== candidate.source.cursorAt.getTime() ||
    candidate.policy.tenantId !== candidate.tenantId ||
    !matchesDiscoveryScope(candidate.source, scope) ||
    !eligibleRules(candidate.policy, scope).some((rule) =>
      matchesIncludeRule(rule, candidate.source)
    )
  ) {
    fail('EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH')
  }
}

export function validateSource(source: EmailAttachmentSemanticSourceRecord): void {
  assertUuid(source.tenantId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  assertUuid(source.sourceObjectId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  assertUuid(source.sourceAccountId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  if (source.workspaceKey !== TENANT_WIDE_WORKSPACE_KEY) {
    assertUuid(source.workspaceKey, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  assertDate(source.cursorAt, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  if (
    !source.sourceProvider.trim() ||
    source.mime !== source.mime.trim().toLowerCase() ||
    !source.mime ||
    !Number.isSafeInteger(source.byteSize) ||
    source.byteSize < 0 ||
    source.noAiUsage ||
    source.deletedAt !== null ||
    !['eligible_unprocessed', 'stale_reprocess_required', 'failed_terminal'].includes(
      source.processingOutcome
    )
  ) {
    fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  if ((source.scopeKind === 'tenant') !== (source.ownerUserId === null)) {
    fail('EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH')
  }
  if (source.ownerUserId) assertUuid(source.ownerUserId, 'EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH')
  validateParent(source)
  validateAssetChain(source)
  validateObjectRef(source)
  validateLocators(source)
  if (source.sourceAvailability.state === 'incomplete') {
    if (
      source.providerAttachmentId !== null ||
      source.attachmentChecksum !== null ||
      source.attachmentVersion !== null ||
      source.sourceHash !== null ||
      source.objectRef !== null ||
      source.processingOutcome !== 'failed_terminal'
    ) {
      fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
    }
    return
  }
  if (
    !source.providerAttachmentId?.trim() ||
    (source.attachmentChecksum !== null && !HASH_PATTERN.test(source.attachmentChecksum)) ||
    source.assetChain.state !== 'available' ||
    source.assetChain.assetVersionTextHash === null ||
    !HASH_PATTERN.test(source.assetChain.assetVersionTextHash) ||
    source.assetChain.extractedTextSource === null ||
    !Number.isSafeInteger(source.attachmentVersion) ||
    source.attachmentVersion === null ||
    source.attachmentVersion < 1 ||
    source.sourceHash === null ||
    !['eligible_unprocessed', 'stale_reprocess_required'].includes(source.processingOutcome)
  ) {
    fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  const expectedHash = deriveEmailAttachmentSemanticSourceHash({
    tenantId: source.tenantId,
    sourceObjectId: source.sourceObjectId,
    sourceProvider: source.sourceProvider,
    providerAttachmentId: source.providerAttachmentId,
    attachmentChecksum: source.attachmentChecksum,
    attachmentVersion: source.attachmentVersion,
    sourceAccountId: source.sourceAccountId,
    parentMessageObjectId: source.parentMessage.messageObjectId,
    assetChain: source.assetChain,
  })
  if (source.sourceHash !== expectedHash) fail('EMAIL_ATTACHMENT_SOURCE_HASH_MISMATCH')
}

function validateParent(source: EmailAttachmentSemanticSourceRecord): void {
  const parent = source.parentMessage
  assertUuid(parent.tenantId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  assertUuid(parent.messageObjectId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  if (parent.messageObjectRefId !== null) {
    assertUuid(parent.messageObjectRefId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  assertUuid(parent.sourceAccountId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  assertDate(parent.occurredAt, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  if (
    parent.tenantId !== source.tenantId ||
    parent.sourceAccountId !== source.sourceAccountId ||
    parent.noAiUsage ||
    parent.deletedAt !== null ||
    new Set(parent.externalContainerIds).size !== parent.externalContainerIds.length ||
    parent.parties.length === 0
  ) {
    fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
  for (const id of parent.externalContainerIds) assertUuid(id, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  for (const party of parent.parties) {
    const normalized = party.emailNorm.trim().toLowerCase()
    if (normalized !== party.emailNorm || !normalized.includes('@')) {
      fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
    }
  }
}

function validateAssetChain(source: EmailAttachmentSemanticSourceRecord): void {
  if (source.assetChain.state === 'unavailable') {
    if (source.evidenceLocators.length > 0 || source.layoutTableState !== 'unavailable') {
      fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
    }
    return
  }
  const chain = source.assetChain
  assertUuid(chain.tenantId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  assertUuid(chain.assetId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  assertUuid(chain.assetVersionId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  if (
    chain.tenantId !== source.tenantId ||
    !Number.isSafeInteger(chain.assetVersionNumber) ||
    chain.assetVersionNumber < 1 ||
    (chain.assetVersionChecksum !== null && !HASH_PATTERN.test(chain.assetVersionChecksum)) ||
    (chain.assetVersionTextHash !== null && !HASH_PATTERN.test(chain.assetVersionTextHash)) ||
    (chain.assetVersionTextHash === null) !== (chain.extractedTextSource === null)
  ) {
    fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
}

function validateObjectRef(source: EmailAttachmentSemanticSourceRecord): void {
  if (!source.objectRef) return
  const object = source.objectRef
  assertUuid(object.id, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
  if (
    object.tenantId !== source.tenantId ||
    object.objectType !== 'email_attachment' ||
    object.objectId !== source.sourceObjectId ||
    source.sourceHash === null ||
    object.sourceHash !== source.sourceHash ||
    !Number.isSafeInteger(object.sourceVersion) ||
    object.sourceVersion < 1 ||
    object.noAiUsage !== source.noAiUsage ||
    !sameInstant(object.deletedAt, source.deletedAt)
  ) {
    fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
  }
}

function validateLocators(source: EmailAttachmentSemanticSourceRecord): void {
  if (source.assetChain.state !== 'available') return
  const seen = new Set<string>()
  for (const locator of source.evidenceLocators) {
    if (
      locator.tenantId !== source.tenantId ||
      locator.assetVersionId !== source.assetChain.assetVersionId ||
      !HASH_PATTERN.test(locator.textHash)
    ) {
      fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
    }
    const identity = locatorIdentity(locator)
    if (seen.has(identity)) fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
    seen.add(identity)
    if (locator.kind === 'text_segment') {
      assertUuid(locator.segmentObjectId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
      if (
        !Number.isSafeInteger(locator.segmentIndex) ||
        locator.segmentIndex < 0 ||
        !Number.isSafeInteger(locator.charStart) ||
        !Number.isSafeInteger(locator.charEnd) ||
        locator.charStart < 0 ||
        locator.charEnd <= locator.charStart
      ) {
        fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
      }
    } else if (locator.kind === 'page') {
      assertUuid(locator.pageObjectId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
      if (!Number.isSafeInteger(locator.pageNumber) || locator.pageNumber < 1) {
        fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
      }
      if (
        locator.region &&
        Object.values(locator.region).some((value) => !Number.isFinite(value) || value < 0)
      ) {
        fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
      }
    } else {
      assertUuid(locator.tableObjectId, 'EMAIL_ATTACHMENT_SOURCE_INVALID')
      if (!locator.rowKey.trim() || !locator.columnKey.trim()) {
        fail('EMAIL_ATTACHMENT_SOURCE_INVALID')
      }
    }
  }
}

export function sameCurrent(
  candidate: EmailAttachmentDiscoveryCandidate,
  current:
    | { source: EmailAttachmentSemanticSourceRecord; policy: EmailAttachmentPolicySnapshot }
    | undefined,
  scope: NormalizedDiscoveryScope
): boolean {
  if (!current || !('source' in candidate)) return false
  try {
    validateSource(current.source)
    const rules = eligibleRules(current.policy, scope)
    return (
      current.source.tenantId === candidate.tenantId &&
      current.source.sourceObjectId === candidate.sourceId &&
      current.policy.tenantId === candidate.policy.tenantId &&
      current.policy.policyRevision === candidate.policy.policyRevision &&
      current.policy.policyHash === candidate.policy.policyHash &&
      rules.some((rule) => matchesIncludeRule(rule, current.source)) &&
      canonicalJson(current.source) === canonicalJson(candidate.source) &&
      canonicalJson(sortedRules(current.policy.rules)) ===
        canonicalJson(sortedRules(candidate.policy.rules))
    )
  } catch {
    return false
  }
}

function sortedRules(
  rules: readonly EmailAttachmentIncludeRuleScope[]
): EmailAttachmentIncludeRuleScope[] {
  return [...rules].sort((left, right) => left.ruleId.localeCompare(right.ruleId))
}

export function intersectScopes(
  left: ReadonlySet<string> | null,
  right: ReadonlySet<string> | null
): ReadonlySet<string> | null {
  if (left === null) return right
  if (right === null) return left
  return new Set([...left].filter((value) => right.has(value)))
}

export function comparePosition(
  left: { cursorAt: Date; sourceId: string },
  right: { cursorAt: Date; sourceId: string }
): number {
  const time = left.cursorAt.getTime() - right.cursorAt.getTime()
  return time === 0 ? left.sourceId.localeCompare(right.sourceId) : time
}

function locatorIdentity(locator: EmailAttachmentEvidenceLocator): string {
  if (locator.kind === 'text_segment') return `segment:${locator.segmentObjectId}`
  if (locator.kind === 'page') return `page:${locator.pageObjectId}:${locator.pageNumber}`
  return `table:${locator.tableObjectId}:${locator.rowKey}:${locator.columnKey}`
}

export function bounded(value: number, maximum: number): number {
  return Math.max(1, Math.min(Number.isSafeInteger(value) ? value : 1, maximum))
}

function sameInstant(left: Date | null, right: Date | null): boolean {
  return left === null ? right === null : right !== null && left.getTime() === right.getTime()
}

export function assertUuid(
  value: string,
  code: EmailAttachmentSemanticSourceAdapterErrorCode
): void {
  if (!UUID_PATTERN.test(value)) fail(code)
}

export function assertDate(value: Date, code: EmailAttachmentSemanticSourceAdapterErrorCode): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) fail(code)
}

function canonicalJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString())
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
export function fail(code: EmailAttachmentSemanticSourceAdapterErrorCode): never {
  throw new EmailAttachmentSemanticSourceAdapterError(code)
}
