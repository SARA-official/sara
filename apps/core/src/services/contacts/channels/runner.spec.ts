import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type Driver,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database, ContactTable } from '../../../config/database'
import { getDatabaseTenantContext } from '../../DatabaseTenantContext'
import { emptyBackfillCounts, type backfillLegacyChannelBatch } from './backfill'
import { runChannelBackfill, validateBackfillOptions } from './runner'
import { parseChannelBackfillArgs } from '../../../scripts/contacts-channel-backfill'

const tenant = '00000000-0000-4000-8000-000000000001'
const other = '00000000-0000-4000-8000-000000000002'
const contactA = '00000000-0000-4000-8000-000000000101'
const contactB = '00000000-0000-4000-8000-000000000102'

function database(persons: ContactTable[] = []) {
  const statements: CompiledQuery[] = []
  const transactions: Array<{ accessMode?: string; isolationLevel?: string }> = []
  /*
   * Typed as `Driver`, not `DummyDriver`: the dummy narrows `beginTransaction` to no parameters,
   * while the interface it implements declares `(connection, settings)`. The test needs the
   * settings, and Kysely is handed a `Driver` anyway.
   */
  const driver: Driver = new DummyDriver()
  driver.beginTransaction = async (_connection, settings) => {
    transactions.push({ ...settings })
  }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes("current_setting('transaction_read_only')"))
          return { rows: [{ read_only: 'on' }] }
        if (query.sql.includes('FROM public.contact_channel_backfill_checkpoint'))
          return { rows: [] }
        if (query.sql.includes('count(*)::text AS count FROM public.contact'))
          return { rows: [{ count: String(persons.length) }] }
        if (query.sql.includes('SELECT * FROM public.contact'))
          return {
            rows: persons.filter(
              (row) => query.parameters[1] === null || row.id > (query.parameters[1] as string)
            ),
          }
        if (query.sql.includes('SELECT id FROM public.tenant'))
          return { rows: [{ id: tenant }, { id: other }] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    statements,
    transactions,
  }
}

function person(id: string, email: string): ContactTable {
  return { id, tenant_id: tenant, contacts: { email }, metadata: {} } as unknown as ContactTable
}

const options = {
  mode: 'apply' as const,
  tenantIds: [tenant],
  batchSize: 2,
  maxBatches: null,
  rescan: false,
}

describe('channel backfill runner', () => {
  it('dry run plans in one read-only transaction and never writes', async () => {
    const { db, statements, transactions } = database([
      person(contactA, 'a@example.test'),
      person(contactB, 'b@example.test'),
    ])
    const result = await runChannelBackfill({ ...options, mode: 'dry_run', batchSize: 5 }, { db })
    expect(transactions).toEqual([{ accessMode: 'read only', isolationLevel: 'repeatable read' }])
    for (const query of statements) expect(query.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/)
    expect(result.tenants[0]).toMatchObject({
      tenant_id: tenant,
      mode: 'dry_run',
      persons_total: 2,
      started_from: 'start',
      complete: true,
      read_only_verified: true,
    })
    expect(result.totals).toMatchObject({ persons: 2, points_new: 2, links_new: 2 })
  })

  it('applies batch after batch in the tenant context until the pass completes', async () => {
    const { db } = database()
    const contexts: Array<string | null | undefined> = []
    const results = [
      { scanned: 2, complete: false, links: 2 },
      { scanned: 1, complete: true, links: 1 },
    ]
    const batch = vi.fn(async () => {
      contexts.push(getDatabaseTenantContext()?.tenantId)
      const next = results.shift()!
      return {
        scanned: next.scanned,
        review: 0,
        cursor: contactB,
        complete: next.complete,
        counts: { ...emptyBackfillCounts(), persons: next.scanned, links_new: next.links },
      }
    }) as unknown as typeof backfillLegacyChannelBatch
    const result = await runChannelBackfill(options, { db, batch })
    expect(batch).toHaveBeenCalledTimes(2)
    expect(contexts).toEqual([tenant, tenant])
    expect(result.tenants[0]).toMatchObject({ batches: 2, scanned: 3, complete: true })
    expect(result.totals.links_new).toBe(3)
    expect(result.failed).toEqual([])
  })

  it('stops at --max-batches and reports the pass as incomplete', async () => {
    const { db } = database()
    const batch = vi.fn(async () => ({
      scanned: 2,
      review: 0,
      cursor: contactB,
      complete: false,
      counts: emptyBackfillCounts(),
    })) as unknown as typeof backfillLegacyChannelBatch
    const result = await runChannelBackfill({ ...options, maxBatches: 3 }, { db, batch })
    expect(batch).toHaveBeenCalledTimes(3)
    expect(result.tenants[0]).toMatchObject({ batches: 3, complete: false })
  })

  it('reports a failed batch per tenant and carries on with the next tenant', async () => {
    const { db } = database()
    const batch = vi.fn(async (tenantId: string) => {
      if (tenantId === tenant) throw new Error('injected failure')
      return { scanned: 0, review: 0, cursor: null, complete: true, counts: emptyBackfillCounts() }
    }) as unknown as typeof backfillLegacyChannelBatch
    const result = await runChannelBackfill(
      { ...options, tenantIds: [tenant, other] },
      { db, batch }
    )
    expect(result.failed).toEqual([tenant])
    expect(result.tenants.map((report) => [report.tenant_id, report.error ?? null])).toEqual([
      [tenant, 'injected failure'],
      [other, null],
    ])
  })

  it('restarts the pass only when --rescan is given', async () => {
    const { db } = database()
    const restart = vi.fn(async () => undefined)
    const batch = vi.fn(async () => ({
      scanned: 0,
      review: 0,
      cursor: null,
      complete: true,
      counts: emptyBackfillCounts(),
    })) as unknown as typeof backfillLegacyChannelBatch
    await runChannelBackfill(options, { db, batch, restart })
    expect(restart).not.toHaveBeenCalled()
    await runChannelBackfill({ ...options, rescan: true }, { db, batch, restart })
    expect(restart).toHaveBeenCalledWith(tenant, db)
  })

  it('lists every tenant under platform context for --all-tenants', async () => {
    const { db, statements } = database()
    const result = await runChannelBackfill(
      { ...options, mode: 'dry_run', tenantIds: 'all' },
      { db }
    )
    expect(result.tenants.map((report) => report.tenant_id)).toEqual([tenant, other])
    expect(statements[0]!.sql).toContain('SELECT id FROM public.tenant')
  })

  it('validates options before any database work', () => {
    expect(() => validateBackfillOptions({ ...options, batchSize: 0 })).toThrow('--batch-size')
    expect(() => validateBackfillOptions({ ...options, batchSize: 501 })).toThrow('--batch-size')
    expect(() => validateBackfillOptions({ ...options, tenantIds: [] })).toThrow('--tenant')
    expect(() => validateBackfillOptions({ ...options, tenantIds: ['x'] })).toThrow('UUID')
    expect(() => validateBackfillOptions({ ...options, maxBatches: 0 })).toThrow('--max-batches')
  })
})

describe('contacts-channel-backfill arguments', () => {
  it('defaults to a dry run and reads tenants, batch size, batch cap and rescan', () => {
    expect(parseChannelBackfillArgs(['--tenant', tenant])).toEqual({
      mode: 'dry_run',
      tenantIds: [tenant],
      batchSize: 100,
      maxBatches: null,
      rescan: false,
    })
    expect(
      parseChannelBackfillArgs([
        `--tenant=${tenant},${other}`,
        '--apply',
        '--batch-size',
        '50',
        '--max-batches=4',
        '--rescan',
      ])
    ).toEqual({
      mode: 'apply',
      tenantIds: [tenant, other],
      batchSize: 50,
      maxBatches: 4,
      rescan: true,
    })
    expect(parseChannelBackfillArgs(['--all-tenants']).tenantIds).toBe('all')
  })

  it('refuses ambiguous or unknown options', () => {
    expect(() => parseChannelBackfillArgs(['--tenant', tenant, '--apply', '--dry-run'])).toThrow()
    expect(() => parseChannelBackfillArgs(['--tenant', tenant, '--all-tenants'])).toThrow()
    expect(() => parseChannelBackfillArgs(['--tenant', tenant, '--execute'])).toThrow('Unknown')
    expect(() => parseChannelBackfillArgs(['--tenant'])).toThrow('needs a value')
    expect(() => parseChannelBackfillArgs(['--tenant', tenant, '--batch-size', 'x'])).toThrow()
  })
})
