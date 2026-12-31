import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../../../tests/recording-kysely'
import { LEGACY_TOOL_NAMES_BY_CANONICAL } from '../legacy-tool-names'

const capabilitiesLookup = vi.hoisted(() => vi.fn())
const graphSnapshot = vi.hoisted(() => vi.fn())
const completeGraphManifest = vi.hoisted(() => vi.fn())
const brokerReadiness = vi.hoisted(() => vi.fn())
const brokerHarnessReadiness = vi.hoisted(() => vi.fn())
const toolBrokerBriefReadiness = vi.hoisted(() => vi.fn())
const opportunityResearchReadiness = vi.hoisted(() => vi.fn())
const caseResearchReadiness = vi.hoisted(() => vi.fn())
const memoryFirewallReadiness = vi.hoisted(() => vi.fn())
const selfAwarenessSnapshot = vi.hoisted(() => vi.fn())

vi.mock('../../../../middleware/resolveTools', () => ({
  getMyCapabilities: capabilitiesLookup,
}))

// Only the service class is faked. `applyRuntimeGateToManifest` is the real one on purpose: it is
// the single runtime gate both manifest readers now share, so a stubbed copy here would test a
// second implementation of exactly the thing that must not exist twice.
vi.mock(
  '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService')
    >()),
    CapabilityGraphSnapshotService: class CapabilityGraphSnapshotService {
      getCurrentSnapshot = graphSnapshot
      buildCompleteModelManifest = completeGraphManifest
    },
  })
)

vi.mock('../../../../toolbroker/capabilities/RuntimeCapabilitySelfAwareness', () => ({
  RuntimeCapabilitySelfAwarenessService: class RuntimeCapabilitySelfAwarenessService {
    getSnapshot = selfAwarenessSnapshot
  },
}))

vi.mock('../../../../toolbroker/runtime', () => ({
  getToolBrokerConnectorReadiness: brokerReadiness,
  isToolBrokerConnectorReadFeatureEnabled: () => true,
  getToolBrokerHarnessReadiness: brokerHarnessReadiness,
  getToolBrokerBriefReadiness: toolBrokerBriefReadiness,
  getOpportunityResearchReadiness: opportunityResearchReadiness,
  getCaseResearchReadiness: caseResearchReadiness,
  getMemoryFirewallReadiness: memoryFirewallReadiness,
}))

import { MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES, restoreCanonicalToolPage, getCanonicalAgentToolDispatchRefusal, isPinnedTwoRailChatToolOffered } from './capabilityTools'
import { executeCanonicalAgentTool } from './index'
import { canonicalAgentNativeToolDefinitions } from '../definitions'
import { fixedChatToolSchemas, projectChatToolSchemas } from '../../runtime/toolSchemaProjection'
import { canonicalAgentContextBuilder } from '../../../../toolbroker/harness/CanonicalAgentContextBuilder'
import {
  buildWithheldToolScopeRecord,
  resolveCanonicalAgentToolSurface,
} from '../surfaces/resolver'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const sessionId = '44444444-4444-4444-8444-444444444444'
const runId = '55555555-5555-4555-8555-555555555555'
const chatThreadId = '66666666-6666-4666-8666-666666666666'
const chatTurnId = '77777777-7777-4777-8777-777777777777'
const requesterId = '88888888-8888-4888-8888-888888888888'
const taskId = '99999999-9999-4999-8999-999999999999'
const choreId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
type RunSurfaceSource = 'chat' | 'task' | 'chore'

interface PinnedRunRowFixture {
  tenantId: string
  agentId: string
  sessionId: string
  runId: string
  runFinishedAt: Date | null
  sessionType: string
  sessionSourceEntityType: string
  sessionSourceEntityId: string
  sessionActiveRunId: string
  chatTurnId: string
  chatThreadId: string
  chatAgentId: string
  chatSessionId: string
  chatActiveRunId: string
  requesterId: string
}

function pinnedRunDatabase(
  snapshot: unknown | null,
  rowOverrides: Partial<PinnedRunRowFixture> = {},
  readError?: Error,
  sourceType: RunSurfaceSource = 'chat'
) {
  const sourceEntityType = {
    chat: 'chat_thread',
    task: 'task',
    chore: 'ai_chore',
  } satisfies Record<RunSurfaceSource, string>
  const sourceEntityId = { chat: chatThreadId, task: taskId, chore: choreId } satisfies Record<
    RunSurfaceSource,
    string
  >
  const row: PinnedRunRowFixture = {
    tenantId,
    agentId,
    sessionId,
    runId,
    runFinishedAt: null,
    sessionType: sourceType,
    sessionSourceEntityType: sourceEntityType[sourceType],
    sessionSourceEntityId: sourceEntityId[sourceType],
    sessionActiveRunId: runId,
    chatTurnId,
    chatThreadId,
    chatAgentId: agentId,
    chatSessionId: sessionId,
    chatActiveRunId: runId,
    requesterId,
    ...rowOverrides,
  }
  const whereCalls: unknown[][] = []
  const joinCalls: unknown[][] = []
  const joinTables: string[] = []
  const selectedColumns: unknown[][] = []
  const fromTables: string[] = []
  const query: any = {}
  query.innerJoin = vi.fn((_table: string, buildJoin: (join: any) => unknown) => {
    joinTables.push(_table)
    const join: any = {
      onRef: vi.fn((...args: unknown[]) => {
        joinCalls.push(args)
        return join
      }),
    }
    buildJoin(join)
    return query
  })
  query.select = vi.fn((columns: unknown) => {
    selectedColumns.push(Array.isArray(columns) ? columns : [columns])
    return query
  })
  query.where = vi.fn((...args: unknown[]) => {
    whereCalls.push(args)
    return query
  })
  const rowValueByColumn: Record<string, unknown> = {
    'run.tenant_id': row.tenantId,
    'run.id': row.runId,
    'run.session_id': row.sessionId,
    'run.finished_at': row.runFinishedAt,
    'session.tenant_id': row.tenantId,
    'session.id': row.sessionId,
    'session.agent_id': row.agentId,
    'session.session_type': row.sessionType,
    'session.source_entity_type': row.sessionSourceEntityType,
    'session.source_entity_id': row.sessionSourceEntityId,
    'session.active_run_id': row.sessionActiveRunId,
    'turn.tenant_id': row.tenantId,
    'turn.id': row.chatTurnId,
    'turn.thread_id': row.chatThreadId,
    'turn.agent_id': row.chatAgentId,
    'turn.agent_session_id': row.chatSessionId,
    'turn.active_run_id': row.chatActiveRunId,
    'turn.requested_by_user_id': row.requesterId,
  }
  query.executeTakeFirst = vi.fn().mockImplementation(() => {
    if (readError) throw readError
    const matches = whereCalls.every(
      ([column, operator, expected]) =>
        (operator === '=' || operator === 'is') && rowValueByColumn[String(column)] === expected
    )
    return snapshot === null || !matches
      ? undefined
      : {
          tool_scope_snapshot_json: snapshot,
          session_type: row.sessionType,
          source_entity_type: row.sessionSourceEntityType,
          source_entity_id: row.sessionSourceEntityId,
        }
  })

  const rawReads = createRecordingKysely((index) => {
    const recorded = rawReads.queries[index]
    if (/^\s*insert into public\.tool_argument_repair_log\b/i.test(recorded?.sql ?? '')) {
      expect(recorded.sql).toContain('r.tenant_id =')
      expect(recorded.sql).toContain('r.id =')
      return recorded.parameters[1] === row.tenantId && recorded.parameters.includes(row.runId)
        ? [{ id: recorded.parameters[0] }] : []
    }
    if (!rawReads.queries[index]?.sql.includes('AS needs_ancestry')) {
      throw new Error('Unexpected raw SQL in the pinned-run fixture')
    }
    // This fixture has no persisted private Proactive binding or child dispatch.
    return [{ needs_ancestry: false }]
  })
  return {
    db: {
      getExecutor: () => rawReads.db.getExecutor(),
      selectFrom: vi.fn((table: string) => {
        fromTables.push(table)
        return query
      }),
    },
    whereCalls,
    joinCalls,
    joinTables,
    selectedColumns,
    fromTables,
  }
}

function toolScopeSnapshotForResolvedSurface(
  sourceType: RunSurfaceSource,
  capabilities: Record<string, unknown> = {}
) {
  const surface = resolveCanonicalAgentToolSurface({
    sourceType,
    tenantId,
    capabilities: {
      hasActiveUser: true,
      subprocessCreationReady: true,
      employeeMailboxReady: true,
      webSearchAvailable: true,
      toolBrokerConnectorReadsReady: true,
      toolBrokerHarnessReady: true,
      toolBrokerBriefReady: true,
      toolBrokerControlledWritesReady: true,
      opportunityResearchReady: true,
      caseResearchReady: true,
      opportunityResearchChatBindingReady: true,
      caseResearchChatBindingReady: true,
      memoryFirewallReady: true,
      ...capabilities,
    } as any,
  })
  return {
    sourceType,
    surface,
    snapshot: {
      schema: 'canonical_agent_tool_scope_snapshot.v1',
      source_type: sourceType,
      tools: surface.tools.map((tool) => ({ name: tool.name, status: 'available' })),
      ...buildWithheldToolScopeRecord(surface.gatedTools),
    },
  }
}

function sortedToolNames(names: string[]): string[] {
  return [...names].sort((left, right) => left.localeCompare(right))
}

function completeToolDescription(pages: any[], toolKey: string): string {
  const tool = pages.flatMap(page => page.tools.available).find(tool => tool.key === toolKey)
  expect(tool).toBeDefined()
  if (!tool.description_delivery) return tool.description
  const fragments = pages.flatMap(page => page.tools.description_fragments ?? [])
    .filter(fragment => fragment.tool_key === toolKey)
    .sort((left, right) => left.fragment_index - right.fragment_index)
  expect(fragments).toHaveLength(tool.description_delivery.fragment_count)
  expect(fragments.map(fragment => fragment.fragment_index)).toEqual(
    Array.from({ length: fragments.length }, (_, index) => index))
  return fragments.map(fragment => fragment.text).join('')
}

function expandProjectedUnavailableGroups(
  groups: Array<{ reason: string | null; tool_keys: string[] }>
): Array<{ tool_key: string; reason: string | null }> {
  return groups.flatMap(({ reason, tool_keys }) =>
    tool_keys.map((tool_key) => ({ tool_key, reason }))
  )
}

describe('Canonical agent runtime capability snapshot', () => {
  beforeEach(() => {
    capabilitiesLookup.mockReset()
    graphSnapshot.mockReset()
    completeGraphManifest.mockReset()
    brokerReadiness.mockReset()
    brokerHarnessReadiness.mockReset()
    toolBrokerBriefReadiness.mockReset()
    opportunityResearchReadiness.mockReset()
    caseResearchReadiness.mockReset()
    memoryFirewallReadiness.mockReset()
    selfAwarenessSnapshot.mockReset()
    capabilitiesLookup.mockResolvedValue({
      principal: { type: 'agent', id: agentId, hat_id: null },
      allowed_tools: ['email_message_search'],
      denied_tools: [{ tool_key: 'task_create', reason: 'policy_denied' }],
      policy: { all_allowed: true, restricted_count: 0 },
    })
    graphSnapshot.mockResolvedValue({
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-07-10T12:00:00.000Z',
      },
      manifest: {
        schema: 'sara.toolbroker.model-manifest.v1',
        opportunity_research: {
          id: 'opportunity.research',
          available: true,
        },
        capabilities: [
          {
            id: 'moco.invoice.latest_n',
            available: true,
            unavailable_reason: null,
          },
          {
            id: 'pipedrive.interaction.semantic',
            available: false,
            unavailable_reason: 'Connection verification is required.',
          },
        ],
        errors: [],
      },
      input_versions: {},
    })
    brokerReadiness.mockResolvedValue({
      feature_enabled: true,
      worker_enabled: true,
      schema_ready: true,
      ready: true,
    })
    brokerHarnessReadiness.mockResolvedValue({
      feature_enabled: true,
      shadow_enabled: false,
      schema_ready: true,
      ready: true,
    })
    toolBrokerBriefReadiness.mockResolvedValue({
      feature_enabled: true,
      worker_queue_enabled: true,
      broker_schema_ready: true,
      workplanner_schema_ready: true,
      schema_ready: true,
      ready: true,
      unavailable_reason: null,
    })
    opportunityResearchReadiness.mockResolvedValue({
      schema_ready: true,
      ready: true,
      unavailable_reason: null,
    })
    caseResearchReadiness.mockResolvedValue({
      feature_enabled: true,
      workplanner_enabled: true,
      dossier_enabled: true,
      schema_ready: true,
      ready: true,
      unavailable_reason: null,
    })
    memoryFirewallReadiness.mockResolvedValue({
      feature_enabled: true,
      schema_ready: true,
      ready: true,
      unavailable_reason: null,
    })
    selfAwarenessSnapshot.mockImplementation(async (input) => ({
      runtime_build: {
        service_version: '2.0.0',
        build_commit: 'd'.repeat(40),
        build_time: '2026-07-13T02:50:00.000Z',
        build_state: 'clean',
        metadata_source: 'bundle_manifest',
        capability_registry_digest: 'e'.repeat(64),
      },
      snapshot_timing: {
        envelope_generated_at: input.envelopeGeneratedAt,
        capability_graph: {
          status: input.graphReference ? 'reused_immutable_snapshot' : 'unavailable',
          snapshot_id: input.graphReference?.id ?? null,
          snapshot_generated_at: input.graphReference?.generated_at ?? null,
          note: 'A fresh runtime envelope over an immutable graph snapshot.',
        },
      },
      diagnostic_only: [
        {
          id: 'runtime.build-identity',
          status: 'clean',
          callable: false,
        },
      ],
      shadow_only: [
        {
          id: 'atomic-units.chat-explicit-shadow',
          version: '1.0.0',
          status: 'active_shadow',
          rollout_stage: 'shadow',
          callable: false,
          consumer_reads: false,
          mutation_authority: 'none',
          canonical_business_writes: false,
        },
      ],
      limits: {
        shadow_feature_count: 1,
        shadow_feature_omitted_count: 0,
        shadow_feature_limit: 8,
      },
    }))
  })

  it('selects a native Research parent only from the exact offered two-rail Chat pin', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const snapshot = { ...resolved.snapshot, chat_tool_surface: 'two_rail',
      tools: [...resolved.snapshot.tools, { name: 'evidence_research_start', status: 'available' }] }
    const { db } = pinnedRunDatabase(snapshot)
    const ctx = { db, input: { tenantId, agentId, userId: requesterId, toolName: 'evidence_research_start',
      runtime: { sessionId, runId, chatThreadId, chatTurnId } } } as any
    expect(await isPinnedTwoRailChatToolOffered(ctx)).toBe(true)
    expect(await isPinnedTwoRailChatToolOffered({ ...ctx, input: { ...ctx.input,
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } })).toBe(false)
    expect(await isPinnedTwoRailChatToolOffered({ ...ctx, input: { ...ctx.input,
      runtime: { ...ctx.input.runtime, runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } } })).toBe(false)
    const classic = pinnedRunDatabase({ ...snapshot, chat_tool_surface: 'classic' })
    expect(await isPinnedTwoRailChatToolOffered({ ...ctx, db: classic.db })).toBe(false)
    const withheld = pinnedRunDatabase({ ...snapshot, tools: resolved.snapshot.tools })
    expect(await isPinnedTwoRailChatToolOffered({ ...ctx, db: withheld.db })).toBe(false)
  })

  it.each([
    { names: ['task_create'], reason: 'proactive_user_denied', code: 'POLICY_DENIED' },
    { names: ['task_create', 'not_a_native_tool'], reason: 'proactive_user_denied', code: 'SCHEMA_VALIDATION_FAILED' },
    { names: ['task_create'], reason: 'policy_denied', code: 'SCHEMA_VALIDATION_FAILED' },
  ])('preserves the Proactive owner refusal only for explicitly withheld names: $names / $reason', async ({ names, reason, code }) => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const snapshot = { ...resolved.snapshot,
      tools: resolved.snapshot.tools.filter(tool => tool.name !== 'task_create'),
      withheld_tools: [...resolved.snapshot.withheld_tools,
        { name: 'task_create', status: 'withheld', reason }],
    }
    const before = JSON.stringify(snapshot)
    const { db } = pinnedRunDatabase(snapshot)
    const result = JSON.parse(await executeCanonicalAgentTool({ toolName: 'get_my_capabilities',
      tenantId, agentId, userId: requesterId, payload: { tool_names: names },
      runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
    }, db as any))
    expect(result.error_code).toBe(code)
    if (code === 'POLICY_DENIED') expect(result.reason).toBe('proactive_user_denied')
    else expect(result.reason).toBeUndefined()
    expect(result.native_schema_activation).toBeUndefined()
    expect(JSON.stringify(snapshot)).toBe(before)
  })

  it('activates model-selected native schemas without duplicating schema bodies or filtering the full inventory', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const before = JSON.stringify(resolved.snapshot)
    const { db } = pinnedRunDatabase(resolved.snapshot)
    const raw = await executeCanonicalAgentTool({ toolName: 'get_my_capabilities',
      tenantId, agentId, userId: requesterId,
      payload: { tool_names: ['workspace_read', 'chat_message_create'], include_connectors: false },
      runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
    }, db as any)
    const page = JSON.parse(raw)
    expect(page.native_schema_activation).toMatchObject({ accepted_tool_names: ['chat_message_create', 'workspace_read'],
      delivery: 'complete_schema_data_on_next_model_request', inventory_filtered: false })
    expect(page.inventory_index.available_tool_keys).toEqual(sortedToolNames(resolved.surface.tools.map(tool => tool.name).filter(name => name !== 'crm_contact_create')))
    expect(page.tools.available.every((tool: any) => !tool.input_schema)).toBe(true)
    expect(page.tools.input_schema_fragments).toEqual([])
    expect(page.pagination.request_options.tool_names).toEqual(['chat_message_create', 'workspace_read'])
    expect(JSON.stringify(resolved.snapshot)).toBe(before)
    const projected = projectChatToolSchemas({ authorizedTools: resolved.surface.tools, persistedNames: page.native_schema_activation.accepted_tool_names,
      runId, sessionId, trustedResults: [] })
    const providerShape = (tools: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }>) => JSON.stringify(tools.map(tool => ({
      type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    })))
    const system = canonicalAgentContextBuilder.build({ baseSystemPrompt: projected.directory,
      verifiedFacts: [{ content: raw, ref: 'evidence:discovery', trust: 'external_observation' }], contextWindowTokens: 1000000 }).system_prompt
    const sizes = { fullProviderCharacters: providerShape(resolved.surface.tools).length,
      directoryCharacters: projected.directory.length, selectedProviderCharacters: providerShape(projected.tools).length,
      activationResponseCharacters: raw.length, systemResponseMirrorCharacters: system.length - projected.directory.length }
    expect(sizes.directoryCharacters + sizes.selectedProviderCharacters + sizes.activationResponseCharacters + sizes.systemResponseMirrorCharacters).toBeLessThan(sizes.fullProviderCharacters)
    console.info('Native schema delivery fixture character accounting', sizes)
    const legacy = JSON.parse(await executeCanonicalAgentTool({ toolName: 'get_my_capabilities', tenantId, agentId,
      userId: requesterId, payload: { include_connectors: false },
      runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
    }, db as any))
    expect(legacy.native_schema_activation).toBeUndefined()
    expect(legacy.pagination.request_options).not.toHaveProperty('tool_names')
  })

  it('selects the canonical schema when the request and pinned snapshot use its historical name', async () => {
    const name = 'connected_system_read'
    const legacy = LEGACY_TOOL_NAMES_BY_CANONICAL[name]
    const { snapshot } = toolScopeSnapshotForResolvedSurface('chat')
    const historical = { ...snapshot, tools: snapshot.tools.map(tool =>
      tool.name === name ? { ...tool, name: legacy } : tool) }
    const before = JSON.stringify(historical)
    const { db } = pinnedRunDatabase(historical)
    const result = JSON.parse(await executeCanonicalAgentTool({ toolName: 'get_my_capabilities',
      tenantId, agentId, userId: requesterId,
      payload: { tool_names: [legacy], include_schemas: true, include_connectors: false },
      runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
    }, db as any))
    expect(result.native_schema_activation.accepted_tool_names).toEqual([name])
    expect(result.inventory_index.available_tool_keys).toContain(name)
    expect(result.inventory_index.available_tool_keys).not.toContain(legacy)
    expect(JSON.stringify(historical)).toBe(before)
  })

  it('uses the existing pinned authorizer for unloaded, loaded and withheld exotic dispatch and direct memory', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const check = async (toolName: string, snapshot: any) => {
      const { db } = pinnedRunDatabase(snapshot)
      return getCanonicalAgentToolDispatchRefusal({ db: db as any, input: {
        tenantId, agentId, userId: requesterId, toolName, payload: {},
        runtime: { sessionId, runId, chatThreadId, chatTurnId },
      } as any })
    }
    expect(JSON.parse((await check('board_field_archive', resolved.snapshot))!).detected.reason).toBe('native_schema_not_loaded')
    const loaded = { ...resolved.snapshot, model_requested_native_schema_names: ['board_field_archive'] }
    expect(await check('board_field_archive', loaded)).toBeNull()
    expect(await check('knowledge_remember', resolved.snapshot)).toBeNull()
    const withheld = { ...loaded, tools: loaded.tools.filter((tool: any) => tool.name !== 'board_field_archive'),
      model_requested_native_schema_names: [], withheld_tools: [...loaded.withheld_tools,
        { name: 'board_field_archive', status: 'withheld', reason: 'policy_denied', message: 'Board field changes are not permitted.' }] }
    expect(JSON.parse((await check('board_field_archive', withheld))!).detected.reason).toBe('tool_not_offered_in_current_run')
  })

  it('admits pre-MAIN two-rail bundle reads through the unchanged pinned dispatch fence', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const projection = projectChatToolSchemas({ authorizedTools: resolved.surface.tools,
      deliveredTools: fixedChatToolSchemas({ surface: 'two_rail' }), persistedNames: [], trustedResults: [], runId, sessionId })
    const snapshot = { ...resolved.snapshot, chat_tool_surface: 'two_rail',
      model_requested_native_schema_names: projection.requestedNames }
    const check = async (toolName: string, pinned = snapshot) => {
      const { db } = pinnedRunDatabase(pinned)
      return getCanonicalAgentToolDispatchRefusal({ db: db as any, input: {
        tenantId, agentId, userId: requesterId, toolName, payload: { domain: 'email' },
        runtime: { sessionId, runId, chatThreadId, chatTurnId },
      } as any })
    }
    expect(await check('workspace_read')).toBeNull()
    expect(JSON.parse((await check('board_field_archive'))!).detected.reason).toBe('native_schema_not_loaded')
    const withdrawnTools = resolved.surface.tools.filter(tool => tool.name !== 'workspace_read')
    const withdrawn = projectChatToolSchemas({ authorizedTools: withdrawnTools,
      deliveredTools: fixedChatToolSchemas({ surface: 'two_rail' }), persistedNames: projection.requestedNames,
      trustedResults: [], runId, sessionId })
    expect(JSON.parse((await check('workspace_read', { ...snapshot,
      tools: snapshot.tools.filter(tool => tool.name !== 'workspace_read'),
      model_requested_native_schema_names: withdrawn.requestedNames }))!).detected.reason)
      .toBe('tool_not_offered_in_current_run')
  })

  it('admits only the custom record carrier under the pinned Board write capability and data.change proof', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const offered = { ...resolved.snapshot, model_requested_native_schema_names: [],
      tools: [...resolved.snapshot.tools.filter(tool => tool.name !== 'board_create'), { name: 'board_create', status: 'available' }] }
    const check = async (snapshot: unknown, dataChangeContract: boolean, entity = 'custom_entity_record') => {
      const { db } = pinnedRunDatabase(snapshot)
      return getCanonicalAgentToolDispatchRefusal({ db: db as any, input: {
        tenantId, agentId, userId: requesterId, toolName: 'board_create', payload: { operation: 'data.change', arguments: { entity } },
        runtime: { sessionId, runId, chatThreadId, chatTurnId, dataChangeContract },
      } as any })
    }
    expect(await check(offered, true)).toBeNull()
    expect(JSON.parse((await check(offered, false))!).detected.reason).toBe('native_schema_not_loaded')
    expect(JSON.parse((await check(offered, true, 'mail'))!).detected.reason).toBe('native_schema_not_loaded')
    expect(JSON.parse((await check({ ...offered, tools: offered.tools.filter(tool => tool.name !== 'board_create') }, true))!).detected.reason)
      .toBe('tool_not_offered_in_current_run')
    expect(await check(null, true)).not.toBeNull()
  })

  it('admits the hidden initiative adapter only under the data.change contract and pinned authorization', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const offered = { ...resolved.snapshot,
      tools: [...resolved.snapshot.tools.filter(tool => tool.name !== 'initiative_update'),
        { name: 'initiative_update', status: 'available' }],
      model_requested_native_schema_names: [],
    }
    const check = async (snapshot: unknown, dataChangeContract: boolean) => {
      const { db } = pinnedRunDatabase(snapshot)
      return getCanonicalAgentToolDispatchRefusal({ db: db as any, input: {
        tenantId, agentId, userId: requesterId, toolName: 'initiative_update', payload: {},
        runtime: { sessionId, runId, chatThreadId, chatTurnId, dataChangeContract },
      } as any })
    }

    expect(await check(offered, true)).toBeNull()
    expect(JSON.parse((await check(offered, false))!)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'Initiative changes use execute operation=data.change.',
    })
    const unavailable = { ...offered, tools: offered.tools.filter(tool => tool.name !== 'initiative_update') }
    expect(JSON.parse((await check(unavailable, true))!).detected.reason)
      .toBe('tool_not_offered_in_current_run')
    expect(JSON.parse((await check(null, true))!).detected.reason)
      .toBe('chat_run_tool_surface_unavailable')
  })

  it('keeps contact creation authorized only through data.change even when an old schema was loaded', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const offered = { ...resolved.snapshot, model_requested_native_schema_names: ['crm_contact_create'],
      tools: [...resolved.snapshot.tools.filter(tool => tool.name !== 'crm_contact_create'),
        { name: 'crm_contact_create', status: 'available' }] }
    const check = async (snapshot: unknown, dataChangeContract: boolean) => {
      const { db } = pinnedRunDatabase(snapshot)
      return getCanonicalAgentToolDispatchRefusal({ db: db as any, input: {
        tenantId, agentId, userId: requesterId, toolName: 'crm_contact_create', payload: {},
        runtime: { sessionId, runId, chatThreadId, chatTurnId, dataChangeContract },
      } as any })
    }
    expect(await check(offered, true)).toBeNull()
    expect(JSON.parse((await check(offered, false))!).message)
      .toBe('Contact creation uses execute operation=data.change with entity=contact.')
    const stale = { ...offered, tools: offered.tools.filter(tool => tool.name !== 'crm_contact_create') }
    expect(JSON.parse((await check(stale, true))!).detected.reason).toBe('chat_run_tool_surface_snapshot_invalid')
    const denied = { ...stale, model_requested_native_schema_names: [] }
    expect(JSON.parse((await check(denied, true))!).detected.reason).toBe('tool_not_offered_in_current_run')
  })
  it.each(['email_draft_create', 'calendar_event_create', 'connected_change_propose'])(
    'does not let the data.change contract load or authorize the external tool %s', async toolName => {
      const resolved = toolScopeSnapshotForResolvedSurface('chat')
      const snapshot = { ...resolved.snapshot, chat_tool_surface: 'two_rail',
        model_requested_native_schema_names: [],
        tools: [...resolved.snapshot.tools.filter(tool => tool.name !== toolName),
          { name: toolName, status: 'available' }],
      }
      const { db } = pinnedRunDatabase(snapshot)
      const refusal = await getCanonicalAgentToolDispatchRefusal({ db: db as any, input: {
        tenantId, agentId, userId: requesterId, toolName, payload: {},
        runtime: { sessionId, runId, chatThreadId, chatTurnId, dataChangeContract: true },
      } as any })
      expect(JSON.parse(refusal!)).toMatchObject({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        detected: { tool_name: toolName, reason: 'native_schema_not_loaded' },
      })
    }
  )

  it('rejects direct initiative_update at the executor before touching product data', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const { db, fromTables } = pinnedRunDatabase(resolved.snapshot)
    const result = JSON.parse(await executeCanonicalAgentTool({
      tenantId, agentId, userId: requesterId, toolName: 'initiative_update',
      payload: { initiative_id: taskId, notes: 'TEST denied native call' },
      runtime: { sessionId, runId, chatThreadId, chatTurnId, stepId: 'step-548-hidden' },
    }, db as any))
    expect(result).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'Initiative changes use execute operation=data.change.' })
    expect(fromTables).toEqual([])
  })

  it('refuses the whole native schema selection when any name is unknown or unauthorized', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const snapshot = { ...resolved.snapshot, tools: resolved.snapshot.tools.filter(tool => tool.name !== 'workspace_read'),
      withheld_tools: [...resolved.snapshot.withheld_tools, { name: 'workspace_read', status: 'withheld', reason: 'policy_denied' }] }
    const { db } = pinnedRunDatabase(snapshot)
    for (const name of ['workspace_read', 'not_a_native_tool']) {
      const result = JSON.parse(await executeCanonicalAgentTool({ toolName: 'get_my_capabilities', tenantId, agentId,
        userId: requesterId, payload: { tool_names: ['chat_message_create', name] },
        runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
      }, db as any))
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(result.planner_retryable).toBe(true)
      expect(result.native_schema_activation).toBeUndefined()
      expect(result.message).toContain('entire selection')
    }
  })

  it('reports exact schema-valid get_my_capabilities handler results to the optional carrier observer', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const { db } = pinnedRunDatabase(resolved.snapshot)
    const receipts: Array<{
      schema: string
      toolCallId: string
      payloadJson: string
      result: string
    }> = []
    const call = async (toolCallId: string, payload: Record<string, unknown>) => {
      const result = await executeCanonicalAgentTool({
        toolName: 'get_my_capabilities', tenantId, agentId, userId: requesterId, payload,
        runtime: {
          sessionId, runId, chatThreadId, chatTurnId, toolCallId,
          recordGetMyCapabilitiesCarrier: (receipt: any) => receipts.push(receipt),
        } as any,
      }, db as any)
      expect(receipts.at(-1)).toEqual({
        schema: 'sara.get-my-capabilities-carrier.v1',
        toolCallId,
        payloadJson: JSON.stringify(payload),
        result,
      })
      return JSON.parse(result)
    }

    const rejectedPayload = { include_schemas: true, tool_names: ['capability_use'] }
    const rejected = await call('capabilities-rejected', rejectedPayload)
    expect(rejected).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
    })

    const acceptedPayload = { include_schemas: true, tool_names: ['workspace_read'] }
    const accepted = await call('capabilities-accepted', acceptedPayload)
    expect(accepted.error_code).toBeUndefined()
    expect(accepted.native_schema_activation.accepted_tool_names).toEqual(['workspace_read'])

    await executeCanonicalAgentTool({
      toolName: 'get_my_capabilities', tenantId, agentId, userId: requesterId,
      payload: { ...acceptedPayload, injected_provider_body: 'must remain untrusted' },
      runtime: {
        sessionId, runId, chatThreadId, chatTurnId, toolCallId: 'capabilities-invalid',
        recordGetMyCapabilitiesCarrier: (receipt: any) => receipts.push(receipt),
      } as any,
    }, db as any)
    expect(receipts.map(receipt => receipt.toolCallId)).toEqual([
      'capabilities-rejected', 'capabilities-accepted',
    ])
  })

  it('mints schema-validation receipts only at canonical pre-handler validation, with exact call bytes', async () => {
    const { snapshot } = toolScopeSnapshotForResolvedSurface('chat')
    const { db } = pinnedRunDatabase(snapshot)
    const receipts: any[] = []
    const payload = { kind: 'working_note', judgment: 'working_method_only' }
    const result = await executeCanonicalAgentTool({ toolName: 'knowledge_remember', tenantId, agentId,
      userId: requesterId, payload, runtime: { sessionId, runId, chatThreadId, chatTurnId,
        toolCallId: 'invalid-note', recordSchemaValidationCarrier: (receipt: any) => receipts.push(receipt),
      } as any }, db as any)
    expect(JSON.parse(result).error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(receipts).toEqual([{ schema: 'sara.schema-validation-carrier.v1', toolCallId: 'invalid-note',
      toolName: 'knowledge_remember', payloadJson: JSON.stringify(payload), result }])
    // A handler's identically named error is NOT a canonical schema rejection receipt.
    await executeCanonicalAgentTool({ toolName: 'get_my_capabilities', tenantId, agentId,
      userId: requesterId, payload: { include_schemas: true, tool_names: ['capability_use'] },
      runtime: { sessionId, runId, chatThreadId, chatTurnId, toolCallId: 'handler-error',
        recordSchemaValidationCarrier: (receipt: any) => receipts.push(receipt),
      } as any }, db as any)
    expect(receipts).toHaveLength(1)
  })

  it('binds an explicit activation selection into schema-page cursors while retaining full schema data access', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const { db } = pinnedRunDatabase(resolved.snapshot)
    const call = (payload: Record<string, unknown>) => executeCanonicalAgentTool({ toolName: 'get_my_capabilities',
      tenantId, agentId, userId: requesterId, payload,
      runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
    }, db as any)
    const first = JSON.parse(await call({ include_schemas: true, tool_names: ['workspace_read'] }))
    expect(first.native_schema_activation.instruction).toContain('native tool list stays fixed')
    expect(first.pagination.has_more).toBe(true)
    expect(first.tools.input_schema_fragments).toEqual([])
    expect(first.pagination.item_count).toBe(0)
    expect(first.native_schema_activation.accepted_tool_names).toEqual(['workspace_read'])
    const changed = JSON.parse(await call({ include_schemas: true, tool_names: ['chat_message_create'], cursor: first.pagination.next_cursor }))
    expect(changed.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(changed.message).toContain('cursor')
    const next = JSON.parse(await call({ include_schemas: true, tool_names: ['workspace_read'], cursor: first.pagination.next_cursor }))
    expect(next.error_code).toBeUndefined()
    expect(next.pagination.item_offset).toBe(0)
    expect(next.pagination.item_count).toBeGreaterThan(0)
    const pages = [next]
    while (pages.at(-1)!.pagination.has_more) {
      const prior = pages.at(-1)!
      const page = JSON.parse(await call({ include_schemas: true, tool_names: ['workspace_read'],
        cursor: prior.pagination.next_cursor }))
      expect(page.pagination.item_offset).toBeGreaterThan(prior.pagination.item_offset)
      pages.push(page)
    }
    expect(completeToolDescription(pages, 'workspace_read')).toBe(
      canonicalAgentNativeToolDefinitions.find(tool => tool.name === 'workspace_read')!.description)
    const fragments = pages.flatMap(page => page.tools.input_schema_fragments)
      .filter(fragment => fragment.tool_key === 'workspace_read')
      .sort((left, right) => left.fragment_index - right.fragment_index)
    expect(fragments).toHaveLength(fragments[0].fragment_count)
    expect(JSON.parse(fragments.map(fragment => fragment.json_text).join(''))).toEqual(
      canonicalAgentNativeToolDefinitions.find(tool => tool.name === 'workspace_read')!.inputSchema)
  })

  it('teaches the native capability tool to honor pinned scopes and separate paged statuses', () => {
    const definition = canonicalAgentNativeToolDefinitions.find(
      (tool) => tool.name === 'get_my_capabilities'
    )
    expect(definition).toBeDefined()
    expect(definition?.description).toContain('Return the effective runtime capability snapshot')
    expect(definition?.description).toContain('optional schemas.')
    expect(definition?.description).toContain(
      'pinned_current_chat_run_tool_surface is authoritative'
    )
    expect(definition?.description).toContain('a key listed in available_tool_keys is available')
    expect(definition?.description).toContain('unknown, not absent')
    expect(definition?.description).toContain('unavailable Atomic Context tool or capability')
    expect(definition?.description).toContain(
      'does not make workspace.evidence-research unavailable'
    )
    expect(definition?.description).toContain('continue with pagination.next_cursor unchanged')
    expect(definition?.description).toContain('never infer unavailability from a detail omitted')
  })

  it('retains unknown research readiness in compact disclosure while withholding native tools', async () => {
    const unknown = {
      ready: false,
      schema_ready: false,
      feature_enabled: true,
      worker_enabled: true,
      probe_status: 'undetermined',
      probe_error: null,
      unavailable_reason: 'Readiness could not be checked.',
    }
    opportunityResearchReadiness.mockResolvedValue(unknown)
    caseResearchReadiness.mockResolvedValue(unknown)
    memoryFirewallReadiness.mockResolvedValue(unknown)
    graphSnapshot.mockResolvedValue({
      reference: null,
      manifest: {
        capabilities: [],
        internal_capabilities: [
          {
            id: 'opportunity.research',
            available: false,
            readiness: { probe_status: 'determined' },
          },
          { id: 'case.research', available: false, readiness: { probe_status: 'determined' } },
          { id: 'memory.firewall', available: false, readiness: { probe_status: 'determined' } },
        ],
      },
    })
    const resolvedChat = toolScopeSnapshotForResolvedSurface('chat', {
      opportunityResearchReady: false,
      caseResearchReady: false,
      memoryFirewallReady: false,
    })
    const { db } = pinnedRunDatabase(resolvedChat.snapshot)
    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        db as any
      )
    )
    for (const key of ['opportunity_research', 'evidence_dossier_create', 'memory_firewall']) {
      expect(result[`${key}_readiness`]).toMatchObject({
        ready: false,
        probe_status: 'undetermined',
      })
      expect(result.semantic_capabilities.probe_readiness[key.replace('_', '.')]).toEqual({
        probe_status: 'undetermined',
      })
    }
    expect(result.tools.available.map((tool: any) => tool.key)).toEqual(
      sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create'))
    )
    expect(result.inventory_index.unavailable_tool_keys).toEqual(
      sortedToolNames(resolvedChat.surface.gatedTools.map((tool) => tool.tool))
    )
    expect(result.tools.unavailable.map((tool: any) => [tool.tool_key, tool.reason])).toEqual(
      sortedToolNames(
        resolvedChat.surface.gatedTools.map((tool) => `${tool.tool}:${tool.reason}`)
      ).map((value) => value.split(':'))
    )
  })

  it('keeps the current-run tool index unknown when no run is bound, despite ready runtime probes', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'get_my_capabilities',
        payload: { include_connectors: true, include_unavailable: true },
      },
      {} as any
    )
    const result = JSON.parse(raw)
    expect(result.inventory_index).toMatchObject({
      scope: 'current_run_tool_surface_unknown',
      run_surface_source_type: null,
      available_tool_keys: [],
      unavailable_tool_keys: [],
      legacy_catalog_projection: { status: 'unknown_for_this_run' },
    })
    expect(result.tools.available).toEqual([])
    expect(result.tools.unavailable).toEqual([])
    expect(
      result.inventory_index.legacy_catalog_projection.projected_available_tool_keys
    ).toContain('email_message_search')
    expect(
      expandProjectedUnavailableGroups(
        result.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      )
    ).toContainEqual(expect.objectContaining({ tool_key: 'task_create', reason: 'policy_denied' }))
    expect(result.connectors).toMatchObject({
      runtime_enabled: true,
      graph_available: true,
      detail_source: 'pinned_model_manifest_and_tool_broker_explore',
    })
    expect(result.memory_firewall_readiness).toMatchObject({ ready: true })
    expect(result.schema).toBe('sara.runtime-capability-snapshot.v3')
    expect(result.runtime_build).toMatchObject({ build_state: 'clean' })
    expect(result.snapshot_timing.capability_graph).toMatchObject({
      status: 'reused_immutable_snapshot',
      snapshot_generated_at: '2026-07-10T12:00:00.000Z',
    })
    expect(result.shadow_features).toEqual([
      expect.objectContaining({
        id: 'atomic-units.chat-explicit-shadow',
        callable: false,
        consumer_reads: false,
        mutation_authority: 'none',
      }),
    ])
    expect(result.semantic_capabilities).toMatchObject({
      callable: [expect.objectContaining({ id: 'moco.invoice.latest_n', available: true })],
      unavailable: [
        expect.objectContaining({
          id: 'pipedrive.interaction.semantic',
          available: false,
          unavailable_reason: 'Connection verification is required.',
        }),
      ],
      omitted_count: 0,
      total_count: 2,
    })
    expect(result.pagination).toMatchObject({
      has_more: false,
      next_cursor: null,
      total_item_count: expect.any(Number),
      byte_limit: MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES,
    })
  })

  it('matches the actual resolved Chat surface, including a ready subprocess, and keeps semantic axes separate', async () => {
    capabilitiesLookup.mockResolvedValue({
      principal: { type: 'agent', id: agentId, hat_id: null },
      allowed_tools: ['email_message_search'],
      denied_tools: [],
      policy: { all_allowed: true, restricted_count: 0 },
    })
    graphSnapshot.mockResolvedValue({
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-10-06T17:00:00.000Z',
      },
      manifest: {
        schema: 'sara.toolbroker.model-manifest.v1',
        capabilities: [
          {
            id: 'workspace.evidence-research',
            version: '2.0.0',
            provider: 'sara',
            modes: ['research'],
            source_modes: ['chat'],
            available: true,
            unavailable_reason: null,
          },
        ],
        errors: [],
      },
    })
    const resolvedChat = toolScopeSnapshotForResolvedSurface('chat', {
      subprocessCreationReady: true,
    })
    const snapshot = resolvedChat.snapshot
    const { db, whereCalls, joinCalls, joinTables, selectedColumns, fromTables } =
      pinnedRunDatabase(snapshot)

    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        db as any
      )
    )

    expect(result.inventory_index).toMatchObject({
      scope: 'pinned_current_chat_run_tool_surface',
      run_surface_source_type: 'chat',
      available_tool_keys: sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create')),
      unavailable_tool_keys: sortedToolNames(
        resolvedChat.surface.gatedTools.map((tool) => tool.tool)
      ),
      semantic_capability_axis: 'tool_broker_capability_graph',
      callable_capabilities: [['workspace.evidence-research', '2.0.0']],
    })
    expect(result.inventory_index.available_tool_keys).toContain('helper_run_start')
    expect(result.tools.available.map((tool: any) => tool.key)).toEqual(
      sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create'))
    )
    expect(result.tools.unavailable.map((tool: any) => tool.tool_key)).toEqual(
      sortedToolNames(resolvedChat.surface.gatedTools.map((tool) => tool.tool))
    )
    expect(result.tools.available.map((tool: any) => tool.key)).not.toContain(
      'email_message_search'
    )
    const contextReadGate = resolvedChat.surface.gatedTools.find(
      (tool) => tool.tool === 'item_open_questions_read'
    )
    if (contextReadGate) {
      expect(result.inventory_index.unavailable_tool_keys).toContain('item_open_questions_read')
    } else {
      expect(result.inventory_index.available_tool_keys).not.toContain('item_open_questions_read')
      expect(result.inventory_index.unavailable_tool_keys).not.toContain('item_open_questions_read')
    }
    const pinnedNames = [
      ...resolvedChat.surface.tools.map((tool) => tool.name),
      ...resolvedChat.surface.gatedTools.map((tool) => tool.tool),
    ]
    const projectedCatalog = result.inventory_index.legacy_catalog_projection
    expect(projectedCatalog.status).toBe('not_callable_in_this_run')
    for (const name of pinnedNames) {
      expect(projectedCatalog.projected_available_tool_keys).not.toContain(name)
      expect(
        expandProjectedUnavailableGroups(projectedCatalog.projected_unavailable_reason_groups)
      ).not.toEqual(expect.arrayContaining([expect.objectContaining({ tool_key: name })]))
    }
    expect(result.inventory_index.callable_capabilities).not.toContainEqual([
      'atomic-context.read',
      '1.0.0',
    ])
    expect(result.inventory_index.unavailable_capabilities).not.toContainEqual([
      'atomic-context.read',
      '1.0.0',
    ])
    expect(whereCalls).toEqual(
      expect.arrayContaining([
        ['run.tenant_id', '=', tenantId],
        ['run.id', '=', runId],
        ['run.session_id', '=', sessionId],
        ['run.finished_at', 'is', null],
        ['session.tenant_id', '=', tenantId],
        ['session.id', '=', sessionId],
        ['session.agent_id', '=', agentId],
        ['session.session_type', '=', 'chat'],
        ['session.source_entity_type', '=', 'chat_thread'],
        ['session.source_entity_id', '=', chatThreadId],
        ['session.active_run_id', '=', runId],
        ['turn.tenant_id', '=', tenantId],
        ['turn.id', '=', chatTurnId],
        ['turn.thread_id', '=', chatThreadId],
        ['turn.agent_id', '=', agentId],
        ['turn.agent_session_id', '=', sessionId],
        ['turn.active_run_id', '=', runId],
        ['turn.requested_by_user_id', '=', requesterId],
      ])
    )
    expect(fromTables).toEqual(['agent_session_run as run'])
    expect(joinTables).toEqual(['agent_session as session', 'chat_turn as turn'])
    expect(selectedColumns).toEqual([['run.tool_scope_snapshot_json as tool_scope_snapshot_json']])
    expect(joinCalls).toEqual(
      expect.arrayContaining([
        ['session.id', '=', 'run.session_id'],
        ['session.tenant_id', '=', 'run.tenant_id'],
        ['turn.id', '=', 'run.chat_turn_id'],
        ['turn.tenant_id', '=', 'run.tenant_id'],
      ])
    )
  })

  it('withholds the Chat subprocess from the current index when the resolver says not ready', async () => {
    capabilitiesLookup.mockResolvedValue({
      principal: { type: 'agent', id: agentId, hat_id: null },
      allowed_tools: ['helper_run_start'],
      denied_tools: [],
      policy: { all_allowed: true, restricted_count: 0 },
    })
    const resolvedChat = toolScopeSnapshotForResolvedSurface('chat', {
      subprocessCreationReady: false,
    })
    const { db } = pinnedRunDatabase(resolvedChat.snapshot)

    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: false, include_unavailable: true },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        db as any
      )
    )

    expect(resolvedChat.surface.tools.map((tool) => tool.name)).not.toContain('helper_run_start')
    expect(
      resolvedChat.surface.gatedTools.find((tool) => tool.tool === 'helper_run_start')
    ).toMatchObject({ reason: 'subprocess_creation_unavailable' })
    expect(result.inventory_index).toMatchObject({
      scope: 'pinned_current_chat_run_tool_surface',
      run_surface_source_type: 'chat',
      available_tool_keys: sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create')),
      unavailable_tool_keys: sortedToolNames(
        resolvedChat.surface.gatedTools.map((tool) => tool.tool)
      ),
    })
    expect(result.tools.available.map((tool: any) => tool.key)).toEqual(
      sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create'))
    )
    expect(
      result.inventory_index.legacy_catalog_projection.projected_available_tool_keys
    ).not.toContain('helper_run_start')
    expect(
      expandProjectedUnavailableGroups(
        result.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      )
    ).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ tool_key: 'helper_run_start' })])
    )
  })

  it.each(['task', 'chore'] as const)(
    'matches the actual resolved %s provider surface for its persisted source binding',
    async (sourceType) => {
      const resolved = toolScopeSnapshotForResolvedSurface(sourceType, {
        subprocessCreationReady: true,
      })
      const { db, whereCalls, joinTables } = pinnedRunDatabase(
        resolved.snapshot,
        {},
        undefined,
        sourceType
      )

      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'get_my_capabilities',
            payload: { include_connectors: false, include_unavailable: true },
            runtime: { sessionId, runId } as any,
          },
          db as any
        )
      )

      expect(result.inventory_index).toMatchObject({
        scope: `pinned_current_${sourceType}_run_tool_surface`,
        run_surface_source_type: sourceType,
        available_tool_keys: sortedToolNames(resolved.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create')),
        unavailable_tool_keys: sortedToolNames(
          resolved.surface.gatedTools.map((tool) => tool.tool)
        ),
      })
      expect(result.inventory_index.available_tool_keys).toContain('helper_run_start')
      expect(result.tools.available_total_count).toBe(resolved.surface.tools.filter(tool => tool.name !== 'crm_contact_create').length)
      expect(result.tools.available_omitted_count).toBe(
        resolved.surface.tools.filter(tool => tool.name !== 'crm_contact_create').length - result.tools.available.length
      )
      expect(
        result.tools.available.every((tool: any) =>
          resolved.surface.tools.some((resolvedTool) => resolvedTool.name === tool.key)
        )
      ).toBe(true)
      expect(whereCalls).toEqual(
        expect.arrayContaining([
          ['run.tenant_id', '=', tenantId],
          ['run.id', '=', runId],
          ['run.session_id', '=', sessionId],
          ['run.finished_at', 'is', null],
          ['session.tenant_id', '=', tenantId],
          ['session.id', '=', sessionId],
          ['session.agent_id', '=', agentId],
          ['session.active_run_id', '=', runId],
        ])
      )
      expect(joinTables).not.toContain('chat_turn as turn')
    }
  )

  it.each(['task', 'chore'] as const)(
    'keeps a not-ready %s subprocess in the actual withheld list, not the catalog projection',
    async (sourceType) => {
      capabilitiesLookup.mockResolvedValue({
        principal: { type: 'agent', id: agentId, hat_id: null },
        allowed_tools: ['helper_run_start'],
        denied_tools: [],
        policy: { all_allowed: true, restricted_count: 0 },
      })
      const resolved = toolScopeSnapshotForResolvedSurface(sourceType, {
        subprocessCreationReady: false,
      })
      const { db } = pinnedRunDatabase(resolved.snapshot, {}, undefined, sourceType)

      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'get_my_capabilities',
            payload: { include_connectors: false, include_unavailable: true },
            runtime: { sessionId, runId } as any,
          },
          db as any
        )
      )

      expect(result.inventory_index.scope).toBe(`pinned_current_${sourceType}_run_tool_surface`)
      expect(result.inventory_index.run_surface_source_type).toBe(sourceType)
      expect(result.inventory_index.available_tool_keys).not.toContain('helper_run_start')
      expect(result.inventory_index.unavailable_tool_keys).toContain('helper_run_start')
      const pages = [result]
      while (pages.at(-1)!.pagination.has_more) {
        pages.push(JSON.parse(await executeCanonicalAgentTool({ tenantId, agentId, toolName: 'get_my_capabilities',
          payload: { include_connectors: false, include_unavailable: true, cursor: pages.at(-1)!.pagination.next_cursor },
          runtime: { sessionId, runId } as any,
        }, db as any)))
      }
      expect(pages.flatMap(page => page.tools.unavailable).find((tool: any) => tool.tool_key === 'helper_run_start').message).toBe(
        resolved.snapshot.withheld_tools.find(tool => tool.name === 'helper_run_start')!.message)
      expect(result.inventory_index.legacy_catalog_projection.status).toBe(
        'not_callable_in_this_run'
      )
      expect(
        result.inventory_index.legacy_catalog_projection.projected_available_tool_keys
      ).not.toContain('helper_run_start')
      expect(
        expandProjectedUnavailableGroups(
          result.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
        )
      ).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ tool_key: 'helper_run_start' })])
      )
    }
  )

  it.each([
    {
      requested: 'task',
      persistedSessionType: 'chore',
      persistedEntityType: 'ai_chore',
      persistedEntityId: choreId,
    },
    {
      requested: 'chore',
      persistedSessionType: 'task',
      persistedEntityType: 'task',
      persistedEntityId: taskId,
    },
  ] as const)(
    'marks a $requested pin unknown when the persisted session tuple resolves elsewhere',
    async ({ requested, persistedSessionType, persistedEntityType, persistedEntityId }) => {
      capabilitiesLookup.mockResolvedValue({
        principal: { type: 'agent', id: agentId, hat_id: null },
        allowed_tools: ['helper_run_start'],
        denied_tools: [],
        policy: { all_allowed: true, restricted_count: 0 },
      })
      const requestedSnapshot = toolScopeSnapshotForResolvedSurface(requested, {
        subprocessCreationReady: true,
      })
      const { db } = pinnedRunDatabase(
        requestedSnapshot.snapshot,
        {
          sessionType: persistedSessionType,
          sessionSourceEntityType: persistedEntityType,
          sessionSourceEntityId: persistedEntityId,
        },
        undefined,
        requested
      )

      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'get_my_capabilities',
            payload: { include_connectors: false, include_unavailable: true },
            runtime: { sessionId, runId } as any,
          },
          db as any
        )
      )

      expect(result.inventory_index).toMatchObject({
        scope: 'current_run_tool_surface_unknown',
        run_surface_source_type: null,
        available_tool_keys: [],
        unavailable_tool_keys: [],
        legacy_catalog_projection: { status: 'unknown_for_this_run' },
      })
      expect(result.tools.available).toEqual([])
      expect(result.tools.unavailable).toEqual([])
    }
  )

  it.each([
    {
      kind: 'missing',
      tuple: { sessionType: null, sessionSourceEntityType: null },
    },
    {
      kind: 'invalid',
      tuple: { sessionType: 17, sessionSourceEntityType: 'task' },
    },
  ] as const)(
    'keeps a non-Chat pin unknown when the persisted server tuple is $kind',
    async ({ tuple }) => {
      const resolved = toolScopeSnapshotForResolvedSurface('task')
      const { db } = pinnedRunDatabase(resolved.snapshot, tuple as any, undefined, 'task')

      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'get_my_capabilities',
            payload: { include_connectors: false, include_unavailable: true },
            runtime: { sessionId, runId } as any,
          },
          db as any
        )
      )

      expect(result.runtime.tool_surface_probe).toMatchObject({
        status: 'unknown',
        reason: 'current_run_source_binding_invalid',
      })
      expect(result.inventory_index).toMatchObject({
        scope: 'current_run_tool_surface_unknown',
        run_surface_source_type: null,
        available_tool_keys: [],
        unavailable_tool_keys: [],
        legacy_catalog_projection: { status: 'unknown_for_this_run' },
      })
      expect(result.tools.available).toEqual([])
      expect(result.tools.unavailable).toEqual([])
    }
  )

  it('distinguishes unknown current Chat surfaces from an explicitly withheld subprocess', async () => {
    capabilitiesLookup.mockResolvedValue({
      principal: { type: 'agent', id: agentId, hat_id: null },
      allowed_tools: ['helper_run_start'],
      denied_tools: [],
      policy: { all_allowed: true, restricted_count: 0 },
    })
    const withheldSnapshot = toolScopeSnapshotForResolvedSurface('chat', {
      subprocessCreationReady: false,
    }).snapshot
    const visibleSnapshot = toolScopeSnapshotForResolvedSurface('chat', {
      subprocessCreationReady: true,
    }).snapshot

    const cases = [
      {
        kind: 'missing',
        snapshot: null,
        row: {},
        unknownReason: 'chat_run_tool_surface_unavailable',
      },
      {
        kind: 'foreign tenant',
        snapshot: visibleSnapshot,
        row: { tenantId: '99999999-9999-4999-8999-999999999999' },
        unknownReason: 'chat_run_tool_surface_unavailable',
      },
      {
        kind: 'foreign requester',
        snapshot: visibleSnapshot,
        row: { requesterId: '99999999-9999-4999-8999-999999999999' },
        unknownReason: 'chat_run_tool_surface_unavailable',
      },
      {
        kind: 'cancelled or superseded run',
        snapshot: visibleSnapshot,
        row: {
          runFinishedAt: new Date('2026-10-06T17:00:00.000Z'),
          sessionActiveRunId: '99999999-9999-4999-8999-999999999999',
          chatActiveRunId: '99999999-9999-4999-8999-999999999999',
        },
        unknownReason: 'chat_run_tool_surface_unavailable',
      },
      {
        kind: 'invalid snapshot',
        snapshot: { schema: 'unexpected', source_type: 'chat', tools: [], withheld_tools: [] },
        row: {},
        unknownReason: 'chat_run_tool_surface_snapshot_invalid',
      },
      { kind: 'explicitly withheld', snapshot: withheldSnapshot, row: {} },
    ] as const
    for (const testCase of cases) {
      const { db } = pinnedRunDatabase(testCase.snapshot, testCase.row)
      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            userId: requesterId,
            toolName: 'get_my_capabilities',
            payload: { include_connectors: true, include_unavailable: true },
            runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
          },
          db as any
        )
      )
      if (testCase.kind === 'explicitly withheld') {
        expect(result.inventory_index.scope).toBe('pinned_current_chat_run_tool_surface')
        expect(result.inventory_index.available_tool_keys).not.toContain('helper_run_start')
        expect(result.inventory_index.unavailable_tool_keys).toContain('helper_run_start')
        expect(result.tools.unavailable).toContainEqual(
          expect.objectContaining({
            tool_key: 'helper_run_start',
            reason: 'subprocess_creation_unavailable',
          })
        )
      } else {
        expect(result.runtime.tool_surface_probe).toMatchObject({
          status: 'unknown',
          reason: testCase.unknownReason,
        })
        expect(result.inventory_index).toMatchObject({
          scope: 'current_run_tool_surface_unknown',
          tool_surface_probe_status: 'unknown',
          tool_surface_probe_reason: testCase.unknownReason,
          run_surface_source_type: null,
          available_tool_keys: [],
          unavailable_tool_keys: [],
          legacy_catalog_projection: { status: 'unknown_for_this_run' },
        })
        expect(result.tools.available).toEqual([])
        expect(result.tools.unavailable).toEqual([])
        expect(result.connectors.graph_available).toBe(true)
        expect(result.inventory_index.callable_capabilities.map(([id]: string[]) => id)).toContain(
          'moco.invoice.latest_n'
        )
        expect(
          result.inventory_index.unavailable_capabilities.map(([id]: string[]) => id)
        ).toContain('pipedrive.interaction.semantic')
      }
    }

    const { db: incompleteDb } = pinnedRunDatabase(visibleSnapshot)
    const incompleteResult = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
          runtime: { sessionId, runId, chatThreadId } as any,
        },
        incompleteDb as any
      )
    )
    expect(incompleteResult.runtime.tool_surface_probe).toMatchObject({
      status: 'unknown',
      reason: 'chat_run_binding_incomplete',
    })

    const { db } = pinnedRunDatabase(visibleSnapshot, {}, new Error('snapshot read unavailable'))
    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        db as any
      )
    )
    expect(result.schema).toBe('sara.runtime-capability-snapshot.v3')
    expect(result.runtime.tool_surface_probe).toMatchObject({
      status: 'unknown',
      reason: 'chat_run_tool_surface_probe_failed',
    })
    expect(result.inventory_index).toMatchObject({
      scope: 'current_run_tool_surface_unknown',
      tool_surface_probe_status: 'unknown',
      tool_surface_probe_reason: 'chat_run_tool_surface_probe_failed',
      run_surface_source_type: null,
      available_tool_keys: [],
      unavailable_tool_keys: [],
      legacy_catalog_projection: { status: 'unknown_for_this_run' },
    })
    expect(result.tools.available).toEqual([])
    expect(result.tools.unavailable).toEqual([])
    expect(result.connectors.graph_available).toBe(true)
    expect(result.inventory_index.callable_capabilities.map(([id]: string[]) => id)).toContain(
      'moco.invoice.latest_n'
    )
  })

  it('reports the measured effective rollout without inferring a default denial', async () => {
    const signalsManifest = {
      schema: 'sara.toolbroker.model-manifest.v1',
      capabilities: [
        {
          id: 'sara.email_intelligence.signals',
          version: '1.0.0',
          provider: 'sara',
          modes: ['lookup'],
          available: false,
          unavailable_reason: 'No matching runtime capability owner admits this invocation.',
          rollout: {
            managed: false,
            stage: null,
            execution_allowed: true,
            emergency_disabled: false,
            decision_id: null,
          },
        },
      ],
    }
    const snapshot = { marker: 'effective-rollout-source' }
    graphSnapshot.mockResolvedValue({
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-09-27T08:31:00.000Z',
      },
      snapshot,
      manifest: signalsManifest,
      input_versions: {},
    })
    completeGraphManifest.mockReturnValue(signalsManifest)

    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
        },
        {} as any
      )
    )
    const signals = result.semantic_capabilities.unavailable.find(
      (capability: Record<string, unknown>) => capability.id === 'sara.email_intelligence.signals'
    )

    expect(completeGraphManifest).toHaveBeenCalledWith(snapshot)
    expect(signals).toMatchObject({
      available: false,
      unavailable_reason: 'No matching runtime capability owner admits this invocation.',
      rollout: {
        managed: false,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
      },
    })
    expect(signals).not.toHaveProperty('invocation')
    expect(JSON.stringify(signals)).not.toContain('default-denied')
  })

  it('compacts Public Web readiness to the human disclosure without internal probe payload', async () => {
    graphSnapshot.mockResolvedValue({
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-09-08T12:00:00.000Z',
      },
      manifest: {
        schema: 'sara.toolbroker.model-manifest.v1',
        capabilities: [
          {
            id: 'sara.web.research',
            version: '1.0.0',
            provider: 'sara',
            modes: ['search', 'page_read'],
            available: true,
            unavailable_reason: null,
            readiness: {
              probe_id: 'public_web_search_provider_readiness',
              label: 'Public Web Search',
              probe_status: 'undetermined',
              providers: null,
              decision: 'available_unverified',
              raw_exception: 'credential key=raw-secret provider=brave',
            },
          },
        ],
        errors: [],
      },
      input_versions: {},
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'get_my_capabilities',
        payload: { include_connectors: true, include_unavailable: true },
      },
      {} as any
    )
    const result = JSON.parse(raw)
    const publicWeb = result.semantic_capabilities.callable.find(
      (capability: Record<string, unknown>) => capability.id === 'sara.web.research'
    )

    expect(publicWeb.readiness).toEqual({
      label: 'Public Web Search',
      probe_status: 'undetermined',
      decision: 'available_unverified',
    })
    expect(JSON.stringify(publicWeb.readiness)).not.toMatch(
      /public_web_search_provider_readiness|raw-secret|credential|brave|provider|connected_system_read/i
    )
  })

  it('carries all three coverage measurement states without raw loader details', async () => {
    graphSnapshot.mockResolvedValue({
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-09-09T00:00:00.000Z',
      },
      manifest: {
        schema: 'sara.toolbroker.model-manifest.v1',
        capabilities: ['measured', 'partial', 'undetermined'].map((measurementStatus) => ({
          id: `coverage.${measurementStatus}`,
          version: '1.0.0',
          provider: 'sara',
          modes: ['search'],
          available: measurementStatus !== 'undetermined',
          unavailable_reason:
            measurementStatus === 'undetermined' ? 'Coverage could not be determined.' : null,
          coverage: {
            measurement_status: measurementStatus,
            message_count: measurementStatus === 'undetermined' ? null : 0,
            raw_exception: 'database password and prepared_object_signal',
          },
        })),
        errors: [],
      },
      input_versions: {},
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'get_my_capabilities',
        payload: { include_connectors: true, include_unavailable: true },
      },
      {} as any
    )
    const result = JSON.parse(raw)
    const disclosed = [
      ...result.semantic_capabilities.callable,
      ...result.semantic_capabilities.unavailable,
    ]

    for (const measurementStatus of ['measured', 'partial', 'undetermined']) {
      expect(
        disclosed.find(
          (capability: Record<string, unknown>) => capability.id === `coverage.${measurementStatus}`
        )
      ).toMatchObject({ coverage: { measurement_status: measurementStatus } })
    }
    expect(JSON.stringify(disclosed)).not.toMatch(
      /database password|prepared_object_signal|raw_exception/i
    )
  })

  it('does not report signature verification when M10 readiness is false', async () => {
    capabilitiesLookup.mockResolvedValue({
      principal: { type: 'agent', id: agentId, hat_id: null },
      allowed_tools: ['signature_status_verification'],
      denied_tools: [],
      policy: { all_allowed: true, restricted_count: 0 },
    })
    caseResearchReadiness.mockResolvedValue({
      feature_enabled: false,
      workplanner_enabled: false,
      dossier_enabled: false,
      schema_ready: true,
      ready: false,
      unavailable_reason: 'Case research is disabled.',
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'get_my_capabilities',
        payload: { include_connectors: false, include_unavailable: true },
      },
      {} as any
    )
    const result = JSON.parse(raw)

    expect(result.connectors).toMatchObject({
      requested: false,
      graph_available: false,
      detail_source: null,
    })

    expect(result.inventory_index).toMatchObject({
      scope: 'current_run_tool_surface_unknown',
      available_tool_keys: [],
      unavailable_tool_keys: [],
      legacy_catalog_projection: { status: 'unknown_for_this_run' },
    })
    expect(result.tools.available).toEqual([])
    expect(result.tools.unavailable).toEqual([])
    expect(
      expandProjectedUnavailableGroups(
        result.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      )
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool_key: 'signature_status_verification',
          reason: 'runtime_capability_unavailable',
        }),
      ])
    )
  })

  it('keeps a ready Broker in the separate catalog projection when connector readiness is false', async () => {
    brokerReadiness.mockResolvedValue({
      feature_enabled: true,
      schema_ready: false,
      ready: false,
    })

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'get_my_capabilities',
        payload: { include_connectors: true, include_unavailable: true },
      },
      {} as any
    )
    const result = JSON.parse(raw)

    expect(result.inventory_index).toMatchObject({
      scope: 'current_run_tool_surface_unknown',
      available_tool_keys: [],
      unavailable_tool_keys: [],
      legacy_catalog_projection: { status: 'unknown_for_this_run' },
    })
    expect(result.tools.available).toEqual([])
    expect(result.tools.unavailable).toEqual([])
    expect(
      result.inventory_index.legacy_catalog_projection.projected_available_tool_keys
    ).toContain('connected_system_read')
    expect(
      expandProjectedUnavailableGroups(
        result.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      )
    ).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ tool_key: 'connected_system_read' })])
    )
    expect(result.connectors).toMatchObject({ runtime_enabled: false })
  })

  it('preserves a valid run pin when connector readiness probing throws', async () => {
    brokerReadiness.mockRejectedValue(new Error('private connector storage detail'))
    const resolvedChat = toolScopeSnapshotForResolvedSurface('chat', {
      toolBrokerConnectorReadsReady: true,
    })
    const { db } = pinnedRunDatabase(resolvedChat.snapshot)

    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        db as any
      )
    )

    expect(result.error_code).toBeUndefined()
    expect(result.inventory_index).toMatchObject({
      scope: 'pinned_current_chat_run_tool_surface',
      run_surface_source_type: 'chat',
      available_tool_keys: sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create')),
      unavailable_tool_keys: sortedToolNames(
        resolvedChat.surface.gatedTools.map((tool) => tool.tool)
      ),
    })
    expect(result.tools.available.map((tool: any) => tool.key)).toEqual(
      sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create'))
    )
    expect(result.tool_broker_readiness).toMatchObject({
      probe_status: 'undetermined',
      schema_ready: null,
      ready: null,
      probe_error: 'Tool Broker connector schema readiness could not be determined.',
    })
    expect(result.connectors.runtime_enabled).toBeNull()
    expect(result.inventory_index).toMatchObject({
      semantic_tool_broker_runtime_readiness: 'unknown',
      semantic_capability_status_basis: 'immutable_graph_qualification_runtime_unknown',
    })
    expect(result.semantic_capabilities).toMatchObject({
      semantic_tool_broker_runtime_readiness: 'unknown',
      semantic_capability_status_basis: 'immutable_graph_qualification_runtime_unknown',
    })
    expect(JSON.stringify(result)).not.toContain('private connector storage detail')
    expect(result.inventory_index.unavailable_tool_keys).not.toContain('connected_system_read')
  })

  it('keeps the typed workspace door callable when connector readiness is false', async () => {
    brokerReadiness.mockResolvedValue({
      feature_enabled: true,
      schema_ready: false,
      ready: false,
    })
    graphSnapshot.mockResolvedValue({
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-07-10T12:00:00.000Z',
      },
      manifest: {
        schema: 'sara.toolbroker.model-manifest.v1',
        capabilities: [
          {
            id: 'workspace.read',
            version: '2.0.0',
            tool: 'workspace_read',
            available: true,
            unavailable_reason: null,
          },
          {
            id: 'pipedrive.interaction.semantic',
            version: '1.0.0',
            available: true,
            unavailable_reason: null,
          },
        ],
      },
      input_versions: {},
    })

    const result = JSON.parse(
      (await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
        },
        {} as any
      )) as string
    )

    // Connector readiness does not gate the internal execution branch, so reporting the workspace
    // door as unavailable here would be the same class of false claim this gate exists to remove.
    expect(result.semantic_capabilities.callable).toEqual([
      expect.objectContaining({ id: 'workspace.read', available: true }),
    ])
    expect(result.semantic_capabilities.unavailable).toEqual([
      expect.objectContaining({
        id: 'pipedrive.interaction.semantic',
        available: false,
        unavailable_reason: 'Semantic connector reads are disabled in this runtime.',
      }),
    ])
  })

  it('keeps the Broker in the separate catalog projection while reporting graph startup failure', async () => {
    graphSnapshot.mockRejectedValue(new Error('Graph storage unavailable.'))

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'get_my_capabilities',
        payload: { include_connectors: true, include_unavailable: true },
      },
      {} as any
    )
    const result = JSON.parse(raw)

    expect(result.inventory_index).toMatchObject({
      scope: 'current_run_tool_surface_unknown',
      available_tool_keys: [],
      unavailable_tool_keys: [],
      legacy_catalog_projection: { status: 'unknown_for_this_run' },
    })
    expect(result.tools.available).toEqual([])
    expect(result.tools.unavailable).toEqual([])
    expect(
      result.inventory_index.legacy_catalog_projection.projected_available_tool_keys
    ).toContain('connected_system_read')
    expect(
      expandProjectedUnavailableGroups(
        result.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      )
    ).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ tool_key: 'connected_system_read' })])
    )
    expect(result.connectors).toMatchObject({
      available: false,
      graph_available: false,
      detail_source: null,
      snapshot_ref: null,
      unavailable_reason: expect.stringContaining('could not be loaded'),
    })
  })

  it.each(['failed', 'not_requested'] as const)(
    'labels %s graph inventory unknown without converting unmeasured counts to zero',
    async (state) => {
      graphSnapshot.mockRejectedValue(new Error('private graph storage detail'))
      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'get_my_capabilities',
            payload: { include_connectors: state !== 'not_requested' },
          },
          {} as any
        )
      )
      expect(result.semantic_capabilities).toMatchObject({
        inventory_status: 'unknown',
        callable: [],
        unavailable: [],
        omitted_count: null,
      })
      expect(result.connectors).toMatchObject({
        inventory_status: 'unknown',
        capability_count: null,
        available_capability_count: null,
      })
      if (state === 'not_requested') expect(graphSnapshot).not.toHaveBeenCalled()
      expect(JSON.stringify(result)).not.toContain('private graph storage detail')
    }
  )

  it.each([null, {}, { capabilities: null }])(
    'does not treat an unmeasured inventory as a complete empty graph',
    async (manifest) => {
      graphSnapshot.mockResolvedValue({ reference: null, manifest })
      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'get_my_capabilities',
            payload: {},
          },
          {} as any
        )
      )
      expect(result.semantic_capabilities).toMatchObject({
        inventory_status: 'unknown',
        omitted_count: null,
      })
      expect(result.connectors).toMatchObject({
        inventory_status: 'unknown',
        capability_count: null,
        available_capability_count: null,
      })
    }
  )

  it('distinguishes a measured empty inventory from unknown inventory', async () => {
    graphSnapshot.mockResolvedValue({ reference: null, manifest: { capabilities: [] } })
    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'get_my_capabilities',
          payload: {},
        },
        {} as any
      )
    )
    expect(result.semantic_capabilities).toMatchObject({
      inventory_status: 'complete',
      omitted_count: 0,
    })
    expect(result.connectors).toMatchObject({ inventory_status: 'complete', capability_count: 0 })
  })

  it.each([true, false])(
    'retains named graph omissions with manifest_truncated=%s while disclosing partial inventory',
    async (manifestTruncated) => {
      graphSnapshot.mockResolvedValue({
        reference: null,
        manifest: {
          capabilities: [],
          manifest_truncated: manifestTruncated,
          omitted_capability_count: 2,
          omitted_capability_ids: ['example.hidden'],
          omitted_capability_ids_truncated: false,
          capability_disclosure: {
            named_only_capability_ids: ['example.named-only'],
            how_to_request: 'connected_system_operations_list(user_intent=...)',
          },
        },
      })
      const result = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'get_my_capabilities',
            payload: {},
          },
          {} as any
        )
      )
      expect(result.semantic_capabilities).toMatchObject({
        inventory_status: 'partial',
        omitted_count: 2,
        named_only_capability_ids: ['example.named-only'],
        how_to_request: 'connected_system_operations_list(user_intent=...)',
        omitted_capability_ids: ['example.hidden'],
        omitted_capability_ids_truncated: false,
      })
      expect(result.inventory_index.inventory_status).toBe('partial')
    }
  )

  it.each(['native_withheld', 'legacy_projection'] as const)(
    'bounds the oversized model snapshot while preserving decisive call shapes (%s)',
    async (inventoryPole) => {
      const semanticCapabilities = [
        ['sara.document.retrieval', ['latest', 'search'], true, null],
        ['sara.task.retrieval', ['latest', 'search'], true, null],
        ['sara.web.research', ['search'], true, null],
        ['atomic-context.read', ['read'], false, 'default_denied'],
      ].map(([id, modes, available, unavailableReason]) => ({
        id,
        version: '1.0.0',
        provider: 'tool-broker',
        resource: { resource_key: String(id).split('.')[1] },
        modes,
        source_modes: ['live'],
        available,
        unavailable_reason: unavailableReason,
        purpose: 'x'.repeat(4_000),
        policy: { redundant_admin_detail: 'x'.repeat(4_000) },
      }))
      const oversizedManifest = {
        schema: 'sara.toolbroker.model-manifest.v1',
        capabilities: semanticCapabilities,
        connector_admin_details: 'x'.repeat(20_000),
        policy: 'x'.repeat(20_000),
      }
      expect(Buffer.byteLength(JSON.stringify(oversizedManifest), 'utf8')).toBeGreaterThan(45_846)
      graphSnapshot.mockResolvedValue({
        reference: {
          id: '33333333-3333-4333-8333-333333333333',
          schema: 'sara.toolbroker.capability-graph.v1',
          graph_hash: 'a'.repeat(64),
          manifest_hash: 'b'.repeat(64),
          source_fingerprint: 'c'.repeat(64),
          generated_at: '2026-07-10T12:00:00.000Z',
        },
        manifest: oversizedManifest,
        input_versions: {},
      })
      const deniedCatalogFixture = Array.from({ length: 117 }, (_, index) => ({
        tool_key: `denied_tool_${String(index).padStart(3, '0')}`,
        reason: index % 2 === 0 ? 'default_denied' : 'policy_denied',
      }))
      capabilitiesLookup.mockResolvedValue({
        principal: { type: 'agent', id: agentId, hat_id: null },
        allowed_tools: ['email_message_search'],
        denied_tools: deniedCatalogFixture,
        policy: { redundant_admin_detail: 'x'.repeat(10_000) },
      })
      const resolvedChat = toolScopeSnapshotForResolvedSurface('chat')
      const withheldCatalogFixture = deniedCatalogFixture.map((tool) => ({
        name: tool.tool_key,
        status: 'withheld',
        reason: tool.reason,
      }))
      const pinnedSnapshot =
        inventoryPole === 'native_withheld'
          ? {
              ...resolvedChat.snapshot,
              withheld_tools: [...resolvedChat.snapshot.withheld_tools, ...withheldCatalogFixture],
            }
          : resolvedChat.snapshot
      const nativeUnavailableNames = sortedToolNames(
        inventoryPole === 'native_withheld'
          ? [
              ...resolvedChat.surface.gatedTools.map((tool) => tool.tool),
              ...deniedCatalogFixture.map((tool) => tool.tool_key),
            ]
          : resolvedChat.surface.gatedTools.map((tool) => tool.tool)
      )
      const { db: pinnedDb } = pinnedRunDatabase(pinnedSnapshot)

      const pages: any[] = []
      let cursor: string | undefined
      do {
        const raw = await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            userId: requesterId,
            toolName: 'get_my_capabilities',
            payload: {
              include_connectors: true,
              include_unavailable: true,
              include_schemas: true,
              ...(cursor ? { cursor } : {}),
            },
            runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
          },
          pinnedDb as any
        )
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(
          MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES
        )
        const page = JSON.parse(raw)
        expect(page.error_code, JSON.stringify(page)).toBeUndefined()
        expect(page).toHaveProperty('pagination')
        pages.push(page)
        cursor = page.pagination.next_cursor ?? undefined
      } while (cursor)

      expect(pages.length).toBeGreaterThan(1)
      expect(pages[0].pagination).toMatchObject({
        has_more: true,
        next_cursor: expect.stringMatching(/^cm1\./),
        instruction: expect.stringContaining('Continue via pagination.next_cursor verbatim'),
        request_options: {
          include_connectors: true,
          include_unavailable: true,
          include_schemas: true,
        },
        byte_limit: MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES,
      })
      expect(pages.at(-1).pagination).toMatchObject({
        has_more: false,
        next_cursor: null,
        instruction: null,
      })
      expect(pages[0].connectors).not.toHaveProperty('capabilities')
      expect(pages[0]).not.toHaveProperty('policy')
      if (inventoryPole === 'native_withheld') {
        expect(pages[0].tools).toMatchObject({
          unavailable_total_count: 117,
          unavailable_reason_counts: { default_denied: 59, policy_denied: 58 },
        })
      } else {
        expect(pages[0].tools.unavailable_total_count).toBe(nativeUnavailableNames.length)
      }
      expect(pages[0].inventory_index).toMatchObject({
        scope: 'pinned_current_chat_run_tool_surface',
        run_surface_source_type: 'chat',
        available_tool_keys: sortedToolNames(resolvedChat.surface.tools.map((tool) => tool.name).filter(name => name !== 'crm_contact_create')),
        unavailable_tool_keys: nativeUnavailableNames,
        instruction: expect.stringContaining('See pagination.instruction'),
      })
      const projectedLegacyGroups =
        pages[0].inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      const projectedLegacyUnavailable = expandProjectedUnavailableGroups(projectedLegacyGroups)
      expect(projectedLegacyGroups.every((group: any) => group.tool_keys.length > 0)).toBe(true)
      expect(pages[0].inventory_index.legacy_catalog_projection.status).toBe(
        'not_callable_in_this_run'
      )
      if (inventoryPole === 'native_withheld') {
        expect(
          projectedLegacyUnavailable.some((projected: any) =>
            deniedCatalogFixture.some((denied) => denied.tool_key === projected.tool_key)
          )
        ).toBe(false)
      } else {
        const deniedKeys = new Set(deniedCatalogFixture.map((tool) => tool.tool_key))
        const projectedDeniedFixture = projectedLegacyUnavailable
          .filter((tool: any) => deniedKeys.has(tool.tool_key))
          .sort((left: any, right: any) => left.tool_key.localeCompare(right.tool_key))
        expect(projectedDeniedFixture).toEqual(
          [...deniedCatalogFixture].sort((left, right) =>
            left.tool_key.localeCompare(right.tool_key)
          )
        )
        expect(
          projectedLegacyUnavailable.filter((tool: any) => tool.reason === 'default_denied')
        ).toHaveLength(59)
        expect(
          projectedLegacyUnavailable.filter((tool: any) => tool.reason === 'policy_denied')
        ).toHaveLength(58)
      }
      for (const key of ['available_tool_keys', 'unavailable_tool_keys']) {
        const names = pages[0].inventory_index[key]
        expect(names).toEqual([...names].sort())
      }
      for (const key of ['callable_capabilities', 'unavailable_capabilities']) {
        const tuples = pages[0].inventory_index[key]
        expect(tuples).toEqual(
          [...tuples].sort((left, right) =>
            left[0] < right[0]
              ? -1
              : left[0] > right[0]
                ? 1
                : left[1] < right[1]
                  ? -1
                  : left[1] > right[1]
                    ? 1
                    : 0
          )
        )
      }
      expect(pages[0].tools.unavailable_page_count).toBeLessThan(nativeUnavailableNames.length + 1)
      const disclosedAvailable = pages.flatMap((page) => page.tools.available)
      const schemaFragments = pages.flatMap((page) => page.tools.input_schema_fragments)
      expect(schemaFragments.length).toBeGreaterThan(0)
      for (const tool of disclosedAvailable.filter((item: any) => item.input_schema_delivery)) {
        expect(tool).not.toHaveProperty('input_schema')
        expect(tool.input_schema_delivery).toMatchObject({
          mode: 'paged_json_text',
          encoding: 'utf8-json-text',
          instruction: expect.stringContaining('JSON.parse'),
        })
        const toolFragments = schemaFragments
          .filter((fragment: any) => fragment.tool_key === tool.key)
          .sort((left: any, right: any) => left.fragment_index - right.fragment_index)
        expect(toolFragments).toHaveLength(tool.input_schema_delivery.fragment_count)
        expect(toolFragments.map((fragment: any) => fragment.fragment_index)).toEqual(
          Array.from({ length: toolFragments.length }, (_, index) => index)
        )
        expect(() =>
          JSON.parse(toolFragments.map((fragment: any) => fragment.json_text).join(''))
        ).not.toThrow()
      }
      const disclosedUnavailable = pages.flatMap((page) => page.tools.unavailable)
      expect(sortedToolNames(disclosedUnavailable.map((item: any) => item.tool_key))).toEqual(
        nativeUnavailableNames
      )
      const semantic = pages.flatMap((page) => [
        ...page.semantic_capabilities.callable,
        ...page.semantic_capabilities.unavailable,
      ])
      for (const id of [
        'sara.document.retrieval',
        'sara.task.retrieval',
        'sara.web.research',
        'atomic-context.read',
      ]) {
        expect(semantic).toEqual(expect.arrayContaining([expect.objectContaining({ id })]))
      }
      const callable = semantic.filter((item: any) => item.available)
      for (const item of callable) {
        expect(item.invocation).toMatchObject({
          tool: 'connected_system_read',
          capability_id: item.id,
          capability_version: '1.0.0',
        })
      }
      const denied = semantic.find((item: any) => item.id === 'atomic-context.read')
      expect(denied).toMatchObject({
        available: false,
        unavailable_reason: 'default_denied',
      })
      expect(denied).not.toHaveProperty('invocation')
    }
  )

  it('pages the complete snapshot projection and refuses replay outside its exact scope', async () => {
    const completeCapabilities = Array.from({ length: 180 }, (_, index) => ({
      id: `provider.capability.${String(index).padStart(3, '0')}`,
      version: '1.0.0',
      provider: 'provider',
      resource: { resource_key: `resource_${index}` },
      modes: ['search'],
      source_modes: ['live'],
      available: index % 3 !== 0,
      unavailable_reason: index % 3 === 0 ? 'Not admitted.' : null,
    }))
    const snapshot = { marker: 'complete-snapshot-source' }
    const resolved = {
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-09-27T08:00:00.000Z',
      },
      snapshot,
      manifest: {
        schema: 'sara.toolbroker.model-manifest.v1',
        capabilities: completeCapabilities.slice(0, 5),
        omitted_capability_count: completeCapabilities.length - 5,
        manifest_truncated: true,
      },
      input_versions: {},
    }
    graphSnapshot.mockResolvedValue(resolved)
    completeGraphManifest.mockReturnValue({
      schema: 'sara.toolbroker.model-manifest.v1',
      capabilities: completeCapabilities,
      internal_capabilities: [],
      omitted_capability_count: 0,
      manifest_truncated: false,
    })
    const resolvedChat = toolScopeSnapshotForResolvedSurface('chat')
    const { db: pinnedDb } = pinnedRunDatabase(resolvedChat.snapshot)

    const first = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        pinnedDb as any
      )
    )
    expect(completeGraphManifest).toHaveBeenCalledWith(snapshot)
    expect(first.error_code, JSON.stringify(first)).toBeUndefined()
    expect(first.pagination).toMatchObject({
      has_more: true,
      next_cursor: expect.stringMatching(/^cm1\./),
    })
    expect(first.inventory_index).toMatchObject({
      inventory_status: 'complete',
      callable_capabilities: expect.arrayContaining([['provider.capability.179', '1.0.0']]),
      unavailable_capabilities: expect.arrayContaining([['provider.capability.000', '1.0.0']]),
    })
    expect(
      first.inventory_index.callable_capabilities.length +
        first.inventory_index.unavailable_capabilities.length
    ).toBe(completeCapabilities.length)
    expect(first.semantic_capabilities.page_count).toBeLessThan(completeCapabilities.length)

    const allIds: string[] = []
    let page = first
    for (;;) {
      allIds.push(
        ...page.semantic_capabilities.callable.map((item: any) => item.id),
        ...page.semantic_capabilities.unavailable.map((item: any) => item.id)
      )
      if (!page.pagination.next_cursor) break
      page = JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            userId: requesterId,
            toolName: 'get_my_capabilities',
            payload: {
              include_connectors: true,
              include_unavailable: true,
              cursor: page.pagination.next_cursor,
            },
            runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
          },
          pinnedDb as any
        )
      )
    }
    expect(allIds).toHaveLength(completeCapabilities.length)
    expect(new Set(allIds).size).toBe(completeCapabilities.length)
    expect(allIds).toContain('provider.capability.179')

    const cursor = first.pagination.next_cursor as string
    const replacement = cursor.endsWith('A') ? 'B' : 'A'
    const tampered = `${cursor.slice(0, -1)}${replacement}`
    const refused = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true, cursor: tampered },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        pinnedDb as any
      )
    )
    expect(refused).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      detected: { field: 'cursor' },
      recovery: { strategy: 'restart_get_my_capabilities_without_cursor' },
    })

    const wrongTenant = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true, cursor },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        pinnedDb as any
      )
    )
    expect(wrongTenant).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })

    capabilitiesLookup.mockResolvedValueOnce({
      principal: { type: 'agent', id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', hat_id: null },
      allowed_tools: ['email_message_search'],
      denied_tools: [{ tool_key: 'task_create', reason: 'policy_denied' }],
      policy: { all_allowed: true, restricted_count: 0 },
    })
    const wrongPrincipal = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          userId: requesterId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true, cursor },
          runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
        },
        pinnedDb as any
      )
    )
    expect(wrongPrincipal).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })

    graphSnapshot.mockResolvedValueOnce({
      ...resolved,
      reference: { ...resolved.reference, id: '44444444-4444-4444-8444-444444444444' },
    })
    const wrongSnapshot = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: true, include_unavailable: true, cursor },
        },
        {} as any
      )
    )
    expect(wrongSnapshot).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
  })

  it('fails visibly instead of skipping an unpageable semantic inventory entry', async () => {
    graphSnapshot.mockResolvedValue({
      reference: {
        id: '33333333-3333-4333-8333-333333333333',
        schema: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
        source_fingerprint: 'c'.repeat(64),
        generated_at: '2026-09-27T08:00:00.000Z',
      },
      manifest: {
        schema: 'sara.toolbroker.model-manifest.v1',
        capabilities: [
          {
            id: 'provider.unpageable',
            version: '1.0.0',
            provider: 'provider',
            resource: { resource_key: 'x'.repeat(MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES * 2) },
            modes: ['search'],
            available: true,
          },
        ],
      },
      input_versions: {},
    })

    let cursor: string | undefined
    let terminal: any = null
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      const raw = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'get_my_capabilities',
          payload: {
            include_connectors: true,
            include_unavailable: true,
            ...(cursor ? { cursor } : {}),
          },
        },
        {} as any
      )
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(
        MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES
      )
      terminal = JSON.parse(raw)
      if (terminal.error_code) break
      cursor = terminal.pagination.next_cursor ?? undefined
      if (!cursor) break
    }

    expect(terminal).toMatchObject({
      schema: 'sara.runtime-capability-snapshot-error.v1',
      error_code: 'CAPABILITY_INVENTORY_ENTRY_EXCEEDS_PAGE_BUDGET',
      message: expect.stringContaining('No entry was omitted'),
      recovery: { strategy: 'report_capability_inventory_contract_error' },
    })
  })

  /*
   * PPW-101-T02 — rename-policy. Stored allowances flow through the PPW-101 compatibility
   * boundary (tools/legacy-tool-names.ts) BEFORE the gate/deny handling at capabilityTools.ts
   * :560-580. Explicit deny in this system means "absent from the allowed set" (resolveTools
   * :637-691) or an envelope deny (subprocess/delegation policy — normalized there); the
   * deny-precedence regressions live in delegation.test.ts / subprocess/policy.test.ts.
   * Precedent for promoted-id + compatibility-alias semantics: atomicContextTools.ts:36-54.
   */
  // PPW-101-SED-EXEMPT begin (legacy vocabulary on purpose)
  describe('PPW-101-T02 stored task-result grants survive the rename without rights gain', () => {
    interface CapabilitySnapshot {
      tools: {
        available: Array<{ key: string; write: boolean | null }>
        unavailable: Array<{ tool_key: string }>
      }
      inventory_index: {
        scope: string
        legacy_catalog_projection: {
          status: string
          projected_available_tool_keys: string[]
          projected_unavailable_reason_groups: Array<{
            reason: string | null
            tool_keys: string[]
          }>
        }
      }
    }

    function readSnapshot(raw: string): CapabilitySnapshot {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || !('tools' in parsed)) {
        throw new Error('capability snapshot shape missing')
      }
      return parsed as CapabilitySnapshot // in-process mock of the lookup; shape asserted right after
    }

    function grantSnapshot(allowed: readonly string[]): Promise<CapabilitySnapshot> {
      capabilitiesLookup.mockResolvedValue({
        principal: { type: 'agent', id: agentId, hat_id: null },
        allowed_tools: allowed,
        denied_tools: [],
        policy: { all_allowed: false, restricted_count: 0 },
      })
      const noExecutorDb = {} as unknown as Parameters<typeof executeCanonicalAgentTool>[1]
      return executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'get_my_capabilities',
          payload: { include_connectors: false, include_unavailable: true },
        },
        noExecutorDb
      ).then(readSnapshot)
    }

    const countTaskResult = (keys: string[]): number =>
      keys.filter((key) =>
        [
          'task_result_create',
          'task_result_update',
          'task_result_finalize',
          'workspace_artifact_create',
          'workspace_artifact_update',
          'workspace_artifact_finalize',
        ].includes(key)
      ).length

    it('projects a stored legacy allowance onto exactly one renamed tool, never two', async () => {
      const keys = grant1Keys(await grantSnapshot(['workspace_artifact_create']))
      expect(countTaskResult(keys)).toBe(1)
      expect(keys).toContain('task_result_create')
      expect(keys).not.toContain('workspace_artifact_create')
      const result = await grantSnapshot(['workspace_artifact_create'])
      expect(result.inventory_index).toMatchObject({
        scope: 'current_run_tool_surface_unknown',
        legacy_catalog_projection: { status: 'unknown_for_this_run' },
      })
      expect(result.tools.available).toEqual([])
    })

    it('keeps the legacy and the renamed stored grant projection-identical', async () => {
      const legacy = await grantSnapshot(['workspace_artifact_create'])
      const renamed = await grantSnapshot(['task_result_create'])
      expect(grant1Keys(legacy)).toEqual(grant1Keys(renamed))
      expect(
        legacy.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      ).toEqual(
        renamed.inventory_index.legacy_catalog_projection.projected_unavailable_reason_groups
      )
    })

    it('never doubles the right when both variants are stored as allowed', async () => {
      const keys = grant1Keys(
        await grantSnapshot(['workspace_artifact_create', 'task_result_create'])
      )
      expect(countTaskResult(keys)).toBe(1)
    })

    function grant1Keys(result: CapabilitySnapshot): string[] {
      return result.inventory_index.legacy_catalog_projection.projected_available_tool_keys
    }
  })
  // PPW-101-SED-EXEMPT end

  it.each(['workspace_read', 'connected_system_read'])('loads the complete selected two-rail contract %s before unrelated inventory ends', async selected => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const snapshot = { ...resolved.snapshot, chat_tool_surface: 'two_rail',
      model_requested_native_schema_names: ['get_my_capabilities', 'chat_message_create'] }
    const { db } = pinnedRunDatabase(snapshot)
    const metadataOnly = JSON.parse(await executeCanonicalAgentTool({
      toolName: 'get_my_capabilities', tenantId, agentId, userId: requesterId,
      payload: { include_schemas: false, include_connectors: false, tool_names: [selected] },
      runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
    }, db as any))
    expect(metadataOnly.native_schema_activation.accepted_tool_names).toEqual([])
    const pages: any[] = []
    const seen = new Set<string>()
    const check = async (loaded: string[], offered = true) => {
      const { db: dispatchDb } = pinnedRunDatabase({ ...snapshot,
        tools: offered ? snapshot.tools : snapshot.tools.filter(tool => tool.name !== selected),
        model_requested_native_schema_names: loaded })
      return getCanonicalAgentToolDispatchRefusal({ db: dispatchDb as any, input: {
        tenantId, agentId, userId: requesterId, toolName: selected, payload: {},
        runtime: { sessionId, runId, chatThreadId, chatTurnId },
      } as any })
    }
    let cursor: string | undefined
    do {
      const payload = { include_schemas: true, include_connectors: false, tool_names: [selected], ...(cursor ? { cursor } : {}) }
      const raw = await executeCanonicalAgentTool({ toolName: 'get_my_capabilities', tenantId, agentId,
        userId: requesterId, payload, runtime: { sessionId, runId, chatThreadId, chatTurnId } as any }, db as any)
      const page = JSON.parse(raw)
      expect(page.error_code).toBeUndefined()
      expect(page.native_schema_activation.delivery).toBe('complete_schema_data_in_response_pages')
      expect(pages.length).toBeLessThan(100)
      pages.push(page)
      const fragments = pages.flatMap(p => p.tools.input_schema_fragments)
        .filter(f => f.tool_key === selected).sort((a, b) => a.fragment_index - b.fragment_index)
      const loaded = page.native_schema_activation.accepted_tool_names
      if (!loaded.length) {
        expect(JSON.parse((await check(loaded))!).detected.reason).toBe('native_schema_not_loaded')
      } else {
        const definition = canonicalAgentNativeToolDefinitions.find(tool => tool.name === selected)!
        expect(loaded).toEqual([selected])
        expect(fragments).toHaveLength(fragments[0].fragment_count)
        expect(JSON.parse(fragments.map(f => f.json_text).join(''))).toEqual(definition.inputSchema)
        expect(completeToolDescription(pages, selected)).toBe(definition.description)
        const projected = projectChatToolSchemas({ authorizedTools: resolved.surface.tools,
          deliveredTools: fixedChatToolSchemas({ surface: 'two_rail' }), persistedNames: [], runId, sessionId,
          trustedResults: [{ role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'get_my_capabilities',
            status: 'success', payload, result: raw }) } as any] })
        expect(projected.requestedNames).toContain(selected)
        expect(await check(projected.requestedNames)).toBeNull()
        expect(JSON.parse((await check(projected.requestedNames, false))!).detected.reason)
          .toBe('tool_not_offered_in_current_run')
        expect(page.pagination.has_more).toBe(true)
        expect(typeof page.pagination.next_cursor).toBe('string')
        break
      }
      cursor = page.pagination.next_cursor ?? undefined
      if (cursor) { expect(seen.has(cursor)).toBe(false); seen.add(cursor) }
    } while (cursor)
    expect(pages.at(-1).native_schema_activation.accepted_tool_names).toEqual([selected])
  })

  it('loads only after all selected descriptions and schemas, retaining every inventory page within the live envelope', async () => {
    const resolved = toolScopeSnapshotForResolvedSurface('chat')
    const { db } = pinnedRunDatabase({ ...resolved.snapshot, chat_tool_surface: 'two_rail',
      model_requested_native_schema_names: ['get_my_capabilities', 'chat_message_create'] })
    const names = ['knowledge_remember', 'connected_system_read', 'web_browse']
    const call = async (cursor?: string) => executeCanonicalAgentTool({
      toolName: 'get_my_capabilities', tenantId, agentId, userId: requesterId,
      payload: { include_schemas: true, tool_names: names, ...(cursor ? { cursor } : {}) },
      runtime: { sessionId, runId, chatThreadId, chatTurnId } as any,
    }, db as any)
    const initial = JSON.parse(await call())
    expect(initial.error_code).toBeUndefined()
    // Owner run8edd3534 had a13825-byte envelope before its7321-byte broker metadata.
    // Match that measured envelope without embedding owner identities or live cursors.
    const empty = { ...initial,
      tools: { ...initial.tools, available: [], description_fragments: [], input_schema_fragments: [], unavailable: [],
        available_page_count: 0, description_fragment_page_count: 0, input_schema_fragment_page_count: 0,
        unavailable_page_count: 0 },
      semantic_capabilities: { ...initial.semantic_capabilities, callable: [], unavailable: [], page_count: 0 },
      pagination: { ...initial.pagination, item_count: 0 },
    }
    const snapshot = selfAwarenessSnapshot.getMockImplementation()!
    const padding = Math.max(0, 13_825 - Buffer.byteLength(JSON.stringify(empty), 'utf8'))
    selfAwarenessSnapshot.mockImplementation(async input => {
      const value = await snapshot(input)
      return { ...value, diagnostic_only: [...value.diagnostic_only, { detail: 'x'.repeat(padding) }] }
    })
    const pages: any[] = []
    let cursor: string | undefined
    do {
      const raw = await call(cursor)
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_MODEL_CAPABILITY_SNAPSHOT_BYTES)
      const page = JSON.parse(raw)
      expect(page.error_code).toBeUndefined()
      expect(pages.length).toBeLessThan(100)
      pages.push(page)
      if (page.native_schema_activation.accepted_tool_names.length) {
        for (const name of names) {
          const definition = canonicalAgentNativeToolDefinitions.find(tool => tool.name === name)!
          const fragments = pages.flatMap(p => p.tools.input_schema_fragments)
            .filter(fragment => fragment.tool_key === name).sort((a, b) => a.fragment_index - b.fragment_index)
          expect(fragments).toHaveLength(fragments[0].fragment_count)
          expect(JSON.parse(fragments.map(f => f.json_text).join(''))).toEqual(definition.inputSchema)
          expect(completeToolDescription(pages, name)).toBe(definition.description)
        }
      }
      cursor = page.pagination.next_cursor ?? undefined
    } while (cursor)
    expect(pages.some(page => page.pagination.has_more && page.native_schema_activation.accepted_tool_names.length)).toBe(true)
    expect(pages.at(-1).native_schema_activation.accepted_tool_names).toEqual(sortedToolNames(names))
    for (const name of names) {
      const definition = canonicalAgentNativeToolDefinitions.find(tool => tool.name === name)!
      expect(completeToolDescription(pages, name)).toBe(definition.description)
      const fragments = pages.flatMap(page => page.tools.input_schema_fragments)
        .filter(fragment => fragment.tool_key === name)
        .sort((left, right) => left.fragment_index - right.fragment_index)
      expect(fragments).toHaveLength(fragments[0].fragment_count)
      expect(JSON.parse(fragments.map(fragment => fragment.json_text).join(''))).toEqual(definition.inputSchema)
    }
    expect(pages.flatMap(page => page.tools.description_fragments)
      .some(fragment => fragment.tool_key === 'connected_system_read')).toBe(true)
  })

})


describe('S-13 catalogue paging from canonical receipts', () => {
  function context(rows: unknown[]) {
    const where: unknown[][] = [], query: any = {}
    for (const name of ['select', 'orderBy']) query[name] = () => query
    query.where = (...args: unknown[]) => { where.push(args); return query }
    query.execute = async () => rows
    return { ctx: { db: { selectFrom: () => query }, input: { tenantId, agentId, userId: requesterId,
      runtime: { runId, sessionId, chatThreadId } } } as any, where }
  }
  const read = (payload: Record<string, unknown>, output: unknown) => ({ normalized_input_json: payload,
    result_json: { tool_result: JSON.stringify(output) } })
  const request = { query: 'mail', page: 'next' }
  const input = { tool: 'get_my_capabilities', payload: request,
    position: (output: any) => output.pagination?.next_cursor,
    hasMore: (output: any) => output.has_more ?? output.pagination?.has_more }

  it('uses only the latest matching completed run receipt and leaves signed validation to its existing owner', async () => {
    const { ctx, where } = context([
      read({ query: 'other' }, { has_more: true, pagination: { next_cursor: 'wrong-query' } }),
      read({ query: 'mail' }, { has_more: true, pagination: { next_cursor: 'exact-stored-position' } }),
    ])
    expect(await restoreCanonicalToolPage(ctx, input)).toEqual({ kind: 'continue', cursor: 'exact-stored-position' })
    expect(where).toContainEqual(['tenant_id', '=', tenantId])
    expect(where).toContainEqual(['session_id', '=', sessionId])
    expect(where).toContainEqual(['run_id', '=', runId])
    expect(where).toContainEqual(['tool_key', '=', 'get_my_capabilities'])
    expect(where).toContainEqual(['status', '=', 'completed'])
  })

  it('starts a different query at page one and never substitutes another query position', async () => {
    const { ctx } = context([read({ query: 'other' }, { has_more: true, pagination: { next_cursor: 'wrong-query' } })])
    expect(await restoreCanonicalToolPage(ctx, input)).toEqual({ kind: 'initial' })
  })

  it('does not restart or repeat a terminal page as if it were a fresh search', async () => {
    const { ctx } = context([read({ query: 'mail', page: 'next' }, { has_more: false, pagination: { next_cursor: null } })])
    expect(await restoreCanonicalToolPage(ctx, input)).toEqual({ kind: 'exhausted' })
  })

  it('refuses a missing run binding or a matching unfinished receipt without its original position', async () => {
    const { ctx } = context([read({ query: 'mail' }, { has_more: true, pagination: {} })])
    await expect(restoreCanonicalToolPage(ctx, input)).rejects.toMatchObject({ reason: 'malformed' })
    await expect(restoreCanonicalToolPage({ ...ctx, input: { ...ctx.input, runtime: undefined } }, input))
      .rejects.toMatchObject({ reason: 'unverified' })
  })
})
