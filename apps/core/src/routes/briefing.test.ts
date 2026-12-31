import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth',()=>({requireAuth:vi.fn(async (request:any,reply:any)=>{
  if (request.headers.authorization !== 'Bearer valid') return reply.status(401).send({error:'Unauthorized'})
  request.tenantId='tenant';request.user={id:'user'}
})}))
vi.mock('../services/DatabaseTenantContext',()=>({getDatabaseTenantContext:()=>actor}))
vi.mock('../services/lagebild/LagebildService',()=>({LagebildService:vi.fn()}))
vi.mock('../services/lagebild/BriefingInspectionService',()=>({BriefingInspectionService:vi.fn()}))
vi.mock('../services/lagebild/BriefingSettingsService',async()=>{
  const {z}=await import('zod')
  return {BriefingSettingsService:vi.fn(),briefingSettingsUpdateSchema:z.object({expected_version:z.number(),patch:z.object({horizon_days:z.number()})}).strict()}
})
import { briefingRoutes } from './briefing'
let actor: {tenantId:string;userId:string}|null={tenantId:'tenant',userId:'user'}
const apps:ReturnType<typeof Fastify>[]=[]
afterEach(async()=>{await Promise.all(apps.splice(0).map(app=>app.close()));actor={tenantId:'tenant',userId:'user'}})
async function fixture() {
  const service={read:vi.fn(async()=>({snapshot:{}})),judgments:vi.fn(async()=>({items:[],has_more:false,next_cursor:null})),
    rebuild:vi.fn(async (_scope:unknown,input:any)=>({request_id:input.request_id??'request',progress:{state:'queued'}})),
    progress:vi.fn(async()=>({state:'queued'}))}
  const settings={read:vi.fn(async()=>({settings:{version:1}})),update:vi.fn(async()=>({version:2}))}
  const starters={readStarters:vi.fn(async()=>({starters:[{id:'one',text:'Was steht heute an?',reason_kind:'daytime'}],starter_status:{state:'ready',as_of:null}}))}
  const app=Fastify();apps.push(app)
  await app.register(briefingRoutes,{service,settings,starters} as any)
  return {app,service,settings,starters}
}
const headers={authorization:'Bearer valid'}
describe('Briefing actor and request contract',()=>{
  it('requires authentication and a matching database actor',async()=>{
    const {app,service}=await fixture()
    expect((await app.inject({url:'/api/briefing'})).statusCode).toBe(401)
    actor={tenantId:'other',userId:'user'}
    expect((await app.inject({url:'/api/briefing',headers})).statusCode).toBe(403)
    expect(service.read).not.toHaveBeenCalled()
  })
  it('rejects client scope and uses only the authenticated actor',async()=>{
    const {app,service}=await fixture()
    expect((await app.inject({url:'/api/briefing?tenantId=other',headers})).statusCode).toBe(400)
    expect((await app.inject({url:'/api/briefing/judgments?limit=100&cursor=cursor',headers})).statusCode).toBe(200)
    expect(service.judgments).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'},{limit:100,cursor:'cursor'})
    expect((await app.inject({url:'/api/briefing/judgments?limit=101',headers})).statusCode).toBe(400)
  })
  it('reads starters with server scope only and refuses unauthenticated or cross-actor disclosure',async()=>{
    const {app,starters}=await fixture()
    expect((await app.inject({url:'/api/briefing/starters'})).statusCode).toBe(401)
    expect((await app.inject({url:'/api/briefing/starters?userId=other',headers})).statusCode).toBe(400)
    const result=await app.inject({url:'/api/briefing/starters',headers})
    expect(result.statusCode).toBe(200)
    expect(result.json().starters[0].text).toBe('Was steht heute an?')
    expect(starters.readStarters).toHaveBeenCalledTimes(1)
    expect(starters.readStarters).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'})
    actor={tenantId:'tenant',userId:'other'}
    expect((await app.inject({url:'/api/briefing/starters',headers})).statusCode).toBe(403)
    expect(starters.readStarters).toHaveBeenCalledTimes(1)
  })
  it('accepts a section rebuild in the background and rejects unknown sections',async()=>{
    const {app,service}=await fixture()
    const result=await app.inject({method:'POST',url:'/api/briefing/rebuild',headers,payload:{sections:['calendar']}})
    expect(result.statusCode).toBe(202)
    expect(service.rebuild).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'},{sections:['calendar'],trigger:'manual'})
    expect((await app.inject({method:'POST',url:'/api/briefing/rebuild',headers,payload:{sections:['other']}})).statusCode).toBe(400)
  })
  it('passes the saved version and same request identity to the settings rebuild',async()=>{
    const {app,service,settings}=await fixture()
    const result=await app.inject({method:'PATCH',url:'/api/settings/briefing',headers,payload:{expected_version:1,patch:{horizon_days:3}}})
    expect(result.statusCode).toBe(200)
    const requestId=result.json().request_id
    expect(settings.update).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'},
      {expected_version:1,patch:{horizon_days:3}},requestId)
    expect(service.rebuild).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'},
      {request_id:requestId,trigger:'settings',settings_version:2})
  })
})
