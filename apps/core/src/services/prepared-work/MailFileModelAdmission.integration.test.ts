// A file that is only in mail which is not admitted goes to no model: not to the embedding, not to the image reading.
// Tesseract text and the search by words do not wait. Only recent, admitted mail can release its files.
import { randomBytes, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { ensureAssetExtractionJob } from '../../ai-employees/canonical/tools/executor/sourceDetailTools'
import { AssetService } from '../AssetService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { MAIL_NOT_ADMITTED, readMailFileAllowsModel } from './MailFileModelAdmission'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import { preparedMailVerdictAllowsWork } from './PreparedWorkAdmissionService'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const [owner, account] = [randomUUID(), randomUUID()]
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
// The background worker has no user, exactly like the lane.
const asWorker = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false } as never, work)
const files: Record<string, string> = {}

type Mail = { admission: 'relevant' | 'unclear' | 'noise' | null; gate?: 'drop' | 'quarantine' | 'keep_normal'; triagedSpam?: boolean; folder?: string; rspamd?: string; deleted?: boolean; stale?: boolean; old?: boolean; future?: boolean; attachmentOnly?: boolean }

async function file(name: string, mails: Mail[], options: { uploaded?: boolean } = {}) {
  const [asset, version] = [randomUUID(), randomUUID()]
  files[name] = asset
  await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,title,original_filename,mime,size_bytes,current_version,status)
    VALUES (${asset}::uuid,${tenantId}::uuid,${owner}::uuid,'TEST','test.png','image/png',10,1,'ready')`)
  await exec(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_bucket,storage_path,filename,mime,size_bytes,status,created_by)
    VALUES (${version}::uuid,${asset}::uuid,1,'assets',${'tests/' + version},'test.png','image/png',10,'ready',${owner}::uuid)`)
  for (const mail of mails) {
    const [id, part, revision] = [randomUUID(), randomUUID(), randomUUID()]
    await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,from_email_norm,direction,received_at,message_kind,provider_state,
        folder_role,rspamd_action,deleted_at,email_index_source_revision)
      VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${id},'TEST','a@example.com','inbound',${mail.old ? sql`now() - interval '8 days'` : mail.future ? sql`now() + interval '1 hour'` : sql`now()`},'received','active',
        ${mail.folder ?? 'inbox'},${mail.rspamd ?? 'no action'},${mail.deleted ? sql`now()` : null},${revision}::uuid)`)
    await exec(sql`INSERT INTO email_attachment(id,tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename,asset_id,asset_version_id,dam_ingest_status)
      VALUES (${part}::uuid,${tenantId}::uuid,${owner}::uuid,${id}::uuid,'google',${account}::uuid,${part},'test.png',${asset}::uuid,${version}::uuid,'ready')`)
    if (!mail.attachmentOnly) await exec(sql`INSERT INTO asset_sources(asset_id,source_provider,source_account_id,source_object_id,source_parent_type,source_parent_id)
      VALUES (${asset}::uuid,'google',${account}::uuid,${part},'email_message',${id}::uuid)`)
    if (mail.triagedSpam) await exec(sql`UPDATE email_message SET flags='{"triage_step_a":{"route":"spam"}}'::jsonb WHERE id=${id}::uuid`)
    if (mail.gate) {
      await exec(sql`INSERT INTO email_qualification(tenant_id,email_id,config_version,config_hash,gate_decision)
        VALUES (${tenantId}::uuid,${id}::uuid,'test','test',${mail.gate})`)
    }
    if (mail.admission) await judge(asset, mail.admission, mail.stale)
  }
  if (options.uploaded) {
    await exec(sql`INSERT INTO chat_upload_draft(tenant_id,user_id,thread_id,asset_id,asset_version_id,original_filename,mime_snapshot,size_bytes,checksum)
      VALUES (${tenantId}::uuid,${owner}::uuid,${randomUUID()}::uuid,${asset}::uuid,${version}::uuid,'test.png','image/png',10,${randomBytes(32).toString('hex')})`)
  }
}

/** The verdict of every mail with this file that has none yet. */
async function judge(asset: string, admission: string, stale = false) {
  await exec(sql`INSERT INTO email_index_classification(tenant_id,email_message_id,user_id,sender_kind,source_hash,source_revision,admission,admission_reason,decided_stage,stage_facts)
    SELECT m.tenant_id,m.id,m.user_id,'unknown',${randomBytes(32).toString('hex')},${stale ? sql`gen_random_uuid()` : sql`m.email_index_source_revision`},${admission},'test',1,'{}'::jsonb
    FROM email_message m JOIN email_attachment a ON a.email_message_id=m.id WHERE a.asset_id=${asset}::uuid
    ON CONFLICT DO NOTHING`)
}

describe.skipIf(!url)('files of mail and the models', () => {
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${owner}::uuid,'authenticated','authenticated',${owner + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${owner}::uuid,${owner}::uuid,${owner + '@test.example.com'},'Mail',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${owner}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,account_email,provider,provider_account_id,status) VALUES (${account}::uuid,${tenantId}::uuid,${owner}::uuid,'Mail','own@example.com','google',${account},'active')`)
    await exec(sql`SET session_replication_role=replica`)
    await file('old mail with a new file', [{ admission: 'relevant', old: true }])
    await file('clock ahead', [{ admission: 'relevant', future: true }])
    await file('old and uploaded', [{ admission: 'relevant', old: true }], { uploaded: true })
    await file('old but requested', [{ admission: null, old: true }])
    await file('old still running', [{ admission: 'relevant', old: true }])
    await file('marked spam', [{ admission: 'relevant', rspamd: 'add header' }])
    await file('attachment without source', [{ admission: 'relevant', attachmentOnly: true, gate: 'quarantine' }])
    await file('recent copy', [{ admission: 'relevant', old: true }, { admission: 'unclear' }])
    await file('noise', [{ admission: 'noise' }])
    await file('no verdict yet', [{ admission: null }])
    await file('verdict of an older text', [{ admission: 'relevant', stale: true }])
    await file('spam folder', [{ admission: 'relevant', folder: 'spam' }])
    await file('rejected', [{ admission: 'unclear', rspamd: 'reject' }])
    await file('deleted mail', [{ admission: 'relevant', deleted: true }])
    await file('quarantine', [{ admission: 'relevant', gate: 'quarantine' }])
    await file('set aside', [{ admission: 'unclear', gate: 'drop' }])
    await file('kept by the gate', [{ admission: 'relevant', gate: 'keep_normal' }])
    await file('triaged as spam', [{ admission: 'relevant', triagedSpam: true }])
    await file('relevant', [{ admission: 'relevant' }])
    await file('unclear', [{ admission: 'unclear' }])
    await file('also in an admitted mail', [{ admission: 'noise' }, { admission: 'relevant' }])
    await file('sent again by the user', [{ admission: 'noise' }], { uploaded: true })
    await file('uploaded only', [])
    await exec(sql`SET session_replication_role=origin`)
  }, 60_000)
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })

  it.each([
    ['clock ahead', true], ['old and uploaded', true],
    ['old mail with a new file', false], ['marked spam', false], ['attachment without source', false], ['recent copy', true],
    ['noise', false], ['no verdict yet', false], ['verdict of an older text', false], ['spam folder', false], ['rejected', false], ['deleted mail', false],
    ['triaged as spam', false], ['quarantine', false], ['set aside', false], ['kept by the gate', true],
    ['relevant', true], ['unclear', true], ['also in an admitted mail', true], ['sent again by the user', true], ['uploaded only', true],
  ])('%s: model allowed %s', async (name, allowed) => {
    expect(await asWorker(() => readMailFileAllowsModel(getDatabase(), { tenantId, assetId: files[name]! }))).toBe(allowed)
    const work = async (lane: string, version: string) => (await asWorker(() => sql<{ allowed: boolean }>`
      SELECT ${preparedMailVerdictAllowsWork('job', 'ref')} AS allowed
      FROM (SELECT ${lane}::text AS lane, ${version}::text AS job_version) job
      CROSS JOIN (SELECT ${tenantId}::uuid AS tenant_id, 'asset'::text AS object_type, ${files[name]!}::uuid AS object_id) ref`.execute(getDatabase()))).rows[0]!.allowed
    expect(await work('prepared.embedding', 'prepared-embedding.v1')).toBe(allowed)
    // Local steps, and knowledge that somebody stated about the file, do not depend on the mail.
    expect(await work('prepared.chunk', 'prepared-chunker.v2.complete')).toBe(true)
    expect(await work('prepared.embedding', 'prepared.atomic-representation.v1')).toBe(true)
  })

  it('a picture waits for its mail without blocking the queue, and comes back on its own', async () => {
    await exec(sql`SET session_replication_role=replica`)
    await file('waiting picture', [{ admission: null }])
    const [waiting, fresh] = [randomUUID(), randomUUID()]
    for (const [id, name, error] of [[waiting, 'waiting picture', { reason: `${MAIL_NOT_ADMITTED}:test` }], [fresh, 'noise', null]] as const) {
      await exec(sql`INSERT INTO asset_processing_jobs(id,tenant_id,asset_id,asset_version_id,job_type,status,priority,attempts,last_error)
        SELECT ${id}::uuid,${tenantId}::uuid,asset_id,id,'ocr',${error ? 'failed' : 'pending'},70,${error ? 1 : 0},${error ? JSON.stringify(error) : null}::jsonb
        FROM asset_versions WHERE asset_id=${files[name]!}::uuid`)
    }
    await exec(sql`SET session_replication_role=origin`)
    const due = async () => (await asWorker(() => new AssetService(getDatabase()).discoverPendingTextExtractionJobs(20, { tenantIds: [tenantId] }))).map(job => job.id)
    // A new picture is read by Tesseract whatever the verdict says. Only one that waits already stays out.
    expect(await due()).toEqual([fresh])
    await exec(sql`SET session_replication_role=replica`)
    await judge(files['waiting picture']!, 'relevant')
    await exec(sql`SET session_replication_role=origin`)
    expect((await due()).sort()).toEqual([fresh, waiting].sort())
  })

  it('a request to read a waiting picture is written on its job and lets it run', async () => {
    await exec(sql`SET session_replication_role=replica`)
    await file('asked for', [{ admission: 'noise' }])
    const job = randomUUID()
    const version = (await sql<{ id: string }>`SELECT id FROM asset_versions WHERE asset_id=${files['asked for']!}::uuid`.execute(admin!)).rows[0]!.id
    await exec(sql`INSERT INTO asset_processing_jobs(id,tenant_id,asset_id,asset_version_id,job_type,status,priority,attempts,payload,last_error)
      VALUES (${job}::uuid,${tenantId}::uuid,${files['asked for']!}::uuid,${version}::uuid,'ocr','failed',70,1,'{"force_ocr":true}'::jsonb,
        ${JSON.stringify({ reason: `${MAIL_NOT_ADMITTED}:test` })}::jsonb)`)
    await exec(sql`SET session_replication_role=origin`)
    const due = async () => (await asWorker(() => new AssetService(getDatabase()).discoverPendingTextExtractionJobs(100, { tenantIds: [tenantId] }))).map(row => row.id)
    expect(await due()).not.toContain(job)
    const asked = await runWithDatabaseTenantContext({ tenantId, userId: owner, tenantRole: 'user', isPlatformAdmin: false } as never,
      () => ensureAssetExtractionJob({ db: getDatabase(), input: { tenantId, userId: owner } }, {
        assetId: files['asked for']!, assetVersionId: version, jobType: 'ocr', priority: 70,
        payload: { force_ocr: false, requested_by_tool: 'document_text_extract' },
      }))
    expect(asked).toMatchObject({ id: job, deduped: true })
    const stored = (await sql<{ payload: unknown }>`SELECT payload FROM asset_processing_jobs WHERE id=${job}::uuid`.execute(admin!)).rows[0]!.payload
    expect(stored).toEqual({ force_ocr: true, requested_by_tool: 'document_text_extract' })
    expect(await due()).toContain(job)
  })

  it('ends unclaimed model retries after day seven and preserves live work and independent reads', async () => {
    const ledger = new PreparedWorkLedgerService(getDatabase())
    const fixture = new PreparedWorkLedgerService(admin!)
    const embedding = async (name: string, running = false) => {
      const ref = await new PreparedObjectMetadataService(admin!).registerObjectRef({
        tenantId, objectType: 'asset', objectId: files[name]!, sourceKind: 'provider_synced',
        sourceProvider: 'isolated', sourcePayload: { version: randomUUID() },
      })
      const job = await fixture.ensure({ tenantId, objectRefId: ref.id, lane: 'prepared.embedding',
        requirementKey: 'embeddings', sourceHash: ref.source_hash, sourceVersion: ref.source_version, processingRevision: 'fixture.v1',
        jobVersion: 'prepared-embedding.v1', idempotencyKey: randomUUID() })
      await admin!.updateTable('prepared_job').set(running
        ? { status: 'running', lease_owner: 'test', lease_until: new Date(Date.now() + 60_000) }
        : { status: 'retry_scheduled' }).where('id', '=', job.id).execute()
      return job.id
    }
    const ocr = async (name: string, payload: Record<string, string>, waited = true) => {
      const id = randomUUID()
      await exec(sql`INSERT INTO asset_processing_jobs(id,tenant_id,asset_id,asset_version_id,job_type,status,priority,attempts,payload,last_error)
        SELECT ${id}::uuid,${tenantId}::uuid,asset_id,id,'ocr',${waited ? 'failed' : 'pending'},70,${waited ? 1 : 0},
          ${JSON.stringify(payload)}::jsonb,${waited ? JSON.stringify({ reason: MAIL_NOT_ADMITTED + ':test' }) : null}::jsonb
        FROM asset_versions WHERE asset_id=${files[name]!}::uuid`)
      return id
    }
    const old = await embedding('old mail with a new file')
    const recent = await embedding('recent copy')
    const uploaded = await embedding('old and uploaded')
    const running = await embedding('old still running', true)
    const expired = await ocr('old mail with a new file', {})
    const asked = await ocr('old but requested', { requested_by_chat_read: 'yes' })
    const fresh = await ocr('old still running', {}, false)
    const input = { tenantId, maxAgeDays: 365, limit: 100 }
    await runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'tenant_worker', isPlatformAdmin: false }, async () => {
      await ledger.retireObsoleteSources(input)
      await ledger.retireObsolete({ ...input, apply: true })
    })
    const job = (id: string) => admin!.selectFrom('prepared_job').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    const source = (id: string) => admin!.selectFrom('asset_processing_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    const ended = await job(old)
    expect(ended).toMatchObject({ status: 'skipped', error_json: { reason: 'mail_model_window_expired' } })
    expect(await admin!.selectFrom('prepared_object_requirement').selectAll().where('id', '=', ended.requirement_id).executeTakeFirstOrThrow())
      .toMatchObject({ state: 'blocked_policy', retry_status: 'not_applicable', state_details_json: { reason: 'mail_model_window_expired' } })
    expect((await job(recent)).status).toBe('retry_scheduled')
    expect((await job(uploaded)).status).toBe('retry_scheduled')
    expect((await job(running)).status).toBe('running')
    expect(await source(expired)).toMatchObject({ status: 'skipped', last_error: { reason: 'mail_model_window_expired' } })
    expect((await source(asked)).status).toBe('failed')
    expect((await source(fresh)).status).toBe('pending')
  })
})
