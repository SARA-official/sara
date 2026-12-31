import {describe,it,expect} from 'vitest'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler,type CompiledQuery} from 'kysely'
import {readResultReadySourceObjects} from './ResultReadySourceRead'

const tenantId='00000000-0000-4000-8000-000000000001',userId='84485db2-0c69-411a-bb35-39eeb31349f1'
const revision='10000000-0000-4000-8000-000000000001',run='10000000-0000-4000-8000-000000000002'
const instance='10000000-0000-4000-8000-000000000003',asset='10000000-0000-4000-8000-000000000004'
function fixture(artifactRows:any[]=[],runRows:any[]=[]){
 const queries:CompiledQuery[]=[],driver=new DummyDriver()
 driver.acquireConnection=async()=>({executeQuery:async(q:CompiledQuery)=>{queries.push(q);return{rows:q.sql.includes('result_ready_artifact_sources')?artifactRows:runRows}},streamQuery:async function*(){throw Error('unused')}})as never
 const db=new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,createIntrospector:d=>new PostgresIntrospector(d),createQueryCompiler:()=>new PostgresQueryCompiler()}})
 return{db,queries}
}
describe('10.78 C existing result source door',()=>{
 it('batches exact requested identities, keeps full source title/summary and source privacy refs',async()=>{
  const source_refs=[`artifact_revision:${revision}`,`artifact_instance:${instance}`,`asset:${asset}`]
  const title='Original document title',summary='The complete stored outcome. '.repeat(30)
  const f=fixture([{id:revision,title,summary,instance_id:instance,asset_id:asset,thread_id:null,status:'ready',source_refs}],
    [{id:run,title:'Original research question',status:'cancelled',thread_id:instance,source_refs:[`workplanner_run:${run}`]}])
  const rows=await readResultReadySourceObjects(f.db,{tenantId,userId},[`artifact_revision:${revision}`,`artifact_revision:${revision}`,`workplanner_run:${run}`])
  expect(f.queries).toHaveLength(2)
  expect(f.queries[0]!.parameters).toContainEqual([revision])
  expect(rows.get(`artifact_revision:${revision}`)).toEqual({ref:`artifact_revision:${revision}`,title,href:`/dam?asset=${asset}`,result_text:summary,status:'ready',source_refs})
  expect(rows.get(`workplanner_run:${run}`)).toMatchObject({title:'Original research question',status:'cancelled',href:`/chat?conversation=${instance}`})
  for(const q of f.queries){expect(q.parameters).toContain(tenantId);expect(q.parameters).toContain(userId);expect(q.sql).toContain('p.no_ai_usage OR p.deleted_at IS NOT NULL')}
  expect(f.queries[0]!.sql).toContain('a.owner_user_id=')
  expect(f.queries[0]!.sql).toContain('a.current_version=v.version_number')
  expect(f.queries[1]!.sql).toContain('run.requested_by=')
  expect(f.queries[1]!.sql).toContain('request.ai_context_enabled')
  await f.db.destroy()
 })
 it('does not turn denied/missing or untitled sources into a historical receipt fallback',async()=>{
  const f=fixture([{id:revision,title:' ',asset_id:asset}],[])
  expect((await readResultReadySourceObjects(f.db,{tenantId,userId},[`artifact_revision:${revision}`,`workplanner_run:${run}`])).size).toBe(0)
  await f.db.destroy()
 })
 it('ignores malformed/unsupported identities without querying, never accepting a partial UUID',async()=>{
  const f=fixture()
  expect((await readResultReadySourceObjects(f.db,{tenantId,userId},['artifact_revision:bad',`artifact_revision:${revision}:extra`,`workplanner_run:${run}:extra`,'task:'+revision])).size).toBe(0)
  expect(f.queries).toHaveLength(0);await f.db.destroy()
 })
 it('keeps identifiers in source refs only and discloses an omitted technical summary without truncating it',async()=>{
  const f=fixture([{id:revision,title:'Original document',summary:'Trace '+revision,asset_id:asset,status:'ready',source_refs:[`artifact_revision:${revision}`]}])
  const row=(await readResultReadySourceObjects(f.db,{tenantId,userId},[`artifact_revision:${revision}`])).get(`artifact_revision:${revision}`)!
  expect(row.title).toBe('Original document');expect(row.result_text).toBeUndefined();expect(row.result_text_withheld).toBe('identifier')
  expect(row.source_refs).toEqual([`artifact_revision:${revision}`]);await f.db.destroy()
 })

})
