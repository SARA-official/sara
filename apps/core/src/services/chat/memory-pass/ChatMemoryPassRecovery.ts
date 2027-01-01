import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import { createHash } from 'node:crypto'
import { getChatSourceRun, agentSessionScope, listMemoryCommitStepsPage } from '../../../db/repositories/agentSession'
import { readWithdrawnMemorySource } from '../../../db/repositories/atomicUnitMemoryReceipts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { TenantAccessService } from '../../TenantAccessService'
import { TENANT_WORKSPACE_KEY } from '../../atomic-units/AtomicUnitStoreDomain'
import { EvidenceLocatorSchema } from '../../atomic-units/AtomicUnitTypes'
import { chatMessageSourcePayload, hashCanonicalJson } from '../ChatAtomicUnitSourceRegistrationService'
import { chatMessageSender } from '../ChatMessageSender'
import { semanticMemoryLearningAllowed } from '../../../settings/semantic-memory/SemanticMemoryLearningPolicy'
import { memoryPassConflictCodes } from './ChatMemoryPassFailure'
import { chatMemoryPassRuleRepairJobKey, chatMemoryPassRunId, chatMemoryPassSourceRunId,
  dispatchChatMemoryPassAfterCommit, ensureChatMemoryPassJob, readChatMemoryPassFlags, type ChatMemoryPassSource } from './ChatMemoryPassTrigger'

export const SAVED_PROPOSAL_RECOVERY_REASON_PREFIX = 'ELIGIBLE_SAVED_PROPOSAL:'

const systemFaults = new Set(['PROVIDER_OUTPUT_LIMIT_REQUIRED', 'PROVIDER_ERROR', 'TIMEOUT',
  'PROVIDER_TIMEOUT', 'RATE_LIMITED', 'PROVIDER_RATE_LIMITED', 'PROVIDER_PAYMENT_REQUIRED', 'HTTP_402', 'HTTP_429'])
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

/** Recognizes the server-recorded, unreclaimed B note failure diagnosed on 09.11.
 * No caller/model field can supply this proof; admission loads these immutable rows itself.
 */
export function verifiedMemoryPassKeeperLockFailure(input: {
  original: unknown; pass: unknown; sourceRun: unknown; steps: readonly unknown[]
}): boolean {
  const job = object(input.original), pass = object(input.pass), sourceRun = object(input.sourceRun)
  const snapshot = object(pass.tool_scope_snapshot_json), phases = object(snapshot.phase_timestamps)
  if (job.status !== 'permanent_error' || job.object_ref_id !== null ||
      String(job.attempt) !== '1' || String(job.lease_generation) !== '1' ||
      object(job.error_json).cause_code !== 'MEMORY_PASS_LEASE_INVALID' ||
      pass.stop_reason !== 'memory_pass_failed' || object(pass.error_json).cause_code !== 'MEMORY_PASS_LEASE_INVALID' ||
      snapshot.kind !== 'chat_memory_pass' || snapshot.prepared_job_id !== job.id ||
      snapshot.source_run_id !== sourceRun.id || sourceRun.run_type !== 'heartbeat' ||
      typeof phases.commit_started_at !== 'string' || phases.commit_finished_at != null ||
      !Object.entries(phases).some(([key, value]) => /^model_[12]_finished_at$/.test(key) && typeof value === 'string'))
    return false
  const results = input.steps.map(step => object(object(step).result_json)).map(result => object(result.tool_result))
  if (!results.length || results.some(result => object(result.pass).failure_code !== 'MEMORY_PASS_LEASE_INVALID' ||
      object(result.pass).status !== 'failed' || !Array.isArray(result.entries) || result.entries.length === 0)) return false
  return results.every(result => (result.entries as unknown[]).every(value => {
    const entry = object(value)
    return entry.kind === 'chat_note' && entry.outcome === 'unconfirmed' && entry.unit_id === null
  }))
}

/** Failures of the write phase only. A replay applies the saved proposals again and never calls a model;
 * the writer recognizes entries it already committed. Rejected or unconfirmed proposals stay excluded. */
const savedProposalReplayCodes = new Set([...memoryPassConflictCodes, 'PREPARED_WORK_LEASE_EXPIRED', 'MEMORY_PASS_LEASE_INVALID',
  'MEMORY_PASS_NESTED_TRANSACTION', 'MEMORY_PASS_EXECUTION_FAILED'])

function savedProposalConflictCode(causes: readonly unknown[], failedReasons: readonly unknown[]): string | undefined {
  const codes = [...causes, ...failedReasons].filter(code => code != null && code !== '')
  const first = codes[0]
  if (typeof first === 'string' && codes.every(code => typeof code === 'string' && savedProposalReplayCodes.has(code))) return first
}

/** Concrete causes always override a coarse legacy PROVIDER_ERROR classification. No prose parsing. */
export function memoryPassRecoveryEligibility(input: { causes: unknown[]; failedReasons: unknown[];
  archived: boolean; ownerMatches: boolean; withdrawn: boolean; compaction: boolean; verifiedKeeperLockFailure?: boolean;
  verifiedPendingProposalFailure?: boolean; verifiedSavedProposalConflict?: boolean }) {
  if (input.archived) return { eligible: false, reason: 'THREAD_ARCHIVED_OR_MISSING' }
  if (!input.ownerMatches) return { eligible: false, reason: 'ACCESS_DENIED' }
  if (input.withdrawn) return { eligible: false, reason: 'SOURCE_WITHDRAWN' }
  if (input.compaction) return { eligible: false, reason: 'COMPACTION_NOT_FINISHED_TURN' }
  const savedConflict = input.verifiedSavedProposalConflict && savedProposalConflictCode(input.causes, input.failedReasons)
  if (savedConflict) return { eligible: true, reason: `${SAVED_PROPOSAL_RECOVERY_REASON_PREFIX}${savedConflict}` }
  const causes = input.causes.filter((c): c is string => typeof c === 'string' && c.length > 0)
  const verifiedLease = input.verifiedKeeperLockFailure === true && causes.includes('MEMORY_PASS_LEASE_INVALID')
  const allowed = (code: string) => systemFaults.has(code) || (verifiedLease && code === 'MEMORY_PASS_LEASE_INVALID') ||
    (input.verifiedPendingProposalFailure === true && code === 'MEMORY_PASS_PROPOSAL_PENDING')
  if (causes.some(c => !allowed(c)))
    return { eligible: false, reason: `NON_SYSTEM_CAUSE:${causes.find(c => !allowed(c))}` }
  const reasons = input.failedReasons.filter((c): c is string => typeof c === 'string' && c.length > 0)
  if (causes.length) return reasons.some(c => !allowed(c))
    ? { eligible: false, reason: 'CONFLICTING_FAILURE_CLASS' }
    : { eligible: true, reason: `ELIGIBLE:${causes[0]}` }
  // Before R90 the typed output-limit cause was lost; retain the stored system-fault class.
  if (reasons.length && reasons.every(c => systemFaults.has(c)))
    return { eligible: true, reason: `ELIGIBLE_LEGACY_CLASS:${reasons[0]}` }
  return { eligible: false, reason: 'UNPROVEN_SYSTEM_FAULT' }
}

export class ChatMemoryPassRecoveryError extends Error {
  constructor(readonly code: 'MEMORY_PASS_RECOVERY_NOT_FOUND' | 'MEMORY_PASS_RECOVERY_INELIGIBLE' | 'MEMORY_PASS_RECOVERY_DISABLED',
    readonly reason?: string) { super(code) }
}

type RecoveryInput = { tenantId: string; userId: string; turnId: string; repairPreferenceUnitId?: string }
type RuleRepair = { message: string; quote: string; start: number; end: number; existingRuleUnitId?: string }
function rejectRepair(reason: string): never {
  throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_INELIGIBLE', reason)
}

async function requireRecoveryAccess(db: Kysely<Database>, input: RecoveryInput) {
  const access = await new TenantAccessService({ db }).resolveTenantContextFresh({ requestedTenantId: input.tenantId, userId: input.userId })
  if (access.tenantId !== input.tenantId || !access.memberships.some(m => m.tenant_id === input.tenantId && ['admin', 'user'].includes(m.role)))
    throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_NOT_FOUND')
  const flags = await readChatMemoryPassFlags(db, input.tenantId)
  if (!flags.enabled || flags.dry_run || !flags.catalog_variant) throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_DISABLED')
}

async function readRuleRepair(db: Kysely<Database>, source: ChatMemoryPassSource, preferenceUnitId: string, lock: boolean) {
  const { tenantId, requestedByUserId, threadId, userMessageId } = source
  const ownerUnits = readKnowledge('unit').selectAs(db, 'unit')
    .innerJoin('object_ref as owner', join => join.onRef('owner.tenant_id', '=', 'unit.tenant_id')
      .onRef('owner.id', '=', 'unit.subject_object_ref_id').onRef('owner.id', '=', 'unit.primary_scope_object_ref_id'))
    .where('unit.tenant_id', '=', tenantId).where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('owner.object_type', '=', 'user').where('owner.object_id', '=', requestedByUserId)
    .where('owner.deleted_at', 'is', null).where('owner.no_ai_usage', '=', false)
  const preference = await ownerUnits.select(['unit.id', 'unit.value_json'])
    .where('unit.id', '=', preferenceUnitId).where('unit.label_key', '=', 'user.communication_preference').executeTakeFirst()
  if (!preference) throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_NOT_FOUND')
  const preferenceValue = object(preference.value_json)
  const fields = object(preferenceValue.fields)
  const quote = fields.preference
  if (preferenceValue.type !== 'structured' || preferenceValue.schema_id !== 'preference.v1' ||
      fields.dimension !== 'communication' || typeof quote !== 'string' || !quote.trim() || quote.length > 2000)
    rejectRepair('RULE_REPAIR_VERBATIM_EVIDENCE_REQUIRED')

  const sourceQuery = db.selectFrom('chat_messages as message')
    .innerJoin('object_ref as source_ref', join => join.onRef('source_ref.object_id', '=', 'message.id')
      .on('source_ref.tenant_id', '=', tenantId).on('source_ref.object_type', '=', 'chat_message'))
    .selectAll('message').select(['source_ref.id as ref_id', 'source_ref.source_version', 'source_ref.source_hash'])
    .where('message.thread_id', '=', threadId).where('message.id', '=', userMessageId)
    .where('message.role', '=', 'user').where('message.semantic_type', '=', 'plain')
    .where('message.deleted_at', 'is', null).where('message.superseded_by_message_id', 'is', null)
    .where('message.ai_context_enabled', '=', true).where('source_ref.owner_user_id', '=', requestedByUserId)
    .where('source_ref.deleted_at', 'is', null).where('source_ref.no_ai_usage', '=', false)
    .where('source_ref.source_kind', '=', 'user_created')
    .where('source_ref.visibility_scope', 'not in', ['restricted', 'audit_only'])
    .where(sql<boolean>`coalesce(source_ref.privacy_flags->>'sensitivity', 'normal') not in ('sensitive', 'restricted')
      and coalesce(source_ref.privacy_flags->>'ai_context_enabled', 'true') = 'true'`)
  const message = await (lock ? sourceQuery.forShare(['message', 'source_ref']) : sourceQuery).executeTakeFirst()
  if (!message || typeof message.content !== 'string' || (message.chat_turn_id !== null && message.chat_turn_id !== source.turnId) ||
      await chatMessageSender(db, { ...message, tenant_id: tenantId }) !== 'owner' ||
      hashCanonicalJson(chatMessageSourcePayload(message)) !== message.source_hash)
    rejectRepair('RULE_REPAIR_OWNER_SOURCE_UNAVAILABLE')
  const evidenceQuery = readKnowledge('evidence').selectAs(db, 'evidence')
    .where('evidence.tenant_id', '=', tenantId).where('evidence.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('evidence.evidence_object_ref_id', '=', message.ref_id)
    .where('evidence.locator_type', '=', 'text_span').where('evidence.evidence_role', '=', 'supporting')
    .where('evidence.source_version', '=', String(message.source_version))
    .where('evidence.source_hash', '=', Buffer.from(message.source_hash, 'hex'))
  const citations = await evidenceQuery.select(['evidence.locator_json', 'evidence.quote_text'])
    .where('evidence.unit_id', '=', preferenceUnitId)
    .where(eb => eb.or([eb('evidence.quote_text', '=', quote), eb('evidence.quote_text', 'is', null)]))
    .execute()
  const verbatimCitations = citations.filter(citation => citation.quote_text === quote)
  // AU7 clears the preference's quote copy and preserves its source address. The address
  // can identify an existing rule whose own evidence still verifies the exact quote.
  const sourceCitations = verbatimCitations.length ? verbatimCitations : citations
  const span = EvidenceLocatorSchema.safeParse(sourceCitations[0]?.locator_json)
  if (sourceCitations.length !== 1 || !span.success || span.data.type !== 'text_span' ||
      span.data.segment_ref.tenant_id !== tenantId || span.data.segment_ref.object_type !== 'chat_message' ||
      span.data.segment_ref.object_id !== userMessageId ||
      message.content.slice(span.data.start_offset, span.data.end_offset) !== quote)
    rejectRepair('RULE_REPAIR_VERBATIM_EVIDENCE_REQUIRED')
  const { start_offset: start, end_offset: end } = span.data
  const key = createHash('sha256').update(JSON.stringify([userMessageId, message.source_version, message.source_hash, start, end])).digest('hex')
  const repair = { key, message: message.content, quote, start, end }
  const activeHeads = ownerUnits.innerJoin(readKnowledge('head').as('head'), join => join.onRef('head.tenant_id', '=', 'unit.tenant_id')
    .onRef('head.workspace_key', '=', 'unit.workspace_key').onRef('head.current_unit_id', '=', 'unit.id')
    .onRef('head.subject_object_ref_id', '=', 'unit.subject_object_ref_id')
    .onRef('head.primary_scope_object_ref_id', '=', 'unit.primary_scope_object_ref_id')
    .onRef('head.label_key', '=', 'unit.label_key'))
    .where('head.exposure_state', '=', 'active').where('head.contradiction_group_id', 'is', null)
    .where(eb => eb.or([eb('unit.valid_from', 'is', null), eb('unit.valid_from', '<=', new Date())]))
    .where(eb => eb.or([eb('unit.valid_until', 'is', null), eb('unit.valid_until', '>', new Date())]))
    .where(eb => eb.not(eb.exists(eb.selectFrom(readKnowledge('trash').as('trash')).select('trash.unit_id')
      .whereRef('trash.tenant_id', '=', 'unit.tenant_id').whereRef('trash.workspace_key', '=', 'unit.workspace_key')
      .whereRef('trash.unit_id', '=', 'unit.id'))))
  const activeRules = activeHeads.select('unit.id').where('unit.label_key', '=', 'chat.stable_constraint')
    .where(sql<boolean>`unit.value_json->>'type' = 'string' and unit.value_json->>'value' = ${quote}`)
    .where(eb => eb.exists(evidenceQuery.select('evidence.unit_id').where('evidence.quote_text', '=', quote)
      .where(sql<boolean>`evidence.unit_id = unit.id and evidence.locator_json = ${JSON.stringify(span.data)}::jsonb`)))
  const matchingRules = await (lock ? activeRules.forShare('head') : activeRules).execute()
  if (matchingRules.length > 1) rejectRepair('RULE_REPAIR_RULE_HEAD_AMBIGUOUS')
  if (matchingRules[0]) return { ...repair, existingRuleUnitId: matchingRules[0].id }

  if (verbatimCitations.length !== 1) rejectRepair('RULE_REPAIR_VERBATIM_EVIDENCE_REQUIRED')
  const activePreference = activeHeads.select('unit.id').where('unit.id', '=', preferenceUnitId)
  if (!await (lock ? activePreference.forShare('head') : activePreference).executeTakeFirst())
    rejectRepair('RULE_REPAIR_PREFERENCE_NOT_ACTIVE')
  if (await readWithdrawnMemorySource(db, source)) rejectRepair('RULE_REPAIR_SOURCE_WITHDRAWN')
  return { ...repair, existingRuleUnitId: undefined }
}

/** Reused at admission AND execution/write fences: revocation/archive always wins. */
export async function readChatMemoryPassRecoverySource(db: Kysely<Database>, input: RecoveryInput & {
  recoveryAttempt?: number; lockRepairSource?: boolean
}): Promise<{ source: ChatMemoryPassSource; originalJobId: string; eligibilityReason: string; explicitRetryGrantId?: string; repair?: RuleRepair }> {
  const turnQuery = db.selectFrom('chat_turn as turn')
    .innerJoin('chat_threads as thread', j => j.onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
    .select(['turn.id', 'turn.thread_id', 'turn.agent_session_id', 'turn.user_message_id', 'turn.final_message_id',
      'turn.cancel_requested_at', 'thread.is_archived'])
    .where('turn.tenant_id', '=', input.tenantId).where('turn.id', '=', input.turnId)
    .where('turn.requested_by_user_id', '=', input.userId).where('thread.owner_user_id', '=', input.userId)
    .where('turn.status', '=', 'completed').where('turn.terminal_reason', '=', 'assistant_reply_persisted')
  const turn = await (input.lockRepairSource ? turnQuery.forShare(['turn', 'thread']) : turnQuery).executeTakeFirst()
  if (!turn?.agent_session_id || !turn.final_message_id || !turn.user_message_id) throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_NOT_FOUND')
  const original = await db.selectFrom('prepared_job').select(['id', 'status', 'metrics_json', 'error_json', 'object_ref_id', 'attempt', 'lease_generation'])
    .where('tenant_id', '=', input.tenantId).where('lane', '=', 'prepared.atomic_unit').where('job_version', '=', 'chat_memory_pass')
    .where('source_job_table', '=', 'chat_turn').where('source_job_id', '=', input.turnId)
    .where('idempotency_key', '=', `chat-memory-pass:${input.turnId}`).executeTakeFirst()
  const meta = object(object(original?.metrics_json).memory_pass)
  if (!original || (original.status !== 'permanent_error' && !(input.repairPreferenceUnitId && original.status === 'completed')) ||
      meta.session_id !== turn.agent_session_id ||
      meta.thread_id !== turn.thread_id || meta.requested_by_user_id !== input.userId ||
      meta.user_message_id !== turn.user_message_id || meta.reply_message_id !== turn.final_message_id ||
      typeof meta.source_run_id !== 'string') throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_INELIGIBLE')
  const originalRunId = chatMemoryPassRunId(input.tenantId, input.turnId)
  const pass = await getChatSourceRun(agentSessionScope(input.tenantId, db), originalRunId, turn.agent_session_id, input.turnId)
  if (input.repairPreferenceUnitId) {
    if (turn.is_archived !== false || turn.cancel_requested_at || meta.compaction_id ||
        pass?.stop_reason !== (original.status === 'completed' ? 'memory_pass_completed' : 'memory_pass_failed'))
      rejectRepair('RULE_REPAIR_ORIGINAL_TURN_UNAVAILABLE')
    await requireRecoveryAccess(db, input)
    if (!await semanticMemoryLearningAllowed(db, input.tenantId, 'chat_statements', true))
      rejectRepair('RULE_REPAIR_LEARNING_DISABLED')
    const source: ChatMemoryPassSource = { tenantId: input.tenantId, requestedByUserId: input.userId, turnId: input.turnId,
      threadId: turn.thread_id, sessionId: turn.agent_session_id, userMessageId: turn.user_message_id,
      replyMessageId: turn.final_message_id, sourceRunId: meta.source_run_id }
    const { key, ...repair } = await readRuleRepair(db, source, input.repairPreferenceUnitId, input.lockRepairSource === true)
    source.ruleRepair = { key, preferenceUnitId: input.repairPreferenceUnitId }
    return { source, originalJobId: original.id, eligibilityReason: 'ELIGIBLE_VERBATIM_RULE_REPAIR', repair }
  }
  if (!pass || pass.stop_reason !== 'memory_pass_failed') throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_INELIGIBLE')
  const steps = await (async () => {
      const first = await listMemoryCommitStepsPage(agentSessionScope(input.tenantId, db), originalRunId)
      const rows = [...first.rows]
      let after = first.next
      while (after) { const page = await listMemoryCommitStepsPage(agentSessionScope(input.tenantId, db), originalRunId, { after }); rows.push(...page.rows); after = page.next }
      return rows
    })()
  const errors = [object(original.error_json), object(pass?.error_json), ...steps.map(s => object(s.error_json))]
  const receipts = steps.map(s => object(object(object(s.result_json).tool_result).pass))
  // Load source identity only for a concrete lease failure; provider recovery has no new query.
  const hasLeaseCause = errors.some(error => error.cause_code === 'MEMORY_PASS_LEASE_INVALID') ||
    receipts.some(receipt => receipt.failure_code === 'MEMORY_PASS_LEASE_INVALID')
  const sourceRun = hasLeaseCause ? await getChatSourceRun(agentSessionScope(input.tenantId, db), meta.source_run_id, turn.agent_session_id, input.turnId) : undefined
  const verifiedKeeperLockFailure = hasLeaseCause && verifiedMemoryPassKeeperLockFailure({ original, pass, sourceRun, steps })
  const causes = [...errors.map(e => e.cause_code),
    ...errors.map(e => e.code === 'MEMORY_PASS_EXECUTION_FAILED' ? null : e.code),
    ...receipts.map(r => r.failure_code)]
  const failedReasons = [...errors.map(e => e.failed_reason), ...receipts.map(r => r.failed_reason)]
  const originalStepId = runtimeEventDedupId('chat-memory-pass-step', input.tenantId, input.turnId)
  const verifiedSavedProposalConflict = Boolean(savedProposalConflictCode(causes, failedReasons) &&
    // An expired lease ends the job without a receipt step.
    (steps.some(step => step.id === originalStepId && step.session_id === turn.agent_session_id && step.status === 'failed') ||
      (!steps.length && causes.includes('PREPARED_WORK_LEASE_EXPIRED'))) &&
    await db.selectFrom('agent_session_context_block').select('id')
      .where('tenant_id', '=', input.tenantId).where('session_id', '=', turn.agent_session_id)
      .where('id', '=', runtimeEventDedupId('chat-memory-pass-proposal', input.tenantId, originalRunId))
      .where('block_type', '=', 'chat_memory_pass_proposal')
      .where(sql<boolean>`metadata->>'state' = 'ready'`).executeTakeFirst())
  // The pending classification alone cannot prove that another call is safe. Every
  // recorded attempt must have a terminal lost/timeout outcome; no attempts is safe.
  const hasPending = [...causes, ...failedReasons].includes('MEMORY_PASS_PROPOSAL_PENDING')
  const attempts = hasPending ? await db.selectFrom('ai_provider_attempt as attempt')
    .leftJoin('ai_provider_attempt_outcome as outcome', join => join
      .onRef('outcome.tenant_id', '=', 'attempt.tenant_id').onRef('outcome.attempt_id', '=', 'attempt.id'))
    .select(['outcome.terminal_status', 'outcome.error_code'])
    .where('attempt.tenant_id', '=', input.tenantId)
    .where('attempt.run_id', '=', originalRunId)
    .where('attempt.workload', '=', 'chat.memory_pass').execute() : []
  const verifiedPendingProposalFailure = hasPending && attempts.every(attempt =>
    attempt.terminal_status === 'timed_out' ||
    (attempt.terminal_status === 'unknown' && ['worker_lost', 'PROVIDER_ATTEMPT_ABANDONED_NO_OUTCOME'].includes(attempt.error_code ?? '')))
  const eligibility = memoryPassRecoveryEligibility({ archived: turn.is_archived !== false, ownerMatches: true,
    withdrawn: Boolean(turn.cancel_requested_at || await chatMemoryPassRecoverySourceWithdrawn(db, {tenantId:input.tenantId,turnId:input.turnId,threadId:turn.thread_id,userMessageId:turn.user_message_id,replyMessageId:turn.final_message_id})), compaction: Boolean(meta.compaction_id),
    causes, failedReasons, verifiedKeeperLockFailure, verifiedPendingProposalFailure, verifiedSavedProposalConflict })
  // R139's two paid, invalid first responses need explicit operator decisions, not
  // rewritten errors or general deadlock/schema exceptions. Current withdrawal,
  // archive and ownership denials above still win. The grant binds the untouched
  // original job/run/error snapshot and its paid response evidence.
  const explicitRetryCause = eligibility.reason === 'NON_SYSTEM_CAUSE:40P01' ? '40P01'
    : eligibility.reason === 'NON_SYSTEM_CAUSE:MEMORY_PASS_SCHEMA_INVALID' ? 'MEMORY_PASS_SCHEMA_INVALID' : undefined
  const explicitRetryDecision = explicitRetryCause === '40P01'
    ? 'R139_564_M11_ONE_RETRY' : 'R139_564_M14_ONE_RETRY'
  const explicitRetryGrant = !eligibility.eligible && explicitRetryCause &&
    [...causes, ...failedReasons].filter((c): c is string => typeof c === 'string' && c.length > 0)
      .every(c => c === explicitRetryCause || c === 'PROVIDER_ERROR')
    ? await db.selectFrom('audit_activity as retry_grant').select('retry_grant.id')
      .where('retry_grant.tenant_id', '=', input.tenantId).where('retry_grant.entity_type', '=', 'prepared_job')
      .where('retry_grant.entity_id', '=', original.id).where('retry_grant.actor_id', '=', input.userId)
      .where('retry_grant.source', '=', 'process_recovery_route').where('retry_grant.action', '=', 'update')
      .where('retry_grant.status', '=', 'success').where('retry_grant.actor_type', '=', 'user')
      .where(sql<boolean>`retry_grant.detail->>'scope' = 'chat_memory_pass_explicit_retry.v1'
        AND retry_grant.detail->>'decision' = ${explicitRetryDecision}
        AND retry_grant.detail->>'actor_kind' = 'lane'
        AND retry_grant.detail->>'authorized_by' = 'devmaster'
        AND retry_grant.detail->>'turn_id' = ${input.turnId}
        AND retry_grant.detail->>'original_run_id' = ${originalRunId}
        AND retry_grant.detail->>'original_attempt' = ${String(original.attempt)}
        AND retry_grant.detail->>'original_lease_generation' = ${String(original.lease_generation)}
        AND retry_grant.detail->'original_job_error' = ${JSON.stringify(original.error_json)}::jsonb
        AND retry_grant.detail->'original_run_error' = ${JSON.stringify(pass.error_json)}::jsonb
        AND retry_grant.detail->>'max_recovery_attempts' = '1'
        AND retry_grant.detail->>'first_response_sha256' ~ '^[0-9a-f]{64}$'
        AND EXISTS (SELECT 1 FROM ai_provider_attempt paid
          JOIN ai_provider_attempt_outcome outcome
            ON outcome.tenant_id=paid.tenant_id AND outcome.attempt_id=paid.id
          WHERE paid.tenant_id=${input.tenantId}::uuid AND paid.run_id=${originalRunId}
            AND paid.id::text=retry_grant.detail->>'first_provider_attempt_id'
            AND paid.workload='chat.memory_pass'
            AND outcome.http_status=200 AND outcome.terminal_status='succeeded')`)
      .executeTakeFirst()
    : undefined
  if (!eligibility.eligible && !explicitRetryGrant) throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_INELIGIBLE')
  await requireRecoveryAccess(db, input)
  return { originalJobId: original.id,
    eligibilityReason: explicitRetryGrant ? 'EXPLICIT_R139_PAID_INVALID_FIRST_RESPONSE_RETRY' : eligibility.reason,
    ...(explicitRetryGrant ? { explicitRetryGrantId: explicitRetryGrant.id } : {}),
    source: { tenantId: input.tenantId, requestedByUserId: input.userId, turnId: input.turnId,
      threadId: turn.thread_id, sessionId: turn.agent_session_id, userMessageId: turn.user_message_id,
      replyMessageId: turn.final_message_id, sourceRunId: meta.source_run_id, recoveryAttempt: input.recoveryAttempt ?? 1 } }
}

/** Bind the admission again to the exact original run, message and repair key at each write fence. */
export async function readBoundChatMemoryRuleRepair(db: Kysely<Database>, source: ChatMemoryPassSource, lockRepairSource = false) {
  const expected = source.ruleRepair
  if (!expected) rejectRepair('RULE_REPAIR_SOURCE_CHANGED')
  const fresh = await readChatMemoryPassRecoverySource(db, {
    tenantId: source.tenantId, userId: source.requestedByUserId, turnId: source.turnId,
    repairPreferenceUnitId: expected.preferenceUnitId, lockRepairSource,
  })
  if (!fresh.repair || fresh.source.ruleRepair?.key !== expected.key ||
      fresh.source.sourceRunId !== source.sourceRunId || fresh.source.threadId !== source.threadId ||
      fresh.source.sessionId !== source.sessionId || fresh.source.userMessageId !== source.userMessageId ||
      fresh.source.replyMessageId !== source.replyMessageId) rejectRepair('RULE_REPAIR_SOURCE_CHANGED')
  return fresh.repair
}

/** Serialize recovery admissions per turn. A failed rule repair can start a new attempt. */
export async function recoverChatMemoryPass(db: Kysely<Database>, input: RecoveryInput) {
  let admitted: { source: ChatMemoryPassSource; jobId: string } | undefined
  const result = await db.transaction().execute(async trx => {
    const lock = await trx.selectFrom('chat_turn').select('id').where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.turnId).where('requested_by_user_id', '=', input.userId).forNoKeyUpdate().executeTakeFirst()
    if (!lock) throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_NOT_FOUND')
    if (input.repairPreferenceUnitId) {
      const { source, originalJobId, repair } = await readChatMemoryPassRecoverySource(trx, input)
      if (repair?.existingRuleUnitId) return { status: 'completed' as const, rule_unit_id: repair.existingRuleUnitId }
      const ruleRepair = source.ruleRepair!
      const jobs = trx.selectFrom('prepared_job').select(['id', 'status', 'error_json'])
        .where('tenant_id', '=', input.tenantId).where('lane', '=', 'prepared.atomic_unit')
        .where('job_version', '=', 'chat_memory_pass').where('source_job_table', '=', 'chat_turn')
        .where('source_job_id', '=', input.turnId)
      let job = await jobs.where('idempotency_key', '=', chatMemoryPassRuleRepairJobKey(input.turnId, ruleRepair)).executeTakeFirst()
      // Each failed job names the next attempt. Keep the failed job and its execution receipts intact.
      while (job?.status === 'permanent_error') {
        ruleRepair.retryOfJobId = job.id
        job = await jobs.where('idempotency_key', '=', chatMemoryPassRuleRepairJobKey(input.turnId, ruleRepair)).executeTakeFirst()
      }
      if (!job) {
        const jobId = await ensureChatMemoryPassJob(trx, source)
        if (!jobId) throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_DISABLED')
        job = await jobs.where('id', '=', jobId).executeTakeFirst()
      }
      if (!job) rejectRepair('RULE_REPAIR_JOB_ARCHIVED')
      if (job.status === 'completed') {
        const fresh = await readChatMemoryPassRecoverySource(trx, input)
        if (fresh.repair?.existingRuleUnitId) return { status: 'completed' as const, rule_unit_id: fresh.repair.existingRuleUnitId }
        rejectRepair('RULE_REPAIR_RULE_NOT_ACTIVE')
      }
      if (job.status === 'skipped' || job.status === 'cancelled') {
        const error = object(job.error_json)
        const reason = error.repair_rejection_reason ?? error.cause_code
        rejectRepair(typeof reason === 'string' ? reason : 'RULE_REPAIR_EXECUTION_REJECTED')
      }
      return { prepared_job_id: job.id, run_id: chatMemoryPassSourceRunId(source), recovery_of_job_id: originalJobId, status: job.status }
    }
    const admission = await readChatMemoryPassRecoverySource(trx, input)
    let recoveryAttempt = 1
    if (!admission.explicitRetryGrantId) {
      for (;;) {
        const previous = await trx.selectFrom('prepared_job').select(['id', 'status', 'error_json'])
          .where('tenant_id', '=', input.tenantId).where('lane', '=', 'prepared.atomic_unit')
          .where('job_version', '=', 'chat_memory_pass').where('source_job_table', '=', 'chat_turn')
          .where('source_job_id', '=', input.turnId)
          .where('idempotency_key', '=', `chat-memory-pass:recovery:${input.turnId}:${recoveryAttempt}`).executeTakeFirst()
        if (!previous || previous.status !== 'permanent_error') break
        const error = object(previous.error_json)
        const cause = error.cause_code
        if (typeof cause !== 'string' || !['MEMORY_PASS_PROPOSAL_PENDING', 'worker_lost',
          'PROVIDER_ATTEMPT_ABANDONED_NO_OUTCOME', 'TIMEOUT', 'PROVIDER_TIMEOUT'].includes(cause)) break
        const runId = chatMemoryPassRunId(input.tenantId, input.turnId, undefined, recoveryAttempt)
        const attempts = await trx.selectFrom('ai_provider_attempt as attempt')
          .leftJoin('ai_provider_attempt_outcome as outcome', join => join.onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
            .onRef('outcome.attempt_id', '=', 'attempt.id'))
          .select(['outcome.terminal_status', 'outcome.error_code'])
          .where('attempt.tenant_id', '=', input.tenantId).where('attempt.run_id', '=', runId)
          .where('attempt.workload', '=', 'chat.memory_pass').execute()
        if (!attempts.every(attempt => attempt.terminal_status === 'timed_out' ||
          (attempt.terminal_status === 'unknown' && ['worker_lost', 'PROVIDER_ATTEMPT_ABANDONED_NO_OUTCOME'].includes(attempt.error_code ?? '')))) break
        recoveryAttempt++
      }
    }
    admission.source.recoveryAttempt = recoveryAttempt
    const jobId = await ensureChatMemoryPassJob(trx, admission.source)
    if (!jobId) throw new ChatMemoryPassRecoveryError('MEMORY_PASS_RECOVERY_DISABLED')
    if (admission.explicitRetryGrantId) {
      // The existing unique recovery slot is the only new logical pass. It must
      // not acquire another worker attempt automatically after this one fails.
      await trx.updateTable('prepared_job').set({ max_attempts: 1 })
        .where('tenant_id', '=', input.tenantId).where('id', '=', jobId)
        .where('job_version', '=', 'chat_memory_pass').execute()
    }
    const job = await trx.selectFrom('prepared_job').select(['id', 'status']).where('tenant_id', '=', input.tenantId).where('id', '=', jobId).executeTakeFirstOrThrow()
    if (job.status === 'pending') admitted = { source: admission.source, jobId }
    return { prepared_job_id: job.id, run_id: chatMemoryPassRunId(input.tenantId, input.turnId, undefined, recoveryAttempt),
      recovery_attempt: recoveryAttempt, recovery_of_job_id: admission.originalJobId, status: job.status }
  })
  // Like the pass of a finished turn: this release starts it, and the ledger keeps it if the process ends.
  if (admitted) void dispatchChatMemoryPassAfterCommit(db, admitted.source, admitted.jobId)
  return result
}

/** Current withdrawal fence only; immutable original error eligibility was checked at admission/execution. */
export async function chatMemoryPassRecoverySourceWithdrawn(db: Kysely<Database>, source: Pick<ChatMemoryPassSource,
  'tenantId'|'turnId'|'threadId'|'userMessageId'|'replyMessageId'>): Promise<boolean> {
  const messages = await db.selectFrom('chat_messages').select('id').where('thread_id', '=', source.threadId)
    .where('id', 'in', [source.userMessageId, source.replyMessageId])
    .where('deleted_at', 'is', null).where('superseded_by_message_id', 'is', null).where('ai_context_enabled', '=', true).execute()
  const withdrawn = await readWithdrawnMemorySource(db, source)
  return Boolean(withdrawn || messages.length !== 2)
}
