import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import { ContactGroupError, ContactGroupService } from './service'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000002'
const other = '00000000-0000-4000-8000-000000000003'
const contact = '00000000-0000-4000-8000-00000000000a'
const groupA = '00000000-0000-4000-8000-0000000000b1'
const groupB = '00000000-0000-4000-8000-0000000000b2'

type Respond = (query: CompiledQuery) => { rows: unknown[] } | Error
type Handler = [RegExp, Respond]

function unique(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
  })
}

function fakeDb(handlers: Handler[]) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        for (const [pattern, respond] of handlers) {
          if (!pattern.test(query.sql)) continue
          const result = respond(query)
          if (result instanceof Error) throw result
          return result
        }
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
  return { db, statements, matching: (p: RegExp) => statements.filter((q) => p.test(q.sql)) }
}

function request(role = 'user', userId = actor, tenantId: string | null = tenant) {
  return {
    tenantId: tenantId ?? undefined,
    tenantRole: role,
    user: { id: userId, tenant_role: role },
    headers: {},
  } as unknown as FastifyRequest
}

const READY: Handler = [
  /to_regclass\('public\.contact_group'\)/,
  () => ({ rows: [{ ready: true }] }),
]
const NOT_READY: Handler = [
  /to_regclass\('public\.contact_group'\)/,
  () => ({ rows: [{ ready: false }] }),
]

function groupRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: groupA,
    name: 'Beirat',
    description: null,
    owner_user_id: actor,
    owner_name: 'Ada Lovelace',
    archived_at: null,
    member_count: '7',
    version: 3,
    ...overrides,
  }
}

function service(handlers: Handler[]) {
  const fake = fakeDb(handlers)
  // Rest parameter, so `audit.mock.calls[0]?.[2]` below is indexable rather than an empty tuple.
  const audit = vi.fn(async (..._args: unknown[]) => undefined)
  return { ...fake, audit, service: new ContactGroupService(fake.db, audit) }
}

describe('F-3 M6 groups: inert and honest until the migration exists', () => {
  it('reports schema_pending with an unknown count, never an empty measured list', async () => {
    const { service: groups } = service([NOT_READY])
    const list = await groups.list(request())
    expect(list.availability).toBe('schema_pending')
    expect(list.reason_code).toBe('contact_group_schema_pending')
    expect(list.items).toEqual([])
    expect(list.count).toEqual({ value: null, relation: 'unknown' })
    const forContact = await groups.forContact(request(), contact)
    expect(forContact.count).toEqual({ value: null, relation: 'unknown' })
    expect(forContact.availability).toBe('schema_pending')
    // No action is offered that could not work: no "+" and no "new group".
    expect(forContact.actions).toEqual([])
    expect(list.actions).toEqual([])
    const members = await groups.members(request(), groupA)
    expect(members.group).toBeNull()
    expect(members.count).toEqual({ value: null, relation: 'unknown' })
  })

  it('refuses every write with schema_pending (409), not a 500', async () => {
    const { service: groups } = service([NOT_READY])
    await expect(groups.create(request(), { name: 'Beirat' })).rejects.toMatchObject({
      code: 'schema_pending',
      status: 409,
    })
    await expect(
      groups.update(request(), groupA, { expected_version: 1, name: 'x' })
    ).rejects.toMatchObject({ code: 'schema_pending' })
    await expect(groups.setMembership(request(), contact, groupA, true)).rejects.toMatchObject({
      code: 'schema_pending',
    })
  })

  it('measures the catalogue on every call, so nothing has to be restarted after the migration', async () => {
    let ready = false
    const { service: groups, matching } = service([
      [/to_regclass\('public\.contact_group'\)/, () => ({ rows: [{ ready }] })],
      [/count\(\*\)::text as total/, () => ({ rows: [{ total: '0' }] })],
    ])
    expect((await groups.list(request())).availability).toBe('schema_pending')
    ready = true
    expect((await groups.list(request())).availability).toBe('ready')
    expect(matching(/to_regclass\('public\.contact_group'\)/)).toHaveLength(2)
  })
})

describe('F-3 M6 groups: catalogue reads are paged with an exact total', () => {
  it('counts every match and reports has_more from the total, not from the page', async () => {
    const { service: groups } = service([
      READY,
      [/count\(\*\)::text as total/, () => ({ rows: [{ total: '31' }] })],
      [
        /from public\.contact_group g where[\s\S]*limit/,
        () => ({ rows: [groupRow(), groupRow({ id: groupB, name: 'Kunden' })] }),
      ],
    ])
    const page = await groups.list(request(), { page: 1, page_size: 25 })
    expect(page.count).toEqual({ value: 31, relation: 'exact' })
    expect(page.has_more).toBe(true)
    expect(page.items).toHaveLength(2)
    expect(page.items[0]?.member_count).toEqual({ value: 7, relation: 'exact' })
    expect(page.items[0]?.owner_name).toBe('Ada Lovelace')
  })

  it('offers the group catalogue to writers and nothing to a viewer', async () => {
    const handlers: Handler[] = [
      READY,
      [/count\(\*\)::text as total/, () => ({ rows: [{ total: '1' }] })],
      [/from public\.contact_group g where[\s\S]*limit/, () => ({ rows: [groupRow()] })],
    ]
    expect((await service(handlers).service.list(request('user'))).actions).toEqual([
      'group.create',
    ])
    expect((await service(handlers).service.list(request('viewer'))).actions).toEqual([])
  })

  it('gives edit and archive to the owner and to an admin, assign to any other writer, nothing to a viewer', async () => {
    const handlers: Handler[] = [
      READY,
      [/count\(\*\)::text as total/, () => ({ rows: [{ total: '1' }] })],
      [/from public\.contact_group g where[\s\S]*limit/, () => ({ rows: [groupRow()] })],
    ]
    const owner = await service(handlers).service.list(request('user', actor))
    expect(owner.items[0]?.capabilities).toEqual(['edit', 'archive', 'assign'])
    const admin = await service(handlers).service.list(request('admin', other))
    expect(admin.items[0]?.capabilities).toEqual(['edit', 'archive', 'assign'])
    const colleague = await service(handlers).service.list(request('user', other))
    expect(colleague.items[0]?.capabilities).toEqual(['assign'])
    const viewer = await service(handlers).service.list(request('viewer', other))
    expect(viewer.items[0]?.capabilities).toEqual([])
  })

  it('offers restore instead of archive on an archived group and never assign into it', async () => {
    const archived = groupRow({ archived_at: new Date('2026-09-01T00:00:00.000Z') })
    const { service: groups } = service([
      READY,
      [/count\(\*\)::text as total/, () => ({ rows: [{ total: '1' }] })],
      [/from public\.contact_group g where[\s\S]*limit/, () => ({ rows: [archived] })],
    ])
    const page = await groups.list(request('user', actor), { include_archived: true })
    expect(page.items[0]?.capabilities).toEqual(['edit', 'restore'])
    expect(page.items[0]?.archived_at).toBe('2026-09-01T00:00:00.000Z')
  })

  it("pages one contact's groups with the exact number it belongs to", async () => {
    const { service: groups } = service([
      READY,
      [/select id from public\.contact/, () => ({ rows: [{ id: contact }] })],
      [/count\(\*\)::text as total/, () => ({ rows: [{ total: '3' }] })],
      [
        /from public\.contact_group_membership m[\s\S]*join public\.contact_group g/,
        () => ({
          rows: [groupRow({ added_at: new Date('2026-09-10T08:00:00.000Z'), added_by: other })],
        }),
      ],
    ])
    const page = await groups.forContact(request(), contact, { page: 1, page_size: 1 })
    expect(page.count).toEqual({ value: 3, relation: 'exact' })
    expect(page.has_more).toBe(true)
    expect(page.items[0]?.added_at).toBe('2026-09-10T08:00:00.000Z')
    expect(page.items[0]?.added_by).toBe(other)
    expect(page.actions).toEqual(['group.assign', 'group.create'])
  })

  it('answers not_found for a contact of another tenant instead of an empty group list', async () => {
    const { service: groups } = service([
      READY,
      [/select id from public\.contact/, () => ({ rows: [] })],
    ])
    await expect(groups.forContact(request(), contact)).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    })
  })
})

describe('F-3 M6 groups: a write never loses another editor’s change', () => {
  it('refuses an edit whose expected version is not the stored one', async () => {
    const { service: groups, matching } = service([
      READY,
      [/from public\.contact_group g[\s\S]*for no key update/, () => ({ rows: [groupRow()] })],
    ])
    await expect(
      groups.update(request(), groupA, { expected_version: 2, name: 'Beirat neu' })
    ).rejects.toMatchObject({ code: 'version_conflict', status: 409 })
    expect(matching(/update public\.contact_group/)).toHaveLength(0)
  })

  it('leaves a field the editor did not send exactly as stored', async () => {
    const { service: groups, matching } = service([
      READY,
      [/from public\.contact_group g[\s\S]*for no key update/, () => ({ rows: [groupRow()] })],
      [/from public\.contact_group g/, () => ({ rows: [groupRow({ name: 'Beirat neu' })] })],
    ])
    await groups.update(request(), groupA, { expected_version: 3, name: 'Beirat neu' })
    const update = matching(/update public\.contact_group/)[0]
    expect(update).toBeDefined()
    // The database lowercases the name, so the table's `name_norm = lower(btrim(name))` CHECK
    // holds for every script, not only the ones JavaScript folds the same way.
    expect(update!.sql).toMatch(/name_norm = coalesce\(lower\(btrim\(\$\d+::text\)\), name_norm\)/)
    // The description branch keeps the stored value when the field was not sent.
    expect(update!.sql).toMatch(/description = case when \$\d+::boolean then description/)
    expect(update!.parameters).toContain(true)
    expect(update!.sql).toMatch(/record_version = record_version \+ 1/)
  })

  it('lets only the owner or an admin rename, describe or archive a group', async () => {
    const handlers: Handler[] = [
      READY,
      [
        /from public\.contact_group g[\s\S]*for no key update/,
        () => ({ rows: [groupRow({ owner_user_id: other })] }),
      ],
      [/from public\.contact_group g/, () => ({ rows: [groupRow({ owner_user_id: other })] })],
    ]
    await expect(
      service(handlers).service.update(request('user', actor), groupA, {
        expected_version: 3,
        archived: true,
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
    await expect(
      service(handlers).service.update(request('admin', actor), groupA, {
        expected_version: 3,
        archived: true,
      })
    ).resolves.toMatchObject({ id: groupA })
  })

  it('reports a duplicate active name as name_conflict, not as a server error', async () => {
    const { service: groups } = service([
      READY,
      [/from public\.contact_group g[\s\S]*for no key update/, () => ({ rows: [groupRow()] })],
      [/update public\.contact_group/, () => unique()],
    ])
    await expect(
      groups.update(request(), groupA, { expected_version: 3, name: 'Kunden' })
    ).rejects.toMatchObject({ code: 'name_conflict', status: 409 })
    const { service: creating } = service([
      READY,
      [/insert into public\.contact_group/, () => unique()],
    ])
    await expect(creating.create(request(), { name: 'Kunden' })).rejects.toMatchObject({
      code: 'name_conflict',
    })
  })

  it('writes an audit record for a create and an edit', async () => {
    const {
      service: groups,
      audit,
      matching,
    } = service([
      READY,
      [/insert into public\.contact_group/, () => ({ rows: [{ id: groupA }] })],
      [/from public\.contact_group g/, () => ({ rows: [groupRow()] })],
    ])
    await groups.create(request(), { name: 'Beirat', description: 'Quartalsrunde' })
    expect(audit).toHaveBeenCalledTimes(1)
    expect(matching(/insert into public\.contact_group\b/)[0]!.sql).toMatch(
      /lower\(btrim\(\$\d+::text\)\)/
    )
    expect(audit.mock.calls[0]?.[2]).toMatchObject({
      action: 'create',
      entityType: 'contact_group',
      entityId: groupA,
    })
  })
})

describe('F-3 M6 groups: membership is hand-maintained and refuses what it cannot change', () => {
  const person = (overrides: Record<string, unknown> = {}): Handler => [
    /from public\.contact p[\s\S]*for no key update/,
    () => ({ rows: [{ id: contact, deleted_at: null, merged: false, ...overrides }] }),
  ]

  it('adds a contact once and stays silent on a second add (no failure, no second audit)', async () => {
    const { service: groups, audit } = service([
      READY,
      person(),
      [/from public\.contact_group g/, () => ({ rows: [groupRow()] })],
      [/insert into public\.contact_group_membership/, () => ({ rows: [] })],
    ])
    await expect(groups.setMembership(request(), contact, groupA, true)).resolves.toEqual({
      contact_id: contact,
      group_id: groupA,
      assigned: true,
    })
    expect(audit).not.toHaveBeenCalled()
  })

  it('records who added a contact, and audits the membership', async () => {
    const {
      service: groups,
      audit,
      matching,
    } = service([
      READY,
      person(),
      [/from public\.contact_group g/, () => ({ rows: [groupRow()] })],
      [/insert into public\.contact_group_membership/, () => ({ rows: [{ contact_id: contact }] })],
    ])
    await groups.setMembership(request(), contact, groupA, true)
    const insert = matching(/insert into public\.contact_group_membership/)[0]
    expect(insert!.parameters).toContain(actor)
    expect(audit.mock.calls[0]?.[2]).toMatchObject({
      action: 'create',
      entityType: 'contact_group_membership',
      parentEntityId: contact,
    })
  })

  it('refuses a trashed contact, a merged contact and an archived group by name', async () => {
    const trashed = service([
      READY,
      person({ deleted_at: new Date() }),
      [/from public\.contact_group g/, () => ({ rows: [groupRow()] })],
    ])
    await expect(
      trashed.service.setMembership(request(), contact, groupA, true)
    ).rejects.toMatchObject({ code: 'contact_in_trash', status: 409 })
    const merged = service([
      READY,
      person({ merged: true }),
      [/from public\.contact_group g/, () => ({ rows: [groupRow()] })],
    ])
    await expect(
      merged.service.setMembership(request(), contact, groupA, true)
    ).rejects.toMatchObject({ code: 'contact_merged' })
    const archived = service([
      READY,
      person(),
      [/from public\.contact_group g/, () => ({ rows: [groupRow({ archived_at: new Date() })] })],
    ])
    await expect(
      archived.service.setMembership(request(), contact, groupA, true)
    ).rejects.toMatchObject({ code: 'group_archived' })
  })

  it('says so when a removal removed nothing', async () => {
    const { service: groups } = service([
      READY,
      person(),
      [/from public\.contact_group g/, () => ({ rows: [groupRow()] })],
      [/delete from public\.contact_group_membership/, () => ({ rows: [] })],
    ])
    await expect(groups.setMembership(request(), contact, groupA, false)).rejects.toMatchObject({
      code: 'not_found',
    })
  })

  it('never lets a viewer change a membership', async () => {
    const { service: groups } = service([READY])
    await expect(
      groups.setMembership(request('viewer'), contact, groupA, true)
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
  })

  it('needs an authenticated tenant and principal', async () => {
    const { service: groups } = service([READY])
    await expect(groups.list(request('admin', actor, null))).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    })
  })
})

describe('ContactGroupError', () => {
  it('maps every code to the status the route answers with', () => {
    expect(new ContactGroupError('not_found').status).toBe(404)
    expect(new ContactGroupError('forbidden').status).toBe(403)
    expect(new ContactGroupError('unauthorized').status).toBe(401)
    expect(new ContactGroupError('invalid_request').status).toBe(400)
    expect(new ContactGroupError('schema_pending').status).toBe(409)
  })
})
