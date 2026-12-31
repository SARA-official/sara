import type { FastifyRequest } from 'fastify'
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
import { ContactBulkService } from './service'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000011'
const jobId = '00000000-0000-4000-8000-000000000101'
const snapshotId = '00000000-0000-4000-8000-000000000102'
const active = '00000000-0000-4000-8000-000000000201'
const trashed = '00000000-0000-4000-8000-000000000202'
const merged = '00000000-0000-4000-8000-000000000203'
const gone = '00000000-0000-4000-8000-000000000204'

const people: Record<string, { deleted_at: Date | null; merged: boolean }> = {
  [active]: { deleted_at: null, merged: false },
  [trashed]: { deleted_at: new Date('2026-09-18T00:00:00.000Z'), merged: false },
  [merged]: { deleted_at: null, merged: true },
}

function install() {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes('from public.contact_bulk_job'))
          return {
            rows: [
              {
                id: jobId,
                request_hash: 'hash',
                snapshot_id: snapshotId,
                operation: 'favourite_set',
                label_id: null,
                favourite_value: true,
                status: 'running',
              },
            ],
          }
        if (query.sql.includes('select target.contact_id'))
          return { rows: [active, trashed, merged, gone].map((id) => ({ contact_id: id })) }
        if (query.sql.includes('from public.contact p')) {
          const id = query.parameters[1] as string
          return { rows: people[id] ? [{ id, ...people[id] }] : [] }
        }
        if (query.sql.includes('insert into public.contact_favourite'))
          return { rows: [{ is_favourite: true }] }
        if (query.sql.includes('as exists')) return { rows: [{ exists: false }] }
        if (query.sql.includes('as total')) return { rows: [{ total: '4', done: '4' }] }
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

describe('A-1 bulk execution over the active domain', () => {
  it('skips trashed, merged-away and removed targets with an explicit per-item outcome', async () => {
    const { db, statements } = install()
    const request = {
      tenantId: tenant,
      tenantRole: 'admin',
      user: { id: user, tenant_role: 'admin' },
    } as unknown as FastifyRequest
    await new ContactBulkService(db).advance(request, jobId)
    const outcomes = statements
      .filter((statement) => statement.sql.includes('insert into public.contact_bulk_outcome'))
      .map((statement) => ({
        contact_id: statement.parameters[2],
        outcome: statement.parameters[3],
        reason_code: statement.parameters[4],
      }))
    expect(outcomes).toEqual([
      { contact_id: active, outcome: 'applied', reason_code: null },
      { contact_id: trashed, outcome: 'missing', reason_code: 'contact_in_trash' },
      { contact_id: merged, outcome: 'missing', reason_code: 'contact_merged' },
      { contact_id: gone, outcome: 'missing', reason_code: 'contact_not_found' },
    ])
    // Only the active contact is written.
    const writes = statements.filter((statement) =>
      statement.sql.includes('insert into public.contact_favourite')
    )
    expect(writes).toHaveLength(1)
    expect(writes[0]!.parameters).toContain(active)
  })

  it('records why a write was refused for a role without write access', async () => {
    const { db, statements } = install()
    const request = {
      tenantId: tenant,
      tenantRole: 'viewer',
      user: { id: user, tenant_role: 'viewer' },
    } as unknown as FastifyRequest
    await new ContactBulkService(db).advance(request, jobId)
    const first = statements.find((statement) =>
      statement.sql.includes('insert into public.contact_bulk_outcome')
    )!
    expect(first.parameters.slice(3)).toEqual(['forbidden', 'write_not_permitted'])
  })
})
