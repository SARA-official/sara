import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it } from 'vitest'
import { isPlainLeanMemoryPassWire, memoryPassWireFromSerializedRequest, persistChatMemoryPassWire, readChatMemoryPassLogicalCheckpoint } from './chatMemoryPassWire'
import { runtimeEventDedupId } from './emitRuntimeEvent'

const source = { tenantId: 'tenant-test', turnId: 'turn-test', sourceRunId: 'run-test',
  sessionId: 'session-test', threadId: 'thread-test', userMessageId: 'message-test', requestedByUserId: 'actor-test' }
const body = { model: 'physical-alias', instructions: 'System\nÄ', input: [
  { role: 'user', content: [{ type: 'input_text', text: 'Frage\n„x“' }] },
] }
const capture = (request = body) => memoryPassWireFromSerializedRequest({ requestBody: JSON.stringify(request),
  model: 'canonical-model', protocol: 'openai_responses' })

function fixture() {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    return { rows: [] }
  } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}

describe('source-run memory-pass wire', () => {
  it('selects the logical checkpoint by its scalar source key and retains the JSON authority checks', async () => {
    const { db, queries } = fixture()
    const before = '2026-11-16T13:00:00Z'
    const checkpointId = 'checkpoint-test'
    try {
      await expect(readChatMemoryPassLogicalCheckpoint(db, source, { before, checkpointId }))
        .rejects.toThrow('MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE')
      expect(queries).toHaveLength(1)
      const [query] = queries
      expect(query.sql).toBe('select "id", "metadata" from "agent_session_context_block" where "tenant_id" = $1 and "session_id" = $2 and "block_type" = $3 and "owner_source_message_id" = $4 and metadata->>\'schema\'=\'sara.chat-sent-transcript.v1\' and metadata->>\'thread_id\'=$5 and metadata->>\'actor_user_id\'=$6 and metadata->>\'source_message_id\'=$7 and metadata->\'run_ids\' @> $8::jsonb and "created_at" <= $9::timestamptz and "id" = $10 order by "created_at" desc, "id" desc limit $11')
      expect(query.parameters).toEqual([source.tenantId, source.sessionId, 'chat_sent_transcript',
        source.userMessageId, source.threadId, source.requestedByUserId, source.userMessageId,
        JSON.stringify([source.sourceRunId]), before, checkpointId, 1])
    } finally { await db.destroy() }
  })

  it('retains physical text fragments and canonical model identity without constructing a new request', () => {
    expect(capture()).toEqual({ source_kind: 'plain_lean', tools_json: '[]', catalog: [], model: 'canonical-model', protocol: 'openai_responses',
      system_json: JSON.stringify(body.instructions), messages_json: [{ segments: [JSON.stringify(body.input[0])], images: [] }] })
  })

  it.each(['lean', 'tool'])('uses one source-bound upsert key for repeated %s MAIN requests', async kind => {
    const { db, queries } = fixture()
    const wire = kind === 'lean' ? capture() : { tools_json: '[{"name":"workspace_read"}]',
      messages_json: [{ segments: ['{"role":"tool","content":"result"}'], images: [] }],
      model: 'canonical-model', protocol: 'openai_responses', catalog: [{ name: 'workspace_read' }] }
    try {
      await persistChatMemoryPassWire(db, { source, generation: 0, wire })
      await persistChatMemoryPassWire(db, { source, generation: 1, wire })
      const expectedId = runtimeEventDedupId('chat-memory-pass-wire', source.tenantId, source.sourceRunId)
      expect(queries).toHaveLength(2)
      for (const query of queries) {
        expect(query.sql).toContain('on conflict ("id") do update set "generation"')
        expect(query.parameters[0]).toBe(expectedId)
        expect(query.parameters).toContain(source.tenantId)
        expect(query.parameters).toContain(source.sessionId)
        expect(query.parameters).toContainEqual({ schema: 'sara.chat-memory-pass-wire.v1', source, wire })
      }
      expect(new Set(queries.map(query => query.parameters[0])).size).toBe(1)
    } finally { await db.destroy() }
  })

  it('captures chat-completions and Anthropic message/system fields as serialized', () => {
    const messages = [{ role: 'user', content: 'Exact\ntext' }]
    const system = [{ type: 'text', text: 'System' }]
    const wire = memoryPassWireFromSerializedRequest({ requestBody: JSON.stringify({ messages, system }), model: 'm', protocol: 'anthropic_messages' })
    expect(wire.messages_json).toEqual([{ segments: [JSON.stringify(messages[0])], images: [] }])
    expect(wire.system_json).toBe(JSON.stringify(system))
  })

  it('recognizes only the trusted plain-Lean structural shape, including legacy unmarked captures', () => {
    const future = capture(), { source_kind: _kind, ...legacy } = future
    expect(isPlainLeanMemoryPassWire(future)).toBe(true)
    expect(isPlainLeanMemoryPassWire(legacy)).toBe(true)
    expect(isPlainLeanMemoryPassWire({ ...future, model_projection: {} })).toBe(false)
    expect(isPlainLeanMemoryPassWire({ ...future, owner_prefix: 'full-context' })).toBe(false)
    expect(isPlainLeanMemoryPassWire({ ...future, tools_json: '[{"name":"workspace_read"}]' })).toBe(false)
    expect(isPlainLeanMemoryPassWire({ ...future, source_kind: 'full_context' })).toBe(false)
    expect(isPlainLeanMemoryPassWire({ ...future, messages_json: [{ segments: ['{"role":"tool","content":"not plain"}'], images: [] }] })).toBe(false)
    expect(isPlainLeanMemoryPassWire({ ...future, messages_json: [{ segments: ['{}'], images: [{ asset_id: 'image' }] }] })).toBe(false)
  })

  it.each([
    { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,TEST' }] }] },
    { input: [{ type: 'input_image', image_url: 'data:image/png;base64,TEST' }] },
  ])('refuses image carriers rather than copying image bytes into the text snapshot', request => {
    expect(() => memoryPassWireFromSerializedRequest({ requestBody: JSON.stringify(request), model: 'm', protocol: 'openai_responses' }))
      .toThrow('MEMORY_PASS_LEAN_WIRE_NON_TEXT_CONTENT')
  })
})
