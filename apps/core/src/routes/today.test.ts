import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../middleware/auth',()=>({requireAuth:vi.fn(async (request:any,reply:any)=>{
  if(request.headers.authorization!=='Bearer valid')return reply.status(401).send({error:'Unauthorized'})
  request.tenantId='tenant';request.user={id:'user'}
})}))
vi.mock('../services/DatabaseTenantContext',()=>({getDatabaseTenantContext:()=>actor}))
vi.mock('../services/today/TodayBriefComposer',()=>({TodayBriefComposer:vi.fn()}))
const model = vi.hoisted(() => ({ resolve: vi.fn(), route: vi.fn() }))
vi.mock('../ai-runtime/profiles/RuntimeProfileResolver', () => ({
  RuntimeProfileResolver: class { resolve = model.resolve },
}))
vi.mock('../ai-runtime/usage/providerRoute', () => ({ configuredProviderRoute: model.route }))
import { createSharedTodayRead, todayRoutes } from './today'
let actor:{tenantId:string;userId:string}|null={tenantId:'tenant',userId:'user'}
const apps:ReturnType<typeof Fastify>[]=[]
afterEach(async()=>{await Promise.all(apps.splice(0).map(a=>a.close()));actor={tenantId:'tenant',userId:'user'}})
const headers={authorization:'Bearer valid'}
async function fixture(){
  const logs:string[]=[],app=Fastify({logger:{stream:{write:(x:string)=>logs.push(x)}}});apps.push(app)
  const service={read:vi.fn(async()=>({page:{items:[]},state:'pending',source_reads:0}))}
  await app.register(todayRoutes,{service})
  return {app,service,logs}
}
describe('10.78 Today authenticated thin route',()=>{
  it('refuses absent auth, wrong tenant/user context and client scope/query before any disclosure',async()=>{
    const {app,service}=await fixture()
    expect((await app.inject({url:'/api/today'})).statusCode).toBe(401)
    actor={tenantId:'other',userId:'user'}
    expect((await app.inject({url:'/api/today',headers})).statusCode).toBe(403)
    actor={tenantId:'tenant',userId:'other'}
    expect((await app.inject({url:'/api/today',headers})).statusCode).toBe(403)
    actor={tenantId:'tenant',userId:'user'}
    expect((await app.inject({url:'/api/today?tenant_id=other',headers})).statusCode).toBe(400)
    expect((await app.inject({url:'/api/today?include_tests=1',headers})).statusCode).toBe(400)
    expect(service.read).not.toHaveBeenCalled()
  })
  it('accepts only the explicit saved-test switch and the requested display locale',async()=>{
    const {app,service}=await fixture()
    const r=await app.inject({url:'/api/today?include_tests=true',headers:{...headers,'x-sara-locale':'de'}})
    expect(r.statusCode).toBe(200)
    expect(service.read).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'},{includeTests:true,locale:'de'})
  })
  it('reads server-owned scope once and logs today_read_ms/source_reads/load1 without a rebuild',async()=>{
    const {app,service,logs}=await fixture();const r=await app.inject({url:'/api/today',headers})
    expect(r.statusCode).toBe(200);expect(r.headers['cache-control']).toBe('private, no-store')
    expect(service.read).toHaveBeenCalledTimes(1)
    expect(service.read).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'},{includeTests:false,locale:undefined})
    const measured=logs.map(x=>JSON.parse(x)).find(x=>x.msg==='Stored Today')
    expect(measured).toMatchObject({source_reads:0,today_read_ms:expect.any(Number),load1:expect.any(Number)})
  })
  it.each(['recent','done'] as const)('returns the exact saved %s part with the same owner fence and rejects a changed snapshot',async(partName)=>{
    const {app,service}=await fixture()
    const full={page:{items:[],atHand:{recent:[{id:'recent:one',title:'Private owner data'}]},visiblePerSection:2,learned:[],work:[],done:[{ref:'receipt:one',title:'Completed '.repeat(15000)}]},state:'ready',as_of:'2026-11-10T08:00:00Z',source_reads:0} as any
    service.read.mockResolvedValue(full)
    const initial=await app.inject({url:'/api/today',headers})
    const entry=initial.json().deferred.parts[partName]
    expect(initial.headers['server-timing']).toMatch(/today-read;dur=/)
    const part=await app.inject({url:entry.href,headers})
    expect(part.statusCode).toBe(200)
    expect(part.headers['cache-control']).toBe('private, no-store')
    expect(part.json()).toMatchObject({part:partName,path:partName==='done'?'page.done':'page.atHand.recent',value:partName==='done'?full.page.done:full.page.atHand.recent,source_reads:0})
    actor={tenantId:'other',userId:'user'}
    expect((await app.inject({url:entry.href,headers})).statusCode).toBe(403)
    actor={tenantId:'tenant',userId:'user'}
    full.as_of='2026-11-10T08:01:00Z'
    const stale=await app.inject({url:entry.href,headers})
    expect(stale.statusCode).toBe(409)
    expect(stale.json().code).toBe('TODAY_SNAPSHOT_CHANGED')
    expect((await app.inject({url:'/api/today/parts?part=recent&snapshot=bad',headers})).statusCode).toBe(400)
    expect((await app.inject({url:entry.href})).statusCode).toBe(401)
  })
  it('retains the explicitly requested full read without changing its data',async()=>{
    const {app,service}=await fixture()
    const full={page:{items:[],atHand:{recent:[{title:'Unchanged'}]},visiblePerSection:2},state:'ready',source_reads:0} as any
    service.read.mockResolvedValue(full)
    const result=await app.inject({url:'/api/today?view=full',headers})
    expect(result.json()).toEqual(full)
    expect(result.json()).not.toHaveProperty('deferred')
  })

  it('reports the effective model connection only on a self-hosted page and keeps the raw page', async () => {
    const {app,service}=await fixture()
    const full={page:{items:[],atHand:{recent:[]},work:[],learned:[]},state:'ready',source_reads:0} as any
    service.read.mockResolvedValue(full)
    const read=async()=> (await app.inject({url:'/api/today',headers})).json()
    try {
      vi.stubEnv('SARA_DEPLOYMENT_MODE','hosted')
      expect(await read()).not.toHaveProperty('editorial_status')
      expect(model.resolve).not.toHaveBeenCalled()
      vi.stubEnv('SARA_DEPLOYMENT_MODE','foss')
      model.resolve.mockRejectedValueOnce({code:'AI_RUNTIME_MODEL_NOT_CONFIGURED'})
      expect(await read()).toMatchObject({page:{items:[]},editorial_status:'no_model'})
      expect(model.resolve).toHaveBeenCalledWith({tenantId:'tenant',userId:'user',runtimeKey:'today.system_c',sourceType:'background'})
      model.resolve.mockResolvedValue({profile:{provider:'openai',model:'local'}})
      model.route.mockResolvedValueOnce({credential_missing:true}).mockResolvedValue({credential_missing:false})
      expect(await read()).toMatchObject({editorial_status:'no_model'})
      expect(await read()).toMatchObject({editorial_status:'available'})
      full.editorial_status='preparing'
      expect(await read()).toMatchObject({editorial_status:'preparing'})
    } finally { vi.unstubAllEnvs() }
  })

  it('records explicit editorial demand with verified scope and no caller parameters',async()=>{
    const app=Fastify();apps.push(app)
    const editorial={request:vi.fn(async()=>({queued:true}))}
    await app.register(todayRoutes,{service:{read:vi.fn()},editorial})
    expect((await app.inject({method:'POST',url:'/api/today/editorial/run'})).statusCode).toBe(401)
    actor={tenantId:'other',userId:'user'}
    expect((await app.inject({method:'POST',url:'/api/today/editorial/run',headers})).statusCode).toBe(403)
    actor={tenantId:'tenant',userId:'other'}
    expect((await app.inject({method:'POST',url:'/api/today/editorial/run',headers})).statusCode).toBe(403)
    actor={tenantId:'tenant',userId:'user'}
    expect((await app.inject({method:'POST',url:'/api/today/editorial/run',headers,payload:{tenant_id:'other'}})).statusCode).toBe(400)
    expect(editorial.request).not.toHaveBeenCalled()
    expect((await app.inject({method:'POST',url:'/api/today/editorial/run',headers})).statusCode).toBe(202)
    expect(editorial.request).toHaveBeenCalledWith({tenantId:'tenant',userId:'user'},'on_demand')
  })
})

describe('Today shared stored read',()=>{
  const value=(as_of:string)=>({as_of,page:{items:[]},state:'ready',source_reads:0}) as any
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
  function deferred(){
    let resolve!:(result:any)=>void,reject!:(reason:unknown)=>void
    const promise=new Promise<any>((yes,no)=>{resolve=yes;reject=no})
    return {promise,resolve,reject}
  }
  it('shares a cold read, serves stale immediately, and publishes the single background refresh',async()=>{
    const clock=vi.spyOn(Date,'now').mockReturnValue(0),shared=createSharedTodayRead(),warn=vi.fn()
    const first=deferred(),next=deferred(),read=vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    try{
      const one=shared('owner:scope','allowed',read,warn),two=shared('owner:scope','allowed',read,warn)
      await flush();expect(read).toHaveBeenCalledTimes(1)
      first.resolve({value:value('old'),revision:'allowed'})
      expect((await one).as_of).toBe('old');expect((await two).as_of).toBe('old')
      clock.mockReturnValue(15_000)
      expect((await shared('owner:scope','allowed',read,warn)).as_of).toBe('old')
      expect((await shared('owner:scope','allowed',read,warn)).as_of).toBe('old')
      await flush();expect(read).toHaveBeenCalledTimes(2)
      next.resolve({value:value('changed'),revision:'allowed'});await flush()
      expect((await shared('owner:scope','allowed',read,warn)).as_of).toBe('changed')
      expect(warn).not.toHaveBeenCalled()
    }finally{clock.mockRestore()}
  })
  it('does not extend the two-minute bound on a failed background refresh',async()=>{
    const clock=vi.spyOn(Date,'now').mockReturnValue(0),shared=createSharedTodayRead(),warn=vi.fn(),pending=deferred()
    const read=vi.fn().mockResolvedValueOnce({value:value('old'),revision:'allowed'}).mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('still unavailable'))
    try{
      await shared('owner:scope','allowed',read,warn)
      clock.mockReturnValue(15_000)
      expect((await shared('owner:scope','allowed',read,warn)).as_of).toBe('old')
      pending.reject(new Error('refresh unavailable'));await flush();expect(warn).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(120_000)
      await expect(shared('owner:scope','allowed',read,warn)).rejects.toThrow('still unavailable')
    }finally{clock.mockRestore()}
  })
  it('fences changed authority and ignores an older refresh completing after it',async()=>{
    const clock=vi.spyOn(Date,'now').mockReturnValue(0),shared=createSharedTodayRead(),warn=vi.fn(),oldRefresh=deferred()
    const read=vi.fn().mockResolvedValueOnce({value:value('private-before-change'),revision:'old-policy'})
      .mockReturnValueOnce(oldRefresh.promise).mockResolvedValueOnce({value:value('new-authorized-page'),revision:'new-policy'})
    try{
      await shared('tenant:owner:false:de','old-policy',read,warn)
      clock.mockReturnValue(15_000)
      await shared('tenant:owner:false:de','old-policy',read,warn)
      expect((await shared('tenant:owner:false:de','new-policy',read,warn)).as_of).toBe('new-authorized-page')
      oldRefresh.resolve({value:value('old-policy-page'),revision:'old-policy'});await flush()
      expect((await shared('tenant:owner:false:de','new-policy',read,warn)).as_of).toBe('new-authorized-page')
      const different=vi.fn().mockResolvedValue({value:value('different-owner-scope'),revision:'new-policy'})
      expect((await shared('tenant:other:false:de','new-policy',different,warn)).as_of).toBe('different-owner-scope')
    }finally{clock.mockRestore()}
  })
  it('refuses a read whose authority changed while it was loading',async()=>{
    const shared=createSharedTodayRead(),read=vi.fn().mockResolvedValue({value:value('revoked'),revision:'changed'})
    await expect(shared('owner:scope','prior',read,vi.fn())).rejects.toMatchObject({code:'TODAY_AUTHORITY_CHANGED'})
  })
})
