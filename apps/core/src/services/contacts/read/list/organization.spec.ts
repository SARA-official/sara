import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import {
  ContactsV2FacetsResponseSchema,
  ContactsV2ListOverviewResponseSchema,
} from '@sara/contracts'
import type { Database } from '../../../../config/database'
import { ContactListReadService } from './ContactListReadService'
import { testFastifyRequest } from '../test-helpers'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'
const bob = '00000000-0000-4000-8000-000000000003'
const contact = '00000000-0000-4000-8000-000000000101'
const label = '00000000-0000-4000-8000-000000000201'
const now = new Date('2030-01-01T00:00:00.000Z')

function recordingDatabase(quietAfterDays = 90, preferenceVersion = 1, ready = true) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const ownFavourite = query.parameters.includes(alice)
        const favouritesView = query.sql.includes('where is_favourite = true')
        if (query.sql.includes("to_regclass('public.contact_favourite')"))
          return { rows: [{ ready }] }
        if (query.sql.includes('from "integration_account"')) return { rows: [] }
        if (query.sql.includes("to_regclass('public.contact_waiting_assessment')"))
          return { rows: [{ relation: null }] }
        if (query.sql.includes('from public.contact_view_preference'))
          return { rows: [{ quiet_after_days: quietAfterDays, record_version: preferenceVersion }] }
        if (query.sql.includes('from public.contact_label') && !query.sql.includes('candidate as'))
          return { rows: [{ id: label }] }
        const emptyPage = favouritesView && !ownFavourite
        const summaryRow = {
          total: emptyPage ? '0' : '1',
          max_total_count: null,
          max_updated_at: now,
          max_last_contact_at: now,
          projection_digest: '1:2',
        }
        const facetRow = {
          all_count: '1',
          favourite_count: ownFavourite ? '1' : '0',
          labelled_count: '1',
          frequent_count: '0',
          gone_quiet_count: '1',
          last_from_contact_count: '0',
          last_from_us_count: '0',
          never_answered_count: '0',
          waiting_on_us_count: '0',
          waiting_on_them_count: '0',
          open_work_facet_count: '0',
        }
        // The overview is one statement: every row carries the summary, the facet counts and
        // the groups; a page without rows still returns that one row with null page columns.
        if (query.sql.includes('group_list as'))
          return {
            rows: [
              {
                ...summaryRow,
                ...facetRow,
                groups: emptyPage ? [] : [{ group_key: 'A', group_label: 'A', count: '1' }],
                ...(emptyPage
                  ? { id: null }
                  : {
                      id: contact,
                      display_name: 'Ada Lovelace',
                      initials: 'AL',
                      primary_channel: 'ada@example.test',
                      primary_email: 'ada@example.test',
                      primary_phone: null,
                      company_name: null,
                      job_title: null,
                      open_work_count: 0,
                      open_work_items: null,
                      is_self: false,
                      label_ids: [label],
                      is_favourite: ownFavourite,
                      tags: null,
                      updated_at: now,
                      record_version: 1,
                      waiting_quality: 'unknown',
                      waiting_value: null,
                      waiting_us_count: 0,
                      waiting_them_count: 0,
                      waiting_none_count: 0,
                      waiting_unknown_count: 0,
                      inbound_count: null,
                      outbound_count: null,
                      total_count: null,
                      last_contact_at: null,
                      last_sender: null,
                      sort_key: '1ada lovelace',
                      group_key: 'A',
                      group_label: 'A',
                      ordinal: 1,
                    }),
              },
            ],
          }
        if (query.sql.includes('as projection_digest'))
          return {
            rows: [
              {
                total: favouritesView && !ownFavourite ? '0' : '1',
                max_updated_at: now,
                max_last_contact_at: now,
                projection_digest: '1:2',
              },
            ],
          }
        if (query.sql.includes('as favourite_count'))
          return {
            rows: [
              {
                all_count: '1',
                favourite_count: ownFavourite ? '1' : '0',
                labelled_count: '1',
                frequent_count: '0',
                gone_quiet_count: '1',
                last_from_contact_count: '0',
                last_from_us_count: '0',
                never_answered_count: '0',
                waiting_on_us_count: '0',
                waiting_on_them_count: '0',
              },
            ],
          }
        if (query.sql.includes('from ranked'))
          return {
            rows:
              favouritesView && !ownFavourite
                ? []
                : [
                    {
                      id: contact,
                      display_name: 'Ada Lovelace',
                      initials: 'AL',
                      primary_channel: 'ada@example.test',
                      company_name: null,
                      label_ids: [label],
                      is_favourite: ownFavourite,
                      tags: null,
                      updated_at: now,
                      record_version: 1,
                      waiting_quality: 'unknown',
                      waiting_value: null,
                      waiting_us_count: 0,
                      waiting_them_count: 0,
                      waiting_none_count: 0,
                      waiting_unknown_count: 0,
                      inbound_count: null,
                      outbound_count: null,
                      total_count: null,
                      last_contact_at: null,
                      last_sender: null,
                      sort_key: 'ada lovelace',
                      group_key: 'A',
                      group_label: 'A',
                      ordinal: 1,
                    },
                  ],
          }
        if (query.sql.includes('from filtered group by group_key'))
          return { rows: [{ group_key: 'A', group_label: 'A', count: '1' }] }
        if (query.sql.includes('as facet_digest'))
          return { rows: [{ total_count: '1', facet_digest: '1' }] }
        if (query.sql.includes('from counted'))
          return { rows: [{ key: label, label: 'Priority', count: '1' }] }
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
  new ContactListReadService(db, {
    now: () => now,
    cursorSecret: Buffer.alloc(32, 7),
  })

describe('W04-A1 canonical organization projection', () => {
  it('reports an unavailable organization source without returning a false empty list', async () => {
    const { db, statements } = recordingDatabase(90, 1, false)
    const result = await reader(db).read(testFastifyRequest(tenant, alice), { view: 'favourites' })
    expect(result.availability).toMatchObject({
      state: 'implementing',
      reason_code: 'organization_source_not_bound',
    })
    expect(ContactsV2ListOverviewResponseSchema.safeParse(result).success).toBe(true)
    expect(result.data).toBeNull()
    expect(statements.some((item) => item.sql.includes('from ranked'))).toBe(false)
  })

  it('projects active tenant labels and user-specific favourite state in the list contract', async () => {
    const { db, statements } = recordingDatabase()
    const result = await reader(db).read(testFastifyRequest(tenant, alice), {
      record_domain: 'active',
    })
    expect(ContactsV2ListOverviewResponseSchema.safeParse(result).success).toBe(true)
    expect(result.data?.items[0]).toMatchObject({ label_ids: [label], is_favourite: true })
    const page = statements.find((item) => item.sql.includes('from ranked'))!
    expect(page.sql).toContain('public.contact_label_membership')
    expect(page.sql).toContain('label.archived_at is null')
    expect(page.sql).toContain('favourite.user_id')
    expect(page.parameters).toContain(tenant)
    expect(page.parameters).toContain(alice)
    expect(page.parameters).not.toContain(bob)
  })

  it('uses the persisted favourite relation for the view and counts, scoped to each principal', async () => {
    const first = recordingDatabase()
    const aliceResult = await reader(first.db).read(testFastifyRequest(tenant, alice), {
      view: 'favourites',
    })
    expect(aliceResult.data?.count).toEqual({ value: 1, relation: 'exact' })
    expect(aliceResult.facets?.rail.find((item) => item.key === 'favourites')?.count).toEqual({
      value: 1,
      relation: 'exact',
    })
    const second = recordingDatabase()
    const bobResult = await reader(second.db).read(testFastifyRequest(tenant, bob), {
      view: 'favourites',
    })
    expect(bobResult.data?.items).toEqual([])
    expect(bobResult.facets?.rail.find((item) => item.key === 'favourites')?.count).toEqual({
      value: 0,
      relation: 'exact',
    })
    const summary = second.statements.find((item) => item.sql.includes('as projection_digest'))!
    expect(summary.sql).toContain('where is_favourite = true')
    expect(summary.parameters).toContain(bob)
    expect(summary.parameters).not.toContain(alice)
  })

  it('filters selected labels and exposes their authorized facet names', async () => {
    const { db, statements } = recordingDatabase()
    const result = await reader(db).read(testFastifyRequest(tenant, alice), {
      view: 'label',
      label_ids: [label],
    })
    expect(result.data?.items[0]?.label_ids).toEqual([label])
    const page = statements.find((item) => item.sql.includes('from ranked'))!
    expect(page.sql).toContain('public.contact_label_membership')
    expect(page.parameters).toContain(label)
    const facets = await reader(db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'label',
      search: 'priority',
    })
    expect(ContactsV2FacetsResponseSchema.safeParse(facets).success).toBe(true)
    expect(facets.data?.items[0]).toMatchObject({ key: label, label: 'Priority' })
    const picker = statements.find((item) => item.sql.includes('from counted'))!
    expect(picker.sql).toContain('unnest(filtered.label_ids)')
    expect(picker.sql).toContain('label.name as label')
    expect(picker.parameters).toContain(tenant)
  })

  it('applies the personal quiet threshold to both view and rail count, invalidating old cursors', async () => {
    const first = recordingDatabase(14, 2)
    const firstResult = await reader(first.db).read(testFastifyRequest(tenant, alice), {
      view: 'gone_quiet',
    })
    const cutoff = '2029-12-18T00:00:00.000Z'
    const summary = first.statements.find((item) => item.sql.includes('as projection_digest'))!
    const facets = first.statements.find((item) => item.sql.includes('as favourite_count'))!
    expect(summary.parameters).toContain(cutoff)
    expect(facets.parameters).toContain(cutoff)
    const second = recordingDatabase(14, 3)
    const secondResult = await reader(second.db).read(testFastifyRequest(tenant, alice), {
      view: 'gone_quiet',
    })
    expect(firstResult.data?.page_info.dataset_revision).not.toBe(
      secondResult.data?.page_info.dataset_revision
    )
  })
})
