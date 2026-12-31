import { describe, expect, it } from 'vitest'

import { getCanonicalAgentToolRegistryEntry } from '../registry'
import { getCanonicalAgentChatToolDefinitions } from './chat'

function chatMessageSchema(enabled: boolean): Record<string, unknown> {
  const tool = getCanonicalAgentChatToolDefinitions({ atomicUnitChatShadowReady: enabled }).find(
    (candidate) => candidate.name === 'chat_message_create'
  )
  if (!tool) throw new Error('chat_message_create is unavailable')
  return tool.inputSchema
}

describe('Canonical agent runtime Atomic Unit tool surface', () => {
  it('never requires retired shadow metadata from the live chat tool', () => {
    const enabled = chatMessageSchema(true)
    const disabled = chatMessageSchema(false)

    expect(enabled.required).not.toContain('atomic_unit_shadow')
    expect(disabled.required).not.toContain('atomic_unit_shadow')
  })

  it('rejects retired experimental metadata from the live schema', () => {
    const schema = getCanonicalAgentToolRegistryEntry('chat_message_create').schema

    expect(schema.safeParse({ content: 'The visible reply remains valid.' }).success).toBe(true)
    expect(
      schema.safeParse({
        content: 'The visible reply remains valid.',
        atomic_unit_shadow: { schema: 'invalid.experimental.payload' },
      }).success
    ).toBe(false)
  })
})
