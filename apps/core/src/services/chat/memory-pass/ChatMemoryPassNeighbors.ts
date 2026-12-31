import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import { readMemoryNeighborSourcesPage } from '../../../db/repositories/atomicUnitMemoryReceipts'
import { readMemoryNeighborPairsPage, readPredecessorEvidence } from '../../../db/repositories/atomicUnitMemoryReceipts'
import { chatMemoryPassRunId, chatMemoryPassSourceRunId } from './ChatMemoryPassTrigger'
import { applyExplicitKnowledgeReplacement } from '../../atomic-units/AtomicUnitReconciler'
import { chatMessageSender, isAgentSenderClass, type ChatSenderClass } from '../ChatMessageSender'
import { configuredPredecessorJudge } from '../../atomic-units/KnowledgeReplacementVerdict'
import { reviewPredecessors, judgeMemoryPassNeighbor } from './ChatMemoryPassNeighborJudgment'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { MemoryCommitEntryResult } from '../../atomic-units/MemoryCommitService'
import { KyselyAtomicUnitPersistenceAdapter, stableOperationId } from '../../atomic-units/AtomicUnitStore'
import { PreparedRetrievalPipelineService, wakePendingMemoryRepresentations } from '../../prepared-work/PreparedRetrievalPipelineService'
import { chatMemoryPassTransaction } from './ChatMemoryPassLease'
import { requireChatMemoryPassAuthority, selectChatMemoryPassInterjections, type ChatMemoryPassAuthority } from './ChatMemoryPassAuthority'

export interface ChatMemoryPassNeighborCheck {
  /** Unique newly executed/activated fact, rule or preference units, before pair predicates. */
  eligible_new_fact_anchors: number
  status: 'not_applicable' | 'no_pair_met_predicates' | 'jev_ran' | 'judge_ran' | 'deferred'
  reason: 'no_new_activated_entries' | 'no_comparable_new_entry'
    | 'insufficient_known_memories' | 'no_pair_met_predicates' | 'pair_units_not_admitted'
    | 'neighbor_judgment_not_completed' | 'neighbor_judgments_completed' | 'representation_deferred'
    | 'source_missing' | 'representation_failed' | 'representation_lookup_failed'
    | 'representation_version_changed' | 'dry_run' | 'compaction' | 'thread_not_owned'
  judgments: number
  limitations?: string[]
  jobs?: string[]
}
type RelationReceipt = ReturnType<typeof reviewPredecessors> extends AsyncGenerator<infer R>
  ? R extends { receipt: infer Receipt } ? Receipt & { judgment: 'same_as' | 'different' } : never : never
type NeighborJudgment = RelationReceipt | {unit_id:string;other_id:string;cosine:number} & Awaited<ReturnType<typeof judgeMemoryPassNeighbor>>

export function countChatMemoryPassFactAnchors(entries: readonly MemoryCommitEntryResult[]): number {
  return new Set(entries.filter(e=>e.unit_id && e.outcome==='executed' && e.activated!==false
    && ['fact','rule','preference'].includes(e.kind)).map(e=>e.unit_id!)).size
}

/** An agent or owner-attributed source is thread-bound. Match the target's actual subject exactly
 * as MemoryCommitService does; a thread scope alone does not make a foreign subject comparable. */
export function isThreadBoundPredecessorTarget(sender: ChatSenderClass, threadId: string,
  target: { scope_type: string; scope_object_id: string; subject_type: string; subject_object_id: string }): boolean {
  const threadBound = isAgentSenderClass(sender) || sender === 'owner_attributed'
  return !threadBound || (target.subject_type === 'chat_thread' && target.subject_object_id === threadId)
}

/** Only enqueue representations here. Their worker owns execution, waits and retries. */
export type NeighborWait = {
  missingEmbeddingKey?: true
  jobs: string[]
  objects: { id: string; type: 'person' | 'company' | 'topic' }[]
  saved: string[]
}

async function indexUnits(db: Kysely<Database>, authority: ChatMemoryPassAuthority, unitIds: string[],
  expected?: readonly string[]): Promise<{ jobs: string[]; reason?: ChatMemoryPassNeighborCheck['reason']; missingEmbeddingKey?: true }> {
  if (!unitIds.length) return { jobs: [] }
  await requireChatMemoryPassAuthority(db, authority)
  const { tenantId } = authority.source
  let sources: { source_object_ref_id: string }[]
  try {
    sources = (await collectAtomicReceiptPages(after => readMemoryNeighborSourcesPage(db, tenantId, unitIds, after))).rows
  } catch {
    return { jobs: [], reason: 'representation_lookup_failed' }
  }
  if (!sources.length) return { jobs: [], reason: 'source_missing' }
  const pipeline = new PreparedRetrievalPipelineService(db)
  const jobs: string[] = []
  let reason: ChatMemoryPassNeighborCheck['reason'] | undefined
  for (const source of sources) {
    await requireChatMemoryPassAuthority(db, authority)
    try {
      // The representation identity includes source hash, source identity, head generation and model.
      const job = await pipeline.ensureRepresentations({ tenantId, objectRefId: source.source_object_ref_id })
      if (!job) { reason = 'source_missing'; continue }
      jobs.push(job.id)
      const state = await db.selectFrom('prepared_job').select('status')
        .where('tenant_id', '=', tenantId).where('id', '=', job.id).executeTakeFirst()
      if (!state || ['permanent_error','cancelled','skipped'].includes(state.status)) reason = 'representation_failed'
      else if (state.status !== 'completed') reason ??= 'representation_deferred'
    } catch (error) {
      // Only an absent credential is optional. Lookup, endpoint and provider failures stay failures.
      if (error instanceof Error &&
          error.message === 'EMBEDDING_PROVIDER_CREDENTIAL_MISSING' && !jobs.length && !reason)
        return { jobs: [...(expected ?? [])], reason: 'representation_deferred', missingEmbeddingKey: true }
      reason = 'representation_lookup_failed'
    }
  }
  if (expected && (jobs.length !== expected.length || new Set(jobs).size !== new Set(expected).size ||
      jobs.some(id => !expected.includes(id)))) reason = 'representation_version_changed'
  return { jobs, reason }
}

/** Append a truthful assessment; immutable values and evidence are never rewritten for a near match. */
async function markNeighbor(db: Kysely<Database>, authority: ChatMemoryPassAuthority, unitId: string, otherId: string,
  reason: 'POSSIBLE_DUPLICATE' | 'KNOWLEDGE_CONTRADICTION' = 'POSSIBLE_DUPLICATE') {
  return chatMemoryPassTransaction(db, async trx => {
    await requireChatMemoryPassAuthority(trx,authority)
    await sql`select pg_advisory_xact_lock(hashtextextended(${`memory-neighbor:${authority.source.tenantId}:${unitId}`},0))`.execute(trx)
    const adapter = new KyselyAtomicUnitPersistenceAdapter(trx as never,{readSourcePolicy:async()=>undefined,readOriginFence:async()=>undefined})
    return adapter.transaction(async store => {
      const unit = await store.getUnit(unitId)
      if (!unit || unit.tenantId!==authority.source.tenantId) throw new Error('MEMORY_NEIGHBOR_UNIT_UNAVAILABLE')
      const active = await readKnowledge('head').select(trx).select('current_unit_id')
        .where('tenant_id','=',authority.source.tenantId).where('current_unit_id','in',[unitId,otherId])
        .where('exposure_state','=','active').orderBy('id').forUpdate().execute()
      if (new Set(active.map(row=>row.current_unit_id)).size !== 2) {
        if (configuredPredecessorJudge()) throw new Error('MEMORY_NEIGHBOR_HEAD_CHANGED')
        return false
      }
      const assessment = await store.getLatestAssessment(unitId), lifecycle = await store.getLatestTransition(unitId)
      const heads = await store.listHeadsForUnit(unitId)
      const limitation = `${reason}:${otherId}`
      if (!assessment || !lifecycle || assessment.limitations.includes(limitation)) return false
      const operationId = stableOperationId('chat-memory-pass-neighbor-v1',{unitId,otherId,assessmentId:assessment.id})
      const assessmentId = stableOperationId('chat-memory-pass-neighbor-assessment-v1',operationId), now = new Date()
      await store.appendAssessment({...assessment,id:assessmentId,limitations:[...assessment.limitations,limitation],
        assessorKind:'model',assessorVersion:'chat-memory-pass-neighbor.v1',operationId,createdAt:now})
      for (const head of heads.filter(h=>h.currentUnitId===unitId && h.exposureState==='active')) {
        const headOperationId=stableOperationId('chat-memory-pass-neighbor-head-v1',{operationId,head:head.key.headKeyHash})
        await store.appendTransition({id:stableOperationId('chat-memory-pass-neighbor-transition-v1',headOperationId),
          tenantId:unit.tenantId,workspaceKey:unit.workspaceKey,unitId,sequence:await store.nextTransitionSequence(unitId),
          previousState:lifecycle.nextState,nextState:lifecycle.nextState,transitionType:'reassessed',reasonCode:reason,
          actorType:'deterministic_runtime',operationId:headOperationId,headKey:head.key,
          priorHeadUnitId:unitId,nextHeadUnitId:unitId,priorAssessmentId:head.currentAssessmentId,nextAssessmentId:assessmentId,
          priorHeadExposureState:head.exposureState,nextHeadExposureState:head.exposureState,
          expectedHeadVersion:head.headVersion,resultingHeadVersion:head.headVersion+1,
          originRunId:chatMemoryPassRunId(authority.source.tenantId,authority.source.turnId,authority.source.compactionId,authority.source.recoveryAttempt,authority.source.backgroundCheckpointId),originTurnId:authority.source.turnId,effectiveAt:now,createdAt:now})
        const changed=await store.compareAndSetHead({key:head.key,expectedVersion:head.headVersion,next:{...head,currentAssessmentId:assessmentId,
          winningOperationId:headOperationId,updatedAt:now}})
        if (!changed) throw new Error('MEMORY_NEIGHBOR_HEAD_CHANGED')
      }
      return true
    })
  })
}

// A question may commit before its step exists or after its primary receipt was sealed.
// Keep the idempotent pair link under the same lease and transaction as the unit.
export async function commitNeighborQuestion(db: Kysely<Database>, input: {
  authority: ChatMemoryPassAuthority; entry?: MemoryCommitEntryResult; unitId: string; otherId: string
  checkPair: (trx: Kysely<Database>) => Promise<void>
  userMessageId: string; sender: Awaited<ReturnType<typeof chatMessageSender>>; provider: string; model: string
  question: string; quote: string; start: number
}) {
  const { authority, entry, unitId, otherId, question, quote, start } = input
  const s = authority.source, runId = chatMemoryPassSourceRunId(s)
  const assertionId = stableOperationId('memory-neighbor-question-v1', [unitId, otherId])
  const { GovernedChatAtomicUnitMaterializer } = await import('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
  const result = await chatMemoryPassTransaction(db, async trx => {
    const { neighborQuestions } = await requireChatMemoryPassAuthority(trx, authority)
    await input.checkPair(trx)
    const prior = neighborQuestions?.[assertionId]
    if (prior?.unit_id === unitId && prior.other_id === otherId && prior.question_unit_id)
      return { unitId: prior.question_unit_id, status: prior.status, replay: true }
    const written = await new GovernedChatAtomicUnitMaterializer(trx).materializeExplicitStatement({
      tenantId: s.tenantId, requestedByUserId: s.requestedByUserId, threadId: s.threadId,
      runId, turnId: s.turnId, userMessageId: input.userMessageId, memoryPass: authority,
      memoryScope: 'thread', memorySourceRole: 'user', memorySourceSender: { class: input.sender },
      memorySourceForm: 'inferred',
      classifier: { provider: input.provider, model: input.model, promptVersion: 'knowledge-predecessor.v1' },
      proposal: { assertionId, category: 'open_question', labelKey: 'chat.open_question', summary: question,
        sourceQuote: quote, sourceStart: start, sourceEnd: start + quote.length },
    })
    if (written.unitId) {
      const link = { unit_id: unitId, other_id: otherId, question_unit_id: written.unitId,
        status: written.status, proposal_ordinal: entry?.proposal_ordinal, run_id: runId }
      await trx.updateTable('prepared_job').set({
        metrics_json: sql`jsonb_set(metrics_json, '{neighbor_questions}',
          coalesce(metrics_json->'neighbor_questions','{}'::jsonb) || ${JSON.stringify({ [assertionId]: link })}::jsonb)`,
      }).where('tenant_id', '=', s.tenantId).where('id', '=', authority.preparedJobId)
        .returning('id').executeTakeFirstOrThrow()
    }
    return written
  })
  if (entry && result.unitId) {
    if (!('replay' in result)) entry.open_question ??= { unit_id: result.unitId, value: question, scope: 'thread' }
    const links = entry.neighbor_questions ??= []
    if (!links.some(link => link.other_id === otherId && link.question_unit_id === result.unitId))
      links.push({ other_id: otherId, question_unit_id: result.unitId })
  }
  return result
}

export async function finishChatMemoryPassRepresentations(db: Kysely<Database>, input: {
  authority: ChatMemoryPassAuthority; entries: MemoryCommitEntryResult[];
  expectedJobs?: readonly string[]
  resumeAfterKeySetup?: boolean
  onWait?: (wait: NeighborWait) => void
  savedThisTurnUnitIds?: readonly string[]
  objects: readonly {id:string;type:'person'|'company'|'topic'}[]
  /** Receipt-only progress; never part of the model/tool form or a write admission decision. */
  onCheck?: (check: ChatMemoryPassNeighborCheck, judgments: readonly NeighborJudgment[]) => void
}) {
  const ids = [...new Set([
    ...input.entries.filter(e => e.unit_id && e.outcome === 'executed' && e.activated !== false).map(e => e.unit_id!),
    ...(input.savedThisTurnUnitIds ?? []),
  ])]
  const eligible_new_fact_anchors = countChatMemoryPassFactAnchors(input.entries)
  const hasComparableAnchor = eligible_new_fact_anchors > 0 || Boolean(input.savedThisTurnUnitIds?.length)
  const judgments: NeighborJudgment[]=[]
  const limitations = new Set<string>()
  const unknown = new Set<string>()
  let jobs: string[] | undefined
  const record = (status: ChatMemoryPassNeighborCheck['status'], reason: ChatMemoryPassNeighborCheck['reason']) =>
    input.onCheck?.({eligible_new_fact_anchors,status,reason,judgments:judgments.length,
      ...(jobs && { jobs }),
      ...(limitations.size ? { limitations: [...limitations] } : {})},judgments)
  const judge = configuredPredecessorJudge()
  const s=input.authority.source
  const runId = chatMemoryPassSourceRunId(s)
  if (judge && input.expectedJobs) {
    // Resume the vector part without losing or repeating pre-index decisions.
    await requireChatMemoryPassAuthority(db, input.authority)
    const prior = await db.selectFrom('agent_session_step').select('result_json')
      .where('tenant_id','=',s.tenantId).where('run_id','=',runId)
      .where('tool_key','=','memory_commit').executeTakeFirst()
    const saved = (prior?.result_json as {tool_result?: {
      neighbor_judgments?: RelationReceipt[]; pass?: { neighbor_check?: ChatMemoryPassNeighborCheck }
    }})?.tool_result
    if (Array.isArray(saved?.neighbor_judgments)) judgments.push(...saved.neighbor_judgments.filter(item => item.relation))
    const check = saved?.pass?.neighbor_check
    for (const reason of check?.limitations ?? []) {
      if (reason !== 'representation_deferred') limitations.add(reason)
      if (reason.startsWith('PROVIDER_DELIVERY_UNKNOWN:')) unknown.add(reason.slice('PROVIDER_DELIVERY_UNKNOWN:'.length))
    }
    if (check?.jobs && check.status !== 'deferred' && check.reason !== 'neighbor_judgment_not_completed' &&
        check.jobs.length === input.expectedJobs.length && check.jobs.every(id => input.expectedJobs!.includes(id))) {
      input.onCheck?.(check, judgments)
      return judgments
    }
  }

  const indexed = await indexUnits(db,input.authority,ids,input.expectedJobs)
  if ((judge || input.resumeAfterKeySetup) && indexed.jobs.length) jobs = indexed.jobs
  // Only the dispatcher can claim these jobs. Signal committed arrivals before
  // loading admitted memory so that both preparations can overlap.
  const missingEmbeddingKey = indexed.missingEmbeddingKey
  const preparing = indexed.reason === 'representation_deferred' && (hasComparableAnchor || input.resumeAfterKeySetup)
  if (preparing && !missingEmbeddingKey && !input.expectedJobs && !db.isTransaction)
    await wakePendingMemoryRepresentations(db, {tenantId:s.tenantId, preparedJobIds:indexed.jobs})
  const park = () => {
    if (missingEmbeddingKey) limitations.add('EMBEDDING_PROVIDER_CREDENTIAL_MISSING')
    input.onWait?.({ ...(missingEmbeddingKey && { missingEmbeddingKey: true }), jobs: indexed.jobs,
      objects: input.objects.map(({ id, type }) => ({ id, type })), saved: [...(input.savedThisTurnUnitIds ?? [])] })
    record('deferred','representation_deferred')
    return judgments
  }
  if (missingEmbeddingKey || (preparing && (!judge || input.expectedJobs || input.resumeAfterKeySetup))) return park()
  // Keep the existing admitted-text review and explicit coverage limitation on
  // index failure. A pending generation is not a failure or a text-only verdict.
  let unindexed = judge && hasComparableAnchor && !input.expectedJobs ? indexed.reason : undefined
  if (indexed.reason && !preparing) {
    record('deferred',indexed.reason)
    if (!unindexed) return judgments
    limitations.add(indexed.reason)
  }
  if (!ids.length) { record('not_applicable','no_new_activated_entries'); return judgments }
  // Preserve preparation, lookup, predicates and calls, including representation work for notes.
  const empty = (reason: ChatMemoryPassNeighborCheck['reason']) => {
    if (unindexed) record('deferred',unindexed)
    else if (unknown.size) record('deferred','neighbor_judgment_not_completed')
    else if (judgments.length) record('judge_ran','neighbor_judgments_completed')
    else record(hasComparableAnchor ? 'no_pair_met_predicates' : 'not_applicable',
      hasComparableAnchor ? reason : 'no_comparable_new_entry')
    return judgments
  }
  const pipeline = await import('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
  const {readChatMemoryPassKnownMemory,judgeChatMemoryPassNeighbor} = pipeline
  const marks: { unitId: string; otherId: string; reason: 'POSSIBLE_DUPLICATE' | 'KNOWLEDGE_CONTRADICTION' }[] = []
  // A changed head invalidates the candidate snapshot, not the committed pass.
  // Refresh outside the failed transaction, retaining completed effects and uncertain deliveries.
  const reviewSnapshot = async () => {
    await requireChatMemoryPassAuthority(db, input.authority)
    const message=await db.selectFrom('chat_messages').select(['content','created_at','role','message_params']).where('thread_id','=',s.threadId)
      .where('id','=',s.userMessageId).where('deleted_at','is',null).where('ai_context_enabled','=',true)
      .where('superseded_by_message_id','is',null).executeTakeFirst()
    if (!message) { record('deferred','source_missing'); return judgments }
    const source={...s,runId,finalMessageId:s.replyMessageId,completedAt:message.created_at,
      userMessageStatedAt:message.created_at,userMessage:message.content??'',context:[]}
    const memories=await readChatMemoryPassKnownMemory(db,source,input.objects,judge ? reason => limitations.add(reason) : undefined,Boolean(judge))
    if (judge && hasComparableAnchor && (!unindexed || unindexed === 'representation_deferred')) {
      // Re-resolve the exact generation under current rights. Never consume a
      // replacement generation as the dependency of this pass.
      const current = await indexUnits(db, input.authority, ids, indexed.jobs)
      if (current.reason === 'representation_deferred') return park()
      if (current.reason && (input.expectedJobs || current.reason === 'representation_version_changed')) {
        record('deferred', current.reason)
        return judgments
      }
      unindexed = current.reason
      if (unindexed) limitations.add(unindexed)
    }
    const admitted=memories.map(m=>m.unitId)
    if (admitted.length<2) return empty('insufficient_known_memories')
    const pairs=(await collectAtomicReceiptPages(after => readMemoryNeighborPairsPage(db, s.tenantId, ids, admitted, after, Boolean(judge)))).rows
    if (judge) {
      const evidence = await readPredecessorEvidence(db, source, admitted)
      const byId = new Map(evidence.map(row => [row.unit_id, row]))
      if (byId.size !== admitted.length) limitations.add('PREDECESSOR_SOURCE_NOT_ADMITTED')
      const candidates = memories.flatMap(memory => {
        const row = byId.get(memory.unitId)
        if (!row) return []
        const fields = ('fields' in memory.qualifiers ? memory.qualifiers.fields : {}) as Record<string, unknown>
        const keys = [fields.rule_key, fields.dimension, fields.concept, memory.assertionGroupId,
          memory.semanticFingerprint].filter((value): value is string => typeof value === 'string' && !!value)
        const unresolved = memory.qualifiers.schema_id === 'statement.v1'
          ? memory.qualifiers.fields.subject_unresolved?.name : undefined
        const aliases = unresolved ? [...row.aliases, unresolved] : row.aliases
        const subjectId = ['user', 'chat_thread'].includes(row.subject_type) ? undefined : row.subject_id
        return [{ ...memory, subjectType: row.subject_type, keys, aliases, subjectId, evidence: row, scopeId: row.scope_id,
          sourceId: row.message_id, headVersion: row.head_version,
          authority: row.authority, observedAt: row.stated_at.toISOString() }]
      })
      const mainSender = await chatMessageSender(db, { ...message, tenant_id: s.tenantId })
      const completed = new Set(judgments.map(j => j.unit_id + ':' + j.other_id))
      const retired = new Set<string>()
      // A pre-index confirmation can become eligible for the narrow duplicate hint only now.
      for (const prior of judgments) {
        if ('relation' in prior && prior.relation === 'confirms' && prior.judgment !== 'same_as' &&
            byId.get(prior.unit_id)?.head_version === prior.head_version &&
            byId.get(prior.other_id)?.head_version === prior.prior_head_version &&
            pairs.some(pair => pair.duplicate_candidate && pair.unit_id === prior.unit_id && pair.other_id === prior.other_id)) {
          prior.judgment = 'same_as'
          marks.push({ unitId: prior.unit_id, otherId: prior.other_id, reason: 'POSSIBLE_DUPLICATE' })
        }
      }
      for (const current of candidates.filter(item => ids.includes(item.unitId))
        .sort((a, b) => a.evidence.stated_at.getTime() - b.evidence.stated_at.getTime())) {
        if (['chat.open_question', 'chat.user_asked'].includes(current.labelKey) || retired.has(current.unitId)) continue
        // A message answered during the running turn has its own author, text and clock.
        const interjected = current.sourceId !== s.userMessageId
        const original = !interjected ? message : !s.backgroundCheckpointId && !s.ownerFeedbackNoReply
          ? await db.selectFrom('chat_messages').select(['content','created_at','role','message_params'])
            .where('thread_id','=',s.threadId).where('id','=',current.sourceId)
            .where('id','in',selectChatMemoryPassInterjections(db,s)).where('role','=','user')
            .where('semantic_type','=','plain').where('deleted_at','is',null)
            .where('ai_context_enabled','=',true).where('superseded_by_message_id','is',null).executeTakeFirst()
          : undefined
        if (!original || original.created_at.getTime() !== current.evidence.stated_at.getTime()) {
          limitations.add('PREDECESSOR_SOURCE_NOT_ADMITTED')
          continue
        }
        const sender = interjected ? await chatMessageSender(db, { ...original, tenant_id: s.tenantId }) : mainSender
        const originalText = original.content ?? ''
        const matches = pairs.filter(pair => pair.unit_id === current.unitId)
        const vectors = new Map(matches.map(pair => [pair.other_id, pair.cosine]))
        const others = candidates.filter(other => !['chat.open_question', 'chat.user_asked'].includes(other.labelKey) && !retired.has(other.unitId) &&
          !unknown.has(current.unitId + ':' + other.unitId) && !completed.has(current.unitId + ':' + other.unitId) &&
          (!ids.includes(other.unitId) || other.evidence.stated_at < current.evidence.stated_at))
        const checkHeads = async (connection: Kysely<Database>, others: readonly (typeof current)[]) => {
          if (!connection.isTransaction) await requireChatMemoryPassAuthority(connection, input.authority)
          const batch = [current, ...others]
          const live = await readPredecessorEvidence(connection, source, batch.map(item => item.unitId))
          const byUnit = new Map(live.map(row => [row.unit_id, row]))
          if (!batch.every(item => {
            const row = byUnit.get(item.unitId)
            return row && row.subject_id === item.evidence.subject_id && row.subject_type === item.evidence.subject_type &&
              row.subject_object_id === item.evidence.subject_object_id && row.scope_type === item.evidence.scope_type &&
              row.scope_object_id === item.evidence.scope_object_id && row.actor_id === item.evidence.actor_id &&
              row.source_quote === item.evidence.source_quote &&
              row.head_version === item.evidence.head_version && row.assessment_id === item.evidence.assessment_id &&
              row.message_id === item.evidence.message_id && row.authority === item.authority &&
              row.owner_message === item.evidence.owner_message && row.scope_id === item.scopeId &&
              row.stated_at.getTime() === item.evidence.stated_at.getTime()
          }))
            throw new Error('MEMORY_NEIGHBOR_HEAD_CHANGED')
        }
        const comparableOthers = others.filter(other => isThreadBoundPredecessorTarget(sender, s.threadId,
          { scope_type: other.evidence.scope_type, scope_object_id: other.evidence.scope_object_id,
            subject_type: other.evidence.subject_type, subject_object_id: other.evidence.subject_object_id }))
        for await (const { other, verdict, receipt, split } of reviewPredecessors({
          judge, source: { ...source, userMessageId: current.sourceId }, original: originalText, current, admitted: comparableOthers, vectors,
          onUnknownDelivery: other => {
            unknown.add(current.unitId + ':' + other.unitId)
            limitations.add('PROVIDER_DELIVERY_UNKNOWN:' + current.unitId + ':' + other.unitId)
            record('deferred', 'neighbor_judgment_not_completed')
          },
          beforeDispatch: async selected => {
            await checkHeads(db, selected)
            record('judge_ran','neighbor_judgment_not_completed')
          },
        })) {
          if (verdict.action !== 'supersede' || sender !== 'owner' || !current.evidence.owner_message)
            await checkHeads(db, [other])
          const duplicate = receipt.relation === 'confirms' && matches.some(pair =>
            pair.other_id === other.unitId && pair.duplicate_candidate)
          if (verdict.action === 'supersede') {
            if (sender !== 'owner' || !current.evidence.owner_message) {
              receipt.action = 'preserve'
              receipt.reason = 'KNOWLEDGE_UNVERIFIED_CHANGE'
            } else {
              await chatMemoryPassTransaction(db, async trx => {
                await requireChatMemoryPassAuthority(trx, input.authority)
                const pairIds = [current.unitId, other.unitId]
                await readKnowledge('head').select(trx).select('id').where('tenant_id','=',s.tenantId)
                  .where('current_unit_id','in',pairIds).orderBy('id').forUpdate().execute()
                await checkHeads(trx, [other])
                const adapter = new KyselyAtomicUnitPersistenceAdapter(trx as never,
                  { readSourcePolicy: async () => undefined, readOriginFence: async () => undefined })
                await adapter.transaction(async transaction => {
                  const successor = await transaction.getUnit(current.unitId)
                  const target = await transaction.getUnit(other.unitId)
                  if (!target || !successor || target.tenantId !== s.tenantId || successor.tenantId !== s.tenantId)
                    throw new Error('MEMORY_NEIGHBOR_UNIT_UNAVAILABLE')
                  if (split) {
                    const { retainAgreementParts } = await import('../../../db/repositories/atomicUnitGovernance')
                    receipt.retained_unit_ids = await retainAgreementParts(trx, {
                      tenantId: s.tenantId, targetId: other.unitId, reasonCode: verdict.reasonCode,
                    }, stableOperationId('knowledge-retain-v1', [other.unitId, current.unitId]),
                    split.retained, split.replaced, { original: other.renderedSentence })
                  }
                  await applyExplicitKnowledgeReplacement({ transaction, successor, target, verdict,
                    actorObjectRef: { objectRefId: current.evidence.actor_id, objectType: 'user', objectId: s.requestedByUserId },
                    originRunId: source.runId, originTurnId: s.turnId, effectiveAt: current.evidence.stated_at, now: new Date() })
                })
              })
              retired.add(other.unitId)
            }
          }
          if (verdict.askQuestion) {
            const quote = current.evidence.source_quote
            const start = quote ? originalText.indexOf(quote) : -1
            if (quote && start >= 0) {
              const question = '“' + other.renderedSentence + '” / “' + current.renderedSentence + '”?'
              const entry = input.entries.find(item => item.unit_id === current.unitId)
              const pendingQuestion = await commitNeighborQuestion(db, {
                authority: input.authority, entry, unitId: current.unitId, otherId: other.unitId,
                checkPair: trx => checkHeads(trx, [other]), userMessageId: current.sourceId,
                sender, provider: judge, model: receipt.model, question, quote, start,
              })
              receipt.question_status = pendingQuestion.status
              receipt.question_unit_id = pendingQuestion.unitId
            } else receipt.question_status = 'source_span_missing'
          }
          judgments.push({ ...receipt, judgment: duplicate ? 'same_as' : 'different' })
          record('judge_ran','neighbor_judgments_completed')
          if (duplicate || verdict.askQuestion) {
            const reason = duplicate ? 'POSSIBLE_DUPLICATE' : 'KNOWLEDGE_CONTRADICTION'
            marks.push({ unitId: current.unitId, otherId: other.unitId, reason })
          }
        }
      }
      while (marks.length) {
        const { unitId, otherId, reason } = marks[0]!
        const entry = input.entries.find(item => item.unit_id === unitId)
        try {
          if (await markNeighbor(db,input.authority,unitId,otherId,reason) && entry)
            entry.limitations = [...(entry.limitations ?? []), reason + ':' + otherId]
        } catch (error) {
          if (error instanceof Error && error.message === 'MEMORY_NEIGHBOR_HEAD_CHANGED') {
            const index = judgments.findIndex(j => j.unit_id === unitId && j.other_id === otherId)
            if (index >= 0) judgments.splice(index, 1)
            marks.shift()
          }
          throw error
        }
        marks.shift()
      }
      return empty('no_pair_met_predicates')
    }
    if (!pairs.length) return empty('no_pair_met_predicates')
    for (const pair of pairs) {
      await requireChatMemoryPassAuthority(db,input.authority)
      const current=memories.find(m=>m.unitId===pair.unit_id),other=memories.find(m=>m.unitId===pair.other_id)
      if (!current || !other) continue
      if (judgments.some(j => j.unit_id === pair.unit_id && j.other_id === pair.other_id)) continue
      record('jev_ran','neighbor_judgment_not_completed')
      const judgment=await judgeMemoryPassNeighbor({source,current,other,
        fallback:()=>judgeChatMemoryPassNeighbor(db,source,current,[other])})
      if (judgment.judgment==='same_as' && await markNeighbor(db,input.authority,pair.unit_id,pair.other_id)) {
        const entry=input.entries.find(e=>e.unit_id===pair.unit_id)
        if (entry) entry.limitations=[...(entry.limitations??[]),`POSSIBLE_DUPLICATE:${pair.other_id}`]
        if ((await indexUnits(db,input.authority,[pair.unit_id])).reason) {
          judgments.push({unit_id:pair.unit_id,other_id:pair.other_id,cosine:pair.cosine,...judgment})
          record('jev_ran','representation_deferred')
          return judgments
        }
      }
      judgments.push({unit_id:pair.unit_id,other_id:pair.other_id,cosine:pair.cosine,...judgment})
      record('jev_ran','neighbor_judgments_completed')
    }
    return judgments.length ? judgments : empty('pair_units_not_admitted')
  }
  for (;;) {
    try {
      return await reviewSnapshot()
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'MEMORY_NEIGHBOR_HEAD_CHANGED') throw error
      limitations.add('MEMORY_NEIGHBOR_HEAD_CHANGED')
      record('deferred', 'neighbor_judgment_not_completed')
    }
  }
}

async function collectAtomicReceiptPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
