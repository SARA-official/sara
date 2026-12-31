import { describe, expect, it, vi } from 'vitest'
import { ToolBrokerUconnectorWriteResolutionService } from './ToolBrokerUconnectorWriteResolutionService'
import {
  type ControlledWriteCapability,
  sameCapabilityPreference,
  selectWriteCapabilities,
} from './ToolBrokerUconnectorWriteResolutionSupport'

const ids = {
  tenant: '11111111-1111-4111-8111-111111111111',
  user: '22222222-2222-4222-8222-222222222222',
  agent: '33333333-3333-4333-8333-333333333333',
  connection: '44444444-4444-4444-8444-444444444444',
  snapshot: '55555555-5555-4555-8555-555555555555',
  decision: '66666666-6666-4666-8666-666666666666',
  activation: '77777777-7777-4777-8777-777777777777',
  binding: '88888888-8888-4888-8888-888888888888',
}

function graph(overrides: Partial<ControlledWriteCapability['rollout']> = {}) {
  return {
    getCurrentSnapshot: vi.fn(async () => {
      const capabilities: ControlledWriteCapability[] = [
        {
          available: true,
          unavailable_reason: null,
          card: {
            id: 'uconnector.governed-write',
            version: '1.0.0',
            provider: 'uconnector',
            operations: ['create', 'update', 'comment', 'delete'],
            risk: 'governed_write',
          },
          connection: { id: ids.connection },
          resource: { resource_key: 'invoices' },
          rollout: {
            managed: true,
            stage: 'canary',
            execution_allowed: true,
            decision_id: ids.decision,
            ...overrides,
          },
        },
      ]
      return {
        reference: { id: ids.snapshot, graph_hash: 'a'.repeat(64) },
        snapshot: { capabilities },
      }
    }),
  }
}

function connector(canPrepare = true) {
  return {
    proposeWritePayload: vi.fn(async () => ({
      proposal_only: true,
      operation_role: 'create' as const,
      payload_json: { company_id: 42 },
      missing_fields: canPrepare
        ? []
        : [{ field_key: 'customer', external_path: null, required: true, reason: 'Missing.' }],
      field_map_evidence: [
        {
          field_key: 'customer',
          external_path: 'company_id',
          display_name: 'Customer',
          value_type: 'string' as const,
          direction: 'write' as const,
          required_for_write: true,
          source: canPrepare ? ('known_fields' as const) : ('missing' as const),
          source_path: canPrepare ? 'known_fields.customer' : null,
        },
      ],
      risk: { level: 'low' as const, reasons: ['Human confirmation is required.'] },
      can_preview: canPrepare,
      target_external_id: null,
      binding: canPrepare ? { method: 'POST', path_template: '/invoices' } : null,
      explanation: 'Proposal only.',
    })),
    resolveGovernedWriteMechanics: vi.fn(async () => ({
      kind: 'uconnector' as const,
      connection_id: ids.connection,
      activation_id: ids.activation,
      operation_binding_id: ids.binding,
      operation_role: 'create' as const,
      credential_revision: 2,
      write_authorization_revision: 3,
      auth_config_fingerprint: 'auth-v2',
      activation_updated_at: '2026-07-13T08:00:00.000Z',
      binding_updated_at: '2026-07-13T08:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: null,
      provider_payload: { company_id: 42 },
    })),
  }
}

const input = {
  tenantId: ids.tenant,
  connectionId: ids.connection,
  resourceKey: 'invoices',
  operationRole: 'create' as const,
  capabilityId: 'uconnector.governed-write',
  capabilityVersion: '1.0.0',
  intent: 'Create one invoice for customer 42.',
  knownFields: { customer: 42 },
  origin: {
    source: 'chat' as const,
    requestedByUserId: ids.user,
    activeHatId: ids.binding,
    createdBy: { type: 'agent' as const, id: ids.agent },
    agentSessionId: ids.activation,
    agentSessionRunId: ids.decision,
    threadId: ids.snapshot,
    userMessageId: ids.connection,
    selectedRefs: ['customer:42'],
    evidenceRefs: ['evidence:customer-42'],
  },
}

const connectorContext = {
  tenant_id: ids.tenant,
  principal: { kind: 'agent' as const, id: ids.agent, on_behalf_of_user_id: ids.user },
  hat_id: ids.binding,
  trace_id: ids.snapshot,
  server_run_lineage_id: ids.decision,
}

function connectorDealGraph() {
  return {
    getCurrentSnapshot: vi.fn(async () => ({
      reference: { id: ids.snapshot, graph_hash: 'a'.repeat(64) },
      snapshot: {
        capabilities: [{
          available: true,
          unavailable_reason: null,
          card: {
            id: 'crm.deal.update',
            version: '1.0.0',
            provider: 'pipedrive',
            operations: ['update'],
            risk: 'governed_write' as const,
          },
          connection: { id: ids.connection },
          resource: { resource_key: 'deals' },
          supported_operations: ['update'],
          rollout: {
            managed: true,
            stage: 'default',
            execution_allowed: true,
            decision_id: ids.decision,
          },
        }],
      },
    })),
  }
}

function connectorDealInput() {
  return {
    ...input,
    resourceKey: 'deals',
    capabilityId: 'crm.deal.update',
    capabilityVersion: '1.0.0',
    intent: 'Set the deal status to won.',
    knownFields: { status: 'won' },
    targetExternalId: 'deal-42',
    connectorContext,
    legacyConnectionId: ids.activation,
  }
}

function connectorDealBinding(
  preimage: unknown = {
    values: { status: 'open' },
    remote_hash: 'e'.repeat(64),
    observed_at: '2026-10-08T12:00:00.000Z',
  },
  status: 'open' | 'won' | 'lost' = 'won'
) {
  return {
    kind: 'connector_binding' as const,
    connection_id: ids.connection,
    legacy_connection_id: ids.activation,
    capability: { id: 'crm.deal.update' as const, version: '1.0.0' as const },
    definition: { id: ids.binding, hash: 'b'.repeat(64) },
    adapter: { id: 'generic_http', version: '1.0.0', manifest_hash: 'c'.repeat(64) },
    operation_key: 'deal.update' as const,
    external_target: { resource_key: 'deal' as const, external_id: 'deal-42' },
    config_revision: 3,
    credential_revision: 4,
    auth_verified_revision: 4,
    auth_config_fingerprint: 'd'.repeat(64),
    write_authorization_revision: 7,
    parameters: { status },
    ...(preimage === undefined ? {} : { preimage }),
  }
}

function connectorDealPort(preimage?: unknown) {
  return {
    prepareConnectorDealStatusUpdate: vi.fn(async (input: any) => {
      const binding = connectorDealBinding(preimage, input.status)
      binding.external_target.external_id = input.externalId
      return {
        preview: { summary: 'Update the status of deal 42.', warnings: [] },
        binding,
      }
    }),
  }
}

const restoreProposalId = '99999999-9999-4999-8999-999999999999'

function successfulConnectorDealSource() {
  return {
    proposal: {
      id: restoreProposalId,
      tenant_id: ids.tenant,
      created_by: { type: 'agent' as const, id: ids.agent },
      origin: {
        source: 'chat' as const,
        requested_by_user_id: ids.user,
        active_hat_id: ids.binding,
      },
      capability: {
        id: 'crm.deal.update',
        version: '1.0.0',
      },
      target: {
        provider_key: 'pipedrive',
        connection_id: ids.connection,
        resource_key: 'deals',
        action_key: 'deal.update',
      },
      status: 'succeeded' as const,
      confirmed_by: { type: 'human' as const, id: ids.user },
      parameters: { operation_role: 'update', known_fields: { status: 'won' }, target_ref: 'deal-42' },
      preconditions: {
        compensation: {
          strategy: 'restore_previous_state',
          previous_values: { status: 'open' },
          remote_preimage_hash: 'e'.repeat(64),
        },
      },
    },
    command: {
      id: ids.decision,
      tenant_id: ids.tenant,
      proposal_id: restoreProposalId,
      status: 'succeeded' as const,
    },
    mechanics: connectorDealBinding(),
  }
}

function connectorRestoreInput(overrides: Record<string, unknown> = {}) {
  return {
    ...connectorDealInput(),
    intent: 'Restore the deal status to its previous value.',
    knownFields: {},
    targetExternalId: null,
    restoreProposalId,
    ...overrides,
  }
}

describe('ToolBrokerUconnectorWriteResolutionService', () => {
  it('persists the exact captured status preimage in preview and restore compensation', async () => {
    const connectorPort = connectorDealPort()
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-deal', ...resolved.semantic },
        command_id: null,
      })),
    }
    const result = await new ToolBrokerUconnectorWriteResolutionService(
      connectorDealGraph() as any,
      connectorPort as any,
      proposals as any
    ).resolve(connectorDealInput())

    expect(result.status).toBe('awaiting_confirmation')
    const resolved = proposals.createResolvedProposal.mock.calls[0]?.[0] as any
    expect(resolved.mechanics.preimage).toEqual({
      values: { status: 'open' },
      remote_hash: 'e'.repeat(64),
      observed_at: '2026-10-08T12:00:00.000Z',
    })
    expect(resolved.semantic.preview.changes).toEqual([
      { field: 'status', before: 'open', after: 'won' },
    ])
    expect(resolved.semantic.preconditions.compensation).toMatchObject({
      strategy: 'restore_previous_state',
      previous_values: { status: 'open' },
      remote_preimage_hash: 'e'.repeat(64),
      automatic_execution_allowed: false,
      requires_new_confirmation: true,
    })
    expect(resolved.semantic.idempotency_key).toMatch(/^controlled-write:/)
    expect(JSON.stringify(result)).not.toContain('remote_hash')
  })

  it('does not create a connector Deal proposal without a captured remote preimage', async () => {
    const connectorPort = connectorDealPort(null)
    const proposals = { createResolvedProposal: vi.fn() }
    await expect(
      new ToolBrokerUconnectorWriteResolutionService(
        connectorDealGraph() as any,
        connectorPort as any,
        proposals as any
      ).resolve(connectorDealInput())
    ).rejects.toMatchObject({ code: 'WRITE_PREIMAGE_REQUIRED' })
    expect(proposals.createResolvedProposal).not.toHaveBeenCalled()
  })

  it('changes proposal idempotency when the remote preimage changes', async () => {
    const connectorPort = {
      prepareConnectorDealStatusUpdate: vi.fn()
        .mockResolvedValueOnce({
          preview: { summary: 'Update the status of deal 42.', warnings: [] },
          binding: connectorDealBinding({
            values: { status: 'open' },
            remote_hash: 'e'.repeat(64),
            observed_at: '2026-10-08T12:00:00.000Z',
          }),
        })
        .mockResolvedValueOnce({
          preview: { summary: 'Update the status of deal 42.', warnings: [] },
          binding: connectorDealBinding({
            values: { status: 'open' },
            remote_hash: 'f'.repeat(64),
            observed_at: '2026-10-08T12:01:00.000Z',
          }),
        }),
    }
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-deal', ...resolved.semantic },
        command_id: null,
      })),
    }
    const resolver = new ToolBrokerUconnectorWriteResolutionService(
      connectorDealGraph() as any,
      connectorPort as any,
      proposals as any
    )

    await resolver.resolve(connectorDealInput())
    await resolver.resolve(connectorDealInput())

    const firstKey = proposals.createResolvedProposal.mock.calls[0]?.[0].semantic.idempotency_key
    const secondKey = proposals.createResolvedProposal.mock.calls[1]?.[0].semantic.idempotency_key
    expect(firstKey).not.toBe(secondKey)
  })

  it('creates a restoration proposal from the stored previous status and links its source', async () => {
    const connectorPort = connectorDealPort({
      values: { status: 'won' },
      remote_hash: 'f'.repeat(64),
      observed_at: '2026-10-08T12:05:00.000Z',
    })
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-restore', ...resolved.semantic },
        command_id: null,
      })),
    }
    const artifactReader = { get: vi.fn(async () => successfulConnectorDealSource() as any) }
    const result = await new ToolBrokerUconnectorWriteResolutionService(
      connectorDealGraph() as any,
      connectorPort as any,
      proposals as any,
      artifactReader as any
    ).resolve(connectorRestoreInput())

    expect(result.status).toBe('awaiting_confirmation')
    expect(artifactReader.get).toHaveBeenCalledTimes(1)
    expect(artifactReader.get).toHaveBeenCalledWith(ids.tenant, restoreProposalId)
    expect(connectorPort.prepareConnectorDealStatusUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'open', externalId: 'deal-42' })
    )
    const resolved = proposals.createResolvedProposal.mock.calls[0]?.[0] as any
    expect(resolved.semantic.parameters.known_fields).toEqual({ status: 'open' })
    expect(resolved.semantic.parameters.compensates_proposal_id).toBe(restoreProposalId)
    expect(resolved.semantic.preconditions.compensates_proposal_id).toBe(restoreProposalId)
  })

  it('denies foreign, mismatched, and ambiguous restoration sources before connector preparation', async () => {
    const cases: Array<{
      name: string
      inputOverrides: Record<string, unknown>
      proposalStatus?: string
      commandStatus?: string
      confirmedById?: string
    }> = [
      {
        name: 'different requester',
        inputOverrides: { origin: { ...connectorDealInput().origin, requestedByUserId: ids.agent } },
      },
      {
        name: 'different Hat',
        inputOverrides: { origin: { ...connectorDealInput().origin, activeHatId: ids.decision } },
      },
      {
        name: 'different confirmer',
        inputOverrides: {},
        confirmedById: ids.decision,
      },
      { name: 'different canonical account', inputOverrides: { connectionId: ids.decision } },
      { name: 'different legacy account', inputOverrides: { legacyConnectionId: ids.decision } },
      {
        name: 'ambiguous source result',
        inputOverrides: {},
        proposalStatus: 'ambiguous',
        commandStatus: 'ambiguous',
      },
    ]

    for (const testCase of cases) {
      const source = successfulConnectorDealSource() as any
      if (testCase.proposalStatus) source.proposal.status = testCase.proposalStatus
      if (testCase.commandStatus) source.command.status = testCase.commandStatus
      if (testCase.confirmedById) source.proposal.confirmed_by.id = testCase.confirmedById
      const connectorPort = connectorDealPort()
      const graphPort = connectorDealGraph()
      const proposals = { createResolvedProposal: vi.fn() }
      const artifactReader = { get: vi.fn(async () => source) }

      await expect(
        new ToolBrokerUconnectorWriteResolutionService(
          graphPort as any,
          connectorPort as any,
          proposals as any,
          artifactReader as any
        ).resolve(connectorRestoreInput(testCase.inputOverrides))
      ).rejects.toMatchObject({ code: 'WRITE_RESTORE_PROPOSAL_UNAVAILABLE' })
      expect(graphPort.getCurrentSnapshot).not.toHaveBeenCalled()
      expect(connectorPort.prepareConnectorDealStatusUpdate).not.toHaveBeenCalled()
      expect(proposals.createResolvedProposal).not.toHaveBeenCalled()
    }
  })

  it('refuses restoration if the status no longer matches the successful source result', async () => {
    const connectorPort = connectorDealPort({
      values: { status: 'lost' },
      remote_hash: 'f'.repeat(64),
      observed_at: '2026-10-08T12:05:00.000Z',
    })
    const proposals = { createResolvedProposal: vi.fn() }
    const artifactReader = { get: vi.fn(async () => successfulConnectorDealSource() as any) }

    await expect(
      new ToolBrokerUconnectorWriteResolutionService(
        connectorDealGraph() as any,
        connectorPort as any,
        proposals as any,
        artifactReader as any
      ).resolve(connectorRestoreInput())
    ).rejects.toMatchObject({ code: 'WRITE_REVALIDATION_FAILED' })
    expect(proposals.createResolvedProposal).not.toHaveBeenCalled()
  })

  it('creates only an expiring semantic proposal and never returns provider mechanics', async () => {
    const connectorPort = connector()
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-1', ...resolved.semantic },
        command_id: null,
      })),
    }
    const result = await new ToolBrokerUconnectorWriteResolutionService(
      graph() as any,
      connectorPort as any,
      proposals as any
    ).resolve(input)

    expect(result).toMatchObject({
      status: 'awaiting_confirmation',
      external_write_executed: false,
      proposal: {
        preconditions: {
          expected_decision_id: ids.decision,
          expected_write_authorization_revision: 3,
          compensation: {
            automatic_execution_allowed: false,
            requires_new_confirmation: true,
          },
        },
        origin: {
          requested_by_user_id: ids.user,
          active_hat_id: ids.binding,
          selected_refs: ['customer:42'],
          evidence_refs: ['evidence:customer-42'],
        },
      },
    })
    expect(result).not.toHaveProperty('mechanics')
    expect(JSON.stringify(result)).not.toContain('company_id')
    if (!result.proposal) throw new Error('Expected an awaiting-confirmation proposal.')
    expect(result.proposal.preview.changes).toEqual([{ field: 'customer', after: 42 }])
    expect(connectorPort.resolveGovernedWriteMechanics).toHaveBeenCalledOnce()
  })

  it('returns semantic missing fields without creating a durable proposal', async () => {
    const connectorPort = connector(false)
    const proposals = { createResolvedProposal: vi.fn() }
    const result = await new ToolBrokerUconnectorWriteResolutionService(
      graph() as any,
      connectorPort as any,
      proposals as any
    ).resolve(input)

    expect(result).toMatchObject({
      status: 'needs_input',
      proposal: null,
      preparation: { missing_fields: [{ field_key: 'customer', required: true }] },
      external_write_executed: false,
    })
    expect(proposals.createResolvedProposal).not.toHaveBeenCalled()
    expect(connectorPort.resolveGovernedWriteMechanics).not.toHaveBeenCalled()
  })

  it('fails closed until the exact governed-write capability has an executable rollout', async () => {
    const connectorPort = connector()
    const proposals = { createResolvedProposal: vi.fn() }
    await expect(
      new ToolBrokerUconnectorWriteResolutionService(
        graph({ execution_allowed: false, stage: 'shadow' }) as any,
        connectorPort as any,
        proposals as any
      ).resolve(input)
    ).rejects.toMatchObject({ code: 'WRITE_CAPABILITY_UNAVAILABLE' })
    expect(connectorPort.proposeWritePayload).not.toHaveBeenCalled()
  })

  it('never resolves a write through an executable read-only capability', async () => {
    const graphPort = graph()
    const current = await graphPort.getCurrentSnapshot()
    const [capability] = current.snapshot.capabilities
    if (!capability) throw new Error('Expected a governed-write capability fixture.')
    capability.card = {
      id: input.capabilityId,
      version: input.capabilityVersion,
      provider: 'moco',
      operations: ['read'],
      risk: 'read_only',
    }

    expect(selectWriteCapabilities(current.snapshot.capabilities, input)).toEqual([])
  })

  it('requires the explicit capability version and declared exact operation role', async () => {
    const graphPort = graph()
    const current = await graphPort.getCurrentSnapshot()
    expect(
      selectWriteCapabilities(current.snapshot.capabilities, {
        ...input,
        capabilityVersion: '2.0.0',
      })
    ).toEqual([])

    const [capability] = current.snapshot.capabilities
    if (!capability) throw new Error('Expected a governed-write capability fixture.')
    capability.card.operations = ['delete']
    expect(selectWriteCapabilities(current.snapshot.capabilities, input)).toEqual([])
  })

  it('surfaces equal-preference matches for the resolver ambiguity gate', async () => {
    const graphPort = graph()
    const current = await graphPort.getCurrentSnapshot()
    const [capability] = current.snapshot.capabilities
    if (!capability) throw new Error('Expected a governed-write capability fixture.')
    current.snapshot.capabilities.push({
      ...capability,
      card: {
        ...capability.card,
        id: input.capabilityId,
        version: input.capabilityVersion,
      },
    })
    const [first, second] = selectWriteCapabilities(current.snapshot.capabilities, input)
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    if (!first || !second) throw new Error('Expected two equal-preference capability fixtures.')
    expect(sameCapabilityPreference(first, second)).toBe(true)
  })

  it('keeps idempotency stable across transient agent-run retries', async () => {
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-1', ...resolved.semantic },
        command_id: null,
      })),
    }
    const resolver = new ToolBrokerUconnectorWriteResolutionService(
      graph() as any,
      connector() as any,
      proposals as any
    )
    await resolver.resolve(input)
    await resolver.resolve({
      ...input,
      origin: {
        ...input.origin,
        agentSessionId: ids.binding,
        agentSessionRunId: ids.activation,
        toolSessionId: ids.decision,
        traceId: ids.snapshot,
      },
    })

    const first = proposals.createResolvedProposal.mock.calls[0]![0]
    const second = proposals.createResolvedProposal.mock.calls[1]![0]
    expect(first.semantic.idempotency_key).toBe(second.semantic.idempotency_key)
  })

  it('rejects credential-shaped fields before proposal preparation or persistence', async () => {
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-1', ...resolved.semantic },
        command_id: null,
      })),
    }
    const connectorPort = connector()
    await expect(
      new ToolBrokerUconnectorWriteResolutionService(
        graph() as any,
        connectorPort as any,
        proposals as any
      ).resolve({
        ...input,
        knownFields: { comment: 'Send this note.', nested: { api_token: 'never-show' } },
      })
    ).rejects.toMatchObject({
      code: 'WRITE_SENSITIVE_INPUT_UNSUPPORTED',
      details: { fields: ['nested.api_token'] },
    })

    expect(connectorPort.proposeWritePayload).not.toHaveBeenCalled()
    expect(proposals.createResolvedProposal).not.toHaveBeenCalled()
  })

  it('rejects connector write origins that do not match the authenticated principal delegation', async () => {
    const graphPort = graph()
    const connectorPort = connector()
    const proposals = { createResolvedProposal: vi.fn() }

    await expect(
      new ToolBrokerUconnectorWriteResolutionService(
        graphPort as any,
        connectorPort as any,
        proposals as any
      ).resolve({
        ...input,
        resourceKey: 'deals',
        operationRole: 'update',
        capabilityId: 'crm.deal.update',
        capabilityVersion: '1.0.0',
        knownFields: { status: 'won' },
        targetExternalId: 'deal-42',
        legacyConnectionId: ids.binding,
        connectorContext: {
          tenant_id: ids.tenant,
          principal: { kind: 'agent', id: ids.agent, on_behalf_of_user_id: ids.snapshot },
          hat_id: ids.binding,
          trace_id: ids.decision,
          server_run_lineage_id: ids.decision,
        },
      } as any)
    ).rejects.toMatchObject({ code: 'WRITE_AUTHORITY_CONTEXT_INVALID' })

    expect(graphPort.getCurrentSnapshot).not.toHaveBeenCalled()
    expect(connectorPort.proposeWritePayload).not.toHaveBeenCalled()
    expect(proposals.createResolvedProposal).not.toHaveBeenCalled()
  })

  it('returns bounded values in the human preview', async () => {
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-1', ...resolved.semantic },
        command_id: null,
      })),
    }
    const result = await new ToolBrokerUconnectorWriteResolutionService(
      graph() as any,
      connector() as any,
      proposals as any
    ).resolve({ ...input, knownFields: { comment: 'Send this note.' } })

    if (!result.proposal) throw new Error('Expected an awaiting-confirmation proposal.')
    expect(result.proposal.preview.changes).toEqual([
      { field: 'comment', after: 'Send this note.' },
    ])
  })

  it('rejects delete without an exact target before capability or connector access', async () => {
    const graphPort = graph()
    const connectorPort = connector()

    await expect(
      new ToolBrokerUconnectorWriteResolutionService(
        graphPort as any,
        connectorPort as any,
        { createResolvedProposal: vi.fn() } as any
      ).resolve({
        ...input,
        operationRole: 'delete',
        recordId: null,
        targetExternalId: null,
      })
    ).rejects.toMatchObject({ code: 'WRITE_TARGET_REQUIRED' })

    expect(graphPort.getCurrentSnapshot).not.toHaveBeenCalled()
    expect(connectorPort.proposeWritePayload).not.toHaveBeenCalled()
  })

  it('creates a destructive proposal for one exact delete target', async () => {
    const connectorPort = {
      proposeWritePayload: vi.fn(async () => ({
        proposal_only: true,
        operation_role: 'delete' as const,
        payload_json: {},
        missing_fields: [],
        field_map_evidence: [],
        risk: {
          level: 'high' as const,
          reasons: ['Deletion is destructive and requires explicit human confirmation.'],
        },
        can_preview: true,
        target_external_id: 'invoice-42',
        binding: { method: 'DELETE', path_template: '/invoices/{id}' },
        explanation: 'Proposal only.',
      })),
      resolveGovernedWriteMechanics: vi.fn(async () => ({
        kind: 'uconnector' as const,
        connection_id: ids.connection,
        activation_id: ids.activation,
        operation_binding_id: ids.binding,
        operation_role: 'delete' as const,
        credential_revision: 2,
        write_authorization_revision: 3,
        auth_config_fingerprint: 'auth-v2',
        activation_updated_at: '2026-07-13T08:00:00.000Z',
        binding_updated_at: '2026-07-13T08:00:00.000Z',
        target_record_id: null,
        target_record_payload_hash: null,
        target_external_id: 'invoice-42',
        provider_payload: {},
      })),
    }
    const proposals = {
      createResolvedProposal: vi.fn(async (resolved: any) => ({
        proposal: { id: 'proposal-delete', ...resolved.semantic },
        command_id: null,
      })),
    }

    const result = await new ToolBrokerUconnectorWriteResolutionService(
      graph() as any,
      connectorPort as any,
      proposals as any
    ).resolve({
      ...input,
      operationRole: 'delete',
      intent: 'Delete exact invoice 42.',
      knownFields: {},
      recordId: null,
      targetExternalId: 'invoice-42',
    })

    expect(result).toMatchObject({
      status: 'awaiting_confirmation',
      external_write_executed: false,
      proposal: {
        risk: 'destructive',
        preconditions: {
          expected_decision_id: ids.decision,
          expected_write_authorization_revision: 3,
          compensation: {
            strategy: 'manual_reconciliation',
            automatic_execution_allowed: false,
            requires_new_confirmation: true,
          },
        },
      },
    })
    expect(proposals.createResolvedProposal).toHaveBeenCalledOnce()
    expect(connectorPort.resolveGovernedWriteMechanics).toHaveBeenCalledWith(
      ids.tenant,
      ids.connection,
      'invoices',
      expect.objectContaining({
        operation_role: 'delete',
        target_external_id: 'invoice-42',
        payload_json: {},
      })
    )
  })
})
