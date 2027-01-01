// Bind evidence on one read-only snapshot. Complete any Proactive admission after it closes.
// FirstInput owns rendering. The broker and live dispatcher retain all authorization and lease checks.
// Earlier exchanges use readChatContinuity with a verified cursor on the same permitted source.
import { otherContactRef } from '../session/recordHandles'
import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../../config/database-query-access'
import { leaveConnectionWithPlan, onConnectionWithPlan } from '../../../config/tenant-context-pool'
import { DISCLOSURE_PLAN } from '../../../db/operations/chatDisclosureRows'
import { databaseHasFreeCapacity } from '../../../config/database-runtime'
import { readChatSource, type ChatSourceKey } from '../../../db/operations/chatSource'
import { readChatInstructions } from '../../../db/operations/chatInstructions'
import type { BesideSnapshot } from '../../../db/operations/chatMemoryInstructions'
import { readChatContinuity } from '../../../db/operations/chatContinuity'
import { getDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { isRegisteredReadSnapshot, readBesideSnapshot, withRegisteredReadSnapshot } from '../../../services/atomic-units/snapshotReadOnce'
import { renderSharedSaraVoicePrefix, CHAT_RUNTIME_CONTRACT } from '../sharedVoice'
import { timeStepAwait } from '../runtime/stepTimings'
import { collectHistoryProof } from './previousMarks'
import { previousEvidence, priorRows, withSelectedEvidence, type HistoryProof } from './previousEvidence'
import { linkedRecords, signLinks } from './answerLinks'
import { chatRecordsMarkdown, readChatRecords, type ChatRecords } from './chatRecords'
import { prepareFirstInput } from './firstInput'
import { readSinceAnswerMarkdown } from './sinceAnswer'
import { bindDisclosure, rememberDisclosure } from './disclosure'
import { chatHistory, readChatHistoryParts } from './chatHistory'
import type { HeldHistory } from '../../../db/operations/chatHistory'
import { readRatedChatFeedbackContext, readChatOwnerFeedback } from '../../../services/chat/ChatOwnerFeedbackSource'
import { readCurrentToolScope, readCurrentTools } from './currentTools'
import { loadChatCapabilities } from '../sources/chat/capabilities'
import { proactivePrompt } from '../../../services/ProactivePolicy'

export async function loadCurrentChatInput(db: Kysely<Database>, key: ChatSourceKey, pinnedOwnerPrefix?: string,
  knownRevision?: string, assigned: readonly string[] = [], held?: HeldHistory) {
  const binding = Object.freeze({ ...key })
  const permissions = () => timeStepAwait('start.permissions', () => loadChatCapabilities(db, key.tenantId))
  // Neither read uses the other's result. A borrowed transaction has one connection and keeps the order.
  const [capabilities, snapshot] = db.isTransaction
    ? [await permissions(), await readCurrentInput(db, binding, assigned, knownRevision, undefined, held)] as const
    // The versions of the sources are read twice: by the comparison beside this transaction, and last by the transaction
    // itself. Both take a connection that has the plan, and everything else of the start leaves such a connection free.
    : await leaveConnectionWithPlan(DISCLOSURE_PLAN, () => Promise.all([permissions(), onConnectionWithPlan(DISCLOSURE_PLAN, undefined,
        () => executeReadOnlyDatabaseTransaction(db, trx => leaveConnectionWithPlan(DISCLOSURE_PLAN, () =>
          withRegisteredReadSnapshot(trx, () => readCurrentInput(trx, binding, assigned, knownRevision,
            read => readBesideSnapshot(db, trx, read, () => databaseHasFreeCapacity(db)), held))), 'repeatable read'))]))
  const { source, instructions, toolScope } = snapshot
  const tools = await timeStepAwait('start.tools', () => readCurrentTools(db, source, capabilities, toolScope))
  const history = !!source.feedback || !tools.onboarding && !tools.proactive && tools.toolNames.includes('workspace_read')
  const selection = history ? snapshot.selection : null
  const previous = history ? withSelectedEvidence(snapshot.previous, selection?.evidence, selection?.answer.id) : null
  const exchange = previous?.withholdAnswer && snapshot.exchange
    ? { ...snapshot.exchange, status: 'incomplete' as const, answer: null } : snapshot.exchange
  const chat = snapshot.parts
  const covered = (id?: string) => !!id && (!!chat?.views?.turns.get(id)?.sent ||
    chat?.originals?.some(row => row.messageId === id && row.kind === 'tool_result') === true)
  const shownRefs = new Set(chat?.originals?.flatMap(row => row.closed ? [] : row.sourceRefs))
  // A stored step of that exchange can be withheld, or be a write. What a number of the answer
  // stands for is in the history only when an open result there names it.
  const inHistory = (id?: string) => !!id && (shownRefs.has(id) || shownRefs.has(otherContactRef(id)))
  const previousInHistory = !!chat && (previous?.sources.length
    ? previous.sources.every(({ entity_id: id }) => inHistory(id)) : covered(exchange?.request?.id)) &&
    (!selection || selection.answer.id === exchange?.answer?.id || covered(snapshot.selectedRequest))
  const ownerPrefix = pinnedOwnerPrefix ?? (tools.proactive ? proactivePrompt(tools.proactive) : instructions.ownerRules)
  const renderInput = (sinceAnswer: string, chatRecords = snapshot.records?.markdown) => prepareFirstInput(source, {
    companion: !tools.proactive && !tools.onboarding ? source.companion : null,
    key: instructions.key,
    ownerRules: renderSharedSaraVoicePrefix(ownerPrefix),
    safetyAndEvidence: [CHAT_RUNTIME_CONTRACT, tools.safetyAndEvidence].join('\n'),
    responsePreferences: instructions.responsePreferences,
    memoryEvidence: instructions.memoryEvidence,
    continuity: exchange && JSON.stringify(exchange),
    chatInContext: Boolean(chat),
    // Beside the conversation only what is missing there is said again. A selected older answer keeps its own mapping.
    previousEvidence: previousInHistory ? undefined : chat && previous && previous === snapshot.previous ? previous.without(inHistory) : previous?.markdown,
    answerWithheld: snapshot.exchange?.answer && previous?.withholdAnswer ? previous.reason : undefined,
    selectedWithheld: history ? snapshot.selectedWithheld : undefined,
    selectedAnswer: selection?.answer,
    selectedInHistory: Boolean(snapshot.mark),
    answerPosition: chat && chat.rows.filter(row => row.role === 'assistant').findIndex(row => row.id === snapshot.mark) + 1,
    profileBeforeHistory: Boolean(chat?.rows.length),
    sinceAnswer,
    ratedRun: snapshot.ratedRun,
    answerSourceDeleted: previous?.sourceDeleted,
    selectedSourceDeleted: selection?.evidence.sourceDeleted,
    chatRecords,
    recordSigns: snapshot.records?.refs,
    toolNames: tools.toolNames,
  })
  const input = renderInput(snapshot.since)
  const quoted = snapshot.since.includes('## Since your last answer')
  const titles = snapshot.records?.refresh
  const refreshNotices = quoted || titles ? async () => {
    const sinceRead = () => quoted ? readSinceAnswerMarkdown(db, key, true) : snapshot.since
    const titleRead = () => titles?.(db, key) ?? snapshot.records?.markdown
    const [since, records] = db.isTransaction ? [await sinceRead(), await titleRead()] : await Promise.all([sinceRead(), titleRead()])
    return since === snapshot.since && records === snapshot.records?.markdown ? input : renderInput(since, records)
  } : undefined
  const historyView = chat && chatHistory(chat, snapshot.closed, signLinks(snapshot.records?.refs ?? []), snapshot.mark,
    tools.onboarding && !source.feedback ? '' : input.profile)
  // Ignore only the global epoch counter, never any evidence, content or scope field.
  const evidence = JSON.parse(instructions.memoryEvidence)
  delete evidence.revision
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  // Everything except what this turn itself may change: the owner's rules and preferences, and the results
  // of the previous answer. Those results carry their own check, which every disclosure runs.
  const bindingDigest = digest([source, tools.surface, tools.wireNames, tools.proactive?.hash, tools.onboarding, snapshot.records?.refs])
  const contextDigest = digest([bindingDigest, snapshot.exchange, selection?.answer])
  const comparisonDigest = digest([contextDigest, historyView?.open, historyView?.refused, snapshot.records?.markdown, exchange, previous?.sources, previous?.markdown,
    instructions.responsePreferences, evidence])
  const applied = JSON.parse(instructions.responsePreferences)
  const rules: ReadonlyMap<string, string> = new Map([...applied.preferences, ...applied.weekly_priorities.items, ...evidence.rules]
    .map((rule: { unit_id: string }) => [rule.unit_id, JSON.stringify(rule)]))
  const prepared = Object.freeze({
    input, previousInHistory, history: historyView, refreshNotices, comparisonDigest, contextDigest, bindingDigest, rules, exchange, previous, selection, records: snapshot.records, sinceNamed: snapshot.sinceNamed as ReadonlySet<string>, precedingAnswerId: snapshot.exchange?.answer?.id, ownerPrefix, source, chat_capabilities: capabilities,
    authorizedTools: tools.authorizedTools, gatedTools: tools.gatedTools, availableTools: tools.toolNames,
    onboarding: tools.onboarding, proactive_snapshot: tools.proactive, chat_tool_surface: tools.surface,
    wireTools: tools.wireTools,
    memoryRevision: instructions.memoryRevision,
    receipt: Object.freeze({
      ownerPromptStatus: instructions.ownerPromptStatus, ownerPrompts: instructions.ownerPrompts,
      preferenceStatus: instructions.preferenceStatus, preferenceCount: instructions.preferenceCount,
      priorityCount: instructions.priorityCount, constraintStatus: instructions.constraintStatus,
      ruleCount: instructions.ruleCount, continuity: exchange?.status ?? 'new_thread',
      earlierTurnsUnread: exchange?.earlierTurnsUnread ?? false,
      priorResults: previous?.sources.length ?? 0, priorOmitted: previous?.omitted ?? 0,
      surface: tools.surface, wireNames: tools.wireNames,
      currentGrantStatus: tools.currentGrantStatus, executionAuthorized: tools.executionAuthorized,
    }),
  })
  if (!db.isTransaction && snapshot.check) rememberDisclosure(prepared, db, snapshot.check)
  return prepared
}

async function readCurrentInput(db: Kysely<Database>, key: ChatSourceKey, assigned: readonly string[], knownRevision?: string, beside?: BesideSnapshot, held?: HeldHistory) {
  const actor = getDatabaseTenantContext()
  if (!isRegisteredReadSnapshot(db) || !actor?.userId || actor.isPlatformAdmin ||
      actor.userId !== key.actorId || actor.tenantId !== key.tenantId) {
    throw new Error('CHAT_START_AUTHORITY_UNAVAILABLE')
  }
  const source = await timeStepAwait('start.source', () => readChatSource(db, key))
  const continuity = (reader: Kysely<Database>) => timeStepAwait('start.continuity', () => readChatContinuity(reader, source))
  const priorTurn = source.hasEarlierMessages ? await beside?.(continuity) : undefined
  const toolScope = await timeStepAwait('start.tool_scope', () => readCurrentToolScope(db, source))
    .catch(async error => { await priorTurn?.take().catch(() => undefined); throw error })
  const sinceNamed = new Set<string>()
  const listed = source.hasEarlierMessages && !toolScope.onboarding && !toolScope.proactive
  const notices = (reader: Kysely<Database>) => timeStepAwait('start.since_answer', () => readSinceAnswerMarkdown(reader, key, true, sinceNamed))
  // Start history before the previous answer. The latter can use the completed traversal for its quotes.
  const readHistory = (reader: Kysely<Database>) => collectHistoryProof(() => readChatHistoryParts(reader, key, beside, held,
    !!source.selectedAnswerId || !!source.feedback))
  // Each part goes to the free connection that has the plan of its largest statement. Over the turns its others are there too.
  const reading = toolScope.proactive ? undefined : await onConnectionWithPlan('chat_history_receipts_v1', undefined, () => beside?.(readHistory))
  const history = async () => (await reading?.take())?.value ?? await readHistory(db)
  // The thread is bound. Its history does not have to wait for the preceding answer.
  const read = await priorTurn?.take().catch(async error => {
    await reading?.take().catch(() => undefined)
    throw error
  })
  const exchange = read ? read.value : await continuity(db).catch(async error => {
    await reading?.take().catch(() => undefined)
    throw error
  })
  const answerId = exchange?.status === 'available' ? exchange.answer?.id : undefined
  const needPrevious = answerId && (source.feedback && answerId === source.selectedAnswerId || !toolScope.onboarding && !toolScope.proactive)
  // Only a sibling can wait for another connection here. A serial start reads the history first.
  let proof: HistoryProof | undefined
  const prior = (reader: Kysely<Database>) => timeStepAwait('start.previous_results',
    () => previousEvidence(reader, key, answerId!, source.selectedAnswerId === answerId ? 'history' : 'changes',
      async () => proof ?? (await reading?.take())?.value.proof))
  const pending = listed ? await beside?.(reader => readChatRecords(reader, key)) : undefined
  const checking = needPrevious && reading ? await onConnectionWithPlan('chat_answer_receipts_v1', undefined, () => beside?.(prior)) : undefined
  const timing = listed ? await beside?.(notices) : undefined
  let since = '', ratedRun: Awaited<ReturnType<typeof readRatedRun>> = undefined
  let parts: Awaited<ReturnType<typeof readChatHistoryParts>> | undefined
  let stored: Awaited<ReturnType<typeof readChatRecords>> | null
  let selectedWithheld: string | undefined, selectedRequest: string | undefined
  let selection: { answer: NonNullable<NonNullable<typeof exchange>['answer']>; evidence: NonNullable<Awaited<ReturnType<typeof previousEvidence>>> } | null = null
  let instructions: Awaited<ReturnType<typeof readChatInstructions>>, previous: Awaited<ReturnType<typeof previousEvidence>> | null
  try {
    instructions = await timeStepAwait('start.instructions', () => readChatInstructions(db, key, beside, knownRevision))
    if (source.feedback?.verdict === 'down') ratedRun = await timeStepAwait('start.rated_run', () => readRatedRun(db, key))
    if (!toolScope.proactive) {
      const checked = await timeStepAwait('start.chat_history', history)
      parts = checked.value
      proof = checked.proof
    }
    previous = needPrevious ? (await checking?.take())?.value ?? await prior(db) : null
    if (listed) since = (await timing?.take())?.value ?? await notices(db)
    stored = listed ? await timeStepAwait('start.chat_records',
      async () => (await pending?.take())?.value ?? await readChatRecords(db, key)) : null
    // The immediate answer is already present. A different selection uses the very same owner,
    // session, request and source checks, with an exact answer key instead of a time guess.
    const selected = source.selectedAnswerId
    if (selected && (source.feedback || !toolScope.onboarding && !toolScope.proactive)) {
      const target = selected === answerId ? exchange : await readChatContinuity(db, source, key.turnId, selected)
      if (target?.answer?.id === selected && target.status === 'available') {
        selectedRequest = target.request?.id
        const evidence = selected === answerId ? previous : await previousEvidence(db, key, selected, 'history', async () => proof)
        if (evidence?.withholdAnswer) selectedWithheld = evidence.reason
        if (evidence && !evidence.withholdAnswer) selection = { answer: target.answer, evidence }
      }
    }
  } catch (error) {
    // The shared snapshot belongs to this transaction. Leave no reader behind when it ends.
    await checking?.take().catch(() => undefined)
    await timing?.take().catch(() => undefined)
    await pending?.take().catch(() => undefined)
    await reading?.take().catch(() => undefined)
    throw error
  }
  // A Proactive wake keeps its own short start. Every other chat stands in the context as a whole.
  // The own checks of the preceding and the selected answer can close them in addition. They open nothing.
  const closed = new Set<string>()
  if (previous?.withholdAnswer && exchange?.answer?.id) closed.add(exchange.answer.id)
  if (selectedWithheld && source.selectedAnswerId) closed.add(source.selectedAnswerId)
  const refused = new Set(parts?.refused)
  const shown = parts?.rows.filter(row => row.role === 'assistant' && row.open && !closed.has(row.id) &&
    !refused.has('chat_message:' + row.id)).map(row => row.content) ?? []
  // During a turn a withdrawn title leaves its slot vacant. Never give its sign to another record on a rule refresh.
  const currentLinks = linkedRecords([...shown, previous?.withholdAnswer ? undefined : exchange?.answer?.text, selection?.answer.text])
  const linked = [...new Set([...assigned, ...parts?.signs?.at(-1)?.records ?? [], ...parts?.sent?.records ?? [], ...currentLinks])]
  const elsewhere = new Set([...(previous?.sources.flatMap(item => item.entity_id ?? []) ?? []),
    ...parts?.originals?.flatMap(row => row.closed ? [] : row.sourceRefs) ?? []])
  const records: ChatRecords | null = stored ? { ...chatRecordsMarkdown(stored.receipts, stored.named, stored.nameable, elsewhere, linked),
    authorized: [...new Set([...currentLinks, ...stored.nameable.keys()])] }
    : linked.length ? { markdown: '', refs: linked, authorized: currentLinks } : null
  // The signs in the answers follow the order of the records. In another order they are written again.
  if (parts?.sent && parts.sent.records.some((ref, at) => records?.refs[at] !== ref)) {
    const again = await collectHistoryProof(() => readChatHistoryParts(db, key, undefined, held, true))
    parts = again.value
    proof = again.proof
  }
  // Some rated reports have no plain message in the transcript. Those still need their single quotation.
  const selected = selection?.answer.id
  const mark = selected && selected !== exchange?.answer?.id && parts?.rows.some(row => row.id === selected)
    ? selected : undefined
  const check = beside && parts
    ? await historyDisclosure(db, key, instructions.memoryRevision, source, parts, proof, previous, records, sinceNamed) : undefined
  return { check, source, exchange, selectedRequest, instructions, toolScope, previous, selection, selectedWithheld, records, since, sinceNamed, ratedRun, parts, closed, mark, proof }
}

/** For a thumbs down: the models and tools of the rated run, by the same checks as everywhere. */
async function readRatedRun(db: Kysely<Database>, key: ChatSourceKey) {
  const message = await db.selectFrom('chat_messages').select(['role', 'message_key', 'message_params', 'ai_context_enabled'])
    .where('id', '=', key.messageId).where('thread_id', '=', key.threadId).executeTakeFirst()
  const feedback = readChatOwnerFeedback(message)
  const rated = feedback && await readRatedChatFeedbackContext(db, { tenantId: key.tenantId, threadId: key.threadId, userId: key.actorId },
    feedback, { id: key.messageId, turnId: key.turnId })
  return rated && 'models' in rated ? { models: rated.models, tools: rated.tools } : undefined
}

/** A changed conversation needs a new proof of its own rows, not a second
 * assembly of instructions, tool grants and the broker catalogue. Bind the
 * earlier observations and the history the reader checked on one snapshot. */
export async function refreshChatDisclosure(db: Kysely<Database>, key: ChatSourceKey,
  prepared: Awaited<ReturnType<typeof loadCurrentChatInput>>,
  verify: (tx: Kysely<Database>, proof?: HistoryProof) => Promise<void>) {
  return executeReadOnlyDatabaseTransaction(db, tx => withRegisteredReadSnapshot(tx, async () => {
    const source = await readChatSource(tx, key)
    if (JSON.stringify(source) !== JSON.stringify(prepared.source)) throw new Error('CHAT_START_MESSAGE_CHANGED')
    const exchange = await readChatContinuity(tx, source)
    const { value: parts, proof } = await collectHistoryProof(() => readChatHistoryParts(tx, key, undefined, prepared.history?.parts.held, true))
    // The caller names a changed message or exchange first, then a refused source. Nothing is bound to a refusal.
    const refused: unknown = await verify(tx, proof).then(() => undefined, (error: unknown) => error)
    const history = chatHistory(parts)
    const next = { source, exchange, history, refused }
    if (refused) return next
    const check = await historyDisclosure(tx, key, prepared.memoryRevision, source, parts, proof, prepared.previous, prepared.records, prepared.sinceNamed)
    if (check) rememberDisclosure(next, db, check)
    return next
  }), 'repeatable read')
}

function historyDisclosure(db: Kysely<Database>, key: ChatSourceKey, revision: string | null | undefined,
  source: Awaited<ReturnType<typeof readChatSource>>, parts: Awaited<ReturnType<typeof readChatHistoryParts>>,
  proof: HistoryProof | undefined, previous: object | null, records: ChatRecords | null, sinceNamed: ReadonlySet<string>) {
  if (parts.rows.some(row => row.copied) || !source.view || source.feedback || source.selectedAnswerId || !revision) return
  return bindDisclosure(db, key, revision, source.view, proof, priorRows(previous), [...records?.displayed ?? [], ...parts.named, ...sinceNamed],
    parts.rows.filter(row => !row.bound).map(row => row.id), parts.originals, parts.originalProof, parts.rows.map(row => row.id), parts.decisions, parts.known?.read)
}
