import { describe, expect, it } from 'vitest'

import type { CoordinationFeatureGateState } from './contracts'
import { evaluateCoordinationFeatureOperation } from './featureGates'
import { COORDINATION_CHAOS_MATRIX, evaluateCoordinationChaosScenario } from './matrix'

function gateState(creationEnabled: boolean): CoordinationFeatureGateState {
  return {
    gate: 'AI_EMPLOYEE_DELEGATION_ENABLED',
    creationEnabled,
    owner: 'coordination-rollout-owner',
    canaryScopeRef: 'rollout:canary',
    observabilityRef: 'dashboard:coordination',
    rollbackRef: 'runbook:coordination-rollback',
    removalConditionRef: 'evidence:quiet-period-complete',
  }
}

describe('P21 executable coordination chaos matrix foundation', () => {
  it('describes every required named fault boundary exactly once', () => {
    expect(COORDINATION_CHAOS_MATRIX.map(({ id }) => id)).toEqual([
      'commit_before_delivery',
      'duplicate_delivery',
      'double_claim',
      'parent_cancel',
      'requester_cancel_employee_delegation',
      'forbidden_subprocess_reporting',
      'coreengine_no_bypass',
      'cross_tenant',
      'reconnect_replay',
      'feature_rollback',
    ])
    expect(new Set(COORDINATION_CHAOS_MATRIX.map(({ faultPoint }) => faultPoint)).size).toBe(10)
  })

  it.each(COORDINATION_CHAOS_MATRIX)('executes $id evidence evaluation', (descriptor) => {
    expect(
      evaluateCoordinationChaosScenario({
        descriptor,
        run: {
          scenarioId: descriptor.id,
          runId: `run-${descriptor.id}`,
          tenantId: 'tenant-1',
          observedEvidence: descriptor.requiredEvidence,
        },
      })
    ).toEqual({
      scenarioId: descriptor.id,
      passed: true,
      missingEvidence: [],
      forbiddenEvidenceObserved: [],
    })
  })

  it('fails closed when required evidence is missing', () => {
    const descriptor = COORDINATION_CHAOS_MATRIX.find(({ id }) => id === 'double_claim')!
    expect(
      evaluateCoordinationChaosScenario({
        descriptor,
        run: {
          scenarioId: descriptor.id,
          runId: 'run-double-claim',
          tenantId: 'tenant-1',
          observedEvidence: ['one_claim_winner'],
        },
      })
    ).toMatchObject({ passed: false, missingEvidence: ['typed_claim_conflict'] })
  })

  it('fails closed when prohibited evidence is observed', () => {
    const descriptor = COORDINATION_CHAOS_MATRIX.find(
      ({ id }) => id === 'forbidden_subprocess_reporting'
    )!
    expect(
      evaluateCoordinationChaosScenario({
        descriptor,
        run: {
          scenarioId: descriptor.id,
          runId: 'run-forbidden-report',
          tenantId: 'tenant-1',
          observedEvidence: [
            'subprocess_reported_to_owner_only',
            'subprocess_reported_directly_upward',
          ],
        },
      })
    ).toMatchObject({
      passed: false,
      forbiddenEvidenceObserved: ['subprocess_reported_directly_upward'],
    })
  })

  it('distinguishes parent cancellation from requester cancellation of employee delegation', () => {
    expect(COORDINATION_CHAOS_MATRIX.find(({ id }) => id === 'parent_cancel')).toMatchObject({
      requiredEvidence: ['child_cancelled_or_blocked_visible'],
    })
    expect(
      COORDINATION_CHAOS_MATRIX.find(({ id }) => id === 'requester_cancel_employee_delegation')
    ).toMatchObject({
      requiredEvidence: [
        'employee_delegation_result_routed_to_requester',
        'requester_run_not_cascaded',
      ],
    })
  })

  it('pins duplicate delivery chaos to the post-business-commit lost-ACK boundary', () => {
    expect(COORDINATION_CHAOS_MATRIX.find(({ id }) => id === 'duplicate_delivery')).toMatchObject({
      faultPoint: 'after_business_delivery_before_outbox_ack',
      requiredEvidence: ['one_business_delivery'],
      forbiddenEvidence: ['duplicate_business_delivery_observed'],
    })
  })

  it('requires CoreEngine evidence, cross-tenant denial, and owner-only subprocess reporting', () => {
    expect(COORDINATION_CHAOS_MATRIX.find(({ id }) => id === 'coreengine_no_bypass')).toMatchObject(
      {
        requiredEvidence: ['coreengine_action_logged', 'direct_write_absent'],
      }
    )
    expect(COORDINATION_CHAOS_MATRIX.find(({ id }) => id === 'cross_tenant')).toMatchObject({
      requiredEvidence: ['cross_tenant_access_denied', 'cross_tenant_data_absent'],
    })
    expect(
      COORDINATION_CHAOS_MATRIX.find(({ id }) => id === 'forbidden_subprocess_reporting')
    ).toMatchObject({ requiredEvidence: ['subprocess_reported_to_owner_only'] })
  })
})

describe('P21 feature rollback foundation', () => {
  it('disables new creation while preserving delivery, inspection, and recovery', () => {
    const disabled = gateState(false)
    expect(
      evaluateCoordinationFeatureOperation({ state: disabled, operation: 'create' })
    ).toMatchObject({
      allowed: false,
      reason: 'CREATION_DISABLED',
    })
    for (const operation of ['deliver', 'inspect', 'recover'] as const) {
      expect(evaluateCoordinationFeatureOperation({ state: disabled, operation })).toMatchObject({
        allowed: true,
        reason: 'DURABLE_LIFECYCLE_PRESERVED',
      })
    }
  })

  it('allows creation only when the rollout owner enables it', () => {
    expect(
      evaluateCoordinationFeatureOperation({ state: gateState(true), operation: 'create' })
    ).toMatchObject({ allowed: true, reason: 'CREATION_ENABLED' })
  })
})
