import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../../config/database'
import { ContactListReadService } from './ContactListReadService'
import { testFastifyRequest } from '../test-helpers'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'

function recordingDatabase() {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes("to_regclass('public.contact_favourite')"))
          return { rows: [{ ready: true }] }
        if (query.sql.includes("to_regclass('public.contact_waiting_assessment')"))
          return { rows: [{ relation: null }] }
        if (query.sql.includes('as facet_digest'))
          return { rows: [{ total_count: '0', facet_digest: '0' }] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

describe('D-2 the list read counts only mailboxes as mail sources', () => {
  it('never reads the internal SARA calendar account as a mailbox', async () => {
    const { db, statements } = recordingDatabase()
    await new ContactListReadService(db, {
      now: () => new Date('2030-01-01T00:00:00.000Z'),
      cursorSecret: Buffer.alloc(32, 7),
    }).readFacets(testFastifyRequest(tenant, alice), { facet: 'company' })
    // The list read's own mailbox query (the last one; the list scope reads accounts first).
    const mailboxes = statements.filter((query) => query.sql.includes('from "integration_account"'))
    const own = mailboxes.at(-1)!
    expect(own.parameters).toEqual(expect.arrayContaining(['google', 'microsoft', 'imap']))
    expect(own.parameters).not.toContain('sara')
  })
})
