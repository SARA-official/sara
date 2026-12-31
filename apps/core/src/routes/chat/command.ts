import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth'
import { getRequestActorContext } from '../../middleware/request-context'
import { coreEngine } from '../../coreengine'
import { coreCommandEnvelopeSchema } from '../../coreengine/commandEnvelope'
import { OperationError } from '../../utils/errors'
import { env } from '../../config/env'
import { resolveInjectedTools } from '../../middleware/resolveTools'
import { chatService } from '../../services/ChatService'
import { buildChatSourceCommand } from '../../services/chat/ChatSourceAdapterService'
import {
  extractEmailSubjectFromCoreResult,
  persistThreadAnchors,
} from '../../services/chat/ThreadAnchorService'
import { resolveChatUserSenderClass } from './messages'
import { registerChatErrorContract } from './threadSchemas'

const commandRequestSchema = z.object({
  tenant_id: z.string().uuid().optional(),
  source: z.enum(['chat', 'ui', 'automation', 'agent']).optional(),
  principal_type: z.enum(['human', 'agent', 'system']).optional(),
  principal_id: z.string().uuid().optional(),
  thread_id: z.string().uuid().optional(),
  active_hat_id: z.string().uuid().nullable().optional(),
  message_text: z.string().nullable().optional(),
  raw_intent: z.unknown().optional(),
  command: coreCommandEnvelopeSchema.optional(),
  tool_schema_hash: z.string().min(1).optional(),
  idempotency_key: z.string().min(1).optional(),
})

export async function chatCommandRoutes(fastify: FastifyInstance) {
  registerChatErrorContract(fastify)
  fastify.post(
    '/api/chat/command',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Execute a deterministic CoreEngine command',
      },
    },
    async (request, reply) => {
      if (!env.CHAT_COMMAND_ENABLED) {
        return reply.status(503).send({
          error: {
            message: 'Chat command endpoint is disabled by feature flag',
            code: 'FEATURE_DISABLED',
          },
        })
      }

      const body = commandRequestSchema.parse(request.body)
      const routeHeader = request.headers['x-client-route']
      const uiIntentHeader = request.headers['x-ui-intent']
      const selectedEntityHeader = request.headers['x-selected-entity']
      const lastSystemActionHeader = request.headers['x-last-system-action-type']
      const clientRoute =
        typeof routeHeader === 'string'
          ? routeHeader
          : Array.isArray(routeHeader)
            ? routeHeader[0]
            : undefined
      const uiIntent =
        typeof uiIntentHeader === 'string'
          ? uiIntentHeader
          : Array.isArray(uiIntentHeader)
            ? uiIntentHeader[0]
            : undefined
      const lastSystemActionType =
        typeof lastSystemActionHeader === 'string'
          ? lastSystemActionHeader
          : Array.isArray(lastSystemActionHeader)
            ? lastSystemActionHeader[0]
            : undefined
      let selectedEntity: Record<string, unknown> | null = null
      if (typeof selectedEntityHeader === 'string') {
        try {
          const parsed = JSON.parse(selectedEntityHeader)
          if (parsed && typeof parsed === 'object') {
            selectedEntity = parsed as Record<string, unknown>
          }
        } catch {
          selectedEntity = null
        }
      }
      const tenantId = request.tenantId
      const userId = request.user?.id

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

      try {
        if (env.STRICT_COMMAND_SCHEMA && !body.command && typeof body.raw_intent === 'undefined') {
          return reply.status(400).send({
            error: {
              message:
                'command (tool_call) or raw_intent is required when STRICT_COMMAND_SCHEMA is enabled',
              code: 'STRICT_COMMAND_SCHEMA_REQUIRED',
            },
          })
        }

        if (
          (body.principal_type && !body.principal_id) ||
          (!body.principal_type && body.principal_id)
        ) {
          return reply.status(400).send({
            error: {
              message: 'principal_type and principal_id must be provided together',
              code: 'VALIDATION_ERROR',
            },
          })
        }

        const principalType = body.principal_type || 'human'
        const principalId = body.principal_id || userId

        if (principalType === 'human' && principalId !== userId) {
          return reply.status(403).send({
            error: {
              message: 'human principal_id must match authenticated user',
              code: 'FORBIDDEN',
            },
          })
        }

        const thread = body.thread_id
          ? await chatService.getThreadById(body.thread_id, tenantId, userId)
          : null
        if (body.thread_id && !thread) {
          throw new OperationError('Thread not found', 'NOT_FOUND', 404)
        }

        const actorContext = getRequestActorContext(request, 'api')

        const routingQuery =
          body.message_text?.trim() ||
          (body.raw_intent ? JSON.stringify(body.raw_intent) : 'command_execution')
        await resolveInjectedTools({
          request_id: actorContext.traceId,
          tenant_id: tenantId,
          principal_type: principalType,
          principal_id: principalId,
          hat_id: body.active_hat_id ?? null,
          mode: 'command',
          source: body.source || 'chat',
          user_query: routingQuery,
          route: clientRoute,
          ui_intent: uiIntent,
          selected_entity: selectedEntity,
          last_system_action_type: lastSystemActionType ?? null,
        }).catch((error) => {
          fastify.log.warn({ error }, 'Command tool resolver failed; continuing with CoreEngine')
        })

        const chatBundle = buildChatSourceCommand({
          tenantId,
          principalType,
          principalId,
          threadId: body.thread_id ?? null,
          activeHatId: body.active_hat_id ?? null,
          messageText: body.message_text ?? null,
          rawIntent: body.raw_intent,
          commandEnvelope: body.command,
          toolSchemaHash:
            body.tool_schema_hash ??
            (body.command && body.command.type === 'tool_call'
              ? (body.command.tool_schema_hash ?? null)
              : null),
          idempotencyKey: body.idempotency_key,
          source: body.source || 'chat',
          traceId: actorContext.traceId,
          actorContext,
        })
        const intent = body.command?.type === 'tool_call' ? body.command.intent : undefined
        const chatUserSenderClass = principalType === 'human' &&
          intent?.intent === 'chat.message.create' && intent.payload.role === 'user'
          ? await resolveChatUserSenderClass(request, tenantId, userId)
          : undefined
        const result = await coreEngine.execute(chatBundle.command, {
          ...chatBundle.requestContext,
          chatUserSenderClass,
          // Only CoreEngine parses raw commands. Classify their authenticated sender
          // when that parse actually produces a user message.
          resolveRawChatSender: principalType === 'human' && !body.command
            ? () => resolveChatUserSenderClass(request, tenantId, userId)
            : undefined,
        })

        if (thread?.owner_user_id === userId) {
          await persistThreadAnchors({
            tenantId,
            chatThreadId: thread.id,
            userId,
            anchors: result.anchors,
            emailSubject: extractEmailSubjectFromCoreResult(result),
          }).catch(() => undefined)
        }

        return reply.send(result)
      } catch (error) {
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
}
