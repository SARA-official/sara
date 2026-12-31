import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/database')>()),
  getDatabase: () => holder.db,
}))
vi.mock('../../../queues', () => ({ getLearnerQueue: vi.fn() }))
vi.mock('../../prepared-metadata/PreparedObjectRegistrationService', () => ({
  preparedObjectRegistrationService: { registerContactById: vi.fn() },
}))
vi.mock('../channels/service', () => ({ contactChannelService: { current: vi.fn() } }))

import { ContactsIdentityService } from './service'

const tenantId = '00000000-0000-4000-8000-000000000001'
const principalId = '00000000-0000-4000-8000-000000000002'
const id = '00000000-0000-4000-8000-000000000003'
const actor = { traceId: 'trace', actorType: 'user' as const, actorId: principalId, source: 'api' }

/** A database that answers the reservation and the locked person read, and records the rest. */
function fakeDb(person: Record<string, unknown>) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes('insert into "contacts_identity_request"'))
          return { rows: [{ idempotency_key: 'key-1' }] }
        if (query.sql.includes('from "contact"')) return { rows: [person] }
        if (query.sql.startsWith('update "contact"')) throw new Error('identity update reached')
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

function patch(expectedVersion: number) {
  return new ContactsIdentityService().patch(
    id,
    {
      request_id: 'request-1',
      idempotency_key: 'key-1',
      expected_version: expectedVersion,
      changes: { nickname: 'Ada' },
    } as never,
    tenantId,
    principalId,
    actor
  )
}

describe('D-2 identity PATCH on a trashed contact', () => {
  beforeEach(() => {
    holder.db = null
  })

  it('answers CONTACT_IN_TRASH, never a version conflict, and writes nothing', async () => {
    const trashed = { id, tenant_id: tenantId, record_version: 4, deleted_at: new Date() }
    for (const version of [4, 3]) {
      const fake = fakeDb(trashed)
      holder.db = fake.db
      // Deleting bumped the version, so the editor's version is stale as well: trash still wins.
      await expect(patch(version)).rejects.toMatchObject({
        code: 'CONTACT_IN_TRASH',
        statusCode: 409,
      })
      expect(fake.statements.some((query) => query.sql.startsWith('update "person"'))).toBe(false)
    }
  })

  it('keeps VERSION_CONFLICT for an active contact that changed', async () => {
    const fake = fakeDb({ id, tenant_id: tenantId, record_version: 5, deleted_at: null })
    holder.db = fake.db
    await expect(patch(4)).rejects.toMatchObject({ code: 'VERSION_CONFLICT', statusCode: 409 })
  })

  it.each([['gender', 'male'], ['preferred_language', 'de']])('fills the product unknown %s sentinel without treating it as a replaced known value', async (field, value) => {
    const fake = fakeDb({ id, tenant_id: tenantId, record_version: 4, deleted_at: null, [field]: 'unknown' })
    holder.db = fake.db
    await expect(new ContactsIdentityService().patch(id, {
      request_id: 'request-1', idempotency_key: 'key-1', expected_version: 4,
      changes: { [field]: value },
    } as never, tenantId, principalId, { ...actor, source: 'canonical-agent' }, { replacementFields: [] }))
      .rejects.toThrow('identity update reached')
  })

  it.each([
    ['first_name', 'Ada', 'Grace'], ['last_name', 'Lovelace', 'Hopper'],
    ['notes', 'Keep this note', 'Replacement note'], ['role', 'Researcher', 'Director'],
    ['gender', 'female', 'male'], ['preferred_language', 'fr', 'de'],
  ])('rejects agent replacement of filled %s under the contact lock before any update', async (field, current, proposed) => {
    const fake = fakeDb({ id, tenant_id: tenantId, record_version: 7, deleted_at: null,
      [field]: current, contacts: { role: current } })
    holder.db = fake.db
    await expect(new ContactsIdentityService().patch(id, {
      request_id: 'request-1', idempotency_key: 'key-1', expected_version: 7,
      changes: { [field]: proposed, email: 'new@example.test' },
    } as never, tenantId, principalId, { ...actor, source: 'canonical-agent' })).rejects.toMatchObject({
      code: 'CONTACT_REPLACEMENT_INTENT_REQUIRED', statusCode: 403,
    })
    expect(fake.statements.some((query) => query.sql.includes('for update'))).toBe(true)
    expect(fake.statements.some((query) => /^(update|delete)/i.test(query.sql))).toBe(false)
  })

  it.each([
    ['empty fill', null, 'New note', 'canonical-agent', []],
    ['unchanged value', 'Keep note', 'Keep note', 'canonical-agent', []],
    ['explicit field authorization', 'Keep note', 'New note', 'canonical-agent', ['notes']],
    ['ordinary manual UI PATCH', 'Keep note', 'New note', 'api', undefined],
  ] as const)('permits %s to reach the existing identity update', async (_name, current, proposed, source, fields) => {
    const fake = fakeDb({ id, tenant_id: tenantId, record_version: 7, deleted_at: null, notes: current })
    holder.db = fake.db
    await expect(new ContactsIdentityService().patch(id, {
      request_id: 'request-1', idempotency_key: 'key-1', expected_version: 7,
      changes: { notes: proposed },
    } as never, tenantId, principalId, { ...actor, source },
      fields === undefined ? undefined : { replacementFields: fields }
    )).rejects.toThrow('identity update reached')
    expect(fake.statements.some((query) => query.sql.startsWith('update "contact"'))).toBe(true)
  })
})
