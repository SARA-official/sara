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

const tenant = '00000000-0000-4000-8000-000000000001'
const source = '00000000-0000-4000-8000-000000000101'
const middle = '00000000-0000-4000-8000-000000000102'
const survivor = '00000000-0000-4000-8000-000000000103'
const mergedAt = new Date('2026-09-18T08:00:00.000Z')

const state = vi.hoisted(() => ({
  redirects: new Map<string, string>(),
  trashed: new Set<string>(),
  statements: [] as Array<{ sql: string; parameters: readonly unknown[] }>,
  db: null as unknown,
}))

vi.mock('../../../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/database')>()),
  getDatabase: () => state.db,
}))

function database(): Kysely<Database> {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        state.statements.push(query)
        const id = query.parameters[1] as string
        if (query.sql.includes('SELECT target_id, created_at FROM public.contact_merge_redirect')) {
          const target = state.redirects.get(id)
          return { rows: target ? [{ target_id: target, created_at: mergedAt }] : [] }
        }
        if (query.sql.includes('LEFT JOIN public.contact_merge_redirect r'))
          return {
            rows: [
              {
                deleted_at: state.trashed.has(id) ? mergedAt : null,
                target_id: state.redirects.get(id) ?? null,
              },
            ],
          }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

describe('merge redirect of a contact detail', () => {
  it('is null for a contact that was not merged away', async () => {
    state.db = database()
    state.redirects = new Map()
    const { ContactsIdentityRepository } = await import('./repository')
    expect(await new ContactsIdentityRepository().getMergeRedirect(source, tenant)).toBeNull()
  })

  it('follows the redirect chain to the contact that survives, with the merge time', async () => {
    state.db = database()
    state.redirects = new Map([
      [source, middle],
      [middle, survivor],
    ])
    state.trashed = new Set()
    state.statements = []
    const { ContactsIdentityRepository } = await import('./repository')
    expect(await new ContactsIdentityRepository().getMergeRedirect(source, tenant)).toEqual({
      id: survivor,
      merged_at: mergedAt,
      state: 'active',
    })
    for (const query of state.statements) expect(query.parameters[0]).toBe(tenant)
  })

  it('says when the surviving contact is in the trash', async () => {
    state.db = database()
    state.redirects = new Map([[source, survivor]])
    state.trashed = new Set([survivor])
    const { ContactsIdentityRepository } = await import('./repository')
    expect(await new ContactsIdentityRepository().getMergeRedirect(source, tenant)).toMatchObject({
      id: survivor,
      state: 'trash',
    })
  })
})
