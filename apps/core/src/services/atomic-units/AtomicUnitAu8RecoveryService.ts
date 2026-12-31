import { createHash } from 'node:crypto'

import type { AtomicUnitAu7Scope } from './AtomicUnitAu7Governance'
import type { AtomicUnitLegacyRetirementRecord } from './AtomicUnitLegacyRetirementService'
import { canonicalJson } from './AtomicUnitStore'

export interface AtomicUnitRetentionRestoreReadiness {
  readonly logicalRetirementRevision: number
  readonly recoveryWindowDays: number
  readonly backupRetentionDays: number
  readonly recoveryWindowElapsedAt: Date
  readonly exportParityVerifiedAt: Date
  readonly deletionParityVerifiedAt: Date
  readonly restoreRehearsedAt: Date
  readonly deletionLedgerReappliedBeforeTraffic: boolean
  readonly auditDependenciesCleared: boolean
  readonly legalHold: boolean
  readonly verifiedBy: string
  readonly evidenceRefs: readonly string[]
}

export interface AtomicUnitUnverifiedReadinessEvidence {
  readonly sourceStatus: 'unknown'
  readonly observedAt: Date
}

const unknownSourceChecks = [
  'recovery_window_below_30_days',
  'backup_retention_below_35_days',
  'recovery_window_not_elapsed',
  'readiness_evidence_predates_retirement',
  'restore_did_not_reapply_deletion_ledger',
  'audit_dependency_remains',
  'legal_hold',
  'readiness_evidence_from_future',
] as const

export type AtomicUnitRetentionRestoreResult =
  | { readonly ready: true; readonly readinessHash: string; readonly verifiedAt: Date }
  | {
      readonly ready: false
      readonly reasons: readonly string[]
      readonly unknownChecks?: readonly string[]
    }

export function evaluateAtomicUnitRetentionRestoreReadiness(input: {
  readonly retirement: AtomicUnitLegacyRetirementRecord
  readonly readiness: AtomicUnitRetentionRestoreReadiness | AtomicUnitUnverifiedReadinessEvidence
  readonly now: Date
}): AtomicUnitRetentionRestoreResult {
  if ('sourceStatus' in input.readiness) {
    const reasons: string[] = ['readiness_evidence_incomplete']
    if (input.retirement.state !== 'logically_retired') reasons.push('legacy_not_logically_retired')
    if (input.retirement.physicalDeletionPerformed)
      reasons.push('physical_deletion_already_performed')
    if (!input.retirement.retiredAt) reasons.push('retirement_timestamp_missing')
    if (
      input.retirement.retiredAt &&
      input.retirement.retiredAt.getTime() + 30 * 86_400_000 > input.now.getTime()
    ) {
      reasons.push('recovery_window_not_elapsed')
    }
    if (input.readiness.observedAt > input.now) reasons.push('readiness_evidence_from_future')
    return {
      ready: false,
      reasons,
      unknownChecks: unknownSourceChecks.filter((check) => !reasons.includes(check)),
    }
  }
  const reasons: string[] = []
  if (input.retirement.state !== 'logically_retired') reasons.push('legacy_not_logically_retired')
  if (input.retirement.physicalDeletionPerformed)
    reasons.push('physical_deletion_already_performed')
  if (input.readiness.logicalRetirementRevision !== input.retirement.revision) {
    reasons.push('retirement_revision_mismatch')
  }
  if (input.readiness.recoveryWindowDays < 30) reasons.push('recovery_window_below_30_days')
  if (input.readiness.backupRetentionDays < 35) reasons.push('backup_retention_below_35_days')
  if (!input.retirement.retiredAt) {
    reasons.push('retirement_timestamp_missing')
  } else {
    const requiredBoundary = new Date(
      input.retirement.retiredAt.getTime() + input.readiness.recoveryWindowDays * 86_400_000
    )
    if (
      requiredBoundary > input.now ||
      input.readiness.recoveryWindowElapsedAt < requiredBoundary ||
      input.readiness.recoveryWindowElapsedAt > input.now
    ) {
      reasons.push('recovery_window_not_elapsed')
    }
    if (
      [
        input.readiness.exportParityVerifiedAt,
        input.readiness.deletionParityVerifiedAt,
        input.readiness.restoreRehearsedAt,
      ].some((date) => date < input.retirement.retiredAt!)
    ) {
      reasons.push('readiness_evidence_predates_retirement')
    }
  }
  if (!input.readiness.deletionLedgerReappliedBeforeTraffic) {
    reasons.push('restore_did_not_reapply_deletion_ledger')
  }
  if (!input.readiness.auditDependenciesCleared) reasons.push('audit_dependency_remains')
  if (input.readiness.legalHold) reasons.push('legal_hold')
  if (!input.readiness.verifiedBy.trim() || !input.readiness.evidenceRefs.length) {
    reasons.push('readiness_evidence_incomplete')
  }
  const verifiedAt = latestDate([
    input.readiness.exportParityVerifiedAt,
    input.readiness.deletionParityVerifiedAt,
    input.readiness.restoreRehearsedAt,
    input.readiness.recoveryWindowElapsedAt,
  ])
  if (verifiedAt > input.now) reasons.push('readiness_evidence_from_future')
  if (reasons.length) return { ready: false, reasons }
  return {
    ready: true,
    readinessHash: sha256({ retirement: input.retirement, readiness: input.readiness }),
    verifiedAt,
  }
}

export interface AtomicUnitC16SeparateApproval {
  readonly approvalId: string
  readonly scope: AtomicUnitAu7Scope
  readonly readinessHash: string
  readonly authority: 'physical_cleanup_approver'
  readonly approvedBy: string
  readonly approvedAt: Date
}

export type AtomicUnitC16FenceResult =
  | { readonly status: 'blocked'; readonly reason: string }
  | {
      readonly status: 'planning_approved'
      readonly approvalId: string
      readonly readinessHash: string
      readonly physicalCleanupExecuted: false
    }

export function evaluateAtomicUnitC16Fence(input: {
  readonly retirement: AtomicUnitLegacyRetirementRecord
  readonly readiness: AtomicUnitRetentionRestoreResult
  readonly approval?: AtomicUnitC16SeparateApproval | null
}): AtomicUnitC16FenceResult {
  if (!input.readiness.ready) return { status: 'blocked', reason: 'retention_restore_not_ready' }
  if (!input.approval) return { status: 'blocked', reason: 'separate_approval_required' }
  if (
    canonicalJson(input.approval.scope) !== canonicalJson(input.retirement.scope) ||
    input.approval.authority !== 'physical_cleanup_approver' ||
    input.approval.readinessHash !== input.readiness.readinessHash ||
    input.approval.approvalId === input.retirement.operationId ||
    input.approval.approvedAt < input.readiness.verifiedAt ||
    !input.approval.approvedBy.trim()
  ) {
    return { status: 'blocked', reason: 'separate_approval_invalid' }
  }
  return {
    status: 'planning_approved',
    approvalId: input.approval.approvalId,
    readinessHash: input.readiness.readinessHash,
    physicalCleanupExecuted: false,
  }
}

function latestDate(values: readonly Date[]): Date {
  return new Date(Math.max(...values.map((value) => value.getTime())))
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}
