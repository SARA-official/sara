import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  getVoiceInputModelCapability,
  isVoiceInputFallbackCandidate,
  resolveVoiceInputCompareModels,
  VOICE_INPUT_COMPARE_MAX_MODELS,
  resolveVoiceInputFallbackModel,
  storedVoiceInputFallbackModel,
} from '../ai-runtime/capabilities/voiceInputModelRegistry'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceAiRuntimeManage } from '../middleware/settingsCapabilities'
import { tenantSettingsService } from '../services/TenantSettingsService'
import {
  VoiceInputError,
  voiceInputTranscriptionService,
} from '../services/voice-input/VoiceInputTranscriptionService'

// Strict on purpose: tenant, user and model come from the session and the workspace setting.
const TranscriptionBodySchema = z.strictObject({ asset_id: z.string().uuid() })
// Either field alone is a valid change; an absent field is left as stored.
const SettingsBodySchema = z
  .strictObject({
    voice_input_model: z.string().max(100).nullable().optional(),
    voice_input_fallback_model: z.string().max(100).nullable().optional(),
    voice_input_compare_models: z
      .array(z.string().max(100))
      .max(VOICE_INPUT_COMPARE_MAX_MODELS)
      .optional(),
  })
  .refine(
    (body) =>
      body.voice_input_model !== undefined ||
      body.voice_input_fallback_model !== undefined ||
      body.voice_input_compare_models !== undefined
  )

function storedVoiceInputModel(value: Record<string, unknown> | null): string | null {
  const model = value?.voice_input_model
  return typeof model === 'string' && model.trim() ? model.trim() : null
}

/**
 * `voice_input_fallback_model` is the EFFECTIVE alternative model (the product default included);
 * `voice_input_fallback_model_is_default` says nobody chose it. `null` = no fallback.
 */
function voiceInputSettingsView(value: Record<string, unknown> | null) {
  const primary = storedVoiceInputModel(value)
  const fallback = resolveVoiceInputFallbackModel({
    primary,
    stored: storedVoiceInputFallbackModel(value),
  })
  return {
    voice_input_model: primary,
    voice_input_fallback_model: fallback.capability?.model ?? null,
    voice_input_fallback_model_is_default: fallback.capability !== null && fallback.isDefault,
    voice_input_compare_models: resolveVoiceInputCompareModels(value).map((entry) => entry.model),
  }
}

function contextFromRequest(request: FastifyRequest) {
  if (!request.tenantId || !request.user?.id) return null
  return { tenantId: request.tenantId, userId: request.user.id, requestId: request.id }
}

function sendVoiceInputError(
  error: unknown,
  operation: string,
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (error instanceof VoiceInputError) {
    return reply.code(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    })
  }
  request.log.error(
    { operation, error_name: error instanceof Error ? error.name : 'unknown' },
    'Voice input request failed'
  )
  return reply
    .code(500)
    .send({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Voice input failed.' } })
}

export async function voiceInputRoutes(fastify: FastifyInstance): Promise<void> {
  const service = voiceInputTranscriptionService

  fastify.get('/api/voice-input/status', { preHandler: [requireAuth] }, async (request, reply) => {
    const context = contextFromRequest(request)
    if (!context) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
    try {
      return { status: await service.getStatus(context) }
    } catch (error) {
      return sendVoiceInputError(error, 'status', request, reply)
    }
  })

  // The choice is one field of the tenant's existing `ai_runtime` setting — the same store the
  // other model slots use. It has its own endpoint only so that the sealed user route stays as is.
  fastify.get(
    '/api/voice-input/settings',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const context = contextFromRequest(request)
      if (!context) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      try {
        const stored = await tenantSettingsService.getSetting(context.tenantId, 'ai_runtime')
        return { settings: voiceInputSettingsView(stored) }
      } catch (error) {
        return sendVoiceInputError(error, 'settings.read', request, reply)
      }
    }
  )

  fastify.patch(
    '/api/voice-input/settings',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request, reply) => {
      const context = contextFromRequest(request)
      if (!context) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const parsed = SettingsBodySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Expected { voice_input_model } and/or { voice_input_fallback_model }.',
          },
        })
      }
      const changesModel = parsed.data.voice_input_model !== undefined
      const changesFallback = parsed.data.voice_input_fallback_model !== undefined
      const compareModels = parsed.data.voice_input_compare_models
      if (compareModels) {
        const accepted = resolveVoiceInputCompareModels({
          voice_input_compare_models: compareModels,
        }).map((entry) => entry.model)
        const refused = compareModels.find((entry) => !accepted.includes(entry.trim()))
        if (refused !== undefined) {
          return reply.code(400).send({
            error: {
              code: 'VOICE_INPUT_MODEL_NOT_APPROVED',
              message: `Voice input compare model "${refused}" is not a verified model for stored recordings.`,
            },
          })
        }
      }
      const model = parsed.data.voice_input_model?.trim() || null
      const fallbackModel = parsed.data.voice_input_fallback_model?.trim() || null
      // Only a model that has transcribed a stored recording may stand in for the selected one.
      const fallbackCapability = fallbackModel ? getVoiceInputModelCapability(fallbackModel) : null
      if (
        fallbackModel &&
        (!fallbackCapability || !isVoiceInputFallbackCandidate(fallbackCapability))
      ) {
        return reply.code(400).send({
          error: {
            code: 'VOICE_INPUT_MODEL_NOT_APPROVED',
            message: `Voice input fallback model "${fallbackModel}" is not a verified model for stored recordings.`,
          },
        })
      }
      // Closed registry: a chat model id is not a transcription model, and an id outside the
      // registry has no transport SARA could call it through.
      if (model && !getVoiceInputModelCapability(model)) {
        return reply.code(400).send({
          error: {
            code: 'VOICE_INPUT_MODEL_NOT_APPROVED',
            message: `Voice input model "${model}" is not approved for Workspace AI runtime.`,
          },
        })
      }
      try {
        const current =
          (await tenantSettingsService.getSetting(context.tenantId, 'ai_runtime')) || {}
        const nextModel = changesModel ? model : storedVoiceInputModel(current)
        if (changesFallback && fallbackModel && fallbackModel === nextModel) {
          return reply.code(400).send({
            error: {
              code: 'VOICE_INPUT_FALLBACK_SAME_AS_PRIMARY',
              message: 'The fallback model must differ from the selected voice input model.',
            },
          })
        }
        const stored = await tenantSettingsService.upsertSetting({
          tenantId: context.tenantId,
          key: 'ai_runtime',
          value: {
            ...current,
            ...(changesModel ? { voice_input_model: model } : {}),
            // An explicit `null` is stored as such: it switches the default fallback off.
            ...(changesFallback ? { voice_input_fallback_model: fallbackModel } : {}),
            ...(compareModels
              ? {
                  voice_input_compare_models: resolveVoiceInputCompareModels({
                    voice_input_compare_models: compareModels,
                  }).map((entry) => entry.model),
                }
              : {}),
          },
          actorId: context.userId,
          reason: changesModel
            ? 'tenant_voice_input_model_update'
            : changesFallback
              ? 'tenant_voice_input_fallback_model_update'
              : 'tenant_voice_input_compare_models_update',
          requestId: request.id,
        })
        return { settings: voiceInputSettingsView(stored) }
      } catch (error) {
        return sendVoiceInputError(error, 'settings.write', request, reply)
      }
    }
  )

  fastify.post(
    '/api/voice-input/transcriptions',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const context = contextFromRequest(request)
      if (!context) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const parsed = TranscriptionBodySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'Expected exactly { asset_id }.' },
        })
      }
      try {
        return { transcription: await service.transcribe(parsed.data.asset_id, context) }
      } catch (error) {
        return sendVoiceInputError(error, 'transcribe', request, reply)
      }
    }
  )
}
