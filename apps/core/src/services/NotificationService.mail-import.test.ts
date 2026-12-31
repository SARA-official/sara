import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

function fixture() {
  const queries: CompiledQuery[] = []; let exists = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.startsWith('insert into "user_notification"')) { exists = true; return { rows: [], numAffectedRows: 1n } }
    return { rows: [], numAffectedRows: exists ? 1n : 0n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}
const input = { tenantId: 'tenant-a', userId: 'user-a', accountId: 'account-a', jobId: 'one-durable-import' }
function insertedValue(query: CompiledQuery, key: string) {
  const keys = query.sql.match(/\(([^)]+)\) values/)![1].split(',').map(k => k.trim().replaceAll('"', ''))
  return query.parameters[keys.indexOf(key)]
}
describe('one quiet progressing mail-import bell entry', () => {
  it('updates the same recipient-scoped row and keeps progress silent and dismissed state intact', async () => {
    const { db, queries } = fixture(); const service = new NotificationService(db as never)
    await service.recordMailImportActivity({ ...input, phase: 'queued' })
    await service.recordMailImportActivity({ ...input, phase: 'running', fetched: 25, expectedTotal: 100, imported: 11, skipped: 14 })
    const inserts = queries.filter(q => q.sql.startsWith('insert into "user_notification"'))
    expect(inserts).toHaveLength(1)
    expect(insertedValue(inserts[0], 'toast_shown_at')).toBeInstanceOf(Date)
    expect(insertedValue(inserts[0], 'dedupe_key')).toBe('mail.import:one-durable-import')
    const progress = queries.find(q => q.parameters.some(p => typeof p === 'string' && p.includes('25 von 100')) )!
    expect(progress.parameters).toEqual(expect.arrayContaining(['tenant-a', 'user-a', 'mail.import:one-durable-import']))
    expect(progress.sql).not.toContain('"dismissed_at" =')
    expect(progress.sql).not.toContain('"read_at" =')
    expect(progress.parameters).toContain('25 von 100 Mails geprüft; 11 gespeichert, 14 übersprungen.')
    await db.destroy()
  })
  it('shows completion on the existing row without inventing imported counts or creating a new popup', async () => {
    const { db, queries } = fixture(); const service = new NotificationService(db as never)
    await service.recordMailImportActivity({ ...input, phase: 'queued' })
    await service.recordMailImportActivity({ ...input, phase: 'finished', fetched: 202, expectedTotal: 202, imported: 62, skipped: 140 })
    expect(queries.filter(q => q.sql.startsWith('insert into "user_notification"'))).toHaveLength(1)
    expect(queries.flatMap(q => q.parameters)).toContain('202 von 202 Mails geprüft; 62 gespeichert, 140 übersprungen.')
    const terminal = queries.at(-1)!
    expect(terminal.sql).toContain('"read_at" =')
    expect(terminal.sql).toContain('coalesce(toast_shown_at, now())')
    expect(terminal.parameters).toEqual(expect.arrayContaining(['tenant-a', 'user-a', 'mail.import:one-durable-import']))
    await db.destroy()
  })
  it('makes partial/failed imports explicit without raw exceptions or false completion', async () => {
    const { db, queries } = fixture(); const service = new NotificationService(db as never)
    await service.recordMailImportActivity({ ...input, phase: 'partial', fetched: 10, expectedTotal: 20, imported: 10 })
    await service.recordMailImportActivity({ ...input, phase: 'failed' })
    const text = queries.flatMap(q => q.parameters).filter(p => typeof p === 'string').join('\n')
    expect(text).toContain('Mail-Import noch nicht vollständig')
    expect(text).toContain('Bitte setze den Import am Konto fort.')
    expect(text).toContain('Mail-Import fehlgeschlagen')
    expect(text).not.toContain('Mail-Import beendet')
    await db.destroy()
  })
  it('collapses the chunks of one campaign into one row and keeps a partial chunk quiet', async () => {
    const { db, queries } = fixture(); const service = new NotificationService(db as never)
    const grouped = { ...input, groupKey: 'night-1' }
    await service.recordMailImportActivity({ ...grouped, jobId: 'chunk-a', phase: 'queued' })
    await service.recordMailImportActivity({ ...grouped, jobId: 'chunk-a', phase: 'partial', fetched: 10, expectedTotal: 20, imported: 10 })
    const partial = queries.at(-1)!
    await service.recordMailImportActivity({ ...grouped, jobId: 'chunk-b', phase: 'queued' })
    await service.recordMailImportActivity({ ...grouped, jobId: 'chunk-b', phase: 'finished', fetched: 20, expectedTotal: 20, imported: 20 })
    const inserts = queries.filter(q => q.sql.startsWith('insert into "user_notification"'))
    expect(inserts).toHaveLength(1)
    expect(insertedValue(inserts[0], 'dedupe_key')).toBe('mail.import.group:account-a:night-1')
    expect(partial.sql).not.toContain('"read_at" =')
    expect(queries.at(-1)!.sql).toContain('"read_at" =')
    expect(queries.flatMap(q => q.parameters)).not.toContain('mail.import:chunk-a')
    await db.destroy()
  })
})
