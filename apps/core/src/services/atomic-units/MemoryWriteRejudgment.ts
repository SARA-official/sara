import { chatSourceAdmissionSql } from '../chat/ChatMessageSender'
import { agentSessionScope, getChatSourceRun } from '../../db/repositories/agentSession'
import { readMemoryRejudgmentSubject } from '../../db/repositories/atomicUnitLookups'
import { readJevOutageState } from '../JevOutageState'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { MEMORY_WRITE_REJUDGMENT_VERSION, PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { KnowledgeRetractionService } from './KnowledgeRetractionService'
import { explicitMemoryOwnerClass, judgeMemoryWrite, memoryWriteSourceKey, memoryWriteRetryDelay, rebindMemoryWriteSubject,
  MEMORY_WRITE_REJUDGMENT_MAX_ATTEMPTS, type MemoryWriteJudgment, type MemoryWriteJudgmentInput } from './MemoryWriteJudgment'
import { TypedValueSchema, type ObjectRef } from './AtomicUnitTypes'
import { renderTypedValue } from './AtomicUnitProjectionRenderer'
import type { AtomicUnitCandidateRecord } from './AtomicUnitStore'
import type { PreparedAtomicUnitChatMaterializationExecutionResult } from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'

export { MEMORY_WRITE_REJUDGMENT_VERSION } from '../prepared-work/PreparedWorkLedgerService'
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
type Lease = { tenantId: string; preparedJobId: string; workerId: string; leaseGeneration: number }
type SourceUnavailableReason =
  | 'unit_not_current'
  | 'value_invalid'
  | 'source_message_unavailable'
  | 'turn_not_completed'
  | 'thread_archived'
  | 'thread_owner_changed'
  | 'run_unavailable'
  | 'owner_message_unavailable'
  | 'message_not_admitted'
  | 'after_reply'
  | 'subject_changed'
  | 'span_invalid'
  | 'source_key_changed'
type RejudgmentSource = {
  input: MemoryWriteJudgmentInput
  bound: ObjectRef
} | { unavailable: SourceUnavailableReason }
export type MemoryWriteRejudgmentResult = PreparedAtomicUnitChatMaterializationExecutionResult

/** Same transaction as materialization. Metadata contains references/spans only, never message bodies. */
export async function enqueueMemoryWriteRejudgment(db: Kysely<Database>, candidate: AtomicUnitCandidateRecord, unitId: string) {
  const policy = object(candidate.inheritedPolicy.memory_write_judgment), source = object(policy.source)
  if (policy.state !== 'unjudged') return
  if (!source.turnId || !source.sourceMessageId || source.tenantId !== candidate.tenantId || !source.userId)
    throw new Error('MEMORY_WRITE_REJUDGMENT_SOURCE_MISSING')
  const ref = await db.selectFrom('object_ref').select(['id', 'source_hash', 'source_version'])
    .where('tenant_id', '=', candidate.tenantId).where('object_type', '=', 'chat_message')
    .where('object_id', '=', source.sourceMessageId).where('deleted_at', 'is', null).where('no_ai_usage', '=', false).executeTakeFirst()
  if (!ref) throw new Error('MEMORY_WRITE_REJUDGMENT_SOURCE_BLOCKED')
  // The admitted current owner turn authorizes reviewing its selected older quote too.
  // Keep the real trigger reference; never invent a fresh arrival for the older source.
  const turn = await db.selectFrom('chat_turn').select('user_message_id').where('tenant_id', '=', candidate.tenantId)
    .where('id', '=', source.turnId).where('thread_id', '=', source.threadId).where('requested_by_user_id', '=', source.userId).executeTakeFirst()
  const trigger = turn?.user_message_id ? await db.selectFrom('object_ref').select(['id','source_hash','source_version'])
    .where('tenant_id','=',candidate.tenantId).where('object_type','=','chat_message').where('object_id','=',turn.user_message_id)
    .where('deleted_at','is',null).where('no_ai_usage','=',false).executeTakeFirst() : undefined
  if (!trigger) throw new Error('MEMORY_WRITE_REJUDGMENT_TRIGGER_BLOCKED')
  await new PreparedWorkLedgerService(db).ensure({ tenantId: candidate.tenantId, lane: 'prepared.atomic_unit',
    jobVersion: MEMORY_WRITE_REJUDGMENT_VERSION, requirementKey: null, objectRefId: trigger.id,
    sourceHash: trigger.source_hash, sourceVersion: trigger.source_version, processingRevision: 'memory-write-rejudgment.v1',
    sourceJobTable: 'atomic_unit', sourceJobId: unitId, traceId: source.runId,
    idempotencyKey: `memory-write-rejudgment:${unitId}:${policy.source_key}`,
    maxAttempts: MEMORY_WRITE_REJUDGMENT_MAX_ATTEMPTS, priorityClass: 'p2', runAfter: new Date(policy.next_attempt_at),
    metrics: { memory_write_judgment: { ...policy, unit_id: unitId, candidate_id: candidate.id, source_hash: ref.source_hash,
      bound_subject: { object_type: candidate.subject.objectType, object_id: candidate.subject.objectId } } } })
}

/** Existing prepared_job owns discovery, lease generations, retries, max attempts and crash recovery. */
export class MemoryWriteRejudgmentExecutor {
  constructor(private readonly db: Kysely<Database>) {}
  async executeClaimed(lease: Lease): Promise<MemoryWriteRejudgmentResult> {
    const result = (completed: boolean, metrics: Record<string, unknown> = {}): MemoryWriteRejudgmentResult =>
      ({ preparedJobId: lease.preparedJobId, lane: 'prepared.atomic_unit', completed, nextPreparedJobId: null, metrics })
    const ledger = new PreparedWorkLedgerService(this.db)
    const leaseExtension = { ...lease, leaseSeconds: 60 }
    const currentSourceLease = await ledger.extendLease(leaseExtension)
    if (!currentSourceLease && !await ledger.extendLease({ ...leaseExtension, rejudgmentUnavailableSource: true })) {
      return result(false)
    }
    const job = await this.db.selectFrom('prepared_job').selectAll().where('tenant_id', '=', lease.tenantId)
      .where('id', '=', lease.preparedJobId).where('lane', '=', 'prepared.atomic_unit')
      .where('job_version', '=', MEMORY_WRITE_REJUDGMENT_VERSION).executeTakeFirst()
    if (!job) return result(false)
    if (!job.object_ref_id || !job.source_job_id) {
      const status = await ledger.fail({ ...lease, error: { code: 'MEMORY_WRITE_REJUDGMENT_METADATA_INVALID', retryable: false }, retryAt: null })
      return result(status === 'permanent_error')
    }
    const metadata = object(object(job.metrics_json).memory_write_judgment), source = object(metadata.source)
    if (source.tenantId !== lease.tenantId || !source.userId || metadata.unit_id !== job.source_job_id) {
      const status = await ledger.fail({ ...lease, error: { code: 'MEMORY_WRITE_REJUDGMENT_METADATA_INVALID', retryable: false }, retryAt: null })
      return result(status === 'permanent_error')
    }
    const actor = { tenantId: lease.tenantId, userId: source.userId as string, tenantRole: 'worker' as const, isPlatformAdmin: false }
    return runWithDatabaseTenantContext(actor, async () => {
      // Pause before reading/rejudging the source; a provider pause spends no logical attempt.
      let pause: string | null = null
      try {
        const health = await readJevOutageState(this.db, {tenantId: lease.tenantId, userId: source.userId})
        if (health.rejudge_paused) pause = health.pause_reason
      } catch { pause = 'state_unavailable' }
      if (pause) {
        await ledger.releaseUnstartedClaim({...lease, reason: `jev_rejudgment_paused_${pause}`,
          runAfter: new Date(Date.now() + 5 * 60_000)})
        return result(false, {jev_rejudgment_paused: true, pause_reason: pause})
      }
      let judgment: MemoryWriteJudgment | undefined
      let applicationErrorCode: string | undefined
      let state = 'unjudged', reason: string = 'provider_error'
      try {
        const before = await this.readSource(lease.tenantId, metadata, job.source_hash, !currentSourceLease)
        if ('unavailable' in before) {
          reason = before.unavailable
          if (reason !== 'turn_not_completed' && reason !== 'run_unavailable') {
            const terminalState = reason === 'unit_not_current' ? 'not_current' : 'unjudged_expired'
            const metrics = { memory_write_judgment: { ...metadata, state: terminalState, reason, attempts: job.attempt } }
            const completed = await this.db.transaction().execute(async tx => {
              const scoped = new PreparedWorkLedgerService(tx)
              const terminalLease = { ...lease, rejudgmentTerminalOutcome: true as const }
              if (!await scoped.hasActiveLease({ ...terminalLease, executor: tx, lockForPersistence: true })) return false
              if (terminalState === 'unjudged_expired') {
                const { recordMemoryWriteJudgmentState } = await import('./MemoryWriteJudgmentAssessment')
                await recordMemoryWriteJudgmentState(tx, { tenantId: lease.tenantId, unitId: job.source_job_id!,
                  jobId: lease.preparedJobId, attempt: job.attempt, state: terminalState, reason })
              }
              if (!await scoped.complete({ ...terminalLease, metrics })) throw new Error('MEMORY_WRITE_REJUDGMENT_SETTLEMENT_FAILED')
              return true
            })
            if (completed) this.log(lease, metadata, terminalState, reason, job.attempt)
            return result(completed, { memory_write_judgment: { state: terminalState, reason } })
          }
        } else {
          const digest = createHash('sha256').update(JSON.stringify(before.input)).digest('hex')
          const retained = object(metadata.retained_judgment)
          if (retained.source_digest === digest && Array.isArray(retained.skipped) &&
              typeof retained.withdraw === 'boolean' && typeof retained.foreign === 'boolean' &&
              (hasCompleteJudgment(retained.skipped) || retained.withdraw || retained.foreign)) judgment = retained as unknown as MemoryWriteJudgment
          else judgment = await judgeMemoryWrite(before.input, AbortSignal.timeout(20_000))
          if (hasCompleteJudgment(judgment.skipped) || judgment.withdraw || judgment.foreign) {
            await this.db.transaction().execute(async tx => {
              const scoped = new PreparedWorkLedgerService(tx)
              if (!await scoped.hasActiveLease({ ...lease, executor: tx, lockForPersistence: true })) throw new Error('MEMORY_WRITE_REJUDGMENT_LEASE_LOST')
              metadata.retained_judgment = { ...judgment, source_digest: digest }
              await tx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || ${JSON.stringify({ memory_write_judgment: metadata })}::jsonb` })
                .where('tenant_id', '=', lease.tenantId).where('id', '=', lease.preparedJobId).execute()
            })
            await this.db.transaction().execute(async tx => {
              const scoped = new PreparedWorkLedgerService(tx)
              if (!await scoped.hasActiveLease({ ...lease, executor: tx, lockForPersistence: true })) throw new Error('MEMORY_WRITE_REJUDGMENT_LEASE_LOST')
              const after = await new MemoryWriteRejudgmentExecutor(tx).readSource(lease.tenantId, metadata, job.source_hash)
              if ('unavailable' in after || JSON.stringify(after) !== JSON.stringify(before)) throw new Error('MEMORY_WRITE_REJUDGMENT_SOURCE_CHANGED')
              const misbound = rebindMemoryWriteSubject(judgment!, { tenantId: lease.tenantId, userId: source.userId, runId: source.runId },
                after.bound, source.subject?.type === 'person' || after.bound.object_type === 'contact').rebound
              const verdict = judgment!.withdraw ? 'withdraw' : judgment!.foreign ? 'foreign' : misbound ? 'misbound_subject' : null
              const sourceAuthorshipUnverified = metadata.in_turn === true &&
                (verdict === 'foreign' || verdict === 'misbound_subject')
              if (verdict && !sourceAuthorshipUnverified) {
                const service = new KnowledgeRetractionService(tx), target = { tenantId: lease.tenantId, userId: source.userId as string, unitId: job.source_job_id! }
                const prepared = await service.prepare(target)
                await service.retractAfterMemoryWriteJudgment({ ...target, verdict, requestId: requestId(`${lease.preparedJobId}:retract`),
                  expectedHeadVersions: 'expected_head_versions' in prepared ? prepared.expected_head_versions : {},
                  expectedRevision: 'expected_revision' in prepared ? prepared.expected_revision : null })
              }
              state = 'judged'; reason = verdict ?? 'accepted'
              const metrics = { memory_write_judgment: { ...metadata, state, reason, attempts: job.attempt,
                verdict: { withdraw: judgment!.withdraw, foreign: judgment!.foreign, referent: judgment!.referent ?? null } } }
              const { recordMemoryWriteJudgmentState } = await import('./MemoryWriteJudgmentAssessment')
              await recordMemoryWriteJudgmentState(tx, { tenantId: lease.tenantId, unitId: job.source_job_id!,
                jobId: lease.preparedJobId, attempt: job.attempt, state: 'judged', reason, sourceAuthorshipUnverified })
              if (!await scoped.complete({ ...lease, metrics })) throw new Error('MEMORY_WRITE_REJUDGMENT_SETTLEMENT_FAILED')
            })
            this.log(lease, metadata, state, reason, job.attempt)
            return result(true, { memory_write_judgment: { state, reason } })
          }
          const transient = judgment.skipped.find(value => value === 'billing' || value === 'timeout_or_abort' || value === 'provider_error')
          reason = transient ?? 'incomplete_or_disabled_judgment'
          if (!transient || judgment.skipped.includes('sensitive_source')) { state = 'unjudged_expired'; reason = judgment.skipped.includes('sensitive_source') ? 'sensitive_source' : reason }
        }
      } catch (error) {
        state = 'unjudged' // An apply/settlement transaction may have rolled back.
        applicationErrorCode = rejudgmentErrorCode(error)
        reason = applicationErrorCode ?? 'application_failed'
      }
      const settled = await this.db.transaction().execute(async tx => {
        const scoped = new PreparedWorkLedgerService(tx)
        if (!await scoped.hasActiveLease({ ...lease, executor: tx, lockForPersistence: true })) return null
        const completeUnjudged = state === 'unjudged_expired'
        if (job.attempt >= job.max_attempts) state = 'unjudged_expired'
        const metrics = { memory_write_judgment: { ...metadata, state, reason, attempts: job.attempt } }
        if (state === 'unjudged_expired') {
          const { recordMemoryWriteJudgmentState } = await import('./MemoryWriteJudgmentAssessment')
          await recordMemoryWriteJudgmentState(tx, { tenantId: lease.tenantId, unitId: job.source_job_id!, jobId: lease.preparedJobId, attempt: job.attempt, state: 'unjudged_expired', reason })
        }
        if (completeUnjudged) {
          if (!await scoped.complete({ ...lease, metrics })) throw new Error('MEMORY_WRITE_REJUDGMENT_SETTLEMENT_FAILED')
          return 'completed'
        }
        await tx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || ${JSON.stringify(metrics)}::jsonb` })
          .where('tenant_id', '=', lease.tenantId).where('id', '=', lease.preparedJobId).execute()
        return scoped.fail({ ...lease, error: { code: applicationErrorCode ?? 'MEMORY_WRITE_UNJUDGED', reason, state, retryable: state === 'unjudged' },
          retryAt: state === 'unjudged_expired' ? null : new Date(Date.now() + memoryWriteRetryDelay(reason === 'billing' ? 'billing' : 'provider_error', job.attempt)) })
      })
      this.log(lease, metadata, state, reason, job.attempt)
      return result(settled === 'completed' || settled === 'permanent_error', { memory_write_judgment: { state, reason } })
    })
  }
  private log(lease: Lease, metadata: Record<string, any>, state: string, reason: string, attempt: number) {
    console.info('[Memory write rejudgment]', { tenant_id: lease.tenantId, job_id: lease.preparedJobId,
      origin_run_id: metadata.source?.runId, unit_id: metadata.unit_id, state, reason, attempt })
  }
  private async readSource(
    tenantId: string,
    metadata: Record<string, any>,
    expectedHash: string,
    triggerUnavailable = false,
  ): Promise<RejudgmentSource> {
    const s = object(metadata.source)
    const reader = new KnowledgeRetractionService(this.db)
    const receipt = await reader.readReceiptUnit({ tenantId, userId: s.userId, unitId: metadata.unit_id })
    if (!receipt?.activated || receipt.exposure_state !== 'active') return { unavailable: 'unit_not_current' }
    const value = TypedValueSchema.safeParse(receipt.value)
    if (!value.success) return { unavailable: 'value_invalid' }
    const { readSourceContext } = await import('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
    const context = await readSourceContext(this.db, { tenant_id: tenantId, object_type: 'chat_message', object_id: s.sourceMessageId })
    if (!context?.visible || context.deleted || context.noAiUsage || context.sourceHash !== metadata.source_hash) {
      return { unavailable: 'source_message_unavailable' }
    }
    // The alternate lease can settle the job with metadata only. It never authorizes judging an older quote.
    if (triggerUnavailable) return { unavailable: 'owner_message_unavailable' }
    const turn = await this.db.selectFrom('chat_turn').select(['user_message_id', 'final_message_id', 'status', 'terminal_reason', 'cancel_requested_at'])
      .where('tenant_id', '=', tenantId).where('id', '=', s.turnId).where('thread_id', '=', s.threadId)
      .where('requested_by_user_id', '=', s.userId).executeTakeFirst()
    if (!turn || turn.cancel_requested_at || turn.status !== 'completed' || turn.terminal_reason !== 'assistant_reply_persisted') {
      return { unavailable: 'turn_not_completed' }
    }
    const thread = await this.db.selectFrom('chat_threads').select(['is_archived', 'owner_user_id'])
      .where('tenant_id', '=', tenantId).where('id', '=', s.threadId).executeTakeFirst()
    if (!thread || thread.owner_user_id !== s.userId) return { unavailable: 'thread_owner_changed' }
    if (thread.is_archived) return { unavailable: 'thread_archived' }
    const run = await getChatSourceRun(agentSessionScope(tenantId, this.db), s.runId, undefined, s.turnId)
    if (!run) return { unavailable: 'run_unavailable' }
    const read = (id: string) => this.db.selectFrom('chat_messages').select(['content','role','created_at','message_params'])
      .where('thread_id', '=', s.threadId).where('id', '=', id).where('deleted_at', 'is', null)
      .where('superseded_by_message_id', 'is', null).where('ai_context_enabled', 'is not', false)
      .where('semantic_type', '=', 'plain').where(chatSourceAdmissionSql('message_params')).executeTakeFirst()
    const message = await read(s.sourceMessageId), owner = turn.user_message_id ? await read(turn.user_message_id) : undefined
    const ownerContext = turn.user_message_id ? await readSourceContext(this.db, { tenant_id: tenantId, object_type: 'chat_message', object_id: turn.user_message_id }) : undefined
    if (!ownerContext?.visible || ownerContext.deleted || ownerContext.noAiUsage || ownerContext.sourceHash !== expectedHash) {
      return { unavailable: 'owner_message_unavailable' }
    }
    if (!message?.content || !owner?.content || owner.role !== 'user' || !['user', 'assistant'].includes(message.role)) {
      return { unavailable: 'message_not_admitted' }
    }
    const reply = message.role === 'assistant' && turn.final_message_id ? await read(turn.final_message_id) : undefined
    const ceiling = message.role === 'user' ? owner.created_at : reply?.created_at
    if (!ceiling || message.created_at > ceiling) return { unavailable: 'after_reply' }
    const subject = await readMemoryRejudgmentSubject(this.db, tenantId, metadata.unit_id)
    const originalBound = object(metadata.bound_subject)
    if (!subject || subject.object_type !== originalBound.object_type || subject.object_id !== originalBound.object_id) {
      return { unavailable: 'subject_changed' }
    }
    if (!Number.isInteger(s.sourceStart) || !Number.isInteger(s.sourceEnd) || s.sourceStart < 0 || s.sourceEnd <= s.sourceStart || s.sourceEnd > message.content.length) {
      return { unavailable: 'span_invalid' }
    }
    const speaker = await this.db.selectFrom('user_profiles').select(['display_name','full_name'])
      .where('tenant_id','=',tenantId).where('user_id','=',s.userId).executeTakeFirst()
    const senderClass = explicitMemoryOwnerClass(message)
    const forwardedMail = senderClass && senderClass === s.forwardedMail?.senderClass && Array.isArray(s.forwardedMail.segments)
      ? { senderClass, segments: s.forwardedMail.segments } : undefined
    const input: MemoryWriteJudgmentInput = { tenantId, userId: s.userId, threadId: s.threadId, runId: s.runId,
      speakerDisplayName: speaker?.display_name || speaker?.full_name || undefined,
      turnId: s.turnId, sourceMessageId: s.sourceMessageId, currentMessage: message.content, currentOwnerMessage: owner.content,
      sourceQuote: message.content.slice(s.sourceStart,s.sourceEnd), sourceStart: s.sourceStart, sourceEnd: s.sourceEnd,
      entryValue: renderTypedValue(value.data), subject: s.subject, ...(forwardedMail ? { forwardedMail } : {}) }
    if (memoryWriteSourceKey(input) !== metadata.source_key) return { unavailable: 'source_key_changed' }
    return { input, bound: { tenant_id: tenantId, object_type: subject.object_type as ObjectRef['object_type'], object_id: subject.object_id } }
  }
}
function hasCompleteJudgment(skipped: readonly string[]): boolean {
  return !skipped.some(reason => reason !== 'statement_person')
}

function rejudgmentErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  // Persist structured codes and the worker's own literals without exposing error text.
  if ('code' in error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) return error.code
  if (['MEMORY_WRITE_REJUDGMENT_LEASE_LOST', 'MEMORY_WRITE_REJUDGMENT_SOURCE_CHANGED',
    'MEMORY_WRITE_REJUDGMENT_SETTLEMENT_FAILED'].includes(error.message)) return error.message
  return undefined
}

function requestId(value: string) { const h=createHash('sha256').update(value).digest('hex').slice(0,32);return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20)}` }
