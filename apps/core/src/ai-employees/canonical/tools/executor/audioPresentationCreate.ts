import { agentSessionScope, getPresentationSourceSession } from '../../../../db/repositories/agentSession'
import { audioPresentationCreateSchema } from '../schemas'
import { presentationCountAssumption } from '../../../../services/audio-presentation/presentationSource'
import {
  AudioPresentationError,
  type AudioPresentationService,
  type StartAudioPresentationInput,
} from '../../../../services/audio-presentation/AudioPresentationService'
import {
  actingUserRefusalError,
  notFoundError,
  resultPayloadString,
  validationError,
} from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

/**
 * `audio_presentation_create` — the model-visible entry to "Audio → Präsentation".
 *
 * The tool starts the job and answers at once; it never waits for the deck. Three things are
 * read from the trusted runtime and can therefore not be named by the model:
 *
 * 1. **Who.** The job runs with the rights of the run's acting user. A run without one is
 *    refused; there is no agent fallback (the same rule as `artifact_create`).
 * 2. **Which recording may be read.** `AudioPresentationService.start` uses the transcription
 *    service's own access check (owner, tenant, not deleted, AI use allowed, transcribable
 *    audio) before anything is stored.
 * 3. **Where the result appears.** A chat run names its conversation (`runtime.chatThreadId`);
 *    any other run is looked up through its session — a task session attaches the deck to that
 *    task.
 *
 * One tool, no status tool: calling it again for a recording whose job is still running returns
 * that job with its state and progress instead of starting a second one.
 */

type StartPort = Pick<AudioPresentationService, 'start'>

async function defaultService(): Promise<StartPort> {
  // Lazy: the service wiring pulls the transcription, artifact and queue modules.
  const { getAudioPresentationService } =
    await import('../../../../services/audio-presentation/audioPresentationRuntime')
  return getAudioPresentationService()
}

async function resolveOrigin(
  ctx: CanonicalAgentExecutorContext
): Promise<StartAudioPresentationInput['origin']> {
  const { runtime, tenantId } = ctx.input
  if (runtime?.chatThreadId) return {
    kind: 'chat', conversationId: runtime.chatThreadId,
    sessionId: runtime.sessionId, runId: runtime.runId,
  }
  if (runtime?.sessionId) {
    const session = await getPresentationSourceSession(agentSessionScope(tenantId, ctx.db), { sessionId: runtime.sessionId })
    if (session?.source_entity_type === 'task' && typeof session.source_entity_id === 'string') {
      return { kind: 'task', taskId: session.source_entity_id }
    }
  }
  return { kind: 'api' }
}

function whereItAppears(origin: StartAudioPresentationInput['origin']): string {
  if (origin.kind === 'chat')
    return 'as a card in this conversation, and the person gets a notification'
  if (origin.kind === 'task')
    return 'as a result on this task, and the person gets a notification'
  return 'through a notification to the person'
}

export async function executeCanonicalAgentAudioPresentationCreateTool(
  ctx: CanonicalAgentExecutorContext,
  getService: () => Promise<StartPort> = defaultService
): Promise<string | null> {
  const { input } = ctx
  if (input.toolName !== 'audio_presentation_create') return null

  const parsed = audioPresentationCreateSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) {
    return validationError(parsed.error.message, { tool_name: 'audio_presentation_create' })
  }
  if (!input.userId) {
    return actingUserRefusalError(
      'A presentation from a recording is created for a workspace user and with that user\'s access to the recording; this run acts for no user, so nothing was started.',
      { tool_name: 'audio_presentation_create' }
    )
  }

  const origin = await resolveOrigin(ctx)
  const payload = parsed.data
  try {
    const started = await (
      await getService()
    ).start({
      tenantId: input.tenantId,
      userId: input.userId,
      assetId: payload.asset_id,
      template: payload.template ?? null,
      outputs: payload.outputs,
      title: payload.title ?? null,
      language: payload.language ?? null,
      focus: payload.focus ?? null,
      ...(payload.requested_content_slide_count === undefined ? {} : {
        requestedContentSlideCount: payload.requested_content_slide_count,
      }),
      transcript: payload.transcript,
      origin,
    })
    if (started.status === 'needs_choice') {
      return resultPayloadString({
        schema: 'sara.audio-presentation-transcript-choice.v1',
        status: 'needs_choice',
        asset_id: started.asset_id,
        transcript: started.transcript,
        options: started.options,
        question: started.question,
        message: `${started.question} Bitte frage die Person mit chat_message_create.response_choices. Verwende als vollständige, lesbare Antwortwerte exakt „Ich möchte das vorhandene Transkript verwenden.“ und „Bitte neu transkribieren.“; zeige keine internen Enum-Tokens als Antworttext. Ordne die erste Antwort dem transcript-Wert reuse und die zweite dem transcript-Wert fresh zu. Akzeptiere außerdem bei einer bereits sichtbaren älteren Frage exakt transcript=reuse oder transcript=fresh mit derselben Zuordnung. Starte erst nach einer dieser exakten Antworten mit demselben asset_id und dem gewählten transcript-Wert.`,
      })
    }
    const { job } = started
    return resultPayloadString({
      schema: 'sara.audio-presentation-job.v1',
      job_id: started.job_id,
      status: started.status,
      already_running: started.already_running,
      requested_content_slide_count: payload.requested_content_slide_count ?? null,
      count_assumption: payload.requested_content_slide_count === undefined
        ? null : presentationCountAssumption(payload.requested_content_slide_count),
      progress: job.progress,
      recording: job.recording.name,
      template: job.template.pin,
      outputs: job.outputs,
      outputs_requested: job.outputs_requested ?? job.outputs,
      ...(job.output_capability ? { output_capability: job.output_capability } : {}),
      incomplete: job.incomplete,
      missing_ranges: job.missing_ranges,
      partial: job.status === 'partial' || (job.incomplete ?? []).length > 0 || (job.missing_ranges ?? []).length > 0,
      error: job.error,
      completeness_message: 'Explain every source gap and verification notice from incomplete, missing_ranges and error in Chat; these notices are not presentation slides.',
      hold: job.hold,
      waiting_for_slot: job.waiting_for_slot,
      delivery: whereItAppears(origin),
      // What the model may say now. The deck does not exist yet.
      message: (payload.requested_content_slide_count === undefined
        ? '' : `${presentationCountAssumption(payload.requested_content_slide_count)} `) + (started.already_running
        ? `A presentation from this recording is already being created (state: ${started.status}${job.progress.segments_total > 0 ? `, transcribed ${job.progress.segments_done} of ${job.progress.segments_total} pieces` : ''}). Nothing new was started. It will appear ${whereItAppears(origin)}.`
        : `The presentation is being created in the background; it is NOT finished. It will appear ${whereItAppears(origin)} when it is ready, which can take several minutes for a long recording.`),
    })
  } catch (error) {
    if (error instanceof AudioPresentationError) {
      const detected = {
        tool_name: 'audio_presentation_create',
        audio_presentation_error_code: error.code,
        ...error.details,
      }
      if (error.code === 'ASSET_NOT_FOUND' || error.code === 'ORIGIN_NOT_ACCESSIBLE') {
        // The same answer whether the file does not exist or belongs to someone else.
        return notFoundError(error.message)
      }
      return validationError(`${error.code}: ${error.message}`, detected)
    }
    throw error
  }
}
