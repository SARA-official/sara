// What a member stores is found again, by him and by nobody else: the worker loop, the rules in the database
// (V20261230160003) and the word search are real, on the login of the application with row security.
import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { modelRuntimeAccessor } from '../ai-runtime/ModelRuntimeAccessor'
import { closeDatabase, getDatabase } from '../config/database-runtime'
import { readSearchOriginals } from '../db/operations/knowledgeOriginals'
import { authorizedCandidates, readKnowledgeCandidates, readKnowledgeWords } from '../db/operations/knowledgeCandidates'
import { TENANT_WORKSPACE_KEY as workspace } from '../services/atomic-units/AtomicUnitStoreDomain'
import { finishSearchPass, readSourcesWithoutVector, refreshSearchPage, startSearchPass } from '../db/operations/knowledgeSearchPreparation'
import { KyselyAtomicContextRepository } from '../services/atomic-units/AtomicContextService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createKnowledgeSearchRefresh } from './knowledgeSearchRefresh'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const pool = url ? new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) : null
const admin = pool ? new Kysely<any>({ dialect: new PostgresDialect({ pool }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const count = async (query: ReturnType<typeof sql>) => Number(((await exec(query)).rows[0] as { n: string }).n)

type Member = { tenantId: string; userId: string }
const as = <T>(member: Member, work: () => Promise<T>, tenantRole = 'user') =>
  runWithDatabaseTenantContext({ ...member, tenantRole, isPlatformAdmin: false }, work)

async function addMember(tenantId: string): Promise<Member> {
  const userId = randomUUID(), email = userId + '@test.example.com'
  await exec(sql`INSERT INTO tenant(id,name,status,settings) VALUES (${tenantId}::uuid,${'TEST ' + tenantId},'active','{}') ON CONFLICT DO NOTHING`)
  await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${userId}::uuid,'authenticated','authenticated',${email},'x')`)
  await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${userId}::uuid,${userId}::uuid,${email},'Member',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
  await exec(sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${userId}::uuid`)
  await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${userId}::uuid,'user') ON CONFLICT DO NOTHING`)
  return { tenantId, userId }
}

const objectHash = createHash('sha256').update('object').digest()
async function object(member: Member, type: string, objectId: string = randomUUID()) {
  const id = randomUUID()
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_version,owner_user_id,visibility_scope)
    VALUES (${id}::uuid,${member.tenantId}::uuid,${type},${objectId}::uuid,${objectHash.toString('hex')},1,${member.userId}::uuid,'tenant')`)
  return { id, objectId }
}
/** A mailbox with one mail, its thread and a file that came with it. As in reality none of the objects is marked private. */
async function mailbox(member: Member) {
  const [account, thread, message, attachment, file, version, linked, free] = Array.from({ length: 8 }, () => randomUUID()) as [string, string, string, string, string, string, string, string]
  const { tenantId, userId } = member
  await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
    VALUES (${account}::uuid,${tenantId}::uuid,${userId}::uuid,'Test','google',${account},'active')`)
  await exec(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
    VALUES (${thread}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${thread},now())`)
  await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,provider_message_id,
      from_email_norm,to_emails_norm,subject,body_clean_text,received_at,direction)
    VALUES (${message}::uuid,${tenantId}::uuid,${userId}::uuid,${thread}::uuid,'google',${account}::uuid,${message},${message},'sender@example.test','["owner@example.test"]'::jsonb,'TEST','TEST',now(),'inbound')`)
  for (const id of [file, linked, free])
    await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,mime,original_filename) VALUES (${id}::uuid,${tenantId}::uuid,${userId}::uuid,'text/plain','test.txt')`)
  await exec(sql`INSERT INTO asset_versions(id,asset_id,created_by,filename,mime,storage_path,version_number) VALUES (${version}::uuid,${file}::uuid,${userId}::uuid,'test.txt','text/plain',${'test/' + version},1)`)
  await exec(sql`INSERT INTO email_attachment(id,tenant_id,user_id,email_message_id,asset_id,source_provider,source_account_id,source_object_id)
    VALUES (${attachment}::uuid,${tenantId}::uuid,${userId}::uuid,${message}::uuid,${file}::uuid,'google',${account}::uuid,${attachment})`)
  await exec(sql`INSERT INTO asset_sources(asset_id,source_provider,source_account_id,source_object_id,source_parent_type,source_parent_id)
    VALUES (${linked}::uuid,'google',${account}::uuid,${linked},'email_message',${message}::uuid)`)
  return { account, objects: {
    email_message: await object(member, 'email_message', message), email_thread: await object(member, 'email_thread', thread),
    email_attachment: await object(member, 'email_attachment', attachment), asset: await object(member, 'asset', file),
    asset_version: await object(member, 'asset_version', version), linked_asset: await object(member, 'asset', linked), free_asset: await object(member, 'asset', free),
  } }
}

/** An entry about a chat of this member (private) or about the company (for everybody), with its source and head. It can also
 * be about, or come from, an object that exists already. */
async function store(member: Member, text: string, options: { shared?: boolean; label?: string; validUntil?: string; about?: string; from?: string } = {}) {
  const [id, subject, source, assessment, thread] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string]
  const hash = options.from ? objectHash : createHash('sha256').update(id).digest(), key = createHash('sha256').update(id).digest(), at = new Date(Date.now() - 60_000).toISOString(), label = options.label ?? 'chat.source_fact'
  const visibility = options.shared ? 'tenant' : 'scope', { tenantId, userId } = member
  await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${userId}::uuid,'TEST','private')`)
  await exec(sql`DELETE FROM object_ref WHERE tenant_id=${tenantId}::uuid AND object_id=${thread}::uuid`)
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_version,owner_user_id,visibility_scope)
    VALUES (${subject}::uuid,${tenantId}::uuid,'chat_thread',${thread}::uuid,'s',1,${userId}::uuid,${visibility}),
      (${source}::uuid,${tenantId}::uuid,'company',${randomUUID()}::uuid,${hash.toString('hex')},1,${userId}::uuid,${visibility})`)
  const about = options.about ?? subject, from = options.from ?? source
  await exec(sql`INSERT INTO atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,
      value_type,value_json,qualifier_schema_version,qualifiers_json,observed_at,valid_until,semantic_fingerprint,canonical_meaning_hash,
      fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
    VALUES (${id}::uuid,${tenantId}::uuid,${about}::uuid,${about}::uuid,'observation',${label},1,'string',${JSON.stringify({ type: 'string', value: text })}::jsonb,1,
      '{}'::jsonb,${at}::timestamptz,${options.validUntil ?? null}::timestamptz,${key},${key},1,'test',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory')`)
  await exec(sql`INSERT INTO atomic_unit_assessment(id,tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,
      source_set_hash,evidence_set_hash,authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
    VALUES (${assessment}::uuid,${tenantId}::uuid,${id}::uuid,'supported','unreviewed','source_explicit','deterministic',${hash},${hash},'1','1','test','1',gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,
      evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
    VALUES (${tenantId}::uuid,${id}::uuid,${from}::uuid,'1',${hash},'whole_object','{}','supporting','tenant','internal','source_explicit',${at}::timestamptz,${hash},gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,observed_at,sensitivity,origin_operation_id,canonical_address_hash)
    VALUES (${tenantId}::uuid,${id}::uuid,${from}::uuid,'1',${hash},'origin',${at}::timestamptz,'internal',gen_random_uuid(),${hash})`)
  await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,transaction_at,effective_at)
    VALUES (${tenantId}::uuid,${id}::uuid,1,'inactive','active','created','TEST','system',gen_random_uuid(),${at}::timestamptz,${at}::timestamptz)`)
  await exec(sql`INSERT INTO atomic_unit_head(tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,label_semantic_major_version,cardinality_key,
      head_key_hash,exposure_state,head_version,winning_operation_id,current_unit_id,current_assessment_id)
    VALUES (${tenantId}::uuid,${about}::uuid,${about}::uuid,${label},1,${id},${key},'active',1,gen_random_uuid(),${id}::uuid,${assessment}::uuid)`)
  return { id, subject: about, source: from, thread }
}

/** The ids a word search offers this member, as the chat asks for them. */
const find = (member: Member, question: string) => as(member, () => getDatabase().transaction().execute(async tx => {
  const query = { ...member, workspace, area: 'knowledge' as const, question }
  const { exact } = await readKnowledgeWords(tx, query)
  const { coverage } = await readKnowledgeCandidates(tx, { ...query, vectors: [] })
  return { ids: exact, status: coverage.status }
}))
const refresh = createKnowledgeSearchRefresh()
const settle = async () => { while (await refresh.round()) { /* a complete pass takes several turns */ } }
const prepared = (member: Member) => count(sql`SELECT count(*) n FROM knowledge_search_projection WHERE actor_id=${member.userId}::uuid`)

describe.skipIf(!url)('the search preparation', () => {
  let ada: Member, ben: Member, cleo: Member
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false)`)
    // The entries are written directly, without the writer's fences. The triggers under test stay on.
    await exec(sql`SET session_replication_role=replica`)
    const { rows } = await exec(sql`SELECT tgrelid::regclass::text AS relation, tgname FROM pg_trigger WHERE tgname LIKE 'knowledge\_search\_%' AND NOT tgisinternal`)
    expect(rows).toHaveLength(18)
    for (const row of rows as { relation: string; tgname: string }[]) await exec(sql`ALTER TABLE ${sql.raw(row.relation)} ENABLE ALWAYS TRIGGER ${sql.ref(row.tgname)}`)
  }, 60_000)
  beforeEach(async () => {
    const tenant = randomUUID()
    ada = await addMember(tenant); ben = await addMember(tenant); cleo = await addMember(randomUUID())
  })
  afterAll(async () => { vi.restoreAllMocks(); await admin?.destroy(); await closeDatabase() })

  it('answers "nothing stored" to a member without entries, before and after the first pass', async () => {
    expect((await find(ada, 'office dog')).status).toBe('empty')
    await settle()
    expect((await find(ada, 'office dog')).status).toBe('empty')
  })

  it('finds a private entry for its owner and for nobody else', async () => {
    const mine = await store(ada, 'Our office dog is called Biscuit')
    const shared = await store(ada, 'The office dog eats at noon', { shared: true })
    await settle()
    expect((await find(ada, 'office dog')).ids.sort()).toEqual([mine.id, shared.id].sort())
    expect((await find(ben, 'office dog')).ids).toEqual([shared.id])
    expect((await find(cleo, 'office dog')).ids).toEqual([])
    const later = await store(ada, 'The office dog likes the garden')
    await settle()
    expect((await find(ada, 'garden')).ids).toEqual([later.id])
    expect((await find(ben, 'garden')).ids).toEqual([])
  })

  it('takes out what is no longer allowed, from the list of changes alone', async () => {
    const entries: Record<string, Awaited<ReturnType<typeof store>>> = {}
    const names = ['noai', 'deleted', 'private', 'trashed', 'hidden', 'retired', 'subject', 'kept'] as const
    for (const name of names) entries[name] = await store(ada, `Lighthouse ${name}`, { shared: true })
    const note = await store(ada, 'Lighthouse note', { label: 'sara.chat_note' })
    const ending = await store(ada, 'Lighthouse ending', { shared: true, validUntil: new Date(Date.now() + 4_000).toISOString() })
    await settle()
    expect((await find(ben, 'lighthouse')).ids).toHaveLength(names.length + 1)
    expect((await find(ada, 'lighthouse')).ids).toHaveLength(names.length + 2)

    await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${entries.noai.source}::uuid`)
    await exec(sql`UPDATE object_ref SET deleted_at=now() WHERE id=${entries.deleted.source}::uuid`)
    await exec(sql`UPDATE object_ref SET visibility_scope='scope' WHERE id=${entries.private.source}::uuid`)
    await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${entries.subject.subject}::uuid`)
    await exec(sql`INSERT INTO atomic_unit_trash(tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,operation_id,heads_json,lifecycle_changed)
      VALUES (${ada.tenantId}::uuid,${workspace}::uuid,${entries.trashed.id}::uuid,now(),${ada.userId}::uuid,now()+interval '30 days',gen_random_uuid(),'[]',false)`)
    await exec(sql`INSERT INTO atomic_unit_sara_hidden_v1(tenant_id,workspace_key,unit_id,reason) VALUES (${ada.tenantId}::uuid,${workspace}::uuid,${entries.hidden.id}::uuid,'TEST')`)
    await exec(sql`UPDATE atomic_unit_head SET exposure_state='inactive', current_unit_id=NULL, current_assessment_id=NULL WHERE current_unit_id=${entries.retired.id}::uuid`)
    await exec(sql`UPDATE chat_threads SET is_archived=true WHERE id=${note.thread}::uuid`)
    await new Promise(resolve => setTimeout(resolve, 4_500))
    // From the list, not by a complete pass: that one would hide a trigger that is missing.
    for (const member of [ada, ben])
      expect((await as(member, () => startSearchPass(getDatabase(), false))).complete).toBe(false)
    await settle()
    expect((await find(ben, 'lighthouse')).ids).toEqual([entries.kept.id])
    expect((await find(ada, 'lighthouse')).ids.sort()).toEqual([entries.kept.id, entries.private.id].sort())
    expect(ending.id).toBeTruthy()
    // Allowed again, found again.
    await exec(sql`UPDATE object_ref SET no_ai_usage=false WHERE id=${entries.noai.source}::uuid`)
    await settle()
    expect((await find(ben, 'lighthouse')).ids).toContain(entries.noai.id)
  }, 60_000)

  it('sees a change whose transaction commits after the run that came later', async () => {
    const entry = await store(ada, 'Harbour plan', { shared: true })
    await settle()
    const late = new pg.Client({ connectionString: url })
    await late.connect()
    try {
      await late.query('BEGIN')
      await late.query('UPDATE object_ref SET no_ai_usage=true WHERE id=$1', [entry.source])
      await store(ada, 'Harbour fees', { shared: true })
      await settle()
      expect((await find(ben, 'harbour')).ids).toHaveLength(2)
      await late.query('COMMIT')
    } finally { await late.end() }
    await settle()
    expect((await find(ben, 'harbour')).ids).not.toContain(entry.id)
  }, 60_000)

  it('gives a member who left nothing, and starts anew when he returns or changes his role', async () => {
    await store(ada, 'Window seat', { shared: true })
    await settle()
    await exec(sql`UPDATE user_profiles SET is_active=false WHERE user_id=${ben.userId}::uuid`)
    expect((await find(ben, 'window')).ids).toEqual([])
    await settle()
    await store(ada, 'Window cleaner', { shared: true })
    await settle()
    // Everybody left has seen everything, so the list is empty.
    expect(await count(sql`SELECT count(*) n FROM knowledge_search_change WHERE tenant_id=${ada.tenantId}::uuid`)).toBe(0)
    await exec(sql`UPDATE user_profiles SET is_active=true WHERE user_id=${ben.userId}::uuid`)
    await settle()
    expect((await find(ben, 'window')).ids).toHaveLength(2)
    await exec(sql`UPDATE user_roles SET role='admin' WHERE user_id=${ben.userId}::uuid`)
    await settle()
    expect(await count(sql`SELECT count(*) n FROM knowledge_search_member WHERE actor_id=${ben.userId}::uuid AND role='admin' AND seen IS NOT NULL`)).toBe(1)
  }, 60_000)

  it('writes for the member of the connection only, whatever the rows say', async () => {
    const entry = await store(ada, 'Secret recipe')
    await settle()
    const before = await prepared(ada)
    // Ben claims Ada's row and hands it in as his own. It becomes his candidate, never hers, and stays unreadable.
    const forged = sql`SELECT public.knowledge_search_store(ARRAY[${entry.id}]::uuid[], ARRAY[ROW(${ada.tenantId},${workspace},${ada.userId},${entry.id},'text',0,false,
      'chat.source_fact',false,'\\x00',${entry.id},1,NULL,NULL,NULL,'forged'::tsvector,1,NULL,NULL,now())]::public.knowledge_search_projection[])`
    await as(ben, () => forged.execute(getDatabase()))
    expect(await prepared(ada)).toBe(before)
    expect(await count(sql`SELECT count(*) n FROM knowledge_search_projection WHERE actor_id=${ada.userId}::uuid AND terms @@ 'forged'`)).toBe(0)
    const seen = await as(ben, () => getDatabase().transaction().execute(async tx => {
      const query = { ...ben, workspace, area: 'knowledge' as const, question: 'forged' }
      const ranked = await readKnowledgeCandidates(tx, { ...query, vectors: [] })
      const originals = await readSearchOriginals(tx, query, ranked.ids)
      expect(originals).not.toBeNull()
      return authorizedCandidates(ranked, originals!).candidates
    }))
    expect(seen).toEqual([])
    // Removing works on his own rows only.
    await as(ben, () => sql`SELECT public.knowledge_search_store(ARRAY[${entry.id}]::uuid[], '{}')`.execute(getDatabase()))
    expect(await prepared(ada)).toBe(before)
    // A role he does not have, another workspace, no login at all.
    for (const work of [
      () => as(ben, () => sql`SELECT * FROM public.knowledge_search_pending(false)`.execute(getDatabase()), 'admin'),
      () => as({ ...ben, tenantId: cleo.tenantId }, () => forged.execute(getDatabase())),
      () => as(ben, () => sql`SELECT * FROM public.knowledge_search_projection`.execute(getDatabase())),
      () => as(ben, () => sql`INSERT INTO public.knowledge_search_change(tenant_id,unit_id) VALUES (${ben.tenantId}::uuid,${entry.id}::uuid)`.execute(getDatabase())),
      () => as(ben, () => sql`SELECT public.knowledge_search_add_material('{}','{}','{}','{}','{}')`.execute(getDatabase())),
      () => as(ben, () => sql`UPDATE public.knowledge_search_member SET seen=NULL`.execute(getDatabase())),
      () => as(ben, () => sql`SELECT pass_units FROM public.knowledge_search_member`.execute(getDatabase())),
    ]) await expect(work()).rejects.toThrow(/No active search membership|permission denied/)
    // The run of somebody else cannot be used.
    const run = await as(ada, () => startSearchPass(getDatabase(), false))
    await expect(as(ben, () => sql`SELECT public.knowledge_search_refresh(${run.id}::uuid, 10)`.execute(getDatabase()))).rejects.toThrow('This search pass was replaced')
    expect((await as(ben, () => sql<{ done: boolean }>`SELECT public.knowledge_search_finish(${run.id}::uuid) AS done`.execute(getDatabase()))).rows).toEqual([{ done: false }])
    // Who has work is for the platform login. A member sees his own progress and no list.
    await as(ben, async () => {
      expect((await sql`SELECT * FROM public.knowledge_search_change`.execute(getDatabase())).rows).toEqual([])
      expect((await sql<{ actor_id: string }>`SELECT actor_id FROM public.knowledge_search_member`.execute(getDatabase())).rows).toEqual([{ actor_id: ben.userId }])
      expect((await sql`DELETE FROM public.knowledge_search_member RETURNING 1`.execute(getDatabase())).rows).toEqual([])
    })
  })

  // The test above stops at its red line (the owner of a private object is not asked before showing), so this stands alone.
  it('refuses a role, a workspace, a list and a run that are not his', async () => {
    const entry = await store(ada, 'Somebody else')
    const forged = sql`SELECT public.knowledge_search_store(ARRAY[${entry.id}]::uuid[], '{}')`
    await settle()
    // A role he does not have, another workspace, no login at all.
    for (const work of [
      () => as(ben, () => sql`SELECT * FROM public.knowledge_search_pending(false)`.execute(getDatabase()), 'admin'),
      () => as({ ...ben, tenantId: cleo.tenantId }, () => forged.execute(getDatabase())),
      () => as(ben, () => sql`SELECT * FROM public.knowledge_search_projection`.execute(getDatabase())),
      () => as(ben, () => sql`INSERT INTO public.knowledge_search_change(tenant_id,unit_id) VALUES (${ben.tenantId}::uuid,${entry.id}::uuid)`.execute(getDatabase())),
      () => as(ben, () => sql`SELECT public.knowledge_search_add_material('{}','{}','{}','{}','{}')`.execute(getDatabase())),
      () => as(ben, () => sql`UPDATE public.knowledge_search_member SET seen=NULL`.execute(getDatabase())),
      () => as(ben, () => sql`SELECT pass_units FROM public.knowledge_search_member`.execute(getDatabase())),
    ]) await expect(work()).rejects.toThrow(/No active search membership|permission denied/)
    // The run of somebody else cannot be used.
    const run = await as(ada, () => startSearchPass(getDatabase(), false))
    await expect(as(ben, () => sql`SELECT public.knowledge_search_refresh(${run.id}::uuid, 10)`.execute(getDatabase()))).rejects.toThrow('This search pass was replaced')
    expect((await as(ben, () => sql<{ done: boolean }>`SELECT public.knowledge_search_finish(${run.id}::uuid) AS done`.execute(getDatabase()))).rows).toEqual([{ done: false }])
    // Who has work is for the platform login. A member sees his own progress and no list.
    await as(ben, async () => {
      expect((await sql`SELECT * FROM public.knowledge_search_change`.execute(getDatabase())).rows).toEqual([])
      expect((await sql<{ actor_id: string }>`SELECT actor_id FROM public.knowledge_search_member`.execute(getDatabase())).rows).toEqual([{ actor_id: ben.userId }])
      expect((await sql`DELETE FROM public.knowledge_search_member RETURNING 1`.execute(getDatabase())).rows).toEqual([])
    })
  })

  it('prepares nothing from a mailbox the member may not read, and follows the mailbox', async () => {
    const { account, objects } = await mailbox(ada)
    const kinds = Object.keys(objects) as (keyof typeof objects)[], entries: Record<string, string> = {}
    for (const kind of kinds) {
      entries[kind + ' source'] = (await store(ada, 'Pelican from ' + kind, { shared: true, from: objects[kind].id })).id
      entries[kind + ' subject'] = (await store(ada, 'Pelican about ' + kind, { shared: true, about: objects[kind].id })).id
    }
    const names = async (member: Member) => {
      const { rows } = await exec(sql`SELECT unit_id AS id FROM knowledge_search_projection WHERE actor_id=${member.userId}::uuid AND kind='text'`)
      const ids = new Set((rows as { id: string }[]).map(row => row.id))
      return Object.keys(entries).filter(name => ids.has(entries[name]!)).sort()
    }
    const all = Object.keys(entries).sort(), free = ['free_asset source', 'free_asset subject']
    // What the old script left behind for him.
    await as(ben, () => sql`SELECT public.knowledge_search_store(ARRAY[${entries['email_message source']}]::uuid[], ARRAY[ROW(${ben.tenantId},${workspace},${ben.userId},
      ${entries['email_message source']},'text',0,false,'chat.source_fact',false,'\\x00',${entries['email_message source']},1,NULL,NULL,NULL,'pelican'::tsvector,1,NULL,NULL,now())]::public.knowledge_search_projection[])`.execute(getDatabase()))
    expect(await names(ben)).toEqual(['email_message source'])
    await settle()
    expect(await names(ada)).toEqual(all)
    expect(await names(ben)).toEqual(free)
    expect((await find(ben, 'pelican')).ids.sort()).toEqual(free.map(name => entries[name]).sort())
    // The check before showing decides about the same objects in the same way.
    const readable = async (member: Member) => {
      const refs = kinds.map(kind => ({ kind, objectType: (kind.endsWith('_asset') ? 'asset' : kind) as 'asset', objectId: objects[kind].objectId }))
      const access = await as(member, () => new KyselyAtomicContextRepository(getDatabase()).readActorEmailSourceAccess({ ...member, refs }))
      return refs.filter(ref => access.readable.has(ref.objectType + ':' + ref.objectId)).flatMap(ref => [ref.kind + ' source', ref.kind + ' subject']).sort()
    }
    expect(await readable(ada)).toEqual(all)
    expect(await readable(ben)).toEqual(free)
    // Disconnected and connected again, without waiting for the daily pass.
    await exec(sql`UPDATE integration_account SET status='revoked' WHERE id=${account}::uuid`)
    await settle()
    expect(await names(ada)).toEqual(free)
    expect(await readable(ada)).toEqual(free)
    await exec(sql`UPDATE integration_account SET status='active' WHERE id=${account}::uuid`)
    await settle()
    expect(await names(ada)).toEqual(all)
    // Removed with its content, and brought back.
    await exec(sql`UPDATE integration_account SET capabilities='{"mail_archive":{}}' WHERE id=${account}::uuid`)
    await settle()
    expect(await names(ada)).toEqual(free)
    // A grant to read the mailbox does not reach stored knowledge: the check before showing does not know grants.
    await exec(sql`UPDATE integration_account SET capabilities='{}' WHERE id=${account}::uuid`)
    await exec(sql`INSERT INTO tenant_settings(tenant_id,key,value) VALUES (${ada.tenantId}::uuid,'mailbox_read_grants',${JSON.stringify({ owners: { [ada.userId]: [ben.userId] } })}::jsonb)`)
    await exec(sql`UPDATE integration_account SET status='paused' WHERE id=${account}::uuid`)
    await exec(sql`UPDATE integration_account SET status='active' WHERE id=${account}::uuid`)
    await settle()
    expect(await names(ada)).toEqual(all)
    expect(await names(ben)).toEqual(free)
    expect(await readable(ben)).toEqual(free)
  }, 120_000)

  it('says that a first pass is not finished, and how many entries are missing', async () => {
    const ids: string[] = []
    for (let i = 0; i < 6; i++) ids.push((await store(ada, 'Orchard number ' + i, { shared: true })).id)
    await store(ada, 'Orchard in private')
    const coverage = () => as(ben, () => getDatabase().transaction().execute(async tx => {
      const query = { ...ben, workspace, area: 'knowledge' as const, question: 'orchard', vectors: [] }
      const ranked = await readKnowledgeCandidates(tx, query)
      const originals = await readSearchOriginals(tx, query, ranked.ids)
      expect(originals).not.toBeNull()
      return authorizedCandidates(ranked, originals!).coverage
    }))
    expect(await coverage()).toMatchObject({ status: 'preparing', waiting: 6 })
    const run = await as(ben, () => startSearchPass(getDatabase(), false))
    await as(ben, () => refreshSearchPage(getDatabase(), run.id, 3))
    const found = (await find(ben, 'orchard')).ids.length
    expect(found).toBeGreaterThan(0)
    // The number counts what he can see. Somebody else's private entry is not in it.
    expect(await coverage()).toMatchObject({ status: 'preparing', waiting: 6 - found, preparedAt: null })
    while (await as(ben, () => refreshSearchPage(getDatabase(), run.id, 3))) { /* the rest */ }
    expect(await as(ben, () => finishSearchPass(getDatabase(), run.id))).toBe(true)
    expect(await coverage()).toMatchObject({ status: 'ready', waiting: 0, examined: 6 })
    // The next complete pass works on material that is complete already.
    await exec(sql`UPDATE knowledge_search_member SET complete_on=complete_on - 1 WHERE actor_id=${ben.userId}::uuid`)
    expect((await as(ben, () => startSearchPass(getDatabase(), false))).complete).toBe(true)
    expect(await coverage()).toMatchObject({ status: 'ready', waiting: 0, examined: 6 })
  }, 60_000)

  it('keeps its place in a complete pass while somebody else writes for the same member', async () => {
    await settle()
    const solo = await addMember(randomUUID())
    // More than one page of the worker.
    for (let i = 0; i < 205; i++) await store(solo, 'Granite number ' + i)
    let steps = 2
    const loop = createKnowledgeSearchRefresh(() => steps-- > 0)
    const place = async () => (await exec(sql`SELECT pass_id, pass_after FROM knowledge_search_member WHERE actor_id=${solo.userId}::uuid`)).rows[0]
    await loop.round()
    expect(await prepared(solo)).toBe(200)
    const before = await place()
    const script = new pg.Client({ connectionString: url }), warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await script.connect()
    try {
      await script.query('BEGIN')
      await script.query(`SELECT pg_advisory_xact_lock(hashtextextended('knowledge-search/' || $1::text || '/' || $2::text, 0))`, [solo.tenantId, solo.userId])
      steps = Infinity
      await loop.round(); await loop.round()
      expect(await place()).toEqual(before)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![1]).toMatchObject({ code: '55P03' })
    } finally { warn.mockRestore(); await script.query('ROLLBACK'); await script.end() }
    await loop.round()
    expect(await prepared(solo)).toBe(205)
    expect(await count(sql`SELECT count(*) n FROM knowledge_search_member WHERE actor_id=${solo.userId}::uuid AND complete_on IS NOT NULL AND pass_id IS NULL`)).toBe(1)
  }, 120_000)

  it('writes down an object made private while an entry from it is being stored', async () => {
    const { id: source } = await object(ada, 'company')
    await settle()
    const late = new pg.Client({ connectionString: url })
    await late.connect()
    try {
      await late.query('BEGIN')
      await late.query(`UPDATE object_ref SET visibility_scope='scope' WHERE id=$1`, [source])
      const entry = await store(ada, 'Quarry second', { shared: true, from: source })
      await settle()
      expect((await find(ben, 'quarry')).ids).toEqual([entry.id])
      await late.query('COMMIT')
      await settle()
      expect((await find(ben, 'quarry')).ids).toEqual([])
      expect((await find(ada, 'quarry')).ids).toEqual([entry.id])
    } finally { await late.end() }
  }, 60_000)

  it('finds the own sources that lack a vector and a job, page by page', async () => {
    const wanted = { jobVersion: 'test', provider: 'openai', model: 'text-embedding-3-small' }
    const hash = objectHash.toString('hex')
    const source = async (member: Member, vector?: string, job = false) => {
      const { id } = await object(member, 'note'), chunk = randomUUID()
      await exec(sql`INSERT INTO rag_chunk(id,tenant_id,object_ref_id,source_hash,chunk_index,chunk_text,chunk_hash) VALUES (${chunk}::uuid,${member.tenantId}::uuid,${id}::uuid,${hash},0,'TEST',${hash})`)
      if (vector) await exec(sql`INSERT INTO prepared_chunk_embedding(tenant_id,object_ref_id,rag_chunk_id,source_hash,embedding_provider,embedding_model,embedding_dim,vector_data,vector_hash,status)
        VALUES (${member.tenantId}::uuid,${id}::uuid,${chunk}::uuid,${hash},'openai',${vector},1536,array_fill(0.1::real,ARRAY[1536])::vector,${hash},'ready')`)
      if (job) await exec(sql`INSERT INTO prepared_job(tenant_id,object_ref_id,lane,source_hash,job_version,idempotency_key) VALUES (${member.tenantId}::uuid,${id}::uuid,'prepared.embedding',${hash},'test',${id})`)
      return id
    }
    const missing = [await source(ada), await source(ada, 'an-older-model'), await source(ada)].sort()
    // Has its vector already, has its job already, belongs to somebody else, has no text.
    await source(ada, wanted.model); await source(ada, undefined, true); await source(ben); await object(ada, 'note')
    const found: string[] = [], pages: number[] = []
    for (let after: string | null = null; ;) {
      const page = await as(ada, () => readSourcesWithoutVector(getDatabase(), ada, wanted, after, 2))
      if (!page.next) break
      found.push(...page.ids); pages.push(page.ids.length); after = page.next
    }
    expect(found).toEqual(missing)
    expect(pages).toHaveLength(3)
  })

  it('queues the embedding step of older entries once there is a key, and only once', async () => {
    const entry = await store(ada, 'Stored before the key', { shared: true })
    const resolve = vi.spyOn(modelRuntimeAccessor, 'resolveEmbedding').mockRejectedValue(new Error('No valid embedding runtime binding for prepared.embedding.chunk.'))
    const jobs = () => count(sql`SELECT count(*) n FROM prepared_job WHERE tenant_id=${ada.tenantId}::uuid AND object_ref_id=${entry.source}::uuid AND lane='prepared.embedding'`)
    const keyless = createKnowledgeSearchRefresh()
    while (await keyless.round()) { /* until done */ }
    expect(await jobs()).toBe(0)
    expect((await find(ada, 'stored')).ids).toEqual([entry.id])
    // Adding a key here must not enable catch-up in the workspaces of the other tests.
    resolve.mockImplementation(async ({ tenantId }) => {
      if (tenantId !== ada.tenantId) throw new Error('No valid embedding runtime binding for prepared.embedding.chunk.')
      return { provider: 'openai', model: 'text-embedding-3-small', baseUrl: 'https://api.openai.com/v1', apiKey: 'test', credentialId: 'test', actorUserId: ada.userId, endpointPolicy: null } as never
    })
    // A new loop asks for the key right away, the running one within a minute.
    for (let i = 0; i < 2; i++) { const keyed = createKnowledgeSearchRefresh(); while (await keyed.round()) { /* until done */ } }
    expect(await jobs()).toBe(1)
    expect(await count(sql`SELECT count(*) n FROM knowledge_search_member WHERE tenant_id=${ada.tenantId}::uuid AND embedding_runtime='openai:text-embedding-3-small'`)).toBe(2)
  }, 60_000)
})
