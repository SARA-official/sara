import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoreEngineResult } from '../coreengine'
import type { ToolBrokerWriteProposalArtifact } from '../toolbroker/writes/contracts'
import { ToolBrokerWriteError } from '../toolbroker/writes/errors'
import {
  isToolBrokerControlledWriteApiEnabledForTenant,
  toolBrokerWriteRoutes,
  type ControlledWriteCoreEnginePort,
  type ToolBrokerWriteProposalPort,
} from './tool-broker-writes'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const requesterId = '33333333-3333-4333-8333-333333333333'
const otherUserId = '44444444-4444-4444-8444-444444444444'
const proposalId = '55555555-5555-4555-8555-555555555555'
const commandId = '66666666-6666-4666-8666-666666666666'
const hatId = '77777777-7777-4777-8777-777777777777'
const proposalHash = 'c'.repeat(64)

function proposal(
  status: ToolBrokerWriteProposalArtifact['status']
): ToolBrokerWriteProposalArtifact {
  return {
    schema: 'sara.toolbroker.write-proposal.v1',
    id: proposalId,
    tenant_id: tenantId,
    created_by: { type: 'agent', id: otherUserId },
    origin: {
      source: 'chat',
      requested_by_user_id: requesterId,
      thread_id: null,
      user_message_id: null,
      broker_run_id: null,
      tool_session_id: null,
      trace_id: null,
      intent_text: 'Create one external record.',
      selected_refs: [],
      evidence_refs: [],
      active_hat_id: hatId,
      agent_session_id: null,
      agent_session_run_id: null,
    } as ToolBrokerWriteProposalArtifact['origin'],
    capability: {
      id: 'dynamic.record.create',
      version: '1.0.0',
      graph_snapshot_id: otherTenantId,
      graph_hash: 'a'.repeat(64),
    },
    target: {
      provider_key: 'example-provider',
      connection_id: otherTenantId,
      resource_key: 'records',
      action_key: 'record.create',
    },
    risk: 'external',
    confirmation_policy: {
      version: 'sara.toolbroker.write-policy.v1',
      gate: 'proposal_required',
      explicit_human_confirmation_required: true,
      reason: 'External writes require confirmation.',
      hash: 'b'.repeat(64),
    },
    status,
    parameters: { semantic_value: 'safe' },
    preconditions: { current_state: 'open' },
    preview: {
      summary: 'Create one record.',
      changes: [{ field: 'record', after: 'new' }],
      warnings: [],
      affected_refs: ['record:new'],
    },
    idempotency_key: 'test-controlled-write',
    proposal_hash: proposalHash,
    expires_at: '2026-07-13T10:00:00.000Z',
    confirmed_by: status === 'awaiting_confirmation' ? null : { type: 'human', id: requesterId },
    confirmed_at: status === 'awaiting_confirmation' ? null : '2026-07-13T09:01:00.000Z',
    cancelled_by: null,
    cancelled_at: null,
    created_at: '2026-07-13T09:00:00.000Z',
    updated_at: '2026-07-13T09:01:00.000Z',
  }
}

function coreSuccess(): CoreEngineResult {
  return {
    status: 'success',
    action_log_id: requesterId,
    result_json: null,
    error_json: null,
    assistant_text: 'Action executed.',
    gate: 'instant',
    plan: null,
    data: [],
    anchors: { last_entity_refs: [] },
    schema_version: 'test',
    schema_hash: 'a'.repeat(64),
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: proposalId,
  }
}

function fixture() {
  let currentStatus: ToolBrokerWriteProposalArtifact['status'] = 'awaiting_confirmation'
  let currentCommandId: string | null = null
  const service: ToolBrokerWriteProposalPort = {
    get: vi.fn(async () => ({
      proposal: proposal(currentStatus),
      command_id: currentCommandId,
    })),
    confirm: vi.fn(async () => {
      currentStatus = 'confirmed'
      currentCommandId = commandId
      return { proposal: proposal(currentStatus), command_id: currentCommandId }
    }),
    cancel: vi.fn(async () => {
      currentStatus = 'cancelled'
      return { proposal: proposal(currentStatus), command_id: currentCommandId }
    }),
  }
  const core: ControlledWriteCoreEnginePort = {
    execute: vi.fn(async () => {
      currentStatus = 'succeeded'
      currentCommandId = commandId
      return coreSuccess()
    }),
  }
  return {
    service,
    core,
    setStatus(status: ToolBrokerWriteProposalArtifact['status']) {
      currentStatus = status
      currentCommandId = status === 'awaiting_confirmation' ? null : commandId
    },
  }
}

async function authPreHandler(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.headers['x-test-user-id']
  if (typeof userId !== 'string') {
    return reply.status(401).send({ error: 'Unauthorized' })
  }
  const role = request.headers['x-test-role'] === 'admin' ? 'admin' : 'user'
  request.tenantId = tenantId
  request.tenantRole = role
  request.isPlatformAdmin = request.headers['x-test-platform-admin'] === '1'
  request.user = {
    id: userId,
    email: 'actor@example.invalid',
    tenant_id: tenantId,
    tenant_role: role,
    role,
    is_platform_admin: request.isPlatformAdmin,
  }
}

async function buildApp(input?: { enabled?: boolean; fixture?: ReturnType<typeof fixture> }) {
  const app = Fastify()
  const state = input?.fixture ?? fixture()
  await app.register(toolBrokerWriteRoutes, {
    authPreHandler,
    createProposalService: () => state.service,
    createCoreEngine: () => state.core,
    isEnabledForTenant: () => input?.enabled ?? true,
  })
  return { app, state }
}

describe('Tool Broker controlled write routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses the runtime flag only as a platform emergency switch', () => {
    expect(
      isToolBrokerControlledWriteApiEnabledForTenant(tenantId, {
        enabled: false,
      })
    ).toBe(false)
    expect(
      isToolBrokerControlledWriteApiEnabledForTenant(tenantId, {
        enabled: true,
      })
    ).toBe(true)
  })

  it('fails closed before loading a proposal when the API is disabled', async () => {
    const { app, state } = await buildApp({ enabled: false })
    const response = await app.inject({
      method: 'GET',
      url: `/api/tool-broker/write-proposals/${proposalId}`,
      headers: { 'x-test-user-id': requesterId },
    })

    expect(response.statusCode).toBe(404)
    expect(state.service.get).not.toHaveBeenCalled()
    await app.close()
  })

  it('conceals a proposal from other users while preserving tenant and platform admin access', async () => {
    const { app } = await buildApp()
    const concealed = await app.inject({
      method: 'GET',
      url: `/api/tool-broker/write-proposals/${proposalId}`,
      headers: { 'x-test-user-id': otherUserId },
    })
    const tenantAdmin = await app.inject({
      method: 'GET',
      url: `/api/tool-broker/write-proposals/${proposalId}`,
      headers: { 'x-test-user-id': otherUserId, 'x-test-role': 'admin' },
    })
    const platformAdmin = await app.inject({
      method: 'GET',
      url: `/api/tool-broker/write-proposals/${proposalId}`,
      headers: { 'x-test-user-id': otherUserId, 'x-test-platform-admin': '1' },
    })

    expect(concealed.statusCode).toBe(404)
    expect(concealed.json()).toEqual({
      error: { code: 'WRITE_PROPOSAL_NOT_FOUND', message: 'The write proposal was not found.' },
    })
    const owner = await app.inject({
      method: 'GET',
      url: `/api/tool-broker/write-proposals/${proposalId}`,
      headers: { 'x-test-user-id': requesterId, 'x-test-role': 'admin' },
    })
    expect(owner.json().write_proposal.preview.summary).toBe('Create one record.')
    expect(tenantAdmin.statusCode).toBe(200)
    expect(tenantAdmin.json().write_proposal.status).toBe('awaiting_confirmation')
    expect(tenantAdmin.body).not.toContain('Create one record.')
    expect(tenantAdmin.body).not.toContain('example-provider')
    expect(platformAdmin.json().write_proposal.preview).toEqual(owner.json().write_proposal.preview)
    expect(platformAdmin.statusCode).toBe(200)
    await app.close()
  })

  it('keeps administrator inspection read-only when the administrator is not the requester', async () => {
    const state = fixture()
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/confirm`,
      headers: { 'x-test-user-id': otherUserId, 'x-test-role': 'admin' },
      payload: { expected_proposal_hash: proposalHash },
    })

    expect(response.statusCode).toBe(404)
    expect(state.service.confirm).not.toHaveBeenCalled()
    await app.close()
  })

  it('requires the displayed proposal hash and derives confirmation from the authenticated user', async () => {
    const state = fixture()
    const { app } = await buildApp({ fixture: state })
    const missing = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/confirm`,
      headers: { 'x-test-user-id': requesterId },
      payload: {},
    })
    const stale = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/confirm`,
      headers: { 'x-test-user-id': requesterId },
      payload: { expected_proposal_hash: 'd'.repeat(64) },
    })
    const confirmed = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/confirm`,
      headers: { 'x-test-user-id': requesterId },
      payload: { expected_proposal_hash: proposalHash },
    })

    expect(missing.statusCode).toBe(400)
    expect(stale.statusCode).toBe(409)
    expect(confirmed.statusCode).toBe(200)
    expect(state.service.confirm).toHaveBeenCalledOnce()
    expect(state.service.confirm).toHaveBeenCalledWith({
      tenantId,
      proposalId,
      confirmedBy: { type: 'human', id: requesterId },
      expectedProposalHash: proposalHash,
    })
    await app.close()
  })

  it('routes execution through canonical CoreEngine with the frozen hat and authenticated human', async () => {
    const state = fixture()
    state.setStatus('confirmed')
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/execute`,
      headers: { 'x-test-user-id': requesterId },
      payload: {
        expected_proposal_hash: proposalHash,
        expected_command_id: commandId,
      },
    })

    expect(response.statusCode).toBe(200)
    expect(state.core.execute).toHaveBeenCalledOnce()
    expect(state.core.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        principal_type: 'human',
        principal_id: requesterId,
        active_hat_id: hatId,
        raw_intent: {
          intent: 'proposals.execute',
          payload: {
            proposal_id: proposalId,
            execution_kind: 'tool_broker_controlled_write',
            expected_proposal_hash: proposalHash,
            expected_command_id: commandId,
          },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
    expect(response.json()).toMatchObject({
      write_proposal: {
        id: proposalId,
        status: 'succeeded',
        proposal_hash: proposalHash,
        command_id: commandId,
      },
    })
    expect(response.body).not.toContain('mechanics')
    expect(response.body).not.toContain('provider_payload')
    await app.close()
  })

  it('rejects stale proposal and command identities before entering CoreEngine', async () => {
    const state = fixture()
    state.setStatus('confirmed')
    const { app } = await buildApp({ fixture: state })
    const staleHash = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/execute`,
      headers: { 'x-test-user-id': requesterId },
      payload: {
        expected_proposal_hash: 'd'.repeat(64),
        expected_command_id: commandId,
      },
    })
    const staleCommand = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/execute`,
      headers: { 'x-test-user-id': requesterId },
      payload: {
        expected_proposal_hash: proposalHash,
        expected_command_id: proposalId,
      },
    })

    expect(staleHash.statusCode).toBe(409)
    expect(staleHash.json().error.code).toBe('WRITE_PROPOSAL_HASH_MISMATCH')
    expect(staleCommand.statusCode).toBe(409)
    expect(staleCommand.json().error.code).toBe('WRITE_COMMAND_MISMATCH')
    expect(state.core.execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects any browser-provided hat and never enters CoreEngine', async () => {
    const state = fixture()
    state.setStatus('confirmed')
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/execute`,
      headers: { 'x-test-user-id': requesterId },
      payload: {
        expected_proposal_hash: proposalHash,
        expected_command_id: commandId,
        hat_id: otherTenantId,
      },
    })

    expect(response.statusCode).toBe(400)
    expect(state.core.execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns a terminal replay without re-entering CoreEngine', async () => {
    const state = fixture()
    state.setStatus('succeeded')
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/execute`,
      headers: { 'x-test-user-id': requesterId },
      payload: {
        expected_proposal_hash: proposalHash,
        expected_command_id: commandId,
      },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ write_proposal: { status: 'succeeded' } })
    expect(state.core.execute).not.toHaveBeenCalled()
    await app.close()
  })

  it('normalizes bounded service errors without leaking internal details', async () => {
    const state = fixture()
    vi.mocked(state.service.get).mockRejectedValueOnce(new Error('database password secret'))
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'GET',
      url: `/api/tool-broker/write-proposals/${proposalId}`,
      headers: { 'x-test-user-id': requesterId },
    })

    expect(response.statusCode).toBe(500)
    expect(response.body).not.toContain('database password')
    await app.close()
  })

  it('maps controlled-write contract errors to bounded HTTP errors', async () => {
    const state = fixture()
    vi.mocked(state.service.get).mockRejectedValueOnce(
      new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'raw internal lookup detail')
    )
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'GET',
      url: `/api/tool-broker/write-proposals/${proposalId}`,
      headers: { 'x-test-user-id': requesterId },
    })

    expect(response.statusCode).toBe(404)
    expect(response.body).not.toContain('raw internal')
    await app.close()
  })

  it('explains missing connector preimages without exposing internal detail', async () => {
    const state = fixture()
    vi.mocked(state.service.confirm).mockRejectedValueOnce(
      new ToolBrokerWriteError('WRITE_PREIMAGE_REQUIRED', 'raw provider/account detail')
    )
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/confirm`,
      headers: { 'x-test-user-id': requesterId },
      payload: { expected_proposal_hash: proposalHash },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: {
        code: 'WRITE_PREIMAGE_REQUIRED',
        message: 'A fresh target record snapshot is required before confirmation.',
      },
    })
    expect(response.body).not.toContain('raw provider/account detail')
    await app.close()
  })

  it('explains changed targets without exposing compared values', async () => {
    const state = fixture()
    vi.mocked(state.service.confirm).mockRejectedValueOnce(
      new ToolBrokerWriteError('WRITE_REVALIDATION_FAILED', 'raw detail', {
        issues: [{ code: 'TARGET_RECORD_CHANGED', expected: 'private old', observed: 'private new' }],
      })
    )
    const { app } = await buildApp({ fixture: state })
    const response = await app.inject({
      method: 'POST',
      url: `/api/tool-broker/write-proposals/${proposalId}/confirm`,
      headers: { 'x-test-user-id': requesterId },
      payload: { expected_proposal_hash: proposalHash },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: {
        code: 'WRITE_REVALIDATION_FAILED',
        message: 'The target record changed after this proposal was captured. Refresh it before confirming.',
      },
    })
    expect(response.body).not.toContain('private old')
    expect(response.body).not.toContain('private new')
    await app.close()
  })
})
