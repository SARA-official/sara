import { describe, expect, it } from 'vitest'

import {
  evaluateToolBrokerEffectiveRollout,
  type EffectiveRolloutDecision,
} from './ToolBrokerEffectiveRolloutPolicy'

function decision(overrides: Partial<EffectiveRolloutDecision> = {}): EffectiveRolloutDecision {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    to_stage: 'default',
    emergency_disabled: false,
    reason: 'Policy parity probe',
    ...overrides,
  }
}

describe('ToolBrokerEffectiveRolloutPolicy', () => {
  it('keeps governed runtime decisions executable and emergency disable fail-closed', () => {
    const capability = {
      capabilityId: 'sara.task.retrieval',
      capabilityVersion: '1.0.0',
    }
    expect(evaluateToolBrokerEffectiveRollout(capability, decision(), 'user')).toMatchObject({
      stage: 'default',
      execution_allowed: true,
      emergency_disabled: false,
    })
    expect(
      evaluateToolBrokerEffectiveRollout(capability, decision({ emergency_disabled: true }), 'user')
    ).toMatchObject({
      stage: 'default',
      execution_allowed: false,
      emergency_disabled: true,
    })
  })

  it('denies fixture-only ownership to users through the same production policy', () => {
    const capability = {
      capabilityId: 'dolibarr.invoice.latest_n',
      capabilityVersion: 'legacy-baseline',
    }
    expect(evaluateToolBrokerEffectiveRollout(capability, decision(), 'user')).toMatchObject({
      stage: null,
      execution_allowed: false,
      managed: true,
    })
    expect(evaluateToolBrokerEffectiveRollout(capability, decision(), 'fixture')).toMatchObject({
      stage: 'default',
      execution_allowed: true,
      managed: true,
    })
  })

  it('preserves no-decision safe-read and governed-rollout semantics', () => {
    expect(
      evaluateToolBrokerEffectiveRollout(
        { capabilityId: 'moco.invoice.latest_n', capabilityVersion: '1.0.0' },
        null,
        'user'
      )
    ).toMatchObject({ execution_allowed: true, managed: true, stage: null })
    expect(
      evaluateToolBrokerEffectiveRollout(
        { capabilityId: 'sara.task.retrieval', capabilityVersion: '1.0.0' },
        null,
        'user'
      )
    ).toMatchObject({ execution_allowed: false, managed: true, stage: null })
  })

  /**
   * The rollout inversion of doc 51 §5, pinned in both directions.
   *
   * Measured on the owner tenant 2026-08-30: the four reviewed modern read capabilities had NO
   * decision row and were default-denied. The governance layer must keep this distinction explicit.
   */
  describe('rollout de-inversion (doc 52 part C)', () => {
    const MODERN_READS = [
      'sara.task.retrieval',
      'sara.note.retrieval',
      'sara.document.retrieval',
      'sara.web.research',
    ] as const

    it('opens each modern read capability once its tenant has an applied decision row', () => {
      for (const capabilityId of MODERN_READS) {
        const capability = { capabilityId, capabilityVersion: '1.0.0' }
        // Without a row: denied. This is the state the audit found.
        expect(
          evaluateToolBrokerEffectiveRollout(capability, null, 'user').execution_allowed,
          capabilityId
        ).toBe(false)
        // With the row the grant script wrote: open, at the version the row names.
        expect(
          evaluateToolBrokerEffectiveRollout(capability, decision(), 'user'),
          capabilityId
        ).toMatchObject({ stage: 'default', execution_allowed: true, managed: true })
      }
    })

  })
})
