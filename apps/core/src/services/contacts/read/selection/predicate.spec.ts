import { describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely'
import { ContactsV2ListQuerySchema } from '@sara/contracts'
import type { Database } from '../../../../config/database'
import {
  activeContactViewPredicate,
  activeContactPredicate,
  buildContactListPredicate,
  containsPattern,
  type ContactListScope,
} from './predicate'

const scope: ContactListScope = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  principalId: '00000000-0000-4000-8000-000000000002',
  perspective: 'personal',
  accountIds: [],
  permissionRevision: 'revision-a',
  fingerprint: 'fingerprint-a',
}

const db = new Kysely<Database>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

function compile(predicate: ReturnType<typeof buildContactListPredicate>) {
  return sql`select p.id from public.contact p where ${predicate}`.compile(db)
}

describe('W03-A1 selection predicate', () => {
  it('W03-A1-T04 keeps search and every relation filter in one server predicate', () => {
    const predicate = buildContactListPredicate(scope, {
      search: 'Ada',
      company_ids: ['00000000-0000-4000-8000-000000000003'],
      initiative_ids: ['00000000-0000-4000-8000-000000000004'],
      hat_ids: ['00000000-0000-4000-8000-000000000005'],
      tags: ['investor'],
    })
    const compiled = compile(predicate)
    // Every caller value is a bound parameter, never spliced into the statement.
    expect(compiled.sql).not.toContain('Ada')
    expect(compiled.sql).not.toContain('investor')
    expect(compiled.parameters).toContain('%Ada%')
    expect(compiled.parameters).toContain('investor')
  })
})

describe('A-1 active contact domain', () => {
  it('excludes trashed and merged-away contacts from every list, count and selection read', () => {
    const compiled = compile(buildContactListPredicate(scope, {}))
    expect(compiled.sql).toContain('"p"."deleted_at" is null')
    expect(compiled.sql).toMatch(
      /not exists \(select 1 from public\.contact_merge_redirect merged_away\s+where merged_away\.tenant_id = "p"\."tenant_id"\s+and merged_away\.source_id = "p"\."id"\)/
    )
  })

  it('resolves the lifecycle of a Schema-V1 contact view row through its person row', () => {
    const compiled =
      sql`select c.id from contact c where ${activeContactViewPredicate('c')}`.compile(db)
    expect(compiled.sql).toContain('lifecycle.id = "c"."id"')
    expect(compiled.sql).toContain('lifecycle.tenant_id = "c"."tenant_id"')
    expect(compiled.sql).toContain('"lifecycle"."deleted_at" is null')
    expect(compiled.sql).toContain('merged_away.source_id = "lifecycle"."id"')
    const person = sql`select 1 where ${activeContactPredicate('x')}`.compile(db)
    expect(person.sql).toContain('"x"."deleted_at" is null')
  })
})

describe('A-3 contact search', () => {
  it('matches names, company, role and channel values but never the JSON document or its keys', () => {
    const compiled = compile(buildContactListPredicate(scope, { search: 'email' }))
    // The old predicate matched `contacts::text`, so "email" hit every contact with an email key.
    expect(compiled.sql).not.toMatch(/"contacts"\s*::\s*text/)
    expect(compiled.sql).not.toMatch(/contacts"?\)?::text/)
    // Scalar channel fields are read by value, only when they are scalars.
    for (const key of ['email', 'phone', 'mobile', 'role', 'organization'])
      expect(compiled.sql).toContain(`"p"."contacts"->'${key}') in ('string', 'number')`)
    // Array entries: strings as themselves, objects only through their value fields.
    expect(compiled.sql).toContain("entry.value->>'value'")
    expect(compiled.sql).toContain('jsonb_array_elements(')
    expect(compiled.sql).not.toContain("entry.value->>'label'")
    expect(compiled.sql).toContain('public.contact_channel_link channel_link')
    expect(compiled.sql).toContain('search_company.name ilike')
    expect(compiled.sql).toContain('search_cc.role_title')
    expect(compiled.sql).toContain('search_cc.is_current = true')
    // The full display name matches as a person reads it ("Ada Lovelace").
    expect(compiled.sql).toContain('concat_ws(\' \', nullif(btrim("p"."first_name"), \'\')')
    expect(compiled.parameters.filter((value) => value === '%email%').length).toBeGreaterThan(5)
  })

  it('treats %, _ and backslash in what a person typed as literal characters', () => {
    expect(containsPattern('50%_off\\')).toBe('%50\\%\\_off\\\\%')
    const compiled = compile(buildContactListPredicate(scope, { search: '  a_b ' }))
    expect(compiled.parameters).toContain('%a\\_b%')
  })
})

describe('A-3 formality and introduced-by filters', () => {
  it('filters a recorded formality, and reads unknown as unknown or not recorded', () => {
    const sie = compile(buildContactListPredicate(scope, { formality: 'Sie' }))
    expect(sie.sql).toContain('"p"."formality" = $')
    expect(sie.parameters).toContain('Sie')
    const unknown = compile(buildContactListPredicate(scope, { formality: 'unknown' }))
    expect(unknown.sql).toContain(`coalesce("p"."formality", 'unknown') = 'unknown'`)
  })

  it('filters contacts with a recorded introduced_by relation to the given contact', () => {
    const introducer = '00000000-0000-4000-8000-000000000009'
    const compiled = compile(buildContactListPredicate(scope, { introduced_by: introducer }))
    expect(compiled.sql).toContain('public.contact_relation introduced')
    expect(compiled.sql).toContain('introduced.contact_id = "p"."id"')
    expect(compiled.sql).toContain(`introduced.type = 'introduced_by'`)
    expect(compiled.parameters).toContain(introducer)
    expect(compiled.parameters).toContain(scope.tenantId)
  })

  it('accepts both filters in the strict list query contract and rejects unknown values', () => {
    const parsed = ContactsV2ListQuerySchema.parse({
      formality: 'du',
      introduced_by: '00000000-0000-4000-8000-000000000009',
    })
    expect(parsed).toMatchObject({ formality: 'du' })
    expect(ContactsV2ListQuerySchema.safeParse({ formality: 'formal' }).success).toBe(false)
    expect(ContactsV2ListQuerySchema.safeParse({ introduced_by: 'Ada' }).success).toBe(false)
  })
})

describe('1.78 independent list activity', () => {
  it.each([undefined, 'active', 'inactive', 'all'] as const)(
    'binds %s consistently for list rows, totals and selection while preserving lifecycle',
    (activity) => {
      const predicate = buildContactListPredicate(scope, { activity })
      const rows = sql`select p.id from public.contact p where ${predicate}`.compile(db)
      const count = sql`select count(*) from public.contact p where ${predicate}`.compile(db)
      expect(rows.parameters).toEqual(count.parameters)
      expect(rows.sql.split(' where ')[1]).toEqual(count.sql.split(' where ')[1])
      expect(rows.sql).toContain('"p"."deleted_at" is null')
      expect(rows.sql).toContain('contact_merge_redirect')
      if (activity === 'all') expect(rows.sql).not.toContain('"p"."is_active"')
      else {
        const match = rows.sql.match(/"p"\."is_active" = \$(\d+)/)
        expect(match).not.toBeNull()
        expect(rows.parameters[Number(match![1]) - 1]).toBe(activity !== 'inactive')
      }
    }
  )

  it('keeps inactive identities eligible for AI search and deduplication', () => {
    expect(sql`select 1 where ${activeContactPredicate()}`.compile(db).sql)
      .not.toContain('is_active')
    expect(sql`select 1 where ${activeContactViewPredicate()}`.compile(db).sql)
      .not.toContain('is_active')
  })
})
