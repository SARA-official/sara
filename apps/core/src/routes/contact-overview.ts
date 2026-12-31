import { ContactsV2IdSchema } from '@sara/contracts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import { ProposalService } from '../services/ProposalService'
import { ContactProposalReader } from '../services/contacts/work/proposal-reader'
import { ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'
import { ContactOverviewReader } from '../services/contacts/read/overview/overview-reader'
import type { ContactOverviewPhaseTimings } from '../services/contacts/read/overview/types'

const paramsSchema = z.strictObject({ id: ContactsV2IdSchema })
// Same rule as the object-wiki route: an explicit `?language=` wins, otherwise Accept-Language.
// Any other query key stays ignored, as before.
const languageSchema = z.enum(['de', 'en']).optional().catch(undefined)

/**
 * `requestLanguage` of `routes/object-wiki.ts`, restated rather than imported: that module pulls
 * the whole wiki runtime into this route's import graph. Keep the two in step — a different
 * answer here is a second language variant of the same page, and a second paid generation.
 */
function acceptLanguage(header: string | string[] | undefined): 'de' | 'en' {
  const value = Array.isArray(header) ? header[0] : header
  return value?.trim().toLowerCase().startsWith('de') ? 'de' : 'en'
}

export interface ContactOverviewRoutesOptions {
  readonly reader?: ContactOverviewReader
}

export async function contactOverviewRoutes(
  server: FastifyInstance,
  options: ContactOverviewRoutesOptions = {}
) {
  const reader = options.reader ?? {
    read: (...args: Parameters<ContactOverviewReader['read']>) => {
      // Keep one hardened checkout for this bounded read. Otherwise the seven small queries
      // each re-acquire a client and apply/clear the same principal's RLS context. No transaction
      // or context shortcut: the canonical pool still applies context and clears it on release.
      const checkoutStartedAt = performance.now()
      return getDatabase()
        .connection()
        .execute((db) => {
          if (args[4]) args[4].connection_checkout_ms = performance.now() - checkoutStartedAt
          return new ContactOverviewReader({
            db,
            proposals: new ContactProposalReader(new ProposalService(db)),
          }).read(...args)
        })
    },
  }
  const timingsByRequest = new WeakMap<FastifyRequest, ContactOverviewPhaseTimings>()
  // These are process-wide counters over the request's window, including concurrent work.
  const processWindowsByRequest = new WeakMap<
    FastifyRequest,
    {
      cpu: ReturnType<typeof process.cpuUsage>
      loop: ReturnType<typeof performance.eventLoopUtilization>
    }
  >()
  server.addHook('onResponse', async (request, reply) => {
    const timings = timingsByRequest.get(request)
    if (!timings) return
    timingsByRequest.delete(request)
    const window = processWindowsByRequest.get(request)
    processWindowsByRequest.delete(request)
    if (window) {
      const loop = performance.eventLoopUtilization(window.loop)
      const cpu = process.cpuUsage(window.cpu)
      timings.event_loop_active_ms = loop.active
      timings.event_loop_idle_ms = loop.idle
      timings.process_window_cpu_ms = (cpu.user + cpu.system) / 1000
    }
    request.log.info(
      {
        ...timings,
        status_code: reply.statusCode,
        request_elapsed_ms: reply.elapsedTime,
      },
      'Contact overview phases'
    )
  })
  server.get(
    '/:id/overview',
    {
      preHandler: [
        async (request, reply) => {
          const timings: ContactOverviewPhaseTimings = {}
          timingsByRequest.set(request, timings)
          request.authPhaseTimings = timings
          processWindowsByRequest.set(request, {
            cpu: process.cpuUsage(),
            loop: performance.eventLoopUtilization(),
          })
          const authStartedAt = performance.now()
          try {
            await requireAuth(request, reply)
          } finally {
            timings.auth_ms = performance.now() - authStartedAt
          }
        },
      ],
    },
    async (request, reply) => {
      const parsed = paramsSchema.safeParse(request.params)
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_contact_id' })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      try {
        const query = request.query as { language?: unknown } | undefined
        const language =
          languageSchema.parse(query?.language) ??
          acceptLanguage(request.headers['accept-language'])
        return await reader.read(
          request,
          parsed.data.id,
          request.id,
          language,
          timingsByRequest.get(request)
        )
      } catch (error) {
        if (error instanceof ContactScopeError) {
          return reply
            .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
            .send({ error: error.code })
        }
        if (error instanceof Error && error.message === 'AUTH_REQUIRED') {
          return reply.code(401).send({ error: 'unauthorized' })
        }
        request.log.error({ error }, 'Contact overview read failed')
        return reply.code(500).send({ error: 'overview_unavailable' })
      }
    }
  )
}
