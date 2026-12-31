import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../../services/AIService'
import { projectChatWireCuts, projectRepeatedToolResultValues, reconcileRepeatedToolResultValues } from './chatWireCuts'

function fixture() {
  const metadata = new WeakMap<ChatMessage, any>()
  const messages: ChatMessage[] = []
  const add = (role: ChatMessage['role'], value: unknown, provenance?: string, source?: string, origin?: string) => {
    const message: ChatMessage = { role, content: typeof value === 'string' ? value : JSON.stringify(value) }
    messages.push(message)
    if (provenance) metadata.set(message, { provenance, source_identity: source ?? `source:${messages.length}`,
      source_run_ref: 'agent_session_run:run', source_origin: origin ?? 'runtime_transcript' })
    return message
  }
  const project = () => projectChatWireCuts(messages, message => metadata.get(message))
  return { metadata, messages, add, project }
}
const call = (id: string, payload: unknown, tool = 'workspace_read') => ({ type: 'tool_call', tool, tool_use_id: id, payload })
const result = (id: string, payload: unknown, tool = 'workspace_read', value: unknown = 'retained result') =>
  ({ type: 'tool_result', tool, tool_use_id: id, status: 'success', payload, result: value })
const json = (message: ChatMessage) => JSON.parse(message.content)

describe('provider-only exact wire cuts', () => {
  it('removes only the exact result payload echo while retaining the native pair and original bytes', () => {
    const f = fixture(), payload = { record_ref: 'asset:1', text: 'long request'.repeat(100) }
    f.add('assistant', call('one', payload), 'structured_tool_call')
    f.add('user', result('one', payload), 'structured_tool_result')
    const before = JSON.stringify(f.messages)
    const projected = f.project()
    expect(projected).toHaveLength(2)
    expect(json(projected[0]!).payload).toEqual(payload)
    expect(json(projected[1]!)).toEqual({ type: 'tool_result', tool: 'workspace_read', tool_use_id: 'one',
      status: 'success', result: 'retained result', payload_delivery: 'identical_to_preceding_tool_call.payload' })
    expect(JSON.stringify(f.messages)).toBe(before)
    expect(f.project()).toEqual(projected)
  })

  it('removes current-run payload echoes without source identities while retaining coverage in full', () => {
    const f = fixture(), payload = { query: 'current source' }, coverage = [{ complete: false, remaining: 2 }]
    const calls = f.add('assistant', { type: 'tool_calls', tool_calls: [call('a', payload), call('b', payload)] }, 'structured_tool_call')
    const results = f.add('user', { type: 'tool_results', tool_results: [
      { ...result('a', payload), read_coverage: coverage }, { ...result('b', payload), read_coverage: coverage },
    ] }, 'structured_tool_result')
    for (const message of [calls, results]) f.metadata.get(message).source_identity = null
    const before = JSON.stringify(f.messages), projected = f.project()
    expect(json(projected[0]!)).toEqual(json(calls))
    for (const wrapper of json(projected[1]!).tool_results) {
      expect(wrapper).not.toHaveProperty('payload')
      expect(wrapper.payload_delivery).toBe('identical_to_preceding_tool_call.payload')
      expect(wrapper.read_coverage).toEqual(coverage)
      expect(wrapper.result).toBe('retained result')
    }
    expect(JSON.stringify(f.messages)).toBe(before)
  })

  it('refuses identity-free pairs without authoritative matching runtime-run metadata', () => {
    for (const variation of ['cross_run', 'missing_run', 'unknown_origin']) {
      const f = fixture(), payload = { query: 'current source' }
      const request = f.add('assistant', call('a', payload), 'structured_tool_call')
      const response = f.add('user', result('a', payload), 'structured_tool_result')
      for (const message of [request, response]) f.metadata.get(message).source_identity = null
      if (variation === 'cross_run') f.metadata.get(response).source_run_ref = 'agent_session_run:other'
      if (variation === 'missing_run') for (const message of [request, response]) f.metadata.get(message).source_run_ref = null
      if (variation === 'unknown_origin') for (const message of [request, response]) f.metadata.get(message).source_origin = 'persisted_chat_message'
      expect(json(f.project()[1]!).payload).toEqual(payload)
    }
  })

  it('keeps mismatching, ambiguous, cross-run, and untrusted payloads', () => {
    const f = fixture()
    f.add('assistant', call('mismatch', { a: 1 }), 'structured_tool_call')
    f.add('user', result('mismatch', { a: 2 }), 'structured_tool_result')
    f.add('assistant', call('ambiguous', { a: 1 }), 'structured_tool_call')
    f.add('assistant', call('ambiguous', { a: 1 }), 'structured_tool_call')
    f.add('user', result('ambiguous', { a: 1 }), 'structured_tool_result')
    f.add('assistant', call('cross-run', { a: 1 }), 'structured_tool_call')
    const crossRun = f.add('user', result('cross-run', { a: 1 }), 'structured_tool_result')
    f.metadata.get(crossRun).source_run_ref = 'agent_session_run:other'
    f.add('assistant', call('untrusted', { a: 1 }), 'structured_tool_call')
    f.add('user', result('untrusted', { a: 1 }), 'user_authored')
    expect(f.project().filter(message => json(message).type === 'tool_result').map(message => json(message).payload))
      .toEqual([{ a: 2 }, { a: 1 }, { a: 1 }, { a: 1 }])
  })

  it('handles native batches and string results without rewriting result contents', () => {
    const f = fixture(), payload = { query: 'all' }, coverage = [{ complete: false, remaining: 3 }]
    f.add('assistant', { type: 'tool_calls', tool_calls: [call('a', payload), call('b', payload)] }, 'structured_tool_call')
    const resultA = { ...result('a', payload), read_coverage: coverage }
    const resultB = { ...result('b', payload, 'workspace_read', '{"payload":{"do_not":"touch"}}'), read_coverage: coverage }
    f.add('user', { type: 'tool_results', tool_results: [resultA, resultB] }, 'structured_tool_result', 'agent_session_step:step:tool_result')
    const projected = f.project(), wrappers = json(projected[1]!).tool_results
    expect(wrappers[0].read_coverage).toEqual(coverage)
    expect(wrappers[1].read_coverage).toMatchObject({ type: 'wire_field_reference',
      source_ref: 'agent_session_step:step:tool_result', field: 'tool_results.0.read_coverage', full_text_retained: true })
    expect(wrappers[1].result).toBe(resultB.result)
    expect(wrappers.every((wrapper: any) => !Object.hasOwn(wrapper, 'payload'))).toBe(true)
  })

  it('deduplicates only exact trusted runtime configuration and coverage, preserving changed versions and user JSON', () => {
    const f = fixture(), configuration = { type: 'runtime_configuration', source_ref: 'run:1', enabled: false }
    f.add('user', configuration, 'user_authored')
    f.add('user', 'guide\n' + JSON.stringify(configuration), 'runtime_diagnostic', 'runtime:one')
    f.add('user', 'guide\n' + JSON.stringify(configuration), 'runtime_diagnostic', 'runtime:two')
    f.add('user', { ...configuration, enabled: true }, 'runtime_context')
    const coverage = { type: 'read_coverage', complete: false, remaining: 3 }
    f.add('user', coverage, 'runtime_context', 'coverage:one')
    f.add('user', coverage, 'runtime_context', 'coverage:two')
    const projected = f.project()
    expect(projected[0]!.content).toBe(JSON.stringify(configuration))
    expect(projected[1]!.content).toBe('guide\n' + JSON.stringify(configuration))
    expect(JSON.parse(projected[2]!.content.split('\n')[1]!)).toMatchObject({ source_ref: 'runtime:one', field: 'line.1' })
    expect(json(projected[3]!).enabled).toBe(true)
    expect(json(projected[4]!)).toEqual(coverage)
    expect(json(projected[5]!)).toMatchObject({ source_ref: 'coverage:one', field: 'line.0' })
  })

  it('replaces previous reply details only against the same saved message and exact retained call details', () => {
    const f = fixture(), payload = { content: 'reply', details: 'Exact details' }
    f.add('assistant', call('write', payload, 'chat_message_create'), 'structured_tool_call', 'agent_session_step:write:tool_call')
    f.add('user', result('write', payload, 'chat_message_create', JSON.stringify({ message_id: 'saved' })), 'structured_tool_result')
    const previous = { type: 'previous_reply_metadata', source_role: 'assistant', details: payload.details }
    f.add('user', previous, 'runtime_context', 'chat_message:saved', 'persisted_chat_message')
    f.add('user', { ...previous, details: 'Different' }, 'runtime_context', 'chat_message:saved', 'persisted_chat_message')
    f.add('user', previous, 'runtime_context', 'chat_message:other', 'persisted_chat_message')
    f.add('user', previous, 'user_authored', 'chat_message:saved', 'persisted_chat_message')
    const before = JSON.stringify(f.messages), projected = f.project()
    expect(json(projected[2]!).details).toMatchObject({ type: 'wire_field_reference',
      source_ref: 'chat_message:saved', field: 'message_params.details' })
    for (const index of [3, 4, 5]) expect(json(projected[index]!).details).toBe(json(f.messages[index]!).details)
    expect(JSON.stringify(f.messages)).toBe(before)
  })

  it('uses original transcript evidence after the provider view collapsed a successful native write pair', () => {
    const f = fixture(), payload = { content: 'reply', details: 'Exact details' }
    f.add('assistant', call('write', payload, 'chat_message_create'), 'structured_tool_call', 'agent_session_step:write:tool_call')
    f.add('user', result('write', payload, 'chat_message_create', JSON.stringify({ message_id: 'saved' })), 'structured_tool_result')
    const previous = f.add('user', { type: 'previous_reply_metadata', source_role: 'assistant', details: payload.details },
      'runtime_context', 'chat_message:saved', 'persisted_chat_message')
    const receipt = { role: 'user' as const, content: JSON.stringify({ type: 'prior_write_receipt',
      tool: 'chat_message_create', delivered_message_id: 'saved', payload }) }
    const output = [receipt, previous]
    const before = JSON.stringify(f.messages)
    const projected = projectChatWireCuts(output, message => f.metadata.get(message), f.messages)
    expect(projected).toHaveLength(2)
    expect(json(projected[0]!)).toEqual(json(receipt))
    expect(json(projected[1]!).details).toMatchObject({ type: 'wire_field_reference',
      source_ref: 'chat_message:saved', field: 'message_params.details', full_text_retained: true })
    expect(JSON.stringify(f.messages)).toBe(before)
  })

  it('keeps details when the write has not succeeded or its saved receipt disagrees', () => {
    const f = fixture(), payload = { content: 'reply', details: 'Original' }
    f.add('assistant', call('write', payload, 'chat_message_create'), 'structured_tool_call')
    f.add('user', result('write', payload, 'chat_message_create', { message: { id: 'saved', message_params: { details: 'Different' } } }), 'structured_tool_result')
    f.add('user', { type: 'previous_reply_metadata', source_role: 'assistant', details: 'Original' },
      'runtime_context', 'chat_message:saved', 'persisted_chat_message')
    expect(json(f.project()[2]!).details).toBe('Original')
  })
})

describe('repeated values in provider tool results', () => {
  const warning = 'The returned evidence covers only the requested source and time range. '.repeat(12)
  const sources = Array.from({ length: 10 }, (_, index) => `chat_message:source-${index}-${'a'.repeat(36)}`)
  const batch = (id: string, value: unknown) => ({
    type: 'tool_results',
    tool_results: [result(id, {}, 'workspace_read', JSON.stringify({
      reads: [{ read_id: `${id}/read/0`, result: JSON.stringify(value) }],
    }))],
  })
  const readResult = (message: ChatMessage) =>
    JSON.parse(JSON.parse(json(message).tool_results[0].result).reads[0].result)
  const serverResult = (content: string) => ({
    role: 'user' as const, content,
    __sara_server_envelope_view: { provenance: 'structured_tool_result',
      view_hash: createHash('sha256').update(content).digest('hex') },
  })
  const pointerTo = (toolUseId: string, path: string, value: unknown, readId?: string) => ({
    type: 'wire_field_reference',
    same_as: { tool_use_id: toolUseId, ...(readId ? { read_id: readId } : {}), path },
    content_hash: createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    full_text_retained: true,
  })

  it('points to the first warning and full source list in the earlier read result', () => {
    const f = fixture()
    const first = f.add('user', batch('first', { broker_run_id: 'run-one', result: { warning, source_refs: sources } }),
      'structured_tool_result')
    // Keep the result container distinct, so the two repeated fields are projected separately.
    f.add('user', batch('second', { broker_run_id: 'run-two',
      result: { warning, source_refs: [...sources], page: 2 } }), 'structured_tool_result')
    const before = JSON.stringify(f.messages)
    const projected = projectRepeatedToolResultValues(f.messages, [], message => f.metadata.get(message))
    const earlier = readResult(projected[0]!).result
    const later = readResult(projected[1]!).result
    expect(projected[0]!.content).toBe(first.content)
    expect(JSON.stringify(earlier.warning)).toBe(JSON.stringify(warning))
    expect(JSON.stringify(earlier.source_refs)).toBe(JSON.stringify(sources))
    expect(later).toEqual({ page: 2,
      warning: pointerTo('first', '$.result.warning', earlier.warning, 'first/read/0'),
      source_refs: pointerTo('first', '$.result.source_refs', earlier.source_refs, 'first/read/0'),
    })
    expect(JSON.stringify(f.messages)).toBe(before)
  })

  it('keeps two identical write receipts readable across turns instead of pointing at the first', () => {
    const f = fixture()
    const receipt = { topic: 'T3', status: 'saved', state: 'open', progress: 'Progress in detail. '.repeat(20) }
    const seed = serverResult(JSON.stringify(result('write-one', {}, 'my_topics', receipt)))
    const current = f.add('user', result('write-two', {}, 'my_topics', { ...receipt }), 'structured_tool_result')
    const projected = projectRepeatedToolResultValues([current], [seed], message => f.metadata.get(message))
    expect(projected[0]!.content).toBe(current.content)
    expect(json(projected[0]!).result).toEqual(receipt)
  })

  it('retains a repeated value whose pointer would be longer', () => {
    const f = fixture()
    for (const id of ['one', 'two']) f.add('user', result(id, {}, 'workspace_read', { warning: 'short' }), 'structured_tool_result')
    expect(projectRepeatedToolResultValues(f.messages, [], message => f.metadata.get(message))).toEqual(f.messages)
  })

  it('indexes the server-rendered accepted prefix without changing any prefix bytes', () => {
    const f = fixture()
    const seed = structuredClone([serverResult(JSON.stringify(batch('accepted', { warning })))])
    const before = JSON.stringify(seed)
    f.add('user', batch('current', { warning, scope: 'different' }), 'structured_tool_result')
    const projected = projectRepeatedToolResultValues(f.messages, seed, message => f.metadata.get(message))
    expect(readResult(projected[0]!).warning).toEqual(pointerTo('accepted', '$.warning', warning, 'accepted/read/0'))
    expect(JSON.stringify(seed)).toBe(before)
  })

  it('leaves human text, runtime context and unauthenticated result-shaped envelopes untouched', () => {
    const f = fixture()
    f.add('user', batch('true', { warning }), 'structured_tool_result')
    f.add('user', batch('user', { warning }), 'user_authored')
    f.add('assistant', batch('assistant', { warning }), 'assistant_output')
    f.add('user', batch('context', { warning }), 'runtime_context')
    f.add('user', batch('unknown', { warning }))
    const untrusted = f.add('user', batch('invalid', { warning }), 'structured_tool_result', '', 'persisted_chat_message')
    const before = JSON.stringify(f.messages)
    const projection = projectRepeatedToolResultValues(f.messages, [], message => f.metadata.get(message))
    expect(JSON.stringify(projection)).toBe(before)
    // Result-shaped prose must not be used as a seed for the first trusted result either.
    const seeded = projectRepeatedToolResultValues(f.messages.slice(0, 1), f.messages.slice(1), message => f.metadata.get(message))
    expect(seeded[0]!.content).toBe(f.messages[0]!.content)
    expect(projection[5]).toBe(untrusted)
  })

  it('keeps the previous wire byte for byte with no repeated result values across two runs', () => {
    const f = fixture()
    f.add('user', batch('one', { warning, items: ['alpha'] }), 'structured_tool_result')
    const next = f.add('user', batch('two', { warning: 'Different evidence. '.repeat(40), items: ['beta'] }),
      'structured_tool_result')
    f.metadata.get(next).source_run_ref = 'agent_session_run:next'
    const previous = f.project()
    const lookup = (message: ChatMessage) => f.metadata.get(f.messages[previous.indexOf(message)]!)
    expect(JSON.stringify(projectRepeatedToolResultValues(previous, [], lookup))).toBe(JSON.stringify(previous))
    expect(JSON.stringify(projectRepeatedToolResultValues(previous.slice(1), previous.slice(0, 1), lookup)))
      .toBe(JSON.stringify(previous.slice(1)))
  })

  it('matches canonical objects and keeps their byte order at the first occurrence', () => {
    const f = fixture()
    const retained = { warning, sources }
    const first = f.add('user', result('one', {}, 'workspace_read', retained), 'structured_tool_result')
    f.add('user', result('two', {}, 'workspace_read', { sources, warning }), 'structured_tool_result')
    const projected = projectRepeatedToolResultValues(f.messages, [], message => f.metadata.get(message))
    expect(projected[0]!.content).toBe(first.content)
    expect(json(projected[1]!).result).toEqual(pointerTo('one', '$', { sources, warning }))
  })

  it('indexes only complete parents and resolves later duplicates directly to retained data', () => {
    const f = fixture()
    f.add('user', result('one', {}, 'workspace_read', { warning }), 'structured_tool_result')
    const parent = { warning, short: 'same' }
    for (const id of ['two', 'three']) f.add('user', result(id, {}, 'workspace_read', parent), 'structured_tool_result')
    const projected = projectRepeatedToolResultValues(f.messages, [], message => f.metadata.get(message))
    const expected = { warning: pointerTo('one', '$.warning', warning), short: 'same' }
    expect(json(projected[1]!).result).toEqual(expected)
    expect(json(projected[2]!).result).toEqual(expected)
  })

  it('only uses a value once it is visible outside the existing saved-draft composer boundary', () => {
    const f = fixture()
    const draftId = 'draft-1'
    const draft = { draft_id: draftId, draft_version: 1, state: 'created', sent: false,
      mail_compose: { schema: 'sara.mail-compose-preview.v1', draft_id: draftId, draft_version: 1, body_text: warning } }
    f.add('user', result('draft', {}, 'mail_draft', draft), 'structured_tool_result')
    f.add('user', result('visible', {}, 'workspace_read', { warning }), 'structured_tool_result')
    f.add('user', result('later', {}, 'workspace_read', { warning, page: 2 }), 'structured_tool_result')
    const projected = projectRepeatedToolResultValues(f.messages, [], message => f.metadata.get(message))
    expect(projected[0]!.content).toBe(f.messages[0]!.content)
    expect(projected[1]!.content).toBe(f.messages[1]!.content)
    expect(json(projected[2]!).result.warning).toEqual(pointerTo('visible', '$.warning', warning))
  })

  it('promotes the first surviving copy if capacity removes the original target', () => {
    const f = fixture()
    for (const id of ['one', 'two', 'three']) {
      f.add('user', batch(id, { 'warning.text': [warning, id] }), 'structured_tool_result')
    }
    const before = projectRepeatedToolResultValues(f.messages, [], message => f.metadata.get(message))
      .map(message => serverResult(message.content))
    const capacity = serverResult(JSON.stringify(batch('one', { type: 'capacity_step_reference' })))
    const after = [capacity, ...before.slice(1)]
    const repaired = reconcileRepeatedToolResultValues(before, after)
    expect(repaired[0]).toBe(capacity)
    expect(readResult(repaired[1]!)['warning.text']).toEqual([warning, 'two'])
    expect(readResult(repaired[2]!)['warning.text']).toEqual([
      pointerTo('two', '$["warning.text"][0]', warning, 'two/read/0'), 'three',
    ])
    expect(readResult(before[1]!)['warning.text'][0])
      .toEqual(pointerTo('one', '$["warning.text"][0]', warning, 'one/read/0'))
  })
})
