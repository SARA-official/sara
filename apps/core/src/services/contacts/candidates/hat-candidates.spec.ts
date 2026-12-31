import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import { HatContactCandidateReadService } from './hat-candidates'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000002'
const other = '00000000-0000-4000-8000-000000000003'
const hat = '00000000-0000-4000-8000-0000000000a1'
const active = '00000000-0000-4000-8000-0000000000c1'
const trashed = '00000000-0000-4000-8000-0000000000c2'
const merged = '00000000-0000-4000-8000-0000000000c3'
const survivor = '00000000-0000-4000-8000-0000000000c4'

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-0000000000e1',
    hat_id: hat,
    hat_name: 'CEO',
    user_id: actor,
    email_norm: 'ada@example.test',
    display_name: 'Ada Lovelace',
    company_name: 'Analytical Engines',
    outbound_count: 4,
    inbound_count: 1,
    status: 'pending',
    updated_at: new Date('2026-09-01T10:00:00.000Z'),
    suggested_contact_id: null,
    source_json: {},
    ...overrides,
  }
}

function fakeDb(rows: {
  candidates: Array<Record<string, unknown>>
  matches?: Array<Record<string, unknown>>
  suggested?: Array<Record<string, unknown>>
  resolve?: Array<Record<string, unknown>>
  person?: Array<Record<string, unknown>>
}) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const text = query.sql.replace(/\s+/g, ' ')
        if (
          /from public.contact_candidate c left join public.hats h.*order by c.outbound/.test(text)
        )
          return { rows: rows.candidates }
        if (/count\(\*\)::text as total from public.contact_candidate/.test(text))
          return { rows: [{ total: String(rows.candidates.length + 5) }] }
        if (/select status, count\(\*\)::text as count/.test(text))
          return {
            rows: [
              { status: 'pending', count: '22' },
              { status: 'accepted', count: '49' },
              { status: 'merged', count: '3' },
            ],
          }
        if (/select c.hat_id as id/.test(text))
          return { rows: [{ id: hat, name: 'CEO', pending: '22' }] }
        if (/p.id = any/.test(text)) return { rows: rows.suggested ?? [] }
        if (/lower\(coalesce\(p.contacts->>'email', ''\)\) = any/.test(text))
          return { rows: rows.matches ?? [] }
        if (/SELECT p.deleted_at, r.target_id/i.test(text)) {
          // One row per hop, answered by the contact id the resolver is asking about.
          const asked = String(query.parameters[1])
          const hop = (rows.resolve ?? []).find((row) => row.id === asked)
          return { rows: hop ? [hop] : [] }
        }
        if (/as display_name\s+from public\.contact where tenant_id/.test(text))
          return { rows: rows.person ?? [] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

const list = (db: Kysely<Database>, overrides: Record<string, unknown> = {}) =>
  new HatContactCandidateReadService(db).list({
    tenantId: tenant,
    actorId: actor,
    status: 'pending',
    page: 1,
    pageSize: 25,
    ...overrides,
  })

describe('C035 hat candidates in the contacts review', () => {
  it('reports the hat, the exact totals per status, and whose mailbox the candidate came from', async () => {
    const { db } = fakeDb({
      candidates: [
        candidate(),
        candidate({ id: '00000000-0000-4000-8000-0000000000e2', user_id: other }),
      ],
    })
    const page = await list(db)
    expect(page.total).toBe(7)
    expect(page.status_counts).toEqual({ pending: 22, accepted: 49, rejected: 0, merged: 3 })
    expect(page.hats).toEqual([{ id: hat, name: 'CEO', pending: 22 }])
    expect(page.items[0]).toMatchObject({
      hat_id: hat,
      hat_name: 'CEO',
      email: 'ada@example.test',
      company_name: 'Analytical Engines',
      outbound_count: 4,
      inbound_count: 1,
      own_mailbox: true,
      contact: null,
      name_parse: null,
    })
    expect(page.items[1]!.own_mailbox).toBe(false)
    // No mail subject or snippet leaves this read.
    expect(JSON.stringify(page)).not.toMatch(/subject|snippet/i)
  })

  it('names the contact an acceptance would link, and says when it is in the trash', async () => {
    const { db } = fakeDb({
      candidates: [candidate()],
      matches: [
        {
          id: active,
          email: 'ada@example.test',
          deleted_at: null,
          target_id: null,
          display_name: 'Ada Lovelace',
        },
      ],
    })
    expect((await list(db)).items[0]!.contact).toEqual({
      id: active,
      display_name: 'Ada Lovelace',
      state: 'active',
      matched_by: 'address',
    })

    const trash = fakeDb({
      candidates: [candidate()],
      matches: [
        {
          id: trashed,
          email: 'ada@example.test',
          deleted_at: new Date(),
          target_id: null,
          display_name: 'Ada Lovelace',
        },
      ],
    })
    expect((await list(trash.db)).items[0]!.contact).toEqual({
      id: trashed,
      display_name: 'Ada Lovelace',
      state: 'trash',
      matched_by: 'address',
    })
  })

  it('follows a merged-away suggestion to the contact that survived', async () => {
    const { db } = fakeDb({
      candidates: [candidate({ suggested_contact_id: merged })],
      suggested: [
        {
          id: merged,
          email: 'ada@example.test',
          deleted_at: null,
          target_id: survivor,
          display_name: 'Ada Lovelace',
        },
      ],
      resolve: [
        { id: merged, deleted_at: null, target_id: survivor },
        { id: survivor, deleted_at: null, target_id: null },
      ],
      // The read names a contact the same way the list does: name, else nickname, else address.
      person: [{ display_name: 'Ada King' }],
    })
    expect((await list(db)).items[0]!.contact).toEqual({
      id: survivor,
      display_name: 'Ada King',
      state: 'active',
      matched_by: 'suggested',
    })
  })

  it('keeps the stored name parse, so a name Core refused can be corrected before a retry', async () => {
    const { db } = fakeDb({
      candidates: [
        candidate({
          source_json: {
            name_parse: {
              title_before: null,
              first_name: 'ada',
              last_name: 'lovelace',
              title_after: null,
              requires_review: true,
            },
          },
        }),
      ],
    })
    expect((await list(db)).items[0]!.name_parse).toEqual({
      title_before: null,
      first_name: 'ada',
      last_name: 'lovelace',
      title_after: null,
      requires_review: true,
    })
  })

  it('filters by status, hat and search term in the database, never in memory', async () => {
    const { db, statements } = fakeDb({ candidates: [] })
    await list(db, { status: 'all', hatId: hat, search: 'ada' })
    const rowQuery = statements.find((query) => /order by c.outbound_count desc/.test(query.sql))!
    expect(rowQuery.sql).not.toMatch(/c\.status =/)
    expect(rowQuery.sql).toMatch(/c\.hat_id = \$/)
    expect(rowQuery.sql).toMatch(/ilike/)
    expect(rowQuery.parameters).toContain('%ada%')
  })
})
