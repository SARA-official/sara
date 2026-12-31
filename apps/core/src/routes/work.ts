import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  WorkMilestoneCreateSchema,
  WorkMilestoneUpdateSchema,
  WorkOrderAnswerSchema,
  WorkOrderCreateSchema,
  WorkOrderInboxSchema,
  WorkOrderLinkCreateSchema,
  WorkOrderQuerySchema,
  WorkOrderResultSchema,
  WorkOrderSendBackSchema,
  WorkOrderUpdateSchema,
  WorkOrdersReleaseSchema,
  WorkProjectUpdateSchema,
  WorkReleaseSchema,
  WorkRuleQuerySchema,
  WorkStandCreateSchema,
  WorkTopicCreateSchema,
  WorkTopicPlaceCreateSchema,
  WorkTopicPlaceUpdateSchema,
  WorkTopicRuleLinkSchema,
  WorkTopicUpdateSchema,
  type WorkMilestoneUpdateInput,
} from '@sara/contracts'
import { z } from 'zod'

import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { initiativeDeliverableService } from '../services/InitiativeDeliverableService'
import type { RequestActorContext } from '../services/logging/types'
import { preparedObjectRegistrationService } from '../services/prepared-metadata'
import { readOrderBasis } from '../services/work/orderBasis'
import { findRules, linkRule, unlinkRule } from '../services/work/topicRules'
import { workOrderService } from '../services/work/WorkOrderService'
import { workReadService } from '../services/work/WorkReadService'
import { workTopicService } from '../services/work/WorkTopicService'
import { readableWorkError } from '../services/work/workErrors'
import { OperationError } from '../utils/errors'

const idParams = z.object({ id: z.string().uuid() })
const placeParams = idParams.extend({ parentId: z.string().uuid() })
const ruleParams = idParams.extend({ linkId: z.string().uuid() })
const linkParams = idParams.extend({ linkId: z.string() })

function errorEnvelope(code: string, message: string, params?: OperationError['params']) {
  return {
    error: { code, message, retryable: code === 'WORK_CONFLICT_RETRY', ...(params ? { params } : {}) },
  }
}

interface WorkRequest {
  request: FastifyRequest
  reply: FastifyReply
  tenantId: string
  userId: string
  /** Always the signed-in person; client headers cannot name somebody else. */
  actor: RequestActorContext
}

function milestoneFields(input: WorkMilestoneUpdateInput) {
  return {
    title: input.title,
    description: input.description,
    target_text: input.target,
    current_text: input.current,
    due_date: input.dueDate,
    work_topic_id: input.topicId,
    status: input.status,
    tag_ids: input.tags,
  }
}

/** Project management: Themen, milestones and orders. Contract: `packages/contracts/src/work-contract.ts`. */
export async function workRoutes(fastify: FastifyInstance) {
  const authenticated = { preHandler: [requireAuth], schema: { tags: ['work'] } }

  function handler(handle: (input: WorkRequest) => Promise<unknown>) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send(errorEnvelope('WORK_UNAUTHORIZED', 'Unauthorized'))
      }
      try {
        return await handle({ request, reply, tenantId, userId, actor: getRequestActorContext(request, 'api') })
      } catch (caught) {
        const error = readableWorkError(caught)
        if (error instanceof z.ZodError) {
          const issue = error.issues[0]
          return reply.status(400).send(
            errorEnvelope('WORK_INVALID_REQUEST', issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid request')
          )
        }
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send(errorEnvelope(error.code, error.message, error.params))
        }
        throw error
      }
    }
  }
  const idOf = (request: FastifyRequest) => idParams.parse(request.params).id

  // GET /api/work/projects is the Work page (work-projects.ts); this is the list of order projects.
  fastify.get('/order-projects', authenticated, handler(async ({ tenantId }) => ({
    items: await workReadService.listProjects(tenantId),
  })))
  fastify.patch('/order-projects/:id', authenticated, handler(async ({ request, tenantId, actor }) => {
    const project = await workReadService.requireProject(tenantId, idOf(request))
    await workOrderService.setAutomaticAcceptance(tenantId, project.id, WorkProjectUpdateSchema.parse(request.body).automaticAcceptance, actor)
    return workReadService.requireProject(tenantId, project.id)
  }))
  fastify.get('/projects/:id/overview', authenticated, handler(({ request, tenantId, userId }) =>
    workReadService.overview(tenantId, idOf(request), userId)))
  fastify.get('/projects/:id/topics', authenticated, handler(async ({ request, tenantId }) => {
    const project = await workReadService.requireProject(tenantId, idOf(request))
    return { items: await workReadService.topicNodes(tenantId, project.id) }
  }))
  fastify.get('/projects/:id/milestones', authenticated, handler(async ({ request, tenantId }) => ({
    items: await workReadService.listMilestones(tenantId, idOf(request)),
  })))
  fastify.get('/projects/:id/orders', authenticated, handler(({ request, tenantId }) =>
    workReadService.listOrders(tenantId, idOf(request), WorkOrderQuerySchema.parse(request.query))))
  fastify.get('/topics/:id', authenticated, handler(({ request, tenantId }) =>
    workReadService.getTopic(tenantId, idOf(request))))
  fastify.get('/topics/:id/stand', authenticated, handler(async ({ request, tenantId }) => {
    const topicId = idOf(request)
    await workReadService.requireTopic(tenantId, topicId)
    return { items: await workReadService.listStand(tenantId, topicId) }
  }))
  fastify.get('/milestones/:id', authenticated, handler(({ request, tenantId }) =>
    workReadService.getMilestone(tenantId, idOf(request))))
  fastify.get('/orders/:id', authenticated, handler(({ request, tenantId }) =>
    workReadService.getOrder(tenantId, idOf(request))))

  fastify.get('/orders/:id/basis', authenticated, handler(({ request, tenantId }) =>
    readOrderBasis(tenantId, idOf(request))))

  // Writes answer with the object as it reads afterwards, so a screen needs no second request.
  fastify.post('/projects/:id/topics', authenticated, handler(async ({ request, reply, tenantId, actor }) => {
    await workReadService.requireProject(tenantId, idOf(request))
    const { parentId, ...input } = WorkTopicCreateSchema.parse(request.body)
    const topic = await workTopicService.create(tenantId, { ...input, parentIds: parentId ? [parentId] : [] }, actor)
    return reply.status(201).send(await workReadService.getTopic(tenantId, topic.id))
  }))
  fastify.patch('/topics/:id', authenticated, handler(async ({ request, tenantId, actor }) => {
    const topicId = idOf(request)
    await workTopicService.update(tenantId, topicId, WorkTopicUpdateSchema.parse(request.body), actor)
    return workReadService.getTopic(tenantId, topicId)
  }))
  fastify.post('/topics/:id/places', authenticated, handler(async ({ request, reply, tenantId, actor }) => {
    const topicId = idOf(request)
    const { parentId, main } = WorkTopicPlaceCreateSchema.parse(request.body)
    await workTopicService.addPlace(tenantId, topicId, parentId, main ?? false, actor)
    return reply.status(201).send(await workReadService.getTopic(tenantId, topicId))
  }))
  fastify.patch('/topics/:id/places/:parentId', authenticated, handler(async ({ request, tenantId, actor }) => {
    const { id, parentId } = placeParams.parse(request.params)
    WorkTopicPlaceUpdateSchema.parse(request.body)
    await workTopicService.setMainPlace(tenantId, id, parentId, actor)
    return workReadService.getTopic(tenantId, id)
  }))
  fastify.delete('/topics/:id/places/:parentId', authenticated, handler(async ({ request, tenantId, actor }) => {
    const { id, parentId } = placeParams.parse(request.params)
    await workTopicService.removePlace(tenantId, id, parentId, actor)
    return workReadService.getTopic(tenantId, id)
  }))
  fastify.post('/topics/:id/stand', authenticated, handler(async ({ request, reply, tenantId, actor }) => {
    const topicId = idOf(request)
    const { body, baseVersion } = WorkStandCreateSchema.parse(request.body)
    await workTopicService.writeStand(tenantId, topicId, body, baseVersion, actor)
    return reply.status(201).send(await workReadService.getTopic(tenantId, topicId))
  }))
  fastify.get('/rules', authenticated, handler(({ request, tenantId, userId }) =>
    findRules(tenantId, userId, WorkRuleQuerySchema.parse(request.query).q)))
  fastify.post('/topics/:id/rules', authenticated, handler(async ({ request, reply, tenantId, actor }) => {
    const topicId = idOf(request)
    await linkRule(tenantId, topicId, WorkTopicRuleLinkSchema.parse(request.body).ruleId, actor)
    return reply.status(201).send(await workReadService.getTopic(tenantId, topicId))
  }))
  fastify.delete('/topics/:id/rules/:linkId', authenticated, handler(async ({ request, tenantId, actor }) => {
    const { id, linkId } = ruleParams.parse(request.params)
    await unlinkRule(tenantId, id, linkId, actor)
    return workReadService.getTopic(tenantId, id)
  }))
  fastify.post('/topics/:id/release', authenticated, handler(async ({ request, tenantId, actor }) => {
    const topicId = idOf(request)
    await workTopicService.release(tenantId, topicId, WorkReleaseSchema.parse(request.body).released, actor)
    return workReadService.getTopic(tenantId, topicId)
  }))

  fastify.post('/projects/:id/milestones', authenticated, handler(async ({ request, reply, tenantId, actor }) => {
    const project = await workReadService.requireProject(tenantId, idOf(request))
    const input = WorkMilestoneCreateSchema.parse(request.body)
    const milestone = await initiativeDeliverableService.create(
      tenantId, project.id, { ...milestoneFields(input), title: input.title }, actor
    )
    void preparedObjectRegistrationService.registerInitiativeDeliverableById(tenantId, milestone.id)
    return reply.status(201).send(await workReadService.getMilestone(tenantId, milestone.id))
  }))
  const writeMilestone = async (
    { request, tenantId, actor }: WorkRequest,
    change: Parameters<typeof initiativeDeliverableService.update>[2]
  ) => {
    const milestoneId = idOf(request)
    await workReadService.getMilestone(tenantId, milestoneId)
    await initiativeDeliverableService.update(tenantId, milestoneId, change, actor)
    void preparedObjectRegistrationService.registerInitiativeDeliverableById(tenantId, milestoneId)
    return workReadService.getMilestone(tenantId, milestoneId)
  }
  fastify.patch('/milestones/:id', authenticated, handler((input) =>
    writeMilestone(input, milestoneFields(WorkMilestoneUpdateSchema.parse(input.request.body)))))
  fastify.post('/milestones/:id/release', authenticated, handler((input) =>
    writeMilestone(input, { released: WorkReleaseSchema.parse(input.request.body).released })))
  fastify.post('/milestones/:id/finish', authenticated, handler((input) => writeMilestone(input, { status: 'done' })))

  fastify.post('/projects/:id/orders', authenticated, handler(async ({ request, reply, tenantId, actor }) => {
    const project = await workReadService.requireProject(tenantId, idOf(request))
    const { id } = await workOrderService.create(
      tenantId, project.id, WorkOrderCreateSchema.parse(request.body), actor, { boardId: project.boardId }
    )
    return reply.status(201).send(await workReadService.getOrder(tenantId, id))
  }))
  fastify.post('/projects/:id/orders/release', authenticated, handler(async ({ request, tenantId, actor }) => {
    await workReadService.requireProject(tenantId, idOf(request))
    const { orderIds } = WorkOrdersReleaseSchema.parse(request.body)
    await workOrderService.release(tenantId, orderIds, actor)
    return { released: orderIds.length }
  }))
  const writeOrder = (write: (input: WorkRequest, orderId: string) => Promise<void>) => handler(async (input) => {
    const orderId = idOf(input.request)
    await write(input, orderId)
    return workReadService.getOrder(input.tenantId, orderId)
  })
  fastify.patch('/orders/:id', authenticated, writeOrder(({ request, tenantId, actor }, orderId) =>
    workOrderService.update(tenantId, orderId, WorkOrderUpdateSchema.parse(request.body), actor)))
  fastify.post('/orders/:id/inbox', authenticated, writeOrder(({ request, tenantId, actor }, orderId) =>
    workOrderService.inbox(tenantId, orderId, WorkOrderInboxSchema.parse(request.body), actor)))
  fastify.post('/orders/:id/answer', authenticated, writeOrder(({ request, tenantId, actor }, orderId) =>
    workOrderService.answer(tenantId, orderId, WorkOrderAnswerSchema.parse(request.body), actor)))
  fastify.post('/orders/:id/result', authenticated, writeOrder(({ request, tenantId, actor }, orderId) =>
    workOrderService.result(tenantId, orderId, WorkOrderResultSchema.parse(request.body), actor)))
  fastify.post('/orders/:id/reopen', authenticated, writeOrder(({ tenantId, actor }, orderId) =>
    workOrderService.reopen(tenantId, orderId, actor)))
  fastify.post('/orders/:id/send-back', authenticated, writeOrder(({ request, tenantId, actor }, orderId) =>
    workOrderService.sendBack(tenantId, orderId, WorkOrderSendBackSchema.parse(request.body).reason, actor)))
  fastify.post('/orders/:id/links', authenticated, writeOrder(({ request, tenantId, actor }, orderId) => {
    const { kind, otherOrderId, afterRelease } = WorkOrderLinkCreateSchema.parse(request.body)
    return workOrderService.addLink(tenantId, orderId, kind, otherOrderId, afterRelease, actor)
  }))
  fastify.delete('/orders/:id/links/:linkId', authenticated, writeOrder(({ request, tenantId, actor }, orderId) =>
    workOrderService.removeLink(tenantId, orderId, linkParams.parse(request.params).linkId, actor)))
}
