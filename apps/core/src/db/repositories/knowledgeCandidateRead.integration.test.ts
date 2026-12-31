import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, expect, it, vi } from 'vitest'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { SARA_OWNER_TENANT_ID as tenantId } from '../../config/ownerTenant'
import { rankQuestionUnits } from '../../services/chat/ChatQuestionContextPackage'
import { buildKnowledgeReadEpoch, publishKnowledgeReadEpoch, type KnowledgeReadScope } from '../../services/read-adapters/KnowledgeReadProjection'
import { developmentKnowledgeSearchMatches } from './atomicUnitKnowledge'
import { readKnowledgeRemainders, readRankedKnowledgePage } from './knowledgeCandidateRead'

const admin = createTestDb(), db = createTenantContextTestDb()
const userId = randomUUID()
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
afterAll(async () => { vi.unstubAllEnvs(); await Promise.all([db.destroy(), admin.destroy()]) })

it('installs only the scoped publisher on both fresh and upgraded Schema V1', async () => {
  const client = new pg.Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
  await client.connect()
  const catalog = `SELECT pg_get_functiondef(oid),proowner,proacl::text,proconfig FROM pg_proc
    WHERE pronamespace='public'::regnamespace AND proname='publish_knowledge_read_order'`
  try {
    await client.query('BEGIN')
    await client.query('CREATE TEMP TABLE fresh AS ' + catalog)
    await client.query('DROP FUNCTION public.publish_knowledge_read_order(uuid,bytea,text,bigint[],bigint,bigint,bigint,bigint,bigint)')
    await client.query(readFileSync(resolve(__dirname,'../../../../../database/migrations/V20261216220000__knowledge_read_order_publication.sql'),'utf8'))
    await client.query('RESET ROLE')
    const result = await client.query(`WITH upgraded AS (${catalog})
      SELECT count(*)::int AS differences FROM ((TABLE pg_temp.fresh EXCEPT ALL TABLE upgraded)
        UNION ALL (TABLE upgraded EXCEPT ALL TABLE pg_temp.fresh)) delta`)
    expect(result.rows).toEqual([{ differences: 0 }])
  } finally { await client.query('ROLLBACK'); await client.end() }
})

it('publishes the legacy version order once, replays its pages and fences foreign and revoked readers', async () => {
  vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', userId)
  await ensureTenant(admin, tenantId)
  const email = userId + '@example.test'
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST reader',${tenantId}::uuid,'admin')`.execute(admin)
  await sql`INSERT INTO public.user_roles(user_id,tenant_id,role) VALUES(${userId}::uuid,${tenantId}::uuid,'admin')`.execute(admin)
  const source = randomUUID()
  await sql`INSERT INTO public.object_ref(id,tenant_id,object_type,object_id,source_hash)
    VALUES(${source}::uuid,${tenantId}::uuid,'email',${source}::uuid,'TEST S4')`.execute(admin)
  const common = { tenantId, userId, sourceState: 'active' as const, model: { provider: 'test', model: 'test', dimensions: 3 } }
  const scope: KnowledgeReadScope = { ...common, mode: 'chat', receiver: 'test', threadId: randomUUID(), question: 'milsetone' }
  const shared = randomUUID()
  const units = ['milestone', 'milestone alpha-beta', 'milestone alpha', 'beta', 'unknown'].map((text, i) => ({
    id: i<2 ? shared : randomUUID(), version: String(i+1), label: 'test', text, kind: 'fact',
    authority: 'test', observed: new Date(2024,0,10-i).toISOString(),
  }))
  const admitted = units.map(u => ({
    candidate: { id: u.id, head_id: randomUUID(), head_version: Number(u.version) },
    record: { ref: 'atomic_unit:'+u.id, question_version: u.version, observed_at: u.observed,
      value: u.text, label_key: u.label, qualifiers: {} }, sources: [], status: 'active',
  }))
  await runWithDatabaseTenantContext(actor, async () => {
    const projection = await buildKnowledgeReadEpoch(db, scope)
    projection.admitted = admitted as typeof projection.admitted
    const epoch = await publishKnowledgeReadEpoch(db, projection)
    expect(epoch).toBeTruthy()
    for (const question of ['milsetone','alpha-beta','nonexistentword','milestone']) {
      const current = { ...scope, question }
      const selectors = { question, reference: 'beta' }
      const expected = rankQuestionUnits(question, units, selectors.reference)
      const first = await db.transaction().execute(trx => readRankedKnowledgePage(trx,current,selectors,undefined,{ size: 2 }))
      expect(first.counts).toMatchObject({ primary: expected.length, searched: units.length, withoutVector: units.length })
      expect(first.remaining).toBe(expected.length-first.rows.length)
      const rows = [...first.rows]
      let next = first.next
      while (next) {
        const position = next
        const page = await db.transaction().execute(trx => readRankedKnowledgePage(trx,current,selectors,position,{ size: 2 }))
        expect(await db.transaction().execute(trx => readRankedKnowledgePage(trx,current,selectors,position,{ size: 2 }))).toEqual(page)
        rows.push(...page.rows)
        next = page.next
      }
      expect(rows.map(r => [r.id,r.head_version])).toEqual(expected.map(u => [u.id,u.version]))
      await expect(db.transaction().execute(trx => readKnowledgeRemainders(trx,current,
        { question },first.position))).rejects.toThrow('KNOWLEDGE_POSITION_STALE')
    }
    const hook: KnowledgeReadScope = { ...common, mode: 'hook', role: 'planner' }
    const index = await buildKnowledgeReadEpoch(db,hook)
    const vectors = ["'alpha-beta':1 'alpha':2 'beta':3", "'alpha':16383 'beta':16383", "'milestone':2"]
    const fixtures = vectors.map((vector,i) => ({ id: randomUUID(), vector, i }))
    const documents = sql`SELECT id,vector::tsvector AS vector FROM jsonb_to_recordset(${JSON.stringify(fixtures)}::jsonb)
      doc(id uuid,vector text)`
    index.admitted = fixtures.map(({id,i}) => ({
      ...admitted[i], candidate: { ...admitted[i]!.candidate,id,development_subject_type: 'dev_file',
        development_subject_key: 'src/Example'+i+'.ts',development_subject_object_id: id },
      record: { ...admitted[i]!.record,ref:'atomic_unit:'+id },
    })) as typeof index.admitted
    for (const { id,vector } of fixtures) {
      const entries = await sql<{id:string; lexeme:string; positions:number[]; frequency:number; tags:string[]}>`
        SELECT ${id}::uuid AS id,lexeme,positions,cardinality(positions) AS frequency,
          ARRAY['start:'||left(lexeme,3)] AS tags FROM unnest(${vector}::tsvector)`.execute(admin)
      index.lexemes.set(id, entries.rows)
    }
    expect(await publishKnowledgeReadEpoch(db,index)).toBeTruthy()
    for (const question of ['alpha-beta','alpha','unknownword']) {
      const expected = await sql<{id:string}>`SELECT id FROM (${developmentKnowledgeSearchMatches(documents,question,true)}) ranked
        WHERE lexical_match ORDER BY lexical_score DESC,array_position(${fixtures.map(x=>x.id)}::uuid[],id)`.execute(admin)
      const result = await db.transaction().execute(trx => readRankedKnowledgePage(trx,hook,{ question },undefined,{size: 5}))
      expect(result.rows.map(r => r.id)).toEqual(expected.rows.map(r => r.id))
      expect(result.counts.primary).toBe(expected.rows.length)
    }
    for (const question of ['src/Example0.ts','src/example0.ts','src/Example0.tsx']) {
      const result = await db.transaction().execute(trx => readRankedKnowledgePage(trx,hook,{ question },undefined,{size: 5}))
      expect(result.rows.map(r => r.id)).toEqual(question==='src/Example0.ts' ? [fixtures[0]!.id] : [])
    }
    const client = new pg.Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    await client.connect()
    try {
      await client.query('BEGIN')
      const settings = { 'app.tenant_id':tenantId,'app.user_id':userId,'app.tenant_role':'admin',
        'app.knowledge_scope_hash':projection.digest,'app.knowledge_request_hash':'a'.repeat(64) }
      const attempt = async (override: Record<string,string> = {}) => {
        await client.query('SET LOCAL ROLE sara_app')
        for (const [k,v] of Object.entries({ ...settings,...override }))
          await client.query('SELECT set_config($1,$2,true)',[k,v])
        const result = await client.query(`SELECT public.publish_knowledge_read_order($1,decode(repeat('a',64),'hex'),
          'chat',ARRAY[0]::bigint[],1,0,0,5,5) AS allowed`,[epoch])
        const visible = await client.query('SELECT ordinal FROM public.knowledge_read_order_v1')
        await client.query('RESET ROLE')
        return [result.rows[0].allowed,visible.rows.length]
      }
      for (const overrides of [
        { 'app.tenant_id':'22222222-2222-4222-8222-222222222222' },{ 'app.user_id':randomUUID() },
        { 'app.tenant_role':'viewer' },{ 'app.knowledge_scope_hash':'b'.repeat(64) },
        { 'app.knowledge_request_hash':'c'.repeat(64) },
      ]) expect(await attempt(overrides)).toEqual([false,0])
      await client.query('SET LOCAL SESSION AUTHORIZATION sara_platform_admin')
      expect(await attempt()).toEqual([false,0])
      await client.query('RESET SESSION AUTHORIZATION')
      for (const [statement,param] of [
        ['DELETE FROM public.user_roles WHERE user_id=$1',userId],
        ['UPDATE public.user_profiles SET is_active=false WHERE user_id=$1',userId],
        ["UPDATE public.user_roles SET role='viewer' WHERE user_id=$1",userId],
        ['UPDATE public.object_ref SET no_ai_usage=true WHERE id=$1',source],
        ['UPDATE public.knowledge_delivery_revision SET source_revision=source_revision+1 WHERE tenant_id=$1',tenantId],
        ['UPDATE public.knowledge_delivery_revision SET index_revision=index_revision+1 WHERE tenant_id=$1',tenantId],
        ['UPDATE public.knowledge_delivery_revision SET policy_revision=policy_revision+1 WHERE tenant_id=$1',tenantId],
        ['UPDATE public.knowledge_read_epoch_v1 SET ready=false WHERE epoch=$1',epoch],
        ["UPDATE public.knowledge_read_epoch_v1 SET next_boundary=now()-interval '1 second' WHERE epoch=$1",epoch],
      ] as const) {
        await client.query('SAVEPOINT denial')
        await client.query(statement,[param])
        expect(await attempt(),statement).toEqual([false,0])
        await client.query('ROLLBACK TO SAVEPOINT denial')
      }
      expect(await attempt()).toEqual([true,1])
      expect(await attempt()).toEqual([false,1])
      await client.query("UPDATE public.knowledge_read_request_v1 SET complete=false WHERE epoch=$1",[epoch])
      expect(await attempt()).toEqual([false,0])
    } finally { await client.query('ROLLBACK'); await client.end() }
  })
})
