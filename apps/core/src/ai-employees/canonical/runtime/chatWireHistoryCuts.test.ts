import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../../services/AIService'
import { projectChatWireHistoryCuts } from './chatWireHistoryCuts'

const saved = 'e8717085-908b-4542-a497-ce4f3e4f98c4'
const json = (message: ChatMessage) => JSON.parse(message.content)
function fixture() {
  const messages: ChatMessage[] = [], metadata = new WeakMap<ChatMessage, any>()
  const add = (role: ChatMessage['role'], value: unknown, step: string, kind: 'call' | 'result') => {
    const message: ChatMessage = { role, content: JSON.stringify(value) }
    messages.push(message)
    metadata.set(message, { provenance: `structured_tool_${kind}`, source_identity: `agent_session_step:${step}:tool_${kind}`,
      source_run_ref: 'agent_session_run:run' })
    return message
  }
  const pair = (id: string, tool = 'workspace_read', result: unknown = { records: ['original body'] }, status = 'success') => {
    const call = add('assistant', { type: 'tool_call', tool_use_id: id, tool, payload: { content: 'original arguments'.repeat(100) }, assistant_content: 'Reading' }, id, 'call')
    const output = add('user', { type: 'tool_result', tool_use_id: id, tool, status, result }, id, 'result')
    return { call, output }
  }
  return { messages, metadata, add, pair, project: () => projectChatWireHistoryCuts(messages, message => metadata.get(message)) }
}

describe('provider-only historical write and consumed-result references', () => {
  it('projects old successful message writes, retains latest step, native IDs, voice and original bytes', () => {
    const f = fixture()
    f.pair('old', 'chat_message_create', JSON.stringify({ status: 'executed', message: { id: saved } }))
    const latest = f.pair('latest', 'chat_message_create', { message_id: saved })
    const before = JSON.stringify(f.messages), projected = f.project()
    expect(json(projected[0]!).payload).toMatchObject({ object_ref: `chat_message:${saved}`,
      step_ref: 'agent_session_step:old', source_ref: 'agent_session_step:old:tool_call', full_text_retained: true })
    expect(json(projected[0]!).assistant_content).toBe('Reading')
    expect(json(projected[1]!).result).toMatchObject({ object_ref: `chat_message:${saved}`, type: 'tool_transcript_reference' })
    expect(projected[2]!.content).toBe(latest.call.content)
    expect(projected[3]!.content).toBe(latest.output.content)
    expect(JSON.stringify(f.messages)).toBe(before)
    expect(f.project()).toEqual(projected)
  })

  it('uses authoritative artifact/revision refs but keeps unknown and contradictory write arguments', () => {
    const f = fixture()
    f.pair('good', 'artifact_create', { schema: 'sara.artifact-receipt.v1', receipt: { artifact_ref: 'art_abc123', revision_ref: 'rev_one' }, message_part: { artifact_ref: 'art_abc123' } })
    const wrong = f.pair('wrong', 'artifact_create', { schema: 'sara.artifact-receipt.v1', receipt: { artifact_ref: 'art_abc123' }, message_part: { artifact_ref: 'art_other' } })
    const unknown = f.pair('unknown', 'chat_message_create', { id: saved })
    f.pair('latest')
    const projected = f.project()
    expect(json(projected[0]!).payload).toMatchObject({ object_ref: 'art_abc123', revision_ref: 'rev_one' })
    expect(projected[2]!.content).toBe(wrong.call.content)
    expect(projected[4]!.content).toBe(unknown.call.content)
  })

  it('reduces superseded failures to errors and pointers, preserving the latest unresolved failure', () => {
    const f = fixture()
    f.pair('bad', 'artifact_create', { error_code: 'SCHEMA_VALIDATION_FAILED', message: 'long schema failure'.repeat(100) }, 'error')
    const latest = f.pair('bad-again', 'artifact_create', { error_code: 'SCHEMA_VALIDATION_FAILED', message: 'still open' }, 'error')
    const projected = f.project()
    expect(json(projected[0]!).payload).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', superseded: true })
    expect(json(projected[1]!).result).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', step_ref: 'agent_session_step:bad', full_text_retained: true })
    expect(json(projected[1]!).status).toBe('error')
    expect(projected[2]!.content).toBe(latest.call.content)
    expect(projected[3]!.content).toBe(latest.output.content)
  })

  it('reuses Lean-Wire for consumed old successful read results while preserving call arguments', () => {
    const f = fixture(), read = f.pair('read')
    f.pair('latest')
    const projected = f.project()
    expect(projected[0]!.content).toBe(read.call.content)
    expect(json(projected[1]!)).toMatchObject({ tool_use_id: 'read', tool: 'workspace_read', status: 'success',
      result: { type: 'tool_transcript_reference', step_ref: 'agent_session_step:read', source_ref: 'agent_session_step:read:tool_result' } })
  })

  it('keeps untrusted, ambiguous, mismatched, unordered and source-less pairs unchanged', () => {
    for (const variation of ['untrusted', 'duplicate', 'mismatched', 'source-less', 'cross-run', 'reverse']) {
      const f = fixture(), pair = f.pair('old', 'chat_message_create', { message_id: saved })
      if (variation === 'untrusted') f.metadata.get(pair.call).provenance = 'assistant_output'
      if (variation === 'duplicate') f.add('assistant', json(pair.call), 'duplicate', 'call')
      if (variation === 'mismatched') pair.output.content = JSON.stringify({ ...json(pair.output), tool: 'artifact_create' })
      if (variation === 'source-less') f.metadata.get(pair.output).source_identity = 'unknown'
      if (variation === 'cross-run') f.metadata.get(pair.output).source_run_ref = 'agent_session_run:other'
      if (variation === 'reverse') f.messages.reverse()
      f.pair('latest')
      expect(f.project()).toEqual(f.messages)
    }
  })

  it('projects batch leaves independently without changing native ids or unmatched call arguments', () => {
    const f = fixture()
    const calls = [{ tool_use_id: 'a', tool: 'chat_message_create', payload: { content: 'body' } }, { tool_use_id: 'b', tool: 'workspace_read', payload: { query: 'x' } }]
    f.add('assistant', { type: 'tool_calls', tool_calls: calls }, 'batch', 'call')
    f.add('user', { type: 'tool_results', tool_results: [{ tool_use_id: 'a', tool: 'chat_message_create', status: 'success', result: { message_id: saved } }, { tool_use_id: 'b', tool: 'workspace_read', status: 'success', result: 'read body' }] }, 'batch', 'result')
    f.pair('latest')
    const projected = f.project()
    expect(json(projected[0]!).tool_calls[0].payload.object_ref).toBe(`chat_message:${saved}`)
    expect(json(projected[0]!).tool_calls[1]).toEqual(calls[1])
    expect(json(projected[1]!).tool_results.map((leaf: any) => leaf.tool_use_id)).toEqual(['a', 'b'])
    expect(json(projected[1]!).tool_results.every((leaf: any) => leaf.result.type === 'tool_transcript_reference')).toBe(true)
  })

  it('preserves echo removal from an earlier projection while using authoritative original results', () => {
    const f = fixture(), old = f.pair('old', 'artifact_create', { schema: 'sara.artifact-receipt.v1', receipt: { artifact_ref: 'art_abc123' } })
    old.output.content = JSON.stringify({ ...json(old.output), payload: json(old.call).payload })
    f.pair('latest')
    const output = f.messages.map(message => {
      const value = json(message)
      if (value.type === 'tool_result') delete value.payload
      const clone = { ...message, content: JSON.stringify(value) }
      f.metadata.set(clone, f.metadata.get(message))
      return clone
    })
    const projected = projectChatWireHistoryCuts(output, message => f.metadata.get(message), f.messages)
    expect(json(projected[0]!).payload.object_ref).toBe('art_abc123')
    expect(json(projected[1]!).result.object_ref).toBe('art_abc123')
    expect(json(projected[1]!)).not.toHaveProperty('payload')
  })

  it('uses exact original evidence after earlier projections and handles prior_write_receipt safely', () => {
    const f = fixture(), old = f.pair('old', 'chat_message_create', { message_id: saved })
    f.pair('latest')
    const receipt = { ...old.output, content: JSON.stringify({ type: 'prior_write_receipt', tool: 'chat_message_create', delivered_message_id: saved, payload: { content: 'old body' }, receipt: { message_id: saved } }) }
    f.metadata.set(receipt, f.metadata.get(old.output))
    const projected = projectChatWireHistoryCuts([receipt, ...f.messages.slice(2)], message => f.metadata.get(message), f.messages)
    expect(json(projected[0]!).payload).toMatchObject({ object_ref: `chat_message:${saved}`, step_ref: 'agent_session_step:old' })
    expect(json(projected[0]!).receipt).toEqual({ message_id: saved })
    const wrong = { ...receipt, content: receipt.content.replace(saved, '00000000-0000-4000-8000-000000000000') }
    f.metadata.set(wrong, f.metadata.get(old.output))
    expect(projectChatWireHistoryCuts([wrong], message => f.metadata.get(message), f.messages)[0]!.content).toBe(wrong.content)
  })
})
