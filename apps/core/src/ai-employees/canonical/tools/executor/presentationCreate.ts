import { agentSessionScope, getPresentationSourceSession } from '../../../../db/repositories/agentSession'
import { sql } from 'kysely'
import { presentationCreateSchema } from '../schemas'
import {
  AudioPresentationError,
  type AudioPresentationService,
  type StartAudioPresentationInput,
} from '../../../../services/audio-presentation/AudioPresentationService'
import { presentationCountAssumption, textSourceName } from '../../../../services/audio-presentation/presentationSource'
import {
  actingUserRefusalError,
  notFoundError,
  resultPayloadString,
  validationError,
} from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

type StartPort = Pick<AudioPresentationService, 'start'>

async function defaultService(): Promise<StartPort> {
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
  if (origin.kind === 'task') return 'as a result on this task, and the person gets a notification'
  return 'through a notification to the person'
}

export async function executeCanonicalAgentPresentationCreateTool(
  ctx: CanonicalAgentExecutorContext,
  getService: () => Promise<StartPort> = defaultService
): Promise<string | null> {
  const { input } = ctx
  if (input.toolName !== 'presentation_create') return null
  const parsed = presentationCreateSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) {
    return validationError(parsed.error.message, { tool_name: 'presentation_create' })
  }
  if (!input.userId) {
    return actingUserRefusalError(
      'A presentation is created with a workspace user’s file access; this run acts for no user, so nothing was started.',
      { tool_name: 'presentation_create' }
    )
  }

  // The model owns intent; a literal quote anchors a requested count mechanically to the
  // conversation's user messages, rather than promoting a model-selected outline length.
  let requestedCount = parsed.data.requested_content_slide_count
  let requestedCountSource: string | undefined
  if (input.runtime?.chatThreadId && requestedCount !== undefined) {
    const runtime = input.runtime
    const threadId = runtime.chatThreadId!
    const suppliedQuote = parsed.data.requested_content_slide_count_source
    const quote = suppliedQuote?.trim() ? suppliedQuote : undefined
    // Numeric meaning belongs to the model, including words and Unicode numerals. The
    // current authorized turn anchors the thread; the literal quote may be from any user turn.
    const message = quote && runtime.chatTurnId && runtime.sourceMessageId
      ? await ctx.db.selectFrom('chat_turn as turn')
        .innerJoin('chat_messages as message', 'message.thread_id', 'turn.thread_id')
        .select('message.content').where('turn.id', '=', runtime.chatTurnId)
        .where('turn.tenant_id', '=', input.tenantId).where('turn.requested_by_user_id', '=', input.userId)
        .where('turn.thread_id', '=', threadId)
        .where('turn.user_message_id', '=', runtime.sourceMessageId)
        .where('message.thread_id', '=', threadId).where('message.role', '=', 'user')
        .where(sql<boolean>`position(${quote} in message.content) > 0`)
        .executeTakeFirst() : undefined
    if (quote && typeof message?.content === 'string' && message.content.includes(quote)) requestedCountSource = quote
    else requestedCount = undefined
  }
  const origin = await resolveOrigin(ctx)
  const source =
    'asset_id' in parsed.data.source
      ? { kind: 'asset' as const, asset_id: parsed.data.source.asset_id }
      : {
          kind: 'text' as const,
          text: parsed.data.source.text,
          // Same one-line, 80-character shape as the derived name; absent = derived from the text.
          ...(parsed.data.source.name ? { name: textSourceName(parsed.data.source.name) } : {}),
        }
  try {
    const started = await (
      await getService()
    ).start({
      tenantId: input.tenantId,
      userId: input.userId,
      agentId: input.agentId,
      source,
      template: parsed.data.template ?? null,
      outputs: parsed.data.outputs,
      title: parsed.data.title ?? null,
      language: parsed.data.language ?? null,
      focus: parsed.data.focus ?? null,
      separateDeck: parsed.data.separate_deck ?? false,
      ...(requestedCount === undefined ? {} : {
        requestedContentSlideCount: requestedCount,
        ...(requestedCountSource ? { requestedContentSlideCountSource: requestedCountSource } : {}),
      }),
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
        message: `${started.question} Bitte frage die Person mit chat_message_create.response_choices. Verwende als vollständige, lesbare Antwortwerte exakt „Ich möchte das vorhandene Transkript verwenden.“ und „Bitte neu transkribieren.“; zeige keine internen Enum-Tokens als Antworttext. Ordne die erste Antwort dem transcript-Wert reuse und die zweite dem transcript-Wert fresh zu. Akzeptiere außerdem bei einer bereits sichtbaren älteren Frage exakt transcript=reuse oder transcript=fresh mit derselben Zuordnung. Nach einer dieser exakten Antworten rufe audio_presentation_create mit demselben asset_id und dem ausgewählten transcript-Wert auf; presentation_create hat kein transcript-Feld. Starte vorher keinen Auftrag.`,
      })
    }
    const { job } = started
    const noun =
      job.source_kind === 'text' ? 'text' : job.source_kind === 'document' ? 'document' : 'file'
    return resultPayloadString({
      schema: 'sara.audio-presentation-job.v1',
      job_id: started.job_id,
      status: started.status,
      already_running: started.already_running,
      title: job.title ?? null,
      focus: job.focus ?? null,
      requested_content_slide_count: requestedCount ?? null,
      count_assumption: requestedCount === undefined
        ? null : presentationCountAssumption(requestedCount),
      progress: job.progress,
      source: { kind: job.source_kind ?? 'audio', name: job.recording.name },
      template: job.template.pin,
      outputs: job.outputs,
      outputs_requested: job.outputs_requested ?? job.outputs,
      ...(job.output_capability ? { output_capability: job.output_capability } : {}),
      incomplete: job.incomplete,
      missing_ranges: job.missing_ranges,
      partial: job.status === 'partial' || (job.incomplete ?? []).length > 0 || (job.missing_ranges ?? []).length > 0,
      error: job.error,
      completeness_message: (requestedCount === undefined ? 'No user-requested slide count is recorded. You chose the presentation length yourself; say that clearly in your start reply in the conversation language. Never claim the person requested a count, block or ask for clarification; the outline chooses its length. ' : '') + 'Explain every source gap and verification notice from incomplete, missing_ranges and error in Chat; these notices are not presentation slides.',
      hold: job.hold,
      waiting_for_slot: job.waiting_for_slot,
      delivery: whereItAppears(job.origin ?? origin),
      message: (job.source_kind === 'document'
        ? 'Die Datei wird gelesen; danach wird die Präsentation erstellt. ' : '') +
        (requestedCount === undefined
        ? '' : `${presentationCountAssumption(requestedCount)} `) + (started.already_running
        ? `A presentation from this ${noun} is already being created (state: ${started.status}). Report its actual returned title and focus; do not claim it uses the rephrased request. Nothing new was started. It will appear ${whereItAppears(job.origin ?? origin)}.`
        : `The presentation from this ${noun} is being created in the background; it is NOT finished. It will appear ${whereItAppears(origin)} when it is ready.`),
    })
  } catch (error) {
    if (error instanceof AudioPresentationError) {
      const detected = {
        tool_name: 'presentation_create',
        audio_presentation_error_code: error.code,
        ...error.details,
      }
      if (error.code === 'ASSET_NOT_FOUND' || error.code === 'ORIGIN_NOT_ACCESSIBLE') {
        return notFoundError(error.message)
      }
      return validationError(`${error.code}: ${error.message}`, detected)
    }
    throw error
  }
}
