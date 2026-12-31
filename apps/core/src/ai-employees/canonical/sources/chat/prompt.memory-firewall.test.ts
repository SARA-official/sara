import { describe, expect, it } from 'vitest'
import { canonicalAgentNativeToolDefinitions } from '../../tools/definitions'
import { renderCanonicalAgentChatPrompt } from './prompt'

const brokerToolNames = new Set(['connected_system_read', 'chat_message_create'])

describe('Canonical agent runtime compact Broker prompt contract', () => {
  it('does not advertise legacy specialized internal tools from the capability manifest', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      context: {
        loadedAt: new Date('2026-07-10T12:00:00.000Z'),
        agent: { name: 'SARA' },
        currentInteraction: null,
        mail_source_identities: [],
        uconnector_connections: [],
        selected_tool_hints: [],
        chat_uploads: [],
        tool_broker_manifest: {
          memory_firewall: {
            id: 'memory.firewall',
            available: true,
            tool: 'knowledge_entry_propose',
          },
          opportunity_research: {
            id: 'opportunity.research',
            available: true,
            tool: 'opportunity_research',
          },
        },
      } as any,
      toolDefinitions: canonicalAgentNativeToolDefinitions.filter((tool) =>
        brokerToolNames.has(tool.name)
      ),
    })

    expect(prompt).not.toContain('<evidence_research_capability>')
    expect(prompt).toContain('<tool name="connected_system_read">')
    expect(prompt).not.toContain('<memory_firewall_capability>')
    expect(prompt).not.toContain('<opportunity_research_capability>')
    expect(prompt).not.toContain('knowledge_entry_propose')
    expect(prompt).not.toContain('opportunity_research')
  })
})
