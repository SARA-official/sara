import { describe, expect, it, vi } from 'vitest'
import { executeCanonicalAgentToolBrokerWriteProposalTool } from './toolBrokerWriteProposalTools'
import type { CanonicalAgentExecutorContext } from './shared'
import { ToolBrokerWriteError } from '../../../../toolbroker/writes/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const agentId = '33333333-3333-4333-8333-333333333333'
const connectionId = '44444444-4444-4444-8444-444444444444'
const recordId = '55555555-5555-4555-8555-555555555555'
const proposalId = '66666666-6666-4666-8666-666666666666'

const connection = {
  id: connectionId,
  tenant_id: tenantId,
  display_name: 'Dynamic CRM',
  base_url: 'https://crm.example.test',
  auth_mode: 'api_key_header',
  auth_header_name: 'Authorization',
  auth_query_param_name: null,
  credential_api_key_id: 'credential-ref',
  openapi_url: null,
  postman_url: null,
  docs_url: null,
  status: 'connected',
  status_message: null,
  last_tested_at: null,
  last_discovered_at: null,
  last_error_json: null,
  metadata_json: {},
  created_at: '2026-07-13T10:00:00.000Z',
  updated_at: '2026-07-13T10:00:00.000Z',
  hat_ids: [],
} as any

const resource = {
  id: '77777777-7777-4777-8777-777777777777',
  tenant_id: tenantId,
  connection_id: connectionId,
  discovery_run_id: null,
  resource_key: 'opportunities',
  display_name: 'Opportunities',
  description: null,
  source_type: 'openapi',
  sample_path: '/opportunities',
  operations_json: [],
  schema_json: {},
  raw_json: {},
  created_at: '2026-07-13T10:00:00.000Z',
  updated_at: '2026-07-13T10:00:00.000Z',
} as any

function context(
  overrides: {
    userId?: string | null
    activeHatId?: string | null
    sessionId?: string | null
    runId?: string | null
  } = {},
  payloadOverrides: Record<string, unknown> = {}
): CanonicalAgentExecutorContext {
  const payload = {
    intent: 'Mark the selected opportunity as won.',
    connection: { connection_name: 'Dynamic CRM' },
    resource: { resource_name: 'Opportunities' },
    operation: { role: 'update', action: 'mark opportunity won' },
    known_fields: { status: 'won', amount: 1500 },
    target: { record_ref: `uconnector_record:${recordId}` },
    evidence_refs: [`uconnector_record:${recordId}`],
    ...payloadOverrides,
  }
  return {
    input: {
      tenantId,
      agentId,
      userId: overrides.userId === undefined ? userId : overrides.userId,
      toolName: 'connected_change_propose',
      payload,
      runtime: {
        sessionId:
          overrides.sessionId === undefined
            ? '88888888-8888-4888-8888-888888888888'
            : (overrides.sessionId as string),
        runId:
          overrides.runId === undefined
            ? '99999999-9999-4999-8999-999999999999'
            : (overrides.runId as string),
        activeHatId:
          overrides.activeHatId === undefined
            ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
            : overrides.activeHatId,
        chatThreadId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        sourceMessageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        toolBrokerSessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      },
    },
    db: {} as any,
    parsed: { data: payload },
  }
}

describe('Canonical agent runtime Tool Broker write proposal executor', () => {
  it.each([false, true])('routes a stored restoration reference through the same proposal owner (replacement fields: %s)', async (replacementFields) => {
    const canonicalId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const pinned = { ...connection, connector_key: 'pipedrive', canonical_account_id: canonicalId, connector_definition_revision_id: recordId }
    const deals = { ...resource, resource_key: 'deals' }
    const resolve = vi.fn().mockResolvedValue({ status: 'awaiting_confirmation', proposal: { id: proposalId }, preparation: {} })
    const raw = await executeCanonicalAgentToolBrokerWriteProposalTool(context({}, {
      resource: { resource_key: 'deals' },
      known_fields: replacementFields ? { status: 'lost' } : {},
      target: { record_ref: `tool_broker_write_proposal:${proposalId}` },
    }), {
      connector: { listConnections: vi.fn().mockResolvedValue([pinned]), listResources: vi.fn().mockResolvedValue([deals]) },
      resolver: { resolve },
    })
    if (replacementFields) {
      expect(resolve).not.toHaveBeenCalled()
      expect(JSON.parse(raw!)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    } else {
      expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
        connectionId: canonicalId, legacyConnectionId: connectionId,
        restoreProposalId: proposalId, knownFields: {}, targetExternalId: null, recordId: null,
      }))
      expect(JSON.parse(raw!)).toMatchObject({ external_write_executed: false, human_confirmation_required: true })
    }
  })

  it('uses server-owned provenance and returns no provider mechanics or payload', async () => {
    const resolve = vi.fn().mockResolvedValue({
      status: 'awaiting_confirmation',
      proposal: {
        id: proposalId,
        schema: 'sara.toolbroker.write-proposal.v1',
        status: 'awaiting_confirmation',
        risk: 'external',
        capability: { id: 'dynamic.interaction.write', version: '1.0.0' },
        target: {
          provider_key: 'dynamic',
          resource_key: resource.resource_key,
          action_key: 'opportunities.update',
          connection_id: connectionId,
        },
        preview: {
          summary: 'Mark the selected opportunity as won.',
          changes: [{ field: 'status', after: 'won' }],
          warnings: [],
          affected_refs: [`uconnector_record:${recordId}`],
        },
        provider_payload: { status_id: 9 },
        mechanics: { method: 'PATCH', path: '/opportunities/1' },
        created_at: '2026-07-13T10:00:00.000Z',
        expires_at: '2026-07-13T10:05:00.000Z',
      },
      command_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      preparation: {
        operation_role: 'update',
        can_prepare: true,
        missing_fields: [],
        field_evidence: [],
        warnings: [],
        provider_payload: { status_id: 9 },
      },
      external_write_executed: false,
    })
    const connector = {
      listConnections: vi.fn().mockResolvedValue([connection]),
      listResources: vi.fn().mockResolvedValue([resource]),
    }
    const ctx = context()

    const raw = await executeCanonicalAgentToolBrokerWriteProposalTool(ctx, {
      connector,
      resolver: { resolve },
    })
    const result = JSON.parse(raw!)

    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        connectionId,
        capabilityId: 'uconnector.governed-write',
        capabilityVersion: '1.0.0',
        resourceKey: resource.resource_key,
        operationRole: 'update',
        intent: 'Mark the selected opportunity as won.',
        knownFields: { status: 'won', amount: 1500 },
        recordId,
        targetExternalId: null,
        origin: {
          source: 'chat',
          requestedByUserId: userId,
          activeHatId: ctx.input.runtime!.activeHatId,
          createdBy: { type: 'agent', id: agentId },
          agentSessionId: ctx.input.runtime!.sessionId,
          agentSessionRunId: ctx.input.runtime!.runId,
          threadId: ctx.input.runtime!.chatThreadId,
          userMessageId: ctx.input.runtime!.sourceMessageId,
          toolSessionId: ctx.input.runtime!.toolBrokerSessionId,
          traceId: ctx.input.runtime!.runId,
          selectedRefs: [`uconnector_record:${recordId}`],
          evidenceRefs: [`uconnector_record:${recordId}`],
        },
      })
    )
    expect(result).toMatchObject({
      tool: 'connected_change_propose',
      status: 'awaiting_confirmation',
      external_write_executed: false,
      human_confirmation_required: true,
      proposal: { id: proposalId },
    })
    expect(JSON.stringify(result)).not.toMatch(
      /provider_payload|mechanics|status_id|command_id|method|\/opportunities\/1/
    )
  })

  it('selects the pinned deal owner while retaining the exact legacy transport and agent context', async () => {
    const canonicalId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const resolve = vi.fn().mockResolvedValue({ status: 'awaiting_confirmation', proposal: null, preparation: null })
    const ctx = context({}, {
      resource: { resource_key: 'deals' }, known_fields: { status: 'won' }, target: { external_id: '42' },
    })
    await executeCanonicalAgentToolBrokerWriteProposalTool(ctx, {
      connector: {
        listConnections: vi.fn().mockResolvedValue([{ ...connection, canonical_account_id: canonicalId,
          connector_key: 'pipedrive', connector_definition_revision_id: proposalId }]),
        listResources: vi.fn().mockResolvedValue([{ ...resource, resource_key: 'deals' }]),
      },
      resolver: { resolve },
    })
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: canonicalId, legacyConnectionId: connectionId,
      capabilityId: 'crm.deal.update', capabilityVersion: '1.0.0',
      targetExternalId: '42', knownFields: { status: 'won' },
      connectorContext: {
        tenant_id: tenantId,
        principal: { kind: 'agent', id: agentId, on_behalf_of_user_id: userId },
        hat_id: ctx.input.runtime!.activeHatId,
        trace_id: ctx.input.runtime!.runId, server_run_lineage_id: ctx.input.runtime!.runId,
      },
    }))
  })

  it.each([
    ['signed-in user', { userId: null }],
    ['active hat', { activeHatId: null }],
    ['session', { sessionId: null }],
    ['run', { runId: null }],
  ])('fails before discovery or persistence when %s is missing', async (_label, overrides) => {
    const connector = {
      listConnections: vi.fn(),
      listResources: vi.fn(),
    }
    const resolve = vi.fn()

    const raw = await executeCanonicalAgentToolBrokerWriteProposalTool(context(overrides), {
      connector,
      resolver: { resolve },
    })
    const result = JSON.parse(raw!)

    expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(connector.listConnections).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it.each([
    [
      new ToolBrokerWriteError(
        'WRITE_CAPABILITY_AMBIGUOUS',
        'More than one governed capability matched.',
        { capability_ids: ['one', 'two'] }
      ),
      'AMBIGUOUS_MATCH',
      true,
      {
        code: 'governed_write_capability_selection_required',
        strategy: 'select_one_exact_governed_capability',
        tool_name: 'get_my_capabilities',
      },
    ],
    [
      new ToolBrokerWriteError(
        'WRITE_CAPABILITY_UNAVAILABLE',
        'The exact write capability is not promoted.'
      ),
      'POLICY_DENIED',
      false,
      {
        code: 'governed_write_access_verification_required',
        strategy: 'verify_connection_resource_and_write_access',
      },
    ],
    [
      new ToolBrokerWriteError(
        'WRITE_SENSITIVE_INPUT_UNSUPPORTED',
        'Credential-shaped fields are not supported.',
        { fields: ['nested.api_token'] }
      ),
      'SCHEMA_VALIDATION_FAILED',
      true,
      null,
    ],
    [
      new ToolBrokerWriteError('WRITE_TARGET_REQUIRED', 'Deletion requires one exact target.'),
      'SCHEMA_VALIDATION_FAILED',
      true,
      null,
    ],
  ])(
    'returns bounded agent-recoverable errors for governed proposal rejection',
    async (error, expectedCode, plannerRetryable, expectedRecovery) => {
      const connector = {
        listConnections: vi.fn().mockResolvedValue([connection]),
        listResources: vi.fn().mockResolvedValue([resource]),
      }
      const raw = await executeCanonicalAgentToolBrokerWriteProposalTool(context(), {
        connector,
        resolver: { resolve: vi.fn().mockRejectedValue(error) },
      })
      const result = JSON.parse(raw!)

      expect(result).toMatchObject({
        error_code: expectedCode,
        runtime_retryable: false,
        planner_retryable: plannerRetryable,
      })
      if (expectedRecovery) {
        expect(result.recovery).toMatchObject({
          schema: 'sara.canonical-agent-tool-recovery.v1',
          ...expectedRecovery,
          automatic: false,
        })
      } else {
        expect(result).not.toHaveProperty('recovery')
      }
      expect(JSON.stringify(result)).not.toContain('provider_payload')
    }
  )

  it('passes an exact external delete target only to the governed proposal resolver', async () => {
    const resolve = vi.fn().mockResolvedValue({
      status: 'awaiting_confirmation',
      proposal: {
        id: proposalId,
        schema: 'sara.toolbroker.write-proposal.v1',
        status: 'awaiting_confirmation',
        risk: 'destructive',
        capability: { id: 'dynamic.interaction.delete', version: '1.0.0' },
        target: {
          provider_key: 'dynamic',
          resource_key: resource.resource_key,
          action_key: 'opportunities.delete',
        },
        preview: {
          summary: 'Delete exact opportunity 42.',
          changes: [],
          warnings: ['Deletion requires confirmation.'],
          affected_refs: ['external:opportunities:opportunity-42'],
        },
      },
      preparation: {
        operation_role: 'delete',
        can_prepare: true,
        missing_fields: [],
        field_evidence: [],
        warnings: ['Deletion requires confirmation.'],
      },
      external_write_executed: false,
    })
    const connector = {
      listConnections: vi.fn().mockResolvedValue([connection]),
      listResources: vi.fn().mockResolvedValue([resource]),
    }
    const ctx = context(
      {},
      {
        intent: 'Delete exact opportunity 42.',
        operation: { role: 'delete', action: 'delete selected opportunity' },
        known_fields: {},
        target: { external_id: 'opportunity-42' },
        evidence_refs: ['external:opportunities:opportunity-42'],
      }
    )

    const raw = await executeCanonicalAgentToolBrokerWriteProposalTool(ctx, {
      connector,
      resolver: { resolve },
    })
    const result = JSON.parse(raw!)

    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        operationRole: 'delete',
        knownFields: {},
        recordId: null,
        targetExternalId: 'opportunity-42',
      })
    )
    expect(result).toMatchObject({
      status: 'awaiting_confirmation',
      external_write_executed: false,
      human_confirmation_required: true,
      proposal: { risk: 'destructive' },
    })
    expect(JSON.stringify(result)).not.toMatch(/provider_payload|mechanics|http_method|DELETE/)
  })
})
