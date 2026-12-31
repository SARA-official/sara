import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestDb, createTenantContextTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { ProactiveService } from './ProactiveService'
import { preparedObjectMailboxAccessPredicate } from './prepared-metadata/PreparedObjectReadService'
import { proactiveKnowledgeRecordVisibility, proactiveSourceVisibility } from './ProactivePrivacy'

const queue = vi.hoisted(() => ({ add: vi.fn(), getJob: vi.fn() }))
vi.mock('../queues', async (original) => ({
  ...(await original<typeof import('../queues')>()),
  getWorkPlannerQueue: () => queue,
  resolveAiEmployeeRunQueueForJob: async () => queue,
}))
const tenant = randomUUID()
const owner = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const colleague = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const admin = createTestDb(), db = createTenantContextTestDb()
const asUser = <T>(userId: string, run: () => T) => runWithDatabaseTenantContext({
  tenantId: tenant, userId, tenantRole: 'user', isPlatformAdmin: false,
}, run)
const privateRecord = randomUUID(), evidenceRecord = randomUUID(), ordinaryRecord = randomUUID(), historicalRecord = randomUUID()
let privateThread: string, privateMessage: string, ordinaryThread: string
let privateThreadRef: string, privateMessageRef: string, ordinaryRef: string, missingRef: string
const missingMessage = randomUUID()
beforeAll(async () => {
  await ensureTenant(admin, tenant)
  for (const user of [owner, colleague]) await sql`INSERT INTO user_roles(id,user_id,tenant_id,role,assigned_by,assigned_at)
    VALUES(${randomUUID()}::uuid,${user}::uuid,${tenant}::uuid,'user',NULL,now())`.execute(admin)
  const proactive = await asUser(owner, () => new ProactiveService(db).getOrInitialize(tenant, owner))
  privateThread = proactive.settings.thread_id
  privateMessage = randomUUID(); ordinaryThread = randomUUID()
  await sql`INSERT INTO chat_messages(id,thread_id,role,semantic_type,content,message_params)
    VALUES(${privateMessage}::uuid,${privateThread}::uuid,'user','plain','TEST 9.10 private search source.',
      '{"origin":"acceptance","test_actor":"lane:sara-liest-dateien"}'::jsonb)`.execute(admin)
  await sql`INSERT INTO chat_threads(id,tenant_id,title,owner_user_id,visibility,context_type,current_mode)
    VALUES(${ordinaryThread}::uuid,${tenant}::uuid,'TEST 9.10 ordinary source',${owner}::uuid,'private','none','standard')`.execute(admin)
  for (const [kind, id] of [['chat_thread', privateThread], ['chat_message', privateMessage], ['chat_thread', ordinaryThread], ['chat_message', missingMessage]]) {
    await sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,source_kind,source_provider)
      VALUES(${tenant}::uuid,${kind},${id}::uuid,'p910-source-fixture','user_created','sara-chat') ON CONFLICT DO NOTHING`.execute(admin)
  }
  const refs = await admin.selectFrom('object_ref').select(['id', 'object_id'])
    .where('tenant_id', '=', tenant).where('object_id', 'in', [privateThread, privateMessage, ordinaryThread, missingMessage]).execute()
  privateThreadRef = refs.find((ref) => ref.object_id === privateThread)!.id
  privateMessageRef = refs.find((ref) => ref.object_id === privateMessage)!.id
  ordinaryRef = refs.find((ref) => ref.object_id === ordinaryThread)!.id
  missingRef = refs.find((ref) => ref.object_id === missingMessage)!.id
  // The existing legacy writer fence is provisioned in this isolated tenant only.
  await admin.transaction().execute(async trx => {
    await sql`SELECT set_config('app.tenant_id', ${tenant}, true)`.execute(trx)
    for (const family of ['chat_message', 'chat_thread', 'knowledge_fragment']) {
      await sql`INSERT INTO atomic_unit_projection_writer_control(tenant_id,object_family,capability_id,
        capability_version,stage,decision_id,decision_revision,reason)
        VALUES(${tenant}::uuid,${family},${`atomic-units.compatibility.${family}`},'1.0.0','legacy_primary',
          ${randomUUID()}::uuid,'1','P910_SOURCE_READ_FIXTURE')`.execute(trx)
    }
  for (const [id, kind, source] of [[privateRecord, 'chat_message', privateMessage],
    [evidenceRecord, 'knowledge_fragment', randomUUID()], [ordinaryRecord, 'chat_thread', ordinaryThread],
    [historicalRecord, 'chat_message', randomUUID()]]) {
    await sql`INSERT INTO ai_knowledge_record(id,tenant_id,record_type,generation_mode,primary_entity_type,primary_entity_id,title)
      VALUES(${id}::uuid,${tenant}::uuid,'manual_fragment','manual',${kind},${source},'TEST 9.10 record source authority')`.execute(trx)
  }
  await sql`INSERT INTO ai_knowledge_evidence(id,tenant_id,knowledge_record_id,source_entity_type,source_entity_id,evidence_role)
    VALUES(${randomUUID()}::uuid,${tenant}::uuid,${evidenceRecord}::uuid,'chat_message',${privateMessage},'primary')`.execute(trx)
  })

})
afterAll(async () => { await Promise.all([admin.destroy(), db.destroy()]) })
const columns = { tenantId: 'source.tenant_id', objectType: 'source.object_type', objectId: 'source.object_id',
  objectRefId: 'source.id', sourceProvider: 'source.source_provider' }
function visibleRefs(actor: string | null, canonicalPreparedRead: boolean) {
  return asUser(actor ?? colleague, () => db.selectFrom('object_ref as source').select('source.id')
    .where('source.tenant_id', '=', tenant)
    .where('source.id', 'in', [privateThreadRef, privateMessageRef, ordinaryRef, missingRef])
    .where(canonicalPreparedRead
      ? preparedObjectMailboxAccessPredicate(columns, { tenantId: tenant, mailboxOwnerUserId: actor, hasActiveMailbox: false })
      : proactiveSourceVisibility(columns, actor))
    .execute())
}

describe('Proactive prepared-source read authority', () => {
  it.each([false, true])('admits only the actual Proactive owner at read time (canonical prepared=%s)', async (prepared) => {
    expect((await visibleRefs(owner, prepared)).map((row) => row.id).sort())
      .toEqual([privateThreadRef, privateMessageRef, ordinaryRef, missingRef].sort())
    expect((await visibleRefs(colleague, prepared)).map((row) => row.id).sort()).toEqual([ordinaryRef, missingRef].sort())
    expect((await visibleRefs(null, prepared)).map((row) => row.id).sort()).toEqual([ordinaryRef, missingRef].sort())
  })
  it('enforces the same B owner on canonical records, including B evidence while preserving historical ordinary sources without object refs', async () => {
    const ids = [privateRecord, evidenceRecord, ordinaryRecord, historicalRecord]
    const readable = (actor: string | null) => asUser(actor ?? colleague, () => db.selectFrom('ai_knowledge_record as record')
      .select('record.id').where('record.tenant_id', '=', tenant).where('record.id', 'in', ids)
      .where(proactiveKnowledgeRecordVisibility('record', actor)).execute())
    const tenantOnly = await asUser(colleague, () => db.selectFrom('ai_knowledge_record').select('id')
      .where('tenant_id', '=', tenant).where('id', 'in', ids).execute())
    expect(tenantOnly).toHaveLength(4)
    expect((await readable(owner)).map(row => row.id).sort()).toEqual([...ids].sort())
    expect((await readable(colleague)).map(row => row.id).sort()).toEqual([ordinaryRecord, historicalRecord].sort())
    expect((await readable(null)).map(row => row.id).sort()).toEqual([ordinaryRecord, historicalRecord].sort())
  })

})
