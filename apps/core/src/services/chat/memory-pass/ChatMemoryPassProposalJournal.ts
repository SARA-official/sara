import { agentSessionScope, lockMemoryPassJournalRun } from '../../../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { readKnowledge, withPointVisibility } from '../../../db/repositories/knowledgeRead'
import { TENANT_WORKSPACE_KEY } from '../../atomic-units/AtomicUnitStoreDomain'
import type { MemoryCommitEntryResult } from '../../atomic-units/MemoryCommitService'
import type { ChatMemoryPassModelResult } from './ChatMemoryPassModel'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { getDatabaseTenantContext } from '../../DatabaseTenantContext'
import { redactSensitiveForPersistence } from '../../logging/SensitiveLogRedaction'

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
export const memoryPassProposalId = (tenantId: string, runId: string, ordinal: number) =>
  runtimeEventDedupId('chat-memory-proposal-entry', tenantId, runId, String(ordinal))
const failureId = (tenantId: string, runId: string) => runtimeEventDedupId('chat-memory-proposal-failure', tenantId, runId)
const ambiguousProposalRef = 'AMBIGUOUS_PROPOSAL_REF'
type InvalidEntries = ChatMemoryPassModelResult['invalidEntries']

/** A well-formed entry whose quote the source does not hold is not a schema error. */
export const invalidEntryCode = (invalid: { fields: readonly string[] }) =>
  invalid.fields.some(field => field.endsWith(':quote_not_in_source')) ? 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE' : 'ENTRY_SCHEMA_INVALID'

function isUniqueProposalRef(ref: unknown, proposals: readonly unknown[]): ref is string {
  return typeof ref === 'string' && ref.length > 0 && proposals.filter(proposal => object(proposal).ref === ref).length === 1
}

function primaryResult(entries: readonly MemoryCommitEntryResult[], proposal: unknown, ordinal: number) {
  const ref = object(proposal).ref
  return entries.find(entry => entry?.proposal_ordinal === ordinal && entry.ref === ref)
}

function isAppliedResult(entry: MemoryCommitEntryResult | undefined): entry is MemoryCommitEntryResult {
  if (!entry || !['stored', 'updated', 'unchanged'].includes(entry.action) ||
      !['executed', 'executed_no_effect'].includes(entry.outcome)) return false
  const topic = object(entry.topic_capture)
  return (typeof entry.unit_id === 'string' && entry.unit_id.length > 0) ||
    ((topic.state === 'created' || topic.state === 'merged') && typeof topic.number === 'string' && topic.number.length > 0)
}

// A secondary writer effect may fail even when the primary proposal was stored.
export function incompleteMemoryReceipt(pass: unknown, entries: unknown) {
  const { confirmation, reason, refused_tool_calls: refused, pages_incomplete: incomplete } = object(pass)
  return reason === 'unconfirmed' || Number(object(confirmation).unconfirmed) > 0 || incomplete === true ||
    (Array.isArray(refused) && refused.length > 0) ||
    (Array.isArray(entries) && entries.some(entry => {
      const { action, outcome, not_saved: final } = object(entry)
      // Refused after its one correction: the receipt names it, the pass is done with it.
      if (final === true) return false
      return action === 'unconfirmed' || action === 'rejected' || outcome === 'unconfirmed' || outcome === 'rejected'
    }))
}

/** On restart only a consistent stored receipt can authorize completion. */
export function hasCompleteMemoryReceipt(pass: unknown, entries: unknown, proposals: unknown): boolean {
  const { status, reason, failure_code, confirmation, entries_proposed: proposed, question_no_store: skipped } = object(pass)
  const { confirmed, unconfirmed, not_saved: refused = 0 } = object(confirmation)
  const validStatus = status === 'completed' && reason === 'committed' && !failure_code ||
    status === 'failed' && failure_code === 'MEMORY_NEIGHBOR_HEAD_CHANGED'
  if (!validStatus || typeof skipped !== 'number' || !Array.isArray(entries) || !Array.isArray(proposals) || proposed !== proposals.length ||
      skipped !== proposals.filter(p => object(p).kind === 'question_no_store').length ||
      Number(confirmed) + Number(refused) !== proposals.length - skipped || unconfirmed !== 0 || incompleteMemoryReceipt(pass, entries)) return false
  // Secondary effects share the primary ordinal. Each non-skipped proposal needs
  // its own primary acknowledgement with both the original ref and ordinal.
  return proposals.every((proposal, ordinal) => object(proposal).kind === 'question_no_store' ||
    typeof object(proposal).ref === 'string' && isAppliedResult(primaryResult(entries, proposal, ordinal)) ||
    object(entries.find(entry => object(entry).proposal_ordinal === ordinal && object(entry).not_saved === true)).not_saved === true)
}

/** A failed pass check is not a proposal, an empty successful call, or a fact.
 * Written in the pass settlement transaction, or additively for historical runs.
 * Never reopens a run/checkpoint and never counts a check as a proposal.
 */
export async function appendMemoryPassNoProposalFailure(db: Kysely<Database>, input: {
  tenantId: string; runId: string
}): Promise<boolean> {
  const actor = getDatabaseTenantContext()
  if (!db.isTransaction || actor?.tenantId !== input.tenantId || !actor.userId)
    throw new Error('MEMORY_PASS_JOURNAL_AUTHORITY_REQUIRED')
  const run = await lockMemoryPassJournalRun(agentSessionScope(input.tenantId, db), input.runId, 'share')
  const jobId = object(run.tool_scope_snapshot_json).prepared_job_id
  let job = typeof jobId === 'string' ? await db.selectFrom('prepared_job as job')
    .innerJoin('chat_turn as turn', j => j.onRef('turn.tenant_id', '=', 'job.tenant_id')
      .on(sql<boolean>`turn.id::text = job.source_job_id`))
    .innerJoin('chat_threads as thread', j => j.onRef('thread.tenant_id', '=', 'turn.tenant_id')
      .onRef('thread.id', '=', 'turn.thread_id'))
    .select(['job.id', 'job.status', 'job.error_json', 'job.metrics_json'])
    .where('job.tenant_id', '=', input.tenantId).where('job.id', '=', jobId)
    .where('job.job_version', '=', 'chat_memory_pass').where('job.source_job_table', '=', 'chat_turn')
    .where('turn.id', '=', run.chat_turn_id!)
    .where('turn.agent_session_id', '=', run.session_id)
    .where('turn.requested_by_user_id', '=', actor.userId).where('thread.owner_user_id', '=', actor.userId)
    .executeTakeFirst() : undefined
  let historicalSource = false
  // Historical diagnostics only: deleted chats may leave failed runs without a
  // turn FK. Never recreate the source or use this binding for a knowledge write.
  if (!job && run.chat_turn_id === null && typeof jobId === 'string' &&
      actor.isPlatformAdmin === true && actor.tenantRole === 'platform_worker') {
    const archived = await db.selectFrom('prepared_job').select(['id', 'status', 'error_json', 'metrics_json'])
      .where('tenant_id', '=', input.tenantId).where('id', '=', jobId)
      .where('job_version', '=', 'chat_memory_pass').where('source_job_table', '=', 'chat_turn').executeTakeFirst()
    const source = object(object(archived?.metrics_json).memory_pass)
    if (archived && source.session_id === run.session_id && source.requested_by_user_id === actor.userId &&
        source.source_run_id === object(run.tool_scope_snapshot_json).source_run_id && source.pass_run_id === input.runId) {
      job = archived
      historicalSource = true
    }
  }
  const runError = object(run.error_json), jobError = object(job?.error_json)
  const cause = runError.cause_code ?? runError.failed_reason ?? runError.code
  const jobCause = jobError.cause_code ?? jobError.failed_reason ?? jobError.code
  if (object(run.tool_scope_snapshot_json).kind !== 'chat_memory_pass' || !run.finished_at ||
      run.stop_reason !== 'memory_pass_failed' || job?.status !== 'permanent_error' ||
      typeof cause !== 'string' || cause !== jobCause ||
      object(object(job.metrics_json).memory_pass).pass_run_id !== input.runId)
    throw new Error('MEMORY_PASS_JOURNAL_FAILURE_NOT_PROVEN')
  const blocks = await db.selectFrom('agent_session_context_block').select(['block_type', 'metadata', 'content'])
    .where('tenant_id', '=', input.tenantId).where('session_id', '=', run.session_id)
    .where('block_type', 'in', ['chat_memory_proposal_journal', 'chat_memory_pass_proposal'])
    .where(sql<boolean>`metadata->>'run_id'=${input.runId}`).execute()
  if (blocks.some(b => {
    if (b.block_type === 'chat_memory_proposal_journal') return true
    if (object(b.metadata).state !== 'ready') return false
    try {
      const saved = object(object(object(JSON.parse(b.content)).payload).modelResult)
      const entries = object(saved.proposals).entries
      return Array.isArray(entries) && entries.length > 0
    } catch { return false }
  })) return false
  const check = { schema: 'sara.chat-memory-proposal-failure.v1', run_id: input.runId,
    prepared_job_id: job.id, status: 'failed', message: 'keine Vorschläge',
    failure_code: cause, proposed: 0,
    ...(historicalSource ? { source_binding: 'historical_operator_job_metadata' } : {}) }
  await db.insertInto('agent_session_context_block').values({ id: failureId(input.tenantId, input.runId),
    tenant_id: input.tenantId, session_id: run.session_id, block_type: 'chat_memory_proposal_failure',
    generation: 0, content: JSON.stringify(check), metadata: check, created_at: new Date() })
    .onConflict(oc => oc.column('id').doNothing()).execute()
  return true
}

/** A valid native memory_commit with entries=[] is a successful zero-count check.
 * Separate identity preserves any superseded failure record for audit/readback.
 */
export async function appendMemoryPassEmptyCompletion(db: Kysely<Database>, input: {
  source: ChatMemoryPassSource; runId: string; supersedesFailure?: boolean
}): Promise<void> {
  const actor = getDatabaseTenantContext()
  if (!db.isTransaction || actor?.tenantId !== input.source.tenantId || actor.userId !== input.source.requestedByUserId)
    throw new Error('MEMORY_PASS_JOURNAL_AUTHORITY_REQUIRED')
  const check = { schema: 'sara.chat-memory-proposal-empty.v1', run_id: input.runId,
    status: 'completed', message: '0 Vorschläge', proposed: 0,
    ...(input.supersedesFailure ? { supersedes_failure_id: failureId(input.source.tenantId, input.runId) } : {}) }
  await db.insertInto('agent_session_context_block').values({
    id: runtimeEventDedupId('chat-memory-proposal-empty', input.source.tenantId, input.runId),
    tenant_id: input.source.tenantId, session_id: input.source.sessionId,
    block_type: 'chat_memory_proposal_empty', generation: 0, content: JSON.stringify(check), metadata: check, created_at: new Date(),
  }).onConflict(oc => oc.column('id').doNothing()).execute()
}

/** Subject classification cannot discard an admitted owner proposal or grant it
 * user-fact authority. Retain the original proposal and its reason as unbelegt.
 * Called inside the canonical writer transaction after source/owner/policy checks.
 */
export async function appendMemoryPassUnverifiedSubject(db: Kysely<Database>, input: {
  source: ChatMemoryPassSource; runId: string; proposal: unknown; reason?: 'MEMORY_SUBJECT_UNVERIFIED' | 'SOURCE_NOT_A_STATEMENT' | 'ENTRY_SCHEMA_INVALID' | 'WRITER_REJECTED' | 'WRITER_NO_RESULT'; fields?: string[]; ordinal?: number; writerErrorCode?: string
  journalOrdinal?: number
}): Promise<void> {
  const actor = getDatabaseTenantContext()
  if (!db.isTransaction || actor?.tenantId !== input.source.tenantId || actor.userId !== input.source.requestedByUserId)
    throw new Error('MEMORY_PASS_JOURNAL_AUTHORITY_REQUIRED')
  const proposal = redactSensitiveForPersistence(input.proposal)
  const ambiguousRef = input.writerErrorCode === ambiguousProposalRef
  const check = { schema: 'sara.chat-memory-proposal-pending.v1', run_id: input.runId,
    proposal_ref: object(proposal).ref, state: 'pending', evidence_status: 'unbelegt',
    reason: input.reason ?? 'MEMORY_SUBJECT_UNVERIFIED',
    ...(input.fields ? { fields: input.fields } : {}),
    ...(input.writerErrorCode ? { writer_error_code: input.writerErrorCode } : {}),
    ...(ambiguousRef ? { proposal_ordinal: input.ordinal } : {}),
    message: ambiguousRef ? 'Unverified: proposal reference is missing or shared' :
      input.reason === 'WRITER_REJECTED' ? `unbelegt: Schreiber hat den Vorschlag abgelehnt (${input.writerErrorCode ?? 'UNKNOWN'})` : input.reason === 'WRITER_NO_RESULT' ? 'unbelegt: Schreiber lieferte kein Ergebnis' : input.reason === 'ENTRY_SCHEMA_INVALID' ? 'unbelegt: Eintrag entspricht nicht dem Schema' : input.reason === 'SOURCE_NOT_A_STATEMENT' ? 'unbelegt: Aussage und Merk-Anweisung nicht getrennt geprüft' : 'unbelegt: Zuordnung des Subjekts nicht geprüft', proposal }
  const writerOrdinal = input.reason === 'WRITER_REJECTED' || input.reason === 'WRITER_NO_RESULT'
    ? input.ordinal : input.journalOrdinal
  const dedupParts = input.reason === 'ENTRY_SCHEMA_INVALID' ? ['schema', String(input.ordinal)]
    : writerOrdinal !== undefined ? ['writer', String(writerOrdinal)] : [JSON.stringify(proposal)]
  await db.insertInto('agent_session_context_block').values({
    id: runtimeEventDedupId('chat-memory-proposal-pending', input.source.tenantId, input.runId, ...dedupParts),
    tenant_id: input.source.tenantId, session_id: input.source.sessionId,
    block_type: 'chat_memory_proposal_pending', generation: 0, content: JSON.stringify(check),
    metadata: input.journalOrdinal === undefined ? check : { ...check, proposal_ordinal: input.journalOrdinal },
    created_at: new Date(),
  }).onConflict(oc => oc.column('id').doNothing()).execute()
}

/** Preserve writer rejections and missing results without turning them into facts. */
export async function appendMemoryPassWriterRejections(db: Kysely<Database>, input: {
  source: ChatMemoryPassSource; runId: string; journalRunId: string; proposals: readonly unknown[];
  invalidEntries: InvalidEntries; entries: readonly MemoryCommitEntryResult[]
  /** Journal positions whose correction is stored. */
  corrected?: ReadonlySet<number>
}): Promise<void> {
  const actor = getDatabaseTenantContext()
  if (!db.isTransaction || actor?.tenantId !== input.source.tenantId || actor.userId !== input.source.requestedByUserId)
    throw new Error('MEMORY_PASS_JOURNAL_AUTHORITY_REQUIRED')
  const invalidEntries = input.invalidEntries ?? []
  const hasOrdinals = input.entries.some(entry => entry.proposal_ordinal !== undefined)
  // The checkpoint journals accepted entries first, then schema-invalid entries.
  const journalProposals = [...input.proposals, ...invalidEntries.map(entry => entry.proposal)]
  for (const [ordinal, proposal] of journalProposals.entries()) {
    const invalid = invalidEntries[ordinal - input.proposals.length]
    if (input.corrected?.has(ordinal)) continue
    if (!invalid && object(proposal).kind === 'question_no_store') continue
    const ref = object(proposal).ref
    if (!hasOrdinals && !isUniqueProposalRef(ref, journalProposals)) {
      await appendMemoryPassUnverifiedSubject(db, { source: input.source, runId: input.journalRunId,
        proposal, ordinal, reason: 'WRITER_NO_RESULT', writerErrorCode: ambiguousProposalRef, fields: invalid?.fields })
      continue
    }
    if (invalid && invalidEntryCode(invalid) !== 'ENTRY_SCHEMA_INVALID') {
      await appendMemoryPassUnverifiedSubject(db, { source: input.source, runId: input.runId, proposal, ordinal,
        journalOrdinal: ordinal, reason: 'WRITER_REJECTED', writerErrorCode: invalidEntryCode(invalid), fields: invalid.fields })
      continue
    }
    if (invalid) {
      await appendMemoryPassUnverifiedSubject(db, { source: input.source, runId: input.runId,
        proposal, ordinal: invalid.ordinal, reason: 'ENTRY_SCHEMA_INVALID', fields: invalid.fields,
        journalOrdinal: ordinal })
      continue
    }
    const primary = hasOrdinals ? primaryResult(input.entries, proposal, ordinal) : undefined
    const matches = hasOrdinals ? (primary ? [primary] : []) : input.entries.filter(entry => entry.ref === ref)
    if (matches.some(entry => {
      if (entry.action !== 'unconfirmed') return isAppliedResult(entry)
      // The writer retains these two reasons inside its entry transaction.
      return !hasOrdinals || !entry.error_code ||
        entry.limitations?.includes('MEMORY_SUBJECT_UNVERIFIED') ||
        entry.limitations?.includes('SOURCE_NOT_A_STATEMENT')
    })) continue
    await appendMemoryPassUnverifiedSubject(db, { source: input.source, runId: input.runId, proposal, ordinal,
      journalOrdinal: hasOrdinals ? ordinal : undefined,
      reason: matches.length ? 'WRITER_REJECTED' : 'WRITER_NO_RESULT', writerErrorCode: matches.find(entry => entry.error_code)?.error_code })
  }
}

/** Raw proposals are journaled before apply, including proposals without verified evidence.
 * The private checkpoint retains original arguments/ref bindings; these readable rows
 * contain its already-redacted proposal view. Neither row asserts an owner fact.
 */
export async function appendMemoryPassProposalJournal(db: Kysely<Database>, input: {
  source: ChatMemoryPassSource; runId: string; checkpointId: string; proposals: readonly unknown[]; invalidCount?: number
}): Promise<void> {
  if (!input.proposals.length) return
  await db.insertInto('agent_session_context_block').values(input.proposals.map((proposal, ordinal) => ({
    id: memoryPassProposalId(input.source.tenantId, input.runId, ordinal),
    tenant_id: input.source.tenantId, session_id: input.source.sessionId,
    block_type: 'chat_memory_proposal_journal', generation: 0,
    content: JSON.stringify(proposal), created_at: new Date(),
    metadata: { schema: 'sara.chat-memory-proposal.v1', run_id: input.runId,
      source: input.source, checkpoint_id: input.checkpointId, proposal_ordinal: ordinal,
      proposal_ref: object(proposal).ref ?? null, evidence_status: 'unjudged',
      initial_state: ordinal < input.proposals.length - (input.invalidCount ?? 0) &&
        object(proposal).kind === 'question_no_store' ? 'no_store' : 'pending' },
  }))).onConflict(oc => oc.column('id').doNothing()).execute()
}

/** Append success separately; absence/rejection/uncertain acknowledgement remains pending.
 * A crash between a unit commit and this receipt is safe: replay uses the same proposal,
 * the canonical writer deduplicates it, and the next settlement appends the receipt.
 */
export async function appendMemoryPassProposalOutcomes(db: Kysely<Database>, input: {
  tenantId: string; sessionId: string; runId: string; proposals: readonly unknown[];
  invalidEntries: InvalidEntries; entries: readonly MemoryCommitEntryResult[]
}) {
  const journalProposals = [...input.proposals, ...(input.invalidEntries ?? []).map(entry => entry.proposal)]
  const hasOrdinals = input.entries.some(entry => entry.proposal_ordinal !== undefined)
  const rows = journalProposals.flatMap((proposal, ordinal) => {
    // Invalid proposals have journal positions too. Only an explicit writer ordinal can discharge one.
    if (ordinal >= input.proposals.length && !hasOrdinals) return []
    if (ordinal < input.proposals.length && object(proposal).kind === 'question_no_store') return []
    let entry = primaryResult(input.entries, proposal, ordinal)
    if (!hasOrdinals) {
      const ref = object(proposal).ref
      // Old results without ordinals must still identify one proposal and one applied result.
      if (!isUniqueProposalRef(ref, journalProposals)) return []
      const applied = input.entries.filter(entry => entry.ref === ref && isAppliedResult(entry))
      if (applied.length !== 1) return []
      entry = applied[0]
    }
    if (!isAppliedResult(entry)) return []
    const proposalId = memoryPassProposalId(input.tenantId, input.runId, ordinal)
    const target = { unit_id: entry.unit_id, ...(entry.topic_capture && {
      topic_number: 'number' in entry.topic_capture ? entry.topic_capture.number : null,
    }) }
    // Everything the writer returned for this proposal, so that a later attempt can continue from it.
    const results = hasOrdinals ? input.entries.filter(result => result.proposal_ordinal === ordinal) : undefined
    return [{ id: runtimeEventDedupId('chat-memory-proposal-applied', input.tenantId, proposalId),
      tenant_id: input.tenantId, session_id: input.sessionId,
      block_type: 'chat_memory_proposal_applied', generation: 0,
      content: JSON.stringify({ proposal_id: proposalId, state: 'applied', ...target,
        ...(results && { results: redactSensitiveForPersistence(results) }) }), created_at: new Date(),
      metadata: { schema: 'sara.chat-memory-proposal-applied.v1', run_id: input.runId,
        proposal_id: proposalId, proposal_ordinal: ordinal, ...target, writer_outcome: entry.outcome,
        proposal_sha256: proposalHash(proposal) },
    }]
  })
  // The writer intentionally skips question_no_store. A rejected or missing
  // result is pending even if every other proposal already has a durable unit.
  const expected = input.proposals.filter(p => object(p).kind !== 'question_no_store').length +
    (input.invalidEntries?.length ?? 0)
  const confirmed = rows.length
  const confirmation = { confirmed, unconfirmed: expected - confirmed }
  if (!rows.length) return confirmation
  await db.insertInto('agent_session_context_block').values(rows)
    .onConflict(oc => oc.column('id').doNothing()).execute()
  const stored = await db.selectFrom('agent_session_context_block').select(['id', 'metadata'])
    .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
    .where('id', 'in', rows.map(row => row.id)).where('block_type', '=', 'chat_memory_proposal_applied').execute()
  if (rows.some(row => {
    const metadata = object(stored.find(saved => saved.id === row.id)?.metadata)
    return metadata.schema !== row.metadata.schema || metadata.run_id !== row.metadata.run_id ||
      metadata.proposal_id !== row.metadata.proposal_id || metadata.proposal_ordinal !== row.metadata.proposal_ordinal ||
      metadata.unit_id !== row.metadata.unit_id || metadata.topic_number !== row.metadata.topic_number
  }))
    throw new Error('MEMORY_PASS_PROPOSAL_APPLY_CONFLICT')
  return confirmation
}

const proposalHash = (proposal: unknown) => createHash('sha256').update(JSON.stringify(proposal)).digest('hex')

/** Results an earlier attempt of this pass already receipted, by proposal ordinal. The ordinal alone never
 * binds: the receipt must name this very proposal. A unit that is no longer readable or current stays
 * receipted but inactive, so no later step works on it or restores it. */
export async function readMemoryPassReceiptedResults(db: Kysely<Database>, input: {
  tenantId: string; sessionId: string; runId: string; proposals: readonly unknown[]
}): Promise<ReadonlyMap<number, MemoryCommitEntryResult[]>> {
  const receipted = new Map<number, MemoryCommitEntryResult[]>()
  if (!input.proposals.length) return receipted
  const ordinals = new Map(input.proposals.map((_, ordinal) => [runtimeEventDedupId('chat-memory-proposal-applied',
    input.tenantId, memoryPassProposalId(input.tenantId, input.runId, ordinal)), ordinal]))
  const rows = await db.selectFrom('agent_session_context_block').select(['id', 'content', 'metadata'])
    .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
    .where('id', 'in', [...ordinals.keys()]).where('block_type', '=', 'chat_memory_proposal_applied').execute()
  for (const row of rows) {
    const ordinal = ordinals.get(row.id)!, proposal = input.proposals[ordinal], metadata = object(row.metadata)
    const results: unknown = object(JSON.parse(row.content)).results
    if (metadata.run_id !== input.runId || metadata.proposal_ordinal !== ordinal ||
        metadata.proposal_sha256 !== proposalHash(proposal) || !Array.isArray(results)) continue
    const primary = primaryResult(results, proposal, ordinal)
    if (isAppliedResult(primary) && (primary.unit_id ?? null) === (metadata.unit_id ?? null)) receipted.set(ordinal, results)
  }
  const units = [...new Set([...receipted.values()].flat().flatMap(result =>
    [result.unit_id, result.open_question?.unit_id].filter((id): id is string => !!id)))]
  if (!units.length) return receipted
  // Point visibility: RLS checks these units instead of listing every unit of the tenant.
  const current = new Set((await db.transaction().execute(trx => withPointVisibility(trx, () =>
    readKnowledge('head').select(trx).select('current_unit_id')
      .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('current_unit_id', 'in', units).where('exposure_state', '=', 'active').execute()))).map(row => row.current_unit_id))
  for (const result of [...receipted.values()].flat()) {
    if (result.unit_id && !current.has(result.unit_id)) result.activated = false
    // Keep historical IDs, but never replay the text of a question whose head is no longer readable.
    if (result.open_question?.unit_id && !current.has(result.open_question.unit_id)) delete result.open_question
  }
  return receipted
}

/** Read accounting by exact stored identities, without judging a proposal into a fact. */
export async function readMemoryPassProposalAccounting(db: Kysely<Database>, input: {
  source: ChatMemoryPassSource; runId: string; proposalCount: number
}) {
  const empty = await db.selectFrom('agent_session_context_block').select('metadata')
    .where('tenant_id', '=', input.source.tenantId).where('session_id', '=', input.source.sessionId)
    .where('id', '=', runtimeEventDedupId('chat-memory-proposal-empty', input.source.tenantId, input.runId))
    .where('block_type', '=', 'chat_memory_proposal_empty').executeTakeFirst()
  if (input.proposalCount === 0 && object(empty?.metadata).status === 'completed')
    return { proposed: 0, applied: 0, pending: 0, check: { status: 'completed' as const, message: '0 Vorschläge' } }
  const failed = await db.selectFrom('agent_session_context_block').select('metadata')
    .where('tenant_id', '=', input.source.tenantId).where('session_id', '=', input.source.sessionId)
    .where('id', '=', failureId(input.source.tenantId, input.runId))
    .where('block_type', '=', 'chat_memory_proposal_failure').executeTakeFirst()
  const check = object(failed?.metadata)
  const failure = check.schema === 'sara.chat-memory-proposal-failure.v1' && check.run_id === input.runId && check.status === 'failed'
    ? { failure: { status: 'failed' as const, message: 'keine Vorschläge', code: check.failure_code } } : {}
  const pendingChecks = await db.selectFrom('agent_session_context_block').select('metadata')
    .where('tenant_id', '=', input.source.tenantId).where('session_id', '=', input.source.sessionId)
    .where('block_type', '=', 'chat_memory_proposal_pending')
    .where(sql<boolean>`metadata->>'run_id'=${input.runId}`).execute()
  const unverified = pendingChecks.map(row => object(row.metadata))
    .filter(check => check.evidence_status === 'unbelegt' && check.state === 'pending')
  const ids = Array.from({ length: input.proposalCount }, (_, ordinal) =>
    memoryPassProposalId(input.source.tenantId, input.runId, ordinal))
  if (!ids.length) return { proposed: 0, applied: 0, pending: 0, ...failure }
  const rows = await db.selectFrom('agent_session_context_block').select(['id', 'block_type', 'metadata'])
    .where('tenant_id', '=', input.source.tenantId).where('session_id', '=', input.source.sessionId)
    .where('id', 'in', [...ids, ...ids.map(id => runtimeEventDedupId('chat-memory-proposal-applied', input.source.tenantId, id))])
    .where('block_type', 'in', ['chat_memory_proposal_journal', 'chat_memory_proposal_applied']).execute()
  const stored = new Set(rows.map(row => row.id))
  const skipped = new Set(rows.filter(row => row.block_type === 'chat_memory_proposal_journal' &&
    object(row.metadata).initial_state === 'no_store').map(row => row.id))
  const proposed = ids.filter(id => stored.has(id) && !skipped.has(id)).length
  const applied = ids.filter(id => stored.has(id) && !skipped.has(id) &&
    stored.has(runtimeEventDedupId('chat-memory-proposal-applied', input.source.tenantId, id))).length
  return { proposed, applied, pending: proposed - applied, ...(unverified.length ? { unverified } : {}), ...failure }
}
