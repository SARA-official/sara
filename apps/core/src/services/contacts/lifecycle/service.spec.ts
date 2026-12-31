import { describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'
import {
  ContactLifecycleService,
  deletedAddressError,
  deletedAddressReason,
  emailFingerprints,
  mayRestore,
} from './service'

describe('contact lifecycle boundaries', () => {
  it('permits restore immediately before 720 hours and expires at the exact deadline', () => {
    const deletedAt = new Date('2026-01-01T00:00:00.000Z')
    const purgeAt = new Date(deletedAt.getTime() + 720 * 60 * 60 * 1000)
    expect(mayRestore(new Date(purgeAt.getTime() - 1), purgeAt)).toBe(true)
    expect(mayRestore(purgeAt, purgeAt)).toBe(false)
    expect(mayRestore(new Date(purgeAt.getTime() + 1000), purgeAt)).toBe(false)
  })

  it('normalizes and deduplicates tenant-bound email suppression fingerprints', () => {
    const contacts = {
      email: ' Person@Example.COM ',
      emails: ['person@example.com', { address: 'Other@Example.com' }, { value: ' ' }],
    }
    const first = emailFingerprints('tenant-a', contacts)
    expect(first).toHaveLength(2)
    expect(first).toEqual(emailFingerprints('tenant-a', contacts))
    expect(first).not.toEqual(emailFingerprints('tenant-b', contacts))
    expect(first.every((value) => /^[a-f0-9]{64}$/.test(value))).toBe(true)
    expect(first.join(',')).not.toContain('example.com')
  })
})

function recordingDb(respond: (query: CompiledQuery) => unknown[]) {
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

const tenant = '00000000-0000-4000-8000-000000000001'
const trashedId = '00000000-0000-4000-8000-0000000000a1'
const purgedId = '00000000-0000-4000-8000-0000000000a2'
const restoredId = '00000000-0000-4000-8000-0000000000a3'
const fingerprint = (email: string) => emailFingerprints(tenant, { email })[0]!

describe('A-1 deleted-address suppression lookup', () => {
  it('tells a trashed contact from a purged one, prefers the restorable answer, ignores stale rows', async () => {
    const deletedAt = new Date('2026-09-01T00:00:00.000Z')
    const purgeAt = new Date(deletedAt.getTime() + 720 * 3_600_000)
    const { db, statements } = recordingDb((query) =>
      query.sql.includes('contact_lifecycle_suppression')
        ? [
            // Purged: only the tombstone remains.
            {
              email_fingerprint: fingerprint('shared@example.test'),
              contact_id: purgedId,
              person_exists: false,
              deleted_at: null,
              purge_at: null,
            },
            // The same address on a contact still in the trash wins.
            {
              email_fingerprint: fingerprint('shared@example.test'),
              contact_id: trashedId,
              person_exists: true,
              deleted_at: deletedAt,
              purge_at: purgeAt,
            },
            {
              email_fingerprint: fingerprint('gone@example.test'),
              contact_id: purgedId,
              person_exists: false,
              deleted_at: null,
              purge_at: null,
            },
            // A restored contact is live again; a leftover fingerprint suppresses nothing.
            {
              email_fingerprint: fingerprint('back@example.test'),
              contact_id: restoredId,
              person_exists: true,
              deleted_at: null,
              purge_at: null,
            },
          ]
        : []
    )
    const found = await new ContactLifecycleService(db).deletedAddresses(tenant, [
      ' Shared@Example.test ',
      'gone@example.test',
      'back@example.test',
      'new@example.test',
      null,
    ])
    expect(found.get('shared@example.test')).toEqual({
      email: 'shared@example.test',
      contact_id: trashedId,
      state: 'trash',
      purge_at: purgeAt,
    })
    expect(found.get('gone@example.test')).toMatchObject({ contact_id: purgedId, state: 'purged' })
    expect(found.has('back@example.test')).toBe(false)
    expect(found.has('new@example.test')).toBe(false)
    // One tenant-bound statement; the query carries fingerprints, never a cleartext address.
    expect(statements).toHaveLength(1)
    expect(statements[0]!.parameters).toContain(tenant)
    expect(JSON.stringify(statements[0]!.parameters)).not.toContain('example.test')
  })

  it('asks nothing when there is no address to check', async () => {
    const { db, statements } = recordingDb(() => [])
    expect(
      (await new ContactLifecycleService(db).deletedAddresses(tenant, [null, '  '])).size
    ).toBe(0)
    expect(statements).toHaveLength(0)
  })

  it('names the refusal: restore a trashed contact, confirm re-creating a purged one', () => {
    const trash = deletedAddressError({
      email: 'a@example.test',
      contact_id: trashedId,
      state: 'trash',
      purge_at: null,
    })
    expect(trash).toMatchObject({ code: 'CONTACT_IN_TRASH', statusCode: 409 })
    const purged = deletedAddressError({
      email: 'a@example.test',
      contact_id: purgedId,
      state: 'purged',
      purge_at: null,
    })
    expect(purged).toMatchObject({ code: 'ADDRESS_SUPPRESSED', statusCode: 409 })
    expect(
      deletedAddressReason({ email: 'a', contact_id: purgedId, state: 'purged', purge_at: null })
    ).toBe('address_suppressed')
  })
})

describe('A-1 contact resolution through merges and the trash', () => {
  it('follows merge redirects to the surviving contact and reports trash and absence', async () => {
    const source = '00000000-0000-4000-8000-0000000000b1'
    const middle = '00000000-0000-4000-8000-0000000000b2'
    const survivor = '00000000-0000-4000-8000-0000000000b3'
    const rows: Record<string, { deleted_at: Date | null; target_id: string | null }> = {
      [source]: { deleted_at: null, target_id: middle },
      [middle]: { deleted_at: null, target_id: survivor },
      [survivor]: { deleted_at: null, target_id: null },
      [trashedId]: { deleted_at: new Date(), target_id: null },
    }
    const { db } = recordingDb((query) => {
      const id = query.parameters[1] as string
      return rows[id] ? [rows[id]] : []
    })
    const service = new ContactLifecycleService(db)
    expect(await service.resolveContact(tenant, source)).toEqual({
      state: 'active',
      id: survivor,
    })
    expect(await service.resolveContact(tenant, trashedId)).toEqual({
      state: 'trash',
      id: trashedId,
    })
    expect(await service.resolveContact(tenant, purgedId)).toEqual({
      state: 'missing',
      id: purgedId,
    })
  })
})
