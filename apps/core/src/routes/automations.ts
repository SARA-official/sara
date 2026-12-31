import { FastifyInstance, type FastifyReply } from 'fastify'
import { z } from 'zod'
import { isPlatformAdmin, requireAuth } from '../middleware/auth'
import {
  automationService,
  AUTOMATION_ACTION_TYPES,
  AUTOMATION_DESTINATION_TYPES,
  AUTOMATION_GUARD_TYPES,
  AUTOMATION_TRIGGER_TYPES,
} from '../services/AutomationService'
import { OperationError } from '../utils/errors'
import { getRequestActorContext } from '../middleware/request-context'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { routineService } from '../services/workflow/RoutineService'

const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

const triggerSchema = z
  .object({
    trigger_type: z.enum(AUTOMATION_TRIGGER_TYPES),
    event_key: z.string().min(1).optional().nullable(),
    schedule_cron: z.string().min(1).optional().nullable(),
    schedule_timezone: z.string().min(1).optional().nullable(),
    source_provider: z.string().min(1).optional().nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.trigger_type === 'event' && !value.event_key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'event_key is required for event triggers',
        path: ['event_key'],
      })
    }

    if (value.trigger_type === 'schedule' && !value.schedule_cron) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'schedule_cron is required for schedule triggers',
        path: ['schedule_cron'],
      })
    }
  })

const filterSchema = z.object({
  entity_type: z.string().min(1),
  conditions: z.record(z.string(), z.any()).optional(),
})

const aggregationSchema = z.object({
  mode: z.enum(['single', 'batch']),
  max_items: z.number().int().min(1).max(1000).optional().nullable(),
  window: z.string().min(1).optional().nullable(),
  group_by: z.string().min(1).optional().nullable(),
  dedup_key: z.string().min(1).optional().nullable(),
})

const actionSchema = z
  .object({
    action_type: z.enum(AUTOMATION_ACTION_TYPES),
    agent_id: relaxedUuid('Invalid agent ID format').optional().nullable(),
    system_action_key: z.string().min(1).optional().nullable(),
    inputs: z.record(z.string(), z.any()).optional(),
    outputs: z.record(z.string(), z.any()).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.action_type === 'ai_agent' && !value.agent_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'agent_id is required for ai_agent action',
        path: ['agent_id'],
      })
    }

    if (value.action_type === 'system' && !value.system_action_key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'system_action_key is required for system action',
        path: ['system_action_key'],
      })
    }
  })

const destinationSchema = z.object({
  destination_type: z.enum(AUTOMATION_DESTINATION_TYPES),
  destination_ref: z.record(z.string(), z.any()).optional(),
})

const guardSchema = z.object({
  guard_type: z.enum(AUTOMATION_GUARD_TYPES),
  config: z.record(z.string(), z.any()).optional(),
})

const createAutomationSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional().nullable(),
  is_enabled: z.boolean().optional(),
  dry_run_only: z.boolean().optional(),
  enable_writes: z.boolean().optional(),
  trigger: triggerSchema,
  filters: z.array(filterSchema).optional(),
  aggregation: aggregationSchema.optional(),
  actions: z.array(actionSchema).min(1),
  destinations: z.array(destinationSchema).optional(),
  guards: z.array(guardSchema).optional(),
})

const importAutomationPayloadSchema = z.object({
  format: z.literal('sara.automation.v1'),
  exported_at: z.string().optional(),
  source: z
    .object({
      automation_id: relaxedUuid('Invalid source automation ID format').optional(),
      tenant_id: relaxedUuid('Invalid source tenant ID format').optional(),
      name: z.string().optional(),
    })
    .optional(),
  automation: createAutomationSchema.extend({
    is_enabled: z.boolean().optional(),
  }),
})

const updateAutomationSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional().nullable(),
  is_enabled: z.boolean().optional(),
  dry_run_only: z.boolean().optional(),
  enable_writes: z.boolean().optional(),
  trigger: triggerSchema.optional(),
  filters: z.array(filterSchema).optional(),
  aggregation: aggregationSchema.optional(),
  actions: z.array(actionSchema).min(1).optional(),
  destinations: z.array(destinationSchema).optional(),
  guards: z.array(guardSchema).optional(),
})

const paramsSchema = z.object({
  id: relaxedUuid('Invalid automation ID format'),
})

const listQuerySchema = z.object({
  tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
})

const runsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
})

const runNowBodySchema = z.object({
  dry_run_override: z.boolean().optional(),
})

const importAutomationBodySchema = z.object({
  payload: importAutomationPayloadSchema,
  overwrite_automation_id: relaxedUuid('Invalid automation ID format').optional().nullable(),
  enable_after_import: z.boolean().optional(),
})

const routineBodySchema = z.object({
  name: z.string().trim().min(1).optional(),
  text: z.string().trim().min(1).optional(),
  cadence: z.object({
    kind: z.enum(['daily', 'weekly', 'monthly_day', 'monthly_first_workday', 'hourly']),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).min(1).optional(),
    day: z.number().int().min(1).max(31).optional(),
  }).strict().optional(),
  schedule_timezone: z.string().min(1).optional(),
  holder_agent_id: relaxedUuid().nullable().optional(),
  signoff_user_id: relaxedUuid().nullable().optional(),
  prepare_before_minutes: z.number().int().min(0).nullable().optional(),
  preparation: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('previous_evening'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('18:00') }).strict(),
    z.object({ kind: z.literal('minutes'), minutes: z.number().int().min(0) }).strict(),
    z.object({ kind: z.literal('off') }).strict(),
  ]).optional(),
  overlap_policy: z.enum(['erlaubt', 'zusammengeführt', 'blockiert']).optional(),
  misfire_policy: z.enum(['auto', 'überspringen', 'nachholen', 'gebündelt']).optional(),
  report_failures: z.boolean().optional(),
  is_enabled: z.boolean().optional(),
  is_deleted: z.boolean().optional(),
  routine_sara_locked: z.boolean().optional(),
  next_run_at: z.string().datetime({ offset: true }).optional(),
  origin: z.enum(['acceptance', 'lane_test']).nullable().optional(),
  test_actor: z.string().regex(/^lane:[a-z0-9][a-z0-9_-]{0,47}$/).optional(),
}).strict()

const routinePatchSchema = routineBodySchema.extend({
  routine_class: z.enum(['routine', 'waechter']).optional(),
  routine_daily_limit: z.number().int().min(1).nullable().optional(),
})

const routineDeletionDecisionSchema = z.strictObject({
  delete_request: z.strictObject({ id: relaxedUuid(), decision: z.enum(['accept', 'reject']) }),
})

function routineError(reply: FastifyReply, error: unknown) {
  if (error instanceof OperationError) {
    return reply.status(error.statusCode).send({ error: { message: error.message, code: error.code } })
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({ error: { message: 'Bitte prüfe die Angaben der Routine.', code: 'INVALID_ROUTINE' } })
  }
  return reply.status(500).send({ error: { message: 'Die Routine konnte gerade nicht gespeichert werden. Bitte versuche es erneut.', code: 'ROUTINE_ERROR' } })
}

export async function automationRoutes(fastify: FastifyInstance) {
  const extractAutomationId = (result: CoreEngineResult): string | null => {
    return (
      result.links.find((link) => link.type === 'automation')?.id ||
      result.system_actions.find((action) => action.entity_type === 'automation')?.entity_id ||
      null
    )
  }

  fastify.get('/routines/signers', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.user?.tenant_id || request.tenantId
    if (!tenantId || !request.user?.id) return reply.status(401).send({ error: 'Bitte melde dich an.' })
    return reply.send(await automationService.routineSigners(tenantId))
  })

  fastify.get('/holidays/regions', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.user?.tenant_id || request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Bitte melde dich an.' })
    try {
      return reply.send(await routineService.regions(tenantId, userId))
    } catch (error) {
      request.log.error(error)
      return reply.status(503).send({ error: { message: 'Die Länderliste ist gerade nicht erreichbar.', code: 'HOLIDAYS_UNAVAILABLE' } })
    }
  })

  fastify.get('/holidays/preview', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.user?.tenant_id || request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Bitte melde dich an.' })
    try {
      const query = z.object({ regions: z.union([z.string(), z.array(z.string())]).optional() }).strict().parse(request.query)
      const regions = query.regions === undefined ? undefined
        : (Array.isArray(query.regions) ? query.regions : [query.regions]).flatMap(value => value.split(',')).filter(Boolean)
      if (regions?.some(region => !/^[A-Z]{2}(?:-[A-Za-z0-9]+){0,2}$/.test(region))) {
        return reply.status(400).send({ error: { message: 'Bitte wähle ein verfügbares Feiertagsland und seine Region.', code: 'INVALID_REGIONS' } })
      }
      return reply.send(await routineService.preview(tenantId, userId, regions))
    } catch (error) {
      request.log.error(error)
      return reply.status(400).send({ error: { message: 'Die Feiertage sind gerade nicht verfügbar. Bitte prüfe deine Auswahl.', code: 'HOLIDAYS_UNAVAILABLE' } })
    }
  })

  fastify.post('/routines', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.user?.tenant_id || request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Bitte melde dich an.' })
    try {
      const input = routineBodySchema.parse(request.body)
      if (input.name === undefined || input.text === undefined || input.cadence === undefined || input.is_deleted !== undefined || input.next_run_at !== undefined) {
        return reply.status(400).send({ error: { message: 'Bitte gib Name, Auftrag und Rhythmus an.', code: 'INVALID_ROUTINE' } })
      }
      if ((input.origin !== undefined || input.test_actor || input.next_run_at !== undefined) && !isPlatformAdmin(request.user)) {
        return reply.status(403).send({ error: { message: 'Testläufe darf nur der Betreiber kennzeichnen.', code: 'FORBIDDEN' } })
      }
      return reply.status(201).send(await routineService.save(tenantId, userId, input, undefined, undefined, { ownerForm: true }))
    } catch (error) {
      request.log.error(error)
      return routineError(reply, error)
    }
  })

  fastify.patch('/:id/routine', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.user?.tenant_id || request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Bitte melde dich an.' })
    try {
      const { id } = paramsSchema.parse(request.params)
      const input = z.union([routinePatchSchema, routineDeletionDecisionSchema]).parse(request.body)
      if ('delete_request' in input) {
        return reply.send(await routineService.decideDeletion({
          tenantId, userId, routineId: id, requestId: input.delete_request.id.toLowerCase(), decision: input.delete_request.decision,
        }))
      }
      if ((input.origin !== undefined || input.test_actor || input.next_run_at !== undefined) && !isPlatformAdmin(request.user)) {
        return reply.status(403).send({ error: { message: 'Testläufe darf nur der Betreiber kennzeichnen.', code: 'FORBIDDEN' } })
      }
      return reply.send(await routineService.save(tenantId, userId, input, id, undefined, { ownerForm: true }))
    } catch (error) {
      request.log.error(error)
      return routineError(reply, error)
    }
  })

  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'List automations for tenant',
      },
    },
    async (request, reply) => {
      // The tenant comes from the authenticated session only. `tenant_id` stays accepted in the
      // query for older callers that repeat their own tenant, but it is never honoured: naming a
      // different tenant is refused instead of being answered with that tenant's records.
      const query = listQuerySchema.parse(request.query)
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      if (query.tenant_id && query.tenant_id.toLowerCase() !== tenantId.toLowerCase()) {
        return reply.status(403).send({ error: 'Forbidden' })
      }

      const userId = request.user?.id
      if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
      await routineService.ensureStandardRoutines(tenantId, userId)
      const automations = await automationService.list(tenantId, undefined, userId)
      return reply.send(automations)
    }
  )

  fastify.post(
    '/import',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Import automation from JSON payload',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      const data = importAutomationBodySchema.parse(request.body || {})

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'automations.import',
              payload: {
                payload: data.payload,
                overwrite_automation_id: data.overwrite_automation_id,
                enable_after_import: data.enable_after_import,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to import automation',
              code: result.errors[0]?.code || 'IMPORT_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const automationId = extractAutomationId(result)
        if (!automationId) {
          return reply.status(500).send({
            error: {
              message: 'Automation import completed but no automation id was returned',
              code: 'MISSING_ENTITY_ID',
            },
            trace_id: result.trace_id,
          })
        }

        const [automation, preflight] = await Promise.all([
          automationService.getById(tenantId, automationId, userId),
          automationService.getPreflight(tenantId, automationId),
        ])
        return reply.status(201).send({ automation, preflight })
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to import automation',
            code: 'IMPORT_ERROR',
          },
        })
      }
    }
  )

  fastify.get(
    '/:id/export',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Export automation as JSON payload',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const payload = await automationService.exportAutomation(tenantId, id)
        return reply.send(payload)
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to export automation',
            code: 'EXPORT_ERROR',
          },
        })
      }
    }
  )

  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Get automation by ID',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(400).send({ error: 'tenant_id is required' })
      }

      const automation = await automationService.getById(tenantId, id, request.user?.id)
      if (!automation) {
        return reply.status(404).send({
          error: {
            message: 'Automation not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return reply.send(automation)
    }
  )

  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Create automation',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const data = createAutomationSchema.parse(request.body)

      try {
        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'automations.create',
              payload: {
                name: data.name,
                description: data.description,
                is_enabled: data.is_enabled,
                dry_run_only: data.dry_run_only,
                enable_writes: data.enable_writes,
                trigger: data.trigger,
                filters: data.filters,
                aggregation: data.aggregation,
                actions: data.actions,
                destinations: data.destinations,
                guards: data.guards,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to create automation',
              code: result.errors[0]?.code || 'CREATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const automationId = extractAutomationId(result)
        if (!automationId) {
          return reply.status(500).send({
            error: {
              message: 'Automation create completed but no automation id was returned',
              code: 'MISSING_ENTITY_ID',
            },
            trace_id: result.trace_id,
          })
        }

        const [automation, preflight] = await Promise.all([
          automationService.getById(tenantId, automationId, userId),
          automationService.getPreflight(tenantId, automationId),
        ])
        return reply.status(201).send({ automation, preflight })
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to create automation',
            code: 'CREATE_ERROR',
          },
        })
      }
    }
  )

  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Update automation',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updateAutomationSchema.parse(request.body)
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'automations.update',
              payload: {
                automation_id: id,
                name: data.name,
                description: data.description,
                is_enabled: data.is_enabled,
                dry_run_only: data.dry_run_only,
                enable_writes: data.enable_writes,
                trigger: data.trigger,
                filters: data.filters,
                aggregation: data.aggregation,
                actions: data.actions,
                destinations: data.destinations,
                guards: data.guards,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )

        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to update automation',
              code: result.errors[0]?.code || 'UPDATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const [automation, preflight] = await Promise.all([
          automationService.getById(tenantId, id, userId),
          automationService.getPreflight(tenantId, id),
        ])
        return reply.send({ automation, preflight })
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to update automation',
            code: 'UPDATE_ERROR',
          },
        })
      }
    }
  )

  fastify.post(
    '/:id/preflight',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Run preflight permission checks for automation',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const preflight = await automationService.getPreflight(tenantId, id)
        return reply.send(preflight)
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to preflight automation',
            code: 'PREFLIGHT_ERROR',
          },
        })
      }
    }
  )

  fastify.post(
    '/:id/enable',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Enable automation (blocked when preflight fails)',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'automations.set_enabled',
              payload: {
                automation_id: id,
                is_enabled: true,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )
        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to enable automation',
              code: result.errors[0]?.code || 'ENABLE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }
        const [automation, preflight] = await Promise.all([
          automationService.getById(tenantId, id, userId),
          automationService.getPreflight(tenantId, id),
        ])
        return reply.send({ automation, preflight })
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to enable automation',
            code: 'ENABLE_ERROR',
          },
        })
      }
    }
  )

  fastify.post(
    '/:id/disable',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Disable automation',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'automations.set_enabled',
              payload: {
                automation_id: id,
                is_enabled: false,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )
        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to disable automation',
              code: result.errors[0]?.code || 'DISABLE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }
        const [automation, preflight] = await Promise.all([
          automationService.getById(tenantId, id, userId),
          automationService.getPreflight(tenantId, id),
        ])
        return reply.send({ automation, preflight })
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to disable automation',
            code: 'DISABLE_ERROR',
          },
        })
      }
    }
  )

  fastify.post(
    '/:id/run-now',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Run automation immediately',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = runNowBodySchema.parse(request.body || {})
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'automation',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            idempotency_key: `${id}:run-now:${actorContext.traceId}`,
            raw_intent: {
              intent: 'automations.run_now',
              payload: {
                automation_id: id,
                dry_run_override: body.dry_run_override,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )
        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to run automation',
              code: result.errors[0]?.code || 'RUN_ERROR',
            },
            trace_id: result.trace_id,
          })
        }
        const [preflight, runs] = await Promise.all([
          automationService.getPreflight(tenantId, id),
          automationService.listRuns(tenantId, id, userId, 1),
        ])
        return reply.send({ run: runs[0] || null, preflight })
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to run automation',
            code: 'RUN_ERROR',
          },
        })
      }
    }
  )

  fastify.get(
    '/:id/runs',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'List automation runs',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = runsQuerySchema.parse(request.query)
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const limit = query.limit ?? 20
      if (query.offset === undefined) {
        const runs = await automationService.listRuns(tenantId, id, userId, limit)
        return reply.send(runs)
      }

      const page = await automationService.listRuns(tenantId, id, userId, limit, query.offset)
      return reply.send(page)
    }
  )
}
