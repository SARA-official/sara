import { describe, expect, it, vi } from 'vitest'
import type { StoredToolBrokerWriteBundle } from './ToolBrokerWriteArtifactStore'
import { ControlledWriteCanaryError } from './ControlledWriteCanaryContracts'
import {
  ProductionControlledWriteCanaryPort,
  type ProductionControlledWriteCanaryDependencies,
} from './ProductionControlledWriteCanaryPort'

const ids = {
  tenant: '11111111-1111-4111-8111-111111111111',
  actor: '22222222-2222-4222-8222-222222222222',
  hat: '33333333-3333-4333-8333-333333333333',
  connection: '44444444-4444-4444-8444-444444444444',
  decision: '55555555-5555-4555-8555-555555555555',
  proposal: '66666666-6666-4666-8666-666666666666',
  command: '77777777-7777-4777-8777-777777777777',
  action: '88888888-8888-4888-8888-888888888888',
}

const identity = {
  tenantId: ids.tenant,
  actorId: ids.actor,
  activeHatId: ids.hat,
  connectionId: ids.connection,
  capabilityId: 'uconnector.governed-write',
  capabilityVersion: '1.0.0',
  expectedDecisionId: ids.decision,
  providerKey: 'dolibarr',
  resourceKey: 'agendaevents' as const,
}

function bundle(status: 'confirmed' | 'succeeded' = 'succeeded'): StoredToolBrokerWriteBundle {
  return {
    proposal: {
      schema: 'sara.toolbroker.write-proposal.v1',
      id: ids.proposal,
      tenant_id: ids.tenant,
      created_by: { type: 'human', id: ids.actor },
      origin: {
        source: 'ui',
        requested_by_user_id: ids.actor,
        active_hat_id: ids.hat,
        agent_session_id: null,
        agent_session_run_id: null,
        thread_id: null,
        user_message_id: null,
        broker_run_id: null,
        tool_session_id: null,
        trace_id: null,
        intent_text: 'Create one standalone agenda event.',
        selected_refs: [],
        evidence_refs: [],
      },
      capability: {
        id: identity.capabilityId,
        version: identity.capabilityVersion,
        graph_snapshot_id: ids.proposal,
        graph_hash: 'a'.repeat(64),
      },
      target: {
        provider_key: 'uconnector',
        connection_id: ids.connection,
        resource_key: identity.resourceKey,
        action_key: 'agendaevents.create',
      },
      risk: 'external',
      confirmation_policy: {
        version: 'sara.toolbroker.write-policy.v1',
        gate: 'proposal_required',
        explicit_human_confirmation_required: true,
        reason: 'Human confirmation required.',
        hash: 'b'.repeat(64),
      },
      status,
      parameters: {},
      preconditions: {
        expected_decision_id: ids.decision,
        expected_write_authorization_revision: 1,
        compensation: {
          schema: 'sara.toolbroker.write-compensation.v1',
          strategy: 'delete_created_record',
          automatic_execution_allowed: false,
          requires_new_confirmation: true,
          ambiguous_outcome_requires_reconciliation: true,
        },
      },
      preview: { summary: 'Create event.', changes: [], warnings: [], affected_refs: [] },
      idempotency_key: 'canary-create',
      proposal_hash: 'c'.repeat(64),
      expires_at: '2026-07-15T08:10:00.000Z',
      confirmed_by: { type: 'human', id: ids.actor },
      confirmed_at: '2026-07-15T08:00:00.000Z',
      cancelled_by: null,
      cancelled_at: null,
      created_at: '2026-07-15T08:00:00.000Z',
      updated_at: '2026-07-15T08:00:00.000Z',
    },
    command: {
      schema: 'sara.toolbroker.write-command.v1',
      id: ids.command,
      tenant_id: ids.tenant,
      proposal_id: ids.proposal,
      status,
      idempotency_key: 'canary-command',
      command_hash: 'd'.repeat(64),
      action_log_id: status === 'succeeded' ? ids.action : null,
      trace_id: status === 'succeeded' ? ids.action : null,
      result: status === 'succeeded' ? { provider_status: 200 } : null,
      error: null,
      provider_request_started_at: status === 'succeeded' ? '2026-07-15T08:00:01.000Z' : null,
      completed_at: status === 'succeeded' ? '2026-07-15T08:00:02.000Z' : null,
      created_at: '2026-07-15T08:00:00.000Z',
      updated_at: '2026-07-15T08:00:02.000Z',
    },
    mechanics: {
      kind: 'uconnector',
      connection_id: ids.connection,
      activation_id: ids.proposal,
      operation_binding_id: ids.command,
      operation_role: 'create',
      credential_revision: 1,
      write_authorization_revision: 1,
      auth_config_fingerprint: 'fingerprint',
      activation_updated_at: '2026-07-15T08:00:00.000Z',
      binding_updated_at: '2026-07-15T08:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: null,
      provider_payload: {},
    },
  }
}

function dependencies() {
  const stored = bundle()
  const result = {
    authorization: {
      authorize: vi.fn(async () => ({
        tenantId: ids.tenant,
        userId: ids.actor,
        tenantRole: 'admin',
        isPlatformAdmin: false,
      })),
    },
    resolver: {
      resolve: vi.fn(async () => ({
        status: 'awaiting_confirmation' as const,
        proposal: stored.proposal,
        command_id: null,
        preparation: {
          operation_role: 'create' as const,
          can_prepare: true,
          missing_fields: [],
          field_evidence: [],
          warnings: [],
        },
        external_write_executed: false,
      })),
    },
    proposals: {
      confirm: vi.fn(async () => ({ proposal: stored.proposal, command_id: ids.command })),
    },
    core: { execute: vi.fn(async () => ({ status: 'success' as const })) },
    artifacts: { get: vi.fn(async () => stored) },
    audit: {
      verify: vi.fn(async () => ({
        valid: true,
        proposal_id: ids.proposal,
        command_id: ids.command,
        audit_id: 'audit-1',
        action_log_id: ids.action,
        external_ref: 'agenda-42',
      })),
    },
    graph: { getCurrentSnapshot: vi.fn() },
    connector: {
      listConnections: vi.fn(),
      listResources: vi.fn(),
      getResourceActivation: vi.fn(),
      executeReadOperation: vi.fn(),
    },
    rollout: {
      getCurrentAppliedDecision: vi.fn(),
      requestDecision: vi.fn(),
    },
  } satisfies ProductionControlledWriteCanaryDependencies
  return result
}

describe('ProductionControlledWriteCanaryPort', () => {
  it('fails before scope discovery when DB authorization rejects the actor or active hat', async () => {
    const deps = dependencies()
    deps.authorization.authorize.mockRejectedValue(
      new ControlledWriteCanaryError('CANARY_ACTOR_UNAUTHORIZED', 'Actor is not a tenant member.')
    )

    await expect(
      new ProductionControlledWriteCanaryPort(deps).assertScope(identity)
    ).rejects.toMatchObject({ code: 'CANARY_ACTOR_UNAUTHORIZED' })
    expect(deps.connector.listConnections).not.toHaveBeenCalled()
    expect(deps.graph.getCurrentSnapshot).not.toHaveBeenCalled()
  })

  it('prepares one bounded agenda event, confirms it as the explicit human, and returns the command', async () => {
    const deps = dependencies()
    const port = new ProductionControlledWriteCanaryPort(deps)

    await expect(
      port.prepareAndConfirmMutation({
        ...identity,
        operation: 'create',
        runId: 'SARA-CANARY-TEST',
        title: 'SARA-CANARY-TEST',
        startsAt: '2026-07-15T08:00:00.000Z',
        endsAt: '2026-07-15T08:15:00.000Z',
        targetExternalRef: null,
      })
    ).resolves.toEqual({ proposal_id: ids.proposal, command_id: ids.command })
    expect(deps.resolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: ids.tenant,
        connectionId: ids.connection,
        capabilityId: identity.capabilityId,
        capabilityVersion: identity.capabilityVersion,
        operationRole: 'create',
        knownFields: expect.objectContaining({ title: 'SARA-CANARY-TEST' }),
        origin: expect.objectContaining({
          requestedByUserId: ids.actor,
          activeHatId: ids.hat,
        }),
      })
    )
    expect(deps.proposals.confirm).toHaveBeenCalledWith({
      tenantId: ids.tenant,
      proposalId: ids.proposal,
      expectedProposalHash: 'c'.repeat(64),
      confirmedBy: { type: 'human', id: ids.actor },
    })
  })

  it('executes only through CoreEngine with immutable actor, hat, proposal, and command ids', async () => {
    const deps = dependencies()
    const result = await new ProductionControlledWriteCanaryPort(deps).executeConfirmedMutation({
      tenantId: ids.tenant,
      actorId: ids.actor,
      activeHatId: ids.hat,
      proposalId: ids.proposal,
      commandId: ids.command,
    })

    expect(result).toMatchObject({
      status: 'succeeded',
      external_ref: 'agenda-42',
      provider_mutation_dispatched: true,
      replayed: false,
    })
    expect(deps.core.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ui',
        lane: 'execution',
        tenant_id: ids.tenant,
        principal_type: 'human',
        principal_id: ids.actor,
        active_hat_id: ids.hat,
        raw_intent: {
          intent: 'proposals.execute',
          payload: {
            proposal_id: ids.proposal,
            execution_kind: 'tool_broker_controlled_write',
            expected_proposal_hash: 'c'.repeat(64),
            expected_command_id: ids.command,
          },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: ids.tenant })
    )
  })

  it('replays an exact terminal command through CoreEngine idempotency without dispatch', async () => {
    const deps = dependencies()
    const result = await new ProductionControlledWriteCanaryPort(deps).retryExactCommand({
      tenantId: ids.tenant,
      actorId: ids.actor,
      activeHatId: ids.hat,
      proposalId: ids.proposal,
      commandId: ids.command,
    })

    expect(result).toMatchObject({
      status: 'succeeded',
      replayed: true,
      provider_mutation_dispatched: false,
      external_ref: 'agenda-42',
    })
    expect(deps.core.execute).toHaveBeenCalledOnce()
    expect(deps.artifacts.get).toHaveBeenCalledTimes(2)
  })
})
