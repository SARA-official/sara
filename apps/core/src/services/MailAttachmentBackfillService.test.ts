import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { mkdtemp, writeFile, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../ai-runtime/profiles/RuntimeProfileResolver', () => ({ RuntimeProfileResolver: class {
  async resolve() { return { profile: { provider: 'tokenplan', model: 'tokenplan/qwen3.8-flash' }, source: 'runtime_profile_binding' } }
} }))
const prepare = vi.fn(async () => ({ asset_id: 'asset-1', asset_version_id: 'version-1' }))
vi.mock('./AssetService', () => ({ AssetService: class { prepareEmailAttachmentIngest = prepare } }))

import { BACKFILL_OWNER, MailAttachmentBackfillService, assertBackfillStart, backfillSettings, summarizeInventory, validateBackfillGo, type BackfillCandidate } from './MailAttachmentBackfillService'

const candidate: BackfillCandidate = { id: 'attachment-1', tenant_id: BACKFILL_OWNER, user_id: 'owner',
  email_message_id: 'mail-1', source_provider: 'google', source_account_id: 'account-1', source_object_id: 'object-1',
  filename: 'file.pdf', mime_type: 'application/pdf', size_bytes: 200, asset_id: null, asset_version_id: null,
  provider_message_id: 'message-1', provider_attachment_id: 'provider-attachment-1', month: '2026-05', mail_at: '2026-05-01T00:00:00Z',
  pre_cutoff: true, old_image: false, bytes: 200, has_object: false, real_reason: false, draft_reason: false, deferred: null }

function scriptedDb(respond: (q: CompiledQuery) => unknown[] = () => []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q); return { rows: respond(q) }
  }, streamQuery: async function* () { throw new Error('unused') } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries }
}

describe('mail attachment backfill', () => {
  it('denies Winfred, other tenants, high load and rates above one before any work', () => {
    expect(() => assertBackfillStart('c830922a-2cb2-41da-ab54-719f8d09bc07', 0)).toThrow('owner tenant')
    expect(() => assertBackfillStart(BACKFILL_OWNER, 24.1)).toThrow('Last')
    expect(() => assertBackfillStart(BACKFILL_OWNER, NaN)).toThrow('Last')
    expect(backfillSettings(null)).toEqual({ fetches_per_second: 1, old_image_read_exception: false })
    for (const rate of [0, -1, 2, NaN, Infinity]) expect(() => backfillSettings({ fetches_per_second: rate })).toThrow()
  })

  it('requires an existing, earlier the maintainer GO for this exact head', async () => {
    const dir = await mkdtemp(join(tmpdir(),'833-go-'))
    const path = join(dir,'devmaster-to-session-workspace-20261101T120000Z-833-GO-ALTBESTAND.md')
    const head = 'a'.repeat(40)
    try {
      await expect(validateBackfillGo(path,new Date(),head)).rejects.toThrow()
      await writeFile(path, `FOKUS: FOKUS-3\nKARTE: 8.33\nGO: Abnahme Schritt 2\nHEAD: ${head}\n`)
      await utimes(path,new Date('2026-11-01T12:00:00Z'),new Date('2026-11-01T12:00:00Z'))
      await expect(validateBackfillGo(path,new Date('2026-11-04'),head)).resolves.toContain('833-GO')
      await expect(validateBackfillGo(path,new Date('2026-11-04'),'b'.repeat(40))).rejects.toThrow('exact code head')
      await expect(validateBackfillGo(path,new Date('2026-10-01'),head)).rejects.toThrow('before')
    } finally { await rm(dir,{recursive:true}) }
  })

  it('counts import/cutoff/token errors as candidates and keeps disabled IMAP visible', () => {
    const rows = [candidate, { ...candidate, source_provider: 'imap', old_image: true, deferred: 'imap_mail_disabled' },
      { ...candidate, real_reason: true }, { ...candidate, draft_reason: true }]
    expect(summarizeInventory(rows)).toEqual([
      { month:'2026-05',provider:'google',candidates:1,metadata_only:1,old_images:0,bytes:200,deferred:0 },
      { month:'2026-05',provider:'imap',candidates:1,metadata_only:1,old_images:1,bytes:200,deferred:1 },
    ])
  })

  it('dry run is read-only, resolves the model and creates zero jobs or fetches', async () => {
    const { db, queries } = scriptedDb(q => q.sql.includes('WITH r AS') ? [candidate] : [])
    const report = await new MailAttachmentBackfillService(db).dryRun(BACKFILL_OWNER,new Date('2026-09-29'),0)
    expect(report.candidates).toBe(1)
    expect(report.jobs_created).toBe(0); expect(report.provider_fetches).toBe(0)
    expect(report.cost_estimate.old_mail_background_model_usd).toBe(0)
    expect(report.document_page_read.provider).toBe('tokenplan')
    expect(queries[0]!.sql).toBe('SET TRANSACTION READ ONLY')
    expect(queries.every(q => !/\b(?:INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i.test(q.sql))).toBe(true)
    const query = queries.find(q => q.sql.includes('WITH r AS'))!
    expect(query.sql).toContain("j.payload ? 'backfill'")
    expect(query.sql).toContain('j.attempts>=j.max_attempts')
    expect(query.sql).toContain('em.tenant_id=e.tenant_id')
    expect(query.sql).not.toContain('LIMIT')
  })

  it.each([true,false])('uses the regular ingest and tags before commit (metadata-only=%s)', async metadataOnly => {
    prepare.mockClear()
    const row = { ...candidate, asset_id: metadataOnly ? null : 'asset-1', asset_version_id: metadataOnly ? null : 'version-1' }
    const { db, queries } = scriptedDb(q => {
      if (q.sql.includes('WITH r AS')) return [row]
      if (q.sql.startsWith('select') && q.sql.includes('"asset_version_id"')) return [{ id:'prepared-job' }]
      if (q.sql.startsWith('insert')) return [{ id:'new-job' }]
      return []
    })
    const id = await new MailAttachmentBackfillService(db).enqueue(row,'run-1','GO-note',new Date('2026-11-04'))
    expect(id).toBe(metadataOnly ? 'prepared-job' : 'new-job')
    expect(prepare).toHaveBeenCalledTimes(metadataOnly ? 1 : 0)
    const mutation = queries.find(q => /^(update|insert)/.test(q.sql))!
    const payload = mutation.parameters.find(p => typeof p === 'object' && p !== null && 'backfill' in p) as any
    expect(payload.backfill).toEqual({ origin:'mail_attachment_backfill.v1', run_id:'run-1', go_note:'GO-note' })
    expect(payload.provider_message_id).toBe('message-1')
    expect(queries.filter(q => q.sql.startsWith('insert'))).toHaveLength(metadataOnly ? 0 : 1)
  })

  it('holds deferred candidates and never duplicates an already stored attachment', async () => {
    const { db, queries } = scriptedDb()
    const service = new MailAttachmentBackfillService(db)
    await expect(service.enqueue({...candidate,deferred:'imap_mail_disabled'},'r','g',new Date())).resolves.toBeNull()
    expect(queries).toHaveLength(0)
    await expect(service.enqueue(candidate,'r','g',new Date())).resolves.toBeNull()
    expect(queries.some(q => /^(update|insert)/.test(q.sql))).toBe(false)
  })

  it.each([BACKFILL_OWNER,'c830922a-2cb2-41da-ab54-719f8d09bc07'])('stops on image reads in %s and skips only future jobs of this run', async tenant => {
    const { db, queries } = scriptedDb(q => q.sql.includes('FROM ai_provider_attempt') ? [{ tenant_id:tenant,attempts:1 }] : [])
    await expect(new MailAttachmentBackfillService(db).stopOnImageRead(new Date(),'run-1')).rejects.toMatchObject({ exitCode:3 })
    const stop = queries.at(-1)!
    expect(stop.sql).toContain('not_before > now()')
    expect(stop.sql).toContain('started_at IS NULL')
    expect(stop.sql).toContain("last_error=to_jsonb('Beendet, Grund: Nachholen gestoppt (Bildlesung außerhalb der Ausnahme).'::text)")
    expect(stop.parameters).toContain(BACKFILL_OWNER); expect(stop.parameters).toContain('run-1')
  })

  it('waits for the outstanding job then a full interval, preventing catch-up bursts', async () => {
    let reads=0
    const { db } = scriptedDb(q => q.sql.includes('"asset_processing_jobs"')
      ? [{ status: ++reads===1 ? 'running' : 'completed',attempts:1,max_attempts:3 }] : [])
    const pause=vi.fn(async (_ms: number) => {})
    await new MailAttachmentBackfillService(db).waitForJob('job','run',new Date(),400_000,pause)
    expect(pause.mock.calls.map(c => c[0])).toEqual([1000,400_000])
  })
})
