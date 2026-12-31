import { describe, expect, it, vi } from 'vitest'
import { getDatabase } from '../../config/database'
import type { StoredToolBrokerWriteBundle } from './ToolBrokerWriteArtifactStore'
import {
  TOOL_BROKER_WRITE_DISPATCH_CLAIM_SCHEMA,
  ToolBrokerWriteDispatchFence,
  matchesToolBrokerWriteDispatchClaim,
  type ToolBrokerWriteDispatchClaim,
  type ToolBrokerWriteDispatchFenceStore,
} from './ToolBrokerWriteDispatchFence'
import { buildToolBrokerWriteCompensation } from './contracts'

const ids = {
  tenant: '11111111-1111-4111-8111-111111111111',
  proposal: '22222222-2222-4222-8222-222222222222',
  command: '33333333-3333-4333-8333-333333333333',
  action: '44444444-4444-4444-8444-444444444444',
  decision: '55555555-5555-4555-8555-555555555555',
  actor: '66666666-6666-4666-8666-666666666666',
  hat: '77777777-7777-4777-8777-777777777777',
}

function bundle(): StoredToolBrokerWriteBundle {
  return {
    proposal: {
      schema: 'sara.toolbroker.write-proposal.v1',
      id: ids.proposal,
      tenant_id: ids.tenant,
      created_by: { type: 'agent', id: ids.actor },
      origin: {
        source: 'chat',
        requested_by_user_id: ids.actor,
        active_hat_id: ids.hat,
        agent_session_id: null,
        agent_session_run_id: null,
        thread_id: null,
        user_message_id: null,
        broker_run_id: null,
        tool_session_id: null,
        trace_id: null,
        intent_text: 'Create one external record.',
        selected_refs: [],
        evidence_refs: [],
      },
      capability: {
        id: 'provider.record.semantic',
        version: '1.0.0',
        graph_snapshot_id: ids.proposal,
        graph_hash: 'a'.repeat(64),
      },
      target: {
        provider_key: 'provider',
        connection_id: ids.command,
        resource_key: 'records',
        action_key: 'records.create',
      },
      risk: 'external',
      confirmation_policy: {
        version: 'sara.toolbroker.write-policy.v1',
        gate: 'proposal_required',
        explicit_human_confirmation_required: true,
        reason: 'Human confirmation required.',
        hash: 'b'.repeat(64),
      },
      status: 'executing',
      parameters: {},
      preconditions: {
        expected_decision_id: ids.decision,
        expected_write_authorization_revision: 1,
        compensation: buildToolBrokerWriteCompensation('create'),
      },
      preview: { summary: 'Create one record.', changes: [], warnings: [], affected_refs: [] },
      idempotency_key: 'dispatch-fence-test',
      proposal_hash: 'c'.repeat(64),
      expires_at: '2099-01-01T00:00:00.000Z',
      confirmed_by: { type: 'human', id: ids.actor },
      confirmed_at: '2026-07-13T08:00:00.000Z',
      cancelled_by: null,
      cancelled_at: null,
      created_at: '2026-07-13T07:59:00.000Z',
      updated_at: '2026-07-13T08:00:00.000Z',
    },
    command: {
      schema: 'sara.toolbroker.write-command.v1',
      id: ids.command,
      tenant_id: ids.tenant,
      proposal_id: ids.proposal,
      status: 'executing',
      idempotency_key: 'dispatch-fence-command',
      command_hash: 'd'.repeat(64),
      action_log_id: ids.action,
      trace_id: ids.hat,
      result: null,
      error: null,
      provider_request_started_at: '2026-07-13T08:00:00.000Z',
      completed_at: null,
      created_at: '2026-07-13T08:00:00.000Z',
      updated_at: '2026-07-13T08:00:00.000Z',
    },
    mechanics: {
      kind: 'uconnector',
      connection_id: ids.command,
      activation_id: ids.proposal,
      operation_binding_id: ids.actor,
      operation_role: 'create',
      credential_revision: 1,
      write_authorization_revision: 1,
      auth_config_fingerprint: 'fingerprint',
      activation_updated_at: '2026-07-13T08:00:00.000Z',
      binding_updated_at: '2026-07-13T08:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: null,
      provider_payload: {},
    },
  }
}

function claim(value = bundle()): ToolBrokerWriteDispatchClaim {
  const common: ToolBrokerWriteDispatchClaim = {
    schema: TOOL_BROKER_WRITE_DISPATCH_CLAIM_SCHEMA,
    state: 'in_flight',
    claim_id: '88888888-8888-4888-8888-888888888888',
    tenant_id: ids.tenant,
    proposal_id: ids.proposal,
    proposal_hash: value.proposal.proposal_hash,
    command_id: ids.command,
    command_hash: value.command!.command_hash,
    action_log_id: ids.action,
    idempotency_key: value.command!.idempotency_key,
    capability_id: value.proposal.capability.id,
    capability_version: value.proposal.capability.version,
    capability_graph_snapshot_id: value.proposal.capability.graph_snapshot_id,
    capability_graph_hash: value.proposal.capability.graph_hash,
    expected_decision_id: ids.decision,
    connection_id: value.mechanics.connection_id,
    connection_updated_at: '2026-07-13T08:00:00.000Z',
    credential_api_key_id: null,
    credential_updated_at: null,
    credential_revision: value.mechanics.credential_revision,
    write_authorization_revision: value.mechanics.write_authorization_revision,
    claimed_at: '2026-07-13T08:00:01.000Z',
  }
  return value.mechanics.kind === 'uconnector'
    ? {
        ...common,
        activation_id: value.mechanics.activation_id,
        activation_updated_at: value.mechanics.activation_updated_at,
        operation_binding_id: value.mechanics.operation_binding_id,
        binding_updated_at: value.mechanics.binding_updated_at,
        target_record_id: value.mechanics.target_record_id,
        target_record_payload_hash: value.mechanics.target_record_payload_hash,
      }
    : {
        ...common,
        mechanics_kind: value.mechanics.kind,
        mechanics_hash: 'a'.repeat(64),
        legacy_connection_id: value.mechanics.legacy_connection_id,
        definition_id: value.mechanics.definition.id,
        definition_hash: value.mechanics.definition.hash,
        adapter_id: value.mechanics.adapter.id,
        adapter_version: value.mechanics.adapter.version,
        adapter_manifest_hash: value.mechanics.adapter.manifest_hash,
        operation_key: value.mechanics.operation_key,
        external_target: value.mechanics.external_target,
        parameters: value.mechanics.parameters,
        config_revision: value.mechanics.config_revision,
        auth_verified_revision: value.mechanics.auth_verified_revision,
        auth_config_fingerprint: value.mechanics.auth_config_fingerprint,
      }
}

function store(value = bundle()): ToolBrokerWriteDispatchFenceStore {
  return {
    withLockedState: vi.fn(async (_input, operation) => ({
      value: await operation({ db: getDatabase(), bundle: value }),
      claim: claim(value),
    })),
    withProviderDispatchFence: vi.fn(async (input, operation) =>
      operation({ db: getDatabase(), bundle: value, claim: input.claim })
    ),
  }
}

function request(operation = vi.fn(async () => 'sent')) {
  return {
    tenantId: ids.tenant,
    proposalId: ids.proposal,
    commandId: ids.command,
    actionLogId: ids.action,
    expectedDecisionId: ids.decision,
    operation,
  }
}

describe('ToolBrokerWriteDispatchFence', () => {
  it('round-trips structured connector-binding claim fields without reference equality', () => {
    const expected = {
      ...claim(),
      mechanics_kind: 'connector_binding' as const,
      mechanics_hash: 'a'.repeat(64),
      legacy_connection_id: ids.activation,
      definition_id: ids.proposal,
      definition_hash: 'b'.repeat(64),
      adapter_id: 'generic_http',
      adapter_version: '1.0.0',
      adapter_manifest_hash: 'c'.repeat(64),
      operation_key: 'deal.update' as const,
      external_target: { resource_key: 'deal' as const, external_id: 'deal-42' },
      parameters: { status: 'won' as const },
      config_revision: 3,
      auth_verified_revision: 4,
      auth_config_fingerprint: 'd'.repeat(64),
    }

    expect(matchesToolBrokerWriteDispatchClaim(JSON.parse(JSON.stringify(expected)), expected)).toBe(true)
    const changed = JSON.parse(JSON.stringify(expected))
    changed.parameters.status = 'lost'
    expect(matchesToolBrokerWriteDispatchClaim(changed, expected)).toBe(false)
  })

  it('runs the provider operation once only after locked final revalidation', async () => {
    const validate = vi.fn(async () => ({ valid: true, issues: [] }))
    const operation = vi.fn(async () => 'sent')
    const fence = new ToolBrokerWriteDispatchFence(
      store(),
      () => true,
      () => ({ validate })
    )

    await expect(fence.dispatch(request(operation))).resolves.toBe('sent')
    expect(validate).toHaveBeenCalledTimes(2)
    expect(operation).toHaveBeenCalledOnce()
  })

  it('commits the one-shot claim before holding the final dispatch transaction through provider I/O', async () => {
    let claimLockHeld = false
    let dispatchLockHeld = false
    const fenceStore: ToolBrokerWriteDispatchFenceStore = {
      withLockedState: vi.fn(async (_input, operation) => {
        claimLockHeld = true
        try {
          const value = bundle()
          return {
            value: await operation({ db: getDatabase(), bundle: value }),
            claim: claim(value),
          }
        } finally {
          claimLockHeld = false
        }
      }),
      withProviderDispatchFence: vi.fn(async (input, operation) => {
        dispatchLockHeld = true
        try {
          return await operation({
            db: getDatabase(),
            bundle: bundle(),
            claim: input.claim,
          })
        } finally {
          dispatchLockHeld = false
        }
      }),
    }
    const operation = vi.fn(async () => {
      expect(claimLockHeld).toBe(false)
      expect(dispatchLockHeld).toBe(true)
      return 'sent'
    })
    const fence = new ToolBrokerWriteDispatchFence(
      fenceStore,
      () => true,
      () => ({ validate: vi.fn(async () => ({ valid: true, issues: [] })) })
    )

    await expect(fence.dispatch(request(operation))).resolves.toBe('sent')
    expect(operation).toHaveBeenCalledOnce()
    expect(dispatchLockHeld).toBe(false)
  })

  it('applies the same final decision fence to exact-target delete mechanics', async () => {
    const destructive = bundle()
    destructive.proposal.risk = 'destructive'
    destructive.proposal.target.action_key = 'records.delete'
    destructive.proposal.preconditions.compensation = buildToolBrokerWriteCompensation('delete')
    destructive.mechanics.operation_role = 'delete'
    destructive.mechanics.target_external_id = 'record-42'
    destructive.mechanics.provider_payload = {}
    const validate = vi.fn(async () => ({ valid: true, issues: [] }))
    const operation = vi.fn(async () => 'deleted')
    const fence = new ToolBrokerWriteDispatchFence(
      store(destructive),
      () => true,
      () => ({ validate })
    )

    await expect(fence.dispatch(request(operation))).resolves.toBe('deleted')
    expect(validate).toHaveBeenCalledTimes(2)
    expect(operation).toHaveBeenCalledOnce()
  })

  it('blocks runtime disable and exact rollout CAS changes before provider dispatch', async () => {
    const operation = vi.fn(async () => 'sent')
    const disabled = new ToolBrokerWriteDispatchFence(
      store(),
      () => false,
      () => ({
        validate: vi.fn(),
      })
    )
    await expect(disabled.dispatch(request(operation))).rejects.toMatchObject({
      code: 'WRITE_EXECUTION_DISABLED',
    })

    const changed = bundle()
    changed.proposal.preconditions.expected_decision_id = ids.actor
    const cas = new ToolBrokerWriteDispatchFence(
      store(changed),
      () => true,
      () => ({
        validate: vi.fn(),
      })
    )
    await expect(cas.dispatch(request(operation))).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it('blocks a mismatched exact write-authorization revision before claiming dispatch', async () => {
    const changed = bundle()
    changed.proposal.preconditions.expected_write_authorization_revision = 2
    const validate = vi.fn(async () => ({ valid: true, issues: [] }))
    const operation = vi.fn(async () => 'sent')
    const fence = new ToolBrokerWriteDispatchFence(
      store(changed),
      () => true,
      () => ({ validate })
    )

    await expect(fence.dispatch(request(operation))).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
    })
    expect(validate).not.toHaveBeenCalled()
    expect(operation).not.toHaveBeenCalled()
  })

  it('rejects a durable claim that is not bound to the locked command', async () => {
    const value = bundle()
    const mismatched = claim(value)
    mismatched.action_log_id = ids.actor
    const fenceStore: ToolBrokerWriteDispatchFenceStore = {
      withLockedState: vi.fn(async (_input, operation) => ({
        value: await operation({ db: getDatabase(), bundle: value }),
        claim: mismatched,
      })),
      withProviderDispatchFence: vi.fn(),
    }
    const operation = vi.fn(async () => 'sent')
    const fence = new ToolBrokerWriteDispatchFence(
      fenceStore,
      () => true,
      () => ({ validate: vi.fn(async () => ({ valid: true, issues: [] })) })
    )

    await expect(fence.dispatch(request(operation))).rejects.toMatchObject({
      code: 'WRITE_EXECUTION_STATE_INVALID',
    })
    expect(operation).not.toHaveBeenCalled()
    expect(fenceStore.withProviderDispatchFence).not.toHaveBeenCalled()
  })

  it('revalidates after the durable claim and blocks a revocation committed before send', async () => {
    const validate = vi
      .fn()
      .mockResolvedValueOnce({ valid: true, issues: [] })
      .mockResolvedValueOnce({
        valid: false,
        issues: [
          {
            code: 'CONNECTION_WRITE_ACCESS_DISABLED',
            field: 'connection.writes_enabled',
            message: 'revoked',
          },
        ],
      })
    const operation = vi.fn(async () => 'sent')
    const fence = new ToolBrokerWriteDispatchFence(
      store(),
      () => true,
      () => ({ validate })
    )

    await expect(fence.dispatch(request(operation))).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
    })
    expect(validate).toHaveBeenCalledTimes(2)
    expect(operation).not.toHaveBeenCalled()
  })

  it('allows only one concurrent provider dispatch for a consumed command claim', async () => {
    const value = bundle()
    let consumed = false
    let queue = Promise.resolve()
    const fenceStore: ToolBrokerWriteDispatchFenceStore = {
      withLockedState: vi.fn(async (_input, lockedOperation) => {
        const previous = queue
        let releaseLock!: () => void
        queue = new Promise<void>((resolve) => {
          releaseLock = resolve
        })
        await previous
        try {
          if (consumed) {
            throw Object.assign(new Error('dispatch claim consumed'), {
              code: 'WRITE_EXECUTION_STATE_INVALID',
            })
          }
          const lockedValue = await lockedOperation({ db: getDatabase(), bundle: value })
          consumed = true
          return { value: lockedValue, claim: claim(value) }
        } finally {
          releaseLock()
        }
      }),
      withProviderDispatchFence: vi.fn(async (input, lockedOperation) =>
        lockedOperation({ db: getDatabase(), bundle: value, claim: input.claim })
      ),
    }
    let releaseProvider!: (value: string) => void
    const operation = vi.fn(
      async () =>
        new Promise<string>((resolve) => {
          releaseProvider = resolve
        })
    )
    const fence = new ToolBrokerWriteDispatchFence(
      fenceStore,
      () => true,
      () => ({ validate: vi.fn(async () => ({ valid: true, issues: [] })) })
    )

    const first = fence.dispatch(request(operation))
    await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce())
    await expect(fence.dispatch(request(operation))).rejects.toMatchObject({
      code: 'WRITE_EXECUTION_STATE_INVALID',
    })
    releaseProvider('sent')
    await expect(first).resolves.toBe('sent')
    expect(operation).toHaveBeenCalledOnce()
  })

  it('blocks policy, credential, source, or emergency-disable issues returned by the lock-scoped validator', async () => {
    const operation = vi.fn(async () => 'sent')
    const validate = vi.fn(async () => ({
      valid: false,
      issues: [
        { code: 'CREDENTIAL_ROTATED', field: 'credential_revision', message: 'changed' },
        { code: 'ROLLOUT_EXECUTION_DISABLED', field: 'rollout', message: 'disabled' },
      ],
    }))
    const fence = new ToolBrokerWriteDispatchFence(
      store(),
      () => true,
      () => ({ validate })
    )

    await expect(fence.dispatch(request(operation))).rejects.toMatchObject({
      code: 'WRITE_REVALIDATION_FAILED',
    })
    expect(operation).not.toHaveBeenCalled()
  })
})
