import { currentKnowledgeRead, logKnowledgeDelivery } from '../../observability/logolytics'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import type { Database } from '../../config/database'
import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { pageDevelopmentCandidates } from '../../db/repositories/atomicUnitKnowledge'
import { readTaskContactIds } from '../../db/repositories/taskContacts'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { agreementQualifierSchema, DecisionStructuredValueSchema, isDevelopmentSubjectType } from '../atomic-units/AtomicUnitTypes'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { KnowledgeAtomicReadGateway } from './KnowledgeAtomicReadGateway'
import { developmentNamedObjects } from './developmentQueryRoute'
import { developmentExactAction, developmentKnowledgeFields, type DevelopmentActionTarget } from './developmentKnowledgeRelevance'

export const developmentKnowledgeBeforeActionSchema = z.object({
  schema: z.literal('sara.knowledge-door.before-action.v1'),
  category: z.literal('dev'),
  role: z.string().trim().min(1),
  objects: z.array(z.object({
    type: z.enum(['file', 'card', 'step', 'subplan', 'topic', 'object']),
    key: z.string().trim().min(1),
  }).strict()),
  question: z.string(),
  source_state: z.literal('inactive').optional(),
  after_ref: z.string().min(1).optional(),
}).strict()

export type DevelopmentKnowledgeBeforeActionInput =
  Omit<z.infer<typeof developmentKnowledgeBeforeActionSchema>, 'schema' | 'category'> & { batch?: true }

/** Internal input from the canonical task executor after it has authorized the update. */
export type TaskAgreementBeforeActionInput = {
  action: 'task_update'
  actor: { tenantId: string; userId: string }
  taskId: string
  turnId?: string
}

export class DevelopmentKnowledgeAccessDeniedError extends Error {}

const asString = (value: unknown) => typeof value === 'string' ? value : null
const contextCharacters = 10_000
const searchPath = '/internal/knowledge/v1/search'

function knowledgeFields(record: Record<string, unknown>) {
  return record.development_notice_fields as Record<string, unknown> | undefined
    ?? developmentKnowledgeFields(record.qualifiers)
}

function fullDevelopmentTextRef(fields: Record<string, unknown>) {
  return fields.truncated === true
    ? asString(fields.full_text_ref) ?? (typeof fields.event_id === 'string' ? `ledger:${fields.event_id}` : null)
    : null
}

function knowledgeLine(record: Record<string, unknown>) {
  const fields = knowledgeFields(record)
  const sources = record.sources as Array<Record<string, unknown>>
  const source = sources?.[0]
  const planRef = asString(fields.source_ref)
  const statement = record.value as { value?: unknown } | undefined
  const fullText = fullDevelopmentTextRef(fields)
  const kind = asString(record.development_kind) ?? asString(record.label_key) ?? 'Knowledge'
  const roleKey = fields.kind === 'rolenote' ? asString(fields.rule_key) : null
  const subjectKey = asString(record.development_subject_key)
  const strings = (value: unknown) => (Array.isArray(value) ? value : [value])
    .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  const targets = (record.development_action_targets as DevelopmentActionTarget[] | undefined) ?? []
  const cards = [...new Set([...(record.development_subject_type === 'dev_card' ? strings(subjectKey) : []),
    ...strings(fields.card), ...strings(fields.cards), ...targets.filter(target => target.type === 'dev_card').map(target => target.key)])]
  const paths = [...new Set([...strings(fields.paths), ...targets.filter(target => target.type === 'dev_file').map(target => target.key)])]
  const issueId = asString(fields.issue_id)
  const subject = cards[0] ? `Karte ${cards[0]}` : paths[0] ? `File ${paths[0]}` : subjectKey ? `Topic ${subjectKey}` : ''
  // Some older Ledger projections only carry the internal issue event key.
  const readableIssue = issueId && /^\d+$/u.test(issueId) ? `#${issueId}` : ''
  const handle = roleKey ?? [subject, kind, readableIssue].filter(Boolean).join(' ')
  const storedWording = asString(statement?.value)
  // Older Ledger projections appended a machine locator to the stored excerpt.
  const wording = fields.truncated === true
    ? storedWording?.replace(/ …\[gekürzt, Volltext: ledger:evt_[0-9a-f]{20,32}\]$/u, '') ?? null
    : storedWording
  const match = asString(record.development_structure_match)
  const words = strings(record.development_match_words)
  const reason = match ? `Matches ${match}`
    : record.development_needs_words ? ['Matched words', words.join(', ')].filter(Boolean).join(': ')
      : record.development_stage === 'binding' ? 'Binding rule for the session' : 'Requested record'
  const scope = [
    ...(roleKey ? [`role: ${roleKey.split('/')[0]}`] : []),
    ...cards.map(card => `card: ${card}`),
    ...paths.map(path => `file: ${path}`),
  ].join(', ') || subject
  return {
    ref: String(record.ref), handle, reason, scope,
    version: planRef?.split('@').at(-1) ?? (typeof source?.source_version === 'number' ? String(source.source_version) : asString(source?.source_version)),
    valid_from: asString(record.valid_from),
    valid_until: asString(record.valid_until),
    source_ref: planRef ?? asString(source?.source_ref),
    label: asString(record.label_key),
    kind: asString(record.development_kind),
    subject: { type: asString(record.development_subject_type), key: asString(record.development_subject_key) },
    stage: asString(record.development_stage),
    status: asString(record.status),
    lifecycle_state: asString(record.lifecycle_state),
    source_state: asString(record.source_state),
    observed_at: asString(record.observed_at),
    wording,
    author: asString(fields.author),
    author_kind: asString(fields.author_kind),
    author_form: asString(fields.author_form),
    rule_key: asString(fields.rule_key),
    role_note: fields.kind === 'rolenote',
    owner_pin: record.development_owner_pin === true,
    pin_in_scope: record.development_pin_in_scope === null ? null : record.development_pin_in_scope === true,
    issue_id: asString(fields.issue_id),
    outcome: asString(fields.outcome),
    ...(record.lifecycle_notice === true ? { lifecycle_notice: true } : {}),
    ...(record.lifecycle_notice === true || record.retired_at ? { retired_at: asString(record.retired_at) } : {}),
    ...(record.retired_recorded_at ? { retired_recorded_at: asString(record.retired_recorded_at) } : {}),
    ...(fullText ? { full_text_ref: fullText } : {}),
  }
}

/** Match the hook's rendered row budget, counting Unicode characters and its trailing newline. */
function lineCharacters(record: Record<string, unknown>) {
  const { handle, reason, scope, kind, valid_until, wording } = knowledgeLine(record)
  const length = typeof record.topic_wording_length === 'number' ? record.topic_wording_length : [...(wording ?? '')].length
  return length + [...`- ${handle} | ${kind ?? 'Knowledge'} | ${reason} | ${scope} | valid until ${valid_until ?? 'open'}\n\n`].length
}

type DevelopmentChatRead = {
  turnId?: string
  replayRefs?: readonly string[]
  page?: { tokens: number; lineTokens: (row: ReturnType<typeof knowledgeLine>) => number }
}

function pageChatDevelopment(ordered: Record<string, unknown>[], startRef: string, page: NonNullable<DevelopmentChatRead['page']>) {
  const fixed = ordered.filter(record => record.development_stage !== 'text')
  const budgeted = ordered.filter(record => record.development_stage !== 'binding' &&
    ['dev.rule', 'dev.decision', 'dev.issue', 'dev.finding'].some(label => record.label_key === label) &&
    isDevelopmentSubjectType(record.development_subject_type) && typeof record.development_subject_key === 'string' &&
    typeof (record.value as { value?: unknown } | undefined)?.value === 'string')
  // Match the Chat packer: structure spends tokens before text and an oversized next line stops the page.
  const selected = pageDevelopmentCandidates(budgeted, {
    characters: page.tokens, lineCharacters: record => page.lineTokens(knowledgeLine(record)), includeOversized: false,
  })!
  const records = [...fixed, ...selected.records.filter(record => record.development_stage === 'text')]
  const omitted = budgeted.slice(selected.records.length).filter(record => record.development_stage === 'text')
  return {
    records,
    ...(omitted.length ? { nextRef: String(records.at(-1)?.ref ?? startRef) } : {}),
    omitted: {
      refs: omitted.map(record => String(record.ref)),
      fullTextRefs: omitted.flatMap(record => {
        const ref = fullDevelopmentTextRef(knowledgeFields(record))
        return ref ? [ref] : []
      }),
    },
  }
}

async function readTaskAgreements(
  db: Kysely<Database>, input: TaskAgreementBeforeActionInput, signal?: AbortSignal,
) {
  const started = performance.now()
  const gateway = new KnowledgeAtomicReadGateway(db)
  // Unreadable contacts are reported as not checked; the change they advise on still happens.
  const contactIds = await readTaskContactIds(db, input.actor.tenantId, input.taskId).catch(() => null)
  const subjects: Array<{ type: 'task' | 'contact'; id: string }> = [
    { type: 'task', id: input.taskId },
    ...(contactIds ?? []).map(id => ({ type: 'contact' as const, id })),
  ]
  const label = 'chat.confirmed_decision'
  const reads = await Promise.all(subjects.map(async subject => {
    const scope = subject.type === 'task' ? 'Task being updated' : 'Linked contact'
    const result = await gateway.readExactSubject({
      ...input.actor, subject, label, sourceState: 'active', signal,
    }).then(page => ({ status: 'read' as const, page }), () => ({ status: 'not_checked' as const }))
    if (result.status === 'not_checked') return { check: { scope, status: 'not_checked' }, records: [] }
    if (!result.page) return { check: { scope, status: 'unavailable' }, records: [] }
    const page = result.page
    const records = page.records.flatMap(record => {
      if (!agreementQualifierSchema.safeParse(record.qualifiers).success) return []
      const decision = DecisionStructuredValueSchema.safeParse(record.value)
      const wording = decision.success ? decision.data.fields.summary : null
      return [{
        reason: `Matches the ${scope.toLowerCase()}`,
        // A task may have several contacts: each agreement says which one it is about.
        subject_ref: `${subject.type}:${subject.id}`,
        // The stored decision carries any alternative in its original wording.
        scope, valid_until: asString(record.valid_until), alternative: null,
        wording: wording === null ? null : redactSensitiveText(wording),
        confirmation: record.confirmation_state,
        sources: record.sources,
        ...(record.contested === true ? { contested: true } : {}),
      }]
    })
    const check = {
      scope,
      status: page.exactSubject?.complete && records.every(record => record.wording !== null) ? 'complete' : 'partial',
      omitted_count: page.omittedCount,
      count: records.length,
      read: {
        tool: 'workspace_read',
        arguments: { domain: 'knowledge', read_mode: 'object', answer_contract: 'list', subject, label },
      },
    }
    return { check, records }
  }))
  const checks = [
    ...reads.map(({ check }) => check),
    ...(contactIds ? [] : [{ scope: 'Linked contact', status: 'not_checked' }]),
  ]
  const records = reads.flatMap(read => read.records).map((record, index) => ({
    handle: `Agreement ${index + 1}`, ...record,
  }))
  console.info(`dev_knowledge_read ${JSON.stringify({
    ts: new Date().toISOString(), action: input.action, source: 'chat',
    ...(input.turnId ? { turn_id: input.turnId } : {}),
    named_objects: subjects.length, door_read: checks.every(check => check.status !== 'not_checked'),
    tenant_is_owner: input.actor.tenantId === SARA_OWNER_TENANT_ID, shown: records.length,
    door_ms: Math.round(performance.now() - started),
    subject_checks: checks.map(({ scope, status }) => ({ scope, status })),
  })}`)
  return { advisory: true, checks, records }
}

/** Select within the gateway's admitted scope, with explicit reads for omitted rows and history. */
export function readDevelopmentKnowledgeBeforeAction(
  db: Kysely<Database>, input: TaskAgreementBeforeActionInput, signal?: AbortSignal,
): ReturnType<typeof readTaskAgreements>
export function readDevelopmentKnowledgeBeforeAction(
  db: Kysely<Database>, input: DevelopmentKnowledgeBeforeActionInput, signal?: AbortSignal,
  chat?: DevelopmentChatRead, runtimeTimings?: Record<string, number>, pendingRefs?: readonly string[],
): ReturnType<typeof readDevelopmentCandidates>
export function readDevelopmentKnowledgeBeforeAction(
  db: Kysely<Database>, input: DevelopmentKnowledgeBeforeActionInput | TaskAgreementBeforeActionInput,
  signal?: AbortSignal, chat?: DevelopmentChatRead, runtimeTimings?: Record<string, number>, pendingRefs?: readonly string[],
) {
  return 'action' in input ? readTaskAgreements(db, input, signal) : readDevelopmentCandidates(db, input, signal, chat, runtimeTimings, pendingRefs)
}

async function readDevelopmentCandidates(
  db: Kysely<Database>, input: DevelopmentKnowledgeBeforeActionInput, signal?: AbortSignal,
  chat?: DevelopmentChatRead, runtimeTimings?: Record<string, number>, pendingRefs?: readonly string[],
) {
  const started = performance.now()
  const actor = getDatabaseTenantContext()
  if (!actor?.tenantId || !actor.userId) throw new DevelopmentKnowledgeAccessDeniedError()
  const { question, role } = input
  const named = developmentNamedObjects(question)
  const objects = input.objects.length
    ? [...input.objects, ...named.filter(object => (object.type === 'step' || object.type === 'file')
      && !input.objects.some(existing => existing.type === object.type && existing.key === object.key))]
    : named.some(object => object.type === 'card' || object.type === 'file') ? named : []
  const sourceState = input.source_state ?? 'active'
  const request = {
    schema: 'sara.knowledge-door.before-action.v1', category: 'dev', question, role, objects,
    ...(input.source_state ? { source_state: input.source_state } : {}),
  } satisfies z.infer<typeof developmentKnowledgeBeforeActionSchema>
  const exactRecord = !question && input.after_ref === undefined && objects.length === 1 && objects[0]?.type === 'object'
    && /^atomic_unit:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(objects[0].key)
  const chatPage = role === 'planner' && objects.length === 0 && sourceState === 'active' && !chat?.replayRefs ? chat?.page : undefined
  // The directly selected obligations are indivisible. Only the remainder is paged.
  const firstActionPage = sourceState === 'active' && input.after_ref === undefined &&
    Boolean(developmentExactAction(objects)) &&
    !objects.some(object => object.type === 'object' && object.key.startsWith('atomic_unit:'))
  const result = await new KnowledgeAtomicReadGateway(db).read({
    tenantId: actor.tenantId, userId: actor.userId, question, category: 'dev', sourceState, signal,
    ...(input.batch ? { developmentBatch: true, pendingRefs } : {}),
    developmentRelevance: { role, objects }, developmentReplayRefs: chat?.replayRefs,
    ...(!chat && !exactRecord ? {
      developmentPage: { afterRef: input.after_ref, characters: firstActionPage ? Infinity : contextCharacters, lineCharacters },
    } : {}),
    ...(chatPage ? { developmentChatPage: (ordered, startRef) => pageChatDevelopment(ordered, startRef, chatPage) } : {}),
  })
  if (!result) throw new DevelopmentKnowledgeAccessDeniedError()

  const pageStarted = runtimeTimings ? performance.now() : 0
  const oversizedRef = input.batch ? undefined : result.developmentPage?.oversizedRef
  let bindingCount = 0
  let textCount = 0
  const records = result.records.map(record => {
    const line = knowledgeLine(record)
    if (line.stage === 'binding') bindingCount++
    if (line.stage === 'text') textCount++
    return line.ref === oversizedRef ? { ...line, wording: null } : line
  })
  const explicitQuestion = sourceState === 'inactive'
  const resolvedCount = result.developmentInactiveMatching ?? 0
  const resolvedShown = explicitQuestion ? records.length : 0
  const olderOmitted = explicitQuestion ? 0 : resolvedCount
  const fullTextRefs = [...new Set([
    ...records.flatMap(record => record.full_text_ref ? [record.full_text_ref] : []),
    ...(result.developmentChatOmitted?.fullTextRefs ?? []),
  ])]
  const resolved = olderOmitted > 0 ? {
    count: olderOmitted,
    path: searchPath,
    request: { ...request, source_state: 'inactive' as const },
  } : null
  const page = result.developmentPage?.nextRef ? {
    count: result.developmentPage.remaining,
    ...(result.developmentPage.mechanicalCount === undefined ? {} : { mechanical_count: result.developmentPage.mechanicalCount }),
    ...(result.developmentPage.uncounted_stages ? { uncounted_stages: result.developmentPage.uncounted_stages } : {}),
    path: searchPath,
    request: { ...request, after_ref: result.developmentPage.nextRef },
  } : null
  const fullRecord = oversizedRef ? {
    ref: oversizedRef,
    path: searchPath,
    request: { ...request, question: '', objects: [{ type: 'object' as const, key: oversizedRef }] },
  } : null
  const bindingUnrelated = result.developmentBindingUnrelated ? {
    count: result.developmentBindingUnrelated.count,
    path: searchPath,
    request: { ...request, after_ref: result.developmentBindingUnrelated.afterRef },
  } : null
  const continuation = resolved || page || fullRecord || bindingUnrelated || fullTextRefs.length > 0
    ? { resolved, full_text_refs: fullTextRefs, ...(page ? { page } : {}),
      ...(bindingUnrelated ? { binding_unrelated: bindingUnrelated } : {}),
      ...(fullRecord ? { full_record: fullRecord } : {}) }
    : null
  const omitted = olderOmitted + (page?.count ?? 0) + (bindingUnrelated?.count ?? 0)
    + records.filter(record => record.full_text_ref || record.ref === oversizedRef).length
  let phases: Record<string, number> | undefined
  if (runtimeTimings) {
    const vocabularyMatch = runtimeTimings['knowledge.atomic.vocabulary_match_ms'] ?? 0
    const rank = runtimeTimings['knowledge.atomic.rank_ms'] ?? 0
    const gatewayPage = runtimeTimings['knowledge.atomic.page_build_ms'] ?? 0
    const chatOrigins = runtimeTimings['knowledge.atomic.chat_origins_ms'] ?? 0
    // The snapshot includes all four phases. Attribute chat provenance to page building.
    phases = {
      'knowledge.atomic.admitted_set_ms': (runtimeTimings['knowledge.atomic.snapshot_ms'] ?? 0)
        - vocabularyMatch - rank - gatewayPage - chatOrigins,
      'knowledge.atomic.vocabulary_match_ms': vocabularyMatch,
      'knowledge.atomic.rank_ms': rank,
      'knowledge.atomic.page_build_ms': gatewayPage + chatOrigins + performance.now() - pageStarted,
    }
  }
  const delivery = currentKnowledgeRead()
  if (delivery) logKnowledgeDelivery(delivery, 'page', 'ready', 'page_built', undefined, {
    revisionId: result.revision, units: records.length, count: omitted,
  })
  if (!chat?.replayRefs) console.info(`dev_knowledge_read ${JSON.stringify({
    ts: new Date().toISOString(), omitted, continuation: continuation !== null, named_objects: objects.length,
    ...(chat?.turnId ? { turn_id: chat.turnId, source: 'chat' } : {}),
    door_read: true, resolved_shown: resolvedShown, resolved_count: resolvedCount,
    resolved_named: resolved !== null || explicitQuestion, explicit_question: explicitQuestion,
    tenant_is_owner: actor.tenantId === SARA_OWNER_TENANT_ID, shown: records.length,
    door_ms: Math.round(performance.now() - started), budget_hit: page !== null || fullRecord !== null,
    uncounted_stages: page?.uncounted_stages ?? [], binding_unrelated: bindingUnrelated?.count ?? 0,
    ...(page?.mechanical_count === undefined ? {} : { mechanical_omitted: page.mechanical_count }),
    ...(phases ? { runtime_timings: phases } : {}),
    ...(chat ? { binding_count: bindingCount, text_count: textCount + (result.developmentChatOmitted?.refs.length ?? 0) } : {}),
  })}`)
  return {
    ...(input.batch ? {
      total: result.developmentPage?.total ?? result.developmentPage?.orderedRefs?.length ?? records.length,
      contextRefs: result.developmentPage?.contextRefs ?? records.map(row => row.ref),
    } : {}),
    records, revision: result.revision, source_state: sourceState, complete: continuation === null, continuation,
    omitted_count: omitted, resolved_count: resolvedCount, resolved_shown: resolvedShown,
    coverage: { scope: 'admitted' as const, admission_exclusions: result.omittedCount },
    embedding_coverage: result.embeddingCoverage ?? { status: 'unknown', eligible: null, indexed: null, missing: null,
      reason: 'ADMITTED_POPULATION_UNAVAILABLE' },
    ...(result.developmentChatOmitted ? { development_chat_omitted_refs: result.developmentChatOmitted.refs } : {}),
  }
}
