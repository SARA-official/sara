import { EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA } from '../services/evidence-research/ResearchSynthesisSelection'

// Decided 2026-10-27 08:56Z: delivery milestones, never a research/coverage cutoff.
export const EVIDENCE_RESEARCH_INTERIM_REPORT_MS = 15 * 60_000
export const EVIDENCE_RESEARCH_CLOSING_REPORT_MS = 60 * 60_000

// DM 10:41Z: no historical failed-run backfill. This existing run is explicitly authorized;
// new operations enter the policy from its decision time. These are recovery scope, not search limits.
export const EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION = 'fd39007a-e0a1-4da1-bc27-93f8edf87efb'
export const EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM = '2026-10-27T10:41:00.000Z'

export function isEvidenceResearchReportRecoveryInScope(run: { id: string; created_at: Date | string }): boolean {
  return run.id === EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION ||
    new Date(run.created_at).getTime() >= Date.parse(EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM)
}

export interface EvidenceResearchChatReport extends Record<string, unknown> {
  schema: typeof EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA
  research_run_ref: string
  report_kind: 'interim' | 'closing' | 'addendum'
  report_revision: number
  report_scope_revision: number
  report_at: string
  answer: string
  evidence_refs: string[]
  coverage: Record<string, unknown> & { source_review: Record<'mails' | 'threads' | 'attachments', {
    reviewed: number; discovered: number; pending: number; unavailable: number
  }> & { total_scope_known: boolean } }
}

/** A persisted, reviewed producer snapshot; this parser grants no disclosure authority. */
export function readEvidenceResearchChatReport(value: unknown, researchRunId: string, scopeRevision = 0): EvidenceResearchChatReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const report = value as EvidenceResearchChatReport
  if (report.schema !== EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA ||
      report.research_run_ref !== `evidence_research_run:${researchRunId}` ||
      !['interim', 'closing', 'addendum'].includes(report.report_kind) ||
      !Number.isSafeInteger(report.report_revision) || report.report_revision < 1 ||
      !Number.isSafeInteger(report.report_scope_revision) || report.report_scope_revision < 0 ||
      report.report_scope_revision !== scopeRevision ||
      typeof report.report_at !== 'string' || !Number.isFinite(Date.parse(report.report_at)) ||
      typeof report.answer !== 'string' || !report.answer.trim() ||
      !Array.isArray(report.evidence_refs) || report.evidence_refs.some(ref => typeof ref !== 'string' || !ref.trim()) ||
      !report.coverage?.source_review || typeof report.coverage?.source_review.total_scope_known !== 'boolean') return null
  for (const key of ['mails', 'threads', 'attachments'] as const) {
    const bucket = report.coverage?.source_review[key]
    if (!bucket || ['reviewed', 'discovered', 'pending', 'unavailable'].some(key => {
      const value = bucket[key as keyof typeof bucket]
      return !Number.isSafeInteger(value) || value < 0
    })) return null
  }
  return report
}
