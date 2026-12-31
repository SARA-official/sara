// What is private belongs to its owner, whatever kind of object it is about or comes from. The entries, the row
// security, the search by name and the check before showing are real. Only the texts are invented.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createKnowledgeSearch } from '../../ai-employees/canonical/runtime/knowledgeSearch'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { TENANT_WORKSPACE_KEY as workspace } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { KyselyEmailMessageSemanticSourceRepository } from '../../services/semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { createAtomicContextService } from '../../services/atomic-units/AtomicContextService'
import { readSearchOriginals } from './knowledgeOriginals'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const [tenantId, owner, colleague] = [randomUUID(), randomUUID(), randomUUID()]
const as = <T>(userId: string, work: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)

/** An object of the owner, private or for everybody. A chat and its message exist for real. */
async function object(type: string, visibility: 'scope' | 'tenant', hash: string, objectId: string = randomUUID(), by = owner) {
  const id = randomUUID()
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_version,owner_user_id,visibility_scope,ai_context_enabled)
    VALUES (${id}::uuid,${tenantId}::uuid,${type},${objectId}::uuid,${hash},1,${by}::uuid,${visibility},true)`)
  return id
}
async function message(text: string, thread: 'private' | 'tenant' = 'private') {
  const [chat, id] = [randomUUID(), randomUUID()]
  await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${chat}::uuid,${tenantId}::uuid,${owner}::uuid,'TEST',${thread})`)
  await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at,ai_context_enabled) VALUES (${id}::uuid,${chat}::uuid,'user',${text},now(),true)`)
  return { thread: chat, id }
}
/** A mail in the mailbox of the owner, admitted as knowledge by a rule of the workspace. Objects of mails are not marked private. */
async function mail(text: string) {
  const [account, thread, id, ref] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
  await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
    VALUES (${account}::uuid,${tenantId}::uuid,${owner}::uuid,'Test','google',${account},'active')`)
  await exec(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
    VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${thread},now())`)
  await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,provider_message_id,
      from_email_norm,to_emails_norm,subject,body_clean_text,received_at,direction)
    VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,${thread}::uuid,'google',${account}::uuid,${id},${id},'sender@example.test','["owner@example.test"]'::jsonb,'TEST',${text},now(),'inbound')`)
  const { sourceHash } = (await new KyselyEmailMessageSemanticSourceRepository(admin as never).readCurrentIdentity({ tenantId, sourceObjectId: id }))!
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,owner_user_id,source_account_id,source_kind,visibility_scope,no_ai_usage)
    VALUES (${ref}::uuid,${tenantId}::uuid,'email_message',${id}::uuid,${sourceHash},${owner}::uuid,${account}::uuid,'provider_synced','tenant',false)`)
  await exec(sql`INSERT INTO semantic_source_admission_rule(tenant_id,scope_kind,rule_key,revision,is_current,enabled,source_family,source_account_id,party_role,
      direction,admission_action,processing_policy,include_thread_context,include_attachments,selector_hash,operation_id,created_by)
    VALUES (${tenantId}::uuid,'tenant',${'rule.sha256:' + randomBytes(32).toString('hex')},1,true,true,'email_message',${account}::uuid,'any',
      'inbound','include','remote_allowed',true,false,${randomBytes(32).toString('hex')},gen_random_uuid(),${owner}::uuid)`)
  return { ref, hash: sourceHash, account, id }
}
/** A file that came with this mail. */
async function attachment(letter: { account: string; id: string }) {
  const [asset, version] = [randomUUID(), randomUUID()]
  await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,mime,original_filename) VALUES (${asset}::uuid,${tenantId}::uuid,${owner}::uuid,'text/plain','test.txt')`)
  await exec(sql`INSERT INTO asset_versions(id,asset_id,created_by,filename,mime,storage_path,version_number) VALUES (${version}::uuid,${asset}::uuid,${owner}::uuid,'test.txt','text/plain',${'test/' + version},1)`)
  await exec(sql`INSERT INTO email_attachment(tenant_id,user_id,email_message_id,asset_id,source_provider,source_account_id,source_object_id)
    VALUES (${tenantId}::uuid,${owner}::uuid,${letter.id}::uuid,${asset}::uuid,'google',${letter.account}::uuid,${version})`)
  return version
}
async function entry(text: string, subject: string, source: string, sourceHash: string, value: string | null = null) {
  const [id, assessment] = [randomUUID(), randomUUID()], hash = createHash('sha256').update(id).digest(), at = new Date(Date.now() - 60_000).toISOString()
  const from = Buffer.from(sourceHash, 'hex')
  await exec(sql`INSERT INTO atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,value_object_ref_id,unit_type,label_key,label_schema_version,
      value_type,value_json,qualifier_schema_version,qualifiers_json,observed_at,semantic_fingerprint,canonical_meaning_hash,
      fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
    VALUES (${id}::uuid,${tenantId}::uuid,${subject}::uuid,${subject}::uuid,${value}::uuid,'observation','chat.source_fact',1,'string',${JSON.stringify({ type: 'string', value: text })}::jsonb,1,
      '{}'::jsonb,${at}::timestamptz,${hash},${hash},1,'test',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory')`)
  await exec(sql`INSERT INTO atomic_unit_assessment(id,tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,
      source_set_hash,evidence_set_hash,authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
    VALUES (${assessment}::uuid,${tenantId}::uuid,${id}::uuid,'supported','unreviewed','source_explicit','deterministic',${hash},${hash},'1','1','test','1',gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,
      evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
    VALUES (${tenantId}::uuid,${id}::uuid,${source}::uuid,'1',${from},'whole_object','{}','supporting','tenant','internal','source_explicit',${at}::timestamptz,${hash},gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,observed_at,sensitivity,origin_operation_id,canonical_address_hash)
    VALUES (${tenantId}::uuid,${id}::uuid,${source}::uuid,'1',${from},'origin',${at}::timestamptz,'internal',gen_random_uuid(),${hash})`)
  await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,transaction_at,effective_at)
    VALUES (${tenantId}::uuid,${id}::uuid,1,'inactive','active','created','TEST','system',gen_random_uuid(),${at}::timestamptz,${at}::timestamptz)`)
  await exec(sql`INSERT INTO atomic_unit_head(tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,label_semantic_major_version,cardinality_key,
      head_key_hash,exposure_state,head_version,winning_operation_id,current_unit_id,current_assessment_id)
    VALUES (${tenantId}::uuid,${subject}::uuid,${subject}::uuid,'chat.source_fact',1,${id},${hash},'active',1,gen_random_uuid(),${id}::uuid,${assessment}::uuid)`)
  return id
}

const byName = (userId: string) => as(userId, async () => {
  const context = { sourceMessageId: '', threadId: '', agentId: '', sessionId: '', turnId: '', before: [], revalidate: async () => {} }
  const page = await createKnowledgeSearch(getDatabase(), context)(Infinity, {}, ['Ada Beispiel'])({ user: { tenantId, userId, workspace },
    runId: 'run', question: 'q', area: 'knowledge', view: 'current', revision: 'r' } as never, null)
  if ('status' in page) throw new Error(String(page.status))
  return page.entries.map(found => found.readPath.slice('atomic_unit:'.length))
})
const byId = (userId: string, ids: string[]) => as(userId, () => getDatabase().transaction().execute(async tx =>
  [...(await readSearchOriginals(tx, { tenantId, userId, workspace, area: 'knowledge' }, ids))!.keys()]))

/** The knowledge about one object, as a page or a chat reads it. */
const about = (userId: string, objectRefId: string) => as(userId, async () => {
  const page = await createAtomicContextService(getDatabase()).readV2({ tenant_id: tenantId, user_id: userId, object_ref_id: objectRefId, profile: 'current', limit: 100 })
  return page?.current.units.map(unit => unit.assertion.unit_id) ?? []
})

describe.skipIf(!url)('the check before an entry is shown', () => {
  const entries: Record<string, string> = {}
  let company: string
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO tenant(id,name,status,settings) VALUES (${tenantId}::uuid,${'TEST ' + tenantId},'active','{}')`)
    for (const id of [owner, colleague]) {
      const email = id + '@test.example.com'
      await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${email},'x')`)
      await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${email},'Person',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
      await exec(sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${id}::uuid`)
      await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    await exec(sql`SET session_replication_role=replica`)
    const hash = createHash('sha256').update('source').digest('hex')
    const shared = company = await object('company', 'tenant', hash), open = await object('note', 'tenant', hash)
    const said = await message('Ada Beispiel kommt am Montag')
    const chat = await object('chat_thread', 'scope', hash, said.thread), line = await object('chat_message', 'scope', hash, said.id)
    const text = 'Ada Beispiel kommt am Montag, '
    entries.shared = await entry(text + 'für alle', shared, open, hash)
    entries.chat = await entry(text + 'aus dem Chat', chat, line, hash)
    entries.chatSource = await entry(text + 'aus dem Chat über die Firma', shared, line, hash)
    // Opened to everybody later: the chat says so, its objects still say private.
    const team = await message(text, 'tenant')
    entries.openChat = await entry(text + 'aus dem offenen Chat', await object('chat_thread', 'scope', hash, team.thread), await object('chat_message', 'scope', hash, team.id), hash)
    const letter = await mail(text)
    entries.mail = await entry(text + 'aus einer Mail', shared, letter.ref, letter.hash)
    // Marked private under somebody else, but it came with a mail in this mailbox.
    entries.attachment = await entry(text + 'aus einem Anhang', shared, await object('asset_version', 'scope', hash, await attachment(letter), colleague), hash)
    entries.otherSource = await entry(text + 'aus einer privaten Notiz', shared, await object('note', 'scope', hash), hash)
    entries.subject = await entry(text + 'über etwas Privates', await object('initiative', 'scope', hash), open, hash)
  }, 120_000)
  afterAll(async () => { await exec(sql`SET session_replication_role=origin`).catch(() => undefined); await admin?.destroy(); await closeDatabase() })

  const names = (ids: string[]) => Object.keys(entries).filter(name => ids.includes(entries[name]!)).sort()
  it('shows the owner everything, by name and by its own number', async () => {
    expect(names(await byName(owner))).toEqual(Object.keys(entries).sort())
    expect(names(await byId(owner, Object.values(entries)))).toEqual(Object.keys(entries).sort())
  })
  it('shows a colleague what is for everybody, by name', async () => {
    expect(names(await byName(colleague))).toEqual(['openChat', 'shared'])
  })
  it('shows a colleague what is for everybody, by its own number', async () => {
    expect(names(await byId(colleague, Object.values(entries)))).toEqual(['openChat', 'shared'])
  })
  it('reads the knowledge about a shared object without what others said about it in private', async () => {
    expect(names(await about(owner, company))).toEqual(['attachment', 'chatSource', 'mail', 'otherSource', 'shared'])
    expect(names(await about(colleague, company))).toEqual(['shared'])
  })
})
