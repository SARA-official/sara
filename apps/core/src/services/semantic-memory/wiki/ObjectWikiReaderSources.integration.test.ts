// A shared page shows each reader only what rests on sources that reader can open. Entries, sources and the
// check are real, as sara_app. Only the texts are invented.
import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertChatSdkReadEvidenceCurrent } from '../../../ai-employees/canonical/sdk/sdkHost'
import { workspaceEvidence } from '../../../ai-employees/canonical/sdk/readEvidence'
import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { KnowledgeReadAdapter } from '../../read-adapters/KnowledgeReadAdapter'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { runObjectWikiGeneration } from './ObjectWikiGenerationRun'
import { createObjectWikiSourceAccess, objectWikiPageSources, pageForReader } from './ObjectWikiReaderSources'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const [tenantId, owner, colleague] = [randomUUID(), randomUUID(), randomUUID()]
const hash = createHash('sha256').update('source').digest()

async function object(type: string, visibility: 'scope' | 'tenant', objectId: string = randomUUID(), ownedBy = owner) {
  const id = randomUUID()
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_version,owner_user_id,visibility_scope,ai_context_enabled)
    VALUES (${id}::uuid,${tenantId}::uuid,${type},${objectId}::uuid,${hash.toString('hex')},1,${ownedBy}::uuid,${visibility},true)`)
  return { id, ref: `${type}:${objectId}` }
}
async function unit(subject: string, sources: readonly { id: string }[]) {
  const id = randomUUID(), own = createHash('sha256').update(id).digest()
  await exec(sql`INSERT INTO atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,
      value_type,value_json,qualifier_schema_version,qualifiers_json,observed_at,semantic_fingerprint,canonical_meaning_hash,
      fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
    VALUES (${id}::uuid,${tenantId}::uuid,${subject}::uuid,${subject}::uuid,'observation','chat.source_fact',1,'string','{"type":"string","value":"x"}'::jsonb,1,
      '{}'::jsonb,now(),${own},${own},1,'test',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory')`)
  for (const source of sources) {
    await exec(sql`INSERT INTO atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,
        evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
      VALUES (${tenantId}::uuid,${id}::uuid,${source.id}::uuid,'1',${hash},'whole_object','{}','supporting','tenant','internal','source_explicit',now(),
        ${createHash('sha256').update(id + source.id).digest()},gen_random_uuid())`)
  }
  return id
}

const item = (name: string, unitIds: string[], refs: string[]) =>
  ({ item_key: name, statement: name, unit_ids: unitIds, sources: refs.map(ref => ({ source_ref: ref, label: ref })) })
let page: any
let shared: { id: string; ref: string }, ofOwner: typeof shared, ofColleague: typeof shared

function companyPage(entries: readonly [string, { id: string; ref: string } | string][]): any {
  return {
    schema: 'sara.object-wiki-page.v1', language: 'en',
    subject: { object_type: 'company', object_id: '40000000-0000-4000-8000-000000000001',
      object_ref_id: '40000000-0000-4000-8000-000000000002', display_name: 'A company' },
    projection: { projection_id: '40000000-0000-4000-8000-000000000003', head_version: 1, unit_set_hash: 'a'.repeat(64) },
    summary: null,
    sections: [{ key: 'current', items: entries.map(([name, source]: any) => ({ item_key: name, statement: name,
      unit_ids: [source.id], sources: [{ source_ref: source.ref, label: name }], limitations: [], observed_at: null,
      valid_until: null, contested: false, support_state: 'supported', confirmation_state: 'unreviewed' })) }],
    coverage: { unit_count: entries.length, source_count: entries.length, contested_count: 0, omitted: [], complete: true },
    generation: { state: 'current', in_progress: false, reason: null, generated_at: null, renderer_version: 'r',
      regeneration: { status: 'none', units_newer_than_page: 0 } },
    actions: { enabled: false, reason: null }, limitations: [],
  }
}
const read = (userId: string, shown: any = page) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, async () =>
    pageForReader(shown, await createObjectWikiSourceAccess(getDatabase())({ tenantId, userId, ...objectWikiPageSources(shown) })))

describe.skipIf(!url)('what a shared page gives to its reader', () => {
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO tenant(id,name,status,settings) VALUES (${tenantId}::uuid,${'TEST ' + tenantId},'active','{}')`)
    await exec(sql`SET session_replication_role=replica`)
    const subject = await object('company', 'tenant'), note = await object('note', 'tenant')
    const mailId = randomUUID(), threadId = randomUUID(), messageId = randomUUID()
    await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject)
      VALUES (${mailId}::uuid,${tenantId}::uuid,${owner}::uuid,'google',gen_random_uuid(),${mailId},'x')`)
    await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,visibility) VALUES (${threadId}::uuid,${tenantId}::uuid,${owner}::uuid,'private')`)
    await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${messageId}::uuid,${threadId}::uuid,'user','x')`)
    const mail = await object('email_message', 'tenant', mailId), chat = await object('chat_message', 'scope', messageId)
    const gone = await object('email_message', 'tenant')
    const units = {
      shared: await unit(subject.id, [note]), mail: await unit(subject.id, [mail]), chat: await unit(subject.id, [chat]),
      mixed: await unit(subject.id, [note, mail]), gone: await unit(subject.id, [gone]),
    }
    const refs = { shared: [note.ref], mail: [mail.ref], chat: [chat.ref], mixed: [note.ref, mail.ref], gone: [gone.ref] }
    const theirs = await object('meeting_note', 'scope', randomUUID(), colleague)
    const open = await object('meeting_note', 'tenant'), own = await object('meeting_note', 'scope')
    shared = { id: await unit(subject.id, [open]), ref: open.ref }
    ofOwner = { id: await unit(subject.id, [own]), ref: own.ref }
    ofColleague = { id: await unit(subject.id, [theirs]), ref: theirs.ref }
    page = {
      summary: { statement: 'over two', unit_ids: [units.shared, units.mail] },
      generation: { semantic_review: { events: ['quoted'] } },
      sections: [
        { key: 'current', items: Object.entries(units).map(([name, id]) => item(name, [id], refs[name as keyof typeof refs])) },
        { key: 'sources', items: [item('source-note', [], [note.ref]), item('source-mail', [], [mail.ref]), item('source-chat', [], [chat.ref])] },
      ],
    }
  }, 120_000)
  afterAll(async () => { await exec(sql`SET session_replication_role=origin`).catch(() => undefined); await admin?.destroy(); await closeDatabase() })

  const names = (shown: any) => shown.sections.map((section: any) => section.items.map((found: any) => found.item_key))

  it('gives the owner the same page', async () => {
    expect(await read(owner)).toBe(page)
  })
  it('keeps for another member what is shared, and counts the rest', async () => {
    const shown = await read(colleague)
    expect(names(shown)).toEqual([['shared'], ['source-note']])
    expect(shown.left_out).toEqual({ entries: 4 })
    expect(shown.summary).toBeNull()
    expect(JSON.stringify(shown)).not.toMatch(/quoted|mixed|source-mail/)
  })
  it('keeps a paragraph that rests on shared sources only, and none without a record', async () => {
    const shared = { ...page, summary: { statement: 's', unit_ids: [page.sections[0].items[0].unit_ids[0]] } }
    expect((await read(colleague, shared)).summary).toEqual(shared.summary)
    expect((await read(colleague, { ...page, summary: { statement: 's', unit_ids: [] } })).summary).toBeNull()
  })
  /** SARA's read of a company page with these entries, and then the check of its sources behind that read. */
  async function saraReads(userId: string, entries: readonly [string, typeof shared][]) {
    const stored = companyPage(entries)
    return runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, async () => {
      const db = getDatabase(), access = createObjectWikiSourceAccess(db)
      const adapter = new KnowledgeReadAdapter({ read: async () =>
        pageForReader(stored, await access({ tenantId, userId, ...objectWikiPageSources(stored) })) })
      const result = await adapter.read({ tenantId, userId, readMode: 'object', objectType: 'company',
        recordRef: `company:${stored.subject.object_id}`, answerContract: 'list', language: 'en' } as never)
      const check = async (page: unknown) => {
        const evidence = workspaceEvidence()
        evidence.capture(page as Record<string, unknown>, 1)
        await assertChatSdkReadEvidenceCurrent(db, { tenantId, userId, threadId: randomUUID(), sessionId: randomUUID(),
          runId: randomUUID() }, { sourceRefs: [...evidence.sourceRefs], wikiReads: [...evidence.wikiReads.values()],
          noteBodies: [], dealReceipts: [] })
      }
      await check({ records: result.records, read_adapter_meta: result.meta, provenance: { source_refs: result.meta.source_refs } })
      return { given: result.records.map((record: any) => record.statement), limits: result.meta.limitations.join(' '),
        refs: result.meta.source_refs, check }
    })
  }

  it('gives SARA the open entries of a mixed page, for another member and for the owner', async () => {
    const member = await saraReads(colleague, [['for all', shared], ['of the owner', ofOwner]])
    expect(member.given).toEqual(['for all'])
    expect(member.limits).toContain('1 entries of this page rest on sources this user cannot open')
    const ownerRead = await saraReads(owner, [['for all', shared], ['of the owner', ofOwner], ['of the colleague', ofColleague]])
    expect(ownerRead.given).toEqual(['for all', 'of the owner'])
    expect(ownerRead.limits).toContain('1 entries of this page rest on sources')
    // The check behind the read is the same as before: the unfiltered sources it still refuses.
    await expect(runWithDatabaseTenantContext({ tenantId, userId: colleague, tenantRole: 'user', isPlatformAdmin: false },
      () => member.check({ records: [], provenance: { source_refs: [ofOwner.ref] } }))).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
  })
  it('says in words that a page has no open entry', async () => {
    const member = await saraReads(colleague, [['of the owner', ofOwner]])
    expect(member.given).toEqual([])
    expect(member.limits).toContain('no entry this user can open')
  })
  it.each(['deleted_at', 'no_ai_usage'])('keeps a private source of the owner closed once it has %s', async (column) => {
    const theirs = await object('meeting_note', 'scope'), open = await object('meeting_note', 'tenant')
    const subject = await object('company', 'tenant')
    const [mine, shared] = [await unit(subject.id, [theirs]), await unit(subject.id, [open])]
    await exec(column === 'deleted_at'
      ? sql`UPDATE object_ref SET deleted_at=now() WHERE id IN (${theirs.id}::uuid, ${open.id}::uuid)`
      : sql`UPDATE object_ref SET no_ai_usage=true WHERE id IN (${theirs.id}::uuid, ${open.id}::uuid)`)
    const closed = (userId: string) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false },
      async () => createObjectWikiSourceAccess(getDatabase())({ tenantId, userId, unitIds: [mine, shared],
        sourceRefs: [theirs.ref, open.ref] }))
    const member = await closed(colleague)
    expect([...member.units]).toEqual([mine])
    expect([...member.refs]).toEqual([theirs.ref])
    const own = await closed(owner)
    expect([own.units.size, own.refs.size]).toEqual([0, 0])
    // No stored page is served with such an entry, to its owner either: the page rule of row security refuses it.
    for (const userId of [owner, colleague]) {
      const seen = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false },
        async () => sql<{ visible: boolean }>`SELECT public.atomic_unit_visible_v1(${tenantId}::uuid,
          '00000000-0000-0000-0000-000000000000'::uuid, ${mine}::uuid) AS visible`.execute(getDatabase()))
      expect(seen.rows).toEqual([{ visible: false }])
    }
  })
  it('does not let a build replace a page whose sources the requester cannot open', async () => {
    await expect(runWithDatabaseTenantContext({ tenantId, userId: colleague, tenantRole: 'user', isPlatformAdmin: false }, () =>
      runObjectWikiGeneration({
        sourceAccess: createObjectWikiSourceAccess(getDatabase()),
        persistence: { readServable: async () => ({ content: page }) },
      } as never, { input: { tenantId, userId: colleague }, headKeyHash: 'h', wikiInput: { units: [] } } as never),
    )).rejects.toMatchObject({ code: 'OBJECT_WIKI_GENERATION_PRESERVED' })
  })
})
