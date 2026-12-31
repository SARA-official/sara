/**
 * Workspace own identity ("Wer wir sind"): the workspace's own brands, domains and addresses.
 *
 * Mounted at /api/workspace/own-identity. Reading is open to every authenticated user of the
 * tenant (addresses are limited to the viewer's own, see OwnIdentityService). Changing a DOMAIN
 * changes what SARA believes for the whole workspace and is limited to workspace admins; an
 * ADDRESS entry is the caller's own and any user may set it. Renaming the workspace is limited to
 * workspace admins and, by the tenant row's database policy, to platform admins among them.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { isPlatformAdmin, isTenantAdmin, requireAuth } from '../middleware/auth'
import { OWN_IDENTITY_LABEL_MAX_LENGTH, ownIdentityService } from '../services/OwnIdentityService'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
import { OperationError, ValidationError } from '../utils/errors'

const readSchema = z.object({
  refresh: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((value) => value === true || value === 'true')
    .optional(),
})
const nameSchema = z.object({ name: z.string().max(1000) })
const entrySchema = z.object({
  kind: z.enum(['domain', 'address']),
  value: z.string().trim().min(3).max(320),
  // One existing store: own; not_own; exact-address test_sender; derived = undo.
  state: z.enum(['own', 'not_own', 'test_sender', 'derived']),
  label: z.string().trim().max(OWN_IDENTITY_LABEL_MAX_LENGTH).nullable().optional(),
})

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: { message: error.issues[0]?.message ?? 'Invalid request', code: 'VALIDATION_ERROR' },
    })
  }
  if (error instanceof ValidationError) {
    return reply
      .status(400)
      .send({ error: { message: error.message, code: 'VALIDATION_ERROR' } })
  }
  if (error instanceof OperationError) {
    return reply.status(error.statusCode).send({
      error: { message: error.message, code: error.code, ...(error.params ?? {}) },
    })
  }
  if (error instanceof TenantSettingMutationError) {
    return reply.status(409).send({ error: { message: error.message, code: error.code } })
  }
  throw error
}

/**
 * What the caller may change. Renaming writes `tenant.name`, and the tenant row's UPDATE policy in
 * the database admits platform admins only; the flag says so up front instead of offering a field
 * that the database then refuses.
 */
function permissions(request: FastifyRequest) {
  const admin = isTenantAdmin(request.user)
  return {
    can_manage_domains: admin,
    can_rename_workspace: admin && (isPlatformAdmin(request.user) || request.isPlatformAdmin === true),
  }
}

export async function ownIdentityRoutes(fastify: FastifyInstance) {
  fastify.get('/', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const query = readSchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      const identity = await ownIdentityService.getOwnIdentity(tenantId, {
        viewerUserId: request.user?.id ?? null,
        refresh: query.refresh,
      })
      return { ...identity, ...permissions(request) }
    } catch (error) {
      return sendError(reply, error)
    }
  })

  fastify.post('/entries', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const body = entrySchema.parse(request.body ?? {})
      const tenantId = request.tenantId
      const userId = request.user?.id ?? null
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      if (body.kind === 'domain' && !isTenantAdmin(request.user)) {
        return reply.status(403).send({
          error: {
            message: 'Only a workspace admin can change the own domains',
            code: 'OWN_IDENTITY_ADMIN_REQUIRED',
          },
        })
      }
      const identity = await ownIdentityService.setEntry({
        tenantId,
        userId,
        kind: body.kind,
        value: body.value,
        state: body.state,
        label: body.label ?? null,
      })
      return { ...identity, ...permissions(request) }
    } catch (error) {
      return sendError(reply, error)
    }
  })

  // Rename the workspace. Workspace admins only; see `permissions` for the database-side limit.
  fastify.post('/name', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const body = nameSchema.parse(request.body ?? {})
      const tenantId = request.tenantId
      const userId = request.user?.id ?? null
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      if (!isTenantAdmin(request.user)) {
        return reply.status(403).send({
          error: {
            message: 'Only a workspace admin can rename the workspace',
            code: 'OWN_IDENTITY_ADMIN_REQUIRED',
          },
        })
      }
      await ownIdentityService.renameWorkspace({ tenantId, name: body.name })
      const identity = await ownIdentityService.getOwnIdentity(tenantId, { viewerUserId: userId })
      return { ...identity, ...permissions(request) }
    } catch (error) {
      return sendError(reply, error)
    }
  })
}
