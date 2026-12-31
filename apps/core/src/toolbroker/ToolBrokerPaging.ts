import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { currentChatRead, withChatRead } from '../observability/logolytics'
import { isTestMarker } from '../services/lagebild/semantics'
import { DELIVERED_MAIL_KEY_LENGTH, deliveredMailKey, emailCursorShapeHint, type DeliveredMail } from '../services/read-adapters/EmailReadCursor'
import { withChatReadPages } from '../services/retrieval/ChatReadPages'
import { withKnowledgeReadReuse } from '../services/read-adapters/knowledgeReadReuse'
import { READ_CURSOR_MAX_LENGTH, type ReadAdapterDeadlineRead } from '../services/read-adapters/ReadAdapter'
import { MCP_READ_CAPABILITY_ID } from './adapters/McpReadAdapter'
import { ToolBrokerError } from './errors/ToolBrokerError'
import { freshReceiptKeys } from './ToolBrokerFreshReplay'
import type { ToolBrokerIntent } from './types'
import type { ExecuteToolBrokerReadInput, ExecuteToolBrokerReadOutput } from './ToolBrokerService'
import { projectToolBrokerPage, splitBrokerJsonText, stripToolBrokerPagingForModel } from './ToolBrokerPageView'
import { TOOL_BROKER_RUN_RESULT_MAX_BYTES } from './ToolBrokerPersistenceBudget'

const object = (v: unknown): Record<string, any> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null
/** The service reports this reason when its own 8 s timer, not the caller, ended the page choice. */
export const BROKER_PAGE_CHOICE_TIMEOUT_REASON = 'page_choice_timeout_8s'
export const BROKER_PAGE_CHOICE_TIMEOUT_NOTICE = 'Seitenauswahl nach 8 s beendet: die ganze Seite steht in Rangfolge, ohne Auswahl.'
const CURSORS = new Set(['cursor', 'read_cursor', 'asset_text_cursor', 'document_cursor', 'email_cursor', 'calendar_cursor', 'contact_cursor', 'task_cursor', 'note_cursor', 'initiative_cursor', 'company_cursor', 'knowledge_cursor', 'board_cursor', 'continuation_token', 'after', 'events_after'])
export interface BrokerPagingTask {
  kind: 'source' | 'content' | 'deferred'; intent: ToolBrokerIntent; key: string; readKey?: string; runId?: string
  deadline?: { token: string; kind: 'source' | 'content' }
}

type WorkspaceDeadlineRead = ReadAdapterDeadlineRead<Record<string, unknown>> & { emptyFollowUps?: number }
export interface BrokerWorkspaceReadDeadline {
  resumeToken?: string
  /** Oversized cursor already authenticated by the task-scoped broker receipt lookup. */
  retainedCursor?: string
  pending?: WorkspaceDeadlineRead
  retain: (token: string, read: WorkspaceDeadlineRead) => void
}

const deadlineReads = new AsyncLocalStorage<Map<string, WorkspaceDeadlineRead>>()
export const currentBrokerDeadlineReads = () => deadlineReads.getStore()

/** Source work can settle independently. Its result is reachable only from this loop invocation. */
export async function withBrokerDeadlineReads<T>(run: () => Promise<T>): Promise<T> {
  const reads = new Map<string, WorkspaceDeadlineRead>()
  return deadlineReads.run(reads, async () => {
    try { return await withChatReadPages(run) }
    finally {
      for (const read of reads.values()) read.demand?.controller.abort()
      reads.clear()
    }
  })
}
interface BrokerPagingContentOf {
  kind: 'content_of'
  intent: ToolBrokerIntent
  readKey: string
  runId: string
  offset: number
}
type BrokerPagingEntry = BrokerPagingTask | BrokerPagingContentOf
export interface BrokerPagingState {
  schema: 'sara.broker-paging.v1'; query: string; thread: string; surface: NonNullable<ExecuteToolBrokerReadInput['surface']>; version: number
  /** Model-visible mail records delivered for this revision. Older states have no count. */
  emailDeliveredCount?: number
  /** Keys of the mails or conversations this list handed out, back to back. The next page continues after them although something arrived meanwhile. */
  emailDelivered?: string
  mcpFragmentIndex?: number
  dataQueryCount?: number; dataQueryUncertain?: boolean; dataQueryReason?: string; rootRunId: string; rootTask: BrokerPagingTask; unsupportedMore?: boolean
  pending: BrokerPagingEntry[]; deferred: BrokerPagingTask[]; visited: string[]; pages: number
}
export const BROKER_PAGING_STATE_TOO_LARGE = 'PAGING_STATE_TOO_LARGE'
const PAGING_STATE_RESTART = 'The remaining source pages or full bodies could not be retained within the paging state limit. Restart the same read from the first page.'
const PAGING_RECEIPT_RESTART = 'The original page for the remaining full bodies is no longer available. Restart the same read from the first page.'
const PAGING_REVISION_RESTART = 'The source changed while reading a follow-up page. The pages already read are retained and more results may remain. Restart the same read from the first page.'

/** Query identity excludes only server paging position and presentation status. Selectors remain exact. */
export function brokerPagingQuery(intent: ToolBrokerIntent, surface: ExecuteToolBrokerReadInput['surface'] = 'chat'): string {
  return createHash('sha256').update(JSON.stringify({surface,intent:pagingSelectors(intent)})).digest('hex')
}
const isPagingPosition = (key: string) => CURSORS.has(key) || ['page','count','status_message'].includes(key)
function pagingSelectors(value: unknown, path = ''): unknown {
  if (Array.isArray(value)) return value.map(v=>pagingSelectors(v,`${path}[]`))
  const row = object(value)
  return row ? Object.fromEntries(Object.keys(row).sort().filter(k => !(['','workspace'].includes(path) && isPagingPosition(k))).map(k => [k, pagingSelectors(row[k],path ? `${path}.${k}` : k)])) : value
}
const instant = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/
const sameSelector = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b) ||
  typeof a === 'string' && typeof b === 'string' && instant.test(a) && instant.test(b) && Date.parse(a) === Date.parse(b)
/** How a program collects its pages is no choice of the caller. The same read made directly is the same read.
 * The search text of a project list also travels in that field, and it does select. */
export const pagingReadIdentity = ({ sdk_collection_read: collection, ...intent }: ToolBrokerIntent) =>
  brokerPagingQuery(collection?.query ? { ...intent, sdk_collection_read: { singlePage: true, query: collection.query } } : intent)
/** Set by the server beside the selectors. Not a choice the caller could have left out. */
const serverFields = new Set(['sdk_collection_read', 'document_mail_access_disabled'])
/** The selectors of an earlier read that a page next call left out, by name. Null if the call names another read:
 * every selector it does state has to be the one of the earlier read. */
export function omittedPagingSelectors(given: ToolBrokerIntent, earlier: ToolBrokerIntent): Record<string, unknown> | null {
  const omitted: Record<string, unknown> = {}
  const matches = (stated: unknown, stored: unknown, path: string): boolean => {
    const left = object(stated), right = object(stored)
    if (!left || !right) return sameSelector(stated, stored)
    for (const key of Object.keys(right)) if (left[key] === undefined && right[key] !== undefined && (path || !serverFields.has(key))) omitted[path + key] = right[key]
    return Object.keys(left).every(key => left[key] === undefined || key in right && matches(left[key], right[key], key === 'workspace' && !path ? '' : path + key + '.'))
  }
  const text = earlier.sdk_collection_read?.query
  if (text && !given.sdk_collection_read) omitted.query = text
  return matches(pagingSelectors(given), pagingSelectors(earlier), '') ? omitted : null
}
/** The earlier read, with the page size and progress text of this call and without a position of its own. */
export function continuedPagingIntent(given: ToolBrokerIntent, earlier: ToolBrokerIntent): ToolBrokerIntent {
  const merge = (stated: Record<string, unknown>, stored: Record<string, unknown>) => ({
    ...Object.fromEntries(Object.entries(stored).filter(([key]) => !isPagingPosition(key))),
    ...Object.fromEntries(Object.entries(stated).filter(([key]) => isPagingPosition(key))) })
  return { ...merge(given as never, earlier as never),
    ...(earlier.workspace ? { workspace: merge(object(given.workspace) ?? {}, earlier.workspace as never) } : {}) } as unknown as ToolBrokerIntent
}
export const pagingSelectorText = (selectors: Record<string, unknown>) => Object.entries(selectors).map(([key, value]) =>
  // The comparison sorts keys. A period still reads from its start to its end.
  key + ' ' + (object(value) ? Object.entries(value as object).sort(([a], [b]) => Number(a === 'end' || a === 'to') - Number(b === 'end' || b === 'to')).map(([name, part]) => name + ' ' + (typeof part === 'string' ? part : JSON.stringify(part))).join(', ')
    : typeof value === 'string' ? value : JSON.stringify(value))).join('; ')
export function withPagingNotice(output: ExecuteToolBrokerReadOutput, notice: string): ExecuteToolBrokerReadOutput {
  const add = <T>(result: T): T => {
    const meta = object(object(result)?.read_adapter_meta)
    return meta ? { ...result, read_adapter_meta: { ...meta, limitations: [...(Array.isArray(meta.limitations) ? meta.limitations : []), notice] } } : result
  }
  const view = object(output.model_view)
  return { ...output, result: add(output.result), ...(view?.result ? { model_view: { ...view, result: add(view.result) } } : {}) }
}
/** Mail and chat lists: what a page delivered is remembered, so that a change cannot send the walk back to its start.
 * An opened mail has parts, not entries. Its next part still has to come from the same text. */
const listsMail = ({ workspace }: ToolBrokerIntent) => workspace?.domain === 'chat' ? workspace.read_mode === 'topic_search' || workspace.read_mode === 'thread_recency'
  : workspace?.domain === 'email' && workspace.read_mode !== 'detail' && !workspace.record_ref
function deliveredMail(state: BrokerPagingState | null): DeliveredMail | undefined {
  if (!state?.emailDelivered) return
  return new Set(state.emailDelivered.match(new RegExp(`.{${DELIVERED_MAIL_KEY_LENGTH}}`, 'gs')))
}
/** A mail that was cut in parts counts once its last part is out. */
const deliveredMailKeys = (output: ExecuteToolBrokerReadOutput) => (output.result.records as Array<Record<string, any>>)
  .filter(row => typeof row?.ref === 'string' && (!row.content_fragment || row.content_fragment.end === row.content_fragment.total)).map(deliveredMailKey).join('')
function taskKey(intent: ToolBrokerIntent): string { return `toolbroker:paging:${createHash('sha256').update(JSON.stringify(intent)).digest('hex')}` }
/** Stable within one tool step: a retry replays its existing Broker runs instead of creating new ones. */
function stablePagingRequestKey(request: ExecuteToolBrokerReadInput): string {
  return `toolbroker:paging:${createHash('sha256').update(JSON.stringify({
    tenant: request.tenantId, requestedBy: request.requestedBy ?? null,
    agentSessionId: request.agentSessionId ?? null, agentSessionRunId: request.agentSessionRunId ?? null,
    chatThreadId: request.chatThreadId ?? null, toolBrokerSessionId: request.toolBrokerSessionId ?? null,
    surface: request.surface ?? null, intent: request.intent,
  })).digest('hex')}`
}
function derivedPagingReadKey(rootKey: string, task: BrokerPagingTask): string {
  return `toolbroker:paging:${createHash('sha256').update(`${rootKey}\0${task.kind}\0${task.key}\0${JSON.stringify(task.intent)}`).digest('hex')}`
}
function scopedTask(rootRunId: string, task: BrokerPagingTask): BrokerPagingTask {
  return {...task,key:`toolbroker:paging:${createHash('sha256').update(`${rootRunId}\0${task.key}`).digest('hex')}`}
}
const WORKSPACE_PAGING_FIELDS:Readonly<Record<string,string>>={calendar:'calendar_cursor',email:'email_cursor',contact:'contact_cursor',task:'task_cursor',note:'note_cursor',document:'document_cursor',initiative:'initiative_cursor',company:'company_cursor',routine:'continuation_token',knowledge:'knowledge_cursor',board:'board_cursor',activity:'continuation_token',chat:'continuation_token',my_background_work:'continuation_token',current_state:'continuation_token'}
function withCursor(base: ToolBrokerIntent, token: string): ToolBrokerIntent {
  if (base.workspace) {
    const field = WORKSPACE_PAGING_FIELDS[base.workspace.domain]
    if (!field) throw new Error('The source issued paging for a workspace domain without a continuation contract.')
    if (base.workspace.domain === 'email' && base.workspace.include_latest_body) {
      // Only byte continuations replay the initial composite. The native list cursor
      // advances metadata, while the newest message's body has its own detail task.
      const shape = emailCursorShapeHint(token)
      if (shape === 'email.sender_recency' || shape === 'email.participant_recency') {
        const { include_latest_body: _initialOnly, ...metadata } = base.workspace
        return { ...base, workspace: { ...metadata, email_cursor: token } }
      }
    }
    return { ...base, workspace: { ...base.workspace, [field]: token } }
  }
  const field = base.entity === 'asset' ? 'asset_text_cursor' : base.entity === 'document' ? 'document_cursor' : base.entity === 'web' ? 'cursor' : base.entity === 'object' ? base.record_ref?.startsWith('atomic_claims:') ? 'record_ref' : 'after' : 'read_cursor'
  return { ...base, [field]: token }
}
/** Keep parent pages and independent message/full-record tails in distinct queue entries. */
export function brokerPagingTasks(base: ToolBrokerIntent, output: ExecuteToolBrokerReadOutput): BrokerPagingTask[] {
  return [...brokerPagingPositions(base, output)]
}
export function brokerPagingContentTasks(base: ToolBrokerIntent, output: ExecuteToolBrokerReadOutput): BrokerPagingTask[] {
  return brokerPagingTasks(base, output).filter(task => task.kind === 'content')
}
// The outer cursor addresses older metadata. Only the nested receipt proves
// whether a sender fact already contains the complete original.
function hasCompleteLatestMailBody(header: Record<string, unknown>) {
  const detail = object(header.latest_message_detail)
  const metadata = object(detail?.read_adapter_meta)
  const row = Array.isArray(detail?.records) && detail.records.length === 1 ? object(detail.records[0]) : null
  return !!row && row.ref === header.ref && metadata?.query_shape === 'email.message_detail' &&
    Array.isArray(metadata.source_refs) && metadata.source_refs.includes(header.ref) &&
    Array.isArray(detail?.provenance?.source_refs) && detail.provenance.source_refs.includes(header.ref) &&
    metadata.coverage?.complete_for_request === true && metadata.coverage.has_more === false &&
    metadata.continuation?.token === null && row.body_truncated === false && row.has_more_body === false &&
    typeof row.body_preview === 'string' && row.body_chars === row.body_total_chars &&
    row.body_chars === Array.from(row.body_preview).length
}

function workspaceDeadlineToken(output: ExecuteToolBrokerReadOutput): string | undefined {
  const meta = output.result.read_adapter_meta
  return meta?.read_outcome?.status === 'deadline' && meta.read_outcome.elapsed_ms !== undefined &&
    meta.continuation.supported ? meta.continuation.token ?? undefined : undefined
}

function* brokerPagingPositions(base: ToolBrokerIntent, output: ExecuteToolBrokerReadOutput): Generator<BrokerPagingTask, void> {
  const result = output.result as unknown as Record<string, any>
  const parent = workspaceDeadlineToken(output)
    ? undefined : result.read_adapter_meta?.continuation?.token ?? result.continuation?.token
  const seen = new Set<string>()
  function* position(kind: 'source' | 'content', intent: ToolBrokerIntent): Generator<BrokerPagingTask, void> {
    const key = taskKey(intent)
    if (seen.has(key)) return
    seen.add(key)
    yield {kind,intent,key}
  }
  if (typeof parent === 'string' && parent) {
    const context=result.records?.[0]?.context
    // open_and_new's one continuation belongs to one part; its continue call carries the
    // selectors (read_mode, date_range) that page next needs, not just the token.
    const partContinue = base.workspace?.domain === 'current_state' && base.workspace.read_mode === 'open_and_new'
      ? (() => {
          const row = object(result.records?.[0])
          if (!row) return null
          for (const value of Object.values(row)) {
            const part = object(value)
            const next = object(part?.continue)
            if (next?.continuation_token === parent) return next as ToolBrokerIntent['workspace']
          }
          return null
        })() : null
    if(base.entity==='object' && typeof context?.events_continuation_ref==='string' && typeof context?.continuation_ref!=='string')
      yield* position('source',{...base,events_after:parent})
    else if (partContinue) yield* position('source',{...base,workspace:partContinue})
    else yield* position('source',withCursor(base,parent))
  }
  if (base.workspace?.domain === 'my_background_work' && base.workspace.read_mode === 'topics') {
    const separate = result.read_adapter_meta?.separate_origin?.continuation_token
    if (typeof separate === 'string' && separate) yield* position('content', withCursor(base, separate))
  }
  function* tails(value: unknown, prefix?: string): Generator<BrokerPagingTask, void> {
    const row = object(value)
    if (Array.isArray(value)) { for (const item of value) yield* tails(item,prefix); return }
    if (!row) return
    const ownPrefix = typeof row.full_record_cursor_prefix === 'string' ? row.full_record_cursor_prefix : prefix
    // A replayed JSONB receipt may have a different object key order. Array order still
    // follows the admitted page, and the same tail offset must resolve after a replay.
    for (const field of Object.keys(row).sort()) {
      const value = row[field]
      if (field === 'content_token' && typeof value === 'string' && base.workspace?.domain === 'chat') yield* position('content',withCursor(base,value))
      if ((field === 'full_record_cursor' || field === 'full_record_cursor_suffix') && typeof value === 'string' && base.workspace?.domain === 'knowledge')
        yield* position('content',withCursor(base,field.endsWith('suffix') ? `${ownPrefix ?? ''}${value}` : value))
      if (value && typeof value === 'object') yield* tails(value,ownPrefix)
    }
  }
  // Knowledge prefix tables are siblings of the records, rather than ancestors.
  const prefix = result.read_adapter_meta?.historical_window?.full_record_cursor_prefix
    ?? result.read_adapter_meta?.atomic_window?.full_record_cursor_prefix
  if (base.workspace?.domain === 'knowledge' || base.workspace?.domain === 'chat') yield* tails(result,prefix)
  if(base.workspace?.domain==='email') for(const record of result.records ?? []){
    const token=record?.latest_message_detail?.read_adapter_meta?.continuation?.token
    if(typeof token==='string' && typeof record.ref==='string') yield* position('content',{...base,count:1,workspace:{
      domain:'email',answer_contract:'fact',read_mode:'detail',record_ref:record.ref,count:1,email_cursor:token,
      ...(base.workspace.source_account_ids ? { source_account_ids: base.workspace.source_account_ids } : {}),
    }})
  }
}
const ENUMERATION_PAGE_PREFIX = 'Enumeration page '
const ENUMERATION_SUMMARY_PREFIX = 'Enumeration summary: '
/** A background object enumeration names its own position per page; the envelope carries one summary. */
function backgroundEnumerationSummary(pages: ExecuteToolBrokerReadOutput[], delivered: number): string | null {
  const last = pages.at(-1)
  const meta = last?.result.read_adapter_meta
  if (!last || !meta || meta.query_shape !== 'my_background_work.objects') return null
  const counts = (page: ExecuteToolBrokerReadOutput) => page.result.read_adapter_meta?.coverage ?? page.result.coverage
  const examined = pages.reduce((sum, page) => sum + (counts(page).examined_count ?? 0), 0)
  const total = counts(last).total_count ?? examined
  const hasMore = last.result.coverage.has_more === true || meta.coverage.has_more === true
  const remaining = Math.max(0, total - examined)
  return `${ENUMERATION_SUMMARY_PREFIX}${delivered} readable objects delivered from ${total} handled references; `
    + `${examined} of ${total} references examined in ${pages.length} pages`
    + (hasMore && remaining ? `, ${remaining} references remain unexamined in this envelope` : '') + '.'
}
function withBackgroundEnumerationSummary(
  result: ExecuteToolBrokerReadOutput['result'], pages: ExecuteToolBrokerReadOutput[],
): ExecuteToolBrokerReadOutput['result'] {
  const summary = backgroundEnumerationSummary(pages, result.records.length)
  const meta = result.read_adapter_meta
  if (!summary || !meta) return result
  const limitations = (meta.limitations ?? []).filter(line =>
    !line.startsWith(ENUMERATION_PAGE_PREFIX) && !line.startsWith(ENUMERATION_SUMMARY_PREFIX))
  return { ...result, read_adapter_meta: { ...meta, limitations: [...limitations, summary] } }
}
/** A reader that walked with its own cursor knows how many rows it delivered before this page. */
function withDeclaredOmittedCount(output: ExecuteToolBrokerReadOutput): ExecuteToolBrokerReadOutput {
  const meta = output.result.read_adapter_meta
  const declared = object(meta?.coverage)?.omitted_count
  if (typeof declared !== 'number' || !Number.isSafeInteger(declared) || declared < 0) return output
  return { ...output, result: { ...output.result,
    coverage: { ...output.result.coverage, omitted_count: declared },
    ...(meta ? { read_adapter_meta: { ...meta, coverage: { ...meta.coverage, omitted_count: declared } } } : {}) } }
}
// The adapter counts from the beginning of the window, while a broker call can
// start halfway through it. Each valid remainder must imply the same starting offset.
function backgroundProgress(pages: ExecuteToolBrokerReadOutput[]) {
  const shape = pages[0]?.result.read_adapter_meta?.query_shape
  if (shape !== 'my_background_work.actions' && shape !== 'my_background_work.messages') return
  const last = pages.at(-1)!.result
  const examined_count = last.read_adapter_meta?.coverage.examined_count ?? last.coverage.examined_count
  if (typeof examined_count !== 'number' || !Number.isSafeInteger(examined_count) || examined_count < 0) {
    return { consistent: false, returned_count: undefined }
  }
  let before: number | undefined
  let local = 0
  let consistent = true
  for (const { result } of pages) {
    const meta = result.read_adapter_meta
    local += result.records.length
    if (meta?.query_shape !== shape || meta.coverage.examined_count !== examined_count ||
        (meta.coverage.total_count !== undefined && meta.coverage.total_count !== examined_count) ||
        result.coverage.returned_count !== result.records.length ||
        (meta.coverage.returned_count !== undefined && meta.coverage.returned_count !== result.records.length) ||
        (meta.coverage.has_more !== undefined && meta.coverage.has_more !== result.coverage.has_more)) consistent = false
    const omitted = object(meta?.coverage)?.omitted_count
    if (omitted === undefined) continue
    if (!Number.isSafeInteger(omitted) || omitted < 0 || omitted > examined_count - local) {
      consistent = false
      continue
    }
    const offset = examined_count - omitted - local
    before ??= offset
    if (offset !== before || (omitted > 0) !== result.coverage.has_more) consistent = false
  }
  const returned_count = (before ?? 0) + local
  return { returned_count,
    consistent: consistent && returned_count <= examined_count && (returned_count < examined_count) === last.coverage.has_more }
}

function combine(pages: ExecuteToolBrokerReadOutput[], progress = backgroundProgress(pages)): ExecuteToolBrokerReadOutput {
  const first = pages[0]!, last=pages.at(-1)!
  if (pages.length === 1 && !progress) return withDeclaredOmittedCount(first)
  // One reading, one verdict. A page keeps its own has_more, but no page repeats a count: the
  // delivered, examined and omitted numbers stand once in the reading's own coverage.
  // Absence and completeness are only claimed when the last page was
  // reached, no continuation is left open and no final page withheld either.
  const openToken = last.result.read_adapter_meta?.continuation?.token ?? (last.result as Record<string, any>).continuation?.token
  const recency = last.result.read_adapter_meta?.query_shape === 'chat.thread_recency'
  const populationChanged = recency && pages.some(({ result }, index) => {
    if (!index) return false
    const previous = pages[index - 1]!.result
    const before = previous.read_adapter_meta?.coverage.examined_count ?? previous.coverage.examined_count
    const now = result.read_adapter_meta?.coverage.examined_count ?? result.coverage.examined_count
    return typeof before === 'number' && typeof now === 'number' && now !== before - previous.coverage.returned_count
  })
  const pageState = (page: ExecuteToolBrokerReadOutput) => {
    const coverage = page.result.coverage
    const raw = coverage as Record<string, any>
    const meta = page.result.read_adapter_meta?.coverage
    return {
      hasMore: coverage.has_more === true,
      negative: (meta?.negative_claims_allowed ?? coverage.negative_claims_allowed) === true,
      complete: (meta?.complete_for_request ?? raw.complete_for_request ?? coverage.status === 'complete_for_request') === true,
      exhausted: (meta?.predicate_exhausted ?? raw.predicate_exhausted) === true,
    }
  }
  const states = pages.map(pageState)
  const lastReached = last.result.coverage.has_more === false && !(typeof openToken === 'string' && openToken)
  const complete = !populationChanged && progress?.consistent !== false && lastReached && states.every(page => page.hasMore || page.complete)
  const negative = complete && states.every(page => page.hasMore || page.negative)
  const exhausted = complete && states.every(page => page.hasMore || page.exhausted)
  const status = ['error','failed'].includes(String(last.result.status)) ? last.result.status
    : complete ? 'success' : 'partial'
  const verdict = (coverage: Record<string, any> | null | undefined, metaCoverage?: Record<string, any> | null) => ({
    ...(coverage ?? {}),
    ...(coverage?.examined_count === undefined && metaCoverage?.examined_count !== undefined
      ? { examined_count: metaCoverage.examined_count } : {}),
    ...(coverage?.returned_count === undefined && metaCoverage?.returned_count !== undefined
      ? { returned_count: metaCoverage.returned_count } : {}),
    ...(typeof coverage?.has_more === 'boolean' ? { has_more: coverage.has_more } : {}),
    negative_claims_allowed: negative,
    complete_for_request: complete,
    predicate_exhausted: exhausted,
    status,
  })
  const overallAnswerability = last.result.read_adapter_meta?.answerability
    ? { ...last.result.read_adapter_meta.answerability,
        answerability: complete ? last.result.read_adapter_meta.answerability.answerability
          : last.result.read_adapter_meta.answerability.answerability === 'AUTHORITATIVE' ? 'USEFUL_PARTIAL'
            : last.result.read_adapter_meta.answerability.answerability }
    : undefined
  const lastMeta = last.result.read_adapter_meta
  const pageHasMore = (metadata: { coverage: unknown }, meta: Record<string, any> | null) => {
    const coverage = object(metadata.coverage) ?? object(meta?.coverage)
    return typeof coverage?.has_more === 'boolean' ? { has_more: coverage.has_more } : {}
  }
  const returned_count = progress?.returned_count ?? pages.reduce((n,p)=>n+p.result.coverage.returned_count,0)
  const combinedVerdict = verdict(lastMeta?.coverage, last.result.coverage)
  // The first page counts everything this reading starts from. A later page of most readers counts only what was left,
  // so its number beside all entries delivered said "26 of 1", or "10 of 22" when there were 32.
  const opening = first.result.read_adapter_meta?.coverage?.examined_count ?? first.result.coverage.examined_count
  const joined = pages.length > 1 && !progress && typeof combinedVerdict.examined_count === 'number'
  // Chat recency counts the *remaining* eligible keyset on every page.
  // A grant, removal or changed source can grow or shrink that window.
  // Count what was delivered here plus the last authorized remainder.
  // A topic search already gives the full, revision-bound population.
  const topic = lastMeta?.query_shape === 'chat.topic_search'
  const examined_count = !joined || topic ? combinedVerdict.examined_count
    : recency ? returned_count + Math.max(0, combinedVerdict.examined_count - last.result.coverage.returned_count)
    : Math.max(typeof opening === 'number' ? opening : combinedVerdict.examined_count, returned_count)
  // What was shown before this reading stands on its first page, too. The last page also counts the pages joined here.
  const shownBefore = combinedVerdict.shown_before === undefined ? {}
    : { shown_before: (first.result.read_adapter_meta?.coverage as Record<string, any> | undefined)?.shown_before ?? 0 }
  const topicOffset = topic ? shownBefore.shown_before ?? 0 : 0
  // The activity reader examines every visible title, including nonmatches. Its remainder counts matches only.
  const activityRemaining = lastMeta?.query_shape === 'activity.recents' ? lastMeta.coverage.omitted_count : undefined
  const overallCoverage = {...last.result.coverage,...combinedVerdict,
    ...(populationChanged ? { population_changed: true } : {}),
    returned_count, ...shownBefore, ...(joined ? { examined_count } : {}),
    ...(typeof examined_count === 'number' && Number.isSafeInteger(examined_count)
      ? { omitted_count: activityRemaining ?? Math.max(0, examined_count - returned_count - topicOffset) } : {}),
    normalized_count:pages.reduce((n,p)=>n+p.result.records.length,0)}
  const result = { ...last.result, status, intent:first.result.intent,
    records:pages.flatMap(p=>p.result.records),
    page_metadata:pages.length === 1 ? last.result.page_metadata : pages.map(p=>{
      const {records,...metadata}=p.result
      const meta = object(metadata.read_adapter_meta)
      return {...metadata,
        coverage: pageHasMore(metadata, meta),
        ...(meta ? {read_adapter_meta:{...meta,
          coverage: pageHasMore(metadata, meta),
          ...(meta.answerability ? {answerability: overallAnswerability} : {})}} : {}),
        record_count:records.length}
    }),
    provenance:{...last.result.provenance,source_refs:[...new Set(pages.flatMap(p=>p.result.provenance.source_refs))]},
    warnings:pages.flatMap(p=>p.result.warnings),
    coverage: overallCoverage,
    ...(lastMeta ? {read_adapter_meta:{...lastMeta,
      coverage: overallCoverage,
      ...(populationChanged ? { limitations: [...(lastMeta.limitations ?? []),
        'The conversation list changed between pages. The remainder is from the last delivered page. Restart for a current total.'] } : {}),
      ...(lastMeta.answerability ? {answerability: overallAnswerability} : {})}} : {}),
  } as ExecuteToolBrokerReadOutput['result']
  return { ...first, result: withBackgroundEnumerationSummary(result, pages),
    suggested_sources:pages.flatMap(p=>p.suggested_sources) }
}
function markIncomplete(result: ExecuteToolBrokerReadOutput['result'], restartNotice?: string): ExecuteToolBrokerReadOutput['result'] {
  const notice = restartNotice ?? 'Some source pages or full bodies remain available through the broker. The delivered selection does not prove absence or complete inspection.'
  const noContinuation = {supported:false,token:null} as const
  const meta = result.read_adapter_meta
  return {...result,status:'partial',
    coverage:{...result.coverage,has_more:true,status:'partial',negative_claims_allowed:false},
    ...(restartNotice ? {continuation:noContinuation,
      warnings:[...result.warnings,{code:'READ_ADAPTER_LIMITATION',message:restartNotice}]} : {}),
    ...(meta ? {read_adapter_meta:{...meta,
      ...(restartNotice ? {continuation:noContinuation,
        ...(meta.query_shape === 'current_state.changes' || meta.query_shape === 'current_state.changes_digest' ? {continue:null} : {})} : {}),
      coverage:{...meta.coverage,has_more:true,status:'partial',
        complete_for_request:false,predicate_exhausted:false,negative_claims_allowed:false},
      ...(meta.answerability ? {answerability:{...meta.answerability,
        answerability:meta.answerability.answerability === 'AUTHORITATIVE' ? 'USEFUL_PARTIAL' : meta.answerability.answerability}} : {}),
      limitations:[...(meta.limitations ?? []),notice]}} : {}),
  }
}

function withEmailRestartNotice(
  result: ExecuteToolBrokerReadOutput['result'],
  deliveredCount: number | undefined,
  restartIncomplete: boolean,
  onlyUndelivered = false,
): ExecuteToolBrokerReadOutput['result'] {
  const previous = deliveredCount === undefined
    ? 'The number of previously delivered records is unavailable.'
    : `${deliveredCount} records had already been delivered.`
  const notice = `The email source changed. ${onlyUndelivered ? 'An entry that was being read in parts changed and starts again. Entries already shown in full are not repeated.'
    : `${previous} The read restarted from the first page, so entries already shown can appear again here.`}${restartIncomplete ? ' The source changed again; the current result is incomplete and the read can be restarted through the broker.' : ''}`
  const meta = result.read_adapter_meta
  return {
    ...result,
    ...(meta ? { read_adapter_meta: { ...meta, limitations: [...(meta.limitations ?? []), notice] } } : {}),
    warnings: [...result.warnings, { code: 'READ_ADAPTER_LIMITATION', message: notice }],
  }
}

function pagingModelView(model: ExecuteToolBrokerReadOutput, delivery: {
  pagesRead: number; reachableMore: boolean; sourceScopeIncomplete: boolean
  fullItems: number; shortOnlyItems: number; continuationNotice?: string; notSelected?: string
}) {
  const { pagesRead, reachableMore, sourceScopeIncomplete, fullItems, shortOnlyItems, continuationNotice, notSelected } = delivery
  return {
    ...model,
    ...(continuationNotice ? { paging_notice: continuationNotice } : {}),
    paging_facts: { pages_read: pagesRead, more_available: reachableMore, source_scope_incomplete: sourceScopeIncomplete },
    delivery_scope: { full_items: fullItems, short_only_items: shortOnlyItems, full_content_delivered: !reachableMore && !sourceScopeIncomplete },
    ...(notSelected ? { not_selected: notSelected } : {}),
  }
}

/** Size the standard late paging projection with the same fields and notice as delivery. */
export function projectEmailPagingForByteFit(output: ExecuteToolBrokerReadOutput): ExecuteToolBrokerReadOutput {
  const positions = [output.result, ...(output.result.page_metadata ?? [])]
  const hasMore = output.result.coverage.has_more === true
  const reachableMore = !workspaceDeadlineToken(output) && hasMore && positions.some(result =>
    Boolean(result.read_adapter_meta?.continuation?.token ?? result.continuation?.token))
  const sourceScopeIncomplete = hasMore && !reachableMore
  const model = hasMore && !workspaceDeadlineToken(output)
    ? { ...output, result: markIncomplete(output.result) } : output
  return { ...output, model_view: pagingModelView(model, {
    pagesRead: output.result.page_metadata?.length ?? 1, reachableMore, sourceScopeIncomplete,
    fullItems: output.result.records.length, shortOnlyItems: 0,
  }) }
}

function emptyPagingResponse(
  output: ExecuteToolBrokerReadOutput, more: boolean, notice: string, restart: boolean,
): ExecuteToolBrokerReadOutput {
  const {result} = output
  const meta = result.read_adapter_meta
  const empty: ExecuteToolBrokerReadOutput['result'] = {...result,records:[],status:'partial',coverage:{...result.coverage,
    returned_count:0,normalized_count:0,has_more:more,status:'partial',negative_claims_allowed:false}}
  if (meta) {
    empty.read_adapter_meta={...meta,coverage:{...meta.coverage,returned_count:0,
      has_more:more,status:'partial',complete_for_request:false,predicate_exhausted:false,negative_claims_allowed:false},
      ...(meta.answerability ? {answerability:{...meta.answerability,
        answerability:meta.answerability.answerability==='AUTHORITATIVE'?'USEFUL_PARTIAL':meta.answerability.answerability}} : {}),
      limitations:[...(meta.limitations ?? []),...(restart ? [] : [notice])]}
  }
  const response = restart ? {...output,suggested_sources:[],result:markIncomplete({...empty,
    provenance:{...empty.provenance,source_refs:[]},
    ...(empty.read_adapter_meta ? {read_adapter_meta:{...empty.read_adapter_meta,source_refs:[]}} : {}),
  },notice)} : output
  const model=stripToolBrokerPagingForModel({...response,result:restart ? response.result : empty}) as ExecuteToolBrokerReadOutput
  return {...response,model_view:{...model,paging_notice:notice,paging_facts:{pages_read:0,more_available:false,source_scope_incomplete:more}},
    paging:{page_choice_ms:0,page_choice_calls:0,has_more:more,read_pages:0}}
}

export const executeBrokerPaging = (input: {
  request: ExecuteToolBrokerReadInput; state:BrokerPagingState|null
  read:(request:ExecuteToolBrokerReadInput, options?: { resumeDeadline?: string; retainedCursor?: string; authorizeOnly?: true })=>Promise<ExecuteToolBrokerReadOutput>
  reopenContent?: (entry: BrokerPagingContentOf) => Promise<BrokerPagingTask[]>
  reopenMcpResult?: (state: BrokerPagingState) => Promise<ExecuteToolBrokerReadOutput>
  judge:(raw:ExecuteToolBrokerReadOutput)=>Promise<unknown>
  persist:(state:BrokerPagingState)=>Promise<void>
}):Promise<ExecuteToolBrokerReadOutput> => withChatReadPages(() => withKnowledgeReadReuse(async () => {
  const request=input.request, query=brokerPagingQuery(request.intent,request.surface)
  let identity = currentChatRead()
  // Only the source callback owns this page. Cancellation, checkpointing and result projection
  // are shared by the read. A restored checkpoint already counts the earlier source pages.
  const readPage = (page: number | undefined, ...args: Parameters<typeof input.read>) =>
    identity ? withChatRead({ ...identity, page }, () => input.read(...args)) : input.read(...args)
  const reserveSdkResult = request.reserveSdkResult
  const currentStateRead = request.intent.workspace?.domain === 'current_state'
  request.signal?.throwIfAborted()
  let state=request.pageNext && input.state && input.state.query===query && input.state.thread===(request.chatThreadId ?? '') && input.state.surface===(request.surface ?? 'chat') ? structuredClone(input.state) : null
  if (request.intent.capability_id === MCP_READ_CAPABILITY_ID && input.reopenMcpResult && request.workspaceResultFits) {
    if (request.pageNext && !state) {
      throw new ToolBrokerError({ code: 'RESOURCE_UNAVAILABLE', retryable: false,
        message: 'No matching retained MCP page is available. Start a new authorized read.' })
    }
    if (await request.shouldCancel?.()) {
      throw new ToolBrokerError({ code: 'CANCELLED', message: 'The Tool Broker read was cancelled.', retryable: false })
    }
    const reopen = input.reopenMcpResult
    const reopenPage = (checkpoint: BrokerPagingState) => identity
      ? withChatRead({ ...identity, page: checkpoint.pages + 1 }, () => reopen(checkpoint)) : reopen(checkpoint)
    let original = state ? await reopenPage(state) : await readPage(1, { ...request, pageNext: false })
    if (!state) {
      state = { schema: 'sara.broker-paging.v1', query, thread: request.chatThreadId ?? '',
        surface: request.surface ?? 'chat', version: 0, rootRunId: original.broker_run_id,
        rootTask: { kind: 'source', intent: request.intent, key: request.idempotencyKey ?? original.broker_run_id },
        pending: [], deferred: [], visited: [], pages: 0 }
      if (request.workspaceResultFits(original)) {
        await input.persist({ ...state, version: 1, pages: 1 })
        return original
      }
      // Use the same retained bytes on every page, including the first after redaction/backing.
      original = await reopenPage(state)
      state.mcpFragmentIndex = 0
    }
    request.signal?.throwIfAborted()
    const fragments = splitBrokerJsonText(original.result.records, TOOL_BROKER_RUN_RESULT_MAX_BYTES)
    const index = state.mcpFragmentIndex ?? fragments.length
    if (index >= fragments.length) return emptyPagingResponse(original, false, 'All retained MCP result fragments were delivered.', false)
    const hasMore = index + 1 < fragments.length
    if (hasMore) state.mcpFragmentIndex = index + 1
    else delete state.mcpFragmentIndex
    state.pages++
    state.version++
    await input.persist(state)
    return {
      ...original,
      result: { ...original.result, status: 'partial',
        records: [{ mcp_result_fragment: { fragment_index: index, fragment_count: fragments.length, json_text: fragments[index] } }],
        coverage: { ...original.result.coverage, status: 'partial', completeness: 'partial', has_more: hasMore, negative_claims_allowed: false },
        warnings: [...original.result.warnings, { code: 'PARTIAL_RESULT',
          message: 'The MCP result is retained in indexed JSON text fragments. Repeat the same read with page next while more fragments remain. Join all fragments in order before using the complete evidence.' }],
      },
      paging: { page_choice_ms: 0, page_choice_calls: 0, read_pages: 1, has_more: hasMore,
        ...(hasMore ? { reason: 'byte_limit', next_cursor: state.rootRunId } : {}) },
    }
  }
  const raw:ExecuteToolBrokerReadOutput[]=[], views:ExecuteToolBrokerReadOutput[]=[], short:string[]=[]
  let ms=0,calls=0,full=0,deferred=0
  let stopReason: string | undefined
  let restartedEmail: { deliveredCount: number | undefined; delivered: string | undefined } | undefined
  let restartedDelivery: DeliveredMail | undefined
  let restartIncomplete = false
  const resultFits = request.workspaceResultFits
  const pageFits = resultFits && ((candidate: ExecuteToolBrokerReadOutput) => {
    if (!restartedEmail) return resultFits(candidate)
    // Once a restart has happened, another revision change can extend its delivery notice.
    // Count that possible wording before choosing the source window and its continuation.
    return resultFits({ ...candidate, result: withEmailRestartNotice(candidate.result, restartedEmail.deliveredCount, true, !!restartedEmail.delivered) })
  })
  let continuationNotice: string | undefined
  let omittedPage: ExecuteToolBrokerReadOutput | undefined
  const receipts = new Map<string, ExecuteToolBrokerReadOutput>()
  const contentByRun = new Map<string, BrokerPagingTask[]>()
  let initial:BrokerPagingTask = {kind:'source',intent:request.intent,key:request.idempotencyKey
    ?? (request.agentSessionRunId ? stablePagingRequestKey(request) : `toolbroker:paging:${randomUUID()}`)}
  let entry: BrokerPagingEntry | undefined = request.pageNext && state ? state.deferred.shift() ?? state.pending.shift() : initial
  let orderOnly = false
  let exhaustedRootDeadline: ExecuteToolBrokerReadOutput | undefined
  if (!entry && state) {
    // Re-authorize the original read through the canonical path even for exhausted state.
    const output=await readPage(1, {...request,intent:state.rootTask.intent,idempotencyKey:state.rootTask.key,pageNext:false})
    request.signal?.throwIfAborted()
    if (output.broker_run_id === state.rootRunId || !workspaceDeadlineToken(output)) {
      const notice='There are no pending supported pages or deferred bodies in this run. This is the previously observed source scope, not a fresh no-hit search. Repeat without page next to refresh it.'
      return emptyPagingResponse(output,state.unsupportedMore===true,notice,false)
    }
    entry = state.rootTask
    exhaustedRootDeadline = output
  }
  while(entry){
    request.signal?.throwIfAborted()
    if(await request.shouldCancel?.()) throw new ToolBrokerError({code:'CANCELLED',message:'The Tool Broker read was cancelled.',retryable:false})
    const remaining = request.dataQueryAll && request.dataQueryDeadline && raw.length > 0 ? request.dataQueryDeadline - Date.now() : undefined
    if (remaining !== undefined && remaining <= 0 && raw.length && state) {
      state.pending.unshift(entry); stopReason='time_limit'; break
    }
    const timeout = remaining !== undefined ? AbortSignal.timeout(Math.max(1, remaining)) : undefined
    const signal = timeout && request.signal ? AbortSignal.any([timeout, request.signal]) : timeout ?? request.signal
    let task: BrokerPagingTask
    let nextContent: BrokerPagingContentOf | undefined
    let readKey: string
    let output: ExecuteToolBrokerReadOutput
    try {
      if (entry.kind === 'content_of') {
        let contents = contentByRun.get(entry.runId)
        if (!contents) {
          const receipt = receipts.get(entry.runId)
          contents = receipt ? brokerPagingContentTasks(entry.intent, receipt)
            : await input.reopenContent?.(entry) ?? []
          signal?.throwIfAborted()
          contentByRun.set(entry.runId, contents)
          receipts.delete(entry.runId)
        }
        const content = contents?.[entry.offset]
        if (!content) throw new ToolBrokerError({code:'RESOURCE_UNAVAILABLE',
          error_class:'PAGING_RECEIPT_UNAVAILABLE',message:PAGING_RECEIPT_RESTART,retryable:false})
        task = scopedTask(state!.rootRunId, content)
        if (entry.offset + 1 < contents.length) nextContent = {...entry,offset:entry.offset + 1}
      } else task = entry
      // Newly derived signed positions enter the existing source validator as fresh reads.
      const replay = task.kind === 'deferred' && !task.deadline
      readKey = exhaustedRootDeadline || task === initial ? task.key
        : replay ? task.readKey ?? task.key : derivedPagingReadKey(state?.rootTask.key ?? initial.key, task)
      signal?.throwIfAborted()
      const delivered = task.kind === 'source' || task.deadline?.kind === 'source' ? deliveredMail(state) ?? restartedDelivery : undefined
      const retainedKnowledgeCursor = state && task.intent.workspace?.domain === 'knowledge' &&
        (task.intent.workspace.knowledge_cursor?.length ?? 0) > READ_CURSOR_MAX_LENGTH
        ? task.intent.workspace.knowledge_cursor : undefined
      // A deferred replay did not advance the checkpoint. Body pages are not always in
      // visited, so only use it as an ordinal when it accounts for every page.
      const page = !replay ? (state?.pages ?? 0) + 1
        : identity && state && state.visited.length === state.pages ? state.visited.lastIndexOf(task.key) + 1 || undefined : undefined
      output=exhaustedRootDeadline ?? await readPage(page, {...request,intent:task.intent,idempotencyKey:readKey,pageNext:false,signal,
        workspaceResultFits: pageFits, ...(delivered && listsMail(task.intent) ? { deliveredMail: delivered } : {}) },
        {resumeDeadline:task.deadline?.token, ...(retainedKnowledgeCursor ? {retainedCursor: retainedKnowledgeCursor} : {})})
      exhaustedRootDeadline = undefined
      signal?.throwIfAborted()
    } catch (error) {
      request.signal?.throwIfAborted()
      if (timeout?.aborted && !request.signal?.aborted && raw.length && state) {
        state.pending.unshift(entry); stopReason='time_limit'; break
      }
      if (entry.kind === 'content_of' && error instanceof ToolBrokerError &&
        (error.code === 'RESOURCE_UNAVAILABLE' || (error.error_class === 'STALE_CURSOR' && error.safe_details?.reason === 'expired'))) {
        if (!raw.length) throw new ToolBrokerError({code:'RESOURCE_UNAVAILABLE',
          error_class:'PAGING_RECEIPT_UNAVAILABLE',message:PAGING_RECEIPT_RESTART,retryable:false})
        continuationNotice = PAGING_RECEIPT_RESTART
        break
      }
      if (!state || entry === initial || !(error instanceof ToolBrokerError) ||
        error.error_class !== 'STALE_CURSOR' || error.safe_details?.reason !== 'revision_changed') throw error
      // A pinned search must not rerun the root query to explain a stale
      // position. The adapter has already rejected it under the current actor.
      if (entry.intent.workspace?.domain === 'knowledge' && entry.intent.workspace.rank_question &&
          error.field === 'knowledge_cursor' && !raw.length) throw error
      const staleEmail = entry.kind === 'source' && request.intent.workspace?.domain === 'email' &&
        !request.intent.workspace.email_cursor && error.field === 'email_cursor'
      if (!raw.length && !staleEmail) {
        const implicitDeferredPage = entry.kind === 'deferred' && !request.dataQueryResumeId
        if ((entry.kind !== 'source' && !implicitDeferredPage) || request.intent.workspace?.domain !== 'knowledge' ||
          request.intent.workspace.knowledge_cursor || error.field !== 'knowledge_cursor') throw error
        // The root read only re-authorizes this query. Its records do not belong to this continuation.
        const authorized = await readPage(1, {...request,intent:state.rootTask.intent,
          idempotencyKey:`toolbroker:paging:${randomUUID()}`,pageNext:false,signal},{authorizeOnly:true})
        signal?.throwIfAborted()
        return emptyPagingResponse(authorized,true,PAGING_REVISION_RESTART,true)
      }
      if (!staleEmail) {
        continuationNotice = PAGING_REVISION_RESTART
        break
      }
      if (!restartedEmail) {
        restartedEmail = {deliveredCount:state.emailDeliveredCount,delivered:state.emailDelivered}
        // Do not combine evidence from different source revisions. Start a fresh authorized read.
        raw.length=0; views.length=0; short.length=0; full=0; deferred=0
        receipts.clear()
        contentByRun.clear()
        restartedDelivery=deliveredMail(state)
        if (identity) identity = { ...identity, attempt: (identity.attempt ?? 1) + 1 }
        state=null
        initial={...initial,key:`toolbroker:paging:${randomUUID()}`}
        entry=initial
        continue
      }
      // A resumed enumeration cannot count pages from different source revisions together.
      state.pending=[{...initial,key:`toolbroker:paging:${randomUUID()}`}]
      if (request.dataQueryAll) state.dataQueryUncertain=true
      restartIncomplete=true
      break
    }
    state ??= {schema:'sara.broker-paging.v1',query,thread:request.chatThreadId ?? '',surface:request.surface ?? 'chat',version:0,rootRunId:output.broker_run_id,rootTask:initial,pending:[],deferred:[],visited:[],pages:0,
      ...(request.intent.workspace?.domain === 'email' ? {emailDeliveredCount:0} : {}),
      ...(listsMail(request.intent) ? {emailDelivered:restartedEmail?.delivered ?? ''} : {})}
    // Keep the position before this page. Its signed positions and counts may only advance
    // when the page can actually cross the guest bridge.
    const chatPage = task.intent.workspace?.domain === 'chat' && request.surface === 'chat'
    const beforePage: BrokerPagingState | undefined = reserveSdkResult || chatPage || state.emailDelivered !== undefined ? {
      ...state, pending: [...state.pending], deferred: [...state.deferred], visited: [...state.visited],
    } : undefined
    const sourceOutcome = output.result.read_adapter_meta?.read_outcome?.status
    const deadlineToken = workspaceDeadlineToken(output)
    const sourceKind = task.deadline?.kind ?? task.kind
    // A committed order is a source position, never a process-local promise.
    // It may be the same position again when hydration did not finish. Do
    // not mark it visited, skip it or count an empty delivery as a page.
    const orderToken = task.intent.workspace?.domain === 'knowledge' && task.intent.workspace.rank_question &&
      sourceOutcome === 'deadline' && !deadlineToken && !output.result.records.length
      ? output.result.read_adapter_meta?.continuation.token : undefined
    if (orderToken) {
      const intent = withCursor(task.intent, orderToken)
      const next = scopedTask(state.rootRunId, {
        kind: sourceKind === 'content' || entry.kind === 'content_of' ? 'content' : 'source',
        intent, key: taskKey(intent),
      })
      if (task.kind === 'deferred' && !task.deadline) {
        // A projected root may originally have had no cursor. Keep its
        // replay semantics but bind the new read key to the saved order.
        state.deferred.unshift({ ...next, kind: 'deferred', runId: task.runId })
      } else {
        if (nextContent) state.pending.unshift(nextContent)
        state.pending.unshift(next)
      }
      stopReason = 'time_limit'
      if (!raw.length) {
        raw.push(output)
        views.push(stripToolBrokerPagingForModel(output) as ExecuteToolBrokerReadOutput)
        orderOnly = true
      }
      break
    }
    const waitingRead = deadlineToken ? {
      kind: 'deferred', intent: task.intent, key: task.key,
      deadline: { token: deadlineToken, kind: sourceKind === 'content' ? 'content' : 'source' },
    } satisfies BrokerPagingTask : undefined
    // Other deferred entries already registered their positions before being deferred.
    const replayedPage = task.kind === 'deferred' && !task.deadline
    const positions = waitingRead || replayedPage ? undefined : brokerPagingPositions(task.intent, output)
    const first = positions?.next().value
    const sourcePage = first?.kind === 'source' ? first : undefined
    const hasContent = first?.kind === 'content' || (sourcePage !== undefined && positions?.next().done === false)
    const retryEmptyDeadline = !waitingRead && request.dataQueryAll === true && output.result.records.length === 0 &&
      (sourceOutcome === 'deadline' || sourceOutcome === 'timed_out') && !sourcePage && !hasContent
    if (waitingRead) {
      const meta = output.result.read_adapter_meta
      const outcome = meta?.read_outcome
      if (meta && outcome?.state) {
        // The retained read belongs to this loop invocation. Its repeat count never enters the paging checkpoint.
        const read = deadlineReads.getStore()?.get(waitingRead.deadline.token)
        const repeatCount = outcome.state === 'still_running' ? (read?.emptyFollowUps ?? 0) + 1 : 0
        if (read && outcome.state === 'still_running') read.emptyFollowUps = repeatCount
        output = { ...output, result: { ...output.result,
          read_adapter_meta: { ...meta, read_outcome: { ...outcome, repeat_count: repeatCount } },
        } }
      }
      state.deferred.unshift(waitingRead)
      if (nextContent) state.pending.unshift(nextContent)
      stopReason = 'time_limit'
    } else if (!replayedPage) {
      if (entry.kind !== 'content_of') state.visited.push(task.key)
      // Entries that the page choice holds back come from this page's own deferred task, so the walk is past them too.
      if (state.emailDelivered !== undefined && sourceKind === 'source') state.emailDelivered += deliveredMailKeys(output)
      state.pages++
      if (nextContent) state.pending.unshift(nextContent)
      else if (entry.kind === 'content_of') contentByRun.delete(entry.runId)
      const sourceMore = output.result.coverage.has_more === true
      if (retryEmptyDeadline) { state.pending.unshift(task); stopReason='time_limit' }
      else if(sourceMore && !sourcePage && !hasContent) {
        state.unsupportedMore=true
        if (sourceOutcome === 'deadline' || sourceOutcome === 'timed_out') state.dataQueryReason='time_limit'
      }
      if (hasContent) {
        receipts.set(output.broker_run_id, output)
        state.pending.push({ kind: 'content_of', intent: task.intent, runId: output.broker_run_id,
          readKey: freshReceiptKeys.get(output) ?? readKey, offset: 0 })
      }
      if (sourcePage) {
        const next = scopedTask(state.rootRunId,{...sourcePage,kind:sourceKind === 'content' ? 'content' : 'source'})
        if (next.key !== task.key && !state.visited.includes(next.key) &&
          !state.pending.some(queued => queued.kind !== 'content_of' && queued.key === next.key)) {
          state.pending.unshift(next)
        }
      }
    }
    const candidate=combine([...raw,output])
    if(!reserveSdkResult && raw.length && pageFits && !pageFits(candidate)){
      stopReason='byte_limit'
      if (beforePage && chatPage && entry.kind !== 'deferred' && !waitingRead && !retryEmptyDeadline) {
        // This position has not been delivered. Re-open it through the ordinary
        // validator and let the next response continue filling from there.
        state = {...beforePage, pending: [task, ...(nextContent ? [nextContent] : []), ...beforePage.pending]}
      } else if (beforePage && entry.kind === 'source' && !waitingRead && !retryEmptyDeadline && state.emailDelivered !== undefined) {
        // A mail list is read again either way. Its position stays the next one, so it still knows what was delivered.
        state = {...beforePage, pending: [entry, ...beforePage.pending]}
      } else if (!waitingRead && !retryEmptyDeadline) state.deferred.unshift({...task,readKey,kind:'deferred',runId:output.broker_run_id})
      break
    }
    // Native branches without a page field cannot publish a stub that asks for an impossible next.
    const emailPartsPage = output.result.read_adapter_meta?.query_shape === 'email.message_detail' &&
      output.result.records.some(record => object(record)?.parts_page === true)
    // Chat returns the authorized page directly. The caller owns relevance and
    // continuation. A second model must never decide which records disappear.
    const forceFull=request.surface==='chat'||!!waitingRead||currentStateRead||emailPartsPage||request.dataQueryAll===true||request.intent.sdk_collection_read!==undefined||task.kind==='deferred'||(!!request.intent.workspace&&!WORKSPACE_PAGING_FIELDS[request.intent.workspace.domain])
    const started=performance.now()
    const judgment=forceFull?undefined:await input.judge(output)
    if(!forceFull){ms+=performance.now()-started;calls++}
    const pageChoiceTimedOut=object(judgment)?.reason===BROKER_PAGE_CHOICE_TIMEOUT_REASON
    const projection=projectToolBrokerPage({raw:output,judgment,forceFull})
    const projected=projection.modelOutput as {page:ExecuteToolBrokerReadOutput;not_selected?:string}
    raw.push(output);views.push(projected.page)
    full+=projection.selected.length;deferred+=projection.deferred.length
    if (state.emailDeliveredCount !== undefined) state.emailDeliveredCount += projected.page.result.records.length
    if(request.dataQueryAll) {
      const records = output.result.records as Array<Record<string, unknown>>
      if (sourceKind === 'content' || (state.dataQueryCount === undefined && state.pages > 1)) state.dataQueryUncertain=true
      state.dataQueryCount=(state.dataQueryCount ?? 0)+records.filter(row => row.data_query_match !== 'gap').length
      const meta = output.result.read_adapter_meta
      if (records.some(row => row.data_query_match === 'gap' || row.content_fragment !== undefined ||
          (!request.intent.sdk_collection_read && ['task', 'board', 'document'].includes(String(request.intent.workspace?.domain)) &&
            (row.is_test === true || isTestMarker(row.title)))) ||
          (!waitingRead && !retryEmptyDeadline && ['deadline', 'timed_out', 'index_lag'].includes(meta?.read_outcome?.status ?? '')) ||
          (request.intent.workspace?.domain === 'calendar' && meta?.limitations?.some(message => message.startsWith('Some matching calendar records were omitted')))) state.dataQueryUncertain=true
    }
    if(projected.not_selected)short.push(projected.not_selected)
    if(pageChoiceTimedOut)short.push(BROKER_PAGE_CHOICE_TIMEOUT_NOTICE)
    if(projection.deferred.length)state.deferred.push({...task,readKey,kind:'deferred',runId:output.broker_run_id})
    if (reserveSdkResult && beforePage) {
      if ((raw.length > 1 && pageFits && !pageFits(candidate)) ||
          !reserveSdkResult(pagingResult(state))) {
        raw.pop()
        views.pop()
        full -= projection.selected.length
        deferred -= projection.deferred.length
        if (projected.not_selected) short.pop()
        if (pageChoiceTimedOut) short.pop()
        state = beforePage
        if (waitingRead) {
          state.deferred.unshift(waitingRead)
          if (nextContent) state.pending.unshift(nextContent)
        } else if (entry.kind === 'deferred') state.deferred.unshift(entry)
        else state.pending.unshift(entry)
        stopReason = 'byte_limit'
        omittedPage = output
        break
      }
    }
    // The requested header or whole original is available. The next older
    // message remains in the checkpoint for an explicit continuation.
    // A resumed native list task no longer requests the original body.
    const mail = task.intent.workspace
    const firstHeader = object(output.result.records[0])
    const meta = output.result.read_adapter_meta
    if (raw.length === 1 && request.surface === 'chat' && !request.dataQueryAll && (request.intent.coverage_goal ?? 'bounded') === 'bounded' &&
        mail?.domain === 'email' && mail.answer_contract === 'fact' && mail.read_mode === 'list' &&
        mail.count === 1 && mail.order_by === 'newest_first' && mail.direction === 'inbound' &&
        mail.participants?.length === 1 && mail.participants[0]?.role === 'sender' && meta?.query_shape === 'email.sender_recency' &&
        meta.answerability?.resolution?.outcome === 'unambiguous' && meta.answerability.answerability !== 'INSUFFICIENT' &&
        firstHeader?.direction === 'inbound' && typeof firstHeader.ref === 'string' && meta.source_refs?.includes(firstHeader.ref) &&
        output.result.provenance.source_refs.includes(firstHeader.ref) &&
        (!mail.include_latest_body || (!hasContent && hasCompleteLatestMailBody(firstHeader)))) break
    if (output.result.read_adapter_meta?.response_full && state.pending.length) break
    // The next page of a text search runs the whole search again. When another page of this size no
    // longer fits the answer, it would be read and put aside. It stays the pending continuation.
    if (meta?.query_shape === 'email.text_search' && !request.dataQueryAll && pageFits && state.pending.length &&
        !pageFits(combine([...raw, output]))) { stopReason='byte_limit'; break }
    // Deferred pages stay reachable without consuming the automatic enumeration budget twice.
    if(waitingRead || currentStateRead || emailPartsPage || retryEmptyDeadline || request.intent.sdk_collection_read?.singlePage) break
    if (request.dataQueryAll && request.dataQueryDeadline && Date.now() >= request.dataQueryDeadline &&
        (!reserveSdkResult || state.pending.length || state.deferred.length)) {
      stopReason = 'time_limit'
      break
    }
    if((task.kind==='deferred' && !request.dataQueryAll)||(request.intent.workspace?.domain==='task' && request.intent.workspace.read_mode==='open_enumeration' && !request.dataQueryAll && !['sufficient','exhaustive'].includes(request.intent.coverage_goal ?? 'bounded'))||!pageFits||!pageFits(candidate))break
    entry=state.pending.shift()
  }
  if (!state || (!raw.length && !omittedPage)) throw new Error('The broker paging state produced no readable page.')
  request.signal?.throwIfAborted()
  if (!continuationNotice) {
    state.version++
    try {
      await input.persist(state).catch(async error => {
        if (!state?.emailDelivered || !(error instanceof ToolBrokerError) || error.error_class !== BROKER_PAGING_STATE_TOO_LARGE) throw error
        // Thousands of mails: the signed position alone still leads on while the mailbox does not change.
        delete state.emailDelivered
        await input.persist(state)
      })
    }
    catch (error) {
      if (!(error instanceof ToolBrokerError) || error.error_class !== BROKER_PAGING_STATE_TOO_LARGE) throw error
      continuationNotice = PAGING_STATE_RESTART
    }
  }
  request.signal?.throwIfAborted()
  if (!raw.length && omittedPage) {
    const reachableMore = !continuationNotice
    const output = emptyPagingResponse(omittedPage, true, continuationNotice ??
      'The current SDK response budget left this source page undelivered. Resume from the existing continuation.', true)
    return {
      ...output,
      model_view: { ...object(output.model_view), paging_facts: {
        pages_read: 0, more_available: reachableMore, source_scope_incomplete: !reachableMore,
      } },
      paging: { page_choice_ms: 0, page_choice_calls: 0, read_pages: 0, has_more: true,
        reason: reachableMore ? 'byte_limit' : 'source_incomplete',
        ...(reachableMore ? { next_cursor: state.rootRunId } : {}) },
    }
  }
  return pagingResult(state)

  function pagingResult(state: BrokerPagingState): ExecuteToolBrokerReadOutput {
    const reachableMore=!continuationNotice && (state.pending.length>0||state.deferred.length>0)
    const pagesRead = orderOnly ? 0 : raw.length
    const progress = backgroundProgress(raw)
    const hasMore = reachableMore || !!continuationNotice || state.unsupportedMore === true
    const sourceScopeIncomplete = !!continuationNotice || state.unsupportedMore === true || progress?.consistent === false
    const output={...combine(raw, progress)}, model={...combine(views, progress)}
    if (restartedEmail) {
      const onlyUndelivered = !!restartedEmail.delivered
      output.result = withEmailRestartNotice(output.result, restartedEmail.deliveredCount, restartIncomplete, onlyUndelivered)
      model.result = withEmailRestartNotice(model.result, restartedEmail.deliveredCount, restartIncomplete, onlyUndelivered)
    }
    if (continuationNotice) output.result = markIncomplete(output.result, continuationNotice)
    // A deferred body is not fully inspected evidence, regardless of source enumeration coverage.
    if (hasMore && (continuationNotice || !workspaceDeadlineToken(raw.at(-1)!))) {
      const meta = model.result.read_adapter_meta
      model.result = markIncomplete(model.result, continuationNotice)
      // Thought coverage belongs to the standard list. The separate group already carries its
      // own count and the broker advertises and retains its continuation above.
      if (meta?.query_shape === 'my_background_work.topics' && model.result.read_adapter_meta &&
          !sourceScopeIncomplete && state.deferred.length === 0 &&
          state.pending.every(entry => entry.kind === 'content' || entry.kind === 'content_of')) {
        model.result.read_adapter_meta.coverage = meta.coverage
        model.result.read_adapter_meta.answerability = meta.answerability
      }
    }
    const reason = request.dataQueryAll
      ? continuationNotice || progress?.consistent === false ? 'source_incomplete'
        : state.unsupportedMore ? state.dataQueryReason ?? 'pagination_unsupported'
        : stopReason ?? (state.dataQueryUncertain ? 'source_incomplete' : undefined)
      : reserveSdkResult ? stopReason : undefined
    return {
      ...output,
      model_view: pagingModelView(model, { pagesRead, reachableMore, sourceScopeIncomplete,
        fullItems: full, shortOnlyItems: deferred, continuationNotice, notSelected: short.join(' '),
      }),
      paging: {
        page_choice_ms: ms, page_choice_calls: calls, has_more: hasMore, read_pages: pagesRead,
        ...(reachableMore ? { next_cursor: state.rootRunId } : {}),
        ...(request.dataQueryAll ? { count: state.dataQueryCount ?? 0 } : {}),
        ...(reason ? { reason } : {}),
      },
    }
  }
}))

/** Private storage format. Repeated source selectors occur once, never once per signed position. */
export function compactBrokerPagingState(state:BrokerPagingState):Record<string,unknown> {
  const base=state.rootTask.intent as unknown as Record<string,unknown>
  function task(value:BrokerPagingEntry):Record<string,unknown>{
    const {intent,...identity}=value
    const row=intent as unknown as Record<string,unknown>
    const patch:Record<string,unknown>={},removed:string[]=[]
    for(const key of Object.keys(base))if(!(key in row))removed.push(key)
    for(const [key,value] of Object.entries(row)){
      if(key==='workspace' && object(base.workspace) && object(value)){
        const initial=base.workspace as Record<string,unknown>,next=value as Record<string,unknown>
        const changed=Object.fromEntries(Object.entries(next).filter(([k,v])=>JSON.stringify(v)!==JSON.stringify(initial[k])))
        const absent=Object.keys(initial).filter(k=>!(k in next))
        if(Object.keys(changed).length||absent.length)patch.workspace={changed,removed:absent}
      }else if(JSON.stringify(value)!==JSON.stringify(base[key]))patch[key]=value
    }
    return {...identity,patch,removed}
  }
  return {...state,layout:'overrides.v1',pending:state.pending.map(task),deferred:state.deferred.map(task)}
}
export function restoreBrokerPagingState(value:unknown):BrokerPagingState|null {
  const row=object(value)
  if(row?.schema!=='sara.broker-paging.v1'||row.layout!=='overrides.v1'||!object(row.rootTask?.intent)||!Array.isArray(row.pending)||!Array.isArray(row.deferred)||!Array.isArray(row.visited))return null
  const base=row.rootTask.intent
  function task(value:Record<string,any>):BrokerPagingEntry{
    const {patch,removed,...identity}=value
    const intent={...base,...patch}
    for(const key of removed ?? [])delete intent[key]
    if(patch?.workspace && object(base.workspace)){
      intent.workspace={...base.workspace,...patch.workspace.changed}
      for(const key of patch.workspace.removed ?? [])delete intent.workspace[key]
    }
    return {...identity,intent} as BrokerPagingEntry
  }
  const {layout,emailDeliveredCount,emailDelivered,...state}=row
  return {...state,pending:row.pending.map(task),deferred:row.deferred.map(task),
    ...(Number.isSafeInteger(emailDeliveredCount) && emailDeliveredCount >= 0 ? {emailDeliveredCount} : {}),
    ...(typeof emailDelivered === 'string' && emailDelivered.length % DELIVERED_MAIL_KEY_LENGTH === 0 ? {emailDelivered} : {}),
  } as BrokerPagingState
}
