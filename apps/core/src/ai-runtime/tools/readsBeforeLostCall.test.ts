import { expect, it, vi } from 'vitest'
vi.mock('../../config/env', () => ({ env: {} }))
vi.mock('../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { workspaceReadBatchSchema, workspaceReadSingleSchema } from '../../ai-employees/canonical/tools/schemas'
import { ToolCallNormalizer } from './ToolCallNormalizer'

// The seven originals of 27 to 29 December, with neutral names. Structure, breaks and endings are unchanged.
const originals = [
  '{"reads": [{"domain": "contact", "read_mode": "list", "answer_contract": "list", "name": "Ada Probe"}], "status_message":: [{"domain": "email", "read_mode": "list", "answer_contract": "list", "participants": [{"name": "Ada Probe", "role": "sender"}], "direction": "inbound", "order_by": "newest_first", "include_latest_body": true}], "status_message": "Ich schaue nach."}',
  '{"reads": [{"domain": "chat", "read_mode": "thread_recency", "answer_contract": "list"}], "status_message":: "note create", "status_message":: ',
  '{"reads": [{"domain": "knowledge", "read_mode": "search", "answer_contract": "research", "question": "Testring Nummer"}], "status_message":: [{"domain": "note", "read_mode": "search", "answer_contract": "list", "query": "Testring"}], "status_message":: [{"domain": "chat", "read_mode": "topic_search", "answer_contract": "research", "question": "Testring"}], "status_message": "Ich suche."}',
  '{"reads": [{"domain": "task", "read_mode": "open_enumeration", "answer_contract": "aggregate", "assignee": {"me": true}}], "status_message":: "Ada Probe", "view": "original"}',
  '{"reads": [{"domain": "contact", "read_mode": "detail", "answer_contract": "list", "record_ref": "Contact 1"}], "status_message":: ',
  '{"reads": [{"domain": "product_help", "read_mode": "search", "answer_contract": "explain", "locale": "de", "query": "Quellen [1] in der Antwort"}], "status_message":: [{"domain": "knowledge", "category": "dev", "read_mode": "search", "answer_contract": "research", "question": "Sync Status?"}], "status_message": "Ich prüfe."}',
  '{"reads": [{"domain": "email", "read_mode": "detail", "answer_contract": "fact", "record_refs": ["Email message 1"]}, {"domain": "email", "read_mode": "thread", "answer_contract": "research", "topic_terms": ["Probe Website"]}], "status_message":: "web browser open URL", "status_message": "Ich prüfe die Seite"}',
]
const normalized = (text: string, name = 'workspace_read', more: object = {}) =>
  new ToolCallNormalizer().fromOpenAIChat({ tool_calls: [Object.defineProperties({ id: 'call-1', type: 'function', function: { name, arguments: text } },
    Object.fromEntries(Object.entries(more).map(([key, value]) => [key, { value, enumerable: false }])))] })[0]!

it.each(originals.map((text, index) => [index + 1, text] as const))('runs the complete reads of original %i, and nothing that stood behind them', (_, text) => {
  const call = normalized(text)
  expect(call).toMatchObject({ lost_call: true, raw_arguments_text: text })
  expect(call.validation_error).toBeUndefined()
  expect(call.arguments_json).toEqual({ reads: JSON.parse(text.slice(text.indexOf('['), text.indexOf(', "status_message"::'))) })
  expect(workspaceReadBatchSchema.safeParse(call.arguments_json).success).toBe(true)
  // A sign such as "Contact 1" is resolved to its reference before the reader checks it.
  const reads = (call.arguments_json as { reads: Record<string, unknown>[] }).reads.map(read => ({ ...read,
    ...(read.record_ref ? { record_ref: 'contact:22222222-2222-4222-8222-222222222222' } : {}),
    ...(read.record_refs ? { record_refs: ['email_message:22222222-2222-4222-8222-222222222222'] } : {}) }))
  for (const read of reads) expect(workspaceReadSingleSchema.safeParse(read).error?.issues ?? []).toEqual([])
})

it('refuses every other break, and never runs anything but reads', () => {
  const reads = '{"reads": [{"domain": "task", "read_mode": "open_enumeration", "answer_contract": "list"}]'
  for (const text of [reads + ', "status_message": ', reads + ', "page":: "next"}', reads + '', reads.replace('}]', ']') + ', "status_message":: ',
    '{"reads": [], "status_message":: ', '{"reads": "[]", "status_message":: ', '{"tenant_id": "x", ' + reads.slice(1) + ', "status_message":: ',
    '{"reads": [{"domain": "task",}], "status_message":: ']) {
    expect(normalized(text), text).toMatchObject({ arguments_json: {}, validation_error: { code: 'TOOL_ARGUMENTS_INVALID_JSON' } })
  }
  expect(normalized(originals[0]!, 'execute').validation_error?.code).toBe('TOOL_ARGUMENTS_INVALID_JSON')
})

it('keeps the pieces of the stream on a broken call only, and never where they could be written out with it', () => {
  const pieces = [{ index: 0, function: { arguments: '{"reads"' } }]
  for (const text of [originals[0]!, '{"reads": [']) {
    const call = normalized(text, 'workspace_read', { raw_tool_deltas: pieces })
    expect(call.raw_tool_deltas).toBe(pieces)
    expect(JSON.stringify(call)).not.toContain('raw_tool_deltas')
  }
  expect(normalized('{"reads": [{"domain": "task"}]}', 'workspace_read', { raw_tool_deltas: pieces }).raw_tool_deltas).toBeUndefined()
})
