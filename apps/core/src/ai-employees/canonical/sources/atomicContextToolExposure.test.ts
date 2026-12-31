import { describe, expect, it } from 'vitest'

import type { CanonicalAgentAtomicContextReadGate } from '../tools'
import { canonicalAgentChatAdapter, canonicalAgentChoreAdapter } from './index'
import { canonicalAgentTaskAdapter } from './task/adapter'

const tenantId = '10000000-0000-4000-8000-000000000001'

function gate(consumer: 'chat' | 'task' | 'chore'): CanonicalAgentAtomicContextReadGate {
  return {
    tenant_id: tenantId,
    consumer,
    profile: 'current',
    capability_id: 'atomic-context.read',
    capability_version: '1.0.0',
    cell_id: 'au4.context-read.current.v1',
    state: 'enabled',
  }
}

function names(tools: Array<{ name: string }>): string[] {
  return tools.map((tool) => tool.name)
}

describe('Canonical agent runtime source-owned Atomic Context exposure', () => {
  it('keeps direct Atomic Context out of Chat and binds task/chore grants exactly', () => {
    const chat = canonicalAgentChatAdapter.getToolDefinitions({
      tenantId,
      chat_capabilities: { atomicContextReadGates: [gate('chat')] },
      uconnector_connections: [],
    } as never)
    const task = canonicalAgentTaskAdapter.getToolDefinitions({
      tenantId,
      currentInteraction: null,
      tool_capabilities: { atomicContextReadGates: [gate('task')] },
    } as never)
    const chore = canonicalAgentChoreAdapter.getToolDefinitions({
      tenantId,
      currentInteraction: null,
      tool_capabilities: { atomicContextReadGates: [gate('chore')] },
    } as never)

    expect(names(chat)).not.toContain('item_open_questions_read')
    expect(names(task)).toContain('item_open_questions_read')
    expect(names(chore)).toContain('item_open_questions_read')
  })

  it('does not expose a structurally valid grant in a different tenant context', () => {
    const tools = canonicalAgentTaskAdapter.getToolDefinitions({
      tenantId: '10000000-0000-4000-8000-000000000099',
      currentInteraction: null,
      tool_capabilities: { atomicContextReadGates: [gate('task')] },
    } as never)

    expect(names(tools)).not.toContain('item_open_questions_read')
  })
})
