import { monitorEventLoopDelay } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import { chatSourceAdmissionSql } from '../ChatMessageSender'
import { readableByChat } from '../chatMessageContext'
import { getChatMemoryPassJob } from '../../../db/repositories/preparedJob'
import { agentSessionScope, getAgentSessionRun, getMemoryPassExecutionSource, upsertMemoryPassExecutionRun, insertMemoryPassExecutionStep } from '../../../db/repositories/agentSession'
import { beginLogolyticsTurnPhase, summarizeLogolyticsMemoryPass, type LogolyticsMemoryPassBinding } from '../../../observability/logolytics'
import type { HistoricalSplitOriginal } from './ChatMemoryPassHistoricalSplit'
import { withCandidatePhaseTimings, type CandidatePhaseTimes } from '../../../config/candidate-phase-timings'
import { CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID } from '../ChatAtomicUnitMaterializationContract'
import { memoryPassFailureCode, memoryPassFailureDetail, memoryPassConflictRetryAt, memoryPassFailureLocations } from './ChatMemoryPassFailure'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../../config/runtimeEnvironment'
import { runtimeEventDedupId, persistRuntimeEventInTransaction } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { persistEnvelopeNeutralizationInterventions, createMemoryPassOutcomeIntervention } from '../../../ai-employees/canonical/runtime/harnessInterventions'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { getRuntimeBuildMetadata } from '../../RuntimeInstanceHeartbeatService'
import { readMemoryPassBackgroundCheckpoint, validMemoryPassCheckpointMode } from './ChatMemoryPassBackground'
import { readChatMemoryPassFlags, chatMemoryPassRunId, chatMemoryPassSourceRunId,
  CHAT_MEMORY_PASS_VARIANT, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { ChatMemoryPassRecoveryError, readBoundChatMemoryRuleRepair } from './ChatMemoryPassRecovery'
import { ChatMemoryPassProviderError, MEMORY_PASS_MAX_PAGES, MEMORY_PASS_PAGE_SIZE,
  type runChatMemoryPassModel, type ChatMemoryPassModelResult, type ChatMemoryPassRequestEvidence } from './ChatMemoryPassModel'
import { invalidEntryCode, readMemoryPassReceiptedResults, hasCompleteMemoryReceipt, incompleteMemoryReceipt, appendMemoryPassNoProposalFailure, appendMemoryPassEmptyCompletion, appendMemoryPassProposalOutcomes, appendMemoryPassWriterRejections } from './ChatMemoryPassProposalJournal'
import { ChatMemoryPassProposalCheckpoint, MemoryPassProposalPending } from './ChatMemoryPassProposalCheckpoint'
import { buildChatMemoryPassCandidateBlock, MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE, type ChatMemoryPassCandidates } from './ChatMemoryPassCandidateBlock'
import type { RelationOutcome } from '../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import type { MemoryCommitArguments, MemoryCommitEntryResult, MemoryCommitPhaseTiming } from '../../atomic-units/MemoryCommitService'
import { buildChatMemoryPassRequest, PARKED_WORKING_NOTES, type ChatMemoryPassWireSnapshot } from './ChatMemoryPassRequestBuilder'
import { externalPassRequestTexts } from './ChatMemoryPassExternalRequest'
import { chatMemoryPassTransaction, renewAdmittedChatMemoryPassLeases, CHAT_MEMORY_PASS_LEASE_SECONDS } from './ChatMemoryPassLease'
import { readChatMemoryPassDelta } from '../../../ai-employees/canonical/runtime/chatMemoryPassWire'
import type { ChatMemoryPassNeighborCheck, NeighborWait } from './ChatMemoryPassNeighbors'
import { askCorrectionOnce, correctionTargets, isRefusedEntry, rejectedProposals } from './ChatMemoryPassCorrection'
import { membershipRole } from '../../../ai-employees/canonical/start/previousReader'
import { MEMORY_PASS_HANDOVER, MemoryPassHandover, memoryPassDeadBefore, memoryPassStopSignal, successorRunAfter } from './ChatMemoryPassHandover'

function memoryPassPageIsFull(model: ChatMemoryPassModelResult): boolean {
  const entries = proposalsOf(model.proposals)
  const refs = new Set(entries.map(entry => object(entry).ref))
  return (model.lastPageRawEntryCount ?? 0) >= MEMORY_PASS_PAGE_SIZE &&
    !model.invalidEntries?.length && !model.refusedToolCalls?.length && refs.size === entries.length
}

// A resumed request re-reads current policy and context. Only the original ref
// bindings can be used to apply entries in this reservation.
function pageCandidateBindings(candidates: ChatMemoryPassCandidates | null) {
  return candidates && [candidates.sources, candidates.objects, candidates.memories, candidates.workingNotes]
}

function proposalsOf(args: Record<string, unknown>): unknown[] {
  return Array.isArray(args.entries) ? args.entries : []
}

function appendMemoryPassPage(current: ChatMemoryPassModelResult, page: ChatMemoryPassModelResult): ChatMemoryPassModelResult {
  const firstArgs = (current.commitArguments ?? current.rawArguments) as MemoryCommitArguments
  const pageArgs = (page.commitArguments ?? page.rawArguments) as MemoryCommitArguments
  const entries = [...proposalsOf(current.proposals), ...proposalsOf(page.proposals)]
  const usage = (key: keyof NonNullable<ChatMemoryPassModelResult['usage']>) => {
    const first = current.usage?.[key], next = page.usage?.[key]
    return first === undefined && next === undefined ? undefined : (first ?? 0) + (next ?? 0)
  }
  return {
    ...current,
    rawArguments: { ...current.rawArguments, entries },
    proposals: { ...current.proposals, entries },
    commitArguments: { ...firstArgs, entries: [...firstArgs.entries, ...pageArgs.entries] },
    commitPages: [...(current.commitPages ?? [{ entryCount: firstArgs.entries.length, replyPromise: firstArgs.reply_promise }]),
      { entryCount: pageArgs.entries.length, replyPromise: pageArgs.reply_promise }],
    lastPageRawEntryCount: page.lastPageRawEntryCount,
    redactedCredentialEntries: (current.redactedCredentialEntries ?? 0) + (page.redactedCredentialEntries ?? 0),
    usage: { input_tokens: usage('input_tokens'), output_tokens: usage('output_tokens'), cached_input_tokens: usage('cached_input_tokens') },
  }
}

type Lease = { tenantId: string; preparedJobId: string; workerId: string; leaseGeneration: number }
type PassStatus = 'completed' | 'skipped' | 'failed'
type PassReason = 'committed' | 'dry_run' | 'thread_not_owned' | 'thread_archived' | 'execution_failed'
export interface ChatMemoryPassExecutionResult {
  preparedJobId: string; lane: 'prepared.atomic_unit'; completed: boolean
  nextPreparedJobId: null; metrics: Record<string, unknown>
}
class MemoryPassLeaseLost extends Error {}
const UNCONFIRMED = 'MEMORY_PASS_UNCONFIRMED'
const unconfirmedError = {
  code: 'MEMORY_PASS_EXECUTION_FAILED', cause_code: UNCONFIRMED, failed_reason: UNCONFIRMED,
  reason: 'unconfirmed', retryable: false,
} as const
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

// A resumed observation describes the same durable writes, never another writer invocation.
// Only known action names can become keys in the telemetry exported from a saved receipt.
function resumedEntryActions(entries: unknown) {
  const counts: Record<string, number> = { invalid: 0 }
  for (const raw of Array.isArray(entries) ? entries : []) {
    const { action, error_code } = object(raw)
    if (action !== 'stored' && action !== 'updated' && action !== 'unchanged' &&
        action !== 'rejected' && action !== 'unconfirmed') continue
    counts[action] = (counts[action] ?? 0) + 1
    if (action === 'unconfirmed' && (error_code === 'ENTRY_SCHEMA_INVALID' || error_code === 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE'))
      counts.invalid = (counts.invalid ?? 0) + 1
  }
  return counts
}

// Use the checkpoint's journal order (valid proposals first, then schema errors).
// A stored statement alone proves neither a subject link nor a replacement.
export function memoryPassRelationOutcomes(proposals: readonly unknown[], invalid: ChatMemoryPassModelResult['invalidEntries'],
  entries: readonly MemoryCommitEntryResult[], dryRun: boolean) {
  const all = [...proposals, ...(invalid ?? []).map(item => item.proposal)]
  const hasOrdinals = entries.some(entry => entry.proposal_ordinal !== undefined)
  return all.flatMap((raw, proposal_ordinal) => {
    const proposal = object(raw), subject = object(proposal.subject)
    const malformed = proposal_ordinal >= proposals.length
    const matches = entries.filter(entry => entry.ref === proposal.ref &&
      (!hasOrdinals || entry.proposal_ordinal === proposal_ordinal))
    const identified = hasOrdinals || (matches.length === 1 && typeof proposal.ref === 'string' &&
      all.filter(p => object(p).ref === proposal.ref).length === 1)
    const entry = !malformed && identified ? matches[0] : undefined
    const decisions = entry?.relation_outcomes ?? []
    const rows: RelationOutcome[] = []
    const applied = entry?.unit_id && (entry.outcome === 'executed' || entry.outcome === 'executed_no_effect')
    const record = (kind: RelationOutcome['kind'], decision?: RelationOutcome) => {
      if (malformed) rows.push({ kind, outcome: 'rejected', reason_code: invalidEntryCode(invalid![proposal_ordinal - proposals.length]!).toLowerCase() })
      else if (entry?.action === 'rejected') {
        // Only machine codes may enter job metrics, never provider text or subject names.
        const code = entry.error_code?.split(':')[0]
        rows.push({ kind, outcome: 'rejected', reason_code: code && /^[A-Z][A-Z0-9_]*$/.test(code)
          ? code.toLowerCase() : 'writer_rejected' })
      } else if (decision) rows.push(decision)
      else rows.push({ kind, outcome: 'lost', reason_code: dryRun ? 'dry_run' : !entry ? 'writer_no_result'
        : entry.action === 'unconfirmed' ? 'writer_unconfirmed' : 'no_relation_decision' })
    }
    const primary = decisions.find(d => d.kind === 'about')
    if (primary || proposal.about || ['person','company','topic'].includes(String(subject.type))) {
      record('about', primary)
    }
    const secondary = decisions.filter(d => d.kind === 'also_about')
    const mentions = Array.isArray(proposal.subject_mentions) ? proposal.subject_mentions : []
    mentions.forEach((_, index) => record('also_about', secondary[index]))
    if (Array.isArray(proposal.also_about)) proposal.also_about.forEach(() => record('also_about'))
    const parked = decisions.find(d => d.kind === 'subject_unresolved')
    if (parked || proposal.subject_unresolved || entry?.limitations?.includes('MEMORY_SUBJECT_UNVERIFIED'))
      record('subject_unresolved', parked ?? (entry?.limitations?.includes('MEMORY_SUBJECT_UNVERIFIED')
        ? {kind:'subject_unresolved', outcome:'accepted', reason_code:'unverified_subject_retained'} : undefined))
    for (const kind of ['updates', 'same_as'] as const) {
      if (proposal.relation !== kind && !proposal[kind]) continue
      const verdict = decisions.find(d => d.kind === kind)
      const accepted = entry?.relation === kind && entry.target_unit_id &&
        (kind === 'updates' ? entry.action === 'updated' : entry.target_unit_id === entry.unit_id)
      record(kind, !entry || !applied ? undefined : entry.relation !== kind
        ? {kind, outcome:'rejected', reason_code:'relation_reclassified'}
        : verdict ?? {kind, outcome: accepted ? 'accepted' : 'rejected',
          reason_code: accepted ? (kind === 'updates' ? 'target_superseded' : 'target_confirmed') : 'target_not_applied'})
    }
    return rows.map(row => ({...row, proposal_ordinal}))
  })
}

export class ChatMemoryPassExecutor {
  constructor(private readonly db: Kysely<Database>, private readonly modelRunner?: typeof runChatMemoryPassModel) {}

  executeClaimed(input: Lease): Promise<ChatMemoryPassExecutionResult> {
    return summarizeLogolyticsMemoryPass({ tenantId: input.tenantId, preparedJobId: input.preparedJobId,
      workerBuild: getRuntimeBuildMetadata().build_commit }, bind => this.executeClaimedMeasured(input, bind))
  }

  private async executeClaimedMeasured(
    input: Lease, bind: (binding: LogolyticsMemoryPassBinding) => void,
  ): Promise<ChatMemoryPassExecutionResult> {
    const ledger = new PreparedWorkLedgerService(this.db)
    const result = (completed: boolean, metrics: Record<string, unknown> = {}): ChatMemoryPassExecutionResult =>
      ({ preparedJobId: input.preparedJobId, lane: 'prepared.atomic_unit', completed, nextPreparedJobId: null, metrics })
    if (!await ledger.extendLease({ ...input, leaseSeconds: CHAT_MEMORY_PASS_LEASE_SECONDS })) return result(false)
    const job = await getChatMemoryPassJob(
      agentSessionScope(input.tenantId, this.db), input.preparedJobId, CHAT_MEMORY_PASS_VARIANT,
    )
    if (!job?.source_job_id) return result(false)
    const metadata = object(object(job.metrics_json).memory_pass)
    const purpose = metadata.compaction_id ? 'compaction' : metadata.background_checkpoint_id ? 'background'
      : metadata.recovery_attempt ? 'recovery'
      : metadata.purpose === 'rule_repair' || metadata.purpose === 'split_historical' ? metadata.purpose : 'reply'
    bind({ turnId: job.source_job_id, purpose, get queuedAt() { return job.created_at.toISOString() } })
    const skip = async (reason: string) => {
      const skipped = await ledger.skipClaimed({ ...input, reason })
      return result(skipped, skipped
        ? { memory_pass_status: 'skipped', memory_pass_reason: reason }
        : { memory_pass_status: 'lease_lost' })
    }
    const flags = await readChatMemoryPassFlags(this.db, input.tenantId)
    if (!flags.enabled) return skip('pass_disabled')
    if (typeof metadata.source_run_id !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(metadata.source_run_id)) {
      return skip('source_unavailable')
    }
    const splitHistorical = metadata.purpose === 'split_historical'
    const ruleRepairMode = metadata.purpose === 'rule_repair'
    // Real splitting starts only once S9 supplies source quotes for every part.
    if (splitHistorical && !(await import('./ChatMemoryPassHistoricalSplit')).HISTORICAL_SPLIT_QUOTES_READY) throw new Error('CHAT_NOTE_SPLIT_REQUIRES_S9')
    if (metadata.purpose !== undefined && !splitHistorical && !ruleRepairMode)
      return skip('source_unavailable')
    const historicalOriginals = splitHistorical && Array.isArray(metadata.split_originals) ? metadata.split_originals as HistoricalSplitOriginal[] : undefined
    if (splitHistorical && (!historicalOriginals?.length || metadata.background_checkpoint_id || metadata.compaction_id || metadata.recovery_attempt))
      return skip('source_unavailable')
    const backgroundCheckpointId = typeof metadata.background_checkpoint_id === 'string' ? metadata.background_checkpoint_id : undefined
    if (metadata.background_checkpoint_id !== undefined && (!backgroundCheckpointId || metadata.compaction_id || metadata.recovery_attempt))
      return skip('source_unavailable')
    const ownerFeedbackNoReply = metadata.owner_feedback_no_reply === true
    if (metadata.owner_feedback_no_reply !== undefined &&
        (!ownerFeedbackNoReply || backgroundCheckpointId || splitHistorical || ruleRepairMode || metadata.compaction_id || metadata.recovery_attempt))
      return skip('source_unavailable')
    const source = await getMemoryPassExecutionSource(agentSessionScope(input.tenantId, this.db), job.source_job_id,
      metadata.source_run_id, Boolean(backgroundCheckpointId), ownerFeedbackNoReply)
    if (!source?.agent_session_id || !source.requested_by_user_id || (!ownerFeedbackNoReply && !backgroundCheckpointId && !source.final_message_id) || !source.user_message_id ||
        metadata.session_id !== source.agent_session_id || metadata.thread_id !== source.thread_id ||
        metadata.requested_by_user_id !== source.requested_by_user_id || metadata.reply_message_id !== (backgroundCheckpointId ?? source.final_message_id) ||
        metadata.user_message_id !== source.user_message_id) {
      return skip('source_unavailable')
    }
    const checkpointSource = { ...(splitHistorical ? {splitHistorical:true as const}:{}), tenantId: input.tenantId, turnId: source.id, sessionId: source.agent_session_id,
      sourceRunId: metadata.source_run_id as string, threadId: source.thread_id, requestedByUserId: source.requested_by_user_id,
      userMessageId: source.user_message_id,
      replyMessageId: ownerFeedbackNoReply ? source.user_message_id : backgroundCheckpointId ?? source.final_message_id!,
      ...(ownerFeedbackNoReply ? { ownerFeedbackNoReply: true as const } : {}),
      ...(backgroundCheckpointId ? { backgroundCheckpointId } : {}) }
    if (!validMemoryPassCheckpointMode(checkpointSource) || backgroundCheckpointId &&
        !await readMemoryPassBackgroundCheckpoint(this.db, checkpointSource))
      return skip('source_unavailable')
    const compactionId = typeof metadata.compaction_id === 'string' ? metadata.compaction_id : undefined
    if (metadata.compaction_id !== undefined && (!compactionId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(compactionId)))
      return skip('source_unavailable')
    const recoveryAttempt = typeof metadata.recovery_attempt === 'number' && Number.isSafeInteger(metadata.recovery_attempt) && metadata.recovery_attempt > 0 ? metadata.recovery_attempt : undefined
    if (metadata.recovery_attempt !== undefined && (!recoveryAttempt || compactionId))
      return skip('source_unavailable')
    const preferenceUnitId = metadata.repair_rule_from_preference_unit_id
    const repairKey = metadata.repair_source_key
    const retryOfJobId = metadata.repair_retry_of_job_id
    const ruleRepair = typeof preferenceUnitId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(preferenceUnitId) &&
      typeof repairKey === 'string' && /^[0-9a-f]{64}$/.test(repairKey) &&
      (retryOfJobId === undefined || typeof retryOfJobId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(retryOfJobId))
      ? { preferenceUnitId, key: repairKey, retryOfJobId } : undefined
    if ((ruleRepairMode || preferenceUnitId !== undefined || repairKey !== undefined || retryOfJobId !== undefined) &&
        (!ruleRepair || !ruleRepairMode || compactionId || backgroundCheckpointId || recoveryAttempt || splitHistorical))
      return skip('source_unavailable')
    const passSource: ChatMemoryPassSource = { ...checkpointSource,
      ...(compactionId ? { compactionId } : {}), ...(recoveryAttempt ? { recoveryAttempt } : {}), ...(ruleRepair ? { ruleRepair } : {}) }
    const external = !compactionId && !backgroundCheckpointId && !recoveryAttempt && !splitHistorical && !ruleRepair && Boolean(await this.db.selectFrom('agent_session').select('id')
      .where('tenant_id', '=', input.tenantId).where('id', '=', source.agent_session_id).where('session_type', '=', 'external').executeTakeFirst())
    const runId = ruleRepair ? chatMemoryPassSourceRunId(passSource)
      : chatMemoryPassRunId(input.tenantId, source.id, compactionId, recoveryAttempt, backgroundCheckpointId,
        splitHistorical ? checkpointSource.sourceRunId : undefined)
    if (ruleRepair && metadata.pass_run_id !== runId)
      return skip('source_unavailable')
    if (splitHistorical && (await getAgentSessionRun(agentSessionScope(input.tenantId, this.db), runId))?.finished_at != null)
      return skip('historical_split_already_finished')
    const reason: PassReason = source.owner_user_id === source.requested_by_user_id ? (flags.dry_run ? 'dry_run' : 'committed') : 'thread_not_owned'
    const status: PassStatus = reason === 'thread_not_owned' ? 'skipped' : 'completed'
    const startedAt = new Date()
    // An answer waits for the notes before its compaction. They end with it, never on their own.
    const stop = compactionId ? undefined : memoryPassStopSignal()
    let modelResult: ChatMemoryPassModelResult | null = null
    let originalProposalRunId: string | undefined
    let proposalOwned = false
    const observedProviderCall: { attempt?: { id: string; checkpoint: ChatMemoryPassProposalCheckpoint } } = {}
    const currentProviderAttempt = () => observedProviderCall.attempt
    let retryingSchemaRejection = false
    let entries: MemoryCommitEntryResult[] = []
    // Set once the refused entries had their one return to the model. What is still refused is then final.
    let corrected: Set<number> | undefined
    let questionNoStore = 0, promiseUnbacked = false, attempt = 0
    let openQuestion: string | undefined
    const resume = object(job.metrics_json).neighbor_wait as NeighborWait | undefined
    let wait: NeighborWait | undefined
    let neighborJudgments: unknown[] = []
    // Null is unknown/not reached, rather than falsely claiming zero eligible anchors after a failure.
    let neighborCheck: ChatMemoryPassNeighborCheck | null = flags.dry_run || reason === 'thread_not_owned'
      ? {eligible_new_fact_anchors:0,status:'not_applicable',reason:flags.dry_run?'dry_run':'thread_not_owned',judgments:0} : null
    let failedReason: string | null = null
    let failureCode: string | null = null
    let repairRejectionReason: string | undefined
    let failureDetail: Record<string, string | string[]> | null = null
    let fallbackReceipt: Record<string,unknown> | null = null
    const phaseTimestamps:CandidatePhaseTimes={executor_started_at:startedAt.toISOString()}
    let commitTiming: { entries: MemoryCommitPhaseTiming['entries']; duration_ms: number; event_loop_delay_max_ms: number | null } | undefined
    const phaseSnapshot = () => ({ ...phaseTimestamps, ...(commitTiming ? { memory_commit: commitTiming } : {}) })
    // Every claim that takes over the run, including a retry or a resume, must name its own worker.
    const workerProvenance = () => {
      const buildCommit = getRuntimeBuildMetadata().build_commit
      return { last_worker_environment: getCapturedRuntimeEnvironmentIfPresent() ?? null,
        last_worker_release_sha: /^[0-9a-f]{40}$/.test(buildCommit) ? buildCommit : null }
    }
    const failureLine = (stage: 'prepare' | 'commit' | 'after_commit', code: string | null, error?: unknown) => ({
      attempt: job.attempt, worker_release: workerProvenance().last_worker_release_sha, code, stage,
      source_locations: memoryPassFailureLocations(error), failed_at: new Date().toISOString(),
    })
    // An unconfirmed settlement bypasses the outer exception handler, including on resume.
    const unconfirmedAttempts = (error?: unknown) => ({
      attempt_failures: [...(Array.isArray(metadata.attempt_failures) ? metadata.attempt_failures : []),
        failureLine('after_commit', memoryPassFailureCode(error) ?? UNCONFIRMED, error)],
    })
    // Read on the server as the chat does, never taken from the job: a role the person does not have closes their own knowledge to them.
    const readerRole = await membershipRole(this.db, input.tenantId, source.requested_by_user_id) ?? 'user'
    const persistRun = async (trx: Transaction<Database>, outcome: PassStatus | 'running' | 'awaiting_external_judgment') => {
      const now = new Date()
      const worker = workerProvenance()
      const runMetadata={ kind: CHAT_MEMORY_PASS_VARIANT, tools: ['memory_commit'],
        prepared_job_id:job.id,source_run_id:metadata.source_run_id,
        ...(splitHistorical ? {purpose:'split_historical'} : {}),
        ...(ruleRepair ? { purpose: 'rule_repair',
          repair_rule_from_preference_unit_id: ruleRepair.preferenceUnitId, repair_source_key: ruleRepair.key,
          ...(ruleRepair.retryOfJobId ? { repair_retry_of_job_id: ruleRepair.retryOfJobId } : {}) } : {}),
        ...(compactionId?{compaction_id:compactionId}:{}),
        ...(backgroundCheckpointId?{background_checkpoint_id:backgroundCheckpointId,checkpoint_scope:'owner_statements_before_background'}:{}),
        ...(recoveryAttempt?{recovery_attempt:recoveryAttempt,recovery_of_job_id:metadata.recovery_of_job_id,model_resolution:"current_thread_profile"}:{}),phase_timestamps:phaseSnapshot(),
        ...(modelResult?.deltaReceipt ? { delta: modelResult.deltaReceipt } : {}) }
      await upsertMemoryPassExecutionRun(agentSessionScope(input.tenantId, trx), {
        id: runId, session_id: source.agent_session_id!, tenant_id: input.tenantId, chat_turn_id: source.id,
        run_type: 'system', execution_mode: 'native', agent_loop_version: 'chat-memory-pass.s2f.v1',
        decision_state_before: null, decision_state_after: outcome === 'running' || outcome === 'awaiting_external_judgment' ? null : 'done_candidate', stop_reason: outcome === 'running' ? null : `memory_pass_${outcome}`,
        prompt_hash: null, policy_id: null, model_id: modelResult?.model ?? source.model_id, tool_scope_hash: null,
        tool_scope_snapshot_json: runMetadata,
        action_log_id: null, cumulative_prompt_tokens: modelResult?.usage?.input_tokens ?? 0, cumulative_completion_tokens: modelResult?.usage?.output_tokens ?? 0,
        executed_action_count: outcome === 'running' || outcome === 'awaiting_external_judgment' ? 0 : 1, error_json: outcome === 'failed' ? { code: 'MEMORY_PASS_EXECUTION_FAILED', cause_code: failureCode, failed_reason: failedReason, ...(failureDetail ? { failure_detail: failureDetail } : {}) } : null,
        ingress_environment: source.ingress_environment, ingress_release_sha: source.ingress_release_sha,
        ...worker,
        lease_owner: null, lease_expires_at: null, lease_generation: input.leaseGeneration,
        started_at: startedAt, finished_at: outcome === 'running' ? null : now, created_at: now, updated_at: now,
      }, {
        decision_state_after: outcome === 'running' || outcome === 'awaiting_external_judgment' ? null : 'done_candidate',
        stop_reason: outcome === 'running' ? null : `memory_pass_${outcome}`,
        model_id: modelResult?.model ?? source.model_id,
        tool_scope_snapshot_json: runMetadata,
        cumulative_prompt_tokens: modelResult?.usage?.input_tokens ?? 0,
        cumulative_completion_tokens: modelResult?.usage?.output_tokens ?? 0,
        error_json: outcome === 'failed' ? { code: 'MEMORY_PASS_EXECUTION_FAILED', cause_code: failureCode, failed_reason: failedReason, ...(failureDetail ? { failure_detail: failureDetail } : {}) } : null,
        finished_at: outcome === 'running' ? null : now, updated_at: now,
        executed_action_count: outcome === 'running' || outcome === 'awaiting_external_judgment' ? 0 : 1, lease_generation: input.leaseGeneration,
        ...worker,
      })
    }
    const persist = async (trx: Transaction<Database>, outcome: PassStatus, why: PassReason) => {
      const now = new Date(), stepId = ruleRepair
        ? runtimeEventDedupId('chat-memory-pass-rule-repair-step', input.tenantId, runId) : splitHistorical
        ? runtimeEventDedupId('chat-memory-pass-split-historical-step', input.tenantId, metadata.source_run_id as string) : backgroundCheckpointId
        ? runtimeEventDedupId('chat-memory-pass-background-step', input.tenantId, source.id, backgroundCheckpointId) : recoveryAttempt
        ? runtimeEventDedupId('chat-memory-pass-recovery-step', input.tenantId, source.id, String(recoveryAttempt)) : compactionId
        ? runtimeEventDedupId('chat-memory-pass-compaction-step', input.tenantId, source.id, compactionId)
        : runtimeEventDedupId('chat-memory-pass-step', input.tenantId, source.id)
      const journalRunId = originalProposalRunId ?? runId
      const proposals = Array.isArray(modelResult?.proposals.entries) ? modelResult.proposals.entries : []
      const invalidEntries = modelResult?.invalidEntries
      const relation_outcomes = memoryPassRelationOutcomes(proposals, invalidEntries, entries, flags.dry_run)
      const confirmation = await appendMemoryPassProposalOutcomes(trx, { tenantId: input.tenantId, sessionId: source.agent_session_id!,
        runId: journalRunId, proposals, invalidEntries, entries }).catch((error: unknown) => {
        // An earlier attempt already receipted another unit. Refusing that receipt again must not
        // keep a failed pass from ending: it would stay `running` until its lease expires.
        if (why !== 'execution_failed' || memoryPassFailureCode(error) !== 'MEMORY_PASS_PROPOSAL_APPLY_CONFLICT') throw error
        return { confirmed: 0, unconfirmed: proposals.length + (invalidEntries?.length ?? 0) }
      })
      if (outcome === 'completed') {
        await runWithDatabaseTenantContext({ tenantId: input.tenantId, userId: source.requested_by_user_id,
          tenantRole: readerRole, isPlatformAdmin: false }, () => appendMemoryPassWriterRejections(trx, {
          source: checkpointSource, runId, journalRunId, proposals, invalidEntries, entries, corrected,
        }))
      }
      const receiptEntries = [...entries.map(({ relation_outcomes: _trace, ...entry }) => ({ ...entry,
        ...(corrected && isRefusedEntry(entry) && { not_saved: true }) })),
      ...(invalidEntries ?? []).map((invalid, index) => ({ invalid, ordinal: proposals.length + index }))
        .filter(({ ordinal }) => !corrected?.has(ordinal)).map(({ invalid, ordinal }) => ({
        ...(corrected && { not_saved: true, proposal_ordinal: ordinal }),
        ref: object(invalid.proposal).ref, unit_id: null, action: 'unconfirmed', outcome: 'unconfirmed',
        kind: null, value: object(invalid.proposal).value ?? null, derivation: null, relation: null,
        sources: [], subject: { resolved: false }, error_code: invalidEntryCode(invalid),
        message: invalidEntryCode(invalid) === 'ENTRY_SCHEMA_INVALID' ? 'unbelegt: Eintrag entspricht nicht dem Schema' : 'unbelegt: Zitat steht nicht in der Quelle',
      }))]
      const notSaved = receiptEntries.filter(entry => (entry as { not_saved?: boolean }).not_saved).length
      const confirmed = notSaved ? { confirmed: confirmation.confirmed, unconfirmed: Math.max(0, confirmation.unconfirmed - notSaved), not_saved: notSaved } : confirmation
      // Processing the job and confirming the proposals are separate outcomes.
      // Keep every sibling in the journal. Only complete passes can advance the watermark.
      const incomplete = (!wait && neighborCheck?.status === 'deferred' && neighborCheck.reason !== 'representation_deferred') ||
        incompleteMemoryReceipt({ confirmation: confirmed, pages_incomplete: modelResult?.pagesIncomplete,
        refused_tool_calls: modelResult?.refusedToolCalls }, receiptEntries)
      const receiptReason = why === 'committed' && incomplete ? 'unconfirmed' : why
      if (receiptReason === 'unconfirmed') {
        outcome = 'failed'
        failedReason = failureCode = UNCONFIRMED
      }
      // A successful write is durable even while its neighbor check is pending.
      // Keep that receipt for resumption, but do not finish the run twice.
      const awaitingIndex = Boolean(wait && !wait.missingEmbeddingKey && outcome === 'completed')
      await persistRun(trx, awaitingIndex ? 'running' : outcome)
      await insertMemoryPassExecutionStep(agentSessionScope(input.tenantId, trx), {
        id: stepId, session_id: source.agent_session_id!, run_id: runId, tenant_id: input.tenantId,
        step_index: 1, tool_call_id: stepId, tool_key: 'memory_commit', handler_kind: 'runtime_meta',
        input_json: modelResult?.rawArguments ?? { turn_id: source.id, prepared_job_id: job.id, reply_message_id: backgroundCheckpointId ?? source.final_message_id },
        normalized_input_json: modelResult?.rawArguments ?? { turn_id: source.id, prepared_job_id: job.id, reply_message_id: backgroundCheckpointId ?? source.final_message_id },
        result_json: { tool_result: { entries: receiptEntries, relation_outcomes, ...(openQuestion ? { open_question: openQuestion } : {}), ...(modelResult ? { proposals: [...proposals, ...(invalidEntries ?? []).map(entry => entry.proposal)] } : {}),
          neighbor_judgments: neighborJudgments, pass: { neighbor_check:neighborCheck, status: outcome, reason: receiptReason, confirmation: confirmed, failed_reason: failedReason, failure_code: failureCode, ...(failureDetail ? { failure_detail: failureDetail } : {}), fallback:fallbackReceipt, phase_timestamps:phaseSnapshot(), attempt, started_at: startedAt.toISOString(),
            ...(!awaitingIndex && { ended_at: now.toISOString(), duration_ms: now.getTime() - startedAt.getTime() }),
            model: modelResult?.model ?? source.model_id, input_tokens: modelResult?.usage?.input_tokens ?? null,
            failed_over_from: modelResult?.failedOverFrom ?? null,
            cached_input_tokens: modelResult?.usage?.cached_input_tokens ?? null, output_tokens: modelResult?.usage?.output_tokens ?? null, dry_run: flags.dry_run, requested_dry_run: flags.dry_run,
            entries_proposed: Array.isArray(modelResult?.proposals.entries) ? modelResult.proposals.entries.length + (modelResult.invalidEntries?.length ?? 0) : 0, question_no_store: questionNoStore, reply_promise_unbacked: promiseUnbacked,
            derivation_overrides: entries.filter(entry => entry.derivation_override).length,
            cache_boundary: modelResult?.cacheBoundary ?? null, snapshot_sha256: modelResult?.snapshotSha256 ?? null,
            ...(modelResult?.deltaReceipt ? { delta: modelResult.deltaReceipt } : {}),
            ...(modelResult?.pagesIncomplete && { pages_incomplete: true }),
            refused_tool_calls: modelResult?.refusedToolCalls ?? [], proposal_redactions: modelResult?.redactedCredentialEntries ?? 0 } } },
        result_status: outcome === 'failed' ? 'error' : 'success', latency_ms: now.getTime() - startedAt.getTime(),
        input_hash: null, checkpoint_json: null, core_engine_idempotency_key: null,
        token_usage_input: modelResult?.usage?.input_tokens ?? 0, token_usage_output: modelResult?.usage?.output_tokens ?? 0, action_log_id: null,
        error_json: outcome === 'failed' ? { code: 'MEMORY_PASS_EXECUTION_FAILED', cause_code: failureCode, failed_reason: failedReason, ...(failureDetail ? { failure_detail: failureDetail } : {}) } : null,
        status: outcome === 'failed' ? 'failed' : 'completed', started_at: startedAt, completed_at: now, created_at: now,
      })
      if (!ruleRepair && why === 'execution_failed' && (!Array.isArray(modelResult?.proposals?.entries) || !modelResult.proposals.entries.length)) {
        await runWithDatabaseTenantContext({ tenantId: input.tenantId, userId: source.requested_by_user_id,
          tenantRole: readerRole, isPlatformAdmin: false }, () =>
          appendMemoryPassNoProposalFailure(trx, { tenantId: input.tenantId, runId }))
      }
      if (outcome === 'completed' && !incomplete && Array.isArray(modelResult?.proposals.entries) && proposals.length === 0 && !modelResult.invalidEntries?.length) {
        await runWithDatabaseTenantContext({ tenantId: input.tenantId, userId: source.requested_by_user_id,
          tenantRole: readerRole, isPlatformAdmin: false }, () =>
          appendMemoryPassEmptyCompletion(trx, { source: checkpointSource, runId }))
      }
      // Release the existing extraction job after this pass, including failures.
      if (!splitHistorical && !compactionId && !backgroundCheckpointId && !ruleRepair) await trx.updateTable('prepared_job').set({ run_after: now }).where('tenant_id', '=', input.tenantId)
        .where('source_job_table', '=', 'chat_turn').where('source_job_id', '=', source.id)
        .where('job_version', '=', CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID).where('lane', '=', 'prepared.atomic_unit')
        .where('status', 'in', ['pending', 'retry_scheduled']).execute()
      // An archived thread is a clean skip (acceptance cleanup), not an owner-visible failure.
      // Valid empty results complete normally; only actual failures raise interventions.
      if (outcome !== 'completed' && why !== 'thread_archived') await persistRuntimeEventInTransaction(trx, await createMemoryPassOutcomeIntervention(trx, {
        tenantId: input.tenantId, sessionId: source.agent_session_id!, runId, preparedJobId: job.id,
        status: outcome, reason: why === 'thread_not_owned' ? 'thread_not_owned' : 'execution_failed',
        causeCode: failureCode, occurredAt: now,
      }))
      // Invalid model entries also appear under their receipt action, unconfirmed.
      const entryActions: Record<string, number> = { invalid: invalidEntries?.length ?? 0 }
      for (const { action } of receiptEntries) entryActions[action] = (entryActions[action] ?? 0) + 1
      return { relation_outcomes, memory_pass_status: awaitingIndex ? 'pending' : outcome,
        ...(!awaitingIndex && {memory_pass_ended_at: now.toISOString()}),
        memory_pass_reason: awaitingIndex ? 'representation_deferred' : receiptReason, confirmation: confirmed, entry_actions: entryActions }
    }
    const settle = async () => {
      const receiptMetrics = await this.db.transaction().execute(async trx => {
        const scopedLedger = new PreparedWorkLedgerService(trx)
        if (!await scopedLedger.hasActiveLease({ ...input, executor: trx, lockForPersistence: true })) throw new MemoryPassLeaseLost()
        const repair = ruleRepair && await runWithDatabaseTenantContext({ tenantId: input.tenantId,
          userId: source.requested_by_user_id, tenantRole: readerRole, isPlatformAdmin: false },
        () => readBoundChatMemoryRuleRepair(trx, passSource, true))
        if (ruleRepair && (!repair || !repair.existingRuleUnitId))
          throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_INELIGIBLE', 'RULE_REPAIR_RULE_NOT_ACTIVE')
        const receipt = await persist(trx, status, reason)
        const metrics = { ...(wait?.missingEmbeddingKey && receipt.memory_pass_status === 'completed' && { neighbor_wait: wait }),
          relation_outcomes: receipt.relation_outcomes, memory_pass: { ...metadata, pass_run_id: runId, status: receipt.memory_pass_status,
          reason: receipt.memory_pass_reason, confirmation: receipt.confirmation,
          ...(receipt.memory_pass_reason === 'unconfirmed' && unconfirmedAttempts()),
          ...(repair ? { repair_rule_unit_id: repair.existingRuleUnitId } : {}),
          dry_run: flags.dry_run, requested_dry_run: flags.dry_run, catalog_variant: flags.catalog_variant,
          cache_boundary: modelResult?.cacheBoundary ?? null, failed_over_from: modelResult?.failedOverFrom ?? null,
          ...(modelResult?.pagesIncomplete && { pages_incomplete: true }) } }
        await trx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || ${JSON.stringify(metrics)}::jsonb` })
          .where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
        await renewAdmittedChatMemoryPassLeases(trx)
        if (wait && receipt.memory_pass_status === 'pending') {
          await trx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || jsonb_build_object('neighbor_wait', ${JSON.stringify(wait)}::jsonb)` })
            .where('tenant_id','=',input.tenantId).where('id','=',job.id).execute()
          if (!await scopedLedger.releaseUnstartedClaim({ ...input, reason:'representation_deferred' })) throw new MemoryPassLeaseLost()
          return receipt
        }
        if (receipt.memory_pass_reason === 'unconfirmed') {
          // The model call and approved writes already ran. Retain all journal
          // entries and end the lease without replaying successful siblings.
          if (!await scopedLedger.fail({ ...input, retryAt: null, error: unconfirmedError })) throw new MemoryPassLeaseLost()
          return receipt
        }
        const settled = status === 'skipped'
          ? await scopedLedger.skipClaimed({ ...input, reason })
          : await scopedLedger.complete({ ...input, metrics })
        if (!settled) throw new MemoryPassLeaseLost()
        return receipt
      })
      if (receiptMetrics.memory_pass_status === 'pending' && !this.db.isTransaction) {
        // A dependency may have completed just before the parking transaction.
        // Discover the committed dependency edge even if its refill missed us.
        const { wakePreparedAdvanceAfterArrival } = await import('../../prepared-work/PreparedRetrievalPipelineService')
        await wakePreparedAdvanceAfterArrival()
      }
      return result(receiptMetrics.memory_pass_status !== 'pending' && receiptMetrics.memory_pass_status !== 'failed', receiptMetrics)
    }
    // Never replay the model proposal or the writer on a representation completion.
    if (resume) {
      const row = await this.db.selectFrom('agent_session_step').select(['id','result_json'])
        .where('tenant_id','=',input.tenantId).where('run_id','=',runId).where('tool_key','=','memory_commit').executeTakeFirstOrThrow()
      const receipt = object(object(row.result_json).tool_result)
      const entry_actions = resumedEntryActions(receipt.entries)
      const completedMetrics = { memory_pass_status: 'completed', memory_pass_reason: 'committed', entry_actions }
      const prior = object(object(receipt.pass).neighbor_check)
      const interrupted = object(receipt.pass).failure_code === 'MEMORY_NEIGHBOR_HEAD_CHANGED'
      const pending = !hasCompleteMemoryReceipt(receipt.pass, receipt.entries, receipt.proposals)
      const passTiming = (end: Date) => {
        const start = Date.parse(String(object(receipt.pass).started_at))
        return { ended_at: end.toISOString(), ...(Number.isFinite(start) && {duration_ms: end.getTime() - start}) }
      }
      let reviewError: unknown
      const closePending = async (trx: Transaction<Database>, scoped: PreparedWorkLedgerService) => {
        const end = new Date()
        await trx.updateTable('agent_session_run').set({ finished_at: end, updated_at: end, stop_reason: 'memory_pass_failed',
          decision_state_after: 'done_candidate', executed_action_count: 1,
          error_json: unconfirmedError }).where('tenant_id', '=', input.tenantId).where('id', '=', runId)
          .where('session_id', '=', source.agent_session_id).returning('id').executeTakeFirstOrThrow()
        const failedPass = { ...passTiming(end), status: 'failed', reason: 'unconfirmed', failure_code: UNCONFIRMED, failed_reason: UNCONFIRMED }
        await trx.updateTable('agent_session_step').set({ status: 'failed', result_status: 'error', error_json: unconfirmedError,
          result_json: sql`jsonb_set(result_json, '{tool_result,pass}', (result_json#>'{tool_result,pass}') || ${JSON.stringify(failedPass)}::jsonb)` })
          .where('tenant_id', '=', input.tenantId).where('id', '=', row.id).where('run_id', '=', runId)
          .returning('id').executeTakeFirstOrThrow()
        const metrics = { memory_pass: { ...metadata, ...failedPass, ...unconfirmedAttempts(reviewError) }, neighbor_wait: null }
        await trx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || ${JSON.stringify(metrics)}::jsonb` })
          .where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
        if (!await scoped.fail({ ...input, retryAt: null, error: unconfirmedError })) throw new MemoryPassLeaseLost()
        return result(false, { memory_pass_status: 'failed', memory_pass_reason: 'unconfirmed', entry_actions })
      }
      if (!interrupted && (prior.reason !== 'representation_deferred' || object(receipt.pass).status === 'failed')) {
        if (!pending && prior.status !== 'deferred' && object(receipt.pass).status === 'completed')
          return await ledger.complete(input) ? result(true, completedMetrics) : result(false)
        return chatMemoryPassTransaction(this.db, async trx => {
          const scoped = new PreparedWorkLedgerService(trx)
          return await scoped.hasActiveLease({ ...input, executor: trx, lockForPersistence: true })
            ? closePending(trx, scoped) : result(false)
        })
      }
      if (Array.isArray(receipt.neighbor_judgments)) neighborJudgments = receipt.neighbor_judgments
      const actor = {tenantId: input.tenantId,userId:source.requested_by_user_id,tenantRole: readerRole,isPlatformAdmin:false}
      const { createChatMaterializationLeaseKeeper } = await import('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
      const keeper = createChatMaterializationLeaseKeeper({ ledger,job:input,leaseSeconds:30,label:'chat memory neighbor check' })
      try {
        await keeper.renewed
        await this.db.updateTable('agent_session_run').set({finished_at:null,lease_generation:input.leaseGeneration,...workerProvenance()})
          .where(sql<boolean>`exists (select 1 from prepared_job j where j.tenant_id = agent_session_run.tenant_id
            and j.id = ${job.id} and j.status = 'running' and j.lease_owner = ${input.workerId}
            and j.lease_generation = ${input.leaseGeneration} and j.lease_until > clock_timestamp())`)
          .where('tenant_id','=',input.tenantId).where('id','=',runId).where('session_id','=',source.agent_session_id)
          .where(sql<boolean>`tool_scope_snapshot_json->>'prepared_job_id' = ${job.id}`).returning('id').executeTakeFirstOrThrow()
        try {
          const { finishChatMemoryPassRepresentations } = await import('./ChatMemoryPassNeighbors')
          await runWithDatabaseTenantContext(actor,()=>finishChatMemoryPassRepresentations(this.db,{
            authority:{source:passSource,...input},entries:receipt.entries as MemoryCommitEntryResult[],
            expectedJobs: resume.missingEmbeddingKey && !resume.jobs.length ? undefined : resume.jobs,
            resumeAfterKeySetup: resume.missingEmbeddingKey,
            objects: resume.objects, savedThisTurnUnitIds: resume.saved,
            onWait:value=>{wait=value},onCheck:(check,judgments)=>{neighborCheck=check;neighborJudgments=[...judgments]},
          }))
        } catch (error) {
          if (error instanceof MemoryPassLeaseLost) throw error
          reviewError = error
          neighborCheck={status:'deferred',reason:'neighbor_judgment_not_completed',
            limitations: [...new Set([...(neighborCheck?.limitations ?? []),
              memoryPassFailureCode(error) ?? 'NEIGHBOR_REVIEW_FAILED'])],
            eligible_new_fact_anchors:Number(prior.eligible_new_fact_anchors),judgments:neighborJudgments.length}
        }
        return await chatMemoryPassTransaction(this.db, async trx=>{
          const scoped = new PreparedWorkLedgerService(trx)
          if (!await scoped.hasActiveLease({...input,executor:trx,lockForPersistence:true})) throw new MemoryPassLeaseLost()
          // Only a finished neighbor check can resolve an earlier failed pass.
          const recovered = !pending && interrupted && !wait && neighborCheck?.status !== 'deferred' &&
            neighborCheck?.status !== 'not_applicable' && neighborCheck != null
          if (wait && !wait.missingEmbeddingKey) {
            // The first review after key setup binds the actual representation generation.
            if (resume.missingEmbeddingKey) await trx.updateTable('prepared_job')
              .set({ metrics_json: sql`metrics_json || jsonb_build_object('neighbor_wait', ${JSON.stringify(wait)}::jsonb)` })
              .where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
            if (!await scoped.releaseUnstartedClaim({...input,reason:'representation_deferred'})) throw new MemoryPassLeaseLost()
            return result(false, { memory_pass_status: 'pending', memory_pass_reason: 'representation_deferred', entry_actions })
          }
          const end = new Date()
          const pass = { ...object(receipt.pass), ...passTiming(end), neighbor_check: { ...neighborCheck,
            jobs: resume.missingEmbeddingKey ? neighborCheck?.jobs ?? resume.jobs : resume.jobs },
            ...(recovered ? {status:'completed',reason:'committed',failure_code:null,failed_reason:null,
              recovered_from:'MEMORY_NEIGHBOR_HEAD_CHANGED',recovered_at:new Date().toISOString()} : {}) }
          await trx.updateTable('agent_session_step').set({
            ...(recovered ? {status:'completed' as const,result_status:'success' as const,error_json:null} : {}),
            result_json:sql`jsonb_set(jsonb_set(jsonb_set(result_json,
              '{tool_result,entries}',${JSON.stringify(receipt.entries ?? null)}::jsonb),
              '{tool_result,pass}',${JSON.stringify(pass)}::jsonb),
              '{tool_result,neighbor_judgments}',${JSON.stringify(neighborJudgments)}::jsonb)`})
            .where('tenant_id','=',input.tenantId).where('id','=',row.id).where('run_id','=',runId)
            .where(interrupted
              ? sql<boolean>`result_json #>> '{tool_result,pass,failure_code}' = 'MEMORY_NEIGHBOR_HEAD_CHANGED'`
              : sql<boolean>`result_json #>> '{tool_result,pass,neighbor_check,reason}' = 'representation_deferred'`)
            .returning('id').executeTakeFirstOrThrow()
          if (pending || !neighborCheck || (neighborCheck.status === 'deferred' && !wait?.missingEmbeddingKey) || (interrupted && !recovered))
            return closePending(trx, scoped)
          await trx.updateTable('agent_session_run').set({finished_at:end, updated_at:end,
            stop_reason:'memory_pass_completed',error_json:null,decision_state_after:'done_candidate',executed_action_count:1})
            .where('tenant_id','=',input.tenantId).where('session_id','=',source.agent_session_id)
            .where('id','=',runId).where('lease_generation','=',input.leaseGeneration).returning('id').executeTakeFirstOrThrow()
          if (recovered) await trx.updateTable('prepared_job').set({error_json:null})
            .where('tenant_id','=',input.tenantId).where('id','=',job.id).execute()
          await renewAdmittedChatMemoryPassLeases(trx)
          if (!await scoped.complete({...input,metrics:{neighbor_wait:wait ?? null,
            ...(Array.isArray(receipt.relation_outcomes) ? {relation_outcomes:receipt.relation_outcomes} : {}),
            memory_pass:{...metadata,status:'completed',reason:'committed'}}})) throw new MemoryPassLeaseLost()
          return result(true, { ...completedMetrics, memory_pass_ended_at: end.toISOString() })
        })
      } finally { await keeper.stop() }
    }
    try {
      stop?.throwIfAborted()
      if (status === 'completed') {
        const { TenantAccessService } = await import('../../TenantAccessService')
        const access = await new TenantAccessService({db:this.db}).resolveTenantContextFresh({
          userId:source.requested_by_user_id,requestedTenantId:input.tenantId})
        if (access.tenantId !== input.tenantId || !access.memberships.some(m=>m.tenant_id===input.tenantId && ['admin','user'].includes(m.role)))
          throw new Error('MEMORY_PASS_ACCESS_DENIED')
        await chatMemoryPassTransaction(this.db, async trx => {
          if (!await new PreparedWorkLedgerService(trx).hasActiveLease({ ...input, executor: trx, lockForPersistence: true })) throw new MemoryPassLeaseLost()
          if (external) await trx.updateTable('agent_session_run').set({ finished_at: new Date(), stop_reason: 'external_commit_abandoned', updated_at: new Date() })
            .where('tenant_id', '=', input.tenantId).where('session_id', '=', source.agent_session_id!)
            .where('finished_at', 'is', null).where('lease_generation', '<', input.leaseGeneration)
            .where(sql<boolean>`tool_scope_snapshot_json->>'kind' = 'external_commit' AND tool_scope_snapshot_json->>'prepared_job_id' = ${input.preparedJobId}`)
            .execute()
          await persistRun(trx, 'running')
        })
        phaseTimestamps.initial_lease_started_at=new Date().toISOString()
        if (!await ledger.extendLease({ ...input, leaseSeconds: CHAT_MEMORY_PASS_LEASE_SECONDS })) throw new MemoryPassLeaseLost()
        phaseTimestamps.initial_lease_ready_at=new Date().toISOString()
        phaseTimestamps.source_preparation_started_at=new Date().toISOString()
        phaseTimestamps.lease_keeper_started_at=new Date().toISOString()
        const { createChatMaterializationLeaseKeeper } = await import('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
        const keeper = createChatMaterializationLeaseKeeper({ ledger, job: input, leaseSeconds: CHAT_MEMORY_PASS_LEASE_SECONDS,
          label: ruleRepair ? 'chat memory pass rule repair' : 'chat memory pass' })
        work: try {
          await keeper.renewed
          phaseTimestamps.lease_keeper_finished_at=new Date().toISOString()
          phaseTimestamps.lease_ready_at=new Date().toISOString()
          if (ruleRepair) {
            const { MemoryCommitService } = await import('../../atomic-units/MemoryCommitService')
            const endToolTiming = beginLogolyticsTurnPhase('tools')
            try {
              const committed = await runWithDatabaseTenantContext({ tenantId: input.tenantId,
                userId: source.requested_by_user_id, tenantRole: readerRole, isPlatformAdmin: false },
                () => new MemoryCommitService(this.db).commitRuleRepair({ source: passSource,
                  preparedJobId: input.preparedJobId, workerId: input.workerId, leaseGeneration: input.leaseGeneration }))
              entries = committed.entries
            } finally { endToolTiming?.() }
            break work
          }
        if (recoveryAttempt) {
          const recovery = await import('./ChatMemoryPassRecovery')
          await recovery.readChatMemoryPassRecoverySource(this.db,
            {tenantId:input.tenantId,userId:source.requested_by_user_id,turnId:source.id})
          if (typeof metadata.recovery_reason === 'string' &&
              metadata.recovery_reason.startsWith(recovery.SAVED_PROPOSAL_RECOVERY_REASON_PREFIX))
            originalProposalRunId = chatMemoryPassRunId(input.tenantId, source.id)
        }
        const reply = await this.db.selectFrom('chat_messages').select(['id', 'thread_id', 'role', 'semantic_type', 'message_key', 'content', 'message_params', 'created_at'])
          .select(sql<boolean>`NOT ${readableByChat({ tenantId: input.tenantId, userId: source.requested_by_user_id })}`.as('hidden'))
          .where('thread_id', '=', source.thread_id)
          .where(sql<boolean>`(exists (select 1 from chat_threads where id = chat_messages.thread_id and tenant_id = ${input.tenantId}))`)
          .where('id', '=', passSource.replyMessageId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
        if (!backgroundCheckpointId && typeof reply.content !== 'string') throw new Error('MEMORY_PASS_REPLY_UNAVAILABLE')
        phaseTimestamps.wire_read_started_at=new Date().toISOString()
        const snapshotRow = compactionId || splitHistorical ? undefined : await this.db.selectFrom('agent_session_context_block').select('metadata')
          .where('tenant_id', '=', input.tenantId).where('session_id', '=', source.agent_session_id)
          .where('id', '=', runtimeEventDedupId('chat-memory-pass-wire', input.tenantId, passSource.sourceRunId))
          .where('block_type', '=', 'chat_memory_pass_wire').executeTakeFirst()
        phaseTimestamps.wire_read_finished_at=new Date().toISOString()
        let snapshot: ChatMemoryPassWireSnapshot | null = null
        if (snapshotRow) {
          const saved = object(snapshotRow.metadata), identity = object(saved.source)
          if (saved.schema !== 'sara.chat-memory-pass-wire.v1' ||
              (['tenantId', 'turnId', 'sourceRunId', 'sessionId', 'threadId', 'userMessageId', 'requestedByUserId'] as const)
                .some(key => identity[key] !== passSource[key])) throw new Error('MEMORY_PASS_WIRE_SCOPE_MISMATCH')
          snapshot = { source: passSource, metadata: object(saved.wire) as unknown as ChatMemoryPassWireSnapshot['metadata'] }
        }
        // A real MAIN without its source snapshot is an explicit failure, never a lean downgrade.
        if (!snapshot && !compactionId && !splitHistorical && await this.db.selectFrom('ai_provider_attempt').select('id')
          .where('tenant_id', '=', input.tenantId).where('run_id', '=', passSource.sourceRunId)
          .where('runtime_key', '=', 'canonical_agent.chat').executeTakeFirst()) throw new Error('MEMORY_PASS_WIRE_UNAVAILABLE')
        // A pass with a saved transcript checks its delta itself. Without one this answer would go out as it is.
        if (!snapshot && !compactionId && reply.hidden) throw new Error('MEMORY_PASS_REPLY_UNAVAILABLE')
        const recentMessages = snapshot || compactionId || splitHistorical || ownerFeedbackNoReply ? [] : await this.db.selectFrom('chat_messages')
          .select(['id', 'thread_id', 'role', 'semantic_type', 'content', 'message_params'])
          .where('thread_id', '=', source.thread_id)
          .where(sql<boolean>`(exists (select 1 from chat_threads where id = chat_messages.thread_id and tenant_id = ${input.tenantId}))`)
          .where('created_at', '<=', reply.created_at).where('semantic_type', '=', 'plain')
          .where('role', 'in', ['user', 'assistant'])
          .where(chatSourceAdmissionSql('message_params'))
          .where(readableByChat({ tenantId: input.tenantId, userId: source.requested_by_user_id }))
          .where('content', 'is not', null).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(6).execute()
        phaseTimestamps.source_preparation_finished_at=new Date().toISOString()
          phaseTimestamps.delta_preparation_started_at=new Date().toISOString()
          const actorContext = { tenantId: input.tenantId, userId: source.requested_by_user_id, tenantRole: readerRole, isPlatformAdmin: false }
          const checkpoint = new ChatMemoryPassProposalCheckpoint(this.db, passSource, runId, memoryPassDeadBefore())
          proposalOwned = true
          const parkLease = async (awaitingUntil: Date, beforeRelease?: (trx: Transaction<Database>) => Promise<void>) => {
            await chatMemoryPassTransaction(this.db, async trx => {
              const scopedLedger = new PreparedWorkLedgerService(trx)
              if (!await scopedLedger.hasActiveLease({ ...input, executor: trx, lockForPersistence: true })) throw new MemoryPassLeaseLost()
              if (beforeRelease) await beforeRelease(trx)
              await persistRun(trx, 'awaiting_external_judgment')
              const metrics = { memory_pass: { ...metadata, pass_run_id: runId, status: 'awaiting_external_judgment',
                checkpoint_id: checkpoint.checkpointId, awaiting_until: awaitingUntil.toISOString() } }
              await trx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || ${JSON.stringify(metrics)}::jsonb` })
                .where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
              if (!await scopedLedger.releaseUnstartedClaim({ ...input, reason: 'awaiting_external_judgment', runAfter: awaitingUntil })) throw new MemoryPassLeaseLost()
            })
          }
          if (external) {
            const waiting = await runWithDatabaseTenantContext(actorContext, () => checkpoint.awaiting())
            if (waiting && waiting.awaitingUntil.getTime() > Date.now()) {
              await runWithDatabaseTenantContext(actorContext, () => parkLease(waiting.awaitingUntil))
              return result(false, { memory_pass_status: 'awaiting_external_judgment' })
            }
            if (waiting) await runWithDatabaseTenantContext(actorContext, () => checkpoint.expireAwaiting())
          }
          const proposalCheckpoint = originalProposalRunId
            ? new ChatMemoryPassProposalCheckpoint(this.db, checkpointSource, originalProposalRunId, memoryPassDeadBefore())
            : checkpoint
          const savedProposal = await runWithDatabaseTenantContext(actorContext, () => proposalCheckpoint.read())
          if (originalProposalRunId && !savedProposal) throw new Error('MEMORY_PASS_MODEL_RESULT_MISSING')
          const recordedPageCount = savedProposal?.recordedPageCount ?? 0
          const needsNextPage = Boolean(recordedPageCount > 0 && recordedPageCount < MEMORY_PASS_MAX_PAGES &&
            savedProposal && memoryPassPageIsFull(savedProposal.modelResult))
          const delta = (!savedProposal || needsNextPage) && snapshot && !compactionId && !backgroundCheckpointId && !ownerFeedbackNoReply
            ? await readChatMemoryPassDelta(this.db, passSource) : undefined
          // Capture server-loaded identities before any model response is handled.
          const sourceScopes = savedProposal?.sourceScopes ?? delta?.sources.map(item => ({ ...item.source }))
          phaseTimestamps.delta_preparation_finished_at=new Date().toISOString()
          phaseTimestamps.candidates_started_at=new Date().toISOString()
          const compactionSource = (!savedProposal || needsNextPage) && compactionId ? await import('./ChatMemoryPassCompactionSource') : undefined
          const preparedCompactionSource = compactionSource
            ? await compactionSource.preparePreCompactionChat(this.db, passSource) : undefined
          const refreshedCandidates: ChatMemoryPassCandidates | null = savedProposal && !needsNextPage ? null : flags.dry_run ? null : compactionSource && preparedCompactionSource
            ? await compactionSource.buildPreCompactionCandidates(this.db, await compactionSource.revalidatePreCompactionChat(this.db, passSource, preparedCompactionSource), passSource)
            : splitHistorical ? {sources:[],objects:[],memories:[],envelope:''}
            : await runWithDatabaseTenantContext(actorContext, () => withCandidatePhaseTimings(phaseTimestamps, () => buildChatMemoryPassCandidateBlock(this.db, passSource, { parkThoughts: external, sourceScopes, signal: stop })))
          const candidates = savedProposal ? savedProposal.candidates : refreshedCandidates
          const candidateEnvelope = refreshedCandidates?.envelope ?? ''
          phaseTimestamps.candidates_finished_at=new Date().toISOString()
          const runner = this.modelRunner ?? (await import('./ChatMemoryPassModel')).runChatMemoryPassModel
          let pageNumber = 1
          const onRequest = async (evidence: ChatMemoryPassRequestEvidence): Promise<void> => {
            if (evidence.providerStartedAt && !phaseTimestamps.first_provider_attempt_at)
              phaseTimestamps.first_provider_attempt_at=evidence.providerStartedAt
            const pageTag = pageNumber === 1 ? '' : `page_${pageNumber}_`
            phaseTimestamps[`provider_${evidence.attempt}_${pageTag}${evidence.phase}_captured_at`]=new Date().toISOString()
            await chatMemoryPassTransaction(this.db, async trx => {
              const scopedLedger = new PreparedWorkLedgerService(trx)
              if (!await scopedLedger.hasActiveLease({ ...input, executor: trx, lockForPersistence: true })) throw new MemoryPassLeaseLost()
              const id = runtimeEventDedupId('chat-memory-pass-request', input.tenantId, runId,
                String(input.leaseGeneration), String(evidence.attempt), evidence.phase, evidence.providerAttemptId ?? 'no-attempt')
              await trx.insertInto('agent_session_context_block').values({
                id, tenant_id: input.tenantId, session_id: source.agent_session_id!,
                block_type: 'chat_memory_pass_request', generation: input.leaseGeneration,
                content: JSON.stringify({ capture_status: evidence.captureStatus, request: evidence.storedRequest }), created_at: new Date(),
                metadata: { kind: 'canonical_provider_request_reference', ...(pageNumber > 1 && { page: pageNumber }), run_id: runId, source_run_id: passSource.sourceRunId,
                  chat_turn_id: passSource.turnId, thread_id: passSource.threadId, prepared_job_id: job.id,
                  model: evidence.model, protocol: evidence.protocol, attempt: evidence.attempt, phase: evidence.phase,
                  snapshot_sha256: evidence.snapshotSha256, provider_attempt_id: evidence.providerAttemptId,
                  capture_status: evidence.captureStatus, request_sha256: evidence.storedRequest?.sha256 ?? null,
                  request_file: evidence.storedRequest?.requestFile ?? null,
                  request_bytes: evidence.storedRequest?.bytes ?? null,
                  physical_wire_serialization: 'gateway_owned', phase_timestamps:{...phaseTimestamps} },
              }).onConflict(oc => oc.column('id').doNothing()).execute()
            })
            if (evidence.providerAttemptId) observedProviderCall.attempt = { id: evidence.providerAttemptId, checkpoint }
          }
          const modelInput = { historicalSplit: historicalOriginals ? {originals:historicalOriginals} : undefined, source: passSource, authorizedSource: passSource, runId, snapshot, delta, candidateEnvelope, proposalSources: candidates?.sources, programSources: candidates?.sources.filter(item => item.program || item.programDerived), backgroundOwnerContent: backgroundCheckpointId
            ? candidates?.sources.find(item => item.ref === 'u0')?.text : undefined, onRequest,
            preparedCompactionSource,
            reply: { ...reply, tenant_id: input.tenantId, content: typeof reply.content === 'string' ? reply.content : '' }, recentMessages: recentMessages.map(message => ({ ...message, tenant_id: input.tenantId, content: message.content! })) }
          if (external && candidates && !savedProposal && !await runWithDatabaseTenantContext(actorContext, () => checkpoint.exists())) {
            // The later external fetch must re-admit working-note values before disclosure.
            const parkedEnvelope = candidates.envelope.replace(/^<known_working_notes .*<\/known_working_notes>$/m, PARKED_WORKING_NOTES)
            const built = buildChatMemoryPassRequest({ source: passSource, reply: modelInput.reply, wire: null,
              authorizedSource: passSource, recentMessages: modelInput.recentMessages, candidateEnvelope: parkedEnvelope })
            const { redactions, ...request } = externalPassRequestTexts(built, parkedEnvelope)
            const awaitingSince = new Date(), awaitingUntil = new Date(awaitingSince.getTime() + 24 * 60 * 60 * 1000)
            await runWithDatabaseTenantContext(actorContext, () => parkLease(awaitingUntil, async trx => {
              await checkpoint.park(trx, { candidates, sourceScopes, request, requestRedactions: redactions,
                preparedJobId: input.preparedJobId, awaitingSince, awaitingUntil })
              if (built.envelopeAudits?.length) await persistEnvelopeNeutralizationInterventions(trx, {
                tenantId: input.tenantId, sessionId: passSource.sessionId, runId, audits: built.envelopeAudits })
            }))
            return result(false, { memory_pass_status: 'awaiting_external_judgment' })
          }
          if (savedProposal && recordedPageCount === 0) {
            modelResult = savedProposal.modelResult
            phaseTimestamps.proposal_reused_at = new Date().toISOString()
          } else {
            attempt = job.attempt
            let pageCount = recordedPageCount
            let firstProviderAttemptId: string | undefined
            let collected: ChatMemoryPassModelResult
            if (savedProposal) {
              collected = savedProposal.modelResult
            } else {
              // Reserve before dispatch; prior calls must have terminal outcomes before a retry.
              if (!await ledger.extendLease({ ...input, leaseSeconds: CHAT_MEMORY_PASS_LEASE_SECONDS })) throw new MemoryPassLeaseLost()
              stop?.throwIfAborted()
              const schemaRejection = await runWithDatabaseTenantContext(actorContext,
                () => checkpoint.reserve(candidates?.memories.map(memory => memory.unitId) ?? []))
              retryingSchemaRejection = Boolean(schemaRejection)
              phaseTimestamps.model_1_started_at = new Date().toISOString()
              try {
                collected = await runner(this.db, { ...modelInput, attempt, stopSignal: stop,
                  schemaRejectionFields: schemaRejection ? schemaRejection.fields : undefined,
                  onPhase: phase => { phaseTimestamps[`model_1_${phase}_at`] = new Date().toISOString() } })
              } finally { phaseTimestamps.model_1_finished_at = new Date().toISOString() }
              modelResult = collected
              firstProviderAttemptId = currentProviderAttempt()?.id
              if (!splitHistorical && memoryPassPageIsFull(collected)) {
                if (!firstProviderAttemptId) throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
                const providerAttemptId = firstProviderAttemptId
                await runWithDatabaseTenantContext(actorContext, () => checkpoint.recordPage(
                  { modelResult: collected, candidates, sourceScopes }, 1, providerAttemptId))
                pageCount = 1
              }
            }
            if (needsNextPage && !isDeepStrictEqual(pageCandidateBindings(candidates), pageCandidateBindings(refreshedCandidates)))
              collected = { ...collected, pagesIncomplete: true }
            while (pageCount > 0 && pageCount < MEMORY_PASS_MAX_PAGES &&
                !collected.pagesIncomplete && memoryPassPageIsFull(collected)) {
              pageNumber = pageCount + 1
              stop?.throwIfAborted()
              if (!await ledger.extendLease({ ...input, leaseSeconds: CHAT_MEMORY_PASS_LEASE_SECONDS })) throw new MemoryPassLeaseLost()
              let schemaRejection: Awaited<ReturnType<typeof checkpoint.reservePage>>
              try {
                schemaRejection = await runWithDatabaseTenantContext(actorContext, () => checkpoint.reservePage(pageNumber))
              } catch (error) {
                if (!(error instanceof MemoryPassProposalPending) || error.retryAt) throw error
                collected = { ...collected, pagesIncomplete: true }
                break
              }
              observedProviderCall.attempt = undefined
              let page: ChatMemoryPassModelResult
              try {
                page = await runner(this.db, { ...modelInput, attempt, stopSignal: stop,
                  schemaRejectionFields: schemaRejection ? schemaRejection.fields : undefined,
                  continuation: { page: pageNumber, schemaRetry: Boolean(schemaRejection), accepted: proposalsOf(collected.proposals) } })
              } catch (error) {
                if (!(error instanceof ChatMemoryPassProviderError)) throw error
                const rejected = currentProviderAttempt()
                if (error.code === 'MEMORY_PASS_SCHEMA_INVALID' && !schemaRejection && rejected) {
                  const fields = memoryPassFailureDetail(error)?.fields
                  const recorded = await runWithDatabaseTenantContext(actorContext, () => chatMemoryPassTransaction(this.db, async trx => {
                    if (!await new PreparedWorkLedgerService(trx).hasActiveLease({ ...input, executor: trx, lockForPersistence: true }))
                      throw new MemoryPassLeaseLost()
                    return checkpoint.recordSchemaRejection(trx, rejected.id, Array.isArray(fields) ? fields : [], pageNumber)
                  }))
                  if (recorded) continue
                }
                collected = { ...collected, pagesIncomplete: true }
                break
              }
              const providerAttempt = currentProviderAttempt()
              if (!providerAttempt) throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
              collected = appendMemoryPassPage(collected, page)
              await runWithDatabaseTenantContext(actorContext, () => checkpoint.recordPage(
                { modelResult: collected, candidates, sourceScopes }, pageNumber, providerAttempt.id))
              pageCount = pageNumber
            }
            if (pageCount === MEMORY_PASS_MAX_PAGES && memoryPassPageIsFull(collected))
              collected = { ...collected, pagesIncomplete: true }
            modelResult = collected
            if (pageCount > 0 && !await ledger.extendLease({ ...input, leaseSeconds: CHAT_MEMORY_PASS_LEASE_SECONDS })) throw new MemoryPassLeaseLost()
            await checkpoint.save({ modelResult, candidates, sourceScopes }, pageCount === 0 ? firstProviderAttemptId : undefined)
            phaseTimestamps.proposal_saved_at = new Date().toISOString()
          }
          failedReason = null
          if (!modelResult) throw new Error('MEMORY_PASS_MODEL_RESULT_MISSING')
          if (!Array.isArray(modelResult.proposals?.entries)) throw new Error('MEMORY_PASS_SCHEMA_INVALID')
          const committedModel = modelResult
          const journal = { tenantId: input.tenantId, sessionId: source.agent_session_id!, runId: originalProposalRunId ?? runId,
            proposals: proposalsOf(committedModel.proposals), invalidEntries: committedModel.invalidEntries }
          stop?.throwIfAborted()
          if (!flags.dry_run && candidates) {
            // A ready checkpoint never changes, so an earlier attempt applied these same proposals.
            const receipted = savedProposal && recordedPageCount === 0
              ? await runWithDatabaseTenantContext(actorContext, () => readMemoryPassReceiptedResults(this.db, {
                tenantId: input.tenantId, sessionId: source.agent_session_id!, runId: originalProposalRunId ?? runId,
                proposals: [...journal.proposals, ...(journal.invalidEntries ?? []).map(item => item.proposal)] })) : undefined
            const commitOrigin = performance.now()
            phaseTimestamps.commit_started_at=new Date().toISOString()
            const timing: MemoryCommitPhaseTiming = { entries: [], offset: () => performance.now() - commitOrigin }
            const loopDelay = monitorEventLoopDelay({ resolution: 20 })
            loopDelay.enable()
            const committed = await (async () => {
              const endToolTiming = beginLogolyticsTurnPhase('tools')
              try {
                const { MemoryCommitService } = await import('../../atomic-units/MemoryCommitService')
                const writer = new MemoryCommitService(this.db)
                const commitInput: Parameters<typeof writer.commit>[0] = {
                  authority: { source: passSource, sourceScopes, preparedJobId: input.preparedJobId,
                    workerId: input.workerId, leaseGeneration: input.leaseGeneration },
                  arguments: committedModel.commitArguments ?? committedModel.rawArguments, sources: candidates.sources, objects: candidates.objects, memories: candidates.memories,
                  workingNotes: candidates.workingNotes,
                  model: committedModel.model, provider: committedModel.provider ?? committedModel.protocol,
                  historicalSplit: historicalOriginals ? {originals:historicalOriginals} : undefined,
                  beforeEntry: () => stop?.throwIfAborted(),
                  // The receipt stands or falls with the entry, so a worker killed right here repeats nothing.
                  receiptEntry: async (trx, results) => { await appendMemoryPassProposalOutcomes(trx, { ...journal, entries: results }) },
                  afterEntryCommit: () => keeper.renewIfDue(), commitTiming: timing, receipted,
                  onCommitted: committed => { entries = committed } }
                return await runWithDatabaseTenantContext(actorContext, () => committedModel.commitPages
                  ? writer.commitPages(commitInput, committedModel.commitPages) : writer.commit(commitInput))
              } finally {
                endToolTiming?.()
                loopDelay.disable()
                commitTiming = { entries: timing.entries, duration_ms: timing.offset(),
                  event_loop_delay_max_ms: loopDelay.count ? loopDelay.max / 1e6 : null }
              }
            })()
            entries = committed.entries
            phaseTimestamps.commit_finished_at=new Date().toISOString()
            openQuestion = committed.open_question
            questionNoStore = committed.question_no_store
            promiseUnbacked = committed.reply_promise_unbacked
            stop?.throwIfAborted()
            // Refused entries go back to the model once, with the reason. Historical splits and rule repairs are all or nothing.
            const refused = splitHistorical || ruleRepair ? [] : rejectedProposals(committedModel, entries)
            if (!splitHistorical && !ruleRepair) corrected = new Set()
            // Entries judged outside SARA are not sent to a model of hers.
            if (refused.length && committedModel.protocol !== 'external') {
              const passCandidates = candidates
              const answer = await askCorrectionOnce(this.db, passSource, originalProposalRunId ?? runId, async () => {
                try {
                  const reply = await runner(this.db, { ...modelInput, attempt: job.attempt, stopSignal: stop,
                    correction: { rejected: refused.map(({ entry, reason }) => ({ entry, reason })) } })
                  stop?.throwIfAborted()
                  return proposalsOf(reply.commitArguments ?? reply.rawArguments)
                } catch (error) {
                  stop?.throwIfAborted()
                  if (!(error instanceof ChatMemoryPassProviderError)) throw error
                  console.warn('[Chat memory pass correction not answered]', { run_id: runId, prepared_job_id: job.id, code: error.code })
                  return []
                }
              }, input.leaseGeneration)
              const { entries: again, byRef } = correctionTargets(refused, answer)
              if (again.length) {
                const originals = proposalsOf(committedModel.proposals).length
                const offset = originals + (committedModel.invalidEntries?.length ?? 0)
                // The writer numbers this smaller batch from offset. Receipts belong to the immutable
                // original journal, including the schema refusals that were never in the first writer batch.
                const replay = new Map<number, MemoryCommitEntryResult[]>()
                again.forEach((entry, index) => {
                  const prior = receipted?.get(byRef.get(entry.ref)!)
                  if (prior) replay.set(offset + index, prior.map(result => ({ ...result, proposal_ordinal: offset + index })))
                })
                const at = (result: MemoryCommitEntryResult) => {
                  const ordinal = byRef.get(again[(result.proposal_ordinal ?? offset) - offset]!.ref)!
                  return { ...result, proposal_ordinal: ordinal }
                }
                const { MemoryCommitService } = await import('../../atomic-units/MemoryCommitService')
                const written = await runWithDatabaseTenantContext(actorContext, () => new MemoryCommitService(this.db).commit({
                  authority: { source: passSource, sourceScopes, preparedJobId: input.preparedJobId,
                    workerId: input.workerId, leaseGeneration: input.leaseGeneration },
                  arguments: { entries: again }, receipted: replay, sources: passCandidates.sources, objects: passCandidates.objects,
                  memories: passCandidates.memories, workingNotes: passCandidates.workingNotes,
                  model: committedModel.model, provider: committedModel.provider ?? committedModel.protocol,
                  beforeEntry: () => stop?.throwIfAborted(), afterEntryCommit: () => keeper.renewIfDue(),
                  receiptEntry: async (trx, results) => { await appendMemoryPassProposalOutcomes(trx, { ...journal, entries: results.map(at) }) },
                }, offset))
                for (const result of written.entries.map(at)) {
                  // A schema refusal has its own receipt line until something of it is stored.
                  if (isRefusedEntry(result) && result.proposal_ordinal >= originals) continue
                  if (['stored', 'updated', 'unchanged'].includes(result.action)) corrected!.add(result.proposal_ordinal)
                  entries = [...entries.filter(entry => entry.proposal_ordinal !== result.proposal_ordinal || !isRefusedEntry(entry)), result]
                }
              }
            }
            const {finishChatMemoryPassRepresentations,countChatMemoryPassFactAnchors} = await import('./ChatMemoryPassNeighbors')
            if (compactionId || splitHistorical) neighborCheck={eligible_new_fact_anchors:countChatMemoryPassFactAnchors(entries),status:'not_applicable',reason:splitHistorical?'no_comparable_new_entry':'compaction',judgments:0}
            neighborJudgments = compactionId || splitHistorical ? [] : await runWithDatabaseTenantContext(actorContext,()=>finishChatMemoryPassRepresentations(this.db,{
              authority:{source:passSource,preparedJobId:input.preparedJobId,workerId:input.workerId,leaseGeneration:input.leaseGeneration},
              entries,objects:candidates.objects,onWait: value => { wait = value },
              savedThisTurnUnitIds:candidates.memories.filter(memory => memory.savedThisTurn).map(memory => memory.unitId),
              onCheck:(check,judgments)=>{
                neighborCheck=check;neighborJudgments=[...judgments]
              }}))
          }
        } finally { await keeper.stop() }
      }
      return await settle()
    } catch (error) {
      if (error instanceof MemoryPassLeaseLost) return result(false)
      // The worker stops. What is stored stays, the attempt does not count and the next worker goes on.
      if (error instanceof MemoryPassHandover) {
        const released = await ledger.releaseUnstartedClaim({ ...input, reason: MEMORY_PASS_HANDOVER, runAfter: successorRunAfter() })
        return result(false, { memory_pass_status: released ? 'pending' : 'lease_lost', memory_pass_reason: MEMORY_PASS_HANDOVER })
      }
      // Waiting for a still-live prior call is not a new provider attempt.
      if (error instanceof MemoryPassProposalPending && error.retryAt) {
        const released = await ledger.releaseUnstartedClaim({ ...input, reason: 'memory_pass_proposal_pending', runAfter: error.retryAt })
        return result(false, { memory_pass_status: released ? 'pending' : 'lease_lost' })
      }
      // The live partial-write failure had no actionable location. Log code-owned frames only;
      // provider messages, SQL text, arguments, source values and credentials never enter this log.
      const currentSourceUnavailable = error instanceof Error && error.message === MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE
      failureCode = currentSourceUnavailable ? MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE : memoryPassFailureCode(error)
      if (ruleRepair && error instanceof ChatMemoryPassRecoveryError)
        repairRejectionReason = error.reason ?? error.code
      failureDetail = memoryPassFailureDetail(error)
      const attemptFailure = failureLine(phaseTimestamps.commit_finished_at ? 'after_commit' :
        phaseTimestamps.commit_started_at ? 'commit' : 'prepare', failureCode, error)
      console.error('[Chat memory pass failed]', { run_id:runId, prepared_job_id:job.id, ...attemptFailure })
      // Entries commit one by one. Keep their receipts now, because the retry may never run.
      if (modelResult && entries.some(entry => entry.unit_id || entry.topic_capture)) {
        const { proposals, invalidEntries } = modelResult
        await chatMemoryPassTransaction(this.db, async trx => {
          if (!await new PreparedWorkLedgerService(trx).hasActiveLease({ ...input, executor: trx, lockForPersistence: true })) return
          await appendMemoryPassProposalOutcomes(trx, { tenantId: input.tenantId, sessionId: source.agent_session_id!,
            runId: originalProposalRunId ?? runId, proposals: proposalsOf(proposals), invalidEntries, entries })
        }).catch(receiptError => console.error('[Chat memory pass receipt failed]', { run_id: runId,
          prepared_job_id: job.id, code: memoryPassFailureCode(receiptError) }))
      }
      failedReason ??= failureCode ?? 'MEMORY_PASS_EXECUTION_FAILED'
      // A failed commit acknowledgement is not proof of absence. Keep prior successes and
      // expose every remaining proposal as unconfirmed; run-details also reads durable transitions.
      const pending=Array.isArray(modelResult?.proposals.entries)?modelResult.proposals.entries:[]
      for (const proposed of pending) {
        const p=object(proposed)
        if (p.kind==='question_no_store'||typeof p.ref!=='string'||entries.some(e=>e.ref===p.ref)) continue
        entries.push({ref:p.ref,unit_id:null,action:'unconfirmed',outcome:'unconfirmed',kind:String(p.kind??'fact'),
          value:p.contains_credential===true?'':typeof p.value==='string'?p.value:'',derivation:String(p.derivation??''),wording:String(p.wording??'combined'),
          relation:String(p.relation??'new'),target_unit_id:null,sources:[],subject:{type:'workspace',label:'',resolved:false},
          instruction_message_id:null,
          // A missing provider stops the entry before its write, so the receipt can name the cause.
          error_code:failureCode==='AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'?failureCode:'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED'})
      }
      if (failureCode === 'MEMORY_PASS_THREAD_ARCHIVED') {
        // The harness archives acceptance threads right after the turn, so the pass finds its thread
        // archived. That is a clean terminal state: skipped, never permanent_error and no classic
        // fallback. The cause stays in the receipt (failure_code/failed_reason) and the job metrics.
        failedReason = failureCode // not the model retry's generic PROVIDER_ERROR
        try {
          const receiptMetrics = await this.db.transaction().execute(async trx => {
            const scopedLedger = new PreparedWorkLedgerService(trx)
            if (!await scopedLedger.hasActiveLease({ ...input, executor: trx, lockForPersistence: true })) throw new MemoryPassLeaseLost()
            const receipt = await persist(trx, 'skipped', 'thread_archived')
            const metrics = { relation_outcomes: receipt.relation_outcomes, memory_pass: { ...metadata, pass_run_id: runId, status: 'skipped', reason: 'thread_archived',
              cause_code: failureCode, dry_run: flags.dry_run, requested_dry_run: flags.dry_run, catalog_variant: flags.catalog_variant,
              cache_boundary: modelResult?.cacheBoundary ?? null, failed_over_from: modelResult?.failedOverFrom ?? null } }
            await trx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || ${JSON.stringify(metrics)}::jsonb` })
              .where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
            await renewAdmittedChatMemoryPassLeases(trx)
            if (!await scopedLedger.skipClaimed({ ...input, reason: 'thread_archived' })) throw new MemoryPassLeaseLost()
            return receipt
          })
          return result(true, receiptMetrics)
        } catch (skipError) {
          if (skipError instanceof MemoryPassLeaseLost) return result(false)
          throw skipError
        }
      }
      const failed = await this.db.transaction().execute(async trx => {
        const scopedLedger = new PreparedWorkLedgerService(trx)
        if (!await scopedLedger.hasActiveLease({ ...input, executor: trx, lockForPersistence: true })) return null
        // Database conflicts retry the same saved proposal through its durable reservation.
        const conflictRetryAt = memoryPassConflictRetryAt(failureCode, job.attempt)
        const schemaRetryDispatched = retryingSchemaRejection && Boolean(observedProviderCall.attempt)
        const providerRetryAt = modelResult === null && attempt > 0 && !schemaRetryDispatched &&
          ['TIMEOUT', 'PROVIDER_TIMEOUT', 'PROVIDER_ERROR', 'MEMORY_PASS_SCHEMA_INVALID'].includes(failureCode ?? '')
          ? new Date(Date.now() + 1000) : undefined
        let memoryRetryAt = providerRetryAt
        if (providerRetryAt && failureCode === 'MEMORY_PASS_SCHEMA_INVALID') {
          const rejected = observedProviderCall.attempt
          const fields = failureDetail?.fields
          // Commit the rejection and requeue together. A second schema rejection exhausts this retry.
          const recorded = job.attempt < 3 && rejected &&
            await rejected.checkpoint.recordSchemaRejection(trx, rejected.id, Array.isArray(fields) ? fields : [])
          if (!recorded) memoryRetryAt = undefined
        }
        const settlement = await scopedLedger.fail({ ...input,
          ...(repairRejectionReason ? { retryAt: null } : conflictRetryAt !== undefined ? {retryAt:conflictRetryAt} : job.attempt >= 3 ? {retryAt:null} : memoryRetryAt ? {retryAt:memoryRetryAt} :
            attempt > 0 || object(error).providerCallStarted === true ? {retryAt:null} : {}),
          error: { code: 'MEMORY_PASS_EXECUTION_FAILED', cause_code: failureCode, ...(failureDetail ? { failure_detail: failureDetail } : {}), reason: 'execution_failed', failed_reason: failedReason, class: 'runtime',
            ...(repairRejectionReason ? { repair_rejection_reason: repairRejectionReason } : {}),
            retryable: !repairRejectionReason && (conflictRetryAt !== undefined ? conflictRetryAt !== null : job.attempt < 3 && (Boolean(memoryRetryAt) || (attempt === 0 && object(error).providerCallStarted !== true))) } })
        // error_json only keeps the last cause. The job keeps one line per failed attempt.
        await trx.updateTable('prepared_job').set({ metrics_json: sql`jsonb_set(metrics_json, '{memory_pass,attempt_failures}',
            coalesce(metrics_json #> '{memory_pass,attempt_failures}', '[]'::jsonb) || ${JSON.stringify([attemptFailure])}::jsonb)` })
          .where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
        if (settlement === 'permanent_error') {
          // A definitive model-schema rejection precedes checkpoint.save and every business
          // write. Uncertain delivery and saved-proposal apply failures keep their single owner.
          const rejectedBeforeProposal = proposalOwned && modelResult === null && failureCode === 'MEMORY_PASS_SCHEMA_INVALID'
          if ((!proposalOwned || rejectedBeforeProposal) && !splitHistorical && !compactionId && !backgroundCheckpointId && !recoveryAttempt && !ruleRepair && !flags.dry_run && flags.catalog_variant) {
            const {createChatAtomicUnitMaterializationTrigger}=await import('../ChatAtomicUnitMaterializationTrigger')
            const {createChatAtomicUnitSourceRegistrationService}=await import('../ChatAtomicUnitSourceRegistrationService')
            // The failure settlement and idempotent fallback job commit together. The
            // trigger reopens this exact turn through its canonical source/policy reader.
            const dispatched=await runWithDatabaseTenantContext({tenantId:input.tenantId,userId:source.requested_by_user_id,
              tenantRole: readerRole,isPlatformAdmin:false},()=>createChatAtomicUnitMaterializationTrigger(trx,
                createChatAtomicUnitSourceRegistrationService(trx)).dispatchMemoryPassFallback({
                  tenantId:input.tenantId,turnId:source.id,runId:metadata.source_run_id as string,
                  sessionId:source.agent_session_id!,threadId:source.thread_id,
                  requestedByUserId:source.requested_by_user_id,userMessageId:source.user_message_id!,
                  finalMessageId:source.final_message_id!,
                },job.id))
            fallbackReceipt={...dispatched,failure_code:failureCode??failedReason}
          }
          const receipt = await persist(trx, 'failed', 'execution_failed')
          await trx.updateTable('prepared_job').set({ metrics_json: sql`metrics_json || ${JSON.stringify({
            relation_outcomes: receipt.relation_outcomes })}::jsonb` })
            .where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
          return { status: settlement, receipt }
        }
        return { status: settlement }
      })
      const committedFallback=fallbackReceipt as Record<string,unknown>|null
      if (committedFallback?.status==='queued') console.info('[Chat memory pass fallback]',{
        run_id:runId,pass_job_id:job.id,...committedFallback})
      if (failed?.status === 'permanent_error' && !flags.dry_run) await runWithDatabaseTenantContext(
        { tenantId: input.tenantId, userId: source.requested_by_user_id, tenantRole: readerRole, isPlatformAdmin: false },
        async () => (await import('../../ProviderKeyIssueNotifier')).notifyGivenUpOwnServerStep({ tenantId: input.tenantId,
          actorUserId: source.requested_by_user_id, runId, workload: 'chat.memory_pass' }))
        .catch(noticeError => console.error('[Chat memory pass notice failed]', { run_id: runId,
          prepared_job_id: job.id, code: memoryPassFailureCode(noticeError) }))
      return result(failed?.status === 'permanent_error', { ...failed?.receipt, memory_pass_status: failed?.status ?? 'unknown' })
    }
  }
}
