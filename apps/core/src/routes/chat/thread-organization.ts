/**
 * Chat thread organization routes (SPEC §2 window sidebar, lane U2): per-reader pins, per-member
 * folders, and the DAM "files from chats" count. Registered under the existing
 * '/api/chat/threads' prefix in server.ts, next to threadRoutes.
 *
 * Absent-tables tolerance: GET /organization answers 200 {supported:false,...} while the
 * migration train has not applied V20261010082913__chat_thread_pins_and_folders.sql; writes answer
 * 409 {code:'chat_organization_unavailable'} so the sidebar can hide its PINNED/FOLDERS controls
 * instead of showing dead buttons.
 *
 * Access gates answer with their own typed error and a plain German sentence, in the same envelope:
 * a conversation the reader cannot see is 404 chat_thread_not_visible (404 rather than 403 so the
 * answer does not leak whether the conversation exists), a folder that is not the reader's own —
 * including the delete/transfer race the composite foreign key catches — is 403
 * chat_folder_not_owned, and a restore past the 30-day window is 409
 * chat_folder_restore_window_expired.
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth'
import {
  ChatFolderNotOwnedError,
  ChatFolderRestoreWindowExpiredError,
  ChatOrganizationUnavailableError,
  ChatThreadNotVisibleError,
  chatThreadOrganizationService,
} from '../../services/ChatThreadOrganizationService'
import { CHAT_API_ERROR_SCHEMA } from './threadSchemas'

const folderSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    position: { type: 'number' },
    deleted_at: { type: 'string', nullable: true },
  },
}

const createFolderSchema = z.object({
  name: z.string().trim().min(1).max(120),
})

const patchFolderSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  position: z.number().int().positive().optional(),
})

const reorderSchema = z.object({
  order: z.array(z.string().uuid('Invalid folder ID format')).max(200),
})

const readerStateSchema = z.object({
  pinned: z.boolean().optional(),
  folder_id: z.string().uuid('Invalid folder ID format').nullable().optional(),
})

const folderParamsSchema = z.object({
  folderId: z.string().uuid('Invalid folder ID format'),
})

const threadParamsSchema = z.object({
  threadId: z.string().uuid('Invalid thread ID format'),
})

function organizationUnavailable(reply: any): void {
  reply.status(409).send({
    error: {
      message: 'Chat thread organization tables are not applied on this database yet',
      code: 'chat_organization_unavailable',
      retryable: false,
    },
  })
}

/**
 * One typed organization error as the chat error envelope: the service owns the code and the
 * sentence the reader sees, the route owns only the status.
 */
function organizationRefusal(
  reply: any,
  status: number,
  error: { code: string; message: string }
): void {
  reply.status(status).send({
    error: { message: error.message, code: error.code, retryable: false },
  })
}

export async function threadOrganizationRoutes(fastify: FastifyInstance) {
  // The reader's whole organization state: pins, folders, placements and the chat-uploads count.
  fastify.get(
    '/organization',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Per-reader pin/folder state for the chat sidebar (tolerates absent tables)',
        response: {
          200: {
            type: 'object',
            properties: {
              supported: { type: 'boolean' },
              pins: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    thread_id: { type: 'string' },
                    pinned_at: { type: 'string' },
                  },
                },
              },
              folders: { type: 'array', items: folderSchema },
              placements: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    thread_id: { type: 'string' },
                    folder_id: { type: 'string' },
                  },
                },
              },
              files_from_chats: {
                type: 'object',
                nullable: true,
                properties: {
                  folder_id: { type: 'string' },
                  count: { type: 'number' },
                },
              },
            },
          },
          401: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      return chatThreadOrganizationService.getOrganization(tenantId, userId)
    }
  )

  fastify.post(
    '/folders',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: 'Create a chat folder for the calling member',
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 120 } },
        },
        response: {
          201: folderSchema,
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { name } = createFolderSchema.parse(request.body)
      try {
        const folder = await chatThreadOrganizationService.createFolder(tenantId, userId, name)
        return reply.status(201).send(folder)
      } catch (error) {
        if (error instanceof ChatOrganizationUnavailableError) {
          return organizationUnavailable(reply)
        }
        throw error
      }
    }
  )

  // Registered before '/folders/:folderId' so "reorder" is never parsed as a folder id.
  fastify.patch(
    '/folders/reorder',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: "Reorder the calling member's chat folders (positions 1..n in given order)",
        body: {
          type: 'object',
          required: ['order'],
          properties: { order: { type: 'array', items: { type: 'string', format: 'uuid' } } },
        },
        response: {
          200: { type: 'object', properties: { folders: { type: 'array', items: folderSchema } } },
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { order } = reorderSchema.parse(request.body)
      try {
        const folders = await chatThreadOrganizationService.reorderFolders(tenantId, userId, order)
        return { folders }
      } catch (error) {
        if (error instanceof ChatOrganizationUnavailableError) {
          return organizationUnavailable(reply)
        }
        throw error
      }
    }
  )

  fastify.patch(
    '/folders/:folderId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description: "Rename or reposition one of the calling member's chat folders",
        params: {
          type: 'object',
          required: ['folderId'],
          properties: { folderId: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            position: { type: 'number', minimum: 1 },
          },
        },
        response: {
          200: folderSchema,
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { folderId } = folderParamsSchema.parse(request.params)
      const patch = patchFolderSchema.parse(request.body)
      try {
        const folder =
          patch.name !== undefined
            ? await chatThreadOrganizationService.renameFolder(
                tenantId,
                userId,
                folderId,
                patch.name
              )
            : patch.position !== undefined
              ? await chatThreadOrganizationService.setFolderPosition(
                  tenantId,
                  userId,
                  folderId,
                  patch.position
                )
              : null
        if (!folder) {
          return reply.status(404).send({
            error: { message: 'Folder not found', code: 'NOT_FOUND', retryable: false },
          })
        }
        return folder
      } catch (error) {
        if (error instanceof ChatOrganizationUnavailableError) {
          return organizationUnavailable(reply)
        }
        throw error
      }
    }
  )

  fastify.delete(
    '/folders/:folderId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description:
          'Soft-delete a chat folder; its conversations leave the folder view until restore (their placements are kept, not cleared)',
        params: {
          type: 'object',
          required: ['folderId'],
          properties: { folderId: { type: 'string', format: 'uuid' } },
        },
        response: {
          200: {
            type: 'object',
            properties: { id: { type: 'string' }, deleted_at: { type: 'string' } },
          },
          401: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { folderId } = folderParamsSchema.parse(request.params)
      try {
        const deleted = await chatThreadOrganizationService.softDeleteFolder(
          tenantId,
          userId,
          folderId
        )
        if (!deleted) {
          return reply.status(404).send({
            error: { message: 'Folder not found', code: 'NOT_FOUND', retryable: false },
          })
        }
        return deleted
      } catch (error) {
        if (error instanceof ChatOrganizationUnavailableError) {
          return organizationUnavailable(reply)
        }
        throw error
      }
    }
  )

  fastify.post(
    '/folders/:folderId/restore',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description:
          'Undo a folder soft delete inside the 30-day window; past it the answer is 409 chat_folder_restore_window_expired',
        params: {
          type: 'object',
          required: ['folderId'],
          properties: { folderId: { type: 'string', format: 'uuid' } },
        },
        response: {
          200: folderSchema,
          401: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { folderId } = folderParamsSchema.parse(request.params)
      try {
        const folder = await chatThreadOrganizationService.restoreFolder(tenantId, userId, folderId)
        if (!folder) {
          return reply.status(404).send({
            error: { message: 'Folder not found', code: 'NOT_FOUND', retryable: false },
          })
        }
        return folder
      } catch (error) {
        if (error instanceof ChatOrganizationUnavailableError) {
          return organizationUnavailable(reply)
        }
        if (error instanceof ChatFolderRestoreWindowExpiredError) {
          return organizationRefusal(reply, 409, error)
        }
        throw error
      }
    }
  )

  fastify.put(
    '/:threadId/reader-state',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['chat'],
        description:
          'Pin/unpin a conversation and/or move it into or out of a folder, per reader; 404 when the reader cannot see the conversation, 403 when the folder is not the reader’s own',
        params: {
          type: 'object',
          required: ['threadId'],
          properties: { threadId: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          properties: {
            pinned: { type: 'boolean' },
            folder_id: { type: 'string', format: 'uuid', nullable: true },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              thread_id: { type: 'string' },
              pinned_at: { type: 'string', nullable: true },
              folder_id: { type: 'string', nullable: true },
            },
          },
          400: CHAT_API_ERROR_SCHEMA,
          401: CHAT_API_ERROR_SCHEMA,
          403: CHAT_API_ERROR_SCHEMA,
          404: CHAT_API_ERROR_SCHEMA,
          409: CHAT_API_ERROR_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { threadId } = threadParamsSchema.parse(request.params)
      const patch = readerStateSchema.parse(request.body)
      try {
        return await chatThreadOrganizationService.setReaderState(tenantId, userId, threadId, patch)
      } catch (error) {
        if (error instanceof ChatOrganizationUnavailableError) {
          return organizationUnavailable(reply)
        }
        if (error instanceof ChatThreadNotVisibleError) {
          return organizationRefusal(reply, 404, error)
        }
        if (error instanceof ChatFolderNotOwnedError) {
          return organizationRefusal(reply, 403, error)
        }
        throw error
      }
    }
  )
}
