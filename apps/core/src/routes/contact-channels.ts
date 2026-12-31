import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  ContactsChannelEndSchema,
  ContactsChannelReadSchema,
  ContactsChannelUpdateSchema,
  ContactsChannelWriteSchema,
  ContactsPostalAddressUpdateSchema,
  ContactsPostalAddressWriteSchema,
} from '@sara/contracts/src/contacts/channels'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { canWriteContacts } from '../services/contacts/identity/access'
import { contactChannelService } from '../services/contacts/channels/service'
import { ChannelWriteError } from '../services/contacts/channels/errors'
import { OperationError } from '../utils/errors'
import {
  contactChannelWriter,
  type ChannelWriteContext,
} from '../services/contacts/channels/writer'

const paramsSchema = z.strictObject({ id: z.string().uuid() })
const channelParams = z.strictObject({ id: z.string().uuid(), channelId: z.string().uuid() })
const addressParams = z.strictObject({ id: z.string().uuid(), addressId: z.string().uuid() })
const undoQuery = z.object({ expected_version: z.coerce.number().int().positive() })
const sourceParams = paramsSchema.extend({ linkId: z.string().uuid() })
const sourceEvidence = z.strictObject({
  quote: z.string().trim().min(1).max(2000),
  ref: z.string().trim().min(1).max(1000).optional(),
  version: z.string().trim().min(1).max(500).optional(),
})
const sourceChange = z.strictObject({
  confirmed: z.literal(true),
  expected_version: z.number().int().positive(),
  expected_link_version: z.number().int().positive(),
  evidence: sourceEvidence,
})
const sourceCreate = sourceChange.omit({ expected_link_version: true }).extend({
  source: z.strictObject({
    kind: z.enum(['external_contact', 'uconnector_record']),
    id: z.string().uuid(),
  }),
})
const sourcePage = z.strictObject({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

type Issues = ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>

function sendInvalid(reply: FastifyReply, issues: Issues) {
  return reply.status(400).send({
    error: { code: 'invalid_request', message: 'Validation failed' },
    details: issues.map((issue) => ({
      field: issue.path.map(String).join('.'),
      message: issue.message,
    })),
  })
}

/**
 * Tenant and actor come from the authenticated request only; a role that only reads is refused
 * before anything is read (`canWriteContacts`, the rule the detail read reports).
 */
function writer(request: FastifyRequest): ChannelWriteContext {
  const tenantId = request.tenantId
  const principalId = request.user?.id
  if (!tenantId || !principalId) throw new ChannelWriteError('unauthorized', 'Unauthorized')
  if (!canWriteContacts(request))
    throw new ChannelWriteError('forbidden', 'Your role can read this contact but not change it')
  return { tenantId, principalId, actor: getRequestActorContext(request) }
}

/** Every channel write answers failures as `{ error: { code, message, … } }`. */
async function channelWrite(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  parse: () => { success: true; run: (ctx: ChannelWriteContext) => Promise<unknown> } | Issues
) {
  try {
    const ctx = writer(request)
    const parsed = parse()
    if (!('success' in parsed)) return sendInvalid(reply, parsed)
    return reply.status(status).send(await parsed.run(ctx))
  } catch (error) {
    if (error instanceof OperationError && error.statusCode >= 400 && error.statusCode < 500)
      return reply
        .status(error.statusCode)
        .send({ error: { code: error.code, message: error.message } })
    if (!(error instanceof ChannelWriteError)) throw error
    return reply.status(error.status).send(error.body())
  }
}

function parsed<T>(
  result: { success: true; data: T } | { success: false; error: { issues: Issues } },
  run: (data: T, ctx: ChannelWriteContext) => Promise<unknown>
) {
  if (!result.success) return result.error.issues
  return { success: true as const, run: (ctx: ChannelWriteContext) => run(result.data, ctx) }
}

const errorResponses = { tags: ['contacts'] }

/** Registered beside contactRoutes in server.ts (prefix ''). */
export async function contactChannelRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/contacts/:id/source-links',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      const params = paramsSchema.safeParse(request.params)
      const query = sourcePage.safeParse(request.query)
      if (!params.success || !query.success) return reply.code(400).send({ error: 'invalid_query' })
      try {
        return {
          ...(await contactChannelService.readSourceLinks(
            request.tenantId,
            request.user.id,
            params.data.id,
            query.data.cursor,
            query.data.limit
          )),
          can_write: canWriteContacts(request),
        }
      } catch (error) {
        if (error instanceof ChannelWriteError) return reply.code(error.status).send(error.body())
        throw error
      }
    }
  )
  fastify.post(
    '/api/contacts/:id/source-links',
    { preHandler: [requireAuth] },
    async (request, reply) =>
      channelWrite(request, reply, 200, () =>
        parsed(
          z
            .strictObject({ params: paramsSchema, body: sourceCreate })
            .safeParse({ params: request.params, body: request.body }),
          (data, ctx) =>
            contactChannelService.changeSourceLink(ctx, data.params.id, {
              ...data.body,
              action: 'link',
            })
        )
      )
  )
  for (const action of ['unlink', 'restore'] as const)
    fastify.post(
      `/api/contacts/:id/source-links/:linkId/${action}`,
      { preHandler: [requireAuth] },
      async (request, reply) =>
        channelWrite(request, reply, 200, () =>
          parsed(
            z
              .strictObject({ params: sourceParams, body: sourceChange })
              .safeParse({ params: request.params, body: request.body }),
            (data, ctx) =>
              contactChannelService.changeSourceLink(ctx, data.params.id, {
                ...data.body,
                linkId: data.params.linkId,
                action,
              })
          )
        )
    )
  fastify.post(
    '/api/contacts/:id/source-links/:linkId/undo',
    { preHandler: [requireAuth] },
    async (request, reply) =>
      channelWrite(request, reply, 200, () => {
        if (request.body !== undefined && request.body !== null)
          return [{ path: ['body'], message: 'Undo takes no replacement values' }]
        return parsed(
          z
            .strictObject({
              params: sourceParams,
              query: z.strictObject({ history_id: z.string().uuid() }),
            })
            .safeParse({ params: request.params, query: request.query }),
          (data, ctx) =>
            contactChannelService.undoSourceLink(
              ctx,
              data.params.id,
              data.params.linkId,
              data.query.history_id
            )
        )
      })
  )
  fastify.get(
    '/api/contacts/:id/channels',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary:
          'Read canonical and legacy-bridge contact channels, with what the principal may do',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const principalId = request.user?.id
      if (!tenantId || !principalId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = paramsSchema.parse(request.params)
      return ContactsChannelReadSchema.parse(
        await contactChannelService.read(tenantId, id, principalId, {
          canWrite: canWriteContacts(request),
        })
      )
    }
  )

  fastify.post(
    '/api/contacts/:id/channels',
    {
      preHandler: [requireAuth],
      schema: { ...errorResponses, summary: 'Add one channel (email, phone, link or profile)' },
    },
    (request, reply) =>
      channelWrite(request, reply, 201, () => {
        const params = paramsSchema.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(ContactsChannelWriteSchema.safeParse(request.body), (input, ctx) =>
          contactChannelWriter.addChannel(ctx, params.data.id, input)
        )
      })
  )

  fastify.patch(
    '/api/contacts/:id/channels/:channelId',
    {
      preHandler: [requireAuth],
      schema: {
        ...errorResponses,
        summary: 'Change a channel: label, verification, or make it the primary of its type',
      },
    },
    (request, reply) =>
      channelWrite(request, reply, 200, () => {
        const params = channelParams.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(ContactsChannelUpdateSchema.safeParse(request.body), (input, ctx) =>
          contactChannelWriter.updateChannel(ctx, params.data.id, params.data.channelId, input)
        )
      })
  )

  fastify.post(
    '/api/contacts/:id/channels/:channelId/end',
    {
      preHandler: [requireAuth],
      schema: { ...errorResponses, summary: 'End a channel; it stays as history' },
    },
    (request, reply) =>
      channelWrite(request, reply, 200, () => {
        const params = channelParams.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(ContactsChannelEndSchema.safeParse(request.body), (input, ctx) =>
          contactChannelWriter.endChannel(
            ctx,
            params.data.id,
            params.data.channelId,
            input.expected_version
          )
        )
      })
  )

  fastify.delete(
    '/api/contacts/:id/channels/:channelId',
    {
      preHandler: [requireAuth],
      schema: {
        ...errorResponses,
        summary: 'Remove a channel that was added by hand by mistake (`?expected_version=`)',
      },
    },
    (request, reply) =>
      channelWrite(request, reply, 200, () => {
        const params = channelParams.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(undoQuery.safeParse(request.query), (input, ctx) =>
          contactChannelWriter.undoChannel(
            ctx,
            params.data.id,
            params.data.channelId,
            input.expected_version
          )
        )
      })
  )

  fastify.post(
    '/api/contacts/:id/postal-addresses',
    {
      preHandler: [requireAuth],
      schema: { ...errorResponses, summary: 'Add one postal address' },
    },
    (request, reply) =>
      channelWrite(request, reply, 201, () => {
        const params = paramsSchema.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(ContactsPostalAddressWriteSchema.safeParse(request.body), (input, ctx) =>
          contactChannelWriter.addAddress(ctx, params.data.id, input)
        )
      })
  )

  fastify.patch(
    '/api/contacts/:id/postal-addresses/:addressId',
    {
      preHandler: [requireAuth],
      schema: {
        ...errorResponses,
        summary: 'Change a postal address; a corrected text ends the old row and adds a new one',
      },
    },
    (request, reply) =>
      channelWrite(request, reply, 200, () => {
        const params = addressParams.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(ContactsPostalAddressUpdateSchema.safeParse(request.body), (input, ctx) =>
          contactChannelWriter.updateAddress(ctx, params.data.id, params.data.addressId, input)
        )
      })
  )

  fastify.post(
    '/api/contacts/:id/postal-addresses/:addressId/end',
    {
      preHandler: [requireAuth],
      schema: { ...errorResponses, summary: 'End a postal address; it stays as history' },
    },
    (request, reply) =>
      channelWrite(request, reply, 200, () => {
        const params = addressParams.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(ContactsChannelEndSchema.safeParse(request.body), (input, ctx) =>
          contactChannelWriter.endAddress(
            ctx,
            params.data.id,
            params.data.addressId,
            input.expected_version
          )
        )
      })
  )

  fastify.delete(
    '/api/contacts/:id/postal-addresses/:addressId',
    {
      preHandler: [requireAuth],
      schema: {
        ...errorResponses,
        summary: 'Remove a postal address that was added by hand by mistake (`?expected_version=`)',
      },
    },
    (request, reply) =>
      channelWrite(request, reply, 200, () => {
        const params = addressParams.safeParse(request.params)
        if (!params.success) return params.error.issues
        return parsed(undoQuery.safeParse(request.query), (input, ctx) =>
          contactChannelWriter.undoAddress(
            ctx,
            params.data.id,
            params.data.addressId,
            input.expected_version
          )
        )
      })
  )
}
