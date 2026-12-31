// The recheck before a disclosure asks once for all calendar events a turn has read. A stored overview
// names thousands of them; one round trip per event held a turn for five minutes.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it } from 'vitest'
import { assertChatSdkReadEvidenceCurrent } from './sdkHost'

const scope = { tenantId: randomUUID(), userId: randomUUID(), threadId: randomUUID(), sessionId: randomUUID(), runId: randomUUID() }

function store(readable: readonly string[]) {
  const known = new Set(readable)
  const statements: string[] = []
  const connection = {
    async executeQuery(query: CompiledQuery) {
      statements.push(query.sql)
      const rows = /^\s*select "?ce"?\."?id"? from/i.test(query.sql)
        ? query.parameters.flat().filter((id): id is string => typeof id === 'string' && known.has(id)).map(id => ({
          id, tenant_id: scope.tenantId, user_id: scope.userId, title: 'Event', status: 'confirmed', visibility: 'default',
          start_time: new Date(), end_time: new Date(), is_all_day: false }))
        : []
      return { rows } as never
    },
    async *streamQuery() { /* not used */ },
  }
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createIntrospector: inner => new PostgresIntrospector(inner),
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createDriver: () => ({ init: async () => {}, acquireConnection: async () => connection, beginTransaction: async () => {},
      commitTransaction: async () => {}, rollbackTransaction: async () => {}, releaseConnection: async () => {}, destroy: async () => {} }),
  } })
  const check = (ids: readonly string[]) => assertChatSdkReadEvidenceCurrent(db, scope,
    { sourceRefs: ids.map(id => `calendar_event:${id}`), wikiReads: [], noteBodies: [], dealReceipts: [] })
  return { check, statements }
}

describe('recheck of calendar events a turn has read', () => {
  it('needs the same number of statements for one event and for many', async () => {
    const ids = Array.from({ length: 60 }, () => randomUUID())
    const one = store(ids), many = store(ids)
    await one.check(ids.slice(0, 1))
    await many.check(ids)
    expect(many.statements).toHaveLength(one.statements.length)
  })

  it('refuses the whole set when one event is no longer readable', async () => {
    const ids = Array.from({ length: 5 }, () => randomUUID())
    await expect(store(ids.slice(1)).check(ids)).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
    await expect(store(ids).check([...ids, 'ffffffff-ffff-ffff-ffff-ffffffffffff'])).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
  })
})
