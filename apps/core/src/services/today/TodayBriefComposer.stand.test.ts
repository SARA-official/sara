import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { expect, it, vi } from 'vitest'
vi.mock('./SystemCRunReader',async importOriginal=>({...await importOriginal<typeof import('./SystemCRunReader')>(),readLatestSystemCEditorialRun:async()=>null}))
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TodayBriefComposer } from './TodayBriefComposer'

const scope={tenantId:'tenant',userId:'user'}
const withScope=<T>(run:()=>T)=>runWithDatabaseTenantContext({...scope,tenantRole:'user',isPlatformAdmin:false},run)
/** Only the saved sections have rows; everything else the page asks for is empty. */
function database(rows:object[]){
  const driver=new DummyDriver()
  driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>
    ({rows:query.sql.includes('from "lagebild_section"')?rows.map(row=>({section:'today',...row})):[]})}) as never
  return new Kysely<any>({dialect:{createDriver:()=>driver,createAdapter:()=>new PostgresAdapter(),createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
}

it('shows the newer stand of a section that was rebuilt without new content, and only then',async()=>{
  const ago=(minutes:number)=>new Date(Date.now()-minutes*60_000),old=ago(20).toISOString()
  const part={as_of:old,state:'ready',stale_since:null}
  const read=async(today:object,mail:object)=>{
    const db=database([{as_of:ago(5),state:'ready',stale_since:null,...today,
      payload:{today:{parts:{tasks:part,important_mail:part,hints:part,mail_waiting:part,sara_info:part}}}},
      {section:'tasks',as_of:ago(1),state:'ready',stale_since:null,payload:null},
      {section:'important_mail',as_of:ago(1),state:'ready',stale_since:null,payload:null,...mail}])
    const {parts}=await withScope(()=>new TodayBriefComposer(db).read(scope))
    await db.destroy()
    return Object.fromEntries(['tasks','important_mail','hints','mail_waiting','sara_info'].map(name=>[name,parts[name]!.as_of===old?parts[name]!.state:`newer ${parts[name]!.state}`]))
  }
  // Without its own section, sara_info keeps the stand of the page.
  expect(await read({},{})).toEqual({tasks:'newer ready',important_mail:'newer ready',hints:'newer ready',mail_waiting:'newer ready',sara_info:'stale'})
  // New content somewhere: the page is behind, so is every part.
  expect(await read({stale_since:ago(1)},{})).toEqual({tasks:'stale',important_mail:'stale',hints:'stale',mail_waiting:'stale',sara_info:'stale'})
  // A section that changed since, or could not be built, is never shown as current.
  expect(await read({},{stale_since:ago(0)})).toMatchObject({tasks:'newer ready',important_mail:'newer stale',hints:'newer stale'})
  expect(await read({},{state:'unavailable'})).toMatchObject({tasks:'newer ready',important_mail:'stale',hints:'stale',mail_waiting:'stale'})
})
