import {beforeEach,describe,expect,it,vi} from 'vitest'
const mocks=vi.hoisted(()=>({fresh:vi.fn(),load:vi.fn(),mailAdapter:vi.fn(),compose:vi.fn(),preferences:vi.fn()}))
vi.mock('../../config/database',()=>({getDatabase:vi.fn()}))
vi.mock('../DatabaseTenantContext',()=>({getDatabaseTenantContext:()=>({tenantId:'tenant',userId:'user'}),
  runWithDatabaseTenantContext:(_context:unknown,fn:()=>unknown)=>fn()}))
vi.mock('../TenantAccessService',()=>({TenantAccessService:class {resolveTenantContextFresh=mocks.fresh},TenantAccessError:class extends Error{}}))
vi.mock('./BriefingSettingsService',()=>({BriefingSettingsService:class {load=mocks.load}}))
vi.mock('../read-adapters/CanonicalTaskReadGateway',()=>({CanonicalTaskReadGateway:class{}}))
vi.mock('../atomic-units/KnowledgePreferenceService',()=>({KnowledgePreferenceService:class{readCurrent=mocks.preferences}}))
vi.mock('../EmailGateEmailsService',()=>({EmailGateEmailsService:class{constructor(){mocks.mailAdapter()}}}))
vi.mock('../retrieval/EmailRetrievalGatewayService',()=>({EmailRetrievalGatewayService:class{constructor(){mocks.mailAdapter()}}}))
vi.mock('../retrieval/ContactReadGatewayService',()=>({ContactReadGatewayService:class{constructor(){mocks.mailAdapter()}}}))
vi.mock('../MailIdentityService',()=>({loadMailSourceIdentities:vi.fn(),mailSourceAccountEmails:vi.fn()}))
vi.mock('./HintJudgmentService',()=>({HintJudgmentService:class{},structuralMeaning:vi.fn()}))
vi.mock('./HintContextService',()=>({HintContextService:class{constructor(){mocks.mailAdapter()}}}))
vi.mock('./HintCompositionService',()=>({HintCompositionService:class{compose=mocks.compose}}))
vi.mock('./BriefingStarterService',()=>({daytimeStarters:()=>[],starterCandidates:()=>[],BriefingStarterService:class{}}))
import {LagebildService} from './LagebildService'
import {defaultBriefingBuildScope} from './BriefingBuildScope'
import {collapseTests} from './semantics'

const scope={tenantId:'tenant',userId:'user'}
function fixture(payload:Record<string,unknown>|null=null) {
  const state={dirty:'3',payload,updates:[] as Array<{set:any;where:any[]}>}
  const db={
    updateTable:()=>{
      const update={set:{} as any,where:[] as any[]}
      const query:any={set:(value:any)=>{update.set=value;state.updates.push(update);return query},
        where:(...args:any[])=>{update.where.push(args);return query},returning:()=>query,
        executeTakeFirst:async()=>{
          if(update.set.last_started_at)return {id:'row',dirty_version:state.dirty,payload:state.payload}
          const version=update.where.find(args=>args[0]==='dirty_version')?.[2]
          if(version!==undefined && version!==state.dirty)return undefined
          if(update.set.payload && typeof update.set.payload.toOperationNode!=='function')state.payload=update.set.payload
          return {id:'row'}
        },execute:async()=>[]}
      return query
    },
    selectFrom:()=>{const query:any={select:()=>query,where:()=>query,executeTakeFirst:async()=>({additional_preferences:{}})};return query},
  }
  return {state,service:new LagebildService(db as any)}
}
beforeEach(()=>{
  vi.clearAllMocks()
  mocks.fresh.mockResolvedValue({tenantRole:'member',memberships:[{tenant_id:'tenant'}]})
  mocks.compose.mockImplementation(async(_scope:unknown,candidates:unknown)=>candidates)
  mocks.load.mockResolvedValue({...defaultBriefingBuildScope(),version:8,prompts:{composition:{text:'custom'},faithful:{text:null}}})
})
describe('Briefing build publication controls',()=>{
  it.each([true, false])('keeps an empty current week factual with readable expired details=%s', async readable => {
    mocks.preferences.mockResolvedValue({complete: true, weekly_priorities: [], limitations: [],
      last_expired_weekly_priority: readable ? {unit_id: 'expired', sentence: 'TEST weekly focus', valid_until: '2026-11-01T22:59:59.999Z'} : null})
    const payload = await (fixture().service as any).buildSection(scope, 'weekly_priorities', new Date(), '2026-11-08', 'Europe/Vienna')
    expect(mocks.preferences).toHaveBeenCalledWith(scope, {includeExpiredWeeklyPriority: true})
    expect(payload.items).toEqual([])
    expect(payload.time_zone).toBe('Europe/Vienna')
    expect(payload.weekly_priorities).toEqual({current_count: 0, href: '/settings/memory/user?object=user',
      last_expired: readable ? {ref: 'atomic_unit:expired', title: 'TEST weekly focus', valid_until: '2026-11-01T22:59:59.999Z'} : null})
    expect(payload.source_refs).toEqual(readable ? ['atomic_unit:expired', 'user:user'] : ['user:user'])
  })
  it('keeps a valid current priority and never claims an empty week from an incomplete read', async () => {
    mocks.preferences.mockResolvedValue({complete: true, limitations: [], weekly_priorities: [{unit_id: 'current', sentence: 'Current focus'}]})
    const service = fixture().service as any
    const payload = await service.buildSection(scope, 'weekly_priorities', new Date(), '2026-11-08', 'Europe/Vienna')
    expect(payload.items).toHaveLength(1)
    expect(payload.weekly_priorities).toMatchObject({current_count: 1, last_expired: null})
    mocks.preferences.mockResolvedValue({complete: false, limitations: [], weekly_priorities: []})
    await expect(service.buildSection(scope, 'weekly_priorities', new Date(), '2026-11-08', 'Europe/Vienna'))
      .rejects.toThrow('LAGEBILD_WEEKLY_PRIORITIES_INCOMPLETE')
  })
  it('loads settings once, records a manual completion past its dirty lower bound and preserves applied scope',async()=>{
    const request={request_id:'request',trigger:'manual',target_dirty_version:'1'}
    const {state,service}=fixture({...collapseTests([]),rebuild_request:request})
    const build=vi.spyOn(service as any,'buildSection').mockResolvedValue(collapseTests([{ref:'task:one',source_refs:['task:one']}]))
    expect(await service.build(scope,'tasks')).toEqual({built:true})
    expect(mocks.load).toHaveBeenCalledTimes(1)
    expect(mocks.load).toHaveBeenCalledWith(scope)
    expect(build.mock.calls[0][5]).toMatchObject({version:8,horizon_days:7})
    expect(build.mock.calls[0][6]).toEqual({prompts:{composition:'custom',faithful:null}})
    expect(state.payload).toMatchObject({briefing_scope:{version:8},build_info:{schema_version:1,trigger:'manual',settings_version:8,request_id:'request',dirty_version:'3'},
      rebuild_request:{...request,completion_state:'ready',completed_dirty_version:'3'}})
    expect((state.payload!.build_info as any).completed_at).toEqual(expect.any(String))
    expect(state.payload!.briefing_scope).not.toHaveProperty('prompts')
  })
  it('does not publish source data after a dirty-version fence and releases only its own lease',async()=>{
    const {state,service}=fixture()
    vi.spyOn(service as any,'buildSection').mockImplementation(async()=>{
      state.dirty='4';state.payload=null
      return collapseTests([{ref:'task:revoked',source_refs:['task:revoked']}])
    })
    expect(await service.build(scope,'tasks')).toEqual({built:false})
    expect(state.payload).toBeNull()
    const released=state.updates.at(-1)!
    expect(released.set).toEqual({lease_until:null})
    expect(released.where.map(args=>args[0])).toEqual(['id','last_started_at'])
  })
  it('publishes fresh mail and unchanged hint facts when composition is unavailable',async()=>{
    const {state,service}=fixture()
    const facts=[{ref:'hint:one',title:'Source fact',source_refs:['hint:one']}]
    const limitation='Zusammenstellung noch nicht verfügbar; die belegten Einzelfakten werden unverändert gezeigt.'
    const hints={...collapseTests(facts),composition:{state:'unavailable'},limitations:[limitation]}
    vi.spyOn(service as any,'buildSection').mockResolvedValue({...collapseTests([{ref:'mail:one'}]),saved_hints:hints})
    expect(await service.build(scope,'important_mail')).toEqual({built:true})
    const publication=state.updates.find(update=>update.set.state==='ready')!
    expect(publication.set).toMatchObject({state:'ready',error_code:null,stale_since:null,
      payload:{items:[{ref:'mail:one'}],saved_hints:{items:facts,composition:{state:'unavailable'},limitations:[limitation]}}})
  })
  it('releases its lease after an incomplete refresh is fenced by a newer dirty request',async()=>{
    const previous=collapseTests([{ref:'task:last-good'}])
    const newer={...previous,rebuild_request:{request_id:'newer',target_dirty_version:'4'}}
    const {state,service}=fixture(previous)
    vi.spyOn(service as any,'buildSection').mockImplementation(async()=>{
      // A manual dependent request arrives while this older attempt is composing hints.
      state.dirty='4';state.payload=newer
      return {...collapseTests([]),saved_hints:{composition:{state:'pending'}}}
    })
    expect(await service.build(scope,'important_mail')).toEqual({built:false,reason:'SECTION_REBUILD_INCOMPLETE'})
    expect(state.payload).toBe(newer)
    const retained=state.updates.at(-2)!
    expect(retained.where).toContainEqual(['dirty_version','=','3'])
    const released=state.updates.at(-1)!
    expect(released.set).toEqual({lease_until:null})
    expect(released.where.map(args=>args[0])).toEqual(['id','last_started_at'])
    // Equality to this attempt's start protects a subsequent claimant's lease as well.
    expect(released.where).toContainEqual(['last_started_at','=',state.updates[0].set.last_started_at])
  })
  it('records failures with canonical empty-array fallback and no raw error string',async()=>{
    const {state,service}=fixture()
    vi.spyOn(service as any,'buildSection').mockRejectedValue(new Error('private provider detail'))
    await expect(service.build(scope,'tasks')).rejects.toThrow('private provider detail')
    const failure=state.updates.find(update=>update.set.state==='unavailable')!
    expect(failure.set.error_code).toBe('LAGEBILD_SOURCE_READ_FAILED')
    const metadata=JSON.stringify(failure.set.payload.toOperationNode())
    expect(metadata).toContain('collapsed_test_count')
    expect(metadata).toContain('test_items')
    expect(metadata).not.toContain('private provider detail')
    expect(failure.where).toContainEqual(['dirty_version','=','3'])
    expect(state.updates.at(-1)!.set).toEqual({lease_until:null})
  })
  it('builds calendar hints with mail disabled without constructing mail adapters',async()=>{
    const event=(ref:string,meaning:string)=>({ref,source_refs:[ref],title:ref,hint_meaning:meaning,is_all_day:true,
      start_date:'2026-10-26',end_date:'2026-10-26',days:['2026-10-26']})
    const calendar=collapseTests([event('calendar_event:holiday','holiday'),event('calendar_event:appointment','appointment')])
    const db={selectFrom:(table:string)=>{const query:any={select:()=>query,where:()=>query,
      executeTakeFirst:async()=>table==='lagebild_section'?{payload:calendar}:{additional_preferences:{}}};return query}}
    const service=new LagebildService(db as any)
    const config=defaultBriefingBuildScope()
    config.sections.important_mail=false;config.sections.starters=false
    const result=await (service as any).mail(scope,new Date('2026-10-25T12:00:00Z'),config,{})
    expect(result.enabled).toBe(false)
    expect(result.items).toEqual([])
    expect(result.saved_hints.items[0]).toMatchObject({type:'holiday'})
    expect(mocks.mailAdapter).not.toHaveBeenCalled()
    expect(mocks.compose).toHaveBeenCalledTimes(1)
  })
  it('skips disabled sections and explicit empty source selections before source reads',async()=>{
    const db={selectFrom:vi.fn()}
    const service=new LagebildService(db as any),config=defaultBriefingBuildScope()
    config.sections.tasks=false
    expect(await (service as any).buildSection(scope,'tasks',new Date(),'2026-10-25','Europe/Vienna',config)).toMatchObject({enabled:false,items:[],test_items:[]})
    config.sources.calendars=[]
    expect(await (service as any).calendar(scope,'2026-10-25','Europe/Vienna',new Date(),config)).toMatchObject({enabled:true,items:[]})
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
  it('rejects revoked membership before claiming or loading user settings',async()=>{
    const {state,service}=fixture()
    mocks.fresh.mockResolvedValue({tenantRole:'admin',memberships:[]})
    await expect(service.build(scope,'tasks')).rejects.toThrow('MEMBERSHIP_REVOKED')
    expect(state.updates).toEqual([])
    expect(mocks.load).not.toHaveBeenCalled()
  })
})
