import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { withPointParents } from './knowledgeRead'

describe('withPointParents', () => {
  it('keeps the point branch for overlapping reads of one transaction and restores the mode once', async () => {
    let mode = 'today'
    const connection = {
      async executeQuery(query: { sql: string; parameters: readonly unknown[] }) {
        if (/WITH prior/.test(query.sql)) { const previous = mode; mode = 'point'; return { rows: [{ mode: previous }] } }
        if (/set_config/.test(query.sql)) mode = String(query.parameters[0])
        return { rows: [] }
      },
      streamQuery(): never { throw new Error('unused') },
    }
    const db = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: inner => new PostgresIntrospector(inner),
      createDriver: () => ({ init: async () => {}, acquireConnection: async () => connection, beginTransaction: async () => {},
        commitTransaction: async () => {}, rollbackTransaction: async () => {}, releaseConnection: async () => {}, destroy: async () => {} }),
    } })
    await db.transaction().execute(async trx => {
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      const seen: string[] = []
      const first = withPointParents(trx, async () => { seen.push(mode) })
      const second = withPointParents(trx, async () => { await held; seen.push(mode) })
      await first
      release()
      await second
      expect(seen).toEqual(['point', 'point'])
      expect(mode).toBe('today')
    })
  })
})
