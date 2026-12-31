// The knowledge that says a name, from the word index through row security and the check of the originals.
import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createKnowledgeSearch } from '../../ai-employees/canonical/runtime/knowledgeSearch'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { SARA_OWNER_TENANT_ID as tenantId } from '../../config/ownerTenant'
import { TENANT_WORKSPACE_KEY as workspace } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const [reader, subject, subjectObject] = [randomUUID(), randomUUID(), randomUUID()]
const day = (at: number) => new Date(Date.UTC(2026, 9, 1 + at)).toISOString()

/** An entry with its source, its proof and its place as the one that holds. */
async function entry(text: string, at: string, unitType = 'observation') {
  const [id, source, assessment] = [randomUUID(), randomUUID(), randomUUID()], hash = createHash('sha256').update(id).digest()
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_version) VALUES (${source}::uuid,${tenantId}::uuid,'company',${randomUUID()}::uuid,${hash.toString('hex')},1)`)
  await exec(sql`INSERT INTO atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,
      value_type,value_json,qualifier_schema_version,qualifiers_json,observed_at,semantic_fingerprint,canonical_meaning_hash,
      fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
    VALUES (${id}::uuid,${tenantId}::uuid,${subject}::uuid,${subject}::uuid,${unitType},'chat.source_fact',1,'string',${JSON.stringify({ type: 'string', value: text })}::jsonb,1,
      '{}'::jsonb,${at}::timestamptz,${hash},${hash},1,'test',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory')`)
  await exec(sql`INSERT INTO atomic_unit_assessment(id,tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,
      source_set_hash,evidence_set_hash,authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
    VALUES (${assessment}::uuid,${tenantId}::uuid,${id}::uuid,'supported','unreviewed','source_explicit','deterministic',${hash},${hash},'1','1','test','1',gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,
      evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
    VALUES (${tenantId}::uuid,${id}::uuid,${source}::uuid,'1',${hash},'whole_object','{}','supporting','tenant','internal','source_explicit',${at}::timestamptz,${hash},gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,observed_at,sensitivity,origin_operation_id,canonical_address_hash)
    VALUES (${tenantId}::uuid,${id}::uuid,${source}::uuid,'1',${hash},'origin',${at}::timestamptz,'internal',gen_random_uuid(),${hash})`)
  await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,transaction_at,effective_at)
    VALUES (${tenantId}::uuid,${id}::uuid,1,'inactive','active','created','TEST','system',gen_random_uuid(),${at}::timestamptz,${at}::timestamptz)`)
  await exec(sql`INSERT INTO atomic_unit_head(tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,label_semantic_major_version,cardinality_key,
      head_key_hash,exposure_state,head_version,winning_operation_id,current_unit_id,current_assessment_id)
    VALUES (${tenantId}::uuid,${subject}::uuid,${subject}::uuid,'chat.source_fact',1,${id},${hash},'active',1,gen_random_uuid(),${id}::uuid,${assessment}::uuid)`)
  return { id, source }
}
const lookUp = (...names: string[]) => runWithDatabaseTenantContext({ tenantId, userId: reader, tenantRole: 'user', isPlatformAdmin: false }, async () => {
  const kept: { selection?: any } = {}, context = { sourceMessageId: '', threadId: '', agentId: '', sessionId: '', turnId: '', before: [], revalidate: async () => {} }
  const page = await createKnowledgeSearch(getDatabase(), context)(Infinity, kept, names)({ user: { tenantId, userId: reader, workspace }, runId: 'run', question: 'q', area: 'knowledge', view: 'current', revision: 'r' } as never, null)
  if ('status' in page) throw new Error(String(page.status))
  return { ids: page.entries.map(entry => entry.readPath.slice('atomic_unit:'.length)), named: kept.selection.named }
})

describe.skipIf(!url)('knowledge that says a name', () => {
  let busy: { id: string; source: string }[] = []
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO tenant(id,name,status,settings) VALUES (${tenantId}::uuid,'Names','active','{}') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${reader}::uuid,'authenticated','authenticated',${reader + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${reader}::uuid,${reader}::uuid,${reader + '@test.example.com'},'Reader',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${reader}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`SET session_replication_role=replica`)
    await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash) VALUES (${subject}::uuid,${tenantId}::uuid,'company',${subjectObject}::uuid,'s')`)
    // Sixty entries, one a day. The three oldest were noted as open. A short text ranks first in a word search, so the new ones are long.
    for (let at = 0; at < 60; at++) busy.push(await entry(at < 3 ? 'Offen: Rückruf von Ada Beispiel' : 'Ada Beispiel ' + 'hat an diesem Tag ausführlich berichtet '.repeat(at > 40 ? 8 : 1), day(at), at < 3 ? 'open_question' : 'observation'))
    for (let at = 60; at < 70; at++) await entry('Ada Anders und ein Beispiel', day(at))
    busy = busy.reverse()
  }, 120_000)
  afterAll(async () => { await exec(sql`SET session_replication_role=origin`).catch(() => undefined); await admin?.destroy(); await closeDatabase() })

  it('has the newest about a person and what was noted as open, counts the rest, and shows nothing closed', async () => {
    const found = await lookUp('Ada Beispiel')
    expect(found.ids).toEqual([...busy.slice(0, 25), ...busy.slice(-3)].map(row => row.id))
    expect(found.named).toMatchObject([{ name: 'Ada Beispiel', total: 60, open: busy.slice(-3).map(row => row.id) }])
    expect(new Date(found.named[0].reaches).toISOString()).toBe(day(35))
    await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${busy[0]!.source}::uuid`)
    expect((await lookUp('Ada Beispiel')).ids).not.toContain(busy[0]!.id)
    await exec(sql`UPDATE object_ref SET no_ai_usage=false WHERE id=${busy[0]!.source}::uuid`)
  }, 60_000)

  it('gives each of six people their own entries, beside one with many', async () => {
    const people = ['Bela Muster', 'Cleo Muster', 'Dora Muster', 'Emil Muster', 'Finn Muster'], own = new Map<string, string[]>()
    for (const name of people) own.set(name, [(await entry('Zusage an ' + name, day(-200))).id, (await entry(name + ' bringt die Unterlagen mit', day(-300))).id])
    const found = await lookUp('Ada Beispiel', ...people)
    for (const name of people) {
      expect(found.ids, name).toEqual(expect.arrayContaining(own.get(name)!))
      expect(found.named.find((page: { name: string }) => page.name === name)).toMatchObject({ total: 2, reaches: null, ids: own.get(name) })
    }
    expect(found.ids).toEqual(expect.arrayContaining(busy.slice(0, 25).map(row => row.id)))
  }, 60_000)
})
