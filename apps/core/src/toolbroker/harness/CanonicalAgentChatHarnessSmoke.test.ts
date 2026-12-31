import { describe, expect, it } from 'vitest'
import { runCanonicalAgentChatHarnessSmoke } from './CanonicalAgentChatHarnessSmoke'

function capability(overrides: Record<string, unknown> = {}) {
  return {
    card: {
      id: 'pipedrive.interaction.semantic',
      version: '1.0.0',
      provider: 'pipedrive',
      entities: ['interaction'],
      modes: ['search', 'latest_n'],
      adapter: {
        id: 'pipedrive.interaction.semantic',
        version: '1.0.0',
      },
    },
    available: true,
    unavailable_reason: null,
    connection: {
      id: '11111111-1111-4111-8111-111111111111',
      display_name: 'Pipedrive',
      base_host: 'api.pipedrive.example',
      status: 'connected',
    },
    resource: {
      id: '22222222-2222-4222-8222-222222222222',
      resource_key: 'notes',
      display_name: 'Notes',
    },
    source_modes: ['live'],
    coverage: {
      cached_record_count: 0,
      latest_sync_status: null,
      latest_sync_completed_at: null,
    },
    rollout: {
      capability_id: 'pipedrive.interaction.semantic',
      capability_version: '1.0.0',
      managed: true,
      stage: 'canary',
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: 'decision-1',
      reason: 'Test only.',
    },
    ...overrides,
  } as any
}

function input(overrides: Record<string, unknown> = {}) {
  const entry = capability()
  return {
    tenantId: 'tenant-1',
    userId: 'user-1',
    agentId: 'agent-1',
    chatThreadId: 'thread-1',
    sourceMessageId: 'message-1',
    capabilityGraphSnapshotId: 'snapshot-1',
    capabilities: [entry],
    modelManifest: {
      capabilities: [
        {
          id: entry.card.id,
          version: entry.card.version,
          provider: entry.card.provider,
          entities: entry.card.entities,
          modes: entry.card.modes,
          available: entry.available,
          unavailable_reason: entry.unavailable_reason,
          connection: { id: entry.connection.id, display_name: entry.connection.display_name },
          rollout: entry.rollout,
          binding: {
            capability_id: entry.card.id,
            capability_version: entry.card.version,
            provider: entry.card.provider,
            adapter_id: entry.card.adapter.id,
            adapter_version: entry.card.adapter.version,
            connection_id: entry.connection.id,
            resource_id: entry.resource.id,
          },
          invocation: {
            tool: 'connected_system_read',
            capability_id: entry.card.id,
            capability_version: entry.card.version,
            modes: entry.card.modes,
          },
        },
      ],
    },
    capabilityId: entry.card.id,
    capabilityVersion: entry.card.version,
    entity: 'interaction',
    mode: 'search',
    count: 10,
    query: 'Fabian',
    ...overrides,
  }
}

describe('Canonical agent runtime chat harness semantic smoke', () => {
  it('emits a graph-backed Broker read without selected-tool hints, raw tools, or persistence', () => {
    const result = runCanonicalAgentChatHarnessSmoke(input())

    expect(result).toMatchObject({
      schema: 'sara.toolbroker.chat-harness-smoke.v1',
      artifact_persistence: 'none',
      selected_tool_hints_used: false,
      semantic_tool_bound: true,
      raw_connector_tool_bound: false,
      capability: {
        id: 'pipedrive.interaction.semantic',
        connection_id: '11111111-1111-4111-8111-111111111111',
        resource_key: 'notes',
      },
      runtime_plan: {
        preferred_tool_keys: ['connected_system_read'],
      },
      emitted_tool_call: {
        tool_name: 'connected_system_read',
        payload: {
          operation: 'read',
          capability_id: 'pipedrive.interaction.semantic',
          capability_version: '1.0.0',
          provider: 'pipedrive',
          entity: 'interaction',
          mode: 'search',
          count: 10,
        },
      },
    })
  })

  it('refuses an unavailable card rather than manufacturing a raw fallback', () => {
    const entry = capability({ available: false, unavailable_reason: 'Default-denied.' })
    const smokeInput = input({
      capabilities: [entry],
      modelManifest: {
        capabilities: [
          {
            id: entry.card.id,
            version: entry.card.version,
            provider: entry.card.provider,
            entities: entry.card.entities,
            modes: entry.card.modes,
            available: false,
            unavailable_reason: 'Default-denied.',
            connection: { id: entry.connection.id, display_name: entry.connection.display_name },
          },
        ],
      },
    })

    expect(() => runCanonicalAgentChatHarnessSmoke(smokeInput)).toThrow('Default-denied.')
  })

  it('refuses a rollout-disabled capability before emitting a proof call', () => {
    const entry = capability({
      rollout: {
        capability_id: 'pipedrive.interaction.semantic',
        capability_version: '1.0.0',
        managed: true,
        stage: 'off',
        execution_allowed: false,
        emergency_disabled: true,
        decision_id: 'decision-off',
        reason: 'Emergency-disabled.',
      },
    })

    expect(() => runCanonicalAgentChatHarnessSmoke(input({ capabilities: [entry] }))).toThrow(
      'Emergency-disabled.'
    )
  })

  it('refuses a manifest whose invocation is not bound to the exact capability version', () => {
    const smokeInput = input()
    const manifestEntry = (smokeInput.modelManifest as any).capabilities[0]
    manifestEntry.invocation.capability_version = '2.0.0'

    expect(() => runCanonicalAgentChatHarnessSmoke(smokeInput as any)).toThrow(
      'one exact admitted binding'
    )
  })

  it('refuses an entity outside the dynamic card instead of guessing a provider route', () => {
    expect(() => runCanonicalAgentChatHarnessSmoke(input({ entity: 'invoice' }))).toThrow(
      'not declared by the selected capability'
    )
  })
})
