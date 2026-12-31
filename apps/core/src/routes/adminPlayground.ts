import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { AIModelGateway } from '../ai-runtime/gateway/AIModelGateway'
import { requirePlatformAdmin } from '../middleware/auth'
import { configuration } from '../playground/experiments'
import {
  routingClassQuestion,
  routingEvaluationCases,
  routingEvaluationVersion,
} from '../playground/fairCases'
import { experimentSchema } from '../playground/harness'
import leaderboard from '../playground/leaderboard.json'
import {
  createRun,
  createProgramRun,
  decodeHistoryCursor,
  deleteRunHistory,
  getRun,
  listRunHistory,
  programReplayAvailable,
  startRun,
} from '../playground/runs'

const authenticated = { preHandler: [requirePlatformAdmin] }
const isGerman = (language: string | undefined) => /^de(?:[-,;]|$)/i.test(language?.trim() ?? '')
const runParams = z.object({ id: z.uuid() })
const historyQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(128).optional(),
  })
  .strict()

function unavailableRun(request: { headers: { 'accept-language'?: string } }) {
  return {
    error: isGerman(request.headers['accept-language'])
      ? 'Der Playground-Lauf ist nicht verfügbar.'
      : 'Playground run is unavailable.',
  }
}

export async function adminPlaygroundRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/api/admin/playground', authenticated, async (request) =>
    configuration(isGerman(request.headers['accept-language']))
  )

  fastify.get('/api/admin/playground/leaderboard', authenticated, async () => leaderboard)

  fastify.post<{ Params: { fixtureId: string } }>(
    '/api/admin/playground/routing-evaluation/:fixtureId',
    authenticated,
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (
        !tenantId ||
        !userId ||
        !request.tenantMemberships?.some((membership) => membership.tenant_id === tenantId)
      ) {
        return reply.status(403).send({ error: 'PLAYGROUND_ACTIVE_TENANT_MEMBERSHIP_REQUIRED' })
      }

      const fixture = routingEvaluationCases.find(({ id }) => id === request.params.fixtureId)
      if (!fixture) return reply.status(404).send({ error: 'PLAYGROUND_ROUTING_FIXTURE_NOT_FOUND' })

      const traceId = randomUUID()
      const startedAt = performance.now()
      const result = await new AIModelGateway().evaluateNativeIntent({
        workload: 'chat.tool_intent_normalizer',
        runtime_context: {
          tenant_id: tenantId,
          user_id: userId,
          runtime_key: 'canonical_agent.tool_intent_normalizer',
          lane: 'playground',
          trace_id: traceId,
          metadata: { surface: 'playground', purpose: 'routing-evaluation' },
        },
        state: { current_request: fixture.prompt },
        questions: { routing_class: routingClassQuestion },
      })
      const receipt = {
        version: routingEvaluationVersion,
        fixtureId: fixture.id,
        expected: fixture.expected,
        traceId: result.trace_id,
        elapsedMs: Math.round(performance.now() - startedAt),
      }
      if (result.status !== 'completed') {
        return { ...receipt, status: result.status, reason: result.reason, passed: false }
      }

      const answer = result.answers.routing_class
      const predicted = answer?.type === 'choice' ? answer.choice : null
      return {
        ...receipt,
        status: result.status,
        predicted,
        confidence: answer?.type === 'choice' ? answer.confidence : null,
        passed: predicted === fixture.expected,
        provider: result.provider,
        model: result.model,
        inputTokens: result.usage?.input_tokens ?? null,
        outputTokens: result.usage?.output_tokens ?? null,
      }
    }
  )

  fastify.post(
    '/api/admin/playground/run',
    { ...authenticated, bodyLimit: 64 * 1024 },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const german = isGerman(request.headers['accept-language'])
      const parsed = experimentSchema.safeParse(request.body)
      if (!parsed.success) {
        if (parsed.error.issues.some(({ path }) => path[0] === 'tournament'))
          return reply.status(400).send({ error: 'PLAYGROUND_INVALID_TOURNAMENT_CONFIGURATION' })
        const invalidProductReference = parsed.error.issues.some(
          ({ path, code }) => path[0] === 'productChatReference' && code === 'custom'
        )
        if (invalidProductReference)
          return reply.status(400).send({
            error: german
              ? 'Für den regulären Chat-Vergleich brauchst du einen unveränderten, freigegebenen Tenant-Prompt.'
              : 'The regular Chat reference requires an exact approved tenant prompt.',
          })
        const invalidControlled = parsed.error.issues.some(
          ({ path, code }) => path[0] === 'fairMode' && code === 'custom'
        )
        if (invalidControlled)
          return reply.status(400).send({
            error: german
              ? 'Wähle für dieses Preset einen Vergleichs-Prompt aus dem Tenant und lass seinen Text unverändert.'
              : 'Choose a controlled tenant prompt for this preset and keep its text unchanged.',
          })
        return reply.status(400).send({
          error: german
            ? 'Ungültiger Playground-Lauf. Der Prompt muss zwischen 1 und 12.000 Zeichen lang sein.'
            : 'Invalid playground run. The prompt must be between 1 and 12,000 characters.',
        })
      }
      if (
        parsed.data.tournament &&
        !request.tenantMemberships?.some((membership) => membership.tenant_id === request.tenantId)
      )
        return reply.status(403).send({ error: 'PLAYGROUND_ACTIVE_TENANT_MEMBERSHIP_REQUIRED' })
      if (
        parsed.data.productChatReference &&
        !request.tenantMemberships?.some((membership) => membership.tenant_id === request.tenantId)
      )
        return reply.status(403).send({
          error: german
            ? 'Der reguläre Chat-Vergleich braucht deine Mitgliedschaft im aktiven Tenant.'
            : 'The regular Chat reference requires membership in the active tenant.',
        })
      const run = await createRun(request, parsed.data)
      if (!run)
        return reply.status(404).send({
          error: german
            ? 'Der frühere Lauf ist nicht mehr verfügbar.'
            : 'The previous run is no longer available.',
        })
      const prefer = request.headers.prefer
      const detached =
        typeof prefer === 'string' &&
        prefer.split(',').some((value) => value.trim() === 'respond-async')
      const started = await startRun(request, run, detached)
      if (!started) return reply.status(404).send(unavailableRun(request))
      if (detached) return reply.status(202).send({ id: started.id, status: started.status })
      return started.result ?? reply.status(500).send({ error: started.error })
    }
  )

  fastify.post('/api/admin/playground/runs/:id/program', authenticated, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const params = runParams.safeParse(request.params)
    const body = z.object({ mode: z.enum(['saved', 'new']) }).strict().safeParse(request.body)
    if (!params.success || !body.success) return reply.status(400).send({ error: 'Invalid program action.' })
    const run = await createProgramRun(request, params.data.id, body.data.mode)
    if (!run) return reply.status(404).send(unavailableRun(request))
    const started = await startRun(request, run, true)
    if (!started) return reply.status(404).send(unavailableRun(request))
    return reply.status(202).send({ id: started.id, status: started.status })
  })

  fastify.get('/api/admin/playground/history', authenticated, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const parsed = historyQuery.safeParse(request.query)
    const encodedCursor = parsed.success ? parsed.data.cursor : undefined
    const cursor = encodedCursor === undefined ? undefined : decodeHistoryCursor(encodedCursor)
    if (!parsed.success || (encodedCursor !== undefined && !cursor)) {
      return reply.status(400).send({
        error: isGerman(request.headers['accept-language'])
          ? 'Die Abfrage der Laufhistorie ist ungültig.'
          : 'The run history request is invalid.',
      })
    }
    return listRunHistory(request, parsed.data.limit, cursor)
  })

  fastify.get('/api/admin/playground/runs/:id', authenticated, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const parsed = runParams.safeParse(request.params)
    const run = parsed.success ? await getRun(request, parsed.data.id) : undefined
    if (!run) return reply.status(404).send(unavailableRun(request))
    const current = await startRun(request, run, true)
    if (!current) return reply.status(404).send(unavailableRun(request))
    return {
      id: current.id,
      status: current.status,
      createdAt: current.createdAt ?? null,
      input: current.input,
      result: current.result,
      programReplayAvailable: programReplayAvailable(current),
      error: current.error,
    }
  })

  fastify.delete('/api/admin/playground/runs/:id', authenticated, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const parsed = runParams.safeParse(request.params)
    const status = parsed.success ? await deleteRunHistory(request, parsed.data.id) : 'missing'
    if (status === 'running') {
      return reply.status(409).send({
        error: isGerman(request.headers['accept-language'])
          ? 'Dieser Playground-Lauf ist noch aktiv.'
          : 'This playground run is still active.',
      })
    }
    if (status === 'missing') return reply.status(404).send(unavailableRun(request))
    return reply.status(204).send()
  })
}
