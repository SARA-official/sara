import { randomUUID } from 'node:crypto'

import type { ToolBrokerRolloutStage } from './types'
import {
  ToolBrokerRolloutService,
  type ToolBrokerRolloutCapabilityRef,
  type ToolBrokerRolloutDecisionRecord,
  type ToolBrokerRolloutExecutionRole,
} from './ToolBrokerRolloutService'

export const TOOL_BROKER_ROLLOUT_DRILL_SCHEMA =
  'sara.toolbroker.rollout-disable-restore-drill.v1' as const

export interface ToolBrokerRolloutDrillResult {
  schema: typeof TOOL_BROKER_ROLLOUT_DRILL_SCHEMA
  capability_id: string
  capability_version: string
  original_decision_id: string
  disabled_decision_id: string
  restored_decision_id: string
  original_stage: ToolBrokerRolloutStage
  restored_stage: ToolBrokerRolloutStage
  disable_blocked_execution: boolean
  stale_compare_and_set_rejected: boolean
  restored_exact_state: boolean
  unrelated_capability_unchanged: boolean
  passed: boolean
}

function executionRoleForStage(stage: ToolBrokerRolloutStage): ToolBrokerRolloutExecutionRole {
  return stage === 'shadow' ? 'shadow' : 'user'
}

function sameUnrelatedDecision(
  before: ToolBrokerRolloutDecisionRecord | null,
  after: ToolBrokerRolloutDecisionRecord | null
): boolean {
  return (before?.id ?? null) === (after?.id ?? null)
}

/**
 * Runs an operator-only emergency-disable drill and restores the exact applied
 * stage it displaced. Every mutation is compare-and-set fenced; a concurrent
 * operator decision aborts restoration rather than being overwritten.
 */
export class ToolBrokerRolloutDrillService {
  constructor(private readonly rollout: ToolBrokerRolloutService) {}

  async run(input: {
    tenantId: string
    capability: ToolBrokerRolloutCapabilityRef
    unrelatedCapability?: ToolBrokerRolloutCapabilityRef | null
    decidedBy?: string | null
    drillKey?: string
  }): Promise<ToolBrokerRolloutDrillResult> {
    const original = await this.rollout.getCurrentAppliedDecision(
      input.tenantId,
      input.capability.capabilityId,
      input.capability.capabilityVersion
    )
    if (!original || original.to_stage === 'disabled') {
      throw new Error('The rollout drill requires a currently applied non-disabled decision.')
    }
    const unrelatedBefore = input.unrelatedCapability
      ? await this.rollout.getCurrentAppliedDecision(
          input.tenantId,
          input.unrelatedCapability.capabilityId,
          input.unrelatedCapability.capabilityVersion
        )
      : null
    const drillKey = input.drillKey?.trim() || randomUUID()
    const executionRole = executionRoleForStage(original.to_stage)
    const disabled = await this.rollout.requestDecision({
      tenantId: input.tenantId,
      capabilityId: input.capability.capabilityId,
      capabilityVersion: input.capability.capabilityVersion,
      idempotencyKey: `${drillKey}:disable`,
      expectedDecisionId: original.id,
      toStage: 'disabled',
      emergencyDisabled: true,
      reason: 'C0 capability-local emergency-disable drill.',
      decidedBy: input.decidedBy,
      executionRole,
    })

    let disableBlockedExecution = false
    let staleCompareAndSetRejected = false
    let unrelatedCapabilityUnchanged = false
    let restored: Awaited<ReturnType<ToolBrokerRolloutService['requestDecision']>> | null = null
    let drillError: unknown = null
    let restoreError: unknown = null
    try {
      try {
        await this.rollout.assertExecutionAllowed(
          input.tenantId,
          input.capability.capabilityId,
          input.capability.capabilityVersion,
          { executionRole }
        )
      } catch (error) {
        disableBlockedExecution =
          Boolean(error) &&
          typeof error === 'object' &&
          'code' in error &&
          (error as { code?: unknown }).code === 'TOOL_DISABLED'
      }

      try {
        await this.rollout.requestDecision({
          tenantId: input.tenantId,
          capabilityId: input.capability.capabilityId,
          capabilityVersion: input.capability.capabilityVersion,
          idempotencyKey: `${drillKey}:stale-control`,
          expectedDecisionId: original.id,
          toStage: original.to_stage,
          scorecardId: original.scorecard_id,
          reason: 'C0 stale compare-and-set control; this decision must be rejected.',
          decidedBy: input.decidedBy,
          executionRole,
        })
      } catch (error) {
        staleCompareAndSetRejected =
          Boolean(error) &&
          typeof error === 'object' &&
          'code' in error &&
          (error as { code?: unknown }).code === 'ROLLOUT_STATE_CONFLICT'
      }

      const unrelatedAfterDisable = input.unrelatedCapability
        ? await this.rollout.getCurrentAppliedDecision(
            input.tenantId,
            input.unrelatedCapability.capabilityId,
            input.unrelatedCapability.capabilityVersion
          )
        : null
      unrelatedCapabilityUnchanged = sameUnrelatedDecision(unrelatedBefore, unrelatedAfterDisable)
    } catch (error) {
      drillError = error
    } finally {
      try {
        restored = await this.rollout.requestDecision({
          tenantId: input.tenantId,
          capabilityId: input.capability.capabilityId,
          capabilityVersion: input.capability.capabilityVersion,
          idempotencyKey: `${drillKey}:restore`,
          expectedDecisionId: disabled.decision.id,
          toStage: original.to_stage,
          scorecardId: original.scorecard_id,
          reason: 'Restore the exact rollout stage captured before the C0 drill.',
          decidedBy: input.decidedBy,
          executionRole,
        })
      } catch (error) {
        restoreError = error
      }
    }
    if (drillError && restoreError) {
      throw new AggregateError(
        [drillError, restoreError],
        'The rollout drill failed and its exact-state restoration also failed.'
      )
    }
    if (drillError) throw drillError
    if (restoreError) throw restoreError
    if (!restored) throw new Error('The rollout drill did not produce a restoration decision.')

    const restoredCurrent = await this.rollout.getCurrentAppliedDecision(
      input.tenantId,
      input.capability.capabilityId,
      input.capability.capabilityVersion
    )
    const unrelatedAfterRestore = input.unrelatedCapability
      ? await this.rollout.getCurrentAppliedDecision(
          input.tenantId,
          input.unrelatedCapability.capabilityId,
          input.unrelatedCapability.capabilityVersion
        )
      : null
    unrelatedCapabilityUnchanged =
      unrelatedCapabilityUnchanged && sameUnrelatedDecision(unrelatedBefore, unrelatedAfterRestore)
    const restoredExactState = Boolean(
      restoredCurrent &&
      restoredCurrent.id === restored.decision.id &&
      restoredCurrent.to_stage === original.to_stage &&
      restoredCurrent.scorecard_id === original.scorecard_id &&
      !restoredCurrent.emergency_disabled
    )
    const passed =
      disableBlockedExecution &&
      staleCompareAndSetRejected &&
      restoredExactState &&
      unrelatedCapabilityUnchanged

    return {
      schema: TOOL_BROKER_ROLLOUT_DRILL_SCHEMA,
      capability_id: input.capability.capabilityId,
      capability_version: input.capability.capabilityVersion,
      original_decision_id: original.id,
      disabled_decision_id: disabled.decision.id,
      restored_decision_id: restored.decision.id,
      original_stage: original.to_stage,
      restored_stage: restored.decision.to_stage,
      disable_blocked_execution: disableBlockedExecution,
      stale_compare_and_set_rejected: staleCompareAndSetRejected,
      restored_exact_state: restoredExactState,
      unrelated_capability_unchanged: unrelatedCapabilityUnchanged,
      passed,
    }
  }
}
