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
  ContactsV2FacetQuerySchema,
  ContactsV2FacetsResponseSchema,
  ContactsV2ListQuerySchema,
} from '@sara/contracts'
import type { Database } from '../../../../config/database'
import { ContactListReadService } from './ContactListReadService'
import { encodeContactListCursor } from './cursor'
import { testFastifyRequest } from '../test-helpers'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'
const acme = '00000000-0000-4000-8000-00000000c001'
const zeta = '00000000-0000-4000-8000-00000000c002'
const now = new Date('2030-01-01T00:00:00.000Z')
const secret = Buffer.alloc(32, 7)

function recordingDatabase(values: Array<{ key: string; label: string; count: string }>) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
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

describe('A-3 relation facets are keyed by the ID their filter takes', () => {
  it('keys the company facet by company UUID, a value the list filter accepts', async () => {
    const { db, statements } = recordingDatabase([{ key: acme, label: 'Acme', count: '2' }])
    const result = await reader(db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'company',
    })
    expect(ContactsV2FacetsResponseSchema.safeParse(result).success).toBe(true)
    expect(result.data?.items).toEqual([
      { key: acme, label: 'Acme', count: { value: 2, relation: 'exact' } },
    ])
    // The picked key goes straight into the list query; a company name never validated there.
    expect(
      ContactsV2ListQuerySchema.safeParse({ company_ids: [result.data!.items[0]!.key] }).success
    ).toBe(true)
    expect(ContactsV2ListQuerySchema.safeParse({ company_ids: ['Acme'] }).success).toBe(false)
    const picker = statements.find((item) => item.sql.includes('as sort_label'))!
    expect(picker.sql).toContain('facet_company.id::text as key')
    // Counted over the same relation the company filter matches: every current company.
    expect(picker.sql).toContain(
      'join contact_company facet_cc on facet_cc.contact_id = filtered.id'
    )
    expect(picker.sql).toContain('facet_cc.is_current = true')
    expect(picker.sql).toContain('count(distinct contact_id)')
    expect(picker.sql).not.toContain("nullif(btrim(company_name), '') as key")
    expect(result.coverage.sources.map((source) => source.source)).toContain('contact_company')
  })

  it('serves the hat and initiative catalogues instead of answering source_not_bound', async () => {
    for (const facet of ['hat', 'initiative'] as const) {
      const { db, statements } = recordingDatabase([{ key: zeta, label: 'Board', count: '1' }])
      const result = await reader(db).readFacets(testFastifyRequest(tenant, alice), { facet })
      expect(result.availability).toEqual({
        state: 'ready',
        reason_code: null,
        binding_wave: 'W03',
      })
      expect(result.data?.items[0]).toMatchObject({ key: zeta, label: 'Board' })
      const picker = statements.find((item) => item.sql.includes('as sort_label'))!
      if (facet === 'hat') {
        expect(picker.sql).toContain('join contact_hats facet_ch')
        expect(picker.sql).toContain('facet_ch.is_active = true')
        expect(picker.sql).toContain('join hats facet_hat')
      } else {
        expect(picker.sql).toContain('join initiative_stakeholder facet_stakeholder')
        expect(picker.sql).toContain('facet_initiative.archived_at is null')
      }
      expect(picker.parameters).toContain(tenant)
      expect(ContactsV2ListQuerySchema.safeParse({ [`${facet}_ids`]: [zeta] }).success).toBe(true)
    }
  })

  it('reads the facet candidates from the active domain only', async () => {
    const { db, statements } = recordingDatabase([])
    await reader(db).readFacets(testFastifyRequest(tenant, alice), { facet: 'company' })
    const picker = statements.find((item) => item.sql.includes('as facet_digest'))!
    expect(picker.sql).toContain('"p"."deleted_at" is null')
    expect(picker.sql).toContain('public.contact_merge_redirect merged_away')
  })

  it('pages ID-keyed values in name order and continues after the last (name, key)', async () => {
    const many = Array.from({ length: 26 }, (_, index) => ({
      key: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      label: `Company ${String(index).padStart(2, '0')}`,
      count: '1',
    }))
    const first = recordingDatabase(many)
    const page = await reader(first.db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'company',
    })
    expect(page.data?.items).toHaveLength(25)
    expect(page.data?.page_info.has_more).toBe(true)
    const cursor = page.data!.page_info.next_cursor!
    const firstSql = first.statements.find((item) => item.sql.includes('as sort_label'))!
    expect(firstSql.sql).toContain('order by lower(label) asc, key asc')

    const second = recordingDatabase(many)
    await reader(second.db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'company',
      cursor,
    })
    const next = second.statements.find((item) => item.sql.includes('as sort_label'))!
    expect(next.sql).toContain('(lower(label), key) > ($')
    expect(next.parameters).toContain('company 24')
    expect(next.parameters).toContain(many[24]!.key)
  })

  it('rejects a continuation that does not carry a (name, key) position', async () => {
    const many = Array.from({ length: 26 }, (_, index) => ({
      key: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      label: `Company ${String(index).padStart(2, '0')}`,
      count: '1',
    }))
    const first = recordingDatabase(many)
    const page = await reader(first.db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'company',
    })
    // Same binding and revision as a genuine continuation, but the key is a bare value, as the
    // name-keyed facet pages wrote it.
    const genuine = JSON.parse(
      Buffer.from(page.data!.page_info.next_cursor!.split('.')[0]!, 'base64url').toString('utf8')
    ) as { fingerprint: string; revision: string }
    const bare = encodeContactListCursor(
      {
        fingerprint: genuine.fingerprint,
        revision: genuine.revision,
        sort: 'name',
        order: 'asc',
        key: 'Acme',
        id: '00000000-0000-4000-8000-000000000000',
      },
      secret
    )
    const second = recordingDatabase(many)
    await expect(
      reader(second.db).readFacets(testFastifyRequest(tenant, alice), {
        facet: 'company',
        cursor: bare,
      })
    ).rejects.toMatchObject({ code: 'invalid_cursor', statusCode: 400 })
    expect(second.statements.some((item) => item.sql.includes('as sort_label'))).toBe(false)
  })
})

describe('A-3 formality in the list read', () => {
  it('passes the formality filter into the one list predicate and echoes it as applied', async () => {
    const { db, statements } = recordingDatabase([])
    const result = await reader(db).read(testFastifyRequest(tenant, alice), { formality: 'Sie' })
    const page = statements.find((item) => item.sql.includes('group_list as'))
    expect(page).toBeDefined()
    expect(page!.sql).toContain('"p"."formality" = $')
    expect(page!.parameters).toContain('Sie')
    expect(result.scope.applied_filters).toMatchObject({ formality: 'Sie' })
  })
})

describe('filter chips name their values after a reload', () => {
  it('reads only the requested keys, so a chip shows the name Core has for its ID', async () => {
    const { db, statements } = recordingDatabase([{ key: acme, label: 'Acme', count: '2' }])
    const result = await reader(db).readFacets(testFastifyRequest(tenant, alice), {
      facet: 'company',
      keys: [acme, zeta],
    })
    expect(result.data?.items).toEqual([
      { key: acme, label: 'Acme', count: { value: 2, relation: 'exact' } },
    ])
    for (const marker of ['as facet_digest', 'as sort_label']) {
      const statement = statements.find((item) => item.sql.includes(marker))!
      expect(statement.sql).toContain('and key in ($')
      expect(statement.parameters).toEqual(expect.arrayContaining([acme, zeta]))
    }
  })

  it('accepts at most 30 keys, the most a filter URL carries', () => {
    const keys = Array.from({ length: 31 }, (_, index) => `key-${index}`)
    expect(ContactsV2FacetQuerySchema.safeParse({ facet: 'tag', keys }).success).toBe(false)
    expect(
      ContactsV2FacetQuerySchema.safeParse({ facet: 'tag', keys: keys.slice(0, 30) }).success
    ).toBe(true)
  })
})

describe('C032 whole-view selection targets', () => {
  it('reads every member of a view through the list predicate and the view filter', async () => {
    const { db, statements } = recordingDatabase([])
    const result = await reader(db).selectionTargets(testFastifyRequest(tenant, alice), {
      view: 'favourites',
    })
    expect(result).toEqual({ ids: [], membershipUnknown: false })
    const read = statements.find((item) => item.sql.includes('select id from filtered'))!
    expect(read.sql).toContain('is_favourite = true')
    expect(read.sql).toContain('"p"."deleted_at" is null')
    expect(read.sql.trim().endsWith('select id from filtered order by id')).toBe(true)
  })

  it('reports an unknown membership instead of an empty or partial view', async () => {
    const { db, statements } = recordingDatabase([])
    // No mail account: Frequent cannot be evaluated, so its members are not known.
    const result = await reader(db).selectionTargets(testFastifyRequest(tenant, alice), {
      view: 'frequent',
    })
    expect(result).toEqual({ ids: [], membershipUnknown: true })
    expect(statements.some((item) => item.sql.includes('select id from filtered'))).toBe(false)
  })
})
