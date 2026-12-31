import type { FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it } from 'vitest'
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
  ContactPreferenceError,
  ContactPreferenceService,
  DEFAULT_VIEW_PREFERENCE,
  resetContactPreferenceSchemaCache,
  type ViewPreference,
} from './service'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000011'
const request = {
  tenantId: tenant,
  tenantRole: 'user',
  user: { id: user, tenant_role: 'user' },
} as unknown as FastifyRequest

const storedRow = {
  quiet_after_days: 60,
  view_mode: 'list',
  column_set: ['name'],
  sort_key: 'name',
  group_key: 'none',
  page_size: 25,
  rail_state: 'expanded',
  record_version: 2,
}

function install(ready: boolean, row: Record<string, unknown> | null) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes('as ready')) return { rows: [{ ready }] }
        if (query.sql.includes('contact_view_preference')) return { rows: row ? [row] : [] }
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

const input = (changes: Partial<ViewPreference> = {}): ViewPreference => ({
  ...DEFAULT_VIEW_PREFERENCE,
  quiet_after_days: 45,
  record_version: 2,
  ...changes,
})

beforeEach(() => resetContactPreferenceSchemaCache())

describe('W04-A2-T03 stored list defaults', () => {
  it('reads the four list defaults as not chosen until the list-defaults columns exist', async () => {
    const { db } = install(false, { ...storedRow, chosen: false })
    const read = await new ContactPreferenceService(db).read(request)
    expect(read).toMatchObject({
      quiet_after_days: 60,
      sort_key: null,
      group_key: null,
      page_size: null,
      rail_state: null,
      choices: 'schema_pending',
    })
  })

  it('reads never-saved defaults as not chosen once the migration exists', async () => {
    const { db } = install(true, null)
    const read = await new ContactPreferenceService(db).read(request)
    expect(read).toMatchObject({ record_version: 0, sort_key: null, choices: 'ready' })
    const legacy = install(true, { ...storedRow, chosen: false })
    resetContactPreferenceSchemaCache()
    // A row saved before the migration holds table defaults for these four, not a choice.
    expect(await new ContactPreferenceService(legacy.db).read(request)).toMatchObject({
      sort_key: null,
      group_key: null,
      page_size: null,
      rail_state: null,
    })
    const chosen = install(true, {
      ...storedRow,
      sort_key: 'volume',
      group_key: 'favourites',
      page_size: 50,
      chosen: true,
    })
    resetContactPreferenceSchemaCache()
    expect(await new ContactPreferenceService(chosen.db).read(request)).toMatchObject({
      sort_key: 'volume',
      group_key: 'favourites',
      page_size: 50,
      rail_state: 'expanded',
      choices: 'ready',
    })
  })

  it('saves the quiet threshold alone before the migration and refuses a list default', async () => {
    const { db, statements } = install(false, { ...storedRow, record_version: 3, chosen: false })
    const saved = await new ContactPreferenceService(db).update(request, input())
    expect(saved.choices).toBe('schema_pending')
    const update = statements.find((statement) =>
      statement.sql.includes('update public.contact_view_preference')
    )!
    expect(update.sql).not.toContain('sort_key =')
    expect(update.sql).not.toContain('list_defaults_chosen_at')
    await expect(
      new ContactPreferenceService(db).update(request, input({ sort_key: 'volume' }))
    ).rejects.toEqual(new ContactPreferenceError('schema_pending'))
  })

  it('stores chosen list defaults and marks them as chosen once the migration exists', async () => {
    const { db, statements } = install(true, {
      ...storedRow,
      sort_key: 'last_name',
      group_key: null,
      page_size: 50,
      rail_state: null,
      record_version: 3,
      chosen: true,
    })
    const saved = await new ContactPreferenceService(db).update(
      request,
      input({ sort_key: 'last_name', page_size: 50 })
    )
    expect(saved).toMatchObject({ sort_key: 'last_name', group_key: null, page_size: 50 })
    const update = statements.find((statement) =>
      statement.sql.includes('update public.contact_view_preference')
    )!
    expect(update.sql).toContain('list_defaults_chosen_at = now()')
    // Only the additive list_* columns are written: the foundation columns, which the release
    // still running on the same database reads, are left exactly as they were.
    expect(update.sql).toContain('list_sort_key =')
    expect(update.sql).not.toMatch(/[^_]sort_key =/)
    expect(update.parameters).toEqual(expect.arrayContaining(['last_name', null, 50]))
  })
})
