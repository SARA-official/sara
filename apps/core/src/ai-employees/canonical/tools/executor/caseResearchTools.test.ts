import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'

const brokerResearch = vi.hoisted(() => vi.fn())
const dossierGet = vi.hoisted(() => vi.fn())
const dossierToChat = vi.hoisted(() => vi.fn())
const dossierToAudit = vi.hoisted(() => vi.fn())
const snapshotById = vi.hoisted(() => vi.fn())
const capabilityOwner = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/CaseResearchBrokerService', () => ({
  CaseResearchBrokerService: class CaseResearchBrokerService {
    research = brokerResearch
  },
}))

vi.mock(
  '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService')
    >()),
    CapabilityGraphSnapshotService: class CapabilityGraphSnapshotService {
      getSnapshotById = snapshotById
    },
  })
)

vi.mock(
  '../../../../toolbroker/governance/CapabilityOwnershipRegistry',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../toolbroker/governance/CapabilityOwnershipRegistry')
    >()),
    getToolBrokerCapabilityOwner: capabilityOwner,
  })
)

vi.mock('../../../../services/evidence/EvidenceDossierService', () => ({
  EvidenceDossierService: class EvidenceDossierService {
    getByRef = () => {
      throw new Error('the model-facing dossier read must be requester-scoped')
    }
    getByRefForRequester = dossierGet
  },
}))

vi.mock('../../../../services/evidence/EvidenceDossierPresenterService', () => ({
  EvidenceDossierPresenterService: class EvidenceDossierPresenterService {
    toChatProjection = dossierToChat
    toAuditProjection = dossierToAudit
  },
}))

vi.mock('../../../../services/evidence/EvidenceDossierSourcePolicyService', () => ({
  EvidenceDossierSourcePolicyService: class EvidenceDossierSourcePolicyService {
    policyForTenant = () => ({ can_access_source: () => true })
  },
}))

import { executeCanonicalAgentCaseResearchTool } from './caseResearchTools'
import { executeCanonicalAgentTool } from './index'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const dossierRef = 'evidence_dossier:44444444-4444-4444-8444-444444444444'

const payload = {
  capability_id: 'case.research' as const,
  capability_version: '1.0.0' as const,
  goal: 'Verify a document.',
  start_refs: ['email_message:55555555-5555-4555-8555-555555555555'],
  claims: [
    {
      claim_key: 'document_exists',
      claim_type: 'document_state' as const,
      predicate: 'exists' as const,
      statement: 'The document exists.',
      evidence_refs: ['email_message:55555555-5555-4555-8555-555555555555'],
    },
  ],
}

function caseResearchGraph(overrides: Record<string, unknown> = {}) {
  const rollout = {
    capability_id: 'case.research',
    capability_version: '1.0.0',
    managed: false,
    stage: 'default',
    execution_allowed: true,
    emergency_disabled: false,
    decision_id: null,
    reason: 'Legacy compatibility.',
    ...((overrides.rollout as Record<string, unknown> | undefined) ?? {}),
  }
  return {
    reference: { id: 'snapshot-1' },
    snapshot: {
      evidence_dossier_create: {
        id: 'case.research',
        version: '1.0.0',
        available: true,
        unavailable_reason: null,
        tool: 'evidence_dossier_create',
        rollout,
        ...overrides,
      },
    },
  }
}

function exactCaseResearchOwner(overrides: Record<string, unknown> = {}) {
  return {
    capability_id: 'case.research',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/CaseResearchBrokerService.ts',
    execution_entrypoints: ['evidence_dossier_create'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: ['manual-forensic-evidence-benchmark'],
    baseline_exception: null,
    ...overrides,
  }
}

function durableRuntime(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'session-1',
    runId: 'run-1',
    toolBrokerSessionId: 'broker-session-1',
    chatThreadId: 'thread-1',
    chatTurnId: 'turn-1',
    sourceMessageId: 'message-1',
    capabilityGraphSnapshotId: 'snapshot-1',
    ...overrides,
  }
}

function chatThreadDb(visibility: 'private' | 'tenant' | null = 'private', rowTenantId = tenantId) {
  let queriedTenantId: unknown
  const builder: any = {
    select: () => builder,
    where: (column: string, _operator: string, value: unknown) => {
      if (column === 'tenant_id') queriedTenantId = value
      return builder
    },
    executeTakeFirst: async () =>
      visibility && queriedTenantId === rowTenantId ? { visibility } : undefined,
  }
  return { selectFrom: vi.fn(() => builder) }
}

async function executeCaseResearch(
  runtime: Record<string, unknown> | undefined = durableRuntime(),
  payloadOverrides: Record<string, unknown> = {},
  db: unknown = chatThreadDb()
) {
  return executeCanonicalAgentTool(
    {
      tenantId,
      agentId,
      userId,
      toolName: 'evidence_dossier_create',
      payload: { ...payload, ...payloadOverrides },
      runtime: runtime as any,
    },
    db as any
  )
}

describe('Canonical agent runtime case research tools', () => {
  beforeEach(() => {
    brokerResearch.mockReset()
    dossierGet.mockReset()
    snapshotById.mockReset()
    capabilityOwner.mockReset()
    snapshotById.mockResolvedValue(caseResearchGraph())
    capabilityOwner.mockReturnValue(exactCaseResearchOwner())
    brokerResearch.mockResolvedValue({
      schema: 'sara.toolbroker.case-research.v1',
      status: 'completed',
      dossier_ref: dossierRef,
    })
    dossierGet.mockResolvedValue({ dossier_ref: dossierRef, status: 'completed' })
    dossierToChat.mockReset()
    dossierToAudit.mockReset()
    dossierToChat.mockReturnValue({ dossier_ref: dossierRef, projection: 'agent_chat_summary' })
    dossierToAudit.mockReturnValue({ dossier_ref: dossierRef, projection: 'audit_export' })
  })

  it('reaches the existing case-research broker only with the exact pinned Chat binding', async () => {
    const raw = await executeCaseResearch()

    expect(brokerResearch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        requestedBy: userId,
        agentSessionId: 'session-1',
        agentSessionRunId: 'run-1',
        surface: 'chat',
        background: true,
      })
    )
    expect(snapshotById).toHaveBeenCalledWith(tenantId, 'snapshot-1')
    expect(capabilityOwner).toHaveBeenCalledWith('case.research', '1.0.0')
    expect(JSON.parse(raw)).toMatchObject({ dossier_ref: dossierRef, status: 'completed' })
  })

  it('refuses case research in a tenant-visible Chat thread before graph lookup or Broker execution', async () => {
    const raw = await executeCaseResearch(durableRuntime(), {}, chatThreadDb('tenant'))

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'POLICY_DENIED',
      message: 'mail access is disabled in shared threads; use a private thread',
    })
    expect(snapshotById).not.toHaveBeenCalled()
    expect(capabilityOwner).not.toHaveBeenCalled()
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', null, tenantId],
    ['tenant-mismatched', 'tenant', '99999999-9999-4999-8999-999999999999'],
  ] as const)(
    'fails closed when the current Chat thread row is %s',
    async (_condition, visibility, rowTenantId) => {
      const raw = await executeCaseResearch(
        durableRuntime(),
        {},
        chatThreadDb(visibility, rowTenantId)
      )

      expect(JSON.parse(raw)).toMatchObject({
        error_code: 'POLICY_DENIED',
        message: 'mail access is disabled in shared threads; use a private thread',
      })
      expect(snapshotById).not.toHaveBeenCalled()
      expect(capabilityOwner).not.toHaveBeenCalled()
      expect(brokerResearch).not.toHaveBeenCalled()
    }
  )

  it('allows case research in a private Chat thread', async () => {
    const raw = await executeCaseResearch(durableRuntime(), {}, chatThreadDb('private'))

    expect(snapshotById).toHaveBeenCalledWith(tenantId, 'snapshot-1')
    expect(brokerResearch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(raw)).toMatchObject({ dossier_ref: dossierRef, status: 'completed' })
  })

  it('keeps terminal replay unavailability explicit in the model-facing result', async () => {
    brokerResearch.mockRejectedValue(
      new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message:
          'The persisted case-research result is unavailable in this execution context; this does not mean the result was empty. Request a fresh case-research run.',
        retryable: false,
        entity: 'evidence_dossier',
        safe_details: {
          broker_run_id: 'broker-run-1',
          replay_unavailable: true,
          fresh_run_required: true,
        },
      })
    )

    const raw = await executeCaseResearch(durableRuntime(), {}, chatThreadDb('private'))

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'NOT_FOUND',
      message: expect.stringContaining('Request a fresh case-research run.'),
      detected: {
        broker_error_code: 'RESOURCE_UNAVAILABLE',
        safe_details: {
          broker_run_id: 'broker-run-1',
          replay_unavailable: true,
          fresh_run_required: true,
        },
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
    expect(JSON.parse(raw).message).toContain('this does not mean the result was empty')
  })

  it.each([
    'toolBrokerSessionId',
    'sessionId',
    'runId',
    'chatThreadId',
    'chatTurnId',
    'sourceMessageId',
  ] as const)(
    'rejects Chat before graph lookup when durable %s identity is absent',
    async (field) => {
      const raw = await executeCaseResearch(durableRuntime({ [field]: null }))

      expect(JSON.parse(raw)).toMatchObject({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message: expect.stringContaining('TOOL_BROKER_SESSION_REQUIRED'),
      })
      expect(snapshotById).not.toHaveBeenCalled()
      expect(brokerResearch).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['capability id', { capability_id: 'opportunity.research' }, 'opportunity.research', '1.0.0'],
    ['capability version', { capability_version: '2.0.0' }, 'case.research', '2.0.0'],
  ] as const)(
    'rejects a mismatched invocation %s before graph lookup or service execution',
    async (_label, overrides, expectedId, expectedVersion) => {
      const mismatchedPayload = { ...payload, ...overrides }
      const raw = await executeCanonicalAgentCaseResearchTool({
        input: {
          tenantId,
          agentId,
          userId,
          toolName: 'evidence_dossier_create',
          payload: mismatchedPayload,
          runtime: durableRuntime() as any,
        },
        db: chatThreadDb() as any,
        parsed: { data: mismatchedPayload },
      } as any)

      expect(JSON.parse(raw ?? '{}')).toMatchObject({
        code: 'INVALID_EXECUTION_CONTEXT',
        safe_details: {
          failed_dimension: 'invocation_capability_identity',
          requested_capability_id: expectedId,
          requested_capability_version: expectedVersion,
        },
      })
      expect(snapshotById).not.toHaveBeenCalled()
      expect(brokerResearch).not.toHaveBeenCalled()
    }
  )

  it('rejects Chat when the run has no pinned capability graph', async () => {
    const raw = await executeCaseResearch(durableRuntime({ capabilityGraphSnapshotId: null }))

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: null,
      },
    })
    expect(snapshotById).not.toHaveBeenCalled()
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it('rejects Chat when the tenant-pinned capability graph cannot be loaded', async () => {
    snapshotById.mockResolvedValue(null)

    const raw = await executeCaseResearch()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: 'snapshot-1',
      },
    })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it('turns a pinned graph read failure into the same typed pre-service refusal', async () => {
    snapshotById.mockRejectedValue(new Error('database unavailable'))

    const raw = await executeCaseResearch()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: 'snapshot-1',
      },
    })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it('rejects Chat when the loaded graph does not have the run-pinned identity', async () => {
    snapshotById.mockResolvedValue({
      ...caseResearchGraph(),
      reference: { id: 'another-snapshot' },
    })

    const raw = await executeCaseResearch()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: { failed_dimension: 'capability_graph' },
    })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it.each([
    [
      'capability id',
      { id: 'opportunity.research' },
      'opportunity.research',
      '1.0.0',
      'evidence_dossier_create',
    ],
    ['capability version', { version: '2.0.0' }, 'case.research', '2.0.0', 'evidence_dossier_create'],
    [
      'native tool',
      { tool: 'opportunity_research' },
      'case.research',
      '1.0.0',
      'opportunity_research',
    ],
  ] as const)(
    'rejects Chat when the pinned graph mismatches the %s',
    async (_label, overrides, expectedId, expectedVersion, expectedTool) => {
      snapshotById.mockResolvedValue(caseResearchGraph(overrides))

      const raw = await executeCaseResearch()

      expect(JSON.parse(raw)).toMatchObject({
        code: 'INVALID_EXECUTION_CONTEXT',
        safe_details: {
          failed_dimension: 'native_executor_binding',
          binding_state: 'mismatched',
          pinned_capability_id: expectedId,
          pinned_capability_version: expectedVersion,
          pinned_tool: expectedTool,
        },
      })
      expect(brokerResearch).not.toHaveBeenCalled()
    }
  )

  it('rejects Chat when the exact capability is absent from the pinned graph', async () => {
    const graph = caseResearchGraph()
    graph.snapshot.evidence_dossier_create = undefined as any
    snapshotById.mockResolvedValue(graph)

    const raw = await executeCaseResearch()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'native_executor_binding',
        binding_state: 'mismatched',
        pinned_capability_id: null,
      },
    })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it('rejects Chat when the pinned graph marks case research unavailable', async () => {
    snapshotById.mockResolvedValue(
      caseResearchGraph({
        available: false,
        unavailable_reason: 'Case research runtime is not ready.',
      })
    )

    const raw = await executeCaseResearch()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'graph_availability',
        graph_available: false,
        unavailable_reason: 'Case research runtime is not ready.',
      },
    })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it.each([
    ['forbidden', { rollout: { stage: 'shadow', execution_allowed: false } }, 'shadow'],
    ['absent', { rollout: undefined }, null],
  ] as const)(
    'rejects Chat when pinned rollout admission is %s',
    async (_label, overrides, stage) => {
      snapshotById.mockResolvedValue(caseResearchGraph(overrides))

      const raw = await executeCaseResearch()

      expect(JSON.parse(raw)).toMatchObject({
        code: 'INVALID_EXECUTION_CONTEXT',
        safe_details: {
          failed_dimension: 'rollout_execution_allowed',
          rollout_execution_allowed: false,
          rollout_stage: stage,
        },
      })
      expect(brokerResearch).not.toHaveBeenCalled()
    }
  )

  it('rejects Chat when the canonical runtime owner is absent', async () => {
    capabilityOwner.mockReturnValue(null)

    const raw = await executeCaseResearch()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'native_executor_binding',
        binding_state: 'missing',
      },
    })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it.each([
    ['capability id', { capability_id: 'opportunity.research' }],
    ['capability version', { capability_version: '2.0.0' }],
    [
      'owner module',
      { owner_module: 'apps/core/src/toolbroker/OpportunityResearchBrokerService.ts' },
    ],
    ['entrypoint', { execution_entrypoints: ['opportunity_research'] }],
    ['extra entrypoint', { execution_entrypoints: ['evidence_dossier_create', 'retired_research'] }],
    ['runtime exposure', { exposure: 'fixture_only' }],
  ] as const)(
    'rejects Chat when the registered %s binding mismatches',
    async (_label, overrides) => {
      capabilityOwner.mockReturnValue(exactCaseResearchOwner(overrides))

      const raw = await executeCaseResearch()

      expect(JSON.parse(raw)).toMatchObject({
        code: 'INVALID_EXECUTION_CONTEXT',
        safe_details: {
          failed_dimension: 'native_executor_binding',
          binding_state: 'mismatched',
        },
      })
      expect(brokerResearch).not.toHaveBeenCalled()
    }
  )

  it('preserves the separately governed task executor path without applying Chat admission', async () => {
    const taskDb = {
      selectFrom: vi.fn(() => {
        throw new Error('task path queried Chat')
      }),
    }
    const raw = await executeCaseResearch(
      { sessionId: 'task-session', runId: 'task-run' },
      {},
      taskDb
    )

    expect(taskDb.selectFrom).not.toHaveBeenCalled()
    expect(snapshotById).not.toHaveBeenCalled()
    expect(capabilityOwner).not.toHaveBeenCalled()
    expect(brokerResearch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(raw)).toMatchObject({ dossier_ref: dossierRef, status: 'completed' })
  })

  it('passes the acting user as the research requester', async () => {
    await executeCaseResearch({ sessionId: 'task-session', runId: 'task-run' })

    expect(brokerResearch).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: userId }))
  })

  it('refuses case research without an acting user before planning or reading anything', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'evidence_dossier_create',
        payload,
        runtime: { sessionId: 'task-session', runId: 'task-run' } as any,
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it('refuses a dossier read without an acting user before any statement', async () => {
    const raw = await executeCanonicalAgentTool(
      { tenantId, agentId, toolName: 'evidence_dossier_get', payload: { dossier_ref: dossierRef } },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(dossierGet).not.toHaveBeenCalled()
  })

  it("answers another member's dossier as not found", async () => {
    dossierGet.mockResolvedValue(null)

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'evidence_dossier_get',
        payload: { dossier_ref: dossierRef },
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({ error_code: 'NOT_FOUND' })
    expect(dossierToChat).not.toHaveBeenCalled()
  })

  it('loads a durable dossier through the tenant-scoped dossier service', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'evidence_dossier_get',
        payload: { dossier_ref: dossierRef },
      },
      {} as any
    )

    expect(dossierGet).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        dossier_ref: dossierRef,
        requested_by: userId,
      })
    )
    expect(JSON.parse(raw)).toMatchObject({
      dossier_ref: dossierRef,
      projection: 'agent_chat_summary',
    })
  })
})
