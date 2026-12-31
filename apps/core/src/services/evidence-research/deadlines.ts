export type EvidenceResearchPhase =
  | 'email_discovery'
  | 'attachment_discovery'
  | 'mirror_linking'
  | 'document_text'
  | 'extraction_queue'

export interface EvidenceResearchDeadlineContext {
  /**
   * Absolute Unix epoch deadlines supplied by the durable operation owner.
   * Evidence Research deliberately does not invent an operation or slice ceiling.
   */
  operation_deadline_at_ms?: number
  slice_deadline_at_ms?: number
  phase_deadline_at_ms?: Partial<Record<EvidenceResearchPhase, number>>
  checkpoint_reserve_ms?: number
  signal?: AbortSignal
  now?: () => number
}

export interface EvidenceResearchDeadlineSnapshot {
  phase: EvidenceResearchPhase
  checked_at_ms: number
  configured_statement_timeout_ms: number
  operation_remaining_ms: number | null
  slice_remaining_ms: number | null
  phase_remaining_ms: number | null
  checkpoint_reserve_ms: number
  statement_timeout_ms: number
  can_schedule: boolean
  exhausted_scope: 'operation' | 'slice' | 'phase' | null
}

function remaining(deadlineAt: number | undefined, now: number): number | null {
  if (!Number.isFinite(deadlineAt)) return null
  return Math.trunc(deadlineAt as number) - now
}

export function inspectEvidenceResearchDeadline(
  context: EvidenceResearchDeadlineContext | undefined,
  phase: EvidenceResearchPhase,
  configuredStatementTimeoutMs: number
): EvidenceResearchDeadlineSnapshot {
  const checkedAtMs = context?.now?.() ?? Date.now()
  const checkpointReserveMs = Math.max(0, Math.trunc(context?.checkpoint_reserve_ms ?? 0))
  const operationRemainingMs = remaining(context?.operation_deadline_at_ms, checkedAtMs)
  const rawSliceRemainingMs = remaining(context?.slice_deadline_at_ms, checkedAtMs)
  const sliceRemainingMs =
    rawSliceRemainingMs == null ? null : rawSliceRemainingMs - checkpointReserveMs
  const phaseRemainingMs = remaining(context?.phase_deadline_at_ms?.[phase], checkedAtMs)

  const boundedRemaining = [
    Math.max(1, Math.trunc(configuredStatementTimeoutMs)),
    operationRemainingMs,
    sliceRemainingMs,
    phaseRemainingMs,
  ].filter((value): value is number => value != null)
  const statementTimeoutMs = Math.max(0, Math.min(...boundedRemaining))

  let exhaustedScope: EvidenceResearchDeadlineSnapshot['exhausted_scope'] = null
  if (operationRemainingMs != null && operationRemainingMs <= 0) exhaustedScope = 'operation'
  else if (sliceRemainingMs != null && sliceRemainingMs <= 0) exhaustedScope = 'slice'
  else if (phaseRemainingMs != null && phaseRemainingMs <= 0) exhaustedScope = 'phase'

  return {
    phase,
    checked_at_ms: checkedAtMs,
    configured_statement_timeout_ms: Math.max(1, Math.trunc(configuredStatementTimeoutMs)),
    operation_remaining_ms: operationRemainingMs,
    slice_remaining_ms: sliceRemainingMs,
    phase_remaining_ms: phaseRemainingMs,
    checkpoint_reserve_ms: checkpointReserveMs,
    statement_timeout_ms: statementTimeoutMs,
    can_schedule: exhaustedScope == null && statementTimeoutMs > 0,
    exhausted_scope: exhaustedScope,
  }
}
