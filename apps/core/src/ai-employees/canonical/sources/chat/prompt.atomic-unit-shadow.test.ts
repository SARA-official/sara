import { describe, expect, it } from 'vitest'

import { canonicalAgentNativeToolDefinitions } from '../../tools/definitions'
import { renderCanonicalAgentChatPrompt } from './prompt'

const SOURCE_MESSAGE_ID = '11111111-1111-4111-8111-111111111111'

function render(enabled: boolean): string {
  return renderCanonicalAgentChatPrompt({
    context: {
      loadedAt: new Date('2026-07-14T12:00:00.000Z'),
      agent: { name: 'SARA' },
      currentInteraction: null,
      mail_source_identities: [],
      uconnector_connections: [],
      selected_tool_hints: [],
      chat_uploads: [],
      tool_broker_manifest: { capabilities: [] },
      chat_source_message_id: SOURCE_MESSAGE_ID,
      chat_capabilities: { atomicUnitChatShadowReady: enabled },
    } as any,
    toolDefinitions: canonicalAgentNativeToolDefinitions.filter(
      (tool) => tool.name === 'chat_message_create'
    ),
  })
}

describe('Canonical agent runtime chat Atomic Unit prompt contract', () => {
  it('does not expose the retired shadow proposal contract to the reply model', () => {
    const prompt = render(true)

    expect(prompt).not.toContain('<atomic_unit_shadow_contract')
    expect(prompt).not.toContain('atomic_unit_shadow')
  })

  it('also omits the retired contract when the old rollout is disabled', () => {
    expect(render(false)).not.toContain('<atomic_unit_shadow_contract')
  })
})
