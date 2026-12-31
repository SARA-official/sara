import { OWNER_FEEDBACK_NO_REPLY, readChatOwnerFeedback } from '../ChatOwnerFeedbackSource'
import { chatSourceAdmissionSql } from '../ChatMessageSender'
import { agentSessionScope, getAgentSessionRun } from '../../../db/repositories/agentSession'
import { sql, type Kysely, type Selectable } from 'kysely'
import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres'
import type { Database } from '../../../config/database'
import { TenantAccessService } from '../../TenantAccessService'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { readMemoryPassBackgroundCheckpoint, validMemoryPassCheckpointMode } from './ChatMemoryPassBackground'
import { chatMemoryPassSourceRunId, readChatMemoryPassFlags, validMemoryPassReplyBoundary, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'

/** Internal admission, never part of a model/tool payload. */
export interface ChatMemoryPassAuthority {
  source: ChatMemoryPassSource
  /** Server-loaded delta run identities; never accepted from memory_commit arguments. */
  sourceScopes?: readonly ChatMemoryPassSource[]
  preparedJobId: string
  workerId: string
  leaseGeneration: number
}

// An admitted writer holds the prepared-job row until this exact transaction ends.
// Its own row lock blocks keeper renewals and any competing claim. Preserve the
// post-lock admission clock across repeated checks, while still querying every
// owner/generation/status/source fence. Unlocked readers and new transactions
// must obtain fresh admission.
const transactionLeaseAdmissions = new WeakMap<Kysely<Database>, Map<string, Date>>()

async function hasMemoryPassLease(db: Kysely<Database>, authority: ChatMemoryPassAuthority): Promise<boolean> {
  const lease = { tenantId: authority.source.tenantId, preparedJobId: authority.preparedJobId,
    workerId: authority.workerId, leaseGeneration: authority.leaseGeneration, executor: db,
    lockForPersistence: db.isTransaction }
  const ledger = new PreparedWorkLedgerService(db)
  if (!db.isTransaction) return ledger.hasActiveLease(lease)

  const key = JSON.stringify([lease.tenantId, lease.preparedJobId, lease.workerId, lease.leaseGeneration])
  const admissions = transactionLeaseAdmissions.get(db)
  const admittedAt = admissions?.get(key)
  if (admittedAt) return ledger.hasActiveLease({ ...lease, now: admittedAt })

  // The ledger captures its default clock before awaiting FOR UPDATE. A lock
  // wait must not admit a lease that expired before this writer acquired it.
  if (!await ledger.hasActiveLease(lease)) return false
  const lockedAt = new Date()
  if (!await ledger.hasActiveLease({ ...lease, now: lockedAt })) return false
  const nextAdmissions = admissions ?? new Map<string, Date>()
  nextAdmissions.set(key, lockedAt)
  transactionLeaseAdmissions.set(db, nextAdmissions)
  return true
}

/** A finished answer is writable only through its live, claimed pass, by its current owner. */
export async function requireChatMemoryPassAuthority(db: Kysely<Database>, authority: ChatMemoryPassAuthority) {
  const { source: s } = authority
  if (s.splitHistorical && !(await import('./ChatMemoryPassHistoricalSplit')).HISTORICAL_SPLIT_QUOTES_READY) throw new Error('CHAT_NOTE_SPLIT_REQUIRES_S9')
  if (s.splitHistorical && (s.compactionId || s.recoveryAttempt || s.backgroundCheckpointId)) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  if (!validMemoryPassCheckpointMode(s) || !validMemoryPassReplyBoundary(s)) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  if (s.compactionId !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s.compactionId))
    throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  if (s.recoveryAttempt !== undefined) {
    if (!Number.isSafeInteger(s.recoveryAttempt) || s.recoveryAttempt < 1 || s.compactionId) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
    if (await (await import('./ChatMemoryPassRecovery')).chatMemoryPassRecoverySourceWithdrawn(db,s))
      throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  }
  const flags = await readChatMemoryPassFlags(db, s.tenantId)
  if (!flags.enabled || flags.dry_run || !flags.catalog_variant) throw new Error('MEMORY_PASS_WRITE_DISABLED')
  if (!await hasMemoryPassLease(db, authority)) throw new Error('MEMORY_PASS_LEASE_INVALID')
  // One snapshot after lease admission. Keep the rows independent so a missing
  // job or turn cannot hide an archived thread, and retain every matching run.
  const { job, turn, thread, withdrawn_feedback: withdrawnFeedback, external_runs: externalRuns } = await db.selectNoFrom(eb => [
    jsonObjectFrom(eb.selectFrom('prepared_job').select(['source_job_id', 'job_version', 'metrics_json'])
      .where('tenant_id', '=', s.tenantId).where('id', '=', authority.preparedJobId)).as('job'),
    jsonObjectFrom(eb.selectFrom('chat_turn').select([
      'id', 'status', 'terminal_reason', 'final_message_id', 'cancel_requested_at', 'user_message_id',
      'requested_by_user_id', 'thread_id', 'agent_session_id', 'created_at', 'completed_at',
    ]).where('tenant_id', '=', s.tenantId).where('id', '=', s.turnId)).as('turn'),
    jsonObjectFrom(eb.selectFrom('chat_threads').select([
      'id', 'is_archived', 'owner_user_id', 'context_type', 'context_id', 'visibility', 'updated_at',
    ]).where('tenant_id', '=', s.tenantId).where('id', '=', s.threadId)).as('thread'),
    eb.exists(eb.selectFrom('chat_messages').select('id').where('thread_id', '=', s.threadId)
      .where('id', '=', s.userMessageId).where('message_key', '=', CHAT_OWNER_FEEDBACK_MESSAGE_KEY)
      .where('role', '=', 'user').where('ai_context_enabled', '=', false)
      .where(sql<boolean>`message_params ? 'owner_feedback_revoke'`)).as('withdrawn_feedback'),
    jsonArrayFrom(eb.selectFrom('agent_session_run').select([
      'id', 'session_id', 'chat_turn_id', 'started_at', 'finished_at', 'tool_scope_snapshot_json',
    ]).where('tenant_id', '=', s.tenantId).where('session_id', '=', s.sessionId)
      .where('chat_turn_id', '=', s.turnId).where('run_type', '=', 'system').where('finished_at', 'is', null)
      .where('lease_owner', '=', authority.workerId).where('lease_generation', '=', authority.leaseGeneration)
      .where(sql<boolean>`tool_scope_snapshot_json ->> 'kind' = 'external_commit'`)
      .where(sql<boolean>`tool_scope_snapshot_json ->> 'prepared_job_id' = ${authority.preparedJobId}`)
      .where(eb => eb.exists(eb.selectFrom('agent_session').select('id')
        .where('tenant_id', '=', s.tenantId).where('id', '=', s.sessionId)
        .where('session_type', '=', 'external')))).as('external_runs'),
  ]).executeTakeFirstOrThrow()
  const externalCommit = externalRuns.length === 1
  const run = externalRuns.length > 1 ? undefined : externalCommit ? externalRuns[0]
    : await getAgentSessionRun(agentSessionScope(s.tenantId, db), chatMemoryPassSourceRunId(s))
  const backgroundCheckpoint = s.backgroundCheckpointId ? await readMemoryPassBackgroundCheckpoint(db, s) : null
  const metadata = job?.metrics_json?.memory_pass as Record<string, unknown> | undefined
  const purpose = s.splitHistorical ? 'split_historical' : s.ruleRepair ? 'rule_repair' : undefined
  if (thread?.is_archived) throw new Error('MEMORY_PASS_THREAD_ARCHIVED')
  if (withdrawnFeedback) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  const terminalMatches = turn?.status === 'completed' && (s.ownerFeedbackNoReply
    ? turn.terminal_reason === OWNER_FEEDBACK_NO_REPLY && turn.final_message_id === null
    : turn.terminal_reason === 'assistant_reply_persisted' && turn.final_message_id === s.replyMessageId)
  if (job?.source_job_id !== s.turnId || job.job_version !== 'chat_memory_pass' ||
      metadata?.purpose !== purpose || metadata?.repair_source_key !== s.ruleRepair?.key ||
      metadata?.repair_rule_from_preference_unit_id !== s.ruleRepair?.preferenceUnitId ||
      metadata?.recovery_attempt !== s.recoveryAttempt || metadata?.source_run_id !== s.sourceRunId || metadata?.compaction_id !== s.compactionId || metadata?.background_checkpoint_id !== s.backgroundCheckpointId || !turn ||
      metadata?.owner_feedback_no_reply !== s.ownerFeedbackNoReply ||
      (s.backgroundCheckpointId ? !backgroundCheckpoint : !terminalMatches) ||
      turn.cancel_requested_at || turn.user_message_id !== s.userMessageId ||
      turn.requested_by_user_id !== s.requestedByUserId || turn.thread_id !== s.threadId ||
      turn.agent_session_id !== s.sessionId || !thread || thread.is_archived ||
      thread.owner_user_id !== s.requestedByUserId || !run || run.finished_at ||
      run.session_id !== s.sessionId || run.chat_turn_id !== s.turnId ||
      run.tool_scope_snapshot_json?.purpose !== purpose || run.tool_scope_snapshot_json?.repair_source_key !== s.ruleRepair?.key ||
      run.tool_scope_snapshot_json?.repair_rule_from_preference_unit_id !== s.ruleRepair?.preferenceUnitId ||
      run.tool_scope_snapshot_json?.kind !== (externalCommit ? 'external_commit' : 'chat_memory_pass') ||
      run.tool_scope_snapshot_json?.prepared_job_id !== authority.preparedJobId ||
      run.tool_scope_snapshot_json?.compaction_id !== s.compactionId ||
      run.tool_scope_snapshot_json?.background_checkpoint_id !== s.backgroundCheckpointId ||
      run.tool_scope_snapshot_json?.recovery_attempt !== s.recoveryAttempt)
    throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  if (s.ownerFeedbackNoReply) {
    const feedbackRow = await db.selectFrom('chat_messages')
      .select(['role', 'message_key', 'message_params', 'ai_context_enabled'])
      .where('thread_id', '=', s.threadId).where('id', '=', s.userMessageId)
      .where('deleted_at', 'is', null).where('superseded_by_message_id', 'is', null)
      .where(sql<boolean>`message_params #>> '{sender,user_id}' = ${s.requestedByUserId}`).executeTakeFirst()
    const feedback = readChatOwnerFeedback(feedbackRow)
    if (feedback?.verdict !== 'up' || feedback.previous === 'down') throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
  }
  const context = await new TenantAccessService({ db }).resolveTenantContextFresh({
    requestedTenantId: s.tenantId, userId: s.requestedByUserId })
  if (context.tenantId !== s.tenantId || !context.memberships.some(m =>
    m.tenant_id === s.tenantId && ['admin', 'user'].includes(m.role))) throw new Error('MEMORY_PASS_ACCESS_DENIED')
  // Row-to-JSON subqueries serialize timestamps. Callers use the pg Date values
  // for origin versions and source observation times.
  return {
    neighborQuestions: job.metrics_json?.neighbor_questions as Record<string, {
      unit_id: string; other_id: string; question_unit_id: string; status: string
    }> | undefined,
    turn: { ...turn, created_at: new Date(turn.created_at),
      completed_at: turn.completed_at ? new Date(turn.completed_at) : null },
    thread: { ...thread, updated_at: new Date(thread.updated_at) },
    run: externalCommit ? { ...run, started_at: new Date(run.started_at) } : run,
  }
}

/** Messages sealed with this answer belong to the same turn for memory-source purposes. */
export function selectChatMemoryPassInterjections(db: Kysely<Database>, source: ChatMemoryPassSource) {
  return db.selectFrom('chat_turn').select('user_message_id')
    .where('tenant_id', '=', source.tenantId).where('thread_id', '=', source.threadId)
    .where('agent_session_id', '=', source.sessionId).where('requested_by_user_id', '=', source.requestedByUserId)
    .where('final_message_id', '=', source.replyMessageId).where('status', '=', 'completed')
    .where('terminal_reason', '=', 'answered_in_running_turn').where('cancel_requested_at', 'is', null)
    .where(sql<boolean>`not exists (select 1 from public.object_ref ref
      where ref.tenant_id = chat_turn.tenant_id and ref.object_type = 'chat_message'
      and ref.object_id = chat_turn.user_message_id and (ref.no_ai_usage or ref.deleted_at is not null))`)
}

export async function readMemoryPassOwnerSource(db: Kysely<Database>, authority: ChatMemoryPassAuthority,
  messageId: string, quote: string, start?: number, end?: number, role: 'user' | 'assistant' = 'user', registerWholeSource = false) {
  const { run } = await requireChatMemoryPassAuthority(db, authority)
  const s = authority.source
  if (s.backgroundCheckpointId && role !== 'user') return null
  const messages = db.selectFrom('chat_messages').where('thread_id', '=', s.threadId)
  const sourceFilter = (table: 'chat_messages' | 'admitted') => sql<boolean>`(
    ${sql.ref(`${table}.role`)} = ${role} and ${sql.ref(`${table}.semantic_type`)} = 'plain'
    and ${sql.ref(`${table}.deleted_at`)} is null and ${sql.ref(`${table}.superseded_by_message_id`)} is null
    and ${chatSourceAdmissionSql(`${table}.message_params`)}
  )`
  let message: Selectable<Database['chat_messages']> | undefined
  let currentTurn = role === 'user' && messageId === s.userMessageId
  if (currentTurn) {
    // The row supplies both sides of its own time bound. Keep a missing current
    // row distinct from a current row that is ineligible as a source.
    const admitted = await db.with(cte => cte('current_message').materialized(),
      () => messages.selectAll().where('id', '=', messageId))
      .selectFrom('current_message as clock').leftJoin('current_message as admitted', join => join
        .onRef('admitted.created_at', '<=', 'clock.created_at')
        .on(sourceFilter('admitted')).on('admitted.ai_context_enabled', 'is not', false))
      .selectAll('admitted').executeTakeFirstOrThrow()
    // A non-null primary key makes every projected column a value of the admitted row.
    if (admitted.id !== null) message = admitted as Selectable<Database['chat_messages']>
  } else {
    const current = await messages.select('created_at').where('id', '=', s.userMessageId).executeTakeFirstOrThrow()
    const ceiling = role === 'user' || s.ownerFeedbackNoReply ? current : await messages.select('created_at')
      .where('id', '=', s.replyMessageId).executeTakeFirstOrThrow()
    const eligible = messages.selectAll().where('id', '=', messageId).where(sourceFilter('chat_messages'))
    if (role === 'user' && !s.backgroundCheckpointId) {
      const admitted = await eligible
        .select(eb => eb('chat_messages.id', 'in', selectChatMemoryPassInterjections(db, s)).as('interjected'))
        .where(eb => eb.or([
          eb('created_at', '<=', ceiling.created_at),
          eb('chat_messages.id', 'in', selectChatMemoryPassInterjections(db, s)),
        ])).executeTakeFirst()
      message = admitted
      currentTurn = admitted?.interjected === true
    } else {
      message = await eligible.where('created_at', '<=', ceiling.created_at).executeTakeFirst()
    }
  }
  if (!message || message.ai_context_enabled === false || !quote) return null
  const content = message.content ?? ''
  const from = start ?? content.indexOf(quote), to = end ?? from + quote.length
  if (from < 0 || to !== from + quote.length || content.slice(from, to) !== quote ||
      // Registration hashes the whole original; only the later selected statement span is evidence.
      (content.slice(from, to).includes('[SERVER TURN CONTEXT') && !(registerWholeSource && quote===content))) return null
  return { message, quoteStart: from, currentTurn, externalCommit: run.tool_scope_snapshot_json?.kind === 'external_commit' }
}
