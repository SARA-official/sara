import { createHash } from 'node:crypto'
import { EMAIL_MESSAGE_NORMALIZER_VERSION } from '../../EmailMessageNormalizationService'

import type {
  SemanticSourceAdmissionOverrides,
  SemanticSourceAdmissionRule,
} from './SemanticSourceAdmissionContracts'

export const SEMANTIC_SOURCE_ADMISSION_POLICY_IDENTITY_SCHEMA =
  'sara.semantic-source-admission-policy-identity.v1' as const

/** Bump in the same head whenever mail admission semantics change in code. */
export const MAIL_ADMISSION_IMPLEMENTATION_VERSION = 'mail-admission.v2.8' as const
/** Message-only reason changes must not restart unrelated attachment discovery. */
export const EMAIL_MESSAGE_ADMISSION_IMPLEMENTATION_VERSION = `mail-admission.v2.8-canonical-empty.1-${EMAIL_MESSAGE_NORMALIZER_VERSION}` as const

export type SemanticSourceAdmissionPolicyChangeKind =
  | 'none'
  | 'contraction'
  | 'expansion'
  | 'profile_change'

export interface SemanticSourceAdmissionPolicyIdentity {
  readonly revision: `rules.sha256:${string}`
  readonly hash: string
}

export function deriveSemanticSourceAdmissionPolicyIdentity(
  rules: readonly SemanticSourceAdmissionRule[]
): SemanticSourceAdmissionPolicyIdentity {
  const versionedMailAdmission = rules.some(rule => rule.isCurrent && rule.overrides.enabled &&
    (rule.selector.sourceFamily === 'email_message' || rule.selector.sourceFamily === 'email_attachment'))
  const versionedMessageAdmission = rules.some(rule => rule.isCurrent && rule.overrides.enabled &&
    rule.selector.sourceFamily === 'email_message')
  const currentRules = rules
    .filter((rule) => rule.isCurrent && rule.overrides.enabled)
    .map((rule) => ({
      rule_key: rule.ruleKey,
      revision: rule.revision,
      selector_hash: rule.selectorHash,
    }))
    .sort(
      (left, right) => left.rule_key.localeCompare(right.rule_key) || left.revision - right.revision
    )
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        schema: SEMANTIC_SOURCE_ADMISSION_POLICY_IDENTITY_SCHEMA,
        current_rules: currentRules,
        ...(versionedMailAdmission ? { mail_admission_implementation: versionedMessageAdmission
          ? EMAIL_MESSAGE_ADMISSION_IMPLEMENTATION_VERSION : MAIL_ADMISSION_IMPLEMENTATION_VERSION } : {}),
      })
    )
    .digest('hex')
  return { revision: `rules.sha256:${hash}`, hash }
}

/**
 * Classify one immutable revision conservatively.
 *
 * A change that can both admit and remove candidates is a contraction because the read fence must
 * fail closed before expansion work is scheduled. Processing-only changes never hide otherwise
 * eligible knowledge.
 */
export function classifySemanticSourceAdmissionPolicyChange(input: {
  current: SemanticSourceAdmissionRule | null
  next: SemanticSourceAdmissionOverrides
}): SemanticSourceAdmissionPolicyChangeKind {
  const current = input.current?.overrides ?? null
  const next = input.next
  if (!current) {
    if (!next.enabled) return 'none'
    return next.admissionAction === 'include' ? 'expansion' : 'contraction'
  }
  // A newly persisted immutable generation must remain visible to the checkpoint identity even
  // when its effective values are unchanged. Treat that administrative generation change as a
  // reprocess-only profile change rather than silently advancing the identity as `none`.
  if (sameOverrides(current, next)) return next.enabled ? 'profile_change' : 'none'

  const enabledChange = classifyEnabledOrActionChange(current, next)
  if (enabledChange !== 'none') return enabledChange
  if (!current.enabled && !next.enabled) return 'none'

  // Priority can replace a winner outside this rule identity. Without enumerating every source,
  // it is a mixed/unknown eligibility change and therefore contracts first.
  if (current.priority !== next.priority) return 'contraction'

  const windowChange = compareWindow(current, next)
  if (windowChange !== 'none') {
    return current.admissionAction === 'include'
      ? windowChange
      : windowChange === 'contraction'
        ? 'expansion'
        : 'contraction'
  }

  if (current.admissionAction === 'include') {
    const attachmentChange = compareAttachmentEligibility(current, next)
    if (attachmentChange !== 'none') return attachmentChange
  }

  if (
    current.processingPolicy !== next.processingPolicy ||
    current.includeThreadContext !== next.includeThreadContext
  ) {
    return 'profile_change'
  }
  return 'profile_change'
}

function classifyEnabledOrActionChange(
  current: SemanticSourceAdmissionOverrides,
  next: SemanticSourceAdmissionOverrides
): SemanticSourceAdmissionPolicyChangeKind {
  if (current.enabled !== next.enabled) {
    const enabledRule = next.enabled ? next : current
    const enabling = next.enabled
    if (enabledRule.admissionAction === 'include') return enabling ? 'expansion' : 'contraction'
    return enabling ? 'contraction' : 'expansion'
  }
  if (!next.enabled || current.admissionAction === next.admissionAction) return 'none'
  return next.admissionAction === 'exclude' ? 'contraction' : 'expansion'
}

function compareWindow(
  current: SemanticSourceAdmissionOverrides,
  next: SemanticSourceAdmissionOverrides
): 'none' | 'contraction' | 'expansion' {
  const oldStart = boundary(current.historyStartAt, Number.NEGATIVE_INFINITY)
  const oldEnd = boundary(current.historyEndAt, Number.POSITIVE_INFINITY)
  const nextStart = boundary(next.historyStartAt, Number.NEGATIVE_INFINITY)
  const nextEnd = boundary(next.historyEndAt, Number.POSITIVE_INFINITY)
  if (oldStart === nextStart && oldEnd === nextEnd) return 'none'
  if (nextStart >= oldStart && nextEnd <= oldEnd) return 'contraction'
  if (nextStart <= oldStart && nextEnd >= oldEnd) return 'expansion'
  return 'contraction'
}

function compareAttachmentEligibility(
  current: SemanticSourceAdmissionOverrides,
  next: SemanticSourceAdmissionOverrides
): 'none' | 'contraction' | 'expansion' {
  const oldAttachments = current.includeAttachments !== false
  const nextAttachments = next.includeAttachments !== false
  if (oldAttachments !== nextAttachments) return nextAttachments ? 'expansion' : 'contraction'

  const oldMimes = current.attachmentMimeAllowlist
  const nextMimes = next.attachmentMimeAllowlist
  if (!sameNullableArray(oldMimes, nextMimes)) {
    if (oldMimes === null) return 'contraction'
    if (nextMimes === null) return 'expansion'
    const oldSet = new Set(oldMimes)
    const nextSet = new Set(nextMimes)
    if (nextMimes.every((mime) => oldSet.has(mime))) return 'contraction'
    if (oldMimes.every((mime) => nextSet.has(mime))) return 'expansion'
    return 'contraction'
  }

  if (current.maxAttachmentBytes !== next.maxAttachmentBytes) {
    if (current.maxAttachmentBytes === null) return 'contraction'
    if (next.maxAttachmentBytes === null) return 'expansion'
    return next.maxAttachmentBytes < current.maxAttachmentBytes ? 'contraction' : 'expansion'
  }
  return 'none'
}

function boundary(value: string | null, fallback: number): number {
  return value === null ? fallback : Date.parse(value)
}

function sameOverrides(
  left: SemanticSourceAdmissionOverrides,
  right: SemanticSourceAdmissionOverrides
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function sameNullableArray(
  left: readonly string[] | null,
  right: readonly string[] | null
): boolean {
  return left === null
    ? right === null
    : right !== null &&
        left.length === right.length &&
        left.every((value, index) => value === right[index])
}
