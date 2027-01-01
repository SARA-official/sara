import { calendarOccurrenceRows } from '../calendarOccurrenceRows'
import { unavailableTodayRuns } from '../../db/repositories/agentSession'
import {captureLogolytics,timeLogolytics} from '../../observability/logolytics'
import {BResultService} from '../BResultService'
import {SystemCSettingsService} from './SystemCSettings'
import { readLatestSystemCEditorialRun, systemCEditorialAttempt } from './SystemCRunReader'
import {createHash,randomUUID} from 'node:crypto'
import {loadavg,getPriority,setPriority} from 'node:os'
import {writeFile,link,unlink} from 'node:fs/promises'
// Load only defers unattended cadence, never owner intent, and only for a bounded interval.
const SYSTEM_C_LOAD_LIMIT=Number(process.env.SYSTEM_C_LOAD_LIMIT??48)
const SYSTEM_C_MAX_LOAD_DEFERRAL_MS=30*60_000
const SYSTEM_C_LEASE_MS=900000
import {sql,type Kysely} from 'kysely'
import {getCapturedRuntimeEnvironmentIfPresent} from '../../config/runtimeEnvironment'
import {getDatabase,type Database} from '../../config/database'
import {runtimeProfileResolver,type ResolvedRuntimeProfile} from '../../ai-runtime/profiles'
import {safeProviderIdentifier} from '../../ai-runtime/usage/providerAttempt'
import {redactProviderErrorMessage} from '../../ai-runtime/usage/providerErrorMessage'
import {findAIBudgetExceededError} from '../../ai-runtime/usage/budget/errors'
import {KyselyProviderAttemptChainRollupRepository} from '../../ai-runtime/usage/ProviderAttemptChainRollup'
import {todayEditorialSchema,todayEditorialRunSchema,type TodayEditorialRun,type TodayEditorial} from '@sara/contracts'
import {getDatabaseTenantContext,runWithDatabaseTenantContext} from '../DatabaseTenantContext'
import {TenantAccessService} from '../TenantAccessService'
import {OperationError} from '../../utils/errors'
import {localDay,addDay} from '../lagebild/semantics'
import type {LagebildScope} from '../lagebild/types'
import {routineLocalTimeToDate} from '../workflow/routineSchedule'
import type {HolidayProfile} from '../workflow/workdayCalendar'
import {SystemCInputBuilder,keepSystemCHandles,systemCStableJson,type SystemCPacketBudget,type SystemCInput} from './SystemCInput'
import {generateSystemC,loadSystemCOwnerPrefix,systemCMessages} from './SystemCPrompt'
import {calendarEventActiveSql} from '../CalendarOwnerSettings'
import {artifactSessionSourceRefs} from '../../artifacts/readerLineage'
import { mailboxReadSourcePredicate } from '../MailboxReadAccess'
import {guardSystemC,SYSTEM_C_SECTIONS} from './SystemCGuards'
import {resolveSystemC,revalidateSystemC,systemCGreetingForDay,type SystemCLayer,type SystemCResolvedMatter} from './SystemCResolve'

type Trigger=TodayEditorialRun['trigger']
type RoutineProfile=HolidayProfile&{working_hours?:{days?:number[];from?:string;to?:string}}
export interface SystemCSchedule {enabled:boolean;preparation_from?:string;preparation_to?:string;morning_lead_minutes:number;interval_minutes:number;hourly:boolean;extra_times:string[];max_runs_per_day:number;max_tokens_per_day:number;daily_limit_usd:number;debounce_minutes:number;min_interval_minutes:number}
const errorDetail=(error:unknown)=>{
 const e=object(error),code=safeProviderIdentifier(e.code)
 const message=redactProviderErrorMessage(typeof error==='string'?error:typeof e.message==='string'?e.message:null)
 return code&&message&&code!==message?`${code}: ${message}`:code||message||'System C threw an error without a code or message.'
}
const refUuid=/^[a-z][a-z0-9_]*:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// All observed members back a series comparison, even though its representative
// alone is the action target and the user-facing calendar link.
function publicationRefs(source:SystemCInput['handle_map'][number]):string[] {
 return [source.ref,...source.source_refs,...(source.kind==='Kalenderserie'?source.original.occurrence_refs:[])]
}
function matterRefs(matter:SystemCResolvedMatter){
 return [...matter.source_refs,...(matter.primary_refs??[]),...matter.items.flatMap(item=>[item.ref,...item.source_refs]),
  ...(matter.proposed_effects??[]).flatMap(effect=>[effect.target_ref,...effect.source_refs,...effect.retained_refs])]
}
function objectRefsWithAliases(refs: string[]): string[] {
 return [...new Set(refs.flatMap(ref=>ref.startsWith('person:')||ref.startsWith('contact:')?
  [ref,`person:${ref.split(':')[1]}`,`contact:${ref.split(':')[1]}`]:[ref]))]
}
const object=(v:unknown):Record<string,any>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:{}
const ms=(v:unknown)=>{const n=Date.parse(String(v??''));return Number.isFinite(n)?n:0}
const number=(v:unknown):number|null=>v===null||v===undefined?null:Number.isFinite(Number(v))?Number(v):null
/** Core-only comparison facts, never source text, titles or identifiers in the diagnostic. */
function publicationInputFacts(input:SystemCInput){
 const hash=(value:unknown)=>createHash('sha256').update(systemCStableJson(value)).digest('hex')
 const {snapshot_at,...packet}=input.packet
 const grouped=Object.fromEntries([...new Set(input.packet.sources.map(source=>source.kind))].sort().map(kind=>{
  const rows=input.packet.sources.filter(source=>source.kind===kind).map(({source,...value})=>({
   identity:input.handle_map[source]?.ref,source_refs:input.handle_map[source]?.source_refs,value,
  })).sort((a,b)=>String(a.identity).localeCompare(String(b.identity),'en'))
  return [kind,{count:rows.length,hash:hash(rows)}]
 }))
 const knowledge=input.packet.knowledge.map(({source,...value})=>({identity:input.handle_map[source]?.ref,value}))
  .sort((a,b)=>String(a.identity).localeCompare(String(b.identity),'en'))
 return {packet_hash:hash(packet),snapshot_at,today_dirty_version:input.today_dirty_version??null,sources:grouped,
  knowledge:{count:knowledge.length,hash:hash(knowledge)},feedback:{count:input.packet.feedback.length,hash:hash(input.packet.feedback)},
  owner_importance_hash:hash(input.packet.owner_importance_text)}
}
const minutes=(clock:string)=>{if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock))throw new Error('SYSTEM_C_CLOCK_INVALID');const [h,m]=clock.split(':').map(Number);return h*60+m}
export function systemCSchedule(flags:Record<string,any>):SystemCSchedule {
 const s=object(flags.schedule)
 if(s.enabled!==undefined&&typeof s.enabled!=='boolean'||s.hourly!==undefined&&typeof s.hourly!=='boolean'||s.extra_times!==undefined&&(!Array.isArray(s.extra_times)||s.extra_times.some((x:unknown)=>typeof x!=='string')))throw new Error('SYSTEM_C_SCHEDULE_INVALID')
 for(const clock of s.extra_times??[])minutes(clock)
 const value=(key:string,fallback:number)=>{const n=s[key]??fallback;if(typeof n!=='number'||!Number.isFinite(n)||n<0)throw new Error('SYSTEM_C_SCHEDULE_INVALID');return n}
 const interval=value('interval_minutes',getCapturedRuntimeEnvironmentIfPresent()==='demo'?120:0)
 if(!Number.isSafeInteger(interval))throw new Error('SYSTEM_C_SCHEDULE_INVALID')
 if(!Number.isSafeInteger(value('max_tokens_per_day',3000000)))throw new Error('SYSTEM_C_SCHEDULE_INVALID')
 if(!Number.isInteger(value('max_runs_per_day',24))||value('min_interval_minutes',10)<10||value('debounce_minutes',5)<5)throw new Error('SYSTEM_C_SCHEDULE_INVALID')
 const preparation_from=s.preparation_from??'06:00',preparation_to=s.preparation_to??'23:00'
 if(typeof preparation_from!=='string'||typeof preparation_to!=='string'||minutes(preparation_from)>=minutes(preparation_to))throw new Error('SYSTEM_C_PREPARATION_WINDOW_INVALID')
 return {enabled:s.enabled===true,preparation_from,preparation_to,morning_lead_minutes:value('morning_lead_minutes',15),interval_minutes:interval,hourly:s.hourly!==false,extra_times:Array.isArray(s.extra_times)?s.extra_times:[],
  max_runs_per_day:value('max_runs_per_day',24),max_tokens_per_day:value('max_tokens_per_day',3000000),daily_limit_usd:value('daily_limit_usd',5),debounce_minutes:value('debounce_minutes',5),min_interval_minutes:value('min_interval_minutes',10)}
}
/** Profile setting next to schedule; no change to provider capabilities or output reservation. */
export function systemCPacketBudget(resolved:ResolvedRuntimeProfile):SystemCPacketBudget {
 const limits=[resolved.capability?.contextWindow,resolved.capability?.maxInputTokens,...(resolved.profile.thinking_enabled?[resolved.capability?.maxThinkingInputTokens]:[])].filter((n):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0)
 // C-CAP-80K:393216 is the planner's conservative C envelope for this thinking model.
 // The canonical registry's 1M context and separate393216 output limit stay unchanged.
 if(resolved.profile.provider==='tokenplan'&&resolved.profile.model.replace(/^tokenplan\//,'').match(/^deepseek-v4.1-flash-(1017|1214)$/)&&resolved.profile.thinking_enabled)limits.push(393216)
 const model_window=Math.min(...limits)
 if(!Number.isFinite(model_window))throw new Error('SYSTEM_C_MODEL_WINDOW_UNKNOWN')
 const configured=resolved.profile.runtime_flags.packet_max_tokens??model_window
 if(typeof configured!=='number'||!Number.isSafeInteger(configured)||configured<=0)throw new Error('SYSTEM_C_PACKET_CAP_INVALID')
 const effective=Math.min(configured,model_window)
 const limitations=configured>model_window?[`SYSTEM_C_PACKET_CAP_CLAMPED: configured ${configured}, effective ${effective}, model-window envelope ${model_window}; conservative packet estimate, not provider-native token count. Full system/persona messages are outside the packet estimate.`]:[]
 return {configured,model_window,effective,limitations}
}
export interface SystemCDayTokens {tokens:number;unknown:number;pending:number;override_used:boolean;excluded_tokens?:number;excluded_attempts?:number;no_response_attempts?:number;warning_notified?:boolean}
export function systemCTokenWindow(now:Date){
 const day=localDay(now,'Europe/Vienna')
 return {day,from:routineLocalTimeToDate(day,'00:00','Europe/Vienna'),to:routineLocalTimeToDate(addDay(day,1),'00:00','Europe/Vienna')}
}
/** Automatic admission only. Every explicit owner request may pass the daily budget. */
export function systemCTokenAdmission(usage:SystemCDayTokens,limit:number,trigger:Trigger){
 const limited=usage.tokens>=limit
 return {limited,blocked:limited&&trigger!=='on_demand',override:limited&&trigger==='on_demand',reason:'DAILY_TOKEN_LIMIT' as const}
}
export function systemCTokenFuse(usage:SystemCDayTokens,limit:number){
 const threshold=Math.ceil(limit*0.8)
 return {warning_threshold_tokens:threshold,warning_reached:limit>0&&usage.tokens>=threshold}
}
const runLimitations=(run:TodayEditorialRun|null):string[]=>Array.isArray(run?.limitations)?run.limitations:[]
const tokenDeferred=(run:TodayEditorialRun|null)=>run?.state==='deferred'&&runLimitations(run).some(x=>x.startsWith('DAILY_TOKEN_LIMIT:'))
const providerRetry=(run:TodayEditorialRun|null)=>runLimitations(run).includes('SYSTEM_C_PROVIDER_RETRY')
const tokenNote=(usage:SystemCDayTokens,limit:number,day:string)=>`tenant input+output=${usage.tokens}, limit=${limit}, unknown_completed_attempts=${usage.unknown}, no_response_attempts=${usage.no_response_attempts??0}, pending_attempts=${usage.pending}, owner_override_used=${usage.override_used}, excluded_test_tokens=${usage.excluded_tokens??0}, excluded_test_attempts=${usage.excluded_attempts??0}; Europe/Vienna day ${day}`
/** The first actual attempt/check of the local day consumes the rollover exception. */
function systemCDayChanged(now:Date,lastRun:string|null,profile:RoutineProfile):boolean {
 const zone=profile.timezone??'Europe/Vienna'
 return !!lastRun&&localDay(lastRun,zone)<localDay(now,zone)
}
/** Every-day C window, plus one local-day rollover; meeting hours never gate preparation. */
export function systemCScheduledDue(now:Date,lastRun:string|null,profile:RoutineProfile,s:SystemCSchedule):boolean {
 if(!s.enabled)return false
 if(systemCDayChanged(now,lastRun,profile))return true
 if(!working(now,s))return false
 const day=localDay(now,'Europe/Vienna')
 const start=routineLocalTimeToDate(day,s.preparation_from??'06:00','Europe/Vienna').getTime()
 const last=ms(lastRun)
 // The window opening is the first condition; every actual run anchors the following interval.
 return last<start||s.interval_minutes>0&&now.getTime()-last>=s.interval_minutes*60000
}
/** Spread source-triggered model runs across the remaining preparation window. */
export function systemCDirtyPace(now:Date,windowEnd:Date,usedRuns:number,schedule:SystemCSchedule,usedTokens=0,meanRunTokens=0):number {
 const remainingRunLimit=schedule.max_runs_per_day-usedRuns
 const remainingRuns=meanRunTokens>0
  ?Math.min(remainingRunLimit,Math.floor((schedule.max_tokens_per_day-usedTokens)/meanRunTokens))
  :remainingRunLimit
 const remainingMinutes=(windowEnd.getTime()-now.getTime())/60000
 return Math.max(schedule.min_interval_minutes,Math.ceil(remainingMinutes/Math.max(1,remainingRuns)))
}
/** Earliest timed eligibility from exactly the same C-only window and due predicate. */
export function systemCNextScheduledAt(notBefore:Date,lastRun:string|null,profile:RoutineProfile,schedule:SystemCSchedule):string|null {
 if(!schedule.enabled)return null
 const floor=notBefore.getTime(),zone='Europe/Vienna'
 for(let day=localDay(notBefore,zone);;day=addDay(day,1)){
  const start=routineLocalTimeToDate(day,schedule.preparation_from??'06:00',zone).getTime()
  const intervalAt=lastRun&&schedule.interval_minutes>0?ms(lastRun)+schedule.interval_minutes*60000:NaN
  const ownerZone=profile.timezone??zone,ownerDay=localDay(new Date(start),ownerZone)
  // The preparation window stays in Vienna; rollover follows the owner's local midnight.
  const midnights=[ownerDay,addDay(ownerDay,1)].map(date=>routineLocalTimeToDate(date,'00:00',ownerZone).getTime())
  const candidates=[floor,start,intervalAt,...midnights].filter(value=>Number.isFinite(value)&&value>=floor&&localDay(new Date(value),zone)===day).sort((a,b)=>a-b)
  for(const value of candidates)if(systemCScheduledDue(new Date(value),lastRun,profile,schedule))return new Date(value).toISOString()
 }
}
function working(now:Date,s:SystemCSchedule) {
 const zone='Europe/Vienna',day=localDay(now,zone)
 const from=s.preparation_from??'06:00',to=s.preparation_to??'23:00'
 if(minutes(from)>=minutes(to))throw new Error('SYSTEM_C_PREPARATION_WINDOW_INVALID')
 return now.getTime()>=routineLocalTimeToDate(day,from,zone).getTime()&&now.getTime()<routineLocalTimeToDate(day,to,zone).getTime()
}

interface Usage {attempts:number;tokens:TodayEditorialRun['tokens'];cost_usd:number|null;answered_model?:string|null}
interface Hooks {
 now?:()=>Date;load?:()=>number;profile?:(scope:LagebildScope)=>Promise<ResolvedRuntimeProfile>;routine?:(scope:LagebildScope)=>Promise<RoutineProfile>
 input?:(scope:LagebildScope,now:Date,zone:string,budget?:SystemCPacketBudget)=>Promise<SystemCInput>;prefix?:typeof loadSystemCOwnerPrefix;model?:typeof generateSystemC
 usage?:(scope:LagebildScope,trace:string)=>Promise<Usage>;dayCost?:(scope:LagebildScope,from:Date)=>Promise<{cost:number;unknown:number}>
}
/** One owner-scoped runner on the existing Lagebild worker; no scheduler/worker/tool of its own. */
export class SystemCService {
 constructor(private readonly db:Kysely<Database>=getDatabase(),private readonly hooks:Hooks={}){}
 private now(){return this.hooks.now?.()??new Date()}
 private assert(scope:LagebildScope){const actor=getDatabaseTenantContext();if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId)throw new OperationError('Authenticated Today actor required','TODAY_USER_CONTEXT_REQUIRED',403)}
 private async profile(scope:LagebildScope){return this.hooks.profile?.(scope)??runtimeProfileResolver.resolve({tenantId:scope.tenantId,userId:scope.userId,runtimeKey:'today.system_c',sourceType:'background'})}
 private async schedule(scope:LagebildScope,flags:Record<string,any>){
  const window=await new SystemCSettingsService(this.db).readPreparationWindow(scope)
  return systemCSchedule({...flags,schedule:{...object(flags.schedule),...window}})
 }
 private async routine(scope:LagebildScope):Promise<RoutineProfile>{if(this.hooks.routine)return this.hooks.routine(scope);const {AutomationService}=await import('../AutomationService');return new AutomationService(this.db).routineProfile(scope.tenantId,scope.userId)}
 /** Provider scheduling opt-out only; no authentication or visibility effect. */
 private async testUser(scope:LagebildScope):Promise<boolean>{
  const profile=await this.db.selectFrom('user_profiles').select('preferences').where('user_id','=',scope.userId).executeTakeFirst()
  return object(profile?.preferences).is_test===true
 }
 /** Expire only a dead lease; a current provider deadline protects an active request. */
 private async expireStaleRuns(scope:LagebildScope,now:Date){
  const stale=(await sql<{id:string;run:TodayEditorialRun}>`SELECT r.id,r.run FROM public.today_system_c_run r
   WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid AND r.run->>'state'='running'
    AND NOT EXISTS(SELECT 1 FROM public.ai_provider_attempt a LEFT JOIN public.ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
      WHERE a.tenant_id=r.tenant_id AND a.actor_user_id=r.user_id AND a.trace_id=r.id::text AND a.workload='today.system_c'
       AND o.attempt_id IS NULL AND a.deadline_at>${new Date(now.getTime()-60000)})
    AND (coalesce(r.run->>'lease_renewed_at',r.run->>'started_at')::timestamptz<${new Date(now.getTime()-SYSTEM_C_LEASE_MS)} OR EXISTS(
      SELECT 1 FROM public.ai_provider_attempt a LEFT JOIN public.ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
      WHERE a.tenant_id=r.tenant_id AND a.actor_user_id=r.user_id AND a.trace_id=r.id::text AND a.workload='today.system_c'
       AND o.attempt_id IS NULL AND a.deadline_at<=${new Date(now.getTime()-60000)}))`.execute(this.db)).rows[0]
  if(!stale)return
  // A renewed or completed run wins even if its owner advanced while usage was read.
  const snapshot=JSON.stringify(stale.run)
  const run=stale.run
  await this.recordUsage(scope,run)
  run.state='failed'
  run.limitations.push('STALE_RUN_LEASE')
  this.complete(run)
  await sql`UPDATE public.today_system_c_run SET run=${JSON.stringify(run)}::jsonb
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${stale.id}::uuid
     AND run=${snapshot}::jsonb`.execute(this.db)
 }
 private complete(run:TodayEditorialRun){
  const end=this.now()
  run.finished_at=end.toISOString()
  run.duration_ms=Math.max(0,end.getTime()-ms(run.started_at))
  delete run.lease_renewed_at
 }
 private async recordUsage(scope:LagebildScope,run:TodayEditorialRun){
  try{
   const usage=await (this.hooks.usage?.(scope,run.id)??this.usage(scope,run.id))
   run.model_requested=usage.attempts>0;run.tokens=usage.tokens;run.cost_usd=usage.cost_usd;run.model=usage.answered_model??null
  }catch{
   const attempt=await this.db.selectFrom('ai_provider_attempt').select('id').where('tenant_id','=',scope.tenantId)
    .where('actor_user_id','=',scope.userId).where('trace_id','=',run.id).where('workload','=','today.system_c').executeTakeFirst()
   run.model_requested=Boolean(attempt);run.cost_usd=null;run.tokens={input:null,output:null,cache:null,fresh:null,total:null}
   run.limitations.push('USAGE_UNKNOWN')
  }
 }
 /** Keep just the existing owner claim live, including long input builds without a provider request. */
 private async renew(scope:LagebildScope,id:string,checkpoint?:TodayEditorialRun){
  const stamp=this.now().toISOString()
  const next=checkpoint?sql`${JSON.stringify({...checkpoint,lease_renewed_at:stamp})}::jsonb`
   :sql`jsonb_set(run,'{lease_renewed_at}',to_jsonb(${stamp}::text))`
  const result=await sql`UPDATE public.today_system_c_run SET run=${next}
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${id}::uuid
    AND run->>'state'='running' RETURNING id`.execute(this.db)
  return result.rows.length===1
 }
 private async recoverableOutput(scope:LagebildScope,day:string,restoreMissingLayer=false):Promise<{id:string}|undefined>{
  return (await sql<{id:string}>`SELECT r.id FROM public.today_system_c_run r
    LEFT JOIN public.today_system_c_run snapshot ON snapshot.tenant_id=r.tenant_id AND snapshot.user_id=r.user_id AND snapshot.id=r.snapshot_run_id
    WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid
     AND r.output IS NOT NULL
     AND ((r.run->>'state'='deferred' AND r.run->>'model_requested'='true'
       AND r.run->'limitations' @> '["SNAPSHOT_CHANGED_OR_PRIVATE"]'::jsonb)
      OR (${restoreMissingLayer} AND r.run->>'state'='ok'))
     AND coalesce(r.input_snapshot,snapshot.input_snapshot)->'packet'->>'date'=${day}
     AND NOT EXISTS(SELECT 1 FROM public.today_system_c_run newer WHERE newer.tenant_id=r.tenant_id AND newer.user_id=r.user_id
       AND newer.id<>r.id AND newer.run->>'state'='ok' AND(newer.run->>'started_at')::timestamptz>=(r.run->>'started_at')::timestamptz)
    ORDER BY r.created_at DESC,r.id DESC LIMIT 1`.execute(this.db)).rows[0]
 }
 private latest(scope:LagebildScope){return readLatestSystemCEditorialRun(this.db,scope)}
 private async latestBuilt(scope:LagebildScope){
  return (await sql<{run:{state:TodayEditorialRun['state'];estimated_tokens:number;source_dirty_version?:string|null}}>`
   SELECT run FROM public.today_system_c_run WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
    AND (run->>'estimated_tokens')::int>0 ORDER BY created_at DESC,id DESC LIMIT 1`.execute(this.db)).rows[0]?.run
 }
 /** Real attempts, completed no-call checks, and deferred runs advance cadence. Predicate mirrors partial index idx_today_system_c_cadence_start_v2 (V20261219123000); change both together. */
 private async lastCadenceStart(scope:LagebildScope){return (await sql<{started_at:string|null}>`SELECT max(run->>'started_at') started_at
  FROM public.today_system_c_run WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
   AND ${systemCEditorialAttempt}
   AND (run->>'model_requested'='true' OR run->>'state' IN ('unchanged','skipped_empty','deferred'))`.execute(this.db)).rows[0]?.started_at??null}
 private async dirtyPaceState(scope:LagebildScope,now:Date,schedule:SystemCSchedule){
  const {day,from,to}=systemCTokenWindow(now)
  const runTokens=sql`(run#>>'{tokens,total}')::bigint`
  const row=(await sql<{n:string;started_at:string|null;token_sum:string|null;token_runs:string}>`
   SELECT count(*) FILTER (WHERE run->>'state'='ok' OR ${runTokens}>0)::text n,
    max(run->>'started_at') started_at,
    sum(${runTokens}) FILTER (WHERE ${runTokens}>0)::text token_sum,
    count(*) FILTER (WHERE ${runTokens}>0)::text token_runs
   FROM public.today_system_c_run WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
    AND (run->>'started_at')::timestamptz>=${from} AND (run->>'started_at')::timestamptz<${to}
    AND run->>'model_requested'='true'`.execute(this.db)).rows[0]
  let meanRunTokens=Number(row.token_sum)/Math.max(1,Number(row.token_runs))
  if(meanRunTokens===0){
   const previous=(await sql<{tokens:string}>`
    SELECT ${runTokens}::text tokens FROM public.today_system_c_run
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
     AND (run->>'started_at')::timestamptz<${from} AND run->>'model_requested'='true' AND ${runTokens}>0
    ORDER BY (run->>'started_at')::timestamptz DESC,id DESC LIMIT 1`.execute(this.db)).rows[0]
   meanRunTokens=Number(previous?.tokens??0)
  }
  const usedTokens=(await this.dayTokens(scope,from,to)).tokens
  const end=routineLocalTimeToDate(day,schedule.preparation_to??'23:00','Europe/Vienna')
  return {last:row.started_at,pace:systemCDirtyPace(now,end,Number(row.n),schedule,usedTokens,meanRunTokens)}
 }
 private async dirtyPaceFloor(scope:LagebildScope,now:Date,schedule:SystemCSchedule){
  const state=await this.dirtyPaceState(scope,now,schedule)
  return state.last?ms(state.last)+state.pace*60000:0
 }
 /** Only the explicit Today button records a paid owner intent. Old open callers are harmless. */
 async request(scope:LagebildScope,trigger:'open'|'on_demand'){
  this.assert(scope)
  if(trigger==='open'||await this.testUser(scope))return {queued:false}
  await this.expireStaleRuns(scope,this.now())
  const rows=await sql`UPDATE public.lagebild_section SET payload=jsonb_set(payload,'{system_c_request}',${JSON.stringify({trigger,requested_at:this.now().toISOString()})}::jsonb)
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today' AND payload IS NOT NULL RETURNING id`.execute(this.db)
  return {queued:rows.rows.length>0}
 }
 /** Read refreshes advance as_of, not business dirty_version. Keep each completed check's version
  * in internal run JSON: content-deduplicated snapshots can point to an older identical packet. */
 private async sourceEventDue(scope:LagebildScope,dirtyVersion:unknown):Promise<boolean>{
  const previous=(await sql<{version:string|null}>`SELECT coalesce(r.run->>'source_dirty_version',coalesce(r.input_snapshot,s.input_snapshot)->>'today_dirty_version') AS version
   FROM public.today_system_c_run r LEFT JOIN public.today_system_c_run s
    ON s.tenant_id=r.tenant_id AND s.user_id=r.user_id AND s.id=r.snapshot_run_id
   WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid
    AND coalesce(r.run->>'source_dirty_version',coalesce(r.input_snapshot,s.input_snapshot)->>'today_dirty_version') IS NOT NULL
   ORDER BY r.created_at DESC,r.id DESC LIMIT 1`.execute(this.db)).rows[0]?.version
  return /^\d+$/.test(String(previous))&&/^\d+$/.test(String(dirtyVersion))&&BigInt(String(dirtyVersion))>BigInt(previous!)
 }
 /** Queue payloads are reauthorized through the same membership resolver as the raw builder. */
 async runForOwner(scope:LagebildScope){
  // The existing worker owns this job. Lower its CPU priority without another worker or a load veto.
  // Keep the lower priority: restoring it could raise a concurrent job's priority mid-run.
  try{if(getPriority(0)<15)setPriority(0,15)}catch(error){console.error('[system-c] could not lower worker CPU priority',error)}
  const context=await new TenantAccessService({db:this.db}).resolveTenantContextFresh({requestedTenantId:scope.tenantId,userId:scope.userId})
  if(!context.memberships.some(m=>m.tenant_id===scope.tenantId))throw new Error('SYSTEM_C_MEMBERSHIP_REVOKED')
  return runWithDatabaseTenantContext({...scope,tenantRole:context.tenantRole,isPlatformAdmin:false},()=>this.run(scope))
 }
 /** `keep` names the owners this runs for by itself; whoever pressed the button is served as well. */
 async dueOwners(tenantIds:string[],allowAll:boolean,keep?:(scopes:LagebildScope[])=>Promise<LagebildScope[]>):Promise<LagebildScope[]>{
  if(!tenantIds.length&&!allowAll)return []
  const saved=(await sql<{tenant_id:string;user_id:string;requested:boolean}>`SELECT tenant_id,user_id,
   (jsonb_typeof(payload->'system_c_request')='object') IS TRUE AS requested FROM public.lagebild_section WHERE section='today' AND payload IS NOT NULL
   AND (${allowAll} OR tenant_id::text=ANY(${tenantIds}::text[])) ORDER BY tenant_id,user_id`.execute(this.db)).rows
  const owners=saved.map(row=>({tenantId:row.tenant_id,userId:row.user_id}))
  const kept=keep?new Set((await keep(owners)).map(scope=>`${scope.tenantId}:${scope.userId}`)):null
  const due:LagebildScope[]=[]
  for(const [index,scope] of owners.entries()){
   if(kept&&!saved[index]!.requested&&!kept.has(`${scope.tenantId}:${scope.userId}`))continue
   // One owner's failure (e.g. FORBIDDEN from a missing role row) must never stop discovery for the owners after it.
   try{
    const context=await new TenantAccessService({db:this.db}).resolveTenantContextFresh({requestedTenantId:scope.tenantId,userId:scope.userId})
    if(!context.memberships.some(m=>m.tenant_id===scope.tenantId))continue
    await runWithDatabaseTenantContext({...scope,tenantRole:context.tenantRole,isPlatformAdmin:false},async()=>{
     try{await this.observeOwnerFreshness(scope)}catch(error){console.error('[system-c] freshness observation failed',{code:object(error).code??'SYSTEM_C_FRESHNESS_OBSERVATION_FAILED'})}
     if(await this.isDue(scope))due.push(scope)
    })
   }catch(error){console.error('[system-c] owner skipped in discovery',{tenant_id:scope.tenantId,user_id:scope.userId,code:(error as {code?:string}).code??'SYSTEM_C_DISCOVERY_FAILED'})}
  }
  return due
 }
 private async backoffActive(scope:LagebildScope,last:TodayEditorialRun|null,ownerRequest:boolean,schedule:SystemCSchedule,now:Date){
  if(ownerRequest)return false // A new button press may take over an expired lease/backoff.
  if(last?.state==='deferred_load'||ms(last?.backoff_until)<=now.getTime())return false
  if(await this.recoverableOutput(scope,localDay(now,(await this.routine(scope)).timezone??'Europe/Vienna')))return false // Publication recovery makes no provider request.
  if(!tokenDeferred(last))return true // Provider/quota backoff is independent of the automatic daily cap.
  const window=systemCTokenWindow(now)
  return systemCTokenAdmission(await this.observeTokenFuse(scope,window.from,window.to,schedule.max_tokens_per_day,window.day),schedule.max_tokens_per_day,'schedule').blocked
 }
 private pendingDue(pending:Record<string,any>,now:Date,schedule:SystemCSchedule){
  return now.getTime()-ms(pending.since)>=schedule.debounce_minutes*60000
 }
 private async isDue(scope:LagebildScope){
  const profile=await this.profile(scope);if(!profile.profile.is_enabled)return false
  const schedule=await this.schedule(scope,profile.profile.runtime_flags),routine=await this.routine(scope),now=this.now()
  await this.expireStaleRuns(scope,now)
  const last=await this.latest(scope)
  const row=await this.db.selectFrom('lagebild_section').select(['payload','as_of','dirty_version','state']).where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','today').executeTakeFirst()
  const payload=object(row?.payload),pending:Record<string,any>=last?.trigger==='open'?{}:object(payload.system_c_pending),storedRequest=object(payload.system_c_request)
  const request:Record<string,any>=storedRequest.trigger==='on_demand'?storedRequest:{}
  if(last?.state==='running')return false
  if(!schedule.enabled&&request.trigger!=='on_demand')return false
  if(await this.testUser(scope))return false
  if(request.trigger==='on_demand')return true
  const cadenceStart=await this.lastCadenceStart(scope)
  const dayChanged=systemCDayChanged(now,cadenceStart,routine)
  if(!working(now,schedule)&&!dayChanged)return false
  if(row?.state==='ready'&&payload.today&&!payload.system_c&&
   await this.recoverableOutput(scope,localDay(now,routine.timezone??'Europe/Vienna'),true))return true
  // Give an unrecorded wait one run to describe it; hold the resulting deferral until expiry.
  if(await this.backoffActive(scope,last,false,schedule,now))return last?.state==='failed'
  if(providerRetry(last))return true
  if(last?.model_requested&&now.getTime()-ms(last.started_at)<schedule.min_interval_minutes*60000)return false
  const scheduled=last?.state==='deferred_load'||systemCScheduledDue(now,cadenceStart,routine,schedule)
  if(last?.state==='deferred_load')return (this.hooks.load?.()??loadavg()[0])<=SYSTEM_C_LOAD_LIMIT||now.getTime()-ms(last.load_deferred_since??last.started_at)>=SYSTEM_C_MAX_LOAD_DEFERRAL_MS
  if(scheduled)return true
  if(!working(now,schedule))return false
  const changed=pending.input_hash?this.pendingDue(pending,now,schedule):await this.sourceEventDue(scope,row?.dirty_version)
  return Boolean(changed)&&now.getTime()>=await this.dirtyPaceFloor(scope,now,schedule)
 }
 async run(scope:LagebildScope):Promise<TodayEditorialRun|null>{
  this.assert(scope)
  const now=this.now(),profile=await this.profile(scope);if(!profile.profile.is_enabled)return null
  const schedule=await this.schedule(scope,profile.profile.runtime_flags),routine=await this.routine(scope),zone=routine.timezone??'Europe/Vienna'
  await this.expireStaleRuns(scope,now)
  const last=await this.latest(scope)
  if(last?.state==='running')return this.recordRunInProgress(scope,now,last.trigger,last.id)
  const row=await this.db.selectFrom('lagebild_section').select(['payload','as_of','dirty_version','state']).where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','today').executeTakeFirst()
  const payload=object(row?.payload);if(!row||!payload.today)return null
  const storedRequest=object(payload.system_c_request),request:Record<string,any>=storedRequest.trigger==='on_demand'?storedRequest:{}
  const pending:Record<string,any>=last?.trigger==='open'?{}:object(payload.system_c_pending)
  if(!schedule.enabled&&request.trigger!=='on_demand')return last
  const loadPending=last?.state==='deferred_load'
  const cadenceStart=await this.lastCadenceStart(scope),dayChanged=systemCDayChanged(now,cadenceStart,routine)
  const retry=providerRetry(last)
  const scheduled=retry||loadPending||systemCScheduledDue(now,cadenceStart,routine,schedule)
  const trigger:Trigger=request.trigger==='on_demand'?'on_demand':scheduled?'schedule':'dirty'
  if(await this.testUser(scope))return last
  if(trigger!=='on_demand'&&!working(now,schedule)&&!dayChanged)return last
  const restoreMissingLayer=!payload.system_c
  const missingLayerRecovery=trigger!=='on_demand'&&restoreMissingLayer
   ?await this.recoverableOutput(scope,localDay(now,zone),true):undefined
  // Restore an admitted edition as soon as its raw carrier is ready. Replay has no provider egress.
  if(row.state==='ready'&&missingLayerRecovery)return this.recoverStoredOutput(scope,missingLayerRecovery.id,true)
  if(await this.backoffActive(scope,last,trigger==='on_demand',schedule,now)){
   if(last?.state!=='failed')return last
   return this.deferBeforeInput(scope,now,zone,trigger,profile,{state:'deferred',backoff_until:last.backoff_until,
    limitations:[...last.limitations,`SYSTEM_C_BACKOFF: waiting until ${last.backoff_until}.`]})
  }
  if(trigger!=='on_demand'&&!retry&&last?.model_requested&&now.getTime()-ms(last.started_at)<schedule.min_interval_minutes*60000)return last
  // A raw Today job can call run() independently of isDue(). Keep the existing pending
  // clock without consuming dirty_version: once due, rebuild all current authorized inputs.
  if(trigger==='dirty'&&pending.input_hash&&pending.input_hash===last?.input_hash&&
     last?.limitations.includes('DEBOUNCED')&&!this.pendingDue(pending,now,schedule)){
   return captureLogolytics('knowledge',{tenantId:scope.tenantId},'sara.today.system_c.pending',async end=>{
    end({'sara.today.elapsed_ms':Math.max(0,this.now().getTime()-now.getTime()),'sara.today.input_build_ms':0})
    return last
   })
  }
  if(!scheduled&&!request.trigger&&(!working(now,schedule)||!pending.input_hash&&!await this.sourceEventDue(scope,row.dirty_version)||now.getTime()<await this.dirtyPaceFloor(scope,now,schedule)))return last
  const load=this.hooks.load?.()??loadavg()[0]
  if(trigger!=='on_demand'&&load>SYSTEM_C_LOAD_LIMIT){
   const since=loadPending?last.load_deferred_since??last.started_at:now.toISOString()
   if(now.getTime()-ms(since)<SYSTEM_C_MAX_LOAD_DEFERRAL_MS){
    // A heartbeat can rediscover this owner, but the first deferral's clock must never reset.
    if(loadPending)return last
    return this.deferLoad(scope,now,zone,trigger,profile,String(row.dirty_version),load,since)
   }
  }
  if(trigger!=='on_demand'){
   const recoverable=restoreMissingLayer?missingLayerRecovery:await this.recoverableOutput(scope,localDay(now,zone))
   if(recoverable)return this.recoverStoredOutput(scope,recoverable.id,restoreMissingLayer)
  }
  if(trigger!=='on_demand'&&!retry&&!loadPending){
   const built=await this.latestBuilt(scope),dirtyVersion=String(row.dirty_version)
   if(built?.state==='deferred'&&built.estimated_tokens>systemCPacketBudget(profile).effective&&built.source_dirty_version===dirtyVersion){
    return this.deferBeforeInput(scope,now,zone,trigger,profile,{state:'deferred',backoff_until:null,
     limitations:[`UNCHANGED_SOURCES_SINCE_DEFERRAL: ${dirtyVersion}`]},dirtyVersion)
   }
  }
  const from=routineLocalTimeToDate(localDay(now,zone),'00:00',zone)
  const count=(await sql<{n:string}>`SELECT count(*)::text n FROM public.today_system_c_run WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
   AND (run->>'started_at')::timestamptz>=${from} AND run->>'model_requested'='true' AND (run->>'state'='ok' OR coalesce((run#>>'{tokens,total}')::bigint,0)>0)`.execute(this.db)).rows[0]
  const daily=await this.dayCost(scope,from)
  const tokenWindow=systemCTokenWindow(now),dayTokens=await this.observeTokenFuse(scope,tokenWindow.from,tokenWindow.to,schedule.max_tokens_per_day,tokenWindow.day)
  const tokenAdmission=systemCTokenAdmission(dayTokens,schedule.max_tokens_per_day,trigger)
  // Token Plan is flat-rate: unknown USD pricing is not a veto; native token/day admission below remains authoritative.
  const tokenGovernedFlatRate=profile.profile.provider==='tokenplan'
  const denied=trigger==='on_demand'?null:Number(count.n)>=schedule.max_runs_per_day?'DAILY_RUN_LIMIT':daily.cost>=schedule.daily_limit_usd?'DAILY_USD_LIMIT':daily.unknown&&!tokenGovernedFlatRate?'COST_UNKNOWN':null
  const tokenAccounting=dayTokens.unknown?`DAILY_TOKEN_ESTIMATED: ${tokenNote(dayTokens,schedule.max_tokens_per_day,tokenWindow.day)}`:null
  if(tokenAdmission.blocked||denied){
   const limitations=tokenAdmission.blocked?[`${tokenAdmission.reason}: ${tokenNote(dayTokens,schedule.max_tokens_per_day,tokenWindow.day)}`]:[]
   if(denied)limitations.push(denied)
   if(tokenAccounting&&!tokenAdmission.blocked)limitations.push(tokenAccounting)
   const staleEdition=await this.observeStaleEdition(scope,payload,last,now,routine,schedule)
   if(staleEdition)limitations.push(staleEdition)
   return this.deferBeforeInput(scope,now,zone,trigger,profile,{state:'deferred',limitations,backoff_until:this.admissionBackoff(now,schedule,tokenWindow)})
  }
  const claim=await this.claimRun(scope,this.now(),trigger)
  if(claim.state==='unchanged')return claim
  const phase_ms:Record<string,number>={admission:Math.max(0,ms(claim.started_at)-now.getTime())}
  const releaseAndReturnLast=async(reason:string)=>{
   // The claim was abandoned before the owner intent was served.
   await this.releaseClaim(scope,claim.id,reason,phase_ms)
   return last
  }
  let refreshing=false
  const pulse=setInterval(()=>{
   if(refreshing)return
   refreshing=true
   this.renew(scope,claim.id).catch(()=>console.error('[system-c] lease refresh unavailable')).finally(()=>{refreshing=false})
  },SYSTEM_C_LEASE_MS/3)
  pulse.unref()
  return captureLogolytics('knowledge',{tenantId:scope.tenantId,jobId:claim.id},'sara.today.system_c',async ()=>{
   const packetBudget=systemCPacketBudget(profile)
   const buildStart=this.now().getTime()
   let input=await timeLogolytics('sara.today.system_c.input',()=>this.hooks.input?.(scope,now,zone,packetBudget)
    ??new SystemCInputBuilder(this.db).build(scope,now,zone,packetBudget))
    .finally(()=>{phase_ms.input_build=Math.max(0,this.now().getTime()-buildStart)})
   input.today_dirty_version??=String(row.dirty_version)
   if(input.today_dirty_version!==String(row.dirty_version))return releaseAndReturnLast(`DIRTY_VERSION_CHANGED: ${row.dirty_version} -> ${input.today_dirty_version}`)
   input.editorial_settings=await new SystemCSettingsService(this.db).read(scope)
   const prefix=input.editorial_settings.include_sara_persona?await (this.hooks.prefix??loadSystemCOwnerPrefix)(this.db,scope):''
   input.owner_prompt_prefix=prefix
   const p=profile.profile
   const generation=[systemCMessages(input,prefix)[0].content,p.provider,p.model,p.reasoning_effort,p.thinking_enabled,p.thinking_config,p.max_tokens,p.temperature,p.top_p]
   const generationHash=(hash:string)=>createHash('sha256').update(systemCStableJson([hash,...generation])).digest('hex')
   input.input_hash=generationHash(input.input_hash)
   if(input.content_hash!==undefined)input.content_hash=generationHash(input.content_hash)
   const previous=object(payload.system_c).version===1?payload.system_c as SystemCLayer:null
   const unchangedContent=trigger!=='on_demand'&&input.content_hash!==undefined&&previous?.content_hash===input.content_hash
   if(!unchangedContent)input=keepSystemCHandles(input,await new SystemCInputBuilder(this.db).knownHandles(scope,input.input_hash))
   const run:TodayEditorialRun={phase_ms,id:claim.id,input_hash:input.input_hash,started_at:claim.started_at,finished_at:null,state:'running',trigger,
    model:null,thinking:p.thinking_enabled?p.reasoning_effort??'provider_default':'off',duration_ms:0,input_counts:{...Object.fromEntries([...new Set(input.packet.sources.map(s=>s.kind))].map(kind=>[kind,input.packet.sources.filter(s=>s.kind===kind).length])),Wissen:input.packet.knowledge.length},
    input_available_counts:input.available_counts,input_caps:input.caps,estimated_tokens:input.estimated_tokens,output_counts:{},
    tokens:{input:0,output:0,cache:0,fresh:0,total:0},cost_usd:0,model_requested:false,discarded_refs:0,discarded_matters:0,guards:[],limitations:[...input.packet.limitations],backoff_until:null}
   if(dayChanged&&trigger==='schedule')run.limitations.push(`LOCAL_DAY_ROLLOVER: ${input.packet.date}; ${zone}`)
   if(tokenAccounting)run.limitations.push(tokenAccounting)
   if(trigger==='on_demand')run.limitations.push(`OWNER_REQUESTED_EDITION: explicit owner request; automatic daily caps do not block it; unchanged input remains free; ${tokenNote(dayTokens,schedule.max_tokens_per_day,tokenWindow.day)}`)
   if(daily.unknown&&tokenGovernedFlatRate)run.limitations.push(`TOKEN_PLAN_USD_UNPRICED: ${daily.unknown} daily cost records unresolved, known USD subtotal ${daily.cost}; flat-rate admission is governed by max_tokens_per_day ${schedule.max_tokens_per_day}, not unknown USD pricing.`)
   const staleEdition=await this.observeStaleEdition(scope,payload,last,now,routine,schedule)
   if(staleEdition)run.limitations.push(staleEdition)
   const emptyAutomatic=trigger!=='on_demand'&&input.packet.sources.length===0
   let mode:'unchanged'|'skipped_empty'|'deferred'|'generate'=unchangedContent?'unchanged':emptyAutomatic?'skipped_empty':previous?.input_hash===input.input_hash?'unchanged':input.over_budget?'deferred':'generate'
   if(unchangedContent)run.limitations.push(`UNCHANGED_INPUT: ${input.content_hash}`)
   if(emptyAutomatic)run.limitations.push('EMPTY_INPUT: 0 sources; automatic model call skipped; raw Today remains available.')
   let debounced=false
   if(mode==='generate'&&!scheduled&&trigger!=='on_demand'&&(pending.input_hash!==input.input_hash||!this.pendingDue(pending,now,schedule))){
    if(pending.input_hash===input.input_hash&&last?.input_hash===input.input_hash)return releaseAndReturnLast(`PENDING_INPUT_ALREADY_BUILT: ${input.input_hash}`)
    await this.patch(scope,{system_c_pending:{input_hash:input.input_hash,since:now.toISOString()}})
    mode='deferred';debounced=true;run.limitations.push('DEBOUNCED')
   }
   run.state=mode==='generate'?'running':mode
   if(mode==='generate')run.lease_renewed_at=this.now().toISOString()
   const saved=await new SystemCInputBuilder(this.db).saveSnapshot(scope,input,todayEditorialRunSchema.parse(run))
   if(!saved)return this.latest(scope)
   if(mode!=='generate'){
    if(!debounced&&request.trigger)await this.consumeRequest(scope,request)
    return this.finish(scope,input,run,!debounced?{system_c_pending:null}:{})
   }
   // Recheck after the unique running-row claim: a competing finished run cannot slip past the daily/minimum spacing gate.
   const claimed=(await sql<{n:string;previous:string|null}>`SELECT count(*) FILTER(WHERE run->>'state'='ok' OR coalesce((run#>>'{tokens,total}')::bigint,0)>0)::text n,max(run->>'started_at') previous FROM public.today_system_c_run
     WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND (run->>'started_at')::timestamptz>=${from} AND run->>'model_requested'='true'`.execute(this.db)).rows[0]
   const retryingLastAttempt=retry&&ms(claimed.previous)<=ms(last?.started_at)
   if(trigger!=='on_demand'&&(Number(claimed.n)>=schedule.max_runs_per_day||!retryingLastAttempt&&ms(claimed.previous)>now.getTime()-schedule.min_interval_minutes*60000)){
    run.state='deferred';run.limitations.push('CONCURRENT_ADMISSION_DEFERRED')
    run.backoff_until=new Date(Math.max(now.getTime()+60000,ms(claimed.previous)+schedule.min_interval_minutes*60000)).toISOString()
    return this.finish(scope,input,run,{})
   }
   // Recount native attempts immediately before egress; the row claim above serializes this owner's exception.
   const latestTokens=await this.observeTokenFuse(scope,tokenWindow.from,tokenWindow.to,schedule.max_tokens_per_day,tokenWindow.day)
   const latestAdmission=systemCTokenAdmission(latestTokens,schedule.max_tokens_per_day,trigger)
   if(latestAdmission.blocked){
    run.state='deferred';run.limitations.push(`${latestAdmission.reason}: ${tokenNote(latestTokens,schedule.max_tokens_per_day,tokenWindow.day)}`)
    run.backoff_until=this.admissionBackoff(now,schedule,tokenWindow)
    return this.finish(scope,input,run,{})
   }
   if(trigger==='on_demand'&&!await this.consumeRequest(scope,request)){
    run.state='deferred';run.limitations.push('SYSTEM_C_INTENT_CHANGED')
    return this.finish(scope,input,run,{})
   }
   if(latestTokens.pending)run.limitations.push(`DAILY_TOKEN_USAGE_PENDING: ${tokenNote(latestTokens,schedule.max_tokens_per_day,tokenWindow.day)}; already-started attempts are not a zero-token completion.`)
   if(latestAdmission.override){
    run.limitations.push('DAILY_TOKEN_OWNER_OVERRIDE',`DAILY_TOKEN_OWNER_OVERRIDE_NOTE: explicit owner request beyond the automatic budget; every new owner request remains allowed; ${tokenNote(latestTokens,schedule.max_tokens_per_day,tokenWindow.day)}`)
   }
   // Persist the captured intent and verify ownership before egress, including automatic runs.
   phase_ms.preparation=Math.max(0,this.now().getTime()-ms(run.started_at))
   if(!await this.renew(scope,run.id,run))return this.latest(scope)
   try{
    const modelStart=this.now().getTime()
    const response=await timeLogolytics('sara.today.system_c.model',()=>
     (this.hooks.model??generateSystemC)(this.db,scope,input,profile,prefix,run.id,AbortSignal.timeout(600000)))
     .finally(()=>{phase_ms.model=Math.max(0,this.now().getTime()-modelStart)})
    await this.recordUsage(scope,run)
    if(!await this.renew(scope,run.id,run))return this.latest(scope)
    try{await this.observeTokenFuse(scope,tokenWindow.from,tokenWindow.to,schedule.max_tokens_per_day,tokenWindow.day)}catch{console.error('[system-c] completed usage observation unavailable')}
    if(run.cost_usd===null)run.limitations.push('COST_UNKNOWN')
    const guardStart=this.now().getTime()
    const guarded=guardSystemC(response.final_text,response.stop_reason==='final'?'stop':response.stop_reason,input)
    phase_ms.guard=Math.max(0,this.now().getTime()-guardStart)
    run.guards=guarded.events;run.discarded_refs=guarded.discarded_refs;run.discarded_matters=guarded.discarded_matters
    if(!guarded.ok){run.state='failed';return this.finish(scope,input,run,{})}
    try{
     const published=await this.publishValidated(scope,input,run,guarded.editorial!)
     if(published)return published
    }catch(error){
     run.limitations.push(errorDetail(error))
    }
    run.state='deferred'
    run.output_counts=Object.fromEntries(SYSTEM_C_SECTIONS.map(section=>[section,
     guarded.editorial!.matters.filter(matter=>matter.section===section).length]))
    run.limitations.push('SNAPSHOT_CHANGED_OR_PRIVATE')
    return this.finish(scope,input,run,{},guarded.editorial!)
   }catch(error){
    const e=object(error),budget=findAIBudgetExceededError(error),status=Number(e.httpStatus??e.statusCode??e.status)
    const native=!budget&&status!==429?await this.lastProviderAttempt(scope,run.id).catch(()=>null):null
    const provider429=!budget&&(status===429||native?.http_status===429)
    run.state=budget||provider429||status===402?'deferred':'failed'
    if(provider429)run.limitations.push('SYSTEM_C_PROVIDER_HTTP_429: provider quota or rate limit; explicit owner requests cannot override the provider.')
    const httpStatus=native?.http_status??status
    if(run.state==='failed'&&(httpStatus>=500&&httpStatus<600||httpStatus===408||native?.terminal_status==='timed_out'||e.code==='PROVIDER_TIMEOUT'||e.name==='TimeoutError'))
     run.limitations.push('SYSTEM_C_PROVIDER_RETRY')
    const retry=Number(object(e.providerDetail).retryAfterMs??0)
    run.backoff_until=(budget?.resumeAt??new Date(this.now().getTime()+Math.max(300000,retry))).toISOString()
    run.limitations.push(errorDetail(error))
    await this.recordUsage(scope,run)
    try{await this.observeTokenFuse(scope,tokenWindow.from,tokenWindow.to,schedule.max_tokens_per_day,tokenWindow.day)}catch{console.error('[system-c] completed usage observation unavailable')}
    return this.finish(scope,input,run,{})
   }
  }).finally(()=>clearInterval(pulse)).catch(async error=>{
   await this.releaseClaim(scope,claim.id,`ERROR: ${errorDetail(error)}`,phase_ms)
   throw error
  })
 }
 private async claimRun(scope:LagebildScope,now:Date,trigger:Trigger):Promise<TodayEditorialRun>{
  const id=randomUUID()
  const run=this.preInputRun(id,now,trigger,['CLAIM',id],'running',[])
  // Return the conflicting row's ID in the same statement, while it still owns the index entry.
  const stored=(await sql<{id:string}>`INSERT INTO public.today_system_c_run AS active(id,tenant_id,user_id,input_hash,input_snapshot,run)
   VALUES(${id}::uuid,${scope.tenantId}::uuid,${scope.userId}::uuid,${run.input_hash},'{}'::jsonb,${JSON.stringify(run)}::jsonb)
   ON CONFLICT (tenant_id,user_id) WHERE run->>'state'='running'
   DO UPDATE SET run=active.run RETURNING id`.execute(this.db)).rows[0]
  return stored.id===id?run:this.recordRunInProgress(scope,now,trigger,stored.id)
 }
 private async recordRunInProgress(scope:LagebildScope,now:Date,trigger:Trigger,activeId:string){
  const run=this.preInputRun(randomUUID(),now,trigger,['RUN_IN_PROGRESS',activeId],'unchanged',[`RUN_IN_PROGRESS: ${activeId}`])
  this.complete(run)
  run.phase_ms={admission:run.duration_ms,input_build:0}
  await sql`INSERT INTO public.today_system_c_run(id,tenant_id,user_id,input_hash,snapshot_run_id,run)
   VALUES(${run.id}::uuid,${scope.tenantId}::uuid,${scope.userId}::uuid,${run.input_hash},${activeId}::uuid,${JSON.stringify(run)}::jsonb)`.execute(this.db)
  return run
 }
 private async releaseClaim(scope:LagebildScope,id:string,reason:string,phases:Record<string,number>){
  const finishedAt=this.now().toISOString()
  await sql`UPDATE public.today_system_c_run
   SET run=(run-'lease_renewed_at')||jsonb_build_object('state','unchanged','finished_at',${finishedAt}::text,
    'duration_ms',greatest(0,extract(epoch FROM (${finishedAt}::timestamptz-(run->>'started_at')::timestamptz))*1000),
    'phase_ms',${JSON.stringify(phases)}::jsonb,
    'limitations',jsonb_build_array('CLAIM_RELEASED',${reason}::text)||coalesce(nullif(run->'limitations','null'::jsonb),'[]'::jsonb))
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${id}::uuid
    AND run->>'finished_at' IS NULL`.execute(this.db)
 }
 private preInputRun(id:string,now:Date,trigger:Trigger,hashParts:unknown[],state:TodayEditorialRun['state'],limitations:string[]):TodayEditorialRun{
  const input_hash=createHash('sha256').update(systemCStableJson(hashParts)).digest('hex')
  return {id,input_hash,started_at:now.toISOString(),finished_at:null,trigger,state,limitations,
   model:null,thinking:null,duration_ms:0,input_counts:{},estimated_tokens:0,output_counts:{},tokens:{input:0,output:0,cache:0,fresh:0,total:0},
   cost_usd:0,model_requested:false,discarded_refs:0,discarded_matters:0,guards:[],backoff_until:null}
 }
 private admissionBackoff(now:Date,schedule:SystemCSchedule,window:ReturnType<typeof systemCTokenWindow>){
  const end=routineLocalTimeToDate(window.day,schedule.preparation_to??'23:00','Europe/Vienna')
  return (end>now?end:window.to).toISOString()
 }
 private async deferLoad(scope:LagebildScope,now:Date,zone:string,trigger:Trigger,profile:ResolvedRuntimeProfile,dirtyVersion:string,load:number,since:string){
  const deadline=new Date(ms(since)+SYSTEM_C_MAX_LOAD_DEFERRAL_MS).toISOString()
  const limitations=[`Cadence deferred for load1 ${load}; retry when load falls or at ${deadline} at the latest. Source input has not been read; owner-triggered runs bypass this deferral.`]
  return this.deferBeforeInput(scope,now,zone,trigger,profile,{state:'deferred_load',backoff_until:deadline,limitations,load_1m:load,load_deferred_since:since},dirtyVersion)
 }
 /** Persist the deferral through the existing carrier with an empty snapshot and no source reads. */
 private async deferBeforeInput(scope:LagebildScope,now:Date,zone:string,trigger:Trigger,profile:ResolvedRuntimeProfile,
  details:Pick<TodayEditorialRun,'state'|'backoff_until'|'limitations'|'load_1m'|'load_deferred_since'>,dirtyVersion?:string){
  const {limitations}=details
  const base=this.preInputRun(randomUUID(),now,trigger,[details.state,scope.tenantId,scope.userId,dirtyVersion??null,details.backoff_until,limitations],details.state,limitations)
  const input:SystemCInput={packet:{date:localDay(now,zone),snapshot_at:now.toISOString(),time_zone:zone,owner_importance_text:'',feedback:[],sources:[],knowledge:[],conflict_candidates:[],limitations},
   input_hash:base.input_hash,handle_map:{},test_count:0,omitted_count:0,estimated_tokens:0,token_counting_strategy:'conservative_estimate',over_budget:false,today_dirty_version:dirtyVersion}
  const run={...base,...details,model:details.state==='deferred_load'?profile.profile.model:null}
  await new SystemCInputBuilder(this.db).saveSnapshot(scope,input,todayEditorialRunSchema.parse(run))
  return this.finish(scope,input,run,{})
 }
 /** Claim exactly the captured intent before model I/O. Raw Today may rebuild independently. */
 private async consumeRequest(scope:LagebildScope,request:Record<string,unknown>):Promise<boolean>{
  const claimed=await sql`UPDATE public.lagebild_section SET payload=jsonb_set(payload,'{system_c_request}','null'::jsonb)
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today'
    AND payload->'system_c_request'=${JSON.stringify(request)}::jsonb RETURNING id`.execute(this.db)
  return claimed.rows.length===1
 }
 private async recoverStoredOutput(scope:LagebildScope,id:string,restoreMissingLayer:boolean){
  try{return await this.republish(scope,id,restoreMissingLayer)}
  catch(error){
   if(object(error).code!=='SNAPSHOT_CHANGED_OR_PRIVATE')throw error
   return this.latest(scope)
  }
 }
 /** Replay the stored validated output, with its original handles intact for feedback. */
 async republish(scope:LagebildScope,id:string,restoreMissingLayer=false):Promise<TodayEditorialRun|null>{
  this.assert(scope)
  const stored=(await sql<{run:unknown;output:unknown;input:unknown}>`
   SELECT r.run,r.output,coalesce(r.input_snapshot,s.input_snapshot) input FROM public.today_system_c_run r
   LEFT JOIN public.today_system_c_run s ON s.id=r.snapshot_run_id AND s.tenant_id=r.tenant_id AND s.user_id=r.user_id
   WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid AND r.id=${id}::uuid
  `.execute(this.db)).rows[0]
  if(!stored)return null
  const run=todayEditorialRunSchema.parse(stored.run)
  if(run.state==='ok'&&!restoreMissingLayer){
   if(!run.limitations.some(note=>note.startsWith('APPROVAL_UNAVAILABLE:')||note==='APPROVAL_PREPARATION_UNAVAILABLE'))return run
   // An explicit replay can repair missing offers on the current edition without
   // replacing its text, reopening decisions, handing B results off or calling a model.
   const carrier=sql`FROM public.lagebild_section WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
    AND section='today' AND state='ready' AND payload#>>'{system_c_run,id}'=${id}
    AND payload#>>'{system_c_run,state}'='ok' AND payload#>>'{system_c,input_hash}'=${run.input_hash}`
   const row=(await sql<{layer:SystemCLayer}>`SELECT payload->'system_c' layer ${carrier}`.execute(this.db)).rows[0]
   const layer=row?.layer
   if(!layer?.time_zone||layer.local_day!==localDay(this.now(),layer.time_zone)||this.db.isTransaction)
    throw new OperationError('The published edition changed','SNAPSHOT_CHANGED_OR_PRIVATE',409)
   const {ChatUserApprovalService}=await import('../chat/ChatUserApprovalService')
   const current=structuredClone(layer)
   for(const bucket of Object.values(current.sections))
    bucket.matters=bucket.matters.filter(matter=>matter.editorial_run_id===id)
   const write=await new ChatUserApprovalService(this.db).stagePreparedApprovals(scope,current)
   const failed=await this.db.transaction().execute(async tx=>{
    const locked=await sql`SELECT id ${carrier} AND payload->'system_c'=${JSON.stringify(layer)}::jsonb FOR UPDATE`.execute(tx)
    if(!locked.rows.length||layer.local_day!==localDay(this.now(),layer.time_zone!))
     throw new OperationError('The published edition changed','SNAPSHOT_CHANGED_OR_PRIVATE',409)
    return write(tx)
   })
   if(failed)throw new OperationError('Some prepared decisions remain unavailable','SYSTEM_C_APPROVAL_UNAVAILABLE',409)
   return run
  }
  const output=todayEditorialSchema.safeParse(stored.output)
  if((run.state!=='deferred'&&!(restoreMissingLayer&&run.state==='ok'))||!output.success)throw new OperationError('Run has no validated output to publish','SYSTEM_C_NO_VALIDATED_OUTPUT',409)
  run.limitations.push('PUBLICATION_STORED_OUTPUT_REVALIDATION: reusing validated output; no new provider request.')
  const original=stored.input as SystemCInput|null
  if(!original||original.input_hash!==run.input_hash||!Array.isArray(original.packet?.sources)||
    !Array.isArray(original.packet?.knowledge)||!original.handle_map)
   throw new OperationError('Stored input structure changed','SYSTEM_C_INPUT_STRUCTURE_CHANGED',409)
  const zone=(await this.routine(scope)).timezone??'Europe/Vienna'
  if(zone!==original.packet.time_zone)throw new OperationError('Today timezone changed since generation','SYSTEM_C_INPUT_STRUCTURE_CHANGED',409)
  const result=await this.publishValidated(scope,original,run,output.data)
  if(result)return result
  const concurrent=(await sql<{run:unknown}>`SELECT run FROM public.today_system_c_run
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${id}::uuid`.execute(this.db)).rows[0]
  const finished=todayEditorialRunSchema.safeParse(concurrent?.run)
  if(finished.success&&finished.data.state==='ok')return finished.data
  throw new OperationError('Current Today snapshot or source permissions changed','SNAPSHOT_CHANGED_OR_PRIVATE',409)
 }
 private async publicationRefused(scope:LagebildScope,original:SystemCInput,current:SystemCInput|undefined,run:TodayEditorialRun,
  reason:string,details:Record<string,unknown>):Promise<null>{
  let note=`SYSTEM_C_PUBLICATION_REFUSED: ${JSON.stringify({version:1,reason})}`
  try{note=`SYSTEM_C_PUBLICATION_REFUSED: ${JSON.stringify({version:1,reason,observed_at:this.now().toISOString(),
   start_run_hash:run.input_hash,start:publicationInputFacts(original),...(current?{current:publicationInputFacts(current)}:{}),...details})}`}catch{}
  run.limitations.push(note)
  // Persist for both the normal finish path and an operator replay that throws after refusal.
  // An ok run can outlive its Today layer. Read the carrier under the publication lock order.
  try{await sql`UPDATE public.today_system_c_run SET run=jsonb_set(run,'{limitations}',
   coalesce(run->'limitations','[]'::jsonb)||jsonb_build_array(${note}::text))
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${run.id}::uuid
    AND run->>'state'=${run.state}
    AND (run->>'state' IS DISTINCT FROM 'ok' OR ${run.id}::text IS DISTINCT FROM (
     SELECT l.payload->'system_c_run'->>'id' FROM public.lagebild_section l WHERE l.tenant_id=${scope.tenantId}::uuid
      AND l.user_id=${scope.userId}::uuid AND l.section='today' FOR SHARE
    ))`.execute(this.db)}catch{
   console.error('[system-c] publication refusal diagnostic could not be stored',{reason})
  }
  return null
 }
 /** Shared by the admission read and the atomic publication. Return the failing references, never their contents. */
 private publicationDenials(scope:LagebildScope,refs:string[],bDependencies:string[],omitted:string[]=[]){
  const objectRefs=objectRefsWithAliases([...refs,...omitted])
  const ids=(kind:string,list=refs)=>list.filter(ref=>ref.startsWith(kind+':')&&refUuid.test(ref)).map(ref=>ref.split(':')[1]!)
  const context=ids('calendar_event',omitted)
  return sql<{ref:string;reason:string}>`
   SELECT r.object_type||':'||r.object_id::text ref,CASE WHEN r.deleted_at IS NOT NULL THEN 'deleted' ELSE 'object_scope' END reason FROM public.object_ref r
    WHERE r.tenant_id=${scope.tenantId}::uuid AND (r.object_type||':'||r.object_id::text)=ANY(${objectRefs}::text[])
     AND (r.no_ai_usage OR r.deleted_at IS NOT NULL OR NOT coalesce(r.visibility_scope='tenant'
      OR(r.visibility_scope='scope' AND(r.owner_user_id=${scope.userId}::uuid OR r.creator_user_id=${scope.userId}::uuid)),false))
   UNION ALL SELECT 'calendar_event:'||requested.id::text,CASE WHEN event.id IS NOT NULL AND event.user_id IS DISTINCT FROM ${scope.userId}::uuid THEN 'calendar_scope'
    WHEN event.id IS NOT NULL AND event.deleted_at IS NULL AND NOT ${calendarEventActiveSql('event')} THEN 'calendar_disabled' ELSE 'calendar_source' END FROM unnest(${ids('calendar_event')}::uuid[]) requested(id)
    LEFT JOIN ${calendarOccurrenceRows(scope,{ids:ids('calendar_event')})} event ON event.tenant_id=${scope.tenantId}::uuid AND event.id=requested.id
    WHERE event.id IS NULL OR event.deleted_at IS NOT NULL OR event.user_id IS DISTINCT FROM ${scope.userId}::uuid OR NOT ${calendarEventActiveSql('event')}
   UNION ALL SELECT 'email_message:'||requested.id::text,CASE WHEN mail.deleted_at IS NOT NULL THEN 'deleted' WHEN mail.id IS NOT NULL THEN 'mailbox_scope' ELSE 'mailbox_source' END FROM unnest(${ids('email_message')}::uuid[]) requested(id)
    LEFT JOIN public.email_message mail ON mail.tenant_id=${scope.tenantId}::uuid AND mail.id=requested.id
    WHERE mail.id IS NULL OR mail.deleted_at IS NOT NULL OR NOT ${mailboxReadSourcePredicate({tenantId:'mail.tenant_id',ownerUserId:'mail.user_id',sourceAccountId:'mail.source_account_id'}, scope.userId, true)}
   UNION ALL SELECT 'calendar_event:'||wanted.id::text,'calendar_context' FROM unnest(${context}::uuid[]) wanted(id)
    LEFT JOIN ${calendarOccurrenceRows(scope,{ids:context})} event ON event.tenant_id=${scope.tenantId}::uuid AND event.id=wanted.id
    WHERE event.id IS NULL OR event.user_id IS DISTINCT FROM ${scope.userId}::uuid OR event.deleted_at IS NOT NULL
   UNION ALL SELECT 'chat_thread:'||wanted.id::text,'background_thread' FROM unnest(${ids('chat_thread',bDependencies)}::uuid[]) wanted(id)
    LEFT JOIN public.chat_threads source ON source.tenant_id=${scope.tenantId}::uuid AND source.id=wanted.id
      AND source.owner_user_id=${scope.userId}::uuid AND source.visibility='private' AND NOT source.is_archived WHERE source.id IS NULL
   UNION ALL ${unavailableTodayRuns(scope.tenantId,scope.userId,ids('agent_session_run',bDependencies))}
   UNION ALL SELECT 'artifact_instance:'||wanted.id::text,'background_document' FROM unnest(${ids('artifact_instance',bDependencies)}::uuid[]) wanted(id)
    LEFT JOIN public.artifact_instance source ON source.tenant_id=${scope.tenantId}::uuid AND source.id=wanted.id
      AND source.owner_user_id=${scope.userId}::uuid AND source.deleted_at IS NULL WHERE source.id IS NULL
   UNION ALL SELECT 'asset:'||wanted.id::text,'background_asset' FROM unnest(${ids('asset',bDependencies)}::uuid[]) wanted(id)
    LEFT JOIN public.assets source ON source.tenant_id=${scope.tenantId}::uuid AND source.id=wanted.id AND source.owner_id=${scope.userId}::uuid
      AND source.deleted_at IS NULL AND source.status<>'deleted' AND NOT source.no_ai_usage WHERE source.id IS NULL`
 }
 private async publicationSources(scope:LagebildScope,input:SystemCInput,run:TodayEditorialRun,original:SystemCInput=input){
  const handles=[...input.packet.sources,...input.packet.knowledge].map(source=>source.source)
  const sources=[...handles.map(handle=>input.handle_map[handle]),...[...original.packet.sources,...original.packet.knowledge]
   .map(row=>original.handle_map[row.source])].filter(Boolean)
  const retained=[...(input.owner_retained_matters??[]),...(original.owner_retained_matters??[])].flatMap(matterRefs)
  const refs=[...new Set([...sources.flatMap(publicationRefs),...retained])]
  const blocked=(await this.publicationDenials(scope,refs,[]).execute(this.db)).rows
  const contextOmissions=new Map<string,{revision:string;refs:Set<string>}>()
  if(!blocked.length)return {input,contextOmissions,blocked}
  const disabled=new Set(blocked.filter(row=>row.reason==='calendar_disabled').map(row=>row.ref))
  const documents=handles.map(handle=>input.handle_map[handle]).filter(source=>source?.kind==='B-Ergebnis'
   && /^b_result:[0-9a-f-]{36}$/i.test(source.ref)&&/^artifact_revision:[0-9a-f-]{36}$/i.test(source.original.source_ref??''))
  if(disabled.size&&documents.length){
   // This reserved manifest is reader context, not a claim-dependency graph. The document's own
   // source/subjects were reauthorized by the input builder; do not grant an event read here.
   const rows=(await sql<{id:string;revision:string;source_ref:string;causative_session_id:string|null;context:unknown}>`SELECT result.id,result.revision,result.source_ref,
    revision.causative_session_id,revision.source_manifest->'coverage'->'session_reader_sources' AS context
    FROM public.b_result result JOIN public.artifact_revision revision
     ON revision.tenant_id=result.tenant_id AND 'artifact_revision:'||revision.id::text=result.source_ref
    JOIN public.artifact_instance document ON document.tenant_id=revision.tenant_id AND document.id=revision.artifact_id
     AND document.owner_user_id=${scope.userId}::uuid AND document.deleted_at IS NULL
    WHERE result.tenant_id=${scope.tenantId}::uuid AND result.user_id=${scope.userId}::uuid
     AND result.id=ANY(${documents.map(source=>source.ref.split(':')[1]!)}::uuid[])
   `.execute(this.db)).rows
   for(const source of documents){
    const row=rows.find(row=>source.ref==='b_result:'+row.id&&source.original.revision===row.revision&&source.original.source_ref===row.source_ref)
    if(!row)continue
    const context=new Set(artifactSessionSourceRefs(row.context,row.causative_session_id))
    const primary=new Set([source.ref,row.source_ref,...(Array.isArray(source.original.admitted_subject_refs)?source.original.admitted_subject_refs:[])])
    const omitted=new Set(source.source_refs.filter(ref=>disabled.has(ref)&&context.has(ref)&&!primary.has(ref)))
    if(omitted.size)contextOmissions.set(source.ref,{revision:row.revision,refs:omitted})
   }
  }
  const projected=this.withoutPublicationContext(input,contextOmissions)
  if(contextOmissions.size)run.limitations.push(`B_RESULT_READER_CONTEXT_EXCLUDED: ${new Set([...contextOmissions.values()].flatMap(value=>[...value.refs])).size} disabled-calendar reader-context refs omitted from ${contextOmissions.size} independently readable B documents; document text and real source/subject checks unchanged; session reader context is not per-claim evidence. Disabled calendars remain unavailable.`)
  const bad=new Set(blocked.map(row=>row.ref)),count=(...reasons:string[])=>new Set(blocked.filter(row=>reasons.includes(row.reason)).map(row=>row.ref)).size
  const withheld=handles.filter(handle=>{const source=projected.handle_map[handle];return source&&publicationRefs(source).some(ref=>bad.has(ref))}).length
  run.limitations.push(`PUBLICATION_SOURCE_ADMISSION: ${withheld} catalogue sources withheld; ${count('calendar_source','calendar_disabled','calendar_scope')} calendar refs, ${count('mailbox_source','mailbox_scope')} mail refs, ${count('object_scope')} object-scope refs, ${count('deleted')} deleted refs unavailable at publication. Originals retained; no source policy bypass.`)
  return {input:projected,contextOmissions,blocked}
 }
 /** Publication-local copies only: never rewrite the stored packet, document or original B sentence. */
 private withoutPublicationContext(input:SystemCInput,omissions:Map<string,{revision:string;refs:Set<string>}>):SystemCInput {
  if(!omissions.size)return input
  return {...input,handle_map:Object.fromEntries(Object.entries(input.handle_map).map(([handle,source])=>{
   const omitted=omissions.get(source.ref)
   return [handle,omitted&&source.original.revision===omitted.revision
    ?{...source,source_refs:source.source_refs.filter(ref=>!omitted.refs.has(ref))}:source]
  }))}
 }
 private async publishValidated(scope:LagebildScope,original:SystemCInput,run:TodayEditorialRun,output:TodayEditorial):Promise<TodayEditorialRun|null>{
  for(let attempt=0;attempt<2;attempt++){
   const before=run.limitations.length
   const result=await this.publishValidatedAttempt(scope,original,run,output)
   if(result)return result
   const retry=run.limitations.slice(before).some(note=>note.startsWith('SYSTEM_C_PUBLICATION_REFUSED:')&&
    ['TODAY_VERSION_CHANGED_DURING_REBUILD','TODAY_CARRIER_CHANGED','CALENDAR_CARRIER_CHANGED','ATOMIC_PUBLICATION_FENCE_FAILED'].some(reason=>note.includes(`"reason":"${reason}"`)))
   if(!retry||attempt===1)return null
   run.limitations.push('PUBLICATION_REVALIDATION_RETRY: one fresh input/source revalidation after concurrent snapshot change; no new model call.')
  }
  return null
 }
 private async publishValidatedAttempt(scope:LagebildScope,original:SystemCInput,run:TodayEditorialRun,output:TodayEditorial):Promise<TodayEditorialRun|null>{
  let current:SystemCInput|undefined,stage='SNAPSHOT_READ',captured:unknown=null
  const refused=(reason:string,details:Record<string,unknown>={})=>this.publicationRefused(scope,original,current,run,reason,{captured,...details})
  try{
  const now=this.now()
  if(original.packet.date!==localDay(now,original.packet.time_zone))return refused('LOCAL_DAY_CHANGED')
  stage='CURRENT_INPUT_REBUILD'
  const phases:Record<string,number>=run.phase_ms??={}
  const packetBudget=systemCPacketBudget(await this.profile(scope))
  const rebuildStart=this.now().getTime()
  current=await timeLogolytics('sara.today.system_c.rebuild',()=>this.hooks.input?.(scope,now,original.packet.time_zone,packetBudget)
   ??new SystemCInputBuilder(this.db,new Set(original.mail_read_refs)).build(scope,now,original.packet.time_zone,packetBudget))
  const rebuilt=this.now().getTime()
  phases.input_rebuild=Math.max(0,rebuilt-rebuildStart)
  stage='SOURCE_ADMISSION'
  const admitted=await this.publicationSources(scope,current,run,original)
  phases.source_admission=Math.max(0,this.now().getTime()-rebuilt)
  current=admitted.input
  stage='SNAPSHOT_READ'
  const snapshots=await this.db.selectFrom('lagebild_section').select(['section','dirty_version','as_of','state',sql<string|null>`payload->'system_c'->>'editorial_built_at'`.as('editorial_built_at'),
    sql<string|null>`payload->'build_info'->>'schema_version'`.as('build_schema'),sql<SystemCLayer|null>`payload->'system_c'`.as('previous_layer')])
   .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','in',['today','calendar']).execute()
  const today=snapshots.find(row=>row.section==='today'),calendar=snapshots.find(row=>row.section==='calendar')
  captured=snapshots.map(({previous_layer,...snapshot})=>snapshot)
  if(!today?.as_of)return refused('TODAY_SNAPSHOT_MISSING')
  if(today.state!=='ready')return refused('TODAY_NOT_READY')
  if(today.build_schema!==null&&today.build_schema!=='1')return refused('TODAY_SCHEMA_CHANGED')
  stage='OUTPUT_REVALIDATION'
  const denied=new Map(admitted.blocked.map(row=>[row.ref,row.reason]))
  const rebuiltInput=current
  const initial=this.withoutPublicationContext(original,admitted.contextOmissions)
  // A concurrent withdrawal invalidates only its dependents. Reproject the same answer and snapshot;
  // each pass must remove a previously admitted reference. No new input build or model request.
  for(;;){
  const loss=(refs:string[])=>denied.size?objectRefsWithAliases(refs).map(ref=>denied.get(ref)).find(reason=>reason!==undefined):undefined
  const blockedHandle=(h:number)=>rebuiltInput.handle_map[h]&&loss(publicationRefs(rebuiltInput.handle_map[h]))
  const removed=new Map<string,string>()
  const keep=(matter:SystemCResolvedMatter)=>{
   const reason=loss(matterRefs(matter))
   if(reason)removed.set(matter.matter_key,reason)
   return !reason
  }
  for(const entry of original.owner_retained_matters??[])keep(entry)
  current={...rebuiltInput,packet:{...rebuiltInput.packet,
   sources:rebuiltInput.packet.sources.filter(row=>!blockedHandle(row.source)),
   knowledge:rebuiltInput.packet.knowledge.filter(row=>!blockedHandle(row.source)),
   feedback:rebuiltInput.packet.feedback.filter((row:any)=>!blockedHandle(row.handle))},
   owner_retained_matters:rebuiltInput.owner_retained_matters?.filter(keep)}
  const safeOutput={...output,matters:output.matters.filter(matter=>{
   const reason=loss(matter.source_refs.flatMap(h=>initial.handle_map[h]?publicationRefs(initial.handle_map[h]):[]))
   if(reason)removed.set(matter.matter_key,reason)
   return !reason
  })}
  const rebound=revalidateSystemC(initial,current,safeOutput)
  const guarded=guardSystemC(JSON.stringify(rebound.editorial),'stop',current,true)
  if(!guarded.ok)return refused('REVALIDATED_OUTPUT_REJECTED',{dropped_matters:rebound.mattersDropped,
   guard_counts:Object.fromEntries([...new Set(guarded.events.map(event=>event.gate))].map(gate=>[gate,guarded.events.filter(event=>event.gate===gate).length]))})
  stage='LAYER_RESOLUTION'
  const previous=object(today.previous_layer).version===1?today.previous_layer:null
  let fallbackGreeting:SystemCLayer['greeting']=null
  if(!guarded.greeting_valid&&!(previous&&systemCGreetingForDay(previous.greeting,previous.editorial_built_at,now.toISOString(),current.editorial_locale))){
   const day=localDay(now,'Europe/Vienna')
   const from=routineLocalTimeToDate(day,'00:00','Europe/Vienna'),to=routineLocalTimeToDate(addDay(day,1),'00:00','Europe/Vienna')
   const candidates=(await sql<{greeting:unknown;built_at:string;handle_map:SystemCInput['handle_map']}>`
    SELECT r.output->'greeting' greeting,r.run->>'finished_at' built_at,
     coalesce(r.input_snapshot,s.input_snapshot)->'handle_map' handle_map
    FROM public.today_system_c_run r LEFT JOIN public.today_system_c_run s
     ON s.tenant_id=r.tenant_id AND s.user_id=r.user_id AND s.id=r.snapshot_run_id
    WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid AND r.run->>'state'='ok'
     AND (r.run->>'finished_at')::timestamptz>=${from.toISOString()}::timestamptz
     AND (r.run->>'finished_at')::timestamptz<${to.toISOString()}::timestamptz
     AND coalesce(r.output->'greeting'->>'text','')<>''
    ORDER BY (r.run->>'finished_at')::timestamptz DESC,r.id DESC`.execute(this.db)).rows
   for(const candidate of candidates){
    const parsed=todayEditorialSchema.shape.greeting.safeParse(candidate.greeting)
    if(!parsed.success||!candidate.handle_map)continue
    const handles=parsed.data.source_refs.map(handle=>candidate.handle_map[handle])
    if(handles.some(handle=>!handle))continue
    fallbackGreeting=systemCGreetingForDay({...parsed.data,source_refs:[...new Set(handles.flatMap(handle=>[handle.ref,...handle.source_refs]))]},candidate.built_at,now.toISOString(),current.editorial_locale)
    if(fallbackGreeting)break
   }
  }
  // Fingerprint the input that generated the edition. Revalidation can see facts the model never received.
  const layer=resolveSystemC({...current,input_hash:original.input_hash,content_hash:original.content_hash},guarded,this.now().toISOString(),previous,fallbackGreeting)!
  // The previous layer, including its greeting and expired entries, may have supplied fallback prose.
  for(const bucket of Object.values(layer.sections))bucket.matters=bucket.matters.filter(keep)
  layer.history=layer.history.filter(entry=>!loss(entry.source_refs))
  layer.calendar_judgments=layer.calendar_judgments.filter(entry=>!loss(entry.event_sources))
  if(layer.greeting&&loss(layer.greeting.source_refs))layer.greeting=null
  // A removed matter that a fresh answer entry replaces under the same key was not lost.
  for(const bucket of Object.values(layer.sections))for(const matter of bucket.matters)removed.delete(matter.matter_key)
  if(removed.size){
   layer.covered_refs=[...new Set([...Object.values(layer.sections).flatMap(b=>b.matters.flatMap(m=>m.source_refs)),
    ...layer.history.flatMap(entry=>entry.source_refs)])]
   layer.withdrawn_sources=[...removed.values()].map(reason=>reason==='deleted'?'deleted':
    reason==='object_scope'||reason==='mailbox_scope'||reason==='calendar_scope'?'access':'unavailable')
  }
  // A revised B result still exists: only its entry waits for the next edition, its raw rows stay.
  const gone=[...denied].flatMap(([ref,reason])=>reason==='background_changed'?[]:[ref])
  if(gone.length)layer.unavailable_refs=objectRefsWithAliases(gone)
  const currentKeys=new Set(guarded.editorial!.matters.map(matter=>matter.matter_key))
  for(const bucket of Object.values(layer.sections))for(const matter of bucket.matters)
   if(currentKeys.has(matter.matter_key))matter.editorial_run_id=run.id
  const retained=guarded.editorial!
  const usedHandles=[...retained.greeting.source_refs,...retained.matters.flatMap(m=>[...m.source_refs,...m.items.map(item=>item.source_ref)]),
   ...retained.history.flatMap(h=>h.source_refs),...retained.calendar_judgments.flatMap(j=>j.event_sources)]
  const dependencies=[...new Set([...usedHandles.flatMap(handle=>{
   const source=current!.handle_map[handle];return source?publicationRefs(source):[]
  }),...layer.covered_refs,...(layer.greeting?.source_refs??[]),...layer.calendar_judgments.flatMap(j=>j.event_sources)])]
  const omittedContextRefs=[...new Set([...admitted.contextOmissions].flatMap(([ref,value])=>denied.has(ref)?[]:[...value.refs]))]
  const objectRefs=objectRefsWithAliases([...dependencies,...omittedContextRefs])
  const systemCSourceRefs=objectRefsWithAliases([
   ...Object.values(current.handle_map).flatMap(source=>loss(publicationRefs(source))?[]:publicationRefs(source)),...objectRefs,
  ])
  // Only real, retained section entries count as delivery; history/greeting alone never do.
  const placedRefs=new Set(Object.values(layer.sections).flatMap(section=>section.matters.flatMap(matter=>
   [...matter.source_refs,...matter.items.flatMap(item=>[item.ref,...item.source_refs])])))
  const bSources=new Map(Object.values(current.handle_map).filter(source=>source.kind==='B-Ergebnis'
   && /^b_result:[0-9a-f-]{36}$/i.test(source.ref) && placedRefs.has(source.ref)).map(source=>[source.ref.split(':')[1]!,source]))
  const bIds=[...bSources.keys()].sort()
  const bDependencies=[...new Set([...bSources.values()].flatMap(source=>source.source_refs))]
  const unavailable=this.publicationDenials(scope,dependencies,bDependencies,omittedContextRefs)
  const pendingB=current.packet.sources.filter(source=>source.kind==='B-Ergebnis' && !placedRefs.has(current!.handle_map[source.source].ref)
   && ['neu','eingeordnet'].includes(current!.handle_map[source.source].original.state)).length
  const dropped=output.matters.length-safeOutput.matters.length+rebound.mattersDropped+rebound.editorial.matters.length-guarded.editorial!.matters.length
  const limitations=run.limitations.filter(value=>value!=='SNAPSHOT_CHANGED_OR_PRIVATE')
  if(!layer.greeting){
   const greetingGuards=run.guards.some(event=>event.gate==='G8')?run.guards:guarded.events
   limitations.push(`GREETING_NONE_VALID_TODAY: ${[...new Set(greetingGuards.filter(event=>event.gate==='G8').flatMap(event=>event.reasons??[]))].join(',')}`)
  }
  if(pendingB)limitations.push(`B_RESULT_PENDING: ${pendingB} admitted ledger results not placed in this edition; originals remain pending for later C selection, without displayed transition or A handoff.`)
  if(dropped)limitations.push(`${dropped} of ${output.matters.length} entries dropped: refs or business state changed`)
  phases.revalidation=Math.max(0,this.now().getTime()-now.getTime())
  // Prepare against the revalidated layer without holding carrier locks. No page
  // can observe the new edition before its available decisions are committed.
  let publishApprovals:((tx:Kysely<Database>)=>Promise<number>)|undefined
  if(Object.values(layer.sections).some(bucket=>bucket.matters.some(matter=>matter.proposed_effects?.length))){
   stage='APPROVAL_PREPARATION'
   const start=this.now().getTime()
   try{
    if(this.db.isTransaction)throw new Error('SYSTEM_C_PREPARATION_REQUIRES_OUTSIDE_TRANSACTION')
    const {ChatUserApprovalService}=await import('../chat/ChatUserApprovalService')
    publishApprovals=await new ChatUserApprovalService(this.db).stagePreparedApprovals(scope,layer)
   }catch{
    limitations.push('APPROVAL_PREPARATION_UNAVAILABLE')
    console.error('[system-c] prepared actions unavailable for edition',{run_id:run.id})
   }
   phases.approval_preparation=Math.max(0,this.now().getTime()-start)
  }
  const commitStart=this.now().getTime()
  const published=todayEditorialRunSchema.parse({...run,source_dirty_version:current.today_dirty_version,state:'ok',
   limitations,discarded_matters:run.discarded_matters+dropped,
   guards:[...new Map([...run.guards,...guarded.events].map(event=>[systemCStableJson(event),event])).values()],
   output_counts:Object.fromEntries(Object.entries(layer.sections).map(([key,value])=>[key,value.matters.length]))})
  const patch=JSON.stringify({system_c:layer,system_c_pending:null,system_c_source_refs:systemCSourceRefs})
  stage='ATOMIC_COMMIT'
  const late:Array<{ref:string;reason:string}>=[]
  let commitRefusal='ATOMIC_PUBLICATION_FENCE_FAILED'
  let commitDetails:Record<string,unknown>={}
  const commit=async(db:Kysely<Database>):Promise<boolean>=>{
   const ledger=(await sql<{id:string;state:string;revision:string}>`SELECT id,state,revision FROM public.b_result
     WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=ANY(${bIds}::uuid[])
     ORDER BY id FOR UPDATE`.execute(db)).rows
   const validB=new Set(ledger.filter(row=>['neu','eingeordnet','angezeigt','an_A_uebergeben'].includes(row.state)
     &&row.revision===bSources.get(row.id)?.original.revision).map(row=>row.id))
   for(const id of bIds)if(!validB.has(id))late.push({ref:'b_result:'+id,reason:'background_changed'})
   if(late.length)return false
   // Lock carrier rows only for the short commit. A failed comparison now names the real
   // carrier predicate; no unrelated timestamp drift is mistaken for a source/privacy failure.
   const lockedCalendar=await db.selectFrom('lagebild_section').select(['dirty_version','as_of'])
    .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','calendar').forShare().executeTakeFirst()
   const lockedToday=await db.selectFrom('lagebild_section').select(['dirty_version','as_of','state',sql<string|null>`payload->'system_c'->>'editorial_built_at'`.as('editorial_built_at')])
    .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','today').forUpdate().executeTakeFirst()
   const stamp=(value:unknown)=>value==null?null:new Date(value as string).toISOString()
   if(String(lockedCalendar?.dirty_version??'')!==String(calendar?.dirty_version??'')||stamp(lockedCalendar?.as_of)!==stamp(calendar?.as_of)){
    commitRefusal='CALENDAR_CARRIER_CHANGED';commitDetails={locked_calendar:lockedCalendar??null};return false
   }
   if(!lockedToday||stamp(lockedToday.as_of)!==stamp(today.as_of)
    ||lockedToday.state!=='ready'||lockedToday.editorial_built_at!==today.editorial_built_at){
    commitRefusal='TODAY_CARRIER_CHANGED';commitDetails={locked_today:lockedToday??null};return false
   }
   // Expiry and publication must contend for the same row before touching either carrier.
   // Explicit stored-output recovery still requires the exact previously observed state.
   const owner=await sql`SELECT id FROM public.today_system_c_run WHERE tenant_id=${scope.tenantId}::uuid
    AND user_id=${scope.userId}::uuid AND id=${run.id}::uuid AND run->>'state'=${run.state}
    AND run->>'started_at'=${run.started_at} FOR UPDATE`.execute(db)
   if(!owner.rows.length){commitRefusal='RUN_OWNERSHIP_CHANGED';return false}
   if(localDay(this.now(),original.packet.time_zone)!==original.packet.date){commitRefusal='LOCAL_DAY_CHANGED';return false}
   commitDetails={carrier_rows_locked:true}
   const result=await sql<{published:boolean;denials:Array<{ref:string;reason:string}>|null}>`WITH
   denied AS MATERIALIZED (${unavailable}), committed AS (
   UPDATE public.lagebild_section l SET payload=l.payload||${patch}::jsonb
   WHERE l.tenant_id=${scope.tenantId}::uuid AND l.user_id=${scope.userId}::uuid AND l.section='today'
    AND jsonb_typeof(l.payload->'today'->'page')='object' AND l.state='ready'
    AND l.as_of=${today.as_of}::timestamptz
    AND (l.payload->'system_c'->>'editorial_built_at') IS NOT DISTINCT FROM ${today.editorial_built_at}::text
    AND (SELECT c.dirty_version FROM public.lagebild_section c WHERE c.tenant_id=l.tenant_id
     AND c.user_id=l.user_id AND c.section='calendar') IS NOT DISTINCT FROM ${calendar?.dirty_version??null}::bigint
    AND (SELECT c.as_of FROM public.lagebild_section c WHERE c.tenant_id=l.tenant_id
     AND c.user_id=l.user_id AND c.section='calendar') IS NOT DISTINCT FROM ${calendar?.as_of??null}::timestamptz
    AND NOT EXISTS(SELECT 1 FROM public.today_system_c_run newer WHERE newer.tenant_id=l.tenant_id AND newer.user_id=l.user_id
     AND newer.id<>${run.id}::uuid AND newer.run->>'state'='ok' AND (newer.run->>'started_at')::timestamptz>=${run.started_at}::timestamptz)
    AND (l.payload->'system_c_run'->>'id' IS DISTINCT FROM ${run.id} OR l.payload->'system_c_run'->>'state' IS DISTINCT FROM 'ok')
    AND NOT EXISTS(SELECT 1 FROM public.settings_mutation_event audit WHERE audit.tenant_id=l.tenant_id
     AND audit.actor_user_id=l.user_id AND audit.setting_key='briefing' AND audit.created_at>=${run.started_at}::timestamptz
     AND (audit.before_value->'sources' IS DISTINCT FROM audit.after_value->'sources'
      OR audit.before_value->'sections' IS DISTINCT FROM audit.after_value->'sections'
      OR audit.before_value->'test_data' IS DISTINCT FROM audit.after_value->'test_data'
      OR audit.before_value->'horizon_days' IS DISTINCT FROM audit.after_value->'horizon_days'))
    AND NOT EXISTS(SELECT 1 FROM denied)
   RETURNING l.id), finished AS (
   UPDATE public.today_system_c_run SET output=${JSON.stringify(output)}::jsonb,
    run=${JSON.stringify(published)}::jsonb
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${run.id}::uuid
    AND EXISTS(SELECT 1 FROM committed) RETURNING id)
   SELECT EXISTS(SELECT 1 FROM finished) AS published,(SELECT jsonb_agg(denied) FROM denied) AS denials
  `.execute(db)
   if(!result.rows[0]?.published){
    late.push(...result.rows[0]?.denials??[])
    return false
   }
   stage='B_RESULT_DELIVERY'
   const service=new BResultService(db)
   for(const row of ledger){
    if(row.state==='neu')await service.transition({...scope,id:row.id,from:'neu',to:'eingeordnet'})
    if(row.state==='neu'||row.state==='eingeordnet')await service.transition({...scope,id:row.id,from:'eingeordnet',to:'angezeigt'})
    const handoff=await service.handoff({...scope,resultId:row.id,deliveredBy:'c'})
    if(!handoff.id)throw new Error('B_RESULT_HANDOFF_UNCONFIRMED')
   }
   if(publishApprovals){
    stage='APPROVAL_PUBLICATION'
    const unavailable=await publishApprovals(db)
    if(unavailable)published.limitations.push(`APPROVAL_UNAVAILABLE: ${unavailable} decisions could not be prepared or saved`)
   }
   // The transaction already sees its own guarded edition. Include approval persistence
   // in the completion timestamp before making the final run and payload visible together.
   published.phase_ms!.publication=Math.max(0,this.now().getTime()-commitStart)
   this.complete(published)
   await sql`WITH completed AS (
    UPDATE public.today_system_c_run SET run=${JSON.stringify(published)}::jsonb
     WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${run.id}::uuid RETURNING run)
    UPDATE public.lagebild_section SET payload=jsonb_set(payload,'{system_c_run}',completed.run)
     FROM completed WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today'`.execute(db)
   return true
  }
  const committed=await timeLogolytics('sara.today.system_c.publication',async end=>{
   const result=this.db.isTransaction?await commit(this.db):await this.db.transaction().execute(commit)
   end({'sara.today.published':result,'sara.today.elapsed_ms':Math.max(0,this.now().getTime()-ms(run.started_at)),
    'sara.today.revalidation_ms':phases.revalidation,'sara.today.source_admission_ms':phases.source_admission})
   return result
  })
  if(committed)return published
  if(late.length){
   const before=denied.size
   for(const row of late){
    denied.set(row.ref,row.reason)
    for(const [ref,info] of admitted.contextOmissions)if(info.refs.has(row.ref))denied.set(ref,row.reason)
    for(const source of bSources.values())if(source.source_refs.includes(row.ref))denied.set(source.ref,row.reason)
   }
   if(denied.size>before)continue
  }
  // This read is explicitly AFTER the failed statement, not proof of its MVCC/row-lock predicate.
  let observed_after:unknown=null
  try{observed_after=await this.db.selectFrom('lagebild_section').select(['section','dirty_version','as_of','state'])
   .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','in',['today','calendar']).execute()}catch{}
  return refused(commitRefusal,{selected_b_results:bIds.length,...commitDetails,observed_after,observation_semantics:'after_failed_statement_not_atomic_predicate_trace'})
  }
  }catch(error){await refused('PUBLICATION_EXCEPTION',{stage});throw error}
 }
 private async patch(scope:LagebildScope,patch:Record<string,unknown>):Promise<boolean>{
  const rows=await sql`UPDATE public.lagebild_section SET payload=payload||${JSON.stringify(patch)}::jsonb WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
   AND section='today' AND payload IS NOT NULL RETURNING id`.execute(this.db)
  return rows.rows.length>0
 }
 private async finish(scope:LagebildScope,input:SystemCInput,run:TodayEditorialRun,patch:Record<string,unknown>,output?:TodayEditorial){
  this.complete(run)
  if(!run.model_requested&&run.phase_ms?.preparation===undefined){
   run.phase_ms={input_build:0,...run.phase_ms,preparation:run.duration_ms}
  }
  todayEditorialRunSchema.parse(run)
  const updated=await sql`WITH completed AS (
   UPDATE public.today_system_c_run SET run=${JSON.stringify({...run,source_dirty_version:input.today_dirty_version??null})}::jsonb,
    output=${output?JSON.stringify(output):null}::jsonb WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
    AND id=${run.id}::uuid AND run->>'finished_at' IS NULL RETURNING id)
   UPDATE public.lagebild_section SET payload=payload||${JSON.stringify({...patch,system_c_run:run})}::jsonb
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today'
     AND payload IS NOT NULL AND EXISTS (SELECT 1 FROM completed) RETURNING id`.execute(this.db)
  if(!updated.rows.length)return this.latest(scope)
  return run
 }
 /** Forecast eligibility from current settings, never from a stored retry label or old profile. */
 async withNextDue(scope:LagebildScope,run:TodayEditorialRun):Promise<TodayEditorialRun>{
  this.assert(scope)
  const now=this.now(),profile=await this.profile(scope),routine=await this.routine(scope)
  const schedule=await this.schedule(scope,profile.profile.runtime_flags),zone=routine.timezone??'Europe/Vienna',day=localDay(now,zone)
  const result=(at:string|null)=>({...run,next_due_at:at})
  if(!profile.profile.is_enabled||!schedule.enabled||run.state==='running'||await this.testUser(scope))return result(null)
  let floor=now.getTime()
  const recoverable=await this.recoverableOutput(scope,day)
  if(!recoverable){
   const window=systemCTokenWindow(now),usage=await this.dayTokens(scope,window.from,window.to)
   const from=routineLocalTimeToDate(day,'00:00',zone)
   const count=(await sql<{n:string}>`SELECT count(*)::text n FROM public.today_system_c_run
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND(run->>'started_at')::timestamptz>=${from}
     AND run->>'model_requested'='true' AND(run->>'state'='ok' OR coalesce((run#>>'{tokens,total}')::bigint,0)>0)`.execute(this.db)).rows[0]
   const cost=await this.dayCost(scope,from)
   const costUnknown=cost.unknown>0&&profile.profile.provider!=='tokenplan'
   if(run.state==='deferred'&&ms(run.backoff_until)>floor&&(
    tokenDeferred(run)&&usage.tokens>=schedule.max_tokens_per_day||
    run.limitations.includes('DAILY_RUN_LIMIT')&&Number(count.n)>=schedule.max_runs_per_day||
    run.limitations.includes('DAILY_USD_LIMIT')&&cost.cost>=schedule.daily_limit_usd||
    run.limitations.includes('COST_UNKNOWN')&&costUnknown))return result(run.backoff_until)
   if(schedule.max_runs_per_day===0||schedule.max_tokens_per_day===0||schedule.daily_limit_usd===0||costUnknown)return result(null)
   if(usage.tokens>=schedule.max_tokens_per_day)floor=Math.max(floor,window.to.getTime())
   if(Number(count.n)>=schedule.max_runs_per_day||cost.cost>=schedule.daily_limit_usd)
    floor=Math.max(floor,routineLocalTimeToDate(addDay(day,1),'00:00',zone).getTime())
   if(run.state!=='deferred_load'&&!tokenDeferred(run))floor=Math.max(floor,ms(run.backoff_until))
  }
  if(run.model_requested&&!providerRetry(run))floor=Math.max(floor,ms(run.started_at)+schedule.min_interval_minutes*60000)
  if(run.state==='deferred_load'){
   if((this.hooks.load?.()??loadavg()[0])>SYSTEM_C_LOAD_LIMIT&&now.getTime()-ms(run.load_deferred_since??run.started_at)<SYSTEM_C_MAX_LOAD_DEFERRAL_MS)return result(null)
   return result(systemCNextScheduledAt(new Date(floor),await this.lastCadenceStart(scope),routine,schedule))
  }
  const earliest=new Date(floor)
  if(providerRetry(run)&&working(earliest,schedule))return result(earliest.toISOString())
  const timed=systemCNextScheduledAt(earliest,await this.lastCadenceStart(scope),routine,schedule)
  const row=await this.db.selectFrom('lagebild_section').select(['dirty_version',sql<Record<string,any>|null>`payload->'system_c_pending'`.as('pending')])
   .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','today').executeTakeFirst()
  const pending=run.trigger==='open'?{}:object(row?.pending)
  const changed=pending.input_hash||row&&await this.sourceEventDue(scope,row.dirty_version)
  if(!changed)return result(timed)
  const eventFloor=Math.max(floor,pending.input_hash?ms(pending.since)+schedule.debounce_minutes*60000:floor,await this.dirtyPaceFloor(scope,now,schedule))
  const first=new Date(eventFloor)
  if(working(first,schedule))return result(!timed||eventFloor<ms(timed)?first.toISOString():timed)
  for(let eventDay=localDay(first,'Europe/Vienna');;eventDay=addDay(eventDay,1)){
   const start=routineLocalTimeToDate(eventDay,schedule.preparation_from??'06:00','Europe/Vienna')
   if(start.getTime()>=eventFloor&&working(start,schedule))return result(!timed||start.getTime()<ms(timed)?start.toISOString():timed)
  }
 }
 /** Existing profile authority and authenticated owner scope; no provider or database mutation. */
 async budgetStatus(scope:LagebildScope){
  this.assert(scope)
  const profile=await this.profile(scope),schedule=await this.schedule(scope,profile.profile.runtime_flags),window=systemCTokenWindow(this.now())
  const usage=await this.observeTokenFuse(scope,window.from,window.to,schedule.max_tokens_per_day,window.day)
  const attempt=await this.lastProviderAttempt(scope)
  const provider=attempt?{http_status:attempt.http_status,started_at:attempt.started_at}:null
  return {day:window.day,timezone:'Europe/Vienna',scope:'tenant',...systemCTokenFuse(usage,schedule.max_tokens_per_day),warning_notified:usage.warning_notified??false,last_provider_attempt:provider,used_tokens:usage.tokens,limit_tokens:schedule.max_tokens_per_day,
   pending_attempts:usage.pending,unknown_attempts:usage.unknown,excluded_test_tokens:usage.excluded_tokens??0,excluded_test_attempts:usage.excluded_attempts??0,
   automatic_blocked:systemCTokenAdmission(usage,schedule.max_tokens_per_day,'schedule').blocked,owner_requests_allowed:true}
 }
 /** Existing mailbox, once per Vienna day and effective fuse value, shared by the Demo workers.
  * Only numeric operational facts from the owner Demo tenant; no source text or credentials. */
 private async observeTokenFuse(scope:LagebildScope,from:Date,to:Date,limit:number,day:string):Promise<SystemCDayTokens>{
  const usage=await this.dayTokens(scope,from,to)
  if(systemCTokenFuse(usage,limit).warning_reached&&getCapturedRuntimeEnvironmentIfPresent()==='demo'&&scope.tenantId==='00000000-0000-4000-8000-000000000001'){
   const name=`/srv/sara/.coordination/outbox/system-c-to-devmaster-${day}-fuse-${limit}-80pct.md`
   const note=`TO: devmaster\nFOKUS: FOKUS-2\nKARTE: 10.84 T7 — 80% token fuse warning\nBELEG: /api/today?view=full editorial_budget; native ai_provider_attempt/outcome, workload today.system_c\nVORWISSEN: Planner CAP-3M; fuse against faults, automatic editions only; explicit owner requests remain possible.\nEurope/Vienna day ${day}; tenant input+output ${usage.tokens}; fuse ${limit}; warning threshold ${Math.ceil(limit*0.8)}; unknown completed attempts ${usage.unknown}; pending attempts ${usage.pending}; excluded TEST tokens ${usage.excluded_tokens??0}. High usage may indicate a fault; inspect triggers and native attempts. No model call or setting change requested by this note.\n`
   const temporary=name+`.${randomUUID()}.tmp`
   try{
    await writeFile(temporary,note,{encoding:'utf8',flag:'wx',mode:0o600})
    await link(temporary,name) // Atomic complete note, first writer wins across existing workers.
    usage.warning_notified=true
   }catch(error){
    usage.warning_notified=object(error).code==='EEXIST'
    if(!usage.warning_notified)console.error('[system-c] fuse outbox note unavailable',{code:safeProviderIdentifier(object(error).code)??'OUTBOX_WRITE_FAILED'})
   }finally{await unlink(temporary).catch(()=>{})}
  }
  return usage
 }
 private async lastProviderAttempt(scope:LagebildScope,trace?:string):Promise<{http_status:number|null;terminal_status:string|null;started_at:string}|null>{
  const row=(await sql<{http_status:number|null;terminal_status:string|null;started_at:Date|string}>`SELECT o.http_status,o.terminal_status,a.started_at
   FROM public.ai_provider_attempt a LEFT JOIN public.ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
   WHERE a.tenant_id=${scope.tenantId}::uuid AND a.actor_user_id=${scope.userId}::uuid AND a.workload='today.system_c'
    AND (${trace??null}::text IS NULL OR a.trace_id=${trace??null})
   ORDER BY a.started_at DESC,a.id DESC LIMIT 1`.execute(this.db)).rows[0]
  return row?{http_status:row.http_status,terminal_status:row.terminal_status,started_at:new Date(row.started_at).toISOString()}:null
 }
 /** Called by the existing periodic owner discovery, before and independently of isDue. */
 private async observeOwnerFreshness(scope:LagebildScope){
  const profile=await this.profile(scope)
  if(!profile.profile.is_enabled||await this.testUser(scope))return
  const routine=await this.routine(scope),schedule=await this.schedule(scope,profile.profile.runtime_flags),now=this.now()
  const row=await this.db.selectFrom('lagebild_section').select(sql<string|null>`payload->'system_c'->>'editorial_built_at'`.as('edition_at'))
   .where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('section','=','today').executeTakeFirst()
  await this.observeStaleEdition(scope,{system_c:{editorial_built_at:row?.edition_at}},await this.latest(scope),now,routine,schedule)
 }
 /** Existing outbox and Prozesse field, aligned to the C preparation window and due time. */
 private async observeStaleEdition(scope:LagebildScope,payload:Record<string,any>,last:TodayEditorialRun|null,now:Date,routine:RoutineProfile,schedule:SystemCSchedule):Promise<string|null>{
  const at=object(payload.system_c).editorial_built_at
  if(!ms(at)||now.getTime()-ms(at)<=3*3600000||!working(now,schedule))return null
  const zone='Europe/Vienna',day=localDay(now,zone)
  const firstDue=systemCNextScheduledAt(routineLocalTimeToDate(day,'00:00',zone),at,routine,schedule)
  if(!firstDue||ms(firstDue)>now.getTime())return null
  const reason=`SYSTEM_C_EDITION_STALE: Latest published edition ${at}; older than 3 hours during the configured Today preparation window, and its scheduled start ${firstDue} has passed.`
  if(last)await sql`UPDATE public.today_system_c_run SET run=jsonb_set(run,'{limitations}',coalesce(run->'limitations','[]'::jsonb)||jsonb_build_array(${reason}::text))
   WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND id=${last.id}::uuid
    AND NOT coalesce(run->'limitations','[]'::jsonb) @> ${JSON.stringify([reason])}::jsonb`.execute(this.db)
  if(getCapturedRuntimeEnvironmentIfPresent()==='demo'&&scope.tenantId==='00000000-0000-4000-8000-000000000001'){
   const key=createHash('sha256').update(scope.userId+String(at)).digest('hex').slice(0,20)
   try{await writeFile(`/srv/sara/.coordination/outbox/system-c-to-devmaster-${key}-STOERUNG-1084-STALE.md`,
    `TO: devmaster; planner\nFOKUS: STOERUNG\nKARTE: 10.84 published edition older than 3 hours\nBELEG: today_system_c_run; /api/today editorial_run limitations\nVORWISSEN: periodic freshness alarm uses the C preparation window and due predicate; no provider request by observer.\n${reason}\nMeasured at ${now.toISOString()}. Inspect latest run/attempt outcomes; stored Today remains visible with Stand.\n`,{encoding:'utf8',flag:'wx',mode:0o600})}
   catch(error){if(object(error).code!=='EEXIST')console.error('[system-c] stale edition outbox unavailable',{code:safeProviderIdentifier(object(error).code)??'OUTBOX_WRITE_FAILED'})}
  }
  return reason
 }
 private async dayTokens(scope:LagebildScope,from:Date,to:Date):Promise<SystemCDayTokens>{
  const noResponse=sql`o.http_status IS NULL AND o.provider_request_id IS NULL AND o.stream_completed IS NOT TRUE`
  const nativeTokens=sql`coalesce(o.input_tokens+o.output_tokens,o.total_tokens)`
  const estimatedInput=sql`(r.run->>'estimated_tokens')::bigint`
  // Charge the stored request bound only once an attempt has an outcome without native usage.
  const tokens=sql`coalesce(${nativeTokens},CASE WHEN o.attempt_id IS NOT NULL THEN
    coalesce(${estimatedInput}+a.request_max_output_tokens,${estimatedInput},a.request_max_output_tokens) END)`
  const r=(await sql<{tokens:string;unknown:string;pending:string;override_used:boolean;excluded_tokens:string;excluded_attempts:string;no_response_attempts:string}>`WITH attempts AS (
    SELECT a.*, p.preferences->'is_test'='true'::jsonb AS excluded
    FROM public.ai_provider_attempt a LEFT JOIN public.user_profiles p ON p.user_id=a.actor_user_id
    WHERE a.tenant_id=${scope.tenantId}::uuid AND a.workload='today.system_c' AND a.started_at>=${from} AND a.started_at<${to}
   ) SELECT
    coalesce(sum(${tokens}) FILTER(WHERE a.excluded IS NOT TRUE),0)::text tokens,
    coalesce(sum(${tokens}) FILTER(WHERE a.excluded IS TRUE),0)::text excluded_tokens,
    count(*) FILTER(WHERE a.excluded IS TRUE)::text excluded_attempts,
    count(*) FILTER(WHERE a.excluded IS NOT TRUE AND o.attempt_id IS NOT NULL AND ${nativeTokens} IS NULL)::text unknown,
    count(*) FILTER(WHERE a.excluded IS NOT TRUE AND o.attempt_id IS NULL)::text pending,
    count(*) FILTER(WHERE a.excluded IS NOT TRUE AND o.attempt_id IS NOT NULL AND ${noResponse}
      AND ${nativeTokens} IS NULL)::text no_response_attempts,
    EXISTS(SELECT 1 FROM public.today_system_c_run r WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid
      AND (r.run->>'started_at')::timestamptz>=${from} AND (r.run->>'started_at')::timestamptz<${to}
      AND r.run->>'trigger'='on_demand' AND r.run->'limitations' @> '["DAILY_TOKEN_OWNER_OVERRIDE"]'::jsonb
      AND EXISTS(SELECT 1 FROM public.ai_provider_attempt used WHERE used.tenant_id=r.tenant_id AND used.actor_user_id=r.user_id
        AND used.workload='today.system_c' AND used.trace_id=r.id::text)) override_used
    FROM attempts a LEFT JOIN public.ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
    LEFT JOIN public.today_system_c_run r ON r.tenant_id=a.tenant_id AND r.user_id=a.actor_user_id AND r.id::text=a.trace_id
     AND o.attempt_id IS NOT NULL AND ${nativeTokens} IS NULL`.execute(this.db)).rows[0]
  return {tokens:Number(r.tokens),unknown:Number(r.unknown),pending:Number(r.pending),override_used:r.override_used,excluded_tokens:Number(r.excluded_tokens),excluded_attempts:Number(r.excluded_attempts),no_response_attempts:Number(r.no_response_attempts)}
 }
 private async dayCost(scope:LagebildScope,from:Date){
  if(this.hooks.dayCost)return this.hooks.dayCost(scope,from)
  const r=(await sql<{cost:string;unknown:string}>`/* system_c_day_cost_v2 */ WITH a AS MATERIALIZED (
    SELECT id FROM public.ai_provider_attempt
    WHERE tenant_id=${scope.tenantId}::uuid AND actor_user_id=${scope.userId}::uuid AND workload='today.system_c' AND started_at>=${from}
   ), c AS (
    SELECT * FROM public.ai_usage_cost_projection_v1
    WHERE tenant_id=${scope.tenantId}::uuid AND attempt_id = ANY(ARRAY(SELECT id FROM a))
   ) SELECT coalesce(sum(c.effective_amount_micros) FILTER(WHERE c.currency='USD'),0)::text cost,
    count(*) FILTER(WHERE c.attempt_id IS NULL OR c.currency IS DISTINCT FROM 'USD' OR c.effective_amount_micros IS NULL OR c.unknown_event_count>0)::text unknown
    FROM a LEFT JOIN c ON c.attempt_id=a.id`.execute(this.db)).rows[0]
  return {cost:Number(r.cost)/1e6,unknown:Number(r.unknown)}
 }
 private async usage(scope:LagebildScope,trace:string):Promise<Usage>{
  const rows=(await sql<any>`SELECT a.id,a.resolved_provider,a.resolved_model,o.terminal_status,o.input_tokens,o.output_tokens,o.cached_input_tokens,o.total_tokens FROM public.ai_provider_attempt a
   LEFT JOIN public.ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
   WHERE a.tenant_id=${scope.tenantId}::uuid AND a.actor_user_id=${scope.userId}::uuid AND a.trace_id=${trace} AND a.workload='today.system_c' ORDER BY a.started_at DESC,a.id DESC`.execute(this.db)).rows
  const attemptIds:string[]=rows.map(r=>r.id)
  const costs=await new KyselyProviderAttemptChainRollupRepository(this.db).listCosts(scope.tenantId,attemptIds)
  const uncoveredAttempts=new Set(attemptIds)
  let costMicros:bigint|null=0n
  for(const cost of costs){
   if(cost.amountMicros===null||cost.currency!=='USD'||cost.unknownEventCount>0){
    costMicros=null
    break
   }
   uncoveredAttempts.delete(cost.attemptId)
   costMicros+=BigInt(cost.amountMicros)
  }
  const sum=(key:string)=>rows.some(r=>number(r[key])===null&&r.terminal_status!=='failed')?null:rows.reduce((n,r)=>n+(number(r[key])??0),0)
  const input=sum('input_tokens'),output=sum('output_tokens'),cache=sum('cached_input_tokens')
  // Attribute the answer to the native successful attempt, never to the requested profile or a failed primary.
  const answered=rows.find(row=>row.terminal_status==='succeeded'&&row.resolved_provider&&row.resolved_model)
  return {attempts:rows.length,answered_model:answered?`${answered.resolved_provider}/${answered.resolved_model}`:null,tokens:{input,output,cache,total:sum('total_tokens'),fresh:input===null||output===null||cache===null||cache>input?null:input+output-cache},
   cost_usd:costMicros===null||uncoveredAttempts.size>0?null:Number(costMicros)/1_000_000}
 }
}
