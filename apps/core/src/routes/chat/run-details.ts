import { runAnswerQuery } from '../../db/repositories/chatThreadUsage'
import * as agentSessionRepository from '../../db/repositories/agentSession'
import { readChatAutomaticMemoryReceipt } from '../../services/chat/memory-pass/ChatAutomaticMemoryReceipt'
import { memoryPassFailureCode } from '../../services/chat/memory-pass/ChatMemoryPassFailure'
import { readSavedToolKnowledgeEntry, readStoredFixedRuleReceipt, readToolKnowledgeReceiptFields, recheckHistoricalMemoryReceiptEntries } from '../../services/chat/memory-pass/ChatMemoryPassReceipt'
import { readChatAnsweredBy } from '@sara/contracts'
import { getCapabilityByModel, getProviderModelCapability } from '../../ai-runtime/capabilities'
import { readChatRunUnderstandingDetails } from '../../services/chat/ChatRunUnderstandingDetails'
import { parseChatModelSelection, resolveWireModelAlias } from '../../ai-runtime/capabilities/modelRegistry'
import { READ_COVERAGE_WARNING_CODE } from '../../ai-runtime/usage/RuntimeFailureDiagnostics'
import { classifyAttemptRoute } from '../../ai-runtime/usage/providerRoute'
import { chatWebReadHistory } from '../../services/chat/ChatWebReadHistory'
import { readCurrentChatSourceTitles } from '../../services/chat/ChatSourceTitleReadService'
import { DEFAULT_TIME_ZONE, isValidTimeZone, isRawSourceTitle, readableSourceTitle, workspaceSourceReferenceTitles } from '@sara/contracts'
import { hasRecordedRunReadHistory } from '../../services/chat/ChatRunReadHistory'
import { loadChatSourceOmissions, projectChatSourceOmissionsToContent } from '../../services/chat/chatSemanticMessages'
import { splitTrailingChatReplyDetails } from '../../ai-employees/canonical/tools/contracts/chatReplyDetails'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { sql } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { setDatabaseScopeChatTurnId } from '../../config/database-connection-scope'
import { requireAuth } from '../../middleware/auth'
import { ObjectTypeSchema } from '../../services/atomic-units/AtomicUnitTypes'
import { registerChatMemoryPassRecoveryRoute } from './memory-pass-recovery'


async function readRunDetailMemoryCommitSteps(db: ReturnType<typeof getDatabase>, tenantId: string, sessionId: string, runId: string) {
  const first = await agentSessionRepository.listRunDetailsMemoryCommitStepsPage(agentSessionRepository.agentSessionScope(tenantId, db), sessionId, runId)
  const rows = [...first.rows]
  let after = first.next
  while (after) {
    const page = await agentSessionRepository.listRunDetailsMemoryCommitStepsPage(agentSessionRepository.agentSessionScope(tenantId, db), sessionId, runId, { after })
    rows.push(...page.rows)
    after = page.next
  }
  return rows
}


async function readRunDetailSteps(db: ReturnType<typeof getDatabase>, tenantId: string, runId: string) {
  const first = await agentSessionRepository.listRunDetailsStepsPage(agentSessionRepository.agentSessionScope(tenantId, db), runId)
  const rows = [...first.rows]
  let after = first.next
  while (after) {
    const page = await agentSessionRepository.listRunDetailsStepsPage(agentSessionRepository.agentSessionScope(tenantId, db), runId, { after })
    rows.push(...page.rows)
    after = page.next
  }
  return rows
}

const paramsSchema = z.object({ runId: z.string().uuid() })
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown): string | null => typeof value === 'string' ? value : null
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null
// Postgres bigint outcomes arrive as decimal strings; keep missing/unsafe counts unknown.
const tokenCount = (value: unknown): number | null => {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : number(value)
  return parsed !== null && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}
const boolean = (value: unknown): boolean | null => typeof value === 'boolean' ? value : null
const strings = (value: unknown): string[] | null => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null
const interventionKinds = new Set(['compaction', 'working_state_identity_conflict', 'format_restriction', 'refusal', 'truncation',
  'memory_pass_skipped', 'memory_pass_failed'])
const interventionReasons = new Set(['transcript_budget', 'provider_context_capacity', 'read_notes_projection',
  'read_reference_projection', 'working_bookkeeping_identity_conflict', 'knowledge_continuation_private_decision',
  'duplicate_visible_reply', 'source_claim_policy', 'harness_hook', 'invalid_provider_arguments',
  'read_continuation_advisory', 'tool_result_budget', 'thread_not_owned', 'execution_failed'])
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const memoryPassReasons = new Set(['committed', 'scaffold_no_model', 'dry_run', 'thread_not_owned', 'thread_archived', 'pass_disabled', 'source_unavailable', 'execution_failed'])

type AutomaticMemoryEntries = Awaited<ReturnType<typeof readChatAutomaticMemoryReceipt>>
type ReceiptSource = { source_message_id: string | null; thread_id: string | null; source_quote: string | null }

function originalReceiptSource(
  entry: { unit_id: string | null; action: unknown; activated?: boolean },
  source: ReceiptSource,
  originals: ReadonlyMap<string, ReceiptSource>
): ReceiptSource {
  if (!entry.unit_id || entry.activated === false || !['stored', 'updated'].includes(String(entry.action)) ||
      source.source_quote?.trim()) return source
  const original = originals.get(entry.unit_id)
  return original && (!source.source_message_id || source.source_message_id === original.source_message_id)
    ? original : source
}

/** Read the exact turn's memory-pass receipt and project only its public fields. */
async function readMemoryPass(db: ReturnType<typeof getDatabase>, scope: {
  tenantId: string; userId: string; sessionId: string; threadId: string; turnId: string; sourceRunId: string
}, automatic: AutomaticMemoryEntries, originals: ReadonlyMap<string, ReceiptSource>) {
  const jobs = await db.selectFrom('prepared_job').select(['id', 'status', 'metrics_json', 'error_json'])
    .where('tenant_id', '=', scope.tenantId).where('lane', '=', 'prepared.atomic_unit')
    .where('job_version', '=', 'chat_memory_pass').where('source_job_table', '=', 'chat_turn')
    .where('source_job_id', '=', scope.turnId).where('idempotency_key', '=', `chat-memory-pass:${scope.turnId}`)
    .where(sql<boolean>`metrics_json -> 'memory_pass' ->> 'session_id' = ${scope.sessionId}`)
    .where(sql<boolean>`metrics_json -> 'memory_pass' ->> 'thread_id' = ${scope.threadId}`)
    .where(sql<boolean>`metrics_json -> 'memory_pass' ->> 'source_run_id' = ${scope.sourceRunId}`)
    .execute()
  if (!jobs.length) {
    const failedHandoff = await db.selectFrom('chat_turn as turn')
      .innerJoin('chat_messages as reply', join => join.onRef('reply.id', '=', 'turn.final_message_id')
        .onRef('reply.thread_id', '=', 'turn.thread_id'))
      .select('turn.id').where('turn.tenant_id', '=', scope.tenantId).where('turn.id', '=', scope.turnId)
      .where('turn.thread_id', '=', scope.threadId).where('turn.requested_by_user_id', '=', scope.userId)
      .where('turn.agent_session_id', '=', scope.sessionId).where('reply.agent_session_run_id', '=', scope.sourceRunId)
      .where(sql<boolean>`reply.message_params @> '{"memory_pass_enqueue_failed":true}'::jsonb`).executeTakeFirst()
    if (failedHandoff) return { status: 'failed', reason: 'execution_failed',
      failed_reason: 'MEMORY_PASS_ENQUEUE_FAILED', entries: automatic }
    return automatic.length ? { status: null, reason: null, entries: automatic } : null
  }
  // The job key is unique. Fail closed on inconsistent stored identity instead of picking a row.
  if (jobs.length !== 1) return { status: null, reason: null, prepared_job_id: null, run_id: null, entries: null }
  const job = jobs[0]
  const metadata = object(object(job.metrics_json).memory_pass)
  const passRunId = string(metadata.pass_run_id)
  const passRun = passRunId && uuid.test(passRunId)
    ? await agentSessionRepository.runDetailsReadMemoryPassRun(agentSessionRepository.agentSessionScope(scope.tenantId, db), scope.sessionId, scope.turnId, passRunId)
    : null
  const steps = passRun ? await readRunDetailMemoryCommitSteps(db, scope.tenantId, scope.sessionId, passRun.id) : []
  const result = steps.length === 1 ? object(object(steps[0].result_json).tool_result) : {}
  const pass = object(result.pass)
  const safeReason = (value: unknown) => typeof value === 'string' && memoryPassReasons.has(value) ? value : null
  let status: string | null = null
  let reason: string | null = null
  if (job.status === 'pending' || job.status === 'retry_scheduled') status = 'queued'
  else if (job.status === 'running') status = 'running'
  else if (job.status === 'permanent_error') {
    status = 'failed'
    reason = safeReason(metadata.reason) ?? safeReason(object(job.error_json).reason)
  } else if (job.status === 'skipped' && pass.status === 'completed') {
    // Committed entries can predate a terminal skip of their neighbor review.
    status = 'skipped'
    reason = safeReason(object(job.error_json).reason)
  } else if ((job.status === 'completed' || job.status === 'skipped') && passRun &&
      (pass.status === 'completed' || pass.status === 'skipped' || pass.status === 'failed') &&
      Array.isArray(result.entries) && safeReason(pass.reason)) {
    status = pass.status
    reason = safeReason(pass.reason)
  } else if (job.status === 'skipped') {
    reason = safeReason(metadata.reason) ?? safeReason(object(job.error_json).reason)
    if (reason === 'pass_disabled' || reason === 'source_unavailable') status = 'skipped'
  }
  const entries = Array.isArray(result.entries)
    ? await recheckHistoricalMemoryReceiptEntries(db, scope, result.entries.map(object)) : []
  return { status, reason, prepared_job_id: job.id, run_id: passRun?.id ?? null,
    saving: metadata.dry_run === false && (status === 'queued' || status === 'running'),
    // S2a has no model and no writes. Do not misrepresent an unknown result as an empty receipt.
    failed_reason: string(pass.failed_reason),
    entries: [...entries.map(e => {
      const sources = Array.isArray(e.sources) ? e.sources.map(object) : []
      const source = sources[0] ?? {}
      const derivation = string(e.derivation)
      const fixedRule = readStoredFixedRuleReceipt(e)
      // A verified confirmation remains active even when it reuses an existing unit without a write.
      const confirmedWithoutWrite = e.action === 'unchanged' && e.outcome === 'executed_no_effect' && e.activated === true
      const entry = { unit_id: string(e.unit_id), action: e.action === 'unchanged' ? 'confirmed' : e.action,
        activated: (e.outcome === 'executed' || confirmedWithoutWrite) && e.action !== 'rejected' && e.activated !== false }
      return { ...entry, kind: string(e.kind), value: e.value ?? null,
        scope: ['thread','user','object','tenant'].includes(String(e.scope)) ? e.scope : null, derivation,
        limitations: Array.isArray(e.limitations) ? e.limitations.filter(v=>typeof v==='string' && /^POSSIBLE_DUPLICATE:[\da-f-]{36}$/iu.test(v)) : [],
        relation: string(e.relation), target_unit_id: string(e.target_unit_id),
        subject: { label: string(object(e.subject).label), resolved: object(e.subject).resolved === true },
        provenance: { source: derivation === 'owner_statement' || derivation === 'agent_confirmed' ? 'owner' : derivation === 'sara_research' ? 'sara' : derivation === 'mail' ? 'mail' : derivation === 'document' ? 'document' : 'tool',
          form: e.wording === 'literal' ? 'literal' : e.wording === 'inferred' ? 'inferred' : 'summarized', origin: 'chat' },
        sources: sources.map(s => ({ type: string(s.type), id: string(s.id), thread_id: string(s.thread_id), quote: string(s.quote),
          ...(s.quote_unavailable_reason ? { quote_unavailable_reason: s.quote_unavailable_reason } : {}) })),
        source: originalReceiptSource(entry, { source_message_id: source.type === 'chat_message' ? string(source.id) : null,
          thread_id: string(source.thread_id), source_quote: string(source.quote) }, originals),
        ...(fixedRule ? { fixed_rule: fixedRule } : {}),
        ...(e.quote_unavailable_reason ? { quote_unavailable_reason: e.quote_unavailable_reason } : {}),
        ...(string(e.error_code) ? { error_code: string(e.error_code) } : {}),
        ...(string(e.message) ? { message: string(e.message) } : {}) }
    }), ...automatic] }
}

/** Only known metadata leaves leave Core. Unknown fields remain explicitly undisclosed. */
function interventionMetadata(value: unknown) {
  const payload = object(value)
  const metadata: Record<string, string | number | null> = {}
  for (const key of ['thread_id', 'turn_id', 'checkpoint_id', 'occurrence_id', 'existing_event_id', 'incoming_event_id', 'prepared_job_id']) {
    const v = payload[key]
    if (v === null || typeof v === 'string' && uuid.test(v)) metadata[key] = v
  }
  if (typeof payload.kind === 'string' && interventionKinds.has(payload.kind)) metadata.kind = payload.kind
  if (typeof payload.reason === 'string' && interventionReasons.has(payload.reason)) metadata.reason = payload.reason
  if (payload.kind === 'memory_pass_failed') metadata.cause_code = memoryPassFailureCode({ code: payload.cause_code })
  for (const key of ['size_before', 'size_after']) {
    const v = payload[key]
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) metadata[key] = v
  }
  if (payload.size_unit === 'bytes' || payload.size_unit === 'estimated_tokens') metadata.size_unit = payload.size_unit
  if (typeof payload.key_fingerprint === 'string' && /^[0-9a-f]{64}$/i.test(payload.key_fingerprint)) {
    metadata.key_fingerprint = payload.key_fingerprint
  }
  return { metadata, unprojected_fields: Object.keys(payload).filter(key => !(key in metadata))
    .map(key => /^[a-z][a-z0-9_]{0,63}$/.test(key) ? key : '[redacted field name]') }
}
export const modelLabel = (model: string | null): string | null => {
  const selected = model ? parseChatModelSelection(model) : null
  return selected ? getProviderModelCapability({ provider: selected.provider, model: selected.nativeModel })?.label ?? resolveWireModelAlias(selected.provider, selected.nativeModel)
    : model ? getCapabilityByModel(model)?.label ?? model : null
}

/**
 * How full the context was, from the run's last MAIN attempt and the window frozen into its
 * snapshot. Details and the chat menu (thread overview) both read it here. Unknown stays null.
 */
export function runContextOccupancy(
  lastMain: { input_tokens: unknown; cached_input_tokens: unknown
    resolved_provider?: string | null; resolved_model?: string | null } | undefined,
  snapshot: unknown, modelId: string | null,
) {
  const contextUsedTokens = tokenCount(lastMain?.input_tokens)
  // Frozen at run creation from the effective, model-rebound runtime profile.
  const savedWindow = number(object(object(snapshot).context_budget).context_window_tokens)
  const selected = modelId ? parseChatModelSelection(modelId) : null
  const boundModel = selected ? resolveWireModelAlias(selected.provider, selected.nativeModel)
    : modelId ? getCapabilityByModel(modelId)?.nativeModel ?? modelId : null
  const served = lastMain?.resolved_model
  // A run saved without a window, or answered by another model than it was bound to (failover), is
  // read from the catalogue only where provider and model name it exactly. No profile is borrowed.
  const contextWindowTokens = savedWindow !== null && savedWindow > 0 && (!served || served === boundModel)
    ? savedWindow
    : (served ? getProviderModelCapability({ provider: lastMain!.resolved_provider ?? '', model: served })
      : modelId ? getCapabilityByModel(modelId) : null)?.contextWindow ?? null
  return {
    context_used_tokens: contextUsedTokens, cached_input_tokens: tokenCount(lastMain?.cached_input_tokens),
    context_window_tokens: contextWindowTokens,
    context_used_percent: contextUsedTokens !== null && contextWindowTokens !== null
      ? contextUsedTokens / contextWindowTokens * 100 : null,
  }
}

/** The saved answer of a chat run; its `answered_by` names the model and effort that wrote it. */
export function readRunAnswer(db: ReturnType<typeof getDatabase>, tenantId: string, run: {
  id: string; session_id: string; source_entity_id: string
}) {
  return runAnswerQuery(db, tenantId, run)
    .select(['answer.id', 'answer.thread_id', 'answer.role', 'answer.content', 'answer.message_params',
      'answer.agent_session_id', 'answer.agent_session_run_id', 'answer.chat_turn_id', 'answer.deleted_at']).executeTakeFirst()
}

// Only the original worker can drain the in-process queue. A replacement must
// never repeat an uncertain mutation. Reconcile against all pages of this run.
// Returns whether that worker still has saves to make.
function projectInterruptedSaves(
  steps: Awaited<ReturnType<typeof readRunDetailSteps>>,
  executed: Record<string, unknown>[],
  run: { id: string; finished_at: unknown; active_run_id: string | null; lease_generation: number },
) {
  const received = new Set<string>()
  let waiting = false
  steps.forEach((step, index) => {
    const id = object(step.result_json).memory_call_id
    const entries = executed[index].entries
    if (typeof id === 'string' && Array.isArray(entries) && entries.length) received.add(id)
  })
  steps.forEach((step, index) => {
    if (step.tool_key !== 'chat_message_create' || step.result_status !== 'success') return
    const queue = object(object(step.result_json).queued_memory)
    if (!Array.isArray(queue.call_ids)) return
    const announced = queue.call_ids
    // The answer itself carries no receipt of these. The client shows theirs below it.
    steps.forEach((save, at) => { if (announced.includes(object(save.result_json).memory_call_id)) executed[at].after_answer = true })
    const missing = announced.filter(id => !received.delete(id)).length
    if (!run.finished_at && run.active_run_id === run.id && queue.lease_generation === Number(run.lease_generation)) {
      waiting ||= missing > 0
      return
    }
    if (missing) executed[index].entries = [{
      action: 'unconfirmed', activated: false, unit_id: null, kind: null, value: null,
      error_code: 'KNOWLEDGE_QUEUE_INTERRUPTED', missing_count: missing,
      source: { source_message_id: null, thread_id: null, source_quote: null },
    }]
  })
  return waiting
}

/** Project routing metadata and requester-owned receipts, never raw tool results. */
function searchStepDetails(
  step: Record<string, unknown>, mayReadReceipts: boolean, originals: ReadonlyMap<string, ReceiptSource>
) {
  const { result_json, ...publicStep } = step
  let payload = object(result_json).tool_result
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload) } catch { return publicStep }
  }
  const envelope = object(payload)
  // Only the fixed outcome vocabulary leaves the raw result boundary. It is safe even for
  // another reader of a shared run: no receipt identity, business content or error body leaks.
  const writeOutcome = ['not_offered', 'rejected', 'executed_no_effect', 'executed'].includes(String(envelope.outcome))
    ? envelope.outcome : null
  if (writeOutcome) publicStep.write_outcome = writeOutcome
  if (mayReadReceipts && ['knowledge_remember', 'knowledge_correct', 'knowledge_retract'].includes(String(step.tool_key)) && Array.isArray(envelope.entries)) {
    const entries = envelope.entries.flatMap(value => {
      const entry = object(value)
      if (!['stored', 'confirmed', 'updated', 'withdrawn', 'rejected', 'unconfirmed'].includes(String(entry.action))) return []
      const source = object(entry.source)
      const provenance = object(entry.provenance)
      const recordType = ObjectTypeSchema.safeParse(provenance.object_type)
      const unresolved = object(entry.subject_unresolved)
      const receiptFields = readToolKnowledgeReceiptFields(entry)
      const fixedRule = readSavedToolKnowledgeEntry(entry)?.fixed_rule
      return [{ unit_id: string(entry.unit_id), action: entry.action, kind: string(entry.kind),
        value: entry.value ?? null, ...receiptFields,
        ...(fixedRule ? { fixed_rule: fixedRule } : {}),
        ...(typeof entry.activated === 'boolean' ? { activated: entry.activated } : {}),
        ...(entry.provenance ? { provenance: {
          source: ['owner', 'mail', 'document', 'web', 'record', 'tool', 'sara'].includes(String(provenance.source)) ? provenance.source : null,
          ...(provenance.source === 'record' && recordType.success ? { object_type: recordType.data } : {}),
          form: ['literal', 'summarized', 'inferred'].includes(String(provenance.form)) ? provenance.form : null,
          origin: ['chat', 'background_run', 'proactive_wake', 'mail_pipeline', 'document_pipeline'].includes(String(provenance.origin)) ? provenance.origin : null,
        } } : {}),
        ...(['contact', 'company', 'initiative'].includes(String(unresolved.kind)) && string(unresolved.name)
          ? { subject_unresolved: { kind: unresolved.kind, name: unresolved.name,
            ...(Number.isSafeInteger(unresolved.candidate_count) && Number(unresolved.candidate_count) >= 0
              ? { candidate_count: unresolved.candidate_count } : {}) } } : {}),
        source: originalReceiptSource({ unit_id: string(entry.unit_id), action: entry.action, activated: boolean(entry.activated) ?? undefined },
          { source_message_id: string(source.source_message_id), thread_id: string(source.thread_id), source_quote: string(source.source_quote) }, originals),
        ...(string(entry.error_code) ? { error_code: string(entry.error_code) } : {}),
        ...(string(entry.message) ? { message: string(entry.message) } : {}) }]
    })
    return { ...publicStep, entries }
  }
  const result = object(envelope.capability).id === 'sara.web.research'
    && object(object(envelope.result).intent).mode === 'search'
    ? object(envelope.result)
    : step.tool_key === 'web_search' ? envelope : {}
  const locale = object(result.locale)
  const country = string(locale.country)
  const language = string(locale.language)
  if (!country || !/^[A-Z]{2}$/.test(country) || !language || language.length > 16) return publicStep
  const passes = Array.isArray(result.search_passes) ? result.search_passes.flatMap(value => {
    const pass = object(value)
    if ((pass.scope !== 'country' && pass.scope !== 'global') || typeof pass.language !== 'string'
      || !pass.language || pass.language.length > 16
      || (pass.country !== null && (typeof pass.country !== 'string' || !/^[A-Z]{2}$/.test(pass.country)))) return []
    return [{ scope: pass.scope, country: pass.country, language: pass.language }]
  }) : []
  return { ...publicStep, country, language, search_passes: passes }
}

/** Historical disclosure with redacted provider diagnostics. Never substitute current model/prompt settings. */
export async function chatRunDetailsRoutes(fastify: FastifyInstance) {
  registerChatMemoryPassRecoveryRoute(fastify)
  fastify.get('/api/chat/runs/:runId/details', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId || request.user?.tenant_id
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = paramsSchema.safeParse(request.params)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid run ID' })
    const { runId } = parsed.data
    const db = getDatabase()
    const run = await agentSessionRepository.runDetailsReadRun(agentSessionRepository.agentSessionScope(tenantId, db), runId)
    if (!run) return reply.code(404).send({ error: 'Run not found' })

    // Match the owning resource's read boundary before touching its traces. Unknown source types
    // fail closed; sharing a tenant alone does not authorize a private chat.
    let visible = false
    if (run.source_entity_type === 'chat_thread') {
      visible = Boolean(await db.selectFrom('chat_threads').select('id')
        .where('tenant_id', '=', tenantId).where('id', '=', run.source_entity_id)
        .where((eb) => eb.or([eb('owner_user_id', '=', userId), eb('visibility', '=', 'tenant')]))
        .executeTakeFirst())
    } else if (run.source_entity_type === 'task') {
      // Tasks have the same tenant + non-deleted read boundary as TaskService.getByIdForTenant.
      visible = Boolean(await db.selectFrom('task').select('id').where('tenant_id', '=', tenantId)
        .where('id', '=', run.source_entity_id).where('deleted_at', 'is', null).executeTakeFirst())
    }
    if (!visible) return reply.code(404).send({ error: 'Run not found' })
    if (run.chat_turn_id) setDatabaseScopeChatTurnId(run.chat_turn_id)

    // MAIN uses run.id. Social/utility dispatches can precede run attribution and instead pin
    // logical_request_id to the server-owned turn. Never borrow a different run or thread.
    const attemptRows = await db.selectFrom('ai_provider_attempt as attempt')
      .leftJoin('ai_provider_attempt_outcome as outcome', (join) => join
        .onRef('outcome.attempt_id', '=', 'attempt.id').onRef('outcome.tenant_id', '=', 'attempt.tenant_id'))
      .select(sql<string | null>`attempt.chat_origin_run_id`.as('chat_origin_run_id'))
      .select(['attempt.id', 'attempt.run_id', 'attempt.trace_id', 'attempt.runtime_key', 'attempt.workload', 'attempt.resolved_provider', 'attempt.endpoint_fingerprint',
        'attempt.parent_attempt_id', 'attempt.requested_model', 'attempt.resolved_model', 'attempt.protocol', 'attempt.profile_id', 'attempt.binding_id',
        'attempt.tool_round', 'attempt.retry_number', 'attempt.started_at', 'outcome.terminal_status',
        'outcome.reported_model', 'outcome.input_tokens', 'outcome.cached_input_tokens', 'outcome.output_tokens', 'outcome.reasoning_tokens',
        'outcome.total_tokens', 'outcome.usage_quality', 'outcome.http_status', 'outcome.error_code',
        'outcome.provider_error_message'])
      .where('attempt.tenant_id', '=', tenantId)
      .where((eb) => eb.or([
        eb('attempt.run_id', '=', runId),
        ...(run.source_entity_type === 'chat_thread' ? [eb.and([
          sql<boolean>`attempt.chat_origin_run_id = ${runId}`,
          eb.or([eb('attempt.thread_id', 'is', null), eb('attempt.thread_id', '=', run.source_entity_id)]),
        ])] : []),
        ...(run.source_entity_type === 'chat_thread' && run.chat_turn_id ? [eb.and([
          eb('attempt.run_id', 'is', null),
          sql<boolean>`attempt.chat_origin_run_id IS NULL`,
          eb('attempt.logical_request_id', '=', run.chat_turn_id),
          eb('attempt.thread_id', '=', run.source_entity_id),
        ])] : []),
      ]))
      .orderBy('attempt.started_at').orderBy('attempt.id').execute()
    // An attempt is one recorded occurrence even if a joined result repeats its ID.
    const recorded = [...new Map(attemptRows.map(attempt => [attempt.id, attempt])).values()]
    // Show attributed work by purpose, but keep the answer's model, trace and counters
    // scoped to the calls that actually executed the run.
    const attempts = recorded.filter(attempt => !attempt.chat_origin_run_id)
      .map(({ chat_origin_run_id: _origin, ...attempt }) => attempt)
    const traceIds = [...new Set([runId, ...attempts.map(attempt => attempt.trace_id).filter((id): id is string => Boolean(id))])]
    // A fallback names its parent attempt, which may sit outside this run's rows. Read only those
    // parents, in this tenant, to state why the later attempt left the earlier route.
    const attemptIds = new Set(attempts.map(attempt => attempt.id))
    const missingParentIds = [...new Set(attempts.map(attempt => attempt.parent_attempt_id)
      .filter((id): id is string => Boolean(id) && !attemptIds.has(id as string)))]
    const parentAttempts = missingParentIds.length
      ? await db.selectFrom('ai_provider_attempt as attempt')
        .leftJoin('ai_provider_attempt_outcome as outcome', (join) => join
          .onRef('outcome.attempt_id', '=', 'attempt.id').onRef('outcome.tenant_id', '=', 'attempt.tenant_id'))
        .select(['attempt.id', 'attempt.resolved_provider', 'attempt.resolved_model', 'outcome.reported_model',
          'outcome.terminal_status', 'outcome.http_status', 'outcome.error_code'])
        .where('attempt.tenant_id', '=', tenantId).where('attempt.id', 'in', missingParentIds).execute()
      : []
    const attemptsById = new Map(
      [...attempts, ...parentAttempts].map(attempt => [attempt.id, attempt] as const)
    )
    const routeFallbackOf = (parentAttemptId: string | null) => {
      if (!parentAttemptId) return null
      const parent = attemptsById.get(parentAttemptId)
      if (!parent || !['failed', 'timed_out'].includes(parent.terminal_status ?? '')) return null
      return { from_provider: parent.resolved_provider,
        from_model: parent.reported_model ?? parent.resolved_model,
        http_status: parent.http_status ?? null, error_code: parent.error_code ?? null }
    }
    const [calls, steps, brokers, understanding] = await Promise.all([
      db.selectFrom('ai_call_trace').select(['id', 'trace_id', 'runtime_key', 'provider', 'model', 'protocol',
        'profile_id', 'binding_id', 'status', 'stop_reason', 'input_tokens', 'output_tokens', 'reasoning_tokens',
        'total_tokens', 'request_summary', 'created_at'])
        .where('tenant_id', '=', tenantId).where('trace_id', 'in', traceIds).orderBy('created_at').orderBy('id').execute(),
      readRunDetailSteps(db, tenantId, runId),
      db.selectFrom('tool_broker_run').select(['id', 'capability_id', 'capability_version', 'adapter_key',
        'status', 'requested_by', 'result_json', 'coverage_json', 'metrics_json', 'created_at', 'completed_at'])
        .where('tenant_id', '=', tenantId).where('agent_session_run_id', '=', runId)
        .orderBy('created_at').orderBy('id').execute(),
      run.source_entity_type === 'chat_thread' && run.chat_turn_id && run.source_entity_id
        ? readChatRunUnderstandingDetails(db, { tenantId, userId, threadId: run.source_entity_id,
            sessionId: run.session_id, turnId: run.chat_turn_id, runId }) : Promise.resolve(null),
    ])
    const snapshot = object(run.tool_scope_snapshot_json)
    // Only the last MAIN attempt describes occupancy. Utility/summary calls and run sums do not.
    // Missing usage on that attempt stays unknown; never fall back to an earlier successful call.
    const lastMain = attempts.filter(attempt => attempt.run_id === runId && attempt.runtime_key === 'canonical_agent.chat').at(-1)
    const occupancy = runContextOccupancy(lastMain, snapshot, run.model_id)
    const readsRecorded = hasRecordedRunReadHistory(snapshot)
    const offered = Array.isArray(snapshot.tools) ? snapshot.tools.map(value => {
      const tool = object(value)
      return { name: string(tool.name), status: string(tool.status), schema_hash: string(tool.schema_hash) }
    }) : null
    const withheld = Array.isArray(snapshot.withheld_tools) ? snapshot.withheld_tools.map(value => {
      const tool = object(value)
      return { name: string(tool.name), reason: string(tool.reason), message: string(tool.message) }
    }) : null
    // Resolve labels solely from this reader's already-saved, provenance-bound records.
    // In particular a shared run never contributes another actor's metadata to the index.
    const requestedZone = request.headers['x-user-timezone']
    const timeZone = isValidTimeZone(requestedZone) ? requestedZone : DEFAULT_TIME_ZONE
    const readableByRef = new Map<string, ReturnType<typeof workspaceSourceReferenceTitles>[number]>()
    for (const broker of brokers) {
      if (broker.requested_by !== userId) continue
      const envelope = object(broker.result_json)
      const result = Object.keys(object(envelope.result)).length ? object(envelope.result) : envelope
      for (const source of workspaceSourceReferenceTitles(result, 'de', timeZone)) {
        const prior = readableByRef.get(source.ref)
        if (!prior || prior.title === readableSourceTitle(null, prior.kind)) readableByRef.set(source.ref, source)
      }
    }
    // The visible message already holds the canonical chip labels (including their original
    // timezone and length limits). Reuse them for exact admitted refs, instead of choosing a
    // different historical read's variant. This remains inside the same run/thread read boundary.
    if (run.source_entity_type === 'chat_thread' && readableByRef.size) {
      const messages = await db.selectFrom('chat_messages as message')
        .innerJoin('chat_threads as source_thread', 'source_thread.id', 'message.thread_id')
        .select('message.sources')
        .where('source_thread.tenant_id', '=', tenantId).where('message.thread_id', '=', run.source_entity_id)
        .where(sql<boolean>`message.deleted_at IS NULL`)
        .where('message.agent_session_run_id', '=', runId).orderBy('message.created_at').orderBy('message.id').execute()
      for (const message of messages) {
        let attached: unknown = message.sources
        if (typeof attached === 'string') {
          try { attached = JSON.parse(attached) } catch { continue }
        }
        if (!Array.isArray(attached)) continue
        for (const value of attached) {
          const source = object(value)
          if (typeof source.title !== 'string' || !source.title.trim() || isRawSourceTitle(source.title)) continue
          const refs = [source.entity_id, ...(strings(source.evidence_ids) ?? [])]
          for (const ref of refs) {
            if (typeof ref !== 'string') continue
            const prior = readableByRef.get(ref)
            if (!prior) continue
            const title = readableSourceTitle(source.title, prior.kind)
            if (title !== readableSourceTitle(null, prior.kind)) readableByRef.set(ref, { ...prior, title })
          }
        }
      }
    }
    // Saved citations identify the allowed refs; fresh canonical readers recheck current authority.
    for (const source of await readCurrentChatSourceTitles({ db, tenantId, userId, timeZone, sources: [...readableByRef.values()] })) {
      readableByRef.set(source.ref, source)
    }
    const sources = brokers.map(broker => {
      const envelope = object(broker.result_json)
      const result = Object.keys(object(envelope.result)).length ? object(envelope.result) : envelope
      // A shared chat does not grant this reader the originating actor's provider evidence.
      const mayReadProvenance = broker.requested_by === userId
      const provenance = mayReadProvenance ? object(result.provenance) : {}
      const meta = mayReadProvenance ? object(result.read_adapter_meta) : {}
      const chatSearch = broker.capability_id === 'workspace.read' && meta.query_shape === 'chat.topic_search' &&
        object(meta.authority).entity === 'chat_thread' && object(meta.authority).tenant_scoped === true &&
        object(meta.authority).source_of_truth === 'canonical-chat-read-gateway'
      const timings = object(meta.stage_timings)
      const records = Array.isArray(result.records) ? result.records : []
      // The executed reader, not the requested mode or model prose, establishes search origin.
      // Legacy rows without measured stages can prove meaning ranking only through a saved hit.
      const meaningRanked = timings.semantic_used === 1 ||
        records.some(record => object(object(record).relevance).semantic_indexed === true)
      const chatSearchMethod = meaningRanked ? 'meaning_and_words'
        : timings.semantic_used === 0 ? 'words' : 'unknown'
      // Raw results, intent, arguments, connection refs, errors and arbitrary JSON never leave
      // this route. A retained backing asset is not mistaken for an empty source list.
      return { broker_run_id: broker.id, capability_id: broker.capability_id, status: broker.status,
        provider: string(provenance.provider), resource: string(provenance.resource),
        operation: string(provenance.operation), source_refs: strings(provenance.source_refs),
        ...(chatSearch ? { chat_search: { method: chatSearchMethod,
          semantic_timed_out: timings.semantic_timed_out === 1 } } : {}),
        display_sources: !mayReadProvenance ? null : Array.isArray(provenance.source_refs)
          ? workspaceSourceReferenceTitles(result, 'de', timeZone).map(source => readableByRef.get(source.ref) ?? source)
          : null,
        history: !mayReadProvenance ? 'access_withheld' : readsRecorded || Array.isArray(provenance.source_refs) ? 'recorded' : 'unknown' }
    })
    const knowledgeReads = brokers.filter(broker => broker.adapter_key === 'atomic-units.canonical-agent-context'
      || broker.adapter_key === 'atomic-units.semantic-resolution-facade'
      || broker.capability_id === 'atomic-context.read'
      || object(broker.metrics_json).domain === 'knowledge').map(broker => {
      const coverage = broker.requested_by === userId ? object(broker.coverage_json) : {}
      return { broker_run_id: broker.id, capability_id: broker.capability_id, adapter_key: broker.adapter_key,
        status: broker.status, schema: string(coverage.schema), enabled: boolean(coverage.enabled),
        included_unit_count: number(coverage.included_unit_count), omitted_unit_count: number(coverage.omitted_unit_count),
        omitted_item_count: number(coverage.omitted_item_count), fallback_reason: string(coverage.fallback_reason),
        prompt_budget_cap_chars: number(coverage.prompt_budget_cap_chars), created_at: broker.created_at }
    })
    // Keep every known outcome when another attempt has no usage. Never add both ledgers.
    const sumKnown = (field: 'input_tokens' | 'output_tokens' | 'reasoning_tokens') => {
      const values = attempts.flatMap(attempt => attempt[field] === null ? [] : [Number(attempt[field])])
      return values.length ? values.reduce((total, value) => total + value, 0) : null
    }
    const models = [...new Set([
      ...attempts.filter(attempt => attempt.protocol !== 'openai_embeddings' && attempt.workload !== 'document.page_read')
        .map(attempt => attempt.reported_model ?? attempt.resolved_model),
      ...calls.filter(call => call.protocol !== 'openai_embeddings' && call.runtime_key !== 'document.page_read').map(call => call.model),
    ])]
    const hasProviderUsage = attempts.length > 0
    const promptTokens = hasProviderUsage ? sumKnown('input_tokens') : run.cumulative_prompt_tokens
    const completionTokens = hasProviderUsage ? sumKnown('output_tokens') : run.cumulative_completion_tokens
    const missingUsage = attempts.filter(attempt => attempt.input_tokens === null ||
      (attempt.protocol !== 'openai_embeddings' && attempt.output_tokens === null)).length
    const answer = run.source_entity_type === 'chat_thread' && run.source_entity_id
      ? await readRunAnswer(db, tenantId, { id: run.id, session_id: run.session_id, source_entity_id: run.source_entity_id })
      : null
    const answeredBy = readChatAnsweredBy(object(answer?.message_params).answered_by)
    const sourceOmissions = answer ? (await loadChatSourceOmissions(db, tenantId, [answer])).get(answer.id) ?? null : null
    const savedDetails = answer?.message_params?.details
    const normalizedAnswer = sourceOmissions?.notice && answer?.content && (savedDetails == null || typeof savedDetails === 'string')
      ? splitTrailingChatReplyDetails(answer.content, savedDetails ?? undefined).content : answer?.content ?? null
    // Only the known machine diagnostic is exposed; no arbitrary event payload or source text.
    const coverageWarning = await db.selectFrom('agent_session_event').select('id')
      .where('tenant_id', '=', tenantId).where('run_id', '=', runId)
      .where('event_type', '=', 'runtime.diagnostic.detected')
      .where(sql<boolean>`event_payload ->> 'code' = ${READ_COVERAGE_WARNING_CODE}`).executeTakeFirst()
    // Reuse the owning-resource authorization above. Keep every recorded occurrence, including
    // legacy events; no row limit or claim that historical capture was complete.
    const interventions = await db.selectFrom('agent_session_event')
      .select(['id', 'session_id', 'run_id', 'created_at', 'occurred_at', 'event_payload'])
      .where('tenant_id', '=', tenantId).where('session_id', '=', run.session_id)
      .where('run_id', '=', runId).where('event_type', '=', 'harness.intervention')
      .orderBy('created_at').orderBy('id').execute()
    // A checkpoint alone does not prove a 5.58 intervention. Start from this run's recorded events.
    const compactionEvents = interventions.filter(event => object(event.event_payload).kind === 'compaction')
    const checkpointIds = compactionEvents.flatMap(event => {
      const id = string(object(event.event_payload).checkpoint_id)
      return id && uuid.test(id) ? [id] : []
    })
    const historyDb = db.withTables<{
      agent_session_context_block_archive: Database['agent_session_context_block']
    }>()
    const readCheckpoints = (table: 'agent_session_context_block' | 'agent_session_context_block_archive', ids: string[]) =>
      historyDb.selectFrom(table)
        .select(['id', 'generation', 'created_at',
          sql<unknown>`metadata -> 'compacted_message_count'`.as('message_count'),
          sql<unknown>`metadata -> 'context_budget_report'`.as('context_budget_report'),
          sql<unknown>`metadata -> 'token_count_before_compaction'`.as('token_count_before_compaction')])
        .where('tenant_id', '=', tenantId).where('session_id', '=', run.session_id)
        .where('block_type', 'in', ['transcript_summary', 'conversation_compact']).where('id', 'in', ids).execute()
    const checkpoints = checkpointIds.length ? await readCheckpoints('agent_session_context_block', checkpointIds) : []
    const missingCheckpointIds = checkpointIds.filter(id => !checkpoints.some(row => row.id === id))
    if (missingCheckpointIds.length) checkpoints.push(...await readCheckpoints('agent_session_context_block_archive', missingCheckpointIds))
    const compactions = compactionEvents.map(event => {
      const payload = object(event.event_payload)
      const checkpoint = checkpoints.find(row => row.id === payload.checkpoint_id)
      const reason = string(payload.reason)
      const budget = object(checkpoint?.context_budget_report)
      const trigger = object(checkpoint?.token_count_before_compaction ?? budget.count_before)
      const triggerSource = trigger.source === 'provider' || trigger.source === 'estimate' ? trigger.source : null
      const triggerTotal = triggerSource ? tokenCount(trigger.inputTokens) : null
      const boundedTriggerCount = (value: unknown) => {
        const count = tokenCount(value)
        return triggerTotal !== null && count !== null && count <= triggerTotal ? count : null
      }
      const replacementKind = reason === 'read_reference_projection' || reason === 'read_notes_projection'
        ? 'pointers' : budget.replacement_kind === 'full_compaction' || budget.outcome === 'full_compaction'
          ? 'full_compaction' : budget.outcome === 'not_sent' ? 'none' : null
      return { event_id: event.id, occurred_at: event.occurred_at ?? event.created_at,
        checkpoint_id: checkpoint?.id ?? null, generation: checkpoint?.generation ?? null,
        message_count: number(checkpoint?.message_count),
        reason: reason && ['transcript_budget', 'provider_context_capacity', 'read_notes_projection', 'read_reference_projection'].includes(reason) ? reason : null,
        tokens_before: payload.size_unit === 'estimated_tokens' ? tokenCount(payload.size_before) : null,
        tokens_after: payload.size_unit === 'estimated_tokens' ? tokenCount(payload.size_after) : null,
        size_counting_source: payload.size_unit === 'estimated_tokens' ? 'estimate' : null,
        configured_threshold_tokens: tokenCount(budget.configured_threshold_tokens),
        effective_threshold_tokens: tokenCount(budget.effective_threshold_tokens),
        trigger_count_source: triggerSource,
        trigger_input_tokens: triggerTotal,
        trigger_cached_input_tokens: triggerSource === 'provider' ? boundedTriggerCount(trigger.cachedInputTokens) : null,
        trigger_new_input_tokens: triggerSource === 'provider' ? boundedTriggerCount(trigger.newInputTokens) : null,
        replacement_kind: replacementKind,
        note_status: ['failed', 'empty', 'unfinished', 'written', 'sources_changed', 'not_asked'].includes(String(budget.note_status))
          ? string(budget.note_status) : null,
        model_window_too_small: boolean(budget.model_window_too_small),
        // No existing authorized pre-generation original reader: do not invent a link to a
        // different/current view, or add a new source read path just for this disclosure.
      }
    })
    const receiptScope = run.receipt_user_id === userId && run.source_entity_type === 'chat_thread' && run.chat_turn_id
      ? { tenantId, userId, sessionId: run.session_id, threadId: run.source_entity_id,
        turnId: run.chat_turn_id, sourceRunId: run.id } : null
    const automatic = receiptScope ? await readChatAutomaticMemoryReceipt(db, receiptScope) : []
    const originals = new Map(automatic.filter(entry => entry.source.source_quote)
      .map(entry => [entry.unit_id, entry.source] as const))
    const memoryPass = receiptScope ? await readMemoryPass(db, receiptScope, automatic, originals) : null
    const executed = steps.map(step => searchStepDetails(step, run.receipt_user_id === userId, originals))
    const receiptSteps = executed.flatMap(step => Array.isArray(step.entries)
      ? [{ step, entries: step.entries.map(object) }] : [])
    const checkedEntries = await recheckHistoricalMemoryReceiptEntries(db, { tenantId, userId },
      receiptSteps.flatMap(({ entries }) => entries))
    let offset = 0
    for (const { step, entries } of receiptSteps) {
      step.entries = checkedEntries.slice(offset, offset + entries.length)
      offset += entries.length
    }
    const waitingSaves = receiptScope ? projectInterruptedSaves(steps, executed, run) : false
    const details = {
      memory_pass: waitingSaves ? { status: null, reason: null, entries: automatic, ...memoryPass, saving: true } : memoryPass,
      compactions,
      harness_interventions: {
        history: 'recorded_events_only',
        events: interventions.map(({ event_payload, ...event }) => ({ ...event, ...interventionMetadata(event_payload) })),
      },
      web_read_history: chatWebReadHistory(brokers, userId),
      read_coverage_warning: Boolean(coverageWarning),
      understanding,
      answered_by: answeredBy,
      source_omissions: projectChatSourceOmissionsToContent(sourceOmissions, answer?.content ?? null, normalizedAnswer),
      run: { id: run.id, session_id: run.session_id, source_entity_type: run.source_entity_type,
        source_entity_id: run.source_entity_id, run_type: run.run_type, execution_mode: run.execution_mode,
        stop_reason: run.stop_reason, started_at: run.started_at, finished_at: run.finished_at },
      model: { configured_model_id: run.model_id,
        configured_model_label: modelLabel(run.model_id), history: attempts.length || calls.length ? 'recorded' : 'unknown',
        // Provider-reported model is authoritative where present, then resolved dispatch model.
        actual_models: models,
        actual_model_labels: [...new Set(models.map(modelLabel).filter((model): model is string => model !== null))] },
      tokens: { prompt: promptTokens, completion: completionTokens,
        ...occupancy,
        reasoning: hasProviderUsage ? sumKnown('reasoning_tokens') : null,
        missing_usage_calls: missingUsage, total_calls: attempts.length,
        source: hasProviderUsage ? 'ai_provider_attempt_outcome' : 'agent_session_run', provider_usage: attempts },
      provider_calls: recorded.map(attempt => ({
        role: run.source_entity_type === 'chat_thread' && attempt.runtime_key !== 'canonical_agent.chat'
          ? 'helper' : 'execution',
        id: attempt.id, trace_id: attempt.trace_id, runtime_key: attempt.runtime_key,
        provider: attempt.resolved_provider, model: attempt.reported_model ?? attempt.resolved_model,
        workload: attempt.workload, purpose_key: attempt.workload,
        route: classifyAttemptRoute(attempt),
        route_fallback: routeFallbackOf(attempt.parent_attempt_id),
        model_label: modelLabel(attempt.reported_model ?? attempt.resolved_model), protocol: attempt.protocol,
        profile_id: attempt.profile_id, binding_id: attempt.binding_id,
        status: ['failed', 'timed_out'].includes(attempt.terminal_status ?? '') ? 'error' : attempt.terminal_status,
        stop_reason: attempt.terminal_status, input_tokens: attempt.input_tokens,
        output_tokens: attempt.output_tokens, reasoning_tokens: attempt.reasoning_tokens, total_tokens: attempt.total_tokens,
        thinking: { enabled: null, reasoning_effort_configured: null, budget: null, history: 'unknown' },
        created_at: attempt.started_at,
      })),
      calls: calls.map(call => {
        const summary = object(call.request_summary)
        return { id: call.id, trace_id: call.trace_id, runtime_key: call.runtime_key, provider: call.provider,
          model: call.model, model_label: modelLabel(call.model), protocol: call.protocol, profile_id: call.profile_id, binding_id: call.binding_id,
          status: call.status, stop_reason: call.stop_reason, input_tokens: call.input_tokens,
          output_tokens: call.output_tokens, reasoning_tokens: call.reasoning_tokens, total_tokens: call.total_tokens,
          thinking: { enabled: boolean(summary.has_thinking) ?? boolean(summary.has_reasoning), reasoning_effort_configured: boolean(summary.has_reasoning_effort),
            budget: number(summary.thinking_budget), history: typeof summary.has_thinking === 'boolean' || typeof summary.has_reasoning === 'boolean' ? 'recorded' : 'unknown' },
          created_at: call.created_at }
      }),
      tools: { offered, withheld, history: offered !== null && withheld !== null ? 'recorded' : 'unknown', executed },
      sources: { history: readsRecorded || sources.length && sources.every(source => source.history === 'recorded') ? 'recorded' : 'unknown', reads: sources },
      knowledge: { history: readsRecorded || knowledgeReads.length ? 'recorded' : 'unknown', reads: knowledgeReads },
      settings: { prompt_hash: run.prompt_hash,
        prompt_id: answeredBy?.prompt_id ?? (run.prompt_hash ? `run-system:sha256:${run.prompt_hash}` : null),
        prompt_id_history: answeredBy?.prompt_id ? 'recorded' : run.prompt_hash ? 'recorded_run_hash' : 'unknown',
        policy_id: run.policy_id, tool_scope_hash: run.tool_scope_hash,
        semantic_tool_names: strings(object(snapshot.semantic_broker_surface).actual_tool_names),
        history: 'Only persisted run and dispatch settings are shown; unavailable historical fields are null or unknown.' },
      completeness: { rows: 'all_persisted_for_authorized_run', historical_capture: 'not_guaranteed',
        note: 'Missing traces or receipts mean unknown, not that no call, source or knowledge read occurred.' },
    }
    // A task run is visible to the workspace; what it read is for the member whose rights it used.
    // Every tool call names him. Without a call nobody is known, and the contents stay out.
    const ownContent = run.source_entity_type !== 'task' ||
      (brokers.length > 0 && brokers.every((broker) => broker.requested_by === userId))
    if (ownContent) return reply.send(details)
    return reply.send({
      ...details,
      content_hidden: true,
      memory_pass: undefined,
      compactions: [],
      harness_interventions: { ...details.harness_interventions, events: [] },
      web_read_history: chatWebReadHistory([], userId),
      read_coverage_warning: false,
      understanding: null,
      source_omissions: null,
      tokens: { ...details.tokens,
        provider_usage: attempts.map((attempt) => ({ ...attempt, provider_error_message: null })) },
      tools: { ...details.tools, executed: [] },
      sources: { history: 'unknown', reads: [] },
      knowledge: { history: 'unknown', reads: [] },
      completeness: { ...details.completeness,
        note: 'What this task run read is shown only to the member whose rights it used.' },
    })
  })
}
