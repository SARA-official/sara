import { describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { carryChannels, transferLinks } from '../service'
import { buildMergePlan } from '../preview'
import { MERGE_RELINKED_REFERENCES, referenceInventory } from '../reference-inventory'

const tenant = '00000000-0000-4000-8000-000000000001'
const target = '00000000-0000-4000-8000-000000000101'
const source = '00000000-0000-4000-8000-000000000102'

function recordingDb(respond: (query: CompiledQuery) => unknown[] = () => []) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows: respond(query) }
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

describe('A-1 merge carries the remaining links to the surviving contact', () => {
  it('moves companies, hats, projects, initiatives, mail links, tasks and thread participation', async () => {
    const { db, statements } = recordingDb()
    await db.transaction().execute((trx) => transferLinks(trx, tenant, target, [source]))
    const statement = (pattern: RegExp) => {
      const found = statements.find((item) => pattern.test(item.sql))
      expect(found, String(pattern)).toBeDefined()
      return found!
    }
    for (const [pattern, scoped] of [
      [/update public\.contact_company moved\s+set contact_id/, 'candidate.tenant_id = $'],
      [/update public\.contact_hats moved\s+set contact_id/, 'moved.tenant_id = $'],
      [/update public\.hat_links moved set entity_id/, 'candidate.tenant_id = $'],
      [/update public\.contact_project moved set contact_id/, 'candidate.tenant_id = $'],
      [/update public\.initiative_stakeholder moved set person_id/, 'i.tenant_id = $'],
      [/update public\.email_contact_link moved set contact_id/, 'moved.tenant_id = $'],
      [/update public\.thread_participant tp set contact_id/, 'et.tenant_id = $'],
      [/update public\.task set person_id/, 'tenant_id = $'],
    ] as const) {
      const found = statement(pattern)
      // Every transfer is bounded to the tenant and to the merged sources.
      expect(found.sql).toContain(scoped)
      expect(found.parameters).toContain(tenant)
      expect(found.parameters).toContain(source)
      expect(found.parameters).toContain(target)
    }
    // One row per relation moves, and never onto a relation the target already holds, so the
    // move cannot violate a unique key; what cannot move stays on the source.
    for (const table of [
      'contact_company',
      'contact_hats',
      'hat_links',
      'contact_project',
      'initiative_stakeholder',
      'email_contact_link',
    ]) {
      const found = statement(new RegExp(`update public\\.${table} moved`))
      expect(found.sql).toContain('select distinct on (candidate.')
      expect(found.sql).toMatch(/not exists \(select 1 from public\.\w+ held/)
    }
    // A moved company or hat never becomes the target's primary one.
    expect(statement(/update public\.contact_company moved/).sql).toContain('is_primary = false')
    expect(statement(/update public\.contact_hats moved/).sql).toContain('is_primary = false')
    // Copied v2 links never fail the merge on an existing target row.
    for (const item of statements.filter((entry) => /^\s*insert/i.test(entry.sql)))
      expect(item.sql).toContain('on conflict')
  })

  it('reports every reference it carries as relink and every other one as kept on the source', async () => {
    const { db } = recordingDb((query) => {
      if (query.sql.includes('from pg_constraint fk'))
        return [
          ['contact_company', 'contact_id'],
          ['contact_hats', 'contact_id'],
          ['contact_project', 'contact_id'],
          ['initiative_stakeholder', 'person_id'],
          ['email_contact_link', 'contact_id'],
          ['task', 'person_id'],
          ['thread_participant', 'contact_id'],
          ['interaction', 'person_id'],
          ['communication_workstream', 'last_sender_contact_id'],
          ['initiative', 'owner_person_id'],
        ].map(([table_name, column_name]) => ({
          table_name,
          column_name,
          has_tenant_id: true,
          parent_table: null,
          parent_column: null,
          parent_key: null,
        }))
      return [{ count: '1' }]
    })
    const impact = await referenceInventory(db, tenant, [source])
    const handling = Object.fromEntries(
      impact.map((row) => [`${row.table}.${row.column}`, row.handling])
    )
    expect(handling).toEqual({
      'contact_company.contact_id': 'relink',
      'contact_hats.contact_id': 'relink',
      'contact_project.contact_id': 'relink',
      'initiative_stakeholder.person_id': 'relink',
      'email_contact_link.contact_id': 'relink',
      'task.person_id': 'relink',
      'thread_participant.contact_id': 'relink',
      'interaction.person_id': 'preserve_historical_source',
      'communication_workstream.last_sender_contact_id': 'preserve_historical_source',
      'initiative.owner_person_id': 'preserve_historical_source',
      'entity_association.crm_entity_id': 'preserve_historical_source',
      'hat_links.entity_id': 'relink',
    })
    // Fifteen references, five of them also under their canonical satellite names (V20261005010000).
    expect(MERGE_RELINKED_REFERENCES.size).toBe(20)
  })

  it('relinks the satellites under their canonical names too (V20261005010000)', () => {
    for (const canonical of [
      'contact_relation.contact_id',
      'contact_relation.related_contact_id',
      'contact_company.contact_id',
      'contact_hats.contact_id',
      'contact_project.contact_id',
    ])
      expect(MERGE_RELINKED_REFERENCES.has(canonical)).toBe(true)
  })
})

describe('A-1 merge keeps every address findable on the surviving contact', () => {
  it('keeps the chosen primary and adds every other address and number once, as secondary', () => {
    const merged = carryChannels(
      {
        email: 'ada@work.test',
        phone: '+43 1 234',
        role: 'CTO',
        emails: [{ label: 'Work', value: 'ADA@work.test' }],
      },
      [
        {
          contacts: { email: 'ada@home.test', emails: [{ label: 'Work', value: 'ADA@work.test' }] },
        },
        {
          contacts: {
            email: 'Ada@Home.test',
            phone: '+431234',
            emails: ['lovelace@old.test', { address: 'a@alias.test' }, { label: 'x' }],
            phones: [{ number: '+44 20 1' }],
          },
        },
      ]
    )
    expect(merged).toEqual({
      email: 'ada@work.test',
      phone: '+43 1 234',
      role: 'CTO',
      emails: [
        { label: 'Work', value: 'ADA@work.test' },
        { label: 'Secondary', value: 'ada@home.test' },
        { label: 'Secondary', value: 'lovelace@old.test' },
        { label: 'Secondary', value: 'a@alias.test' },
      ],
      phones: [{ label: 'Secondary', value: '+44 20 1' }],
    })
  })

  it('adds nothing when the survivor already carries every address', () => {
    expect(carryChannels({ email: 'a@x.test' }, [{ contacts: { email: 'A@X.test' } }])).toEqual({
      email: 'a@x.test',
    })
  })
})

describe('A-1 merge accepts only active contacts', () => {
  const person = (id: string) => ({
    id,
    tenant_id: tenant,
    first_name: 'Ada',
    last_name: 'Lovelace',
    title_before: null,
    title_after: null,
    nickname: null,
    linkedin_url: null,
    preferred_language: null,
    formality: null,
    gender: null,
    notes: null,
    contacts: {},
    tags: {},
    metadata: {},
    record_version: 1,
  })

  it('refuses a trashed contact on either side of a merge', async () => {
    const { db, statements } = recordingDb((query) => {
      if (query.sql.includes('record_version\n    from public.contact'))
        return [person(target), person(source)]
      if (query.sql.includes('as trashed'))
        return [
          { id: target, trashed: false, merged: false },
          { id: source, trashed: true, merged: false },
        ]
      return []
    })
    await expect(buildMergePlan(db, tenant, target, [source])).rejects.toMatchObject({
      code: 'in_trash',
    })
    // Refused before any relation or reference is read for the plan.
    expect(statements.some((item) => item.sql.includes('pg_constraint'))).toBe(false)
  })

  it('refuses a contact that was already merged away', async () => {
    const { db } = recordingDb((query) => {
      if (query.sql.includes('record_version\n    from public.contact'))
        return [person(target), person(source)]
      if (query.sql.includes('as trashed'))
        return [
          { id: target, trashed: false, merged: true },
          { id: source, trashed: false, merged: false },
        ]
      return []
    })
    await expect(buildMergePlan(db, tenant, target, [source])).rejects.toMatchObject({
      code: 'conflict',
    })
  })
})
