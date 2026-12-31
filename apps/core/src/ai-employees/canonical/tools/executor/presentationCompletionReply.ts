import { agentSessionScope, getPresentationCompletionChatSource, listPresentationCompletionRefusalsPage } from '../../../../db/repositories/agentSession'
import { loadDueSessionWakeCausesForRun } from '../../runtime/SessionWakeInbox'
import { TenantAccessService } from '../../../../services/TenantAccessService'
import { buildPresentationCompletionFacts, type PresentationCompletionFacts } from '../../../../services/audio-presentation/presentationCompletionReply'
import type { AudioPresentationJobState } from '../../../../services/audio-presentation/audioPresentationJob'
import type { CanonicalAgentExecutorContext } from './shared'

function record(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { return record(JSON.parse(value)) } catch { return {} }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function plainResponseOptions(choices: readonly { label: string; value: string }[]): string {
  // Only readable labels become visible; values stay in the refusal's durable recovery data.
  return choices.map((choice, index) => `${index + 1}. ${choice.label}`).join('\n')
}

export interface TrustedPresentationCompletion {
  facts: PresentationCompletionFacts[]
  correctionUsed: boolean
  plainOptionLabels: string | null
}

/** No model payload, latest-thread lookup, or old acknowledged event is authority for these facts. */
export async function loadPresentationCompletionReply(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>,
  payload: { thread_id: string; chat_turn_id?: string | null }
): Promise<TrustedPresentationCompletion | null> {
  const { input, db } = ctx
  const runtime = input.runtime
  if (!runtime || runtime.chatTurnId || payload.chat_turn_id) return null
  if (!runtime.runLeaseOwner || runtime.runLeaseGeneration == null) return null
  if (runtime.chatThreadId !== payload.thread_id) throw new Error('PRESENTATION_COMPLETION_THREAD_DENIED')
  await runtime.throwIfStopped?.()
  const loaded = await loadDueSessionWakeCausesForRun({ db, tenantId: input.tenantId,
    sessionId: runtime.sessionId, runId: runtime.runId, runLeaseOwner: runtime.runLeaseOwner,
    runLeaseGeneration: runtime.runLeaseGeneration })
  if (loaded.outcome === 'fenced') throw new Error('PRESENTATION_COMPLETION_RUN_FENCED')
  const causes = loaded.causes.filter(cause => cause.eventType === 'session.presentation_finished')
  if (!causes.length) return null
  const factsRows: PresentationCompletionFacts[] = []
  for (const cause of causes) {
    const event = cause.payload
    if (event.thread_id !== payload.thread_id || typeof event.job_id !== 'string' ||
        typeof event.requested_by_user_id !== 'string' || typeof event.source_run_id !== 'string' ||
        (input.userId && input.userId !== event.requested_by_user_id)) {
      throw new Error('PRESENTATION_COMPLETION_ACTOR_DENIED')
    }
    // Current cancellation, thread ownership and membership remain effective at delivery, including
    // automatic runs whose principal is recovered from this exact already-authorized job origin.
    const source = await getPresentationCompletionChatSource(agentSessionScope(input.tenantId, db), { runId: event.source_run_id, sessionId: runtime.sessionId, threadId: payload.thread_id })
    if (!source || source.requested_by_user_id !== event.requested_by_user_id ||
        source.agent_session_id !== runtime.sessionId || source.agent_id !== input.agentId ||
        source.session_agent_id !== input.agentId || source.session_type !== 'chat' ||
        source.source_entity_type !== 'chat_thread' || source.source_entity_id !== payload.thread_id ||
        source.turn_status === 'cancelled' || source.cancel_requested_at ||
        (source.owner_user_id !== event.requested_by_user_id && source.visibility !== 'tenant')) {
      throw new Error('PRESENTATION_COMPLETION_ORIGIN_DENIED')
    }
    const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
      userId: event.requested_by_user_id, requestedTenantId: input.tenantId })
    if (access.tenantId !== input.tenantId) throw new Error('PRESENTATION_COMPLETION_TENANT_DENIED')
    const job = await db.selectFrom('ai_knowledge_job').select(['status', 'user_id', 'metadata_json'])
      .where('tenant_id', '=', input.tenantId).where('id', '=', event.job_id)
      .where('job_type', '=', 'audio_presentation').executeTakeFirst()
    const state = record(job?.metadata_json) as unknown as AudioPresentationJobState
    if (!job || job.user_id !== event.requested_by_user_id || job.status !== event.outcome ||
        !['done', 'partial', 'failed'].includes(job.status) || state.origin?.kind !== 'chat' ||
        state.origin.session_id !== runtime.sessionId || state.origin.run_id !== event.source_run_id ||
        state.origin.conversation_id !== payload.thread_id) throw new Error('PRESENTATION_COMPLETION_JOB_DENIED')
    const result = record(event.result)
    if (result.schema !== 'sara.presentation-terminal-result.v1' || result.job_id !== event.job_id ||
        result.status !== job.status) throw new Error('PRESENTATION_COMPLETION_RESULT_DENIED')
    // Measured counts and coverage come directly from the current durable job, never from the model.
    const facts = { ...result, artifact: state.artifact, status: job.status,
      actual_slide_count: state.outline?.actual_slide_count ?? null,
      actual_content_slide_count: state.outline?.actual_content_slide_count ?? null,
      title_slide_count: state.outline?.title_slide_count ?? null,
      requested_content_slide_count: state.input.requested_content_slide_count ?? null,
      condensed_content: state.outline?.condensed_content ?? null,
      incomplete: state.incomplete ?? [], warnings: state.warnings,
      missing_ranges: state.transcript?.missing_ranges ?? [], error: state.error,
      outputs_requested: [...new Set([...(state.input.outputs ?? state.effective.outputs), ...state.effective.outputs])] }
    Object.assign(facts, { id_label_provenance: state.outline?.id_label_provenance,
      uncovered_fact_ids: record(state.outline?.facts).not_in_presentation })
    factsRows.push(buildPresentationCompletionFacts(facts))
  }
  // Share the existing one-correction budget with response choices, including a prior schema
  // correction. Only settled refusal steps of this exact session/run may supply the original options.
  const refusals = await (async () => {
    const rows: Awaited<ReturnType<typeof listPresentationCompletionRefusalsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listPresentationCompletionRefusalsPage(agentSessionScope(input.tenantId, db), { sessionId: runtime.sessionId, runId: runtime.runId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
  const errors = refusals.map(row => record(record(row.result_json).tool_result))
  const refused = errors.find(value =>
    record(value.detected).field === 'response_choices' &&
    record(value.detected).core_error_code === 'CHAT_RESPONSE_CHOICES_REQUIRE_TURN')
  let plainOptionLabels: string | null = null
  const choices = record(refused?.detected).response_choices
  if (Array.isArray(choices) && choices.every(choice => typeof record(choice).label === 'string' &&
      typeof record(choice).value === 'string')) {
    plainOptionLabels = plainResponseOptions(choices as Array<{ label: string; value: string }>)
  }
  await runtime.throwIfStopped?.()
  return { facts: factsRows, correctionUsed: errors.some(error => error.error_code === 'SCHEMA_VALIDATION_FAILED'),
    plainOptionLabels }
}
