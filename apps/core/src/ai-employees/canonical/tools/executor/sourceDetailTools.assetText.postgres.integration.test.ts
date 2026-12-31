import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assetTextSubstringExpression } from './sourceDetailTools'

const databaseUrl = process.env.TEST_DATABASE_URL || null
const isolatedPostgres = databaseUrl ? describe.sequential : describe.skip
const safeDatabaseName = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu

let db: Kysely<Record<string, never>> | null = null

isolatedPostgres('document_text_read substring on isolated PostgreSQL', () => {
  beforeAll(() => {
    const parsed = new URL(databaseUrl!)
    const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
    if (!safeDatabaseName.test(databaseName)) {
      throw new Error(
        `Refusing substring PostgreSQL test database "${databaseName}"; use an isolated test/ci/rehearsal/scratch database.`
      )
    }
    db = new Kysely({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: databaseUrl!, max: 1 }),
      }),
    })
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('selects the integer offset/length overload without PostgreSQL 22025', async () => {
    const row = await db!
      .selectNoFrom(assetTextSubstringExpression(sql<string>`${'abcdef'}`, 2, 3).as('text_exact'))
      .executeTakeFirstOrThrow()

    expect(row.text_exact).toBe('bcd')
  })
})
