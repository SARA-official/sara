import { describe, expect, it } from 'vitest'

import { runCardCoverageSummary, runCardDeliveryStatus, type ChatRunCardView } from '../view-models'

function run(overrides: Partial<ChatRunCardView> = {}): ChatRunCardView {
  return {
    runId: 'run-1',
    statusKey: 'running',
    progressPercent: null,
    sourceCount: null,
    gapCount: null,
    coverageStatus: null,
    ...overrides,
  }
}

describe('run card coverage truth', () => {
  it('keeps live zero counts pending instead of calling them gap-free', () => {
    expect(runCardCoverageSummary(run({ sourceCount: 0, gapCount: 0 }))).toEqual({
      kind: 'pending',
      sourceCount: 0,
    })
  })

  it('distinguishes technical completion from evidence-backed completeness', () => {
    expect(
      runCardCoverageSummary(run({ statusKey: 'completed', sourceCount: 0, gapCount: 0 }))
    ).toEqual({ kind: 'no_sources' })
  })

  it('keeps an explicit partial coverage status when a terminal run has no sources', () => {
    expect(
      runCardCoverageSummary(
        run({
          statusKey: 'completed_with_warnings',
          sourceCount: 0,
          coverageStatus: 'partial',
        })
      )
    ).toEqual({ kind: 'partial', sourceCount: 0 })
  })

  it('allows no-gaps copy only when a terminal run has at least one source', () => {
    expect(
      runCardCoverageSummary(run({ statusKey: 'completed', sourceCount: 3, gapCount: 0 }))
    ).toEqual({ kind: 'counts', sourceCount: 3, gapCount: 0 })
  })
})

describe('run card delivery truth', () => {
  it('shows the exact waiting code without treating terminal research as delivered', () => {
    expect(
      runCardDeliveryStatus(
        { status_message: 'waiting_for_chat_thread', final_message_id: null },
        'pending'
      )
    ).toBe('waiting_for_chat_thread')
  })

  it.each([
    [
      'thread unavailable',
      'chat_result_inbox_only_thread_unavailable',
      'inbox_only_thread_unavailable',
    ],
    [
      'requester access unavailable',
      'chat_result_inbox_only_requester_access_unavailable',
      'inbox_only_requester_access_unavailable',
    ],
  ] as const)('shows inbox-only with its exact reason: %s', (_label, statusMessage, expected) => {
    expect(
      runCardDeliveryStatus({ status_message: statusMessage, final_message_id: null }, 'pending')
    ).toBe(expected)
  })

  it('requires an assistant message id before displaying the delivered receipt code', () => {
    expect(
      runCardDeliveryStatus(
        { status_message: 'chat_result_delivered', final_message_id: null },
        'pending'
      )
    ).toBe('not_observed')
    expect(
      runCardDeliveryStatus(
        { status_message: 'chat_result_delivered', final_message_id: 'assistant-1' },
        'pending'
      )
    ).toBe('delivered')
  })

  it('does not interpret arbitrary status prose or contradictory inbox/message fields', () => {
    expect(
      runCardDeliveryStatus(
        { status_message: 'A reply is probably on its way.', final_message_id: null },
        'pending'
      )
    ).toBe('pending')
    expect(
      runCardDeliveryStatus(
        {
          status_message: 'chat_result_inbox_only_thread_unavailable',
          final_message_id: 'unexpected-message',
        },
        'pending'
      )
    ).toBe('not_observed')
  })
})
