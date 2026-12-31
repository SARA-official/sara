import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  AudioPresentationError,
  type AudioPresentationJobView,
  type AudioPresentationStartResult,
  type StartAudioPresentationInput,
} from '../services/audio-presentation/AudioPresentationService'

/**
 * "Audio → Präsentation" for the UI (Work capture action, Task action, status line in chat). The
 * same service the chat tool calls. Every route is for signed-in members; the service lets a
 * person see and stop only the jobs they started, and start one only for a recording they own.
 */

const startSchema = z
  .object({
    asset_id: z.string().uuid(),
    outputs: z.array(z.enum(['pptx', 'pdf'])).min(1).optional(),
    template: z.string().trim().min(1).max(120).nullable().optional(),
    title: z.string().trim().min(1).nullable().optional(),
    language: z.string().trim().min(1).nullable().optional(),
    focus: z.string().trim().min(1).nullable().optional(),
    transcript: z.enum(['reuse', 'fresh']).optional(),
    origin: z
      .object({
        kind: z.enum(['chat', 'work_capture', 'task', 'api', 'dam', 'lane_test']),
        conversation_id: z.string().uuid().nullable().optional(),
        task_id: z.string().uuid().nullable().optional(),
        capture_id: z.string().uuid().nullable().optional(),
      })
      .strict(),
  })
  .strict()

const idSchema = z.object({ id: z.string().uuid() })
const listSchema = z.union([
  z.object({ asset_id: z.string().uuid() }).strict(),
  z.object({ conversation_id: z.string().uuid() }).strict(),
])

export interface AudioPresentationRouteService {
  start(input: StartAudioPresentationInput): Promise<AudioPresentationStartResult>
  get(input: { tenantId: string; userId: string; jobId: string }): Promise<AudioPresentationJobView>
  cancel(input: {
    tenantId: string
    userId: string
    jobId: string
  }): Promise<AudioPresentationJobView>
  listForAsset(input: {
    tenantId: string
    userId: string
    assetId: string
  }): Promise<{ jobs: AudioPresentationJobView[]; limit: number }>
  listForConversation(input: {
    tenantId: string
    userId: string
    conversationId: string
  }): Promise<{ jobs: AudioPresentationJobView[] }>
}

function authority(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.id
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!userId || !tenantId) {
    reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    return null
  }
  return { userId, tenantId }
}

function invalid(reply: FastifyReply, error: z.ZodError) {
  return reply.status(400).send({
    error: 'Invalid Audio → Präsentation request',
    code: 'VALIDATION_ERROR',
    details: error.flatten(),
  })
}

async function answer<T>(
  reply: FastifyReply,
  status: number | ((value: T) => number),
  work: () => Promise<T>
) {
  try {
    const value = await work()
    return reply.status(typeof status === 'number' ? status : status(value)).send(value)
  } catch (error) {
    if (error instanceof AudioPresentationError) {
      return reply
        .status(error.statusCode)
        .send({ error: error.message, code: error.code, details: error.details })
    }
    throw error
  }
}

/** What the action's template choice shows: name and key, plus the workspace default. */
export interface AudioPresentationTemplateChoices {
  default_template: string
  templates: Array<{ key: string; name: string; version: number; keywords?: string[];
    kind?: 'data' | 'master' | 'native'; outputs?: Array<'pdf' | 'pptx'> }>
}

async function loadTemplateChoices(tenantId: string): Promise<AudioPresentationTemplateChoices> {
  const [{ getArtifactTemplateService }, { audioPresentationSettingsService }] = await Promise.all([
    import('../artifacts/templates/ArtifactTemplateService'),
    import('../services/AudioPresentationSettingsService'),
  ])
  const [templates, settings] = await Promise.all([
    getArtifactTemplateService().list(tenantId),
    audioPresentationSettingsService.getEffective(tenantId),
  ])
  return {
    default_template: settings.default_template.value,
    templates: templates.map((template) => ({
      key: template.key,
      name: template.name,
      version: template.version,
      keywords: template.keywords ?? [],
      kind: template.native ? 'native' : template.kind,
      outputs: ['pptx', 'pdf'],
    })),
  }
}

export async function audioPresentationRoutes(
  fastify: FastifyInstance,
  options: {
    service?: AudioPresentationRouteService
    templateChoices?: (tenantId: string) => Promise<AudioPresentationTemplateChoices>
  } = {}
): Promise<void> {
  const service = async (): Promise<AudioPresentationRouteService> => {
    if (options.service) return options.service
    // Lazy: the wiring pulls the transcription, artifact and queue modules.
    const { getAudioPresentationService } =
      await import('../services/audio-presentation/audioPresentationRuntime')
    return getAudioPresentationService()
  }

  // Start a job; answers at once with the job (202). A recording that already has an unfinished
  // job of this person answers that job (`already_running: true`).
  fastify.post(
    '/api/audio-presentations',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const parsed = startSchema.safeParse(request.body)
      if (!parsed.success) return invalid(reply, parsed.error)
      const body = parsed.data
      return answer(
        reply,
        (result) => (result.status === 'needs_choice' ? 200 : 202),
        async () =>
          (await service()).start({
            tenantId: actor.tenantId,
            userId: actor.userId,
            assetId: body.asset_id,
            template: body.template ?? null,
            outputs: body.outputs,
            title: body.title ?? null,
            language: body.language ?? null,
            focus: body.focus ?? null,
            transcript: body.transcript,
            origin: {
              kind: body.origin.kind,
              conversationId: body.origin.conversation_id ?? null,
              taskId: body.origin.task_id ?? null,
              captureId: body.origin.capture_id ?? null,
            },
          })
      )
    }
  )

  // The templates a member can choose at "Präsentation erstellen" (Work capture, Task): key,
  // name and version only, plus the workspace default. Every member may start a job, so every
  // member may read the choice; the template records themselves stay behind the settings guard.
  fastify.get(
    '/api/audio-presentations/templates',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      return answer(reply, 200, () =>
        (options.templateChoices ?? loadTemplateChoices)(actor.tenantId)
      )
    }
  )

  // Jobs of one recording or accessible conversation that this person started.
  fastify.get('/api/audio-presentations', { preHandler: [requireAuth] }, async (request, reply) => {
    const actor = authority(request, reply)
    if (!actor) return
    const parsed = listSchema.safeParse(request.query)
    if (!parsed.success) return invalid(reply, parsed.error)
    return answer(reply, 200, async () => {
      const presentations = await service()
      return 'asset_id' in parsed.data
        ? presentations.listForAsset({
            tenantId: actor.tenantId,
            userId: actor.userId,
            assetId: parsed.data.asset_id,
          })
        : presentations.listForConversation({
            tenantId: actor.tenantId,
            userId: actor.userId,
            conversationId: parsed.data.conversation_id,
          })
    })
  })

  fastify.get(
    '/api/audio-presentations/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const parsed = idSchema.safeParse(request.params)
      if (!parsed.success) return invalid(reply, parsed.error)
      return answer(reply, 200, async () =>
        (await service()).get({
          tenantId: actor.tenantId,
          userId: actor.userId,
          jobId: parsed.data.id,
        })
      )
    }
  )

  fastify.post(
    '/api/audio-presentations/:id/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const parsed = idSchema.safeParse(request.params)
      if (!parsed.success) return invalid(reply, parsed.error)
      return answer(reply, 200, async () =>
        (await service()).cancel({
          tenantId: actor.tenantId,
          userId: actor.userId,
          jobId: parsed.data.id,
        })
      )
    }
  )
}
