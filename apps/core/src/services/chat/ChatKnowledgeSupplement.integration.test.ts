import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const ports = vi.hoisted(() => ({ allowed: true }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class { async resolveTenantContextFresh() {
  if (!ports.allowed) throw new Error('membership revoked'); return { tenantId: 'tenant' }
} } }))
vi.mock('../ChatService', () => ({ ChatService: class { async getThreadById() { return ports.allowed ? { id: 'thread', last_agent_run_id: 'run', is_archived: false } : null } } }))
vi.mock('../../ai-employees/canonical/runtime/loopLifecycle', () => ({ emitChatWorkingStateEvent: vi.fn(), assertChatRunCommitLease: vi.fn() }))
vi.mock('./chatSemanticMessages', async original => ({ ...(await original<any>()), collectStoppedChatReply: vi.fn().mockResolvedValue(null) }))
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'
import { resolveCanonicalAgentRecoveryThread } from '../../toolbroker/internal/InternalCapabilityExecutors'
let close: (() => Promise<void>) | undefined
beforeEach(() => { ports.allowed = true })
afterEach(async () => { await close?.(); close = undefined })
async function fixture() {
  // vitest.integration.config.ts executes integration-guard.ts before connection: isolated DB identity, never shared data.
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL }); await client.connect(); await client.query('BEGIN')
  await client.query(`
    CREATE TEMP TABLE agent_session(id text primary key, tenant_id text, status text);
    INSERT INTO agent_session VALUES('session','tenant','active');
    CREATE TEMP TABLE chat_turn(id text primary key, tenant_id text, thread_id text, user_message_id text,
      requested_by_user_id text, agent_session_id text, active_run_id text, queue_job_id text,
      final_message_id text, status text, cancel_requested_at timestamptz);
    CREATE TEMP TABLE chat_messages(id text primary key, thread_id text, role text, content text,
      semantic_type text, chat_turn_id text, agent_session_id text, agent_session_run_id text,
      message_params jsonb, sources jsonb, used_snippets jsonb, created_at timestamptz, ai_context_enabled boolean DEFAULT true);
    CREATE TEMP TABLE chat_threads(id text primary key, tenant_id text, last_agent_run_id text,
      agent_status text, agent_status_updated_at timestamptz, updated_at timestamptz);
    CREATE TEMP TABLE agent_session_pending_event(id text primary key, tenant_id text, session_id text,
      event_type text, dedupe_key text, merge_key text, event_payload jsonb, created_at timestamptz, processed_at timestamptz);
    INSERT INTO chat_turn VALUES('turn','tenant','thread','user-message','actor','session','run',NULL,NULL,'running',NULL);
    INSERT INTO chat_threads VALUES('thread','tenant','run','processing',now(),now());
    INSERT INTO chat_messages(id,thread_id,role,content,created_at) VALUES('user-message','thread','user','question',now()-interval '1 minute');
  `)
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    const r = await client.query(query.sql, [...query.parameters]); return { rows: r.rows,
      numAffectedRows: BigInt(r.rowCount ?? 0), numUpdatedOrDeletedRows: BigInt(r.rowCount ?? 0) }
  }, streamQuery: async function* () { throw new Error('unused') } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  close = async () => { try { await client.query('ROLLBACK') } finally { await db.destroy(); await client.end() } }
  const service = new ChatTurnLifecycleService(db, null, { register: vi.fn() } as never, null, true)
  const begin = (deadlineAt: Date | null = new Date(Date.now()+60000)) => service.beginKnowledgeSupplement({ tenantId: 'tenant', turnId: 'turn', sessionId: 'session', runId: 'run', deadlineAt, cohort: 'canary' })
  const finalize = () => client.query(`INSERT INTO chat_messages(id,thread_id,role,content,chat_turn_id,created_at) VALUES('main','thread','assistant','persisted main','turn',now());
    UPDATE chat_turn SET final_message_id='main',status='completed',active_run_id=NULL; UPDATE chat_threads SET agent_status='yielding'`)
  return { client, db, service, begin, finalize }
}
describe('item1.4 canonical late lifecycle on isolated PostgreSQL', () => {
  it('persists and accepts a null deadline while retaining the original access and turn checks', async () => {
    const f = await fixture(); const pendingId = (await f.begin(null))!
    await f.client.query(`ALTER TABLE agent_session ADD COLUMN source_entity_type text, ADD COLUMN source_entity_id text, ADD COLUMN agent_id text;
      UPDATE agent_session SET source_entity_type='chat_thread',source_entity_id='thread',agent_id='agent';
      ALTER TABLE chat_turn ADD COLUMN agent_id text; UPDATE chat_turn SET agent_id='agent';
      ALTER TABLE chat_messages ADD COLUMN deleted_at timestamptz;`)
    expect((await f.client.query('SELECT event_payload->\'deadline_at\' AS deadline FROM agent_session_pending_event WHERE id=$1', [pendingId])).rows)
      .toEqual([{ deadline: null }])
    await f.finalize()
    expect(await f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId }))
      .toMatchObject({ finalMessageId: 'main' })
    expect(await f.service.readKnowledgeSupplementContext({ tenantId: 'another-tenant', pendingId })).toBeNull()
    ports.allowed = false
    await expect(f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId })).rejects.toThrow('membership revoked')
    ports.allowed = true
    await f.client.query("UPDATE chat_messages SET ai_context_enabled=false WHERE id='user-message'")
    expect(await f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId })).toBeNull()
    await f.client.query("UPDATE chat_messages SET ai_context_enabled=true WHERE id='user-message'")
    await f.client.query("UPDATE chat_turn SET cancel_requested_at=now()")
    expect(await f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId })).toBeNull()
  })

  it('appends at most one distinct null-turn message and preserves main final/run identity', async () => {
    const f = await fixture(); const pendingId = (await f.begin())!; await f.finalize()
    expect((await f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId }))?.finalMessageId).toBe('main')
    const input = { tenantId: 'tenant', pendingId, content: 'model addition', expectedFinalMessageId: 'main', revalidateDisclosure: async () => true, reason: 'refused' }
    expect(await f.service.settleKnowledgeSupplement(input)).toBe('delivered')
    expect(await f.service.settleKnowledgeSupplement(input)).toBe('already_settled')
    expect((await f.client.query('SELECT final_message_id,status,active_run_id FROM chat_turn')).rows).toEqual([{ final_message_id: 'main', status: 'completed', active_run_id: null }])
    const addition = (await f.client.query("SELECT chat_turn_id,agent_session_run_id FROM chat_messages WHERE content='model addition'")).rows
    expect(addition).toEqual([{ chat_turn_id: null, agent_session_run_id: 'run' }])
  })
  it('drops on fresh source revocation and will not idle a newer run or deliver after a new user message', async () => {
    const f = await fixture(); const pendingId = (await f.begin())!; await f.finalize()
    expect(await f.service.settleKnowledgeSupplement({ tenantId: 'tenant', pendingId, content: 'must not appear', expectedFinalMessageId: 'main', revalidateDisclosure: async () => false, reason: 'revoked' })).toBe('dropped')
    expect((await f.client.query("SELECT id FROM chat_messages WHERE content='must not appear'")).rows).toEqual([])
    await f.client.query("UPDATE agent_session_pending_event SET processed_at=NULL; UPDATE chat_threads SET last_agent_run_id='new-run',agent_status='processing'; INSERT INTO chat_messages(id,thread_id,role,content,created_at) VALUES('new-user','thread','user','new request',now()+interval '1 minute')")
    await f.service.settleKnowledgeSupplement({ tenantId: 'tenant', pendingId, content: 'old addition', expectedFinalMessageId: 'main', revalidateDisclosure: async () => true, reason: 'stale' })
    expect((await f.client.query('SELECT agent_status FROM chat_threads')).rows).toEqual([{ agent_status: 'processing' }])
    expect((await f.client.query("SELECT id FROM chat_messages WHERE content='old addition'")).rows).toEqual([])
  })
  it('fences Stop even when the marker appears after the initial discard and main completes before cancellation query', async () => {
    const f = await fixture()
    const original = f.service.discardKnowledgeSupplements.bind(f.service)
    let first = true; let pendingId = ''
    vi.spyOn(f.service, 'discardKnowledgeSupplements').mockImplementation(async input => {
      await original(input)
      if (first) { first = false; pendingId = (await f.begin())!; await f.finalize() }
    })
    await f.service.cancelThread({ tenantId: 'tenant', threadId: 'thread' })
    expect((await f.client.query('SELECT processed_at IS NOT NULL AS settled FROM agent_session_pending_event')).rows).toEqual([{ settled: true }])
    expect(await f.begin()).toBeNull()
    expect(await f.service.settleKnowledgeSupplement({ tenantId: 'tenant', pendingId, content: 'late after stop', expectedFinalMessageId: 'main', revalidateDisclosure: async () => true, reason: 'cancelled' })).toBe('already_settled')
  })
  it('denies revoked membership and disabled original messages before egress', async () => {
    const f = await fixture(); const pendingId = (await f.begin())!; await f.finalize()
    ports.allowed = false
    await expect(f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId })).rejects.toThrow('membership revoked')
    ports.allowed = true; await f.client.query("UPDATE chat_messages SET ai_context_enabled=false WHERE id='user-message'")
    expect(await f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId })).toBeNull()
    expect(await f.service.readKnowledgeSupplementContext({ tenantId: 'another-tenant', pendingId })).toBeNull()
    await f.client.query("UPDATE chat_messages SET ai_context_enabled=true; UPDATE agent_session SET status='cancelled'; UPDATE agent_session_pending_event SET processed_at=now()")
    expect(await f.service.readKnowledgeSupplementContext({ tenantId: 'tenant', pendingId })).toBeNull()
    expect(await f.service.settleKnowledgeSupplement({ tenantId: 'tenant', pendingId, reason: 'session_cancelled' })).toBe('already_settled')
    expect((await f.client.query('SELECT agent_status FROM chat_threads')).rows).toEqual([{ agent_status: 'idle' }])
  })
  it('requires the exact original enabled user message when replaying a selected-only collection', async () => {
    const f = await fixture()
    await f.client.query(`ALTER TABLE agent_session ADD COLUMN source_entity_type text, ADD COLUMN source_entity_id text, ADD COLUMN session_type text;
      UPDATE agent_session SET source_entity_type='chat_thread',source_entity_id='thread',session_type='chat';
      CREATE TEMP TABLE agent_session_run(id text,tenant_id text,session_id text,chat_turn_id text);
      INSERT INTO agent_session_run VALUES('run','tenant','session','turn');`)
    const request = { tenant_id: 'tenant', user_id: 'actor', agent_session_run_id: 'run' }
    expect(await resolveCanonicalAgentRecoveryThread(f.db, request)).toBe('thread')
    await f.client.query("UPDATE chat_messages SET ai_context_enabled=false WHERE id='user-message'")
    expect(await resolveCanonicalAgentRecoveryThread(f.db, request)).toBeNull()
    await f.client.query("UPDATE chat_messages SET ai_context_enabled=true,thread_id='other-thread' WHERE id='user-message'")
    expect(await resolveCanonicalAgentRecoveryThread(f.db, request)).toBeNull()
    await f.client.query("UPDATE chat_messages SET thread_id='thread',role='assistant' WHERE id='user-message'")
    expect(await resolveCanonicalAgentRecoveryThread(f.db, request)).toBeNull()
  })

})

// The production predicate is executed by the restricted role before LIMIT. Canonical source
// disclosure remains the existing owner; this fixture exercises the new relational restriction.
import { sql } from 'kysely'
import { exactMailUnitPredicate } from '../atomic-units/ExactMailContextSource'
describe('exact-mail lineage restriction on isolated PostgreSQL', () => {
  it('filters exact generation before pagination and excludes unread same-subject mail, evidence and cross-tenant/workspace lineage', async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL }); await client.connect(); await client.query('BEGIN')
    const tenant = '11111111-1111-4111-8111-111111111111', otherTenant = '22222222-2222-4222-8222-222222222222'
    const workspace = '00000000-0000-0000-0000-000000000000', otherWorkspace = '33333333-3333-4333-8333-333333333333'
    const source = '44444444-4444-4444-8444-444444444444', unread = '55555555-5555-4555-8555-555555555555'
    await client.query(`CREATE TEMP TABLE atomic_unit(id uuid, tenant_id uuid, workspace_key uuid, subject_object_ref_id uuid);
      CREATE TEMP TABLE atomic_unit_derivation_source(tenant_id uuid, workspace_key uuid, unit_id uuid, source_object_ref_id uuid, source_version text, source_hash bytea);
      CREATE TEMP TABLE atomic_unit_evidence(tenant_id uuid, workspace_key uuid, unit_id uuid, evidence_object_ref_id uuid, source_version text, source_hash bytea);
      GRANT SELECT ON atomic_unit,atomic_unit_derivation_source,atomic_unit_evidence TO sara_app;`)
    const ids = Array.from({ length: 6 }, (_, index) => `66666666-6666-4666-8666-${String(index).padStart(12, '0')}`)
    for (const id of ids) await client.query('INSERT INTO atomic_unit VALUES($1,$2,$3,$4)', [id, tenant, workspace, unread])
    const add = (id: string, ref: string, version = '3', hash = 'a'.repeat(64), tenantId = tenant, workspaceKey = workspace) => client.query(
      'INSERT INTO atomic_unit_derivation_source VALUES($1,$2,$3,$4,$5,decode($6,\'hex\'))', [tenantId, workspaceKey, id, ref, version, hash])
    await add(ids[0], unread) // Same subject, different mail must not consume the first page.
    await add(ids[1], source, '2') // Stale generation.
    await add(ids[2], source); await add(ids[2], unread) // Multi-mail assertion.
    await add(ids[3], source)
    await client.query('INSERT INTO atomic_unit_evidence VALUES($1,$2,$3,$4,$5,decode($6,\'hex\'))', [tenant, workspace, ids[3], unread, '3', 'a'.repeat(64)])
    await add(ids[4], source)
    await add(ids[4], unread, '3', 'a'.repeat(64), otherTenant) // Foreign tenant cannot contaminate the exact scoped key.
    await add(ids[4], unread, '3', 'a'.repeat(64), tenant, otherWorkspace)
    await add(ids[5], source, '3', 'b'.repeat(64)) // Wrong hash.
    await client.query('SET LOCAL ROLE sara_app')
    const role = await client.query('SELECT current_user AS role, app_is_platform_admin() AS platform')
    expect(role.rows).toEqual([{ role: 'sara_app', platform: false }])
    console.info('exact-mail SQL role', role.rows[0])
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      const result = await client.query(query.sql, [...query.parameters]); return { rows: result.rows }
    }, streamQuery: async function* () { throw new Error('unused') } }) as never
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
    try {
      const sources = [{ object_ref_id: source, source_version: '3', source_hash: 'a'.repeat(64) }]
      const rows = await db.selectFrom('atomic_unit').select('id').where('tenant_id', '=', tenant).where('workspace_key', '=', workspace)
        .where(exactMailUnitPredicate(sql.ref('atomic_unit.id'), sources, sql.ref('atomic_unit.tenant_id'), sql.ref('atomic_unit.workspace_key')))
        .orderBy('id').limit(1).execute()
      expect(rows).toEqual([{ id: ids[4] }])
      const none = await db.selectFrom('atomic_unit').select('id').where(exactMailUnitPredicate(sql.ref('atomic_unit.id'), [],
        sql.ref('atomic_unit.tenant_id'), sql.ref('atomic_unit.workspace_key'))).execute()
      expect(none).toEqual([])
    } finally { await client.query('ROLLBACK'); await db.destroy(); await client.end() }
  })
})

import * as atomicDisclosure from '../atomic-units/AtomicContextService'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { readExactMailContextScope } from '../atomic-units/ExactMailContextSource'
describe('current-turn executed mail authority SQL on isolated PostgreSQL', () => {
  it('binds completed cleared-active-run to its final and successful detail steps, and freshly fails closed on source drift or a newer turn', async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL }); await client.connect(); await client.query('BEGIN')
    const uuid = (i: number) => `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`
    const [tenant, user, thread, turn, run, session, message, final, mail, source, unit, subject, step] = Array.from({length: 13}, (_, i) => uuid(i+1))
    const receipt = { message_ref: 'email_message:'+mail, source_revision: 'source', content_revision: 'content', attachment_graph_revision: 'attachments' }
    const record = { ref: receipt.message_ref, message_id: mail, body_source: 'body_clean_text', body_preview: 'canonical body', attachments: [] }
    const result = { result: { records: [record], provenance: { source_refs: [record.ref] }, read_adapter_meta: { query_shape: 'email.message_detail', disclosure_receipt: receipt } } }
    await client.query(`CREATE TEMP TABLE chat_turn(id uuid, tenant_id uuid, thread_id uuid, requested_by_user_id uuid,
      active_run_id uuid, agent_session_id uuid, user_message_id uuid, final_message_id uuid, status text, cancel_requested_at timestamptz);
      CREATE TEMP TABLE chat_threads(id uuid, tenant_id uuid, last_agent_run_id uuid);
      CREATE TEMP TABLE chat_messages(id uuid, thread_id uuid, role text, created_at timestamptz, agent_session_run_id uuid);
      CREATE TEMP TABLE agent_session_run(id uuid, tenant_id uuid, session_id uuid, chat_turn_id uuid);
      CREATE TEMP TABLE agent_session_step(id uuid, tenant_id uuid, session_id uuid, run_id uuid, tool_key text,
        status text, result_status text, step_index int, normalized_input_json jsonb, result_json jsonb);
      CREATE TEMP TABLE object_ref(id uuid, tenant_id uuid, object_type text, object_id uuid);
      CREATE TEMP TABLE atomic_unit(id uuid, tenant_id uuid, workspace_key uuid, subject_object_ref_id uuid);
      CREATE TEMP TABLE atomic_unit_derivation_source(tenant_id uuid, workspace_key uuid, unit_id uuid, source_object_ref_id uuid, source_version text, source_hash bytea);
      CREATE TEMP TABLE atomic_unit_evidence(tenant_id uuid, workspace_key uuid, unit_id uuid, evidence_object_ref_id uuid, source_version text, source_hash bytea);
      GRANT SELECT ON chat_turn,chat_threads,chat_messages,agent_session_run,agent_session_step,object_ref,atomic_unit,atomic_unit_derivation_source,atomic_unit_evidence TO sara_app`)
    await client.query(`INSERT INTO chat_turn VALUES($1,$2,$3,$4,NULL,$5,$6,$7,'completed',NULL)`, [turn,tenant,thread,user,session,message,final])
    await client.query('INSERT INTO chat_threads VALUES($1,$2,$3)',[thread,tenant,run])
    await client.query("INSERT INTO chat_messages VALUES($1,$2,'user',now()-interval '1 minute',NULL),($3,$2,'assistant',now(),$4)",[message,thread,final,run])
    await client.query('INSERT INTO agent_session_run VALUES($1,$2,$3,$4)',[run,tenant,session,turn])
    await client.query("INSERT INTO agent_session_step VALUES($1,$2,$3,$4,'workspace_read','completed','success',1,$5,$6)",
      [step,tenant,session,run,JSON.stringify({domain:'email',read_mode:'detail',record_ref:record.ref}),JSON.stringify({tool_result:JSON.stringify(result)})])
    await client.query("INSERT INTO object_ref VALUES($1,$2,'email_message',$3)",[source,tenant,mail])
    await client.query("INSERT INTO atomic_unit VALUES($1,$2,'00000000-0000-0000-0000-000000000000',$3)",[unit,tenant,subject])
    await client.query("INSERT INTO atomic_unit_derivation_source VALUES($1,'00000000-0000-0000-0000-000000000000',$2,$3,'3',decode($4,'hex'))",[tenant,unit,source,'a'.repeat(64)])
    const gateway = vi.spyOn(EmailRetrievalGatewayService.prototype, 'readMessageDetailDisclosureSnapshot').mockResolvedValue(receipt)
    const fresh = vi.fn().mockResolvedValue({object_ref_id:source,source_version:'3',source_hash:'a'.repeat(64),policy_revision:'policy',policy_hash:'hash'})
    const owner = vi.spyOn(atomicDisclosure,'createAtomicContextSourceDisclosureSnapshotReader').mockReturnValue(fresh)
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      const r=await client.query(query.sql,[...query.parameters]);return {rows:r.rows}
    },streamQuery:async function*(){throw new Error('unused')} }) as never
    const db = new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
      createIntrospector:instance=>new PostgresIntrospector(instance),createQueryCompiler:()=>new PostgresQueryCompiler()}})
    const read = () => readExactMailContextScope(db,{tenantId:tenant,userId:user,threadId:thread,runId:run})
    try {
      await client.query('SET LOCAL ROLE sara_app')
      expect((await client.query('SELECT current_user AS role,app_is_platform_admin() AS platform')).rows).toEqual([{role:'sara_app',platform:false}])
      expect(await read()).toMatchObject({subject_ids:[subject],sources:[{object_ref_id:source,source_version:'3',source_hash:'a'.repeat(64)}]})
      expect(gateway).toHaveBeenCalledWith({tenantId:tenant,userId:user,messageRef:record.ref,issued:record})
      expect(fresh).toHaveBeenCalledWith({tenantId:tenant,userId:user,objectRefId:source})
      // These are the existing canonical authority owners, not duplicated policy heuristics.
      fresh.mockResolvedValueOnce(null); expect(await read()).toBeNull()
      gateway.mockResolvedValueOnce({...receipt,source_revision:'changed'}); expect(await read()).toBeNull()
      gateway.mockResolvedValueOnce(null); expect(await read()).toBeNull()
      await client.query('RESET ROLE')
      await client.query("UPDATE agent_session_step SET result_status='error'")
      await client.query('SET LOCAL ROLE sara_app'); expect(await read()).toBeNull()
      await client.query('RESET ROLE'); await client.query("UPDATE agent_session_step SET result_status='success'")
      await client.query("INSERT INTO chat_messages VALUES($1,$2,'user',now()+interval '1 minute',NULL)",[uuid(99),thread])
      await client.query('SET LOCAL ROLE sara_app'); expect(await read()).toBeNull()
    } finally { gateway.mockRestore(); owner.mockRestore(); await client.query('ROLLBACK'); await db.destroy(); await client.end() }
  })
})
