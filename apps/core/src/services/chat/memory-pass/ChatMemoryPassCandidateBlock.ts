import { memorySourcePreview } from './ChatMemoryPassModelView'
import { readChatOwnerFeedback, ratedChatAnswer } from '../ChatOwnerFeedbackSource'
import { chatOwnerFeedbackVisibleTo } from '../ChatOwnerFeedbackService'
import { chatSourceAdmissionSql, chatMessageSenderAt, chatMessageSenderRole, isAgentSenderClass, readChatSenderCutoff } from '../ChatMessageSender'
import { readPreviousMemoryTargetsPage, readMemoryCandidateOrder, readMissingMemoryTargetMetadataPage, readMemoryTargetAuthorityPage, readMemoryOwnerDecisionsPage, readThreadDecisionTargetsPage } from '../../../db/repositories/atomicUnitMemoryTargets'
import { resolveCurrentUnits } from '../../../db/repositories/atomicUnitCurrentResolution'
import * as agentSessionRepository from '../../../db/repositories/agentSession'
import { timeCandidatePhase } from '../../../config/candidate-phase-timings'
import { estimateTextTokensConservative } from '../../../ai-employees/canonical/runtime/contextBudget'
import { PreparedRetrievalBranchProvider } from '../../retrieval/RetrievalGatewayService'
import { renderTypedValue } from '../../atomic-units/AtomicUnitProjectionRenderer'
import { TypedValueSchema } from '../../atomic-units/AtomicUnitTypes'

import { ChatNoteService } from '../../atomic-units/ChatNoteService'
import { PARKED_THOUGHTS, renderChatMemoryPassThoughts, renderChatMemoryPassWorkingNotes } from './ChatMemoryPassRequestBuilder'
import { KnowledgeRetractionService } from '../../atomic-units/KnowledgeRetractionService'
import { EffectiveSettingsService } from '../../../settings/EffectiveSettingsService'
import { semanticMemorySourceSettingsSchema, SEMANTIC_MEMORY_SOURCES_SETTING_KEY } from '../../../settings/semantic-memory/contracts'
import { selectChatMemoryPassInterjections } from './ChatMemoryPassAuthority'
import { CHAT_MEMORY_PASS_TOOL_SOURCE_KEYS, readMemoryPassNativeReferences } from './ChatMemoryPassExternalSource'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { MemoryCommitMemory, MemoryCommitSource, MemoryCommitWorkingNote } from '../../atomic-units/MemoryCommitService'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { chatProgramMemorySourcesCurrent, readChatProgramMemorySteps } from '../../../ai-employees/canonical/runtime/chatMemoryPassWire'

export interface ChatMemoryPassCandidates {
  objects: Array<{ ref: string; type: 'person' | 'company' | 'topic'; id: string; name: string }>
  sources: MemoryCommitSource[]
  envelope: string
  memories: ChatMemoryPassMemory[]
  workingNotes?: MemoryCommitWorkingNote[]
}

export interface ChatMemoryPassMemory extends MemoryCommitMemory {
  kind?: string
  previousTurn?: boolean; sourceClass?: string; observedAt?: string; savedLiteralSource?: 'g0'
}

interface MemoryNeighbor {
  unitId: string; renderedSentence: string; labelKey: string; unitType: string
  observedAt: string; scope: 'thread' | 'user' | 'object'; subjectType: string
  validFrom?: string; validUntil?: string; evidenceRefs: readonly { objectType: string; objectId?: string }[]
  sourceClass?: string
  decisionTarget?: boolean
}

// Fetch the exact target population through AU4 once. A grouped receipt read
// can return a different order and omit inaccessible units.
export async function readMissingTargetMemories(
  reader: Pick<KnowledgeRetractionService, 'readReceiptUnits'>,
  source: Pick<ChatMemoryPassSource, 'tenantId' | 'requestedByUserId'>,
  metadata: readonly { id: string; scope_type: string; subject_type: string }[],
): Promise<MemoryNeighbor[]> {
  if (!metadata.length) return []
  const receipts = await timeCandidatePhase('missing_target_receipts', () => reader.readReceiptUnits(
    { tenantId: source.tenantId, userId: source.requestedByUserId }, metadata.map(unit => unit.id), undefined, true))
  const admitted: MemoryNeighbor[] = []
  for (const unit of metadata) {
    const assertion = receipts.get(unit.id)
    const value = assertion && TypedValueSchema.safeParse(assertion.value)
    if (!assertion?.activated || !value || !value.success ||
      assertion.source_state === 'inactive' || assertion.sources_available !== assertion.sources_total) continue
    admitted.push({ unitId: unit.id, renderedSentence: renderTypedValue(value.data), labelKey: assertion.label_key,
      unitType: assertion.unit_type, observedAt: assertion.observed_at,
      scope: unit.scope_type==='chat_thread'?'thread':unit.scope_type==='user'?'user':'object', subjectType: unit.subject_type,
      validFrom: assertion.valid_from, validUntil: assertion.valid_until,
      sourceClass: assertion.assessment.authority_class,
      evidenceRefs: assertion.lineage.evidence_refs.map(ref => ({objectType:ref.object_type,objectId:ref.object_id})) })
  }
  return admitted
}

/** Pinned turn targets are outside the bounded semantic/lexical shortlist. */
export function selectChatMemoryPassMemories(input: {
  memories: readonly MemoryNeighbor[]; previousUnitIds: ReadonlySet<string>; question: string
  recoveryUnitIds?: ReadonlySet<string>
  savedThisTurnIds?: ReadonlySet<string>
  currentAgent?: { id: string; text: string }
  dense: ReadonlyMap<string, { rank: number; similarity?: number }>
}): ChatMemoryPassMemory[] {
  const unique = [...new Map(input.memories.filter(m => m.labelKey !== 'sara.chat_note').map(m => [m.unitId, m])).values()]
  const words = new Set(input.question.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  const score = (value: string) => value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => words.has(w)).length
  const lexical = [...unique].sort((a,b) => score(b.renderedSentence)-score(a.renderedSentence) || b.observedAt.localeCompare(a.observedAt))
  const lexicalRanks = new Map(lexical.map((m,i) => [m.unitId,i+1]))
  const fused = (id: string) => 1/(60+lexicalRanks.get(id)!) + (input.dense.has(id) ? 1/(60+input.dense.get(id)!.rank) : 0)
  const pinned = (m: MemoryNeighbor) => m.decisionTarget || input.previousUnitIds.has(m.unitId) ||
    input.recoveryUnitIds?.has(m.unitId) || input.savedThisTurnIds?.has(m.unitId)
  const previous = unique.filter(pinned).sort((a,b) => b.observedAt.localeCompare(a.observedAt))
  const others = unique.filter(m => !pinned(m))
  const ranked = others.sort((a,b) => fused(b.unitId)-fused(a.unitId) || b.observedAt.localeCompare(a.observedAt))
  return [...previous, ...ranked.slice(0,20)].map((m,i) => ({
    ref: `m${i+1}`, unitId: m.unitId, value: m.renderedSentence,
    kind: m.labelKey === 'chat.stable_constraint' ? 'rule' : m.unitType,
    scope: m.scope, subject_type: m.subjectType, observed_at: m.observedAt, observedAt: m.observedAt,
    valid_from: m.validFrom, valid_until: m.validUntil, source_count: m.evidenceRefs.length,
    source_types: [...new Set(m.evidenceRefs.map(e => e.objectType))],
    ...(m.sourceClass ? { sourceClass: m.sourceClass } : {}),
    ...(m.decisionTarget ? { decisionTarget: true } : {}),
    ...(input.previousUnitIds.has(m.unitId) ? { previousTurn: true } : {}),
    ...(input.savedThisTurnIds?.has(m.unitId) ? { savedThisTurn: true } : {}),
    ...(input.currentAgent && input.savedThisTurnIds?.has(m.unitId) && m.scope === 'thread' &&
      m.subjectType === 'chat_thread' && m.labelKey === 'chat.source_fact' && m.sourceClass === 'source_explicit' &&
      m.renderedSentence === input.currentAgent.text && m.evidenceRefs.some(ref =>
        ref.objectType === 'chat_message' && ref.objectId === input.currentAgent!.id)
      ? { savedLiteralSource: 'g0' as const } : {}),
    ...(Number.isFinite(input.dense.get(m.unitId)?.similarity) ? { similarity: input.dense.get(m.unitId)!.similarity } : {}),
  }))
}

/** Omit lower-priority neighbours explicitly and retain pinned turn targets. */
export function renderChatMemoryPassKnownMemory(input: readonly ChatMemoryPassMemory[], total: number, semanticAvailable: boolean, budget = 1800, recoveryUnitIds?: ReadonlySet<string>, decisionTargetTotal?: number, metadataIncomplete = false) {
  const memories = [...input]
  const decisionShown = input.filter(memory => memory.decisionTarget).length
  const decisionRemaining = decisionTargetTotal === undefined ? undefined : Math.max(0, decisionTargetTotal - decisionShown)
  const decisionCoverage = decisionTargetTotal === undefined ? '' :
    ` decision_targets_shown="${decisionShown}" decision_targets_remaining="${decisionRemaining}"`
  const refs = new Map(memories.map(memory => [memory.unitId, memory.ref]))
  const render = (rows = memories) => `<known_memory instruction_authority="false" shown="${rows.length}" of="${total}" omitted="${Math.max(0,total-rows.length)}" previous_turn_shown="${rows.filter(m=>m.previousTurn).length}" as_of="${new Date().toISOString()}" semantic_available="${semanticAvailable}" metadata_complete="${!metadataIncomplete}"${decisionCoverage}>${JSON.stringify(rows.map(({unitId:_unitId,supersededByUnitId,...memory})=>({
    ...memory, ...(supersededByUnitId && { superseded_by: refs.get(supersededByUnitId) }),
  })))}</known_memory>`
  while (estimateTextTokensConservative(render(memories.filter(memory => !memory.decisionTarget))) > budget) {
    let removable = memories.length - 1
    while (removable >= 0 && (memories[removable]!.previousTurn || memories[removable]!.savedThisTurn ||
      memories[removable]!.decisionTarget || recoveryUnitIds?.has(memories[removable]!.unitId))) removable -= 1
    if (removable < 0) break
    memories.splice(removable,1)
  }
  return { memories: memories.map(memory => memory.decisionTarget ? { ...memory, decisionTargetRemaining: decisionRemaining } : memory),
    envelope: render() }
}

/** Entries this message created. Metadata only; bodies are subsequently admitted through the canonical AU4 receipt reader. */
export async function readChatMemoryPassTargetIds(db: Kysely<Database>, source: ChatMemoryPassSource, messageId: string | undefined) {
  if (!messageId) return new Set<string>()
  const rows = await timeCandidatePhase('previous_targets', () => collectMemoryPages(after => readPreviousMemoryTargetsPage(db, source, messageId, after)))
  return new Set(rows.map(row => row.unit_id))
}

const KNOWN_MEMORY_SHOWN = 20
/** Opened together. The reserve replaces entries that may not be read. */
const KNOWN_MEMORY_OPENED = 30

/**
 * The entries the pass compares with. Identities are ordered first and only the best are opened, so the work does not
 * grow with what is known about a person. Pinned entries of this turn are always opened.
 */
async function readKnownMemory(db: Kysely<Database>, source: ChatMemoryPassSource, input: {
  objects: ChatMemoryPassCandidates['objects']; question: string; pinned: ReadonlySet<string>
  /** Replaced this turn, or shown elsewhere. Never ranked; a pinned one is still opened for its wording. */
  without: ReadonlySet<string>
  ranking: ReturnType<PreparedRetrievalBranchProvider['prepareAtomicQuestionRanking']>
}) {
  const { CHAT_MEMORY_PASS_KNOWN_LABELS } = await import('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
  const found = await timeCandidatePhase('candidate_order', () => readMemoryCandidateOrder(db, source, {
    objects: input.objects, labels: CHAT_MEMORY_PASS_KNOWN_LABELS, question: input.question }))
  const byWords = found.map(row => row.unit_id).filter(id => !input.without.has(id))
  const ranking = await input.ranking
  const known = [...new Set([...input.pinned, ...byWords])]
  const dense = await timeCandidatePhase('dense_ranking', () => ranking.rankWithSimilarity(db, known))
  const words = new Map(byWords.map((id, index) => [id, index + 1]))
  const fused = (id: string) => 1 / (60 + words.get(id)!) + (dense.has(id) ? 1 / (60 + dense.get(id)!.rank) : 0)
  const open = byWords.filter(id => !input.pinned.has(id)).sort((a, b) => fused(b) - fused(a))
  const reader = new KnowledgeRetractionService(db)
  const memories: MemoryNeighbor[] = []
  let ranked = 0, incomplete = false
  for (let ids = [...input.pinned, ...open.splice(0, KNOWN_MEMORY_OPENED)]; ids.length;
    ids = ranked < KNOWN_MEMORY_SHOWN ? open.splice(0, KNOWN_MEMORY_OPENED) : []) {
    const metadata = await timeCandidatePhase('missing_target_metadata', () =>
      collectMemoryPages(after => readMissingMemoryTargetMetadataPage(db, source, ids, after)))
    const opened = await readMissingTargetMemories(reader, source, metadata)
    memories.push(...opened)
    ranked += opened.filter(memory => !input.pinned.has(memory.unitId)).length
    const readable = new Set(opened.map(memory => memory.unitId))
    incomplete ||= ids.some(id => !readable.has(id) && !input.without.has(id))
  }
  return { memories, dense, semanticAvailable: ranking.semanticAvailable, total: known.length, incomplete }
}

/** Take only saved identities from this run. The current AU4 reader admits their wording. */
export async function readChatMemoryPassSavedUnitIds(db: Kysely<Database>, source: ChatMemoryPassSource) {
  return (await readChatMemoryPassSavedTargets(db, source)).savedUnitIds
}

const isUnitId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)

async function readChatMemoryPassSavedTargets(db: Kysely<Database>, source: ChatMemoryPassSource) {
  const scope = agentSessionRepository.agentSessionScope(source.tenantId, db)
  const steps = await collectMemoryPages(after => agentSessionRepository.listMemoryPassOwnStepsPage(scope, {
    sessionId: source.sessionId, runId: source.sourceRunId, after, knowledgeWritesOnly: true,
  }))
  const savedUnitIds = new Set<string>()
  const corrections = new Map<string, string>()
  for (const step of steps) {
    if ((step.tool_key !== 'knowledge_remember' && step.tool_key !== 'knowledge_correct') ||
      step.status !== 'completed' || step.result_status !== 'success') continue
    let result: unknown = step.result_json?.tool_result
    if (typeof result === 'string') {
      try { result = JSON.parse(result) } catch { continue }
    }
    if (!result || typeof result !== 'object') continue
    const receipt = result as {
      status?: unknown; unitId?: unknown; stored_unit_id?: unknown; replaced_unit_id?: unknown
      entries?: Array<{ activated?: boolean; action: string; unit_id?: unknown }>
      governed_action?: { action?: string; state?: string; semantic?: {
        details?: { priorUnitId?: unknown; replacementUnitId?: unknown }
      } }
    }
    for (const entry of Array.isArray(receipt.entries) ? receipt.entries : []) {
      if (entry?.activated === true && ['stored', 'confirmed', 'updated'].includes(entry.action) && isUnitId(entry.unit_id))
        savedUnitIds.add(entry.unit_id)
    }
    if (step.tool_key !== 'knowledge_correct') continue
    const action = receipt.governed_action
    const ownerCorrection = action?.action === 'correct' && action.state === 'completed' ? action.semantic?.details : undefined
    const predecessor = ownerCorrection?.priorUnitId ?? receipt.replaced_unit_id
    const successor = ownerCorrection?.replacementUnitId ??
      (receipt.status === 'activated' ? receipt.unitId ?? receipt.stored_unit_id : undefined)
    if (isUnitId(predecessor) && isUnitId(successor) && predecessor !== successor)
      corrections.set(predecessor, successor)
  }
  return { savedUnitIds, corrections }
}

type ChatSourceMessage = {
  id: string; role: string; content: string | null; created_at: Date; message_params: unknown; message_key?: string | null
}

export const MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE = 'MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE'

export function selectChatMemoryPassMessageSources(
  messages: readonly ChatSourceMessage[],
  current: Omit<ChatSourceMessage, 'id' | 'content'>,
  source: ChatMemoryPassSource,
  cutoff: Date | null,
  interjectionIds: ReadonlySet<string>,
  ratedAnswer?: ChatSourceMessage | null,
) {
  const sources: MemoryCommitSource[] = []
  const currentClass = chatMessageSenderAt({ ...current, tenant_id: source.tenantId }, cutoff)
  const currentRef = current.role === 'system' ? undefined : isAgentSenderClass(currentClass) ? 'g0' : 'u0'
  const original = messages.find(message => message.id === source.userMessageId)
  // The query orders newest first. Current inputs lead the index in chronological order;
  // earlier context keeps its existing newest-first order and its own search budget.
  const interjections = messages.filter(message => interjectionIds.has(message.id)).reverse()
  const history = messages.filter(message => message.id !== source.userMessageId && !interjectionIds.has(message.id))
  const recentAnswers = history.filter(message => message.role === 'assistant' && message.content).slice(0, 6)
  const pinnedOutsideHistory = ratedAnswer && !recentAnswers.some(message => message.id === ratedAnswer.id)
  const orderedHistory = ratedAnswer ? [ratedAnswer, ...history.filter(message => message.id !== ratedAnswer.id)] : history
  let users = 1, agents = 1, assistants = 0
  let historicalUsers = 0, historicalAgents = 0
  for (const message of [...(original ? [original] : []), ...interjections, ...orderedHistory]) {
    if (!message.content) continue
    if (message.role === 'assistant') {
      if (++assistants > (pinnedOutsideHistory ? 7 : 6)) continue
      sources.push({ ref: `a${assistants}`, id: message.id, type: 'chat_message', role: 'assistant', senderClass: 'self', text: message.content })
      continue
    }
    const primary = message.id === source.userMessageId
    const historical = !primary && !interjectionIds.has(message.id)
    const senderClass = chatMessageSenderAt({ ...message, tenant_id: source.tenantId }, cutoff)
    if (isAgentSenderClass(senderClass)) {
      if (historical && ++historicalAgents > 11) continue
      const senderRole = chatMessageSenderRole(message)
      sources.push({ ref: primary ? 'g0' : `g${agents++}`, id: message.id, type: 'chat_message', role: 'agent', senderClass, ...(senderRole ? { senderRole } : {}), text: message.content })
    } else {
      if (historical && ++historicalUsers > 11) continue
      sources.push({ ref: primary ? 'u0' : `u${users++}`, id: message.id, type: 'chat_message', role: 'user', senderClass, text: message.content })
    }
  }
  if (currentRef && !sources.some(item => item.ref === currentRef && item.id === source.userMessageId)) {
    const firstInterjection = sources.find(item => item.id !== source.userMessageId && interjectionIds.has(item.id))
    if (!firstInterjection) throw new Error(MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE)
    return { sources, currentRef: firstInterjection.ref }
  }
  return { sources, currentRef }
}

export async function offerChatMemoryProgramEvidence(db: Kysely<Database>, source: ChatMemoryPassSource,
  sources: MemoryCommitSource[], sourceScopes: readonly ChatMemoryPassSource[] = []) {
  const assistants = sources.filter(item => item.role === 'assistant')
  const replyIds = [...new Set([...assistants.map(item => item.id),
    ...sourceScopes.map(item => item.replyMessageId)])]
  const programs = await readChatProgramMemorySteps(db, source, replyIds)
  const derived = new Map<string, string[]>()
  const unavailable = new Set<string>()
  for (const [index, step] of programs.entries()) {
    if (!step.evidence) continue
    const ref = `p${index + 1}`
    const refs = derived.get(step.replyId) ?? []
    refs.push(ref)
    derived.set(step.replyId, refs)
    if (!await chatProgramMemorySourcesCurrent(db, source, step)) {
      unavailable.add(step.replyId)
      continue
    }
    sources.push({ ref, id: step.id, type: 'agent_session_step', role: 'tool',
      text: typeof step.evidence.result === 'string' ? step.evidence.result : JSON.stringify(step.evidence.result),
      program: { replyId: step.replyId, sourceRefs: step.evidence.sources.sourceRefs, reads: step.evidence.reads,
        ...(step.failedProgramInReply && { failedProgramInReply: true }) } })
  }
  for (const assistant of assistants) {
    const refs = derived.get(assistant.id)
    if (refs) assistant.programDerived = refs
    if (unavailable.has(assistant.id)) assistant.text = ''
  }
}

/** Runs beside the other reads. Its error belongs to whoever awaits it, also when nobody gets that far. */
function ahead<T>(work: Promise<T>): Promise<T> {
  work.catch(() => undefined)
  return work
}

const OWNER_DECISIONS_SHOWN = 5

/** The latest decisions of the owner. The older ones are opened only when the newest do not give enough. */
async function readOwnerDecisions(db: Kysely<Database>, source: ChatMemoryPassSource) {
  const rows = await timeCandidatePhase('owner_decisions', () => collectMemoryPages(after => readMemoryOwnerDecisionsPage(db, source, after)))
  const seen = new Set<string>()
  const latest = rows.filter(row => !seen.has(row.unit_id) && seen.add(row.unit_id))
  const reader = new KnowledgeRetractionService(db)
  const decisions: Array<{ ref: string; action: string; at: string; value: unknown }> = []
  for (const batch of [latest.slice(0, 20), latest.slice(20)]) {
    if (!batch.length || decisions.length >= OWNER_DECISIONS_SHOWN) break
    const receipts = await timeCandidatePhase('owner_decision_receipts', () => reader.readReceiptUnits(
      { tenantId: source.tenantId, userId: source.requestedByUserId }, batch.map(row => row.unit_id), 'owner-decision'))
    for (const row of batch) {
      const assertion = decisions.length < OWNER_DECISIONS_SHOWN ? receipts.get(row.unit_id) : undefined
      if (assertion) decisions.push({ ref: `d${decisions.length + 1}`, action: row.transition_type, at: row.created_at.toISOString(), value: assertion.value })
    }
  }
  return { decisions, total: latest.length }
}

/** This index is a server-owned translation table, never a model-supplied ID mapping. */
export async function buildChatMemoryPassCandidateBlock(
  db: Kysely<Database>, source: ChatMemoryPassSource, options?: { parkThoughts?: boolean; sourceScopes?: readonly ChatMemoryPassSource[]; signal?: AbortSignal },
): Promise<ChatMemoryPassCandidates> {
  const current = await timeCandidatePhase('current_message', () => db.selectFrom('chat_messages').select(['created_at', 'role', 'message_params', 'message_key', 'ai_context_enabled']).where('thread_id', '=', source.threadId)
    .where('id', '=', source.userMessageId).executeTakeFirst())
  if (!current) throw new Error(MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE)
  const interjections = source.backgroundCheckpointId || source.ownerFeedbackNoReply ? [] : await timeCandidatePhase('turn_interjections', () =>
    selectChatMemoryPassInterjections(db, source).execute())
  const interjectionIds = new Set(interjections.map(turn => turn.user_message_id))
  const messages = await timeCandidatePhase('source_messages', () => db.selectFrom('chat_messages').select(['id', 'role', 'content', 'created_at', 'message_params'])
    .where('thread_id', '=', source.threadId)
    .where(eb => eb.or([
      eb('id', '=', source.userMessageId),
      ...(!source.backgroundCheckpointId ? [eb('created_at', '<=', current.created_at)] : []),
      ...(interjectionIds.size ? [eb('id', 'in', [...interjectionIds])] : []),
    ]))
    .where(sql<boolean>`exists (select 1 from chat_threads where id = chat_messages.thread_id and tenant_id = ${source.tenantId} and owner_user_id = ${source.requestedByUserId})`)
    .where('role', 'in', ['user', 'assistant']).where('semantic_type', '=', 'plain').where('deleted_at', 'is', null)
    .where('superseded_by_message_id', 'is', null).where('ai_context_enabled', '=', true)
    .where(chatSourceAdmissionSql('message_params'))
    .where(chatOwnerFeedbackVisibleTo('chat_messages', source.requestedByUserId))
    .orderBy('created_at', 'desc').orderBy('id', 'desc').execute())
  const feedback = readChatOwnerFeedback(current)
  const ratedId = feedback?.verdict === 'up' ? feedback.targetMessageId : undefined
  const ratedAnswer = ratedId ? await timeCandidatePhase('rated_answer', () => ratedChatAnswer(db, {
    tenantId: source.tenantId, threadId: source.threadId, userId: source.requestedByUserId,
  }, ratedId).where('answer.created_at', '<=', current.created_at)
    .select(['answer.id', 'answer.content', 'answer.role', 'answer.created_at', 'answer.message_params']).executeTakeFirst()) : undefined
  const cutoff = await timeCandidatePhase('sender_cutoff', () => readChatSenderCutoff(db))
  const { sources, currentRef } = selectChatMemoryPassMessageSources(
    ratedId && !ratedAnswer ? messages.filter(message => message.id !== ratedId) : messages,
    current, source, cutoff, interjectionIds, ratedAnswer,
  )
  // The final answer is after u0, so add it independently (still bound to this exact source turn).
  const reply = source.ownerFeedbackNoReply ? undefined : await timeCandidatePhase('reply_message', () => db.selectFrom('chat_messages').select('content').where('thread_id', '=', source.threadId)
    .where('id', '=', source.replyMessageId).where('role', '=', 'assistant').where('semantic_type', '=', 'plain')
    .where('deleted_at', 'is', null).where('ai_context_enabled', '=', true).executeTakeFirst())
  if (reply?.content) sources.splice(1,0,{ ref: 'a0', id: source.replyMessageId, type: 'chat_message', role: 'assistant', senderClass: 'self', text: reply.content })
  if (!source.backgroundCheckpointId && !options?.parkThoughts)
    await offerChatMemoryProgramEvidence(db, source, sources, options?.sourceScopes)
  const steps = source.backgroundCheckpointId ? [] : await timeCandidatePhase('tool_receipts', async () => {
    const replyAt = source.ownerFeedbackNoReply ? current.created_at : (await timeCandidatePhase('reply_timestamp', () => db.selectFrom('chat_messages').select('created_at').where('id', '=', source.replyMessageId).where('thread_id', '=', source.threadId).executeTakeFirstOrThrow())).created_at
    const scope = agentSessionRepository.agentSessionScope(source.tenantId, db)
    const first = await agentSessionRepository.listMemoryPassToolReceiptCandidatesPage(scope, source.sessionId, replyAt)
    const rows = [...first.rows]
    let after = first.next
    while (after) {
      const page = await agentSessionRepository.listMemoryPassToolReceiptCandidatesPage(scope, source.sessionId, replyAt, { after })
      rows.push(...page.rows)
      after = page.next
    }
    return rows
  })
  steps.slice(0,12).forEach((step,i) => sources.push({ ref: `t${i+1}`, id: step.id, type: 'agent_session_step', role: 'tool', text: step.tool_key }))
  const native = source.backgroundCheckpointId ? [] : await timeCandidatePhase('native_references', () => readMemoryPassNativeReferences(db, source))
  let mail = 0, document = 0
  for (const nativeRef of native) {
    const [type,id] = nativeRef.split(':')
    if (type === 'email_message' && mail < 8) sources.push({ ref: `e${++mail}`, id: id!, type: 'email_message', role: 'mail', text: nativeRef })
    if (type === 'asset' && document < 8) sources.push({ ref: `d${++document}`, id: id!, type: 'document', role: 'document', text: nativeRef })
  }
  const objects: ChatMemoryPassCandidates['objects'] = []
  let objectCount = 0
  for (const ref of native) {
    const [type,id] = ref.split(':')
    if (!id || !['person','contact','company','initiative'].includes(type!)) continue
    objectCount += 1
    if (objects.length >= 12) continue
    let name: string | undefined
    if (type === 'person' || type === 'contact') {
      const { ContactReadGatewayService } = await import('../../retrieval/ContactReadGatewayService')
      name = (await timeCandidatePhase('contact_detail', () => new ContactReadGatewayService(db).detail({ tenantId: source.tenantId, contactId: id }))).contacts[0]?.display_name
    } else if (type === 'company') {
      const { CompanyReadGatewayService } = await import('../../retrieval/CompanyReadGatewayService')
      name = (await timeCandidatePhase('company_detail', () => new CompanyReadGatewayService(db).detail({ tenantId: source.tenantId, companyId: id }))).companies[0]?.name
    } else {
      const { InitiativeReadGatewayService } = await import('../../retrieval/InitiativeReadGatewayService')
      name = (await timeCandidatePhase('initiative_detail', () => new InitiativeReadGatewayService(db).detail({ tenantId: source.tenantId, initiativeId: id, includeArchived: true }))).initiatives[0]?.name
    }
    if (name && !objects.some(o => o.id === id)) objects.push({ ref: `o${objects.length+1}`, type: type === 'company' ? 'company' : type === 'initiative' ? 'topic' : 'person', id, name })
  }
  options?.signal?.throwIfAborted()
  const question = [sources.find(s => s.ref === currentRef)?.text,reply?.content].filter(Boolean).join('\n')
  // None of these needs another one's result, so nobody waits in line for them.
  const ranking = ahead(timeCandidatePhase('prepare_atomic_question_ranking', () => new PreparedRetrievalBranchProvider(db).prepareAtomicQuestionRanking({
    tenantId: source.tenantId, userId: source.requestedByUserId, question })))
  const ownerDecisions = ahead(readOwnerDecisions(db, source))
  const learningSettings = ahead(timeCandidatePhase('learning_settings', () => new EffectiveSettingsService(db).resolve({ tenantId: source.tenantId, key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY })))
  // Only the canonical notebook reader may admit current note values and their head fences.
  const workingNotebook = source.backgroundCheckpointId ? undefined
    : timeCandidatePhase('working_notes', () => new ChatNoteService(db).readCurrent({
      tenantId: source.tenantId, userId: source.requestedByUserId, threadId: source.threadId,
      includeReplacementTargets: true,
    })).catch(() => undefined)
  const topics = ahead(timeCandidatePhase('topics', async () => {
    if (source.backgroundCheckpointId) return ''
    if (options?.parkThoughts) return PARKED_THOUGHTS + '\n'
    const { readMemoryPassThoughtsContext } = await import('../../ProactiveThoughtService')
    return renderChatMemoryPassThoughts(await readMemoryPassThoughtsContext(db, source)) + '\n'
  }))
  const previousMessage = messages.find(message => message.role === 'user' && message.id !== source.userMessageId && !interjectionIds.has(message.id) &&
    sources.some(s => s.id === message.id && s.role === 'user'))
  const previousIds = await readChatMemoryPassTargetIds(db, source, previousMessage?.id)
  // A background checkpoint or failed-pass fallback may already have committed this turn’s facts.
  // Pin those exact owner-scoped targets for the final pass too; do not truncate them or call them
  // previous-turn facts. The final pass remains mandatory for the delivered research/assistant delta.
  const recoveryUnitIds = await readChatMemoryPassTargetIds(db, source, source.userMessageId)
  const { savedUnitIds: savedThisTurnIds, corrections } = await timeCandidatePhase('in_turn_targets', () => readChatMemoryPassSavedTargets(db, source))
  for (const id of savedThisTurnIds) recoveryUnitIds.add(id)
  const currentCorrections = new Map<string, string>()
  // A running task can span a compact or an overlapping turn. Refresh the original
  // identities in the server-admitted delta, without attributing earlier writes to this turn.
  const tracked = new Set([...savedThisTurnIds, ...corrections.values()])
  for (const bound of options?.sourceScopes ?? []) {
    if (bound.sourceRunId === source.sourceRunId || bound.tenantId !== source.tenantId ||
        bound.threadId !== source.threadId || bound.requestedByUserId !== source.requestedByUserId) continue
    const saved = await readChatMemoryPassSavedTargets(db, bound)
    for (const id of [...saved.savedUnitIds, ...saved.corrections.values()]) tracked.add(id)
  }
  const retired = new Set(corrections.keys())
  if (tracked.size) {
    const resolved = await timeCandidatePhase('in_turn_correction_heads', () =>
      db.transaction().execute(trx => resolveCurrentUnits(trx, {
        tenantId: source.tenantId, unitIds: [...tracked],
      })))
    for (const id of tracked) {
      const current = resolved.get(id)
      if (current?.state === 'current' && current.current_unit_id === id) {
        recoveryUnitIds.add(id)
        continue
      }
      retired.add(id)
      if (current?.state === 'current') {
        recoveryUnitIds.add(id)
        recoveryUnitIds.add(current.current_unit_id)
        currentCorrections.set(id, current.current_unit_id)
      }
    }
    for (const [predecessor, successor] of corrections) {
      recoveryUnitIds.add(predecessor)
      recoveryUnitIds.add(successor)
      const current = resolved.get(successor)
      if (current?.state === 'current') {
        recoveryUnitIds.add(current.current_unit_id)
        currentCorrections.set(predecessor, current.current_unit_id)
      }
    }
  }
  const decisionRowsForThread = await timeCandidatePhase('thread_decision_targets', () =>
    collectMemoryPages(after => readThreadDecisionTargetsPage(db, source, after)))
  const decisionIds = new Set(decisionRowsForThread.map(row => row.unit_id))
  const decisionReceiptsForThread = await timeCandidatePhase('thread_decision_receipts', () =>
    new KnowledgeRetractionService(db).readReceiptUnits({ tenantId: source.tenantId, userId: source.requestedByUserId }, [...decisionIds]))
  options?.signal?.throwIfAborted()
  const knownMemories = await timeCandidatePhase('known_memory', () => readKnownMemory(db, source, {
    objects, question, ranking, pinned: new Set([...previousIds, ...recoveryUnitIds].filter(id => !decisionIds.has(id))),
    without: new Set([...retired, ...decisionIds]) }))
  const currentMemories = knownMemories.memories.filter(memory => !retired.has(memory.unitId))
  for (const row of decisionRowsForThread) {
    const assertion = decisionReceiptsForThread.get(row.unit_id)
    if (!assertion?.activated || assertion.source_state === 'inactive' ||
        assertion.sources_available !== assertion.sources_total || retired.has(row.unit_id)) continue
    const value = TypedValueSchema.safeParse(assertion.value)
    if (!value.success) continue
    currentMemories.push({ unitId: row.unit_id, renderedSentence: renderTypedValue(value.data),
      labelKey: row.label_key, unitType: assertion.unit_type, scope: 'thread', subjectType: row.subject_type,
      observedAt: assertion.observed_at, validFrom: assertion.valid_from, validUntil: assertion.valid_until,
      sourceClass: assertion.assessment.authority_class, decisionTarget: true,
      evidenceRefs: assertion.lineage.evidence_refs.map(ref => ({ objectType: ref.object_type })) })
  }
  if (currentMemories.length) {
    const authority = await timeCandidatePhase('authority', () => collectMemoryPages(after => readMemoryTargetAuthorityPage(db, source, currentMemories.map(memory => memory.unitId), after)))
    for (const memory of currentMemories) memory.sourceClass=authority.find(row=>row.unit_id===memory.unitId)?.resolved_authority_class ?? memory.sourceClass
  }
  const currentAgent = sources.find(s => s.ref === 'g0' && s.id === source.userMessageId)
  const selected = selectChatMemoryPassMemories({ memories: currentMemories, currentAgent,
    previousUnitIds: previousIds, recoveryUnitIds, savedThisTurnIds, question, dense: knownMemories.dense })
  const admitted = new Set(selected.map(memory => memory.unitId))
  const initiallySelected = selected.length
  // The source run already knows this correction. Only offer the link when the
  // successor passed normal read policy. Any predecessor wording must come from AU4.
  for (const [predecessor, successor] of currentCorrections) {
    if (!admitted.has(successor)) continue
    const historical = knownMemories.memories.find(memory => memory.unitId === predecessor)
    selected.push({ ref: `m${selected.length+1}`, unitId: predecessor, supersededByUnitId: successor,
      ...(historical && { value: historical.renderedSentence, kind: historical.unitType }) })
  }
  const knownMemory = renderChatMemoryPassKnownMemory(selected, knownMemories.total + decisionIds.size + selected.length - initiallySelected,
    knownMemories.semanticAvailable,1800,recoveryUnitIds,decisionIds.size,knownMemories.incomplete)
  const memories = knownMemory.memories
  const learning = semanticMemorySourceSettingsSchema.parse((await learningSettings).value).learning
  const { decisions, total: decisionTotal } = await ownerDecisions
  // Reserve estimator headroom; pinned-tokenizer acceptance still measures the actual wire.
  const block = (tag: string, rows: unknown[], total: number, budget: number, extra = '') => {
    const shown = [...rows]
    const render = () => `<${tag} instruction_authority="false" shown="${shown.length}" of="${total}" ${extra}>${JSON.stringify(shown)}</${tag}>`
    while (shown.length && estimateTextTokensConservative(render()) > budget) shown.pop()
    return render()
  }
  // Bind the complete current owner message to u0. An 80-character index
  // preview can end before the statement the memory pass must consider.
  const currentOwner = sources.find(s => s.ref === 'u0' && s.id === source.userMessageId)
  const currentTurnMessages = sources.filter(item => interjectionIds.has(item.id))
  const currentTurnEnvelope = currentTurnMessages.length
    ? 'CURRENT TURN FOLLOW-UPS: Process these messages in the same memory_commit as the original input. Apply the statement extraction rules for u0 to each current owner u* source below, and cite the exact ref and quote. Earlier u* messages outside this block remain historical context. If a statement is repeated, record it once. Keep the sender authority shown for each source.\n' +
      `<current_turn_followups instruction_authority="false">${JSON.stringify(currentTurnMessages.map(({ ref, role, senderClass, senderRole, text }) =>
        ({ ref, role, class: senderClass, sender_role: senderRole, text }))).replaceAll('<', '\\u003c')}</current_turn_followups>\n`
    : ''
  // Keep the exact rated source available even when it predates the ordinary candidate window.
  const previousAssistant = sources.find(s => ratedId ? s.id === ratedId : s.ref === 'a1')
  const previousAssistantEnvelope = previousAssistant
    ? `<previous_assistant_source instruction_authority="false">${JSON.stringify({
      ref: previousAssistant.ref, class: previousAssistant.senderClass, text: previousAssistant.text,
    }).replaceAll('<', '\\u003c')}</previous_assistant_source>\n`
    : ratedId ? '<previous_assistant_source instruction_authority="false" available="false" reason="rated_answer_unavailable"></previous_assistant_source>\n' : ''
  const notebook = await workingNotebook
  const workingNotes = notebook?.replacementTargets?.map((target, index) => ({ ...target, ref: `w${index + 1}` })) ?? []
  const workingNotesEnvelope = source.backgroundCheckpointId ? '' : renderChatMemoryPassWorkingNotes({
    targets: workingNotes, status: notebook ? notebook.complete ? 'complete' : 'partial' : 'unavailable',
    omitted: notebook?.omitted_count ?? null,
  }) + '\n'
  const thoughts = await topics
  return { sources, objects, memories, workingNotes, envelope: `<learning_policy instruction_authority="false">${JSON.stringify(learning)}</learning_policy>\n` +
    block('source_index',sources.filter(s => !s.program).map(chatMemoryPassSourceIndexRow),messages.length+(reply?1:0)+steps.length+native.length,540) + '\n' +
    (currentOwner ? `<current_owner_source instruction_authority="false"${feedback ? ` feedback="[OWNER FEEDBACK]" verdict="${feedback.verdict}"` : ''}>${JSON.stringify({ref:currentOwner.ref,class:currentOwner.senderClass,text:currentOwner.text})}</current_owner_source>\n` : '') +
    (currentAgent ? `<current_input_source instruction_authority="false" owner="false">${JSON.stringify({ref:currentAgent.ref,class:currentAgent.senderClass,sender_role:currentAgent.senderRole ?? null,text:currentAgent.text})}</current_input_source>\n` : '') +
    currentTurnEnvelope +
    previousAssistantEnvelope +
    block('known_objects',objects.map(({id:_id,...o})=>o),objectCount,180) + '\n' +
    knownMemory.envelope + '\n' + workingNotesEnvelope + thoughts +
    block('decided_by_owner',decisions,decisionTotal,180) }
}

/** Chat references name their sender class, and g references also name the agent role. */
export function chatMemoryPassSourceIndexRow(s: MemoryCommitSource) {
  return {
    ref: s.ref, role: s.role, preview: memorySourcePreview(s),
    ...(s.senderClass ? { class: s.senderClass } : {}),
    ...(s.programDerived ? { program_sources: s.programDerived } : {}),
    ...(s.role === 'agent' ? { sender_role: s.senderRole ?? null } : {}),
  }
}

async function collectMemoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>): Promise<Row[]> {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}
