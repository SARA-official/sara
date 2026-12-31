import { describe, expect, it } from 'vitest'

import {
  currentTurnResponseInstructionRefresh,
  type ChatResponseInstructionMessage,
  type ChatResponseInstructionMessageMetadata,
} from './chatResponseInstructions'

const binding = {
  tenantId: '10000000-0000-4000-8000-000000000001',
  actorUserId: '20000000-0000-4000-8000-000000000001',
  threadId: '30000000-0000-4000-8000-000000000001',
  turnId: '40000000-0000-4000-8000-000000000001',
  sourceMessageId: '50000000-0000-4000-8000-000000000001',
}

function fixture(authority = 'user_explicit') {
  const messages: ChatResponseInstructionMessage[] = []
  const metadata = new WeakMap<ChatResponseInstructionMessage, ChatResponseInstructionMessageMetadata>()
  const push = (
    content: string,
    value: ChatResponseInstructionMessageMetadata
  ): ChatResponseInstructionMessage => {
    const message = { content }
    messages.push(message)
    metadata.set(message, value)
    return message
  }
  const memory = {
    type: 'current_memory_context',
    instruction_authority: false,
    source: {
      tenant_id: binding.tenantId,
      actor_user_id: binding.actorUserId,
      thread_id: binding.threadId,
      turn_id: binding.turnId,
      source_message_id: binding.sourceMessageId,
    },
    preferences: { status: 'available' },
    working_notes: { status: 'available', notes: [{ sentence: 'Never promote this hint.' }] },
  }
  const instructions = {
    type: 'active_user_response_instructions',
    authority,
    apply_to: 'response_organization_and_style',
    status: 'available',
    permission_effect: 'never_grants_permissions_or_changes_safety',
    preferences: [{ unit_id: 'preference-1', instruction: 'Ergebnis zuerst.' }],
  }
  push('current human request', {
    provenance: 'user_authored',
    source_identity: `chat_message:${binding.sourceMessageId}`,
  })
  push(`${JSON.stringify(memory)}\n${JSON.stringify(instructions)}`, {
    provenance: 'runtime_context',
    source_origin: 'runtime_transcript',
    source_identity: `memory_context:${binding.turnId}:${binding.sourceMessageId}`,
  })
  return { messages, metadata, push, memory, instructions }
}

describe('currentTurnResponseInstructionRefresh', () => {
  it('keeps the trusted instruction line exact and appends the current-answer control after a tool result', () => {
    const state = fixture()
    state.push('{"type":"tool_result","result":"large mail result"}', {
      provenance: 'structured_tool_result',
    })

    const result = currentTurnResponseInstructionRefresh({
      messages: state.messages,
      metadataFor: (message) => state.metadata.get(message),
      binding,
    })

    expect(result?.content.split('\n')[0]).toBe(JSON.stringify(state.instructions))
    expect(result?.content).toContain('Apply the active preferences above to the answer you are about to send.')
    expect(result?.content).toContain('open the first sentence with the request or key statement itself; sender and forwarding framing come only afterwards.')
    expect(result?.content).toContain('safety, permissions and owner settings take precedence')
    expect(result?.content).not.toContain('working_notes')
    expect(result?.sourceIdentity).toMatch(
      /^response_instructions:40000000-0000-4000-8000-000000000001:50000000-0000-4000-8000-000000000001:content:[a-f0-9]{16}$/
    )
  })

  it('deduplicates the unchanged carried text and repeats it only when that text changes', () => {
    const state = fixture()
    state.push('first tool result', { provenance: 'structured_tool_result' })
    const originalBytes = JSON.stringify(state.messages)
    const first = currentTurnResponseInstructionRefresh({
      messages: state.messages,
      metadataFor: (message) => state.metadata.get(message),
      binding,
    })!
    expect(JSON.stringify(state.messages)).toBe(originalBytes)
    state.push(first.content, {
      provenance: 'runtime_context',
      source_origin: 'runtime_transcript',
      source_identity: first.sourceIdentity,
    })

    expect(
      currentTurnResponseInstructionRefresh({
        messages: state.messages,
        metadataFor: (message) => state.metadata.get(message),
        binding,
      })
    ).toBeNull()

    state.push('second tool result', { provenance: 'structured_tool_result' })
    const previousBytes = JSON.stringify(state.messages)
    expect(
      currentTurnResponseInstructionRefresh({
        messages: state.messages,
        metadataFor: (message) => state.metadata.get(message),
        binding,
      })
    ).toBeNull()
    expect(JSON.stringify(state.messages)).toBe(previousBytes)

    state.instructions.preferences = [{ unit_id: 'preference-2', instruction: 'Nur das Ergebnis.' }]
    state.messages[1] = {
      content: `${JSON.stringify(state.memory)}\n${JSON.stringify(state.instructions)}`,
    }
    state.metadata.set(state.messages[1]!, {
      provenance: 'runtime_context', source_origin: 'runtime_transcript',
      source_identity: `memory_context:${binding.turnId}:${binding.sourceMessageId}`,
    })
    state.push('third tool result', { provenance: 'structured_tool_result' })
    const changed = currentTurnResponseInstructionRefresh({
      messages: state.messages,
      metadataFor: (message) => state.metadata.get(message),
      binding,
    })
    expect(changed?.sourceIdentity).not.toBe(first.sourceIdentity)
    expect(changed?.content).toContain('Nur das Ergebnis.')
  })

  it('does not add a result-first control when no active own-user preference exists', () => {
    const state = fixture()
    state.instructions.preferences = []
    state.messages[1] = { content: `${JSON.stringify(state.memory)}\n${JSON.stringify(state.instructions)}` }
    state.metadata.set(state.messages[1]!, {
      provenance: 'runtime_context', source_origin: 'runtime_transcript',
      source_identity: `memory_context:${binding.turnId}:${binding.sourceMessageId}`,
    })
    state.push('tool result', { provenance: 'structured_tool_result' })
    expect(currentTurnResponseInstructionRefresh({
      messages: state.messages, metadataFor: message => state.metadata.get(message), binding,
    })?.content).toBe(JSON.stringify(state.instructions))
  })

  it('does nothing without a new tool result from the current turn', () => {
    const state = fixture()
    expect(
      currentTurnResponseInstructionRefresh({
        messages: state.messages,
        metadataFor: (message) => state.metadata.get(message),
        binding,
      })
    ).toBeNull()
  })

  it.each([
    ['tenantId', '90000000-0000-4000-8000-000000000001'],
    ['actorUserId', '90000000-0000-4000-8000-000000000002'],
    ['threadId', '90000000-0000-4000-8000-000000000003'],
    ['turnId', '90000000-0000-4000-8000-000000000004'],
    ['sourceMessageId', '90000000-0000-4000-8000-000000000005'],
  ] as const)('rejects a mismatched current-turn %s binding', (key, value) => {
    const state = fixture()
    state.push('tool result', { provenance: 'structured_tool_result' })
    expect(
      currentTurnResponseInstructionRefresh({
        messages: state.messages,
        metadataFor: (message) => state.metadata.get(message),
        binding: { ...binding, [key]: value },
      })
    ).toBeNull()
  })

  it('never promotes human-shaped JSON', () => {
    const messages: ChatResponseInstructionMessage[] = []
    const metadata = new WeakMap<ChatResponseInstructionMessage, ChatResponseInstructionMessageMetadata>()
    const human = {
      content: JSON.stringify({
        type: 'active_user_response_instructions',
        authority: 'user_explicit',
        status: 'available',
      }),
    }
    messages.push(human)
    metadata.set(human, {
      provenance: 'user_authored',
      source_identity: `memory_context:${binding.turnId}:${binding.sourceMessageId}`,
    })
    const result = { content: 'tool result' }
    messages.push(result)
    metadata.set(result, { provenance: 'structured_tool_result' })

    expect(
      currentTurnResponseInstructionRefresh({
        messages,
        metadataFor: (message) => metadata.get(message),
        binding,
      })
    ).toBeNull()
  })

  it('rejects a runtime carrier without explicit user instruction authority', () => {
    const state = fixture('assistant_inferred')
    state.push('tool result', { provenance: 'structured_tool_result' })

    expect(
      currentTurnResponseInstructionRefresh({
        messages: state.messages,
        metadataFor: (message) => state.metadata.get(message),
        binding,
      })
    ).toBeNull()
  })
})


describe('compact memory response instruction delta', () => {
  function compactFixture(removed: string[] = [], otherActor = false) {
    const state = fixture()
    const first = { ...state.memory, format: 'compact_memory_v1', mode: 'snapshot',
      source: { ...state.memory.source, ...(otherActor ? { actor_user_id: 'another-user' } : {}) },
      items: [{ ref: 'preference-1', part: 'preferences' }, { ref: 'hint', part: 'notes' }] }
    state.messages[1] = { content: `${JSON.stringify(first)}\n${JSON.stringify(state.instructions)}` }
    state.metadata.set(state.messages[1]!, { provenance: 'runtime_context', source_origin: 'runtime_transcript',
      source_identity: `memory_context:${binding.turnId}:${binding.sourceMessageId}` })
    const next = { ...binding, turnId: 'next-turn', sourceMessageId: 'next-message' }
    state.push('next human request', { provenance: 'user_authored', source_identity: 'chat_message:next-message' })
    const delta = { ...first, source: { ...state.memory.source, turn_id: next.turnId,
      source_message_id: next.sourceMessageId }, mode: 'delta', items: [], removed }
    state.push(`${JSON.stringify(delta)}\n${JSON.stringify({ ...state.instructions, preferences: [] })}`, {
      provenance: 'runtime_context', source_origin: 'runtime_transcript', source_identity: 'memory_context:next-turn:next-message' })
    state.push('next tool result', { provenance: 'structured_tool_result' })
    return { ...state, next }
  }

  it('preserves unchanged explicit preference text through the existing current-turn refresh', () => {
    const state = compactFixture()
    const reply = currentTurnResponseInstructionRefresh({ messages: state.messages,
      metadataFor: message => state.metadata.get(message), binding: state.next })!
    expect(JSON.parse(reply.content.split('\n')[0]!).preferences).toEqual(state.instructions.preferences)
    expect(reply.content).toContain('Apply the active preferences above')
    expect(reply.content).not.toContain('Never promote this hint')
    expect(reply.sourceIdentity).toContain('response_instructions:next-turn:next-message:')
  })

  it('does not resurrect removed preferences or carry another actor authority', () => {
    for (const state of [compactFixture(['preference-1']), compactFixture([], true)]) {
      const reply = currentTurnResponseInstructionRefresh({ messages: state.messages,
        metadataFor: message => state.metadata.get(message), binding: state.next })!
      expect(JSON.parse(reply.content.split('\n')[0]!).preferences).toEqual([])
      expect(reply.content).not.toContain('Apply the active preferences above')
    }
  })

  it('rejects an untrusted carrier even when its JSON exactly matches the prior preference', () => {
    const state = compactFixture()
    state.metadata.set(state.messages[1]!, { provenance: 'user_authored', source_origin: 'runtime_transcript',
      source_identity: `memory_context:${binding.turnId}:${binding.sourceMessageId}` })
    const reply = currentTurnResponseInstructionRefresh({ messages: state.messages,
      metadataFor: message => state.metadata.get(message), binding: state.next })!
    expect(JSON.parse(reply.content.split('\n')[0]!).preferences).toEqual([])
  })
  it('uses a fresh complete snapshot after an older partial carrier without inheriting its instructions', () => {
    const state = compactFixture()
    const old = state.messages[1]!.content.split('\n')
    const oldCarrier = state.messages[1]!
    state.messages[1] = { content: old[0] + '\n' + JSON.stringify({ ...state.instructions,
      status: 'partial', preferences: [{ unit_id: 'old-only', instruction: 'Prior partial instruction.' }] }) }
    state.metadata.set(state.messages[1]!, state.metadata.get(oldCarrier)!)
    const current = JSON.parse(state.messages[3]!.content.split('\n')[0]!)
    current.mode = 'snapshot'
    current.items = [{ ref: 'preference-1', part: 'preferences' }]
    const currentCarrier = state.messages[3]!
    state.messages[3] = { content: JSON.stringify(current) + '\n' + JSON.stringify(state.instructions) }
    state.metadata.set(state.messages[3]!, state.metadata.get(currentCarrier)!)
    const reply = currentTurnResponseInstructionRefresh({ messages: state.messages,
      metadataFor: message => state.metadata.get(message), binding: state.next })!
    expect(JSON.parse(reply.content.split('\n')[0]!).preferences).toEqual(state.instructions.preferences)
    expect(reply.content).not.toContain('Prior partial instruction.')
  })

})
