// The search for words inside files on stored texts, with the rights of the user: what it finds, how often it reads, and
// that the index answers it. Row security takes no index condition that calls a function it does not trust.
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { cleanupTenant, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { WorkspaceDocumentReadGateway } from './WorkspaceDocumentReadGateway'

const fixtures = createTestDb(), db = getDatabase(), tenantId = id(), userId = id()
const texts = ['Angebot mit 100% Rabatt für Quellenfeld', 'angebot MIT 100% rabatt', 'Angebot mit 1000 Rabatt', 'Pfad a_b', 'Pfad axb', 'Ohne Bezug']
const files = texts.map(() => id())
const wireQuery = pg.Client.prototype.query as (...args: any[]) => any
let statements: string[] | undefined
pg.Client.prototype.query = function (this: any, ...args: any[]) {
  statements?.push(String(args[0]?.text ?? args[0]))
  return wireQuery.apply(this, args)
} as any
const inside = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
const search = (words: string, count = 10) => inside(() => new WorkspaceDocumentReadGateway(db).enumeration({ domain: 'document', tenantId, userId, answerContract: 'list',
  readMode: 'enumeration', count, selectors: [{ selector_type: 'text_contains', text: words }] } as never))
const found = (page: Awaited<ReturnType<typeof search>>) => page.records.map(row => files.indexOf(String(row.asset_id))).sort()

beforeAll(async () => {
  await ensureTenant(fixtures, tenantId)
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${userId}::uuid,'authenticated','authenticated',${userId + '@test.example.com'},'x')`.execute(fixtures)
  await scopedFixtureWrite(fixtures, tenantId, async trx => {
    for (const [index, asset] of files.entries()) {
      const version = id()
      await sql`INSERT INTO assets(id,tenant_id,owner_id,title,original_filename,mime,size_bytes,current_version,status) VALUES (${asset}::uuid,${tenantId}::uuid,${userId}::uuid,${'Datei ' + index},'n.md','text/markdown',1,1,'ready')`.execute(trx)
      await sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,created_by) VALUES (${version}::uuid,${asset}::uuid,1,${version},'n.md','text/markdown',${userId}::uuid)`.execute(trx)
      await sql`INSERT INTO asset_text(asset_version_id,text_plain,text_source) SELECT ${version}::uuid,${texts[index]},(enum_range(NULL::asset_text_source_enum))[1]`.execute(trx)
    }
  })
})
afterAll(async () => { await cleanupTenant(fixtures, tenantId); await fixtures.destroy(); await closeDatabase() })

it('finds the words literally, whatever signs they hold', async () => {
  expect(found(await search('100% rabatt'))).toEqual([0, 1])
  expect(found(await search('A_B'))).toEqual([3])
  expect(found(await search('quellenfeld'))).toEqual([0])
  expect(found(await search('nirgends'))).toEqual([])
})

it('resolves the selection once, for the page and its numbers', async () => {
  statements = []
  const page = await search('angebot', 2), ran = statements
  statements = undefined
  expect(page).toMatchObject({ returned_count: 2, examined_count: 3, has_more: true })
  expect(ran.filter(text => text.includes('lower(text.text_plain)'))).toHaveLength(1)
  const first = page.shorter!(1)
  expect(first.records).toEqual(page.records.slice(0, 1))
  expect(first).toMatchObject({ returned_count: 1, examined_count: 3, has_more: true })
})

it('is answered by the index, also for a reader under row security', async () => {
  const plan = await inside(() => db.transaction().execute(async trx => {
    await sql`SET LOCAL enable_seqscan = off`.execute(trx)
    return (await sql<Record<string, string>>`EXPLAIN SELECT asset_version_id FROM asset_text text WHERE lower(text.text_plain) LIKE '%' || replace(lower(${'Quellenfeld'}::text), '%', '\\%') || '%'`.execute(trx)).rows
  }))
  expect(plan.map(row => Object.values(row)[0]).join('\n')).toContain('idx_asset_text_plain_trgm_v1')
})

it('answers data.query with the hits at once, and files without readable text on pages of their own, under the same rights', async () => {
  const stranger = id(), account = id(), mail = id(), thread = id()
  const [oldest, newest, locked, foreign] = Array.from({ length: 4 }, id) as string[], names = new Map(Object.entries({ [oldest]: 'oldest', [newest]: 'newest', [locked]: 'locked', [foreign]: 'foreign' }))
  await scopedFixtureWrite(fixtures, tenantId, async trx => {
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    for (const [index, asset] of [oldest, newest, locked, foreign].entries())
      await sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,size_bytes,current_version,status,no_ai_usage,created_at) VALUES (${asset}::uuid,${tenantId}::uuid,
        ${asset === foreign ? stranger : userId}::uuid,'scan.pdf','application/pdf',1,1,'ready',${asset === locked},now() - make_interval(days => ${10 - index}))`.execute(trx)
    // A scan in the mailbox of somebody else.
    await sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status) VALUES (${account}::uuid,${tenantId}::uuid,${stranger}::uuid,'box','imap',${account},'active')`.execute(trx)
    await sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,received_at)
      VALUES (${mail}::uuid,${tenantId}::uuid,${stranger}::uuid,'imap',${account}::uuid,${mail},'scan',${thread}::uuid,now())`.execute(trx)
    await sql`INSERT INTO email_attachment(id,tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename,mime_type,asset_id)
      VALUES (gen_random_uuid(),${tenantId}::uuid,${stranger}::uuid,${mail}::uuid,'imap',${account}::uuid,${mail},'scan.pdf','application/pdf',${foreign}::uuid)`.execute(trx)
  })
  const query = (count: number, cursor?: string) => inside(() => new WorkspaceDocumentReadGateway(db).enumeration({ domain: 'document', tenantId, userId, answerContract: 'list',
    readMode: 'enumeration', count, cursor, filters: { status: 'all' }, dataQuery: { text: 'angebot', direction: 'desc' } } as never))
  const hits = await query(10)
  expect(found(hits)).toEqual([0, 1, 2])
  expect(hits.records.every(row => row.data_query_match === 'match')).toBe(true)
  expect(hits.has_more).toBe(true)
  expect(hits.limitations.join(' ')).toContain('2 files have no readable text.')
  // The page size belongs to the cursor. One file a page: three hits, then the two files without text, nothing twice.
  const seen: unknown[] = []
  let cursor: string | undefined
  do {
    const page = await query(1, cursor)
    seen.push(...page.records.map(row => names.get(String(row.asset_id)) ?? row.data_query_match))
    cursor = page.has_more ? page.continuation.token! : undefined
  } while (cursor && seen.length < 9)
  expect(seen).toEqual(['match', 'match', 'match', 'newest', 'oldest'])
}, 30_000)
