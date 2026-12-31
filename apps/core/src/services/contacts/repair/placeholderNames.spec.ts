import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type Driver,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import { parsePlaceholderRepairArgs } from '../../../scripts/contacts-placeholder-name-repair'
import { placeholderNameFix, repairPlaceholderNames } from './placeholderNames'

const tenant = '00000000-0000-4000-8000-000000000001'
const rows = [
  {
    id: '00000000-0000-4000-8000-0000000000a1',
    first_name: 'a.b@example.test',
    last_name: 'Contact',
  },
  { id: '00000000-0000-4000-8000-0000000000a2', first_name: 'Andreas', last_name: 'Contact' },
  { id: '00000000-0000-4000-8000-0000000000a3', first_name: 'Unknown', last_name: 'Huber' },
]

function fakeDb(selected: unknown[]) {
  const statements: CompiledQuery[] = []
  const transactions: Array<{ accessMode?: string }> = []
  // `DummyDriver` narrows `beginTransaction` to no parameters; the interface it implements
  // declares `(connection, settings)`, and this test reads the settings.
  const driver: Driver = new DummyDriver()
  driver.beginTransaction = async (_connection, settings) => {
    transactions.push({ accessMode: settings.accessMode })
  }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (/transaction_read_only/.test(query.sql)) return { rows: [{ read_only: 'on' }] }
        if (/FROM public\.contact/.test(query.sql)) return { rows: selected }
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
  return { db, statements, transactions }
}

describe('placeholder name repair', () => {
  it('clears only the invented parts of a name and keeps a real one', () => {
    expect(placeholderNameFix(rows[0]!)).toMatchObject({
      first_name: '',
      last_name: '',
      clears: ['first_name', 'last_name'],
    })
    expect(placeholderNameFix(rows[1]!)).toMatchObject({
      first_name: 'Andreas',
      last_name: '',
      clears: ['last_name'],
    })
    expect(placeholderNameFix(rows[2]!)).toMatchObject({
      first_name: '',
      last_name: 'Huber',
      clears: ['first_name'],
    })
    expect(placeholderNameFix({ id: 'x', first_name: 'Ada', last_name: 'Lovelace' })).toBeNull()
  })

  it('plans in a read-only transaction without locks and writes nothing', async () => {
    const { db, statements, transactions } = fakeDb(rows)
    const report = await repairPlaceholderNames(db, tenant, 'dry_run')
    expect(report).toMatchObject({
      mode: 'dry_run',
      matched: 3,
      first_names_cleared: 2,
      last_names_cleared: 2,
      read_only_verified: true,
    })
    expect(transactions).toEqual([{ accessMode: 'read only' }])
    expect(statements.some((query) => /FOR NO KEY UPDATE/.test(query.sql))).toBe(false)
    expect(statements.some((query) => /UPDATE public\.contact/.test(query.sql))).toBe(false)
    // Only rows the legacy sent-mail import created are ever considered.
    const select = statements.find((query) => /FROM public\.contact/.test(query.sql))!
    expect(select.sql).toMatch(/metadata->>'source' = 'sent_contact_candidate'/)
  })

  it('applies under row locks, keeps the previous values and reports ids, never names', async () => {
    const { db, statements } = fakeDb(rows)
    const report = await repairPlaceholderNames(db, tenant, 'apply')
    expect(statements.some((query) => /FOR NO KEY UPDATE/.test(query.sql))).toBe(true)
    const updates = statements.filter((query) => /UPDATE public\.contact/.test(query.sql))
    expect(updates).toHaveLength(3)
    expect(updates[0]!.sql).toMatch(/previous_first_name/)
    expect(updates[1]!.parameters.slice(0, 2)).toEqual(['Andreas', ''])
    expect(JSON.stringify(report)).not.toMatch(/example\.test|Andreas|Huber/)
    expect(report.contact_ids).toEqual(rows.map((row) => row.id))
  })

  it('finds nothing on a second run', async () => {
    const { db, statements } = fakeDb([])
    expect((await repairPlaceholderNames(db, tenant, 'apply')).matched).toBe(0)
    expect(statements.some((query) => /UPDATE public\.contact/.test(query.sql))).toBe(false)
  })

  it('takes tenants explicitly and defaults to a dry run', () => {
    expect(parsePlaceholderRepairArgs(['--tenant', tenant])).toEqual({
      mode: 'dry_run',
      tenantIds: [tenant],
    })
    expect(parsePlaceholderRepairArgs([`--tenant=${tenant}`, '--apply']).mode).toBe('apply')
    expect(() => parsePlaceholderRepairArgs([])).toThrow(/--tenant/)
    expect(() => parsePlaceholderRepairArgs(['--tenant', 'nope'])).toThrow(/UUID/)
    expect(parsePlaceholderRepairArgs(['--all-tenants'])).toEqual({
      mode: 'dry_run',
      tenantIds: 'all',
    })
    expect(() => parsePlaceholderRepairArgs(['--all-tenants', '--tenant', tenant])).toThrow(
      /either/
    )
    expect(() => parsePlaceholderRepairArgs(['--everyone'])).toThrow(/Unknown option/)
  })
})
