import { describe, expect, it } from 'vitest'
import { isEvidenceResearchReportRecoveryInScope, readEvidenceResearchChatReport,
  EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION, EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM } from './EvidenceResearchChatReport'
import { EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA } from '../services/evidence-research/ResearchSynthesisSelection'

describe('research report snapshot identity and coverage', () => {
  it('recovers only the authorized Ormavo exception and operations created under the new policy', () => {
    expect(isEvidenceResearchReportRecoveryInScope({ id: EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION,
      created_at: '2026-10-27T05:44:24.492Z' })).toBe(true)
    expect(isEvidenceResearchReportRecoveryInScope({ id: 'historical', created_at: '2026-08-19T09:55:37Z' })).toBe(false)
    expect(isEvidenceResearchReportRecoveryInScope({ id: 'before-decision', created_at: '2026-10-27T10:40:59.999Z' })).toBe(false)
    expect(isEvidenceResearchReportRecoveryInScope({ id: 'new', created_at: EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM })).toBe(true)
  })
  it('preserves unknown total coverage and refuses a foreign run or invalid counters', () => {
    const bucket = { reviewed: 717, discovered: 737, pending: 4, unavailable: 16 }
    const report = {
      schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA, research_run_ref: 'evidence_research_run:run-1',
      report_kind: 'closing', report_revision: 2, report_scope_revision: 0, report_at: '2026-10-27T09:00:00Z',
      answer: 'Reviewed partial report.', evidence_refs: [],
      coverage: { status: 'partial', source_review: {
        mails: bucket, threads: bucket, attachments: bucket, total_scope_known: false,
      } },
    }
    expect(readEvidenceResearchChatReport(report, 'run-1')).toBe(report)
    expect(readEvidenceResearchChatReport(report, 'another-run')).toBeNull()
    expect(readEvidenceResearchChatReport(report, 'run-1', 1)).toBeNull()
    expect(readEvidenceResearchChatReport({ ...report, coverage: { source_review: {
      ...report.coverage.source_review, mails: { ...bucket, reviewed: -1 },
    } } }, 'run-1')).toBeNull()
  })
})
