import { describe, expect, it } from 'vitest'
import {
  TOOL_BROKER_WRITE_LIMITS,
  assertResolvedWriteProposalInput,
  buildToolBrokerWriteCompensation,
  hashToolBrokerWriteValue,
  toolBrokerWriteMechanicsSchema,
  type ToolBrokerResolvedWriteProposalInput,
} from './contracts'
import { resolveToolBrokerWritePolicy } from './policy'

const ids = {
  tenant: '11111111-1111-4111-8111-111111111111',
  actor: '22222222-2222-4222-8222-222222222222',
  snapshot: '33333333-3333-4333-8333-333333333333',
  connection: '44444444-4444-4444-8444-444444444444',
  activation: '55555555-5555-4555-8555-555555555555',
  binding: '66666666-6666-4666-8666-666666666666',
}

function validInput(): ToolBrokerResolvedWriteProposalInput {
  return {
    semantic: {
      tenant_id: ids.tenant,
      created_by: { type: 'agent' as const, id: ids.actor },
      origin: {
        source: 'chat' as const,
        requested_by_user_id: ids.actor,
        active_hat_id: ids.binding,
        agent_session_id: null,
        agent_session_run_id: null,
        thread_id: null,
        user_message_id: null,
        broker_run_id: null,
        tool_session_id: null,
        trace_id: null,
        intent_text: 'Create an invoice for customer 42.',
        selected_refs: ['customer:42'],
        evidence_refs: [],
      },
      capability: {
        id: 'moco.invoice.create',
        version: '1.0.0',
        graph_snapshot_id: ids.snapshot,
        graph_hash: 'a'.repeat(64),
      },
      target: {
        provider_key: 'dynamic-provider',
        connection_id: ids.connection,
        resource_key: 'invoices',
        action_key: 'invoice.create',
      },
      risk: 'external' as const,
      parameters: { customer_ref: 'customer:42', amount: 1200 },
      preconditions: {
        expected_decision_id: ids.actor,
        expected_write_authorization_revision: 4,
        compensation: buildToolBrokerWriteCompensation('create'),
        customer_status: 'active',
      },
      preview: {
        summary: 'Create one invoice for customer 42.',
        changes: [{ field: 'invoice', after: 'new' }],
        warnings: [],
        affected_refs: ['customer:42'],
      },
      idempotency_key: 'chat-turn:invoice-create:42',
      expires_in_seconds: 300,
    },
    mechanics: {
      kind: 'uconnector' as const,
      connection_id: ids.connection,
      activation_id: ids.activation,
      operation_binding_id: ids.binding,
      operation_role: 'create' as const,
      credential_revision: 4,
      write_authorization_revision: 4,
      auth_config_fingerprint: 'auth-config-v4',
      activation_updated_at: '2026-07-13T08:00:00.000Z',
      binding_updated_at: '2026-07-13T08:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: null,
      provider_payload: { company_id: 42, net_total: 1200 },
    },
  }
}

function validConnectorInput(): ToolBrokerResolvedWriteProposalInput {
  const input: any = validInput()
  input.semantic.target = {
    provider_key: 'pipedrive',
    connection_id: ids.connection,
    resource_key: 'deals',
    action_key: 'deal.update',
  }
  input.semantic.capability = {
    id: 'crm.deal.update',
    version: '1.0.0',
    graph_snapshot_id: ids.snapshot,
    graph_hash: 'a'.repeat(64),
  }
  input.semantic.parameters = {
    intent: 'Update the deal status.',
    operation_role: 'update',
    known_fields: { status: 'won' },
    target_ref: 'deal-42',
  }
  input.semantic.preconditions.expected_write_authorization_revision = 7
  input.semantic.preconditions.target_ref = 'deal-42'
  input.semantic.preconditions.compensation = buildToolBrokerWriteCompensation('deal.update')
  input.mechanics = {
    kind: 'connector_binding',
    connection_id: ids.connection,
    legacy_connection_id: ids.activation,
    capability: { id: 'crm.deal.update', version: '1.0.0' },
    definition: { id: ids.binding, hash: 'b'.repeat(64) },
    adapter: { id: 'generic_http', version: '1.0.0', manifest_hash: 'c'.repeat(64) },
    operation_key: 'deal.update',
    external_target: { resource_key: 'deal', external_id: 'deal-42' },
    config_revision: 3,
    credential_revision: 4,
    auth_verified_revision: 4,
    auth_config_fingerprint: 'd'.repeat(64),
    write_authorization_revision: 7,
    parameters: { status: 'won' },
    preimage: {
      values: { status: 'open' },
      remote_hash: 'e'.repeat(64),
      observed_at: '2026-10-08T12:00:00.000Z',
    },
  }
  input.semantic.preview.changes = [{ field: 'status', before: 'open', after: 'won' }]
  input.semantic.preconditions.compensation = buildToolBrokerWriteCompensation('deal.update', {
    status: 'open',
    remote_hash: 'e'.repeat(64),
  })
  return input
}

describe('Tool Broker controlled-write contracts', () => {
  it('accepts bounded semantic input and keeps provider mechanics separate', () => {
    const parsed = assertResolvedWriteProposalInput(validInput())
    expect(parsed.semantic.target.action_key).toBe('invoice.create')
    expect(parsed.mechanics.provider_payload).toEqual({ company_id: 42, net_total: 1200 })
    expect(hashToolBrokerWriteValue(parsed.semantic.parameters)).toMatch(/^[a-f0-9]{64}$/)
  })

  it('rejects raw provider operation and credential material in model-facing parameters', () => {
    const input = validInput()
    input.semantic.parameters = {
      customer_ref: 'customer:42',
      http_method: 'POST',
      authorization: 'Bearer secret',
    }
    expect(() => assertResolvedWriteProposalInput(input)).toThrow(
      /provider mechanics or credential material/i
    )
  })

  it('rejects parameter payloads above the persistence budget', () => {
    const input = validInput()
    input.semantic.parameters = { text: 'x'.repeat(TOOL_BROKER_WRITE_LIMITS.parametersBytes) }
    expect(() => assertResolvedWriteProposalInput(input)).toThrow(/persistence budget/i)
  })

  it('accepts exact-target delete mechanics and assigns manual compensation', () => {
    const input: any = validInput()
    input.semantic.risk = 'destructive'
    input.mechanics.operation_role = 'delete'
    input.mechanics.target_external_id = 'invoice-42'
    input.mechanics.provider_payload = {}
    input.semantic.preconditions.compensation = buildToolBrokerWriteCompensation('delete')

    const parsed = assertResolvedWriteProposalInput(input)
    expect(parsed.mechanics).toMatchObject({
      operation_role: 'delete',
      target_external_id: 'invoice-42',
      provider_payload: {},
    })
    expect(parsed.semantic.preconditions.compensation).toMatchObject({
      strategy: 'manual_reconciliation',
      automatic_execution_allowed: false,
      requires_new_confirmation: true,
    })
  })

  it('rejects delete mechanics without an exact external target', () => {
    const input: any = validInput()
    input.semantic.risk = 'destructive'
    input.mechanics.operation_role = 'delete'
    input.mechanics.target_external_id = null
    input.mechanics.provider_payload = {}

    expect(() => assertResolvedWriteProposalInput(input)).toThrow(/exact external target/i)
  })

  it('accepts only the canonical, compiler-bound connector deal status update', () => {
    const input = validConnectorInput()
    const parsed = assertResolvedWriteProposalInput(input)
    expect(parsed.mechanics.kind).toBe('connector_binding')
    expect(parsed.semantic.target.resource_key).toBe('deals')

    const mismatched = validConnectorInput() as any
    mismatched.semantic.parameters.known_fields.status = 'lost'
    expect(() => assertResolvedWriteProposalInput(mismatched)).toThrow(/do not match exactly/i)

    const mismatchedTarget = validConnectorInput() as any
    mismatchedTarget.semantic.preconditions.target_ref = 'deal-43'
    expect(() => assertResolvedWriteProposalInput(mismatchedTarget)).toThrow(/do not match exactly/i)

    const unsafeTarget = validConnectorInput() as any
    unsafeTarget.mechanics.external_target.external_id = '../accounts/1'
    expect(() => assertResolvedWriteProposalInput(unsafeTarget)).toThrow()
  })

  it('keeps historical connector mechanics readable but requires a preimage for new proposals', () => {
    const input = validConnectorInput()
    const legacyMechanics = { ...input.mechanics } as any
    delete legacyMechanics.preimage
    expect(toolBrokerWriteMechanicsSchema.parse(legacyMechanics)).toEqual(legacyMechanics)

    const missingPreimage = validConnectorInput() as any
    delete missingPreimage.mechanics.preimage
    expect(() => assertResolvedWriteProposalInput(missingPreimage)).toThrow(/requires a captured remote preimage/i)
  })

  it('requires preview and restore compensation to match the exact status preimage', () => {
    const changedPreview = validConnectorInput() as any
    changedPreview.semantic.preview.changes[0].before = 'lost'
    expect(() => assertResolvedWriteProposalInput(changedPreview)).toThrow(/do not match exactly/i)

    const changedCompensation = validConnectorInput() as any
    changedCompensation.semantic.preconditions.compensation.remote_preimage_hash = 'f'.repeat(64)
    expect(() => assertResolvedWriteProposalInput(changedCompensation)).toThrow(/do not match exactly/i)
  })

  it('requires expiring proposals and human confirmation for every write risk', () => {
    for (const risk of ['mutation', 'destructive', 'external'] as const) {
      const policy = resolveToolBrokerWritePolicy({
        risk,
        capabilityId: 'dynamic.capability',
        actionKey: 'dynamic.action',
      })
      expect(policy.gate).toBe('proposal_required')
      expect(policy.explicit_human_confirmation_required).toBe(true)
      expect(policy.hash).toMatch(/^[a-f0-9]{64}$/)
    }
  })
})
