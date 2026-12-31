import {
  SUBPROCESS_CONTRACT_VERSION,
  type SubprocessBudget,
  type SubprocessDelegationEnvelope,
} from './contracts'

export const ids = Object.freeze({
  tenant: '10000000-0000-4000-8000-000000000001',
  owner: '10000000-0000-4000-8000-000000000002',
  rootSession: '10000000-0000-4000-8000-000000000003',
  parentSession: '10000000-0000-4000-8000-000000000004',
  parentRun: '10000000-0000-4000-8000-000000000005',
  parentStep: '10000000-0000-4000-8000-000000000006',
  subprocess: '10000000-0000-4000-8000-000000000007',
  childSession: '10000000-0000-4000-8000-000000000008',
})

export const budget = (value: number): SubprocessBudget => ({
  input_tokens: value,
  output_tokens: value,
  tool_calls: value,
  cost_micros: value,
})

export function subprocessEnvelope(
  overrides: Partial<SubprocessDelegationEnvelope> = {}
): SubprocessDelegationEnvelope {
  return {
    schema_version: SUBPROCESS_CONTRACT_VERSION,
    tenant_id: ids.tenant,
    owner_employee_id: ids.owner,
    principal: { principal_type: 'agent', principal_id: ids.owner },
    reporting_target: {
      target_type: 'owner_parent_session',
      session_id: ids.parentSession,
    },
    lineage: {
      root_session_id: ids.rootSession,
      parent_session_id: ids.parentSession,
      parent_run_id: ids.parentRun,
      parent_step_id: ids.parentStep,
      parent_tool_call_id: 'tool-call-1',
      dispatch_id: ids.subprocess,
      subprocess_id: ids.subprocess,
      child_session_id: ids.childSession,
    },
    objective: 'Inspect the explicit source and return structured findings.',
    expected_output_schema_json: { type: 'object' },
    context_refs: [{ ref_type: 'object_ref', ref_id: 'object_ref:1', version_ref: 'v1' }],
    evidence_refs: [{ ref_type: 'evidence', ref_id: 'evidence:1' }],
    authority: {
      allowed_tools: ['connected_system_read'],
      denied_tools: ['chat_message_create'],
      data_scopes: ['object:read'],
      write_scopes: [],
    },
    budget_reserved: budget(10),
    policy_snapshot_ref: 'policy:subprocess:v1',
    idempotency_key: 'spawn:parent-run:tool-call-1',
    correlation_id: 'parent-run:tool-call-1',
    deadline_at: '2026-08-15T12:00:00.000Z',
    ...overrides,
  }
}
