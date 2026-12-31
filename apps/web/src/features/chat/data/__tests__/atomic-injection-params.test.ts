/**
 * The wire shape of the verified-facts injection, read onto the view model (AU5 C13-a).
 *
 * The one rule this file exists for: an absent, broken or unsupported projection is a NAMED state,
 * never a null the renderer has to guess about. "The page has not loaded it", "the turn recorded
 * nothing" and "the step ran and added nothing" are three different facts, and the reader keeps
 * them apart before any component sees them.
 */

import { describe, expect, it } from 'vitest'

import { readMessageAtomicInjection } from '../message-params'

function row(atomicInjection: unknown, present = true) {
  return {
    id: 'message-1',
    runtime_trace: {
      canonical_runtime: {
        state: 'completed',
        coverage_gaps: [],
        read_coverage: null,
        ...(present ? { atomic_injection: atomicInjection } : {}),
      },
    },
  }
}

const WIRE = {
  enabled: true,
  rollout_cell_id: 'au5.c11.canonical-agent-context.v1',
  rollout_stage: 'canary_read',
  rollout_decision_revision: 'rev-7',
  fallback_reason: null,
  included_unit_count: 3,
  omitted_item_count: 2,
  omitted_unit_count: 1,
  has_continuation: true,
  prompt_budget_cap_chars: 12_000,
}

describe('reading the verified-facts injection off a turn', () => {
  it('maps every field the backend persisted', () => {
    expect(readMessageAtomicInjection(row(WIRE))).toEqual({
      state: 'injected',
      cellId: 'au5.c11.canonical-agent-context.v1',
      stage: 'canary_read',
      decisionRevision: 'rev-7',
      fallbackReason: null,
      includedUnitCount: 3,
      omittedItemCount: 2,
      omittedUnitCount: 1,
      hasContinuation: true,
      promptBudgetCapChars: 12_000,
    })
  })

  it('calls a turn whose cell was off `disabled`, not `not_recorded`', () => {
    const injection = readMessageAtomicInjection(
      row({
        ...WIRE,
        enabled: false,
        rollout_stage: 'disabled',
        rollout_decision_revision: null,
        included_unit_count: 0,
      })
    )

    expect(injection.state).toBe('disabled')
    expect(injection.stage).toBe('disabled')
  })

  it('keeps a named fallback reason as the CODE the renderer labels', () => {
    expect(
      readMessageAtomicInjection(
        row({ ...WIRE, enabled: false, fallback_reason: 'ATOMIC_ROUTE_UNAVAILABLE' })
      ).fallbackReason
    ).toBe('ATOMIC_ROUTE_UNAVAILABLE')
  })

  it('reports a turn that recorded no injection as `not_recorded`', () => {
    expect(readMessageAtomicInjection(row(null)).state).toBe('not_recorded')
  })

  /* A row that cannot even name the cell it decided makes no usable claim about the injection. */
  it('reports a projection that names no cell as `not_recorded`', () => {
    expect(readMessageAtomicInjection(row({ ...WIRE, rollout_cell_id: '  ' })).state).toBe(
      'not_recorded'
    )
  })

  it('reports a backend that predates the field as `not_loaded`', () => {
    expect(readMessageAtomicInjection(row(null, false)).state).toBe('not_loaded')
  })

  it('reports a row with no runtime projection at all as `not_loaded`', () => {
    expect(readMessageAtomicInjection({ id: 'message-1' }).state).toBe('not_loaded')
    expect(readMessageAtomicInjection(null).state).toBe('not_loaded')
  })

  /* Defensive in one direction only: an unusable count is dropped, never repaired to a zero. */
  it('drops a count it cannot trust rather than inventing one', () => {
    const injection = readMessageAtomicInjection(
      row({ ...WIRE, included_unit_count: -4, omitted_item_count: 'two', omitted_unit_count: null })
    )

    expect(injection.includedUnitCount).toBeNull()
    expect(injection.omittedItemCount).toBeNull()
    expect(injection.omittedUnitCount).toBeNull()
    expect(injection.state).toBe('injected')
  })
})
