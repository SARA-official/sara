import { describe, expect, it } from 'vitest'
import { inspectEvidenceResearchDeadline } from './deadlines'

describe('Evidence Research deadline inspection', () => {
  it('caps SQL timeout by phase and slice time after checkpoint reserve', () => {
    const snapshot = inspectEvidenceResearchDeadline(
      {
        operation_deadline_at_ms: 20_000,
        slice_deadline_at_ms: 8_000,
        phase_deadline_at_ms: { attachment_discovery: 7_000 },
        checkpoint_reserve_ms: 2_500,
        now: () => 1_000,
      },
      'attachment_discovery',
      30_000
    )

    expect(snapshot).toMatchObject({
      operation_remaining_ms: 19_000,
      slice_remaining_ms: 4_500,
      phase_remaining_ms: 6_000,
      statement_timeout_ms: 4_500,
      can_schedule: true,
      exhausted_scope: null,
    })
  })

  it('stops scheduling when the next chunk would consume checkpoint reserve', () => {
    const snapshot = inspectEvidenceResearchDeadline(
      {
        slice_deadline_at_ms: 2_000,
        checkpoint_reserve_ms: 1_000,
        now: () => 1_000,
      },
      'email_discovery',
      30_000
    )

    expect(snapshot).toMatchObject({
      slice_remaining_ms: 0,
      statement_timeout_ms: 0,
      can_schedule: false,
      exhausted_scope: 'slice',
    })
  })

  it('does not invent an operation or slice deadline when none is supplied', () => {
    expect(inspectEvidenceResearchDeadline(undefined, 'document_text', 30_000)).toMatchObject({
      configured_statement_timeout_ms: 30_000,
      operation_remaining_ms: null,
      slice_remaining_ms: null,
      phase_remaining_ms: null,
      statement_timeout_ms: 30_000,
      can_schedule: true,
    })
  })
})
