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
const account = '00000000-0000-4000-8000-000000000301'
const now = new Date('2030-01-01T00:00:00.000Z')

function recordingDatabase() {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes("to_regclass('public.contact_favourite')"))
          return { rows: [{ ready: true }] }
        if (query.sql.includes('from "integration_account"'))
          return {
            rows: [
              {
                id: account,
                provider: 'imap',
                updated_at: now,
                last_full_sync_at: now,
                last_delta_sync_at: now,
              },
            ],
          }
        if (query.sql.includes("to_regclass('public.contact_waiting_assessment')"))
          return { rows: [{ relation: null }] }
        if (query.sql.includes('select distinct address from'))
          return { rows: [{ address: 'me@example.test' }] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    statements,
  }
}

describe('contacts list reads canonical email links beside the legacy record', () => {
  it('matches mail and the principal’s own card by legacy and canonical addresses', async () => {
    const { db, statements } = recordingDatabase()
    await new ContactListReadService(db, { now: () => now, cursorSecret: Buffer.alloc(32, 7) })
      .read(testFastifyRequest(tenant, alice), {})
      .catch(() => undefined)
    // The list statement itself; the mail-metric cache check before it reads the same addresses.
    const overview = statements.find(
      (query) => query.sql.includes('candidate_address as') && query.sql.includes('facet_summary')
    )
    expect(overview).toBeDefined()
    const text = overview!.sql
    const addresses = text.slice(
      text.indexOf('candidate_address as'),
      text.indexOf('address_map as')
    )
    // Legacy JSON addresses and every canonical email link (current or ended) of the contact.
    expect(addresses).toContain("p.contacts->'emails'")
    expect(addresses).toContain('public.contact_channel_link address_link')
    expect(addresses).toContain("address_link.type = 'email'")
    expect(addresses).not.toContain('valid_to')
    // The self card is recognised by either store.
    expect(text).toContain('public.contact_channel_link own_link')
    expect(overview!.parameters.filter((value) => value === 'me@example.test')).toHaveLength(2)
  })
})
