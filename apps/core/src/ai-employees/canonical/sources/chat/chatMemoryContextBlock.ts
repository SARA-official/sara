import { isDeepStrictEqual } from 'node:util'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { readSnapshotPart } from '../../../../services/atomic-units/snapshotReadOnce'
import { chatMemoryActorMatches, compactChatMemory, hasReadableChatMemoryTarget, loadChatMemoryRuleContext,
  projectChatMemorySources, readChatMemoryReceiver, splitChatMemoryByOrigin, unavailableChatMemorySources,
  withChatMemoryReadSnapshot, type ChatMemoryReceiver, type ChatMemoryTarget } from './ChatMemoryRuleContext'
import type { CurrentKnowledgePreferenceRead } from '../../../../services/atomic-units/KnowledgePreferenceService'
import type { KnowledgeWorkingNoteService } from '../../../../services/atomic-units/KnowledgeWorkingNoteService'
import { timeStepAwait } from '../../runtime/stepTimings'
import type { readChatMemoryPassReceipt } from '../../../../services/chat/memory-pass/ChatMemoryPassReceipt'
import { estimateTextTokensConservative } from '../../runtime/contextBudget'
import { renderChatToolAttempt } from './chatMemoryModelView'
import type { ChatToolAttemptsPart } from '../../../../services/read-adapters/CurrentStateReadAdapter'
import { chatOwnerFeedbackVisibleTo } from '../../../../services/chat/ChatOwnerFeedbackService'
import { admittedPlannerQuestionTurn } from '../../../../services/chat/PlannerQuestionCarrier'
export const RESULT_FIRST_PREFERENCE_ORGANIZATION_CONTRACT = Object.freeze({
  result_first: {
    applies_when: 'an item in preferences asks to put the result first',
    first_sentence: 'State the key point that answers what the user asked.',
    mail_first_sentence: 'State what the mail says or wants.',
    mail_metadata_afterward: ['sender', 'date', 'subject'] as const,
    mail_summary_opening: 'When summarizing a mail, open the first sentence with the request or key statement itself.',
    mail_summary_opening_example: 'Anna Berger bittet um Freigabe des Angebots bis Freitag.',
    mail_sender_framing_afterward: 'Put sender and forwarding framing only after that request or key statement.',
  },
})

export function withResultFirstPreferenceOrganizationContract<T extends Record<string, unknown>>(
  activeInstructions: T
): T & { organization_contract: typeof RESULT_FIRST_PREFERENCE_ORGANIZATION_CONTRACT } {
  return { ...activeInstructions, organization_contract: RESULT_FIRST_PREFERENCE_ORGANIZATION_CONTRACT }
}


const thoughtsUnavailable = { status: 'unavailable' as const }

/**
 * The thread topics are a live section of the memory block (refreshed even when the
 * rest carries a delta) and need only the target. Read them in their own READ ONLY snapshot so they
 * run beside the other memory parts instead of after them on the same connection. The projection
 * still applies them only when the target is readable there; a failed read stays "unavailable".
 */
export function startChatMemoryTopicsRead(db: Kysely<Database>, target: ChatMemoryTarget & { turnId?: string }) {
  return withChatMemoryReadSnapshot(db, trx => timeStepAwait('context.memory.topics', async () => {
    const { readChatThoughtContext } = await import('../../../../services/ProactiveThoughtService')
    return readChatThoughtContext(trx, target)
  })).catch(() => thoughtsUnavailable)
}
type ChatMemoryTopicsRead = ReturnType<typeof startChatMemoryTopicsRead>
const targetUnavailable = { status: 'rejected' as const, reason: 'CHAT_MEMORY_TARGET_UNAVAILABLE' }
const attemptsUnavailable = { status: 'unavailable' as const, returned_count: 0,
  examined_count: null, total_count: null, complete: false, continue: null, records: [] }

/** A rejected memory part keeps a safe, visible reason instead of presenting a failed read as 0 known. */
function rejectedMemoryReadLimitations(result: PromiseSettledResult<unknown>, fallback: string): string[] {
  if (result.status !== 'rejected') return []
  const reason = result.reason
  const code = reason && typeof reason === 'object' && 'code' in reason && typeof reason.code === 'string'
    ? reason.code : undefined
  if (code === '25006') return ['READ_ONLY_SQL_TRANSACTION']
  if (code === '25P02') return ['TRANSACTION_ABORTED']
  if (code === '25P04') return ['TRANSACTION_TIMEOUT']
  if (code === '57014') return ['QUERY_CANCELED']
  if (reason instanceof Error) {
    if (reason.name === 'TimeoutError') return ['READER_TIMED_OUT']
    const message = reason.message.trim()
    if (/read-only transaction/iu.test(message)) return ['READ_ONLY_SQL_TRANSACTION']
    if (/current transaction is aborted/iu.test(message)) return ['TRANSACTION_ABORTED']
    if (/^[A-Z][A-Z0-9_]+$/u.test(message)) return [message]
  }
  return [fallback]
}

type AttemptReadOptions = { continuationToken?: string; budgetTokens?: number }
type ContextReadOptions = AttemptReadOptions & { questionPackage?: boolean; message?: string; developmentTurnId?: string }

/** Project the exact action text from an already scoped chat_turn. */
export function chatTurnDevelopmentMessage(db: Kysely<Database>, userId: string | null) {
  return sql<string | null>`(
    SELECT source_message.content
    FROM chat_messages source_message
    WHERE source_message.id = chat_turn.user_message_id AND source_message.thread_id = chat_turn.thread_id
      AND chat_turn.requested_by_user_id = ${userId}
      AND source_message.ai_context_enabled = true AND source_message.deleted_at IS NULL
      AND source_message.superseded_by_message_id IS NULL
      AND (source_message.role = 'user' OR ${admittedPlannerQuestionTurn(db, 'chat_turn')})
      AND ${chatOwnerFeedbackVisibleTo('source_message', userId)}
      AND NOT EXISTS (
        SELECT 1 FROM object_ref withheld WHERE withheld.tenant_id = chat_turn.tenant_id
          AND ((withheld.object_type = 'chat_message' AND withheld.object_id = source_message.id)
            OR (withheld.object_type = 'chat_thread' AND withheld.object_id = chat_turn.thread_id)
            OR (withheld.object_type = 'chat_turn' AND withheld.object_id = chat_turn.id))
          AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL)
      )
  )`.as('development_message')
}

async function readChatMemoryToolAttempts(db: Kysely<Database>, scope: ChatMemoryTarget & { turnId?: string },
  { continuationToken, budgetTokens }: AttemptReadOptions) {
  const { readCurrentStateToolAttempts, readCurrentStateToolAttemptsContinuation, restartCurrentStateToolAttempts } =
    await import('../../../../services/read-adapters/CurrentStateReadAdapter')
  const to = new Date().toISOString()
  const read = (count?: number) => continuationToken === undefined
    ? readCurrentStateToolAttempts(db, scope, { to, count })
    : readCurrentStateToolAttemptsContinuation(db, scope, continuationToken, { count })
  const page = await read()
  if (budgetTokens === undefined || !page.records.length) return page

  let usedTokens = 0, shown = 0
  for (const attempt of page.records) {
    usedTokens += estimateTextTokensConservative(`${renderChatToolAttempt(attempt)}\n`)
    if (usedTokens > budgetTokens) break
    shown++
  }
  if (shown === page.records.length) return page
  if (shown > 0) return read(shown)

  // An explicit external budget can leave no room for a row. Keep the unconsumed page reachable.
  const restart = restartCurrentStateToolAttempts(scope, { from: page.from ?? undefined, to: page.as_of })
  return { ...page, records: [], returned_count: 0, complete: false, budget_exhausted: true,
    continue: continuationToken === undefined ? restart : { ...restart, continuation_token: continuationToken } }
}

export async function revalidateChatMemoryToolAttempts(db: Kysely<Database>, scope: ChatMemoryTarget & { turnId?: string },
  stored: ChatToolAttemptsPart | typeof attemptsUnavailable | undefined): Promise<boolean> {
  if (!stored || stored.status !== 'available') return true
  if (!('as_of' in stored) || !Number.isFinite(Date.parse(stored.as_of))) return false
  const { readCurrentStateToolAttempts } = await import('../../../../services/read-adapters/CurrentStateReadAdapter')
  const fresh = await readCurrentStateToolAttempts(db, scope, { from: stored.from ?? undefined, to: stored.as_of })
  // Cursor renewal produces a fresh expiry. Compare the admitted data and coverage.
  const projection = ({ continue: cursor, ...page }: ChatToolAttemptsPart) => ({ ...page, continuation_available: Boolean(cursor) })
  return isDeepStrictEqual(projection(stored), projection(fresh))
}

async function readChatMemoryContextData(db: Kysely<Database>, scope: ChatMemoryTarget & { turnId?: string },
  { questionPackage, message, budgetTokens: developmentBudget, developmentTurnId = scope.turnId }: ContextReadOptions) {
  const [{ KnowledgePreferenceService, activeUserResponseInstructions, renderActiveUserResponseInstructionTail }, { KnowledgeWorkingNoteService }, { searchService }] = await Promise.all([
    import('../../../../services/atomic-units/KnowledgePreferenceService'),
    import('../../../../services/atomic-units/KnowledgeWorkingNoteService'),
    import('../../../../services/SearchService'),
  ])
  const { tenantId, userId } = scope
  const actor = { tenantId, userId }
  if (!chatMemoryActorMatches(actor)) {
    return { actor, preferences: targetUnavailable, workingNotes: targetUnavailable, rules: targetUnavailable,
      searchLocale: targetUnavailable, activeUserResponseInstructions, renderActiveUserResponseInstructionTail }
  }
  // All parts read the one turn-start snapshot, each inside its own savepoint (`readSnapshotPart`).
  const [preferences, workingNotes, rules, searchLocale] = await Promise.allSettled([
    readSnapshotPart(db, trx => timeStepAwait('context.memory.preferences', () => new KnowledgePreferenceService(trx).readCurrent(actor))),
    readSnapshotPart(db, trx => timeStepAwait('context.memory.working_notes', () => new KnowledgeWorkingNoteService(trx).readCurrent(actor))),
    readSnapshotPart(db, trx => timeStepAwait('context.memory.rules', () => loadChatMemoryRuleContext(trx, scope, {
      questionPackage, developmentBudget, message, turnId: developmentTurnId, beforeAction: message !== undefined,
    }))),
    readSnapshotPart(db, trx => timeStepAwait('context.memory.search_locale', () =>
      withChatMemoryReadSnapshot(trx, snapshot => searchService.resolveSearchLocale({}, actor, snapshot)))),
  ])
  return { actor, preferences, workingNotes, rules, searchLocale, activeUserResponseInstructions, renderActiveUserResponseInstructionTail }
}

type Loaded = Awaited<ReturnType<typeof readChatMemoryContextData>>
type WorkingNotes = Awaited<ReturnType<KnowledgeWorkingNoteService['readCurrent']>>

export async function projectChatMemoryAuxiliaryOrigins(
  db: Kysely<Database>, actor: Omit<ChatMemoryTarget, 'threadId' | 'sessionId'>,
  receiver: ChatMemoryReceiver | undefined,
  preferences: CurrentKnowledgePreferenceRead | undefined, workingNotes: Pick<WorkingNotes, 'notes'> | undefined,
) {
  const sourcePreferences = preferences?.preferences ?? []
  const sourcePriorities = preferences?.weekly_priorities ?? []
  const values = receiver === 'planner' ? [] : sourcePreferences
  const priorities = receiver === 'planner' ? [] : sourcePriorities
  const notes = workingNotes?.notes ?? []
  const { kept, origin_filtered } = await splitChatMemoryByOrigin(db, actor, receiver, [...values, ...priorities, ...notes])
  const keep = new Set(kept)
  return { preferences: values.filter(unit => keep.has(unit)), weekly_priorities: priorities.filter(unit => keep.has(unit)),
    notes: notes.filter(unit => keep.has(unit)), origin_filtered,
    ownerConventionsNotLoaded: sourcePreferences.length + sourcePriorities.length - values.length - priorities.length }
}

export async function projectLoadedChatMemorySources(db: Kysely<Database>, value: Loaded & Pick<ChatMemoryTarget, 'threadId' | 'sessionId'> & { turnId?: string; topicsRead?: ChatMemoryTopicsRead },
  attemptOptions: AttemptReadOptions = {}) {
  const { actor, threadId, sessionId, rules } = value
  const actorMatches = chatMemoryActorMatches(actor)
  const target = { ...actor, threadId, sessionId, turnId: value.turnId }
  const projection = actorMatches ? await withChatMemoryReadSnapshot(db, async trx => {
    if (!await hasReadableChatMemoryTarget(trx, target).catch(() => false)) return undefined
    const receiver = rules.status === 'fulfilled' ? rules.value.receiver : await readChatMemoryReceiver(trx, target)
    const { preferences: values, weekly_priorities, notes, origin_filtered, ownerConventionsNotLoaded } = await projectChatMemoryAuxiliaryOrigins(
      trx, actor, receiver, value.preferences.status === 'fulfilled' ? value.preferences.value : undefined,
      value.workingNotes.status === 'fulfilled' ? value.workingNotes.value : undefined)
    const preferences = value.preferences.status === 'fulfilled'
      ? { ...value.preferences, value: { ...value.preferences.value, preferences: values, weekly_priorities } } : value.preferences
    const workingNotes = value.workingNotes.status === 'fulfilled'
      ? { ...value.workingNotes, value: { ...value.workingNotes.value, notes } } : value.workingNotes
    const ownerScope = rules.status === 'fulfilled' ? rules.value.owner_scope_not_loaded : undefined
    const owner_scope_not_loaded = { facts: ownerScope?.facts ?? 0, rules: ownerScope?.rules ?? 0,
      conventions: (ownerScope?.conventions ?? 0) + ownerConventionsNotLoaded }
    if (rules.status === 'fulfilled') {
      origin_filtered.test += rules.value.origin_filtered.test
      origin_filtered.planner += rules.value.origin_filtered.planner
      origin_filtered.development += rules.value.origin_filtered.development
    }
    const [memorySources, thoughts, toolAttempts] = await Promise.all([
      projectChatMemorySources(trx, target, [
        ...(preferences.status === 'fulfilled' ? [...preferences.value.preferences, ...preferences.value.weekly_priorities] : []),
        ...(workingNotes.status === 'fulfilled' ? workingNotes.value.notes : []),
        ...(rules.status === 'fulfilled' ? [...rules.value.rules, ...rules.value.facts].map(rule => rule.assertion) : []),
      ], rules.status === 'fulfilled' ? rules.value.working_state : undefined,
      rules.status === 'fulfilled' ? rules.value.notebook : undefined).catch(() => unavailableChatMemorySources),
      value.topicsRead ?? timeStepAwait('context.memory.topics', async () => {
        const { readChatThoughtContext } = await import('../../../../services/ProactiveThoughtService')
        return readChatThoughtContext(trx, target)
      }).catch(() => thoughtsUnavailable),
      timeStepAwait('context.memory.tool_attempts', () => readChatMemoryToolAttempts(trx, target, attemptOptions))
        .catch(error => {
          if (attemptOptions.continuationToken !== undefined) throw error
          return attemptsUnavailable
        }),
    ])
    return { receiver, preferences, workingNotes, origin_filtered, owner_scope_not_loaded, memorySources, topics: thoughts, toolAttempts }
  }) : undefined
  if (projection) return { ...value, ...projection, targetReadable: true as const }
  return { ...value, targetReadable: false as const, memorySources: unavailableChatMemorySources, topics: undefined,
    toolAttempts: attemptsUnavailable,
    preferences: actorMatches ? value.preferences : targetUnavailable,
    searchLocale: actorMatches ? value.searchLocale : targetUnavailable,
    workingNotes: targetUnavailable, rules: targetUnavailable }
}

export async function loadChatMemoryContextData(db: Kysely<Database>, scope: ChatMemoryTarget & { turnId?: string },
  options: ContextReadOptions = {}) {
  // A caller's own transaction keeps every part on it; a pool reads the topics beside the parts (S27).
  const topicsRead = !db.isTransaction && chatMemoryActorMatches(scope) ? startChatMemoryTopicsRead(db, scope) : undefined
  const load = async (trx: Kysely<Database>) => projectLoadedChatMemorySources(trx, {
    ...await readChatMemoryContextData(trx, scope, options),
    threadId: scope.threadId, sessionId: scope.sessionId, turnId: scope.turnId, topicsRead }, options)
  // One REPEATABLE READ, READ ONLY transaction for every part of the turn-start memory read.
  return chatMemoryActorMatches(scope) ? withChatMemoryReadSnapshot(db, load) : load(db)
}

export function buildChatMemoryContextBlock(loaded: Awaited<ReturnType<typeof projectLoadedChatMemorySources>>, options: {
  source: { tenant_id: string; actor_user_id: string; thread_id: string; turn_id: string; source_message_id: string }
  budgetTokens?: number
  includeBaselinePins?: boolean
  carried?: Parameters<typeof compactChatMemory>[1]
  handles?: Parameters<typeof compactChatMemory>[3]
  receipt?: Awaited<ReturnType<typeof readChatMemoryPassReceipt>>
}) {
  const { preferences, workingNotes, rules, searchLocale, activeUserResponseInstructions, renderActiveUserResponseInstructionTail } = loaded
  const receipt = loaded.targetReadable ? options.receipt : undefined
  const currentMemoryContext = { type: 'current_memory_context', instruction_authority: false,
    source: options.source,
    origin_filtered: loaded.targetReadable ? loaded.origin_filtered : undefined,
    owner_scope_not_loaded: loaded.targetReadable ? loaded.owner_scope_not_loaded : undefined,
    ...(receipt ? { memory_receipt: receipt } : {}),
    search_locale: searchLocale.status === 'fulfilled'
      ? { status: 'available', scope: 'current_turn', ...searchLocale.value, application: 'automatic_default',
          usage: 'Search defaults apply automatically when parameters are omitted. Set country/language only for a location named in the question; do not copy defaults into explicit search parameters.' }
      : { status: 'unavailable', reason: 'SEARCH_LOCALE_CONTEXT_UNAVAILABLE' },
    preferences: preferences.status === 'fulfilled' ? { status: 'available', ...preferences.value }
      : { status: 'unavailable', reason: 'PREFERENCE_CONTEXT_UNAVAILABLE' },
    rule_representations: rules.status === 'fulfilled' ? { status: 'available', ...rules.value }
      : { status: 'unavailable', reason: 'CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE', complete: false,
          limitations: rejectedMemoryReadLimitations(rules, 'CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE'),
          withdrawal_contract: 'Working-note or preference coverage alone does not prove that an instruction has no other representation. Use the canonical knowledge reader before claiming complete withdrawal or absence.' },
    working_notes: workingNotes.status === 'fulfilled' ? { status: 'available', ...workingNotes.value }
      : { status: 'unavailable', reason: 'WORKING_NOTE_CONTEXT_UNAVAILABLE' },
    ...loaded.memorySources,
  }
  const activeInstructions = preferences.status === 'fulfilled'
    ? withResultFirstPreferenceOrganizationContract(activeUserResponseInstructions(preferences.value))
    : { type: 'active_user_response_instructions' as const, authority: 'user_explicit' as const,
        apply_to: 'response_organization_and_style' as const, status: 'unavailable' as const,
        reason: 'PREFERENCE_CONTEXT_UNAVAILABLE' as const }
  // These projections are fresh even when the rest of the block carries a delta.
  const { toolAttempts } = loaded
  const withLiveSections = (value: Record<string, any>) => ({ ...value,
    ...(loaded.topics ? { topics: loaded.topics } : {}),
    tool_attempts: toolAttempts,
    coverage: { ...value.coverage, tool_attempts: { status: toolAttempts.status,
      shown: toolAttempts.returned_count, of: toolAttempts.total_count,
      examined_count: toolAttempts.examined_count ?? null, returned_count: toolAttempts.returned_count,
      complete: toolAttempts.complete, continue: toolAttempts.continue } },
  })
  const compactMemory = withLiveSections(compactChatMemory(currentMemoryContext, loaded.targetReadable ? options.carried : undefined,
    value => renderActiveUserResponseInstructionTail(activeInstructions, withLiveSections(value)),
    loaded.targetReadable ? options.handles : undefined, options.budgetTokens, options.includeBaselinePins))
  if (loaded.targetReadable && rules.status === 'fulfilled' &&
    (rules.value.dev_knowledge_turn_id || rules.value.dev_knowledge_corpus_case)) {
    const matches = rules.value.dev_knowledge_matches
    const visible = new Set<string>(compactMemory.mode === 'delta' ? options.carried?.keys() : undefined)
    for (const ref of compactMemory.removed ?? []) visible.delete(ref)
    const emitted = new Set<string>()
    for (const { ref } of compactMemory.items) {
      visible.add(ref)
      emitted.add(ref)
    }
    const shown = matches.filter(match => visible.has(match.ref) && (!match.baselineOnly || emitted.has(match.ref)))
    const matching = matches.filter(match => !match.baselineOnly)
    const corpusCase = rules.value.dev_knowledge_corpus_case
    console.info(`dev_knowledge_relevance ${JSON.stringify({
      ts: new Date().toISOString(),
      turn_id: rules.value.dev_knowledge_turn_id,
      development_read: rules.value.dev_knowledge_applied,
      ...(rules.value.dev_knowledge_before_action
        ? { chat_named_objects: rules.value.dev_knowledge_before_action.objects.length } : {}),
      matching_active: matching.length,
      missing_refs: matching.filter(match => !visible.has(match.ref)).length,
      shown: shown.length,
      stage_of_each_shown: Object.fromEntries(shown.map(({ ref, stage }) => [ref, stage])),
      tenant_is_owner: rules.value.dev_knowledge_owner_tenant,
      ...(corpusCase ? { corpus_case: corpusCase,
        shown_rule_keys: Object.fromEntries(shown.flatMap(({ ruleKey, stage }) => ruleKey ? [[ruleKey, stage]] : [])) } : {}),
    })}`)
  }
  return { text: renderActiveUserResponseInstructionTail(activeInstructions, compactMemory), compactMemory }
}
