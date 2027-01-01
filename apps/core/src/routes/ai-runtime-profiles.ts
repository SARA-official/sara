import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  listProviderCapabilityGroups,
  listProviderModelCapabilities,
  normalizeProviderKey,
  parseChatModelSelection,
} from '../ai-runtime/capabilities'
import { KNOWLEDGE_EMBEDDING_MODEL_CAPABILITIES } from '../ai-runtime/capabilities/embeddingModelRegistry'
import { VOICE_INPUT_MODEL_CAPABILITIES } from '../ai-runtime/capabilities/voiceInputModelRegistry'
import {
  RuntimeProfileResolver,
  RuntimeProfileService,
  RuntimeProfileValidationError,
  type RuntimeProfileBindingInput,
  type RuntimeProfileInput,
  type RuntimeProfileMutationAuditContext,
} from '../ai-runtime/profiles'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceAiRuntimeForceDelete,
  requireWorkspaceAiRuntimeManage,
  requireWorkspaceAiRuntimeRead,
} from '../middleware/settingsCapabilities'
import { buildAIWorkloadSettingsProjection } from '../ai-runtime/workloads/settingsProjection'
import {
  listTenantCatalogCredentialStatuses,
  listTenantCatalogModels,
} from '../services/ApiKeyService'

function requireTenantId(request: FastifyRequest, reply: FastifyReply): string | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!tenantId) {
    reply.status(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Tenant scope missing' } })
    return null
  }
  return tenantId
}

export function buildRuntimeProfileMutationAuditContext(
  request: FastifyRequest,
  reason: string
): RuntimeProfileMutationAuditContext {
  return {
    actorUserId: request.user!.id,
    requestId: request.id,
    reason,
  }
}

const jsonObjectSchema = z.record(z.string(), z.unknown())

const runtimeToolModeSchema = z.enum(['none', 'auto', 'required', 'provider_default'])
const bindingScopeSchema = z.enum(['global', 'user', 'agent', 'hat', 'source', 'recipe', 'session'])

function numericInput(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed) return null
  const numeric = Number(trimmed)
  return Number.isFinite(numeric) ? numeric : value
}

function nullableNumberSchema(schema: z.ZodNumber) {
  return z.preprocess(numericInput, schema.nullable().optional())
}

export const profileInputSchema = z.object({
  profile_key: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(220),
  description: z.string().max(1000).nullable().optional(),
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(500),
  protocol: z.string().trim().min(1).max(120),
  is_enabled: z.boolean().optional().default(true),
  max_tokens: nullableNumberSchema(z.number().int().min(1).max(1_000_000)),
  temperature: nullableNumberSchema(z.number().min(0).max(2)),
  top_p: nullableNumberSchema(z.number().min(0).max(1)),
  presence_penalty: nullableNumberSchema(z.number().min(-2).max(2)),
  frequency_penalty: nullableNumberSchema(z.number().min(-2).max(2)),
  response_format: jsonObjectSchema.optional().default({}),
  reasoning_enabled: z.boolean().optional().default(false),
  reasoning_effort: z.string().trim().max(80).nullable().optional(),
  thinking_enabled: z.boolean().optional().default(false),
  thinking_config: jsonObjectSchema.optional().default({}),
  tool_mode: runtimeToolModeSchema.optional().default('auto'),
  runtime_flags: jsonObjectSchema.optional().default({}),
})

// Zod defaults also apply inside partial objects. PATCH must preserve omitted preferences.
export const profilePatchSchema = profileInputSchema.partial().extend({
  is_enabled: profileInputSchema.shape.is_enabled.removeDefault().optional(),
  response_format: profileInputSchema.shape.response_format.removeDefault().optional(),
  reasoning_enabled: profileInputSchema.shape.reasoning_enabled.removeDefault().optional(),
  thinking_enabled: profileInputSchema.shape.thinking_enabled.removeDefault().optional(),
  thinking_config: profileInputSchema.shape.thinking_config.removeDefault().optional(),
  tool_mode: profileInputSchema.shape.tool_mode.removeDefault().optional(),
  runtime_flags: profileInputSchema.shape.runtime_flags.removeDefault().optional(),
})

const bindingInputSchema = z.object({
  runtime_key: z.string().trim().min(1).max(180),
  scope_type: bindingScopeSchema,
  scope_id: z.string().uuid().nullable().optional(),
  profile_id: z.string().uuid(),
  priority: z.number().int().min(0).max(1_000_000).optional().default(100),
  condition: jsonObjectSchema.optional().default({}),
  is_active: z.boolean().optional().default(true),
})

export const bindingPatchSchema = bindingInputSchema.partial().extend({
  priority: bindingInputSchema.shape.priority.removeDefault().optional(),
  condition: bindingInputSchema.shape.condition.removeDefault().optional(),
  is_active: bindingInputSchema.shape.is_active.removeDefault().optional(),
})

const resolvePreviewSchema = z.object({
  runtime_key: z.string().trim().min(1).max(180),
  user_id: z.string().uuid().optional(),
  agent_id: z.string().uuid().optional(),
  hat_id: z.string().uuid().optional(),
  source_type: z.string().trim().max(120).optional(),
  recipe_key: z.string().trim().max(180).optional(),
  session_id: z.string().uuid().optional(),
  state: jsonObjectSchema.optional(),
})

function serializeValidationError(error: RuntimeProfileValidationError) {
  return {
    error: {
      code: 'RUNTIME_PROFILE_VALIDATION_FAILED',
      message: error.message,
      issues: error.result.issues,
      warnings: error.result.warnings,
      errors: error.result.errors,
    },
  }
}

function sendZodError(reply: FastifyReply, error: z.ZodError) {
  return reply.status(400).send({
    error: {
      code: 'REQUEST_VALIDATION_FAILED',
      message: error.message,
      issues: error.issues,
    },
  })
}

class CatalogSelectionValidationError extends Error {
  readonly code = 'CATALOG_MODEL_NOT_AVAILABLE'
}

/** The catalog row a stored selection points at: the row itself, or the row whose retired name it is. */
export function findCatalogRowForSelection<T extends { selection_model: string | null; legacy_aliases?: Array<{ selection_model: string }> }>(
  catalog: readonly T[],
  selectionModel: string
): T | undefined {
  return catalog.find((model) => model.selection_model === selectionModel) ??
    catalog.find((model) => model.legacy_aliases?.some((alias) => alias.selection_model === selectionModel))
}

/** Returns the selection to store: a retired name is saved as the model it runs as. */
async function requireTenantCatalogSelection(input: {
  tenantId: string
  model: string | undefined
  provider?: string
  protocol?: string
}): Promise<string | undefined> {
  if (!input.model || !parseChatModelSelection(input.model)) return input.model
  const catalog = await listTenantCatalogModels({ tenantId: input.tenantId })
  const row = findCatalogRowForSelection(catalog, input.model)
  if (!row || !row.chat_available || !row.chat_provider || !row.chat_protocol) {
    throw new CatalogSelectionValidationError('The selected model is no longer present for its active workspace credential.')
  }
  if (input.provider && normalizeProviderKey(input.provider) !== row.chat_provider) {
    throw new CatalogSelectionValidationError('The selected model does not belong to the submitted provider.')
  }
  if (input.protocol && input.protocol !== row.chat_protocol) {
    throw new CatalogSelectionValidationError('The selected model does not use the submitted provider protocol.')
  }
  return row.selection_model ?? input.model
}

function toRuntimeProfileInput(body: z.infer<typeof profileInputSchema>): RuntimeProfileInput {
  return {
    profile_key: body.profile_key,
    label: body.label,
    description: body.description ?? null,
    provider: body.provider,
    model: body.model,
    protocol: body.protocol,
    is_enabled: body.is_enabled,
    is_system: false,
    max_tokens: body.max_tokens ?? null,
    temperature: body.temperature ?? null,
    top_p: body.top_p ?? null,
    presence_penalty: body.presence_penalty ?? null,
    frequency_penalty: body.frequency_penalty ?? null,
    response_format: body.response_format,
    reasoning_enabled: body.reasoning_enabled,
    reasoning_effort: body.reasoning_effort ?? null,
    thinking_enabled: body.thinking_enabled,
    thinking_config: body.thinking_config,
    tool_mode: body.tool_mode,
    runtime_flags: body.runtime_flags,
  }
}

function toRuntimeProfileBindingInput(
  body: z.infer<typeof bindingInputSchema>
): RuntimeProfileBindingInput {
  return {
    ...body,
    scope_id: body.scope_id ?? null,
  }
}

export async function aiRuntimeProfileRoutes(fastify: FastifyInstance): Promise<void> {
  const db = getDatabase()
  const service = new RuntimeProfileService(db)
  const resolver = new RuntimeProfileResolver(db)

  fastify.get(
    '/api/ai-runtime/capabilities',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeRead] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const [catalog, catalogCredentials] = await Promise.all([
        listTenantCatalogModels({ tenantId, db }),
        listTenantCatalogCredentialStatuses({ tenantId, db }),
      ])
      const byProvider = new Map<string, typeof catalog>()
      for (const row of catalog) {
        const provider = row.chat_provider ?? normalizeProviderKey(row.catalog_provider)
        if (!provider) continue
        const rows = byProvider.get(provider) ?? []
        rows.push(row)
        byProvider.set(provider, rows)
      }
      return reply.send({
        data: {
          providers: listProviderCapabilityGroups().map((group) => {
            const credentials = catalogCredentials.filter((credential) =>
              normalizeProviderKey(credential.catalog_provider) === group.provider
            )
            const notLoaded = credentials.filter((credential) => credential.status !== 'ready')
            return {
              ...group,
              catalog_status: credentials.length === 0
                ? 'disconnected'
                : notLoaded.length === 0
                  ? 'ready'
                  : notLoaded.length === credentials.length ? 'not_loaded' : 'partial',
              catalog_error: notLoaded.length ? notLoaded[0].error : null,
              catalog_credentials: credentials,
              catalog_models: (byProvider.get(group.provider) ?? []).map((model) => ({
                  id: model.id,
                  provider_label: model.provider_label,
                  catalog_verified: model.catalog_verified,
                  thinking_controls: model.thinking_controls,
                  legacy_aliases: model.legacy_aliases,
                  label: model.label,
                  modality: model.modality,
                  includedInTokenPlan: model.includedInTokenPlan,
                  selection_model: model.selection_model,
                  chat_provider: model.chat_provider,
                  chat_protocol: model.chat_protocol,
                  chat_available: model.chat_available,
                  chat_unavailable_reason: model.chat_unavailable_reason,
                  limitation: model.chat_unavailable_reason,
                  capabilities: model.capabilities,
                  capabilities_known: model.capabilities_known,
                  pricing: model.pricing,
                  checked_at: model.checked_at,
                  max_output_tokens: model.max_output_tokens,
                })),
            }
          }),
          models: listProviderModelCapabilities().map((capability) => ({
            ...capability,
            // Only a declared switch that the adapters emit proves that Off reaches the provider.
            canDisableThinking: capability.thinkingParamLocation !== 'none' &&
              capability.supportedThinkingModes.includes('disabled'),
          })),
          embedding_models: KNOWLEDGE_EMBEDDING_MODEL_CAPABILITIES,
          voice_input_models: VOICE_INPUT_MODEL_CAPABILITIES,
        },
      })
    }
  )

  fastify.get(
    '/api/ai-runtime/workloads',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeRead] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return

      return reply.send({
        data: await buildAIWorkloadSettingsProjection({ tenantId, userId, resolver, lastCalls: true }),
      })
    }
  )

  fastify.get(
    '/api/ai-runtime/profiles',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeRead] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const profiles = await service.listProfiles(tenantId)
      return reply.send({ data: await service.enrichObservedProfiles(profiles) })
    }
  )

  fastify.post(
    '/api/ai-runtime/profiles',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      try {
        const body = profileInputSchema.parse(request.body || {})
        body.model = (await requireTenantCatalogSelection({ tenantId, model: body.model, provider: body.provider, protocol: body.protocol })) ?? body.model
        const profile = await service.createProfile(
          tenantId,
          toRuntimeProfileInput(body),
          buildRuntimeProfileMutationAuditContext(request, 'ai_runtime_profile_create')
        )
        return reply.status(201).send({ data: (await service.enrichObservedProfiles([profile]))[0] })
      } catch (error) {
        if (error instanceof z.ZodError) {
          return sendZodError(reply, error)
        }
        if (error instanceof RuntimeProfileValidationError) {
          return reply.status(400).send(serializeValidationError(error))
        }
        if (error instanceof CatalogSelectionValidationError) {
          return reply.status(400).send({ error: { code: error.code, message: error.message } })
        }
        throw error
      }
    }
  )

  fastify.get(
    '/api/ai-runtime/profiles/:id',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeRead] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const params = request.params as { id: string }
      const profile = await service.getProfile(tenantId, params.id)
      if (!profile) {
        return reply
          .status(404)
          .send({ error: { code: 'NOT_FOUND', message: 'Profile not found' } })
      }
      return reply.send({ data: (await service.enrichObservedProfiles([profile]))[0] })
    }
  )

  fastify.patch(
    '/api/ai-runtime/profiles/:id',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      try {
        const params = request.params as { id: string }
        const body = profilePatchSchema.parse(request.body || {})
        if (body.model !== undefined) {
          body.model = (await requireTenantCatalogSelection({ tenantId, model: body.model, provider: body.provider, protocol: body.protocol })) ?? body.model
        }
        const profile = await service.updateProfile(
          tenantId,
          params.id,
          body,
          buildRuntimeProfileMutationAuditContext(request, 'ai_runtime_profile_update')
        )
        return reply.send({ data: (await service.enrichObservedProfiles([profile]))[0] })
      } catch (error) {
        if (error instanceof z.ZodError) {
          return sendZodError(reply, error)
        }
        if (error instanceof RuntimeProfileValidationError) {
          return reply.status(400).send(serializeValidationError(error))
        }
        if (error instanceof CatalogSelectionValidationError) {
          return reply.status(400).send({ error: { code: error.code, message: error.message } })
        }
        throw error
      }
    }
  )

  fastify.delete(
    '/api/ai-runtime/profiles/:id',
    {
      preHandler: [
        requireAuth,
        requireWorkspaceAiRuntimeManage,
        requireWorkspaceAiRuntimeForceDelete,
      ],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const params = request.params as { id: string }
      const query = request.query as Record<string, unknown>
      await service.deleteProfile(
        tenantId,
        params.id,
        query.force === 'true',
        buildRuntimeProfileMutationAuditContext(request, 'ai_runtime_profile_delete')
      )
      return reply.status(204).send()
    }
  )

  fastify.get(
    '/api/ai-runtime/bindings',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeRead] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const [bindings, profiles] = await Promise.all([
        service.listBindings(tenantId),
        service.listProfiles(tenantId),
      ])
      const profileById = new Map(profiles.map((profile) => [profile.id, profile]))
      return reply.send({
        data: bindings.map((binding) => ({
          ...binding,
          profile: profileById.get(binding.profile_id) ?? null,
        })),
      })
    }
  )

  fastify.post(
    '/api/ai-runtime/bindings',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const body = bindingInputSchema.parse(request.body || {})
      const binding = await service.createBinding(
        tenantId,
        toRuntimeProfileBindingInput(body),
        buildRuntimeProfileMutationAuditContext(request, 'ai_runtime_profile_binding_create')
      )
      return reply.status(201).send({ data: binding })
    }
  )

  fastify.patch(
    '/api/ai-runtime/bindings/:id',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const params = request.params as { id: string }
      const body = bindingPatchSchema.parse(request.body || {})
      const binding = await service.updateBinding(
        tenantId,
        params.id,
        body,
        buildRuntimeProfileMutationAuditContext(request, 'ai_runtime_profile_binding_update')
      )
      return reply.send({ data: binding })
    }
  )

  fastify.delete(
    '/api/ai-runtime/bindings/:id',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const params = request.params as { id: string }
      await service.deleteBinding(
        tenantId,
        params.id,
        buildRuntimeProfileMutationAuditContext(request, 'ai_runtime_profile_binding_delete')
      )
      return reply.status(204).send()
    }
  )

  fastify.post(
    '/api/ai-runtime/resolve-preview',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeRead] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const body = resolvePreviewSchema.parse(request.body || {})
      const resolveInput = {
        tenantId,
        runtimeKey: body.runtime_key,
        userId: body.user_id || request.user?.id,
        agentId: body.agent_id,
        hatId: body.hat_id,
        sourceType: body.source_type,
        recipeKey: body.recipe_key,
        sessionId: body.session_id,
        state: body.state,
      }
      const resolved = body.runtime_key === 'canonical_agent.tool_intent_normalizer'
        ? await resolver.resolveOptional({ ...resolveInput, runtimeKey: body.runtime_key })
        : await resolver.resolve(resolveInput)
      return reply.send({ data: resolved })
    }
  )
}
