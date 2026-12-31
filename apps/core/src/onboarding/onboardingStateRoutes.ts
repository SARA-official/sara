import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { passHiddenOnboardingSteps } from '@sara/contracts/src/onboarding/flow'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceAiRuntimeManage, workspaceCapabilityGranted } from '../middleware/settingsCapabilities'
import { OperationError } from '../utils/errors'
import { activateOnboardingJev, readOnboardingDecisionModel } from './onboardingDecisionModel'
import { prepareOnboardingFirstTurn } from './onboardingFirstTurn'
import { registerOnboardingPreviewRoutes } from './onboardingPreviewRoutes'
import { onboardingFlow } from './onboardingFlow'
import {
  getOrCreateOnboardingThread,
  onboardingLocaleSchema,
  onboardingDecisionsSchema,
  readOnboardingAccessState,
  readOnboardingState,
  updateOnboardingProgress,
} from './onboardingWorkspaceState'

const progressPatch = z.object({
  status: z.enum(['deferred', 'completed']).optional(),
  onboarding_locale: onboardingLocaleSchema.optional(),
  name_saved: z.literal(true).optional(),
  credential_id: z.string().uuid().nullable().optional(),
  decisions: onboardingDecisionsSchema.optional(),
  reopen_skipped: z.literal(true).optional(),
  reminder_dismissed: z.literal(true).optional(),
}).strict().refine(value => Object.values(value).some(entry => entry !== undefined))

const confirmModel = z.object({
  model: z.string().trim().min(1),
  effort: z.string().trim().min(1).nullable().optional(),
  retry_of_turn_id: z.string().uuid().optional(),
}).strict()
const activateDecision = z.object({ credential_id: z.string().uuid() }).strict()

function actor(request: FastifyRequest) {
  const userId = request.user?.id, tenantId = request.tenantId
  if (!userId || !tenantId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)
  return { userId, tenantId }
}

const canManageModels = (request: FastifyRequest) => workspaceCapabilityGranted(request, 'workspace.ai_runtime.manage')

async function handle(reply: FastifyReply, operation: () => Promise<unknown>) {
  try { return { data: await operation() } }
  catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: { code: 'ONBOARDING_INPUT_INVALID' } })
    if (error instanceof OperationError) return reply.code(error.statusCode).send({ error: { code: error.code } })
    throw error
  }
}

/** Registration surface only. Account creation, chat, credentials, and budget retain their canonical routes. */
export async function registerOnboardingStateRoutes(fastify: FastifyInstance) {
  registerOnboardingPreviewRoutes(fastify)
  fastify.get('/api/onboarding/state', { preHandler: [requireAuth] }, (request, reply) =>
    handle(reply, () => readOnboardingAccessState(getDatabase(), actor(request), canManageModels(request))))
  fastify.patch('/api/onboarding/state', { preHandler: [requireAuth] }, (request, reply) =>
    handle(reply, () => {
      const patch = progressPatch.parse(request.body)
      if (patch.decisions) patch.decisions = passHiddenOnboardingSteps(onboardingFlow(), patch.decisions, canManageModels(request))
      return updateOnboardingProgress(getDatabase(), actor(request), patch)
    }))
  fastify.get('/api/onboarding/decision-model', { preHandler: [requireAuth] }, (request, reply) =>
    handle(reply, async () => {
      reply.header('Cache-Control', 'private, no-store')
      const db = getDatabase()
      const scope = actor(request)
      if (!(await readOnboardingState(db, scope)).eligible) {
        throw new OperationError('Onboarding is unavailable.', 'ONBOARDING_NOT_AVAILABLE', 404)
      }
      return readOnboardingDecisionModel(db, scope)
    }))
  fastify.post('/api/onboarding/decision-model', { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] }, (request, reply) =>
    handle(reply, async () => {
      reply.header('Cache-Control', 'private, no-store')
      const db = getDatabase()
      const scope = actor(request)
      const input = activateDecision.parse(request.body)
      if (!(await readOnboardingState(db, scope)).eligible) {
        throw new OperationError('Onboarding is unavailable.', 'ONBOARDING_NOT_AVAILABLE', 404)
      }
      return activateOnboardingJev(db, scope, input.credential_id)
    }))
  fastify.post('/api/onboarding/state/thread', { preHandler: [requireAuth] }, (request, reply) =>
    handle(reply, () => {
      z.object({}).strict().parse(request.body ?? {})
      return getOrCreateOnboardingThread(getDatabase(), actor(request))
    }))
  fastify.post('/api/onboarding/state/confirm', { preHandler: [requireAuth] }, (request, reply) =>
    handle(reply, () => {
      const selection = confirmModel.parse(request.body)
      return prepareOnboardingFirstTurn(getDatabase(), actor(request), {
        model: selection.model, effort: selection.effort ?? null, retryAfterTurnId: selection.retry_of_turn_id,
        canManageModels: canManageModels(request),
      })
    }))
}
