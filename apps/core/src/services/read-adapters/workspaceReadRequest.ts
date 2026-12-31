import { workspaceReadDefaultCount } from './domains'
import type { WorkspaceReadRequest } from '../../toolbroker/types'
import { openReadCursor, readCursorBinding, readCursorStaleError, ReadAdapterRequestError, sealReadCursor } from './ReadAdapter'
import type { WorkspaceReadInput } from './ReadAdapterRegistry'
import { CALENDAR_READ_EVENT_CEILING } from './CalendarReadAdapter'
import type { DocumentDataQuery } from './DocumentReadAdapter'

/** The typed workspace read request, exactly as the model supplied it. */
export type { WorkspaceReadRequest }

export const DOCUMENT_INVENTORY_PAGE_SIZE = 105

/** Consumed by the email/document workspace wrapper/Broker, not a source adapter selector. */
export const WORKSPACE_READ_WRAPPER_CONSUMED_FIELDS = Object.freeze(['coverage_goal'] as const)

export { workspaceReadDefaultCount }

/**
 * Every field of every union member, and where it goes.
 *
 * This exists to be asserted against, not to be read at runtime. The recurring defect here is a
 * field that both ends handle correctly and something in the middle drops: a response schema that
 * omitted a property, a broker that forwarded four of seven intent fields, an untyped filter bag
 * that accepted a key nobody consumed. A schema field absent from this map is a field nobody
 * decided about, so the round-trip test fails on it rather than the model finding out by being
 * ignored.
 */
export const WORKSPACE_READ_CONSUMED_FIELDS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    calendar: Object.freeze([
      'calendar_cursor',
      'domain',
      'answer_contract',
      'read_mode',
      'time_range',
      'record_ref',
      'query',
      'filters',
      'count',
      'question',
    ]),
    email: Object.freeze([
      'include_latest_body',
      'domain',
      'source_account_ids',
      'answer_contract',
      'participants',
      'direction',
      'has_attachments',
      'date_range',
      'thread_ref',
      'topic_terms',
      'read_mode',
      'reply_state',
      'noise',
      'record_ref',
      'order_by',
      'email_cursor',
      'count',
      'question',
    ]),
    contact: Object.freeze([
      'created_at',
      'created_order',
      'contact_cursor',
      'domain',
      'answer_contract',
      'read_mode',
      'name',
      'email',
      'record_ref',
      'count',
      'question',
    ]),
    task: Object.freeze([
      'created_order',
      'domain',
      'answer_contract',
      'read_mode',
      'due_range',
      'record_ref',
      'assignee',
      'task_filters',
      'task_cursor',
      'count',
      'question',
    ]),
    note: Object.freeze([
      'domain',
      'answer_contract',
      'read_mode',
      'record_ref',
      'note_filters',
      'query',
      'note_cursor',
      'count',
      'question',
    ]),
    initiative: Object.freeze([
      'initiative_cursor',
      'domain',
      'answer_contract',
      'read_mode',
      'status',
      'hat_ref',
      'type',
      'record_ref',
      'count',
      'question',
    ]),
    routine: Object.freeze(['domain', 'answer_contract', 'read_mode', 'record_ref', 'continuation_token', 'count', 'question']),
    company: Object.freeze([
      'company_cursor',
      'name',
      'query',
      'domain',
      'answer_contract',
      'read_mode',
      'record_ref',
      'count',
      'question',
    ]),
    document: Object.freeze([
      'document_projection',
      'inventory_page_size',
      'selectors',
      'date_range',
      'domain',
      'answer_contract',
      'read_mode',
      'record_ref',
      'document_cursor',
      'document_filters',
      'count',
      'question',
    ]),
    chat: Object.freeze([
      'domain',
      'title',
      'answer_contract',
      'read_mode',
      'record_ref',
      'date_range',
      'include_archived',
      'continuation_token',
      'count',
      'question',
      'topic_terms',
    ]),
    knowledge: Object.freeze([
      'domain',
      'category',
      'answer_contract',
      'read_mode',
      'subject',
      'label',
      'object_type',
      'record_ref',
      'name',
      'section',
      'knowledge_cursor',
      'count',
      'rank_question',
      'source_state',
      'question',
    ]),
    product_help: Object.freeze([
      'domain',
      'answer_contract',
      'read_mode',
      'locale',
      'query',
      'record_ref',
      'route_id',
      'count',
      'question',
    ]),
    activity: Object.freeze([
      'name',
      'continuation_token',
      'domain',
      'answer_contract',
      'read_mode',
      'record_ref',
      'date_range',
      'count',
      'question',
    ]),
    my_background_work: Object.freeze(['domain', 'answer_contract', 'read_mode', 'continuation_token', 'date_range', 'record_ref', 'count', 'question']),
    current_state: Object.freeze(['domain', 'answer_contract', 'read_mode', 'continuation_token', 'date_range', 'stores', 'count']),
    lagebild: Object.freeze(['domain', 'answer_contract', 'read_mode', 'days', 'section', 'count', 'question']),
    board: Object.freeze([
      'name',
      'domain',
      'answer_contract',
      'read_mode',
      'board_id',
      'board_filter',
      'board_sort',
      'board_cursor',
      'count',
      'question',
    ]),
  })

/** A read that also returns mails, notes, tasks and knowledge of other domains: the preparation of calendar events,
 * the overview of a person and the page about everything that is new. Without mail access the rest stays readable, so such a read is not refused: the
 * executor leaves its mail part out. */
export function readsOtherDomains(payloadValue: unknown): boolean {
  const payload = (payloadValue ?? {}) as { domain?: unknown; read_mode?: unknown; stores?: unknown; continuation_token?: unknown; filters?: { intent?: unknown } | null }
  return payload.domain === 'calendar' && payload.filters?.intent === 'preparation' ||
    payload.domain === 'contact' && payload.read_mode === 'open_and_new' ||
    payload.domain === 'current_state' && payload.read_mode === 'changes_digest' && payload.stores === undefined && payload.continuation_token === undefined
}

// The aggregate read can issue an exact next page in a different domain. Keep its position
// signed and independently scoped, while ordinary next calls retain their Broker checkpoint.
export const CURRENT_STATE_PART_CURSOR_PREFIX = 'current-state:'
export const CURRENT_STATE_TOOL_ATTEMPTS_CURSOR_PREFIX = `${CURRENT_STATE_PART_CURSOR_PREFIX}tool-attempts:`

export function isCurrentStateToolAttemptsContinuation(payload: Record<string, unknown>) {
  return payload.domain === 'current_state' && payload.read_mode === 'open_and_new' &&
    typeof payload.continuation_token === 'string' &&
    payload.continuation_token.startsWith(CURRENT_STATE_TOOL_ATTEMPTS_CURSOR_PREFIX)
}

type CurrentStatePartSelector = { domain: 'current_state' | 'my_background_work'; read_mode: string }
type CurrentStatePartScope = { tenantId: string; userId: string }

function currentStatePartCursorClaims(scope: CurrentStatePartScope, selector: CurrentStatePartSelector) {
  return { scope: { tenantId: scope.tenantId, actorId: scope.userId },
    adapter: 'current_state', shape: 'current_state.open_and_new',
    binding: readCursorBinding({ domain: selector.domain, read_mode: selector.read_mode }) }
}

export function sealCurrentStatePartCursor(scope: CurrentStatePartScope, selector: CurrentStatePartSelector, cursor: string) {
  return CURRENT_STATE_PART_CURSOR_PREFIX + sealReadCursor({ ...currentStatePartCursorClaims(scope, selector), position: cursor })
}

function unwrapCurrentStatePartCursor(scope: CurrentStatePartScope, selector: CurrentStatePartSelector,
  cursor: string | undefined) {
  if (!cursor?.startsWith(CURRENT_STATE_PART_CURSOR_PREFIX)) return cursor
  const position = openReadCursor({ ...currentStatePartCursorClaims(scope, selector),
    token: cursor.slice(CURRENT_STATE_PART_CURSOR_PREFIX.length), field: 'continuation_token' })
  if (typeof position !== 'string' || !position) throw readCursorStaleError('continuation_token', 'malformed')
  return position
}

/**
 * Map the model's request onto the adapter input for its domain.
 *
 * Named field by field on purpose. A spread would carry whatever the schema happens to have and
 * hide the moment a new field stops being handled; here, adding one to the schema without adding
 * it here fails the round-trip test by name.
 */
export function toWorkspaceReadAdapterInput(input: {
  workspace: WorkspaceReadRequest
  tenantId: string
  userId: string | null
  chatThreadId?: string | null
  signal?: AbortSignal
  /** Server-resolved result formatting, not a field accepted by workspace_read. */
  documentResultTimeZone?: string
  documentExpectedVersionId?: string
  /** Server-prepared rail selectors; never accepted from native workspace_read arguments. */
  documentDataQuery?: DocumentDataQuery
  sdkCollectionRead?: { query?: string }
}): WorkspaceReadInput {
  const { workspace } = input
  if (!input.userId) {
    throw new ReadAdapterRequestError(
      'invalid_request',
      'workspace_read requires the authenticated workspace user.'
    )
  }
  const shared = {
    tenantId: input.tenantId,
    userId: input.userId,
    answerContract: workspace.answer_contract,
    question: workspace.question,
    count: workspace.count ?? workspaceReadDefaultCount(workspace.answer_contract),
    signal: input.signal,
  }

  switch (workspace.domain) {
    case 'calendar':
      return {
        ...shared,
        // The context readers run once per source page, so the events of the window belong on one page.
        count: workspace.count ?? (workspace.filters?.intent === 'preparation' ? CALENDAR_READ_EVENT_CEILING : shared.count),
        domain: 'calendar',
        cursor: workspace.calendar_cursor,
        readMode: workspace.read_mode,
        timeRange: workspace.time_range,
        recordRef: workspace.record_ref,
        query: workspace.query,
        filters: workspace.filters,
      }
    case 'email':
      return {
        ...shared,
        domain: 'email',
        sourceAccountIds: workspace.source_account_ids,
        includeLatestBody: workspace.include_latest_body,
        requestedCount: workspace.count,
        participants: workspace.participants,
        direction: workspace.direction,
        hasAttachments: (workspace as typeof workspace & { has_attachments?: boolean }).has_attachments,
        dateRange: workspace.date_range,
        threadRef: workspace.thread_ref,
        topicTerms: workspace.topic_terms,
        replyStates: workspace.reply_state,
        noise: workspace.noise,
        readMode: workspace.read_mode,
        recordRef: workspace.record_ref,
        orderBy: workspace.order_by,
        cursor: workspace.email_cursor,
      }
    case 'contact':
      return {
        ...shared,
        domain: 'contact',
        createdAt: workspace.created_at,
        createdOrder: workspace.created_order,
        cursor: (workspace as typeof workspace & { contact_cursor?: string }).contact_cursor,
        readMode: workspace.read_mode,
        name: workspace.name,
        email: workspace.email,
        recordRef: workspace.record_ref,
      }
    case 'task':
      return {
        ...shared,
        domain: 'task',
        createdOrder: workspace.created_order,
        readMode: workspace.read_mode,
        dueRange: workspace.due_range,
        recordRef: workspace.record_ref,
        assignee: workspace.assignee,
        filters: workspace.task_filters,
        cursor: workspace.task_cursor,
        ...(input.sdkCollectionRead ? { sourceDisclosure: true, sdkCollectionRead: true } : {}),
      }
    case 'note':
      return {
        ...shared,
        domain: 'note',
        readMode: workspace.read_mode,
        recordRef: workspace.record_ref,
        filters: workspace.note_filters,
        query: workspace.query,
        cursor: workspace.note_cursor,
      }
    case 'document':
      return {
        ...shared,
        domain: 'document',
        projection: workspace.document_projection,
        inventoryPageSize: workspace.inventory_page_size,
        resultTimeZone: input.documentResultTimeZone,
        expectedAssetVersionId: input.documentExpectedVersionId,
        ...(input.documentDataQuery ? { dataQuery: input.documentDataQuery } : {}),
        count: workspace.count ?? (workspace.document_projection === 'filename_inventory'
          ? workspace.inventory_page_size ?? DOCUMENT_INVENTORY_PAGE_SIZE : shared.count),
        readMode: workspace.read_mode,
        recordRef: workspace.record_ref,
        cursor: workspace.document_cursor,
        filters: workspace.document_filters,
        selectors: (workspace as typeof workspace & {
          selectors?: import('./DocumentReadAdapter').DocumentReadSelector[]
        }).selectors,
        dateRange: (workspace as typeof workspace & {
          date_range?: { from?: string; to?: string }
        }).date_range,
      }
    case 'initiative':
      return {
        ...shared,
        domain: 'initiative',
        ...(input.sdkCollectionRead ? { sdkCollectionRead: input.sdkCollectionRead } : {}),
        cursor: (workspace as typeof workspace & { initiative_cursor?: string }).initiative_cursor,
        readMode: workspace.read_mode,
        status: workspace.status,
        hatRef: workspace.hat_ref,
        type: workspace.type,
        recordRef: workspace.record_ref,
      }
    case 'routine':
      return { ...shared, domain: 'routine', readMode: workspace.read_mode, recordRef: workspace.record_ref, cursor: workspace.continuation_token }
    case 'company':
      return {
        ...shared,
        domain: 'company',
        cursor: (workspace as typeof workspace & { company_cursor?: string }).company_cursor,
        readMode: workspace.read_mode,
        recordRef: workspace.record_ref,
        name: workspace.name,
        query: workspace.query,
      }
    case 'chat':
      return {
        ...shared,
        domain: 'chat',
        readMode: workspace.read_mode,
        title: workspace.title,
        ...(workspace.read_mode === 'memory_receipt' ? { receiptThreadId: input.chatThreadId } : {}),
        recordRef: workspace.record_ref,
        dateRange: workspace.date_range,
        includeArchived: workspace.include_archived,
        continuationToken: workspace.continuation_token,
        topicTerms: (workspace as typeof workspace & { topic_terms?: string[] }).topic_terms,
      }
    case 'knowledge':
      return {
        ...shared,
        domain: 'knowledge',
        category: workspace.category,
        readMode: workspace.read_mode === 'detail' ? 'object' : workspace.read_mode,
        subject: workspace.subject,
        label: workspace.label,
        rankQuestion: workspace.rank_question,
        sourceState: workspace.source_state,
        objectType: workspace.object_type,
        recordRef: workspace.record_ref,
        name: workspace.name,
        section: workspace.section,
        cursor: workspace.knowledge_cursor,
        // The caller's own count, carried next to the shared default rather than merged into it:
        // this domain returns the whole page unless somebody deliberately asked for less, and a
        // default cannot be told from a request once the two are the same field (issue 0853).
        requestedCount: workspace.count,
      }
    case 'product_help':
      return {
        ...shared,
        domain: 'product_help',
        readMode: workspace.read_mode,
        locale: workspace.locale,
        query: workspace.query,
        recordRef: workspace.record_ref,
        routeId: workspace.route_id,
      }
    case 'activity':
      return {
        ...shared,
        domain: 'activity',
        name: workspace.name,
        cursor: workspace.continuation_token,
        workspaceId: input.tenantId,
        readMode: workspace.read_mode,
        recordRef: workspace.record_ref,
        dateRange: workspace.date_range,
      }
    case 'my_background_work':
      return { ...shared, domain: 'my_background_work', readMode: workspace.read_mode,
        cursor: unwrapCurrentStatePartCursor(shared, workspace, workspace.continuation_token),
        dateRange: workspace.date_range, recordRef: workspace.record_ref }
    case 'current_state': {
      if (workspace.read_mode === 'open_and_new')
        return { ...shared, domain: 'current_state', readMode: 'open_and_new',
          dateRange: workspace.date_range, cursor: workspace.continuation_token }
      const { from, to } = workspace.date_range ?? {}
      if (!from || !to) throw new ReadAdapterRequestError('invalid_request', 'Changes require date_range.from and date_range.to; for page: next pass the same date_range as on the first page.')
      return {
        ...shared, domain: 'current_state',
        readMode: workspace.read_mode === 'changes_digest' ? 'changes_digest' : 'changes',
        cursor: unwrapCurrentStatePartCursor(shared, workspace, workspace.continuation_token),
        dateRange: { from, to }, stores: workspace.stores, requestedCount: workspace.count,
      }
    }
    case 'lagebild':
      return { ...shared, domain: 'lagebild', readMode: workspace.read_mode ?? 'overview', days: workspace.days, section: workspace.section }
    case 'board':
      return {
        ...shared,
        domain: 'board',
        name: workspace.name,
        readMode: workspace.read_mode,
        boardId: workspace.board_id,
        filter: workspace.board_filter,
        sort: workspace.board_sort,
        cursor: workspace.board_cursor,
      }
  }
}
