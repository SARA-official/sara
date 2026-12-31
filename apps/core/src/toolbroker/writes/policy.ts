import { PLANNER_REPORT_OWNER_TENANT_ID } from '../../services/PlannerReportService'
import {
  TOOL_BROKER_WRITE_POLICY_VERSION,
  hashToolBrokerWriteValue,
  type ToolBrokerWritePolicySnapshot,
  type ToolBrokerWriteRisk,
} from './contracts'

export function resolveToolBrokerWritePolicy(input: {
  risk: ToolBrokerWriteRisk
  capabilityId: string
  actionKey: string
}): ToolBrokerWritePolicySnapshot {
  const reason =
    input.risk === 'destructive'
      ? 'Destructive writes require an expiring proposal and explicit human confirmation.'
      : input.risk === 'external'
        ? 'External writes require an expiring proposal and explicit human confirmation.'
        : 'Broker-controlled mutations require an expiring proposal and explicit human confirmation.'
  const policy = {
    version: TOOL_BROKER_WRITE_POLICY_VERSION,
    gate: 'proposal_required' as const,
    explicit_human_confirmation_required: true as const,
    reason,
    capability_id: input.capabilityId,
    action_key: input.actionKey,
  }
  return {
    version: policy.version,
    gate: policy.gate,
    explicit_human_confirmation_required: policy.explicit_human_confirmation_required,
    reason,
    hash: hashToolBrokerWriteValue(policy),
  }
}

/** Exact registered S5 operation only. External connection policy above remains unchanged.
 * Authority: owner-approved planner_report Stage1 (29 Oct 2026, 16:35/17:53 UTC).
 * This clause does not grant execution: current rollout, actor/source/step/lease checks still run.
 */
export function resolveRegisteredInternalWritePolicy(input: {
  capabilityId: string
  capabilityVersion: string
  effect: string
  tenantId: string
}) {
  if (input.capabilityId === 'planner_report' && input.capabilityVersion === '1.0.0' &&
      input.effect === 'write_internal' && input.tenantId === PLANNER_REPORT_OWNER_TENANT_ID) {
    const policy = { version: 'sara.toolbroker.internal-write-policy.v1' as const,
      gate: 'internal_write_allowed' as const, explicit_human_confirmation_required: false as const,
      reason: 'The exact owner-scoped planner report may write only the internal planner mailbox.',
      capability_id: input.capabilityId, action_key: 'planner_report',
      capability_version: input.capabilityVersion, effect: input.effect, tenant_id: input.tenantId }
    return { ...policy, hash: hashToolBrokerWriteValue(policy) }
  }
  return resolveToolBrokerWritePolicy({ risk: 'mutation', capabilityId: input.capabilityId,
    actionKey: input.capabilityId })
}
