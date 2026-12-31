import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type Dialect } from 'kysely'
import { describe,expect,it,vi,afterEach } from 'vitest'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { emailIndexReleasePriority, releaseSignalMails } from './EmailIndexReleaseService'
import { normalizeEmailIndexReleaseSettings,emailIndexReleaseSettingsSchema } from './EmailIndexReleaseSettings'
import { originalMailArrivedAfter } from '../prepared-work/PreparedWorkAdmissionService'
import { emailIndexExecutionAllowed } from './EmailIndexReleaseExecution'
const tenant='00000000-0000-4000-8000-000000000001',user='84485db2-0c69-411a-bb35-39eeb31349f1',folder='00000000-0000-4000-8000-000000000020'
const scope={tenantId:tenant,userId:user},cutoff=new Date('2026-09-29T08:20:00Z')
const messageAt='2020-01-01 00:00:00.123456+00'
const mailId=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const owner=<T>(fn:()=>T)=>runWithDatabaseTenantContext({...scope,tenantRole:'worker',isPlatformAdmin:false},fn)
type FixtureAdmission = 'relevant' | 'unclear' | 'noise' | null
const fixtureAdmission = (i: number): FixtureAdmission =>
  i < 10 ? 'relevant' : i < 20 ? 'unclear' : i < 23 ? 'noise' : null
const admitted = (admission: FixtureAdmission) => admission === 'relevant' || admission === 'unclear'
function fixture(){
 const state={settings:{enabled:true,folders:[folder],max_per_day:20,full_folders:[folder]},admitted:0,approved:new Set<string>(),queries:[] as any[],
   mails:Array.from({length:25},(_,i)=>({id:mailId(i),stage:0,message_at:messageAt,source_hash:String(i).padStart(64,'0'),admission:fixtureAdmission(i),revoked:false})),failAtSave:false,changed:new Set<string>()}
 const execute=async(q:any)=>{
  state.queries.push(q);const text=q.sql,p=q.parameters,rows=(rows:any[])=>({rows})
  if(text.includes('email_index_release_approve')){
   const m=state.mails.find(m=>p.includes(m.id))!
   if(!m || m.revoked || !admitted(m.admission) || state.approved.has(m.id) || (state.changed.has(m.id) && !p.includes('f'.repeat(64))) || state.failAtSave)return rows([])
   state.approved.add(m.id);return rows([{email_message_id:m.id}])
  }
  if(text.includes('email_index_release_candidates')){const after=p.find((x:any)=>state.mails.some(m=>m.id===x));return rows(state.mails.filter(m=>admitted(m.admission)&&!state.approved.has(m.id)&&(!after||m.id>after)).slice(0,500))}
  if(text.includes('AS allowed'))return rows([{allowed:state.approved.has(p.find((x:any)=>state.approved.has(x)))}])
  if(text.includes('email_index_sources_v1'))return rows(state.mails.filter(m=>p.includes(m.id)&&!m.revoked))
  if(text.includes('from "user_settings"'))return rows([{value:state.settings}])
  if(text.includes("to_char(clock_timestamp()"))return rows([{day:'2026-11-10'}])
  if(text.includes('SELECT admitted'))return rows([{admitted:state.admitted}])
  if(text.includes('SET admitted=admitted+')){state.admitted+=p.find((x:any)=>typeof x==='number');return rows([])}
  return rows([])
 }
 const connection={executeQuery:execute,streamQuery:async function*(){throw Error('No streams')}}
 const dialect:Dialect={createAdapter:()=>new PostgresAdapter(),createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler(),
  createDriver:()=>({init:async()=>{},acquireConnection:async()=>connection,beginTransaction:async()=>{},commitTransaction:async()=>{},rollbackTransaction:async()=>{},releaseConnection:async()=>{},destroy:async()=>{}})}
 return {db:new Kysely<any>({dialect}),state}
}
afterEach(()=>vi.unstubAllEnvs())
describe('8.35 S-02 source-bound release',()=>{
 it('defaults OFF and has only plain provider-safe settings schema',()=>{
  expect(normalizeEmailIndexReleaseSettings(undefined)).toEqual({enabled:false,folders:[],max_per_day:20})
  expect(normalizeEmailIndexReleaseSettings({enabled:true,folders:['not-an-id'],max_per_day:20}).enabled).toBe(false)
  expect(normalizeEmailIndexReleaseSettings({enabled:true,folders:['ABCDEF00-0000-4000-8000-000000000020'],max_per_day:20}).folders).toEqual(['abcdef00-0000-4000-8000-000000000020'])
  expect(emailIndexReleaseSettingsSchema.safeParse({enabled:true,folders:[folder],max_per_day:-1}).success).toBe(false)
 })
 it('approves relevant and unclear mail, even in full folders, and leaves noise and missing verdicts out',async()=>{
  const {db,state}=fixture();const result=await owner(()=>releaseSignalMails(db,scope,cutoff))
  expect(result).toMatchObject({approved:20,remaining:0});expect(state.approved.size).toBe(20);expect(state.admitted).toBe(20)
  expect([...state.approved]).toEqual(state.mails.slice(0,20).map(m=>m.id))
  expect((await owner(()=>releaseSignalMails(db,scope,cutoff))).approved).toBe(0)
  expect(state.admitted).toBe(20)
  expect(state.queries.some(q=>q.sql.includes('pg_advisory_xact_lock'))).toBe(true)
  const approve=state.queries.find(q=>q.sql.includes('email_index_release_approve'))
  expect(approve.sql).toContain('mail_verdict.admission')
  expect(approve.parameters).toEqual(expect.arrayContaining(['relevant','unclear']))
 })
 it('prioritizes recipients across threads through the same admission filter',async()=>{
  const {db,state}=fixture()
  await owner(()=>releaseSignalMails(db,scope,cutoff))
  const {sql,parameters}=state.queries.find(q=>q.sql.includes('email_index_release_candidates'))
  const priority=emailIndexReleasePriority().compile(db).sql
  const recipientBranch=priority.slice(priority.indexOf('FROM public.email_message sent'),priority.indexOf('FROM public.email_message reply'))
  expect(recipientBranch).toContain('sent.tenant_id="m"."tenant_id" AND sent.user_id="m"."user_id"')
  expect(recipientBranch).toContain("sent.direction='outbound' AND sent.deleted_at IS NULL")
  expect(recipientBranch).toContain('sent.to_emails_norm @> jsonb_build_array("m"."from_email_norm")')
  expect(recipientBranch).not.toContain('thread_id')
  expect(recipientBranch).toContain('OR EXISTS')
  expect(sql).toContain('sent_recipients AS MATERIALIZED')
  expect(sql).toContain('recipient.address=to_jsonb(m.from_email_norm)')
  expect(sql).toMatch(/\) THEN 1\s+WHEN m.direction='inbound' AND c.sender_kind='known_contact' THEN 2 ELSE 3 END/)
  expect(sql).toContain('COALESCE("c"."admission" IN')
  expect(parameters).toEqual(expect.arrayContaining(['relevant','unclear']))
  expect(parameters).not.toContain('noise')
  expect(state.approved.has(mailId(20))).toBe(false)
 })
 it('rejects revoked/NoAI/stale input and atomic-save refusal without burning the quota',async()=>{
  const {db,state}=fixture();state.mails[0].revoked=true;state.changed.add(state.mails[1].id)
  expect((await owner(()=>releaseSignalMails(db,scope,cutoff))).approved).toBe(18);expect(state.admitted).toBe(18)
  const refused=fixture();refused.state.failAtSave=true
  expect((await owner(()=>releaseSignalMails(refused.db,scope,cutoff))).approved).toBe(0);expect(refused.state.admitted).toBe(0)
 })
 it('continues beyond a completely revoked 500-row prefix instead of hiding later signals',async()=>{
  const {db,state}=fixture();state.mails=Array.from({length:520},(_,i)=>({id:mailId(i),stage:0,message_at:messageAt,source_hash:String(i).padStart(64,'0'),admission:'relevant',revoked:i<500}))
  const first=await owner(()=>releaseSignalMails(db,scope,cutoff));expect(first.approved).toBe(0);expect(first.nextCursor).toEqual({stage:0,message_at:messageAt,id:mailId(499)})
  const second=await owner(()=>releaseSignalMails(db,scope,cutoff,{afterCursor:first.nextCursor!}))
  expect(second.approved).toBe(20);expect(state.admitted).toBe(20)
  const continuation=state.queries.filter(q=>q.sql.includes('email_index_release_candidates'))[1]
  expect(continuation.parameters).toContain(messageAt)
  expect(continuation.parameters).toContain(first.nextCursor!.stage)
  expect(continuation.sql).toContain('ranked.message_at<')
  expect(continuation.sql).toContain('::timestamptz AND id>')
  expect(continuation.sql).toContain('ORDER BY ranked.stage,ranked.message_at DESC,ranked.id')
  expect(continuation.sql).toContain('reply.tenant_id=m.tenant_id AND reply.user_id=m.user_id AND reply.thread_id=m.thread_id')
 })
 it('does not discover anything while OFF, with no folders or when the daily budget is exhausted',async()=>{
  for(const mode of ['off','folders','quota']){
   const {db,state}=fixture();if(mode==='off')state.settings.enabled=false;if(mode==='folders')state.settings.folders=[];if(mode==='quota')state.admitted=20
   expect((await owner(()=>releaseSignalMails(db,scope,cutoff))).approved).toBe(0)
   expect(state.queries.some(q=>q.sql.includes('email_index_release_candidates'))).toBe(false)
  }
 })
 it('keeps scope authority and the global new-mail branch; old queued work rechecks admission',async()=>{
  const {db,state}=fixture();await expect(releaseSignalMails(db,scope,cutoff)).rejects.toThrow('OWNER_REQUIRED')
  vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC',cutoff.toISOString())
  const old={id:mailId(0),tenant_id:tenant,user_id:user,received_at:new Date('2020-01-01'),sent_at:null}
  expect(await owner(()=>emailIndexExecutionAllowed(db,old))).toBe(false)
  state.approved.add(old.id);expect(await owner(()=>emailIndexExecutionAllowed(db,old))).toBe(true)
  expect(await owner(()=>emailIndexExecutionAllowed(db,{...old,received_at:new Date('2026-10-01')}))).toBe(true)
  expect(await runWithDatabaseTenantContext({tenantId:tenant,userId:'another'},()=>emailIndexExecutionAllowed(db,old))).toBe(false)
 })
 it('compiles the actual predicate with the exact source hash and all current setting, verdict and folder fences',()=>{
  const {db}=fixture();const q=originalMailArrivedAfter(cutoff,'m').compile(db)
  for(const token of ['email_index_release','email_index_classification','"mail_verdict"."admission"','source_hash=index_approval.source_hash','release_setting','max_per_day','release_folder','no_ai_usage','sensitivity'])expect(q.sql).toContain(token)
  expect(q.sql).toContain('index_approval.user_id');expect(q.sql).toContain('"m"."received_at"')
  expect(q.parameters).toEqual(expect.arrayContaining(['relevant','unclear']))
  expect(q.parameters).toContain('c55dee6f2801709e4a57c2a3bffc119df8ca11357020e3fb8d2fba9039140b63')
 })
})
