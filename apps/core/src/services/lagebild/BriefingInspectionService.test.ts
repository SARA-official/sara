import { Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../config/database',async(importOriginal)=>({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase:vi.fn(),
}))
vi.mock('../DatabaseTenantContext',()=>({getDatabaseTenantContext:()=>actor}))
vi.mock('./LagebildService',()=>({LagebildService:class {async read(){return {sections:[],hints:{items:[]}}}}}))
vi.mock('./BriefingSettingsService',()=>({BriefingSettingsService:class {async load(){return {version:2}}}}))
vi.mock('./BriefingStarterSources',()=>({visibleStarterSources:vi.fn(async (_db,_scope,items)=>
  items.filter((item:any)=>!item.source_ref?.startsWith('chat_message:')))}))
import { BriefingInspectionService, storedVerdict } from './BriefingInspectionService'
const scope={tenantId:'tenant',userId:'user'}
let actor=scope
const requestId='11111111-1111-4111-8111-111111111111'
function section(overrides:Record<string,unknown>={}) {
  return {id:'section-id',section:'calendar',payload:null,source_refs:[],as_of:null,stale_since:new Date(),
    state:'pending',error_code:null,dirty_version:'5',last_started_at:null,lease_until:null,...overrides}
}
function fixture(rows:any[]=[],judgments:any[]=[]) {
  const queries:Array<{text:string;params:any[]}>=[]
  const pool={on(){},async end(){},async connect(){return {release(){},async query(text:string,params:any[]){
    queries.push({text,params})
    if(text.includes('FROM public.lagebild_hint_judgment')) {
      const after=params.length===4 ? params[2] : null
      return {rows:judgments.filter(row=>!after || row.id<after).slice(0,params[params.length-1])}
    }
    if(text.includes('FROM public.lagebild_section') || text.includes('INSERT INTO public.lagebild_section')) return {rows}
    return {rows:[]}
  }}}}
  const db=new Kysely<any>({dialect:new PostgresDialect({pool:pool as any})})
  return {db,queries,service:new BriefingInspectionService(db)}
}
describe('Briefing inspection stored contract',()=>{
  it('denies tenant/user mismatches before accessing stored data',async()=>{
    const f=fixture()
    try {
      actor={...scope,userId:'other'}
      await expect(f.service.read(scope)).rejects.toMatchObject({statusCode:403})
      await expect(f.service.judgments(scope)).rejects.toMatchObject({statusCode:403})
      await expect(f.service.rebuild(scope)).rejects.toMatchObject({statusCode:403})
      expect(f.queries).toEqual([])
    } finally {actor=scope;await f.db.destroy()}
  })
  it('shows all nine sections with complete stored groups and unknown legacy build metadata',async()=>{
    const chat='chat_message:11111111-1111-4111-8111-111111111111'
    const f=fixture([section({payload:{items:[{ref:'calendar_event:a'}],test_items:[{ref:'calendar_event:test'}],
      excluded_items:[{ref:'calendar_event:past',reason:'past_date'}],
      starters:[{id:'question',text:'Revoked private question',source_ref:chat}],source_refs:[chat]},source_refs:[chat]})])
    try {
      const result=await f.service.read(scope)
      expect(result.sections).toHaveLength(9)
      expect(result.sections[0]).toMatchObject({build_info:null,metadata_status:'not_recorded',payload:{
        items:[{ref:'calendar_event:a'}],test_items:[{ref:'calendar_event:test'}],excluded_items:[{reason:'past_date'}],starters:[]}})
      expect(JSON.stringify(result)).not.toContain('Revoked private question')
      expect(JSON.stringify(result)).not.toContain(chat)
    } finally {await f.db.destroy()}
  })
  it('paginates every stored judgment and never fabricates historical reasons',async()=>{
    const judgments=Array.from({length:5},(_,i)=>({id:`00000000-0000-4000-8000-${String(5-i).padStart(12,'0')}`,
      input_hash:'a'.repeat(64),workload:'lagebild.hint_judgment',status:'completed',verdict:{kind:'calendar',meaning:'appointment',raw_model_trace:'secret'},
      error_code:null,created_at:new Date(),updated_at:new Date()}))
    const f=fixture([],judgments)
    try {
      const seen:string[]=[];let cursor:string|undefined
      do {
        const page=await f.service.judgments(scope,{limit:2,cursor})
        seen.push(...page.items.map(item=>item.id))
        expect(page.items.every(item=>item.reason===null && item.reason_status==='not_recorded')).toBe(true)
        expect(JSON.stringify(page)).not.toContain('secret')
        cursor=page.next_cursor??undefined
      } while(cursor)
      expect(seen).toEqual(judgments.map(row=>row.id))
      expect(f.queries.every(query=>query.params[0]===scope.tenantId && query.params[1]===scope.userId)).toBe(true)
    } finally {await f.db.destroy()}
  })
  it('queues rebuilds atomically and ignores failures from a previous request',async()=>{
    const pending={request_id:requestId,sections:['calendar'],target_dirty_version:'6'}
    const f=fixture([section({state:'unavailable',error_code:'OLD_FAILURE',payload:{rebuild_request:pending,
      build_info:{request_id:'old-request',dirty_version:'5',completed_at:new Date().toISOString()}}})])
    try {
      const result=await f.service.rebuild(scope,{request_id:requestId,sections:['calendar']})
      expect(result.progress).toMatchObject({state:'queued',total:1,failed:0,completed:0})
      const mutations=f.queries.filter(query=>query.text.includes('INSERT INTO'))
      expect(mutations).toHaveLength(1)
      expect(mutations[0].text).toContain('ON CONFLICT')
      expect(mutations[0].text).toContain('dirty_version=lagebild_section.dirty_version+1')
      expect(mutations[0].text).toContain('target_dirty_version')
    } finally {await f.db.destroy()}
  })
  it('requires matching request and at least the target version before reporting building or completion',async()=>{
    const payload={rebuild_request:{request_id:requestId,sections:['calendar'],target_dirty_version:'6'},
      build_info:{request_id:requestId,dirty_version:'6',completed_at:null as string|null}}
    const row=section({payload,lease_until:new Date(Date.now()+60000)})
    const f=fixture([row])
    try {
      expect(await f.service.progress(scope,requestId)).toMatchObject({state:'building',running:1})
      payload.build_info.dirty_version='7'
      payload.build_info.completed_at=new Date().toISOString();row.lease_until=null;row.state='ready'
      expect(await f.service.progress(scope,requestId)).toMatchObject({state:'ready',completed:1})
      payload.build_info.dirty_version='5'
      expect(await f.service.progress(scope,requestId)).toMatchObject({state:'queued',completed:0})
    } finally {await f.db.destroy()}
  })
  it('preserves request completion through subsequent scheduled builds',async()=>{
    const pending={request_id:requestId,sections:['calendar'],target_dirty_version:'9007199254740993',
      completed_at:new Date().toISOString(),completed_dirty_version:'9007199254740994',completion_state:'ready'}
    const row=section({state:'unavailable',error_code:'LATER_SCHEDULED_FAILURE',payload:{rebuild_request:pending,
      build_info:{request_id:null,dirty_version:'9007199254740995',completed_at:new Date().toISOString()}}})
    const f=fixture([row])
    try {
      expect(await f.service.progress(scope,requestId)).toMatchObject({state:'ready',completed:1,failed:0})
      pending.completion_state='failed';row.state='ready';row.error_code=null
      expect(await f.service.progress(scope,requestId)).toMatchObject({state:'failed',completed:0,failed:1})
      pending.completed_dirty_version='9007199254740992'
      expect(await f.service.progress(scope,requestId)).toMatchObject({state:'queued',completed:0,failed:0})
    } finally {await f.db.destroy()}
  })
  it('returns 404 once any selected section request is superseded',async()=>{
    const f=fixture([section({payload:{rebuild_request:{request_id:requestId,sections:['calendar','tasks'],target_dirty_version:'6'}}}),
      section({section:'tasks',payload:{rebuild_request:{request_id:'new-request',sections:['tasks'],target_dirty_version:'7'}}})])
    try {await expect(f.service.progress(scope,requestId)).rejects.toMatchObject({statusCode:404})}
    finally {await f.db.destroy()}
  })
  it('returns typed stored evidence while removing traces and provider fields',()=>{
    expect(storedVerdict({kind:'calendar',meaning:'appointment',api_key:'secret',evidence:{stage:'jev',reason:'Stored threshold decision',
      outcome:'kept',scores:{appointment:0.9},raw_model_trace:'secret'}})).toEqual({kind:'calendar',meaning:'appointment',
      evidence:{stage:'jev',reason:'Stored threshold decision',outcome:'kept',scores:{appointment:0.9}}})
  })
})
