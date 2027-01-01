import {describe,it,expect,afterAll} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresDialect,PostgresIntrospector,PostgresQueryCompiler,sql,type CompiledQuery} from 'kysely'
import pg from 'pg'
import type {Database} from '../../config/database'
import {SystemCService,systemCSchedule,systemCScheduledDue,systemCNextScheduledAt,systemCDirtyPace} from './SystemCService'
import {runWithDatabaseTenantContext} from '../DatabaseTenantContext'
import {randomUUID} from 'node:crypto'
import {resolveSystemCFeedbackTarget} from './SystemCFeedback'
import {revalidateSystemC} from './SystemCResolve'
import {buildSystemCInput,SystemCInputBuilder,type SystemCInput} from './SystemCInput'
import {SYSTEM_C_SETTINGS_KEY} from './SystemCSettings'
import type {TodayBriefPage} from '@sara/contracts'
const clock=()=>new Date('2026-11-10T06:45:00Z')
const routine={timezone:'Europe/Vienna',working_hours:{days:[1,2,3,4,5],from:'08:00',to:'18:00'},holidays:{regions:[]}}
const schedule={enabled:true,morning_lead_minutes:15,interval_minutes:120,hourly:true,extra_times:[],max_runs_per_day:16,daily_limit_usd:5,debounce_minutes:5,min_interval_minutes:10}
describe('System C cadence',()=>{
 it.each([
  ['2026-11-19T05:17:00Z',2,46],['2026-11-19T11:00:00Z',12,55],
  ['2026-11-19T21:40:00Z',23,20],['2026-11-19T15:10:00Z',24,410],
  ['2026-11-19T21:59:00Z',0,10],
 ])('paces dirty runs at %s with %i used runs', (at,used,expected)=>{
  const s=systemCSchedule({schedule:{...schedule,max_runs_per_day:24}})
  expect(systemCDirtyPace(new Date(at),new Date('2026-11-19T22:00:00Z'),used,s)).toBe(expected)
 })
 it.each([
  ['2026-11-19T05:14:00Z',2,432_382,216_191,92],
  ['2026-11-19T14:44:00Z',9,1_994_884,221_654,109],
 ])('paces dirty runs at %s with %i used runs and %i used tokens', (at,usedRuns,usedTokens,meanRunTokens,expected)=>{
  const s=systemCSchedule({schedule:{...schedule,max_runs_per_day:24,max_tokens_per_day:3_000_000}})
  expect(systemCDirtyPace(new Date(at),new Date('2026-11-19T22:00:00Z'),usedRuns,s,usedTokens,meanRunTokens)).toBe(expected)
 })
 it.each([
  ['Europe/Vienna','2026-11-17T22:00:00Z','2026-11-17T23:00:00Z','2026-11-18T04:00:00Z'],
  ['Europe/Vienna','2026-07-17T21:00:00Z','2026-07-17T22:00:00Z','2026-07-18T03:00:00Z'],
  ['Europe/London','2026-11-17T22:00:00Z','2026-11-18T00:00:00Z','2026-11-18T04:00:00Z'],
 ])('admits one rollover outside the window in %s', (timezone,last,midnight,later)=>{
  const profile={...routine,timezone},s=systemCSchedule({schedule})
  expect(systemCScheduledDue(new Date(Date.parse(midnight)-1),last,profile,s)).toBe(false)
  expect(systemCScheduledDue(new Date(midnight),last,profile,s)).toBe(true)
  expect(systemCNextScheduledAt(new Date(Date.parse(midnight)-1),last,profile,s)).toBe(new Date(midnight).toISOString())
  expect(systemCScheduledDue(new Date(later),midnight,profile,s)).toBe(false)
  expect(systemCScheduledDue(new Date(midnight),last,profile,{...s,enabled:false})).toBe(false)
  expect(systemCNextScheduledAt(new Date(later),midnight,profile,s)).toBe(
   new Date(timezone==='Europe/Vienna'&&midnight.includes('-07-')?'2026-07-18T04:00:00Z':'2026-11-18T05:00:00Z').toISOString())
 })
 it('does not retain prose bound to an older business state at the same source identity',()=>{
  const input=(status:string)=>({packet:{sources:[{source:1,kind:'Offene Aufgabe',title:'TEST Aufgabe'}],knowledge:[]},
   handle_map:{1:{kind:'Offene Aufgabe',ref:'task:same',source_refs:[],title:'TEST Aufgabe',original:{status}}}} as unknown as SystemCInput)
  const editorial={greeting:{text:'',source_refs:[]},matters:[{source_refs:[1],items:[{source_ref:1,role:null}]}],history:[],calendar_judgments:[]} as any
  const result=revalidateSystemC(input('open'),input('done'),editorial)
  expect(result.mattersDropped).toBe(1);expect(result.editorial.matters).toEqual([])
 })
 it('keeps the morning slot and work window with a configurable relative interval or morning-only schedule',()=>{
  const s=systemCSchedule({schedule})
  expect(systemCScheduledDue(clock(),null,routine,systemCSchedule({schedule:{...schedule,enabled:false}}))).toBe(false)
  expect(systemCSchedule({}).enabled).toBe(false)
  expect(systemCScheduledDue(clock(),null,routine,s)).toBe(true)
  expect(systemCScheduledDue(new Date('2026-11-10T06:44:00Z'),null,routine,s)).toBe(false)
  expect(systemCScheduledDue(new Date('2026-11-10T08:00:00Z'),clock().toISOString(),routine,s)).toBe(false)
  expect(systemCScheduledDue(new Date('2026-11-10T08:45:00Z'),clock().toISOString(),routine,s)).toBe(true)
  expect(systemCScheduledDue(new Date('2026-11-10T20:00:00Z'),clock().toISOString(),routine,s)).toBe(false)
  expect(systemCScheduledDue(new Date('2026-11-10T08:45:00Z'),clock().toISOString(),routine,{...s,interval_minutes:0})).toBe(false)
  expect(()=>systemCSchedule({schedule:{interval_minutes:1.5}})).toThrow('SYSTEM_C_SCHEDULE_INVALID')
 })
 it.each(['2026-11-10T08:55:00Z','2026-11-10T12:23:00Z'])('resets the two-hour cadence after an event at %s, ignoring the old grid',event=>{
  const s=systemCSchedule({schedule:{...schedule,hourly:true,extra_times:['10:00','14:00']}})
  const start=Date.parse(event),next=start+120*60000
  expect(systemCScheduledDue(new Date(start+5*60000),event,routine,s)).toBe(false)
  expect(systemCScheduledDue(new Date(next-1),event,routine,s)).toBe(false)
  expect(systemCScheduledDue(new Date(next),event,routine,s)).toBe(true)
  expect(systemCScheduledDue(new Date(next+2*60000),event,routine,s)).toBe(true)
 })
})
describe('System C usage',()=>{
 const scope={tenantId:randomUUID(),userId:randomUUID()}
 const attemptId=randomUUID(),otherAttemptId=randomUUID()
 const component=(amountMicros:string|null,currency='USD',unknownEvents=0)=>({
  attempt_id:attemptId,currency,effective_amount_micros:amountMicros,effective_quality:'reconciled',unknown_event_count:unknownEvents,
 })
 const priced=[component('23'),component('21971'),component('55087')]
 it.each([
  {label:'three known components of one attempt',attemptIds:[attemptId],costs:priced,expected:0.077081},
  {label:'a known zero',attemptIds:[attemptId],costs:[component('0')],expected:0},
  {label:'an uncovered attempt despite equal row counts',attemptIds:[attemptId,otherAttemptId],costs:priced.slice(0,2),expected:null},
  {label:'an unknown amount',attemptIds:[attemptId],costs:[...priced,component(null)],expected:null},
  {label:'an unresolved event',attemptIds:[attemptId],costs:[...priced,component('0','USD',1)],expected:null},
  {label:'a non-USD component',attemptIds:[attemptId],costs:[...priced,component('1','EUR')],expected:null},
 ])('reports cost for $label',async({attemptIds,costs,expected})=>{
  const trace=randomUUID()
  const queryRows=(query:CompiledQuery):unknown[]=>{
   if(query.sql.includes('ai_usage_cost_projection_v1')){
    expect(query.parameters).toEqual([scope.tenantId,...attemptIds])
    return costs
   }
   expect(query.sql).toContain('public.ai_provider_attempt')
   expect(query.parameters).toEqual([scope.tenantId,scope.userId,trace])
   return attemptIds.map(id=>({id}))
  }
  const driver=new DummyDriver()
  driver.acquireConnection=async()=>({
   executeQuery:async <Row>(query:CompiledQuery)=>({rows:queryRows(query) as Row[]}),
   streamQuery:async function*(){},
  })
  const usageDb=new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
   createIntrospector:instance=>new PostgresIntrospector(instance),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  try{
   expect(await new SystemCService(usageDb)['usage'](scope,trace)).toMatchObject({attempts:attemptIds.length,cost_usd:expected})
  }finally{
   await usageDb.destroy()
  }
 })
})
const url=process.env.TEST_DATABASE_URL
const pool=url?new pg.Pool({connectionString:url,max:1}):null
const db=pool?new Kysely<any>({dialect:new PostgresDialect({pool})}):null
afterAll(async()=>{await db?.destroy()})
async function fixture(test:(f:any)=>Promise<void>){
 if(!db||!url)throw new Error('Isolated database required')
 const target=new URL(url);expect(target.port).toBe('25432');expect(target.pathname).toMatch(/^\/sara_test_/)
 const scope={tenantId:'11111111-1111-4111-8111-111111111111',userId:randomUUID()}
 await db.transaction().execute(async trx=>{
  await sql`SET LOCAL statement_timeout='30s'`.execute(trx)
  await sql`INSERT INTO auth.users(id,email) VALUES(${scope.userId}::uuid,${`${scope.userId}@example.test`})`.execute(trx)
  await sql`INSERT INTO public.user_roles(tenant_id,user_id,role) VALUES(${scope.tenantId}::uuid,${scope.userId}::uuid,'admin')`.execute(trx)
  await sql`SET LOCAL ROLE sara_app`.execute(trx)
  await sql`SELECT set_config('app.tenant_id',${scope.tenantId},true),set_config('app.user_id',${scope.userId},true),set_config('app.is_platform_admin','false',true)`.execute(trx)
  let now=clock(),revision='one',modelCalls=0
  await sql`INSERT INTO public.lagebild_section(tenant_id,user_id,section,payload,as_of,state) VALUES(${scope.tenantId}::uuid,${scope.userId}::uuid,'today',${JSON.stringify({today:{page:{items:[]}},system_c_request:{trigger:'on_demand',requested_at:now.toISOString()}})}::jsonb,${now},'ready')`.execute(trx)
  const input=async():Promise<SystemCInput>=>{
   const row=(await sql<{dirty_version:string}>`SELECT dirty_version FROM public.lagebild_section WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today'`.execute(trx)).rows[0]
   return {today_dirty_version:String(row.dirty_version),packet:{date:'2026-11-10',snapshot_at:now.toISOString(),time_zone:'Europe/Vienna',owner_importance_text:'',feedback:[],sources:[{source:1,kind:'Today-Info',title:'Anmeldung prüfen',at:null,summary:'Die vorbereiteten Unterlagen sind verfügbar.'}],knowledge:[],conflict_candidates:[],limitations:[]},input_hash:revision,handle_map:{1:{ref:'notification:one',href:'/notifications',kind:'Today-Info',title:'Anmeldung prüfen',at:null,source_refs:[],original:{}}},test_count:0,omitted_count:0,estimated_tokens:100,token_counting_strategy:'conservative_estimate',over_budget:false}
  }
  const content={greeting:{text:'Guten Morgen, Alex. Deine Unterlagen für die Anmeldung sind vorbereitet. Du kannst die aktuelle Übersicht in Ruhe prüfen. 🙂',source_refs:[1]},calendar_judgments:[],history:[],matters:[{matter_key:'registration',section:'important',title:'Anmeldung prüfen',summary:'Die Unterlagen liegen bereit und die Anmeldung ist noch offen. Die aktuelle Übersicht enthält die nächsten Schritte.',why_shown:'Die Anmeldung steht für diese Woche an.',expected_action:'review',action_text:'Prüfe die vorbereiteten Unterlagen.',deadline:null,urgency:'normal',importance:'normal',source_refs:[1],items:[{source_ref:1,role:null}],options:[]}]}
  let model:any=async()=>({final_text:JSON.stringify(content),stop_reason:'final'})
  const defaultModel=model
  const hooks:any={now:()=>now,load:()=>0,profile:async()=>({profile:{is_enabled:true,provider:'tokenplan',model:'tokenplan/deepseek-v4.1-flash-1017',runtime_flags:{schedule},thinking_enabled:true,reasoning_effort:'medium',thinking_config:{},max_tokens:393216}}),routine:async()=>routine,input,prefix:async()=>'',model:Object.assign(async(...args:any[])=>{modelCalls++;return model(...args)},{original:defaultModel}),usage:async()=>({attempts:1,tokens:{input:10,output:10,cache:7,fresh:13,total:20},cost_usd:0.01}),dayCost:async()=>({cost:0,unknown:0})}
  const service=new SystemCService(trx as any,hooks)
  await runWithDatabaseTenantContext(scope,()=>test({scope,trx,service,hooks,setNow:(d:Date)=>{now=d},advance:(ms:number)=>{now=new Date(now.getTime()+ms)},changeInput:()=>{revision+='changed'},setModel:(fn:any)=>{model=fn},modelCalls:()=>modelCalls}))
  // Isolated dummy data only; each fixture is retained only until the managed database is discarded.
 })
}

// Two matters, one of which rests on a stored mail that changes after the model has answered.
describe.skipIf(!url)('System C publication over a stored mail',()=>{
 it.each(['during the model call','after admission'].flatMap(when=>([
  ['sign-in failed','own','kept'],['paused','own','kept'],['revoked','own','kept'],
  ['mail deleted','own','removed'],['marked NoAI','own','removed'],['archive removed','own','removed'],['account deleted','own','removed'],
  ['share withdrawn','shared','removed'],['shared account failed','shared','removed'],
 ] as const).map(row=>[...row,when] as const)))('%s (%s mailbox): %s, %s',async(change,owner,expected,when)=>fixture(async f=>{
  const {tenantId,userId}=f.scope
  const {mailId,accountId}=await storedMail(f,owner==='own'?userId:randomUUID(),'active')
  const apply=async()=>{
   await sql`RESET ROLE`.execute(f.trx)
   if(change==='mail deleted')await sql`UPDATE public.email_message SET deleted_at=now() WHERE id=${mailId}::uuid`.execute(f.trx)
   else if(change==='marked NoAI')await sql`INSERT INTO public.object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
     VALUES(${tenantId}::uuid,'email_message',${mailId}::uuid,${mailId},true)
     ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`.execute(f.trx)
   else if(change==='archive removed')await sql`UPDATE public.integration_account SET capabilities='{"mail_archive":{}}'::jsonb WHERE id=${accountId}::uuid`.execute(f.trx)
   else if(change==='account deleted')await sql`UPDATE public.integration_account SET deleted_at=now() WHERE id=${accountId}::uuid`.execute(f.trx)
   else if(change==='share withdrawn')await sql`DELETE FROM public.tenant_settings WHERE tenant_id=${tenantId}::uuid AND key='mailbox_read_grants'`.execute(f.trx)
   else await sql`UPDATE public.integration_account SET status=${change==='paused'?'paused':change==='revoked'?'revoked':'error'} WHERE id=${accountId}::uuid`.execute(f.trx)
   await sql`SET LOCAL ROLE sara_app`.execute(f.trx)
  }
  const capture=f.hooks.input
  f.hooks.input=async(...args:any[])=>{
   const input:SystemCInput=await capture(...args)
   input.handle_map[1]={...input.handle_map[1]!,ref:'email_message:'+mailId,source_refs:['email_message:'+mailId]}
   input.handle_map[2]={...input.handle_map[1]!,ref:'notification:two',source_refs:[],title:'Raum buchen'}
   input.packet.sources.push({source:2,kind:'Today-Info',title:'Raum buchen',at:null,summary:'Der Raum ist noch nicht gebucht.'})
   return input
  }
  const answer=f.hooks.model
  f.setModel(async()=>{
   const result=JSON.parse((await answer.original()).final_text)
   result.greeting.source_refs=[2]
   result.matters.push({...result.matters[0],matter_key:'room',title:'Raum buchen',summary:'Der Raum ist noch nicht gebucht.',source_refs:[2],items:[{source_ref:2,role:null}]})
   if(when==='during the model call')await apply()
   return {final_text:JSON.stringify(result),stop_reason:'final'}
  })
  if(when==='after admission'){
   const admit=f.service['publicationSources'].bind(f.service)
   let applied=false
   f.service['publicationSources']=async(...args:any[])=>{
    const admitted=await admit(...args)
    if(!applied){applied=true;await apply()}
    return admitted
   }
  }
  let run=await f.service.run(f.scope)
  if(change==='marked NoAI'){
   // A privacy change makes the database clear the saved page. It is rebuilt, then the stored answer is published.
   expect(run.state).toBe('deferred')
   await sql`UPDATE public.lagebild_section SET state='ready',as_of=${clock()},payload=coalesce(payload,'{}'::jsonb)||'{"today":{"page":{"items":[]}}}'::jsonb
     WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND section='today'`.execute(f.trx)
   run=await f.service.republish(f.scope,run.id)
  }
  expect(run.state,JSON.stringify(run.limitations)).toBe('ok')
  const layer=(await sql<any>`SELECT payload->'system_c' AS layer FROM public.lagebild_section
    WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND section='today'`.execute(f.trx)).rows[0].layer
  expect(layer.sections.important.matters.map((row:any)=>row.matter_key).sort()).toEqual(expected==='kept'?['registration','room']:['room'])
  expect(layer.withdrawn_sources?.length??0).toBe(expected==='kept'?0:1)
  if(expected==='removed')expect(JSON.stringify(layer.sections)).not.toContain(mailId)
  expect(f.modelCalls()).toBe(1)
 }))
})

async function storedMail(f:any,holder:string,status:string){
 const {tenantId,userId}=f.scope,accountId=randomUUID(),mailId=randomUUID()
 await sql`RESET ROLE`.execute(f.trx)
 if(holder!==userId)await sql`INSERT INTO auth.users(id,email) VALUES(${holder}::uuid,${`${holder}@example.test`})`.execute(f.trx)
 for(const id of new Set([userId,holder]))await sql`INSERT INTO public.user_profiles(id,user_id,email,tenant_id)
   VALUES(${id}::uuid,${id}::uuid,${`${id}@example.test`},${tenantId}::uuid) ON CONFLICT DO NOTHING`.execute(f.trx)
 await sql`INSERT INTO public.integration_account(id,tenant_id,user_id,provider,provider_account_id,account_email,account_label,status)
   VALUES(${accountId}::uuid,${tenantId}::uuid,${holder}::uuid,'imap',${accountId},'box@example.test','Box',${status})`.execute(f.trx)
 await sql`INSERT INTO public.email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject)
   VALUES(${mailId}::uuid,${tenantId}::uuid,${holder}::uuid,'imap',${accountId}::uuid,${mailId},'Anmeldung')`.execute(f.trx)
 if(holder!==userId)await sql`INSERT INTO public.tenant_settings(tenant_id,key,value)
   VALUES(${tenantId}::uuid,'mailbox_read_grants',${JSON.stringify({owners:{[holder]:[userId]}})}::jsonb)
   ON CONFLICT (tenant_id,key) DO UPDATE SET value=EXCLUDED.value`.execute(f.trx)
 await sql`SET LOCAL ROLE sara_app`.execute(f.trx)
 return {accountId,mailId}
}

async function tokenAttempt(f:any,attempt:{at:Date; trace?:string; maxOutput?:number; outcome?:'succeeded'|'failed'|'timed_out'; http?:number; total?:number}){
 const id=randomUUID()
 await sql`INSERT INTO public.ai_provider_attempt(id,idempotency_key,tenant_id,actor_kind,actor_user_id,logical_request_id,trace_id,workload,runtime_key,lane,
   provider,resolved_provider,requested_model,resolved_model,protocol,endpoint_fingerprint,request_max_output_tokens,started_at)
  VALUES(${id}::uuid,${id},${f.scope.tenantId}::uuid,'user',${f.scope.userId}::uuid,${id},${attempt.trace??null},'today.system_c','today.system_c','today',
   'tokenplan','tokenplan','test-model','test-model','test-protocol',${'a'.repeat(64)},${attempt.maxOutput??null},${attempt.at})`.execute(f.trx)
 if(attempt.outcome)await sql`INSERT INTO public.ai_provider_attempt_outcome(attempt_id,tenant_id,terminal_status,ended_at,latency_ms,http_status,total_tokens,usage_parser_version)
  VALUES(${id}::uuid,${f.scope.tenantId}::uuid,${attempt.outcome},${attempt.at},0,${attempt.http??null},${attempt.total??null},'test')`.execute(f.trx)
}

describe.skipIf(!url)('System C orchestration on isolated Schema V1',()=>{
 it('publishes once, skips unchanged input and records real-shaped cache/cost metadata',async()=>fixture(async f=>{
  const first=await f.service.run(f.scope);expect(first.state).toBe('ok');expect(first.tokens).toMatchObject({cache:7,fresh:13,total:20})
  const row=(await sql<any>`SELECT payload FROM public.lagebild_section WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0]
  expect(row.payload.system_c.sections.important.matters).toHaveLength(1)
  const target=await resolveSystemCFeedbackTarget(f.trx as any,f.scope,first.id,'registration')
  expect(target.section_before).toBe('important');expect(target.source_refs).toHaveLength(1)
  expect(row.payload.system_c.sections.important.matters[0].editorial_run_id).toBe(first.id)
  f.advance(601000);await f.service.request(f.scope,'on_demand')
  const second=await f.service.run(f.scope);expect(second.state).toBe('unchanged');expect(f.modelCalls()).toBe(1)
 }))
 it.each([
  {trigger:'dirty',change:'diagnostics',calls:0},
  {trigger:'dirty',change:'source',calls:1},
  {trigger:'dirty',change:'knowledge',calls:1},
  {trigger:'dirty',change:'owner prompt',calls:1},
  {trigger:'dirty',change:'legacy layer',calls:1},
  {trigger:'schedule',change:'diagnostics',calls:1},
  {trigger:'on_demand',change:'diagnostics',calls:1},
 ] as const)('checks the content fingerprint for $trigger with changed $change',async ({trigger,change,calls})=>fixture(async f=>{
  const {tenantId,userId}=f.scope
  const page:TodayBriefPage={greeting:{name:'Alex',part:'morning'},summary:[],day:{dateLabel:'',now:0,from:0,to:1440,events:[],nextDays:[]},
   items:[],atHand:{resume:{title:'',summary:'',prepared:'',stamp:''},recent:[],tasks:{total:0,items:[]},priorities:[]},
   learned:[],work:[],evening:{summary:'',groups:[],tomorrow:[]},visiblePerSection:5}
  const readInput=f.hooks.input
  const diagnostics='Fixture coverage changed since publication.'
  let afterPublish=false
  f.hooks.input=async(_scope:unknown,now:Date,zone:string)=>{
   const {today_dirty_version}=await readInput()
   const input=buildSystemCInput({page,date:'2026-11-10',time_zone:zone,snapshot_at:now.toISOString(),isTest:()=>false,
    limitations:afterPublish?[diagnostics]:[],
    additional_sources:[{kind:'Today-Info',row:{ref:'notification:one',href:'/notifications',title:'Anmeldung prüfen',
     summary:afterPublish&&change==='source'?'Die Unterlagen liegen jetzt vollständig vor.':'Die vorbereiteten Unterlagen sind verfügbar.'}}],
    knowledge:[{ref:'au:registration',label:'Anmeldeunterlagen',value:afterPublish&&change==='knowledge'?'Vollständig':'Verfügbar'}]})
   return {...input,today_dirty_version}
  }
  const first=await f.service.run(f.scope)
  expect(first).toMatchObject({state:'ok',model_requested:true})
  const before=(await sql<{hash:string}>`SELECT payload#>>'{system_c,content_hash}' AS hash
   FROM public.lagebild_section WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND section='today'`.execute(f.trx)).rows[0]
  expect(before.hash).toMatch(/^[a-f0-9]{64}$/)

  afterPublish=true
  f.advance((trigger==='schedule'?120:90)*60000)
  await sql`UPDATE public.lagebild_section SET dirty_version=dirty_version+1
   WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND section='today'`.execute(f.trx)
  if(change==='legacy layer')await sql`UPDATE public.lagebild_section SET payload=payload#-'{system_c,content_hash}'
   WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND section='today'`.execute(f.trx)
  if(change==='owner prompt')await sql`INSERT INTO public.user_settings(tenant_id,user_id,key,value)
   VALUES(${tenantId}::uuid,${userId}::uuid,${SYSTEM_C_SETTINGS_KEY},'{"system_prompt":"Lead with the most urgent deadline."}'::jsonb)`.execute(f.trx)
  if(trigger==='on_demand')await f.service.request(f.scope,'on_demand')
  if(trigger==='dirty'&&calls){
   const pending=await f.service.run(f.scope)
   expect(pending).toMatchObject({trigger,state:'deferred'})
   expect(pending.limitations).toContain('DEBOUNCED')
   expect(f.modelCalls()).toBe(1)
   f.advance(5*60000)
  }
  const second=await f.service.run(f.scope)
  expect(f.modelCalls()).toBe(1+calls)
  expect(second).toMatchObject({trigger,state:calls?'ok':'unchanged',model_requested:calls>0})
  expect(second.input_hash).not.toBe(first.input_hash)
  const stored=(await sql<{state:string;limitations:string[]}>`SELECT run->>'state' AS state, run->'limitations' AS limitations
   FROM public.today_system_c_run WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND id=${second.id}::uuid`.execute(f.trx)).rows[0]
  expect(stored.state).toBe(second.state)
  expect(stored.limitations).toContain(diagnostics)
  if(calls){
   // The stored input of the run before gives the numbers: known entries keep theirs.
   const handles=(await sql<{id:string;handles:unknown;kept:string}>`SELECT id,input_snapshot->>'stable_handles' AS kept,
     (SELECT jsonb_object_agg(entry.value->>'ref',entry.key) FROM jsonb_each(input_snapshot->'handle_map') entry) AS handles
    FROM public.today_system_c_run WHERE id=ANY(${[first.id,second.id]}::uuid[]) AND input_snapshot IS NOT NULL`.execute(f.trx)).rows
   for(const row of handles)expect(row).toMatchObject({kept:'true',handles:{'notification:one':'1','au:registration':'2'}})
   expect(await new SystemCInputBuilder(f.trx).knownHandles(f.scope,'0'.repeat(64))).toMatchObject({additions:[],entries:expect.arrayContaining([{handle:1,kind:'Today-Info',ref:'notification:one'}])})
  }
  if(calls===0)expect(stored.limitations).toContain(`UNCHANGED_INPUT: ${before.hash}`)
  else expect(stored.limitations.some(note=>note.startsWith('UNCHANGED_INPUT:'))).toBe(false)
 }))
 it('keeps cadence disabled until enabled while allowing an explicit on-demand run',async()=>fixture(async f=>{
  const original=await f.hooks.profile(f.scope);f.hooks.profile=async()=>({...original,profile:{...original.profile,runtime_flags:{schedule:{...schedule,enabled:false}}}})
  await sql`UPDATE public.lagebild_section SET payload=payload-'system_c_request' WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
  expect(await f.service.run(f.scope)).toBeNull();expect(f.modelCalls()).toBe(0)
  await f.service.request(f.scope,'on_demand');expect((await f.service.run(f.scope)).state).toBe('ok');expect(f.modelCalls()).toBe(1)
 }))
 it('does not queue an open and preserves explicit on-demand intent when a page opens',async()=>fixture(async f=>{
  await sql`UPDATE public.lagebild_section SET payload=payload-'system_c_request' WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
  expect(await f.service.request(f.scope,'open')).toEqual({queued:false})
  expect(await f.service.request(f.scope,'on_demand')).toEqual({queued:true})
  expect(await f.service.request(f.scope,'open')).toEqual({queued:false})
  const row=(await sql<any>`SELECT payload->'system_c_request' request FROM public.lagebild_section WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0]
  expect(row.request.trigger).toBe('on_demand')
  expect((await f.service.run(f.scope)).state).toBe('ok');expect(f.modelCalls()).toBe(1)
 }))
 it('holds one running owner claim for two triggers',async()=>fixture(async f=>{
  let entered!:()=>void,release!:()=>void
  const ready=new Promise<void>(r=>{entered=r}),wait=new Promise<void>(r=>{release=r})
  f.setModel(async()=>{entered();await wait;return {final_text:'{}',stop_reason:'length'}})
  const first=f.service.run(f.scope);await ready
  try{
   const second=await f.service.run(f.scope)
   expect(second).toMatchObject({state:'unchanged',limitations:[expect.stringMatching(/^RUN_IN_PROGRESS: /)]})
   expect(f.modelCalls()).toBe(1)
  }finally{release();expect((await first).state).toBe('failed')}
 }))
 it('builds one packet when two admitted runs contend for the same owner claim',async()=>fixture(async f=>{
  const {tenantId,userId}=f.scope
  const readInput=f.hooks.input
  let admissions=0,builds=0,releaseAdmission!:()=>void,releaseInput!:()=>void
  const bothAdmitted=new Promise<void>(resolve=>{releaseAdmission=resolve})
  const finishInput=new Promise<void>(resolve=>{releaseInput=resolve})
  f.hooks.dayCost=async()=>{
   if(++admissions===2)releaseAdmission()
   await bothAdmitted
   return {cost:0,unknown:0}
  }
  f.hooks.input=async()=>{
   builds++
   if(builds===1)await finishInput
   return {...await readInput(),over_budget:true}
  }
  const runs=[f.service.run(f.scope),f.service.run(f.scope)]
  try{
   const skipped=await Promise.race(runs)
   const rows=(await sql<{id:string;snapshot_run_id:string|null;state:string;limitations:string[]}>`SELECT id,snapshot_run_id,
     run->>'state' AS state,run->'limitations' AS limitations FROM public.today_system_c_run
     WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`.execute(f.trx)).rows
   const active=rows.find(row=>row.state==='running')
   expect(rows).toHaveLength(2)
   expect(active).toBeDefined()
   const limitations=[`RUN_IN_PROGRESS: ${active?.id}`]
   expect(skipped).toMatchObject({state:'unchanged',limitations,estimated_tokens:0})
   expect(rows.filter(row=>row.state==='unchanged')).toEqual([{
    id:skipped?.id,snapshot_run_id:active?.id,state:'unchanged',limitations,
   }])
   expect(builds).toBe(1)
  }finally{
   releaseInput()
   await Promise.all(runs)
  }
  expect(builds).toBe(1)
  expect(f.modelCalls()).toBe(0)
 }))
 it('names the reason when a claim is released after a dirty-version change or an error',async()=>fixture(async f=>{
  const read=f.hooks.input
  const stored=async()=>(await sql<{limitations:string[]|null}>`SELECT run->'limitations' AS limitations FROM public.today_system_c_run
    WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND run->>'state'='unchanged' AND run->'limitations' ? 'CLAIM_RELEASED'
    `.execute(f.trx)).rows
  f.hooks.input=async(...args:any[])=>({...await read(...args),today_dirty_version:'-1'})
  await f.service.run(f.scope)
  let rows=await stored()
  expect(rows).toHaveLength(1)
  expect(rows[0].limitations).toEqual(['CLAIM_RELEASED',expect.stringMatching(/^DIRTY_VERSION_CHANGED: .+ -> -1$/)])
  await sql`DELETE FROM public.today_system_c_run WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid`.execute(f.trx)
  f.hooks.input=async()=>{throw Object.assign(new Error('boom'),{code:'TEST_CODE'})}
  await expect(f.service.run(f.scope)).rejects.toThrow('boom')
  rows=await stored()
  expect(rows).toHaveLength(1)
  expect(rows[0].limitations).toEqual(['CLAIM_RELEASED',expect.stringContaining('ERROR: TEST_CODE')])
 }))
 it('updates the claimed row to the result with the same ID',async()=>fixture(async f=>{
  const {tenantId,userId}=f.scope
  const readInput=f.hooks.input
  let claimId:string|undefined
  f.hooks.input=async()=>{
   const claimed=(await sql<{id:string;input_snapshot:unknown}>`SELECT id,input_snapshot FROM public.today_system_c_run
     WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND run->>'state'='running'`.execute(f.trx)).rows
   expect(claimed).toHaveLength(1)
   expect(claimed[0].input_snapshot).toEqual({})
   claimId=claimed[0].id
   return {...await readInput(),over_budget:true}
  }
  const result=await f.service.run(f.scope)
  const stored=(await sql<{id:string;input_hash:string;state:string;snapshot_hash:string}>`SELECT id,input_hash,
    run->>'state' AS state,input_snapshot->>'input_hash' AS snapshot_hash FROM public.today_system_c_run
    WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`.execute(f.trx)).rows
  expect(claimId).toBeDefined()
  expect(result).toMatchObject({id:claimId,state:'deferred'})
  expect(stored).toEqual([{id:claimId,state:'deferred',input_hash:result?.input_hash,snapshot_hash:result?.input_hash}])
  expect(f.modelCalls()).toBe(0)
 }))
 it('preserves the saved raw page on incomplete output and defers quota errors without retrying',async()=>fixture(async f=>{
  const before=(await sql<any>`SELECT payload FROM public.lagebild_section WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0].payload.today
  f.setModel(async()=>({final_text:'{',stop_reason:'length'}))
  expect((await f.service.run(f.scope)).state).toBe('failed')
  f.advance(601000);f.changeInput();f.setModel(async()=>{throw Object.assign(new Error('quota'),{httpStatus:429,providerDetail:{retryAfterMs:600000}})})
  const deferred=await f.service.run(f.scope);expect(deferred.state).toBe('deferred');expect(deferred.backoff_until).not.toBeNull()
  const calls=f.modelCalls();f.advance(60000);await f.service.run(f.scope);expect(f.modelCalls()).toBe(calls)
  const after=(await sql<any>`SELECT payload FROM public.lagebild_section WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0].payload.today
  expect(after).toEqual(before)
 }))
 it.each([{outcome:'failed',http:500},{outcome:'timed_out',http:undefined}] as const)(
  'retries a provider $outcome after backoff and accounts for its missing usage',async failure=>fixture(async f=>{
   const input=f.hooks.input,model=f.hooks.model
   let packetBuilds=0
   f.hooks.input=async(...args:any[])=>{packetBuilds++;return {...await input(...args),estimated_tokens:186454}}
   await tokenAttempt(f,{at:clock(),outcome:'succeeded',total:987023,maxOutput:393216})
   await tokenAttempt(f,{at:clock(),maxOutput:393216}) // In flight, so its bound is not charged.
   f.hooks.model=async(_db:unknown,_scope:unknown,_input:unknown,_profile:unknown,_prefix:unknown,trace:string)=>{
    await tokenAttempt(f,{...failure,at:clock(),trace,maxOutput:393216})
    throw new Error('TEST provider failure')
   }
   const failed=await f.service.run(f.scope)
   expect(failed.state).toBe('failed')
   expect(await f.service.budgetStatus(f.scope)).toMatchObject({used_tokens:1566693,unknown_attempts:1,pending_attempts:1,automatic_blocked:false})
   f.advance(60000)
   const waiting=await f.service.run(f.scope)
   expect(waiting).toMatchObject({state:'deferred',model_requested:false,estimated_tokens:0,backoff_until:failed.backoff_until})
   expect(await f.service.withNextDue(f.scope,waiting)).toMatchObject({next_due_at:failed.backoff_until})
   expect(packetBuilds).toBe(1)
   f.advance(239999)
   expect((await f.service.run(f.scope)).id).toBe(waiting.id)
   f.advance(1);f.hooks.model=model
   const recovered=await f.service.run(f.scope)
   expect(recovered).toMatchObject({state:'ok',trigger:'schedule',model_requested:true})
   expect(recovered.limitations).toContainEqual(expect.stringContaining('unknown_completed_attempts=1'))
   expect(f.modelCalls()).toBe(1)

   await tokenAttempt(f,{at:clock(),trace:failed.id,outcome:'failed',http:500}) // Input estimate only.
   await tokenAttempt(f,{at:clock(),outcome:'failed',http:500,maxOutput:1500000}) // Output bound only.
   expect(await f.service.budgetStatus(f.scope)).toMatchObject({used_tokens:3253147,unknown_attempts:3,automatic_blocked:true})
   f.advance(120*60000);f.changeInput()
   const before=packetBuilds
   const blocked=await f.service.run(f.scope)
   expect(blocked).toMatchObject({state:'deferred',model_requested:false,estimated_tokens:0,backoff_until:'2026-11-10T22:00:00.000Z'})
   expect(blocked.limitations).toContainEqual(expect.stringMatching(/^DAILY_TOKEN_LIMIT: .*unknown_completed_attempts=3/))
   expect(await f.service.withNextDue(f.scope,blocked)).toMatchObject({next_due_at:blocked.backoff_until})
   expect(packetBuilds).toBe(before)
   await f.service.request(f.scope,'on_demand')
   const owner=await f.service.run(f.scope)
   expect(owner).toMatchObject({state:'ok',trigger:'on_demand',model_requested:true})
   expect(owner.limitations).toContain('DAILY_TOKEN_OWNER_OVERRIDE')
  }))
 it('records a pre-attempt error without spending the daily run or replaying the request',async()=>fixture(async f=>{
  const original=await f.hooks.profile(f.scope), model=f.hooks.model, usage=f.hooks.usage
  f.hooks.profile=async()=>({...original,profile:{...original.profile,runtime_flags:{schedule:{...schedule,enabled:false,max_runs_per_day:1}}}})
  f.hooks.model=async()=>{throw new TypeError('(blocks || []).filter is not a function')}
  f.hooks.usage=async()=>({attempts:0,tokens:{input:0,output:0,cache:0,fresh:0,total:0},cost_usd:0})
  const failed=await f.service.run(f.scope)
  expect(failed).toMatchObject({state:'failed',model_requested:false})
  expect(failed.limitations).toContain('(blocks || []).filter is not a function')
  f.advance(301000)
  expect((await f.service.run(f.scope)).id).toBe(failed.id)
  f.hooks.model=model;f.hooks.usage=usage
  await f.service.request(f.scope,'on_demand')
  expect(await f.service.run(f.scope)).toMatchObject({state:'ok',model_requested:true})
 }))
 it('replays stored output against a newer snapshot without a model call or a consumed intent',async()=>fixture(async f=>{
  const model=f.hooks.model
  f.hooks.model=async(...args:any[])=>{
   await sql`UPDATE public.lagebild_section SET state='unavailable',dirty_version=dirty_version+1
    WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
   return model(...args)
  }
  const original=await f.service.run(f.scope)
  expect(original).toMatchObject({state:'deferred',model_requested:true})
  expect(original.limitations).toContain('SNAPSHOT_CHANGED_OR_PRIVATE')
  const row=(await sql<any>`UPDATE public.lagebild_section SET state='ready',as_of=as_of+interval '1 minute'
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today' RETURNING payload`.execute(f.trx)).rows[0]
  expect(row.payload.system_c_request).toBeNull()
  const replay=await f.service.republish(f.scope,original.id)
  expect(replay).toMatchObject({id:original.id,state:'ok',output_counts:{important:1}})
  expect(await f.service.republish(f.scope,original.id)).toEqual(replay)
  expect(f.modelCalls()).toBe(1)
  expect(await f.service.republish(f.scope,randomUUID())).toBeNull()
 }))
 it('records refused restoration of an ok run and recovers the mailbox warning',async()=>fixture(async f=>{
  const ref='notification:'+randomUUID(),accountId=randomUUID()
  const capture=f.hooks.input
  f.hooks.input=async(...args:any[])=>{
   const input:SystemCInput=await capture(...args)
   input.packet.sources[0]!.item_kinds=['warning','task']
   input.handle_map[1]={...input.handle_map[1]!,ref,href:'/settings/integrations?account='+accountId,
    subject_key:'integration_account:'+accountId,original:{paragraphs:['Mail imports are still working.']}}
   return input
  }
  const first=await f.service.run(f.scope)
  expect(first).toMatchObject({state:'ok',output_counts:{important:1}})
  const storedRun=async()=>(await sql<{run:{limitations:string[]}}>`SELECT run FROM public.today_system_c_run
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND id=${first.id}::uuid`.execute(f.trx)).rows[0]!.run
  await sql`UPDATE public.lagebild_section SET state='unavailable'
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
  await f.service.republish(f.scope,first.id,true)
  expect((await storedRun()).limitations).toEqual(first.limitations)

  await sql`UPDATE public.lagebild_section SET state='unavailable',payload=payload-'system_c'-'system_c_run'
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
  await f.service.republish(f.scope,first.id,true)
  expect((await storedRun()).limitations).toContainEqual(expect.stringContaining('"reason":"TODAY_NOT_READY"'))

  await sql`UPDATE public.lagebild_section SET state='ready'
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
  expect(await f.service['isDue'](f.scope)).toBe(true)
  expect(await f.service.run(f.scope)).toMatchObject({id:first.id,state:'ok',output_counts:{important:1}})
  const restored=(await sql<{payload:any}>`SELECT payload FROM public.lagebild_section
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0]!
  expect(restored.payload.system_c.sections.important.matters).toMatchObject([
   {source_refs:[ref],item_kinds:['warning','task'],items:[{ref,href:'/settings/integrations?account='+accountId}]},
  ])
  expect(restored.payload.system_c_run.id).toBe(first.id)
  expect(f.modelCalls()).toBe(1)
 }))
 it('publishes after dirty-only changes during rebuild without another model call',async()=>fixture(async f=>{
  const read=f.hooks.input;let reads=0
  f.hooks.input=async(...args:any[])=>{
   if(++reads===2)await sql`UPDATE public.lagebild_section SET dirty_version=dirty_version+1
    WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
   return read(...args)
  }
  const run=await f.service.run(f.scope)
  expect(run.state).toBe('ok');expect(f.modelCalls()).toBe(1);expect(reads).toBe(2)
  expect(run.limitations.some((note:string)=>note.startsWith('PUBLICATION_REVALIDATION_RETRY:'))).toBe(false)
 }))
 it('retains the finished run when Today advances three versions during the model call',async()=>fixture(async f=>{
  const before=(await sql<any>`SELECT dirty_version,payload->'today' today FROM public.lagebild_section
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0]
  f.setModel(async()=>{
   await sql`UPDATE public.lagebild_section SET dirty_version=dirty_version+3
    WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
   throw Object.assign(new Error('TEST provider quota'),{httpStatus:429})
  })
  const run=await f.service.run(f.scope)
  expect(run.state).toBe('deferred')
  const after=(await sql<any>`SELECT dirty_version,payload FROM public.lagebild_section
   WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0]
  expect(BigInt(after.dirty_version)-BigInt(before.dirty_version)).toBe(3n)
  expect(after.payload.system_c_run).toEqual(run)
  expect(after.payload.today).toEqual(before.today)
 }))
 it('never restores a Today payload cleared while the model was running',async()=>fixture(async f=>{
  f.setModel(async()=>{
   await sql`UPDATE public.lagebild_section SET payload=NULL,dirty_version=dirty_version+1 WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
   return {final_text:JSON.stringify({greeting:{text:'',source_refs:[]},calendar_judgments:[],history:[],matters:[]}),stop_reason:'final'}
  })
  const run=await f.service.run(f.scope);expect(run.state).toBe('deferred');expect(run.limitations).toContain('SNAPSHOT_CHANGED_OR_PRIVATE')
  const row=(await sql<any>`SELECT payload FROM public.lagebild_section WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)).rows[0]
  expect(row.payload).toBeNull()
 }))
 it('debounces a changed dirty input for five minutes and enforces the daily run/USD limits',async()=>fixture(async f=>{
  const first=await f.service.run(f.scope);expect(first.state).toBe('ok')
  const original=await f.hooks.profile(f.scope);f.hooks.profile=async()=>({...original,profile:{...original.profile,runtime_flags:{schedule:{...schedule,hourly:false}}}})
  f.setNow(new Date('2026-11-10T08:15:00Z'));f.changeInput()
  await sql`UPDATE public.lagebild_section SET as_of=${new Date('2026-11-10T08:10:00Z')} WHERE tenant_id=${f.scope.tenantId}::uuid AND user_id=${f.scope.userId}::uuid AND section='today'`.execute(f.trx)
  const pending=await f.service.run(f.scope);expect(pending.state).toBe('deferred');expect(pending.limitations).toContain('DEBOUNCED')
  f.advance(60000);await f.service.run(f.scope);expect(f.modelCalls()).toBe(1)
  f.advance(240000);expect((await f.service.run(f.scope)).state).toBe('ok');expect(f.modelCalls()).toBe(2)
  f.advance(601000);f.changeInput();await f.service.request(f.scope,'on_demand');f.hooks.dayCost=async()=>({cost:5,unknown:0})
  expect((await f.service.run(f.scope)).limitations).toContain('DAILY_USD_LIMIT');expect(f.modelCalls()).toBe(2)
  f.hooks.dayCost=async()=>({cost:0,unknown:0});f.hooks.profile=async()=>({profile:{is_enabled:true,provider:'tokenplan',model:'tokenplan/deepseek-v4.1-flash-1017',runtime_flags:{schedule:{...schedule,max_runs_per_day:2}}}})
  await f.service.request(f.scope,'on_demand');expect((await f.service.run(f.scope)).limitations).toContain('DAILY_RUN_LIMIT');expect(f.modelCalls()).toBe(2)
 }))
 it('denies foreign actor scope before requests or reads',async()=>fixture(async f=>{
  await expect(f.service.run({...f.scope,userId:randomUUID()})).rejects.toThrow('Authenticated Today actor required')
  await expect(f.service.request({...f.scope,tenantId:'22222222-2222-4222-8222-222222222222'},'on_demand')).rejects.toThrow('Authenticated Today actor required')
  expect(f.modelCalls()).toBe(0)
 }))
})
