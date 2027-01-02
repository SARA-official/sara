import { liveRead } from '../../../services/chat/liveRead'
import { withChatRead } from '../../../observability/logolytics'
import { withFilledPages, withKnowledgeFirstPage } from '../../../services/read-adapters/knowledgeFirstPage'
import type { ProgramWrites } from '../runtime/recoveredProgramView'
import { refreshTranscriptStart } from './transcriptCursor'
import { knowledgeSourceRefs, knowledgeView } from '../runtime/knowledgePresentation'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { normalizeReadForm, rememberNormalizationRepairSnapshot } from '../../../ai-runtime/tools/ToolCallNormalizer'
import type { ReadRepair } from '../../../ai-runtime/tools/unambiguousRead'
import { isChatPath, issuedRunSummary, resolveChatPath } from '../tools/executor/chatPaths'
import { forgetWithheldSources, rememberedWorkspaceSources } from '../tools/executor/references'
import { chatReadScope, chatReadSelectors, mailHeaderFields, resolveNow } from './chatReads'
import { reportsGap } from './programCoverage'
import { readReplacedDevelopment, recheckDevelopment, type ReplacedEntry } from '../runtime/knowledgePage'
import type { ChangedEntry } from '../session/replacedEntries'
import { readOwnKnowledgeChanges } from '../../../db/operations/chatOwnKnowledge'
import { readOwnRemovedRecords } from '../../../db/operations/chatOwnRecords'
import { sourceRefusal } from '../../../db/operations/sourceRefusal'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import { directMailCoverage, type MailObservation } from '../runtime/mailCoverage'
import { readableRecords } from '../start/previousRecords'
import { directReadEvidence, refusedIds, withheldPageCode, withoutRefusedEntries, workspaceEvidence } from './readEvidence'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { CanonicalAgentExecutorInput, CanonicalAgentExecutorContext } from '../tools/executor/shared'
import { dispatchCanonicalNativeTool } from '../runtime/tool-execution/canonicalToolDispatch'
import { beginStepRecord, settleStepRecord } from '../runtime/stepRecovery'
import { admitChatExecutionCarrier, CHAT_EXECUTE } from '../runtime/toolSchemaProjection'
import { parseCanonicalAgentToolError } from '../tools/contracts/errors'
import { projectCanonicalWriteResult } from '../tools/contracts/writeResult'
import { getCanonicalAgentToolRegistryEntry } from '../tools/registry'
import { calculateCanonicalAgentValue, type CalculatorPayload } from '../tools/executor/calculatorTools'
import { assertCurrentChatSdkRun } from '../tools/executor/capabilityTools'
import { validationError } from '../tools/executor/errors'
import { applyExecutionToolErrorContract } from '../tools/executor/executionToolErrors'
import {
  codeModeSafetyProfile, isSdkChatWriteOperation, isSdkDealRead, loadSdkSurface, requireCodeModeSafetyArguments,
  requireCodeModeSafetyPins, requireCodeModeSafetyRunPin, requireSdkRunPin, sdkDateHelpers, workspaceReadArguments, type SdkSurfaceOptions,
} from './sdkSurface'
import { concurrentReadFact } from '../../../services/read-adapters/directReadWave'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { TenantAccessError, TenantAccessService } from '../../../services/TenantAccessService'
import { DEFAULT_TIME_ZONE, isValidTimeZone } from '@sara/contracts'
import { loadCanonicalPromptPreferences } from '../promptContext'
import { dayStartInstant } from '../../../services/contacts/attention/rules/workingDays'
import { TASK_OPEN_STATUSES, TASK_PRIORITIES, TASK_STATUSES } from '../../../config/workspaceTaskReadLimits'
import { INITIATIVE_STATUSES } from '../../../services/retrieval/InitiativeReadGatewayService'
import {
  JavaScriptReadLimitError, playgroundJavaScriptLimits, playgroundSdkConcurrentCalls, type JavaScriptReadBudget,
} from '../../../playground/javascriptContract'
import type { PlaygroundDocumentReadOptions } from '../../../artifacts/documents/tableService'
import { dataQuerySchema } from '../tools/schemas'
import { isChatThreadTenantVisible } from '../tools/executor/shared'
import { readableChatMemoryThreads } from '../../../db/repositories/atomicUnitContext'
import { WorkspaceNoteReadGateway } from '../../../services/read-adapters/WorkspaceNoteReadGateway'
import { EmailRetrievalGatewayService } from '../../../services/retrieval/EmailRetrievalGatewayService'
import { ChatReadGatewayService } from '../../../services/retrieval/ChatReadGatewayService'
import { ToolBrokerService } from '../../../toolbroker/ToolBrokerService'
import { parseToolBrokerSourceSetAuthorization } from '../../../toolbroker/ToolBrokerStoredSourceAuthorization'

type SdkAdapter = {
  executeTool: (input: CanonicalAgentExecutorInput, budget?: JavaScriptReadBudget) => Promise<string>
}

// The broker creates this map for one live turn only. It never contains a credential.
// The underlying durable broker receipt rechecks the original request and principal.
export function createProgramCursors() {
  return new Map<string, { brokerCursor: string; position?: string; operation: string; entity: string; scope: SdkCollectionDispatch['scope']; allPages: boolean; inFlight: boolean }>()
}
type SdkHostOptions = SdkSurfaceOptions & { chatCodeRun?: true; cursors?: ReturnType<typeof createProgramCursors>; predecessors?: Promise<boolean>; mayWrite?: () => Promise<boolean>; withSlot?: ReadSlots }

// Guest cursors are UUIDs. Sizing must include one without publishing it.
const SDK_CURSOR_SIZE_SAMPLE = '00000000-0000-4000-8000-000000000000'

export function sdkReadGrantFailure(error: unknown): string | undefined {
  let message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (message.startsWith('{')) {
    try {
      const refusal = JSON.parse(message)
      message = refusal?.error_code === 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' && typeof refusal.reason === 'string'
        ? refusal.reason : ''
    } catch { return undefined }
  }
  return message.match(/^SDK_(?:PROOF_PIN_MISSING|SURFACE_UNAVAILABLE|SERVER_PRINCIPAL_REQUIRED|PRINCIPAL_NOT_AUTHORIZED|CHAT_RUN_UNAVAILABLE|SOURCE_NOT_AUTHORIZED)(?=:|$)/)?.[0]
}

function isDateTool(name: string): boolean {
  return sdkDateHelpers.some(helper => helper === name)
}

// End boundaries are exclusive, so adjacent days and months remain correct across DST changes.
function dateCall(name: string, input: unknown, timeZone: string) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('SDK_DATE_ARGUMENTS_INVALID')
  const { instant, date } = input as Record<string, unknown>
  if (name === 'date.format') {
    if (typeof instant !== 'string' || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(instant)) throw new Error('SDK_DATE_INSTANT_INVALID')
    const parsed = new Date(instant)
    if (!Number.isFinite(parsed.getTime())) throw new Error('SDK_DATE_INSTANT_INVALID')
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(parsed).map(part => [part.type, part.value]))
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}`, timeZone, complete: true }
  }
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('SDK_DATE_INVALID')
  const parsed = new Date(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error('SDK_DATE_INVALID')
  const first = name === 'date.monthBounds' ? `${date.slice(0, 7)}-01` : date
  const next = new Date(`${first}T00:00:00.000Z`)
  if (name === 'date.monthBounds') next.setUTCMonth(next.getUTCMonth() + 1)
  else next.setUTCDate(next.getUTCDate() + 1)
  return { start: dayStartInstant(first, timeZone), endExclusive: dayStartInstant(next.toISOString().slice(0, 10), timeZone), timeZone, complete: true }
}

type BoundContext = Pick<CanonicalAgentExecutorContext, 'db' | 'input'>

type SdkReadReceipt = {
  call: number
  operation: string
  complete: boolean
  nextCursor: unknown
  resumeCursor: unknown
  rows: number | null
  reason?: string
  workspaceScope?: { entity: string; filters?: unknown; query?: string; selectors?: unknown }
}

type SdkCollectionDispatch = {
  entity: string
  list: boolean
  fields?: string[]
  resumeId?: string
  mode: { singlePage: boolean; query?: string }
  payload: Record<string, unknown>
  scope: NonNullable<SdkReadReceipt['workspaceScope']>
}

function collectionDispatch(name: string, args: Record<string, unknown>, chatWorkspaceReads: boolean,
  messageSentAt?: string): SdkCollectionDispatch | null {
  const shortcut = chatWorkspaceReads ? chatReadSelectors(name, args, messageSentAt) : undefined
  if (chatWorkspaceReads && (name === 'workspace_read' || shortcut)) {
    const read = shortcut ?? args.read as Record<string, unknown>
    const { page, ...selectors } = read
    if (page === 'next' && typeof args.nextCursor !== 'string') throw new Error('SDK_INVALID_CONTINUATION')
    return {
      entity: String(selectors.domain), list: false, resumeId: args.nextCursor as string | undefined,
      fields: name === 'mail.latest' && args.view === 'headers' ? mailHeaderFields : undefined,
      mode: { singlePage: true },
      payload: { ...selectors, ...(args.nextCursor ? { page: 'next' } : {}) },
      scope: chatReadScope(selectors),
    }
  }
  if (chatWorkspaceReads && isSdkDealRead(name)) {
    const { nextCursor, ...selectors } = args
    const payload = {
      ...selectors, capability_id: name, entity: 'deal',
      mode: name === 'crm.deal.search' ? 'search' : 'get_detail',
      coverage_goal: selectors.coverage_goal ?? (name === 'crm.deal.search' ? 'exhaustive' : 'bounded'),
      ...(nextCursor ? { page: 'next' } : {}),
    }
    return {
      entity: 'deal', list: false, fields: undefined, resumeId: nextCursor as string | undefined,
      mode: { singlePage: true }, payload, scope: { entity: 'deal', selectors },
    }
  }
  const list = name === 'tasks.list' || name === 'projects.list'
  const entity = name === 'tasks.list' ? 'task' : name === 'projects.list' ? 'initiative' : args.entity
  const taskOrProject = entity === 'task' || entity === 'initiative'
  if (!list && name !== 'data.query') return null
  if (!taskOrProject && (!chatWorkspaceReads || !dataQuerySchema.shape.entity.safeParse(entity).success)) return null
  const entityKey = entity as string

  const { entity: _entity, query, status, assignee, filter, cursor, nextCursor, page, limit, fields, ...native } = args
  if (list && (Object.keys(native).length || filter !== undefined || page !== undefined || args.entity !== undefined))
    throw new Error('SDK_COLLECTION_ARGUMENTS_INVALID')
  if (query != null && (typeof query !== 'string' || query.length > 200)) throw new Error('SDK_COLLECTION_QUERY_INVALID')
  if (status != null && (!taskOrProject || status !== (entity === 'task' ? 'open' : 'active'))) throw new Error('SDK_COLLECTION_STATUS_INVALID')
  if (assignee != null && (entity !== 'task' || assignee !== 'me')) throw new Error('SDK_COLLECTION_ASSIGNEE_INVALID')
  if (filter !== undefined && !Array.isArray(filter)) throw new Error('SDK_COLLECTION_FILTER_INVALID')
  if (fields !== undefined && (!list || !Array.isArray(fields) || fields.some(field => typeof field !== 'string')))
    throw new Error('SDK_COLLECTION_FIELDS_INVALID')
  const resumeId = cursor ?? nextCursor
  if ((cursor != null && nextCursor != null) || (resumeId != null && (typeof resumeId !== 'string' || !resumeId)) ||
      (page === 'next' && !resumeId))
    throw new Error('SDK_INVALID_CONTINUATION')
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 ||
      limit > (list ? 10 : 100) || page !== undefined))
    throw new Error('SDK_COLLECTION_LIMIT_INVALID')

  const text = typeof query === 'string' ? query.trim() : ''
  const conditions = (filter ?? []) as Array<{ field: string; comparison: string; value: unknown }>
  const has = (field: string) => conditions.some(condition => condition?.field === field)
  if ((status != null && has('status')) || (assignee != null && has('assignee')) || (text && has('text')))
    throw new Error('SDK_COLLECTION_FILTER_INVALID')
  const predicates = conditions.map(condition => entity === 'task' && condition?.field === 'status' &&
    condition.comparison === 'eq' && condition.value === 'open'
    ? { field: 'status', comparison: 'in', value: TASK_OPEN_STATUSES } : condition)
  if (taskOrProject && !has('status')) predicates.push({ field: 'status', comparison: 'in',
    value: entity === 'task' ? status === 'open' ? TASK_OPEN_STATUSES : TASK_STATUSES
      : status === 'active' ? ['active'] : INITIATIVE_STATUSES })
  if (entity === 'task' && !has('priority')) predicates.push({ field: 'priority', comparison: 'in', value: TASK_PRIORITIES })
  if (assignee === 'me') predicates.push({ field: 'assignee', comparison: 'eq', value: 'me' })
  if (text && entity !== 'initiative') predicates.push({ field: 'text', comparison: 'text', value: text })

  const nativePage = page === 'all' ? page : resumeId ? 'next' : page ?? { size: limit ?? (list ? 3 : 25) }
  const mode = { singlePage: nativePage !== 'all' && native.select !== 'count',
    ...(text && entity === 'initiative' ? { query: text } : {}) }
  return {
    entity: entityKey, list, fields: fields as string[] | undefined,
    resumeId: typeof resumeId === 'string' ? resumeId : undefined,
    mode,
    payload: { ...native, operation: 'data.query', entity: entityKey,
      domain: entity === 'event' ? 'calendar' : entityKey, filter: predicates, page: nativePage },
    scope: { entity: entityKey, filters: predicates, ...(mode.query ? { query: mode.query } : {}),
      ...(taskOrProject ? {} : { selectors: native }) },
  }
}

function collectionResult(
  collection: SdkCollectionDispatch,
  value: unknown,
  issueCursor: (brokerCursor: string) => string,
) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SDK_INVALID_DISPATCH_RESPONSE')
  const envelope = value as Record<string, unknown>
  if (typeof envelope.error_code === 'string') return envelope
  if (!Array.isArray(envelope.records)) throw new Error('SDK_COLLECTION_RECORDS_UNAVAILABLE')
  const refPrefix = `${collection.entity}:`
  const addressed = envelope.records.map((record: Record<string, unknown>) => {
    if (typeof record?.ref === 'string' && record.ref.startsWith(refPrefix))
      return { ...record, id: record.ref.slice(refPrefix.length) }
    if (collection.list || (collection.payload.operation === 'data.query' &&
      (collection.entity === 'task' || collection.entity === 'initiative')))
      throw new Error('SDK_COLLECTION_REFERENCE_UNAVAILABLE')
    return record
  })
  const nativeMeta = envelopeObject(envelope.read_adapter_meta)
  const complete = envelope.complete === true && !reportsGap(envelope) && !reportsGap(nativeMeta.read_outcome)
  const nextCursor = typeof envelope.nextCursor === 'string' ? issueCursor(envelope.nextCursor) : null
  const view = knowledgeView(envelope)
  if (view) return { ...view, complete: complete && view.complete, total: null, nextCursor }
  const total = typeof envelope.total === 'number' ? envelope.total : complete && !collection.resumeId ? addressed.length : null
  const { fields } = collection
  const items = fields
    ? addressed.map(record => Object.fromEntries(fields.map(field =>
        [field, Object.hasOwn(record, field) ? record[field] : null])))
    : addressed
  const page = { items, nextCursor, complete, total,
    source: { refs: addressed.flatMap(record => typeof record.ref === 'string' ? [record.ref] : []),
      limitations: envelope.limitations ?? [],
      ...(typeof envelope.reason === 'string' ? { reason: envelope.reason } : {}) } }
  if (collection.list) return page
  const { records: _records, ...metadata } = envelope
  return { ...metadata, ...(collection.payload.operation === 'data.query' ? { records: addressed } : {}), ...page }
}

function envelopeObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

const sourceUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const collectionSourceTypes = /^(task|initiative):/
/** Records and places with the name of their gate. */
const recordKinds = new Map([['task', 'task or initiative'], ['initiative', 'task or initiative'], ['contact', 'contact'], ['person', 'contact'], ['company', 'company'],
  ['note', 'note'], ['calendar_event', 'calendar event'], ['calendar', 'calendar'], ['routine', 'routine'], ['automation_run', 'routine']])

type ChatSdkReadScope = { tenantId: string; userId: string; threadId: string; sessionId: string; runId: string
  /** Lets a turn go on after it withdrew, corrected or deleted something it had read. */
  turnId?: string }
export type ChatSdkReadEvidence = {
  sourceRefs: string[]
  wikiReads: unknown[]
  noteBodies: string[]
  dealReceipts: string[]
}

/** References and the gate that refused, never content. `alone`: exactly these are refused, so a page can go out without them. The failed run stores the reason, see explainSourceRefusal. */
function refuseSources(gate: string, refs: readonly string[], entries?: ReadonlySet<string>, checked?: true, alone?: true): never {
  console.warn('[source check] refused', { gate, refs })
  // The stored reason has to be that of a refused source, never of one that merely stood beside it.
  const known = entries?.size ? [...entries].map(id => 'atomic_unit:' + id) : undefined
  throw Object.assign(sourceRefusal('SDK_SOURCE_NOT_AUTHORIZED', gate, known ?? refs, known ? undefined : checked), known ? { entries,
    // Such an entry was never bound to its stored row. Reading the page again gives the same.
    unbound: refs.some(ref => ref.startsWith('development:refused:')) } : alone && refs.length ? { sources: new Set(refs) } : {})
}

/** The references whose record the reader no longer finds. */
const without = (refs: readonly string[], found: readonly { id: string }[]) => {
  const ids = new Set(found.map(row => row.id.toLowerCase()))
  return refs.filter(ref => !ids.has(ref.slice(ref.indexOf(':') + 1).toLowerCase()))
}

async function assertWorkspaceSourcesCurrent(db: Kysely<Database>, actorScope: ChatSdkReadScope,
  refs: ReadonlySet<string>, wikiReads: readonly unknown[], noteBodies: readonly string[], signal?: AbortSignal,
  replaced?: Map<string, ReplacedEntry>) {
  const { tenantId, userId, threadId } = actorScope
  // A stored page of an object speaks for all its sources and falls with any of them.
  const alone = wikiReads.length ? undefined : true
  const refuse = (gate: string, refused: readonly string[]) => refuseSources(gate, refused, undefined, undefined, alone)
  const scope = { tenantId, userId }
  const development = [...refs].filter(ref => ref.startsWith('development:'))
  const refusedEntries = new Set<string>()
  if (development.length && !await recheckDevelopment(db, { ...scope, workspace: TENANT_WORKSPACE_KEY }, development, replaced, refusedEntries))
    refuseSources('development', development, refusedEntries, true)
  const typed = [...refs].filter(ref => sourceUuid.test(ref.slice(ref.indexOf(':') + 1)))
  const byType = (pattern: RegExp) => typed.filter(ref => pattern.test(ref))
  const objectIds = [...new Set(typed.filter(ref => !collectionSourceTypes.test(ref)).map(ref => ref.slice(ref.indexOf(':') + 1)))]
  if (objectIds.length) {
    const denied = await db.selectFrom('object_ref').select(['object_id', 'object_type'])
      .where('tenant_id', '=', scope.tenantId)
      .where(sql<boolean>`object_id = ANY(${objectIds}::uuid[])`)
      .where(eb => eb.or([eb('no_ai_usage', '=', true), eb('deleted_at', 'is not', null),
        eb.and([eb('visibility_scope', '!=', 'tenant'),
          sql<boolean>`owner_user_id IS DISTINCT FROM ${scope.userId}::uuid`])])).execute()
    const read = denied.filter(row => refs.has(`${row.object_type}:${row.object_id}`) ||
      (row.object_type === 'contact' && refs.has(`person:${row.object_id}`)) ||
      (row.object_type === 'person' && refs.has(`contact:${row.object_id}`)))
    if (read.length) refuse('no_ai, deleted or private', read.map(row => `${row.object_type}:${row.object_id}`))
  }

  const messages = byType(/^email_message:/)
  const threads = byType(/^email_thread:/)
  if (messages.length || threads.length) {
    if (await isChatThreadTenantVisible({ db, input: { tenantId, runtime: { chatThreadId: threadId } } })) refuseSources('mail in a shared chat', [`chat_thread:${threadId}`])
    const refused = await new EmailRetrievalGatewayService(db).refusedSourceRefs({ ...scope, signal,
      messages, threads })
    if (refused.length) refuse('mail access', refused)
  }
  const chatMessages = byType(/^chat_message:/)
  const refusedMessages = chatMessages.length ? await new ChatReadGatewayService(db).refusedSourceRefs({ ...scope, recordRefs: chatMessages, signal }) : []
  if (refusedMessages.length) refuse('chat message', refusedMessages)
  // The measured answers of all these refs are checked together. The first that fails is named.
  const answered = [...refs].filter(ref => ref.startsWith('chat_run_answer:')).map(ref => {
    const [, threadId, messageId] = ref.split(':')
    return { ref, binding: threadId && messageId && sourceUuid.test(threadId) && sourceUuid.test(messageId) ? { threadId, messageId } : undefined }
  })
  if (answered.length) {
    const { readAuthorizedRuns, runIn } = await import('../../../services/read-adapters/chatRunSummary')
    const runs = await readAuthorizedRuns(db, scope, answered.flatMap(({ binding }) => binding ?? []))
    const lost = answered.find(({ binding }) => !binding || !runIn(runs, scope, binding))
    if (lost) refuseSources('completed answer', [lost.ref], undefined, true)
  }
  const chatThreads = byType(/^chat_thread:/)
  if (chatThreads.length) {
    const current = await readableChatMemoryThreads(db, scope).select('thread.id')
      .where('thread.owner_user_id', '=', scope.userId).where('thread.visibility', '=', 'private')
      .where(sql<boolean>`thread.id = ANY(${chatThreads.map(ref => ref.slice(12))}::uuid[])`).execute()
    if (current.length !== chatThreads.length) refuse('chat thread', without(chatThreads, current))
  }
  // Records and places pass the check that also decides about the sources of earlier answers.
  const records = [...refs].filter(ref => recordKinds.has(ref.slice(0, ref.indexOf(':'))) && (collectionSourceTypes.test(ref) || sourceUuid.test(ref.slice(ref.indexOf(':') + 1))))
  if (records.length) {
    const readable = await readableRecords(db, { tenantId, actorId: userId, threadId }, records)
    const closed = records.filter(ref => !readable.has(ref))
    if (closed.length) refuse(recordKinds.get(closed[0]!.slice(0, closed[0]!.indexOf(':')))!, closed)
  }

  const snapshots = byType(/^(asset|asset_version|atomic_unit|knowledge_record):/)
  if (snapshots.length || wikiReads.length) {
    const { authorizeStoredObjectWikiRead, snapshotReadSummarySourceBatch, snapshotReadSummarySource } =
      await import('../runtime/readWorkingSummary')
    const current = await snapshotReadSummarySourceBatch(db, actorScope, snapshots)
    const withoutHead: string[] = []
    for (const ref of snapshots) {
      if (current.has(ref) ? current.get(ref) : await snapshotReadSummarySource(db, actorScope, ref)) continue
      if (!ref.startsWith('atomic_unit:')) refuse('source or its backing changed', [ref])
      withoutHead.push(ref.slice(12))
    }
    const entries = await readReplacedDevelopment(db, { ...scope, workspace: TENANT_WORKSPACE_KEY }, replaced ? withoutHead : [])
    // All of them are named, so a fresh page can leave them out together and keep its other entries. A stored summary
    // speaks for all its entries and falls with any of them.
    const refused = withoutHead.filter(id => !entries.has(id))
    if (refused.length) refuseSources('entry no longer current', refused.map(id => 'atomic_unit:' + id), wikiReads.length ? undefined : new Set(refused))
    entries.forEach((entry, id) => replaced!.set(id, entry))
    for (const result of wikiReads) {
      if (!await authorizeStoredObjectWikiRead(db, actorScope, { result })) refuseSources('object page', [])
    }
  }
  if (noteBodies.length) {
    const readable = await new WorkspaceNoteReadGateway(db).readableBodies(tenantId, noteBodies)
    const closed = noteBodies.filter(ref => !readable.has(ref))
    if (closed.length) refuse('note body', closed)
  }
  signal?.throwIfAborted()
}

async function assertDealSourcesCurrent(db: Kysely<Database>, scope: ChatSdkReadScope, receipts: readonly string[]) {
  if (!receipts.length) return
  const rows = await db.selectFrom('tool_broker_run').select('execution_snapshot_json')
    .where(sql<boolean>`id = ANY(${[...receipts]}::uuid[])`)
    .where('tenant_id', '=', scope.tenantId)
    .where('requested_by', '=', scope.userId)
    .where('agent_session_run_id', '=', scope.runId)
    .where('capability_id', 'in', ['crm.deal.search', 'crm.deal.read'])
    .where('status', 'in', ['completed', 'partial']).execute()
  if (rows.length !== receipts.length) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
  const service = new ToolBrokerService(db)
  const targets = new Map<string, NonNullable<ReturnType<typeof parseToolBrokerSourceSetAuthorization>>['connector_targets'][number]>()
  for (const row of rows) {
    const authority = parseToolBrokerSourceSetAuthorization(envelopeObject(row.execution_snapshot_json).source_authorization)
    const target = authority?.connector_targets[0]
    if (!target || authority!.connector_targets.length !== 1) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
    targets.set(JSON.stringify(target), target)
  }
  for (const sourceAuthorization of targets.values()) {
    if (!await service.authorizeSourceAuthorization({ tenantId: scope.tenantId, sourceAuthorization }))
      throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
  }
}

/** What this very turn withdrew, corrected, deleted or merged away, of the given references. */
async function readOwnChanges(db: Kysely<Database>, scope: ChatSdkReadScope & { turnId: string }, refs: readonly string[]) {
  const knowledge = refs.flatMap(ref => {
    const id = /^(?:atomic_unit|development:(?!refused:)[^:]+:[^:]*):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(ref)?.[1]
    return id ? [{ ref, id: id.toLowerCase() }] : []
  })
  const [records, own] = await Promise.all([readOwnRemovedRecords(db, scope, refs),
    knowledge.length ? readOwnKnowledgeChanges(db, scope, [...new Set(knowledge.map(item => item.id))]) : undefined])
  return new Set([...records, ...knowledge.filter(item => own?.ended.has(item.id)).map(item => item.ref)])
}

/**
 * The strict gate comes first and decides alone in the ordinary case. Only when it refuses, and the caller
 * names the turn, are the turn's own successful changes taken out. Everything else has to pass the whole gate
 * again, so a block, a deletion or a lost right from outside refuses as before, also in the same moment.
 * `own` receives the references that no longer count as current evidence.
 */
export async function assertChatSdkReadEvidenceCurrent(db: Kysely<Database>, scope: ChatSdkReadScope,
  evidence: ChatSdkReadEvidence, signal?: AbortSignal, replaced?: Map<string, ReplacedEntry>, own?: Set<string>): Promise<void> {
  try {
    await assertReadEvidence(db, scope, evidence, signal, replaced)
  } catch (error) {
    if (!scope.turnId || !(error instanceof Error) || error.message !== 'SDK_SOURCE_NOT_AUTHORIZED') throw error
    const changed = await readOwnChanges(db, { ...scope, turnId: scope.turnId }, evidence.sourceRefs)
    if (!changed.size) throw error
    await assertReadEvidence(db, scope, { ...evidence, sourceRefs: evidence.sourceRefs.filter(ref => !changed.has(ref)) }, signal, replaced)
    console.info('[source check] continued, the turn itself changed these', { refs: [...changed] })
    changed.forEach(ref => own?.add(ref))
  }
}

/** The detached memory pass has its own live run fence; the SDK sources still need the same reader checks.
 * A caller that can tell its reader about newer versions passes `replaced`. Without it they are refused. */
async function assertReadEvidence(db: Kysely<Database>, scope: ChatSdkReadScope,
  evidence: ChatSdkReadEvidence, signal?: AbortSignal, replaced?: Map<string, ReplacedEntry>) {
  const refs = new Set(evidence.sourceRefs)
  const named = (gate: string, sources: readonly string[]) => (error: unknown) => {
    if (error instanceof Error && error.message === 'SDK_SOURCE_NOT_AUTHORIZED') refuseSources(gate, sources, undefined, true)
    throw error
  }
  if (refs.size) await assertWorkspaceSourcesCurrent(db, scope, refs, evidence.wikiReads, evidence.noteBodies, signal, replaced)
  await assertDealSourcesCurrent(db, scope, evidence.dealReceipts).catch(named('connected system', evidence.dealReceipts))
}

/** The same source gate for an answer that was stored before its last check, as its current member.
 * Returns what the turn itself withdrew or deleted: it no longer supports the answer. */
export async function assertStoredAnswerEvidenceCurrent(db: Kysely<Database>,
  scope: ChatSdkReadScope & { agentId: string }, evidence: ChatSdkReadEvidence): Promise<Set<string>> {
  const { agentId, ...reader } = scope, own = new Set<string>()
  const { asPrincipal } = bindSdkPrincipal({ db, input: { tenantId: scope.tenantId, userId: scope.userId, agentId,
    runtime: { sessionId: scope.sessionId, runId: scope.runId } } as CanonicalAgentExecutorInput }, true)
  // An entry that was only replaced since does not take the answer back.
  await asPrincipal(() => assertChatSdkReadEvidenceCurrent(db, reader, evidence, undefined, new Map(), own))
  return own
}

/** As many as the turn has database connections (CHAT_TURN_DATABASE_CONNECTIONS). A read holds one nearly all its time. */
export function fourReadSlots() {
  let active = 0
  const queue: Array<() => void> = []
  async function acquire(signal: AbortSignal) {
    signal.throwIfAborted()
    if (active < playgroundSdkConcurrentCalls) { active++; return }
    await new Promise<void>((resolve, reject) => {
      const resume = () => { signal.removeEventListener('abort', onAbort); resolve() }
      const onAbort = () => {
        const index = queue.indexOf(resume)
        if (index >= 0) queue.splice(index, 1)
        reject(signal.reason ?? new Error('SDK_READ_ABORTED'))
      }
      queue.push(resume)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
  }
  return async function withReadSlot<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    await acquire(signal)
    try { signal.throwIfAborted(); return await action() }
    finally {
      const next = queue.shift()
      if (next) next()
      else active--
    }
  }
}

export type ReadSlots = ReturnType<typeof fourReadSlots>

function bindSdkPrincipal(context: BoundContext, chatCodeRun?: true) {
  if (!context.input.tenantId || !context.input.userId || !context.input.agentId || !context.input.runtime?.sessionId || !context.input.runtime.runId)
    throw new Error('SDK_SERVER_PRINCIPAL_REQUIRED')
  const bound: BoundContext = { db: context.db, input: { ...context.input, runtime: { ...context.input.runtime } } }
  async function asPrincipal<T>(action: () => Promise<T>, signal?: AbortSignal, direct?: true): Promise<T> {
    signal?.throwIfAborted()
    const resolve = () => new TenantAccessService({ db: bound.db }).resolveTenantContextFresh({
      userId: bound.input.userId!, requestedTenantId: bound.input.tenantId,
    })
    // Only the entry of a direct read can join an overlapping membership
    // lookup. A disclosure, original run or write always asks again.
    const { tenantId, userId, agentId, runtime } = bound.input
    const access = await (direct ? concurrentReadFact(bound.db,
      ['member', tenantId, userId, agentId, runtime?.sessionId, runtime?.runId, runtime?.chatTurnId], resolve) : resolve())
      .catch(error => {
        if (chatCodeRun && error instanceof TenantAccessError && error.statusCode === 403)
          throw new Error('SDK_PRINCIPAL_NOT_AUTHORIZED')
        throw error
      })
    const member = access.memberships.find(entry => entry.tenant_id === bound.input.tenantId)
    if (!member) throw new Error('SDK_PRINCIPAL_NOT_AUTHORIZED')
    signal?.throwIfAborted()
    return runWithDatabaseTenantContext({ tenantId: bound.input.tenantId, userId: bound.input.userId,
      tenantRole: member.role === 'platform_admin' ? 'user' : member.role, isPlatformAdmin: false }, action)
  }
  return { bound, asPrincipal }
}

// Only the read runs as the current member. Step accounting and lease ownership stay with the worker.
export function dispatchDirectRead(
  db: Kysely<Database>, input: CanonicalAgentExecutorInput, signal: AbortSignal,
  dispatch: (request: CanonicalAgentExecutorInput) => Promise<string>,
) {
  const { bound, asPrincipal } = bindSdkPrincipal({ db, input }, true)
  const execute = () => asPrincipal(() => withFilledPages(() => dispatch(bound.input)), signal, true)
  const step = bound.input.runtime?.stepId
  return liveRead(input, signal, () => step ? withChatRead({ readId: step, attempt: 1 }, execute) : execute())
}

/** What one operation read, the run it belongs to and the tool grant it came through. */
export type TurnEvidence = {
  /** When the operation started. */
  since?: Date
  input: CanonicalAgentExecutorInput
  grant: 'workspace_read' | 'code.run' | 'attached_file'
  mailCoverage?: MailObservation[]
  /** Read at check time, so evidence admitted late by a program is never missed. */
  evidence: () => ChatSdkReadEvidence
}

/** Bind the original executor receipt before model projection. Recheck it at every disclosure boundary. */
export function bindDirectReadEvidence(input: CanonicalAgentExecutorInput, result: string, since?: Date): TurnEvidence | undefined {
  if (input.toolName !== 'workspace_read') return
  let mailCoverage: MailObservation[] | undefined
  const evidence = directReadEvidence(result, envelope => {
    const request = envelopeObject(input.payload)
    if (request.domain === 'email') mailCoverage = directMailCoverage(request, envelope)
  })
  if (!evidence) return
  return { input, grant: 'workspace_read', evidence: () => evidence, since, mailCoverage }
}

/** A development reference proves that the entry was current when it was read. A list of changes also
 * shows entries that had been replaced before, and says so itself. */
export function replacedSinceRead(entry: ReplacedEntry, evidence: ChatSdkReadEvidence, since?: Date | string | null) {
  const refs = evidence.sourceRefs.filter(ref => ref.endsWith(':' + entry.id) && !ref.startsWith('development:superseded:'))
  return refs.some(ref => ref.startsWith('development:') || !since || Date.parse(entry.replacedAt) >= new Date(since).getTime())
}

/** Everything the given operations read, as one set. */
export function turnReadEvidence(operations: readonly Pick<TurnEvidence, 'evidence'>[]): ChatSdkReadEvidence {
  const parts = operations.map(({ evidence }) => evidence())
  return {
    sourceRefs: [...new Set(parts.flatMap(part => part.sourceRefs))],
    wikiReads: parts.flatMap(part => part.wikiReads),
    noteBodies: [...new Set(parts.flatMap(part => part.noteBodies))],
    dealReceipts: [...new Set(parts.flatMap(part => part.dealReceipts))],
  }
}

/**
 * Recheck everything the given operations read as one set. Every source gate judges each reference
 * on its own, so the union refuses exactly when one of its parts would. Nothing is remembered
 * between calls: principal, run pin, sources and run are read again each time.
 * Returns the entries that were replaced since they were read, or that the turn itself changed. They need a remark.
 */
export async function assertTurnEvidenceCurrent(
  db: Kysely<Database>, operations: readonly TurnEvidence[], signal?: AbortSignal,
): Promise<Map<string, ChangedEntry>> {
  const replaced = new Map<string, ReplacedEntry>(), own = new Set<string>()
  const [first] = operations
  if (!first) return replaced
  const { bound, asPrincipal } = bindSdkPrincipal({ db, input: first.input }, true)
  const { tenantId, userId, agentId, runtime } = bound.input
  if (!userId || !runtime?.chatThreadId) throw new Error('SDK_CHAT_RUN_UNAVAILABLE')
  // Only operations of one actor in one run may share a check.
  if (operations.some(({ input }) => input.tenantId !== tenantId || input.userId !== userId || input.agentId !== agentId ||
      input.runtime?.sessionId !== runtime.sessionId || input.runtime.runId !== runtime.runId ||
      input.runtime.chatThreadId !== runtime.chatThreadId || input.runtime.chatTurnId !== runtime.chatTurnId ||
      input.runtime.sourceMessageId !== runtime.sourceMessageId)) throw new Error('SDK_CHAT_RUN_UNAVAILABLE')
  const scope = { tenantId, userId, threadId: runtime.chatThreadId, sessionId: runtime.sessionId, runId: runtime.runId, turnId: runtime.chatTurnId ?? undefined }
  await asPrincipal(async () => {
    const { availableToolKeys } = await requireSdkRunPin(bound)
    if (operations.some(({ grant }) => grant === 'code.run')) requireCodeModeSafetyPins(availableToolKeys)
    if (operations.some(({ grant }) => grant === 'workspace_read') && !availableToolKeys.includes('workspace_read'))
      throw new Error('SDK_PROOF_PIN_MISSING: workspace_read')
    const union = turnReadEvidence(operations)
    if (union.dealReceipts.length && !availableToolKeys.includes('connected_system_read'))
      throw new Error('SDK_PROOF_PIN_MISSING: connected_system_read')
    await assertChatSdkReadEvidenceCurrent(db, scope, union, signal, replaced, own)
    await assertCurrentChatSdkRun(bound)
    signal?.throwIfAborted()
  }, signal)
  for (const [id, entry] of replaced) if (!operations.some(item => replacedSinceRead(entry, item.evidence(), item.since))) replaced.delete(id)
  return new Map<string, ChangedEntry>([...replaced, ...[...own].map(ref => {
    // By its full reference: a contact can stand there as contact and as person, and an entry can have been replaced before.
    const id = ref.startsWith('development:') ? 'atomic_unit:' + ref.slice(ref.lastIndexOf(':') + 1) : ref
    return [id, { id, own: id }] as const
  })])
}

async function dispatchSdkChatWriteOperation(
  context: BoundContext, adapter: SdkAdapter, name: Parameters<typeof getCanonicalAgentToolRegistryEntry>[0],
  args: unknown, call: number, signal: AbortSignal,
) {
  const { db, input } = context
  const runtime = input.runtime
  // Only an admitted code.run tool step can open a native write step inside a program.
  if (!runtime?.routineStateExecuteAdmitted || !runtime.stepId || !runtime.toolCallId ||
      !runtime.runLeaseOwner || runtime.runLeaseGeneration == null)
    throw new Error('SDK_OPERATION_UNAVAILABLE')
  const { sessionId, runId, runLeaseOwner, runLeaseGeneration } = runtime
  const pinned = await requireSdkRunPin(context)
  if (!pinned.codeRunAllowed || !pinned.availableToolKeys.includes(name)) throw new Error('SDK_OPERATION_UNAVAILABLE')
  const toolCallId = `${runtime.toolCallId}:sdk:${call}`
  const executeOnly = getCanonicalAgentToolRegistryEntry(name).metadata.dispatch === 'execute_only'
  const nativeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : null
  const admitted = executeOnly
    ? admitChatExecutionCarrier({ id: toolCallId, name: CHAT_EXECUTE,
      arguments: { operation: name, arguments: args } }, {
      // The pinned SDK method carries this exact native schema. The broker registers it before dispatch.
      authorizedTools: pinned.availableToolKeys.map(name => ({ name })), loadedTools: [name],
      executeOffered: true, recordOperationsOnly: pinned.chatToolSurface === 'two_rail', catalogOperations: new Map(),
    })
    : { name, arguments: nativeArgs ?? {}, validationError: nativeArgs === null
      ? { code: 'VALIDATION_ERROR', message: 'Tool arguments must be an object.' } : undefined }
  const project = (raw: string, code?: string) =>
    applyExecutionToolErrorContract(name, projectCanonicalWriteResult(name, admitted.arguments, raw, code))
  if (admitted.validationError) return JSON.parse(project(validationError(admitted.validationError.message, {
    provider_argument_error_code: admitted.validationError.code,
  }), admitted.validationError.code))

  const parent = await db.selectFrom('agent_session_step').select('step_index')
    .where('tenant_id', '=', input.tenantId).where('session_id', '=', sessionId).where('run_id', '=', runId)
    .where('id', '=', runtime.stepId).where('tool_call_id', '=', runtime.toolCallId)
    .where('tool_key', '=', 'code.run').where('status', '=', 'running').executeTakeFirst()
  if (!parent) throw new Error('SDK_DURABLE_CALL_ID_REQUIRED')
  signal.throwIfAborted()
  const startedAt = new Date()
  // Native writers bind their authority and evidence to the nested tool step.
  const step = { db, tenantId: input.tenantId, sessionId, runId, runLeaseOwner, runLeaseGeneration,
    toolCallId, toolKey: name, stepIndex: parent.step_index, inputJson: admitted.arguments,
    normalizedInputJson: admitted.arguments }
  const stepId = await beginStepRecord(step, { startedAt })
  signal.throwIfAborted()
  const raw = await dispatchCanonicalNativeTool(adapter, {
    ...input, toolName: admitted.name as CanonicalAgentExecutorInput['toolName'], payload: admitted.arguments,
    runtime: { ...runtime, stepId, toolCallId, calledByProgram: true, throwIfStopped: async () => {
      signal.throwIfAborted()
      await runtime.throwIfStopped?.()
    } },
  })
  const result = project(raw)
  const error = parseCanonicalAgentToolError(result, { includeStatusErrorObject: true })
  await settleStepRecord({ ...step, stepId, latencyMs: Date.now() - startedAt.getTime(),
    resultStatus: error ? 'error' : 'success', resultJson: { tool_result: result },
    actionLogId: null, errorJson: error ? { ...error } : null })
  try { return JSON.parse(result) } catch { throw new Error('SDK_INVALID_DISPATCH_RESPONSE') }
}

/** Chat description and dispatch bind the same closed profile to the current run. */
export function createChatCodeModeSdkHost(context: BoundContext, adapter: SdkAdapter, cursors?: ReturnType<typeof createProgramCursors>,
  predecessors?: Promise<boolean>, mayWrite?: () => Promise<boolean>, withSlot?: ReadSlots) {
  return createSdkHost(context, adapter, { profile: codeModeSafetyProfile, chatCodeRun: true, cursors, predecessors, mayWrite, withSlot })
}

/** The adapter and principal are bound by the server before guest code is started. */
export async function createSdkHost(
  context: BoundContext,
  adapter: SdkAdapter,
  options: SdkHostOptions = {},
) {
  const closedProfile = options.profile === codeModeSafetyProfile
  const surfaceOptions: SdkSurfaceOptions = closedProfile ? {
    profile: codeModeSafetyProfile, collections: true,
    chatWorkspaceReads: options.chatCodeRun,
    chatWriteOperations: options.chatCodeRun && context.input.runtime?.routineStateExecuteAdmitted,
  } : options
  const { bound, asPrincipal } = bindSdkPrincipal(context, options.chatCodeRun)
  const surface = await asPrincipal(async () => {
    if (options.chatCodeRun) await assertCurrentChatSdkRun(bound)
    return loadSdkSurface(bound, surfaceOptions)
  })
  const manifest = surface.manifest
  const tools = surface.operations.map(operation => operation.name)
  const chatWriteTools = tools.filter(isSdkChatWriteOperation)
  if (closedProfile) Object.freeze(tools)
  else tools.push(...sdkDateHelpers)

  async function recheckClosedOperation(name: string, signal: AbortSignal) {
    if (!manifest?.operations.includes(name)) throw new Error('SDK_OPERATION_UNAVAILABLE')
    await requireCodeModeSafetyRunPin(bound)
    signal.throwIfAborted()
    return manifest
  }

  const preferences = await asPrincipal(() => loadCanonicalPromptPreferences(bound.db, bound.input.tenantId, bound.input.userId))
  const timeZone = isValidTimeZone(preferences.settings_time_zone) ? preferences.settings_time_zone : DEFAULT_TIME_ZONE
  const withReadSlot = options.withSlot ?? fourReadSlots()
  const reads: SdkReadReceipt[] = []
  const issuedPages = new WeakMap<SdkReadReceipt, unknown>()
  const knowledgeRefs = new Map<number, (string | null)[]>()
  const { sourceRefs, wikiReads, noteBodies, admit } = workspaceEvidence()
  const dealReceipts = new Set<string>()
  const readEvidence = (): ChatSdkReadEvidence => ({
    sourceRefs: [...sourceRefs], wikiReads: [...wikiReads.values()], noteBodies: [...noteBodies], dealReceipts: [...dealReceipts],
  })
  async function assertReadSourcesCurrent(signal?: AbortSignal, evidence = readEvidence()) {
    if (evidence.dealReceipts.length && !(await requireSdkRunPin(bound)).availableToolKeys.includes('connected_system_read'))
      throw new Error('SDK_PROOF_PIN_MISSING: connected_system_read')
    const { tenantId, userId, runtime } = bound.input
    await assertChatSdkReadEvidenceCurrent(bound.db, { tenantId, userId: userId!, threadId: runtime!.chatThreadId!,
      sessionId: runtime!.sessionId!, runId: runtime!.runId!, turnId: runtime!.chatTurnId ?? undefined }, evidence, signal,
      // The turn's own check names a replaced entry before the next request leaves.
      new Map())
  }
  async function assertEvidenceCurrent(signal?: AbortSignal, evidence?: ChatSdkReadEvidence): Promise<void> {
    if (!options.chatCodeRun) return
    await asPrincipal(async () => {
      await requireCodeModeSafetyRunPin(bound)
      await assertReadSourcesCurrent(signal, evidence)
      await assertCurrentChatSdkRun(bound)
      signal?.throwIfAborted()
    }, signal)
  }
  // Broker cursors address a durable read and can stay the same as its position advances.
  // The guest needs a distinct token for each page to prove that it actually followed each one.
  const collectionCursors = options.cursors ?? createProgramCursors()
  let callNumber = 0
  const requestedWrites: { name: string; state: 'waiting' | 'held' | 'open' | 'made' | 'refused' }[] = []
  let rulesChanged = false
  function writes(): ProgramWrites {
    const named = (state: typeof requestedWrites[number]['state']) => requestedWrites.flatMap((write, index) => write.state !== state ? []
      : [requestedWrites.length > 1 ? `${write.name} (write ${index + 1} of the program)` : write.name])
    return { held: named('held'), made: named('made'), open: named('open'), rulesChanged }
  }
  // What was corrected in a read before the program's own schema saw it. The result says so.
  const readRepairs = new WeakMap<object, readonly ReadRepair[]>()
  // Holds a write, including its step record, until the earlier reads settled.
  // Any doubt about them keeps the write from starting.
  async function awaitPredecessors(write: typeof requestedWrites[number], signal: AbortSignal) {
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new Error('SDK_WRITE_ABORTED'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      signal.throwIfAborted()
      const succeeded = await Promise.race([options.predecessors!, aborted])
      signal.throwIfAborted()
      if (succeeded !== true) {
        write.state = 'held'
        throw new Error('SDK_WRITE_NOT_STARTED')
      }
    } finally {
      signal.removeEventListener('abort', onAbort!)
    }
  }
  return {
    sdk: true as const,
    ...(options.chatCodeRun ? { boundReadResponses: true as const } : {}),
    tools,
    mutationTools: closedProfile ? chatWriteTools : ['artifact_create'],
    surface,
    reads, issuedPages, knowledgeRefs, writes,
    // The program's wall time starts counting when its predecessors are done.
    predecessorsSettled: options.predecessors,
    sourceRefs: sourceRefs as ReadonlySet<string>,
    assertEvidenceCurrent,
    readEvidence,
    prepareReadArguments(name: string, args: unknown): unknown {
      // Record the same scope on the bridge for all equivalent request forms.
      if (options.chatCodeRun && name === 'workspace_read') {
        const envelope = workspaceReadArguments(args)
        const { read } = envelopeObject(envelope)
        if (!read || typeof read !== 'object' || Array.isArray(read)) return envelope
        const resolved = resolveNow(read, bound.input.runtime!.chatSourceSentAt) as Record<string, unknown>
        const started = performance.now()
        const clear = normalizeReadForm(resolved, bound.input.runtime!.profileLanguage, issuedRunSummary(bound.input.referenceStore, bound.input))
        if (clear.repairs.length) {
          rememberNormalizationRepairSnapshot(clear.repairs[0]!, resolved, clear.read, performance.now() - started)
          readRepairs.set(clear.read, clear.repairs)
        }
        return { ...envelopeObject(envelope), read: clear.read }
      }
      if (!surfaceOptions.collections || name !== 'data.query' || !args || typeof args !== 'object' || Array.isArray(args)) return args
      const { page, ...selectors } = args as Record<string, unknown>
      if (!options.chatCodeRun && selectors.entity !== 'task' && selectors.entity !== 'initiative') return args
      const cursor = selectors.cursor ?? selectors.nextCursor
      const continuation = typeof cursor === 'string' ? collectionCursors.get(cursor) : undefined
      // The issued token carries the page mode. Other selectors still go to the Broker for matching.
      if (page === 'all' || (page === undefined && continuation?.allPages &&
          continuation.operation === name && continuation.entity === selectors.entity)) {
        return { ...selectors, page: 'all' }
      }
      return args
    },
    async call(name: string, args: unknown, signal: AbortSignal, budget?: JavaScriptReadBudget): Promise<unknown> {
      // Wait outside the read slots so held writes never stall program reads.
      const requested: typeof requestedWrites[number] | undefined =
        isSdkChatWriteOperation(name) && chatWriteTools.includes(name) ? { name, state: 'waiting' } : undefined
      if (requested) {
        requestedWrites.push(requested)
        if (options.predecessors) await awaitPredecessors(requested, signal)
      }
      return withReadSlot(signal, async () => {
      signal.throwIfAborted()
      if (isSdkChatWriteOperation(name)) {
        if (!requested) throw new Error('SDK_OPERATION_UNAVAILABLE')
        const number = ++callNumber
        return asPrincipal(async () => {
          await assertReadSourcesCurrent(signal)
          await assertCurrentChatSdkRun(bound)
          if (options.mayWrite && !await options.mayWrite()) {
            rulesChanged = true
            requested.state = 'held'
            throw new Error('SDK_WRITE_NOT_STARTED')
          }
          requested.state = 'open'
          const result: unknown = await dispatchSdkChatWriteOperation(bound, adapter, name, args, number, signal)
          const { status, error_code: code } = envelopeObject(result)
          requested.state = status === 'rejected' ? 'refused' : status === 'error' || status === 'unconfirmed' || code ? 'open' : 'made'
          return result
        }, signal)
      }
      if (closedProfile) {
        const pin = surface.operations.some(operation => operation.nativeName === 'connected_system_read') ? ['connected_system_read'] : []
        args = requireCodeModeSafetyArguments(name, args, options.chatCodeRun === true, pin)
        if (isDateTool(name) || name === 'calculate' || name === 'get_my_capabilities') {
          const inspect = () => asPrincipal(async () => {
            const manifest = await recheckClosedOperation(name, signal)
            if (options.chatCodeRun) await assertCurrentChatSdkRun(bound)
            if (isDateTool(name)) return dateCall(name, args, timeZone)
            if (name === 'calculate') return { ...calculateCanonicalAgentValue(args as CalculatorPayload), complete: true }
            if (options.chatCodeRun) {
              const items = surface.operations.map(({ name: operation, description }) => ({ operation, description }))
              return { items, total: items.length, complete: true, nextCursor: null, source: { limitations: [] } }
            }
            return { items: manifest.operations.map(operation => ({ operation })), total: manifest.operations.length,
              nextCursor: null, complete: true, source: { limitations: [] }, manifest }
          }, signal)
          const value = options.chatCodeRun && name === 'get_my_capabilities'
            ? await liveRead({ ...bound.input, toolName: name, payload: args }, signal, inspect)
            : await inspect()
          await assertEvidenceCurrent(signal)
          if (options.chatCodeRun && name === 'get_my_capabilities') {
            const read: SdkReadReceipt = { call: ++callNumber, operation: name, complete: true,
              nextCursor: null, resumeCursor: null, rows: surface.operations.length }
            reads.push(read)
            issuedPages.set(read, value)
          }
          return value
        }
      }
      const number = ++callNumber
      if (isDateTool(name)) return dateCall(name, args, timeZone)
      const argumentObject = args && typeof args === 'object' && !Array.isArray(args)
        ? args as Record<string, unknown> : {}
      const page = argumentObject.page && typeof argumentObject.page === 'object' && !Array.isArray(argumentObject.page)
        ? argumentObject.page as Record<string, unknown> : null
      const read: SdkReadReceipt = { call: number, operation: name, complete: false,
        nextCursor: argumentObject.cursor ?? argumentObject.nextCursor ?? page?.cursor ?? null,
        resumeCursor: argumentObject.cursor ?? argumentObject.nextCursor ?? page?.cursor ?? null, rows: null }
      if (name !== 'artifact_create') reads.push(read)
      // Re-read the actual run pin on every call; a stale generated surface grants nothing.
      const current = closedProfile ? surface : await asPrincipal(() => loadSdkSurface(bound, surfaceOptions), signal)
      const operation = current.operations.find(candidate => candidate.name === name)
      if (!operation || !tools.includes(name)) throw new Error('SDK_OPERATION_UNAVAILABLE')
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('SDK_ARGUMENTS_INVALID')
      let inputArgs = args as Record<string, unknown>
      const repaired = inputArgs.read && typeof inputArgs.read === 'object' ? readRepairs.get(inputArgs.read) : undefined
      // Compare a displayed chat path and its original SDK reference in the
      // same scope. The native reader still verifies ownership and visibility.
      if (options.chatCodeRun && name === 'workspace_read' && bound.input.referenceStore) {
        const read = envelopeObject(inputArgs.read)
        if (read.domain === 'chat' && (read.read_mode === 'transcript' || read.read_mode === 'run_summary') && typeof read.record_ref === 'string' &&
            isChatPath(read.record_ref)) {
          const ref = resolveChatPath(bound.input.referenceStore, bound.input, read.record_ref)
          if (!ref) throw new Error('SDK_UNKNOWN_CHAT_PATH')
          inputArgs = { ...inputArgs, read: { ...read, record_ref: ref } }
        }
      }
      const collection = surfaceOptions.collections
        ? collectionDispatch(name, inputArgs, options.chatCodeRun === true, bound.input.runtime!.chatSourceSentAt) : null
      if (closedProfile && !collection)
        throw new Error('SDK_OPERATION_UNAVAILABLE')
      if (collection && !collection.resumeId) read.workspaceScope = collection.scope
      const { nextCursor, ...queryArgs } = inputArgs
      let collectionCursor = collection?.resumeId
      // Only a unique pending page of the identical operation can be resumed by description.
      // The broker still validates the principal, selectors and signed position on every use.
      if (options.chatCodeRun && collection && collectionCursor === 'previous') {
        const matches = [...collectionCursors].filter(([, saved]) =>
          saved.operation === name && isDeepStrictEqual(saved.scope, collection.scope))
        if (matches.length !== 1) throw new Error('SDK_INVALID_CONTINUATION')
        collectionCursor = matches[0]![0]
      }
      const continuation = collectionCursor ? collectionCursors.get(collectionCursor) : undefined
      if (collectionCursor && (!continuation || continuation.operation !== name ||
        continuation.entity !== collection?.entity || continuation.inFlight)) throw new Error('SDK_INVALID_CONTINUATION')
      // Bind the original scope before the read runs, so an interrupted page can still be named.
      if (options.chatCodeRun && continuation) read.workspaceScope = continuation.scope
      const resumeId = collection ? continuation?.brokerCursor : nextCursor
      if (name === 'data.query' && resumeId !== undefined && (typeof resumeId !== 'string' || !resumeId))
        throw new Error('SDK_INVALID_CONTINUATION')
      const payload = collection?.payload ?? (name === 'data.query'
        ? { ...queryArgs, operation: 'data.query', domain: queryArgs.entity === 'event' ? 'calendar' : queryArgs.entity }
        : inputArgs)
      const { dataQueryResumeId: _previousResume, sdkCollectionRead: _previousSdkRead,
        sdkCollectionBudget: _previousSdkBudget, ...runtime } = bound.input.runtime!
      if (name === 'artifact_create' && !runtime.toolCallId) throw new Error('SDK_DURABLE_CALL_ID_REQUIRED')
      const readBudget = closedProfile && !options.chatCodeRun ? {
        signal,
        maxResponseBytes: Math.min(playgroundJavaScriptLimits.responseBytes, budget?.maxResponseBytes ?? Infinity),
      } : undefined
      if (readBudget && readBudget.maxResponseBytes <= 0) throw new JavaScriptReadLimitError()
      let position: string | undefined
      const sdkCollectionBudget = options.chatCodeRun && collection ? {
        signal,
        reserve(value: unknown, transcriptPosition?: string) {
          const projected = collectionResult(collection, value, () => SDK_CURSOR_SIZE_SAMPLE)
          const bytes = Buffer.byteLength(JSON.stringify({ value: projected }))
          const accepted = budget?.reserveResponseBytes ? budget.reserveResponseBytes(bytes)
            : bytes <= (budget?.maxResponseBytes ?? playgroundJavaScriptLimits.responseBytes)
          if (accepted && !collectionCursor && collection.entity === 'chat') position = transcriptPosition
          return accepted
        },
      } : undefined
      function issueCursor(brokerCursor: string) {
        if (!collection) throw new Error('SDK_INVALID_CONTINUATION')
        if (position) {
          const existing = refreshTranscriptStart(collectionCursors, name, collection.scope, position, brokerCursor)
          if (existing) return existing
        }
        const nonce = randomUUID()
        const cursor = options.cursors ? 'pg_' + nonce.replaceAll('-', '') : nonce
        collectionCursors.set(cursor, { brokerCursor, position, operation: name, entity: collection.entity, scope: collection.scope,
          allPages: collection.payload.page === 'all', inFlight: false })
        return cursor
      }
      signal.throwIfAborted()
      if (continuation) continuation.inFlight = true
      let value: unknown
      const store = bound.input.referenceStore, known = rememberedWorkspaceSources(store)
      try {
        const readAdapter: SdkAdapter = readBudget
          ? { executeTool: input => adapter.executeTool(input, readBudget) }
          : adapter
        const request: CanonicalAgentExecutorInput = {
          ...bound.input,
          runtime: { ...runtime, calledByProgram: true, ...(repaired ? { normalizationRepairs: repaired } : {}),
            ...(name === 'artifact_create' ? { toolCallId: `${runtime.toolCallId}:sdk:${number}` } : {}),
            ...(collection ? { sdkCollectionRead: collection.mode } : {}),
            ...(sdkCollectionBudget ? { sdkCollectionBudget } : {}),
            ...((collection || name === 'data.query') && typeof resumeId === 'string' ? { dataQueryResumeId: resumeId } : {}),
          },
          toolName: operation.nativeName as CanonicalAgentExecutorInput['toolName'],
          payload,
        }
        const dispatch = () => options.chatCodeRun && collection
          ? liveRead(request, signal, () => dispatchCanonicalNativeTool(readAdapter, request))
          : dispatchCanonicalNativeTool(readAdapter, request)
        const execute = () => asPrincipal(closedProfile ? async () => {
          await recheckClosedOperation(name, signal)
          if (isSdkDealRead(name) && !(await requireSdkRunPin(bound)).availableToolKeys.includes('connected_system_read'))
            throw new Error('SDK_PROOF_PIN_MISSING: connected_system_read')
          if (options.chatCodeRun) {
            await assertReadSourcesCurrent(signal)
            await assertCurrentChatSdkRun(bound)
          }
          signal.throwIfAborted()
          if (sdkCollectionBudget && budget && budget.maxResponseBytes <= 0)
            throw new JavaScriptReadLimitError(typeof resumeId === 'string' ? resumeId : undefined)
          if (options.chatCodeRun && budget?.wall && !resumeId &&
              ((collection?.entity === 'knowledge' && collection.payload.read_mode === 'search') ||
               (collection?.entity === 'current_state' && collection.payload.read_mode === 'changes_digest'))) {
            return withKnowledgeFirstPage({ ...budget.wall, signal, revalidate: async () => {
              await recheckClosedOperation(name, signal)
              await assertReadSourcesCurrent(signal)
              await assertCurrentChatSdkRun(bound)
            } }, dispatch)
          }
          return dispatch()
        } : dispatch, signal)
        // The server numbers each SDK call within its durable program step. Guest cursors and
        // provider call IDs are never read identities. A subsequent evidence check belongs to the turn.
        const result = await (options.chatCodeRun && collection && runtime.stepId
          ? withChatRead({ readId: `${runtime.stepId}.${number}`, attempt: 1 }, execute)
          : execute())
        signal.throwIfAborted()
        if (readBudget && Buffer.byteLength(result) > readBudget.maxResponseBytes)
          throw new JavaScriptReadLimitError()
        try { value = JSON.parse(result) } catch { throw new Error('SDK_INVALID_DISPATCH_RESPONSE') }
        if (options.chatCodeRun && collection) {
          const envelope = envelopeObject(value)
          const id = envelopeObject(envelope.receipt).id
          if (isSdkDealRead(name)) {
            const ids = typeof id === 'string' && sourceUuid.test(id) ? [id] : []
            await assertEvidenceCurrent(signal, { sourceRefs: [], wikiReads: [], noteBodies: [], dealReceipts: ids })
            ids.forEach(receipt => dealReceipts.add(receipt))
          } else {
            const verify = (evidence: ChatSdkReadEvidence) => assertEvidenceCurrent(signal, evidence)
            // Each round leaves out at least one entry, or passes the refusal on.
            for (let page = envelope; ;) try { await admit(page, id, verify); break } catch (error) {
              const kept = withoutRefusedEntries(error, page)
              forgetWithheldSources(store, known, result, JSON.stringify(kept), refusedIds(error))
              value = page = kept
            }
            const refs = knowledgeSourceRefs(envelopeObject(value))
            if (refs) knowledgeRefs.set(read.call, refs)
          }
        }
        if (collection) value = collectionResult(collection, value, issueCursor)
        if (readBudget && Buffer.byteLength(JSON.stringify({ value })) > readBudget.maxResponseBytes)
          throw new JavaScriptReadLimitError()
        if (collectionCursor && value && typeof value === 'object' && !('error_code' in value))
          collectionCursors.delete(collectionCursor)
      } catch (error) {
        if (error instanceof Error && error.message === 'SDK_SOURCE_NOT_AUTHORIZED') {
          forgetWithheldSources(store, known, JSON.stringify(value) ?? '', undefined, refusedIds(error))
          const withheld = withheldPageCode(error)
          read.reason = withheld ?? 'source_not_authorized'
          throw withheld ? new Error(withheld) : error
        }
        if ((readBudget || sdkCollectionBudget) && collection && error instanceof JavaScriptReadLimitError && error.nextCursor) {
          await assertEvidenceCurrent(signal)
          const cursor = issueCursor(error.nextCursor)
          read.nextCursor = cursor
          if (collectionCursor) collectionCursors.delete(collectionCursor)
          throw new JavaScriptReadLimitError(cursor)
        }
        throw error
      } finally {
        if (continuation) continuation.inFlight = false
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const envelope = value as Record<string, unknown>
        if (typeof envelope.error_code === 'string') {
          read.reason = typeof envelope.message === 'string' ? envelope.message : envelope.error_code
        } else if (typeof envelope.reason === 'string') {
          read.reason = envelope.reason
        }
        read.rows = Array.isArray(envelope.items) ? envelope.items.length : Array.isArray(envelope.records) ? envelope.records.length : null
        read.complete = !reportsGap(envelope) && (envelope.complete === true || envelope.completeness === 'complete')
        const next = envelope.next && typeof envelope.next === 'object' && !Array.isArray(envelope.next)
          ? (envelope.next as Record<string, unknown>).cursor : null
        read.nextCursor = envelope.nextCursor ?? next ?? null
        if (options.chatCodeRun && collection &&
            (Array.isArray(envelope.items) || typeof envelope.error_code === 'string')) issuedPages.set(read, value)
      }
      return value
      })
    },
  }
}

type PlaygroundSdkInvoke = (name: string, args: unknown, signal: AbortSignal) => Promise<unknown>
type PlaygroundSdkHost = { sdk: true; tools: string[]; call: PlaygroundSdkInvoke }
export type PlaygroundSdkProof = {
  profile: typeof codeModeSafetyProfile
  context: BoundContext
  adapter: SdkAdapter
}

/** Only the standalone 10.10 document proof may construct a Playground file host. */
export async function createPlaygroundDocumentProofHost(context: BoundContext, readVersion: NonNullable<PlaygroundDocumentReadOptions['readVersion']>) {
  const { bound, asPrincipal } = bindSdkPrincipal(context)
  const request = { tenantId: bound.input.tenantId, user: { id: bound.input.userId! } }
  const options = { db: bound.db, readVersion }
  await asPrincipal(() => requireCodeModeSafetyRunPin(bound))
  const { createPlaygroundTableService, PlaygroundDocumentReadError } = await import('../../../artifacts/documents/tableService')
  const { createPlaygroundDocumentTextService } = await import('../../../artifacts/documents/documentText')
  const table = createPlaygroundTableService(request, options)
  const document = createPlaygroundDocumentTextService(request, options)
  const tools = Object.freeze(['table.open', 'table.rows', 'doc.text'])
  const withReadSlot = fourReadSlots()
  return {
    sdk: true as const,
    proof: true as const,
    tools,
    async call(name: string, args: unknown, signal: AbortSignal) {
      if (!tools.includes(name)) throw new Error('SDK_OPERATION_UNAVAILABLE')
      return withReadSlot(signal, async () => {
        await asPrincipal(() => requireCodeModeSafetyRunPin(bound), signal)
        try {
          return await (name === 'doc.text' ? document : table)(name, args, signal)
        } catch (error) {
          if (!(error instanceof PlaygroundDocumentReadError)) throw error
          return { complete: false, nextCursor: null, error_code: error.code,
            coverage: { complete: false, limitations: [error.message] } }
        }
      })
    },
  }
}

/** Lab operations are backed only by the playground's authenticated readers. */
export function createPlaygroundSdkHost(proof: PlaygroundSdkProof): ReturnType<typeof createSdkHost>
export function createPlaygroundSdkHost(
  operationNames: readonly string[],
  invoke: PlaygroundSdkInvoke,
): PlaygroundSdkHost
export function createPlaygroundSdkHost(
  operationNames: readonly string[] | PlaygroundSdkProof,
  invoke?: PlaygroundSdkInvoke,
) {
  if ('profile' in operationNames) {
    if (operationNames.profile !== codeModeSafetyProfile) throw new Error('SDK_PROOF_PROFILE_INVALID')
    return createSdkHost(operationNames.context, operationNames.adapter, { profile: codeModeSafetyProfile })
  }
  if (!invoke) throw new Error('SDK_PLAYGROUND_READER_REQUIRED')
  const available = new Set(operationNames)
  const withReadSlot = fourReadSlots()
  const lists = operationNames.filter(name => name.endsWith('.list'))
  const tools = [
    'get_my_capabilities',
    ...sdkDateHelpers,
    ...lists,
    ...(available.has('product.read') ? ['product.read'] : []),
    ...(lists.length ? ['data.query'] : []),
  ]
  return {
    sdk: true as const,
    tools,
    async call(name: string, value: unknown, signal: AbortSignal): Promise<unknown> {
      return withReadSlot(signal, async () => {
      signal.throwIfAborted()
      if (!tools.includes(name) || !value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('SDK_OPERATION_UNAVAILABLE')
      if (isDateTool(name)) return dateCall(name, value, DEFAULT_TIME_ZONE)
      if (name === 'get_my_capabilities') return { items: tools.map(operation => ({ operation })), total: tools.length, nextCursor: null, complete: true, source: { limitations: [] } }
      if (name !== 'data.query') return invoke(name, value, signal)
      const args = value as Record<string, unknown>
      const entity = args.entity === 'task' ? 'tasks' : args.entity === 'initiative' ? 'projects' : null
      if (!entity || (args.page !== undefined && args.page !== 'all') || Object.keys(args).some(key => !['entity', 'page', 'query', 'status', 'assignee', 'cursor', 'nextCursor', 'limit', 'filter', 'select'].includes(key)))
        throw new Error('SDK_QUERY_UNSUPPORTED')
      const operation = `${entity}.${args.page === 'all' ? 'read_all' : 'list'}`
      if (!available.has(operation)) throw new Error('SDK_OPERATION_UNAVAILABLE')
      const { entity: _entity, page: _page, filter, nextCursor, select, ...scope } = args
      if (select !== undefined) {
        if (select !== 'count' || args.page !== 'all') throw new Error('SDK_QUERY_UNSUPPORTED')
        scope.mode = 'count'
      }
      if (nextCursor !== undefined) {
        if (scope.cursor !== undefined || typeof nextCursor !== 'string' || args.page === 'all') throw new Error('SDK_QUERY_UNSUPPORTED')
        scope.cursor = nextCursor
      }
      if (filter !== undefined) {
        if (!Array.isArray(filter)) throw new Error('SDK_QUERY_UNSUPPORTED')
        for (const condition of filter) {
          if (!condition || typeof condition !== 'object' || Array.isArray(condition)) throw new Error('SDK_QUERY_UNSUPPORTED')
          const { field, comparison, value: filterValue } = condition as Record<string, unknown>
          if (Object.keys(condition).some(key => !['field', 'comparison', 'value'].includes(key))) throw new Error('SDK_QUERY_UNSUPPORTED')
          const target = field === 'text' && comparison === 'text' ? 'query'
            : field === 'status' && comparison === 'eq' ? 'status'
            : field === 'assignee' && comparison === 'eq' ? 'assignee' : null
          if (!target || typeof filterValue !== 'string' || target in scope) throw new Error('SDK_QUERY_UNSUPPORTED')
          scope[target] = filterValue
        }
      }
      return invoke(operation, scope, signal)
      })
    },
  }
}
