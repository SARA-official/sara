import { describe, expect, it, vi } from 'vitest'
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
vi.mock('../provenance/channel-observation', () => ({
  recordChannelObservation: vi.fn(async () => undefined),
}))
// The shell activity entry has its own tests; here it must not reach for a database.
vi.mock('./job-activity', () => ({ recordImportActivity: vi.fn(async () => undefined) }))

import { ContactFileImportService } from './service'
import { emailFingerprints } from '../lifecycle/service'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000011'
const jobId = '00000000-0000-4000-8000-000000000101'
const deletedContact = '00000000-0000-4000-8000-000000000201'
const content = Buffer.from('first_name,last_name,email\nAda,Lovelace,ada@example.test\n')
const fields = { first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.test' }

function install(lifecycle: 'trash' | 'purged' | null, confirmed: boolean) {
  const statements: CompiledQuery[] = []
  const job = {
    id: jobId,
    tenant_id: tenant,
    actor_id: actor,
    filename: 'contacts.csv',
    format: 'csv',
    content_bytes: content,
    status: confirmed ? 'running' : 'preview',
    mapping: { first_name: 'first_name', last_name: 'last_name', email: 'email' },
    // Previewed before the contact was deleted: nothing warned about the row then.
    preview: [{ row: 2, original: fields, fields, duplicate_warning: null }],
    row_errors: [],
    outcomes: [],
    total_count: 1,
    completed_count: 0,
    confirmed_request_id: confirmed ? 'confirm-1' : null,
  }
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes('contact_lifecycle_suppression'))
          return {
            rows: lifecycle
              ? [
                  {
                    email_fingerprint: emailFingerprints(tenant, { email: fields.email })[0],
                    contact_id: deletedContact,
                    person_exists: lifecycle === 'trash',
                    deleted_at: lifecycle === 'trash' ? new Date() : null,
                    purge_at: null,
                  },
                ]
              : [],
          }
        if (query.sql.includes('contact_candidate_import_job')) return { rows: [job] }
        if (query.sql.includes('insert into "contact"'))
          return { rows: [{ id: '00000000-0000-4000-8000-000000000301' }] }
        if (query.sql.includes('select id from public.contact_point'))
          return { rows: [{ id: '00000000-0000-4000-8000-000000000401' }] }
        if (query.sql.includes('insert into public.contact_channel_link'))
          return { rows: [{ id: '00000000-0000-4000-8000-000000000501' }] }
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

const outcomesWritten = (statements: CompiledQuery[]) => {
  const update = statements.find((statement) => statement.sql.includes('set outcomes = '))
  return update ? (JSON.parse(update.parameters[0] as string) as unknown[]) : null
}

describe('A-1 suppression in the file import', () => {
  it('names a deleted contact address in the preview before anything is confirmed', async () => {
    const { db, statements } = install('purged', false)
    await new ContactFileImportService(db).preview(tenant, actor, jobId)
    const update = statements.find((statement) => statement.sql.includes('preview = '))!
    const preview = JSON.parse(update.parameters[1] as string) as Array<Record<string, unknown>>
    expect(preview[0]).toMatchObject({
      row: 2,
      reason_code: 'address_suppressed',
      duplicate_warning: expect.stringContaining('deleted contact'),
    })
  })

  it('skips a row whose address belongs to a trashed contact with an explicit outcome', async () => {
    const { db, statements } = install('trash', true)
    await new ContactFileImportService(db).confirm(tenant, actor, jobId, 'confirm-1')
    expect(statements.some((statement) => statement.sql.includes('insert into "contact"'))).toBe(
      false
    )
    expect(outcomesWritten(statements)).toEqual([
      {
        row: 2,
        status: 'skipped',
        message: expect.stringContaining('in the trash'),
        reason_code: 'contact_in_trash',
      },
    ])
  })

  it('does not recreate a purged contact from an import row', async () => {
    const { db, statements } = install('purged', true)
    await new ContactFileImportService(db).confirm(tenant, actor, jobId, 'confirm-1')
    expect(statements.some((statement) => statement.sql.includes('insert into "contact"'))).toBe(
      false
    )
    expect(outcomesWritten(statements)).toEqual([
      expect.objectContaining({ status: 'skipped', reason_code: 'address_suppressed' }),
    ])
  })

  it('imports as before when the address never belonged to a deleted contact', async () => {
    const { db, statements } = install(null, true)
    await new ContactFileImportService(db).confirm(tenant, actor, jobId, 'confirm-1')
    expect(statements.some((statement) => statement.sql.includes('insert into "contact"'))).toBe(
      true
    )
    expect(outcomesWritten(statements)).toEqual([expect.objectContaining({ status: 'succeeded' })])
  })
})
