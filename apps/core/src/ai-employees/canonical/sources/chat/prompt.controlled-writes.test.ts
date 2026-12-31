import { describe, expect, it } from 'vitest'
import { canonicalAgentNativeToolDefinitions } from '../../tools/definitions'
import { renderCanonicalAgentChatPrompt } from './prompt'

function render(toolNames: string[], connections: unknown[] = []) {
  const allowed = new Set([...toolNames, 'chat_message_create'])
  return renderCanonicalAgentChatPrompt({
    context: {
      loadedAt: new Date('2026-07-13T12:00:00.000Z'),
      agent: { name: 'SARA' },
      currentInteraction: null,
      mail_source_identities: [],
      uconnector_connections: connections,
      uconnector_connections_load_state: { status: 'loaded' },
      selected_tool_hints: [],
      chat_uploads: [],
      tool_broker_manifest: { capabilities: [] },
    } as any,
    toolDefinitions: canonicalAgentNativeToolDefinitions
      .filter((tool) => allowed.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        metadata: { ...tool.metadata },
      })),
  })
}

describe('Canonical agent runtime chat controlled-write prompt contract', () => {
  it('keeps stored enabled, disabled and unknown connection permissions distinct', () => {
    const prompt = render([], [
      { id: 'off', display_name: 'Disabled connection', status: 'connected', write_access: { enabled: false, revision: 7 } },
      { id: 'on', display_name: 'Enabled connection', status: 'connected', write_access: { enabled: true, revision: 8 } },
      { id: 'unknown', display_name: 'Legacy summary without permission observation', status: 'connected' },
    ])
    expect(prompt).toContain('<write_access_enabled>false</write_access_enabled>')
    expect(prompt).toContain('<write_access_enabled>true</write_access_enabled>')
    expect(prompt).toContain('<write_access_enabled>unknown</write_access_enabled>')
    expect(prompt).toContain('<write_access_revision>7</write_access_revision>')
    expect(prompt).toContain('<write_access_revision>unknown</write_access_revision>')
  })
  it('renders only proposal preparation and rejects conversational execution authority', () => {
    const prompt = render(['connected_change_propose'])

    expect(prompt).toContain('`connected_change_propose`')
    expect(prompt).toContain('it cannot confirm, cancel, or execute the change')
    expect(prompt).toContain('Free-text approval in chat is never authorization')
    expect(prompt).not.toContain('`create_write_proposal`')
    expect(prompt).not.toContain('`preview_write_request`')
    expect(prompt).not.toContain('`create_write_request`')
  })

  it('does not advertise external-write behavior when the gated tool is absent', () => {
    const prompt = render([])

    expect(prompt).not.toContain('For an external change, use')
    expect(prompt).not.toContain('Free-text approval in chat is never authorization')
  })
})
