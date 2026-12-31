import {emailSummaryOnDemandService,runWithHumanEmailSummary} from '../services/EmailSummaryOnDemandService'
import {requestPresentsServiceRoleKey} from '../security/serviceRoleKey'
import {getDatabaseTenantContext} from '../services/DatabaseTenantContext'
import {runWithHumanMailOpen} from '../services/mailHumanOpen'
import {emailReadStateService} from '../services/EmailReadStateService'
import { ReadAdapterRequestError } from '../services/read-adapters/ReadAdapter'
import { EmailReplyJudgmentService } from '../services/EmailReplyJudgmentService'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { performance } from 'node:perf_hooks'
import { withCandidatePhaseTimings, timeCandidatePhase, type CandidatePhaseTimes } from '../config/candidate-phase-timings'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { emailGateEmailsService } from '../services/EmailGateEmailsService'

const booleanQueryParam = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((value) => value === true || value === 'true')

function compactFields(value: unknown, fields: string[]): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(fields.filter((field) => field in record).map((field) => [field, record[field]]))
}

const emailWorkspaceQuerySchema = z.object({
  mode: z.enum(['feed', 'table', 'debug']).optional(),
  timeframe: z
    .enum(['today', 'yesterday', 'last_7d', 'last_30d', 'last_90d', 'custom', 'all'])
    .optional(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  date_from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  date_to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  search: z.string().trim().max(300).optional(),
  compact: z.literal('1').optional(),
  defer_totals: booleanQueryParam.optional(),
  source_account_ids: z.preprocess(value=>typeof value==='string'?value.split(',').map(id=>id.trim()).filter(Boolean):value,
    z.array(z.string().uuid()).optional()),
  limit: z.coerce.number().int().min(10).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  direction: z.enum(['inbound', 'outbound', 'all']).optional(),
  folder: z.enum(['inbox', 'archive']).optional(),
  lane_a_decision: z.string().trim().min(1).max(50).optional(),
  lane_b_route: z.string().trim().min(1).max(50).optional(),
  importance_band: z.enum(['low', 'normal', 'high']).optional(),
  urgency_band: z.enum(['low', 'normal', 'high']).optional(),
  takeover_status: z.string().trim().min(1).max(50).optional(),
  hat_id: z.string().uuid().optional(),
  known_sender: booleanQueryParam.optional(),
  actionable_only: booleanQueryParam.optional(),
  prepared_only: booleanQueryParam.optional(),
  unread: booleanQueryParam.optional(),
  has_attachments: booleanQueryParam.optional(),
  not_sorted_out: booleanQueryParam.optional(),
  include_skipped: booleanQueryParam.optional(),
  include_deleted: booleanQueryParam.optional(),
  // Isolate mail the enrich step never processed.
  processing_state: z.enum(['pending', 'processing', 'completed', 'failed', 'skipped']).optional(),
  skip_reason: z.string().trim().min(1).max(64).optional(),
  sort_preset: z.enum(['all', 'combined', 'urgency', 'importance', 'received']).optional(),
})

export async function emailGateEmailsRoutes(fastify: FastifyInstance): Promise<void> {
  type SearchTimings = CandidatePhaseTimes & { jwt_verify_ms?: number; tenant_access_ms?: number }
  const searchTimings = new WeakMap<FastifyRequest, {
    times: SearchTimings; cpu: ReturnType<typeof process.cpuUsage>
    loop: ReturnType<typeof performance.eventLoopUtilization>
  }>()
  let searchOrdinal = 0
  const searchAuth = async (request: FastifyRequest, reply: FastifyReply) => {
    const search = (request.query as { search?: unknown } | undefined)?.search
    if (typeof search !== 'string' || !search.trim()) {
      return requireAuth(request, reply)
    }
    const times: SearchTimings = {
      started_at: new Date().toISOString(), process_pid: process.pid,
      process_uptime_ms: process.uptime() * 1000,
    }
    searchTimings.set(request, { times, cpu: process.cpuUsage(), loop: performance.eventLoopUtilization() })
    request.authPhaseTimings = times
    const started = performance.now()
    try { await requireAuth(request, reply) }
    finally { times.auth_ms = performance.now() - started }
  }
  const logSearch = async (request: FastifyRequest, reply: FastifyReply) => {
    const measurement = searchTimings.get(request)
    if (!measurement) return
    searchTimings.delete(request)
    const cpu = process.cpuUsage(measurement.cpu)
    const loop = performance.eventLoopUtilization(measurement.loop)
    request.log.info({
      event: request.routeOptions.url === '/api/users/email-gate/emails' ? 'workspace_search.phases' : 'mailbox_search.phases', request_id: request.id,
      build_commit: process.env.BUILD_COMMIT ?? 'unknown', ...measurement.times,
      status_code: reply.statusCode, request_elapsed_ms: reply.elapsedTime,
      process_window_cpu_ms: (cpu.user + cpu.system) / 1000,
      event_loop_active_ms: loop.active, event_loop_idle_ms: loop.idle,
    }, 'Email search phases')
  }
  const identity = (request: FastifyRequest, reply: FastifyReply) => {
    const userId = request.user?.id
    const tenantId = request.tenantId || request.user?.tenant_id
    if (!userId || !tenantId) {
      reply.status(401).send({ error: 'Unauthorized' })
      return null
    }
    return { tenantId, userId }
  }
  const pageSchema = z
    .object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    })
    .strict()
  const feedbackDetails = {
    reason_ids: z.array(z.string().uuid()).optional(),
    free_text: z.string().nullable().optional(),
  }
  const correctionSchema = z.discriminatedUnion('action', [
    z
      .object({
        action: z.literal('correct'),
        field: z.enum(['importance', 'urgency']),
        value: z.enum(['high', 'normal', 'low']),
        ...feedbackDetails,
      })
      .strict(),
    z.object({ action: z.literal('confirm'), ...feedbackDetails }).strict(),
  ])
  const answerSchema = z
    .object({
      rule_id: z.string().uuid(),
      answer: z.enum(['yes', 'no']),
      scope: z.enum(['sender', 'domain']).optional(),
    })
    .strict()
    .refine(
      (body) => body.answer === 'yes' || body.scope !== 'domain',
      'Domain requires explicit Yes'
    )
  function feedbackFailure(reply: FastifyReply, error: unknown) {
    if (error instanceof OperationError)
      return reply.status(error.statusCode).send({ error: error.message, code: error.code })
    fastify.log.error({ err: error }, 'Unable to update email classification')
    return reply
      .status(500)
      .send({ error: 'Unable to load or save classification', code: 'CLASSIFICATION_FAILED' })
  }

  fastify.post('/api/users/email-gate/emails/:id/summary',{preHandler:[requireAuth]},async(request,reply)=>{
    const actor=identity(request,reply)
    if(!actor)return
    const params=z.object({id:z.string().uuid()}).safeParse(request.params)
    const body=z.object({request_id:z.string().uuid()}).strict().safeParse(request.body)
    if(!params.success||!body.success)return reply.code(400).send({ai_summary:null,status:'error',error:'Invalid summary request'})
    const source=String(request.source??request.headers['x-source']??'').toLowerCase()
    const actorHeader=request.actorTypeHeader??request.headers['x-actor-type']
    if(requestPresentsServiceRoleKey(request)||request.headers['x-service-role-key']||
      (actorHeader!==undefined&&actorHeader!=='user')||source.includes('canonical-agent')||source.includes('tool_broker')||source.includes('tool-broker')||
      ['b','c','model','system','system-b','system-c','system_b','system_c','worker'].includes(source)||
      getDatabaseTenantContext()?.canonicalAgentOperation)
      return reply.code(403).send({ai_summary:null,status:'error',code:'HUMAN_SUMMARY_REQUIRED',error:'Human summary request required'})
    try{
      const input={...actor,messageId:params.data.id,requestId:body.data.request_id}
      const result=await runWithHumanEmailSummary(input,()=>emailSummaryOnDemandService.summarize(input))
      return reply.code(result.http).send(result.body)
    }catch(error){
      if(error instanceof OperationError)return reply.code(error.statusCode).send({ai_summary:null,status:'error',code:error.code,error:error.message})
      request.log.warn({event:'email.summary.failed'},'Enrich summary request failed')
      return reply.code(502).send({ai_summary:null,status:'error',code:'SUMMARY_FAILED',error:'Summary request failed. Retry with a new request_id.'})
    }
  })

  // This human-only door records a durable mail command; no inline provider write.
  for (const operation of ['open', 'actions'] as const) {
    fastify.post(`/api/users/email-gate/mailboxes/:accountId/messages/:messageId/${operation}`,{preHandler:[requireAuth]},async(request,reply)=>{
      const actor=identity(request,reply)
      if(!actor)return
      const params=z.object({accountId:z.string().uuid(),messageId:z.string().uuid()}).safeParse(request.params)
      const body=(operation === 'open' ? z.object({request_id:z.string().uuid()}).strict() :
        z.discriminatedUnion('action', [
          z.object({request_id:z.string().uuid(),action:z.enum(['archive','trash','restore'])}).strict(),
          z.object({request_id:z.string().uuid(),action:z.literal('move'),params:z.object({external_container:z.string().uuid()}).strict()}).strict(),
          z.object({request_id:z.string().uuid(),action:z.enum(['label_add','label_remove']),params:z.object({label:z.string().trim().min(1).max(128)}).strict()}).strict(),
          z.object({request_id:z.string().uuid(),action:z.literal('set_read'),desired_is_read:z.boolean()}).strict(),
          z.object({request_id:z.string().uuid(),action:z.literal('set_flag'),params:z.object({flagged:z.boolean()}).strict()}).strict(),
        ])).safeParse(request.body)
      if(!params.success||!body.success)return reply.code(400).send({error:'Invalid human mail action request'})
      const source=String(request.source??request.headers['x-source']??'').toLowerCase()
      const actorHeader=request.actorTypeHeader??request.headers['x-actor-type']
      if(requestPresentsServiceRoleKey(request)||request.headers['x-service-role-key']||
        (actorHeader!==undefined&&actorHeader!=='user')||source.includes('canonical-agent')||source.includes('tool_broker')||source.includes('tool-broker')||
        getDatabaseTenantContext()?.canonicalAgentOperation)
        return reply.code(403).send({error:'Human mail-open required',code:'HUMAN_MAIL_OPEN_REQUIRED'})
      const input={...actor,...params.data,requestId:body.data.request_id}
      const data=body.data as {action:'archive'|'trash'|'restore'|'move'|'set_read'|'set_flag'|'label_add'|'label_remove';
        desired_is_read?:boolean;params?:Record<string,unknown>}
      const desired='desired_is_read' in data ? data.desired_is_read
        : data.action === 'set_flag' ? data.params?.flagged as boolean|undefined : undefined
      try{
        const result=await runWithHumanMailOpen(input,()=>operation === 'open'
          ? emailReadStateService.open(input)
          : emailReadStateService.action(input, data.action, desired, data.params))
        return reply.code(result.provider_write==='queued'?202:200).send(result)
      }
      catch(error){
        if(error instanceof OperationError)return reply.code(error.statusCode).send({error:error.message,code:error.code})
        request.log.warn({event:'email.read_state.failed',message_id:input.messageId},'Mail action command could not be stored')
        return reply.code(503).send({error:'Mail action command could not be stored. Retry with the same request_id.',code:'MAIL_ACTION_STORE_FAILED'})
      }
    })
  }

  // Stored move targets always; provider label choices only when the reading view asks for them.
  fastify.get('/api/users/email-gate/mailboxes/:accountId/messages/:messageId/action-options',{preHandler:[requireAuth]},async(request,reply)=>{
    const actor=identity(request,reply)
    if(!actor)return
    const params=z.object({accountId:z.string().uuid(),messageId:z.string().uuid()}).safeParse(request.params)
    const query=z.object({labels:booleanQueryParam.optional()}).safeParse(request.query)
    if(!params.success||!query.success)return reply.code(400).send({error:'Invalid mail action options request'})
    reply.header('Cache-Control','no-store')
    try{return await emailReadStateService.readActionOptions({...actor,...params.data,includeLabels:query.data.labels===true})}
    catch(error){
      if(error instanceof OperationError)return reply.code(error.statusCode).send({error:error.message,code:error.code})
      throw error
    }
  })

  fastify.get('/api/users/email-gate/mailboxes/:accountId/messages/:messageId/read-state',{preHandler:[requireAuth]},async(request,reply)=>{
    const actor=identity(request,reply)
    if(!actor)return
    const params=z.object({accountId:z.string().uuid(),messageId:z.string().uuid()}).safeParse(request.params)
    if(!params.success)return reply.code(400).send({error:'Invalid mail read-state request'})
    reply.header('Cache-Control','no-store')
    try{return await emailReadStateService.readState({...actor,...params.data})}
    catch(error){
      if(error instanceof OperationError)return reply.code(error.statusCode).send({error:error.message,code:error.code})
      throw error
    }
  })

  fastify.get('/api/users/email-gate/mailboxes',{preHandler:[requireAuth]},async(request,reply)=>{
    const actor=identity(request,reply)
    if(!actor)return
    reply.header('Cache-Control','no-store')
    const accounts = await emailGateEmailsService.readMailboxAccounts(actor)
    return {items:accounts,coverage:{scope:'provider_inbox_snapshot',
      limitation:'unread_count is the last provider Inbox observation, null until captured by sync. Stored coverage is separate; full import completeness is not implied.'}}
  })

  // One safe source projection for the account list, thread reader and message reader.
  const mailboxReadQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(8192).optional(),
    search: z.string().trim().min(1).max(300).optional(),
    folder: z.enum(['inbox', 'sent', 'drafts', 'spam', 'archive', 'other']).optional(),
    unread: booleanQueryParam.optional(),
    date_from: z.string().datetime({ offset: true }).optional(),
    date_to: z.string().datetime({ offset: true }).optional(),
  }).strict().refine(value => !value.date_from || !value.date_to ||
    Date.parse(value.date_from) <= Date.parse(value.date_to), 'Invalid date interval')
  for (const kind of ['list', 'thread', 'detail'] as const) {
    const url = '/api/users/email-gate/mailboxes/:accountId/' +
      (kind === 'thread' ? 'threads/:threadId/messages' : kind === 'detail' ? 'messages/:messageId' : 'messages')
    fastify.get(url, {
      preHandler: [kind === 'list' ? searchAuth : requireAuth],
      onResponse: logSearch,
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const actor = identity(request, reply)
      if (!actor) return
      const params = z.object({ accountId: z.string().uuid(), threadId: z.string().uuid().optional(),
        messageId: z.string().uuid().optional() }).safeParse(request.params)
      const query = mailboxReadQuery.safeParse(request.query ?? {})
      if (!params.success || !query.success) return reply.code(400).send({ error: 'Invalid mail read request' })
      // Detail is a single identifier lookup, never a filtered/paged substitute.
      if (kind === 'detail' && Object.keys((request.query ?? {}) as object).length) {
        return reply.code(400).send({ error: 'Message detail accepts no query selectors' })
      }
      try {
        const read = () => emailGateEmailsService.readMailboxMessages({ ...actor, ...params.data,
          ...query.data, ...(kind === 'detail' ? { limit: 1 } : {}) })
        const measurement = searchTimings.get(request)
        if (measurement) measurement.times.search_ordinal = ++searchOrdinal
        const result = measurement
          ? await withCandidatePhaseTimings(measurement.times, () => timeCandidatePhase('mailbox_read', read))
          : await read()
        if (kind === 'detail') {
          if (!result.items.length) return reply.code(404).send({ error: 'Email not found' })
          return reply.send({ account: result.account, message: result.items[0], coverage: result.coverage })
        }
        return reply.send(result)
      } catch (error) {
        if (error instanceof OperationError) return reply.code(error.statusCode).send({ error: error.message, code: error.code })
        if (error instanceof ReadAdapterRequestError) return reply.code(400).send({ error: error.message, code: error.code })
        throw error
      }
    })
  }

  fastify.get<{ Params: { id: string } }>(
    '/api/users/email-gate/emails/:id/reply-judgment',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = identity(request, reply)
      if (!actor) return
      const parsed = z.string().uuid().safeParse(request.params.id)
      if (!parsed.success) return reply.status(400).send({ error: 'Die Mail-Kennung ist ungültig.' })
      try { return reply.send({ judgment: await new EmailReplyJudgmentService().latest({ ...actor, emailId: parsed.data }) }) }
      catch (error) { return feedbackFailure(reply, error) }
    }
  )
  fastify.post<{ Params: { id: string; judgmentId: string } }>(
    '/api/users/email-gate/emails/:id/reply-judgment/:judgmentId/revoke',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = identity(request, reply)
      if (!actor) return
      const parsed = z.object({ id: z.string().uuid(), judgmentId: z.string().uuid() }).safeParse(request.params)
      if (!parsed.success) return reply.status(400).send({ error: 'Die Kennung des Mail-Urteils ist ungültig.' })
      try { return reply.send({ judgment: await new EmailReplyJudgmentService().revoke({ ...actor, emailId: parsed.data.id, judgmentId: parsed.data.judgmentId }) }) }
      catch (error) { return feedbackFailure(reply, error) }
    }
  )

  fastify.get<{ Params: { id: string } }>(
    '/api/users/email-gate/emails/:id/classification',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identity(request, reply)
      if (!owner) return reply
      const id = z.string().uuid().safeParse(request.params.id)
      const page = pageSchema.safeParse(request.query ?? {})
      if (!id.success || !page.success)
        return reply.status(400).send({ error: 'Invalid classification query' })
      try {
        return reply.send(
          await emailGateEmailsService.getClassification({
            ...owner,
            emailId: id.data,
            ...page.data,
          })
        )
      } catch (error) {
        return feedbackFailure(reply, error)
      }
    }
  )
  fastify.post<{ Params: { id: string } }>(
    '/api/users/email-gate/emails/:id/classification',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identity(request, reply)
      if (!owner) return reply
      const id = z.string().uuid().safeParse(request.params.id)
      const body = correctionSchema.safeParse(request.body)
      if (!id.success || !body.success)
        return reply.status(400).send({ error: 'Invalid classification payload' })
      try {
        return reply.send(
          await emailGateEmailsService.saveClassification({
            ...owner,
            emailId: id.data,
            ...body.data,
          })
        )
      } catch (error) {
        return feedbackFailure(reply, error)
      }
    }
  )
  fastify.post<{ Params: { id: string } }>(
    '/api/users/email-gate/emails/:id/classification/rule',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identity(request, reply)
      if (!owner) return reply
      const id = z.string().uuid().safeParse(request.params.id)
      const body = answerSchema.safeParse(request.body)
      if (!id.success || !body.success)
        return reply.status(400).send({ error: 'Invalid rule response' })
      try {
        return reply.send(
          await emailGateEmailsService.answerClassificationRule({
            ...owner,
            emailId: id.data,
            ...body.data,
          })
        )
      } catch (error) {
        return feedbackFailure(reply, error)
      }
    }
  )

  // The user's explicit, per-mail choice to load this mail's remote images (no per-sender trust).
  fastify.post<{ Params: { id: string } }>(
    '/api/users/email-gate/emails/:id/remote-images',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const owner = identity(request, reply)
      if (!owner) return reply
      const id = z.string().uuid().safeParse(request.params.id)
      if (!id.success) return reply.status(400).send({ error: 'Invalid email id' })
      try {
        return reply.send(await emailGateEmailsService.allowRemoteImages({ ...owner, emailId: id.data }))
      } catch (error) {
        if (error instanceof OperationError)
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        throw error
      }
    }
  )

  fastify.get<{ Params: { id: string } }>(
    '/api/users/email-gate/emails/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = z.string().uuid().safeParse(request.params?.id)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid email id', details: parsed.error.issues })
      }
      const detail = await emailGateEmailsService.getDetail({
        tenantId,
        userId,
        emailId: parsed.data,
        // A user opening this exact message link explicitly requests its draft content.
        // This does not widen list, search, reply evidence or model/knowledge admission.
        includeDrafts: true,
      })
      if (!detail) return reply.status(404).send({ error: 'Email not found' })
      return reply.send(detail)
    }
  )

  fastify.get(
    '/api/users/email-gate/emails',
    { preHandler: [searchAuth], onResponse: logSearch },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = emailWorkspaceQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid query', details: parsed.error.issues })
      }
      const read = () => emailGateEmailsService.list({ tenantId, userId, ...parsed.data })
      const measurement = searchTimings.get(request)
      if (measurement) measurement.times.search_ordinal = ++searchOrdinal
      const result = measurement
        ? await withCandidatePhaseTimings(measurement.times, () => timeCandidatePhase('workspace_read', read))
        : await read()
      if (parsed.data.compact !== '1') return reply.send(result)
      return reply.send({
        ...result,
        rows: result.rows.map(({ processing: _processing, ...row }) => ({
          ...row,
          flags: compactFields(row.flags, ['has_attachments']),
          lane_a: compactFields(row.lane_a, ['gate_decision', 'trust_score']),
          lane_b: compactFields(row.lane_b, ['route_decision', 'semantic_relevance_score']),
          lane_d: compactFields(
            row.lane_d && {
              ...row.lane_d,
              relationship_signals: compactFields(row.lane_d.relationship_signals, ['sent_reference_scope']),
            },
            ['urgency_band', 'importance_band', 'takeover_status', 'relationship_score', 'relationship_signals'],
          ),
        })),
      })
    }
  )

  fastify.get(
    '/api/users/email-gate/emails/metrics',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = emailWorkspaceQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid query', details: parsed.error.issues })
      }
      return reply.send(await emailGateEmailsService.listMetrics({ tenantId, userId, ...parsed.data }))
    }
  )
}
