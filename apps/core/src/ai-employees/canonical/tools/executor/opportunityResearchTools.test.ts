import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const brokerResearch = vi.hoisted(() => vi.fn())
const snapshotById = vi.hoisted(() => vi.fn())
const capabilityOwner = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/OpportunityResearchBrokerService', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../../toolbroker/OpportunityResearchBrokerService')
  >()),
  OpportunityResearchBrokerService: class OpportunityResearchBrokerService {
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

import { executeCanonicalAgentTool } from './index'
import { executeCanonicalAgentOpportunityResearchTool } from './opportunityResearchTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const loopPath = path.resolve(process.cwd(), 'src/ai-employees/canonical/runtime/loop.ts')

async function readLoopSource(): Promise<string> {
  return readFile(loopPath, 'utf8')
}

function countOccurrences(source: string, needle: string): number {
  return source.split(needle).length - 1
}

const payload = {
  capability_id: 'opportunity.research' as const,
  capability_version: '1.0.0' as const,
  query_terms: ['Example GmbH', 'proposal'],
  mailbox_roles: ['business'] as const,
  limit: 5,
}

function opportunityGraph(overrides: Record<string, unknown> = {}) {
  const rollout = {
    capability_id: 'opportunity.research',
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
      opportunity_research: {
        id: 'opportunity.research',
        version: '1.0.0',
        available: true,
        unavailable_reason: null,
        tool: 'opportunity_research',
        rollout,
        ...overrides,
      },
    },
  }
}

function exactOpportunityOwner(overrides: Record<string, unknown> = {}) {
  return {
    capability_id: 'opportunity.research',
    capability_version: '1.0.0',
    owner_module: 'apps/core/src/toolbroker/OpportunityResearchBrokerService.ts',
    execution_entrypoints: ['opportunity_research'],
    governance: 'legacy_compatibility',
    authorization: 'legacy_compatibility',
    exposure: 'runtime',
    fixture_keys: ['missed-email-opportunity'],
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
 * A minimal `chat_threads` reader matching the one real statement the tenant-thread mail gate
 * runs (`select(['visibility']).where('id', ...).where('tenant_id', ...).executeTakeFirst()`).
 * Defaults to a private thread so every pre-existing test below -- none of which is about thread
 * visibility -- keeps exercising exactly the path it did before the gate existed.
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

async function executeOpportunity(
  runtime: Record<string, unknown> | undefined = durableRuntime(),
  payloadOverrides: Record<string, unknown> = {},
  db: unknown = chatThreadDb()
) {
  return executeCanonicalAgentTool(
    {
      tenantId,
      agentId,
      userId,
      toolName: 'opportunity_research',
      payload: { ...payload, ...payloadOverrides },
      runtime: runtime as any,
    },
    db as any
  )
}

describe('Canonical agent runtime opportunity research tool', () => {
  beforeEach(() => {
    brokerResearch.mockReset()
    snapshotById.mockReset()
    capabilityOwner.mockReset()
    snapshotById.mockResolvedValue(opportunityGraph())
    capabilityOwner.mockReturnValue(exactOpportunityOwner())
    brokerResearch.mockResolvedValue({
      broker_run_id: '44444444-4444-4444-8444-444444444444',
      trace_id: '55555555-5555-4555-8555-555555555555',
      capability: { id: 'opportunity.research', version: '1.0.0' },
      result: {
        status: 'partial',
        decision_boundary: {
          candidate_set_only: false,
          exact_source_semantic_review_completed: true,
        },
      },
    })
  })

  it('both Chat dispatch paths provision the same durable Broker session before research', async () => {
    const source = await readLoopSource()
    const seamStart = source.indexOf('const executeOneToolCall = async (')
    const seamEnd = source.indexOf(
      'const { emitRunTerminal, persistCommittedTerminalEvents, markTerminalEmitted }',
      seamStart
    )
    const batchCall = source.indexOf('if (turn.toolCalls.length > 1) {')
    const singleCall = source.indexOf('const toolCall = turn.toolCalls[0]')
    expect(seamStart).toBeGreaterThan(-1)
    expect(seamEnd).toBeGreaterThan(seamStart)
    expect(batchCall).toBeGreaterThan(seamEnd)
    expect(singleCall).toBeGreaterThan(batchCall)

    const researchPreflight = source.indexOf(
      'const requiresResearchToolBrokerSessionForCurrentTurn = (toolName: string): boolean =>'
    )
    expect(researchPreflight).toBeGreaterThan(-1)
    expect(source.slice(researchPreflight, seamStart)).toContain(
      "toolName === 'opportunity_research' || toolName === 'evidence_dossier_create'"
    )

    // The one dispatch seam provisions the session for research before its write-ahead and
    // dispatch, so every path that calls the seam inherits it.
    const seam = source.slice(seamStart, seamEnd)
    const seamResearchGate = seam.indexOf(
      'requiresResearchToolBrokerSessionForCurrentTurn(toolCall.name)'
    )
    const seamProvision = seam.indexOf('await ensureToolBrokerSessionForCurrentTurn()')
    expect(seamResearchGate).toBeGreaterThan(-1)
    expect(seamProvision).toBeGreaterThan(seamResearchGate)
    expect(seamProvision).toBeLessThan(seam.indexOf('await beginStepRecord('))
    expect(seamProvision).toBeLessThan(seam.indexOf('await sourceAdapter.executeTool({'))

    // The batch path also provisions once before any concurrent dispatch, so parallel reads reuse
    // one session instead of racing to create several; the single path is a plain seam call.
    const batch = source.slice(batchCall, singleCall)
    const single = source.slice(singleCall)
    const batchResearchGate = batch.indexOf(
      'requiresResearchToolBrokerSessionForCurrentTurn(toolCall.name)'
    )
    const batchProvision = batch.indexOf('await ensureToolBrokerSessionForCurrentTurn()')
    expect(batchResearchGate).toBeGreaterThan(-1)
    expect(batchProvision).toBeGreaterThan(batchResearchGate)
    expect(batchProvision).toBeLessThan(batch.indexOf('executeOneToolCall({'))
    expect(countOccurrences(batch, 'executeOneToolCall({')).toBe(1)
    expect(countOccurrences(single, 'executeOneToolCall({')).toBe(1)
    expect(single).not.toContain('sourceAdapter.executeTool(')
    expect(countOccurrences(source, 'await ensureToolBrokerSessionForCurrentTurn()')).toBe(2)
  })

  it('reaches the existing semantic broker only with the exact pinned Chat binding', async () => {
    const raw = await executeOpportunity()

    expect(brokerResearch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        requestedBy: userId,
        agentSessionId: 'session-1',
        agentSessionRunId: 'run-1',
        queryTerms: ['Example GmbH', 'proposal'],
        mailboxRoles: ['business'],
        resultLimit: 5,
        surface: 'chat',
      })
    )
    expect(snapshotById).toHaveBeenCalledWith(tenantId, 'snapshot-1')
    expect(capabilityOwner).toHaveBeenCalledWith('opportunity.research', '1.0.0')
    expect(JSON.parse(raw)).toMatchObject({
      capability: { id: 'opportunity.research' },
      result: {
        decision_boundary: {
          candidate_set_only: false,
          exact_source_semantic_review_completed: true,
        },
      },
    })
  })

  it('refuses opportunity research in a tenant-visible chat thread before any graph lookup or mail read', async () => {
    const raw = await executeOpportunity(durableRuntime(), {}, chatThreadDb('tenant'))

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
      const raw = await executeOpportunity(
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

  it('allows opportunity research in a private chat thread', async () => {
    const raw = await executeOpportunity(durableRuntime(), {}, chatThreadDb('private'))

    expect(brokerResearch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(raw)).toMatchObject({ capability: { id: 'opportunity.research' } })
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
      const raw = await executeOpportunity(durableRuntime({ [field]: null }))

      expect(JSON.parse(raw)).toMatchObject({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message: expect.stringContaining('TOOL_BROKER_SESSION_REQUIRED'),
      })
      expect(snapshotById).not.toHaveBeenCalled()
      expect(brokerResearch).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['capability id', { capability_id: 'case.research' }, 'case.research', '1.0.0'],
    ['capability version', { capability_version: '2.0.0' }, 'opportunity.research', '2.0.0'],
  ] as const)(
    'rejects a mismatched invocation %s before graph lookup or service execution',
    async (_label, overrides, expectedId, expectedVersion) => {
      const mismatchedPayload = { ...payload, ...overrides }
      const raw = await executeCanonicalAgentOpportunityResearchTool({
        input: {
          tenantId,
          agentId,
          userId,
          toolName: 'opportunity_research',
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
    const raw = await executeOpportunity(durableRuntime({ capabilityGraphSnapshotId: null }))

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

    const raw = await executeOpportunity()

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

    const raw = await executeOpportunity()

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
      ...opportunityGraph(),
      reference: { id: 'another-snapshot' },
    })

    const raw = await executeOpportunity()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: { failed_dimension: 'capability_graph' },
    })
    expect(brokerResearch).not.toHaveBeenCalled()
  })

  it.each([
    ['capability id', { id: 'case.research' }, 'case.research', '1.0.0', 'opportunity_research'],
    [
      'capability version',
      { version: '2.0.0' },
      'opportunity.research',
      '2.0.0',
      'opportunity_research',
    ],
    ['native tool', { tool: 'evidence_dossier_create' }, 'opportunity.research', '1.0.0', 'evidence_dossier_create'],
  ] as const)(
    'rejects Chat when the pinned graph mismatches the %s',
    async (_label, overrides, expectedId, expectedVersion, expectedTool) => {
      snapshotById.mockResolvedValue(opportunityGraph(overrides))

      const raw = await executeOpportunity()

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
    const graph = opportunityGraph()
    graph.snapshot.opportunity_research = undefined as any
    snapshotById.mockResolvedValue(graph)

    const raw = await executeOpportunity()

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

  it('rejects Chat when the pinned graph marks opportunity research unavailable', async () => {
    snapshotById.mockResolvedValue(
      opportunityGraph({
        available: false,
        unavailable_reason: 'Opportunity research runtime is not ready.',
      })
    )

    const raw = await executeOpportunity()

    expect(JSON.parse(raw)).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      safe_details: {
        failed_dimension: 'graph_availability',
        graph_available: false,
        unavailable_reason: 'Opportunity research runtime is not ready.',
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
      snapshotById.mockResolvedValue(opportunityGraph(overrides))

      const raw = await executeOpportunity()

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

    const raw = await executeOpportunity()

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
    ['capability id', { capability_id: 'case.research' }],
    ['capability version', { capability_version: '2.0.0' }],
    ['owner module', { owner_module: 'apps/core/src/toolbroker/CaseResearchBrokerService.ts' }],
    ['entrypoint', { execution_entrypoints: ['evidence_dossier_create'] }],
    ['extra entrypoint', { execution_entrypoints: ['opportunity_research', 'retired_research'] }],
    ['runtime exposure', { exposure: 'fixture_only' }],
  ] as const)(
    'rejects Chat when the registered %s binding mismatches',
    async (_label, overrides) => {
      capabilityOwner.mockReturnValue(exactOpportunityOwner(overrides))

      const raw = await executeOpportunity()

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

  it('preserves the separately governed task/chore executor path without applying Chat admission', async () => {
    const raw = await executeOpportunity({ sessionId: 'task-session', runId: 'task-run' })

    expect(snapshotById).not.toHaveBeenCalled()
    expect(capabilityOwner).not.toHaveBeenCalled()
    expect(brokerResearch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(raw)).toMatchObject({ capability: { id: 'opportunity.research' } })
  })

  // Review of #1292: the research reads the requester's own mailboxes on every surface.
  it('refuses without a requesting user before the broker runs', async () => {
    const result = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId: null,
        toolName: 'opportunity_research',
        payload,
        runtime: durableRuntime() as any,
      },
      {} as any
    )
    expect(result).toContain('POLICY_DENIED')
    expect(brokerResearch).not.toHaveBeenCalled()
  })
})
