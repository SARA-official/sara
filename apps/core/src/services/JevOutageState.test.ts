import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
vi.mock('./DatabaseTenantContext',()=>({getDatabaseTenantContext:()=>({tenantId:'tenant',userId:'owner'})}))
import { jevOutageState, readJevOutageState, JEV_WORKLOADS } from './JevOutageState'
const healthy={last_success_at:'2026-11-11T12:00:00Z',last_failure_at:null,last_402_at:null,outage_started_at:null,errors_since_count:0}
const now=new Date('2026-11-11T13:00:00Z')
describe('shared Jev outage stop rule',()=>{
 it('does not mistake an empty history for healthy',()=>{
  expect(jevOutageState({...healthy,last_success_at:null},now)).toMatchObject({status:'unknown',rejudge_paused:false,errors_since_count:0})
 })
 it('pauses immediately on a new402 and only a later actual success clears it',()=>{
  const row={...healthy,last_failure_at:'2026-11-11T12:59:00Z',last_402_at:'2026-11-11T12:59:00Z',outage_started_at:'2026-11-11T12:59:00Z',errors_since_count:2}
  expect(jevOutageState(row,now)).toMatchObject({status:'outage',rejudge_paused:true,pause_reason:'http_402',errors_since_count:2})
  expect(jevOutageState({...row,last_success_at:'2026-11-11T12:59:30Z',outage_started_at:null,errors_since_count:0},now))
   .toMatchObject({status:'ok',rejudge_paused:false,pause_reason:null,errors_since:null,errors_since_count:0})
 })
 it('waits through a short nonbilling outage, pausing only after more than one hour',()=>{
  const row={...healthy,last_success_at:'2026-11-11T11:00:00Z',last_failure_at:'2026-11-11T12:59:00Z',outage_started_at:'2026-11-11T12:00:00Z',errors_since_count:3}
  expect(jevOutageState(row,now)).toMatchObject({status:'outage',rejudge_paused:false})
  expect(jevOutageState(row,new Date(now.getTime()+1))).toMatchObject({rejudge_paused:true,pause_reason:'outage_over_1h'})
 })
 it('shows provider-rejected oversized inputs as errors but never pauses rejudgment for them',()=>{
  const row={...healthy,last_failure_at:'2026-11-11T12:59:00Z',outage_started_at:'2026-11-11T09:00:00Z',errors_since_count:40,hard_outage_started_at:null}
  expect(jevOutageState(row,now)).toMatchObject({status:'outage',rejudge_paused:false,pause_reason:null,errors_since_count:40})
 })
 it('scopes provider receipts to the current owner and the four Jev workloads; denies foreign owners before SQL',async()=>{
  const queries:any[]=[],driver=new DummyDriver()
  driver.acquireConnection=async()=>({executeQuery:async(q:any)=>{queries.push(q);return {rows:[healthy]}},streamQuery:async function*(){}}) as any
  const db=new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
   createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  try{
   expect(await readJevOutageState(db,{tenantId:'tenant',userId:'owner'},now)).toMatchObject({status:'ok'})
   expect(queries[0].parameters).toContain('tenant');expect(queries[0].parameters).toContain('owner')
   expect(queries[0].parameters).toContainEqual([...JEV_WORKLOADS]);expect(queries[0].sql).toContain('a.actor_user_id=')
   expect(queries[0].sql).toContain('ProviderCancelledError')
   await expect(readJevOutageState(db,{tenantId:'tenant',userId:'other'},now)).rejects.toThrow('JEV_OUTAGE_OWNER_CONTEXT_REQUIRED')
   expect(queries).toHaveLength(1)
  }finally{await db.destroy()}
 })
})
