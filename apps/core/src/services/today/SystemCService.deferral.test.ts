import {describe,expect,it,vi} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler,type CompiledQuery} from 'kysely'
import type {ResolvedRuntimeProfile} from '../../ai-runtime/profiles'
import type {Database} from '../../config/database'
import {runWithDatabaseTenantContext} from '../DatabaseTenantContext'
import {SystemCService} from './SystemCService'

const scope={tenantId:'11111111-1111-4111-8111-111111111111',userId:'22222222-2222-4222-8222-222222222222'}
const startedAt='2026-11-10T07:00:00.000Z'
const now=new Date('2026-11-10T09:30:00.000Z')
const built={state:'deferred',estimated_tokens:450_000,source_dirty_version:'42',started_at:startedAt,model_requested:false,limitations:[]}
const latest={...built,estimated_tokens:0,started_at:'2026-11-10T07:15:00.000Z'}
const packetBuildReached=new Error('Packet builder reached')
const profile={profile:{is_enabled:true,provider:'tokenplan',model:'tokenplan/deepseek-v4.1-flash-1017',thinking_enabled:true,
 runtime_flags:{schedule:{enabled:true,interval_minutes:120}}}} as ResolvedRuntimeProfile

function fixture(dirtyVersion='42',onDemand=false){
 const input=vi.fn(async()=>{throw packetBuildReached})
 const readBuilt=vi.fn(()=>[{run:built}])
 const finishedRuns:unknown[]=[]
 const payload={today:{},system_c:{version:1},system_c_request:onDemand?{trigger:'on_demand',requested_at:now.toISOString()}:null}
 const rows=(query:CompiledQuery):unknown[]=>{
  const {sql,parameters}=query
  if(sql.includes('from "user_roles"'))return [{user_id:scope.userId}]
  if(sql.includes('from "user_settings"')||sql.includes('from "user_profiles"'))return []
  if(sql.includes('from "lagebild_section"'))return [{payload,dirty_version:dirtyVersion,state:'ready'}]
  if(sql.includes("SELECT max(run->>'started_at')")){
   return [{started_at:sql.includes("IN ('unchanged','skipped_empty','deferred')")?latest.started_at:null}]
  }
  if(sql.includes("(run->>'estimated_tokens')::int>0")){
   expect(parameters).toEqual([scope.tenantId,scope.userId])
   expect(sql).toContain('ORDER BY created_at DESC,id DESC LIMIT 1')
   return readBuilt()
  }
  if(sql.startsWith('SELECT run FROM public.today_system_c_run'))return [{run:latest}]
  if(sql.includes('SELECT r.id FROM public.today_system_c_run')||sql.includes('SELECT id FROM public.today_system_c_run'))return []
  if(sql.includes('SELECT count(*)::text n'))return [{n:'0'}]
  if(sql.includes('WITH attempts AS'))return [{tokens:'0',unknown:'0',pending:'0',override_used:false}]
  if(sql.startsWith('UPDATE public.today_system_c_run SET run=')){
   finishedRuns.push(JSON.parse(String(parameters[0])))
   return []
  }
  if(sql.startsWith('INSERT INTO public.today_system_c_run'))return [{id:parameters[0]}]
  if(sql.startsWith('UPDATE public.today_system_c_run')||sql.startsWith('UPDATE public.lagebild_section'))return []
  throw new Error(`Unexpected SQL in System C deferral test: ${sql}`)
 }
 const driver=new DummyDriver()
 driver.acquireConnection=async()=>({
  executeQuery:async <Row>(query:CompiledQuery)=>({rows:rows(query) as Row[]}),
  streamQuery:async function*(){},
 })
 const db=new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
  createIntrospector:instance=>new PostgresIntrospector(instance),createQueryCompiler:()=>new PostgresQueryCompiler()}})
 const service=new SystemCService(db,{now:()=>now,load:()=>0,profile:async()=>profile,routine:async()=>({timezone:'Europe/Vienna'}),
  dayCost:async()=>({cost:0,unknown:0}),input})
 return {service,run:()=>runWithDatabaseTenantContext(scope,()=>service.run(scope)),input,readBuilt,finishedRuns}
}

describe('System C packet deferral',()=>{
 it('records a zero-token deferral without building when the last built packet is over budget and sources match',async()=>{
  const {run,input,finishedRuns}=fixture()
  const expected={state:'deferred',trigger:'schedule',estimated_tokens:0,backoff_until:null,limitations:['UNCHANGED_SOURCES_SINCE_DEFERRAL: 42']}
  expect(await run()).toMatchObject(expected)
  expect(input).not.toHaveBeenCalled()
  expect(finishedRuns).toEqual([expect.objectContaining({...expected,source_dirty_version:'42'})])
 })

 it('builds after the source version changes',async()=>{
  const {run,input}=fixture('43')
  await expect(run()).rejects.toBe(packetBuildReached)
  expect(input).toHaveBeenCalledOnce()
 })

 it('builds on demand even if the source version matches',async()=>{
  const {run,input,readBuilt}=fixture('42',true)
  await expect(run()).rejects.toBe(packetBuildReached)
  expect(input).toHaveBeenCalledOnce()
  expect(readBuilt).not.toHaveBeenCalled()
 })

 it('counts the latest deferred run as the cadence start',async()=>{
  const {service}=fixture()
  expect(await service['lastCadenceStart'](scope)).toBe(latest.started_at)
 })
})
