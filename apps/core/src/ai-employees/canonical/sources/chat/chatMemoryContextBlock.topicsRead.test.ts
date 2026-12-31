import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../../../config/database'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const readChatThoughtContext = vi.hoisted(() => vi.fn(async () => ({ status: 'inline' })))
vi.mock('../../../../services/ProactiveThoughtService', () => ({ readChatThoughtContext }))

const { projectLoadedChatMemorySources } = await import('./chatMemoryContextBlock')

const actor = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' }
const target = { ...actor, threadId: '00000000-0000-4000-8000-000000000003', sessionId: undefined, turnId: undefined }

function fixture(readable: boolean) {
  const statements: string[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(compiled: CompiledQuery) => {
      statements.push(compiled.sql)
      return { rows: (readable && /chat_threads/u.test(compiled.sql)
        ? [{ id: target.threadId, title: null, category: null, owner_user_id: actor.userId }] : []) as R[] }
    },
    async *streamQuery() { yield Promise.reject(new Error('Unexpected stream query')) },
  })
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, statements }
}

const loaded = () => ({
  actor, rules: { status: 'rejected' as const, reason: 'x' }, preferences: { status: 'rejected' as const, reason: 'x' },
  workingNotes: { status: 'rejected' as const, reason: 'x' }, searchLocale: { status: 'rejected' as const, reason: 'x' },
  activeUserResponseInstructions: (() => undefined) as never, renderActiveUserResponseInstructionTail: (() => '') as never,
})

// Topics read beside the other memory parts still enter only a readable target.
describe('Topics read in their own snapshot', () => {
  it('applies the topics read started beside the parts and does not read them again', async () => {
    const { db } = fixture(true)
    readChatThoughtContext.mockClear()
    const topics = { status: 'separate' }
    const result = await runWithDatabaseTenantContext(actor, () => projectLoadedChatMemorySources(db,
      { ...loaded(), ...target, topicsRead: Promise.resolve(topics) as never }))
    expect(result.targetReadable).toBe(true)
    expect(result.topics).toBe(topics)
    expect(readChatThoughtContext).not.toHaveBeenCalled()
  })

  it('discards the topics read when the target is not readable', async () => {
    const { db } = fixture(false)
    const result = await runWithDatabaseTenantContext(actor, () => projectLoadedChatMemorySources(db,
      { ...loaded(), ...target, topicsRead: Promise.resolve({ status: 'separate' }) as never }))
    expect(result.targetReadable).toBe(false)
    expect(result.topics).toBeUndefined()
  })

  it('reads the topics inline when no separate read was started', async () => {
    const { db } = fixture(true)
    readChatThoughtContext.mockClear()
    const result = await runWithDatabaseTenantContext(actor, () => projectLoadedChatMemorySources(db, { ...loaded(), ...target }))
    expect(result.topics).toEqual({ status: 'inline' })
    expect(readChatThoughtContext).toHaveBeenCalledTimes(1)
  })
})
