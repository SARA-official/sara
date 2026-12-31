import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const holder = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:5432/unit'
  return { db: null as unknown as Record<string | symbol, unknown> }
})
vi.mock('../../../config/database', () => ({
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          const value = holder.db?.[property]
          return typeof value === 'function' ? value.bind(holder.db) : value
        },
      }
    ),
}))

import { GoogleContactsService } from '../../GoogleContactsService'
import { MicrosoftContactsService } from '../../MicrosoftContactsService'
import { emailFingerprints } from './service'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000011'
const trashedId = '00000000-0000-4000-8000-000000000201'
const purgedId = '00000000-0000-4000-8000-000000000202'

function install(respond: (query: CompiledQuery) => unknown[]) {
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
  holder.db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }) as unknown as Record<string | symbol, unknown>
  return statements
}

const suppressed = (email: string, contactId: string, inTrash: boolean) => ({
  email_fingerprint: emailFingerprints(tenant, { email })[0],
  contact_id: contactId,
  person_exists: inTrash,
  deleted_at: inTrash ? new Date() : null,
  purge_at: null,
})

const inserted = (statements: CompiledQuery[]) =>
  statements.filter((statement) => statement.sql.startsWith('insert into "contact"'))

describe('A-1 provider contact sync never recreates a deleted contact', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('Google: skips an address of a purged contact and counts it', async () => {
    const statements = install((query) =>
      query.sql.includes('contact_lifecycle_suppression')
        ? [suppressed('gone@example.test', purgedId, false)]
        : []
    )
    const service = new GoogleContactsService()
    vi.spyOn(service, 'listContacts').mockResolvedValue([
      {
        resourceName: 'people/1',
        names: [{ givenName: 'Gone', familyName: 'Person' }],
        emailAddresses: [{ value: 'Gone@Example.test' }],
      },
      {
        resourceName: 'people/2',
        names: [{ givenName: 'New', familyName: 'Person' }],
        emailAddresses: [{ value: 'new@example.test' }],
      },
    ])
    const result = await service.syncContactsToDatabase(user, 'token', tenant)
    expect(result).toMatchObject({
      success: true,
      contacts_created: 1,
      contacts_suppressed: 1,
      contacts_skipped: 1,
    })
    const writes = inserted(statements)
    expect(writes).toHaveLength(1)
    expect(JSON.stringify(writes[0]!.parameters)).toContain('new@example.test')
    expect(JSON.stringify(writes[0]!.parameters)).not.toContain('Gone@Example.test')
  })

  it('Microsoft: neither updates a trashed contact nor recreates a purged one', async () => {
    const statements = install((query) => {
      if (query.sql.includes('contact_lifecycle_suppression'))
        return [suppressed('gone@example.test', purgedId, false)]
      if (query.sql.includes('p.deleted_at IS NOT NULL')) return [{ id: trashedId }]
      if (query.sql.startsWith('select * from "contact"'))
        return [
          {
            id: trashedId,
            tenant_id: tenant,
            first_name: 'Trashed',
            last_name: 'Person',
            contacts: { email: 'trashed@example.test' },
          },
        ]
      return []
    })
    const service = new MicrosoftContactsService()
    vi.spyOn(service, 'listContacts').mockResolvedValue([
      {
        id: 'a',
        provider_contact_id: 'ms-1',
        email: 'trashed@example.test',
        first_name: 'Trashed',
        last_name: 'Person',
      },
      {
        id: 'b',
        provider_contact_id: 'ms-2',
        email: 'gone@example.test',
        first_name: 'Gone',
        last_name: 'Person',
      },
      {
        id: 'c',
        provider_contact_id: 'ms-3',
        email: 'new@example.test',
        first_name: 'New',
        last_name: 'Person',
      },
    ])
    const result = await service.syncContactsToDatabase(user, 'token', tenant)
    expect(result).toMatchObject({
      success: true,
      contacts_created: 1,
      contacts_updated: 0,
      contacts_skipped: 2,
      contacts_suppressed: 2,
    })
    expect(statements.some((statement) => statement.sql.startsWith('update "contact"'))).toBe(false)
    const writes = inserted(statements)
    expect(writes).toHaveLength(1)
    expect(JSON.stringify(writes[0]!.parameters)).toContain('new@example.test')
  })
})
