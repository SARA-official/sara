import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { ChatService } from './ChatService'

vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => null }))
vi.mock('../toolbroker/runtime', () => ({ getToolBrokerHarnessReadiness: async () => ({ ready: true, reasons: [] }) }))

describe('ChatService.listThreads', () => {
  it('counts projected bindings while retaining the ordinary page predicate and offset', async () => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    const acquireConnection = driver.acquireConnection.bind(driver)
    vi.spyOn(driver, 'acquireConnection').mockImplementation(async () => {
      const connection = await acquireConnection()
      connection.executeQuery = async <R>(query: CompiledQuery) => {
        queries.push(query)
        return { rows: query.sql.startsWith('with ') ? [{ count: '3219' } as R] : [] }
      }
      return connection
    })
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    try {
      const result = await new ChatService(db).listThreads('tenant', 'reader', {
        archived: true,
        category: 'work',
        contextType: 'project',
        pinnedOnly: true,
        limit: 25,
        offset: 75,
      })

      expect(result).toEqual({ threads: [], total: 3219 })
      expect(queries).toHaveLength(2)
      const [count, page] = queries
      expect(count!.sql).toContain('"proactive_thread_bindings" as materialized')
      expect(count!.sql).toContain('"binding"."value"->>\'thread_id\' as "thread_key"')
      expect(count!.sql).toContain('"binding"."value"->>\'agent_id\' as "agent_key"')
      expect(count!.sql).toContain('"binding"."tenant_id" = $1 and "binding"."key" = $2')
      expect(count!.sql).toContain('from "proactive_thread_bindings" binding')
      expect(count!.sql).toContain('"binding"."thread_key"="chat_threads"."id"::text')
      expect(count!.sql).toContain('"binding"."agent_key"="chat_threads"."assigned_agent_id"::text')
      expect(count!.sql).toContain('count("id") as "count"')
      expect(count!.sql).not.toMatch(/\b(limit|offset)\b/)
      for (const { sql } of [count!, page!]) {
        expect(sql).toContain('binding.tenant_id="chat_threads"."tenant_id"')
        expect(sql).toContain('"binding"."user_id"="chat_threads"."owner_user_id"')
        expect(sql).toContain('"chat_threads"."visibility"=\'private\'')
      }
      expect(page!.sql).toContain('from user_settings binding')
      expect(page!.sql).toContain('binding.key=\'sara.proactive\'')
      expect(page!.sql).toContain('order by "updated_at" desc limit $8 offset $9')
      expect(count!.parameters).toEqual(['tenant', 'sara.proactive', ...page!.parameters.slice(0, -2)])
      expect(page!.parameters).toEqual(['tenant', 'reader', 'tenant', true, 'work', 'project', 'reader', 25, 75])
    } finally {
      await db.destroy()
    }
  })
})
