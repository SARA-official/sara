import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getCapabilityByModel } from '../ai-runtime/capabilities'
import { rebindResolvedProfileToModel } from '../ai-runtime/gateway/adapterFeatureFlags'
import { chatThinkingFields } from '../ai-runtime/profiles/chatSettings'
import { resolveRuntimeProfile } from '../ai-runtime/RuntimeProfileResolverFacade'
import { readTenantDailyAIBudget } from '../ai-runtime/usage/budget/AIBudgetNotice'
import { findAIBudgetExceededError } from '../ai-runtime/usage/budget/errors'
import { getDatabase } from '../config/database'
import { getCapturedRootManagedRuntimeIdentity } from '../config/runtimeEnvironment'
import { requireAuth } from '../middleware/auth'
import { listSelectableChatModels } from '../routes/chat/chatSelectableModels'
import { resolveChatSettings } from '../routes/chat/chatEnginePresets'
import { listTenantCatalogModels, type TenantCatalogModel } from '../services/ApiKeyService'
import { hydrateObservedModelCapability } from '../services/ModelCapabilityService'
import { OperationError } from '../utils/errors'
import { completeOnboardingGreeting, generateOnboardingGreeting, onboardingGreetingWorkload } from './onboardingGreeting'
import { onboardingLocaleSchema, type OnboardingScope } from './onboardingWorkspaceState'

const effortSchema = z.enum(['auto', 'low', 'medium', 'high', 'max'])
const greetingRequest = z.object({
  mode: z.enum(['saas', 'foss']),
  locale: onboardingLocaleSchema,
  name: z.string().trim().min(1).max(255),
  model: z.string().min(1),
  effort: effortSchema.optional(),
  requestId: z.string().uuid(),
}).strict()

function scopeFrom(request: FastifyRequest): OnboardingScope {
  if (getCapturedRootManagedRuntimeIdentity().runtimeEnvironment !== 'demo' || process.env.SARA_DEPLOYMENT_MODE === 'foss') {
    throw new OperationError('The preview is unavailable.', 'ONBOARDING_PREVIEW_UNAVAILABLE', 404)
  }
  const { user, tenantId } = request
  if (!user || !tenantId || !request.tenantMemberships?.some(membership => membership.tenant_id === tenantId)) {
    throw new OperationError('Workspace membership is required.', 'ONBOARDING_PREVIEW_FORBIDDEN', 403)
  }
  return { userId: user.id, tenantId }
}

function verifiedCatalog(tenantId: string) {
  return listTenantCatalogModels({ tenantId }).then(rows => rows.filter(row =>
    row.catalog_verified && row.chat_available && row.modality === 'text' && row.selection_model))
}

function effortOptions(row: TenantCatalogModel) {
  return (row.thinking_controls.effort_levels ?? []).flatMap(level => {
    const result = effortSchema.safeParse(level)
    return result.success ? [result.data] : []
  })
}

function price(row: TenantCatalogModel, sku: 'input_tokens' | 'output_tokens') {
  if (row.pricing.state !== 'known') return null
  return row.pricing.rates.find(rate => rate.currency === 'USD' &&
    rate.sku === sku && rate.prompt_tokens_min === null && rate.prompt_tokens_max === null)?.per_million ?? null
}

async function previewModels({ tenantId, userId }: OnboardingScope) {
  const [selectable, catalog, budget] = await Promise.all([
    listSelectableChatModels(tenantId, userId),
    verifiedCatalog(tenantId),
    readTenantDailyAIBudget(getDatabase(), tenantId),
  ])
  const effective = await resolveChatSettings({ tenantId, userId, selection: null, models: selectable })
    .catch(error => {
      if (error instanceof OperationError && error.code === 'CHAT_MODEL_UNAVAILABLE') return null
      throw error
    })
  const models = selectable.flatMap(model => {
    const row = catalog.find(entry => entry.selection_model === model.model)
    if (!row) return []
    const supportedEfforts = effortOptions(row)
    const effectiveEffort = effective?.model === model.model ? effective.chat_settings.effective_selection.effort : null
    const recommendedEffort = supportedEfforts.find(effort => effort ===
      (effectiveEffort ?? row.thinking_controls.effort_default))
    return [{
      id: model.model, label: model.label, providerLabel: model.provider_label ?? row.provider_label,
      inputPricePerMillionUsd: price(row, 'input_tokens'), outputPricePerMillionUsd: price(row, 'output_tokens'),
      supportedEfforts, recommendedEffort,
    }]
  })
  return {
    workspaceId: tenantId,
    models,
    effectiveModelId: models.find(model => model.id === effective?.model)?.id,
    budgetUsd: budget ? String(budget.limit) : undefined,
    remainingBudgetUsd: budget && budget.unknownCount === 0 ? Math.max(0, budget.limit - budget.used) : null,
  }
}

async function previewGreeting(
  { tenantId, userId }: OnboardingScope,
  input: z.infer<typeof greetingRequest>,
  signal: AbortSignal,
) {
  const [selectable, catalog] = await Promise.all([
    listSelectableChatModels(tenantId, userId),
    verifiedCatalog(tenantId),
  ])
  const row = catalog.find(entry => entry.selection_model === input.model)
  const capability = getCapabilityByModel(input.model)
  if (!row || !capability || !selectable.some(model => model.model === input.model) ||
      (input.effort && !effortOptions(row).includes(input.effort))) {
    throw new OperationError('The selected workspace model is unavailable.', 'ONBOARDING_PREVIEW_MODEL_UNAVAILABLE', 409)
  }
  const [profile, observed] = await Promise.all([
    resolveRuntimeProfile({ tenantId, userId, runtimeKey: onboardingGreetingWorkload.runtime_key }),
    hydrateObservedModelCapability({ tenantId, provider: row.catalog_provider, nativeModel: row.id, capability }),
  ])
  const bound = rebindResolvedProfileToModel({ profile, model: input.model, capability: observed.capability })
  if (!bound) throw new OperationError('The selected workspace model is unavailable.', 'ONBOARDING_PREVIEW_MODEL_UNAVAILABLE', 409)
  if (input.effort) bound.profile = { ...bound.profile, ...chatThinkingFields({
    fields: bound.profile, capability: bound.capability, thinking: 'on', effort: input.effort,
  }) }
  const response = await generateOnboardingGreeting({
    ...input, tenantId, userId, resolved_profile: bound, signal, preview: true,
  })
  const content = completeOnboardingGreeting(response)
  if (!content) throw new OperationError('No complete greeting was returned.', 'ONBOARDING_PREVIEW_PROVIDER_FAILED', 502)
  return { turnId: input.requestId, content, model: response.model }
}

async function handlePreview(reply: FastifyReply, operation: () => Promise<unknown>) {
  reply.header('Cache-Control', 'private, no-store')
  try {
    return { data: await operation() }
  } catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: { code: 'ONBOARDING_PREVIEW_INVALID' } })
    if (error instanceof OperationError) return reply.code(error.statusCode).send({ error: { code: error.code } })
    const budget = findAIBudgetExceededError(error)
    if (budget) return reply.code(budget.statusCode).send({ error: { code: budget.code } })
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null
    if (code === 'PROVIDER_ATTEMPT_DUPLICATE') {
      return reply.code(409).send({ error: { code: 'ONBOARDING_PREVIEW_GREETING_UNCONFIRMED' } })
    }
    return reply.code(502).send({ error: { code: 'ONBOARDING_PREVIEW_PROVIDER_FAILED' } })
  }
}

export function registerOnboardingPreviewRoutes(fastify: FastifyInstance) {
  fastify.get('/api/onboarding/preview/models', { preHandler: [requireAuth] }, (request, reply) =>
    handlePreview(reply, () => previewModels(scopeFrom(request))))
  fastify.post('/api/onboarding/preview/greeting', { preHandler: [requireAuth] }, (request, reply) =>
    handlePreview(reply, async () => {
      const controller = new AbortController()
      const abort = () => controller.abort()
      reply.raw.once('close', abort)
      try {
        return await previewGreeting(scopeFrom(request), greetingRequest.parse(request.body), controller.signal)
      } finally {
        reply.raw.off('close', abort)
      }
    }))
}
