// The same bytes are read once. Database, rights, jobs, leases and what is stored are real. The tools that read a file are
// one counted function, the file storage is a map, and the mail provider hands out bytes.
import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({ bytes: new Map<string, Buffer>(), extract: undefined as unknown as ReturnType<typeof vi.fn>, model: 'eye-1' }))
vi.mock('../lib/auth', async original => ({ ...await original<object>(), getSupabaseServiceClient: () => ({ storage: { listBuckets: async () => ({ data: [{ name: 'assets' }], error: null }), from: () => ({
  download: async (path: string) => world.bytes.has(path) ? { data: new Blob([new Uint8Array(world.bytes.get(path)!)]), error: null } : { data: null, error: { message: 'Object not found' } },
  upload: async (path: string, bytes: Buffer) => { world.bytes.set(path, Buffer.from(bytes)); return { data: {}, error: null } },
}) } }) }))
vi.mock('./assetTextExtraction', async original => ({ ...await original<object>(), extractTextFromBytes: (...args: unknown[]) => world.extract(...args) }))
// Loading the whole chat takes longer than the test. No chat waits for these photos.
vi.mock('./chat/ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class { notifyAssetReadingReady = async () => undefined } }))
vi.mock('./prepared-metadata', async original => ({ ...await original<object>(), preparedObjectRegistrationService: { registerAssetById: async () => undefined, registerEmailDerivedAssetById: async () => undefined } }))
vi.mock('../ai-runtime/workloads', async original => ({ ...await original<object>(), persistentAIWorkloadResolver: { resolve: async () => ({ metadata: { model: world.model, provider_name: 'p' } }) } }))

import { closeDatabase, getDatabase } from '../config/database-runtime'
import { createEmailMessage, createIntegrationAccount } from '../tests/heartbeat/test-fixtures'
import { AssetService } from './AssetService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 2 }) }) }) : null
const exec = <T = unknown>(query: ReturnType<typeof sql>) => query.execute(admin!) as Promise<{ rows: T[] }>
const [tenantId, userId, colleagueId, otherTenantId] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
const asUser = <T>(work: () => Promise<T>, user = userId) => runWithDatabaseTenantContext({ tenantId, userId: user, tenantRole: 'user', isPlatformAdmin: false }, work)
const service = () => new AssetService(getDatabase())
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

type Kind = 'text_extract' | 'ocr'
type File = { asset: string; version: string; job: string }
async function store(bytes: Buffer, { kind = 'text_extract' as Kind, owner = userId, tenant = tenantId, checksum = hash(bytes) as string | null } = {}): Promise<File> {
  const file = { asset: randomUUID(), version: randomUUID(), job: randomUUID() }, [name, mime] = kind === 'ocr' ? ['foto.png', 'image/png'] : ['brief.pdf', 'application/pdf']
  await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,title,original_filename,mime,size_bytes,read_only,no_ai_usage,current_version,status)
    VALUES (${file.asset}::uuid,${tenant}::uuid,${owner}::uuid,${name},${name},${mime},${bytes.length},false,false,1,'processing')`)
  await exec(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_bucket,storage_path,filename,mime,size_bytes,checksum,status,created_by,metadata)
    VALUES (${file.version}::uuid,${file.asset}::uuid,1,'assets',${file.version},${name},${mime},${bytes.length},${checksum},'processing',${owner}::uuid,'{}'::jsonb)`)
  await exec(sql`INSERT INTO asset_processing_jobs(id,tenant_id,asset_id,asset_version_id,job_type,status) VALUES (${file.job}::uuid,${tenant}::uuid,${file.asset}::uuid,${file.version}::uuid,${kind},'pending')`)
  world.bytes.set(file.version, bytes)
  return file
}
/** What the worker does with a job. */
const read = ({ job }: File, user = userId) => asUser(async () => {
  const lease = { jobId: job, tenantId, workerId: 'test-' + job }
  expect((await service().claimProcessingJob(lease)).claimed).toBe(true)
  return service().processClaimedJob(lease)
}, user)
const stored = async ({ version }: File) => (await exec<{ text: string; source: string; metadata: Record<string, any>; pages: number | null; segments: number; from: string | null }>(sql`
  SELECT t.text_plain AS text, t.text_source AS source, t.metadata_json AS metadata, a.page_count AS pages, a.metadata#>>'{taken_over_from,asset_version_id}' AS from,
    (SELECT count(*)::int FROM asset_text_segment s WHERE s.asset_version_id = t.asset_version_id) AS segments
  FROM asset_text t LEFT JOIN asset_text_extraction_attempt a ON a.asset_version_id = t.asset_version_id WHERE t.asset_version_id = ${version}::uuid`)).rows[0]
const page = (text: string, start: number, pageNumber: number) => ({ kind: 'document_page_text', text, charStart: start, charEnd: start + text.length, pageNumber })
function reading(kind: Kind, extra: object = {}) {
  const pages = ['Seite eins mit genug Text für eine ordentliche Lesung.\f', 'Seite zwei, ebenfalls mit genug Text und 4711 Euro am Ende.'], text = pages.join('')
  return { text, normalizedText: text.replace('\f', ' '), source: kind === 'ocr' ? 'ocr' : 'pdf_native', status: 'completed', qualityState: 'usable', charCount: text.length, normalizedCharCount: text.length,
    pageCount: 2, confidence: 0.9, warnings: ['kept'], errors: [], segments: [page(pages[0]!, 0, 1), page(pages[1]!, pages[0]!.length, 2)],
    metadata: { coverage_status: 'complete_for_request', reading_version: 1, warnings: ['kept'], ...extra } }
}

describe.skipIf(!url)('the same content', () => {
  beforeAll(async () => {
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${tenantId}::uuid,${'TEST Inhalt ' + tenantId}),(${otherTenantId}::uuid,${'TEST Fremd ' + otherTenantId})`)
    for (const id of [userId, colleagueId]) {
      await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${id + '@test.example.com'},'x')`)
      await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${id + '@test.example.com'},'Test',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
      await exec(sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${id}::uuid`)
      await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
  })
  beforeEach(() => { world.model = 'eye-1'; world.extract = vi.fn(async ({ jobType }: { jobType: Kind }) => reading(jobType)) })
  afterAll(async () => { vi.restoreAllMocks(); await admin?.destroy(); await closeDatabase() })

  it('is read once, and the text with pages, sections and origin outlives the file it came from', async () => {
    const bytes = Buffer.from('einmal'), first = await store(bytes), second = await store(bytes)
    expect(await read(first)).toMatchObject({ status: 'completed' })
    expect(await read(second)).toMatchObject({ status: 'completed' })
    expect(world.extract).toHaveBeenCalledOnce()
    const [one, two] = [await stored(first), await stored(second)]
    expect(two).toMatchObject({ text: one!.text, source: 'pdf_native', pages: 2, segments: 2, from: first.version })
    expect(two!.metadata).toMatchObject({ warnings: ['kept'], taken_over_from: { asset_version_id: first.version } })
    expect(one!.from).toBeNull()
    await exec(sql`UPDATE assets SET no_ai_usage=true, deleted_at=now() WHERE id=${first.asset}::uuid`)
    expect(await stored(first)).toBeUndefined()
    expect(await stored(second)).toMatchObject({ text: one!.text, segments: 2 })
  })

  it.each([
    ['of another owner', async (bytes: Buffer) => ({ file: await store(bytes, { owner: colleagueId }), reader: colleagueId })],
    ['closed to AI', async (bytes: Buffer) => ({ file: await store(bytes), then: sql`UPDATE assets SET no_ai_usage=true WHERE id=` })],
    ['deleted', async (bytes: Buffer) => ({ file: await store(bytes), then: sql`UPDATE assets SET deleted_at=now() WHERE id=` })],
    ['without a checksum', async (bytes: Buffer) => ({ file: await store(bytes, { checksum: null }) })],
    ['read in an earlier way', async (bytes: Buffer) => ({ file: await store(bytes), text: sql`UPDATE asset_text SET metadata_json=metadata_json||'{"reading_version":0}' WHERE asset_version_id=` })],
    ['read incompletely', async (bytes: Buffer) => ({ file: await store(bytes), text: sql`UPDATE asset_text SET coverage_status='partial' WHERE asset_version_id=` })],
  ])('is read again when the other file is %s', async (name, prepare) => {
    const bytes = Buffer.from(name), { file, ...change } = await prepare(bytes) as { file: File; reader?: string; then?: ReturnType<typeof sql>; text?: ReturnType<typeof sql> }
    await read(file, change.reader)
    if (change.then) await exec(sql`${change.then}${file.asset}::uuid`)
    if (change.text) await exec(sql`${change.text}${file.version}::uuid`)
    const mine = await store(bytes)
    await read(mine)
    expect(world.extract).toHaveBeenCalledTimes(2)
    expect(await stored(mine)).toMatchObject({ from: null })
  })

  it('never crosses a workspace', async () => {
    const bytes = Buffer.from('fremd'), theirs = await store(bytes, { tenant: otherTenantId })
    await exec(sql`INSERT INTO asset_text(asset_version_id,text_plain,text_source,coverage_status,metadata_json) VALUES (${theirs.version}::uuid,'FREMD','pdf_native','complete',
      '{"readiness_algorithm_version":"asset_text.v1","readiness_config_version":"asset_text.native.default.v1"}')`)
    const mine = await store(bytes)
    await read(mine)
    expect((await stored(mine))!.text).not.toContain('FREMD')
  })

  it('of a photo is taken over only from the model that would read it now', async () => {
    const photo = { coverage_status: 'complete', dual_reading: true, image_model: { model: 'eye-1', provider: 'p' } }, bytes = Buffer.from('foto')
    world.extract = vi.fn(async () => reading('ocr', photo))
    const [first, second, third] = [await store(bytes, { kind: 'ocr' }), await store(bytes, { kind: 'ocr' }), await store(bytes, { kind: 'ocr' })]
    await read(first)
    await read(second)
    expect(world.extract).toHaveBeenCalledOnce()
    world.model = 'eye-2'
    await read(third)
    expect(world.extract).toHaveBeenCalledTimes(2)
  })

  it('is read once also when both files arrive together', async () => {
    const bytes = Buffer.from('zugleich'), files = [await store(bytes), await store(bytes)]
    world.extract = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 1500)); return reading('text_extract') })
    await Promise.all(files.map(file => read(file)))
    expect(world.extract).toHaveBeenCalledOnce()
    expect((await Promise.all(files.map(stored))).map(row => row?.segments)).toEqual([2, 2])
  })

  it.each([
    ['a chat upload', sql`UPDATE asset_processing_jobs SET priority=30 WHERE id=`],
    ['a job a chat asked for', sql`UPDATE asset_processing_jobs SET payload='{"requested_by_chat_read":"read"}'::jsonb WHERE id=`],
  ])('does not let %s wait for a reading that runs', async (name, mark) => {
    const bytes = Buffer.from('kein warten ' + name), first = await store(bytes), second = await store(bytes)
    await exec(sql`${mark}${second.job}::uuid`)
    let finish!: () => void
    const running = new Promise<void>(resolve => { finish = resolve })
    world.extract = vi.fn(async () => { if (world.extract.mock.calls.length === 1) await running; return reading('text_extract') })
    const slow = read(first)
    await vi.waitFor(() => expect(world.extract).toHaveBeenCalledOnce(), { timeout: 10_000 })
    // It reads itself while the other one is still running.
    expect(await read(second)).toMatchObject({ status: 'completed' })
    expect(world.extract).toHaveBeenCalledTimes(2)
    finish()
    await slow
  })

  it('is taken over when somebody opens the file before its job ran', async () => {
    const bytes = Buffer.from('geöffnet'), first = await store(bytes), second = await store(bytes)
    await read(first)
    expect(await asUser(() => service().ensureDocumentTextForRead({ tenantId, userId, assetId: second.asset, assetVersionId: second.version }))).toEqual({ available: true })
    expect(world.extract).toHaveBeenCalledOnce()
    expect((await stored(second))!.metadata.taken_over_from).toMatchObject({ asset_version_id: first.version })
  })

  it('of a mail attachment gets its checksum when it is loaded, and the file itself is never handed out', async () => {
    const bytes = Buffer.from('%PDF-1.4 aus der Mail'), upload = await store(bytes), attached = await store(bytes, { checksum: null })
    await read(upload)
    world.bytes.delete(attached.version)
    const account = await createIntegrationAccount(admin!, { tenantId, userId }), mail = await createEmailMessage(admin!, { tenantId, userId, accountId: account }), id = randomUUID()
    await exec(sql`UPDATE email_message SET received_at=now(), sent_at=now() WHERE id=${mail}::uuid`).catch(() => undefined)
    await exec(sql`INSERT INTO email_attachment(id,tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename,mime_type,asset_id,asset_version_id)
      SELECT ${id}::uuid,tenant_id,user_id,id,source_provider,source_account_id,${'attachment-' + mail},'brief.pdf','application/pdf',${attached.asset}::uuid,${attached.version}::uuid FROM email_message WHERE id=${mail}::uuid`)
    const loader = service() as unknown as { fetchAttachmentBytes: unknown; processAttachmentIngestJob: (job: string, payload: object) => Promise<void> }
    loader.fetchAttachmentBytes = async () => ({ bytes, mime: 'application/pdf' })
    await asUser(() => loader.processAttachmentIngestJob(attached.job, { email_attachment_id: id, source_provider: 'imap' }))
    const { rows: [version] } = await exec<{ checksum: string }>(sql`SELECT checksum FROM asset_versions WHERE id=${attached.version}::uuid`)
    expect(version!.checksum).toBe(hash(bytes))
    if (!await stored(attached)) await read(attached)
    expect(world.extract).toHaveBeenCalledOnce()
    expect((await stored(attached))!.metadata.taken_over_from).toMatchObject({ asset_version_id: upload.version })
    await exec(sql`UPDATE assets SET deleted_at=now() WHERE id=${upload.asset}::uuid`)
    const find = { tenant_id: tenantId, filename: 'brief.pdf', mime: 'application/pdf', checksum: hash(bytes) }
    expect(await asUser(() => service().findGeneratedAssetByChecksum(find))).toBeNull()
  })

  describe('a photo of a mail that is not admitted', () => {
    const complete = { coverage_status: 'complete', dual_reading: true, image_model: { model: 'eye-1', provider: 'p' } }
    /** The image model reads all of it. Without it there is the local text only: as long, and incomplete. */
    const tools = () => vi.fn(async ({ imageModelCutoff }: { imageModelCutoff?: { reason: string } }) =>
      reading('ocr', imageModelCutoff ? { coverage_status: 'partial', image_model_skip_reason: imageModelCutoff.reason } : complete))
    async function mailPhoto(bytes: Buffer) {
      const file = await store(bytes, { kind: 'ocr' }), account = await createIntegrationAccount(admin!, { tenantId, userId })
      const mail = await createEmailMessage(admin!, { tenantId, userId, accountId: account })
      await exec(sql`INSERT INTO email_attachment(tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename,mime_type,asset_id,asset_version_id,dam_ingest_status)
        SELECT tenant_id,user_id,id,source_provider,source_account_id,${'photo-' + mail},'foto.png','image/png',${file.asset}::uuid,${file.version}::uuid,'ready' FROM email_message WHERE id=${mail}::uuid`)
      await exec(sql`INSERT INTO asset_sources(asset_id,source_provider,source_account_id,source_object_id,source_parent_type,source_parent_id)
        SELECT ${file.asset}::uuid,source_provider,source_account_id,${'photo-' + mail},'email_message',id FROM email_message WHERE id=${mail}::uuid`)
      return file
    }
    const job = async ({ job }: File) => (await exec<{ status: string; reason: string | null; payload: Record<string, unknown> }>(sql`
      SELECT status, last_error->>'reason' AS reason, payload FROM asset_processing_jobs WHERE id=${job}::uuid`)).rows[0]!
    const coverage = async ({ version }: File) => (await exec<{ status: string }>(sql`SELECT coverage_status AS status FROM asset_text WHERE asset_version_id=${version}::uuid`)).rows[0]?.status

    it('is done, not waiting, when its content was read already', async () => {
      world.extract = tools()
      const bytes = Buffer.from('mailfoto schon gelesen'), own = await store(bytes, { kind: 'ocr' }), photo = await mailPhoto(bytes)
      await read(own)
      expect(await read(photo)).toMatchObject({ status: 'completed' })
      expect(world.extract).toHaveBeenCalledOnce()
      expect(await job(photo)).toMatchObject({ status: 'completed' })
      expect(await coverage(photo)).toBe('complete')
    })

    it('takes over after it waited, although its second run is forced', async () => {
      world.extract = tools()
      const bytes = Buffer.from('mailfoto gewartet'), photo = await mailPhoto(bytes)
      expect(await read(photo)).toMatchObject({ status: 'failed' })
      expect(await job(photo)).toMatchObject({ status: 'failed', reason: expect.stringMatching(/^MAIL_NOT_ADMITTED:/), payload: { force_ocr: true, reread_on_release: true } })
      expect(await coverage(photo)).toBe('partial')
      const own = await store(bytes, { kind: 'ocr' })
      await read(own)
      expect(await read(photo)).toMatchObject({ status: 'completed' })
      expect(world.extract).toHaveBeenCalledTimes(2)
      expect(await stored(photo)).toMatchObject({ from: expect.anything() })
    })

    it('stores the complete reading taken over instead of its local text of the same length', async () => {
      world.extract = tools()
      const bytes = Buffer.from('mailfoto gleich lang'), photo = await mailPhoto(bytes)
      await read(photo)
      const local = (await stored(photo))!.text
      const own = await store(bytes, { kind: 'ocr' })
      await read(own)
      await read(photo)
      expect((await stored(photo))!).toMatchObject({ text: local, metadata: { taken_over_from: { asset_version_id: own.version }, dual_reading: true } })
      expect(await coverage(photo)).toBe('complete')
    })
  })
})
