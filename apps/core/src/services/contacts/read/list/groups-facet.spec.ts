import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import { ContactsV2FacetsResponseSchema, ContactsV2ListQuerySchema } from '@sara/contracts'
import type { Database } from '../../../../config/database'
import { ContactListReadService } from './ContactListReadService'
import { testFastifyRequest } from '../test-helpers'

/**
 * F-3: the maintained-group facet and the `group_ids` list filter. Both are served only once the
 * M6 migration exists; until then the read says what is missing rather than answering an empty
 * catalogue or an empty contact list, either of which would read as a measured zero.
 */

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'
const beirat = '00000000-0000-4000-8000-00000000g001'.replace(/g/g, 'a')
const now = new Date('2030-01-01T00:00:00.000Z')
const secret = Buffer.alloc(32, 7)

function recordingDatabase(options: {
  groupsReady: boolean
  values?: Array<{ key: string; label: string; count: string }>
}) {
  const values = options.values ?? []
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes("to_regclass('public.contact_group')"))
          return { rows: [{ ready: options.groupsReady }] }
        if (query.sql.includes("to_regclass('public.contact_favourite')"))
          return { rows: [{ ready: true }] }
        if (query.sql.includes('from "integration_account"')) return { rows: [] }
        if (query.sql.includes("to_regclass('public.contact_waiting_assessment')"))
          return { rows: [{ relation: null }] }
        if (query.sql.includes('as facet_digest'))
          return { rows: [{ total_count: String(values.length), facet_digest: '7' }] }
        if (query.sql.includes('as sort_label'))
          return {
            rows: values.map((value) => ({ ...value, sort_label: value.label.toLowerCase() })),
          }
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

const reader = (db: Kysely<Database>) =>
  new ContactListReadService(db, { now: () => now, cursorSecret: secret })

describe('F-3 group facet', () => {
  it('is keyed by the group id the list filter takes, and counts contacts exactly', async () => {
    const { db, statements } = recordingDatabase({
      groupsReady: true,
      values: [{ key: beirat, label: 'Beirat', count: '4' }],
    })
    const result = await reader(db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'group',
    })
    expect(ContactsV2FacetsResponseSchema.safeParse(result).success).toBe(true)
    expect(result.data?.items).toEqual([
      { key: beirat, label: 'Beirat', count: { value: 4, relation: 'exact' } },
    ])
    expect(ContactsV2ListQuerySchema.safeParse({ group_ids: [beirat] }).success).toBe(true)
    expect(ContactsV2ListQuerySchema.safeParse({ group_ids: ['Beirat'] }).success).toBe(false)
    // Counted over the membership table, and archived groups are not offered.
    const facetQuery = statements.find((query) => query.sql.includes('as facet_digest'))
    expect(facetQuery?.sql).toContain('contact_group_membership')
    expect(facetQuery?.sql).toContain('facet_group.archived_at is null')
  })

  it('searches group names, not contacts', async () => {
    const { db, statements } = recordingDatabase({
      groupsReady: true,
      values: [{ key: beirat, label: 'Beirat', count: '4' }],
    })
    await reader(db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'group',
      search: 'Bei',
    })
    const facetQuery = statements.find((query) => query.sql.includes('as facet_digest'))
    expect(facetQuery?.sql).toContain('label ilike')
    // The contact predicate is not narrowed by the term a person typed into the facet search.
    expect(facetQuery?.sql).not.toContain('first_name ilike')
  })

  it('says the group catalogue is not set up yet instead of answering an empty one', async () => {
    const { db } = recordingDatabase({ groupsReady: false })
    const result = await reader(db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'group',
    })
    expect(result.availability.reason_code).toBe('contact_group_schema_pending')
    expect(result.coverage.quality).toBe('unknown')
    expect(result.data).toBeNull()
  })

  it('leaves every other facet untouched while groups are pending', async () => {
    const { db } = recordingDatabase({
      groupsReady: false,
      values: [{ key: beirat, label: 'Acme', count: '2' }],
    })
    const result = await reader(db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'company',
    })
    expect(result.availability.reason_code).toBeNull()
    expect(result.data?.items).toHaveLength(1)
  })
})

describe('F-3 group list filter', () => {
  it('matches contacts through the membership table', async () => {
    const { db, statements } = recordingDatabase({ groupsReady: true })
    await reader(db).read(testFastifyRequest(tenant, alice), { group_ids: [beirat] })
    const listQuery = statements.find((query) => query.sql.includes('candidate as materialized'))
    expect(listQuery?.sql).toContain('public.contact_group_membership membership')
    expect(listQuery?.parameters).toContain(beirat)
  })

  it('refuses a group filter by name while the tables do not exist, never with an empty page', async () => {
    const { db } = recordingDatabase({ groupsReady: false })
    const result = await reader(db).read(testFastifyRequest(tenant, alice), {
      group_ids: [beirat],
    })
    expect(result.availability.reason_code).toBe('contact_group_schema_pending')
    expect(result.data).toBeNull()
    expect(result.coverage.quality).toBe('unknown')
  })

  it('reports an unknown selection rather than an empty one for a pending group filter', async () => {
    const { db } = recordingDatabase({ groupsReady: false })
    await expect(
      reader(db).selectionTargets(testFastifyRequest(tenant, alice), { group_ids: [beirat] })
    ).resolves.toEqual({ ids: [], membershipUnknown: true })
  })
})
