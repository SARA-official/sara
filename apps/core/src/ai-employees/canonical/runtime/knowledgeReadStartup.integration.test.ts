import { describe, expect, it } from 'vitest'
import { getCanonicalAgentSourceAdapter } from '../sources'
import { joinChatKnowledge, type ChatKnowledgeRead } from '../sources/chat/context'
import { buildPromptHash, buildToolScopeHash, buildToolScopeSnapshot, CanonicalAgentUserCancelledError } from './loopLifecycle'
import { composeSystemPrompt } from './loopPromptCompaction'
import { extractVerifiedFactsFromTranscript } from './verifiedFacts'

const adapter = getCanonicalAgentSourceAdapter('chat')
const knowledge = { index: 1, identity: 'memory_context:turn:question',
  content: JSON.stringify({ type: 'current_memory_context', question_package: { markdown: 'A complete source-bound answer.' } }) }

function transcript() {
  return {
    messages: [
      { role: 'system' as const, content: '[BACKGROUND DEPENDENCY RESULT] Failed' },
      { role: 'user' as const, content: '{"type":"current_research_status"}' },
    ],
    sources: ['context_block:result', 'research_status:turn:question'].map((source_identity, message_index) =>
      ({ source_identity, message_index, provenance: 'runtime_context' as const, origin: 'runtime_transcript' as const })),
  }
}

function snapshot(tape: ReturnType<typeof transcript>, surface: string) {
  const context = {
    tenantId: '11111111-1111-4111-8111-111111111111', loadedAt: new Date(0),
    agent: { name: 'SARA' }, currentInteraction: null, chat_source_message_id: 'question',
    messages: [{ role: 'user', id: 'question', content: 'What did we decide?' }],
    chat_tool_surface: surface, chat_capabilities: { toolBrokerHarnessReady: true },
    mail_source_identities: [], uconnector_connections: [], selected_tool_hints: [], chat_uploads: [],
    tool_broker_manifest: { capabilities: [] }, transcript_messages: tape.messages,
    transcript_compaction_sources: tape.sources, owner_system_prompt_prefix: 'Pinned owner instructions',
  }
  const facts = extractVerifiedFactsFromTranscript(tape.messages.map((message, index) => ({
    ...message, ...tape.sources[index]!, source_origin: tape.sources[index]!.origin,
  })))
  const prompt = composeSystemPrompt(adapter.renderPrompt({ context, requestedByUserId: 'actor' }), facts)
  const tools = adapter.getToolDefinitions(context)
  expect(tools.length).toBeGreaterThan(0)
  return { prompt: buildPromptHash(prompt), tools, scope: buildToolScopeHash(context as any, adapter, tools),
    snapshot: buildToolScopeSnapshot(context as any, adapter, tools) }
}

describe('chat knowledge startup', () => {
  it.each(['classic', 'two_rail'])('keeps the full prompt hash and %s offer before knowledge arrives', async surface => {
    const full = transcript()
    full.messages.splice(1, 0, { role: 'user', content: knowledge.content })
    full.sources[1]!.message_index = 2
    full.sources.splice(1, 0, { message_index: 1, source_identity: knowledge.identity,
      origin: 'runtime_transcript', provenance: 'runtime_context' })
    const startup = transcript()
    let finish!: (value: Awaited<ChatKnowledgeRead>) => void
    const read: ChatKnowledgeRead = new Promise(resolve => { finish = resolve })
    const joined = joinChatKnowledge(startup, read)
    expect(snapshot(startup, surface)).toEqual(snapshot(full, surface))
    finish({ status: 'fulfilled', value: knowledge })
    await joined
    expect(startup).toEqual(full)
  })

  it('propagates cancellation without inserting a partial message', async () => {
    const startup = transcript()
    const reason = new CanonicalAgentUserCancelledError()
    await expect(joinChatKnowledge(startup, Promise.resolve({ status: 'rejected', reason }))).rejects.toBe(reason)
    expect(startup).toEqual(transcript())
  })
})
