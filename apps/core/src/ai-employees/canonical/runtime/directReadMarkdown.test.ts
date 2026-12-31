import { describe, expect, it } from 'vitest'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'
import { makeToolCallBatchMessage, makeToolResultBatchMessage, regroupWorkspaceReadResults } from './loopToolSupport'
import { chatMarkdown } from './chatEvidence'
import { directReadFailure, directReadMarkdown } from './directReadMarkdown'

const ref = 'chat_thread:00000000-0000-4000-8000-000000000001'
const key = 'chat_message:00000000-0000-4000-8000-000000000002'
const title = '[TEST] scenario · 84fdb73e01'
const at = '2026-03-01T10:00:00.001Z'
const thread = { ref, title, created_at: at, message_count: 7 }
const common = { provenance: { source_refs: [ref] }, coverage: { returned_count: 1, examined_count: 1, has_more: true } }
const recent = { ...common, read_adapter_meta: { query_shape: 'chat.thread_recency' }, records: [thread] }
const activity = { ...common, read_adapter_meta: { query_shape: 'activity.recents', source_refs: [ref],
  continuation: { supported: false }, limitations: ['Only the latest openings are visible.'] },
  records: [{ ref, object_type: 'chat_thread', title, last_opened_at: at, href: '/chat?conversation=' + ref.slice(12) }] }
const deadline = { records: [], coverage: { returned_count: 0, has_more: true }, read_adapter_meta: {
  query_shape: 'knowledge.deadline_unserved', read_outcome: { status: 'deadline', retryable: true },
  continuation: { supported: true }, source_refs: ['private'] } }

function native(entries: { payload: Record<string, unknown>, raw: unknown, status: 'success' | 'error' }[]) {
  const calls = [{ id: 'group', name: 'workspace_read', payload: { reads: entries.map(e => e.payload) } }]
  const rows = entries.map(({ payload, status, raw }, i) => ({ tool_use_id: 'group/read/' + i, status, payload,
    tool: 'workspace_read', result: JSON.stringify(raw) }))
  const batch = makeToolResultBatchMessage(regroupWorkspaceReadResults(calls, rows, 'chat'), 'chat')
  const converted = fromCanonicalAgentMessages([makeToolCallBatchMessage(calls), batch], { toolReplayMode: 'native' })
  return { wrapper: JSON.parse(batch.content).tool_results[0], text: converted.value.find(m => m.role === 'tool')!.content }
}

describe('direct reads at the native chat boundary', () => {
  it('keeps the proof on the server when conversations and activity share a group', () => {
    const { wrapper, text } = native([
      { payload: { domain: 'chat', read_mode: 'thread_recency', answer_contract: 'list' },
        raw: { result: recent }, status: 'success' },
      { payload: { domain: 'activity', read_mode: 'recents', answer_contract: 'list' },
        raw: { result: activity }, status: 'success' },
    ])
    expect(JSON.stringify(wrapper.read_evidence)).toContain(ref)
    expect(text).toContain('Chat 2026-03-01 11:00:00.001 Vienna')
    expect(text).not.toContain(at)
    // The title is what the user sees in the chat list, including its commit. Addresses stay hidden.
    for (const word of [title, 'last opened', 'No further page', 'Only the latest openings']) expect(text).toContain(word)
    expect(text).not.toMatch(/00000000-|chat_thread:|conversation=|Read evidence \(|group\/read\/|broker_/)
    expect(activity.records[0]?.title).toBe(title)
  })

  it('distinguishes a resumable deadline, a denied source and a provider failure', () => {
    const { text } = native([
      { payload: { domain: 'knowledge', read_mode: 'search', question: 'changes', answer_contract: 'research' },
        raw: { result: deadline }, status: 'success' },
      { payload: { domain: 'knowledge', read_mode: 'object', record_ref: 'broker_reference_12', answer_contract: 'list' },
        raw: { status: 'error', error_code: 'SDK_SOURCE_NOT_AUTHORIZED' }, status: 'error' },
      { payload: { domain: 'chat', read_mode: 'topic_search', question: 'changes', answer_contract: 'list' },
        raw: { error_code: 'UPSTREAM_ERROR', detected: { tool_broker_error: { error_class: 'READ_TIME_BUDGET_EXCEEDED' } },
          corrective_action: 'Keep prior evidence.' }, status: 'error' },
    ])
    for (const word of ['deadline', 'page next', 'Coverage unknown', 'source not authorized', 'do not retry',
      'time limit reached', 'Next: send this read once more, narrower']) expect(text).toContain(word)
    // One next step per failed read. The envelope's own advice beside it named another one.
    expect(text).not.toContain('Keep prior evidence.')
    // The model repeats what it reads, so it gets the meaning and not the code.
    expect(text).not.toMatch(/UPSTREAM_ERROR|READ_TIME_BUDGET_EXCEEDED|SDK_SOURCE|broker_|private|group\/read\//)
  })

  it('never invents a continuation or projects a changed record set as an empty deadline', () => {
    expect(directReadMarkdown({ ...deadline, coverage: { returned_count: 0, has_more: false } })).not.toContain('page next')
    expect(directReadMarkdown({ ...deadline, records: [thread] })).toBeUndefined()
    expect(directReadFailure({ error_code: 'SDK_SOURCE_NOT_AUTHORIZED', result: { records: [thread] } })).toBeUndefined()
    expect(directReadMarkdown({ ...activity, provenance: { source_refs: [] } })).toBeUndefined()
    expect(directReadMarkdown({ ...activity, records: [{ ...activity.records[0], extra: 'not supported' }] })).toBeUndefined()
  })

  it('removes old continuation prompts only for the next exact range of the same original message', () => {
    const part = { ref: key, created_at: at, speaker: 'owner', content: 'abc', chunk_start: 0, chunk_end: 3, content_chars: 6, complete: false }
    const display = (next: typeof part) => chatMarkdown({ ...common,
      coverage: { ...common.coverage, has_more: false }, read_adapter_meta: { query_shape: 'chat.transcript' },
      warnings: [{ message: 'The selected message has 6 characters. This chunk covers positions 0 through 3. Continue with continuation_token for the rest.' }],
      records: [part, next].map(m => ({ ...thread, messages: [m], knowledge_disposition: [] })) }, false)
    const next = { ...part, content: 'def', chunk_start: 3, chunk_end: 6, complete: true }
    const both = display(next)
    // Two parts that meet are one message. What is still missing names the way to it.
    expect(both).toContain('\n> abcdef')
    expect(both).not.toMatch(/page next|Characters|only in part/)
    for (const apart of [display({ ...next, ref: key.slice(0, -1) + '3' }), display({ ...next, chunk_start: 4, content: 'ef' })]) {
      expect(apart).toContain('Characters 1 to 3 of 6, for the rest open `Chat ')
      expect(apart).toContain('only in part')
    }
  })
})

it('separates interrupted change digests from searches and retains the native next-page operation', () => {
  const change = { ...deadline, read_adapter_meta: { ...deadline.read_adapter_meta, query_shape: 'current_state.deadline_unserved' } }
  const { text } = native([
    { payload: { domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list' },
      raw: { result: change }, status: 'success' },
    { payload: { domain: 'chat', read_mode: 'thread_recency', answer_contract: 'list' },
      raw: { result: recent }, status: 'success' },
  ])
  for (const word of ['Change digest', 'page next', 'time window', 'Coverage unknown', 'scenario']) expect(text).toContain(word)
  expect(text).not.toMatch(/deadline_unserved|nextCursor|Further judgments|broker_|tool_broker_session_id/)
  const closed = { ...change, read_adapter_meta: { ...change.read_adapter_meta, read_outcome: { status: 'deadline', retryable: false } } }
  expect(directReadMarkdown(closed)).toContain('Next: send this read once more, narrower')
  expect(directReadMarkdown(closed)).not.toContain('page next')
  expect(directReadMarkdown({ ...change, records: [thread] })).toBeUndefined()
})
