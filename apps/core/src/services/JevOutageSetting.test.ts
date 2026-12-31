import {describe,expect,it} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler} from 'kysely'
import {JEV_OUTAGE_SETTING_PROFILE_KEY,normalizeJevOutageSetting,readJevOutageSetting,validateJevOutageRuntimeFlags} from './JevOutageSetting'

function fixture(runtime_flags:Record<string,unknown>|undefined){
 const queries:Array<{sql:string;parameters:readonly unknown[]}>=[]
 const driver=new DummyDriver()
 driver.acquireConnection=async()=>({executeQuery:async(query:typeof queries[number])=>{queries.push(query);return {rows:runtime_flags?[{runtime_flags}]:[]}},streamQuery:async function*(){}})as never
 const db=new Kysely<any>({dialect:{createDriver:()=>driver,createAdapter:()=>new PostgresAdapter(),createQueryCompiler:()=>new PostgresQueryCompiler(),createIntrospector:db=>new PostgresIntrospector(db)}})
 return{db,queries}
}
describe('workspace Jev outage setting',()=>{
 it.each([undefined,null,{}, {fallback_model:null}])('defaults to re-judge and label without borrowing another fallback (%j)',value=>{
  expect(normalizeJevOutageSetting(value)).toEqual({fallback_model:null})
 })
 it('validates only the closed policy namespace on its existing system-profile anchor',()=>{
  expect(validateJevOutageRuntimeFlags(JEV_OUTAGE_SETTING_PROFILE_KEY,{jev_outage:{fallback_model:null}})).toBeNull()
  expect(validateJevOutageRuntimeFlags(JEV_OUTAGE_SETTING_PROFILE_KEY,{jev_outage:{fallback_model:'jev-1.14.0'}})).toBeNull()
  for(const [key,value]of [['other-profile',{fallback_model:null}],[JEV_OUTAGE_SETTING_PROFILE_KEY,{fallback_model:'unknown-model'}],[JEV_OUTAGE_SETTING_PROFILE_KEY,{fallback_model:'deepseek-v4-flash'}],[JEV_OUTAGE_SETTING_PROFILE_KEY,{fallback_model:null,skip_forever:true}],[JEV_OUTAGE_SETTING_PROFILE_KEY,{fallback_model:42}]])
   expect(validateJevOutageRuntimeFlags(String(key),{jev_outage:value})).toMatchObject({code:'JEV_OUTAGE_SETTING_INVALID',severity:'error'})
 })
 it('reads only the exact tenant and anchor without resolving/seeding profiles or changing other flags',async()=>{
  const flags={purpose:'existing purpose',jev_outage:{fallback_model:'jev-1.14.0'}}
  const f=fixture(flags)
  try{
   expect(await readJevOutageSetting(f.db,'tenant-a')).toEqual({fallback_model:'jev-1.14.0'})
   expect(f.queries).toHaveLength(1)
   expect(f.queries[0].parameters).toEqual(['tenant-a',JEV_OUTAGE_SETTING_PROFILE_KEY])
   expect(f.queries[0].sql).not.toMatch(/insert|update/i)
   expect(flags.purpose).toBe('existing purpose')
  }finally{await f.db.destroy()}
 })
 it('does not activate an invalid stored replacement',async()=>{
  const f=fixture({jev_outage:{fallback_model:'unregistered-model'}})
  try{expect(await readJevOutageSetting(f.db,'tenant-a')).toEqual({fallback_model:null})}finally{await f.db.destroy()}
 })
})
