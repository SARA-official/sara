import {
  classifyEmailInboundGateVerdict,
  emailInboundGateAdmits,
} from '../../atomic-units/EmailInboundGateVerdictReader'

/** Fixed settings-detail codes; Web owns all display text. */
export function mailDiscoveryFailureCode(code: string | null): string {
  switch (code) {
    case 'SOURCE_INFRASTRUCTURE_UNAVAILABLE': return 'SOURCE_DISCOVERY_INFRASTRUCTURE_UNAVAILABLE'
    case 'SOURCE_SYSTEM_FAILURE': return 'SOURCE_DISCOVERY_SYSTEM_FAILURE'
    case 'EMAIL_MESSAGE_ADMISSION_SOURCE_ALREADY_SCHEDULED': return 'SOURCE_DISCOVERY_ALREADY_SCHEDULED'
    case 'EMAIL_ATTACHMENT_SOURCE_INVALID': return 'SOURCE_DISCOVERY_ATTACHMENT_INVALID'
    case 'EMAIL_ATTACHMENT_EXTRACTED_TEXT_UNAVAILABLE': return 'SOURCE_DISCOVERY_TEXT_UNAVAILABLE'
    default: return 'SOURCE_DISCOVERY_FAILED'
  }
}

/** One denominator for the settings process: admitted work only; refusals remain separate. */
export function summarizeMailKnowledgeCatchUp(
  rows: readonly {
    total: string | number
    completed: string | number
    failed: string | number
    is_total: number
    admitted: boolean
    direction: string | null
    gate_state: string | null
    gate_decision: string | null
    bulk_band: string | null
  }[]
) {
  const gateCounts = {
    not_applicable: 0,
    pending: 0,
    drop: 0,
    quarantine: 0,
    review_fallback: 0,
    bulk: 0,
    keep: 0,
  }
  let total = 0
  let completed = 0
  let failed = 0
  let admissionExcluded = 0
  for (const entry of rows) {
    if (Number(entry.is_total) !== 0) continue
    if (!entry.admitted) {
      admissionExcluded += Number(entry.total)
      continue
    }
    const verdict = classifyEmailInboundGateVerdict({
      direction: entry.direction,
      gateState: entry.gate_state,
      gateDecision: entry.gate_decision,
      bulkBand: entry.bulk_band,
    })
    gateCounts[verdict] += Number(entry.total)
    // Only canonical admission can put a mail in the work denominator. Outbound mail has
    // no inbound gate and remains job-required; refusals and pending verdicts stay visible
    // beside the process in gate_counts, never masquerading as completed extraction.
    if (emailInboundGateAdmits(verdict)) {
      total += Number(entry.total)
      completed += Number(entry.completed)
      failed += Number(entry.failed)
    }
  }
  return {
    total,
    completed,
    failed,
    gate_counts: gateCounts,
    admission_excluded_count: admissionExcluded,
  }
}
