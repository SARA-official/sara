import { type CompiledQuery, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { EmailRetrievalGatewayService } from './EmailRetrievalGatewayService'
import { ChatReadGatewayService } from './ChatReadGatewayService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'
const id = '20000000-0000-4000-8000-000000000001'

function sourceDb(allowed: boolean) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('SELECT ia.id, ia.status')) return { rows: [{ id, status: 'active' }] }
      if (query.sql.includes('WITH readable')) return { rows: [{ messages: allowed ? [] : [id], threads: allowed ? [] : [id] }] }
      return { rows: allowed ? [{ id, review: false }] : [] }
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: client => new PostgresIntrospector(client), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries }
}

describe('program evidence inside the memory write transaction', () => {
  it.each([true, false])('keeps the existing transaction, source authority and timeout (allowed = %s)', async allowed => {
    const { db, queries } = sourceDb(allowed)
    try {
      await db.transaction().execute(async trx => {
        expect(await new EmailRetrievalGatewayService(trx).refusedSourceRefs({
          tenantId, userId, messages: ['email_message:' + id], threads: ['email_thread:' + id],
        })).toEqual(allowed ? [] : ['email_message:' + id, 'email_thread:' + id])
        expect(await new ChatReadGatewayService(trx).refusedSourceRefs({
          tenantId, userId, recordRefs: ['chat_message:' + id],
        })).toEqual(allowed ? [] : ['chat_message:' + id])
      })
      expect(queries).toHaveLength(3)
      expect(queries.some(q => q.sql.includes('set_config'))).toBe(false)
      const mail = queries[1]!.sql
      expect(mail).toContain('mr.no_ai_usage')
      expect(mail).toContain('NULL::uuid AS thread_id')
      expect(mail).not.toContain('em.subject')
      expect(mail).not.toContain('ea.filename')
      const chat = queries[2]!.sql
      expect(chat).toContain('m.ai_context_enabled=true')
      expect(chat).toContain('t.owner_user_id')
      expect(chat).toContain('withheld.no_ai_usage')
      expect(chat).not.toContain('t.title')
    } finally { await db.destroy() }
  })
})
