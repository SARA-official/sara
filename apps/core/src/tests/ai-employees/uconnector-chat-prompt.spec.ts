import { describe, expect, it } from 'vitest'

import { renderCanonicalAgentChatPrompt } from '../../ai-employees/canonical/sources/chat/prompt'

function brokerToolDefinitions() {
  return [
    {
      name: 'connected_system_read',
      description: 'Read a reviewed semantic connector capability.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'connected_system_operations_list',
      description: 'Explore reviewed connected-system capabilities.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'chat_message_create',
      description: 'Create the visible Chat response.',
      inputSchema: { type: 'object', properties: {} },
    },
  ]
}

const FAILED_UCONNECTOR_CONNECTIONS_BLOCK = [
  '<uconnector_connections>',
  '  <load_status>failed</load_status>',
  '  <load_failure_reason>load_failed</load_failure_reason>',
  '  <load_failure_notice>This connection-summary inventory could not be loaded; this block cannot establish whether connections exist. Do not infer that no connections exist. If the answer depends on this inventory, tell the user it could not be loaded.</load_failure_notice>',
  '</uconnector_connections>',
].join('\n')

const EMPTY_UCONNECTOR_CONNECTIONS_BLOCK = [
  '<uconnector_connections>',
  '  <no_uconnector_connections />',
  '</uconnector_connections>',
].join('\n')

function renderedUconnectorConnectionsBlock(prompt: string): string | null {
  return prompt.match(/<uconnector_connections>[\s\S]*?<\/uconnector_connections>/)?.[0] ?? null
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    agent: { name: 'SARA' },
    loadedAt: new Date('2026-07-26T08:00:00.000Z'),
    currentInteraction: null,
    mail_source_identities: [],
    uconnector_connections: [],
    uconnector_connections_load_state: { status: 'loaded' },
    selected_tool_hints: [],
    chat_uploads: [],
    tool_broker_manifest: { capabilities: [] },
    chat_capabilities: { chore_create_ready: false },
    ...overrides,
  } as any
}

describe('Canonical agent runtime uConnector Chat Broker boundary', () => {
  it('renders a failed summary load as explicit unknown without claiming confirmed absence', () => {
    const rawErrorPayload = 'RAW_DATABASE_PASSWORD_STACKTRACE_0886'
    const prompt = renderCanonicalAgentChatPrompt({
      toolDefinitions: brokerToolDefinitions(),
      context: context({
        uconnector_connections: [],
        uconnector_connections_load_state: {
          status: 'failed',
          reason: 'load_failed',
        },
        rawErrorPayload,
      }),
    })

    expect(renderedUconnectorConnectionsBlock(prompt)).toBe(FAILED_UCONNECTOR_CONNECTIONS_BLOCK)
    expect(prompt).not.toContain('<no_uconnector_connections />')
    expect(prompt).not.toContain(rawErrorPayload)
  })

  it('renders a healthy empty summary load as confirmed absence', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      toolDefinitions: brokerToolDefinitions(),
      context: context({
        uconnector_connections: [],
        uconnector_connections_load_state: { status: 'loaded' },
      }),
    })

    expect(renderedUconnectorConnectionsBlock(prompt)).toBe(EMPTY_UCONNECTOR_CONNECTIONS_BLOCK)
    expect(prompt).not.toContain('<load_status>failed</load_status>')
  })

  it('treats a missing load state as unknown rather than confirmed absence', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      toolDefinitions: brokerToolDefinitions(),
      context: context({ uconnector_connections_load_state: undefined }),
    })

    expect(renderedUconnectorConnectionsBlock(prompt)).toBe(FAILED_UCONNECTOR_CONNECTIONS_BLOCK)
    expect(prompt).not.toContain('<no_uconnector_connections />')
  })

  it('maps selected semantic reads to Broker tools and marks raw connector hints unavailable', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      toolDefinitions: brokerToolDefinitions(),
      context: context({
        selected_tool_hints: [
          {
            key: 'preset:connected_search',
            label: 'Connected Search',
            category: 'research',
            description: 'Search connected systems.',
            tool_keys: ['connected_system_read', 'uconnector_connection_action'],
          },
        ],
      }),
    })

    expect(prompt).toContain('<available_tool_keys>connected_system_read</available_tool_keys>')
    expect(prompt).toContain(
      '<unavailable_tool_keys>uconnector_connection_action</unavailable_tool_keys>'
    )
    expect(prompt).toContain('treat those tools as required-first for the matching work')
  })

  it('keeps connected-system coverage as context without advertising raw operations', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      toolDefinitions: brokerToolDefinitions(),
      context: context({
        uconnector_connections: [
          {
            id: 'connection-id',
            display_name: 'Moco',
            status: 'connected',
            status_message: null,
            base_host: 'https://example.mocoapp.com',
            keywords: ['moco'],
            resource_count: 1,
            resources_listed: 1,
            activated_resource_count: 0,
            synced_record_count: 0,
            resources: [
              {
                resource_key: 'invoices',
                display_name: 'Invoices',
                keywords: ['invoices'],
                operation_count: 2,
                operation_keywords: ['get invoices'],
                activation_status: null,
                synced_record_count: 0,
                safe_read_operations: [
                  { method: 'GET', path: '/invoices', summary: 'Get invoices' },
                ],
              },
            ],
          },
        ],
      }),
    })

    expect(renderedUconnectorConnectionsBlock(prompt)).toBe(
      [
        '<uconnector_connections>',
        '  <connection connection_id="connection-id">',
        '    <display_name>Moco</display_name>',
        '    <status>connected</status>',
        '    <status_message />',
        '    <base_host>https://example.mocoapp.com</base_host>',
        '    <keywords>moco</keywords>',
        '    <resource_count>1</resource_count>',
        '    <resources_listed>1</resources_listed>',
        '    <activated_resource_count>0</activated_resource_count>',
        '    <synced_record_count>0</synced_record_count>',
        '    <resources>',
        '      <resource resource_key="invoices" operation_count="2"><display_name>Invoices</display_name><keywords>invoices</keywords><operation_keywords>get invoices</operation_keywords><activation_status>not_activated</activation_status><synced_record_count>0</synced_record_count><safe_read_operations>GET /invoices Get invoices</safe_read_operations></resource>',
        '    </resources>',
        '  </connection>',
        '</uconnector_connections>',
      ].join('\n')
    )
    expect(prompt).not.toContain('<load_status>failed</load_status>')
    expect(prompt).not.toContain('<no_uconnector_connections />')
    expect(prompt).toContain(
      'For facts in connected systems, express the business goal through `connected_system_read`.'
    )
    // `workspace_read` is a typed governed door, not the raw read this rule forbids. Calling it a
    // fallback is what taught the model to route mailbox questions through a wall.
    expect(prompt).toContain('Never fall back to a raw provider read.')
    expect(prompt).toContain('`workspace_read` is not a raw read: it is the typed workspace door.')
    expect(prompt).not.toContain('uconnector_connection_action')
    expect(prompt).not.toContain('action=resolve_reference')
  })

  it('renders reviewed graph capabilities through the compact Broker surface only', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      toolDefinitions: brokerToolDefinitions(),
      context: context({
        tool_broker_manifest: {
          capabilities: [
            {
              id: 'pipedrive.interaction.semantic',
              version: '1.0.0',
              provider: 'pipedrive',
              entities: ['interaction'],
              modes: ['search'],
              available: true,
              connection: { id: 'pipedrive-1', display_name: 'Pipedrive' },
              resource: { resource_key: 'notes', display_name: 'Notes' },
            },
          ],
        },
      }),
    })

    expect(prompt).toContain('id="pipedrive.interaction.semantic"')
    expect(prompt).toContain('<tool name="connected_system_read">')
    expect(prompt).toContain('The primary model owns semantic interpretation')
    expect(prompt).toContain('Never bypass the Broker.')
    expect(prompt).not.toContain('raw connector query')
    expect(prompt).not.toContain('semantic_broker_primary_path.v1')
  })
})
