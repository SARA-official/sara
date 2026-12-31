import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database, ContactTable } from '../../../config/database'
import {
  backfillLegacyChannelBatch,
  emptyCanonicalState,
  legacySourceVersion,
  planLegacyChannelBatch,
  planContactBackfill,
} from './backfill'

const tenant = '00000000-0000-4000-8000-000000000001'
const first = '00000000-0000-4000-8000-000000000101'
const second = '00000000-0000-4000-8000-000000000102'
const third = '00000000-0000-4000-8000-000000000103'

function person(id: string, contacts: ContactTable['contacts']): ContactTable {
  return { id, tenant_id: tenant, contacts, metadata: {} } as unknown as ContactTable
}

/** Ten legacy field paths are observed for every person, present or not. */
const FIELD_SPECS = 10

describe('legacy channel backfill plan', () => {
  it('plans every point, link, primary and observation exactly once', () => {
    const state = emptyCanonicalState()
    const plan = planContactBackfill(
      person(first, {
        email: 'Ada@Example.test',
        emails: [{ value: 'old@example.test', label: 'Old' }],
        phone: '+43 1',
        addresses: ['Vienna'],
      }),
      state
    )
    expect(plan).toMatchObject({
      persons: 1,
      persons_with_values: 1,
      channels: 3,
      addresses: 1,
      points_new: 3,
      links_new: 3,
      primary_links_new: 2, // contacts.email and contacts.phone
      addresses_new: 1,
      primary_addresses_new: 0,
      review: 0,
    })
    // contacts.email, contacts.emails[0], contacts.phone, contacts.addresses[0] and the six
    // absent paths (phones, mobile, website, websites, urls, metadata.website).
    expect(plan.observations_new).toBe(FIELD_SPECS)
  })

  it('writes nothing new when planned against its own result (a second pass)', () => {
    const state = emptyCanonicalState()
    const input = person(first, { email: 'ada@example.test', emails: ['two@example.test'] })
    planContactBackfill(input, state)
    const again = planContactBackfill(input, state)
    expect(again).toMatchObject({
      persons: 1,
      points_new: 0,
      links_new: 0,
      primary_links_new: 0,
      addresses_new: 0,
      observations_new: 0,
    })
  })

  it('shares a tenant-wide point between contacts but links each contact separately', () => {
    const state = emptyCanonicalState()
    const a = planContactBackfill(person(first, { email: 'team@example.test' }), state)
    const b = planContactBackfill(person(second, { email: ' TEAM@example.test ' }), state)
    expect(a.points_new).toBe(1)
    expect(b.points_new).toBe(0)
    expect(b.links_new).toBe(1)
    expect(b.primary_links_new).toBe(1)
  })

  it('keeps an existing primary and records a changed record as a new observation version', () => {
    const state = emptyCanonicalState()
    state.points.add('email:new@example.test')
    state.links.add(`${first}|email:old@example.test`)
    state.primaryLinks.add(`${first}|email`)
    const changed = person(first, { email: 'new@example.test' })
    const plan = planContactBackfill(changed, state)
    expect(plan.points_new).toBe(0)
    expect(plan.links_new).toBe(1)
    // A primary chosen earlier is never displaced by the backfill.
    expect(plan.primary_links_new).toBe(0)
    expect(plan.observations_new).toBe(FIELD_SPECS)
    state.observations.clear()
    state.observations.add(`${first}|contacts.email|${legacySourceVersion(changed)}`)
    expect(planContactBackfill(changed, state).observations_new).toBe(FIELD_SPECS - 1)
  })

  it('counts invalid and duplicate legacy values as review, not as channels', () => {
    const plan = planContactBackfill(
      person(first, { email: 'not-an-address', emails: ['a@example.test', 'A@example.test'] }),
      emptyCanonicalState()
    )
    expect(plan.channels).toBe(1)
    expect(plan.review).toBe(2)
    expect(plan.review_reasons).toEqual({ invalid_value: 1, duplicate_legacy_value: 1 })
    expect(plan.persons_with_values).toBe(1)
    const empty = planContactBackfill(person(second, {}), emptyCanonicalState())
    expect(empty).toMatchObject({ persons: 1, persons_with_values: 0, channels: 0 })
    expect(empty.observations_new).toBe(FIELD_SPECS)
  })
})

interface Recorder {
  db: Kysely<Database>
  statements: CompiledQuery[]
  events: string[]
}

/**
 * A driver that answers the batch's statements from an in-memory checkpoint and person list and
 * records transaction boundaries. `failOn` throws inside the transaction on a matching statement.
 */
function recorder(
  persons: ContactTable[],
  checkpoint: { cursor: string | null },
  failOn?: (query: CompiledQuery) => boolean
): Recorder {
  const statements: CompiledQuery[] = []
  const events: string[] = []
  let pendingCursor: string | null | undefined
  const driver = new DummyDriver()
  driver.beginTransaction = async () => {
    events.push('begin')
    pendingCursor = undefined
  }
  driver.commitTransaction = async () => {
    events.push('commit')
    if (pendingCursor !== undefined) checkpoint.cursor = pendingCursor
  }
  driver.rollbackTransaction = async () => {
    events.push('rollback')
    pendingCursor = undefined
  }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (failOn?.(query)) throw new Error('injected failure')
        const text = query.sql
        if (
          text.includes('SELECT cursor_person_id FROM public.contact_channel_backfill_checkpoint')
        )
          return { rows: [{ cursor_person_id: checkpoint.cursor }] }
        if (text.includes('UPDATE public.contact_channel_backfill_checkpoint')) {
          pendingCursor = query.parameters[0] as string | null
          return { rows: [], numAffectedRows: 1n }
        }
        if (text.includes('SELECT * FROM public.contact')) {
          const cursor = query.parameters[1] as string | null
          const limit = query.parameters[3] as number
          return {
            rows: persons
              .filter((row) => cursor === null || row.id > cursor)
              .sort((a, b) => a.id.localeCompare(b.id))
              .slice(0, limit),
          }
        }
        if (text.includes('SELECT id FROM public.contact_point'))
          return { rows: [{ id: '00000000-0000-4000-8000-00000000f001' }] }
        if (text.includes('SELECT id FROM public.contact_channel_link'))
          return { rows: [{ id: '00000000-0000-4000-8000-00000000f002' }] }
        if (text.includes('AS present')) return { rows: [{ present: false }] }
        if (text.includes('count(*)::text AS count')) return { rows: [{ count: '0' }] }
        if (text.startsWith('\n      INSERT') || text.trimStart().startsWith('INSERT'))
          return { rows: [], numAffectedRows: 1n }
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
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    statements,
    events,
  }
}

describe('legacy channel backfill batch', () => {
  const persons = [
    person(first, { email: 'a@example.test' }),
    person(second, { email: 'b@example.test' }),
    person(third, { email: 'c@example.test' }),
  ]

  it('locks the checkpoint, writes the persons after its cursor and advances it in one transaction', async () => {
    const checkpoint = { cursor: null as string | null }
    const { db, statements, events } = recorder(persons, checkpoint)
    const batch = await backfillLegacyChannelBatch(tenant, 2, db)
    expect(batch).toMatchObject({ scanned: 2, cursor: second, complete: false })
    expect(batch.counts.links_new).toBe(2)
    expect(events).toEqual(['begin', 'commit'])
    expect(checkpoint.cursor).toBe(second)
    const texts = statements.map((query) => query.sql)
    const lock = texts.findIndex((text) => text.includes('FOR UPDATE'))
    const firstWrite = texts.findIndex((text) => text.includes('INSERT INTO public.contact_point'))
    const advance = texts.findIndex((text) =>
      text.includes('UPDATE public.contact_channel_backfill_checkpoint')
    )
    expect(lock).toBeGreaterThan(-1)
    expect(lock).toBeLessThan(firstWrite)
    expect(advance).toBe(texts.length - 1)
    // Tenant-scoped: every statement is bound to the tenant.
    for (const query of statements.filter((item) => item.sql.includes('tenant_id')))
      expect(query.parameters).toContain(tenant)

    const last = await backfillLegacyChannelBatch(tenant, 2, db)
    expect(last).toMatchObject({ scanned: 1, cursor: third, complete: true })
    expect(checkpoint.cursor).toBe(third)
  })

  it('leaves the checkpoint where it was when a batch fails, so the next run resumes there', async () => {
    const checkpoint = { cursor: first as string | null }
    let failing = true
    const { db, events } = recorder(
      persons,
      checkpoint,
      (query) => failing && query.sql.includes('INSERT INTO public.contact_channel_link')
    )
    await expect(backfillLegacyChannelBatch(tenant, 5, db)).rejects.toThrow('injected failure')
    expect(events).toEqual(['begin', 'rollback'])
    expect(checkpoint.cursor).toBe(first)

    failing = false
    const resumed = await backfillLegacyChannelBatch(tenant, 5, db)
    // It starts after the last committed person, not after the failed one.
    expect(resumed).toMatchObject({ scanned: 2, cursor: third, complete: true })
    expect(checkpoint.cursor).toBe(third)
  })

  it('refuses a batch size outside 1..500 before touching the database', async () => {
    const { db, statements } = recorder(persons, { cursor: null })
    await expect(backfillLegacyChannelBatch(tenant, 0, db)).rejects.toThrow('batch limit')
    await expect(backfillLegacyChannelBatch(tenant, 501, db)).rejects.toThrow('batch limit')
    expect(statements).toHaveLength(0)
  })

  it('plans a batch with reads only', async () => {
    const { db, statements } = recorder(persons, { cursor: null })
    const plan = await planLegacyChannelBatch(db, tenant, null, 2, emptyCanonicalState())
    expect(plan).toMatchObject({ scanned: 2, cursor: second, complete: false })
    expect(plan.counts.links_new).toBe(2)
    for (const query of statements) expect(query.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/)
  })
})
