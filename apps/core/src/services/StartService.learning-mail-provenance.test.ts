vi.hoisted(()=>{process.env.DATABASE_URL??='postgresql://unit:tests@127.0.0.1:1/unused'})
import {describe,it,expect,vi} from 'vitest'
import {StartService,startLearningMailSourceRefs} from './StartService'

const mailAdmission=vi.hoisted(()=>vi.fn())
vi.mock('./read-adapters/BackgroundWorkReadAdapter',async(importOriginal)=>({
  ...await importOriginal<typeof import('./read-adapters/BackgroundWorkReadAdapter')>(),
  readBackgroundSourceObject:mailAdmission,
}))

const mailA='10000000-0000-4000-8000-000000000001',mailB='10000000-0000-4000-8000-000000000002'
const input={tenantId:'tenant',userId:'user',subjectId:'subject',unitId:'unit'}
const assertion={unit_id:'unit',value:'Literal saved value',lineage:{sources:[{object_type:'email_message',object_id:mailB}],evidence_refs:[{object_type:'email_message',object_id:mailA}]}}
const context=(status='success',units=[{assertion}])=>({status,current:{units,contradictions:[]},omitted_count:0})
const read=(reader:any)=>(StartService.prototype as any).readSelectedRecentLearning.call({},reader,input)

describe('N4 recent learning admitted mail provenance',()=>{
  it('uses only explicit admitted mail object identities, stable and deduplicated',()=>{
    const sources=[{object_type:'email_message',object_id:mailB},{object_type:'email_message',object_id:mailA},{object_type:'email_message',object_id:mailB},{object_type:'chat_message',object_id:mailA},{object_type:'email_message',object_id:'invalid'}]
    expect(startLearningMailSourceRefs({sources,evidence_refs:[{object_type:'email_message',object_id:mailA}]})).toEqual(['email_message:'+mailA,'email_message:'+mailB])
    expect(startLearningMailSourceRefs({sources:[{title:'email_message:'+mailA,locator:{segment_ref:{object_type:'email_message',object_id:mailA}}}]})).toEqual([])
  })
  it('captures lineage from the same canonical selected assertion without another reader call',async()=>{
    const reader={readV2:vi.fn().mockResolvedValue(context())}
    expect(await read(reader)).toMatchObject({value:assertion.value,visible:true,mailSourceRefs:['email_message:'+mailA,'email_message:'+mailB]})
    expect(reader.readV2).toHaveBeenCalledTimes(1)
    expect(reader.readV2).toHaveBeenCalledWith({tenant_id:input.tenantId,user_id:input.userId,object_ref_id:input.subjectId,profile:'current',limit:100,after:undefined})
  })
  it('never returns a grouping key for an unknown or absent selected assertion',async()=>{
    expect(await read({readV2:vi.fn().mockResolvedValue(context('unknown'))})).toMatchObject({visible:false,mailSourceRefs:[]})
    expect(await read({readV2:vi.fn().mockResolvedValue(context('success',[]))})).toMatchObject({visible:false,mailSourceRefs:[]})
  })
})

describe('N4 locator-only source keys use current mail admission',()=>{
  it('scopes evidence to admitted unit/tenant/workspace and rejects foreign or unreadable keys',async()=>{
    const filters:any[]=[]
    const tenant='tenant'
    const row=(id:string,t=tenant)=>({locator_json:{type:'text_span',segment_ref:{tenant_id:t,object_type:'email_message',object_id:id}}})
    const chain:any={select:()=>chain,where:(...args:any[])=>{filters.push(args);return chain},execute:async()=>[row(mailA),row(mailB),row(mailB,'foreign'),{locator_json:null}]}
    const db={selectFrom:vi.fn(()=>chain)}
    mailAdmission.mockImplementation(async(_db,scope,ref)=>scope.userId==='user'&&ref==='email_message:'+mailA?{ref}:null)
    const result=await (StartService.prototype as any).readRecentLearningMailSourceRefs.call({db},input,[])
    expect(result).toEqual(['email_message:'+mailA])
    expect(filters).toEqual([['tenant_id','=','tenant'],['workspace_key','=','00000000-0000-0000-0000-000000000000'],['unit_id','=','unit'],['locator_type','=','text_span']])
    expect(mailAdmission).toHaveBeenCalledTimes(2)
    expect(await (StartService.prototype as any).readRecentLearningMailSourceRefs.call({db},{...input,userId:'foreign'},[])).toEqual([])
  })
})
