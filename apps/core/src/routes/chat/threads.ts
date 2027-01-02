/**
 * Chat Threads Routes
 *
 * REST API endpoints for chat thread CRUD operations
 */

import { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { CHAT_PREWARM_CHANNEL } from '../../ai-runtime/RuntimeConfigurationRevision'
import { getDatabase } from '../../config/database'
import { withIndependentDatabaseConnectionScope } from '../../config/database-connection-scope'
import { registerChatNotebookRoutes } from './thread-notebook'
import { registerChatThreadMenuRoutes } from './thread-menu'
import { z } from 'zod'
import { ChatThreadSharingRequestSchema, type ChatThreadSharingRequest } from '@sara/contracts'
import { chatService } from '../../services/ChatService'
import { chatThreadOrganizationService } from '../../services/ChatThreadOrganizationService'
import { chatThreadTitleService } from '../../services/chat/ChatThreadTitleService'
import { isTenantAdmin, requireAuth } from '../../middleware/auth'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { CHAT_OVERRIDES_JSON_SCHEMA } from '../../ai-runtime/profiles/chatSettings'
import { assertChatModelSelectable } from './chatSelectableModels'
import { postChatUserMessage } from './messages'
import { OperationError } from '../../utils/errors'
import {
  CHAT_API_ERROR_SCHEMA,
  CHAT_THREAD_MODES,
  createThreadSchema,
  registerChatErrorContract,
  relaxedUuid,
  updateThreadSchema,
} from './threadSchemas'

// Validation schemas

const branchThreadSchema = z.object({
  until_message_id: z.string().uuid('Invalid message ID format'),
  retry_answer: z.boolean().optional(),
  idempotency_key: z.string().uuid().optional(),
}).refine(data => !data.retry_answer || data.idempotency_key !== undefined, {
  path: ['idempotency_key'],
  message: 'A stable idempotency key is required to retry an answer',
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid thread ID format'),
})

const answerVariantPageQuery = z.object({
  answer_variants_cursor: z.string().optional().transform((value, ctx) => {
    if (value === undefined) return undefined
    const [seconds, threadId, extra] = value.split('/')
    if (!seconds || !/^-?\d+(?:\.\d+)?$/.test(seconds) || !z.string().uuid().safeParse(threadId).success || extra !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'Invalid answer variants cursor' })
      return z.NEVER
    }
    return { seconds, threadId }
  }),
})

const listQuerySchema = z.object({
  pinned_only: z.coerce.boolean().optional().default(false),
  context_type: z.enum(['none', 'inbox', 'task', 'contact', 'project', 'company', 'initiative']).optional(),
  category: z.string().optional(),
  archived: z.coerce.boolean().optional().default(false),
  limit: z.coerce.number().int().positive().max(100).optional().default(50),
  offset: z.coerce.number().int().nonnegative().optional().default(0),
})

const unauthorizedResponseSchema = CHAT_API_ERROR_SCHEMA
const notFoundResponseSchema = CHAT_API_ERROR_SCHEMA
const threadVisibilitySchema = {
  type: 'string',
  enum: ChatThreadSharingRequestSchema.shape.visibility.options,
} as const

export async function threadRoutes(fastify: FastifyInstance) {
  registerChatErrorContract(fastify)
  registerChatNotebookRoutes(fastify)
  registerChatThreadMenuRoutes(fastify)
  // List all threads
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'List all chat threads for current tenant',
        querystring: {
          type: 'object',
          properties: {
            context_type: {
              type: 'string',
              enum: ['none', 'inbox', 'task', 'contact', 'project', 'company', 'initiative'],
            },
            category: { type: 'string' },
            archived: { type: 'boolean', default: false },
            pinned_only: { type: 'boolean', default: false },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 50 },
            offset: { type: 'number', minimum: 0, default: 0 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              threads: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    tenant_id: { type: 'string' },
                    visibility: threadVisibilitySchema,
                    is_owner: { type: 'boolean' },
                    context_type: { type: 'string', nullable: true },
                    context_id: { type: 'string', nullable: true },
                    detected_entities: { type: 'array' },
                    hat_id: { type: 'string', nullable: true },
                    current_mode: { type: 'string' },
                    ai_settings: { ...CHAT_OVERRIDES_JSON_SCHEMA, nullable: true },
                    title: { type: 'string', nullable: true },
                    is_archived: { type: 'boolean' },
                    last_agent_session_id: { type: 'string', nullable: true },
                    last_agent_run_id: { type: 'string', nullable: true },
                    agent_status: {
                      type: 'string',
                      enum: ['idle', 'processing', 'yielding', 'escalated'],
                      nullable: true,
                    },
                    agent_status_updated_at: { type: 'string', nullable: true },
                    created_at: { type: 'string' },
                    updated_at: { type: 'string' },
                    last_message: {
                      type: 'object',
                      nullable: true,
                      properties: {
                        id: { type: 'string' },
                        content: { type: 'string', nullable: true },
                        role: { type: 'string' },
                        semantic_type: { type: 'string' },
                        message_key: { type: 'string', nullable: true },
                        message_params: { type: 'object', additionalProperties: true },
                        superseded_by_message_id: { type: 'string', nullable: true },
                        created_at: { type: 'string' },
                      },
                    },
                    message_count: { type: 'number' },
                    kind: { type: 'string', enum: ['audio', 'document', 'chat'] },
                    running_presentation: { type: 'boolean' },
                  },
                },
              },
              total: { type: 'number' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: unauthorizedResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      const params = listQuerySchema.parse(request.query)
      const result = await chatService.listThreads(tenantId, userId, {
        pinnedOnly: params.pinned_only,
        contextType: params.context_type,
        category: params.category,
        archived: params.archived,
        limit: params.limit,
        offset: params.offset,
      })
      // Computed sidebar fields (SPEC §2): the row kind from the first user message's attachments
      // and whether an audio-presentation job for the conversation is still running. Both are
      // batched reads in ChatThreadOrganizationService.listThreadListExtras — no stored column.
      const extras = await chatThreadOrganizationService.listThreadListExtras(
        tenantId,
        result.threads.map((thread) => thread.id)
      )
      return {
        ...result,
        threads: result.threads.map(({ owner_user_id, ...thread }) => ({
          ...thread,
          is_owner: owner_user_id === userId,
          kind: extras.get(thread.id)?.kind ?? 'chat',
          running_presentation: extras.get(thread.id)?.running_presentation ?? false,
        })),
      }
    }
  )

  // Create new thread
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Create a new chat thread',
        body: {
          type: 'object',
          required: [],
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            client_thread_id: { type: 'string', format: 'uuid' },
            context_type: {
              type: 'string',
              enum: ['none', 'inbox', 'task', 'contact', 'project', 'company'],
              nullable: true,
            },
            context_id: { type: 'string', format: 'uuid', nullable: true },
            hat_id: { type: 'string', format: 'uuid', nullable: true },
            current_mode: {
              type: 'string',
              enum: [...CHAT_THREAD_MODES],
            },
            ai_settings: { ...CHAT_OVERRIDES_JSON_SCHEMA, nullable: true },
            title: { type: 'string' },
            detected_entities: { type: 'array' },
          },
        },
        response: {
          400: CHAT_API_ERROR_SCHEMA,
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              context_type: { type: 'string', nullable: true },
              context_id: { type: 'string', nullable: true },
              detected_entities: { type: 'array' },
              hat_id: { type: 'string', nullable: true },
              current_mode: { type: 'string' },
              ai_settings: { ...CHAT_OVERRIDES_JSON_SCHEMA, nullable: true },
              title: { type: 'string', nullable: true },
              is_archived: { type: 'boolean' },
              last_agent_session_id: { type: 'string', nullable: true },
              last_agent_run_id: { type: 'string', nullable: true },
              agent_status: {
                type: 'string',
                enum: ['idle', 'processing', 'yielding', 'escalated'],
                nullable: true,
              },
              agent_status_updated_at: { type: 'string', nullable: true },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          401: unauthorizedResponseSchema,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const data = createThreadSchema.parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }
      await assertChatModelSelectable(tenantId, userId, data.ai_settings?.model)
      const thread = await chatService.createThread({
        ...data,
        tenant_id: tenantId,
        owner_user_id: userId,
        visibility: 'private',
      })
      return reply.status(201).send(thread)
    }
  )

  // Branch a transcript or retry an answer through the ordinary chat lifecycle
  fastify.post(
    '/:id/branch',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Create a chat branch or retry a completed answer',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          required: ['until_message_id'],
          properties: {
            until_message_id: { type: 'string', format: 'uuid' },
            retry_answer: { type: 'boolean' },
            idempotency_key: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              context_type: { type: 'string', nullable: true },
              context_id: { type: 'string', nullable: true },
              detected_entities: { type: 'array' },
              hat_id: { type: 'string', nullable: true },
              current_mode: { type: 'string' },
              ai_settings: { ...CHAT_OVERRIDES_JSON_SCHEMA, nullable: true },
              title: { type: 'string', nullable: true },
              is_archived: { type: 'boolean' },
              last_agent_session_id: { type: 'string', nullable: true },
              last_agent_run_id: { type: 'string', nullable: true },
              agent_status: {
                type: 'string',
                enum: ['idle', 'processing', 'yielding', 'escalated'],
                nullable: true,
              },
              agent_status_updated_at: { type: 'string', nullable: true },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: unauthorizedResponseSchema,
          403: CHAT_API_ERROR_SCHEMA,
          404: notFoundResponseSchema,
          409: CHAT_API_ERROR_SCHEMA,
          500: CHAT_API_ERROR_SCHEMA,
          503: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = branchThreadSchema.parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      try {
        if (data.retry_answer && data.idempotency_key) {
          const clickKey = data.idempotency_key.toLowerCase()
          const retry = await chatService.branchForAnswerRetry(id, tenantId, userId, data.until_message_id, clickKey)
          return postChatUserMessage(request, reply, { ...retry, clickKey })
        }
        const thread = await chatService.branchThread(id, tenantId, data, userId)
        return reply.status(201).send(thread)
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (data.retry_answer && error instanceof OperationError && error.statusCode === 409) {
          return reply.status(409).send({ error: { code: error.code, message: error.message } })
        }
        throw error
      }
    }
  )

  // Generate a real title from whatever signal the thread has so far, replacing the verbatim
  // title set at send time. Best-effort by design: a failed, slow, or declined generation is not
  // an error — the caller (apps/web's use-chat-send.ts) fires this off the critical path and
  // never surfaces anything from it to the user. See ChatThreadTitleService for the full policy.
  fastify.post(
    '/:id/title',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Best-effort title generation for the thread owner',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              title: { type: 'string', nullable: true },
              updated: { type: 'boolean' },
            },
          },
          401: unauthorizedResponseSchema,
          404: notFoundResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      try {
        return await chatThreadTitleService.generateTitle(id, tenantId, userId)
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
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

  // Get thread by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Get chat thread by ID with its waiting human turns',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            answer_variants_cursor: { type: 'string' },
            turn_message_id: {
              type: 'string',
              format: 'uuid',
              description: 'A user message of this thread: the answer then carries the stored state of its turn as `turn`',
            },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              visibility: threadVisibilitySchema,
              is_owner: { type: 'boolean' },
              context_type: { type: 'string', nullable: true },
              context_id: { type: 'string', nullable: true },
              detected_entities: { type: 'array' },
              hat_id: { type: 'string', nullable: true },
              current_mode: { type: 'string' },
              ai_settings: { ...CHAT_OVERRIDES_JSON_SCHEMA, nullable: true },
              title: { type: 'string', nullable: true },
              is_archived: { type: 'boolean' },
              last_agent_session_id: { type: 'string', nullable: true },
              last_agent_run_id: { type: 'string', nullable: true },
              agent_status: {
                type: 'string',
                enum: ['idle', 'processing', 'yielding', 'escalated'],
                nullable: true,
              },
              agent_status_updated_at: { type: 'string', nullable: true },
              answer_variants: {
                type: 'object',
                required: ['root', 'items', 'next_cursor'],
                properties: {
                  root: {
                    type: 'object',
                    nullable: true,
                    required: ['thread_id', 'message_id'],
                    properties: {
                      thread_id: { type: 'string' },
                      message_id: { type: 'string' },
                    },
                  },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['root_thread_id', 'root_message_id', 'thread_id', 'message_id'],
                      properties: {
                        root_thread_id: { type: 'string' },
                        root_message_id: { type: 'string' },
                        thread_id: { type: 'string' },
                        message_id: { type: 'string' },
                      },
                    },
                  },
                  next_cursor: { type: 'string', nullable: true },
                },
              },
              waiting_turns: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    user_message_id: { type: 'string' },
                    created_at: { type: 'string', format: 'date-time' },
                  },
                },
              },
              turn: {
                type: 'object',
                nullable: true,
                properties: {
                  user_message_id: { type: 'string' },
                  status: { type: 'string' },
                  final_message_id: { type: 'string', nullable: true },
                },
              },
              can_withdraw_waiting_turn: { type: 'boolean' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: unauthorizedResponseSchema,
          404: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      const thread = await chatService.getThreadById(id, tenantId, userId)

      if (!thread) {
        return reply.status(404).send({
          error: {
            message: 'Thread not found',
            code: 'NOT_FOUND',
          },
        })
      }

      const { answer_variants_cursor: cursor } = answerVariantPageQuery.parse(request.query ?? {})
      const { turn_message_id: turnMessageId } = request.query as { turn_message_id?: string }
      // On a cold open there is no watched message yet. The running turn belongs to
      // its requester, who need not be the owner of a shared conversation.
      const activeRun = !cursor && (thread.agent_status === 'processing' || thread.agent_status === 'yielding')
        ? thread.last_agent_run_id : null
      const [waitingTurns, answerVariants, candidate] = await Promise.all([
        chatTurnLifecycleService.listWaitingHumanTurns(tenantId, id),
        chatService.getThreadAnswerVariants(thread, userId, cursor),
        turnMessageId ? chatTurnLifecycleService.getByUserMessage(tenantId, id, turnMessageId)
          : activeRun ? chatTurnLifecycleService.getByRun(tenantId, activeRun) : undefined,
      ])
      const turn = turnMessageId || (candidate && candidate.thread_id === id &&
        candidate.requested_by_user_id === userId && candidate.active_run_id === activeRun &&
        !candidate.cancel_requested_at && !candidate.final_message_id &&
        (candidate.status === 'running' || candidate.status === 'background')) ? candidate : null
      // Open, first input and the terminal stream refresh all read this same detail.
      // Polls on a running chat already have a consumer building the context.
      if (!cursor && !thread.is_archived && !waitingTurns.length &&
          thread.agent_status !== 'processing' && thread.agent_status !== 'yielding') {
        void withIndependentDatabaseConnectionScope(() =>
          sql`select pg_notify(${CHAT_PREWARM_CHANNEL}, ${[tenantId, userId, id].join('/')})`.execute(getDatabase()))
          .catch(() => request.log.warn('Chat prewarm hint unavailable'))
      }
      const { owner_user_id, ...publicThread } = thread
      const isOwner = owner_user_id === userId
      return {
        ...publicThread,
        is_owner: isOwner,
        answer_variants: answerVariants,
        waiting_turns: waitingTurns,
        can_withdraw_waiting_turn: isOwner || isTenantAdmin(request.user),
        ...(turn ? {
          turn: { user_message_id: turn.user_message_id, status: turn.status, final_message_id: turn.final_message_id },
        } : {}),
      }
    }
  )

  // Update thread
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Update chat thread',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          properties: {
            // Keep the forbidden field visible to Zod when Fastify removes unknown keys.
            visibility: {},
            title: { type: 'string' },
            is_archived: { type: 'boolean' },
            current_mode: {
              type: 'string',
              enum: [...CHAT_THREAD_MODES],
            },
            ai_settings: { ...CHAT_OVERRIDES_JSON_SCHEMA, nullable: true },
            hat_id: { type: 'string', format: 'uuid', nullable: true },
            detected_entities: { type: 'array' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              context_type: { type: 'string', nullable: true },
              context_id: { type: 'string', nullable: true },
              detected_entities: { type: 'array' },
              hat_id: { type: 'string', nullable: true },
              current_mode: { type: 'string' },
              ai_settings: { ...CHAT_OVERRIDES_JSON_SCHEMA, nullable: true },
              title: { type: 'string', nullable: true },
              is_archived: { type: 'boolean' },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: unauthorizedResponseSchema,
          404: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      const data = updateThreadSchema.parse(request.body)
      // A selection the workspace cannot use is refused here, not saved and refused later at send.
      await assertChatModelSelectable(tenantId, userId, data.ai_settings?.model)

      try {
        const thread = await chatService.updateThread(id, tenantId, data, userId)
        return thread
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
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

  fastify.put<{ Body: ChatThreadSharingRequest }>(
    '/:id/sharing',
    {
      // Check the original body before Fastify strips additional properties.
      preValidation: async (request) => {
        request.body = ChatThreadSharingRequestSchema.parse(request.body)
      },
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Set sharing for a chat thread owned by the current user',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        querystring: {
          type: 'object',
          properties: { tenant_id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          required: ['visibility'],
          properties: { visibility: threadVisibilitySchema },
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            required: ['id', 'visibility', 'changed'],
            properties: {
              id: { type: 'string' },
              visibility: threadVisibilitySchema,
              changed: { type: 'boolean' },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: unauthorizedResponseSchema,
          404: notFoundResponseSchema,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)

      const { id } = paramsSchema.parse(request.params)
      return chatService.setThreadSharing(id, tenantId, userId, request.body.visibility)
    }
  )

  // Delete thread
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Delete chat thread (cascade deletes messages)',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          204: {
            type: 'null',
            description: 'Thread deleted successfully',
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: unauthorizedResponseSchema,
          404: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id

      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      try {
        await chatService.deleteThread(id, tenantId, userId)
        return reply.status(204).send()
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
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
