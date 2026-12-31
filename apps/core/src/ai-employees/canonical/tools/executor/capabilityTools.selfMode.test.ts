import { beforeEach, describe, expect, it, vi } from 'vitest'

/*
 * `get_my_capabilities` must describe the gate the canonical executor applies, not the legacy
 * router's talk mode. Unlike `capabilityTools.test.ts`, this suite runs the REAL
 * `getMyCapabilities` from `middleware/resolveTools.ts`: faking it would hide exactly the argument
 * that was wrong. Only its storage (`getDatabase`, the team policy lookup) and the runtime
 * readiness probes are faked.
 */

const state = vi.hoisted(() => ({
  catalogRows: [] as Array<{ tool_key: string; risk_level: string; status: string }>,
  policyAllowedTools: [] as string[],
  memoryFirewallReady: true,
}))

function fakeQuery(table: string) {
  const builder = {
    selectAll: () => builder,
    select: () => builder,
    where: () => builder,
    execute: async () => (table === 'tool_catalog' ? state.catalogRows : []),
    executeTakeFirst: async () =>
      table === 'ai_policy' ? { allowed_tools: state.policyAllowedTools } : undefined,
  }
  return builder
}

vi.mock('../../../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => ({ selectFrom: (table: string) => fakeQuery(table) }),
}))

vi.mock('../../../../coreengine/registry/teamRegistry', () => ({
  getEffectivePolicyForPrincipal: async () => ({ id: '44444444-4444-4444-8444-444444444444' }),
}))

vi.mock(
  '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService')
    >()),
    CapabilityGraphSnapshotService: class CapabilityGraphSnapshotService {
      getCurrentSnapshot = async () => null
    },
  })
)

vi.mock('../../../../toolbroker/capabilities/RuntimeCapabilitySelfAwareness', () => ({
  RuntimeCapabilitySelfAwarenessService: class RuntimeCapabilitySelfAwarenessService {
    getSnapshot = async () => ({
      runtime_build: null,
      snapshot_timing: null,
      diagnostic_only: [],
      shadow_only: [],
      limits: { shadow_feature_limit: 8 },
    })
  },
}))

const ready = { ready: true, schema_ready: true, unavailable_reason: null }
vi.mock('../../../../toolbroker/runtime', () => ({
  getToolBrokerConnectorReadiness: async () => ready,
  getToolBrokerHarnessReadiness: async () => ready,
  getToolBrokerBriefReadiness: async () => ready,
  getOpportunityResearchReadiness: async () => ready,
  getCaseResearchReadiness: async () => ready,
  getMemoryFirewallReadiness: async () =>
    state.memoryFirewallReady
      ? ready
      : { ready: false, schema_ready: false, unavailable_reason: 'not ready' },
}))

import { executeCanonicalAgentTool } from './index'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'

async function snapshot() {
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
  const projection = result.inventory_index.legacy_catalog_projection
  expect(result.inventory_index).toMatchObject({
    scope: 'current_run_tool_surface_unknown',
    run_surface_source_type: null,
    available_tool_keys: [],
    unavailable_tool_keys: [],
  })
  expect(result.tools.available).toEqual([])
  expect(result.tools.unavailable).toEqual([])
  expect(projection.status).toBe('unknown_for_this_run')
  return {
    result,
    projectedAvailable: new Set<string>(projection.projected_available_tool_keys),
    projectedUnavailable: new Map<string, string | null>(
      projection.projected_unavailable_reason_groups.flatMap((group: any) =>
        group.tool_keys.map((toolKey: string) => [toolKey, group.reason] as [string, string | null])
      )
    ),
  }
}

describe('get_my_capabilities reports the canonical execution gate', () => {
  beforeEach(() => {
    state.catalogRows = [
      { tool_key: 'task_create', risk_level: 'mutation', status: 'active' },
      { tool_key: 'note_create', risk_level: 'mutation', status: 'active' },
      { tool_key: 'chat_message_create', risk_level: 'mutation', status: 'active' },
      { tool_key: 'knowledge_entry_propose', risk_level: 'mutation', status: 'active' },
      { tool_key: 'email_message_search', risk_level: 'read_only', status: 'active' },
      // Legacy router keys that live in `tool_catalog` but that the canonical executor cannot run.
      { tool_key: 'email_send', risk_level: 'mutation', status: 'active' },
      { tool_key: 'tasks_bulk_delete', risk_level: 'destructive', status: 'active' },
    ]
    state.policyAllowedTools = []
    state.memoryFirewallReady = true
  })

  it('keeps allowed catalog writers as projection, never current-run callability without a pin', async () => {
    const { projectedAvailable, projectedUnavailable } = await snapshot()

    expect(projectedAvailable.has('task_create')).toBe(true)
    expect(projectedAvailable.has('note_create')).toBe(true)
    expect(projectedAvailable.has('chat_message_create')).toBe(true)
    expect(projectedUnavailable.has('task_create')).toBe(false)
  })

  it('keeps a policy-denied write tool unavailable with its real reason', async () => {
    state.policyAllowedTools = ['task_create', 'chat_message_create', 'email_message_search']
    const { projectedAvailable, projectedUnavailable } = await snapshot()

    expect(projectedAvailable.has('note_create')).toBe(false)
    expect(projectedUnavailable.get('note_create')).toBe('policy_denied')
    expect(projectedAvailable.has('task_create')).toBe(true)
  })

  it('keeps a write tool whose runtime is not ready unavailable with its real reason', async () => {
    state.memoryFirewallReady = false
    const { projectedAvailable, projectedUnavailable } = await snapshot()

    expect(projectedAvailable.has('knowledge_entry_propose')).toBe(false)
    expect(projectedUnavailable.get('knowledge_entry_propose')).toBe(
      'runtime_capability_unavailable'
    )
  })

  it('keeps a write tool the surface resolver withholds unavailable with its gate reason', async () => {
    state.catalogRows.push({
      tool_key: 'connected_change_propose',
      risk_level: 'mutation',
      status: 'active',
    })
    const { projectedAvailable, projectedUnavailable } = await snapshot()

    // Controlled-write readiness is not probed by the snapshot, so it fails closed as it does in
    // `resolveCanonicalAgentToolSurface`, rather than turning callable once talk mode is gone.
    expect(projectedAvailable.has('connected_change_propose')).toBe(false)
    expect(projectedUnavailable.get('connected_change_propose')).toBe(
      'tool_broker_controlled_writes_unavailable'
    )
  })

  it('never reports a catalog key the canonical executor cannot dispatch as callable', async () => {
    const { projectedAvailable, projectedUnavailable } = await snapshot()

    for (const legacyKey of ['email_send', 'tasks_bulk_delete']) {
      expect(projectedAvailable.has(legacyKey)).toBe(false)
      expect(projectedUnavailable.get(legacyKey)).toBe('not_in_canonical_runtime')
    }
    const refusal = JSON.parse(
      await executeCanonicalAgentTool(
        { tenantId, agentId, toolName: 'email_send' as any, payload: {} },
        {} as any
      )
    )
    expect(JSON.stringify(refusal)).toContain('Unsupported tool email_send')
  })
})
