// What a mail attachment says about itself: it stays ready when the provider sends the mail again, a download that
// stopped is taken up again, and a failed reading names its cause.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../config/database-runtime'
import { recoverStaleAssetTextExtractionJobs } from './AssetTextBackfillService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { upsertEmailAttachmentIdentity } from './EmailAttachmentIdentityService'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const [owner, account, message] = [randomUUID(), randomUUID(), randomUUID()]
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const asWorker = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false } as never, work)
const statusOf = async (part: string) => (await sql<{ status: string }>`SELECT dam_ingest_status::text status FROM email_attachment WHERE source_object_id=${part}`.execute(admin!)).rows[0]?.status

async function part(name: string, file: 'ready' | 'uploading', status: string) {
  const [asset, version] = [randomUUID(), randomUUID()]
  await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,title,original_filename,mime,current_version,status)
    VALUES (${asset}::uuid,${tenantId}::uuid,${owner}::uuid,'TEST','test.pdf','application/pdf',1,${file === 'ready' ? 'ready' : 'ingesting'})`)
  await exec(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_bucket,storage_path,filename,mime,status,created_by)
    VALUES (${version}::uuid,${asset}::uuid,1,'assets',${'tests/' + version},'test.pdf','application/pdf',${file},${owner}::uuid)`)
  await exec(sql`INSERT INTO email_attachment(tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename,asset_id,asset_version_id,dam_ingest_status)
    VALUES (${tenantId}::uuid,${owner}::uuid,${message}::uuid,'microsoft',${account}::uuid,${name},'test.pdf',${asset}::uuid,${version}::uuid,${status})`)
  return { asset, version }
}
const again = (name: string, status: 'pending' | 'skipped') => asWorker(() => upsertEmailAttachmentIdentity(getDatabase(), {
  tenant_id: tenantId, user_id: owner, email_message_id: message, source_provider: 'microsoft', source_account_id: account, source_object_id: name,
  provider_part_id: null, filename: 'test.pdf', mime_type: 'application/pdf', size_bytes: 10, dam_ingest_status: status, dam_error: null, is_inline: false,
  content_id: null, disposition: 'attachment', sync_state: 'active', raw: null } as never))

describe.skipIf(!url)('state of a mail attachment', () => {
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${owner}::uuid,'authenticated','authenticated',${owner + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${owner}::uuid,${owner}::uuid,${owner + '@test.example.com'},'Mail',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${owner}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,account_email,provider,provider_account_id,status) VALUES (${account}::uuid,${tenantId}::uuid,${owner}::uuid,'Mail','own@example.com','microsoft',${account},'active')`)
    await exec(sql`SET session_replication_role=replica`)
    await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,from_email_norm,direction,received_at,message_kind,provider_state)
      VALUES (${message}::uuid,${tenantId}::uuid,${owner}::uuid,'microsoft',${account}::uuid,${message},'TEST','a@example.com','inbound',now(),'received','active')`)
  }, 60_000)
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })

  it('stays ready when Microsoft sends the mail again, and a wrong state from before corrects itself', async () => {
    const names = { ready: randomUUID(), wrong: randomUUID(), loading: randomUUID(), skipped: randomUUID() }
    await part(names.ready, 'ready', 'ready'); await part(names.wrong, 'ready', 'pending')
    await part(names.loading, 'uploading', 'ingesting'); await part(names.skipped, 'ready', 'ready')
    await again(names.ready, 'pending'); await again(names.wrong, 'pending'); await again(names.loading, 'pending'); await again(names.skipped, 'skipped')
    expect(await statusOf(names.ready)).toBe('ready')
    expect(await statusOf(names.wrong)).toBe('ready')
    expect(await statusOf(names.loading)).toBe('pending')
    expect(await statusOf(names.skipped)).toBe('skipped')
  })

  it('takes up a download that stopped, and says so when it has no attempt left', async () => {
    const names = { retry: randomUUID(), last: randomUUID(), running: randomUUID() }, jobs: Record<string, string> = {}
    for (const [key, attempts, minutes] of [['retry', 1, 60], ['last', 3, 60], ['running', 1, 5]] as const) {
      const { asset, version } = await part(names[key], 'uploading', 'ingesting')
      jobs[key] = randomUUID()
      await exec(sql`INSERT INTO asset_processing_jobs(id,tenant_id,asset_id,asset_version_id,job_type,status,priority,attempts,max_attempts,locked_at,locked_by)
        VALUES (${jobs[key]!}::uuid,${tenantId}::uuid,${asset}::uuid,${version}::uuid,'attachment_ingest','running',20,${attempts},3,now()-make_interval(mins=>${minutes}),'gone')`)
    }
    expect(await asWorker(() => recoverStaleAssetTextExtractionJobs(getDatabase(), { tenantId }))).toEqual({ recovered: 1, dead_lettered: 1 })
    const state = async (key: string) => (await sql<{ status: string }>`SELECT status FROM asset_processing_jobs WHERE id=${jobs[key]!}::uuid`.execute(admin!)).rows[0]!.status
    expect([await state('retry'), await state('last'), await state('running')]).toEqual(['failed', 'dead_letter', 'running'])
    expect([await statusOf(names.retry), await statusOf(names.last), await statusOf(names.running)]).toEqual(['ingesting', 'failed', 'ingesting'])
  })
})
