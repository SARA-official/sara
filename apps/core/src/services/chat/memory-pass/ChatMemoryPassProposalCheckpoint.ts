import { createHash } from 'node:crypto'
import { isSavedOwnerThreadReference } from '../../../ai-employees/canonical/tools/schemas'
import { sql, type Kysely, type Transaction } from 'kysely'
import { KyselyProviderAttemptLedger } from '../../../ai-runtime/usage/providerAttempt'
import type { ChatMemoryPassDelta } from '../../../ai-employees/canonical/runtime/chatMemoryPassWire'
import type { Database } from '../../../config/database'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { redactSensitiveText } from '../../logging/SensitiveLogRedaction'
import { redactMemoryPassCredentialEntries, type ChatMemoryPassModelResult } from './ChatMemoryPassModel'
import type { ChatMemoryPassCandidates } from './ChatMemoryPassCandidateBlock'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { readMemoryPassExternalSource } from './ChatMemoryPassExternalSource'
import type { MemoryCommitArguments } from '../../atomic-units/MemoryCommitService'
import { appendMemoryPassProposalJournal } from './ChatMemoryPassProposalJournal'

type Path = (string | number)[]
interface SourceSpan { path: Path; type: string; id: string; start: number; end: number; sha256: string }
export interface MemoryPassProposal {
  modelResult: ChatMemoryPassModelResult
  candidates: ChatMemoryPassCandidates | null
  sourceScopes: ChatMemoryPassDelta['sources'][number]['source'][] | undefined
}
interface MemoryPassPageReceipt { page: number; run_id: string; provider_attempt_id: string }
type SchemaRetry = false | { fields: string[] }

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}

/** Secret text stays in its existing source. Only its exact, hash-bound offsets are journaled. */
export function encodeMemoryPassProposal(proposal: MemoryPassProposal) {
  const spans: SourceSpan[] = [], unavailable: Path[] = []
  const sources = proposal.candidates?.sources ?? []
  // A redacted proposal can repeat MAIN's normalized wording rather than a substring of u0.
  // Reference that exact admitted unit, never the transient m* number, in both checkpoint copies.
  const bindings = new Map<string, string>()
  const markedSources = new Set<string>()
  const entries = proposal.modelResult?.commitArguments?.entries
  if (Array.isArray(entries)) for (const [index, raw] of entries.entries()) {
    const entry = raw as MemoryCommitArguments['entries'][number]
    if (!entry.contains_credential || !entry.value || !isSavedOwnerThreadReference(entry)) continue
    const memories = proposal.candidates?.memories ?? []
    const position = memories.findIndex(m => m.ref === entry.target && m.savedThisTurn &&
      !m.supersededByUnitId && m.value === entry.value)
    if (position === -1) continue
    const id = memories[position]!.unitId
    bindings.set('modelResult.commitArguments.entries.' + index + '.value', id)
    bindings.set('candidates.memories.' + position + '.value', id)
    for (const source of sources) if (source.ref === 'u0' || source.ref === 'a0') markedSources.add(source.id)
  }
  const visit = (value: unknown, path: Path, credential = false): unknown => {
    if (typeof value === 'string') {
      const key = path.at(-1)
      const unitId = bindings.get(path.join('.'))
      if (unitId) {
        spans.push({ path, type: 'saved_owner_fact', id: unitId, start: 0, end: value.length, sha256: hash(value) })
        return null
      }
      const captured = path[0] === 'candidates' && path[1] === 'sources' && key === 'text'
        ? sources[Number(path[2])] : undefined
      const secret = redactSensitiveText(value) !== value || (captured && markedSources.has(captured.id)) ||
        (path[0] === 'modelResult' && path[1] === 'commitArguments' && credential && (key === 'value' || key === 'quote'))
      if (!secret) return value
      const source = value ? captured ?? sources.find(source => source.text.includes(value)) : undefined
      if (source) {
        const start = source.text.indexOf(value)
        spans.push({ path, type: source.type, id: source.id, start, end: start + value.length, sha256: hash(source.text) })
      } else unavailable.push(path)
      return null
    }
    if (Array.isArray(value)) return value.map((item, index) => visit(item, [...path, index], credential))
    if (value && typeof value === 'object') {
      const entry = object(value)
      return Object.fromEntries(Object.entries(entry).map(([key, item]) =>
        [key, visit(item, [...path, key], credential || entry.contains_credential === true)]))
    }
    return value
  }
  return { payload: visit({ ...proposal, candidates: proposal.candidates ? { ...proposal.candidates, envelope: '' } : null }, []), spans, unavailable }
}

export function decodeMemoryPassProposal(encoded: ReturnType<typeof encodeMemoryPassProposal>, fresh: ChatMemoryPassCandidates | null): MemoryPassProposal {
  if (encoded.unavailable.length) throw new Error('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
  const payload = structuredClone(encoded.payload) as MemoryPassProposal
  for (const span of encoded.spans) {
    const text = span.type === 'saved_owner_fact'
      ? fresh?.memories.find(m => m.unitId === span.id)?.value
      : fresh?.sources.find(source => source.type === span.type && source.id === span.id)?.text
    if (typeof text !== 'string' || hash(text) !== span.sha256 || span.start < 0 || span.end > text.length)
      throw new Error('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
    let parent: any = payload
    for (const key of span.path.slice(0, -1)) parent = parent[key]
    parent[span.path.at(-1)!] = text.slice(span.start, span.end)
  }
  return payload
}

const LOST_AFTER_MS = 240_000

export class MemoryPassProposalPending extends Error {
  constructor(readonly retryAt: Date | null = null) { super('MEMORY_PASS_PROPOSAL_PENDING') }
}

/** One reservation per logical pass, independent of worker leases. No business writes here. */
export class ChatMemoryPassProposalCheckpoint {
  private readonly id: string
  constructor(private readonly db: Kysely<Database>, private readonly source: ChatMemoryPassSource, private readonly runId: string,
    /** Calls begun before this moment ran in a process that is gone. Their answer was never saved and never will be. */
    private readonly deadBefore?: Date) {
    this.id = runtimeEventDedupId('chat-memory-pass-proposal', source.tenantId, runId)
  }

  private row() {
    return this.db.selectFrom('agent_session_context_block').select(['metadata', 'content', 'created_at'])
      .where('tenant_id', '=', this.source.tenantId).where('session_id', '=', this.source.sessionId)
      .where('id', '=', this.id).where('block_type', '=', 'chat_memory_pass_proposal')
  }

  private attemptOutcomes(db = this.db) {
    return db.selectFrom('ai_provider_attempt as attempt')
      .leftJoin('ai_provider_attempt_outcome as outcome', join => join
        .onRef('outcome.tenant_id', '=', 'attempt.tenant_id').onRef('outcome.attempt_id', '=', 'attempt.id'))
      .where('attempt.tenant_id', '=', this.source.tenantId).where('attempt.run_id', '=', this.runId)
      .where('attempt.workload', '=', 'chat.memory_pass')
  }

  private async allowRetry(reservedAt?: Date, schemaRejection?: unknown, consumed: readonly string[] = []): Promise<SchemaRetry> {
    const dead = (at: Date | string) => this.deadBefore !== undefined && new Date(at) < this.deadBefore
    let attemptOutcomes = this.attemptOutcomes()
    if (consumed.length) attemptOutcomes = attemptOutcomes.where('attempt.id', 'not in', consumed)
    const attempts = await attemptOutcomes.select(['attempt.id', 'attempt.started_at', 'outcome.terminal_status', 'outcome.error_code']).execute()
    if (!attempts.length && reservedAt && !dead(reservedAt)) {
      const retryAt = new Date(new Date(reservedAt).getTime() + LOST_AFTER_MS)
      if (retryAt.getTime() > Date.now()) throw new MemoryPassProposalPending(retryAt)
    }
    const rejection = object(schemaRejection)
    const rejected = rejection.run_id === this.runId && rejection.cause === 'MEMORY_PASS_SCHEMA_INVALID'
      ? attempts.find(attempt => attempt.id === rejection.provider_attempt_id && attempt.terminal_status === 'succeeded')
      : undefined
    for (const attempt of attempts) {
      if (attempt.id === rejected?.id) continue
      const lost = dead(attempt.started_at)
      if (lost && attempt.terminal_status !== null) continue
      if (attempt.terminal_status === 'succeeded' || attempt.terminal_status === 'cancelled' ||
          (attempt.terminal_status === 'unknown' && !['worker_lost', 'PROVIDER_ATTEMPT_ABANDONED_NO_OUTCOME'].includes(attempt.error_code ?? '')))
        throw new MemoryPassProposalPending()
      if (attempt.terminal_status !== null) continue
      const started = new Date(attempt.started_at)
      const retryAt = new Date(started.getTime() + LOST_AFTER_MS)
      if (!lost && retryAt.getTime() > Date.now()) throw new MemoryPassProposalPending(retryAt)
      const endedAt = new Date()
      await new KyselyProviderAttemptLedger(this.db).finish({ tenantId: this.source.tenantId,
        attemptId: attempt.id, terminalStatus: 'unknown', usageQuality: 'unknown',
        errorClass: 'worker_lost', errorCode: 'worker_lost', endedAt,
        latencyMs: endedAt.getTime() - started.getTime() })
    }
    // Recheck after settling lost attempts. Only the documented rejection can release a success,
    // and any subsequent physical attempt consumes that exception.
    const unsafe = await attemptOutcomes.select('attempt.id')
      .$if(this.deadBefore !== undefined, query => query.where('attempt.started_at', '>=', this.deadBefore!))
      .where(sql<boolean>`(outcome.attempt_id IS NULL OR outcome.terminal_status = 'cancelled' OR
        (outcome.terminal_status = 'succeeded' AND attempt.id IS DISTINCT FROM ${rejected?.id ?? null}) OR
        (outcome.terminal_status = 'unknown' AND coalesce(outcome.error_code, '') NOT IN ('worker_lost', 'PROVIDER_ATTEMPT_ABANDONED_NO_OUTCOME'))
        ${rejected ? sql`OR (attempt.id <> ${rejected.id} AND attempt.started_at >= ${rejected.started_at})` : sql``})`)
      .executeTakeFirst()
    if (unsafe) throw new MemoryPassProposalPending()
    if (!rejected) return false
    const fields: unknown = rejection.fields
    return { fields: Array.isArray(fields) ? fields.filter((field): field is string => typeof field === 'string') : [] }
  }

  get checkpointId(): string { return this.id }

  async exists(): Promise<boolean> { return Boolean(await this.row().executeTakeFirst()) }

  async awaiting(): Promise<{ awaitingUntil: Date } | null> {
    const row = await this.row().executeTakeFirst()
    const metadata = object(row?.metadata)
    if (metadata.state !== 'awaiting_external_judgment') return null
    if (metadata.schema !== 'sara.chat-memory-pass-proposal.v1' || metadata.run_id !== this.runId ||
        Object.keys(object(metadata.source)).length !== Object.keys(this.source).length ||
        Object.entries(this.source).some(([key, value]) => object(metadata.source)[key] !== value))
      throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
    const awaitingUntil = new Date(metadata.awaiting_until)
    if (Number.isNaN(awaitingUntil.getTime())) throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
    return { awaitingUntil }
  }

  async expireAwaiting(): Promise<void> {
    await this.db.updateTable('agent_session_context_block').set({
      metadata: sql`metadata || jsonb_build_object('state', 'started', 'judgment_origin', 'fallback_model',
        'external_fallback', jsonb_build_object('awaiting_since', metadata->>'awaiting_since', 'expired_at', clock_timestamp()))`,
    }).where('tenant_id', '=', this.source.tenantId).where('session_id', '=', this.source.sessionId)
      .where('id', '=', this.id).where('block_type', '=', 'chat_memory_pass_proposal')
      .where(sql<boolean>`metadata->>'state' = 'awaiting_external_judgment' AND (metadata->>'awaiting_until')::timestamptz <= clock_timestamp()`)
      .execute()
  }

  async park(trx: Transaction<Database>, input: { candidates: ChatMemoryPassCandidates;
    sourceScopes: MemoryPassProposal['sourceScopes']; request: Record<string, unknown>; requestRedactions: number;
    preparedJobId: string; awaitingUntil: Date; awaitingSince: Date }): Promise<void> {
    const proposal = encodeMemoryPassProposal({ modelResult: null as unknown as ChatMemoryPassModelResult,
      candidates: input.candidates, sourceScopes: input.sourceScopes })
    const inserted = await trx.insertInto('agent_session_context_block').values({
      id: this.id, tenant_id: this.source.tenantId, session_id: this.source.sessionId,
      block_type: 'chat_memory_pass_proposal', generation: 1, created_at: input.awaitingSince,
      content: JSON.stringify({ proposal, request: input.request }),
      metadata: { schema: 'sara.chat-memory-pass-proposal.v1', source: this.source, run_id: this.runId,
        state: 'awaiting_external_judgment', candidate_unit_ids: input.candidates.memories.map(m => m.unitId),
        prepared_job_id: input.preparedJobId, awaiting_since: input.awaitingSince.toISOString(),
        awaiting_until: input.awaitingUntil.toISOString(), request_redactions: input.requestRedactions },
    }).onConflict(oc => oc.column('id').doNothing()).returning('id').executeTakeFirst()
    if (!inserted) throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
  }

  async read(): Promise<(MemoryPassProposal & { recordedPageCount?: number }) | null> {
    const row = await this.row().executeTakeFirst()
    if (!row) {
      await this.allowRetry()
      return null
    }
    const metadata = object(row.metadata)
    if (metadata.schema !== 'sara.chat-memory-pass-proposal.v1' || metadata.run_id !== this.runId ||
        Object.keys(object(metadata.source)).length !== Object.keys(this.source).length ||
        Object.entries(this.source).some(([key, value]) => object(metadata.source)[key] !== value)) throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
    if (metadata.state === 'started') {
      if (Array.isArray(metadata.pages) && metadata.pages.length) {
        const proposal = await this.decode(JSON.parse(row.content))
        return { ...proposal, recordedPageCount: metadata.pages.length }
      }
      await this.allowRetry(row.created_at, metadata.schema_rejection)
      return null
    }
    if (metadata.state !== 'ready' || typeof row.content !== 'string') throw new MemoryPassProposalPending()
    const encoded = JSON.parse(row.content) as ReturnType<typeof encodeMemoryPassProposal>
    const original = encoded.payload as MemoryPassProposal
    // Adopt an M1 checkpoint captured before the per-entry journal was deployed.
    // This is idempotent intake of the same first answer, never model regeneration.
    await appendMemoryPassProposalJournal(this.db, { source: this.source, runId: this.runId, checkpointId: this.id,
      invalidCount: original.modelResult.invalidEntries?.length ?? 0,
      proposals: [...(Array.isArray(original.modelResult.proposals.entries) ? original.modelResult.proposals.entries : []), ...(original.modelResult.invalidEntries ?? []).map(entry => entry.proposal)] })
    return this.decode(encoded)
  }

  private async decode(encoded: ReturnType<typeof encodeMemoryPassProposal>): Promise<MemoryPassProposal> {
    const original = encoded.payload as MemoryPassProposal
    const fresh: ChatMemoryPassCandidates = { sources: [], objects: [], memories: [], envelope: '' }
    const ids = [...new Set(encoded.spans.filter(span => span.type === 'saved_owner_fact').map(span => span.id))]
    if (ids.length) {
      const { readMissingTargetMemories } = await import('./ChatMemoryPassCandidateBlock')
      const { KnowledgeRetractionService } = await import('../../atomic-units/KnowledgeRetractionService')
      const targets = ids.map(id => {
        if (!original.candidates?.memories.some(m => m.unitId === id && m.savedThisTurn && !m.supersededByUnitId))
          throw new Error('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
        return { id, scope_type: 'chat_thread', subject_type: 'chat_thread' }
      })
      const admitted = await readMissingTargetMemories(new KnowledgeRetractionService(this.db), this.source, targets)
      fresh.memories = admitted.map(m => ({ unitId: m.unitId, value: m.renderedSentence, ref: '' }))
    }
    for (const span of encoded.spans) {
      if (span.type === 'saved_owner_fact') continue
      if (fresh.sources.some(source => source.type === span.type && source.id === span.id)) continue
      const selected = original.candidates?.sources.find(source => source.type === span.type && source.id === span.id)
      if (!selected) throw new Error('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
      if (selected.type === 'chat_message') {
        // Resolve only the captured source identity, never a newly assembled ref list.
        const message = await this.db.selectFrom('chat_messages as message')
          .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'message.thread_id'))
          .select('message.content').where('thread.tenant_id', '=', this.source.tenantId)
          .where('thread.owner_user_id', '=', this.source.requestedByUserId)
          .where('thread.id', '=', this.source.threadId).where('thread.is_archived', '=', false)
          // g* sources (agent, delegate) are stored as user messages.
          .where('message.id', '=', selected.id).where('message.role', '=', selected.role === 'agent' ? 'user' : selected.role)
          .where('message.deleted_at', 'is', null).where('message.superseded_by_message_id', 'is', null)
          .where('message.ai_context_enabled', 'is not', false).executeTakeFirst()
        if (typeof message?.content !== 'string') throw new Error('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
        fresh.sources.push({ ...selected, text: message.content })
      } else {
        const current = await readMemoryPassExternalSource(this.db, this.source, { ...selected, text: '' })
        if (!current) throw new Error('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
        fresh.sources.push({ ...selected, text: current.text })
      }
    }
    return decodeMemoryPassProposal(encoded, fresh)
  }

  async acceptExternalJudgment(trx: Transaction<Database>, input: { pages: readonly MemoryCommitArguments[]; model: string; judgedAt: string }): Promise<void> {
    const row = await trx.selectFrom('agent_session_context_block').select(['content', 'metadata'])
      .where('tenant_id', '=', this.source.tenantId).where('session_id', '=', this.source.sessionId)
      .where('id', '=', this.id).where('block_type', '=', 'chat_memory_pass_proposal')
      .where(sql<boolean>`metadata->>'state' = 'awaiting_external_judgment'`).forUpdate().executeTakeFirst()
    if (!row) throw new MemoryPassProposalPending()
    const stored = JSON.parse(row.content) as { proposal: ReturnType<typeof encodeMemoryPassProposal> }
    const proposal = await new ChatMemoryPassProposalCheckpoint(trx, this.source, this.runId).decode(stored.proposal)
    const args = input.pages.length === 1 ? input.pages[0]! : { entries: input.pages.flatMap(page => page.entries) }
    const redacted = redactMemoryPassCredentialEntries(args).argumentsJson
    proposal.modelResult = { proposals: redacted, rawArguments: redacted, commitArguments: args,
      model: input.model, protocol: 'external', provider: 'external', cacheBoundary: 'no_main_wire', snapshotSha256: null,
      ...(input.pages.length > 1 && { commitPages: input.pages.map(page => ({
        entryCount: page.entries.length, replyPromise: page.reply_promise,
      })) }) }
    const encoded = encodeMemoryPassProposal(proposal)
    await trx.updateTable('agent_session_context_block').set({ content: JSON.stringify(encoded),
      metadata: sql`metadata || ${JSON.stringify({ state: 'ready', judgment_origin: 'external', judged_at: input.judgedAt, judgment_model: input.model })}::jsonb`,
    }).where('tenant_id', '=', this.source.tenantId).where('id', '=', this.id).execute()
    const payload = encoded.payload as MemoryPassProposal
    await appendMemoryPassProposalJournal(trx, { source: this.source, runId: this.runId, checkpointId: this.id,
      proposals: Array.isArray(payload.modelResult.proposals.entries) ? payload.modelResult.proposals.entries : [] })
  }

  /** Returns the recorded validation fields when the single schema retry is admitted. */
  async reserve(candidateUnitIds: readonly string[] = []): Promise<SchemaRetry> {
    const inserted = await this.db.insertInto('agent_session_context_block').values({
      id: this.id, tenant_id: this.source.tenantId, session_id: this.source.sessionId,
      block_type: 'chat_memory_pass_proposal', generation: 1, content: '{}', created_at: new Date(),
      // The same reservation retains server-selected IDs even if model schema validation fails.
      metadata: { schema: 'sara.chat-memory-pass-proposal.v1', source: this.source, run_id: this.runId,
        state: 'started', candidate_unit_ids: [...candidateUnitIds] },
    }).onConflict(oc => oc.column('id').doNothing()).returning('id').executeTakeFirst()
    if (inserted) return false
    const row = await this.row().executeTakeFirst()
    const metadata = object(row?.metadata)
    if (!row || metadata.state !== 'started') throw new MemoryPassProposalPending()
    return this.allowRetry(row.created_at, metadata.schema_rejection)
  }

  async reservePage(page: number): Promise<SchemaRetry> {
    const row = await this.row().executeTakeFirst()
    const metadata = object(row?.metadata)
    const receipts = metadata.pages as MemoryPassPageReceipt[] | undefined
    if (metadata.state !== 'started' || !receipts || receipts.length !== page - 1 ||
        receipts.some((receipt, index) => receipt.page !== index + 1 || receipt.run_id !== this.runId))
      throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
    const consumed = receipts.map(receipt => receipt.provider_attempt_id)
    if (metadata.schema_rejection) consumed.push(metadata.schema_rejection.provider_attempt_id)
    if (Array.isArray(metadata.page_schema_rejections)) consumed.push(...metadata.page_schema_rejections)
    return this.allowRetry(undefined, metadata.page_schema_rejection, consumed)
  }

  async recordPage(proposal: MemoryPassProposal, page: number, providerAttemptId: string): Promise<void> {
    const receipt: MemoryPassPageReceipt = { page, run_id: this.runId, provider_attempt_id: providerAttemptId }
    const saved = await this.db.updateTable('agent_session_context_block').set({
      content: JSON.stringify(encodeMemoryPassProposal(proposal)),
      metadata: sql`(metadata - 'page_schema_rejection') || jsonb_build_object(
        'pages', coalesce(metadata->'pages', '[]'::jsonb) || ${JSON.stringify([receipt])}::jsonb,
        'page_schema_rejections', coalesce(metadata->'page_schema_rejections', '[]'::jsonb) ||
          CASE WHEN metadata ? 'page_schema_rejection'
            THEN jsonb_build_array(metadata#>>'{page_schema_rejection,provider_attempt_id}') ELSE '[]'::jsonb END)`,
    }).where('tenant_id', '=', this.source.tenantId).where('session_id', '=', this.source.sessionId)
      .where('id', '=', this.id).where('block_type', '=', 'chat_memory_pass_proposal')
      .where(sql<boolean>`metadata->>'state' = 'started'`)
      .where(sql<number>`coalesce(jsonb_array_length(metadata->'pages'), 0)`, '=', page - 1)
      .where(eb => eb.exists(this.attemptOutcomes().select('attempt.id')
        .where('attempt.id', '=', providerAttemptId).where('outcome.terminal_status', '=', 'succeeded')))
      .returning('id').executeTakeFirst()
    if (!saved) throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
  }

  async recordSchemaRejection(trx: Transaction<Database>, providerAttemptId: string, fields: string[], page = 1): Promise<boolean> {
    const key = page === 1 ? 'schema_rejection' : 'page_schema_rejection'
    const rejection = { run_id: this.runId, provider_attempt_id: providerAttemptId, cause: 'MEMORY_PASS_SCHEMA_INVALID', fields }
    const saved = await trx.updateTable('agent_session_context_block').set({
      metadata: sql`metadata || ${JSON.stringify({ [key]: rejection })}::jsonb`,
    }).where('tenant_id', '=', this.source.tenantId).where('session_id', '=', this.source.sessionId)
      .where('id', '=', this.id).where('block_type', '=', 'chat_memory_pass_proposal')
      .where(sql<boolean>`(metadata->>'state' = 'started' AND metadata->>'run_id' = ${this.runId}
        AND metadata->${key}::text IS NULL AND coalesce(jsonb_array_length(metadata->'pages'), 0) = ${page - 1})`)
      .where(eb => eb.exists(eb.selectFrom('ai_provider_attempt as attempt')
        .innerJoin('ai_provider_attempt_outcome as outcome', join => join
          .onRef('outcome.tenant_id', '=', 'attempt.tenant_id').onRef('outcome.attempt_id', '=', 'attempt.id'))
        .select('attempt.id').where('attempt.tenant_id', '=', this.source.tenantId)
        .where('attempt.run_id', '=', this.runId).where('attempt.workload', '=', 'chat.memory_pass')
        .where('attempt.id', '=', providerAttemptId).where('outcome.terminal_status', '=', 'succeeded')))
      .returning('id').executeTakeFirst()
    return Boolean(saved)
  }

  async save(proposal: MemoryPassProposal, firstProviderAttemptId?: string): Promise<void> {
    // Capture the first answer even if its apply lease has expired. A later lease can
    // consume it, but must still pass the writer's fresh source/owner/policy checks.
    const encoded = encodeMemoryPassProposal(proposal)
    const readyMetadata = { schema: 'sara.chat-memory-pass-proposal.v1', source: this.source, run_id: this.runId, state: 'ready',
      ...(firstProviderAttemptId && { pages: [{ page: 1, run_id: this.runId, provider_attempt_id: firstProviderAttemptId }] }) }
    await this.db.transaction().execute(async trx => {
      const saved = await trx.updateTable('agent_session_context_block').set({
        content: JSON.stringify(encoded),
        metadata: sql`jsonb_strip_nulls(jsonb_build_object('judgment_origin', metadata->'judgment_origin', 'external_fallback',
          metadata->'external_fallback', 'prepared_job_id', metadata->'prepared_job_id', 'schema_rejection', metadata->'schema_rejection',
          'pages', metadata->'pages', 'page_schema_rejection', metadata->'page_schema_rejection',
          'page_schema_rejections', metadata->'page_schema_rejections'))
          || ${JSON.stringify(readyMetadata)}::jsonb`,
      }).where('tenant_id', '=', this.source.tenantId).where('session_id', '=', this.source.sessionId)
        .where('id', '=', this.id).where('block_type', '=', 'chat_memory_pass_proposal')
        .where(sql<boolean>`(metadata ->> 'state' = 'started')`).returning('id').executeTakeFirst()
      if (!saved) throw new Error('MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH')
      const payload = encoded.payload as MemoryPassProposal
      await appendMemoryPassProposalJournal(trx, { source: this.source, runId: this.runId, checkpointId: this.id,
        invalidCount: payload.modelResult.invalidEntries?.length ?? 0,
        proposals: [...(Array.isArray(payload.modelResult.proposals.entries) ? payload.modelResult.proposals.entries : []), ...(payload.modelResult.invalidEntries ?? []).map(entry => entry.proposal)] })
    })
  }
}
