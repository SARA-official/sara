import { describe, expect, it, vi } from 'vitest'
import type {
  StoredToolBrokerWriteBundle,
  ToolBrokerWriteArtifactRepository,
} from '../../toolbroker/writes/ToolBrokerWriteArtifactStore'
import type {
  ToolBrokerWriteCommandArtifact,
  ToolBrokerWriteProposalArtifact,
} from '../../toolbroker/writes/contracts'
import { buildToolBrokerWriteCompensation } from '../../toolbroker/writes/contracts'
import { ToolBrokerWriteError } from '../../toolbroker/writes/errors'
import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'
import { executePlan } from './executePlan'
import {
  ToolBrokerControlledWriteAction,
  type ToolBrokerControlledWriteExecutorPort,
} from './ToolBrokerControlledWriteAction'

const tenantId = '11111111-1111-4111-8111-111111111111'
const proposalId = '22222222-2222-4222-8222-222222222222'
const commandId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const hatId = '55555555-5555-4555-8555-555555555555'
const proposalHash = 'a'.repeat(64)

function bundle(status: ToolBrokerWriteProposalArtifact['status']): StoredToolBrokerWriteBundle {
  const proposal: ToolBrokerWriteProposalArtifact = {
    schema: 'sara.toolbroker.write-proposal.v1',
    id: proposalId,
    tenant_id: tenantId,
    created_by: { type: 'agent', id: userId },
    origin: {
      source: 'chat',
      requested_by_user_id: userId,
      thread_id: null,
      user_message_id: null,
      broker_run_id: null,
      tool_session_id: null,
      trace_id: null,
      intent_text: 'Update one external record.',
      selected_refs: [],
      evidence_refs: [],
      active_hat_id: hatId,
      agent_session_id: null,
      agent_session_run_id: null,
    } as ToolBrokerWriteProposalArtifact['origin'],
    capability: {
      id: 'record.update',
      version: '1.0.0',
      graph_snapshot_id: proposalId,
      graph_hash: 'b'.repeat(64),
    },
    target: {
      provider_key: 'provider',
      connection_id: commandId,
      resource_key: 'records',
      action_key: 'record.update',
    },
    risk: 'external',
    confirmation_policy: {
      version: 'sara.toolbroker.write-policy.v1',
      gate: 'proposal_required',
      explicit_human_confirmation_required: true,
      reason: 'External writes require confirmation.',
      hash: 'c'.repeat(64),
    },
    status,
    parameters: { semantic_value: 'safe' },
    preconditions: {
      expected_decision_id: commandId,
      expected_write_authorization_revision: 1,
      compensation: buildToolBrokerWriteCompensation('update'),
    },
    preview: {
      summary: 'Update one record.',
      changes: [{ field: 'name', before: 'Old', after: 'New' }],
      warnings: [],
      affected_refs: ['record:1'],
    },
    idempotency_key: 'controlled-write-test',
    proposal_hash: proposalHash,
    expires_at: '2026-07-13T12:00:00.000Z',
    confirmed_by: { type: 'human', id: userId },
    confirmed_at: '2026-07-13T10:01:00.000Z',
    cancelled_by: null,
    cancelled_at: null,
    created_at: '2026-07-13T10:00:00.000Z',
    updated_at: '2026-07-13T10:01:00.000Z',
  }
  const command: ToolBrokerWriteCommandArtifact = {
    schema: 'sara.toolbroker.write-command.v1',
    id: commandId,
    tenant_id: tenantId,
    proposal_id: proposalId,
    status: status === 'succeeded' ? 'succeeded' : 'confirmed',
    idempotency_key: 'controlled-write-command-test',
    command_hash: 'd'.repeat(64),
    action_log_id: null,
    trace_id: null,
    result: null,
    error: null,
    provider_request_started_at: null,
    completed_at: status === 'succeeded' ? '2026-07-13T10:02:00.000Z' : null,
    created_at: '2026-07-13T10:01:00.000Z',
    updated_at: '2026-07-13T10:01:00.000Z',
  }
  return {
    proposal,
    command,
    mechanics: {
      kind: 'uconnector',
      connection_id: commandId,
      activation_id: proposalId,
      operation_binding_id: userId,
      operation_role: 'update',
      credential_revision: 1,
      write_authorization_revision: 1,
      auth_config_fingerprint: 'hidden',
      activation_updated_at: '2026-07-13T10:00:00.000Z',
      binding_updated_at: '2026-07-13T10:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: '1',
      provider_payload: { hidden: true },
    },
  }
}

function repository(value: StoredToolBrokerWriteBundle): ToolBrokerWriteArtifactRepository {
  return {
    get: vi.fn(async () => value),
  } as unknown as ToolBrokerWriteArtifactRepository
}

function executor(result: StoredToolBrokerWriteBundle): ToolBrokerControlledWriteExecutorPort {
  return { execute: vi.fn(async () => result) }
}

describe('ToolBrokerControlledWriteAction', () => {
  it('plans and executes through the canonical CoreEngine action boundary', async () => {
    const intent = coreIntentSchema.parse({
      intent: 'proposals.execute',
      payload: {
        proposal_id: proposalId,
        execution_kind: 'tool_broker_controlled_write',
        expected_proposal_hash: proposalHash,
        expected_command_id: commandId,
      },
    })
    const plan = buildPlanFromIntent(intent)
    const controlledWriteAction = {
      execute: vi.fn(async () => ({
        proposal_id: proposalId,
        proposal_status: 'succeeded' as const,
        command_id: commandId,
        command_status: 'succeeded',
        mutation_count: 1 as const,
      })),
    }

    const result = await executePlan({
      context: {
        tenant_id: tenantId,
        hat_id: hatId,
        actor: { type: 'user', id: userId },
        principal: { type: 'human', id: userId },
      },
      plan,
      gate: 'instant',
      traceId: proposalId,
      source: 'ui',
      controlledWriteAction,
    })

    expect(plan.actions).toEqual([
      {
        type: 'tool_broker.controlled_write.execute',
        payload: {
          proposal_id: proposalId,
          execution_kind: 'tool_broker_controlled_write',
          expected_proposal_hash: proposalHash,
          expected_command_id: commandId,
        },
      },
    ])
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(controlledWriteAction.execute).toHaveBeenCalledWith({
      tenantId,
      proposalId,
      expectedProposalHash: proposalHash,
      expectedCommandId: commandId,
      executionActor: { type: 'human', id: userId },
      hatId,
    })
    expect(JSON.stringify(result)).not.toContain('provider_payload')
  })

  it('validates the displayed proposal, command, and frozen hat before dispatch', async () => {
    const pending = bundle('confirmed')
    const completed = bundle('succeeded')
    const execute = executor(completed)
    const action = new ToolBrokerControlledWriteAction(repository(pending), execute, () => true)

    const result = await action.execute({
      tenantId,
      proposalId,
      expectedProposalHash: proposalHash,
      expectedCommandId: commandId,
      executionActor: { type: 'human', id: userId },
      hatId,
    })

    expect(result).toEqual({
      proposal_id: proposalId,
      proposal_status: 'succeeded',
      command_id: commandId,
      command_status: 'succeeded',
      mutation_count: 1,
    })
    expect(execute.execute).toHaveBeenCalledWith({
      tenantId,
      proposalId,
      expectedProposalHash: proposalHash,
      expectedCommandId: commandId,
      executionActor: { type: 'human', id: userId },
      hatId,
    })
  })

  it.each([
    { expectedProposalHash: 'e'.repeat(64), expectedCommandId: commandId, requestedHatId: hatId },
    { expectedProposalHash: proposalHash, expectedCommandId: proposalId, requestedHatId: hatId },
    {
      expectedProposalHash: proposalHash,
      expectedCommandId: commandId,
      requestedHatId: proposalId,
    },
  ])('fails closed when immutable execution context changed', async (mismatch) => {
    const execute = executor(bundle('succeeded'))
    const action = new ToolBrokerControlledWriteAction(
      repository(bundle('confirmed')),
      execute,
      () => true
    )

    await expect(
      action.execute({
        tenantId,
        proposalId,
        expectedProposalHash: mismatch.expectedProposalHash,
        expectedCommandId: mismatch.expectedCommandId,
        executionActor: { type: 'human', id: userId },
        hatId: mismatch.requestedHatId,
      })
    ).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
    } satisfies Partial<ToolBrokerWriteError>)
    expect(execute.execute).not.toHaveBeenCalled()
  })

  it('rejects a different authenticated human even when proposal identifiers match', async () => {
    const foreign = bundle('confirmed')
    foreign.proposal.origin.requested_by_user_id = proposalId
    const execute = executor(bundle('succeeded'))
    const action = new ToolBrokerControlledWriteAction(repository(foreign), execute, () => true)

    await expect(
      action.execute({
        tenantId,
        proposalId,
        expectedProposalHash: proposalHash,
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: userId },
        hatId,
      })
    ).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
    } satisfies Partial<ToolBrokerWriteError>)
    expect(execute.execute).not.toHaveBeenCalled()
  })

  it('returns a bounded terminal replay without re-entering the executor', async () => {
    const terminal = bundle('succeeded')
    const execute = executor(terminal)
    const action = new ToolBrokerControlledWriteAction(repository(terminal), execute, () => true)

    const result = await action.execute({
      tenantId,
      proposalId,
      expectedProposalHash: proposalHash,
      expectedCommandId: commandId,
      executionActor: { type: 'human', id: userId },
      hatId,
    })

    expect(result.proposal_status).toBe('succeeded')
    expect(JSON.stringify(result)).not.toContain('mechanics')
    expect(JSON.stringify(result)).not.toContain('provider_payload')
    expect(execute.execute).not.toHaveBeenCalled()
  })

  it('keeps the CoreEngine action default-off for non-allowlisted tenants', async () => {
    const execute = executor(bundle('succeeded'))
    const action = new ToolBrokerControlledWriteAction(
      repository(bundle('confirmed')),
      execute,
      () => false
    )

    await expect(
      action.execute({
        tenantId,
        proposalId,
        expectedProposalHash: proposalHash,
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: userId },
        hatId,
      })
    ).rejects.toMatchObject({
      code: 'WRITE_EXECUTION_DISABLED',
    } satisfies Partial<ToolBrokerWriteError>)
    expect(execute.execute).not.toHaveBeenCalled()
  })
})
