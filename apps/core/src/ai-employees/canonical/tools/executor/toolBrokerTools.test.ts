import { attachAutoSourcesToChatPayload } from '../../runtime/chatSourceAttachment'
import { executeCanonicalAgentEvidenceResearchTool } from './evidenceResearchTools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'

const brokerRead = vi.hoisted(() => vi.fn())
const brokerReadMany = vi.hoisted(() => vi.fn())
const brokerReadiness = vi.hoisted(() => vi.fn())
const brokerHarnessReadiness = vi.hoisted(() => vi.fn())
const sessionStartOrReuse = vi.hoisted(() => vi.fn())
const sessionClose = vi.hoisted(() => vi.fn())
const graphCurrentSnapshot = vi.hoisted(() => vi.fn())
const graphSnapshotById = vi.hoisted(() => vi.fn())
const evidenceResearch = vi.hoisted(() => vi.fn())
const rolloutAssert = vi.hoisted(() => vi.fn())
const youtubeExecute = vi.hoisted(() => vi.fn())
const youtubeStart = vi.hoisted(() => vi.fn())

vi.mock('../../../../youtube/host/BrokerService', () => ({
  YouTubeBrokerService: class YouTubeBrokerService { start = youtubeStart },
}))

vi.mock('../../../../toolbroker/ToolBrokerService', () => ({
  ToolBrokerService: class ToolBrokerService {
    read = brokerRead
    readMany = brokerReadMany
  },
}))

vi.mock('../../../../toolbroker/EvidenceResearchBrokerService', () => ({
  EvidenceResearchBrokerService: class EvidenceResearchBrokerService {
    research = evidenceResearch
  },
}))

vi.mock('../../../../youtube/host/BrokerTool', () => ({
  executeYouTubeTool: youtubeExecute,
}))

vi.mock('../../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    static forTurn() { return new ToolBrokerRolloutService() }
    assertExecutionAllowed = rolloutAssert
  },
}))

vi.mock('../../../../toolbroker/runtime', () => ({
  getToolBrokerConnectorReadiness: brokerReadiness,
  getToolBrokerHarnessReadiness: brokerHarnessReadiness,
}))

vi.mock('../../../../toolbroker/ToolBrokerSessionService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../toolbroker/ToolBrokerSessionService')>()),
  ToolBrokerSessionService: class ToolBrokerSessionService {
    startOrReuse = sessionStartOrReuse
    close = sessionClose
  },
}))

vi.mock(
  '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService')
    >()),
    CapabilityGraphSnapshotService: class CapabilityGraphSnapshotService {
      getCurrentSnapshot = graphCurrentSnapshot
      getSnapshotById = graphSnapshotById
    },
  })
)

import { env } from '../../../../config/env'
import {
  compareEmailQueryDimensions,
  type EmailQueryDimensionsV1,
} from '../../../../services/read-adapters/ReadAdapter'
import {
  replayStoredToolBrokerError,
  ToolBrokerError,
} from '../../../../toolbroker/errors/ToolBrokerError'
import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
} from '../../subprocess/contracts'
import { enforceRegisteredCanonicalAgentToolResultBudget } from '../../runtime/toolResultBudget'
import { buildRecoveryDiagnostic, parseToolResultError } from '../../runtime/loopToolSupport'
import { withStepTimings } from '../../runtime/stepTimings'
import { metadataMap } from '../metadata'
import { executeCanonicalAgentTool } from './index'
import { executeCanonicalAgentToolBrokerTool, executorErrorCode, formatToolBrokerError } from './toolBrokerTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const chatRuntime = {
  sessionId: '77777777-7777-4777-8777-777777777777',
  runId: '88888888-8888-4888-8888-888888888888',
  chatThreadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  chatTurnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  capabilityGraphSnapshotId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceMessageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
}

/** A `selectFrom(table)` chain that resolves to `result` regardless of the `select`/`selectAll`/
 * `where` calls made on it -- enough to stand in for both the `tool_broker_session` row lookup
 * and the tenant-thread mail gate's `chat_threads` visibility lookup. */
function fakeQuery(result: unknown) {
  const builder: any = {
    innerJoin: () => builder,
    select: () => builder,
    selectAll: () => builder,
    where: () => builder,
    executeTakeFirst: async () => result,
  }
  return builder
}

/** Minimal multi-table `ctx.db` fake for tests that reach the tenant-thread mail gate's
 * `chat_threads` lookup, optionally alongside another table (`connected_result_read`'s own
 * `tool_broker_session` row). Defaults to a private thread so a test that only cares about
 * a different assertion is unaffected by the gate. */
function chatThreadDb(
  visibility: 'private' | 'tenant' | null = 'private',
  otherTables: Record<string, unknown> = {},
  rowTenantId = tenantId
): any {
  return {
    selectFrom: (table: string) => {
      if (table === 'chat_threads') {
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
        return builder
      }
      if (table in otherTables) return fakeQuery(otherTables[table])
      throw new Error(`unexpected selectFrom(${table})`)
    },
  }
}

const childDispatch = {
  sessionId: '12121212-1212-4121-8121-121212121212',
  runId: '13131313-1313-4131-8131-131313131313',
  leaseOwner: 'worker-child-1',
  leaseGeneration: 4,
  dispatchId: '14141414-1414-4141-8141-141414141414',
  parentSessionId: '15151515-1515-4151-8151-151515151515',
  parentRunId: '16161616-1616-4161-8161-161616161616',
  turnId: '17171717-1717-4171-8171-171717171717',
  sourceMessageId: '18181818-1818-4181-8181-181818181818',
  threadId: '19191919-1919-4191-8191-191919191919',
  graphId: '20202020-2020-4202-8202-202020202020',
}

function evidenceResearchChildDispatchRow(overrides: Record<string, unknown> = {}) {
  return {
    child_session_id: childDispatch.sessionId,
    child_tenant_id: tenantId,
    child_agent_id: agentId,
    child_active_run_id: childDispatch.runId,
    child_source_entity_type: 'agent_subprocess_dispatch',
    child_source_entity_id: childDispatch.dispatchId,
    child_run_id: childDispatch.runId,
    child_run_session_id: childDispatch.sessionId,
    child_run_finished_at: null,
    child_run_lease_owner: childDispatch.leaseOwner,
    child_run_lease_generation: childDispatch.leaseGeneration,
    child_run_lease_expires_at: new Date(Date.now() + 60_000),
    dispatch_id: childDispatch.dispatchId,
    dispatch_tenant_id: tenantId,
    dispatch_owner_employee_id: agentId,
    dispatch_parent_session_id: childDispatch.parentSessionId,
    dispatch_parent_run_id: childDispatch.parentRunId,
    dispatch_child_session_id: childDispatch.sessionId,
    dispatch_context_refs_json: [
      EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
      { ref_type: EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE, ref_id: childDispatch.turnId },
      {
        ref_type: EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
        ref_id: childDispatch.graphId,
      },
    ],
    dispatch_allowed_tools_json: ['evidence_research_start'],
    dispatch_denied_tools_json: [],
    dispatch_write_scope_json: { data_scopes: ['email:read'] },
    dispatch_budget_reserved_json: {
      input_tokens: 10_000,
      output_tokens: 2_000,
      tool_calls: 10,
      cost_micros: 500,
    },
    dispatch_deadline_at: new Date(Date.now() + 5 * 60_000),
    parent_session_id: childDispatch.parentSessionId,
    parent_session_type: 'chat',
    parent_source_entity_type: 'chat_thread',
    parent_source_entity_id: childDispatch.threadId,
    parent_agent_id: agentId,
    parent_run_id: childDispatch.parentRunId,
    parent_run_session_id: childDispatch.parentSessionId,
    parent_chat_turn_id: childDispatch.turnId,
    parent_tool_scope_snapshot_json: {
      semantic_broker_surface: {
        capability_graph_snapshot_id: childDispatch.graphId,
        capability_refs: [
          {
            id: EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
            version: EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
          },
        ],
      },
    },
    source_turn_id: childDispatch.turnId,
    source_turn_tenant_id: tenantId,
    source_thread_id: childDispatch.threadId,
    source_message_id: childDispatch.sourceMessageId,
    source_requester_id: userId,
    source_agent_id: agentId,
    source_session_id: childDispatch.parentSessionId,
    ...overrides,
  }
}

function evidenceResearchChildDispatchDb(row: unknown): any {
  return {
    selectFrom: (table: string) => {
      if (table === 'chat_threads') return fakeQuery({ visibility: 'private' })
      if (table !== 'agent_session as child_session') {
        throw new Error(`unexpected selectFrom(${table})`)
      }
      const join: any = { onRef: () => join, on: () => join }
      const builder: any = {
        innerJoin: (_table: string, callback: (join: any) => unknown) => {
          callback(join)
          return builder
        },
        select: () => builder,
        where: () => builder,
        executeTakeFirst: async () => row,
      }
      return builder
    },
  }
}

const evidenceResearchPayload = {
  capability_id: 'workspace.evidence-research',
  capability_version: '2.0.0',
  entity: 'evidence',
  mode: 'research',
  question: 'Which contract did ACME receive and when?',
  intent: 'evidence_dossier',
  entities: [{ kind: 'company', value: 'ACME' }],
  should_any_terms: ['framework agreement', 'contract'],
  coverage_goal: 'sufficient',
}

function evidenceResearchGraph(overrides: Record<string, unknown> = {}) {
  return {
    reference: { id: chatRuntime.capabilityGraphSnapshotId },
    snapshot: {
      evidence_research: {
        id: 'workspace.evidence-research',
        version: '2.0.0',
        tool: 'connected_system_read',
        available: true,
        unavailable_reason: null,
        rollout: {
          capability_id: 'workspace.evidence-research',
          capability_version: '2.0.0',
          managed: false,
          stage: null,
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: null,
          reason: null,
        },
        ...overrides,
      },
    },
  }
}

describe('Canonical agent runtime Tool Broker executor', () => {
  const originalEnabled = env.TOOL_BROKER_ENABLED
  const originalConnectorReadsEnabled = env.TOOL_BROKER_CONNECTOR_READS_ENABLED

  beforeEach(() => {
    env.TOOL_BROKER_ENABLED = true
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = true
    brokerRead.mockReset()
    brokerReadMany.mockReset()
    evidenceResearch.mockReset()
    youtubeExecute.mockReset()
    rolloutAssert.mockReset()
    brokerReadiness.mockReset()
    brokerHarnessReadiness.mockReset()
    sessionStartOrReuse.mockReset()
    sessionClose.mockReset()
    graphCurrentSnapshot.mockReset()
    graphSnapshotById.mockReset()
    brokerReadiness.mockResolvedValue({
      feature_enabled: true,
      schema_ready: true,
      ready: true,
    })
    brokerHarnessReadiness.mockResolvedValue({
      feature_enabled: true,
      shadow_enabled: false,
      schema_ready: true,
      ready: true,
    })
    sessionStartOrReuse.mockResolvedValue({
      session: { id: '99999999-9999-4999-8999-999999999999' },
      reused: false,
    })
    const snapshot = {
      reference: { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
      snapshot: {
        capabilities: [],
        connector_catalog: [],
      },
    }
    graphCurrentSnapshot.mockResolvedValue(snapshot)
    graphSnapshotById.mockImplementation(async (_tenantId: string, snapshotId: string) =>
      snapshotId === snapshot.reference.id ? snapshot : null
    )
    rolloutAssert.mockResolvedValue({ execution_allowed: true })
    evidenceResearch.mockResolvedValue({
      schema: 'sara.toolbroker.evidence-research-execution.v2',
      broker_run_id: 'broker-evidence-1',
      workplanner_run_id: 'workplanner-evidence-1',
      evidence_research_run_id: 'evidence-run-1',
      trace_id: 'trace-evidence-1',
      status: 'queued',
      coverage_goal: 'sufficient',
      execution_strategy: 'workplanner_v2',
      replayed: false,
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        broker_run_id: 'broker-evidence-1',
        workplanner_run_id: 'workplanner-evidence-1',
        queue_intent_id: 'intent-evidence-1',
        state: 'queued',
      },
    })
    brokerRead.mockResolvedValue({
      broker_run_id: '44444444-4444-4444-8444-444444444444',
      trace_id: '55555555-5555-4555-8555-555555555555',
      capability: {
        id: 'moco.invoice.latest_n',
        version: '1.0.0',
        adapter_id: 'moco.invoice.latest_n',
        adapter_version: '1.0.0',
      },
      result: {
        status: 'success',
        records: [],
        coverage: { status: 'complete_for_request' },
      },
      suggested_sources: [
        {
          title: 'Connection: MOCO',
          url: '/connectors',
          kind: 'uconnector_connection',
          entity_type: 'uconnector_connection',
          entity_id: '66666666-6666-4666-8666-666666666666',
          tool: 'connected_system_read',
          purpose: 'source',
          description: 'connected',
        },
      ],
    })
    brokerReadMany.mockResolvedValue({ mode: 'multi_source', status: 'success', sources: [] })
  })

  afterEach(() => {
    env.TOOL_BROKER_ENABLED = originalEnabled
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = originalConnectorReadsEnabled
  })

  it.each(['chat', 'task'] as const)('uses the %s run surface and exact human principal', async readSurface => {
    brokerRead.mockResolvedValue({ result: { status: 'success', records: [] } })
    await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'connected_system_read',
      payload: { operation: 'read', provider: 'pipedrive', entity: 'deal', mode: 'search', query: 'open deals' },
      runtime: { ...chatRuntime, readSurface, ...(readSurface === 'task'
        ? { chatThreadId: null, chatTurnId: null, sourceMessageId: null, runLeaseOwner: 'worker-task', runLeaseGeneration: 1 } : {}) } },
      (readSurface === 'task' ? { selectFrom: () => fakeQuery({ task_id: 'task-source' }) } : {}) as any)
    expect(brokerRead).toHaveBeenCalledOnce()
    expect(brokerRead.mock.calls[0]![0]).toMatchObject({ surface: readSurface, requestedBy: userId })
    expect(brokerRead.mock.calls[0]![0].requestedBy).not.toBe(agentId)
  })

  it('opens the Task workspace door with its live run and human, without fabricated Chat identity', async () => {
    brokerRead.mockResolvedValue({ status: 'success', result: { records: [] } })
    const runtime = { ...chatRuntime, readSurface: 'task' as const, chatThreadId: null,
      chatTurnId: null, sourceMessageId: null, runLeaseOwner: 'worker-task', runLeaseGeneration: 1 }
    const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
      payload: { domain: 'email', read_mode: 'list', answer_contract: 'list', count: 3 }, runtime },
      { selectFrom: () => fakeQuery({ task_id: 'task-source' }) } as any)
    expect(JSON.parse(raw).error_code).toBeUndefined()
    expect(sessionStartOrReuse).toHaveBeenCalledWith(expect.objectContaining({
      agentSessionId: runtime.sessionId, agentSessionRunId: runtime.runId, requestedBy: userId,
      chatThreadId: null, originChatTurnId: null,
      sourceRefs: [{ kind: 'task', entity_type: 'task', entity_id: 'task-source' }],
    }))
    expect(brokerRead).toHaveBeenCalledWith(expect.objectContaining({ surface: 'task', requestedBy: userId }))
  })

  it('does not let a cached Broker session bypass the authoritative Task run and lease', async () => {
    const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
      payload: { domain: 'email', read_mode: 'list', answer_contract: 'list' },
      runtime: { ...chatRuntime, readSurface: 'task', chatThreadId: null, chatTurnId: null,
        sourceMessageId: null, runLeaseOwner: 'stale-worker', runLeaseGeneration: 1,
        toolBrokerSessionId: 'cached-broker-session' } },
      { selectFrom: () => fakeQuery(undefined) } as any)
    expect(JSON.parse(raw)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(sessionStartOrReuse).not.toHaveBeenCalled()
    expect(brokerRead).not.toHaveBeenCalled()
  })

  it('refuses a principal-less Task read before Broker/readiness and requests the exact notice', async () => {
    const recordMissingReadPrincipal = vi.fn(async () => {})
    const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId: null, toolName: 'workspace_read',
      payload: { domain: 'email', read_mode: 'list', answer_contract: 'list' },
      runtime: { ...chatRuntime, readSurface: 'task', chatThreadId: null, chatTurnId: null,
        sourceMessageId: null, recordMissingReadPrincipal } }, {} as any)
    expect(JSON.parse(raw)).toMatchObject({ error_code: 'POLICY_DENIED',
      message: 'Diese Aufgabe hat keinen Auftraggeber; ich lese deshalb keine persönlichen Daten.' })
    expect(recordMissingReadPrincipal).toHaveBeenCalledWith('Diese Aufgabe hat keinen Auftraggeber; ich lese deshalb keine persönlichen Daten.')
    expect(brokerRead).not.toHaveBeenCalled()
    expect(brokerReadiness).not.toHaveBeenCalled()
  })

  it('dispatches ordered multi-provider reads through the per-source Broker envelope', async () => {
    brokerReadMany.mockResolvedValue({
      mode: 'multi_source',
      status: 'partial',
      sources: [
        {
          provider: 'pipedrive',
          connection_id: 'connection-1',
          broker_run_id: 'run-1',
          status: 'success',
        },
        { provider: 'moco', connection_id: null, broker_run_id: null, status: 'error' },
      ],
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_system_read',
        payload: {
          operation: 'read',
          providers: ['pipedrive', 'moco'],
          entity: 'deal',
          mode: 'search',
          query: 'open EUR deals',
          coverage_goal: 'exhaustive',
        },
        runtime: chatRuntime,
      },
      {} as any
    )

    expect(brokerReadMany).toHaveBeenCalledTimes(1)
    expect(brokerReadMany.mock.calls[0]![0].intent.providers).toEqual(['pipedrive', 'moco'])
    expect(brokerRead).not.toHaveBeenCalled()
    expect(JSON.parse(raw)).toMatchObject({ mode: 'multi_source', status: 'partial' })
  })

  it.each([
    ['ADAPTER_MANIFEST_UNAVAILABLE', 'UPSTREAM_UNAVAILABLE'],
    ['ADAPTER_VERSION_UNAVAILABLE', 'UPSTREAM_UNAVAILABLE'],
    ['ROLLOUT_STATE_CONFLICT', 'UPSTREAM_ERROR'],
  ] as const)('maps %s to %s', (code, expected) => {
    expect(executorErrorCode(new ToolBrokerError({ code, message: 'safe test error' }))).toBe(
      expected
    )
  })

  it('derives the closed recovery hint when Broker expansion is unavailable', async () => {
    brokerHarnessReadiness.mockResolvedValue({
      feature_enabled: true,
      shadow_enabled: false,
      schema_ready: false,
      ready: false,
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_result_read',
        payload: {
          session_id: '99999999-9999-4999-8999-999999999999',
          record_ref: 'moco:invoice:42',
        },
        runtime: chatRuntime,
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      recovery: {
        schema: 'sara.canonical-agent-tool-recovery.v1',
        code: 'runtime_alternative_required',
        strategy: 'use_an_available_tool_or_inform_the_human',
        automatic: false,
      },
    })
  })

  describe('tenant-visible chat thread mail gate', () => {
    const expandSession = {
      id: '99999999-9999-4999-8999-999999999999',
      agent_session_id: chatRuntime.sessionId,
      capability_graph_snapshot_id: 'snap-1',
      state_json: {
        record_refs: ['sara:email:aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa'],
        matched: { provider: 'sara', entity: 'email' },
      },
    }

    it('expands a collision-qualified ref using its exact persisted source and original ref', async () => {
      const qualifiedRef = 'source:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      const sourceBoundSession = {
        ...expandSession,
        state_json: {
          record_source_bindings: {
            [qualifiedRef]: {
              original_ref: 'pipedrive:deal:123',
              source_id: 'source-pipedrive-deal',
            },
          },
          record_sources: {
            'source-pipedrive-deal': {
              provider: 'pipedrive',
              entity: 'deal',
              connection_id: '66666666-6666-4666-8666-666666666666',
              capability_id: 'crm.deal.read',
              capability_version: '1.0.0',
              adapter_id: 'pipedrive.crm',
              adapter_version: '1.0.0',
            },
          },
        },
      }

      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'connected_result_read',
          payload: { session_id: sourceBoundSession.id, record_ref: qualifiedRef },
          runtime: chatRuntime,
        },
        chatThreadDb('private', { tool_broker_session: sourceBoundSession })
      )

      expect(brokerRead).toHaveBeenCalledWith(
        expect.objectContaining({
          intent: expect.objectContaining({
            provider: 'pipedrive',
            entity: 'deal',
            record_ref: 'pipedrive:deal:123',
            connection_id: '66666666-6666-4666-8666-666666666666',
            capability_id: 'crm.deal.read',
            capability_version: '1.0.0',
          }),
        })
      )
    })

    it.each([
      ['spring DST', '2026-03-27T23:30:00.000Z', 2, '2026-03-27T23:00:00.000Z', '2026-03-29T22:00:00.000Z'],
      ['autumn DST', '2026-10-24T22:30:00.000Z', 2, '2026-10-24T22:00:00.000Z', '2026-10-26T23:00:00.000Z'],
      ['year boundary', '2026-12-27T11:00:00.000Z', 7, '2026-12-26T23:00:00.000Z', '2027-01-02T23:00:00.000Z'],
    ] as const)('resolves %s calendar days from the bound message time using local midnights', async (_label, sentAt, days, start, end) => {
      const page={broker_run_id:'44444444-4444-4444-8444-444444444444',trace_id:'t',capability:{id:'workspace.read'},suggested_sources:[],
        result:{status:'success',records:[],coverage:{has_more:true},read_adapter_meta:{continuation:{token:'cursor-from-first-page'}},provenance:{source_refs:[]},warnings:[]}}
      brokerRead.mockResolvedValue(page)
      const driver=new DummyDriver()
      driver.acquireConnection=async()=>({executeQuery:async()=>({rows:[{needs_ancestry:false}]}),
        streamQuery:async function*(){throw new Error('not used')}}) as never
      const compilerDb=new Kysely({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
        createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
      try {
        const payload={domain:'calendar',read_mode:'range',answer_contract:'list',time_range:{calendar_days:days}}
        const firstRaw = (await executeCanonicalAgentToolBrokerTool({
          input:{tenantId,agentId,userId:null,toolName:'workspace_read',payload,runtime:{...chatRuntime,chatSourceSentAt:sentAt}},
          db:{...chatThreadDb('private'),getExecutor:()=>compilerDb.getExecutor()} as any,
          parsed:{success:true,data:payload} as any,
        }))!
        expect((brokerRead.mock.calls[0]![0] as any).intent.workspace.time_range).toEqual({start,end})
        expect((brokerRead.mock.calls[0]![0] as any).intent.workspace.time_range).not.toHaveProperty('calendar_days')
        const cursor = JSON.parse(firstRaw).result.read_adapter_meta.continuation.token
        const continued = { ...payload, calendar_cursor: cursor }
        await executeCanonicalAgentToolBrokerTool({
          input:{tenantId,agentId,userId:null,toolName:'workspace_read',payload:continued,runtime:{...chatRuntime,chatSourceSentAt:sentAt}},
          db:{...chatThreadDb('private'),getExecutor:()=>compilerDb.getExecutor()} as any,
          parsed:{success:true,data:continued} as any,
        })
        expect((brokerRead.mock.calls[1]![0] as any).intent.workspace).toMatchObject({time_range:{start,end},calendar_cursor:cursor})
      } finally { await compilerDb.destroy() }
    })

    it.each([
      [
        'an omitted capability and provider sara',
        {
          provider: 'sara',
          entity: 'email',
          mode: 'search',
        },
      ],
      [
        'an omitted capability and exact providers sara',
        {
          providers: ['sara'],
          entity: 'email',
          mode: 'search',
        },
      ],
    ] as const)(
      'refuses connected_system_read selected by %s in a tenant-visible thread, before any read',
      async (_label, mailPayload) => {
        const raw = await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            userId,
            toolName: 'connected_system_read',
            payload: mailPayload,
            runtime: chatRuntime,
          },
          chatThreadDb('tenant')
        )

        expect(JSON.parse(raw)).toMatchObject({
          error_code: 'POLICY_DENIED',
          message: 'mail access is disabled in shared threads; use a private thread',
        })
        expect(sessionStartOrReuse).not.toHaveBeenCalled()
        expect(brokerRead).not.toHaveBeenCalled()
      }
    )

    it.each([
      ['missing', null, tenantId],
      ['tenant-mismatched', 'tenant', 'ffffffff-ffff-4fff-8fff-ffffffffffff'],
    ] as const)(
      'fails closed before starting a session or Broker read when the current Chat thread row is %s',
      async (_condition, visibility, rowTenantId) => {
        const raw = await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            userId,
            toolName: 'connected_system_read',
            payload: {
              provider: 'sara',
              entity: 'email',
              mode: 'search',
            },
            runtime: chatRuntime,
          },
          chatThreadDb(visibility, {}, rowTenantId)
        )

        expect(JSON.parse(raw)).toMatchObject({
          error_code: 'POLICY_DENIED',
          message: 'mail access is disabled in shared threads; use a private thread',
        })
        expect(sessionStartOrReuse).not.toHaveBeenCalled()
        expect(brokerRead).not.toHaveBeenCalled()
      }
    )

    it.each([
      [
        'an explicit foreign capability id',
        {
          capability_id: 'pipedrive.interaction.semantic',
          provider: 'sara',
          entity: 'email',
          mode: 'search',
        },
      ],
      ['email without a provider selection', { entity: 'email', mode: 'search' }],
      [
        'a mixed providers selection',
        { providers: ['pipedrive', 'sara'], entity: 'email', mode: 'search' },
      ],
    ] as const)(
      'does not misclassify connected_system_read with %s as internal mail',
      async (_label, nonMailPayload) => {
        const raw = await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            userId,
            toolName: 'connected_system_read',
            payload: nonMailPayload,
            runtime: chatRuntime,
          },
          chatThreadDb('tenant')
        )

        expect(JSON.parse(raw)).not.toMatchObject({ error_code: 'POLICY_DENIED' })
        expect(brokerRead).toHaveBeenCalled()
      }
    )

    it('does not gate a non-email connected_system_read capability in a tenant-visible thread', async () => {
      const raw = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'connected_system_read',
          payload: { capability_id: 'sara.document.retrieval', entity: 'document', mode: 'search' },
          runtime: chatRuntime,
        },
        chatThreadDb('tenant')
      )

      expect(JSON.parse(raw)).not.toMatchObject({ error_code: 'POLICY_DENIED' })
      expect(brokerRead).toHaveBeenCalled()
    })

    it.each((['email', 'document'] as const).flatMap(domain =>
      ([undefined, 'bounded', 'sufficient', 'exhaustive'] as const).map(goal => [domain, goal] as const)))(
      'maps %s completion extent %s to Broker without changing source selectors', async (domain, coverage_goal) => {
        const source = domain === 'document'
          ? { domain, answer_contract: 'list', read_mode: 'enumeration',
            document_projection: 'filename_inventory', document_cursor: 'exact-issued-inventory-cursor' }
          : { domain, answer_contract: 'research', read_mode: 'list', count: 10,
            topic_terms: ['Wartung'], email_cursor: 'exact-issued-email-cursor' }
        const payload = { ...source, ...(coverage_goal === undefined ? {} : { coverage_goal }) }
        const db = chatThreadDb('private')
        const selectFrom = db.selectFrom
        db.selectFrom = (table: string) => {
          if (table !== 'agent_session_run as run') return selectFrom(table)
          const builder: any = {
            innerJoin: () => builder, select: () => builder, where: () => builder,
            executeTakeFirst: async () => ({ tool_scope_snapshot_json: {
              schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat',
              tools: [{ name: 'workspace_read', status: 'available' }], withheld_tools: [],
            } }),
          }
          return builder
        }
        const timings: Record<string, number> = {}
        const result = await withStepTimings(timings, () => executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
          payload, runtime: chatRuntime }, db))
        expect(brokerRead.mock.calls.length, result).toBe(1)
        expect(JSON.parse(result)).not.toHaveProperty('runtime_timings')
        if (domain === 'document') {
          expect(JSON.parse(result).query_contract).toMatchObject({
            tool: 'get_my_capabilities',
            arguments: { include_schemas: true, tool_names: ['workspace_read'] },
          })
        } else {
          expect(JSON.parse(result)).not.toHaveProperty('query_contract')
        }
        for (const key of ['broker.session.readiness_ms', 'broker.session.start_ms', 'broker.session_ms',
          'executor.workspace.broker_read_ms', domain === 'document' ? 'executor.workspace.inventory_timezone_ms' : 'executor.workspace.timezone_ms']) {
          expect(timings[key]).toBeGreaterThanOrEqual(0)
          expect(timings[`${key}_finished_offset_ms`]).toBeGreaterThanOrEqual(timings[`${key}_started_offset_ms`]!)
        }
        expect(timings['executor.workspace.broker_read_ms_started_offset_ms']).toBeGreaterThanOrEqual(timings['broker.session_ms_finished_offset_ms']!)
        expect(timings['executor.workspace.serialize_started_offset_ms']).toBeGreaterThanOrEqual(timings['executor.workspace.broker_read_ms_finished_offset_ms']!)
        expect(timings['executor.workspace.remember_sources_finished_offset_ms']).toBeGreaterThanOrEqual(timings['executor.workspace.serialize_finished_offset_ms']!)
        const intent = brokerRead.mock.calls[0][0].intent
        expect(intent.coverage_goal).toBe(coverage_goal ?? 'bounded')
        expect(intent.workspace).not.toHaveProperty('coverage_goal')
        expect(intent.workspace).toMatchObject({ ...source, count: domain === 'document' ? 105 : 10 })
        expect(payload).toEqual({ ...source, ...(coverage_goal === undefined ? {} : { coverage_goal }) })
      }
    )

    it('delivers Lagebild as one compact snapshot rather than one of twenty-five records', async () => {
      brokerRead.mockResolvedValue({result: {status: 'success', records: [{format: 'sara.lagebild.model-view.v1'}]}})
      const db = chatThreadDb('private')
      const selectFrom = db.selectFrom
      db.selectFrom = (table: string) => {
        if (table !== 'agent_session_run as run') return selectFrom(table)
        const builder: any = {innerJoin: () => builder, select: () => builder, where: () => builder,
          executeTakeFirst: async () => ({tool_scope_snapshot_json: {
            schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat',
            tools: [{name: 'workspace_read', status: 'available'}], withheld_tools: [],
          }})}
        return builder
      }
      const raw = await executeCanonicalAgentTool({tenantId, agentId, userId, toolName: 'workspace_read',
        payload: {domain: 'lagebild', answer_contract: 'list'}, runtime: chatRuntime}, db)
      expect(brokerRead.mock.calls.length, raw).toBe(1)
      expect(brokerRead.mock.calls[0][0].intent.count).toBe(1)
      expect(brokerRead.mock.calls[0][0].intent.workspace.count).toBe(1)
      expect(JSON.parse(raw).result.records).toHaveLength(1)
      expect(raw).toBe(JSON.stringify(JSON.parse(raw)))
    })

    describe('data.query canonical workspace route', () => {
      function queryDb(visibility: 'private' | 'tenant' = 'private') {
        const db = chatThreadDb(visibility)
        const selectFrom = db.selectFrom
        db.selectFrom = (table: string) => {
          if (table !== 'agent_session_run as run') return selectFrom(table)
          const builder: any = {
            innerJoin: () => builder, select: () => builder, where: () => builder,
            executeTakeFirst: async () => ({ tool_scope_snapshot_json: {
              schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat',
              tools: [{ name: 'workspace_read', status: 'available' }], withheld_tools: [],
            } }),
          }
          return builder
        }
        return db
      }

      function queryPayload() {
        return {
          operation: 'data.query', domain: 'document', entity: 'document',
          filter: [
            { field: 'mime', comparison: 'in', value: ['application/pdf', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'] },
            { field: 'created_at', comparison: 'gte', value: '2026-10-15' },
            { field: 'created_at', comparison: 'lte', value: '2026-10-26' },
            { field: 'text', comparison: 'text', value: 'ASMÖ' },
          ],
          page: { size: 2 },
        }
      }

      function queryPage() {
        const match = '11111111-2222-4333-8444-555555555555'
        const gap = '66666666-7777-4888-8999-aaaaaaaaaaaa'
        return {
          broker_run_id: '44444444-4444-4444-8444-444444444444',
          trace_id: '55555555-5555-4555-8555-555555555555',
          capability: { id: 'workspace.read', version: '1.0.0' },
          result: {
            status: 'partial',
            records: [
              { ref: `asset:${match}`, asset_id: match, title: 'TEST matching offer', original_filename: 'TEST-offer.pdf',
                mime: 'application/pdf', created_at: '2026-10-20T12:00:00.000Z', data_query_match: 'match' },
              { ref: `asset:${gap}`, asset_id: gap, title: 'TEST unreadable offer', original_filename: 'TEST-unreadable.pdf',
                mime: 'application/pdf', created_at: '2026-10-20T12:00:00.000Z', data_query_match: 'gap', data_query_gap_reason: 'not_extracted' },
            ],
            read_adapter_meta: {
              query_shape: 'document.enumeration', source_refs: [`asset:${match}`, `asset:${gap}`], limitations: [],
              authority: { entity: 'document', tenant_scoped: true, source_of_truth: 'workspace-assets-table', read_path: 'canonical_domain_service' },
              coverage: { examined_count: 3, returned_count: 2, has_more: true,
                predicate_exhausted: false, negative_claims_allowed: false, status: 'partial', complete_for_request: false },
              continuation: { supported: true, token: 'exact-issued-query-cursor' },
            },
          },
        }
      }

      it('includes the active Mail writing instruction in an exact-recipient Sent data.query', async () => {
        const page = queryPage()
        brokerRead.mockResolvedValue({ ...page, result: { ...page.result, records: [],
          read_adapter_meta: { ...page.result.read_adapter_meta, query_shape: 'email.sender_recency', source_refs: [] },
        } })
        const db = queryDb()
        const selectFrom = db.selectFrom
        db.selectFrom = (table: string) => table === 'tenant_settings'
          ? fakeQuery({ value: { users: { [userId]: { instruction: 'Keep my replies brief.' } } } })
          : selectFrom(table)
        const recipient = 'recipient@example.test'
        const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
          runtime: { ...chatRuntime, readSurface: 'chat' },
          payload: { operation: 'data.query', domain: 'email', entity: 'email', filter: [
            { field: 'to', comparison: 'eq', value: recipient },
            { field: 'direction', comparison: 'eq', value: 'outbound' },
          ] },
        }, db)

        expect(brokerRead).toHaveBeenCalledOnce()
        expect(JSON.parse(raw)).toMatchObject({ mail_writing_context: {
          recipient, instruction: 'Keep my replies brief.', instruction_origin: 'stored',
        } })
      })

      it('delivers the structured Lagebild with a single resolvable source index and a small exhausted page', async () => {
        const readerRefs = Array.from({ length: 720 }, (_, index) => `task:${index}:${'x'.repeat(175)}`)
        const provenanceRefs = ['task:provenance-only', ...readerRefs.slice().reverse()]
        const snapshot = {
          format: 'sara.lagebild.model-view.v1', hints: null, sections: [],
          today: { events: [{ title: 'TEST event', source_refs: [0, 1] }] },
          source_ref_index: [readerRefs[0]!, 'calendar_event:existing'],
        }
        const result = {
          status: 'success',
          records: [snapshot],
          read_adapter_meta: {
            query_shape: 'lagebild.overview', source_refs: readerRefs, limitations: [],
            authority: { entity: 'lagebild', tenant_scoped: true, source_of_truth: 'stored-lagebild-section', read_path: 'prepared_overview' },
            coverage: { examined_count: 1, returned_count: 1, has_more: false, predicate_exhausted: true, negative_claims_allowed: true },
            continuation: { supported: false, token: null },
          },
          provenance: { source_refs: provenanceRefs },
        }
        const firstPage = { ...queryPage(), result }
        const before = JSON.stringify(firstPage)
        const exhaustedView = { ...firstPage,
          result: { ...result, records: [], read_adapter_meta: { ...result.read_adapter_meta,
            coverage: { ...result.read_adapter_meta.coverage, returned_count: 0, predicate_exhausted: false, negative_claims_allowed: false } } },
          paging_facts: { pages_read: 0, more_available: false, source_scope_incomplete: false },
          paging_notice: 'There are no pending supported pages or deferred bodies in this run.',
        }
        brokerRead.mockResolvedValueOnce(firstPage).mockResolvedValueOnce({ ...firstPage,
          model_view: exhaustedView, paging: { read_pages: 0, has_more: false, page_choice_ms: 0, page_choice_calls: 0 },
        })
        const read = async (page: { size: number } | 'next') => enforceRegisteredCanonicalAgentToolResultBudget('workspace_read',
          await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
            payload: { operation: 'data.query', domain: 'lagebild', entity: 'lagebild', filter: [], page },
            runtime: { ...chatRuntime },
          }, queryDb()))

        const first = await read({ size: 1 })
        expect(Buffer.byteLength(first)).toBeGreaterThan(metadataMap.workspace_read.max_result_bytes)
        const delivered = JSON.parse(first)
        expect(delivered).not.toHaveProperty('truncation')
        expect(delivered.records).toHaveLength(1)
        const [record] = delivered.records
        expect(record.today).toEqual(snapshot.today)
        const index: string[] = record.source_ref_index
        expect(index).toEqual([...new Set([...snapshot.source_ref_index, ...readerRefs, ...provenanceRefs])])
        expect(delivered.read_adapter_meta.source_refs.map((position: number) => index[position])).toEqual(readerRefs)
        expect(delivered.provenance.source_refs.map((position: number) => index[position])).toEqual(provenanceRefs)
        expect(delivered.source_ref_index_note).toContain('records[0].source_ref_index')
        expect(JSON.stringify(firstPage)).toBe(before)

        const next = await read('next')
        expect(brokerRead.mock.calls[1]![0].pageNext).toBe(true)
        expect(Buffer.byteLength(next)).toBeLessThan(metadataMap.workspace_read.max_result_bytes)
        expect(JSON.parse(next)).toMatchObject({
          records: [], coverage: { returned: 0, has_more: false, absence_proven: false },
          read_adapter_meta: { source_refs: [] }, provenance: { source_refs: [] },
          paging_facts: { more_available: false }, paging_notice: exhaustedView.paging_notice,
        })
        expect(next).not.toContain(readerRefs[0])
      })

      it('publishes the selected broker view while retaining full raw records privately', async () => {
        const rawPage = queryPage()
        const original = JSON.stringify(rawPage)
        const modelPage = structuredClone(rawPage)
        modelPage.result.records = []
        brokerRead.mockResolvedValue({ ...rawPage, model_view: { ...modelPage,
          delivery_scope: { full_items: 0, short_only_items: 2, full_content_delivered: false },
          not_selected: 'TEST matching offer; TEST unreadable offer. Full content is available through the same read with page next.',
        } })
        const result = JSON.parse(await executeCanonicalAgentTool({ tenantId, agentId, userId,
          toolName: 'workspace_read', payload: queryPayload(), runtime: { ...chatRuntime } }, queryDb()))
        expect(result.records).toEqual([])
        expect(result.delivery_scope.full_content_delivered).toBe(false)
        expect(result.not_selected).toContain('TEST matching offer')
        expect(result.coverage.absence_proven).toBe(false)
        expect(JSON.stringify(result)).not.toContain('exact-issued-query-cursor')
        expect(result).not.toHaveProperty('model_view')
        expect(JSON.stringify(rawPage)).toBe(original)
      })

      it('keeps data.query on one durable Broker read with server scope, exact filters and visible gaps', async () => {
        brokerRead.mockResolvedValue(queryPage())
        const payload = queryPayload()
        const original = JSON.stringify(payload)
        const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
          payload, runtime: { ...chatRuntime } }, queryDb())

        expect(sessionStartOrReuse.mock.calls.length, raw).toBe(1)
        expect(brokerRead.mock.calls.length, raw).toBe(1)
        expect(sessionStartOrReuse).toHaveBeenCalledWith(expect.objectContaining({ tenantId,
          agentSessionId: chatRuntime.sessionId, chatThreadId: chatRuntime.chatThreadId,
          originChatTurnId: chatRuntime.chatTurnId }))
        expect(brokerRead.mock.calls[0][0]).toMatchObject({ tenantId, requestedBy: userId,
          agentSessionId: chatRuntime.sessionId, agentSessionRunId: chatRuntime.runId,
          toolBrokerSessionId: '99999999-9999-4999-8999-999999999999',
          intent: { capability_id: 'workspace.read',
            workspace: { domain: 'document', read_mode: 'enumeration', answer_contract: 'list',
              document_filters: { status: 'all' }, count: 2 },
            document_data_query: { mimeTypes: ['application/pdf', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
              createdAt: [{ comparison: 'gte', value: '2026-10-14T22:00:00.000Z' },
                { comparison: 'lt', value: '2026-10-26T23:00:00.000Z' }], text: 'ASMÖ', direction: 'desc' },
          },
        })
        const result = JSON.parse(raw)
        expect(result).not.toHaveProperty('query_contract')
        expect(result.records).toHaveLength(1)
        expect(result.gaps).toEqual([expect.objectContaining({ filename: 'TEST-unreadable.pdf', reason: 'not_extracted' })])
        expect(result.coverage).toEqual({ examined: 3, returned: 1, omitted: 1, source_total: null,
          coverage: 'partial', has_more: true, absence_proven: false })
        expect(JSON.stringify(result)).not.toContain('exact-issued-query-cursor')
        expect(result.next).toEqual({})
        expect(result.applied.filter).toEqual(payload.filter)
        expect(JSON.stringify(payload)).toBe(original)
      })

      it('retains the tenant-visible document mail gate for data.query before the existing Broker read', async () => {
        brokerRead.mockResolvedValue(queryPage())
        const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
          payload: queryPayload(), runtime: { ...chatRuntime } }, queryDb('tenant'))
        expect(sessionStartOrReuse.mock.calls.length, raw).toBe(1)
        expect(brokerRead.mock.calls.length, raw).toBe(1)
        expect(brokerRead.mock.calls[0][0].intent).toMatchObject({ document_mail_access_disabled: true,
          document_data_query: { text: 'ASMÖ' }, workspace: { domain: 'document', document_filters: { status: 'all' } } })
        expect(JSON.parse(raw).coverage.absence_proven).toBe(false)
      })

      it('refuses unsupported and forged data.query fields without starting a Broker session or read', async () => {
        for (const payload of [
          { ...queryPayload(), filter: [{ field: 'source_time', comparison: 'gte', value: '2026-10-15' }] },
          { ...queryPayload(), tenantId: 'forged-tenant', userId: 'forged-user', role: 'admin' },
        ]) {
          const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
            payload, runtime: { ...chatRuntime } }, queryDb())
          expect(JSON.parse(raw)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
          expect(sessionStartOrReuse).not.toHaveBeenCalled()
          expect(brokerRead).not.toHaveBeenCalled()
        }
      })
    })

    it('registers an issued page receipt and resolves its exact alias before Broker dispatch', async () => {
      const referenceStore = {} as any
      const brokerId = '12345678-1234-4234-8234-123456789abc'
      const token = 'synthetic.signed.page-token'
      brokerRead.mockResolvedValue({ broker_run_id: brokerId, result: { status: 'partial', records: [],
        read_adapter_meta: { query_shape: 'knowledge.object_page', coverage: { has_more: true },
          continuation: { supported: true, token } } } })
      const base = { tenantId, agentId, userId, toolName: 'workspace_read' as const,
        referenceStore, runtime: { ...chatRuntime, toolCallId: 'outer:leaf:0' } }
      const payload = { domain: 'knowledge', read_mode: 'object', object_type: 'contact',
        name: 'synthetic person', answer_contract: 'relationship' }
      await executeCanonicalAgentTool({ ...base, payload }, chatThreadDb('private'))
      await executeCanonicalAgentTool({ ...base, payload: { ...payload, knowledge_cursor: brokerId } }, chatThreadDb('private'))
      expect(brokerRead.mock.calls[1][0].intent.workspace.knowledge_cursor).toBe(token)
      expect(referenceStore.knowledgePageCursors.get(brokerId).toolCallId).toBe('outer:leaf:0')
      const calls = brokerRead.mock.calls.length
      const raw = await executeCanonicalAgentTool({ ...base, userId: 'foreign-actor',
        payload: { ...payload, knowledge_cursor: brokerId } }, chatThreadDb('private'))
      expect(JSON.parse(raw)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
      expect(brokerRead).toHaveBeenCalledTimes(calls)
    })

    it('rejects an unexpanded workspace read batch before any Broker read', async () => {
      const raw = await executeCanonicalAgentTool({ tenantId, agentId, userId, toolName: 'workspace_read',
        payload: { reads: [{ domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'selected name', answer_contract: 'explain' }] },
        runtime: chatRuntime }, chatThreadDb('private'))
      expect(JSON.parse(raw)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
      expect(sessionStartOrReuse).not.toHaveBeenCalled()
      expect(brokerRead).not.toHaveBeenCalled()
    })

    it('refuses workspace_read for domain email in a tenant-visible thread, before any read', async () => {
      const raw = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'workspace_read',
          payload: { domain: 'email', answer_contract: 'list' },
          runtime: chatRuntime,
        },
        chatThreadDb('tenant')
      )

      expect(JSON.parse(raw)).toMatchObject({
        error_code: 'POLICY_DENIED',
        message: 'mail access is disabled in shared threads; use a private thread',
      })
      expect(sessionStartOrReuse).not.toHaveBeenCalled()
      expect(brokerRead).not.toHaveBeenCalled()
    })

    it('allows workspace_read for domain email in a private thread', async () => {
      const raw = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'workspace_read',
          payload: { domain: 'email', answer_contract: 'list' },
          runtime: chatRuntime,
        },
        chatThreadDb('private')
      )

      expect(JSON.parse(raw)).not.toMatchObject({ error_code: 'POLICY_DENIED' })
      expect(brokerRead).toHaveBeenCalled()
    })

    it('does not gate a non-email workspace_read domain in a tenant-visible thread', async () => {
      const raw = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'workspace_read',
          payload: { domain: 'calendar', answer_contract: 'fact', read_mode: 'next' },
          runtime: chatRuntime,
        },
        chatThreadDb('tenant')
      )

      expect(JSON.parse(raw)).not.toMatchObject({ error_code: 'POLICY_DENIED' })
      expect(brokerRead).toHaveBeenCalled()
    })

    it('attaches only exact returned email record refs from workspace_read provenance', async () => {
      brokerRead.mockResolvedValue({
        broker_run_id: '44444444-4444-4444-8444-444444444444',
        trace_id: '55555555-5555-4555-8555-555555555555',
        capability: { id: 'workspace.read' },
        result: {
          records: [
            {
              ref: 'email_message:message-1',
              entity_type: 'email_message',
              subject: 'Shared subject',
            },
            {
              ref: 'email_message:message-2',
              entity_type: 'email_message',
              subject: 'Shared subject',
            },
            { ref: 'email_message:message-1', entity_type: 'email_message', subject: 'Duplicate' },
            {
              ref: `email_message:${'x'.repeat(160)}`,
              entity_type: 'email_message',
              subject: 'Overlong reference',
            },
          ],
          provenance: {
            source_refs: [
              'email_message:message-2',
              'email_message:message-1',
              `email_message:${'x'.repeat(160)}`,
              'email_message:other-tenant',
              'email_message:message-1',
            ],
          },
          coverage: { has_more: false },
        },
        suggested_sources: [
          {
            title: 'Synthetic foreign message',
            url: '/messages/other-tenant',
            kind: 'email_message',
            entity_id: 'email_message:other-tenant',
            tool: 'connected_system_read',
          },
        ],
      })
      const input: any = {
        tenantId,
        agentId,
        userId,
        toolName: 'workspace_read',
        payload: { domain: 'email', answer_contract: 'list' },
        runtime: chatRuntime,
      }

      const raw = await executeCanonicalAgentTool(input, chatThreadDb('private'))

      expect(JSON.parse(raw)).toMatchObject({ result: { records: expect.any(Array) } })
      expect(brokerRead).toHaveBeenCalledWith(expect.objectContaining({ tenantId }))
      expect(input.referenceStore.currentTurnWorkspaceSources).toEqual([
        expect.objectContaining({
          title: 'Shared subject',
          kind: 'email_message',
          entity_type: 'email_message',
          entity_id: 'email_message:message-1',
          evidence_ids: ['email_message:message-1'],
          tool: 'workspace_read',
          purpose: 'result',
        }),
        expect.objectContaining({
          title: 'Shared subject',
          kind: 'email_message',
          entity_type: 'email_message',
          entity_id: 'email_message:message-2',
          evidence_ids: ['email_message:message-2'],
          tool: 'workspace_read',
          purpose: 'result',
        }),
      ])
      expect(
        input.referenceStore.currentTurnWorkspaceSources.every((source: any) => !source.url)
      ).toBe(true)
      expect(input.referenceStore.currentTurnWorkspaceSources).not.toContainEqual(
        expect.objectContaining({ entity_id: 'email_message:other-tenant' })
      )
      expect(input.referenceStore.currentTurnWorkspaceSources).not.toContainEqual(
        expect.objectContaining({ title: 'Overlong reference' })
      )
    })

    it('5.46 budgets the complete localized Broker envelope before choosing an email page', async () => {
      const records = Array.from({length:19},(_,index)=>({
        ref:`email_message:11111111-1111-4111-8111-${String(index).padStart(12,'0')}`,
        subject:`TEST 5.46 message ${index}`,preview:'x'.repeat(2200),
        sent_at:'2026-11-04T10:00:00.000Z',received_at:'2026-11-04T10:01:00.000Z',
        effective_at:'2026-11-04T10:01:00.000Z',
        correspondence:{reply_state:'no_reply_detected',reply_evidence:{replied_at:null}},
      }))
      const candidate:any={broker_run_id:'44444444-4444-4444-8444-444444444444',
        trace_id:'55555555-5555-4555-8555-555555555555',
        capability:{id:'workspace.read',version:'2.0.0',adapter_id:'sara.workspace-read',adapter_version:'2.0.0'},
        result:{status:'partial',records,coverage:{has_more:true,examined_count:323,returned_count:19},
          read_adapter_meta:{continuation:{supported:true,token:'same-source-next-position'},
            coverage:{has_more:true,examined_count:323,returned_count:19}},
          provenance:{source_refs:records.map(record=>record.ref)},warnings:[]},suggested_sources:[]}
      // The unformatted Broker output fits; local labels and the session envelope make it overflow.
      records[0]!.preview+='x'.repeat(65_500-Buffer.byteLength(JSON.stringify(candidate,null,2),'utf8'))
      expect(Buffer.byteLength(JSON.stringify(candidate,null,2),'utf8')).toBe(65_500)
      brokerRead.mockImplementation(async (request:any)=>{
        expect(request.workspaceResultFits(candidate)).toBe(false)
        while(!request.workspaceResultFits(candidate)){
          candidate.result.records.pop()
          candidate.result.provenance.source_refs=candidate.result.records.map((record:any)=>record.ref)
          candidate.result.coverage.returned_count=candidate.result.records.length
          candidate.result.read_adapter_meta.coverage.returned_count=candidate.result.records.length
        }
        return candidate
      })
      // The real admission query sees no proactive ancestry; semantic/session collaborators above
      // still exercise their normal fixture path. No live database is available to this unit test.
      const driver=new DummyDriver()
      driver.acquireConnection=async()=>({executeQuery:async()=>({rows:[{needs_ancestry:false}]}),
        streamQuery:async function*(){throw new Error('not used')}}) as never
      const compilerDb=new Kysely({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
        createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
      const db={...chatThreadDb('private'),getExecutor:()=>compilerDb.getExecutor()}
      const payload={domain:'email',answer_contract:'list'}
      const raw=(await executeCanonicalAgentToolBrokerTool({
        input:{tenantId,agentId,userId,toolName:'workspace_read',payload,runtime:chatRuntime},
        db:db as any,parsed:{success:true,data:payload} as any,
      }))!
      const parsed=JSON.parse(raw)
      expect(parsed.result.records.length).toBeGreaterThan(0)
      expect(parsed.result.records.length).toBeLessThan(19)
      expect(parsed.result.records[0].effective_at_local).toBeTypeOf('string')
      expect(parsed.tool_broker_session_id).toBe('99999999-9999-4999-8999-999999999999')
      expect(parsed.result.read_adapter_meta.continuation.token).toBe('same-source-next-position')
      expect(Buffer.byteLength(raw,'utf8')).toBeLessThanOrEqual(65_536)
      expect(enforceRegisteredCanonicalAgentToolResultBudget('workspace_read',raw)).toBe(raw)
      // A late metadata mutation after paging is refused, never converted to a prefix that
      // could carry a cursor past records the model did not receive.
      candidate.result.read_adapter_meta.late_added_metadata='x'.repeat(65_536)
      brokerRead.mockResolvedValue(candidate)
      const refused=(await executeCanonicalAgentToolBrokerTool({
        input:{tenantId,agentId,userId,toolName:'workspace_read',payload,runtime:chatRuntime},
        db:db as any,parsed:{success:true,data:payload} as any,
      }))!
      expect(JSON.parse(refused)).toMatchObject({error_code:'UPSTREAM_UNAVAILABLE'})
      expect(refused).toContain('EMAIL_RESULT_ENVELOPE_BUDGET_EXCEEDED')
      expect(refused).not.toContain('same-source-next-position')
      expect(refused).not.toContain('max_result_bytes_exceeded')
      expect(Buffer.byteLength(refused,'utf8')).toBeLessThanOrEqual(65_536)
      await compilerDb.destroy()
    })

    it('5.62 delivers all 91 open-thread rows through the exact compact envelope budget', async () => {
      const at='2026-11-05T12:00:00.000Z'
      const records=Array.from({length:91},(_,index)=>{
        const uuid=`11111111-1111-4111-8111-${String(index).padStart(12,'0')}`
        return {ref:`email_message:${uuid}`,subject:`TEST 5.62 question ${index}`,values:[
          `email_thread:${uuid}`,at,['Sender Name','sender@example.invalid'],'inbound','x'.repeat(120),
          'not_assessed',2,[true,'invitation',false,false,false,
            'invitation_without_observed_acceptance_or_rejection','jev-1.14.0',at]]}
      })
      const refs=records.map(record=>record.ref)
      const candidate:any={broker_run_id:'44444444-4444-4444-8444-444444444444',
        trace_id:'55555555-5555-4555-8555-555555555555',
        capability:{id:'workspace.read',version:'2.0.0',adapter_id:'sara.workspace-read',adapter_version:'2.0.0'},
        result:{status:'success',records,coverage:{has_more:false,examined_count:91,returned_count:91},
          read_adapter_meta:{query_shape:'email.participant_open_threads',source_refs:refs,
            predicate_facts:{executed:{unit:'91 threads from 323 examined messages',reply_state:'no_reply_detected'}},
            coverage:{has_more:false,examined_count:91,returned_count:91}},
          provenance:{source_refs:refs},warnings:[]},suggested_sources:[]}
      brokerRead.mockImplementation(async(request:any)=>{
        expect(request.workspaceResultFits(candidate)).toBe(true)
        return candidate
      })
      const driver=new DummyDriver()
      driver.acquireConnection=async()=>({executeQuery:async()=>({rows:[{needs_ancestry:false}]}),
        streamQuery:async function*(){throw new Error('not used')}}) as never
      const compilerDb=new Kysely({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
        createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
      try {
        const payload={domain:'email',answer_contract:'list'}
        const raw=(await executeCanonicalAgentToolBrokerTool({
          input:{tenantId,agentId,userId,toolName:'workspace_read',payload,runtime:chatRuntime},
          db:{...chatThreadDb('private'),getExecutor:()=>compilerDb.getExecutor()} as any,
          parsed:{success:true,data:payload} as any,
        }))!
        expect(JSON.parse(raw).result.records).toEqual(records)
        expect(JSON.parse(raw).result.status).toBe('success')
        expect(Buffer.byteLength(raw,'utf8')).toBeLessThanOrEqual(65_536)
        expect(raw).toBe(JSON.stringify(JSON.parse(raw)))
        expect(enforceRegisteredCanonicalAgentToolResultBudget('workspace_read',raw)).toBe(raw)
      } finally {await compilerDb.destroy()}
    })

    it.each([
      ['a shared chat','tenant','preparation',{},userId,{mail:'mail access is disabled in shared threads; use a private thread',note:true,knowledge:true,task:true}],
      ['an unknown chat',null,'preparation',{},userId,{mail:'mail access is disabled in shared threads; use a private thread',note:true,knowledge:true,task:true}],
      ['a run whose mail access was withdrawn','private','preparation',{principalMailRefusal:'Mail access paused.'},userId,{mail:'Mail access paused.',note:true,knowledge:true,task:true}],
      ['a private chat','private','preparation',{},userId,{mail:true,note:true,knowledge:true,task:true}],
      ['a run without a user','private','preparation',{},null,{mail:expect.stringContaining('needs a workspace user'),note:expect.stringContaining('needs a workspace user'),
        knowledge:expect.stringContaining('needs a workspace user'),task:expect.stringContaining('needs a workspace user')}],
      ['a plain calendar read in a shared chat','tenant','overview',{},userId,undefined],
    ] as const)('asks the barrier of every domain a calendar preparation brings along: %s', async (_name,visibility,intent,store,actor,access) => {
      const page={broker_run_id:'44444444-4444-4444-8444-444444444444',trace_id:'t',capability:{id:'workspace.read'},suggested_sources:[],
        result:{status:'success',records:[],coverage:{has_more:false},read_adapter_meta:{},provenance:{source_refs:[]},warnings:[]}}
      brokerRead.mockResolvedValue(page)
      const driver=new DummyDriver()
      driver.acquireConnection=async()=>({executeQuery:async()=>({rows:[{needs_ancestry:false}]}),
        streamQuery:async function*(){throw new Error('not used')}}) as never
      const compilerDb=new Kysely({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
        createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
      const payload={domain:'calendar',read_mode:'range',answer_contract:'list',filters:{intent},time_range:{start:'2026-12-25T00:00:00+01:00',end:'2027-01-02T00:00:00+01:00'}}
      await executeCanonicalAgentToolBrokerTool({input:{tenantId,agentId,userId:actor,toolName:'workspace_read',payload,runtime:chatRuntime,
        referenceStore:{currentTurnWorkspaceSources:[],...store}} as any,
        db:{...chatThreadDb(visibility),getExecutor:()=>compilerDb.getExecutor()} as any,parsed:{success:true,data:payload} as any})
      expect(brokerRead).toHaveBeenCalledTimes(1)
      expect((brokerRead.mock.calls[0]![0] as any).intent.calendar_context_access).toEqual(access)
      // Every context reader runs once per source page, so the whole window has to come on one.
      expect((brokerRead.mock.calls[0]![0] as any).intent.workspace.count).toBe(intent==='preparation'?50:25)
    })

    it.each([[31, true], [90, true], [400, false]] as const)('lets %i calendar events share a page while their text fits, and every one keeps its number', async (count, fits) => {
      const records=Array.from({length:count},(_,index)=>({
        ref:`calendar_event:11111111-1111-4111-8111-${String(index).padStart(12,'0')}`,title:`Termin ${index}`,status:'confirmed',
        starts_at:new Date(Date.UTC(2026,11,1,index)).toISOString(),ends_at:new Date(Date.UTC(2026,11,1,index,45)).toISOString(),start_weekday:'Montag',is_all_day:false,
        calendar_label:'Work',calendar_ref:'calendar:a',same_event_group:null,visibility:'default',timezone:'Europe/Vienna',
        attendees:Array.from({length:6},(_,who)=>({name:`Person ${who}`,email:`person${who}@example.com`,response_status:'accepted',is_self:false,is_organizer:false,
          stored_fields_that_the_text_does_not_print:null,another_stored_field:null,source:'provider'})),attendee_count:6,
      }))
      const coverage={has_more:false,examined_count:count,returned_count:count,negative_claims_allowed:true}
      const candidate:any={broker_run_id:'44444444-4444-4444-8444-444444444444',trace_id:'55555555-5555-4555-8555-555555555555',
        capability:{id:'workspace.read',version:'2.0.0',adapter_id:'sara.workspace-read',adapter_version:'2.0.0'},
        result:{status:'success',records,coverage,read_adapter_meta:{query_shape:'calendar.range_search',coverage,limitations:[],
          authority:{entity:'calendar_event',tenant_scoped:true}},provenance:{source_refs:records.map(record=>record.ref)},warnings:[]},suggested_sources:[]}
      let measured:boolean|undefined
      brokerRead.mockImplementation(async(request:any)=>{measured=request.workspaceResultFits(candidate);return candidate})
      const payload={domain:'calendar',read_mode:'range',answer_contract:'list',time_range:{start:'2026-12-25T00:00:00+01:00',end:'2027-01-02T00:00:00+01:00'}}
      const input:any={tenantId,agentId,userId,toolName:'workspace_read',payload,runtime:chatRuntime,referenceStore:{currentTurnWorkspaceSources:[]}}
      const driver=new DummyDriver()
      driver.acquireConnection=async()=>({executeQuery:async()=>({rows:[{needs_ancestry:false}]}),
        streamQuery:async function*(){throw new Error('not used')}}) as never
      const compilerDb=new Kysely({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
        createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
      const raw=(await executeCanonicalAgentToolBrokerTool({input,db:{...chatThreadDb('private'),getExecutor:()=>compilerDb.getExecutor()} as any,
        parsed:{success:true,data:payload} as any}))!
      expect(measured).toBe(fits)
      if(!fits)return
      expect(Buffer.byteLength(JSON.stringify(JSON.parse(raw),null,2),'utf8')).toBeGreaterThan(65_536)
      expect(enforceRegisteredCanonicalAgentToolResultBudget('workspace_read',raw)).toBe(raw)
      expect(input.referenceStore.currentTurnWorkspaceSources).toHaveLength(count)
    })

    it('does not attach workspace_read refs when the serialized result exceeds its tool budget', async () => {
      const sourceRef = 'email_message:oversized'
      brokerRead.mockResolvedValue({
        broker_run_id: '44444444-4444-4444-8444-444444444444',
        trace_id: '55555555-5555-4555-8555-555555555555',
        capability: { id: 'workspace.read' },
        result: {
          records: [
            {
              ref: sourceRef,
              entity_type: 'email_message',
              subject: 'Oversized message',
              body: 'x'.repeat(metadataMap.workspace_read.max_result_bytes + 512),
            },
          ],
          provenance: { source_refs: [sourceRef] },
          continuation: { supported: true, token: 'opaque-email-cursor' },
          coverage: { has_more: true, status: 'partial' },
        },
        suggested_sources: [],
      })
      const input: any = {
        tenantId,
        agentId,
        userId,
        toolName: 'workspace_read',
        payload: { domain: 'email', answer_contract: 'list' },
        runtime: chatRuntime,
      }

      const raw = await executeCanonicalAgentTool(input, chatThreadDb('private'))
      const modelVisibleResult = enforceRegisteredCanonicalAgentToolResultBudget(
        'workspace_read',
        raw
      )
      const bounded = JSON.parse(modelVisibleResult)

      expect(bounded).toMatchObject({ error_code: 'UPSTREAM_UNAVAILABLE' })
      expect(bounded.message).toContain('EMAIL_RESULT_ENVELOPE_BUDGET_EXCEEDED')
      expect(bounded.truncation).toBeUndefined()
      expect(modelVisibleResult).toBe(raw)
      expect(Buffer.byteLength(modelVisibleResult, 'utf8')).toBeLessThanOrEqual(
        metadataMap.workspace_read.max_result_bytes
      )
      expect(input.referenceStore.currentTurnWorkspaceSources).toEqual([])
    })

    it('refuses connected_result_read for an email record in a tenant-visible thread, before any read', async () => {
      brokerHarnessReadiness.mockResolvedValue({
        feature_enabled: true,
        shadow_enabled: false,
        schema_ready: true,
        ready: true,
      })

      const raw = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'connected_result_read',
          payload: {
            session_id: expandSession.id,
            record_ref: 'sara:email:aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa',
          },
          runtime: chatRuntime,
        },
        chatThreadDb('tenant', { tool_broker_session: expandSession })
      )

      expect(JSON.parse(raw)).toMatchObject({
        error_code: 'POLICY_DENIED',
        message: 'mail access is disabled in shared threads; use a private thread',
      })
      expect(brokerRead).not.toHaveBeenCalled()
    })

    it('allows connected_result_read for an email record in a private thread', async () => {
      brokerHarnessReadiness.mockResolvedValue({
        feature_enabled: true,
        shadow_enabled: false,
        schema_ready: true,
        ready: true,
      })

      const raw = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'connected_result_read',
          payload: {
            session_id: expandSession.id,
            record_ref: 'sara:email:aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa',
          },
          runtime: chatRuntime,
        },
        chatThreadDb('private', { tool_broker_session: expandSession })
      )

      expect(JSON.parse(raw)).not.toMatchObject({ error_code: 'POLICY_DENIED' })
      expect(brokerRead).toHaveBeenCalled()
    })
  })

  it('formats the exact v2 envelope and does not invent recovery for a legacy replay', () => {
    const current = new ToolBrokerError({
      code: 'AMBIGUOUS_CONNECTOR',
      message: 'Choose one connection.',
      retryable: false,
      entity: 'invoice',
    })
    const formattedCurrent = JSON.parse(formatToolBrokerError(current))
    // An explicit projection, not `toJSON()`: the persisted envelope also carries `raw_message`,
    // which is diagnostics-only, and a duplicate `message` that the top-level field already states.
    expect(formattedCurrent).toMatchObject({
      error_code: 'AMBIGUOUS_MATCH',
      detected: {
        broker_error_code: 'AMBIGUOUS_CONNECTOR',
        tool_broker_error: {
          code: 'AMBIGUOUS_CONNECTOR',
          error_class: 'AMBIGUOUS_CONNECTOR',
          model_error_code: 'AMBIGUOUS_MATCH',
          runtime_retryable: false,
          planner_retryable: true,
          provider: null,
          entity: 'invoice',
          field: null,
          automatic_recovery_attempted: false,
        },
      },
      recovery: { strategy: 'select_one_connection_and_retry' },
      runtime_retryable: false,
      planner_retryable: true,
    })
    expect(formattedCurrent.detected.tool_broker_error).not.toHaveProperty('raw_message')
    expect(formattedCurrent.detected.tool_broker_error).not.toHaveProperty('message')

    const legacy = replayStoredToolBrokerError({
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Legacy failure.',
      retryable: true,
    })
    expect(legacy).not.toBeNull()
    const formattedLegacy = JSON.parse(formatToolBrokerError(legacy!))
    expect(formattedLegacy).not.toHaveProperty('recovery')
    expect(formattedLegacy).toMatchObject({
      // The legacy row's own retryability survives, and no recovery is invented for it.
      runtime_retryable: true,
      planner_retryable: false,
      message:
        '[PROVIDER_REQUEST_FAILED] The request failed; this does not establish an empty result or a recovery time. Legacy failure.',
      detected: {
        tool_broker_error: {
          code: 'PROVIDER_REQUEST_FAILED',
          runtime_retryable: true,
          planner_retryable: false,
          // A legacy replay has no recovery envelope, so it cannot claim an automatic retry.
          automatic_recovery_attempted: false,
        },
      },
    })
    expect(formattedLegacy.detected.tool_broker_error).not.toHaveProperty('raw_message')
  })

  it('preserves a different-question email classification through the model projection', () => {
    const requested: EmailQueryDimensionsV1 = {
      version: 'EmailQueryDimensionsV1',
      subject: 'participant',
      participant_role: 'any',
      direction: 'received',
      temporal_scope: {
        kind: 'recency',
        from: null,
        to: null,
        order_by: 'newest_first',
      },
      claim_evidence_intent: {
        answer_contract: 'fact',
        required_evidence_classes: ['email_message_metadata'],
      },
    }
    const comparison = compareEmailQueryDimensions(requested, {
      ...requested,
      participant_role: 'sender',
    })
    const formatted = JSON.parse(
      formatToolBrokerError(
        new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: 'The sender-only candidate is a different question.',
          field: 'participants[].role',
          safe_details: {
            email_query_dimension_comparison: comparison,
            sqlstate: 'diagnostics-only',
          },
        })
      )
    )

    expect(formatted.detected).toMatchObject({
      field: 'participants[].role',
      safe_details: { email_query_dimension_comparison: comparison },
      tool_broker_error: { field: 'participants[].role' },
    })
    expect(formatted.detected.safe_details).not.toHaveProperty('sqlstate')
    expect(
      Object.keys(formatted.detected.safe_details.email_query_dimension_comparison).sort()
    ).toEqual(['candidate', 'changed_dimensions', 'classification', 'requested', 'substitutions'])
    // The accepted P08 slice carries classification only. It must not fabricate the governed
    // AnswerGoal/retry/automatic-recovery fields that remain pending in OD-005.
    expect(formatted.detected.safe_details.email_query_dimension_comparison).not.toHaveProperty(
      'answer_goal_hash'
    )
    expect(formatted.detected.safe_details.email_query_dimension_comparison).not.toHaveProperty(
      'automatic_allowed'
    )
    expect(formatted.detected.safe_details.email_query_dimension_comparison).not.toHaveProperty(
      'retry_budget_remaining'
    )
    expect(formatted.recovery).toEqual({ strategy: 'start_a_new_semantic_read' })

    const parsed = parseToolResultError(JSON.stringify(formatted))
    expect(parsed).not.toBeNull()
    expect(parsed?.detected?.safe_details).toEqual({
      email_query_dimension_comparison: comparison,
    })
    const diagnostic = buildRecoveryDiagnostic(parsed!)
    expect(diagnostic).toContain('classified the proposed read as different_question')
    expect(diagnostic).toContain('any_to_sender')
    expect(diagnostic).toContain(
      'Explicitly replan from the requested dimensions or ask for clarification'
    )
    expect(diagnostic).not.toContain('must be corrected mechanically')
  })

  it('uses the generic diagnostic when a comparison was not classified different_question', () => {
    const formatted = formatToolBrokerError(
      new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: 'An adjacent change is not classified by P08.',
        field: 'order_by',
        safe_details: {
          email_query_dimension_comparison: {
            classification: 'unclassified_change',
            substitutions: [],
            changed_dimensions: ['temporal_scope'],
            requested: { version: 'EmailQueryDimensionsV1' },
            candidate: { version: 'EmailQueryDimensionsV1' },
          },
        },
      })
    )
    const parsed = parseToolResultError(formatted)

    expect(parsed).not.toBeNull()
    expect(buildRecoveryDiagnostic(parsed!)).toContain('must be corrected mechanically')
  })

  it.each([
    [
      'CAPABILITY_SNAPSHOT_UNAVAILABLE',
      true,
      'UPSTREAM_UNAVAILABLE',
      'capability graph',
      'does not establish a provider outage',
    ],
    [
      'TOOL_DISABLED',
      false,
      'UPSTREAM_UNAVAILABLE',
      'execution is disabled',
      'does not establish a provider outage',
    ],
    [
      'PROVIDER_REQUEST_FAILED',
      true,
      'UPSTREAM_ERROR',
      'request failed',
      'does not establish an empty result',
    ],
    [
      'FILTER_FIELD_UNSUPPORTED',
      false,
      'UPSTREAM_ERROR',
      'original predicate remains unserved',
      'must not be silently dropped',
    ],
    [
      'NO_RESULTS',
      false,
      'NOT_FOUND',
      'executed request scope',
      'does not establish corpus-wide absence',
    ],
  ] as const)(
    'retains %s semantics through the live and persisted model-facing error strings',
    (code, retryable, compatibilityCode, cause, boundary) => {
      const error = new ToolBrokerError({
        code,
        message: 'The requested operation could not supply the answer.',
        retryable,
        field: code === 'FILTER_FIELD_UNSUPPORTED' ? 'participants' : undefined,
        raw_message: 'private driver detail',
      })
      const before = error.toJSON()
      for (const candidate of [error, replayStoredToolBrokerError(before)!]) {
        const result = JSON.parse(formatToolBrokerError(candidate))
        expect(result.error_code).toBe(compatibilityCode)
        expect(result.message).toContain(`[${code}]`)
        expect(result.message).toContain(cause)
        expect(result.message).toContain(boundary)
        expect(result.detected.broker_error_code).toBe(code)
        expect(result.detected.tool_broker_error).toMatchObject({
          code,
          runtime_retryable: retryable,
          planner_retryable: true,
        })
        expect(result.runtime_retryable).toBe(retryable)
        expect(result.planner_retryable).toBe(true)
        expect(result.recovery.strategy).toBe(error.recovery!.strategy)
        expect(JSON.stringify(result)).not.toContain('private driver detail')
      }
      expect(error.toJSON()).toEqual(before)
    }
  )

  it('passes a semantic read to the Broker and preserves safe workspace sources', async () => {
    const progress = vi.fn()
    const input: any = {
      tenantId,
      agentId,
      userId,
      toolName: 'connected_system_read',
      payload: {
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 3,
      },
      runtime: chatRuntime,
      progress,
    }

    const raw = await executeCanonicalAgentTool(input, {} as any)
    const result = JSON.parse(raw)

    expect(brokerRead).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        requestedBy: userId,
        agentSessionId: input.runtime.sessionId,
        agentSessionRunId: input.runtime.runId,
        surface: 'chat',
        onProgress: progress,
        intent: {
          operation: 'read',
          provider: 'moco',
          entity: 'invoice',
          mode: 'latest_n',
          count: 3,
          coverage_goal: 'bounded',
          result_level: 'preview',
        },
      })
    )
    expect(result).toMatchObject({
      capability: { id: 'moco.invoice.latest_n' },
      result: { status: 'success' },
    })
    expect(input.referenceStore.workspaceSources).toEqual([
      expect.objectContaining({
        title: 'Connection: MOCO',
        tool: 'connected_system_read',
        purpose: 'source',
      }),
    ])
  })


  it('registers cited Moco invoice records at the real executor boundary, not only their connection', async () => {
    const records = Array.from({ length: 30 }, (_, n) => ({
      ref: `moco:invoice:${n + 1}`, provider: 'moco', entity: 'invoice', title: `AR-2026-${n + 1}`,
    }))
    brokerRead.mockResolvedValue({
      broker_run_id: '44444444-4444-4444-8444-444444444444',
      trace_id: '55555555-5555-4555-8555-555555555555',
      capability: { id: 'moco.invoice.semantic', version: '2.0.0' },
      result: { status: 'success', records: [...records, { ref: 'moco:invoice:unbound', title: 'Not authorized' }],
        provenance: { source_refs: records.map(record => record.ref) },
        coverage: { status: 'complete_for_request' } },
      suggested_sources: [],
    })
    const input: any = { tenantId, agentId, userId, runtime: chatRuntime,
      toolName: 'connected_system_read', payload: { capability_id: 'moco.invoice.semantic', capability_version: '2.0.0',
        mode: 'search', entity: 'invoice', filters: { status: 'open' }, coverage_goal: 'exhaustive' } }
    await executeCanonicalAgentTool(input, {} as any)
    const payload = { sources: [...records.map(record => ({ ref: record.ref })), { ref: 'moco:invoice:unbound' }] }
    const attached = attachAutoSourcesToChatPayload(payload, input.referenceStore)
    expect(attached.sources).toHaveLength(30)
    expect((attached.sources as any[]).every(source => source.tool === 'connected_system_read')).toBe(true)
    expect(input.referenceStore.currentTurnWorkspaceSources.map((source: any) => source.entity_id))
      .toEqual(records.map(record => record.ref))
  })

  it('preserves suggested sources from legacy Broker results without capability metadata', async () => {
    const source = {
      title: 'Legacy connector source',
      url: 'https://reports.example.test/legacy',
      kind: 'provider_record',
      tool: 'connected_system_read',
      purpose: 'source',
    }
    brokerRead.mockResolvedValue({
      broker_run_id: '44444444-4444-4444-8444-444444444444',
      trace_id: '55555555-5555-4555-8555-555555555555',
      result: {
        status: 'success',
        records: [],
        coverage: { status: 'complete_for_request' },
      },
      suggested_sources: [source],
    })
    const input: any = {
      tenantId,
      agentId,
      userId,
      toolName: 'connected_system_read',
      payload: {
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 3,
      },
      runtime: chatRuntime,
    }

    const raw = await executeCanonicalAgentTool(input, {} as any)

    expect(JSON.parse(raw)).toMatchObject({ result: { status: 'success', records: [] } })
    expect(brokerRead.mock.results[0]!.value).not.toHaveProperty('capability')
    expect(input.referenceStore.workspaceSources).toEqual([
      expect.objectContaining({
        title: 'Legacy connector source',
        url: 'https://reports.example.test/legacy',
        kind: 'provider_record',
        tool: 'connected_system_read',
        purpose: 'source',
      }),
    ])
  })

  it('attaches task citations only from returned server provenance with canonical task links', async () => {
    const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const unboundTaskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const mismatchedTaskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    brokerRead.mockResolvedValue({
      broker_run_id: '44444444-4444-4444-8444-444444444444',
      trace_id: '55555555-5555-4555-8555-555555555555',
      capability: { id: 'sara.task.retrieval' },
      result: {
        records: [
          {
            id: unboundTaskId,
            ref: `task:${unboundTaskId}`,
            provider: 'sara',
            entity: 'task',
            title: 'Unbound task',
          },
          {
            id: mismatchedTaskId,
            ref: `task:${mismatchedTaskId}`,
            provider: 'model',
            entity: 'task',
            title: 'Forged task provider',
          },
          {
            id: taskId,
            ref: `task:${taskId}`,
            provider: 'sara',
            entity: 'task',
            title: 'Alpha task',
          },
        ],
        provenance: {
          source_refs: [`task:${taskId}`, `task:${mismatchedTaskId}`],
        },
        coverage: { status: 'complete_for_request', has_more: false },
      },
      suggested_sources: [
        {
          title: 'Unverified task suggestion',
          url: `/tasks?task=${unboundTaskId}`,
          kind: 'task',
          entity_id: unboundTaskId,
          tool: 'connected_system_read',
        },
      ],
    })
    const input: any = {
      tenantId,
      agentId,
      userId,
      toolName: 'connected_system_read',
      payload: {
        capability_id: 'sara.task.retrieval',
        provider: 'sara',
        entity: 'task',
        mode: 'search',
        count: 10,
      },
      runtime: chatRuntime,
    }

    const raw = await executeCanonicalAgentTool(input, {} as any)

    expect(JSON.parse(raw)).toMatchObject({ capability: { id: 'sara.task.retrieval' } })
    expect(input.referenceStore.currentTurnWorkspaceSources).toEqual([
      expect.objectContaining({
        title: 'Alpha task',
        url: `/tasks?task=${taskId}`,
        kind: 'task',
        entity_type: 'task',
        entity_id: taskId,
        evidence_ids: [`task:${taskId}`],
        tool: 'connected_system_read',
        purpose: 'result',
      }),
    ])
  })

  it('starts a durable session from the actual primary semantic tool call', async () => {
    const input: any = {
      tenantId,
      agentId,
      userId,
      toolName: 'connected_system_read',
      payload: {
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 3,
      },
      runtime: chatRuntime,
    }

    const raw = await executeCanonicalAgentTool(input, {} as any)
    const result = JSON.parse(raw)

    expect(sessionStartOrReuse).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        agentSessionId: input.runtime.sessionId,
        chatThreadId: input.runtime.chatThreadId,
        originChatTurnId: input.runtime.chatTurnId,
        capabilityGraphSnapshotId: input.runtime.capabilityGraphSnapshotId,
        goal: 'Semantic read: moco/invoice/latest_n',
      })
    )
    expect(brokerRead).toHaveBeenCalledWith(
      expect.objectContaining({
        toolBrokerSessionId: '99999999-9999-4999-8999-999999999999',
      })
    )
    expect(result.tool_broker_session_id).toBe('99999999-9999-4999-8999-999999999999')
  })

  it('routes public web research through a durable Broker session without connector-read readiness', async () => {
    brokerReadiness.mockResolvedValue({
      feature_enabled: false,
      schema_ready: false,
      ready: false,
    })
    brokerRead.mockResolvedValue({
      broker_run_id: '44444444-4444-4444-8444-444444444444',
      trace_id: '55555555-5555-4555-8555-555555555555',
      capability: {
        id: 'sara.web.research',
        version: '1.0.0',
        adapter_id: 'sara.public-web',
        adapter_version: '1.0.0',
      },
      result: {
        status: 'partial',
        records: [
          {
            title: 'Current public source',
            url: 'https://example.org/current-report',
            source: 'example.org',
            snippet: 'A current report.',
          },
        ],
        coverage: { status: 'partial', negative_claims_allowed: false },
      },
      suggested_sources: [],
    })
    const input: any = {
      tenantId,
      agentId,
      userId,
      toolName: 'connected_system_read',
      payload: {
        capability_id: 'sara.web.research',
        entity: 'web',
        mode: 'search',
        query: 'current public report',
        count: 5,
      },
      runtime: chatRuntime,
    }

    const raw = await executeCanonicalAgentTool(input, {} as any)
    const result = JSON.parse(raw)

    expect(brokerHarnessReadiness).toHaveBeenCalled()
    expect(sessionStartOrReuse).toHaveBeenCalled()
    expect(brokerReadiness).not.toHaveBeenCalled()
    expect(brokerRead).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        requestedBy: userId,
        toolBrokerSessionId: '99999999-9999-4999-8999-999999999999',
        surface: 'chat',
        intent: expect.objectContaining({
          capability_id: 'sara.web.research',
          entity: 'web',
          mode: 'search',
          query: 'current public report',
        }),
      })
    )
    expect(result.tool_broker_session_id).toBe('99999999-9999-4999-8999-999999999999')
    expect(input.referenceStore.webSources).toEqual([
      expect.objectContaining({
        title: 'Current public source',
        url: 'https://example.org/current-report',
        tool: 'connected_system_read',
        evidence_level: 'discovery',
      }),
    ])
  })

  it.each([
    {
      capability_id: 'atomic-context.read',
      entity: 'object',
      mode: 'read',
      object_ref_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      profile: 'current',
    },
    {
      capability_id: 'sara.document.retrieval',
      entity: 'document',
      mode: 'search',
      count: 10,
      coverage_goal: 'bounded',
      sort: { semantic_field: 'created_at', direction: 'desc' },
    },
    {
      capability_id: 'sara.note.retrieval',
      entity: 'note',
      mode: 'search',
      count: 20,
      coverage_goal: 'bounded',
      sort: { semantic_field: 'updated_at', direction: 'desc' },
    },
  ])(
    'routes internal capability $capability_id without connector-read readiness',
    async (payload) => {
      brokerReadiness.mockResolvedValue({
        feature_enabled: false,
        schema_ready: false,
        ready: false,
      })

      const raw = await executeCanonicalAgentTool(
        { tenantId, agentId, userId, toolName: 'connected_system_read', payload, runtime: chatRuntime },
        {} as any
      )

      expect(JSON.parse(raw)).toHaveProperty('tool_broker_session_id')
      expect(brokerReadiness).not.toHaveBeenCalled()
      expect(brokerRead).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId,
          requestedBy: userId,
          intent: expect.objectContaining({ capability_id: payload.capability_id }),
        })
      )
    }
  )

  it('preserves the YouTube schema/executor URL contract without weakening input or owner checks', async () => {
    const { canonicalAgentToolSchemas } = await import('../schemas')
    const { executeYouTubeTool } = await vi.importActual<typeof import('../../../../youtube/host/BrokerTool')>(
      '../../../../youtube/host/BrokerTool'
    )
    const { YouTubeError } = await import('../../../../youtube/errors')
    graphSnapshotById.mockResolvedValue({ manifest: { capabilities: [{
      id: 'sara.youtube.transcript', version: '1.0.0', available: true,
      tools: ['connected_system_read'], rollout: { execution_allowed: true },
    }] } })
    youtubeStart.mockReset().mockResolvedValue({ status: 'queued' })
    const ensureSession = vi.fn(async () => ({ sessionId: 'broker-session', owned: true }))
    const base = { capability_id: 'sara.youtube.transcript', capability_version: '1.0.0',
      provider: 'sara', entity: 'video', mode: 'analyze',
      url: 'https://www.youtube.com/watch?v=abcdefghijk', youtube_request: { outputs: ['summary'] } }
    const invoke = async (payload: unknown, actor: string | undefined = userId) => {
      const parsed = canonicalAgentToolSchemas.connected_system_read.safeParse(payload)
      expect(parsed.success).toBe(true)
      return executeYouTubeTool({ parsed, input: { tenantId, agentId, userId: actor, runtime: chatRuntime },
        db: { selectFrom: () => fakeQuery({ session_type: 'chat' }) } } as any, ensureSession)
    }
    expect(await invoke(base)).toEqual({ status: 'queued' })
    const soleRequest = youtubeStart.mock.calls[0]!
    expect(soleRequest[0]).toEqual({ tenantId, userId, traceId: chatRuntime.runId })
    expect(await invoke({ ...base, youtube_request: { outputs: ['summary'],
      urls: ['https://youtu.be/abcdefghijk', 'https://www.youtube.com/watch?v=abcdefghijk&t=20'] } }))
      .toEqual({ status: 'queued' })
    expect(youtubeStart.mock.calls[1]).toEqual(soleRequest)
    const started = youtubeStart.mock.calls.length
    for (const urls of [['https://youtu.be/12345678901'],
      ['https://youtu.be/abcdefghijk', 'https://youtu.be/12345678901']]) {
      expect(await invoke({ ...base, youtube_request: { outputs: ['summary'], urls } })).toMatchObject({
        status: 'failed', complete_for_request: false, error: { code: 'INVALID_INPUT',
          reason: 'url and youtube_request.urls must select the same single video; use only youtube_request.urls for multiple videos.' },
      })
    }
    const { url: _url, ...withoutUrl } = base
    expect(await invoke(withoutUrl)).toMatchObject({ status: 'failed', error: {
      code: 'INVALID_INPUT', reason: 'Provide url or youtube_request.urls.',
    } })
    expect(await invoke({ ...base, youtube_request: { urls: ['https://example.com/not-youtube'] } }))
      .toMatchObject({ status: 'failed', error: { code: 'INVALID_VIDEO_URL' } })
    expect(await invoke(base, '')).toMatchObject({ status: 'failed', error: { code: 'SOURCE_NOT_ACCESSIBLE' } })
    expect(youtubeStart).toHaveBeenCalledTimes(started)
    rolloutAssert.mockRejectedValueOnce(new YouTubeError('INVALID_INPUT', { reason: 'signed-url-or-source-content' }))
    const protectedFailure = await invoke(base)
    expect(protectedFailure).toMatchObject({ status: 'failed', error: { code: 'INVALID_INPUT' } })
    expect(protectedFailure.error).not.toHaveProperty('reason')
  })

  it('routes YouTube starts through the canonical broker executor with one durable session', async () => {
    youtubeExecute.mockImplementation(async (_ctx, ensureSession) => {
      const session = await ensureSession()
      return {
        schema: 'sara.youtube.execution.v1',
        status: 'queued',
        background_handoff: { state: 'queued' },
        observed_tool_broker_session_id: session.sessionId,
      }
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_system_read',
        payload: {
          capability_id: 'sara.youtube.transcript',
          capability_version: '1.0.0',
          provider: 'sara',
          entity: 'video',
          mode: 'import',
          url: 'https://www.youtube.com/watch?v=abcdefghijk',
          youtube_request: { outputs: ['summary'] },
        },
        runtime: chatRuntime,
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      schema: 'sara.youtube.execution.v1',
      status: 'queued',
      background_handoff: { state: 'queued' },
      observed_tool_broker_session_id: '99999999-9999-4999-8999-999999999999',
      tool_broker_session_id: '99999999-9999-4999-8999-999999999999',
    })
    expect(youtubeExecute).toHaveBeenCalledOnce()
    expect(sessionStartOrReuse).toHaveBeenCalledOnce()
    expect(sessionStartOrReuse).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        agentSessionId: chatRuntime.sessionId,
        chatThreadId: chatRuntime.chatThreadId,
        originChatTurnId: chatRuntime.chatTurnId,
        capabilityGraphSnapshotId: chatRuntime.capabilityGraphSnapshotId,
      })
    )
    expect(brokerReadiness).not.toHaveBeenCalled()
    expect(brokerRead).not.toHaveBeenCalled()
    expect(sessionClose).not.toHaveBeenCalled()

    youtubeExecute.mockImplementationOnce(async (_ctx, ensureSession) => {
      await ensureSession()
      return {
        status: 'failed',
        error: { code: 'DISABLED', message: 'YouTube import is disabled.' },
      }
    })
    await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_system_read',
        payload: {
          capability_id: 'sara.youtube.transcript',
          capability_version: '1.0.0',
          provider: 'sara',
          entity: 'video',
          mode: 'import',
          url: 'https://www.youtube.com/watch?v=abcdefghijk',
          youtube_request: { outputs: ['summary'] },
        },
        runtime: chatRuntime,
      },
      chatThreadDb('private', {
        tool_broker_session: { last_broker_run_id: null },
      }) as any
    )
    expect(sessionClose).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        sessionId: '99999999-9999-4999-8999-999999999999',
        status: 'failed',
      })
    )
  })

  it.each(['two_rail', 'classic'] as const)(
    'keeps the native Research start on the existing durable Broker path (%s)', async state => {
      graphSnapshotById.mockResolvedValue(evidenceResearchGraph())
      const source = { thread_id: chatRuntime.chatThreadId, user_message_id: chatRuntime.sourceMessageId,
        requested_by_user_id: userId,
        tool_scope_snapshot_json: { chat_tool_surface: state } }
      const raw = await executeCanonicalAgentEvidenceResearchTool({
        input: { tenantId, agentId, userId, toolName: 'evidence_research_start', payload: {},
          runtime: { ...chatRuntime, toolBrokerSessionId: '99999999-9999-4999-8999-999999999999' } },
        parsed: { data: { question: evidenceResearchPayload.question, intent: 'evidence_dossier',
          should_any_terms: ['framework agreement', 'contract'] } },
        db: chatThreadDb('private', { 'agent_session_run as source_run': source,
          'agent_session_run as run': { tool_scope_snapshot_json: {
            schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat',
            chat_tool_surface: state === 'classic' ? 'classic' : 'two_rail',
            tools: [{ name: 'evidence_research_start', status: 'available' }], withheld_tools: [],
          } } }),
      } as any)
      if (state !== 'two_rail') {
        expect(evidenceResearch).not.toHaveBeenCalled()
        expect(JSON.parse(raw)).toHaveProperty('error_code')
        return
      }
      expect(JSON.parse(raw)).toMatchObject({ background_handoff: { state: 'queued' } })
      expect(evidenceResearch).toHaveBeenCalledOnce()
      expect(evidenceResearch).toHaveBeenCalledWith(expect.objectContaining({
        tenantId, requestedBy: userId, agentSessionRunId: chatRuntime.runId,
        childBinding: undefined, capabilityGraphSnapshotId: chatRuntime.capabilityGraphSnapshotId,
        request: expect.objectContaining({ question: evidenceResearchPayload.question,
          should_any_terms: ['framework agreement', 'contract'] }),
      }))
      expect(brokerRead).not.toHaveBeenCalled()
      expect(rolloutAssert).toHaveBeenCalledWith(tenantId, 'workspace.evidence-research', '2.0.0')
    })

  it('routes the exact Evidence Research capability through one durable WorkPlanner handoff', async () => {
    graphSnapshotById.mockResolvedValue(evidenceResearchGraph())
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_system_read',
        payload: evidenceResearchPayload,
        runtime: {
          ...chatRuntime,
          toolBrokerSessionId: '99999999-9999-4999-8999-999999999999',
        },
      },
      chatThreadDb()
    )

    expect(JSON.parse(raw)).toMatchObject({
      schema: 'sara.toolbroker.evidence-research-execution.v2',
      broker_run_id: 'broker-evidence-1',
      workplanner_run_id: 'workplanner-evidence-1',
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        state: 'queued',
      },
      tool_broker_session_id: '99999999-9999-4999-8999-999999999999',
    })
    expect(evidenceResearch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        requestedBy: userId,
        agentSessionId: chatRuntime.sessionId,
        agentSessionRunId: chatRuntime.runId,
        chatThreadId: chatRuntime.chatThreadId,
        chatTurnId: chatRuntime.chatTurnId,
        sourceMessageId: chatRuntime.sourceMessageId,
        capabilityGraphSnapshotId: chatRuntime.capabilityGraphSnapshotId,
        mode: 'standard',
        coverageGoal: 'sufficient',
        request: expect.objectContaining({
          question: evidenceResearchPayload.question,
          intent: 'evidence_dossier',
          should_any_terms: ['framework agreement', 'contract'],
          entities: [{ kind: 'company', value: 'ACME', role: 'unknown' }],
        }),
      })
    )
    expect(rolloutAssert).toHaveBeenCalledWith(tenantId, 'workspace.evidence-research', '2.0.0')
    expect(sessionStartOrReuse).not.toHaveBeenCalled()
    expect(brokerRead).not.toHaveBeenCalled()
  })

  it('reconstructs the opted-in child binding from the exact dispatch and reuses the pinned Broker gate', async () => {
    graphSnapshotById.mockResolvedValue({
      ...evidenceResearchGraph(),
      reference: { id: childDispatch.graphId },
    })
    const row = evidenceResearchChildDispatchRow()
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'evidence_research_start',
        payload: {
          question: 'Which contract did ACME receive and when?',
          should_any_terms: ['framework agreement', 'contract'],
        },
        runtime: {
          sessionId: childDispatch.sessionId,
          runId: childDispatch.runId,
          runLeaseOwner: childDispatch.leaseOwner,
          runLeaseGeneration: childDispatch.leaseGeneration,
        },
      },
      evidenceResearchChildDispatchDb(row)
    )

    expect(JSON.parse(raw)).toHaveProperty('tool_broker_session_id')
    expect(evidenceResearch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        agentId,
        requestedBy: userId,
        agentSessionId: childDispatch.sessionId,
        agentSessionRunId: childDispatch.runId,
        chatThreadId: childDispatch.threadId,
        chatTurnId: childDispatch.turnId,
        sourceMessageId: childDispatch.sourceMessageId,
        capabilityGraphSnapshotId: childDispatch.graphId,
        childBinding: expect.objectContaining({
          dispatch_id: childDispatch.dispatchId,
          parent_run_id: childDispatch.parentRunId,
          requested_by_user_id: userId,
          capability_graph_snapshot_id: childDispatch.graphId,
          data_scopes: ['email:read'],
        }),
      })
    )
    expect(evidenceResearch.mock.calls[0][0].toolBrokerSessionId).not.toBe(childDispatch.sessionId)
    expect(sessionStartOrReuse).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        agentSessionId: childDispatch.sessionId,
        chatThreadId: childDispatch.threadId,
        originChatTurnId: childDispatch.turnId,
        capabilityGraphSnapshotId: childDispatch.graphId,
      })
    )
    expect(rolloutAssert).toHaveBeenCalledWith(
      tenantId,
      EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
      EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION
    )
    expect(brokerRead).not.toHaveBeenCalled()
  })

  it('does not start the child DAG when the current capability rollout denies the pinned graph', async () => {
    graphSnapshotById.mockResolvedValue({
      ...evidenceResearchGraph(),
      reference: { id: childDispatch.graphId },
    })
    rolloutAssert.mockRejectedValueOnce(
      new ToolBrokerError({
        code: 'TOOL_DISABLED',
        message: 'The exact Evidence Research version is disabled.',
        retryable: false,
      })
    )
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'evidence_research_start',
        payload: { question: 'Which contract did ACME receive?' },
        runtime: {
          sessionId: childDispatch.sessionId,
          runId: childDispatch.runId,
          runLeaseOwner: childDispatch.leaseOwner,
          runLeaseGeneration: childDispatch.leaseGeneration,
        },
      },
      evidenceResearchChildDispatchDb(evidenceResearchChildDispatchRow())
    )

    expect(JSON.parse(raw)).toMatchObject({
      detected: { broker_error_code: 'TOOL_DISABLED' },
    })
    expect(evidenceResearch).not.toHaveBeenCalled()
    expect(sessionStartOrReuse).not.toHaveBeenCalled()
  })

  it('rejects model-nominated source-turn or graph IDs before child dispatch lookup', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'evidence_research_start',
        payload: {
          question: 'Which contract did ACME receive?',
          source_chat_turn_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          capability_graph_snapshot_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
        runtime: {
          sessionId: childDispatch.sessionId,
          runId: childDispatch.runId,
          runLeaseOwner: childDispatch.leaseOwner,
          runLeaseGeneration: childDispatch.leaseGeneration,
        },
      },
      evidenceResearchChildDispatchDb(evidenceResearchChildDispatchRow())
    )

    expect(JSON.parse(raw)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(evidenceResearch).not.toHaveBeenCalled()
    expect(sessionStartOrReuse).not.toHaveBeenCalled()
  })

  it.each([
    ['bounded', { coverage_goal: 'bounded' }, 'quick', 'targeted'],
    [
      'selected messages without an explicit goal',
      {
        coverage_goal: undefined,
        selected_candidate_refs: ['email_message:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      },
      'quick',
      'targeted',
    ],
    ['omitted broad goal', { coverage_goal: undefined }, 'exhaustive', 'exhaustive'],
    ['explicit exhaustive goal', { coverage_goal: 'exhaustive' }, 'exhaustive', 'exhaustive'],
  ] as const)(
    'preserves canonical Evidence Research coverage semantics for %s',
    async (_label, coverageFields, mode, coverageGoal) => {
      graphSnapshotById.mockResolvedValue(evidenceResearchGraph())
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId,
          toolName: 'connected_system_read',
          payload: { ...evidenceResearchPayload, ...coverageFields },
          runtime: {
            ...chatRuntime,
            toolBrokerSessionId: '99999999-9999-4999-8999-999999999999',
          },
        },
        chatThreadDb()
      )

      expect(evidenceResearch).toHaveBeenCalledWith(expect.objectContaining({ mode, coverageGoal }))
    }
  )

  it('does not start Evidence Research from tenant-visible or missing Chat lineage', async () => {
    graphSnapshotById.mockResolvedValue(evidenceResearchGraph())
    const tenantVisible = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_system_read',
        payload: evidenceResearchPayload,
        runtime: {
          ...chatRuntime,
          toolBrokerSessionId: '99999999-9999-4999-8999-999999999999',
        },
      },
      chatThreadDb('tenant')
    )
    expect(JSON.parse(tenantVisible)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(graphSnapshotById).not.toHaveBeenCalled()
    expect(evidenceResearch).not.toHaveBeenCalled()

    const missingLineage = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_system_read',
        payload: evidenceResearchPayload,
      },
      chatThreadDb()
    )
    expect(JSON.parse(missingLineage)).toMatchObject({
      detected: { safe_details: { failed_dimension: 'chat_lineage' } },
    })
    expect(evidenceResearch).not.toHaveBeenCalled()
  })

  it('honors the current exact rollout disable before creating the Evidence Research Broker run', async () => {
    graphSnapshotById.mockResolvedValue(evidenceResearchGraph())
    rolloutAssert.mockRejectedValueOnce(
      new ToolBrokerError({
        code: 'TOOL_DISABLED',
        message: 'The exact Evidence Research version is disabled.',
        retryable: false,
      })
    )
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId,
        toolName: 'connected_system_read',
        payload: evidenceResearchPayload,
        runtime: {
          ...chatRuntime,
          toolBrokerSessionId: '99999999-9999-4999-8999-999999999999',
        },
      },
      chatThreadDb()
    )

    expect(JSON.parse(raw)).toMatchObject({ detected: { broker_error_code: 'TOOL_DISABLED' } })
    expect(evidenceResearch).not.toHaveBeenCalled()
    expect(brokerRead).not.toHaveBeenCalled()
  })

  it('refuses direct semantic reads while the rollout flags are disabled', async () => {
    env.TOOL_BROKER_ENABLED = false
    brokerReadiness.mockResolvedValue({
      feature_enabled: false,
      schema_ready: true,
      ready: false,
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'connected_system_read',
        payload: {
          provider: 'moco',
          entity: 'invoice',
          mode: 'latest_n',
        },
        runtime: chatRuntime,
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      detected: { broker_error_code: 'TOOL_DISABLED' },
    })
    expect(brokerRead).not.toHaveBeenCalled()
  })

  it('returns one structured unavailable result when Broker capability startup fails', async () => {
    brokerRead.mockRejectedValue(
      new ToolBrokerError({
        code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE',
        message: 'The current capability graph could not be prepared.',
        retryable: true,
        provider: 'moco',
        entity: 'invoice',
      })
    )

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'connected_system_read',
        payload: { provider: 'moco', entity: 'invoice', mode: 'latest_n' },
        runtime: chatRuntime,
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      message:
        '[CAPABILITY_SNAPSHOT_UNAVAILABLE] The capability graph is unavailable; this does not establish a provider outage, an empty result, or a recovery time. The current capability graph could not be prepared.',
      detected: {
        broker_error_code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE',
        tool_broker_error: {
          code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE',
          model_error_code: 'UPSTREAM_UNAVAILABLE',
          automatic_recovery_attempted: false,
        },
      },
      recovery: { strategy: 'use_an_available_semantic_capability_or_inform_the_human' },
      runtime_retryable: true,
    })
  })

  it('pins capability exploration to the graph captured by the chat run', async () => {
    const snapshotId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    graphSnapshotById.mockResolvedValue({
      reference: { id: snapshotId },
      snapshot: {
        capabilities: [
          {
            available: true,
            unavailable_reason: null,
            card: {
              id: 'moco.invoice.latest_n',
              version: '1.0.0',
              provider: 'moco',
              entities: ['invoice'],
              modes: ['latest_n'],
            },
            source_modes: ['live'],
            coverage: {},
          },
        ],
        connector_catalog: [],
      },
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'connected_system_operations_list',
        payload: { provider: 'moco', user_intent: 'latest invoices' },
        runtime: {
          ...chatRuntime,
          capabilityGraphSnapshotId: snapshotId,
        },
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      status: 'success',
      capabilities: [expect.objectContaining({ id: 'moco.invoice.latest_n' })],
    })
    expect(graphSnapshotById).toHaveBeenCalledWith(tenantId, snapshotId)
    expect(graphCurrentSnapshot).not.toHaveBeenCalled()
  })

  it('does not silently replace a missing pinned graph during entity resolution', async () => {
    const snapshotId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    graphSnapshotById.mockResolvedValue(null)

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'connected_record_find',
        payload: { entity: 'invoice', query: 'example' },
        runtime: {
          ...chatRuntime,
          capabilityGraphSnapshotId: snapshotId,
        },
      },
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      detected: { broker_error_code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE' },
      runtime_retryable: true,
    })
    expect(graphSnapshotById).toHaveBeenCalledWith(tenantId, snapshotId)
    expect(graphCurrentSnapshot).not.toHaveBeenCalled()
    expect(brokerRead).not.toHaveBeenCalled()
  })

  describe('entity resolution capability pinning', () => {
    const searchCapability = (id = 'crm.contact.search', connectionId = 'pipedrive-one') => ({
      available: true,
      unavailable_reason: null,
      card: { id, version: '1.0.0', provider: 'pipedrive', entities: ['contact'], modes: ['search'] },
      connection: { id: connectionId },
      resource: { id: 'contact-list-resource', resource_key: 'contact.list' },
    })
    const legacyCapability = () => ({
      ...searchCapability('pipedrive.contact.semantic'), available: false,
      unavailable_reason: 'The required provider resource or read operation was not discovered.', resource: null,
    })
    const pin = (capabilities: unknown[]) => graphSnapshotById.mockResolvedValue({
      reference: { id: chatRuntime.capabilityGraphSnapshotId },
      snapshot: { capabilities, connector_catalog: [] },
    })
    // Exercise the post-admission handler: this fix changes adapter identity selection, not
    // the executor's separate surface/source admission contract or its database fixtures.
    const resolveEntity = async (providers?: string[]) => JSON.parse((await executeCanonicalAgentToolBrokerTool({
      input: { tenantId, agentId, userId, toolName: 'connected_record_find',
        payload: { entity: 'contact', query: 'Example contact', providers }, runtime: chatRuntime },
      db: {} as any,
      parsed: { success: true, data: { entity: 'contact', query: 'Example contact', providers } } as any,
    }))!)

    it('pins entity resolution to the admitted search capability rather than an unavailable legacy or detail adapter', async () => {
      const detail = { ...searchCapability('crm.contact.read'), card: {
        ...searchCapability().card, id: 'crm.contact.read', modes: ['get_detail'],
      } }
      const moco = { ...searchCapability('moco.contact.search'), card: {
        ...searchCapability().card, id: 'moco.contact.search', provider: 'moco',
      } }
      pin([legacyCapability(), detail, searchCapability(), moco])

      const result = await resolveEntity()

      expect(result.status).toBe('success')
      expect(brokerRead).toHaveBeenCalledTimes(2)
      expect(brokerRead.mock.calls.map(([request]) => request.intent)).toEqual([
        expect.objectContaining({ provider: 'pipedrive', entity: 'contact', mode: 'search',
          capability_id: 'crm.contact.search', capability_version: '1.0.0', query: 'Example contact' }),
        expect.objectContaining({ provider: 'moco', entity: 'contact', mode: 'search',
          capability_id: 'moco.contact.search', capability_version: '1.0.0' }),
      ])
      expect(brokerRead.mock.calls.every(([request]) => request.capabilityGraphSnapshotId === chatRuntime.capabilityGraphSnapshotId)).toBe(true)
      expect(graphSnapshotById).toHaveBeenCalledWith(tenantId, chatRuntime.capabilityGraphSnapshotId)
      expect(graphCurrentSnapshot).not.toHaveBeenCalled()
    })

    it('does not fall back to a direct adapter for a requested provider without an admitted search capability', async () => {
      const detail = { ...searchCapability('crm.contact.read'), card: {
        ...searchCapability().card, id: 'crm.contact.read', modes: ['get_detail'],
      } }
      pin([legacyCapability(), detail])

      expect(await resolveEntity(['pipedrive'])).toMatchObject({ status: 'partial', providers: [
        { provider: 'pipedrive', status: 'unavailable', error: { code: 'RESOURCE_UNAVAILABLE' } },
      ] })
      expect(brokerRead).not.toHaveBeenCalled()
    })

    it('reports multiple distinct admitted search capabilities without arbitrarily selecting one', async () => {
      pin([searchCapability(), searchCapability('pipedrive.contact.other_search')])

      expect(await resolveEntity(['pipedrive'])).toMatchObject({ status: 'partial', providers: [
        { provider: 'pipedrive', status: 'unavailable', error: { code: 'AMBIGUOUS_CONNECTOR',
          safe_details: { candidates: [
            { capability_id: 'crm.contact.search', capability_version: '1.0.0' },
            { capability_id: 'pipedrive.contact.other_search', capability_version: '1.0.0' },
          ] } } },
      ] })
      expect(brokerRead).not.toHaveBeenCalled()
    })

    it('preserves the Broker connection ambiguity for one admitted capability on multiple connections', async () => {
      pin([searchCapability(), searchCapability('crm.contact.search', 'pipedrive-two')])
      brokerRead.mockRejectedValue(new ToolBrokerError({ code: 'AMBIGUOUS_CONNECTOR',
        message: 'Multiple pinned connections require an explicit selection.', provider: 'pipedrive', entity: 'contact' }))

      expect(await resolveEntity(['pipedrive'])).toMatchObject({ status: 'partial', providers: [
        { provider: 'pipedrive', status: 'unavailable', error: { code: 'AMBIGUOUS_CONNECTOR' } },
      ] })
      expect(brokerRead).toHaveBeenCalledTimes(1)
      expect(brokerRead.mock.calls[0]![0].intent).toMatchObject({ capability_id: 'crm.contact.search', capability_version: '1.0.0' })
      expect(brokerRead.mock.calls[0]![0].intent.connection_id).toBeUndefined()
    })
  })
})
