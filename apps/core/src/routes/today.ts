import { readSystemCEntryStates, projectSystemCEntryStates } from '../services/today/SystemCEntryState'
import { projectTodayDecisionReplies } from '../services/today/SystemCFeedback'
import { projectSystemCDeadlineClock } from '../services/today/SystemCProjection'
import { readLatestSystemCEditorialRun } from '../services/today/SystemCRunReader'
import {SystemCSettingsService,systemCSettingsUpdateSchema,systemCSettingsView} from '../services/today/SystemCSettings'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { getDatabase } from '../config/database'
import { requestLagebildReadRefresh } from '../services/lagebild/LagebildDemandRefresh'
import { loadavg } from 'node:os'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { withoutDatabaseConnectionScope, withIdleDatabaseConnectionsReleased } from '../config/database-connection-scope'
import { withCandidatePhaseTimings, type CandidatePhaseTimes } from '../config/candidate-phase-timings'
import { TodayBriefComposer } from '../services/today/TodayBriefComposer'
import { createSharedTodayRead } from '../services/today/SharedTodayRead'
import { todayDeferredPartSchema, todayBriefSectionKeySchema, todayEditorialRunSchema, type TodayEditorialRun } from '@sara/contracts'
import { initialTodayResponse, deferredTodayPart, todayPage } from '../services/today/TodayResponseDelivery'
import { OperationError } from '../utils/errors'

const editorialRequest=z.object({republish_run_id:z.string().uuid().optional()}).strict()
const testSwitch=z.enum(['true','false']).optional()
const query = z.object({include_tests:testSwitch,view:z.enum(['initial','full']).default('initial')}).strict()
const partQuery=z.object({include_tests:testSwitch,part:todayDeferredPartSchema,snapshot:z.string().regex(/^[a-f0-9]{16}$/).optional(),section:todayBriefSectionKeySchema.optional(),offset:z.coerce.number().int().nonnegative().optional(),edition:z.string().optional(),after:z.string().optional()}).strict().refine(value => value.snapshot !== undefined || ((value.part === 'items' && value.section !== undefined || value.part === 'recent' || value.part === 'work' || value.part === 'learned') && value.offset !== undefined && value.edition !== undefined))

type StoredToday = Awaited<ReturnType<TodayBriefComposer['read']>>
export { createSharedTodayRead } from '../services/today/SharedTodayRead'

// A missing model must never prevent the saved agenda and tasks from loading.
async function overviewStatus(scope: {tenantId:string;userId:string}, queued: boolean): Promise<StoredToday['editorial_status']> {
  try {
    const { RuntimeProfileResolver } = await import('../ai-runtime/profiles/RuntimeProfileResolver')
    const { profile } = await new RuntimeProfileResolver(getDatabase(), { initializeDefaults: false })
      .resolve({ ...scope, runtimeKey: 'today.system_c', sourceType: 'background' })
    const { configuredProviderRoute } = await import('../ai-runtime/usage/providerRoute')
    const route = await configuredProviderRoute({ tenantId: scope.tenantId, provider: profile.provider, model: profile.model })
    return route.credential_missing ? 'no_model' : queued ? 'preparing' : 'available'
  } catch (error) {
    return (error as {code?:string})?.code === 'AI_RUNTIME_MODEL_NOT_CONFIGURED' ? 'no_model' : 'unknown'
  }
}

export async function todayRoutes(app: FastifyInstance, options: {service?: Pick<TodayBriefComposer,'read'>;editorial?:{request:(scope:{tenantId:string;userId:string},trigger:'open'|'on_demand')=>Promise<{queued:boolean}>;republish?:(scope:{tenantId:string;userId:string},id:string)=>Promise<TodayEditorialRun|null>}} = {}) {
  const sharedStoredRead=createSharedTodayRead<StoredToday>()
  const editorial=async()=>options.editorial??(options.service?null:new (await import('../services/today/SystemCService')).SystemCService())
  const readBudget=async(scope:{tenantId:string;userId:string})=>{
    try{return await new (await import('../services/today/SystemCService')).SystemCService().budgetStatus(scope)}
    catch{return null}
  }
  const read = (partRead: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = getDatabaseTenantContext()
    if (!request.tenantId || !request.user?.id) return reply.status(401).send({error:'Authentication required',code:'UNAUTHORIZED'})
    if (actor?.tenantId !== request.tenantId || actor.userId !== request.user.id)
      return reply.status(403).send({error:'Authenticated Today actor required',code:'TODAY_USER_CONTEXT_REQUIRED'})
    try {
      const readOptions=partRead?partQuery.parse(request.query):query.parse(request.query)
      const locale=request.headers['x-sara-locale']??request.headers['x-user-locale']
      const started = performance.now()
      const scope={tenantId:request.tenantId,userId:request.user.id}
      const composer=options.service??new TodayBriefComposer()
      const displayOptions={includeTests:readOptions.include_tests==='true',locale:typeof locale==='string'?locale:undefined}
      const readFull=()=>composer.read(scope,displayOptions)
      const revision=options.service?null:await (composer as TodayBriefComposer).readAuthorityRevision(scope)
      const authorityMs=performance.now()-started
      const storedReadStarted=performance.now()
      const storedPhases: CandidatePhaseTimes = {}
      let storedAttempts = 0
      // Return the request's idle authority client while it waits. During a refresh the
      // projections run between queries, so reserve connections only for the queries themselves.
      const full=options.service?await readFull():await withCandidatePhaseTimings(storedPhases, () => withIdleDatabaseConnectionsReleased(()=>sharedStoredRead(
        `${scope.tenantId}:${scope.userId}:${readOptions.include_tests==='true'}:${typeof locale==='string'?locale:''}`,
        revision!,
        ()=>withoutDatabaseConnectionScope(()=>runWithDatabaseTenantContext({...actor},async()=>{
          const value=await readFull()
          const currentRevision=await (composer as TodayBriefComposer).readAuthorityRevision(scope)
          storedAttempts++
          return {value,revision:currentRevision}
        })),
        error=>request.log.warn({code:error instanceof OperationError?error.code:'TODAY_REFRESH_FAILED'},'Stored Today refresh failed')
      ), 'today.shared_read'))
      const storedReadMs=performance.now()-storedReadStarted
      // A page read refreshes raw sources only; it never requests a paid C edition.
      const refreshRequest=!options.service&&!('part' in readOptions)&&readOptions.view==='initial'
        ? withoutDatabaseConnectionScope(()=>runWithDatabaseTenantContext({...actor},()=>requestLagebildReadRefresh(getDatabase(),scope))) : null
      const refreshDeferred=(error:{code?:string}|undefined)=>{request.log.warn({code:error?.code??'LAGEBILD_DEMAND_REFRESH_FAILED'},'Today source refresh deferred');return null}
      const refreshing=refreshRequest?.then(answer=>{void answer.queued.catch(refreshDeferred);return answer.refreshing}).catch(refreshDeferred)
      let storedPoolMs = 0
      let storedSqlMs = 0
      for (const [phase, duration] of Object.entries(storedPhases)) {
        if (typeof duration !== 'number') continue
        if (/_db_acquire_\d+_duration_ms$/.test(phase)) storedPoolMs += duration
        if (/_sql_\d+_duration_ms$/.test(phase)) storedSqlMs += duration
      }
      // Process status is live run metadata, not part of the cached successful edition.
      // Keep the verified owner/tenant fence even when the Today carrier has moved on.
      const selfHostedPage = process.env.SARA_DEPLOYMENT_MODE === 'foss' && !('part' in readOptions) && readOptions.view === 'initial'
      const latestRun=!options.service && !('part' in readOptions) && (readOptions.view==='full' || selfHostedPage)
        ? todayEditorialRunSchema.safeParse(await readLatestSystemCEditorialRun(getDatabase(),scope))
        : null
      const budget=!options.service&&!('part' in readOptions)&&readOptions.view==='full'
        ?await readBudget(scope):null
      let editorialRun=latestRun?.success?latestRun.data:full.editorial_run
      let forecastMs=0
      // The brief shows a retry time only for a deferred edition. The explicit
      // full view still includes current eligibility for every run state.
      if (!options.service && editorialRun && !('part' in readOptions) && (
        readOptions.view === 'full' || editorialRun.state === 'deferred' || editorialRun.state === 'deferred_load'
      )) {
        const forecastStarted=performance.now()
        try{editorialRun=await new (await import('../services/today/SystemCService')).SystemCService().withNextDue(scope,editorialRun)}
        catch{editorialRun={...editorialRun,next_due_at:null}} // Unknown timing must not become a stale backoff clock.
        forecastMs=performance.now()-forecastStarted
      }
      const entryStatesStarted=performance.now()
      const ownerStates=options.service?[]:await readSystemCEntryStates(getDatabase(),scope)
      const now=new Date()
      const current=projectSystemCEntryStates(projectSystemCDeadlineClock(full.page,now),ownerStates,now)
      let page=current
      // Decisions can change independently of the shared editorial snapshot.
      if(!options.service&&page.items.some(item=>item.has_proposed_effects)){
        const {ChatUserApprovalService}=await import('../services/chat/ChatUserApprovalService')
        page=await new ChatUserApprovalService(getDatabase()).prepareForToday(scope,page)
      }
      if(!options.service)page=await projectTodayDecisionReplies(getDatabase(),scope,page)
      const status = selfHostedPage ? await overviewStatus(scope, full.editorial_status === 'preparing' || editorialRun?.state === 'running') : undefined
      const visibleFull={...full,...(status ? {editorial_status:status} : {}),...(budget?{editorial_budget:budget}:{}),...(editorialRun?{editorial_run:editorialRun}:{}),page}
      const entryStatesMs=performance.now()-entryStatesStarted
      const beingRefreshed=await refreshing
      const result='part' in readOptions
        ? readOptions.snapshot !== undefined
          ? deferredTodayPart(scope,visibleFull,readOptions.part,readOptions.snapshot)
          : todayPage(scope,visibleFull,readOptions.part as 'items' | 'recent' | 'work' | 'learned',readOptions.section,readOptions.offset!,readOptions.edition === '' ? null : readOptions.edition!,readOptions.after)
        : readOptions.view==='full'?visibleFull:{...initialTodayResponse(scope,visibleFull),...(beingRefreshed?{refreshing:beingRefreshed}:{})}
      const elapsed=performance.now()-started
      request.log.info({today_read_ms:elapsed,authority_ms:authorityMs,stored_read_ms:storedReadMs,stored_attempts:storedAttempts,stored_pool_ms:storedPoolMs,stored_sql_ms:storedSqlMs,forecast_ms:forecastMs,entry_states_ms:entryStatesMs,source_reads:0,load1:loadavg()[0]},'Stored Today')
      const timing = {
        'today-read': elapsed,
        'today-authority': authorityMs,
        'today-stored': storedReadMs,
        ...(storedAttempts ? {'today-stored-pool': storedPoolMs, 'today-stored-sql': storedSqlMs} : {}),
        'today-forecast': forecastMs,
        'today-entry-states': entryStatesMs,
      }
      reply.header('Server-Timing', Object.entries(timing)
        .map(([name, duration]) => `${name};dur=${duration.toFixed(3)}`).join(', '))
      return reply.header('Cache-Control','private, no-store').send(result)
    } catch (error) {
      if (error instanceof z.ZodError) return reply.status(400).send({error:'Invalid Today query',code:'VALIDATION_ERROR'})
      if (error instanceof OperationError) return reply.status(error.statusCode).send({error:error.message,code:error.code})
      throw error
    }
  }
  app.get('/api/today', {preHandler:[requireAuth]}, read(false))
  const settingsHandler=(write:boolean)=>async(request:FastifyRequest,reply:FastifyReply)=>{
    const actor=getDatabaseTenantContext()
    if(!request.tenantId||!request.user?.id)return reply.status(401).send({code:'UNAUTHORIZED'})
    if(actor?.tenantId!==request.tenantId||actor.userId!==request.user.id)return reply.status(403).send({code:'TODAY_USER_CONTEXT_REQUIRED'})
    if(!z.object({}).strict().safeParse(request.query??{}).success)return reply.status(400).send({code:'SYSTEM_C_SETTINGS_INPUT_INVALID'})
    const scope={tenantId:request.tenantId,userId:request.user.id},service=new SystemCSettingsService()
    try{
      if(!write)return {...systemCSettingsView(await service.read(scope)),budget:await readBudget(scope)}
      const input=systemCSettingsUpdateSchema.parse(request.body)
      return await service.update(scope,input.expected_revision,input.patch)
    }catch(error){
      if(error instanceof z.ZodError){
        const overflow=error.issues.find(issue=>issue.code==='custom'&&typeof issue.params?.max_bytes==='number')
        return reply.status(400).send({code:overflow?'SYSTEM_C_PROMPT_TOO_LARGE':'SYSTEM_C_SETTINGS_INPUT_INVALID',...(overflow&&overflow.code==='custom'?{details:overflow.params}:{})})
      }
      if(error instanceof OperationError)return reply.status(error.statusCode).send({code:error.code,...('current_revision' in error?{current_revision:error.current_revision}:{})})
      if(error instanceof Error&&/^OWNER_STATEMENT_[A-Z0-9_]+$/.test(error.message)){
        const code=error.message,status=code.includes('ACCESS_DENIED')||code.includes('ACTOR_REQUIRED')?403:code.includes('TEXT_REQUIRED')?400:503
        return reply.status(status).send({code})
      }
      throw error
    }
  }
  app.get('/api/today/editorial/settings',{preHandler:[requireAuth]},settingsHandler(false))
  app.patch('/api/today/editorial/settings',{preHandler:[requireAuth]},settingsHandler(true))
  app.post('/api/today/editorial/run',{preHandler:[requireAuth]},async(request,reply)=>{
    const actor=getDatabaseTenantContext()
    if(!request.tenantId||!request.user?.id)return reply.status(401).send({error:'Authentication required',code:'UNAUTHORIZED'})
    if(actor?.tenantId!==request.tenantId||actor.userId!==request.user.id)return reply.status(403).send({error:'Authenticated Today actor required',code:'TODAY_USER_CONTEXT_REQUIRED'})
    const input=editorialRequest.safeParse(request.body??{})
    if(!input.success||!z.object({}).strict().safeParse(request.query).success)return reply.status(400).send({code:'VALIDATION_ERROR'})
    if(request.headers['x-sara-synthetic']==='1')return reply.send({queued:false,code:'SYSTEM_C_SYNTHETIC_SKIPPED'})
    const service=await editorial()
    if(!service)return reply.status(503).send({code:'SYSTEM_C_UNAVAILABLE'})
    const scope={tenantId:request.tenantId,userId:request.user.id}
    if(input.data.republish_run_id){
      if(!service.republish)return reply.status(503).send({code:'SYSTEM_C_UNAVAILABLE'})
      try{
        const run=await service.republish(scope,input.data.republish_run_id)
        return run?reply.send({run}):reply.status(404).send({code:'SYSTEM_C_RUN_NOT_FOUND'})
      }catch(error){
        if(error instanceof OperationError)return reply.status(error.statusCode).send({code:error.code})
        throw error
      }
    }
    const result=await service.request(scope,'on_demand')
    return reply.status(result.queued?202:409).send(result.queued?result:{queued:false,code:'TODAY_NOT_SAVED'})
  })
  app.get('/api/today/parts', {preHandler:[requireAuth]}, read(true))
}
