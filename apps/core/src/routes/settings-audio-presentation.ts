import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import {
  AudioPresentationSettingsError,
  audioPresentationSettingsService,
  isAudioPresentationRevisionConflict,
  type AudioPresentationEffectiveSettings,
  type AudioPresentationSettingsPatch,
} from '../services/AudioPresentationSettingsService'

// Every field besides `expected_revision` is optional: a PATCH changes what it names. Range
// checks live in the service, which states the technical ceiling in its message.
const patchSchema = z
  .object({
    expected_revision: z.number().int().nonnegative(),
    max_audio_upload_mb: z.number().int().positive().nullable().optional(),
    default_template: z.string().nullable().optional(),
    instruction: z.string().nullable().optional(),
    outputs: z.array(z.string()).nullable().optional(),
    gotenberg_url: z.string().max(200).nullable().optional(),
    /**
     * The model this process calls, chosen on the process. `null` puts it back on the workspace's
     * default model. Core points the process's own runtime profile at it — no binding is written,
     * so the chat keeps its model.
     */
    outline_model: z
      .object({
        provider: z.string().trim().min(1).max(80),
        model: z.string().trim().min(1).max(200),
      })
      .strict()
      .nullable()
      .optional(),
    outline_model_profile: z.string().nullable().optional(),
    outline_thinking: z.string().nullable().optional(),
    /**
     * The voice model THIS PROCESS transcribes with, as a plain model id of the voice registry
     * (not an object). `null` puts it back on the workspace's voice input model. The service
     * refuses an id the registry does not know and names the available ones.
     */
    transcription_model: z.string().nullable().optional(),
    existing_transcript_mode: z.enum(['ask', 'reuse', 'fresh']).nullable().optional(),
  })
  .strict()

function authority(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.id
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!userId || !tenantId) {
    reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    return null
  }
  return { userId, tenantId }
}

export interface AudioPresentationSettingsRouteService {
  getEffective(tenantId: string): Promise<AudioPresentationEffectiveSettings>
  update(input: {
    tenantId: string
    userId: string
    expectedRevision: number
    patch: AudioPresentationSettingsPatch
    requestId?: string
  }): Promise<AudioPresentationEffectiveSettings>
}

export async function settingsAudioPresentationRoutes(
  fastify: FastifyInstance,
  options: { service?: AudioPresentationSettingsRouteService } = {}
): Promise<void> {
  const service = options.service ?? audioPresentationSettingsService

  // Readable by every signed-in member: the upload UI shows the limit to whoever uploads.
  fastify.get(
    '/api/settings/audio-presentation',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      return reply.send(await service.getEffective(actor.tenantId))
    }
  )

  fastify.patch(
    '/api/settings/audio-presentation',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const parsed = patchSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid Audio → Präsentation settings payload',
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        })
      }
      const { expected_revision: expectedRevision, ...patch } = parsed.data
      try {
        return reply.send(
          await service.update({
            tenantId: actor.tenantId,
            userId: actor.userId,
            expectedRevision,
            patch,
            requestId: request.id,
          })
        )
      } catch (error) {
        if (isAudioPresentationRevisionConflict(error)) {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Settings changed',
            code: 'AUDIO_PRESENTATION_SETTINGS_REVISION_CONFLICT',
          })
        }
        if (error instanceof AudioPresentationSettingsError) {
          return reply.status(400).send({ error: error.message, code: error.code })
        }
        throw error
      }
    }
  )
}
