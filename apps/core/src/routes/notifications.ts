import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { isUiLocale, normalizeBrowserLocale } from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { notificationService } from '../services/NotificationService'
import { OperationError } from '../utils/errors'

const uuidSchema = z.string().uuid()

const listQuerySchema = z.object({
  state: z.enum(['active', 'unread', 'all', 'toast_pending', 'issues', 'test', 'new']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
  type: z.string().min(1).max(100).optional(),
})

const paramsSchema = z.object({
  id: uuidSchema,
})

const toastShownSchema = z.object({
  ids: z.array(uuidSchema).max(50),
})

const briefActionBodySchema=z.discriminatedUnion('action',[
  z.object({action:z.literal('done')}).strict(),
  z.object({action:z.literal('hide')}).strict(),
  z.object({action:z.literal('defer'),defer_until:z.string().datetime({offset:true})}).strict(),
  z.object({action:z.literal('reopen'),undo_token:uuidSchema}).strict(),
])

const deliveryPauseBodySchema = z.object({ pause_until: z.string().nullable() }).strict()
const quietHoursPolicySchema = z
  .object({
    timezone: z.string().min(1).max(100),
    start_local: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    end_local: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    days_of_week: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length),
  })
  .strict()
const quietHoursBodySchema = z
  .object({ quiet_hours: z.union([quietHoursPolicySchema, z.null()]) })
  .strict()

function authScope(request: any, reply: any): { tenantId: string; userId: string } | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  const userId = request.user?.id
  if (!tenantId || !userId) {
    reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
    return null
  }
  return { tenantId, userId }
}

export async function notificationRoutes(fastify: FastifyInstance) {
  fastify.get('/quiet-hours', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    return notificationService.getQuietHours(scope.tenantId, scope.userId)
  })

  fastify.patch('/quiet-hours', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    const body = quietHoursBodySchema.safeParse(request.body)
    if (!body.success) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid notification quiet-hours request.' },
      })
    }
    try {
      return await notificationService.setQuietHours(
        scope.tenantId,
        scope.userId,
        body.data.quiet_hours
      )
    } catch (error) {
      if (error instanceof OperationError) {
        return reply.status(error.statusCode).send({
          error: { code: error.code, message: error.message },
        })
      }
      throw error
    }
  })

  fastify.get('/delivery-pause', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    return notificationService.getDeliveryPause(scope.tenantId, scope.userId)
  })

  fastify.patch('/delivery-pause', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    const body = deliveryPauseBodySchema.safeParse(request.body)
    if (!body.success) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid delivery pause request.' },
      })
    }
    try {
      return await notificationService.setDeliveryPause(
        scope.tenantId,
        scope.userId,
        body.data.pause_until
      )
    } catch (error) {
      if (error instanceof OperationError) {
        return reply.status(error.statusCode).send({
          error: { code: error.code, message: error.message },
        })
      }
      throw error
    }
  })

  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['notifications'],
        description: 'List current user notifications',
      },
    },
    async (request, reply) => {
      const scope = authScope(request, reply)
      if (!scope) return
      const query = listQuerySchema.parse(request.query || {})
      const localeHeader = request.headers['x-sara-locale']
      const requestedLocale = typeof localeHeader === 'string' ? localeHeader.trim().toLowerCase() : undefined
      const displayLocale = isUiLocale(requestedLocale)
        ? requestedLocale
        : normalizeBrowserLocale(request.headers['accept-language'])
      const page = await notificationService.listForUser({
        tenantId: scope.tenantId,
        userId: scope.userId,
        state: query.state,
        limit: query.limit,
        cursor: query.cursor || null,
        type: query.type,
        ...(displayLocale ? { displayLocale } : {}),
      })
      const questionIds = page.notifications.filter(row=>row.type === 'sara.info' && !row.is_test &&
        !row.dismissed_at && !row.resolved_at && row.metadata?.question_key).map(row=>row.id)
      if (!questionIds.length) return page
      const { projectPreparedSources } = await import('../services/chat/PreparedApproval')
      const { getDatabase } = await import('../config/database')
      const linked = await projectPreparedSources(getDatabase(),scope,{questionIds})
      return { ...page, notifications:page.notifications.map(row => linked.has(row.id)
        ? { ...row, approvals:linked.get(row.id) } : row) }
    }
  )

  fastify.get(
    '/summary',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['notifications'],
        description: 'Get current user notification counters',
      },
    },
    async (request, reply) => {
      const scope = authScope(request, reply)
      if (!scope) return
      return notificationService.getSummary(scope)
    }
  )

  fastify.patch('/:id/read', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    const { id } = paramsSchema.parse(request.params)
    await notificationService.markRead(scope.tenantId, scope.userId, id)
    return { ok: true }
  })

  fastify.patch('/:id/unread', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    const { id } = paramsSchema.parse(request.params)
    await notificationService.markUnread(scope.tenantId, scope.userId, id)
    return { ok: true }
  })

  fastify.patch('/read-all', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    await notificationService.markAllRead(scope.tenantId, scope.userId)
    return { ok: true }
  })

  fastify.patch('/:id/dismiss', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    const { id } = paramsSchema.parse(request.params)
    const body=briefActionBodySchema.safeParse(request.body??{action:'hide'})
    if(!body.success)return reply.status(400).send({error:{code:'VALIDATION_ERROR',message:'Invalid notification action.'}})
    try{
      const result=await notificationService.dismiss(scope.tenantId,scope.userId,id,body.data)
      return {ok:true,...result}
    }catch(error){
      if(error instanceof OperationError)return reply.status(error.statusCode).send({error:{code:error.code,message:error.message}})
      throw error
    }
  })

  fastify.post('/toast-claim', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    const body = z.object({ visible_since: z.string().datetime().nullable() }).strict().safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid toast claim.' } })
    try {
      return await notificationService.claimToasts(scope.tenantId, scope.userId, body.data.visible_since)
    } catch (error) {
      if (error instanceof OperationError) return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message } })
      throw error
    }
  })

  fastify.patch('/toast-shown', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = authScope(request, reply)
    if (!scope) return
    const body = toastShownSchema.parse(request.body || {})
    await notificationService.markToastShown(scope.tenantId, scope.userId, body.ids)
    return { ok: true }
  })
}
