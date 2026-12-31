import { describe, expect, it, vi } from 'vitest'

import { ToolBrokerRolloutDrillService } from './ToolBrokerRolloutDrillService'

function decision(id: string, capabilityId: string, stage: 'shadow' | 'disabled') {
  return {
    id,
    decision_sequence: id.slice(-1),
    capability_id: capabilityId,
    capability_version: '1.0.0',
    from_stage: stage === 'disabled' ? 'shadow' : null,
    to_stage: stage,
    decision: 'applied' as const,
    emergency_disabled: stage === 'disabled',
    scorecard_id: null,
    reason: 'fixture',
    evidence: {},
    decision_hash: 'a'.repeat(64),
    created_at: '2026-07-12T00:00:00.000Z',
  }
}

describe('ToolBrokerRolloutDrillService', () => {
  it('disables only the target, rejects a stale writer, and restores the exact prior state', async () => {
    const current = new Map([
      ['opportunity.research', decision('decision-1', 'opportunity.research', 'shadow')],
      ['case.research', decision('case-decision-1', 'case.research', 'shadow')],
    ])
    const rollout = {
      getCurrentAppliedDecision: vi.fn(async (_tenantId: string, capabilityId: string) =>
        current.get(capabilityId)
      ),
      requestDecision: vi.fn(async (input: any) => {
        const active = current.get(input.capabilityId)
        if ((active?.id ?? null) !== input.expectedDecisionId) {
          throw Object.assign(new Error('stale'), {
            code: 'ROLLOUT_STATE_CONFLICT',
            retryable: true,
          })
        }
        const next = decision(
          input.toStage === 'disabled' ? 'decision-2' : 'decision-3',
          input.capabilityId,
          input.toStage
        )
        current.set(input.capabilityId, next)
        return {
          decision: next,
          effective: {
            stage: next.to_stage,
            execution_allowed: next.to_stage !== 'disabled',
            emergency_disabled: next.emergency_disabled,
          },
        }
      }),
      assertExecutionAllowed: vi.fn(async () => {
        throw Object.assign(new Error('disabled'), { code: 'TOOL_DISABLED' })
      }),
    }

    const result = await new ToolBrokerRolloutDrillService(rollout as any).run({
      tenantId: 'tenant-1',
      capability: {
        capabilityId: 'opportunity.research',
        capabilityVersion: '1.0.0',
      },
      unrelatedCapability: { capabilityId: 'case.research', capabilityVersion: '1.0.0' },
      drillKey: 'fixture-drill',
    })

    expect(result).toMatchObject({
      passed: true,
      disable_blocked_execution: true,
      stale_compare_and_set_rejected: true,
      restored_exact_state: true,
      unrelated_capability_unchanged: true,
      original_stage: 'shadow',
      restored_stage: 'shadow',
    })
    expect(current.get('case.research')?.id).toBe('case-decision-1')
    expect(current.get('opportunity.research')).toMatchObject({
      id: 'decision-3',
      to_stage: 'shadow',
      emergency_disabled: false,
    })
  })

  it('restores the target before surfacing a drill-body failure', async () => {
    let target = decision('decision-1', 'opportunity.research', 'shadow')
    let unrelatedReads = 0
    const rollout = {
      getCurrentAppliedDecision: vi.fn(async (_tenantId: string, capabilityId: string) => {
        if (capabilityId === 'opportunity.research') return target
        unrelatedReads += 1
        if (unrelatedReads === 1) return decision('case-1', 'case.research', 'shadow')
        throw new Error('unrelated state read failed')
      }),
      requestDecision: vi.fn(async (input: any) => {
        if (target.id !== input.expectedDecisionId) {
          throw Object.assign(new Error('stale'), { code: 'ROLLOUT_STATE_CONFLICT' })
        }
        target = decision(
          input.toStage === 'disabled' ? 'decision-2' : 'decision-3',
          input.capabilityId,
          input.toStage
        )
        return {
          decision: target,
          effective: {
            stage: target.to_stage,
            execution_allowed: target.to_stage !== 'disabled',
            emergency_disabled: target.emergency_disabled,
          },
        }
      }),
      assertExecutionAllowed: vi.fn(async () => {
        throw Object.assign(new Error('disabled'), { code: 'TOOL_DISABLED' })
      }),
    }

    await expect(
      new ToolBrokerRolloutDrillService(rollout as any).run({
        tenantId: 'tenant-1',
        capability: {
          capabilityId: 'opportunity.research',
          capabilityVersion: '1.0.0',
        },
        unrelatedCapability: { capabilityId: 'case.research', capabilityVersion: '1.0.0' },
        drillKey: 'failing-drill',
      })
    ).rejects.toThrow('unrelated state read failed')

    expect(target).toMatchObject({ id: 'decision-3', to_stage: 'shadow' })
  })
})
