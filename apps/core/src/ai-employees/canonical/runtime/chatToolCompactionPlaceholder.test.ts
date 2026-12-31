import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../../services/AIService'
import { chatToolCompactionPlaceholder, type ChatToolCompactionSourceMetadata } from './chatToolCompactionPlaceholder'

const metadata = (provenance: ChatToolCompactionSourceMetadata['provenance'], source_identity = 'agent_session_step:step-7:tool_result'): ChatToolCompactionSourceMetadata => ({
  provenance, source_identity, source_run_ref: 'agent_session_run:run-4', source_turn_ref: 'chat_turn:turn-9',
})

describe('chatToolCompactionPlaceholder', () => {
  it('projects large structured calls and results while preserving original messages', () => {
    const call: ChatMessage = { role: 'assistant', content: JSON.stringify({ type: 'tool_call', tool_use_id: 'call-1', tool: 'workspace_read',
      payload: { domain: 'knowledge', record_ref: 'knowledge:record-18', query: 'x'.repeat(12000) } }) }
    const result: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_result', tool_use_id: 'call-1', tool: 'workspace_read', status: 'success',
      result: { record_ref: 'knowledge:record-18', records: [{ text: 'y'.repeat(12000) }] } }) }
    const beforeCall = call.content, beforeResult = result.content
    const projectedCall = chatToolCompactionPlaceholder(call, metadata('structured_tool_call', 'agent_session_step:step-7:tool_call'))!
    const projectedResult = chatToolCompactionPlaceholder(result, metadata('structured_tool_result'))!
    expect(JSON.parse(projectedCall.line)).toMatchObject({ tools: [{ tool: 'workspace_read', tool_use_id: 'call-1', object_ref: 'knowledge:record-18', step_ref: 'agent_session_step:step-7' }], instruction_authority: false, full_text_retained: true })
    expect(JSON.parse(projectedResult.line)).toMatchObject({ tools: [{ status: 'success', object_ref: 'knowledge:record-18', source_ref: 'agent_session_step:step-7:tool_result' }] })
    expect(projectedCall.line).not.toMatch(/[\r\n]/u)
    expect(projectedCall.message.content.length).toBeLessThan(1000)
    expect(projectedResult.message.content.length).toBeLessThan(1000)
    expect(call.content).toBe(beforeCall)
    expect(result.content).toBe(beforeResult)
  })

  it('projects every batch sibling and keeps each tool id, name, status and direct reference', () => {
    const calls: ChatMessage = { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [
      { tool_use_id: 'call-a', tool: 'workspace_read', payload: { record_ref: 'record:a', query: 'a'.repeat(7000) } },
      { tool_use_id: 'call-b', tool: 'connected_system_read', payload: { object_ref: 'object:b', query: 'b'.repeat(7000) } },
    ] }) }
    const callOutput = chatToolCompactionPlaceholder(calls, metadata('structured_tool_call', 'agent_session_step:step-7:tool_call'))!
    const projectedCalls = JSON.parse(callOutput.message.content)
    expect(projectedCalls.tool_calls).toHaveLength(2)
    expect(projectedCalls.tool_calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool_use_id: 'call-a', tool: 'workspace_read', payload: expect.objectContaining({ object_ref: 'record:a' }) }),
      expect.objectContaining({ tool_use_id: 'call-b', tool: 'connected_system_read', payload: expect.objectContaining({ object_ref: 'object:b' }) }),
    ]))
    expect(callOutput.message.content.length).toBeLessThan(2000)

    const message: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
      { tool_use_id: 'a', tool: 'workspace_read', status: 'success', result: { object_ref: 'object:alpha', body: 'a'.repeat(7000) } },
      { tool_use_id: 'b', tool: 'connected_system_read', status: 'partial', result: { entity_id: 'entity:beta', body: 'b'.repeat(7000) } },
    ] }) }
    const output = chatToolCompactionPlaceholder(message, metadata('structured_tool_result', 'persisted_tool_results'))!
    const projected = JSON.parse(output.message.content)
    expect(projected.type).toBe('tool_results')
    expect(projected.tool_results).toHaveLength(2)
    expect(projected.tool_results).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool_use_id: 'a', tool: 'workspace_read', status: 'success', result: expect.objectContaining({ object_ref: 'object:alpha' }) }),
      expect.objectContaining({ tool_use_id: 'b', tool: 'connected_system_read', status: 'partial', result: expect.objectContaining({ object_ref: 'entity:beta' }) }),
    ]))
    expect(JSON.parse(output.line).tools).toHaveLength(2)
    expect(JSON.parse(output.line).tools.every((wire: { step_ref: string | null; source_ref: string }) => wire.step_ref === null && wire.source_ref === 'persisted_tool_results')).toBe(true)
    expect(output.message.content.length).toBeLessThan(2000)
  })

  it('keeps one catalog line per queue entry when a waiting result is compacted', () => {
    const message: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_result', tool_use_id: 'queue', tool: 'workspace_read', status: 'success',
      result: { records: [{ waiting_on_you: { status: 'available', returned_count: 2, total_count: 2, complete: true, continue: null,
        question_count: 1, info_count: 1, records: [
          { id: 'decision', title: 'TEST question', kind: 'task', is_task_or_decision: true, is_test: true, reason: 'x'.repeat(6000) },
          { id: 'notice', title: 'TEST notice', kind: 'info', is_task_or_decision: false, is_test: false, reason: 'y'.repeat(6000) },
        ] } }] } }) }
    const before = message.content
    const output = chatToolCompactionPlaceholder(message, metadata('structured_tool_result'))!
    const entries = [{ title: 'TEST question', kind: 'task', is_task_or_decision: true, is_test: true },
      { title: 'TEST notice', kind: 'info', is_task_or_decision: false, is_test: false }]
    const projected = JSON.parse(output.message.content)
    expect(projected.result.entries).toEqual(entries)
    expect(JSON.parse(output.line).tools[0].entries).toEqual(entries)
    expect(output.line).not.toMatch(/[\r\n]/u)
    expect(output.message.content.length).toBeLessThan(1000)
    expect(message.content).toBe(before)
  })

  it('reads the former question field of an older stored queue result', () => {
    const message: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_result', tool_use_id: 'queue', tool: 'workspace_read', status: 'success',
      result: { records: [{ waiting_on_you: { status: 'available', records: [
        { title: 'OLD question', kind: 'task', question: true, is_test: false, reason: 'x'.repeat(6000) },
      ] } }] } }) }
    expect(JSON.parse(chatToolCompactionPlaceholder(message, metadata('structured_tool_result'))!.line).tools[0].entries)
      .toEqual([{ title: 'OLD question', kind: 'task', is_task_or_decision: true, is_test: false }])
  })

  it('does not guess from search records, mismatched refs, prose, malformed envelopes or untrusted metadata', () => {
    const search: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_result', tool_use_id: 'search', tool: 'workspace_read', status: 'success',
      result: { records: [{ id: 'first' }, { id: 'second' }] } }) }
    const conflict: ChatMessage = { role: 'assistant', content: JSON.stringify({ type: 'tool_call', tool_use_id: 'c', tool: 'workspace_read', payload: { id: 'one', record_ref: 'two' } }) }
    const prose: ChatMessage = { role: 'user', content: 'The tool_result had a lot of records.' }
    const malformed: ChatMessage = { role: 'user', content: '{"type":"tool_result","type":"tool_call"}' }
    expect(chatToolCompactionPlaceholder(search, metadata('structured_tool_result'))!.line).not.toContain('"object_ref"')
    expect(chatToolCompactionPlaceholder(conflict, metadata('structured_tool_call', 'agent_session_step:step-7:tool_call'))!.line).not.toContain('"object_ref"')
    expect(chatToolCompactionPlaceholder(prose, metadata('structured_tool_result'))).toBeNull()
    expect(chatToolCompactionPlaceholder(malformed, metadata('structured_tool_result'))).toBeNull()
    expect(chatToolCompactionPlaceholder(search, metadata('assistant_output'))).toBeNull()
  })
})
