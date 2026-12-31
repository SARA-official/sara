/**
 * Agent Routes
 *
 * REST API endpoints for agent CRUD operations
 * Pattern copied from persons.ts
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { agentService } from '../services/AgentService'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceAiRuntimeManage } from '../middleware/settingsCapabilities'
import { OperationError } from '../utils/errors'
import { getRequestActorContext } from '../middleware/request-context'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { standardEmployeeSeedService } from '../services/StandardEmployeeSeedService'
import { agentRuntimeService } from '../services/AgentRuntimeService'
import { avatarStorageService } from '../services/AvatarStorageService'

// Custom UUID validator that accepts database IDs
const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

// Validation schemas
const createAgentSchema = z.object({
  tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
  name: z.string().min(1, 'Name is required'),
  prompt_fragment: z.string().optional().nullable(),
  display_name: z.string().optional().nullable(),
  status: z.enum(['active', 'disabled', 'archived']).optional(),
  role: z.string().optional(),
  role_name: z.string().optional().nullable(),
  department: z.string().optional().nullable(),
  reports_to_role_name: z.string().optional().nullable(),
  default_role_id: z.string().uuid().optional().nullable(),
  policy_id: z.string().uuid().optional().nullable(),
  personality_profile_id: z.string().uuid().optional().nullable(),
  llm_profile_id: z.string().uuid().optional().nullable(),
  hat_id: z.string().uuid().optional().nullable(),
  capabilities: z.record(z.string(), z.any()).optional(),
  active_projects: z.array(z.any()).optional(),
})

const updateAgentSchema = z.object({
  name: z.string().min(1).optional(),
  prompt_fragment: z.string().optional().nullable(),
  display_name: z.string().optional().nullable(),
  status: z.enum(['active', 'disabled', 'archived']).optional(),
  role: z.string().optional(),
  role_name: z.string().optional().nullable(),
  department: z.string().optional().nullable(),
  reports_to_role_name: z.string().optional().nullable(),
  default_role_id: z.string().uuid().optional().nullable(),
  policy_id: z.string().uuid().optional().nullable(),
  personality_profile_id: z.string().uuid().optional().nullable(),
  llm_profile_id: z.string().uuid().optional().nullable(),
  hat_id: z.string().uuid().optional().nullable(),
  capabilities: z.record(z.string(), z.any()).optional(),
  active_projects: z.array(z.any()).optional(),
})

const paramsSchema = z.object({
  id: relaxedUuid('Invalid agent ID format'),
})

const listQuerySchema = z.object({
  tenant_id: z.string().optional(),
})

const upsertOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  display_name_override: z.string().optional().nullable(),
  avatar_override: z
    .string()
    .max(4096)
    .refine((value) => !value.includes('/storage/v1/object/public/avatars/'), {
      message: 'Public avatar storage URLs are not allowed',
    })
    .optional()
    .nullable(),
  overlay_prompt_fragment: z.string().optional().nullable(),
  model_config_override_id: z.string().uuid().optional().nullable(),
  policy_override_id: z.string().uuid().optional().nullable(),
})

const resolvedQuerySchema = z.object({
  hatId: z.string().uuid().optional().nullable(),
})

const hatOverlayQuerySchema = z.object({
  hatId: z.string().uuid(),
})

const upsertHatOverlaySchema = z.object({
  enabled: z.boolean().optional(),
  overlay_prompt_fragment: z.string().optional().nullable(),
})

const agentErrorResponseSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        code: { type: 'string' },
      },
    },
    trace_id: { type: 'string' },
  },
} as const

const simpleErrorResponseSchema = {
  type: 'object',
  properties: {
    error: { type: 'string' },
  },
} as const

export async function agentRoutes(fastify: FastifyInstance) {
  const normalizeStatus = (value: unknown): 'active' | 'disabled' | 'archived' => {
    return value === 'active' || value === 'disabled' || value === 'archived' ? value : 'active'
  }

  const normalizeCreatedBy = (value: unknown): 'user' | 'sara' | 'system' => {
    return value === 'user' || value === 'sara' || value === 'system' ? value : 'system'
  }

  const normalizeAgentRow = <
    T extends {
      name?: unknown
      role?: unknown
      status?: unknown
      created_by?: unknown
      capabilities?: unknown
      active_projects?: unknown
    },
  >(
    agent: T
  ) => {
    return {
      ...agent,
      name: typeof agent.name === 'string' && agent.name.trim() ? agent.name : 'Unknown Agent',
      role: typeof agent.role === 'string' && agent.role.trim() ? agent.role : 'general',
      status: normalizeStatus(agent.status),
      created_by: normalizeCreatedBy(agent.created_by),
      capabilities:
        agent.capabilities && typeof agent.capabilities === 'object' ? agent.capabilities : {},
      active_projects: Array.isArray(agent.active_projects) ? agent.active_projects : [],
    }
  }

  const extractAgentId = (result: CoreEngineResult): string | null => {
    return (
      result.links.find((link) => link.type === 'agent')?.id ||
      result.system_actions.find((action) => action.entity_type === 'agent')?.entity_id ||
      null
    )
  }

  // List all agents
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'List all agents for a tenant',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                status: { type: 'string', enum: ['active', 'disabled', 'archived'] },
                role: { type: 'string' },
                prompt_fragment: { type: 'string', nullable: true },
                avatar_url: { type: 'string', nullable: true },
                role_name: { type: 'string', nullable: true },
                department: { type: 'string', nullable: true },
                reports_to_role_name: { type: 'string', nullable: true },
                presence: { type: 'string', nullable: true },
                default_role_id: { type: 'string', nullable: true },
                policy_id: { type: 'string', nullable: true },
                personality_profile_id: { type: 'string', nullable: true },
                llm_profile_id: { type: 'string', nullable: true },
                created_by: { type: 'string', enum: ['user', 'sara', 'system'] },
                hat_id: { type: 'string', nullable: true },
                has_user_override: { type: 'boolean' },
                capabilities: { type: 'object' },
                active_projects: { type: 'array' },
                tenant_id: { type: 'string' },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
              },
            },
          },
          400: simpleErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { tenant_id } = listQuerySchema.parse(request.query)
      const tenantId = tenant_id || request.tenantId || ''

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (from query string or auth token)',
        })
      }

      const agents = await agentService.list(tenantId)
      const db = getDatabase()
      const overrideRows = await db
        .selectFrom('agent_user_override')
        .select(['agent_id', 'avatar_override'])
        .where('tenant_id', '=', tenantId)
        .execute()
        .catch(() => [] as Array<{ agent_id: string; avatar_override: string | null }>)
      const overrideSet = new Set(overrideRows.map((row) => row.agent_id))
      const avatarOverrideByAgent = new Map(
        overrideRows
          .filter((row) => Boolean(row.avatar_override))
          .map((row) => [row.agent_id, row.avatar_override as string])
      )
      return agents.map((agent) => ({
        ...normalizeAgentRow(agent),
        avatar_url: avatarOverrideByAgent.get(agent.id) || agent.avatar_url || null,
        has_user_override: overrideSet.has(agent.id),
      }))
    }
  )

  // Get agent by ID
  fastify.post(
    '/seed-standard',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['agents'],
        description: 'Seed or reconcile the Standard AI-Employees team for tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }

      const query = (request.query ?? {}) as Record<string, unknown>
      const dryRun = String(query.dry_run ?? '').toLowerCase() === 'true'
      const plan = await standardEmployeeSeedService.planSeedForTenant(tenantId)

      if (dryRun) {
        return reply.send({
          preview: plan.preview,
          will_not_touch_custom_agents: true,
        })
      }

      const summary = await standardEmployeeSeedService.seedForTenant(tenantId, plan)
      return reply.send({
        ...summary,
        preview: plan.preview,
      })
    }
  )

  fastify.patch(
    '/:id/override',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['agents'],
        description: 'Upsert user-level runtime override for an agent',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }

      const { id } = paramsSchema.parse(request.params)
      const payload = upsertOverrideSchema.parse(request.body || {})
      const updated = await agentRuntimeService.upsertOverride(tenantId, id, payload)
      return reply.send(updated)
    }
  )

  fastify.post(
    '/:id/avatar',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['agents'],
        description: 'Upload agent avatar and persist as user override',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }

      const { id } = paramsSchema.parse(request.params)
      const db = getDatabase()
      const existing = await db
        .selectFrom('agent')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .executeTakeFirst()
      if (!existing) {
        return reply.status(404).send({
          error: {
            message: 'Agent not found',
            code: 'NOT_FOUND',
          },
        })
      }

      const contentType = request.headers['content-type']
      if (!contentType?.startsWith('multipart/form-data')) {
        return reply.status(400).send({
          error: 'Content-Type must be multipart/form-data',
        })
      }

      const data = await request.file()
      if (!data) {
        return reply.status(400).send({
          error: 'No file uploaded',
        })
      }

      const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
      if (!data.mimetype || !allowedTypes.includes(data.mimetype)) {
        return reply.status(400).send({
          error: 'Invalid file type. Only JPG, PNG, GIF, and WebP are allowed',
        })
      }

      const maxSize = 5 * 1024 * 1024
      const buffer = await data.toBuffer()
      if (buffer.length > maxSize) {
        return reply.status(400).send({
          error: 'File too large. Maximum size is 5MB',
        })
      }

      const avatar = await avatarStorageService.storeAvatar({
        kind: 'agent',
        tenantId,
        subjectId: id,
        bytes: buffer,
        contentType: data.mimetype,
      })

      const updated = await agentRuntimeService.upsertOverride(tenantId, id, {
        enabled: true,
        avatar_override: avatar.url,
      })
      await avatarStorageService.setAgentOverrideAvatarReference({
        tenantId,
        agentId: id,
        avatar,
      })

      return reply.send({
        data: {
          avatar_url: avatar.url,
          override: updated,
        },
      })
    }
  )

  fastify.get(
    '/:id/override',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Get user-level runtime override for an agent',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }

      const { id } = paramsSchema.parse(request.params)
      const override = await agentRuntimeService.getOverride(tenantId, id)
      return reply.send(override)
    }
  )

  fastify.get(
    '/:id/resolved',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Get resolved runtime prompt preview for agent + selected hat',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }
      const { id } = paramsSchema.parse(request.params)
      const query = resolvedQuerySchema.parse(request.query || {})
      const resolved = await agentRuntimeService.getResolvedPromptPreview(
        tenantId,
        id,
        query.hatId ?? null
      )
      return reply.send(resolved)
    }
  )

  fastify.get(
    '/:id/hat-overlay',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Get hat-agent overlay for selected hat and agent',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }

      const { id } = paramsSchema.parse(request.params)
      const query = hatOverlayQuerySchema.parse(request.query || {})
      const row = await agentRuntimeService.getHatAgentOverlay(tenantId, id, query.hatId)
      return reply.send(row)
    }
  )

  fastify.patch(
    '/:id/hat-overlay',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['agents'],
        description: 'Upsert hat-agent overlay for selected hat and agent',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT',
          },
        })
      }

      const { id } = paramsSchema.parse(request.params)
      const query = hatOverlayQuerySchema.parse(request.query || {})
      const payload = upsertHatOverlaySchema.parse(request.body || {})
      const row = await agentRuntimeService.upsertHatAgentOverlay(
        tenantId,
        id,
        query.hatId,
        payload
      )
      return reply.send(row)
    }
  )

  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Get agent by ID',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              status: { type: 'string', enum: ['active', 'disabled', 'archived'] },
              role: { type: 'string' },
              prompt_fragment: { type: 'string', nullable: true },
              avatar_url: { type: 'string', nullable: true },
              role_name: { type: 'string', nullable: true },
              department: { type: 'string', nullable: true },
              reports_to_role_name: { type: 'string', nullable: true },
              presence: { type: 'string', nullable: true },
              default_role_id: { type: 'string', nullable: true },
              policy_id: { type: 'string', nullable: true },
              personality_profile_id: { type: 'string', nullable: true },
              llm_profile_id: { type: 'string', nullable: true },
              created_by: { type: 'string', enum: ['user', 'sara', 'system'] },
              hat_id: { type: 'string', nullable: true },
              capabilities: { type: 'object' },
              active_projects: { type: 'array' },
              tenant_id: { type: 'string' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          401: agentErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }
      const agent = await agentService.getByIdForTenant(id, tenantId)

      if (!agent) {
        return reply.status(404).send({
          error: {
            message: 'Agent not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return normalizeAgentRow(agent)
    }
  )

  // Create agent
  fastify.post(
    '/',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['agents'],
        description: 'Create a new agent',
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            name: { type: 'string', minLength: 1 },
            prompt_fragment: { type: 'string', nullable: true },
            display_name: { type: 'string', nullable: true },
            status: { type: 'string', enum: ['active', 'disabled', 'archived'] },
            role: { type: 'string' },
            role_name: { type: 'string', nullable: true },
            department: { type: 'string', nullable: true },
            reports_to_role_name: { type: 'string', nullable: true },
            default_role_id: { type: 'string', format: 'uuid', nullable: true },
            policy_id: { type: 'string', format: 'uuid', nullable: true },
            personality_profile_id: { type: 'string', format: 'uuid', nullable: true },
            llm_profile_id: { type: 'string', format: 'uuid', nullable: true },
            hat_id: { type: 'string', format: 'uuid', nullable: true },
            capabilities: { type: 'object' },
            active_projects: { type: 'array' },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              status: { type: 'string', enum: ['active', 'disabled', 'archived'] },
              role: { type: 'string' },
              prompt_fragment: { type: 'string', nullable: true },
              default_role_id: { type: 'string', nullable: true },
              policy_id: { type: 'string', nullable: true },
              personality_profile_id: { type: 'string', nullable: true },
              llm_profile_id: { type: 'string', nullable: true },
              created_by: { type: 'string', enum: ['user', 'sara', 'system'] },
              hat_id: { type: 'string', nullable: true },
              capabilities: { type: 'object' },
              active_projects: { type: 'array' },
              tenant_id: { type: 'string' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          400: agentErrorResponseSchema,
          401: agentErrorResponseSchema,
          500: agentErrorResponseSchema,
          default: agentErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const data = createAgentSchema.parse(request.body)
      const userId = request.user?.id
      const tenantId = request.tenantId
      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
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
              intent: 'agents.create',
              payload: {
                name: data.name,
                prompt_fragment: data.prompt_fragment,
                status: data.status,
                role: data.role,
                display_name: data.display_name,
                role_name: data.role_name,
                department: data.department,
                reports_to_role_name: data.reports_to_role_name,
                default_role_id: data.default_role_id,
                policy_id: data.policy_id,
                personality_profile_id: data.personality_profile_id,
                llm_profile_id: data.llm_profile_id,
                hat_id: data.hat_id,
                capabilities: data.capabilities,
                active_projects: data.active_projects,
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
              message: result.errors[0]?.message || 'Failed to create agent',
              code: result.errors[0]?.code || 'CREATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const agentId = extractAgentId(result)
        const agent = agentId ? await agentService.getByIdForTenant(agentId, tenantId) : null
        if (!agent) {
          return reply.status(500).send({
            error: {
              message: 'Agent create completed but agent could not be loaded',
              code: 'MISSING_ENTITY_ID',
            },
            trace_id: result.trace_id,
          })
        }

        return reply.status(201).send(normalizeAgentRow(agent))
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Update agent
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['agents'],
        description: 'Update agent',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1 },
            prompt_fragment: { type: 'string', nullable: true },
            display_name: { type: 'string', nullable: true },
            status: { type: 'string', enum: ['active', 'disabled', 'archived'] },
            role: { type: 'string' },
            role_name: { type: 'string', nullable: true },
            department: { type: 'string', nullable: true },
            reports_to_role_name: { type: 'string', nullable: true },
            default_role_id: { type: 'string', format: 'uuid', nullable: true },
            policy_id: { type: 'string', format: 'uuid', nullable: true },
            personality_profile_id: { type: 'string', format: 'uuid', nullable: true },
            llm_profile_id: { type: 'string', format: 'uuid', nullable: true },
            hat_id: { type: 'string', format: 'uuid', nullable: true },
            capabilities: { type: 'object' },
            active_projects: { type: 'array' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              status: { type: 'string', enum: ['active', 'disabled', 'archived'] },
              role: { type: 'string' },
              prompt_fragment: { type: 'string', nullable: true },
              default_role_id: { type: 'string', nullable: true },
              policy_id: { type: 'string', nullable: true },
              personality_profile_id: { type: 'string', nullable: true },
              llm_profile_id: { type: 'string', nullable: true },
              created_by: { type: 'string', enum: ['user', 'sara', 'system'] },
              hat_id: { type: 'string', nullable: true },
              capabilities: { type: 'object' },
              active_projects: { type: 'array' },
              tenant_id: { type: 'string' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          400: agentErrorResponseSchema,
          403: agentErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updateAgentSchema.parse(request.body)

      try {
        const tenantId = request.tenantId
        if (!tenantId) {
          return reply.status(400).send({
            error: {
              message: 'tenant_id is required',
              code: 'MISSING_TENANT',
            },
          })
        }
        const existing = await agentService.getById(id)
        if (!existing) {
          return reply.status(404).send({
            error: {
              message: 'Agent not found',
              code: 'NOT_FOUND',
            },
          })
        }
        if (existing.tenant_id !== tenantId) {
          return reply.status(403).send({
            error: {
              message: 'Forbidden',
              code: 'FORBIDDEN',
            },
          })
        }
        const agent = await agentService.update(id, {
          name: data.name,
          prompt_fragment: data.prompt_fragment,
          display_name: data.display_name ?? undefined,
          status: data.status,
          role: data.role,
          role_name: data.role_name,
          department: data.department,
          reports_to_role_name: data.reports_to_role_name,
          default_role_id: data.default_role_id,
          policy_id: data.policy_id,
          personality_profile_id: data.personality_profile_id,
          llm_profile_id: data.llm_profile_id,
          hat_id: data.hat_id,
          capabilities: data.capabilities,
          active_projects: data.active_projects,
        })
        if (!agent) {
          return reply.status(404).send({
            error: {
              message: 'Agent not found',
              code: 'NOT_FOUND',
            },
          })
        }
        return normalizeAgentRow(agent)
      } catch (error: any) {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Delete agent (soft delete)
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['agents'],
        description: 'Delete agent (soft delete by archiving)',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          204: {
            type: 'null',
            description: 'Agent deleted successfully',
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          400: agentErrorResponseSchema,
          401: agentErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)

      try {
        const userId = request.user?.id
        const tenantId = request.tenantId
        if (!tenantId) {
          return reply.status(400).send({
            error: {
              message: 'tenant_id is required',
              code: 'MISSING_TENANT',
            },
          })
        }
        if (!userId) {
          return reply.status(401).send({
            error: {
              message: 'Unauthorized',
              code: 'UNAUTHORIZED',
            },
          })
        }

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
              intent: 'agents.archive',
              payload: {
                agent_id: id,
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
              message: result.errors[0]?.message || 'Failed to archive agent',
              code: result.errors[0]?.code || 'DELETE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        return reply.status(204).send()
      } catch (error: any) {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )
}
