import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
import type { Database } from '../config/database'
import * as database from '../config/database'
import { agentSessionService } from './AgentSessionService'

const note = { id: 'block', content: 'Ä\n完整\n'.repeat(10_000) }

function noteDatabase() {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      // Apply the compiled equality predicates to the fixture, without a database connection.
      const expected = { tenant_id: 'owner-tenant', session_id: 'session', id: note.id, block_type: 'transcript_summary' }
      const matches = Object.entries(expected).every(([column, value]) => {
        const parameter = new RegExp(`"${column}" = \\$(\\d+)`).exec(query.sql)
        return parameter && query.parameters[Number(parameter[1]) - 1] === value
      })
      return { rows: matches ? [note] : [] }
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.spyOn(database, 'getDatabase').mockReturnValue(db)
  return { db, queries }
}

afterEach(() => vi.restoreAllMocks())

describe('AgentSessionService selected working note', () => {
  it('reads the entire selected note in one narrow query, without metadata or other trace queries', async () => {
    const { db, queries } = noteDatabase()
    try {
      const result = await agentSessionService.getTraceContextBlock('owner-tenant', 'session', 'block')
      expect(result).toEqual(note)
      expect(result?.content).toHaveLength(note.content.length)
      expect(queries).toHaveLength(1)
      expect(queries[0].sql).toBe('select "id", "content" from "agent_session_context_block" where "tenant_id" = $1 and "session_id" = $2 and "id" = $3 and "block_type" = $4')
      expect(queries[0].parameters).toEqual(['owner-tenant', 'session', 'block', 'transcript_summary'])
    } finally { await db.destroy() }
  })

  it.each([
    ['foreign tenant', 'other-tenant', 'session', 'block'],
    ['foreign session', 'owner-tenant', 'other-session', 'block'],
    ['foreign or missing block', 'owner-tenant', 'session', 'other-block'],
  ])('refuses a %s without loading the full trace', async (_case, tenantId, sessionId, blockId) => {
    const { db, queries } = noteDatabase()
    try {
      await expect(agentSessionService.getTraceContextBlock(tenantId, sessionId, blockId)).resolves.toBeUndefined()
      expect(queries).toHaveLength(1)
    } finally { await db.destroy() }
  })
})
