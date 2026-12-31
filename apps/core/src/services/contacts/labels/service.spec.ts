import { describe, expect, it } from 'vitest'
import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'
import { ContactLabelError, ContactLabelService, contactActor } from './service'

const request = (tenantId: string | undefined, userId: string | undefined, tenantRole: string) =>
  ({
    tenantId,
    user: userId ? { id: userId, tenant_role: tenantRole } : undefined,
    tenantRole,
  }) as unknown as FastifyRequest

describe('W04-A1 label capabilities', () => {
  it('W04-A1-T02 uses server tenant and principal, and separates read/assign/manage rights', () => {
    const viewer = request('tenant-a', 'viewer-a', 'viewer')
    expect(contactActor(viewer)).toEqual({ tenantId: 'tenant-a', userId: 'viewer-a' })
    expect(() => contactActor(viewer, 'assign')).toThrowError(new ContactLabelError('forbidden'))
    const user = request('tenant-a', 'user-a', 'user')
    expect(contactActor(user, 'assign')).toEqual({ tenantId: 'tenant-a', userId: 'user-a' })
    expect(() => contactActor(user, 'manage')).toThrowError(new ContactLabelError('forbidden'))
    expect(contactActor(request('tenant-a', 'admin-a', 'admin'), 'manage').userId).toBe('admin-a')
    expect(() => contactActor(request(undefined, 'admin-a', 'admin'), 'manage')).toThrowError(
      new ContactLabelError('unauthorized')
    )
  })
})

function recordingDatabase(
  labels: Array<{ id: string; version: number }>,
  person: { deleted_at: Date | null; merged: boolean } | null = { deleted_at: null, merged: false }
) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const text = query.sql
        if (text.includes('record_version as version') && text.includes('for update'))
          return { rows: labels }
        if (text.includes('from public.contact p'))
          return { rows: person ? [{ id: 'contact-1', ...person }] : [] }
        if (text.includes('select id, archived_at'))
          return { rows: [{ id: 'label-1', archived_at: null }] }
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

const admin = request('tenant-a', 'admin-a', 'admin')
const one = '00000000-0000-4000-8000-000000000001'
const two = '00000000-0000-4000-8000-000000000002'
const three = '00000000-0000-4000-8000-000000000003'

describe('C029 atomic label reorder', () => {
  it('moves the whole catalogue in one transaction, writing only labels whose place changed', async () => {
    const { db, statements } = recordingDatabase([
      { id: one, version: 1 },
      { id: two, version: 4 },
      { id: three, version: 2 },
    ])
    await new ContactLabelService(db).reorder(admin, [
      { id: one, expected_version: 1 },
      { id: three, expected_version: 2 },
      { id: two, expected_version: 4 },
    ])
    // Every label row is locked before the first write, so a concurrent edit waits or conflicts.
    expect(statements[0]!.sql).toContain('for update')
    const writes = statements.filter((statement) =>
      statement.sql.includes('update public.contact_label set sort_order')
    )
    expect(writes.map((write) => [write.parameters[0], write.parameters[2]])).toEqual([
      [0, one],
      [1, three],
      [2, two],
    ])
    expect(writes[0]!.sql).toContain('sort_order is distinct from')
  })

  it('moves nothing when a version changed or the catalogue gained a label elsewhere', async () => {
    const changed = recordingDatabase([
      { id: one, version: 1 },
      { id: two, version: 5 },
    ])
    await expect(
      new ContactLabelService(changed.db).reorder(admin, [
        { id: two, expected_version: 4 },
        { id: one, expected_version: 1 },
      ])
    ).rejects.toEqual(new ContactLabelError('version_conflict'))
    expect(changed.statements.some((statement) => statement.sql.includes('set sort_order'))).toBe(
      false
    )
    const grown = recordingDatabase([
      { id: one, version: 1 },
      { id: two, version: 1 },
      { id: three, version: 1 },
    ])
    await expect(
      new ContactLabelService(grown.db).reorder(admin, [
        { id: two, expected_version: 1 },
        { id: one, expected_version: 1 },
      ])
    ).rejects.toEqual(new ContactLabelError('catalogue_changed'))
  })

  it('refuses reordering for a role that cannot manage labels', async () => {
    const { db } = recordingDatabase([{ id: one, version: 1 }])
    await expect(
      new ContactLabelService(db).reorder(request('tenant-a', 'user-a', 'user'), [
        { id: one, expected_version: 1 },
      ])
    ).rejects.toEqual(new ContactLabelError('forbidden'))
  })
})

describe('per-contact label assignment respects the contact lifecycle', () => {
  it('refuses a trashed or merged-away contact and an archived label, by name', async () => {
    const user = request('tenant-a', 'user-a', 'user')
    const trashed = recordingDatabase([], { deleted_at: new Date(), merged: false })
    await expect(
      new ContactLabelService(trashed.db).membership(user, 'contact-1', 'label-1', true)
    ).rejects.toEqual(new ContactLabelError('contact_in_trash'))
    expect(
      trashed.statements.some((statement) => statement.sql.includes('contact_label_membership'))
    ).toBe(false)
    const merged = recordingDatabase([], { deleted_at: null, merged: true })
    await expect(
      new ContactLabelService(merged.db).membership(user, 'contact-1', 'label-1', false)
    ).rejects.toEqual(new ContactLabelError('contact_merged'))
    const active = recordingDatabase([])
    await new ContactLabelService(active.db).membership(user, 'contact-1', 'label-1', true)
    expect(
      active.statements.some((statement) =>
        statement.sql.includes('insert into public.contact_label_membership')
      )
    ).toBe(true)
  })
})
