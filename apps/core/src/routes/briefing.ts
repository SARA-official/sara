import { LagebildService } from '../services/lagebild/LagebildService'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { BriefingInspectionService } from '../services/lagebild/BriefingInspectionService'
import { BriefingSettingsService, briefingSettingsUpdateSchema } from '../services/lagebild/BriefingSettingsService'
import { BRIEFING_BUILD_SECTIONS as LAGEBILD_BUILD_SECTIONS, type LagebildScope } from '../services/lagebild/types'
import { OperationError } from '../utils/errors'

const emptyQuery = z.object({}).strict()
const judgmentsQuery = z.object({cursor:z.string().min(1).max(256).optional(),
  limit:z.coerce.number().int().min(1).max(100).default(50)}).strict()
const progressQuery = z.object({request_id:z.string().uuid()}).strict()
const rebuildBody = z.object({sections:z.array(z.enum(LAGEBILD_BUILD_SECTIONS)).min(1).optional()}).strict()

export interface BriefingRoutesOptions {
  service?: Pick<BriefingInspectionService, 'read'|'judgments'|'rebuild'|'progress'>
  settings?: Pick<BriefingSettingsService, 'read'|'update'>
  starters?: Pick<LagebildService, 'readStarters'>
}

export async function briefingRoutes(fastify: FastifyInstance, options: BriefingRoutesOptions = {}) {
  const service = () => options.service ?? new BriefingInspectionService()
  const settings = () => options.settings ?? new BriefingSettingsService()
  const route = {preHandler:[requireAuth]}
  const run = async (request:FastifyRequest, reply:FastifyReply,
    action:(scope:LagebildScope)=>Promise<unknown>) => {
    const actor = getDatabaseTenantContext()
    if (!request.tenantId || !request.user?.id)
      return reply.status(401).send({error:'Authentication required',code:'UNAUTHORIZED'})
    if (actor?.tenantId !== request.tenantId || actor.userId !== request.user.id)
      return reply.status(403).send({error:'Authenticated Briefing actor required',code:'BRIEFING_USER_CONTEXT_REQUIRED'})
    try { return reply.send(await action({tenantId:request.tenantId,userId:request.user.id})) }
    catch (error) {
      if (error instanceof z.ZodError)
        return reply.status(400).send({error:'Invalid Briefing request',code:'VALIDATION_ERROR'})
      if (error instanceof OperationError)
        return reply.status(error.statusCode).send({error:error.message,code:error.code})
      throw error
    }
  }

  fastify.get('/api/briefing',route,(request,reply)=>run(request,reply,async scope=>{
    emptyQuery.parse(request.query)
    return service().read(scope)
  }))
  fastify.get('/api/briefing/starters',route,(request,reply)=>run(request,reply,async scope=>{
    emptyQuery.parse(request.query)
    const started = performance.now()
    const result = await (options.starters ?? new LagebildService()).readStarters(scope)
    request.log.info({briefing_starters_ms:Math.round(performance.now()-started)},'Stored Briefing starters')
    return result
  }))
  fastify.get('/api/briefing/judgments',route,(request,reply)=>run(request,reply,async scope=>
    service().judgments(scope,judgmentsQuery.parse(request.query))))
  fastify.get('/api/briefing/progress',route,(request,reply)=>run(request,reply,async scope=>
    service().progress(scope,progressQuery.parse(request.query).request_id)))
  fastify.post('/api/briefing/rebuild',route,(request,reply)=>run(request,reply,async scope=>{
    emptyQuery.parse(request.query)
    const body = rebuildBody.parse(request.body ?? {})
    const result = await service().rebuild(scope,{...body,trigger:'manual'})
    reply.status(202)
    return result
  }))
  fastify.get('/api/settings/briefing',route,(request,reply)=>run(request,reply,async scope=>{
    emptyQuery.parse(request.query)
    return settings().read(scope)
  }))
  fastify.patch('/api/settings/briefing',route,(request,reply)=>run(request,reply,async scope=>{
    emptyQuery.parse(request.query)
    const body = briefingSettingsUpdateSchema.parse(request.body)
    const request_id = randomUUID()
    const updated = await settings().update(scope,body,request_id)
    const rebuilt = await service().rebuild(scope,{request_id,trigger:'settings',settings_version:updated.version})
    return {settings:updated,request_id:rebuilt.request_id,progress:rebuilt.progress}
  }))
}
