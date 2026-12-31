import { listPresentationFactStepsPage, getPresentationEvidenceRuns, getPresentationVerifiedLegacyRuns, agentSessionScope, lockAgentSession, lockAgentSessionRun, lockPresentationRecoveryRun, releasePresentationRecoverySession } from '../../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import type { CanonicalChatRunCommitAuthority } from '../../coreengine/types'
import { pendingEventUuidReference } from './pendingEventUuidReference'

type Db = Kysely<Database> | Transaction<Database>
type Cause = { id: string; session_id: string; event_payload: unknown; created_at: Date }
const EVENT = 'session.presentation_finished'
const KEY = 'presentation_completion_delivery'
export const PRESENTATION_COMPLETION_MAX_ATTEMPTS = 3
// Same exponential delay as the existing queue policy (queues/index.ts). The inbox owns these
// retries; BullMQ's chat queue has singleAttempt=true, so retries cannot multiply.
export const presentationCompletionBackoffMs = (attempts: number) => 2000 * 2 ** Math.max(0, attempts - 1)

function record(value: unknown): Record<string, any> {
  if (typeof value === 'string') {
    // A refused writer step stores its tool_result as prose; that is no record, never a sweep failure.
    try { return record(JSON.parse(value)) } catch { return {} }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
}

export interface PresentationCompletionReceipt {
  run_ids: string[]
  message_id: string | null
  state: 'attempting' | 'pending' | 'delivered' | 'exhausted' | 'blocked'
  failed_run_id?: string
  available_at?: string
}

async function event(db: Db, tenantId: string, sessionId: string, runId: string, jobId: string,
  eventType: string, receipt: PresentationCompletionReceipt, now: Date) {
  await db.insertInto('agent_session_event').values({
    id: randomUUID(), tenant_id: tenantId, session_id: sessionId, run_id: runId,
    event_type: eventType, event_payload: { job_id: jobId, ...receipt,
      max_attempts: PRESENTATION_COMPLETION_MAX_ATTEMPTS }, created_at: now,
    event_id: null, step_id: null, occurred_at: now, expected_next_within_ms: null, sequence: null,
  }).execute()
}

async function lockedJob(db: Db, tenantId: string, cause: Cause) {
  const payload = record(cause.event_payload)
  if (typeof payload.job_id !== 'string') throw new Error('PRESENTATION_COMPLETION_JOB_DENIED')
  const job = await db.selectFrom('ai_knowledge_job').select(['id', 'user_id', 'status', 'metadata_json'])
    .where('tenant_id', '=', tenantId).where('id', '=', payload.job_id)
    .where('job_type', '=', 'audio_presentation').forUpdate().executeTakeFirst()
  const state = record(job?.metadata_json)
  const origin = record(state.origin)
  if (!job || !['done', 'partial', 'failed'].includes(job.status) || job.status !== payload.outcome ||
      job.user_id !== payload.requested_by_user_id || origin.kind !== 'chat' ||
      origin.session_id !== cause.session_id || origin.run_id !== payload.source_run_id ||
      origin.conversation_id !== payload.thread_id) throw new Error('PRESENTATION_COMPLETION_JOB_DENIED')
  return { job, state, payload }
}

/** Legacy adoption requires exact job/cause evidence, never elapsed time or a nearby reply. */
async function receiptForJob(db: Db, tenantId: string, cause: Cause, state: Record<string, any>, threadId: string) {
  if (state[KEY]) return state[KEY] as PresentationCompletionReceipt
  const payload = record(cause.event_payload)
  const applicationRunId = record(payload.session_wake_cause_application).run_id
  const first = await listPresentationFactStepsPage(agentSessionScope(tenantId, db), cause.session_id, payload.job_id)
  const steps = [...first.rows]
  let after = first.next
  while(after) {const page=await listPresentationFactStepsPage(agentSessionScope(tenantId, db),cause.session_id,payload.job_id,{after});steps.push(...page.rows);after=page.next}
  const evidenceIds = [...new Set([...steps.map(step => step.run_id),
    ...(typeof applicationRunId === 'string' ? [applicationRunId] : [])])]
  const runs = evidenceIds.length ? await getPresentationEvidenceRuns(agentSessionScope(tenantId, db), cause.session_id, evidenceIds) : []
  const messages = steps.flatMap(step => {
    const result = record(record(step.result_json).tool_result)
    const message = record(result.message)
    return step.result_status === 'success' && result.status === 'success' && typeof message.id === 'string'
      ? [{ id: message.id, runId: step.run_id }] : []
  }).filter(message => runs.some(run => run.id === message.runId))
  const message = messages.length ? await db.selectFrom('chat_messages').select(['id', 'agent_session_run_id'])
    .where('thread_id', '=', threadId).where('role', '=', 'assistant').where('semantic_type', '=', 'plain')
    .where('agent_session_id', '=', cause.session_id).where('id', 'in', messages.map(message => message.id))
    .orderBy('created_at', 'asc').executeTakeFirst() : undefined
  const provenMessage = message && messages.some(candidate => candidate.id === message.id && candidate.runId === message.agent_session_run_id)
  return { run_ids: runs.map(run => run.id), message_id: provenMessage ? message.id : null,
    state: provenMessage ? 'delivered' : runs.length ? 'attempting' : 'blocked' } as PresentationCompletionReceipt
}

async function saveReceipt(db: Db, tenantId: string, jobId: string, state: Record<string, any>, receipt: PresentationCompletionReceipt) {
  await db.updateTable('ai_knowledge_job').set({ metadata_json: JSON.stringify({ ...state, [KEY]: receipt }) })
    .where('tenant_id', '=', tenantId).where('id', '=', jobId).where('job_type', '=', 'audio_presentation').execute()
}

/** Called within the inbox's locked session/run/cause transaction, before the model sees a job. */
export async function claimPresentationCompletionWake(db: Db, input: {
  tenantId: string; sessionId: string; runId: string; cause: Cause; now: Date
}): Promise<boolean> {
  const { job, state, payload } = await lockedJob(db, input.tenantId, input.cause)
  const receipt = await receiptForJob(db, input.tenantId, input.cause, state, payload.thread_id)
  if (receipt.state === 'blocked') {
    await saveReceipt(db, input.tenantId, job.id, state, receipt)
    await db.updateTable('agent_session_pending_event').set({ event_payload: { ...payload,
      presentation_completion_blocked: 'legacy_association_unknown' } })
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.cause.id).execute()
    if (!state[KEY]) await event(db, input.tenantId, input.sessionId, input.runId, job.id,
      'presentation.completion_blocked', receipt, input.now)
    return false
  }
  if (receipt.message_id || receipt.state === 'exhausted') return false
  const previousIds = receipt.run_ids.filter(id => id !== input.runId)
  if (!receipt.run_ids.includes(input.runId) && previousIds.length >= PRESENTATION_COMPLETION_MAX_ATTEMPTS) return false
  // A legacy unmarked current run was already included by receiptForJob. It must still obey cap.
  if (previousIds.length >= PRESENTATION_COMPLETION_MAX_ATTEMPTS) return false
  const newlyClaimed = !state[KEY] || !receipt.run_ids.includes(input.runId)
  receipt.run_ids = [...new Set([...previousIds, input.runId])]
  receipt.state = 'attempting'
  await saveReceipt(db, input.tenantId, job.id, state, receipt)
  if (newlyClaimed) await event(db, input.tenantId, input.sessionId, input.runId, job.id,
    'presentation.completion_attempt', receipt, input.now)
  return true
}

/** Generic durable run outcomes cannot consume a presentation until its message committed. */
export async function hasPersistedPresentationCompletion(db: Db, tenantId: string, cause: Cause): Promise<boolean> {
  const { state, payload } = await lockedJob(db, tenantId, cause)
  const receipt = await receiptForJob(db, tenantId, cause, state, payload.thread_id)
  return Boolean(receipt.message_id)
}

export interface PresentationMessageFence {
  jobs: Array<{ id: string; state: Record<string, any>; receipt: PresentationCompletionReceipt }>
  existingMessageId: string | null
}

/** Runs in ChatService's message-insert transaction. Lock order matches SessionWakeInbox:
 * session -> exact live run -> causes -> jobs. The job receipt serializes duplicate cause rows. */
export async function lockPresentationCompletionMessage(db: Db, input: {
  tenantId: string; threadId: string; authority: CanonicalChatRunCommitAuthority; now: Date
}): Promise<PresentationMessageFence | null> {
  const a = input.authority
  if (a.turnId) return null
  const session = await lockAgentSession(agentSessionScope(input.tenantId, db), a.sessionId)
  const run = await lockAgentSessionRun(agentSessionScope(input.tenantId, db), a.sessionId, a.runId)
  if (a.tenantId !== input.tenantId || !session || session.source_entity_type !== 'chat_thread' ||
      session.source_entity_id !== input.threadId || session.active_run_id !== a.runId || !run || run.finished_at ||
      (run.lease_owner && (run.lease_owner !== a.leaseOwner || Number(run.lease_generation) !== a.leaseGeneration ||
        !run.lease_expires_at || run.lease_expires_at <= input.now))) {
    throw new Error('PRESENTATION_COMPLETION_RUN_FENCED')
  }
  const causes = await db.selectFrom('agent_session_pending_event').select(['id', 'session_id', 'event_payload', 'created_at'])
    .where('tenant_id', '=', input.tenantId).where('session_id', '=', a.sessionId)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM ai_knowledge_job AS job
      WHERE job.tenant_id = ${input.tenantId}
        AND job.id = ${pendingEventUuidReference('agent_session_pending_event', 'job_id')}
        AND job.metadata_json -> 'presentation_completion_delivery' -> 'run_ids' @> ${JSON.stringify([a.runId])}::jsonb
        AND job.status = agent_session_pending_event.event_payload ->> 'outcome')`)
    .where('event_type', '=', EVENT).orderBy('id', 'asc').forUpdate().execute()
  const jobs: PresentationMessageFence['jobs'] = []
  for (const cause of causes) {
    const { job, state, payload } = await lockedJob(db, input.tenantId, cause)
    const receipt = await receiptForJob(db, input.tenantId, cause, state, payload.thread_id)
    if (payload.thread_id !== input.threadId || !receipt.run_ids.includes(a.runId)) continue
    if (receipt.state === 'exhausted') throw new Error('PRESENTATION_COMPLETION_ATTEMPTS_EXHAUSTED')
    if (!jobs.some(existing => existing.id === job.id)) jobs.push({ id: job.id, state, receipt })
  }
  if (!jobs.length) return null
  const messageIds = [...new Set(jobs.map(job => job.receipt.message_id).filter((id): id is string => Boolean(id)))]
  if (messageIds.length && (messageIds.length !== 1 || jobs.some(job => !job.receipt.message_id))) {
    throw new Error('PRESENTATION_COMPLETION_PARTIAL_DUPLICATE_DENIED')
  }
  return { jobs, existingMessageId: messageIds[0] ?? null }
}

export async function commitPresentationCompletionMessage(db: Db, input: {
  tenantId: string; sessionId: string; runId: string; messageId: string; fence: PresentationMessageFence; now: Date
}) {
  for (const job of input.fence.jobs) {
    const receipt: PresentationCompletionReceipt = { ...job.receipt, message_id: input.messageId, state: 'delivered' }
    await saveReceipt(db, input.tenantId, job.id, job.state, receipt)
    await event(db, input.tenantId, input.sessionId, input.runId, job.id,
      'presentation.completion_delivered', receipt, input.now)
  }
}

/** Root can call this exact service for one old job. The normal watchdog calls it for terminal
 * consumer sessions. No provider call or prose: the existing heartbeat dispatches the same cause. */
export async function recoverPresentationCompletionWakes(db: Kysely<Database>, input: {
  tenantId: string; sessionId: string; runId?: string | null; jobId?: string; now?: Date
  /** Root-only explicit history from exact retained run/cause evidence; never a model payload. */
  verifiedLegacyRunIds?: readonly string[]
}): Promise<boolean> {
  if (input.verifiedLegacyRunIds?.length && !input.jobId) throw new Error('PRESENTATION_COMPLETION_LEGACY_JOB_REQUIRED')
  return db.transaction().execute(async trx => {
    const now = input.now ?? new Date()
    const session = await lockAgentSession(agentSessionScope(input.tenantId, trx), input.sessionId)
    if (!session || ['cancelled', 'paused'].includes(session.status)) return false
    const run = await lockPresentationRecoveryRun(agentSessionScope(input.tenantId, trx), input.sessionId, input.runId)
    if (!run?.finished_at || run.run_type !== 'heartbeat' || run.chat_turn_id) return false
    if (session.active_run_id && session.active_run_id !== run.id) {
      const active = await lockAgentSessionRun(agentSessionScope(input.tenantId, trx), input.sessionId, session.active_run_id)
      if (!active?.finished_at) return false
    }
    let query = trx.selectFrom('agent_session_pending_event').select(['id', 'session_id', 'event_payload', 'created_at'])
      .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId).where('event_type', '=', EVENT)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM ai_knowledge_job AS job
        WHERE job.tenant_id = ${input.tenantId}
          AND job.id = ${pendingEventUuidReference('agent_session_pending_event', 'job_id')}
          AND job.status = agent_session_pending_event.event_payload ->> 'outcome')`)
    if (input.jobId) query = query.where(sql<boolean>`event_payload ->> 'job_id' = ${input.jobId}`)
    const causes = await query.orderBy('id', 'asc').forUpdate().execute()
    let owned = false
    let exhaustedCompletion = false
    let nextWake: Date | null = null
    const seen = new Set<string>()
    for (const cause of causes) {
      const { job, state, payload } = await lockedJob(trx, input.tenantId, cause)
      if (cause.created_at > run.finished_at) continue
      let receipt = await receiptForJob(trx, input.tenantId, cause, state, payload.thread_id)
      if (input.verifiedLegacyRunIds?.length && !receipt.message_id) {
        const verified = await getPresentationVerifiedLegacyRuns(agentSessionScope(input.tenantId, trx), input.sessionId, input.verifiedLegacyRunIds, cause.created_at)
        if (verified.length !== new Set(input.verifiedLegacyRunIds).size) throw new Error('PRESENTATION_COMPLETION_LEGACY_HISTORY_DENIED')
        receipt = { ...receipt, run_ids: [...new Set([...receipt.run_ids, ...verified.map(row => row.id)])], state: 'attempting' }
      }
      if (receipt.state === 'blocked') continue
      if (!receipt.run_ids.includes(run.id)) continue
      owned = true
      if (receipt.message_id || receipt.state === 'exhausted') {
        exhaustedCompletion ||= receipt.state === 'exhausted'
        await saveReceipt(trx, input.tenantId, job.id, state, receipt)
        await trx.updateTable('agent_session_pending_event').set({ processed_at: now, disposition: 'consumed' })
          .where('tenant_id', '=', input.tenantId).where('id', '=', cause.id)
          .where('processed_at', 'is', null).execute()
        continue
      }
      const exhausted = receipt.run_ids.length >= PRESENTATION_COMPLETION_MAX_ATTEMPTS
      exhaustedCompletion ||= exhausted
      const availableAt = new Date(run.finished_at.getTime() + presentationCompletionBackoffMs(receipt.run_ids.length))
      const changed = receipt.failed_run_id !== run.id
      receipt.state = exhausted ? 'exhausted' : 'pending'
      receipt.failed_run_id = run.id
      receipt.available_at = availableAt.toISOString()
      await saveReceipt(trx, input.tenantId, job.id, state, receipt)
      await trx.updateTable('agent_session_pending_event').set({
        processed_at: exhausted ? now : null,
        disposition: exhausted ? 'consumed' : null,
        event_payload: { ...payload, presentation_completion_blocked: null, session_wake_cause: {
          ...record(payload.session_wake_cause), available_at: availableAt.toISOString() } },
      }).where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId).where('id', '=', cause.id).execute()
      if (!exhausted && (!nextWake || availableAt < nextWake)) nextWake = availableAt
      if (changed && !seen.has(job.id)) await event(trx, input.tenantId, input.sessionId, run.id, job.id,
        exhausted ? 'presentation.completion_exhausted' : 'presentation.completion_rearmed', receipt, now)
      seen.add(job.id)
    }
    if (owned) {
      // Preserve every other inbox cause, including legitimate user messages and earlier timers.
      const pending = await trx.selectFrom('agent_session_pending_event').select('event_payload')
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('processed_at', 'is', null).execute()
      for (const row of pending) {
        const payload = record(row.event_payload)
        if (payload.presentation_completion_blocked === 'legacy_association_unknown') continue
        const date = new Date(String(record(payload.session_wake_cause).available_at))
        if (Number.isFinite(date.getTime()) && (!nextWake || date < nextWake)) nextWake = date
      }
      await releasePresentationRecoverySession(agentSessionScope(input.tenantId, trx), input.sessionId, { status: nextWake ? 'yielding' : exhaustedCompletion ? 'failed' : session.status, lock_status: 'idle', active_run_id: null, awaiting_input: false, next_recheck_at: nextWake, updated_at: now })
    }
    return owned
  })
}
