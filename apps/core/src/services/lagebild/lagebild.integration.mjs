import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const { Client } = createRequire(import.meta.url)('pg')
const url = new URL(process.env.SARA_TEST_ADMIN_DATABASE_URL ?? '')
assert.ok(['localhost','127.0.0.1'].includes(url.hostname))
assert.equal(url.port,'25432')
assert.match(url.pathname,/^\/sara_test_/)
const client = new Client({connectionString:url.toString()})
const alpha='11111111-1111-4111-8111-111111111111'
const beta='22222222-2222-4222-8222-222222222222'
const owner='cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const betaOwner='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
await client.connect()
try {
  await client.query('BEGIN')
  await client.query("SELECT set_config('app.is_platform_admin','true',true)")
  const catalog=await client.query(`SELECT pg_get_userbyid(relowner) AS owner,relrowsecurity,relforcerowsecurity
    FROM pg_class WHERE oid='public.lagebild_section'::regclass`)
  assert.deepEqual(catalog.rows[0],{owner:'sara_migration_admin',relrowsecurity:true,relforcerowsecurity:true})
  await client.query(`INSERT INTO public.lagebild_section(tenant_id,user_id,section,stale_since,state,as_of)
    SELECT $1,$2,section,NULL,'ready',now() FROM unnest(ARRAY['calendar','tasks','important_mail','weekly_priorities','completed']) section`,[alpha,owner])
  await client.query(`INSERT INTO public.lagebild_section(tenant_id,user_id,section,stale_since,state,as_of)
    VALUES($1,$2,'calendar',NULL,'ready',now()),($3,$4,'calendar',NULL,'ready',now())`,[alpha,other,beta,betaOwner])
  const account = (await client.query(`INSERT INTO public.integration_account(tenant_id,user_id,provider,account_label,provider_account_id)
    VALUES($1,$2,'google','Synthetic Lagebild','lagebild-fixture') RETURNING id`,[alpha,owner])).rows[0].id
  const event = (await client.query(`INSERT INTO public.calendar_event(tenant_id,user_id,source_provider,source_account_id,source_object_id,title,is_all_day,start_date,end_date)
    VALUES($1,$2,'google',$3,'lagebild-event','T2200 Lagebild',true,'2026-10-26','2026-10-26') RETURNING id`,[alpha,owner,account])).rows[0].id
  await client.query(`UPDATE public.lagebild_section SET stale_since=NULL WHERE tenant_id=$1 AND user_id=$2`,[alpha,owner])
  const before=(await client.query(`SELECT dirty_version FROM public.lagebild_section WHERE tenant_id=$1 AND user_id=$2 AND section='calendar'`,[alpha,owner])).rows[0]
  await client.query(`UPDATE public.calendar_event SET source_etag='new-provider-etag',ingested_at=now() WHERE id=$1`,[event])
  const unchanged=(await client.query(`SELECT stale_since,dirty_version FROM public.lagebild_section WHERE tenant_id=$1 AND user_id=$2 AND section='calendar'`,[alpha,owner])).rows[0]
  assert.equal(unchanged.stale_since,null)
  assert.equal(unchanged.dirty_version,before.dirty_version)
  // A claimed build sees revision A; a real calendar move arrives before it finishes.
  const claimedVersion=before.dirty_version
  await client.query(`UPDATE public.calendar_event SET start_date='2026-10-27',end_date='2026-10-27' WHERE id=$1`,[event])
  await client.query(`UPDATE public.lagebild_section SET as_of=now(),stale_since=CASE WHEN dirty_version<>$3 THEN stale_since ELSE NULL END
    WHERE tenant_id=$1 AND user_id=$2 AND section='calendar'`,[alpha,owner,claimedVersion])
  const dirty=await client.query(`SELECT user_id,section,stale_since FROM public.lagebild_section WHERE stale_since IS NOT NULL`)
  assert.deepEqual(dirty.rows.map(row=>[row.user_id,row.section]),[[owner,'calendar']])
  // Import-sized statements update a scope once, rather than once per source row.
  const cacheVersions=async()=>new Map((await client.query(
    'SELECT tenant_id,user_id,section,dirty_version FROM public.lagebild_section'
  )).rows.map(row=>[`${row.tenant_id}:${row.user_id}:${row.section}`,BigInt(row.dirty_version)]))
  const oneInvalidation=async(section,count,action,label,expected=1n)=>{
    const before=await cacheVersions()
    const result=await action()
    assert.equal(result.rowCount,count,label+' source rows')
    const after=await cacheVersions()
    for(const [key,version] of before) {
      const delta=key===`${alpha}:${owner}:${section}`?expected:0n
      assert.equal(after.get(key)-version,delta,label+' invalidation count for '+key)
    }
  }
  await oneInvalidation('important_mail',2500,()=>client.query(`
    INSERT INTO public.email_message(tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,direction,received_at)
    SELECT $1,$2,'google',$3,'lagebild-bulk-mail-'||i,'[SARA-Test] Bulk mail '||i,'inbound',now()
    FROM generate_series(1,2500) i`,[alpha,owner,account]),'2500 mail INSERT')
  await oneInvalidation('important_mail',2500,()=>client.query(`UPDATE public.email_message
    SET subject=subject||' changed'
    WHERE tenant_id=$1 AND source_account_id=$2 AND source_object_id LIKE 'lagebild-bulk-mail-%'`,[alpha,account]),'2500 mail UPDATE')
  await oneInvalidation('important_mail',2500,()=>client.query(`UPDATE public.email_message
    SET source_etag='bookkeeping-only'
    WHERE tenant_id=$1 AND source_account_id=$2 AND source_object_id LIKE 'lagebild-bulk-mail-%'`,[alpha,account]),'2500 mail unchanged meaning',0n)
  await oneInvalidation('important_mail',2500,()=>client.query(`DELETE FROM public.email_message
    WHERE tenant_id=$1 AND source_account_id=$2 AND source_object_id LIKE 'lagebild-bulk-mail-%'`,[alpha,account]),'2500 mail DELETE')
  await oneInvalidation('calendar',644,()=>client.query(`
    INSERT INTO public.calendar_event(tenant_id,user_id,source_provider,source_account_id,source_object_id,title,is_all_day,start_date,end_date)
    SELECT $1,$2,'google',$3,'lagebild-bulk-calendar-'||i,'T2200 bulk event '||i,true,'2026-10-28'::date,'2026-10-28'::date
    FROM generate_series(1,644) i`,[alpha,owner,account]),'644 calendar INSERT')
  await oneInvalidation('calendar',644,()=>client.query(`UPDATE public.calendar_event
    SET title=title||' moved',start_date=start_date+1,end_date=end_date+1
    WHERE source_account_id=$1 AND source_object_id LIKE 'lagebild-bulk-calendar-%'`,[account]),'644 calendar UPDATE')
  await oneInvalidation('calendar',644,()=>client.query(`UPDATE public.calendar_event
    SET source_etag='bookkeeping-only' WHERE source_account_id=$1 AND source_object_id LIKE 'lagebild-bulk-calendar-%'`,[account]),'644 calendar unchanged meaning',0n)
  await oneInvalidation('calendar',644,()=>client.query(`DELETE FROM public.calendar_event
    WHERE source_account_id=$1 AND source_object_id LIKE 'lagebild-bulk-calendar-%'`,[account]),'644 calendar DELETE')
  const triggerShape=(await client.query(`SELECT bool_and((tgtype & 1)=0) AS statement_only,
    bool_and(tgoldtable IS NOT NULL OR tgnewtable IS NOT NULL) AS transitions
    FROM pg_trigger WHERE tgname LIKE 'lagebild_%' AND NOT tgisinternal`)).rows[0]
  assert.deepEqual(triggerShape,{statement_only:true,transitions:true})
  await client.query('SET LOCAL ROLE sara_app')
  async function scope(tenant,user,role='user',admin='false') {
    await client.query(`SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true),
      set_config('app.tenant_role',$3,true),set_config('app.is_platform_admin',$4,true)`,[tenant,user,role,admin])
  }
  await scope(alpha,owner)
  assert.equal((await client.query('SELECT * FROM public.lagebild_section')).rowCount,5,'own sections allowed; other user and tenant denied')
  assert.equal((await client.query('UPDATE public.lagebild_section SET error_code=NULL WHERE user_id=$1',[other])).rowCount,0)
  await client.query('SAVEPOINT deny_other_user')
  await assert.rejects(client.query(`INSERT INTO public.lagebild_section(tenant_id,user_id,section) VALUES($1,$2,'tasks')`,[alpha,other]),/row-level security/)
  await client.query('ROLLBACK TO SAVEPOINT deny_other_user')
  await scope(beta,betaOwner)
  assert.equal((await client.query('SELECT * FROM public.lagebild_section')).rowCount,1,'other tenant gets only its own section')
  await scope('','','','false')
  assert.equal((await client.query('SELECT * FROM public.lagebild_section')).rowCount,0,'no context denied')
  await scope('','','platform_worker','true')
  assert.equal((await client.query('SELECT * FROM public.lagebild_section')).rowCount,7,'platform worker discovery allowed')
  await client.query('RESET ROLE')
  await client.query('COMMIT')
  // Exercise the actual production service with only the isolated URL and sara_app authority.
  await client.query("SELECT set_config('app.is_platform_admin','true',false)")
  const thread=(await client.query(`INSERT INTO public.email_thread(tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
    VALUES($1,$2,'google',$3,'lagebild-thread',now()) RETURNING id`,[alpha,owner,account])).rows[0].id
  const incoming=(await client.query(`INSERT INTO public.email_message(tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,subject,from_addr,from_email_norm,direction,received_at)
    VALUES($1,$2,$3,'google',$4,'lagebild-incoming','[SARA-Test] Lagebild reply', '{"email":"source@lagebild.example.test"}','source@lagebild.example.test','inbound',now()-interval '1 hour') RETURNING id`,[alpha,owner,thread,account])).rows[0].id
  await client.query(`INSERT INTO public.email_classification_correction(tenant_id,email_id,user_id,actor_user_id,field,action,value)
    VALUES($1,$2,$3,$3,'importance','correct','high')`,[alpha,incoming,owner])
  // A privileged source writer without an application tenant context must still commit.
  const laneD=(await client.query(`INSERT INTO public.email_lane_d_result(
    tenant_id,email_id,lane_version,config_version,config_hash,decision_status,importance_band)
    VALUES($1,$2,'lagebild-proof','fixture','fixture','complete','normal') RETURNING id`,[alpha,incoming])).rows[0].id
  const noContextBefore=await client.query(`SELECT dirty_version FROM public.lagebild_section
    WHERE tenant_id=$1 AND user_id=$2 AND section='important_mail'`,[alpha,owner])
  await client.query(`SELECT set_config('app.tenant_id','',false),set_config('app.user_id','',false),
    set_config('app.tenant_role','',false),set_config('app.is_platform_admin','false',false)`)
  assert.notEqual((await client.query('SELECT public.app_can_access_tenant($1) AS allowed',[alpha])).rows[0].allowed,true)
  assert.equal((await client.query(`UPDATE public.email_lane_d_result SET importance_band='high' WHERE id=$1`,[laneD])).rowCount,1,
    'source statement and autocommit succeed without app context')
  await client.query("SELECT set_config('app.is_platform_admin','true',false)")
  const noContextAfter=await client.query(`SELECT dirty_version FROM public.lagebild_section
    WHERE tenant_id=$1 AND user_id=$2 AND section='important_mail'`,[alpha,owner])
  assert.equal(noContextAfter.rows[0].dirty_version,noContextBefore.rows[0].dirty_version,'missing context skips invalidation')
  const draft=(await client.query(`INSERT INTO public.email_message(tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,subject,direction,sent_at,flags,raw)
    VALUES($1,$2,$3,'google',$4,'lagebild-draft','[SARA-Test] Reply','outbound',now()-interval '30 minutes',
      '{"isDraft":true,"draft":true,"labels":["DRAFT"]}','{"isDraft":true,"labelIds":["DRAFT"]}') RETURNING id`,[alpha,owner,thread,account])).rows[0].id
  const runtimeUrl=new URL(url)
  runtimeUrl.searchParams.set('options','-c role=sara_app')
  process.env.DATABASE_URL=runtimeUrl.toString()
  process.env.NODE_ENV='test'
  process.env.SARA_RUNTIME_ENVIRONMENT='dev'
  process.env.SARA_INTEGRATION_TESTS='1'
  const {getDatabase,closeDatabase}=await import('../../config/database.ts')
  const {runWithDatabaseTenantContext}=await import('../DatabaseTenantContext.ts')
  const {LagebildService}=await import('./LagebildService.ts')
  try {
    const service=new LagebildService(getDatabase())
    const worker={tenantId:null,userId:null,tenantRole:'platform_worker',isPlatformAdmin:true}
    const user={tenantId:alpha,userId:owner,tenantRole:'user',isPlatformAdmin:false}
    const request={tenantId:alpha,userId:owner}
    await runWithDatabaseTenantContext(worker,()=>service.build(request,'calendar'))
    await runWithDatabaseTenantContext(worker,()=>service.build(request,'important_mail'))
    const stored=await runWithDatabaseTenantContext(user,()=>service.read(request))
    const calendar=stored.sections.find(row=>row.section==='calendar')
    assert.equal(calendar.state,'ready')
    assert.deepEqual(calendar.data.test_items[0].days,['2026-10-27'])
    const mail=stored.sections.find(row=>row.section==='important_mail')
    assert.equal(mail.state,'ready')
    assert.equal(mail.data.collapsed_test_count,1,'a later draft is not a sent reply')
    assert.equal(mail.data.test_items[0].label,'wahrscheinlich offen')
    assert.equal(mail.data.items.length,0,'marked test mail stays collapsed')
    assert.deepEqual(await runWithDatabaseTenantContext(worker,()=>service.build(request,'important_mail')),{built:false},'same user/section cannot rebuild inside one minute')
    await client.query(`INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash) VALUES($1,'email_message',$2,'lagebild-proof')`,[alpha,incoming])
    await client.query(`UPDATE public.object_ref SET no_ai_usage=true WHERE tenant_id=$1 AND object_type='email_message' AND object_id=$2`,[alpha,incoming])
    const revoked=await runWithDatabaseTenantContext(user,()=>service.read(request))
    const revokedMail=revoked.sections.find(row=>row.section==='important_mail')
    assert.equal(revokedMail.state,'pending','revoked content becomes explicitly pending immediately')
    assert.equal(revokedMail.data,null,'no-AI revocation immediately removes cached content')
    assert.equal(revoked.sections.find(row=>row.section==='calendar').state,'ready','unrelated section untouched')
    await client.query(`UPDATE public.object_ref SET no_ai_usage=false WHERE tenant_id=$1 AND object_type='email_message' AND object_id=$2`,[alpha,incoming])
    await client.query(`INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash) VALUES($1,'calendar_event',$2,'lagebild-calendar-proof')`,[alpha,event])
    await client.query(`UPDATE public.object_ref SET deleted_at=now() WHERE tenant_id=$1 AND object_type='calendar_event' AND object_id=$2`,[alpha,event])
    const deleted=await runWithDatabaseTenantContext(user,()=>service.read(request))
    assert.equal(deleted.sections.find(row=>row.section==='calendar').data,null,'source deletion immediately removes cached calendar content')
    await client.query(`UPDATE public.email_message SET flags='{"isDraft":false,"draft":false,"labels":["SENT"]}',raw='{"isDraft":false,"labelIds":["SENT"]}'
      WHERE tenant_id=$1 AND id=$2`,[alpha,draft])
    await client.query(`UPDATE public.lagebild_section SET last_started_at=now()-interval '2 minutes' WHERE tenant_id=$1 AND user_id=$2 AND section='important_mail'`,[alpha,owner])
    await runWithDatabaseTenantContext(worker,()=>service.build(request,'important_mail'))
    const replied=await runWithDatabaseTenantContext(user,()=>service.read(request))
    assert.equal(replied.sections.find(row=>row.section==='important_mail').data.collapsed_test_count,0,'a later real sent reply removes the probable-open message')
    await assert.rejects(runWithDatabaseTenantContext({...user,userId:other},()=>service.read(request)),/LAGEBILD_USER_CONTEXT_REQUIRED/)
  } finally { await closeDatabase() }
  console.log('Lagebild migration: statement transitions; 2500-mail/644-calendar INSERT/UPDATE/DELETE each invalidate once per scope; unchanged meaning invalidates zero; no-context source autocommit succeeds; public service/RLS/privacy and build fence passed')
} finally {
  await client.query('ROLLBACK').catch(()=>{})
  await client.end()
}
