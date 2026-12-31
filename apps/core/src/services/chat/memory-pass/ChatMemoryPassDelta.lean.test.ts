import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { memoryPassWireFromSerializedRequest, readChatMemoryPassDelta, readChatMemoryPassLogicalCheckpoint } from '../../../ai-employees/canonical/runtime/chatMemoryPassWire'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { projectChatMemoryPassDelta } from './ChatMemoryPassRequestBuilder'

const id = (n: number) => `${n.toString().padStart(8, '0')}-1111-4111-8111-111111111111`
const source = { tenantId: id(1), requestedByUserId: id(2), threadId: id(3), sessionId: id(4), turnId: id(5),
  sourceRunId: id(6), userMessageId: id(7), replyMessageId: id(8) }
const older = { ...source, turnId: id(9), sourceRunId: id(10), userMessageId: id(11), replyMessageId: id(12) }
const leanWire = () => memoryPassWireFromSerializedRequest({ requestBody: JSON.stringify({ model: 'native-model',
  messages: [{ role: 'system', content: 'Policy' }, { role: 'user', content: 'HISTORICAL RAW PREFIX MUST NOT REPLAY' }] }),
  model: 'model', protocol: 'openai_chat_completions' })

function fixture(options: { historical?: boolean; foreign?: boolean; fullContext?: boolean } = {}) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver(), sources = options.historical ? [older, source] : [source]
  const captured = leanWire()
  if (options.historical) delete captured.source_kind // Legacy failed Lean pass.
  if (options.fullContext) captured.owner_prefix = 'full context is not a Lean capture'
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from prepared_job job')) return { rows: [] }
    if (query.sql.includes('from chat_turn turn')) return { rows: sources.map((bound, index) => ({ turn_id: bound.turnId,
      source_run_id: bound.sourceRunId, user_message_id: bound.userMessageId, reply_message_id: bound.replyMessageId,
      reply_content: index ? 'Current full reply' : 'Lean delivered reply', reply_created_at: '2026-11-05 18:00:00.123456+00' })) }
    if (query.sql.includes('"agent_session_context_block"')) {
      if (query.parameters.includes('chat_sent_transcript')) {
        if (options.historical && query.parameters.includes(source.userMessageId)) return { rows: [{ id: id(20), metadata: {
          messages: [{ role: 'user', content: 'Current full input' }],
          message_metadata: [{ provenance: 'user_authored', source_identity: `chat_message:${source.userMessageId}` }] } }] }
        return { rows: [] }
      }
      const bound = sources.find(bound => query.parameters.includes(runtimeEventDedupId('chat-memory-pass-wire', bound.tenantId, bound.sourceRunId)))!
      return { rows: [{ id: runtimeEventDedupId('chat-memory-pass-wire', bound.tenantId, bound.sourceRunId), metadata: {
        schema: 'sara.chat-memory-pass-wire.v1', source: { ...bound, ...(options.foreign ? { requestedByUserId: id(99) } : {}) }, wire: captured } }] }
    }
    if (query.sql.includes('"chat_messages" as "message"')) {
      const bound = sources.find(bound => query.parameters.includes(bound.userMessageId))!
      return { rows: [{ id: bound.userMessageId, content: bound === older ? 'Older exact Lean input' : 'Fresh exact Lean input' }] }
    }
    return { rows: [{ id: source.sourceRunId, started_at: '2026-11-05 18:00:00.123456+00' }] }
  } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}

describe('plain-Lean source inventory without a sent-transcript checkpoint', () => {
  it('uses only the exact freshly scoped source user and delivered reply, referencing the existing wire block', async () => {
    const { db, queries } = fixture()
    try {
      const delta = await readChatMemoryPassDelta(db, source), text = JSON.stringify(projectChatMemoryPassDelta(source, delta).body)
      expect(delta.sources[0]!.checkpoint).toMatchObject({ source_kind: 'plain_lean',
        id: runtimeEventDedupId('chat-memory-pass-wire', source.tenantId, source.sourceRunId) })
      expect(text).toContain('Fresh exact Lean input'); expect(text).toContain('Lean delivered reply')
      expect(text).toContain('"source_kind":"plain_lean"')
      expect(text).not.toContain('HISTORICAL RAW PREFIX MUST NOT REPLAY')
      const current = queries.find(query => query.sql.includes('"chat_messages" as "message"'))!
      for (const condition of ['"turn"."tenant_id"', '"turn"."id"', '"turn"."agent_session_id"',
        '"turn"."requested_by_user_id"', '"thread"."owner_user_id"', '"answer"."id"', '"message"."ai_context_enabled"'])
        expect(current.sql).toContain(condition)
      for (const value of [source.tenantId, source.turnId, source.sessionId, source.requestedByUserId, source.sourceRunId, source.userMessageId])
        expect(current.parameters).toContain(value)
    } finally { await db.destroy() }
  })
  it('includes a failed legacy Lean source before a later full-context turn without raw-history fallback', async () => {
    const { db } = fixture({ historical: true })
    try {
      const delta = await readChatMemoryPassDelta(db, source)
      expect(delta.sources).toHaveLength(2); expect(delta.sources[0]!.checkpoint.source_kind).toBe('plain_lean')
      expect(delta.sources[1]!.checkpoint.source_kind).toBeUndefined()
      const text = JSON.stringify(projectChatMemoryPassDelta(source, delta).body)
      expect(text).toContain('Older exact Lean input'); expect(text).toContain('Current full input')
      expect(text).not.toContain('HISTORICAL RAW PREFIX MUST NOT REPLAY')
    } finally { await db.destroy() }
  })
  it.each([{ foreign: true }, { fullContext: true }])('refuses a foreign or full-context wire masquerading as missing Lean source: %j', async options => {
    const { db, queries } = fixture(options)
    try {
      await expect(readChatMemoryPassLogicalCheckpoint(db, source)).rejects.toThrow('MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE')
      expect(queries.some(query => query.sql.includes('"chat_messages" as "message"'))).toBe(false)
    } finally { await db.destroy() }
  })
})
