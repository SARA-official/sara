import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '../../../../config/database'
import { clearMailCoverageMemo } from '../scope/MailCoverage'
import { ContactListReadService } from './ContactListReadService'
import { testFastifyRequest } from '../test-helpers'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'
const accountA = '00000000-0000-4000-8000-000000000003'
const now = new Date('2026-09-20T12:00:00.000Z')
const days = (count: number) => new Date(now.getTime() - count * 86_400_000)

/** One head row: no contact on the page, but every summary and facet column the read reads. */
const head = {
  id: null,
  total: '0',
  max_total_count: null,
  max_updated_at: null,
  max_last_contact_at: null,
  projection_digest: '0:0',
  all_count: '7',
  favourite_count: '1',
  labelled_count: '0',
  frequent_count: '3',
  gone_quiet_count: '2',
  last_from_contact_count: '4',
  last_from_us_count: '3',
  never_answered_count: '1',
  waiting_on_us_count: '0',
  waiting_on_them_count: '0',
  waiting_assessed_count: '0',
  open_work_facet_count: '0',
  groups: [],
}

function listDatabase(account: Record<string, unknown> | null, earliest: Date | null) {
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
        if (query.sql.includes('from "integration_account"'))
          return { rows: account ? [account] : [] }
        if (query.sql.includes('as earliest'))
          return {
            rows: earliest ? [{ source_account_id: accountA, earliest }] : [],
          }
        if (query.sql.includes('facet_summary')) return { rows: [head] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  return {
    statements,
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
  }
}

function mailbox(lastDeltaSyncAt: Date | null) {
  return {
    id: accountA,
    provider: 'google',
    updated_at: now,
    last_full_sync_at: null,
    last_delta_sync_at: lastDeltaSyncAt,
  }
}

function read(db: Kysely<Database>, view?: string) {
  return new ContactListReadService(db, {
    now: () => now,
    cursorSecret: Buffer.alloc(32, 7),
  }).read(testFastifyRequest(tenant, alice), { ...(view ? { view } : {}) })
}

beforeEach(() => clearMailCoverageMemo())

/*
 * `coverage` is a union: its unknown branch carries no `mail` at all. Every test below is about a
 * read that did report a window, so this narrows once and fails with a sentence rather than
 * reaching into a branch the type says may not be there.
 */
function mailWindow(response: { coverage: object }) {
  const { coverage } = response
  if (!('mail' in coverage)) throw new Error('the read reported no mail window')
  return coverage.mail as {
    quality: string
    since: string | null
    reason_code: string | null
    accounts: Array<Record<string, unknown>>
  }
}

describe('D2 the list read states the window its mail numbers hold for', () => {
  it('counts the mail views exactly and names the window a reader must be shown', async () => {
    const { db } = listDatabase(mailbox(days(0.1)), new Date('2024-04-21T07:45:14.000Z'))
    const response = await read(db)
    expect(mailWindow(response)).toMatchObject({
      quality: 'complete_since',
      since: '2024-04-21T07:45:14.000Z',
      reason_code: null,
    })
    expect(mailWindow(response).accounts).toEqual([
      {
        account_id: accountA,
        provider: 'google',
        quality: 'complete_since',
        since: '2024-04-21T07:45:14.000Z',
        last_sync_at: days(0.1).toISOString(),
      },
    ])
    const rail = Object.fromEntries(response.facets.rail.map((item) => [item.key, item.count]))
    // Before D2 all three read "?" for ever, because `last_full_sync_at` is never written.
    expect(rail.frequent).toEqual({ value: 3, relation: 'exact' })
    expect(rail.gone_quiet).toEqual({ value: 2, relation: 'exact' })
    expect(rail.never_answered_recorded).toEqual({ value: 1, relation: 'exact' })
  })

  it('cannot say who went quiet when the window is shorter than the quiet threshold', async () => {
    const { db, statements } = listDatabase(mailbox(days(0.1)), days(10))
    const response = await read(db)
    expect(mailWindow(response).quality).toBe('complete_since')
    const rail = Object.fromEntries(response.facets.rail.map((item) => [item.key, item.count]))
    // Ten days of mail cannot establish "nothing for ninety days"; an exact 0 would claim nobody.
    expect(rail.gone_quiet).toEqual({ value: null, relation: 'unknown' })
    // The other two judge what is inside the window, so they stay exact.
    expect(rail.frequent).toEqual({ value: 3, relation: 'exact' })
    expect(rail.never_answered_recorded).toEqual({ value: 1, relation: 'exact' })
    expect(statements.some((query) => query.sql.includes('as earliest'))).toBe(true)
  })

  it('reports the quiet view itself as an unknown size and selects nobody for it', async () => {
    const { db, statements } = listDatabase(mailbox(days(0.1)), days(10))
    const response = await read(db, 'gone_quiet')
    expect(response.data?.count).toEqual({ value: null, relation: 'unknown' })
    // The view predicate admits nobody rather than listing the few whose silence happens to
    // fall inside a window too short to establish it.
    const page = statements.find((query) => query.sql.includes('facet_summary'))!
    expect(page.sql).toMatch(/from candidate\s+where false/)
  })

  it('states no window and keeps the numbers as lower bounds while a mailbox is behind', async () => {
    const { db } = listDatabase(mailbox(days(3)), new Date('2024-04-21T07:45:14.000Z'))
    const response = await read(db)
    expect(mailWindow(response)).toMatchObject({
      quality: 'partial',
      since: null,
      reason_code: 'mail_sync_stale',
    })
    const rail = Object.fromEntries(response.facets.rail.map((item) => [item.key, item.count]))
    expect(rail.frequent).toEqual({ value: null, relation: 'unknown' })
    expect(rail.all).toEqual({ value: 7, relation: 'exact' })
  })

  it('states no window at all without a mailbox, and never a zero', async () => {
    const { db } = listDatabase(null, null)
    const response = await read(db)
    expect(mailWindow(response)).toMatchObject({
      quality: 'unknown',
      since: null,
      reason_code: 'no_mail_account',
      accounts: [],
    })
  })
})
