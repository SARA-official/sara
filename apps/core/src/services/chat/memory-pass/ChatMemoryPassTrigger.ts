import { OWNER_FEEDBACK_NO_REPLY } from '../ChatOwnerFeedbackSource'
import { agentSessionScope, listMemoryCommitStepsPage } from '../../../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { DatabaseConnectionScope } from '../../../config/database-connection-scope'
import { noteLogolyticsMemoryPassDispatch } from '../../../observability/logolytics'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { CHAT_MEMORY_PASS_DEFAULTS, CHAT_MEMORY_PASS_SETTING_KEY } from '../../../settings/paretoRegistry'
import { TenantSettingsService } from '../../TenantSettingsService'
import { readMemoryPassBackgroundCheckpoint, validMemoryPassCheckpointMode } from './ChatMemoryPassBackground'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { chatMessageSender } from '../ChatMessageSender'
import { leaveMemoryPassToSuccessor, memoryPassStopSignal } from './ChatMemoryPassHandover'

export const CHAT_MEMORY_PASS_VARIANT = 'chat_memory_pass' as const
const runningChatMemoryPasses = new Map<number, { turn_id: string; started_at: string }>()
let nextChatMemoryPassId = 0

export function listRunningChatMemoryPasses(): Array<{ turn_id: string; started_at: string }> {
  return Array.from(runningChatMemoryPasses.values(), (pass) => ({ ...pass }))
}
export interface ChatMemoryPassFlags { enabled: boolean; dry_run: boolean; catalog_variant: boolean }
/** This catalogue replaces the automatic classic writer, not just its visible tools. */
export const chatMemoryPassOwnsKnowledge = (flags: ChatMemoryPassFlags) => flags.enabled && !flags.dry_run && flags.catalog_variant
export interface ChatMemoryPassSource {
  /** One source-bound repair, selected by the authenticated recovery route. */
  ruleRepair?: { preferenceUnitId: string; key: string; retryOfJobId?: string }
  /** Server-only real handoff boundary; never a final answer or an evidence quote. */
  backgroundCheckpointId?: string
  /** One historical notebook split per original run; internal only. */
  splitHistorical?: true
  /** Server-admitted system-fault recovery. One active governed recovery per completed turn. */
  recoveryAttempt?: number
  /** Internal checkpoint purpose; never a tool argument. */
  compactionId?: string
  tenantId: string; turnId: string; sessionId: string; sourceRunId: string
  /** The feedback input is the source boundary for a terminal turn with no assistant message. */
  ownerFeedbackNoReply?: true
  threadId: string; requestedByUserId: string; userMessageId: string; replyMessageId: string
}

export function validMemoryPassReplyBoundary(source: ChatMemoryPassSource) {
  return !source.ownerFeedbackNoReply || (source.replyMessageId === source.userMessageId &&
    !source.backgroundCheckpointId && !source.compactionId && !source.recoveryAttempt &&
    !source.splitHistorical && !source.ruleRepair)
}

export async function readChatMemoryPassFlags(db: Kysely<Database>, tenantId: string): Promise<ChatMemoryPassFlags> {
  const value = await new TenantSettingsService(db).getSetting<Partial<ChatMemoryPassFlags>>(tenantId, CHAT_MEMORY_PASS_SETTING_KEY)
  return resolveChatMemoryPassFlags(value)
}

export function resolveChatMemoryPassFlags(value: Partial<ChatMemoryPassFlags> | null): ChatMemoryPassFlags {
  return {
    enabled: typeof value?.enabled === 'boolean' ? value.enabled : CHAT_MEMORY_PASS_DEFAULTS.enabled,
    dry_run: typeof value?.dry_run === 'boolean' ? value.dry_run : CHAT_MEMORY_PASS_DEFAULTS.dry_run,
    catalog_variant: typeof value?.catalog_variant === 'boolean' ? value.catalog_variant : CHAT_MEMORY_PASS_DEFAULTS.catalog_variant,
  }
}

export const chatMemoryPassRunId = (tenantId: string, turnId: string, compactionId?: string, recoveryAttempt?: number, backgroundCheckpointId?: string, splitHistoricalSourceRunId?: string) =>
  splitHistoricalSourceRunId ? runtimeEventDedupId('chat-memory-pass-split-historical-run', tenantId, splitHistoricalSourceRunId)
    : backgroundCheckpointId ? runtimeEventDedupId('chat-memory-pass-background-run', tenantId, turnId, backgroundCheckpointId)
    : recoveryAttempt ? runtimeEventDedupId('chat-memory-pass-recovery-run', tenantId, turnId, String(recoveryAttempt))
    : compactionId ? runtimeEventDedupId('chat-memory-pass-compaction-run', tenantId, turnId, compactionId)
    : runtimeEventDedupId('chat-memory-pass-run', tenantId, turnId)

export const chatMemoryPassSourceRunId = (source: ChatMemoryPassSource) => source.ruleRepair
  ? runtimeEventDedupId('chat-memory-pass-rule-repair-run', source.tenantId, source.turnId, source.ruleRepair.key,
    ...(source.ruleRepair.retryOfJobId ? [source.ruleRepair.retryOfJobId] : []))
  : chatMemoryPassRunId(
  source.tenantId, source.turnId, source.compactionId, source.recoveryAttempt, source.backgroundCheckpointId,
  source.splitHistorical ? source.sourceRunId : undefined)

export const chatMemoryPassRuleRepairJobKey = (turnId: string, repair: NonNullable<ChatMemoryPassSource['ruleRepair']>) =>
  `chat-memory-pass:rule-repair:${turnId}:${repair.key}${repair.retryOfJobId ? `:${repair.retryOfJobId}` : ''}`

/** Queue and immediately attempt the SAME prepared job; prepared.advance owns later recovery. */
export async function ensureChatMemoryPassJob(db: Kysely<Database>, source: ChatMemoryPassSource): Promise<string | null> {
  if (source.splitHistorical && !(await import('./ChatMemoryPassHistoricalSplit')).HISTORICAL_SPLIT_QUOTES_READY) throw new Error('CHAT_NOTE_SPLIT_REQUIRES_S9')
  if (!validMemoryPassCheckpointMode(source) || !validMemoryPassReplyBoundary(source)) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  if (source.recoveryAttempt !== undefined && ((!Number.isSafeInteger(source.recoveryAttempt) || source.recoveryAttempt < 1) || source.compactionId)) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  if (source.splitHistorical && (source.compactionId || source.recoveryAttempt || source.backgroundCheckpointId)) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  if (source.ruleRepair && (source.compactionId || source.recoveryAttempt || source.backgroundCheckpointId || source.splitHistorical))
    throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  const historical = source.splitHistorical
    ? await (await import('./ChatMemoryPassHistoricalSplit')).readHistoricalSplitRun(db, source) : null
  const recovery = source.recoveryAttempt !== undefined
    ? await (await import('./ChatMemoryPassRecovery')).readChatMemoryPassRecoverySource(db, {tenantId:source.tenantId,userId:source.requestedByUserId,turnId:source.turnId, recoveryAttempt:source.recoveryAttempt}) : null
  if (recovery && Object.keys(recovery.source).some(key => recovery.source[key as keyof ChatMemoryPassSource] !== source[key as keyof ChatMemoryPassSource])) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  const flags = await readChatMemoryPassFlags(db, source.tenantId)
  if (!flags.enabled) return null
  const turn = source.backgroundCheckpointId ? await readMemoryPassBackgroundCheckpoint(db, source) : await db.selectFrom('chat_turn').select('id')
    .where('tenant_id', '=', source.tenantId).where('id', '=', source.turnId)
    .where('agent_session_id', '=', source.sessionId).where('thread_id', '=', source.threadId)
    .where('requested_by_user_id', '=', source.requestedByUserId)
    .where('user_message_id', '=', source.userMessageId)
    .$if(Boolean(source.ownerFeedbackNoReply), q => q.where('final_message_id', 'is', null))
    .$if(!source.ownerFeedbackNoReply, q => q.where('final_message_id', '=', source.replyMessageId))
    .where('status', '=', 'completed').where('terminal_reason', '=',
      source.ownerFeedbackNoReply ? OWNER_FEEDBACK_NO_REPLY : 'assistant_reply_persisted')
    .where('cancel_requested_at', 'is', null)
    .$if(!source.ownerFeedbackNoReply && !source.compactionId && !source.splitHistorical && !source.ruleRepair,
      q => q.where(eb => eb.not(eb.exists(
        eb.selectFrom('agent_session_run as source_run').select('source_run.id')
          .whereRef('source_run.tenant_id', '=', 'chat_turn.tenant_id')
          .whereRef('source_run.session_id', '=', 'chat_turn.agent_session_id')
          .whereRef('source_run.chat_turn_id', '=', 'chat_turn.id')
          .where('source_run.id', '=', source.sourceRunId)
          .where(sql<string>`source_run.tool_scope_snapshot_json->>'chat_context'`, '=', 'onboarding'),
      ))))
    .executeTakeFirst()
  if (!turn) return null
  // Compaction and explicit maintenance passes keep their existing lifecycle. A normal
  // turn (including its background checkpoint) needs at least one speaking input.
  if (!source.compactionId && !source.splitHistorical && !source.recoveryAttempt && !source.ruleRepair) {
    const inputs = await db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .select(['message.id', 'message.role', 'message.created_at', 'message.message_params'])
      .where('thread.tenant_id', '=', source.tenantId).where('message.thread_id', '=', source.threadId)
      .where(eb => eb.or([
        eb('message.id', '=', source.userMessageId),
        eb.and([eb('message.chat_turn_id', '=', source.turnId), eb('message.role', '=', 'user')]),
      ])).execute()
    let hasSpeaker = false, currentSpeaksForOwner = false
    for (const message of inputs) {
      const sender = await chatMessageSender(db, { ...message, tenant_id: source.tenantId })
      if (sender === 'owner' || sender === 'owner_attributed' || sender === 'owner_delegate' || sender === 'agent') hasSpeaker = true
      if (message.id === source.userMessageId && (sender === 'owner' || sender === 'owner_attributed')) currentSpeaksForOwner = true
    }
    // The early background checkpoint admits only owner statements of the current u0;
    // an agent or delegate input is handled by the final pass after delivery.
    if (source.backgroundCheckpointId && hasSpeaker && !currentSpeaksForOwner) return null
    if (!hasSpeaker) {
      // The final turn dispatch emits one count; background checkpoints do not double count it.
      if (!source.backgroundCheckpointId) console.info(JSON.stringify({ metric: 'chat.memory_pass.skipped_machine_turn', count: 1, tenant_id: source.tenantId, turn_id: source.turnId }))
      return null
    }
  }
  const ledger = new PreparedWorkLedgerService(db)
  const job = await ledger.ensure({
    tenantId: source.tenantId, lane: 'prepared.atomic_unit', jobVersion: CHAT_MEMORY_PASS_VARIANT,
    sourceJobTable: 'chat_turn', sourceJobId: source.turnId, requirementKey: null,
    sourceHash: createHash('sha256').update(`${source.turnId}:${source.replyMessageId}`).digest('hex'),
    idempotencyKey: source.ruleRepair ? chatMemoryPassRuleRepairJobKey(source.turnId, source.ruleRepair)
      : source.splitHistorical ? `chat-memory-pass:split_historical:${source.sourceRunId}` : source.backgroundCheckpointId ? `chat-memory-pass:background:${source.turnId}:${source.backgroundCheckpointId}` : source.recoveryAttempt ? `chat-memory-pass:recovery:${source.turnId}:${source.recoveryAttempt}` : source.compactionId ? `chat-memory-pass:compaction:${source.compactionId}` : `chat-memory-pass:${source.turnId}`, maxAttempts: 6, priorityClass: 'p1',
    traceId: source.sourceRunId,
    metrics: { memory_pass: {
      source_run_id: source.sourceRunId, session_id: source.sessionId, thread_id: source.threadId,
      requested_by_user_id: source.requestedByUserId, user_message_id: source.userMessageId,
      reply_message_id: source.ownerFeedbackNoReply ? null : source.replyMessageId, pass_run_id: chatMemoryPassSourceRunId(source),
      ...(source.ownerFeedbackNoReply ? { owner_feedback_no_reply: true } : {}),
      ...(historical ? {purpose:'split_historical', split_originals:historical.originals} : {}),
      ...(source.compactionId ? {compaction_id:source.compactionId} : {}),
      ...(source.backgroundCheckpointId ? {background_checkpoint_id:source.backgroundCheckpointId,checkpoint_scope:'owner_statements_before_background'} : {}),
      ...(recovery ? {recovery_attempt:source.recoveryAttempt,recovery_of_job_id:recovery.originalJobId,recovery_reason:recovery.eligibilityReason,model_resolution:"current_thread_profile"} : {}),
      // Older workers reject unknown purposes before entering the normal pass.
      ...(source.ruleRepair ? { purpose: 'rule_repair',
        repair_rule_from_preference_unit_id: source.ruleRepair.preferenceUnitId, repair_source_key: source.ruleRepair.key,
        ...(source.ruleRepair.retryOfJobId ? { repair_retry_of_job_id: source.ruleRepair.retryOfJobId } : {}) } : {}),
      dry_run: flags.dry_run, catalog_variant: flags.catalog_variant, status: 'queued', reason: null,
    } },
  })
  return job.id
}

type PassJob = Pick<ChatMemoryPassSource, 'tenantId' | 'turnId'>

async function executeEnqueuedChatMemoryPass(db: Kysely<Database>, source: PassJob, jobId: string): Promise<boolean> {
  const ledger = new PreparedWorkLedgerService(db)
  // ChatMemoryPassResume reads the process from the lease.
  const workerId = `chat-memory-pass:${process.pid}`
  const claim = await ledger.claim({ tenantId: source.tenantId, preparedJobId: jobId, workerId, leaseSeconds: 30 })
  if (claim.claimed && claim.envelope) {
    const { ChatMemoryPassExecutor } = await import('./ChatMemoryPassExecutor')
    await new ChatMemoryPassExecutor(db).executeClaimed({ tenantId: source.tenantId,
      preparedJobId: jobId, workerId, leaseGeneration: claim.envelope.leaseGeneration })
    return true
  }
  return false
}

/** Counted as running until its connections are returned, so a stop waits for exactly this. Reads run side by side. */
async function runCounted<T>(turnId: string, work: () => Promise<T>): Promise<T> {
  const scope = new DatabaseConnectionScope(3)
  const passId = nextChatMemoryPassId++
  runningChatMemoryPasses.set(passId, { turn_id: turnId, started_at: new Date().toISOString() })
  try {
    return await scope.run(work)
  } finally {
    runningChatMemoryPasses.delete(passId)
    await scope.close().catch(() => undefined)
  }
}

/** One attempt. A worker that is stopping starts nothing new and leaves the job to the next one. */
const attemptMemoryPass = (db: Kysely<Database>, source: PassJob, jobId: string) => runCounted(source.turnId, async () => {
  if (!memoryPassStopSignal().aborted) return executeEnqueuedChatMemoryPass(db, source, jobId)
  await leaveMemoryPassToSuccessor(db, source.tenantId, jobId)
  return false
})

/** Run a job that is open in the ledger, with all its attempts. */
export async function runOpenChatMemoryPass(db: Kysely<Database>, source: PassJob, jobId: string): Promise<void> {
  if (await attemptMemoryPass(db, source, jobId)) await retryOwnChatMemoryPass(db, source, jobId)
}

/** The process that wrote the proposals also applies them. When it stops or dies, the next worker finds the job in the
 * ledger, see ChatMemoryPassResume. */
async function retryOwnChatMemoryPass(db: Kysely<Database>, source: PassJob, jobId: string): Promise<void> {
  for (;;) {
    const job = await db.selectFrom('prepared_job').select(['status', 'run_after'])
      .where('tenant_id', '=', source.tenantId).where('id', '=', jobId).executeTakeFirst()
    if (job?.status !== 'retry_scheduled') return
    const waitMs = Math.max(0, new Date(job.run_after).getTime() - Date.now()) + 50
    await new Promise<void>(resolve => {
      const stop = memoryPassStopSignal()
      const done = () => { clearTimeout(timer); stop.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, waitMs)
      timer.unref()
      if (stop.aborted) done()
      else stop.addEventListener('abort', done, { once: true })
    })
    if (!await attemptMemoryPass(db, source, jobId)) return
  }
}

export async function enqueueChatMemoryPass(db: Kysely<Database>, source: ChatMemoryPassSource): Promise<string | null> {
  const jobId = await ensureChatMemoryPassJob(db, source)
  if (jobId) await executeEnqueuedChatMemoryPass(db, source, jobId)
  return jobId
}

/** The reply can expose the durable queued state without waiting for the background write. */
export function dispatchChatMemoryPassAfterCommit(
  db: Kysely<Database>, source: ChatMemoryPassSource, preparedJobId?: string,
  onDispatch?: (jobId: string | null, enqueueFailed: boolean) => void,
): Promise<void> {
  const enqueued = preparedJobId === undefined ? runCounted(source.turnId, () => ensureChatMemoryPassJob(db, source)) : Promise.resolve(preparedJobId)
  void enqueued.then(
    jobId => {
      noteLogolyticsMemoryPassDispatch(source.turnId, jobId)
      onDispatch?.(jobId, false)
    },
    () => {
      noteLogolyticsMemoryPassDispatch(source.turnId, null, true)
      onDispatch?.(null, true)
    },
  )
  void enqueued.then(jobId => jobId ? runOpenChatMemoryPass(db, source, jobId) : undefined)
    .catch(() => console.warn('[chat-memory-pass]', { reason: 'enqueue_or_execution_failed', turn_id: source.turnId }))
  return enqueued.then(() => undefined, () => undefined)
}

/** Await a fresh, note-only pass before eviction. The ordinary finished-turn lease fences still apply. */
export async function writePreCompactionScratchpad(db: Kysely<Database>, input: {
  tenantId: string; userId: string; threadId: string; sessionId: string; compactionId: string
}): Promise<{ status: string; unitIds: string[]; sourceTurnId?: string }> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.compactionId)) throw new Error('COMPACTION_ID_INVALID')
  const flags = await readChatMemoryPassFlags(db, input.tenantId)
  if (!flags.enabled || flags.dry_run || !flags.catalog_variant) return {status:'memory_pass_disabled',unitIds:[]}
  const source = await db.selectFrom('chat_turn as turn')
    .innerJoin('chat_threads as thread', join=>join.onRef('thread.id','=','turn.thread_id').onRef('thread.tenant_id','=','turn.tenant_id'))
    .innerJoin('chat_messages as reply',join=>join.onRef('reply.id','=','turn.final_message_id').onRef('reply.thread_id','=','turn.thread_id'))
    .select(['turn.id','turn.user_message_id','turn.final_message_id','reply.agent_session_run_id'])
    .where('turn.tenant_id','=',input.tenantId).where('turn.agent_session_id','=',input.sessionId)
    .where('turn.thread_id','=',input.threadId).where('thread.owner_user_id','=',input.userId)
    .where('thread.is_archived','=',false).where('turn.requested_by_user_id','=',input.userId)
    .where('turn.status','=','completed').where('turn.terminal_reason','=','assistant_reply_persisted')
    .where('reply.deleted_at','is',null).where('reply.ai_context_enabled','=',true)
    .orderBy('turn.created_at','desc').orderBy('turn.id','desc').limit(1).executeTakeFirst()
  if (!source?.agent_session_run_id || !source.final_message_id) return {status:'no_completed_source_turn',unitIds:[]}
  const passSource:ChatMemoryPassSource={tenantId:input.tenantId,requestedByUserId:input.userId,
    sessionId:input.sessionId,threadId:input.threadId,turnId:source.id,userMessageId:source.user_message_id,
    replyMessageId:source.final_message_id,sourceRunId:source.agent_session_run_id,compactionId:input.compactionId}
  const jobId=await enqueueChatMemoryPass(db,passSource)
  if (!jobId) throw new Error('COMPACTION_SCRATCHPAD_JOB_UNAVAILABLE')
  const job=await db.selectFrom('prepared_job').select(['status','metrics_json']).where('tenant_id','=',input.tenantId).where('id','=',jobId).executeTakeFirstOrThrow()
  if (job.status!=='completed') throw new Error('COMPACTION_SCRATCHPAD_NOT_COMMITTED')
  const steps=await (async () => {
      const first = await listMemoryCommitStepsPage(agentSessionScope(input.tenantId, db), chatMemoryPassRunId(input.tenantId,source.id,input.compactionId))
      const rows = [...first.rows]
      let after = first.next
      while (after) { const page = await listMemoryCommitStepsPage(agentSessionScope(input.tenantId, db), chatMemoryPassRunId(input.tenantId,source.id,input.compactionId), { after }); rows.push(...page.rows); after = page.next }
      return rows
    })()
  const unitIds=steps.flatMap(step=>{
    const result=step.result_json?.tool_result as {entries?:Array<{kind:string;unit_id?:string;activated?:boolean}>}|undefined
    return (result?.entries??[]).flatMap(e=>e.kind==='chat_note'&&e.unit_id&&e.activated===true?[e.unit_id]:[])
  })
  if (!unitIds.length) throw new Error('COMPACTION_SCRATCHPAD_EMPTY')
  return {status:'committed',unitIds:[...new Set(unitIds)],sourceTurnId:source.id}
}
