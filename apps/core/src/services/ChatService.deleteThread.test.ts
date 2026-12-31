import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => null }))
vi.mock('../toolbroker/runtime', () => ({ getToolBrokerHarnessReadiness: async () => ({ ready: true, reasons: [] }) }))
vi.mock('./atomic-units/ChatNoteService', () => ({
  ChatNoteService: class {
    constructor(private readonly db: Kysely<any>) {}
    async deleteWithThread({ threadId }: { threadId: string }) {
      if (!this.db.isTransaction) throw new Error('Notebook must share the thread deletion transaction')
      await this.db.deleteFrom('notebook_fixture').where('thread_id', '=', threadId).execute()
    }
  },
}))
import { ChatService } from './ChatService'

function fixture({ owned = true, failDelete = false } = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  const commit = vi.spyOn(driver, 'commitTransaction')
  const rollback = vi.spyOn(driver, 'rollbackTransaction')
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.startsWith('select "id" from "chat_threads"') || query.sql.startsWith('delete from "chat_threads"')) {
      if (failDelete && query.sql.startsWith('delete')) throw new Error('synthetic delete failure')
      return { rows: owned ? [{ id: 'thread' }] : [] }
    }
    return { rows: [] }
  } }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { service: new ChatService(db), db, queries, commit, rollback }
}

describe('ChatService thread source deletion', () => {
  it('locks the owned thread before retiring its notebook and invalidating sources', async () => {
    const h = fixture()
    await h.service.deleteThread('thread', 'tenant', 'actor')
    expect(h.queries).toHaveLength(6)
    const [lockMessages, lockThread, proactive, retire, invalidate, remove] = h.queries
    expect(lockMessages!.sql).toContain('from "chat_messages" where "thread_id" in (select "id" from "chat_threads"')
    expect(lockMessages!.sql).toContain('order by "id" for no key update')
    expect(lockThread!.sql).toContain('"owner_user_id" =')
    expect(lockThread!.sql).toMatch(/for update$/)
    expect(lockThread!.parameters).toEqual(['thread', 'tenant', 'actor', 'actor'])
    expect(proactive!.sql).toContain('"private_binding"')
    expect(retire!.sql).toContain('delete from "notebook_fixture"')
    expect(invalidate!.sql).toContain('update "object_ref"')
    expect(invalidate!.sql).toContain('"deleted_at" is null')
    expect(invalidate!.sql).toContain('select "id" from "chat_messages" where "thread_id" =')
    expect(invalidate!.parameters).toContain('tenant')
    expect(invalidate!.parameters).toContain('chat_message')
    expect(invalidate!.parameters).toContain('chat_thread')
    expect(remove!.sql).toContain('delete from "chat_threads"')
    expect(remove!.parameters).toEqual(['thread', 'tenant', 'actor'])
    expect(h.commit).toHaveBeenCalledTimes(1)
    await h.db.destroy()
  })

  it('rolls notebook retirement and source invalidation back if thread deletion fails', async () => {
    const h = fixture({ failDelete: true })
    await expect(h.service.deleteThread('thread', 'tenant', 'actor')).rejects.toThrow('synthetic delete failure')
    expect(h.rollback).toHaveBeenCalledTimes(1)
    expect(h.commit).not.toHaveBeenCalled()
    await h.db.destroy()
  })

  it('does not reach notebook or source writes when ownership cannot be locked', async () => {
    const h = fixture({ owned: false })
    await expect(h.service.deleteThread('thread', 'tenant', 'actor')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(h.queries).toHaveLength(2)
    expect(h.queries.every(query => query.sql.startsWith('select'))).toBe(true)
    expect(h.commit).not.toHaveBeenCalled()
    await h.db.destroy()
  })
})
