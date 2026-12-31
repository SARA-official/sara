import { beforeEach, describe, expect, it, vi } from 'vitest'

const brokerBrief = vi.hoisted(() => vi.fn())
const markBrokerRunActive = vi.hoisted(() => vi.fn())
const attachBrokerRun = vi.hoisted(() => vi.fn())
const snapshotById = vi.hoisted(() => vi.fn())
const capabilityOwner = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/ToolBrokerBriefBrokerService', () => ({
  ToolBrokerBriefBrokerService: class ToolBrokerBriefBrokerService {
    brief = brokerBrief
  },
}))

vi.mock('../../../../toolbroker/ToolBrokerSessionService', () => ({
  ToolBrokerSessionService: class ToolBrokerSessionService {
    markBrokerRunActive = markBrokerRunActive
    attachBrokerRun = attachBrokerRun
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

import { executeCanonicalAgentTool } from './index'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const payload = {
  subject: { entity: 'company', query: 'Example Industries' },
  sources: [
    {
      source_key: 'mail',
      kind: 'email_retrieval',
      request: { query_terms: ['Example Industries'], order_by: 'newest_first' },
    },
    {
      source_key: 'billing',
      kind: 'semantic_connector_read',
      semantic_intent: {
        operation: 'read',
        provider: 'runtime-provider',
        entity: 'invoice',
        mode: 'latest_n',
        count: 3,
        result_level: 'preview',
      },
    },
  ],
  budget_profile: 'balanced',
  result_mode: 'summary',
}

function briefGraph(overrides: Record<string, unknown> = {}) {
  const rollout = {
    capability_id: 'toolbroker.brief',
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
      source_summary_create: {
        id: 'toolbroker.brief',
        version: '1.0.0',
        available: true,
        unavailable_reason: null,
        tool: 'source_summary_create',
        rollout,
        ...overrides,
      },
    },
  }
}

function exactBriefOwner(overrides: Record<string, unknown> = {}) {
  return {
    capability_id: 'toolbroker.brief',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/ToolBrokerBriefBrokerService.ts',
    execution_entrypoints: ['source_summary_create'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: [],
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

/**
 * A `selectFrom('chat_threads')` chain that resolves to `{ visibility }` regardless of the
 * `select`/`where` calls made on it -- the one statement the tenant-thread mail gate runs. The
 * default payload's `mail` source (`kind: 'email_retrieval'`) makes every brief below a mail read,
 * so every test needs a working thread lookup; defaulting to `private` keeps the existing tests
 * exercising exactly the path they did before the gate existed.
 */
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
  return { selectFrom: () => builder }
}

async function executeBrief(
  runtime = durableRuntime(),
  briefPayload: Record<string, unknown> = payload,
  db: unknown = chatThreadDb()
) {
  return executeCanonicalAgentTool(
    {
      tenantId,
      agentId,
      userId,
      toolName: 'source_summary_create' as any,
      payload: briefPayload,
      runtime: runtime as any,
    },
    db as any
  )
}

describe('Canonical agent runtime Tool Broker brief tool', () => {
  beforeEach(() => {
    brokerBrief.mockReset()
    markBrokerRunActive.mockReset()
    attachBrokerRun.mockReset()
    snapshotById.mockReset()
    capabilityOwner.mockReset()
    snapshotById.mockResolvedValue(briefGraph())
    capabilityOwner.mockReturnValue(exactBriefOwner())
    markBrokerRunActive.mockResolvedValue({})
    attachBrokerRun.mockResolvedValue({})
    brokerBrief.mockResolvedValue({
      schema: 'sara.toolbroker.brief-execution.v1',
      broker_run_id: 'broker-run-1',
      workplanner_run_id: 'planner-run-1',
      status: 'queued',
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        broker_run_id: 'broker-run-1',
        workplanner_run_id: 'planner-run-1',
        state: 'queued',
      },
    })
  })

  it('queues a declarative multi-source brief only with the exact pinned native binding', async () => {
    const raw = await executeBrief()

    expect(brokerBrief).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        requestedBy: userId,
        agentSessionId: 'session-1',
        agentSessionRunId: 'run-1',
        subject: payload.subject,
        background: true,
      })
    )
    expect(brokerBrief.mock.calls[0]?.[0].sources).toEqual([
      expect.objectContaining({ source_key: 'mail', kind: 'email_retrieval' }),
      expect.objectContaining({ source_key: 'billing', kind: 'semantic_connector_read' }),
    ])
    expect(JSON.parse(raw)).toMatchObject({
      broker_run_id: 'broker-run-1',
      tool_broker_session_id: 'broker-session-1',
      background_handoff: { state: 'queued' },
    })
    expect(markBrokerRunActive).toHaveBeenCalled()
    expect(attachBrokerRun).toHaveBeenCalled()
    expect(snapshotById).toHaveBeenCalledWith(tenantId, 'snapshot-1')
    expect(capabilityOwner).toHaveBeenCalledWith('toolbroker.brief', '1.0.0')
  })

  describe('tenant-visible chat thread mail gate', () => {
    it('refuses a brief with an email_retrieval source in a tenant-visible thread, before any read', async () => {
      const raw = await executeBrief(durableRuntime(), payload, chatThreadDb('tenant'))

      expect(JSON.parse(raw)).toMatchObject({
        error_code: 'POLICY_DENIED',
        message: 'mail access is disabled in shared threads; use a private thread',
      })
      expect(snapshotById).not.toHaveBeenCalled()
      expect(capabilityOwner).not.toHaveBeenCalled()
      expect(brokerBrief).not.toHaveBeenCalled()
    })

    it.each([
      ['missing', null, tenantId],
      ['tenant-mismatched', 'tenant', '99999999-9999-4999-8999-999999999999'],
    ] as const)(
      'fails closed before graph lookup or Broker execution when the current Chat thread row is %s',
      async (_condition, visibility, rowTenantId) => {
        const raw = await executeBrief(
          durableRuntime(),
          payload,
          chatThreadDb(visibility, rowTenantId)
        )

        expect(JSON.parse(raw)).toMatchObject({
          error_code: 'POLICY_DENIED',
          message: 'mail access is disabled in shared threads; use a private thread',
        })
        expect(snapshotById).not.toHaveBeenCalled()
        expect(capabilityOwner).not.toHaveBeenCalled()
        expect(brokerBrief).not.toHaveBeenCalled()
      }
    )

    it.each([
      [
        'an omitted capability and provider sara',
        {
          operation: 'read',
          provider: 'sara',
          entity: 'email',
          mode: 'search',
        },
      ],
      [
        'an omitted capability and exact providers sara',
        {
          operation: 'read',
          providers: ['sara'],
          entity: 'email',
          mode: 'search',
        },
      ],
    ] as const)(
      'refuses a brief whose semantic_connector_read selects mail through %s',
      async (_label, semanticIntent) => {
        const connectorEmailPayload = {
          ...payload,
          sources: [
            {
              source_key: 'mail_via_connector',
              kind: 'semantic_connector_read',
              semantic_intent: { ...semanticIntent, result_level: 'preview' },
            },
            payload.sources[1],
          ],
        }
        const raw = await executeBrief(
          durableRuntime(),
          connectorEmailPayload,
          chatThreadDb('tenant')
        )

        expect(JSON.parse(raw)).toMatchObject({
          error_code: 'POLICY_DENIED',
          message: 'mail access is disabled in shared threads; use a private thread',
        })
        expect(brokerBrief).not.toHaveBeenCalled()
      }
    )

    it('allows a brief with an email_retrieval source in a private thread', async () => {
      const raw = await executeBrief(durableRuntime(), payload, chatThreadDb('private'))

      expect(JSON.parse(raw)).not.toMatchObject({ error_code: 'POLICY_DENIED' })
      expect(brokerBrief).toHaveBeenCalled()
    })

    it('does not gate a brief with only non-email sources in a tenant-visible thread', async () => {
      const nonEmailPayload = {
        ...payload,
        sources: [
          {
            source_key: 'billing',
            kind: 'semantic_connector_read',
            semantic_intent: {
              operation: 'read',
              provider: 'runtime-provider',
              entity: 'invoice',
              mode: 'latest_n',
              count: 3,
              result_level: 'preview',
            },
          },
          {
            source_key: 'contacts',
            kind: 'semantic_connector_read',
            semantic_intent: {
              operation: 'read',
              provider: 'runtime-provider',
              entity: 'contact',
              mode: 'search',
              query: 'Example Industries',
              result_level: 'preview',
            },
          },
        ],
      }
      const raw = await executeBrief(durableRuntime(), nonEmailPayload, chatThreadDb('tenant'))

      expect(JSON.parse(raw)).not.toMatchObject({ error_code: 'POLICY_DENIED' })
      expect(brokerBrief).toHaveBeenCalled()
    })
  })

  it('rejects a brief before execution when the run has no pinned capability graph', async () => {
    const raw = await executeBrief(durableRuntime({ capabilityGraphSnapshotId: undefined }))

    expect(JSON.parse(raw)).toMatchObject({
      schema: 'sara.tool-broker-error.v2',
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: null,
      },
    })
    expect(snapshotById).not.toHaveBeenCalled()
    expect(brokerBrief).not.toHaveBeenCalled()
  })

  it('rejects a brief before execution when the pinned capability graph cannot be loaded', async () => {
    snapshotById.mockResolvedValue(null)

    const raw = await executeBrief()

    expect(JSON.parse(raw)).toMatchObject({
      schema: 'sara.tool-broker-error.v2',
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: 'snapshot-1',
      },
    })
    expect(brokerBrief).not.toHaveBeenCalled()
  })

  it('rejects a brief before execution when the pinned graph marks it unavailable', async () => {
    snapshotById.mockResolvedValue(
      briefGraph({ available: false, unavailable_reason: 'Brief runtime is not ready.' })
    )

    const raw = await executeBrief()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'graph_availability',
        graph_available: false,
        unavailable_reason: 'Brief runtime is not ready.',
      },
    })
    expect(brokerBrief).not.toHaveBeenCalled()
  })

  it('rejects a brief before execution when the pinned rollout forbids execution', async () => {
    snapshotById.mockResolvedValue(
      briefGraph({ rollout: { stage: 'shadow', execution_allowed: false } })
    )

    const raw = await executeBrief()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'rollout_execution_allowed',
        rollout_execution_allowed: false,
        rollout_stage: 'shadow',
      },
    })
    expect(brokerBrief).not.toHaveBeenCalled()
  })

  it('rejects a brief before execution when its native executor binding is missing', async () => {
    capabilityOwner.mockReturnValue(null)

    const raw = await executeBrief()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'native_executor_binding',
        binding_state: 'missing',
      },
    })
    expect(brokerBrief).not.toHaveBeenCalled()
  })

  it('rejects a brief before execution when its registered native tool binding mismatches', async () => {
    capabilityOwner.mockReturnValue(exactBriefOwner({ execution_entrypoints: ['evidence_dossier_create'] }))

    const raw = await executeBrief()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'native_executor_binding',
        binding_state: 'mismatched',
        registered_entrypoints: ['evidence_dossier_create'],
      },
    })
    expect(brokerBrief).not.toHaveBeenCalled()
  })

  it('rejects a brief before execution when the pinned capability names another native tool', async () => {
    snapshotById.mockResolvedValue(briefGraph({ tool: 'evidence_dossier_create' }))

    const raw = await executeBrief()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'native_executor_binding',
        binding_state: 'mismatched',
        pinned_tool: 'evidence_dossier_create',
      },
    })
    expect(capabilityOwner).not.toHaveBeenCalled()
    expect(brokerBrief).not.toHaveBeenCalled()
  })

  it('derives a closed human-notice recovery when durable runtime identity is missing', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'source_summary_create' as any,
        payload: {
          subject: { entity: 'company', query: 'Example Industries' },
          sources: [
            {
              source_key: 'mail',
              kind: 'email_retrieval',
              request: { query_terms: ['Example Industries'], order_by: 'newest_first' },
            },
            {
              source_key: 'billing',
              kind: 'semantic_connector_read',
              semantic_intent: {
                operation: 'read',
                provider: 'runtime-provider',
                entity: 'invoice',
                mode: 'latest_n',
                count: 3,
                result_level: 'preview',
              },
            },
          ],
          budget_profile: 'balanced',
          result_mode: 'summary',
        },
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      recovery: {
        schema: 'sara.canonical-agent-tool-recovery.v1',
        code: 'human_notice_required',
        strategy: 'inform_the_human',
        automatic: false,
      },
    })
    expect(brokerBrief).not.toHaveBeenCalled()
  })
})
