import { heartbeatEmailScope, listCommunicationThreadEmailsPage, countCommunicationEmails } from '../db/repositories/emailMessage'
import {
  listReaderCohorts,
  listReaderGraphEdges,
  listReaderGroupThreads,
  listReaderThreadParticipants,
  listReaderThreads,
  listReaderWorkstreams,
  readReaderCommunicationCounts,
  readReaderThread,
  resolveCommunicationReader,
} from '../db/repositories/communicationRead'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { isTenantAdmin, requireAuth } from '../middleware/auth'
import { communicationRebuildJobService } from '../services/CommunicationRebuildJobService'

function isMissingRelationError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  const lowered = message.toLowerCase()
  return (
    lowered.includes('does not exist') || lowered.includes('relation') || lowered.includes('column')
  )
}

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  thread_kind: z.enum(['single_message', 'multi_message']).optional(),
})
const idParamsSchema = z.object({ id: z.string().uuid() })

const rebuildBodySchema = z.object({
  limit: z.coerce.number().int().min(1).max(10000).optional(),
})
const rebuildJobParamsSchema = z.object({ id: z.string().uuid() })

type CommunicationOverviewPayload = {
  initialized: boolean
  total_emails: number
  threads: number
  single_message_threads: number
  multi_message_threads: number
  participants: number
  unique_participant_emails: number
  graph_edges: number
  cohorts: number
  workstreams: number
  warning: string | null
}

const COMMUNICATION_OVERVIEW_CACHE_TTL_MS = 30_000
const communicationOverviewCache = new Map<
  string,
  {
    expiresAt: number
    payload?: CommunicationOverviewPayload
    inflight?: Promise<CommunicationOverviewPayload>
  }
>()

/** The one right behind every read of this family: the mailboxes the signed-in member may read. */
async function requestReader(request: FastifyRequest) {
  const tenantId = request.tenantId ?? request.user?.tenant_id
  const userId = request.user?.id
  if (!tenantId || !userId) return null
  const db = getDatabase()
  return { db, reader: await resolveCommunicationReader(db, { tenantId, userId }) }
}

export async function communicationRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/communication/threads',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'List canonical email threads with participant and lifecycle detail',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query || {})
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access

      return {
        items: await listReaderThreads(db, reader, {
          limit: query.limit ?? 100,
          threadKind: query.thread_kind,
        }),
      }
    }
  )

  fastify.get(
    '/api/communication/threads/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'Get one canonical thread with participants',
      },
    },
    async (request, reply) => {
      const params = idParamsSchema.parse(request.params)
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access

      const thread = await readReaderThread(db, reader, params.id)
      if (!thread) return reply.status(404).send({ error: 'Thread not found' })

      const participants = await listReaderThreadParticipants(db, reader, params.id)
      const { rows: messages, next } = await listCommunicationThreadEmailsPage(
        heartbeatEmailScope(reader.tenantId, db),
        reader,
        params.id,
        (request.query as { after?: string }).after
      )

      return { thread, participants, messages, next }
    }
  )

  fastify.get(
    '/api/communication/cohorts',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'List communication cohorts',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query || {})
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access

      return { items: await listReaderCohorts(db, reader, { limit: query.limit ?? 100 }) }
    }
  )

  fastify.get(
    '/api/communication/cohorts/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'Get one communication cohort',
      },
    },
    async (request, reply) => {
      const params = idParamsSchema.parse(request.params)
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access

      const [item] = await listReaderCohorts(db, reader, { id: params.id, limit: 1 })
      if (!item) return reply.status(404).send({ error: 'Cohort not found' })

      return { item, threads: await listReaderGroupThreads(db, reader, item.thread_ids) }
    }
  )

  fastify.get(
    '/api/communication/workstreams',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'List communication workstreams',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query || {})
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access

      return { items: await listReaderWorkstreams(db, reader, { limit: query.limit ?? 100 }) }
    }
  )

  fastify.get(
    '/api/communication/workstreams/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'Get one communication workstream',
      },
    },
    async (request, reply) => {
      const params = idParamsSchema.parse(request.params)
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access

      const [item] = await listReaderWorkstreams(db, reader, { id: params.id, limit: 1 })
      if (!item) return reply.status(404).send({ error: 'Workstream not found' })

      return { item, threads: await listReaderGroupThreads(db, reader, item.thread_ids) }
    }
  )

  fastify.get(
    '/api/communication/graph',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'List participant graph edges',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query || {})
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access

      return { items: await listReaderGraphEdges(db, reader, query.limit ?? 100) }
    }
  )

  fastify.get(
    '/api/communication/overview',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'Get high-level communication intelligence counts',
      },
    },
    async (request, reply) => {
      const access = await requestReader(request)
      if (!access) return reply.status(401).send({ error: 'Unauthorized' })
      const { db, reader } = access
      const cacheKey = `${reader.tenantId}:${reader.userId}`
      const cached = communicationOverviewCache.get(cacheKey)
      const now = Date.now()
      if (cached?.payload && cached.expiresAt > now) {
        return cached.payload
      }
      if (cached?.inflight) {
        return cached.inflight
      }

      const buildOverview = async (): Promise<CommunicationOverviewPayload> => {
        const totalEmails = await countCommunicationEmails(
          heartbeatEmailScope(reader.tenantId, db),
          reader
        )
        return {
          initialized: true,
          total_emails: Number(totalEmails?.count || 0),
          ...(await readReaderCommunicationCounts(db, reader)),
          warning: null,
        }
      }

      const inflight = buildOverview()
      communicationOverviewCache.set(cacheKey, { expiresAt: 0, inflight })

      try {
        const payload = await inflight
        communicationOverviewCache.set(cacheKey, {
          expiresAt: Date.now() + COMMUNICATION_OVERVIEW_CACHE_TTL_MS,
          payload,
        })
        return payload
      } catch (error) {
        if (communicationOverviewCache.get(cacheKey)?.inflight === inflight) {
          communicationOverviewCache.delete(cacheKey)
        }
        if (isMissingRelationError(error)) {
          request.log.warn(
            { err: error },
            'Communication overview not initialized in active database'
          )
          return {
            initialized: false,
            total_emails: 0,
            threads: 0,
            single_message_threads: 0,
            multi_message_threads: 0,
            participants: 0,
            unique_participant_emails: 0,
            graph_edges: 0,
            cohorts: 0,
            workstreams: 0,
            warning:
              'Communication intelligence schema is not initialized in the active database yet.',
          }
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/communication/rebuild',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary:
          'Rebuild thread participants, summaries, cohorts, and workstreams for existing tenant threads',
      },
    },
    async (request, reply) => {
      const body = rebuildBodySchema.parse(request.body || {})
      const tenantId = request.tenantId ?? request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const job = await communicationRebuildJobService.enqueueJob({
        tenantId,
        userId: request.user!.id,
        limit: body.limit ?? 10000,
      })

      return {
        success: true,
        tenant_id: tenantId,
        job,
      }
    }
  )

  fastify.get(
    '/api/communication/rebuild/jobs',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'List communication rebuild jobs',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query || {})
      const tenantId = request.tenantId ?? request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const items = await communicationRebuildJobService.listJobs({
        tenantId,
        userId,
        limit: query.limit ?? 20,
      })

      return { items }
    }
  )

  fastify.get(
    '/api/communication/rebuild/jobs/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'Get one communication rebuild job',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query || {})
      const params = rebuildJobParamsSchema.parse(request.params)
      const tenantId = request.tenantId ?? request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const item = await communicationRebuildJobService.getJob({
        tenantId,
        userId,
        jobId: params.id,
      })

      if (!item) return reply.status(404).send({ error: 'Communication rebuild job not found' })
      return { item }
    }
  )

  fastify.post(
    '/api/communication/rebuild/jobs/:id/resume',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'Resume a failed communication rebuild job from its stored checkpoint',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query || {})
      const params = rebuildJobParamsSchema.parse(request.params)
      const tenantId = request.tenantId ?? request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      try {
        const job = await communicationRebuildJobService.resumeJob({
          tenantId,
          userId,
          jobId: params.id,
        })
        return { success: true, tenant_id: tenantId, job }
      } catch (error) {
        return reply.status(400).send({
          error:
            error instanceof Error ? error.message : 'Failed to resume communication rebuild job',
        })
      }
    }
  )

  fastify.post(
    '/api/communication/rebuild/jobs/:id/cancel',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Communication'],
        summary: 'Cancel one owned communication rebuild job',
      },
    },
    async (request, reply) => {
      const params = rebuildJobParamsSchema.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Invalid rebuild job id' })

      // The active tenant and actor come only from the authenticated server context.
      const tenantId = request.tenantId ?? request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const result = await communicationRebuildJobService.cancelJob({
        tenantId,
        userId,
        jobId: params.data.id,
        canManageTenantJobs: isTenantAdmin(request.user),
        actor: {
          tenantId,
          traceId: request.id,
          actorType: 'user',
          actorId: userId,
          source: 'api.communication.rebuild.cancel',
          ip: request.ip,
          userAgent: request.headers['user-agent'] ?? null,
        },
      })

      if (result.outcome === 'not_found') {
        return reply.status(404).send({ error: 'Communication rebuild job not found' })
      }
      if (result.outcome === 'not_active') {
        return reply.status(409).send({ error: 'Communication rebuild job is no longer active' })
      }
      return reply.send({
        success: true,
        outcome: result.outcome,
        job: { id: result.job?.id, status: result.job?.status },
      })
    }
  )
}
