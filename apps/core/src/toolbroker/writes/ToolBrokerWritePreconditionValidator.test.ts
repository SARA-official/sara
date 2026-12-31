import { describe, expect, it, vi } from 'vitest'
import type { StoredToolBrokerWriteBundle } from './ToolBrokerWriteArtifactStore'
import { buildToolBrokerWriteCompensation } from './contracts'
import {
  ToolBrokerWritePreconditionValidator,
  type ToolBrokerWriteRolloutPort,
} from './ToolBrokerWritePreconditionValidator'

type EffectiveWriteRollout = Awaited<ReturnType<ToolBrokerWriteRolloutPort['getEffectiveRollout']>>

const tenantId = '11111111-1111-4111-8111-111111111111'
const decisionId = '22222222-2222-4222-8222-222222222222'

function emptyDatabase() {
  const chain: Record<string, any> = {}
  for (const method of ['select', 'where', 'innerJoin']) chain[method] = vi.fn(() => chain)
  chain.executeTakeFirst = vi.fn(async () => undefined)
  return { selectFrom: vi.fn(() => chain) }
}

function databaseWithConnection(connection: Record<string, unknown>) {
  return {
    selectFrom: vi.fn((table: string) => {
      const chain: Record<string, any> = {}
      for (const method of ['select', 'where', 'innerJoin']) chain[method] = vi.fn(() => chain)
      chain.executeTakeFirst = vi.fn(async () =>
        table === 'uconnector_connection' ? connection : undefined
      )
      return chain
    }),
  }
}

function bundle(): StoredToolBrokerWriteBundle {
  return {
    proposal: {
      schema: 'sara.toolbroker.write-proposal.v1',
      id: '33333333-3333-4333-8333-333333333333',
      tenant_id: tenantId,
      created_by: { type: 'agent', id: '44444444-4444-4444-8444-444444444444' },
      origin: {
        source: 'chat',
        requested_by_user_id: '55555555-5555-4555-8555-555555555555',
        active_hat_id: '66666666-6666-4666-8666-666666666666',
        agent_session_id: null,
        agent_session_run_id: null,
        thread_id: null,
        user_message_id: null,
        broker_run_id: null,
        tool_session_id: null,
        trace_id: null,
        intent_text: 'Create one record.',
        selected_refs: [],
        evidence_refs: [],
      },
      capability: {
        id: 'provider.record.semantic',
        version: '1.0.0',
        graph_snapshot_id: '77777777-7777-4777-8777-777777777777',
        graph_hash: 'a'.repeat(64),
      },
      target: {
        provider_key: 'provider',
        connection_id: '88888888-8888-4888-8888-888888888888',
        resource_key: 'records',
        action_key: 'records.create',
      },
      risk: 'external',
      confirmation_policy: {
        version: 'sara.toolbroker.write-policy.v1',
        gate: 'proposal_required',
        explicit_human_confirmation_required: true,
        reason: 'External writes require confirmation.',
        hash: 'b'.repeat(64),
      },
      status: 'confirmed',
      parameters: {},
      preconditions: {
        expected_decision_id: decisionId,
        expected_write_authorization_revision: 1,
        compensation: buildToolBrokerWriteCompensation('create'),
      },
      preview: { summary: 'Create one record.', changes: [], warnings: [], affected_refs: [] },
      idempotency_key: 'controlled-write:test',
      proposal_hash: 'c'.repeat(64),
      expires_at: '2099-01-01T00:00:00.000Z',
      confirmed_by: { type: 'human', id: '55555555-5555-4555-8555-555555555555' },
      confirmed_at: '2026-07-13T08:00:00.000Z',
      cancelled_by: null,
      cancelled_at: null,
      created_at: '2026-07-13T07:59:00.000Z',
      updated_at: '2026-07-13T08:00:00.000Z',
    },
    command: {
      schema: 'sara.toolbroker.write-command.v1',
      id: '99999999-9999-4999-8999-999999999999',
      tenant_id: tenantId,
      proposal_id: '33333333-3333-4333-8333-333333333333',
      status: 'confirmed',
      idempotency_key: 'controlled-write-command:test',
      command_hash: 'd'.repeat(64),
      action_log_id: null,
      trace_id: null,
      result: null,
      error: null,
      provider_request_started_at: null,
      completed_at: null,
      created_at: '2026-07-13T08:00:00.000Z',
      updated_at: '2026-07-13T08:00:00.000Z',
    },
    mechanics: {
      kind: 'uconnector',
      connection_id: '88888888-8888-4888-8888-888888888888',
      activation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      operation_binding_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      operation_role: 'create',
      credential_revision: 1,
      write_authorization_revision: 1,
      auth_config_fingerprint: 'fingerprint',
      activation_updated_at: '2026-07-13T07:00:00.000Z',
      binding_updated_at: '2026-07-13T07:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: null,
      provider_payload: {},
    },
  }
}

describe('ToolBrokerWritePreconditionValidator rollout fencing', () => {
  it.each(['missing', 'changed restoration', 'changed preview'] as const)(
    'rejects a connector proposal with %s preimage state before querying execution authority',
    async (scenario) => {
      const stored = bundle()
      stored.mechanics = {
        kind: 'connector_binding',
        connection_id: stored.mechanics.connection_id,
        legacy_connection_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        capability: { id: 'crm.deal.update', version: '1.0.0' },
        definition: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', hash: 'a'.repeat(64) },
        adapter: { id: 'pipedrive.crm.deal.update', version: '1.0.0', manifest_hash: 'b'.repeat(64) },
        operation_key: 'deal.update',
        external_target: { resource_key: 'deal', external_id: '9' },
        config_revision: 1,
        credential_revision: 1,
        auth_verified_revision: 1,
        auth_config_fingerprint: 'c'.repeat(64),
        write_authorization_revision: 1,
        parameters: { status: 'won' },
        ...(scenario === 'missing' ? {} : {
          preimage: { values: { status: 'open' as const }, remote_hash: 'd'.repeat(64), observed_at: '2026-10-08T13:00:00.000Z' },
        }),
      }
      stored.proposal.preview.changes = [{ field: 'status', before: scenario === 'changed preview' ? 'lost' : 'open', after: 'won' }]
      stored.proposal.preconditions.compensation = {
        ...buildToolBrokerWriteCompensation('update'),
        previous_values: { status: scenario === 'changed restoration' ? 'lost' : 'open' },
        remote_preimage_hash: 'd'.repeat(64),
      }
      const db = emptyDatabase()
      const rollout = { getEffectiveRollout: vi.fn() }
      const validator = new ToolBrokerWritePreconditionValidator(db as any, rollout)
      const result = await validator.validate({ tenantId, bundle: stored, now: new Date('2026-10-08T13:01:00.000Z') })
      expect(result).toMatchObject({ valid: false, issues: [{ code: scenario === 'missing' ? 'TARGET_PREIMAGE_MISSING' : 'TARGET_PREIMAGE_MISMATCH' }] })
      expect(db.selectFrom).not.toHaveBeenCalled()
      expect(rollout.getEffectiveRollout).not.toHaveBeenCalled()
    }
  )

  it('fails closed when the exact capability version is emergency-disabled', async () => {
    const validator = new ToolBrokerWritePreconditionValidator(emptyDatabase() as any, {
      getEffectiveRollout: vi.fn(
        async (): Promise<EffectiveWriteRollout> => ({
          execution_allowed: false,
          stage: 'disabled',
          emergency_disabled: true,
          decision_id: decisionId,
        })
      ),
    })

    const result = await validator.validate({
      tenantId,
      bundle: bundle(),
      now: new Date('2026-07-13T08:01:00.000Z'),
    })

    expect(result.valid).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'ROLLOUT_EXECUTION_DISABLED' })])
    )
  })

  it('fails closed when the governed rollout decision changed', async () => {
    const validator = new ToolBrokerWritePreconditionValidator(emptyDatabase() as any, {
      getEffectiveRollout: vi.fn(
        async (): Promise<EffectiveWriteRollout> => ({
          execution_allowed: true,
          stage: 'canary',
          emergency_disabled: false,
          decision_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        })
      ),
    })

    const result = await validator.validate({
      tenantId,
      bundle: bundle(),
      now: new Date('2026-07-13T08:01:00.000Z'),
    })

    expect(result.valid).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'ROLLOUT_DECISION_CHANGED' })])
    )
  })

  it('fails closed when connection write access is disabled after confirmation', async () => {
    const validator = new ToolBrokerWritePreconditionValidator(
      databaseWithConnection({
        id: bundle().mechanics.connection_id,
        status: 'connected',
        credential_revision: 1,
        auth_state: 'verified',
        auth_verified_revision: 1,
        auth_config_fingerprint: 'fingerprint',
        auth_verified_config_fingerprint: 'fingerprint',
        writes_enabled: false,
        write_authorization_revision: 1,
      }) as any,
      {
        getEffectiveRollout: vi.fn(async () => ({
          execution_allowed: true,
          stage: null,
          emergency_disabled: false,
          decision_id: decisionId,
        })),
      }
    )

    const result = await validator.validate({
      tenantId,
      bundle: bundle(),
      now: new Date('2026-07-13T08:01:00.000Z'),
    })

    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'CONNECTION_WRITE_ACCESS_DISABLED' }),
      ])
    )
  })

  it('fails closed when the connection write-authorization revision changes', async () => {
    const validator = new ToolBrokerWritePreconditionValidator(
      databaseWithConnection({
        id: bundle().mechanics.connection_id,
        status: 'connected',
        credential_revision: 1,
        auth_state: 'verified',
        auth_verified_revision: 1,
        auth_config_fingerprint: 'fingerprint',
        auth_verified_config_fingerprint: 'fingerprint',
        writes_enabled: true,
        write_authorization_revision: 2,
      }) as any,
      {
        getEffectiveRollout: vi.fn(async () => ({
          execution_allowed: true,
          stage: null,
          emergency_disabled: false,
          decision_id: decisionId,
        })),
      }
    )

    const result = await validator.validate({
      tenantId,
      bundle: bundle(),
      now: new Date('2026-07-13T08:01:00.000Z'),
    })

    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'WRITE_AUTHORIZATION_CHANGED' })])
    )
  })
})
