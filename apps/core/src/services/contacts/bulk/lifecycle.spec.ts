import type { FastifyRequest } from 'fastify'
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

vi.mock('../../logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))

import { ContactBulkError, ContactBulkService, resetContactBulkSchemaCache } from './service'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000011'
const jobId = '00000000-0000-4000-8000-000000000101'
const snapshotId = '00000000-0000-4000-8000-000000000102'
const active = '00000000-0000-4000-8000-000000000201'
const trashed = '00000000-0000-4000-8000-000000000202'
const merged = '00000000-0000-4000-8000-000000000203'
const gone = '00000000-0000-4000-8000-000000000204'
const expired = '00000000-0000-4000-8000-000000000205'
const dbNow = new Date('2026-09-19T12:00:00.000Z')

interface Person {
  deleted_at: Date | null
  purge_at: Date | null
  merged: boolean
}

const people: Record<string, Person> = {
  [active]: { deleted_at: null, purge_at: null, merged: false },
  [trashed]: {
    deleted_at: new Date('2026-09-18T00:00:00.000Z'),
    purge_at: new Date('2026-10-18T00:00:00.000Z'),
    merged: false,
  },
  [merged]: { deleted_at: null, purge_at: null, merged: true },
  [expired]: {
    deleted_at: new Date('2026-08-01T00:00:00.000Z'),
    purge_at: new Date('2026-08-31T00:00:00.000Z'),
    merged: false,
  },
}

function install(options: {
  operation: 'trash' | 'restore' | 'favourite_set'
  ready?: boolean
  targets?: string[]
  outcomes?: Array<{ contact_id: string; outcome: string; reason_code: string | null }>
}) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const text = query.sql
        if (text.includes('as lifecycle_operations'))
          return { rows: [{ lifecycle_operations: options.ready ?? true }] }
        if (text.includes('from public.contact_bulk_job'))
          return {
            rows: [
              {
                id: jobId,
                request_hash: 'hash',
                snapshot_id: snapshotId,
                operation: options.operation,
                label_id: null,
                favourite_value: options.operation === 'favourite_set' ? true : null,
                status: 'running',
              },
            ],
          }
        if (text.includes('select target.contact_id'))
          return {
            rows: (options.targets ?? [active, trashed, merged, gone]).map((id) => ({
              contact_id: id,
            })),
          }
        if (text.includes('from public.contact p')) {
          const id = query.parameters[1] as string
          const person = people[id]
          return {
            rows: person ? [{ id, deleted_at: person.deleted_at, merged: person.merged }] : [],
          }
        }
        // The lifecycle owner's row lock (single-contact delete and restore use the same one).
        if (text.includes('FROM public.contact WHERE') && text.includes('FOR UPDATE')) {
          const id = query.parameters[1] as string
          const person = people[id]
          return {
            rows: person
              ? [
                  {
                    id,
                    tenant_id: tenant,
                    record_version: 3,
                    deleted_at: person.deleted_at,
                    deleted_by: person.deleted_at ? user : null,
                    purge_at: person.purge_at,
                    contacts: { email: `${id.slice(-3)}@example.test` },
                  },
                ]
              : [],
          }
        }
        if (text.includes('clock_timestamp()')) return { rows: [{ db_now: dbNow }] }
        if (text.includes('UPDATE public.contact')) {
          const id = query.parameters.find((value) => typeof value === 'string' && people[value])
          return {
            rows: [
              {
                id,
                tenant_id: tenant,
                record_version: 4,
                deleted_at: text.includes('deleted_at = NULL') ? null : dbNow,
                deleted_by: text.includes('deleted_at = NULL') ? null : user,
                purge_at: null,
                contacts: {},
              },
            ],
          }
        }
        if (text.includes('as outcome_count'))
          return {
            rows: [
              { outcome: 'applied', outcome_count: '2' },
              { outcome: 'missing', outcome_count: '1' },
            ],
          }
        if (text.includes('from public.contact_bulk_outcome outcome') && text.includes('limit'))
          return {
            rows: (options.outcomes ?? []).map((row) => ({
              ...row,
              display_name: row.contact_id === gone ? null : 'Ada Lovelace',
            })),
          }
        if (text.includes('count(*)::text as total')) return { rows: [{ total: '7' }] }
        if (text.includes('as exists')) return { rows: [{ exists: false }] }
        if (text.includes('as total')) return { rows: [{ total: '4', done: '4' }] }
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

const request = (role = 'admin') =>
  ({
    tenantId: tenant,
    tenantRole: role,
    user: { id: user, tenant_role: role },
    headers: {},
  }) as unknown as FastifyRequest

function outcomesOf(statements: CompiledQuery[]) {
  return statements
    .filter((statement) => statement.sql.includes('insert into public.contact_bulk_outcome'))
    .map((statement) => ({
      contact_id: statement.parameters[2],
      outcome: statement.parameters[3],
      reason_code: statement.parameters[4],
    }))
}

beforeEach(() => resetContactBulkSchemaCache())

describe('M1 bulk trash and restore', () => {
  it('refuses a trash job while the operation constraint lacks it, before any selection read', async () => {
    const { db, statements } = install({ operation: 'trash', ready: false })
    await expect(
      new ContactBulkService(db).createJob(request(), 'job-1', 'token', { kind: 'trash' })
    ).rejects.toEqual(new ContactBulkError('schema_pending'))
    // Only the catalog was read: no selection resolved, no job row written.
    expect(statements).toHaveLength(1)
    expect(statements[0]!.sql).toContain('pg_catalog.pg_constraint')
  })

  it('reports each operation as available or why not, from the role and the live schema', async () => {
    const pending = await new ContactBulkService(
      install({ operation: 'trash', ready: false }).db
    ).capabilities(request())
    expect(pending.operations.trash).toEqual({ available: false, reason_code: 'schema_pending' })
    expect(pending.operations.restore).toEqual({ available: false, reason_code: 'schema_pending' })
    expect(pending.operations.label_add).toEqual({ available: true, reason_code: null })
    expect(pending.schema).toBe('pending')
    resetContactBulkSchemaCache()
    const viewer = await new ContactBulkService(
      install({ operation: 'trash', ready: true }).db
    ).capabilities(request('viewer'))
    expect(viewer.operations.trash).toEqual({
      available: false,
      reason_code: 'write_not_permitted',
    })
    expect(viewer.operations.favourite_set.reason_code).toBe('write_not_permitted')
    expect(viewer.schema).toBe('ready')
  })

  it('trashes active targets through the lifecycle owner and says why the others were not', async () => {
    const { db, statements } = install({ operation: 'trash' })
    await new ContactBulkService(db).advance(request(), jobId)
    expect(outcomesOf(statements)).toEqual([
      { contact_id: active, outcome: 'applied', reason_code: null },
      { contact_id: trashed, outcome: 'unchanged', reason_code: 'already_in_trash' },
      { contact_id: merged, outcome: 'missing', reason_code: 'contact_merged' },
      { contact_id: gone, outcome: 'missing', reason_code: 'contact_not_found' },
    ])
    // One deadline write, tombstone and suppression for the one active contact.
    const updates = statements.filter((statement) =>
      statement.sql.includes('UPDATE public.contact')
    )
    expect(updates).toHaveLength(1)
    expect(updates[0]!.sql).toContain("interval '720 hours'")
    expect(updates[0]!.parameters).toContain(active)
    expect(
      statements.filter((statement) => statement.sql.includes('contact_lifecycle_tombstone'))
    ).toHaveLength(1)
    expect(
      statements.some((statement) => statement.sql.includes('contact_lifecycle_suppression'))
    ).toBe(true)
  })

  it('restores trashed targets before their deadline and refuses a passed one by name', async () => {
    const { db, statements } = install({
      operation: 'restore',
      targets: [active, trashed, expired, gone],
    })
    await new ContactBulkService(db).advance(request(), jobId)
    expect(outcomesOf(statements)).toEqual([
      { contact_id: active, outcome: 'unchanged', reason_code: 'not_in_trash' },
      { contact_id: trashed, outcome: 'applied', reason_code: null },
      { contact_id: expired, outcome: 'forbidden', reason_code: 'restore_expired' },
      { contact_id: gone, outcome: 'missing', reason_code: 'contact_not_found' },
    ])
    const restores = statements.filter((statement) =>
      statement.sql.includes('UPDATE public.contact')
    )
    expect(restores).toHaveLength(1)
    expect(restores[0]!.parameters).toContain(trashed)
  })

  it('never trashes or restores for a role without write access', async () => {
    const { db, statements } = install({ operation: 'trash', targets: [active] })
    await new ContactBulkService(db).advance(request('viewer'), jobId)
    expect(outcomesOf(statements)).toEqual([
      { contact_id: active, outcome: 'forbidden', reason_code: 'write_not_permitted' },
    ])
    expect(statements.some((statement) => statement.sql.includes('UPDATE public.contact'))).toBe(
      false
    )
  })
})

describe('bulk outcomes are counted exactly and paged', () => {
  it('reports exact per-kind totals and the names Core still has', async () => {
    const { db } = install({
      operation: 'favourite_set',
      outcomes: [
        { contact_id: active, outcome: 'applied', reason_code: null },
        { contact_id: gone, outcome: 'missing', reason_code: 'contact_not_found' },
      ],
    })
    const job = await new ContactBulkService(db).readJob(request(), jobId)
    expect(job.outcome_counts).toEqual({
      applied: 2,
      unchanged: 0,
      forbidden: 0,
      missing: 1,
      failed: 0,
    })
    expect(job.outcomes).toEqual([
      { contact_id: active, outcome: 'applied', reason_code: null, display_name: 'Ada Lovelace' },
      {
        contact_id: gone,
        outcome: 'missing',
        reason_code: 'contact_not_found',
        display_name: null,
      },
    ])
  })

  it('pages only the requested kinds after a contact cursor, with the exact matching total', async () => {
    const { db, statements } = install({
      operation: 'favourite_set',
      outcomes: [
        { contact_id: trashed, outcome: 'missing', reason_code: 'contact_in_trash' },
        { contact_id: merged, outcome: 'missing', reason_code: 'contact_merged' },
      ],
    })
    const page = await new ContactBulkService(db).listOutcomes(request(), jobId, {
      outcomes: ['missing', 'forbidden'],
      after: active,
      limit: 1,
    })
    expect(page.total).toBe(7)
    expect(page.items).toHaveLength(1)
    expect(page.has_more).toBe(true)
    expect(page.next_cursor).toBe(trashed)
    const read = statements.find(
      (statement) =>
        statement.sql.includes('from public.contact_bulk_outcome outcome') &&
        statement.sql.includes('limit')
    )!
    expect(read.sql).toContain('outcome.outcome in (')
    expect(read.sql).toContain('outcome.contact_id >')
    expect(read.parameters).toEqual(expect.arrayContaining(['missing', 'forbidden', active, 2]))
  })

  it('rejects a cursor that is not a contact id', async () => {
    const { db } = install({ operation: 'favourite_set' })
    await expect(
      new ContactBulkService(db).listOutcomes(request(), jobId, { after: 'x', limit: 10 })
    ).rejects.toEqual(new ContactBulkError('invalid_cursor'))
  })
})
