import {beforeEach,describe,expect,it,vi} from 'vitest'
import type {CanonicalAgentExecutorContext} from '../../ai-employees/canonical/tools/executor/shared'
import {changeProactiveTopicStop} from '../../services/ProactivePolicy'
import {getReferenceStore} from '../../ai-employees/canonical/tools/executor/references'
import {runWithDatabaseTenantContext} from '../../services/DatabaseTenantContext'
const mocks = vi.hoisted(()=>({source:vi.fn(),change:vi.fn(),bindings:vi.fn(),request:vi.fn()}))
vi.mock('../../services/ProactivePolicy',async importOriginal=>({...await importOriginal<typeof import('../../services/ProactivePolicy')>(),readProactiveOperationBindings:mocks.bindings}))
vi.mock('../../services/read-adapters/BackgroundWorkReadAdapter',()=>({readBackgroundSourceObject:mocks.source}))
vi.mock('../../services/ProactiveService',()=>({ProactiveService:class {changeTopicStop=mocks.change}}))
import {backgroundStopCapabilityEntry,executeBackgroundStopCapability,proactiveTopicStopRefusal} from './BackgroundStopCapability'
const id='11111111-1111-4111-8111-111111111111',task=`task:${id}`,other='task:22222222-2222-4222-8222-222222222222'
const stop={id:'stop',description:'TEST 9.8 topic',source_refs:[task],stopped_at:'2026-11-03T00:00:00.000Z'}
function context():CanonicalAgentExecutorContext {const query:any={select:()=>query,where:()=>query,innerJoin:()=>query,executeTakeFirst:mocks.request};return {db:{selectFrom:()=>query} as never,input:{tenantId:'test-tenant',userId:'test-user',agentId:'agent',toolName:'my_background_work_stop',payload:{},runtime:{sessionId:'session',runId:'run',chatThreadId:'thread',chatTurnId:'turn',sourceMessageId:'source'}},parsed:{data:{action:'stop',description:stop.description,source_refs:[task]}}} as CanonicalAgentExecutorContext}
async function execute(ctx=context()) {return runWithDatabaseTenantContext({tenantId:ctx.input.tenantId,userId:ctx.input.userId,canonicalAgentOperation:{tenantId:ctx.input.tenantId,userId:ctx.input.userId!,agentId:'agent',sessionId:'session',runId:'run',threadId:'thread',turnId:'turn',leaseOwner:'lease',leaseGeneration:1}},async()=>JSON.parse((await executeBackgroundStopCapability(ctx))!))}
beforeEach(()=>{vi.clearAllMocks();mocks.request.mockResolvedValue({id:'source'});mocks.source.mockResolvedValue({ref:task,title:'Synthetic task'});mocks.change.mockResolvedValue({changed:true,stop,topic_stop_count:1});mocks.bindings.mockResolvedValue([{userId:'test-user',settings:{topic_stops:[stop]}}])})
describe('9.8 durable user topic stop',()=>{
 it('registers one strict internal write for Chat and B without a native fixed-tool schema',()=>{
  const entry=backgroundStopCapabilityEntry();expect(entry).toMatchObject({name:'my_background_work_stop',scopes:['chat'],metadata:{registry_only:true,side_effects:true,effect:'write_internal'}})
  expect(entry.schema.safeParse({action:'stop',description:'x'.repeat(201),source_refs:[task]}).success).toBe(false)
  expect(entry.schema.safeParse({action:'stop',description:'topic',source_refs:[task],tenant_id:'other'}).success).toBe(false)
 })
 it('persists only the current authenticated user stop after canonical source authorization',async()=>{
  expect(await execute()).toMatchObject({outcome:'executed',canonical_receipt:true,stop})
  expect(mocks.source).toHaveBeenCalledWith(expect.any(Object), {tenantId:'test-tenant',userId:'test-user'},task)
  expect(mocks.change).toHaveBeenCalledWith('test-tenant','test-user',{action:'stop',description:stop.description,source_refs:[task]})
 })
 it.each(['asset', 'datei'])('stops a document first try using %s and persists its canonical asset ref',async form=>{
  const ctx=context(),asset=`asset:${id}`
  ctx.input.referenceStore=getReferenceStore(ctx.input)
  ctx.input.referenceStore.documentReferences=new Map([['datei_56',{ref:'datei_56',assetRef:asset,assetVersionId:id,tenantId:'test-tenant',actorId:'test-user',runId:'run'}]])
  ctx.parsed={data:{action:'stop',description:stop.description,source_refs:[form==='asset'?asset:'datei_56']}} as never
  expect(await execute(ctx)).toMatchObject({outcome:'executed'})
  expect(mocks.source).toHaveBeenCalledWith(expect.any(Object),{tenantId:'test-tenant',userId:'test-user'},asset)
  expect(mocks.change).toHaveBeenCalledWith('test-tenant','test-user',expect.objectContaining({source_refs:[asset]}))
 })
 it.each(['tenantId','actorId','runId','unknown'])('rejects an unavailable or foreign document handle (%s)',async field=>{
  const ctx=context(),entry={ref:'datei_56',assetRef:`asset:${id}`,assetVersionId:id,tenantId:'test-tenant',actorId:'test-user',runId:'run'}
  ctx.input.referenceStore=getReferenceStore(ctx.input)
  ctx.input.referenceStore.documentReferences=new Map(field==='unknown'?[]:[['datei_56',{...entry,[field]:'foreign'}]])
  ctx.parsed={data:{action:'stop',description:stop.description,source_refs:['datei_56']}} as never
  expect(await execute(ctx)).toMatchObject({error_code:'REFERENCE_NOT_ACCESSIBLE'})
  expect(mocks.source).not.toHaveBeenCalled();expect(mocks.change).not.toHaveBeenCalled()
 })
 it('denies an unreadable asset and rejects malformed source refs without changing settings',async()=>{
  const ctx=context();mocks.source.mockResolvedValue(null)
  ctx.parsed={data:{action:'stop',description:stop.description,source_refs:[`asset:${id}`]}} as never
  expect(await execute(ctx)).toMatchObject({error_code:'PERMISSION_DENIED'})
  for(const ref of ['asset:bad','datei_0','datei_56:other','art_unknown']) {
   ctx.parsed={data:{action:'stop',description:stop.description,source_refs:[ref]}} as never
   expect(await execute(ctx)).toMatchObject({error_code:'SCHEMA_VALIDATION_FAILED'})
  }
  expect(mocks.change).not.toHaveBeenCalled()
 })
 it('enforces an asset stop on canonical document reads and source-bound writes after compaction',async()=>{
  const asset=`asset:${id}`
  mocks.bindings.mockResolvedValue([{userId:'test-user',settings:{topic_stops:[{...stop,source_refs:[asset]}]}}])
  for(const payload of [{domain:'document',record_ref:asset},{spec:{source_refs:[asset]}},{asset_id:id}]) {
   expect(JSON.parse((await proactiveTopicStopRefusal({} as never,{...context().input,toolName:'workspace_read',payload}))!)).toMatchObject({reason:'proactive_topic_stopped'})
  }
  expect(await proactiveTopicStopRefusal({} as never,{...context().input,toolName:'workspace_read',payload:{record_ref:'asset:22222222-2222-4222-8222-222222222222'}})).toBeNull()
 })
 it('denies a foreign/unreadable source before changing any setting',async()=>{
  mocks.source.mockResolvedValue(null);expect(await execute()).toMatchObject({error_code:'PERMISSION_DENIED'})
  expect(mocks.change).not.toHaveBeenCalled()
 })
 it('does not trust a tool-supplied user without canonical execution identity',async()=>{
  expect(JSON.parse((await executeBackgroundStopCapability(context()))!)).toMatchObject({error_code:'PERMISSION_DENIED'})
  expect(mocks.change).not.toHaveBeenCalled();expect(mocks.source).not.toHaveBeenCalled()
 })
 it('rejects a scheduled system wake as the source of an autonomous topic-setting change',async()=>{
  mocks.request.mockResolvedValue(undefined);expect(await execute()).toMatchObject({error_code:'PERMISSION_DENIED'})
  expect(mocks.source).not.toHaveBeenCalled();expect(mocks.change).not.toHaveBeenCalled()
 })
 it('can resume an own saved stop after source withdrawal without granting source access',async()=>{
  mocks.source.mockResolvedValue(null);mocks.change.mockResolvedValue({changed:true,stop:null,topic_stop_count:0})
  const ctx=context();ctx.parsed={data:{action:'resume',description:stop.description,source_refs:[task]}} as never
  expect(await execute(ctx)).toMatchObject({outcome:'executed',topic_stop_count:0})
  expect(mocks.source).not.toHaveBeenCalled()
 })
 it('blocks the same object in two wakes and after compaction, allows resume and leaves chat untouched',async()=>{
  const input={...context().input,toolName:'task_update' as const,payload:{task_id:id}}
  for(let i=0;i<3;i++) expect(JSON.parse((await proactiveTopicStopRefusal({} as never,input))!)).toMatchObject({reason:'proactive_topic_stopped'})
  mocks.bindings.mockResolvedValue([{userId:'test-user',settings:{topic_stops:[]}}]);expect(await proactiveTopicStopRefusal({} as never,input)).toBeNull()
  mocks.bindings.mockResolvedValue([]);expect(await proactiveTopicStopRefusal({} as never,input)).toBeNull()
  expect(await proactiveTopicStopRefusal({} as never,context().input)).toBeNull()
 })
 it('deduplicates exact refs, preserves stopped_at and removes the whole requested topic on resume',()=>{
  const a=changeProactiveTopicStop([],{action:'stop',description:stop.description,source_refs:[task,task]},new Date(stop.stopped_at),'stop')
  expect(a.stops).toEqual([stop]);expect(a.changed).toBe(true)
  expect(changeProactiveTopicStop(a.stops,{action:'stop',description:stop.description,source_refs:[task]}).changed).toBe(false)
  const b=changeProactiveTopicStop([...a.stops,{...stop,id:'other',source_refs:[other]}],{action:'resume',description:'topic',source_refs:[task]})
  expect(b.stops).toHaveLength(1);expect(b.stops[0]?.source_refs).toEqual([other])
 })
})
