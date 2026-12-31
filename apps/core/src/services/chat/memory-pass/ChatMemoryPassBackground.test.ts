import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import { readMemoryPassBackgroundCheckpoint, validMemoryPassCheckpointMode } from './ChatMemoryPassBackground'
import { chatMemoryPassRunId, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'

const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
const source: ChatMemoryPassSource = { tenantId: id(1), requestedByUserId: id(2), threadId: id(3),
  sessionId: id(4), turnId: id(5), sourceRunId: id(6), userMessageId: id(7), replyMessageId: id(8), backgroundCheckpointId: id(8) }
function database() {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async query => { queries.push(query); return { rows: [] } },
    streamQuery: async function* () { throw new Error('Unexpected stream') } })
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}

describe('real background memory checkpoint admission', () => {
  it('keeps ordinary, background, recovery and compaction runs idempotent and distinct', () => {
    const ordinary = chatMemoryPassRunId(source.tenantId, source.turnId)
    const background = chatMemoryPassRunId(source.tenantId, source.turnId, undefined, undefined, source.backgroundCheckpointId)
    expect(background).toBe(chatMemoryPassRunId(source.tenantId, source.turnId, undefined, undefined, source.backgroundCheckpointId))
    expect(new Set([ordinary, background, chatMemoryPassRunId(source.tenantId, source.turnId, id(9)),
      chatMemoryPassRunId(source.tenantId, source.turnId, undefined, 1)]).size).toBe(4)
  })
  it.each([{ ...source, backgroundCheckpointId: 'not-a-uuid' }, { ...source, replyMessageId: id(9) },
    { ...source, compactionId: id(9) }, { ...source, recoveryAttempt: 1 as const }])('refuses mixed or forged boundary before SQL', async changed => {
    expect(validMemoryPassCheckpointMode(changed)).toBe(false)
    const f = database()
    expect(await readMemoryPassBackgroundCheckpoint(f.db, changed)).toBeNull()
    expect(f.queries).toHaveLength(0)
    await f.db.destroy()
  })
  it('binds every real owner/run/research/source identity and denies cancellation/archive/foreign source in SQL', async () => {
    const f = database()
    expect(await readMemoryPassBackgroundCheckpoint(f.db, source)).toBeNull()
    expect(f.queries).toHaveLength(1)
    const query = f.queries[0]!
    for (const clause of ['"turn"."active_run_id" =', '"turn"."cancel_requested_at" is null',
      '"thread"."owner_user_id" =', '"thread"."is_archived" =', '"checkpoint"."message_key" =',
      '"owner"."ai_context_enabled" =', '"checkpoint"."semantic_type" =', '"answer"."chat_turn_id" ='])
      expect(query.sql).toContain(clause)
    for (const value of [source.tenantId, source.requestedByUserId, source.threadId, source.turnId, source.sourceRunId,
      source.userMessageId, source.replyMessageId, 'background', 'waiting_for_background_dependency', 'completed',
      'assistant_reply_persisted', 'background_handoff', 'chat.runtime.backgroundHandoff', false, true]) expect(query.parameters).toContain(value)
    await f.db.destroy()
  })
})
