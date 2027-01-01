import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import { agentSessionScope, getChatSourceRun, getOwnerPromptReceiptTurns, listMemoryCommitStepsPage, listMemoryPassOwnStepsPage, runDetailsReadMemoryPassRun } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { findKnowledgeRememberError } from '../../prepared-work/knowledgeRememberErrors'
import { redactSensitiveText } from '../../logging/SensitiveLogRedaction'
import type { AtomicContextResponseV2 } from '../../atomic-units/AtomicContextService'
import { StringValueSchema, TypedValueSchema } from '../../atomic-units/AtomicUnitTypes'
import { renderTypedValue } from '../../atomic-units/AtomicUnitProjectionRenderer'
import type { ReceiptQuoteOmission } from '../../atomic-units/KnowledgeRetractionService'

type RuleAssertion = AtomicContextResponseV2['current']['units'][number]['assertion']

type RuleOwner = { tenantId: string; userId: string }
const unitIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Called inside the governed memory write, which already holds the tenant/user transaction lock. */
export async function ensureFixedRuleNumber(db: Kysely<Database>, owner: RuleOwner, unitId: string): Promise<string> {
  const numbers = readKnowledge('ruleNumber').select(db)
    .where('tenant_id', '=', owner.tenantId).where('user_id', '=', owner.userId)
  const existing = await numbers.select('rule_number').where('unit_id', '=', unitId).executeTakeFirst()
  if (existing) return existing.rule_number
  const { next } = await numbers.select(sql<string>`coalesce(max(rule_number), 0) + 1`.as('next')).executeTakeFirstOrThrow()
  await db.insertInto('chat_fixed_rule_number').values({
    tenant_id: owner.tenantId, user_id: owner.userId, unit_id: unitId, rule_number: next,
  }).executeTakeFirstOrThrow()
  return next
}

export function fixedRuleReceiptFields(assertion: RuleAssertion, number: string) {
  if (assertion.label_key !== 'chat.stable_constraint' ||
      !['user_confirmed', 'user_explicit'].includes(assertion.assessment.authority_class) || !/^[1-9]\d*$/.test(number)) return undefined
  const wording = StringValueSchema.safeParse(assertion.value)
  if (!wording.success) return undefined
  return {
    wording: wording.data.value,
    rule_number: `R${number}`,
    valid_from: assertion.valid_from ?? assertion.observed_at,
    valid_until: assertion.valid_until ?? null,
  }
}

export type FixedRuleReceipt = NonNullable<ReturnType<typeof fixedRuleReceiptFields>>

/** Project only the fixed receipt written by the confirmed rule path. */
export function readStoredFixedRuleReceipt(entry: Record<string, unknown>): FixedRuleReceipt | undefined {
  if (entry.kind !== 'rule' || entry.derivation !== 'agent_confirmed' || entry.activated !== true ||
      typeof entry.unit_id !== 'string' || !unitIdPattern.test(entry.unit_id) ||
      !((entry.action === 'stored' || entry.action === 'updated') && entry.outcome === 'executed' ||
        entry.action === 'unchanged' && entry.outcome === 'executed_no_effect')) return
  const fixed = readFixedRuleReceipt(entry.fixed_rule)
  return fixed?.wording === entry.value ? fixed : undefined
}

function readFixedRuleReceipt(value: unknown): FixedRuleReceipt | undefined {
  const { wording, rule_number, valid_from, valid_until } = object(value) as Record<string, unknown>
  if (typeof wording !== 'string' ||
      typeof rule_number !== 'string' || !/^R[1-9]\d*$/.test(rule_number) ||
      typeof valid_from !== 'string' || !Number.isFinite(Date.parse(valid_from)) ||
      !(valid_until === null || typeof valid_until === 'string' && Date.parse(valid_until) > Date.parse(valid_from))) return
  return { wording, rule_number, valid_from, valid_until }
}

export type ToolKnowledgeReceiptFields = {
  wording: string; saved_at: string; valid_from: string; valid_until: string | null;
  said_by: 'owner' | 'source' | 'sara'
}

const isInstant = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value))

/** Shared by the owner Info projection and the saved-in-turn model projection. */
export function readToolKnowledgeReceiptFields(entry: Record<string, unknown>) {
  const { wording, saved_at, valid_from, valid_until, said_by } = entry
  if (typeof wording !== 'string' || !isInstant(saved_at) || !isInstant(valid_from) ||
      !(valid_until === null || isInstant(valid_until)) ||
      !(said_by === 'owner' || said_by === 'source' || said_by === 'sara')) return
  return { wording: redactSensitiveText(wording), saved_at, valid_from, valid_until, said_by } satisfies ToolKnowledgeReceiptFields
}

export function readSavedToolKnowledgeEntry(value: unknown) {
  const entry: Record<string, unknown> = object(value)
  const { unit_id, kind, action } = entry
  if (entry.activated !== true || typeof unit_id !== 'string' || typeof kind !== 'string' ||
      !(action === 'stored' || action === 'confirmed' || action === 'updated')) return
  const fields = readToolKnowledgeReceiptFields(entry)
  if (!fields) return
  const persisted = TypedValueSchema.safeParse(entry.value)
  if (!persisted.success || fields.wording !== redactSensitiveText(renderTypedValue(persisted.data))) return
  const fixed = readFixedRuleReceipt(entry.fixed_rule)
  const source: unknown = object(entry.provenance).source
  const sourceRecorded = typeof source === 'string' && ['owner', 'sara', 'mail', 'document', 'web', 'tool', 'record'].includes(source)
  return { unit_id, kind, action, ...fields,
    ...(sourceRecorded ? { provenance: { source } } : {}),
    ...(fixed?.wording === fields.wording && (kind === 'constraint' || kind === 'rule') ? { fixed_rule: fixed } : {}) }
}

export function fixedRuleIsCurrent(rule: { valid_from: string; valid_until: string | null }, now: number): boolean {
  return Date.parse(rule.valid_from) <= now && (rule.valid_until === null || Date.parse(rule.valid_until) > now)
}

const object = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {}
type ThreadScope = { tenantId: string; userId: string; threadId: string }
const receiptQuoteOmissionText = {
  NO_AI: 'Quote withheld because the source is excluded from AI use (NoAI).',
  SOURCE_UNAVAILABLE: 'Quote withheld because the original source could not be revalidated.',
} satisfies Record<ReceiptQuoteOmission, string>

/** The records whose words a stored entry quotes. */
export const receiptQuoteRefs = (entry: Record<string, unknown>) => historicalQuoteBindings(entry).map(({ type, id }) => type + ':' + id)

function historicalQuoteBindings(entry: Record<string, unknown>) {
  const source = object(entry.source)
  const main = typeof source.source_quote === 'string' && source.source_quote
    ? [{ type: 'chat_message', id: source.source_message_id }] : []
  const pass = Array.isArray(entry.sources) ? entry.sources.map(object)
    .filter(source => typeof source.quote === 'string' && source.quote)
    .map(source => ({ type: source.type, id: source.id })) : []
  return [...main, ...pass]
}

/** Project historical receipt data for disclosure only. Durable actions and accounting stay intact. */
export async function recheckHistoricalMemoryReceiptEntries(
  db: Kysely<Database>, scope: Pick<ThreadScope, 'tenantId' | 'userId'>,
  entries: Record<string, unknown>[], forceNoAi = false
) {
  const bindings = entries.flatMap(historicalQuoteBindings).filter(
    (source): source is { type: string; id: string } =>
      typeof source.type === 'string' && typeof source.id === 'string' && unitIdPattern.test(source.id))
  let omissions = new Map<string, ReceiptQuoteOmission>()
  if (!forceNoAi && bindings.length) {
    const { readReceiptQuoteOmissions } = await import('../../atomic-units/KnowledgeRetractionService')
    omissions = await readReceiptQuoteOmissions(db, scope, bindings)
  }
  const reasonFor = (type: unknown, id: unknown): ReceiptQuoteOmission | undefined => forceNoAi ? 'NO_AI'
    : typeof type !== 'string' || typeof id !== 'string' || !unitIdPattern.test(id)
      ? 'SOURCE_UNAVAILABLE' : omissions.get(`${type}:${id}`)
  return entries.map(entry => {
    const reasons = historicalQuoteBindings(entry).map(source => reasonFor(source.type, source.id))
    const reason = forceNoAi || reasons.includes('NO_AI') ? 'NO_AI' : reasons.find(value => value !== undefined)
    if (!reason) return entry
    const { wording, fixed_rule: _fixedRule, message: _message, subject_unresolved: _unresolved, ...safe } = entry
    const source = object(entry.source)
    const sourceReason = reasonFor('chat_message', source.source_message_id)
    return {
      ...safe, value: null, quote_unavailable_reason: reason,
      ...(Array.isArray(entry.sources) && ['literal', 'inferred', 'summarized'].includes(String(wording)) ? { wording } : {}),
      ...(entry.subject ? { subject: { resolved: object(entry.subject).resolved } } : {}),
      ...(entry.source ? { source: source.source_quote && sourceReason
        ? { ...source, source_quote: null, quote_unavailable_reason: sourceReason } : source } : {}),
      ...(Array.isArray(entry.sources) ? { sources: entry.sources.map(value => {
        const source = object(value), omitted = reasonFor(source.type, source.id)
        return source.quote && omitted ? { ...source, quote: null, quote_unavailable_reason: omitted } : source
      }) } : {}),
    } satisfies Record<string, unknown>
  })
}

function receiptQuoteOmission(entry: Record<string, unknown>) {
  const reason = entry.quote_unavailable_reason
  return reason === 'NO_AI' || reason === 'SOURCE_UNAVAILABLE' ? receiptQuoteOmissionText[reason] : undefined
}

/** Historical native tool pairs share the receipt check before their source text enters the model tape. */
/** The tool steps whose stored receipts `recheckHistoricalMemoryToolSteps` projects. */
export const HISTORICAL_MEMORY_TOOL_KEYS: ReadonlySet<string> = new Set(['knowledge_remember', 'knowledge_correct', 'knowledge_retract'])

export async function recheckHistoricalMemoryToolSteps<T extends {
  tool_key: string; input_json: unknown; normalized_input_json: unknown; result_json: unknown;
}>(
  db: Kysely<Database>, scope: Pick<ThreadScope, 'tenantId' | 'userId'>, steps: readonly T[]
) {
  const pairs = steps.flatMap(step => {
    if (!HISTORICAL_MEMORY_TOOL_KEYS.has(step.tool_key)) return []
    const stored = object(step.result_json)
    let result: unknown = 'tool_result' in stored ? stored.tool_result : step.result_json
    try { if (typeof result === 'string') result = JSON.parse(result) } catch { return [] }
    const body = object(result)
    if (!Array.isArray(body.entries)) return []
    return [{ step, body, entries: body.entries.map(object) as Record<string, unknown>[] }]
  })
  const checked = await recheckHistoricalMemoryReceiptEntries(db, scope, pairs.flatMap(pair => pair.entries))
  const projected = new Map<T, T>()
  let offset = 0
  for (const { step, body, entries } of pairs) {
    const rows = checked.slice(offset, offset + entries.length)
    offset += entries.length
    const omissions = [...new Set(rows.flatMap(entry => receiptQuoteOmission(entry) ?? []))]
    if (!omissions.length) continue
    const input = { quote_omissions: omissions }
    projected.set(step, { ...step, input_json: input, normalized_input_json: input,
      result_json: { tool_result: {
        status: body.status, outcome: body.outcome,
        entries: rows.map(entry => receiptQuoteOmission(entry) ? {
          action: entry.action, outcome: entry.outcome, kind: entry.kind,
          activated: entry.activated, quote_omission: receiptQuoteOmission(entry),
        } : entry),
      } },
    })
  }
  return projected
}

const receiptReasons = new Map([
  ['CHAT_RESULT_ORIGINAL_REQUIRED', 'The result note needs a verified original message.'],
  ['SOURCE_QUOTED_SEGMENT', 'The source is quoted material and does not establish an original statement by the speaker.'],
  ['OWNER_RETRACTION_KEPT', 'The owner previously withdrew this statement.'],
  ['CHAT_NOTE_QUOTE_NOT_IN_SOURCE', 'The note’s quote could not be found in its source.'],
  ['CHAT_NOTE_SOURCE_FENCE_INVALID', 'The cited source could not be verified against this memory pass.'],
  ['CHAT_NOTE_SOURCE_NOT_FOUND', 'The cited source was not among the sources supplied to the pass.'],
  ['CHAT_NOTE_SOURCE_NOT_READABLE', 'The note’s source could not be read and verified.'],
  ['CHAT_NOTE_SOURCE_UNAVAILABLE', 'The note’s source is unavailable for AI use.'],
  ['CHAT_NOTE_TARGET_STALE', 'The note to replace is no longer current.'],
  ['MEMORY_WITHDRAWAL_REQUIRES_RETRACTION', 'Withdrawing a saved statement requires the chat withdrawal flow.'],
  ['MEMORY_WITHDRAWAL_CHAT_OWNED', 'The chat reply handled the withdrawal request.'],
  ['MEMORY_SUBJECT_THREAD_AGENT_ONLY', 'A thread subject requires an agent or delegate fact.'],
  ['QUOTE_NOT_IN_SOURCE', 'The quoted text could not be found in its source.'],
  ['ENTRY_SCHEMA_INVALID', 'The proposed entry did not match the memory entry format.'],
  ['FIXED_RULE_NOT_CONFIRMED', 'The offered rule could not be verified as accepted.'],
  ['FIXED_RULE_NOT_ACTIVE_VERBATIM', 'The current saved rule could not be verified word for word.'],
  ['FIXED_RULE_TARGET_STALE', 'The rule changed before confirmation could be saved.'],
  ['MEMORY_SOURCE_NO_AI_USAGE', 'The source is excluded from AI use.'],
  ['MEMORY_SOURCE_DELETED', 'The source was deleted.'],
  ['MEMORY_SUBJECT_NOT_READABLE', 'The proposed subject could not be read.'],
  ['MEMORY_SUBJECT_UNVERIFIED', 'The proposed subject could not be verified from the evidence.'],
  ['MEMORY_TARGET_LABEL_MISMATCH', 'The proposed change does not match the kind of entry it targets.'],
  ['SOURCE_NOT_FOUND', 'The pass could not find an admissible source for this proposal.'],
  ['SOURCE_NOT_A_STATEMENT', 'The source did not contain a separate statement that could be saved.'],
  ['SOURCE_FOREIGN_ORIGIN', 'The proposal’s claimed origin did not match the source.'],
  ['COMPACTION_REQUIRES_CHAT_NOTE_ONLY', 'This transcript compaction pass records only session notes.'],
  ['BACKGROUND_CHECKPOINT_OWNER_STATEMENTS_ONLY', 'This background checkpoint records only statements by the owner.'],
])
const blockedWording = new Set([
  'MEMORY_SOURCE_NO_AI_USAGE', 'MEMORY_SOURCE_DELETED', 'SOURCE_NOT_FOUND_OR_NOT_READABLE', 'MEMORY_SUBJECT_NOT_READABLE',
  'CHAT_NOTE_SOURCE_NOT_READABLE', 'CHAT_NOTE_SOURCE_UNAVAILABLE', 'MAIL_HARD_REJECTED', 'MAIL_QUARANTINED', 'MAIL_IMPERSONATION_SUSPECT',
  'AGREEMENT_SOURCE_SENSITIVE', 'RULE_REPAIR_CREDENTIAL_SOURCE_BLOCKED',
])

// Only exact messages emitted by the writer or its fixed error catalog may enter the model view.
const safeWriterMessages = new Map([
  ['SOURCE_NOT_FOUND', 'This source is not admitted by this writer.'],
  ['MEMORY_SUBJECT_THREAD_AGENT_ONLY', 'A thread subject is only for a fact of an agent or delegate (g*) source.'],
  ['MEMORY_WITHDRAWAL_CHAT_OWNED', 'No knowledge was stored or corrected. The source turn used knowledge_retract; withdrawal and target clarification remain with that product path.'],
])

function projectRejection(entry: Record<string, unknown>) {
  const rawCode = typeof entry.error_code === 'string' ? entry.error_code : ''
  const family = rawCode.split(':', 1)[0]!
  const definition = findKnowledgeRememberError(rawCode)
  const fixedReason = receiptReasons.get(family) ?? definition?.what_went_wrong
  const message = entry.message
  const safeMessage = typeof message === 'string' && message !== rawCode &&
    (message === safeWriterMessages.get(family) || message === definition?.message || message === definition?.what_went_wrong)
  const value = typeof entry.value === 'string' && !blockedWording.has(family) ? redactSensitiveText(entry.value) : ''
  const quote = typeof entry.quote === 'string' && entry.quote && redactSensitiveText(entry.quote) === entry.quote
    ? entry.quote : undefined
  const sourceRef = (raw: unknown) => typeof raw === 'string' && /^[A-Za-z][\w.:-]{0,79}$/.test(raw)
    ? redactSensitiveText(raw) : undefined
  const citedSource = sourceRef(entry.cited_source)
  const searchedSources = Array.isArray(entry.searched_sources)
    ? [...new Set(entry.searched_sources.flatMap(value => sourceRef(value) ?? []))] : undefined
  // New receipts write `no` or `yes: <how>`; the historical `nein` and `ja: <how>` stay readable.
  const retry = typeof entry.retry === 'string' && /^(?:no|yes: .{1,200}|nein|ja: .{1,200})$/u.test(entry.retry)
    ? redactSensitiveText(entry.retry) : undefined
  return {
    code: /^[A-Z][A-Z0-9_]{0,79}$/.test(family) ? family : undefined,
    reason: safeMessage ? message : fixedReason ?? 'No readable rejection reason was recorded.',
    ...(value ? { value } : {}),
    ...(quote ? { quote } : {}),
    ...(citedSource ? { cited_source: citedSource } : {}),
    ...(searchedSources ? { searched_sources: searchedSources } : {}),
    ...(entry.author === 'sara' ? { author: 'sara' } : {}),
    ...(retry ? { retry } : {}),
  }
}

function rejectedOutcomes(entries: Array<Record<string, unknown>>) {
  return entries.filter(entry => entry.action === 'rejected').map(entry => {
    const quotes = Array.isArray(entry.sources) ? entry.sources.map(object)
      .flatMap(source => typeof source.quote === 'string' ? [source.quote] : []) : []
    // A model-local proposal ref cannot authorize its old quote on replay.
    const omission = receiptQuoteOmission(entry) ?? (entry.kind === 'agreement' && !entry.value && !quotes.length
      ? receiptQuoteOmissionText.SOURCE_UNAVAILABLE : undefined)
    return { ...projectRejection(entry.kind === 'agreement' && !entry.value && !omission
      ? { ...entry, value: quotes.join('\n') } : entry), ...(omission ? { quote_omission: omission } : {}) }
  })
}

function projectSavedEntry(entry: Record<string, unknown>) {
  const fixed = readStoredFixedRuleReceipt(entry)
  const omission = receiptQuoteOmission(entry)
  return {
    ref: entry.ref, kind: entry.kind, scope: entry.scope,
    value: typeof entry.value === 'string' ? redactSensitiveText(entry.value) : '',
    value_truncated: false, derivation: entry.derivation,
    ...(omission ? { quote_omission: omission } : {}),
    ...(typeof entry.unit_id === 'string' && unitIdPattern.test(entry.unit_id) ? { unit_id: entry.unit_id } : {}),
    ...(fixed ? { fixed_rule: { rule_number: fixed.rule_number, valid_from: fixed.valid_from, valid_until: fixed.valid_until } } : {}),
  }
}

/** A recorded fixed rule has two source messages. Recheck both before exposing its old wording. */
async function visibleReceiptEntries(db: Kysely<Database>, scope: ThreadScope, entries: Array<Record<string, unknown>>) {
  const fixedByUnit = new Map(entries.flatMap(entry => {
    const fixed = readStoredFixedRuleReceipt(entry)
    return fixed ? [[entry.unit_id as string, fixed.rule_number] as const] : []
  }))
  if (!fixedByUnit.size) return { entries, withheld: 0 }
  const numbers = await readKnowledge('ruleNumber').select(db).select(['unit_id', 'rule_number'])
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where(sql<boolean>`unit_id = ANY(${[...fixedByUnit.keys()]}::uuid[])`)
    .where(sql<boolean>`public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)`).execute()
  const visible = new Set(numbers.filter(row => fixedByUnit.get(row.unit_id) === `R${row.rule_number}`).map(row => row.unit_id))
  const admitted = entries.filter(entry => !readStoredFixedRuleReceipt(entry) || visible.has(entry.unit_id as string))
  return { entries: admitted, withheld: entries.length - admitted.length }
}

async function readableAgreementQuestions(db: Kysely<Database>, scope: ThreadScope, entries: Array<Record<string, unknown>>) {
  const questions = entries.filter(entry => entry.kind === 'open_question' && entry.action === 'unconfirmed' &&
    typeof entry.value === 'string').map(entry => ({
    value: entry.value as string,
    ids: Array.isArray(entry.sources) ? entry.sources.map(object).flatMap(source =>
      source.type === 'chat_message' && source.thread_id === scope.threadId &&
      typeof source.id === 'string' && unitIdPattern.test(source.id) ? [source.id] : []) : [],
  }))
  const ids = [...new Set(questions.flatMap(question => question.ids))]
  if (!ids.length) return { present: questions.length > 0, visible: [] }
  const messages = await db.selectFrom('chat_messages').select('id').where('thread_id', '=', scope.threadId)
    .where('id', 'in', ids).where('ai_context_enabled', 'is not', false)
    .where('deleted_at', 'is', null).where('superseded_by_message_id', 'is', null).execute()
  const { agreementSourceAllowed } = await import('../../atomic-units/MemoryAgreementCommit')
  const admitted = new Set(await Promise.all(messages.map(async ({ id }) =>
    await agreementSourceAllowed(db, { tenant_id: scope.tenantId, object_type: 'chat_message', object_id: id }) ? id : null)))
  return { present: true, visible: questions.filter(question =>
    new Set(question.ids).size === 2 && question.ids.every(id => admitted.has(id))).map(question => redactSensitiveText(question.value)) }
}

function savedOutcomes(entries: Array<Record<string, unknown>>) {
  const saved = entries.filter(e => e.action === 'stored' && e.outcome === 'executed').map(projectSavedEntry)
  const changed = entries.filter(e => e.action === 'updated' && e.outcome === 'executed').map(projectSavedEntry)
  // An activated dedupe confirms an existing unit; it is not a new write.
  const confirmed = entries.filter(e => e.action === 'unchanged' && e.outcome === 'executed_no_effect' && e.activated === true).map(projectSavedEntry)
  return { saved, changed, confirmed }
}

async function loadMemoryPassResult(db: Kysely<Database>, tenantId: string, runId: string) {
  const page = await listMemoryCommitStepsPage(agentSessionScope(tenantId, db), runId)
  // The writer upserts a single terminal memory_commit step per pass, including after a retry.
  return object(object(page.rows[0]?.result_json).tool_result)
}

async function readableReceiptTurns(db: Kysely<Database>, scope: ThreadScope, turnIds: string[]) {
  const readable = new Map<string, { sessionId: string; noAi: boolean }>()
  if (!turnIds.length) return readable
  const turns = await getOwnerPromptReceiptTurns(agentSessionScope(scope.tenantId, db), {
    ...scope, actorUserId: scope.userId, turnId: turnIds[0]!,
  }, turnIds)
  if (!turns.length) return readable
  const withheld = await db.selectFrom('object_ref').select(['object_id', 'object_type', 'no_ai_usage', 'deleted_at'])
    .where('tenant_id', '=', scope.tenantId)
    .where(eb => eb.or([
      eb.and([eb('object_type', '=', 'chat_thread'), eb('object_id', '=', scope.threadId)]),
      eb.and([eb('object_type', '=', 'chat_message'), eb('object_id', 'in', turns.map(turn => turn.user_message_id))]),
    ]))
    .where(eb => eb.or([eb('no_ai_usage', '=', true), eb('deleted_at', 'is not', null)]))
    .execute()
  const thread = withheld.find(ref => ref.object_type === 'chat_thread')
  if (thread?.deleted_at) return readable
  const messages = new Map(withheld.filter(ref => ref.object_type === 'chat_message').map(ref => [ref.object_id, ref]))
  for (const turn of turns) {
    const source = messages.get(turn.user_message_id)
    if (turn.agent_session_id && !source?.deleted_at) readable.set(turn.id, {
      sessionId: turn.agent_session_id,
      noAi: Boolean(thread?.no_ai_usage || source?.no_ai_usage || turn.ai_context_enabled === false),
    })
  }
  return readable
}

type InTurnEntry = NonNullable<ReturnType<typeof readSavedToolKnowledgeEntry>> & { quote_omission?: string }

async function readSavedInTurn(db: Kysely<Database>, scope: ThreadScope, source: {
  turnId: string; sessionId: string; runId: unknown; noAi: boolean
}) {
  if (typeof source.runId !== 'string' || !unitIdPattern.test(source.runId)) return { entries: [], withheld: 0 }
  const repo = agentSessionScope(scope.tenantId, db)
  // The job identifies the main run. Resolve it against the already admitted turn and session.
  const run = await getChatSourceRun(repo, source.runId, source.sessionId, source.turnId)
  if (!run) return { entries: [], withheld: 0 }
  const saved = new Map<string, { entry: InTurnEntry; raw: Record<string, unknown> }>()
  let after: string | null = null
  do {
    const page = await listMemoryPassOwnStepsPage(repo, { runId: run.id, sessionId: source.sessionId, after, knowledgeWritesOnly: true })
    for (const step of page.rows.sort((a, b) => a.step_index - b.step_index)) {
      if ((step.tool_key !== 'knowledge_remember' && step.tool_key !== 'knowledge_correct') ||
          step.status !== 'completed' || step.result_status !== 'success') continue
      let result = object(step.result_json).tool_result
      if (typeof result === 'string') {
        try { result = JSON.parse(result) } catch { continue }
      }
      const entries = object(result).entries
      if (!Array.isArray(entries)) continue
      for (const raw of entries) {
        const entry = readSavedToolKnowledgeEntry(raw)
        if (!entry || !unitIdPattern.test(entry.unit_id)) continue
        const seen = saved.get(entry.unit_id)
        if (!seen || entry.action !== 'confirmed' && seen.entry.action === 'confirmed') saved.set(entry.unit_id, { entry, raw: object(raw) })
      }
    }
    after = page.next
  } while (after)
  if (!saved.size) return { entries: [], withheld: 0 }
  // Old step output is an acknowledgement, not continuing access to its source. Use the same
  // AU4 receipt reader as the automatic receipt, including mailbox and NoAI admission.
  const recorded = [...saved.values()]
  const checked = await recheckHistoricalMemoryReceiptEntries(db, scope, recorded.map(row => row.raw), source.noAi)
  const { KnowledgeRetractionService } = await import('../../atomic-units/KnowledgeRetractionService')
  const visible = source.noAi ? new Map() : await new KnowledgeRetractionService(db).readReceiptUnits(scope, [...saved.keys()])
  const entries = recorded.flatMap(({ entry }, index) => {
    const current = checked[index]!
    const omission = receiptQuoteOmission(current)
    if (omission) {
      const { fixed_rule: _fixedRule, ...safe } = entry
      if (current.quote_unavailable_reason === 'NO_AI' || visible.get(entry.unit_id)) {
        return [{ ...safe, wording: '', quote_omission: omission }]
      }
    }
    const assertion = visible.get(entry.unit_id)
    return assertion && assertion.source_state !== 'inactive' ? [entry] : []
  })
  return { entries, withheld: saved.size - entries.length }
}

function projectPassSaves(entries: Array<Record<string, unknown>>, inTurnEntries: InTurnEntry[]) {
  const passOutcomes = savedOutcomes(entries)
  const byId = new Map(inTurnEntries.map(entry => [entry.unit_id, entry]))
  let duplicates = 0
  for (const key of ['saved', 'changed', 'confirmed'] as const) {
    passOutcomes[key] = passOutcomes[key].filter(entry => {
      const earlier = entry.unit_id ? byId.get(entry.unit_id) : undefined
      if (!earlier) return true
      duplicates++
      if (entry.quote_omission) {
        earlier.wording = ''
        earlier.quote_omission = entry.quote_omission
        delete earlier.fixed_rule
      } else if (entry.fixed_rule && !earlier.fixed_rule && !earlier.quote_omission) {
        earlier.fixed_rule = { ...entry.fixed_rule, wording: entry.value }
      }
      return false
    })
  }
  return { passOutcomes, duplicates }
}

export async function readRecordedChatMemoryPass(db: Kysely<Database>, scope: ThreadScope & { jobId: string }) {
  const job = await db.selectFrom('prepared_job as job')
    .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'job.tenant_id')
      .on(sql<boolean>`turn.id::text = job.source_job_id`))
    .innerJoin('chat_threads as thread', join => join.onRef('thread.tenant_id', '=', 'turn.tenant_id')
      .onRef('thread.id', '=', 'turn.thread_id'))
    .select(['job.metrics_json', 'turn.id as turn_id', 'turn.agent_session_id'])
    .where('job.tenant_id', '=', scope.tenantId).where('job.id', '=', scope.jobId)
    .where('job.job_version', '=', 'chat_memory_pass').where('job.source_job_table', '=', 'chat_turn')
    .where('thread.id', '=', scope.threadId)
    .where('turn.requested_by_user_id', '=', scope.userId).where('thread.owner_user_id', '=', scope.userId)
    .where(sql<boolean>`job.metrics_json->'memory_pass'->>'thread_id' = thread.id::text`)
    .where(sql<boolean>`job.metrics_json->'memory_pass'->>'requested_by_user_id' = ${scope.userId}`)
    .where('job.status', 'not in', ['pending', 'running', 'retry_scheduled'])
    .executeTakeFirst()
  if (!job?.agent_session_id) return null
  const source = (await readableReceiptTurns(db, scope, [job.turn_id])).get(job.turn_id)
  if (source?.sessionId !== job.agent_session_id) return null
  const metadata = object(job.metrics_json?.memory_pass)
  const run = typeof metadata.pass_run_id === 'string'
    ? await runDetailsReadMemoryPassRun(agentSessionScope(scope.tenantId, db), job.agent_session_id, job.turn_id, metadata.pass_run_id)
    : null
  const result = run ? await loadMemoryPassResult(db, scope.tenantId, run.id) : {}
  const inTurn = await readSavedInTurn(db, scope, { turnId: job.turn_id,
    sessionId: job.agent_session_id, runId: metadata.source_run_id, noAi: source.noAi })
  if (!Array.isArray(result.entries) && !inTurn.entries.length && !inTurn.withheld) return null
  const checked = await recheckHistoricalMemoryReceiptEntries(db, scope,
    Array.isArray(result.entries) ? result.entries.map(object) : [], source.noAi)
  const { entries, withheld } = await visibleReceiptEntries(db, scope, checked)
  const rejected = rejectedOutcomes(entries).map(entry => ({
    outcome: 'rejected', ...entry,
  }))
  const { passOutcomes } = projectPassSaves(entries, inTurn.entries)
  const clarification = await readableAgreementQuestions(db, scope, entries)
  const recorded = Object.entries(passOutcomes).flatMap(([outcome, group]) => group.map(entry => ({
    outcome, kind: entry.kind, scope: entry.scope, value: entry.value,
    ...(entry.quote_omission ? { quote_omission: entry.quote_omission } : {}),
    ...(entry.fixed_rule ? { fixed_rule: { ...entry.fixed_rule, applicability: 'historical_receipt' } } : {}),
  })))
  return [...rejected, ...recorded, ...clarification.visible.map(value => ({ outcome: 'open_question', value })),
    ...inTurn.entries.map(({ wording, unit_id: _unitId, fixed_rule, ...entry }) => ({
    ...entry, outcome: 'saved_in_turn', value: wording,
    ...(fixed_rule ? { fixed_rule: { rule_number: fixed_rule.rule_number, valid_from: fixed_rule.valid_from,
      valid_until: fixed_rule.valid_until, applicability: 'historical_receipt' } } : {}),
  })), ...Array.from({ length: inTurn.withheld }, () => ({
    outcome: 'withheld', value: '', reason: 'The in-turn receipt source is no longer readable in this context.',
  })), ...Array.from({ length: withheld }, () => ({
    outcome: 'withheld', value: '', reason: 'The fixed rule is no longer readable in this context.',
  }))]
}

/** A frozen memory carrier is replayable only while its historical wording can still be read. */
export async function revalidateStoredMemoryReceiptQuotes(
  db: Kysely<Database>, scope: ThreadScope, receipts: readonly unknown[]
) {
  const wordingByJob = new Map<string, Set<string>>()
  for (const receipt of receipts) {
    const passes = object(receipt).passes
    for (const row of Array.isArray(passes) ? passes : []) {
      const pass = object(row)
      const wording = ['saved', 'changed', 'confirmed', 'rejected', 'saved_in_turn'].flatMap(key =>
        Array.isArray(pass[key]) ? pass[key].flatMap((raw: unknown) => {
          const entry = object(raw)
          const text = key === 'saved_in_turn' ? entry.wording : entry.value
          return typeof text === 'string' && text ? [text] : []
        }) : [])
      if (!wording.length) continue
      const jobId = typeof pass.read_ref === 'string' ? pass.read_ref.replace(/^memory_receipt:/, '') : ''
      if (!unitIdPattern.test(jobId)) return false
      const seen = wordingByJob.get(jobId) ?? new Set<string>()
      for (const text of wording) seen.add(text)
      wordingByJob.set(jobId, seen)
    }
  }
  const current = await Promise.all([...wordingByJob].map(async ([jobId, oldWording]) => {
    const outcomes = await readRecordedChatMemoryPass(db, { ...scope, jobId })
    if (outcomes?.some(row => 'quote_omission' in row && row.quote_omission === receiptQuoteOmissionText.NO_AI)) return false
    const admitted = new Set((outcomes ?? []).flatMap(row => 'value' in row && row.value ? [row.value] : []))
    return [...oldWording].every(text => admitted.has(text))
  }))
  return current.every(Boolean)
}

/** Terminal receipts are acknowledged on the existing pass job, never in human chat content. */
export async function readChatMemoryPassReceipt(db: Kysely<Database>, scope: ThreadScope & { turnId: string }) {
  return db.transaction().execute(async trx => {
    const current = await trx.selectFrom('chat_turn').select('created_at').where('tenant_id', '=', scope.tenantId)
      .where('id', '=', scope.turnId).where('thread_id', '=', scope.threadId)
      .where('requested_by_user_id', '=', scope.userId).executeTakeFirst()
    if (!current) return null
    const jobs = await trx.selectFrom('prepared_job').select(['id', 'status', 'source_job_id', 'metrics_json', 'error_json', 'updated_at'])
      .where('tenant_id', '=', scope.tenantId).where('job_version', '=', 'chat_memory_pass')
      .where('source_job_table', '=', 'chat_turn').where('source_job_id', '!=', scope.turnId)
      // A quick follow-up can have been submitted before the earlier turn enqueued its pass.
      .where(eb => eb.exists(eb.selectFrom('chat_turn as earlier').select('earlier.id')
        .where(sql<boolean>`earlier.id::text = prepared_job.source_job_id`).where('earlier.tenant_id', '=', scope.tenantId)
        .where('earlier.thread_id', '=', scope.threadId).where('earlier.requested_by_user_id', '=', scope.userId)
        .where('earlier.created_at', '<=', current.created_at)))
      .where(sql<boolean>`metrics_json->'memory_pass'->>'thread_id'=${scope.threadId}`)
      .where(sql<boolean>`metrics_json->'memory_pass'->>'requested_by_user_id'=${scope.userId}`)
      .where(sql<boolean>`(metrics_json->>'receipt_delivered_turn_id' is null or metrics_json->>'receipt_delivered_turn_id'=${scope.turnId})`)
      .orderBy('created_at').orderBy('id').forNoKeyUpdate().execute()
    const readableTurns = await readableReceiptTurns(trx, scope, jobs.flatMap(job => job.source_job_id ? [job.source_job_id] : []))
    const passes: Array<Record<string, any>> = []
    for (const job of jobs) {
      const running = ['pending', 'running', 'retry_scheduled'].includes(job.status) || (job.metrics_json.receipt_delivered_turn_id !== scope.turnId && job.updated_at > current.created_at)
      const metadata = object(job.metrics_json.memory_pass)
      const source = job.source_job_id ? readableTurns.get(job.source_job_id) : undefined
      const inTurn = source && job.source_job_id
        ? await readSavedInTurn(trx, scope, { ...source, turnId: job.source_job_id, runId: metadata.source_run_id })
        : { entries: [], withheld: 0 }
      const passRun = !running && source && job.source_job_id && typeof metadata.pass_run_id === 'string'
        ? await runDetailsReadMemoryPassRun(agentSessionScope(scope.tenantId, trx), source.sessionId, job.source_job_id, metadata.pass_run_id)
        : null
      const result = passRun ? await loadMemoryPassResult(trx, scope.tenantId, passRun.id) : {}
      const pass = object(result.pass)
      const entries = Array.isArray(result.entries) ? result.entries.map(object) : []
      const checked = await recheckHistoricalMemoryReceiptEntries(trx, scope, entries, source?.noAi)
      const visible = await visibleReceiptEntries(trx, scope, checked)
      const clarification = await readableAgreementQuestions(trx, scope, visible.entries)
      const openQuestion = clarification.present ? clarification.visible.join('\n')
        : source?.noAi || checked.some(receiptQuoteOmission) ? null : result.open_question
      const rejected = rejectedOutcomes(visible.entries)
      const { passOutcomes: outcomes, duplicates } = projectPassSaves(visible.entries, inTurn.entries)
      const outcomeCount = outcomes.saved.length + outcomes.changed.length + outcomes.confirmed.length
      passes.push({ turn_ref: job.source_job_id, status: running ? 'running' : pass.status ?? 'failed',
        ...(inTurn.entries.length ? { saved_in_turn: inTurn.entries } : {}),
        ...(inTurn.withheld ? { saved_in_turn_withheld: inTurn.withheld } : {}),
        ...(running ? {} : !source ? { status: 'unavailable', failed_reason: 'The source turn is no longer available for AI use.' }
          : { entry_count: Array.isArray(result.entries)
            ? entries.length + inTurn.entries.length + inTurn.withheld - duplicates : null,
          rejected, ...outcomes,
          entry_count_shown: rejected.length + outcomeCount + inTurn.entries.length + clarification.visible.length,
          ...(visible.withheld ? { fixed_rules_withheld: visible.withheld } : {}),
          ...(Array.isArray(result.entries) || inTurn.entries.length ? { read_ref: `memory_receipt:${job.id}` } : {}),
          failed_reason: pass.failed_reason ?? object(job.error_json).failed_reason ?? null,
          ...(typeof openQuestion === 'string' && openQuestion ? { open_question: openQuestion } : {}),
          reply_promise_unbacked: pass.reply_promise_unbacked === true }) })
      if (!running && job.metrics_json.receipt_delivered_turn_id !== scope.turnId) await trx.updateTable('prepared_job').set({ metrics_json:
        sql`metrics_json || ${JSON.stringify({ receipt_delivered_turn_id: scope.turnId })}::jsonb` })
        .where('tenant_id', '=', scope.tenantId).where('id', '=', job.id).execute()
    }
    if (!passes.length) return null
    return { instruction_authority: false, as_of: new Date().toISOString(), passes, shown: passes.length, of: jobs.length }
  })
}
