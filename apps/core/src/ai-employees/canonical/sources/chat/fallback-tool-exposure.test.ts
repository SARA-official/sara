import { describe, expect, it } from 'vitest'

import { canonicalAgentChatAdapter } from '../index'

function context(input: { connected?: boolean; harnessReady?: boolean }) {
  return {
    tenantId: '10000000-0000-4000-8000-000000000001',
    chat_capabilities: {
      chore_create_ready: true,
      toolBrokerConnectorReadsReady: input.harnessReady ?? false,
      toolBrokerHarnessReady: input.harnessReady ?? false,
      toolBrokerHarnessShadowEnabled: false,
      toolBrokerBriefReady: false,
      toolBrokerControlledWritesReady: false,
      opportunityResearchReady: true,
      caseResearchReady: false,
      memoryFirewallReady: false,
    },
    uconnector_connections: input.connected === false ? [] : [{ id: 'connection-1' }],
  } as any
}

function toolNames(value: ReturnType<typeof context>): string[] {
  return canonicalAgentChatAdapter.getToolDefinitions(value).map((tool) => tool.name)
}

describe('Canonical agent runtime Chat semantic boundary', () => {
  it('never exposes the raw connector when a connected system exists', () => {
    expect(toolNames(context({ connected: true, harnessReady: true }))).not.toContain(
      'uconnector_connection_action'
    )
  })

  it('fails closed rather than restoring a raw connector when the Broker is unavailable', () => {
    const names = toolNames(context({ connected: true, harnessReady: false }))
    expect(names).not.toContain('uconnector_connection_action')
    expect(names).not.toContain('connected_system_read')
    expect(names).not.toContain('opportunity_research')
    expect(names).not.toContain('evidence_dossier_create')
  })

  it('does not expose raw discovery for an empty connector catalog', () => {
    expect(toolNames(context({ connected: false, harnessReady: false }))).not.toContain(
      'uconnector_connection_action'
    )
  })
})


it.each(['classic', 'two_rail'] as const)('offers direct memory tools on the %s Chat surface with the pass enabled', chat_tool_surface => {
  const ordinary = { ...context({ connected: true, harnessReady: true }), chat_tool_surface }
  const variant = { ...ordinary, chat_memory_pass_flags: { enabled: true, dry_run: true, catalog_variant: true } }
  const original = toolNames(ordinary)
  expect(original).toContain('knowledge_remember')
  expect(original).toContain('knowledge_correct')
  expect(original).not.toContain('memory_commit')
  const names = toolNames(variant)
  expect(names).not.toContain('memory_commit')
  expect(names).toContain('knowledge_remember')
  expect(names).toContain('knowledge_correct')
  expect(names).toContain('knowledge_retract')
  expect(canonicalAgentChatAdapter.getWithheldTools!(variant).filter(tool =>
    ['knowledge_remember', 'knowledge_correct'].includes(tool.tool))).toHaveLength(0)
  expect(toolNames(ordinary)).toEqual(original)
})
