import { recordChatDelegationRead } from '../chat/ChatTurnSnapshot'
import { delegationReceipt, readDelegationInstructions } from '../../coordination/delegation/handover'
import { taskCategoryPredicate } from '../TaskDevelopmentScope'
import { notInProjectInbox } from '../work/orderRules'
import { readCanonicalTaskRuntimeSource, agentSessionScope } from '../../db/repositories/agentSession'
import { countTasksClosedToAi, taskOpenToAi, tasksClosedToAiNote, workspaceObjectAiVisibility } from '../../db/repositories/objectRef'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { countTaskParts } from './taskPartCounts'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { ContactLifecycleService } from '../contacts/lifecycle/service'
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import { createHash } from 'node:crypto'

import { getDatabase, type Database } from '../../config/database'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import { emailSearchTermVariants } from '../retrieval/emailSearchTerms'
import { applyTestObjectMarkers, testTaskExclusionSql } from '../TestObjectMarkerService'
import { getWorkspaceTaskReadStatementTimeoutMs } from '../../config/searchTimeouts'
import {
  TASK_OPEN_STATUSES,
  TASK_PREVIEW_BLOCKED_REASON_CHARS,
  TASK_PREVIEW_NEXT_ACTION_CHARS,
  TASK_PREVIEW_TITLE_CHARS,
  TASK_READ_DEFAULT_COUNT,
  TASK_READ_MAX_COUNT,
} from '../../config/workspaceTaskReadLimits'
import {
  normalizeEmailContactNameTokens,
  contactNameMatchesTokens,
} from '../retrieval/EmailRetrievalGatewayService'
import {
  COVERAGE_MATCH_COUNT_CEILING,
  decodeReadCursor,
  openReadCursor,
  sealReadCursor,
  readCursorStaleError,
  encodeReadCursor,
  readCursorBinding,
  openServerReadCheckpoint, serverReadCheckpoint, type ServerReadPage,
  ReadAdapterRequestError,
  saturatedMatchCountLimitation,
  type ReadCursorPosition,
} from './ReadAdapter'
import type {
  TaskAssigneeResolution,
  TaskAssigneeSelector,
  TaskCanonicalReadGateway,
  TaskCanonicalReadResult,
  TaskChangesNotListed,
  TaskReadFilters,
  TaskWorkspaceReadInput,
} from './TaskReadAdapter'
import { narrowedTaskRead } from './TaskReadAdapter'

/** Canonical live Task/routine read fence, shared by broker admission and own-Task continuation. */
export async function readTaskSurfaceSource(db: Kysely<Database>, input: {
  tenantId: string; userId?: string | null; agentId?: string | null;
  runtime?: { sessionId?: string | null; runId?: string | null; runLeaseOwner?: string | null; runLeaseGeneration?: number | null }
}) {
  const runtime = input.runtime
  if (!input.userId || !input.agentId || !runtime?.sessionId || !runtime.runId ||
      !runtime.runLeaseOwner || !Number.isInteger(runtime.runLeaseGeneration)) return undefined
  return readCanonicalTaskRuntimeSource(agentSessionScope(input.tenantId, db), { agentId: input.agentId, userId: input.userId, runId: runtime.runId, sessionId: runtime.sessionId, leaseOwner: runtime.runLeaseOwner!, leaseGeneration: runtime.runLeaseGeneration! })
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Word split used identically in SQL and in TypeScript, so the SQL prefilter and the in-memory
 * whole-word check can never disagree about what a word is. The same literal the email person-book
 * scan uses, because this IS that scan: the design's seam says tasks reuses the pattern until the
 * contact domain owns it, and reusing the pattern means reusing the definition of a word.
 */
const PERSON_NAME_WORD_SPLIT_PATTERN = '[\\s,-]+'

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

function invalid(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
}

function uuidArray(values: string[]) {
  return values.length > 0
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::uuid[]`
    : sql`'{}'::uuid[]`
}

function textArray(values: readonly string[]) {
  return values.length > 0
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::text[]`
    : sql`'{}'::text[]`
}

/**
 * A stable `<kind>:<uuid>` reference, or a hard failure naming the field.
 *
 * An unusable ref is never ignored into a wider read: dropping a filter nobody could parse turns
 * "tasks in project X" into "all tasks" with the same authoritative verdict on it.
 */
const TASK_DUE_SCAN_SHAPE = 'task.due_scan'

/**
 * Everything the due scan's keyset assumes stayed the same between two pages.
 *
 * The predicate is `(t.due_date, t.id)` against ONE filtered set. Continue it from a token minted
 * over different filters and the rows are real, ordered, and about a question nobody asked. So the
 * token carries this fingerprint and the next call has to reproduce it: same direction (which is
 * also the ORDER BY direction), same window, same assignee, same filters, same tenant and user.
 *
 * `statuses` is the DERIVED list rather than the raw filter, so "omit status" and "name the four
 * open statuses explicitly" continue each other -- they select the same rows, and refusing that
 * pair would be a bind on spelling rather than on the predicate.
 */
function dueScanBinding(input: TaskWorkspaceReadInput, statuses: readonly string[]): string {
  const filters = input.filters
  return readCursorBinding([
    input.tenantId,
    input.userId,
    input.dueRange?.direction ?? 'upcoming',
    input.dueRange?.from ?? null,
    input.dueRange?.to ?? null,
    [...statuses].sort(),
    [...(filters?.priority ?? [])].sort(),
    filters?.project_ref?.trim().toLowerCase() ?? null,
    filters?.hat_ref?.trim().toLowerCase() ?? null,
    filters?.company_ref?.trim().toLowerCase() ?? null,
    filters?.blocked_only ?? false,
    filters?.waiting_only ?? false,
    filters?.category ?? 'workspace',
    [
      input.assignee?.me === true,
      input.assignee?.ref?.trim().toLowerCase() ?? null,
      input.assignee?.name?.trim().toLowerCase() ?? null,
    ],
    ...(filters?.title ? [{ title: filters.title }] : []),
    ...(input.createdOrder ? [{ created_order: input.createdOrder }] : []),
    ...(input.dueRange?.descending || input.dueRange?.from_exclusive || input.dueRange?.to_exclusive ? [input.dueRange] : []),
    ...(filters?.query !== undefined ? [{ literal_topic: filters.query.trim().toLowerCase() }] : []),
    ...(input.changedRange ? [{ changed_range: input.changedRange }] : []),
    ...(input.anyOf ? [{ any_of: input.anyOf }] : []),
    ...(input.closedSince ? [{ closed_since: input.closedSince }] : []),
    ...(input.sourceDisclosure ? [{ source_disclosure: true }] : []),
    ...(input.sdkCollectionRead ? [{ sdk_collection_read: true }] : []),
  ])
}

// Count the matching inbox separately for title searches and open-ended due windows.
// An explicit text search remains the way to find both proposals and test tasks.
function countMatchingProposals(input: TaskWorkspaceReadInput) {
  return Boolean(input.filters?.title || (!input.filters?.query && input.readMode === 'due_scan' &&
    input.dueRange?.direction === 'window' && (!input.dueRange.from || !input.dueRange.to)))
}

// Keep PostgreSQL timestamp precision and put tasks with no creation time last in both directions.
function creationOrder(order: 'asc' | 'desc') {
  return order === 'desc' ? sql`t.created_at DESC NULLS LAST, t.id DESC` : sql`t.created_at ASC NULLS LAST, t.id ASC`
}
function afterCreation(order: 'asc' | 'desc', at: string | null, id: string) {
  const op = order === 'desc' ? sql`<` : sql`>`
  return at === null ? sql`t.created_at IS NULL AND t.id ${op} ${id}::uuid`
    : sql`(t.created_at IS NULL OR (t.created_at, t.id) ${op} (${at}::timestamptz, ${id}::uuid))`
}
const createdColumn = sql`, to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at`

function parseRef(value: string, kind: string, field: string): string {
  const trimmed = value.trim()
  const candidate = trimmed.startsWith(`${kind}:`) ? trimmed.slice(kind.length + 1) : trimmed
  if (!UUID_PATTERN.test(candidate)) {
    invalid(`workspace_read task ${field} must be the sign of a listed ${kind}, for example "[3]", or ${kind}:<uuid> as a read returned it.`)
  }
  return candidate.toLowerCase()
}

/** Bounds a read to the window the typed schema advertises. Clamped, never silently rejected. */
function readCount(value: number | undefined): number {
  if (!Number.isFinite(value)) return TASK_READ_DEFAULT_COUNT
  return Math.min(Math.max(Math.trunc(value as number), 1), TASK_READ_MAX_COUNT)
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isFinite(parsed.getTime()) ? parsed : null
  }
  return null
}

function safeIso(value: Date | null): string | null {
  return value ? value.toISOString() : null
}

/**
 * Trim, then cut to `maxChars` with a marker. Identical semantics to the calendar projection's
 * `truncateText`, restated here so this gateway stays a leaf over the database and the canonical
 * tool executor: a preview budget that depends on the legacy tool surface is a budget that moves
 * when that surface does.
 */
function truncate(value: string | null | undefined, maxChars: number): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(0, maxChars - 3))}...` : trimmed
}

/** How many characters of this field are missing here. Counted from the trimmed source, because a trim is not a cut. */
function missing(source: string | null | undefined, maxChars: number): number {
  const length = source?.trim().length ?? 0
  return length > maxChars ? length - Math.max(0, maxChars - 3) : 0
}

export type TaskRow = {
  created_at?: string | null
  cursor_inside?: number
  cursor_priority_rank?: number
  cursor_due_date?: string | null
  cursor_updated_at?: string | null
  naming_text?: string | null
  in_inbox?: boolean
  id: string
  title: string
  status: string
  priority: string
  due_date: Date | string | null
  follow_up_at: Date | string | null
  updated_at: Date | string | null
  project_id: string | null
  hat_id: string | null
  company_id: string | null
  board_id?: string | null
  board_name?: string | null
  initiative_id?: string | null
  initiative_name?: string | null
  project_name?: string | null
  hat_name?: string | null
  hat_is_system?: boolean | null
  company_name?: string | null
  person_name?: string | null
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  person_id: string | null
  assignee_display_name: string | null
  blocked_reason: string | null
  waiting_for_person_name: string | null
  next_action: string | null
  description: string | null
  definition_of_done: string | null
  /** The description, present only when a search ran over it. */
  searched_text?: string | null
}

/**
 * Identity, standing and the one next step: what a task question is actually answered from.
 *
 * An explicit allow-list expressed as the SELECT list itself, in the spirit of the calendar
 * projection's allow-lists — a column this statement does not name cannot reach the model, so the
 * projection cannot silently re-grow when the table gains one. `description` and
 * `definition_of_done` are read whole only by the single-record lookup.
 *
 * `assignee_display_name` is joined rather than derived: the id is how the row stores the assignee
 * and the display name is what an answer can use, and carrying both would put an id in a preview
 * record that nothing can do anything with.
 */
const TASK_PREVIEW_COLUMNS = sql`
  t.id, t.title, t.status, t.priority, t.due_date, t.follow_up_at, t.updated_at,
  t.project_id, t.hat_id, t.company_id,
  t.board_id, board.name AS board_name, t.initiative_id, initiative.name AS initiative_name,
  project.name AS project_name, hat.name AS hat_name, hat.is_system AS hat_is_system,
  company.name AS company_name, nullif(trim(concat_ws(' ', person.first_name, person.last_name)), '') AS person_name,
  t.assignee_user_profile_id, t.assigned_agent_id, t.person_id,
  coalesce(up.display_name, up.full_name) AS assignee_display_name,
  t.blocked_reason, t.waiting_for_person_name, t.next_action
`
/** A search also reads the text it searched, only to show the passage that matched. */
const searchedColumns = (query: string | undefined) => query === undefined ? sql`` : sql`, t.description AS searched_text`

/** Lower case without marks, as the search compares it, with the place of every sign in the original. */
function folded(value: string) {
  let text = ''
  const places: number[] = []
  for (let at = 0; at < value.length; at++) {
    const sign = value[at]!.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace('ß', 'ss')
    text += sign
    for (let i = 0; i < sign.length; i++) places.push(at)
  }
  return { text, places }
}
const PASSAGE_AROUND = 60

/** Where a term begins a word, or -1. "Nora" begins none in "eines". The same rule as topicPredicate in SQL. */
function wordStart(text: string, term: string): number {
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1]!)) return at
  return -1
}

/** Why a search returned this task: the field, and for the description the words around the match. */
export function taskMatch(row: TaskRow, query: string | undefined): { in: string; passage?: string; inside_word?: true } | undefined {
  if (query === undefined) return undefined
  const terms = emailSearchTermVariants([query.trim()]).map(term => folded(term).text).filter(Boolean)
  const names: Array<[string, string | null | undefined]> = [['title', row.title], ['board', row.board_name],
    ['project', row.project_name], ['initiative', row.initiative_name], ['company', row.company_name]]
  const { text, places } = folded(row.searched_text ?? '')
  const inName = (find: typeof wordStart) => names.find(([, value]) => value && terms.some(term => find(folded(value).text, term) >= 0))
  // The place the order of the list is made by: where the word begins, and only then inside another word.
  const named = inName(wordStart)
  if (named) return { in: named[0] }
  let term = terms.find(term => wordStart(text, term) >= 0)
  const inside = term ? {} : { inside_word: true as const }
  if (!term) {
    const within = inName((value, term) => value.indexOf(term))
    if (within) return { in: within[0], ...inside }
    term = terms.find(term => text.includes(term))
  }
  if (!term) return undefined
  const source = row.searched_text!, start = Math.max(wordStart(text, term), inside.inside_word ? text.indexOf(term) : -1)
  let from = Math.max(0, places[start]! - PASSAGE_AROUND), to = Math.min(source.length, places[start + term.length - 1]! + 1 + PASSAGE_AROUND)
  // Whole words, and never half of a surrogate pair.
  while (from > 0 && from < places[start]! && !/\s/.test(source[from - 1]!)) from++
  while (to < source.length && to > places[start + term.length - 1]! + 1 && !/\s/.test(source[to]!)) to--
  return { in: 'description', ...inside, passage: (from > 0 ? '… ' : '') + source.slice(from, to).replace(/\s+/g, ' ').trim() + (to < source.length ? ' …' : '') }
}

const TASK_PREVIEW_FROM = sql`
  FROM public.task t
  LEFT JOIN public.user_profiles up
    ON up.id = t.assignee_user_profile_id AND up.tenant_id = t.tenant_id
  LEFT JOIN public.task_board board ON board.id = t.board_id AND board.tenant_id = t.tenant_id
  LEFT JOIN public.initiative initiative ON initiative.id = t.initiative_id AND initiative.tenant_id = t.tenant_id
  LEFT JOIN public.project project ON project.id = t.project_id AND project.tenant_id = t.tenant_id
  LEFT JOIN public.hats hat ON hat.id = t.hat_id AND hat.tenant_id = t.tenant_id
  LEFT JOIN public.company company ON company.id = t.company_id AND company.tenant_id = t.tenant_id
  LEFT JOIN public.contact person ON person.id = t.person_id AND person.tenant_id = t.tenant_id
    AND person.deleted_at IS NULL
`

/** Everything of a task that can name a person, a company or a topic. */
const TASK_NAMING_TEXT = sql`concat_ws(E'\\n', t.title, t.description, t.next_action, t.waiting_for_person_name, board.name, project.name, initiative.name,
  company.name, concat_ws(' ', person.first_name, person.last_name), up.display_name, up.full_name)`

/**
 * One task row, projected to the preview record the design fixes.
 *
 * `level` decides only whether the two long text fields are carried at all. Everything else is the
 * same record in both, because the escalation from a preview is "more of this task", not "a
 * differently shaped task".
 */
export function taskPreviewRecord(
  row: TaskRow,
  level: 'preview' | 'detail'
): Record<string, unknown> {
  // One opened task is complete. Only a list shortens, and says by how much.
  const shown = (value: string | null | undefined, maxChars: number) => truncate(value, level === 'detail' ? Infinity : maxChars)
  const title = shown(row.title, TASK_PREVIEW_TITLE_CHARS)
  const nextAction = shown(row.next_action, TASK_PREVIEW_NEXT_ACTION_CHARS)
  const blockedReason = shown(row.blocked_reason, TASK_PREVIEW_BLOCKED_REASON_CHARS)
  const cut = level === 'detail' ? [] : truncatedFields(row)

  const assigneeRef = row.assignee_user_profile_id
    ? `user_profile:${row.assignee_user_profile_id}`
    : row.assigned_agent_id
      ? `agent:${row.assigned_agent_id}`
      : null

  return {
    // Always present, because they are what identifies and ranks a task. Everything below is
    // present only when the row carries it, except the explicit association ref/name pairs:
    // an absent scalar key stays absent rather than becoming a null,
    // which is the calendar projection's rule and is worth roughly a fifth of the bytes on a
    // typical task. The limitations line says so, so absence is a stated convention.
    ref: `task:${row.id}`,
    title,
    status: row.status,
    priority: row.priority,
    ...(row.created_at !== undefined ? { created_at: row.created_at } : {}),
    ...present('due_date', safeIso(asDate(row.due_date))),
    ...present('follow_up_at', safeIso(asDate(row.follow_up_at))),
    // The dimension `task.recent_activity` orders by. A row returned without the value it was
    // ordered on cannot be read back as an answer to "what has moved".
    ...present('updated_at', safeIso(asDate(row.updated_at))),
    ...(assigneeRef
      ? { assignee: { ref: assigneeRef, display_name: row.assignee_display_name } }
      : {}),
    board_ref: row.board_id ? `board:${row.board_id}` : null,
    board_name: row.board_id ? row.board_name ?? null : 'Nicht zugewiesen',
    project_ref: row.project_id ? `project:${row.project_id}` : null,
    project_name: row.project_id ? row.project_name ?? null : null,
    initiative_ref: row.initiative_id ? `initiative:${row.initiative_id}` : null,
    initiative_name: row.initiative_id ? row.initiative_name ?? null : null,
    hat_ref: row.hat_id ? `hat:${row.hat_id}` : null,
    hat_name: !row.hat_id || row.hat_is_system === true ? 'kein Hut' : row.hat_name ?? null,
    company_ref: row.company_id ? `company:${row.company_id}` : null,
    company_name: row.company_id ? row.company_name ?? null : null,
    person_ref: row.person_id ? `person:${row.person_id}` : null,
    person_name: row.person_id ? row.person_name ?? null : null,
    ...present('blocked_reason', blockedReason),
    ...present('waiting_for_person_name', row.waiting_for_person_name),
    ...present('next_action', nextAction),
    ...(level === 'detail'
      ? {
          ...present('description', truncate(row.description, Infinity)),
          ...present('definition_of_done', truncate(row.definition_of_done, Infinity)),
        }
      : {}),
    // One list rather than a boolean per field: a marker is only interesting when it is true, and
    // five `false` keys on every record is the same waste the calendar projection was cut for.
    ...(cut.length > 0 ? { truncated_fields: cut } : {}),
  }
}

/** `{key: value}` when there is a value, `{}` when there is not. Never `{key: null}`. */
function present(key: string, value: string | null): Record<string, unknown> {
  return value === null || value === undefined ? {} : { [key]: value }
}

/** Exactly the fields this projection cut, by name, with the number of characters that are missing. Empty when it cut nothing. */
function truncatedFields(row: TaskRow): string[] {
  return ([['title', missing(row.title, TASK_PREVIEW_TITLE_CHARS)], ['next_action', missing(row.next_action, TASK_PREVIEW_NEXT_ACTION_CHARS)],
    ['blocked_reason', missing(row.blocked_reason, TASK_PREVIEW_BLOCKED_REASON_CHARS)]] as const)
    .flatMap(([field, chars]) => chars ? [`${field} (${chars} more characters)`] : [])
}

/**
 * What the projection and the predicate took away, said out loud on every read of a shape that
 * applies them.
 *
 * Unconditional, like the email direct reads' 'metadata only' line: it is a statement about the
 * shape, not about one result, and a limitation that appears only when it bites is a limitation the
 * caller cannot plan around. Whether a given record lost text is on that record.
 */
function projectionLimitations(level: 'preview' | 'detail'): string[] {
  return [
    level === 'detail'
      ? 'Every text of this task is returned whole.'
      : `Task records are returned at preview level: the title is cut to ${TASK_PREVIEW_TITLE_CHARS} characters, next_action to ${TASK_PREVIEW_NEXT_ACTION_CHARS} and blocked_reason to ${TASK_PREVIEW_BLOCKED_REASON_CHARS}, and the description and definition_of_done text was not returned at all. read_mode=detail on a record_ref returns every text whole.`,
    'Association ref/name pairs are explicit: a null ref means no assignment; a non-null ref with a null name means the related name was not readable. No board is labelled Nicht zugewiesen, a system or absent hat kein Hut. Other fields with no value are absent; truncated_fields lists every field cut by this projection.',
    'Soft-deleted tasks are outside every task read, and this read discloses nothing about them.',
  ]
}

const CONTINUED_PAGE = 'This is a continued page: the reported match and omitted counts describe what remains beyond the presented cursor, not the whole scan.'

function statusLimitation(statuses: readonly string[]): string {
  return `This read covered tasks in status ${statuses.join(', ')}; a task in any other status is outside it and its absence here says nothing about it.`
}

function continuationLimitation(hasMore: boolean, more: string): string[] {
  return hasMore ? [more] : []
}

function unresolvedLimitation(resolution: TaskAssigneeResolution | null): string[] {
  if (!resolution || resolution.outcome === 'unambiguous') return []
  return [
    resolution.outcome === 'ambiguous'
      ? 'The named person did not resolve to exactly one identity, so no task set was read.'
      : 'The named person did not resolve to any known identity, so no task set was read.',
  ]
}

interface TaskStageTimings extends Record<string, number> {
  /** Opening the transaction until its callback runs: connection acquisition plus BEGIN. */
  pool_wait_ms: number
  /** The read statement the shape exists to run. */
  query_ms: number
  /** Mapping rows onto preview records. Stamped because it is the cost this path adds. */
  projection_ms: number
}

function newStageTimings(): TaskStageTimings {
  return { pool_wait_ms: 0, query_ms: 0, projection_ms: 0 }
}

function emptyResolutionOf(
  selector: TaskAssigneeSelector,
  outcome: 'unresolved' | 'ambiguous',
  input_kind: TaskAssigneeResolution['input_kind'],
  method: TaskAssigneeResolution['method'],
  alternatives: Array<{ ref: string; display_name: string }> = []
): TaskAssigneeResolution {
  void selector
  return {
    input_kind,
    method,
    outcome,
    matched_person_count: alternatives.length,
    // Tasks resolve identities, not mailboxes. The envelope's resolution shape carries an address
    // count because the email domain established it; stating 0 is the honest value here, not a
    // placeholder, and it is what "this read harvested no addresses" looks like.
    address_count: 0,
    alternatives_count: alternatives.length,
    alternatives,
    user_profile_ids: [],
    person_ids: [],
    agent_ids: [],
  }
}

/**
 * The assignee seam.
 *
 * Design doc 40: no new resolution infrastructure. `me` is one lookup of the requesting user, an
 * explicit ref is already the answer, and a name runs the SAME whole-word person-book scan the
 * email gateway runs, through the same two exported helpers, so the two domains cannot drift about
 * what matches a name. When the contact domain lands, this one function is what delegates to it.
 *
 * A name that matches several people is `ambiguous` and reads nothing. It is never narrowed by a
 * guess: "liegt etwas bei Martin" answered for the wrong Martin is worse than a question back.
 */
export async function resolveTaskAssignee(
  trx: Transaction<Database>,
  input: { tenantId: string; userId: string; selector: TaskAssigneeSelector }
): Promise<TaskAssigneeResolution> {
  const { selector } = input
  const supplied = [selector.me === true, Boolean(selector.ref), Boolean(selector.name)].filter(
    Boolean
  ).length
  if (supplied !== 1) {
    invalid('workspace_read task assignee requires exactly one of me, ref or name.')
  }

  if (selector.me === true) {
    /*
     * Two id conventions live on `user_profiles`: `id` is the profile row and `user_id` is the
     * authenticated account. The workspace read is handed one user id by the broker and which of
     * the two it is depends on the caller, so both are matched and the outcome is decided by how
     * many rows come back. Guessing one convention would resolve `me` to nobody half the time and
     * report "no tasks" for it, which is the failure mode this whole design exists to stop.
     * A profile has one home tenant, while user_roles carries additional memberships. Resolve
     * that same own identity for a member of the requested tenant; task reads below still keep
     * their original tenant predicate. A profile in an unrelated tenant is not a match.
     */
    const rows = await sql<{ id: string; display_name: string | null; full_name: string | null }>`
      SELECT up.id, up.display_name, up.full_name
      FROM public.user_profiles up
      WHERE (up.id = ${input.userId}::uuid OR up.user_id = ${input.userId}::uuid)
        AND (up.tenant_id = ${input.tenantId}::uuid OR EXISTS (
          SELECT 1 FROM public.user_roles ur
          WHERE ur.user_id = coalesce(up.user_id, up.id)
            AND ur.tenant_id = ${input.tenantId}::uuid
        ))
      ORDER BY up.id
      LIMIT 2
    `.execute(trx)

    if (rows.rows.length === 0) {
      return emptyResolutionOf(selector, 'unresolved', 'me', 'requesting_user')
    }
    if (rows.rows.length > 1) {
      return emptyResolutionOf(
        selector,
        'ambiguous',
        'me',
        'requesting_user',
        rows.rows.map((row) => ({
          ref: `user_profile:${row.id}`,
          display_name: row.display_name ?? row.full_name ?? '',
        }))
      )
    }
    const profile = rows.rows[0]!
    return {
      input_kind: 'me',
      method: 'requesting_user',
      outcome: 'unambiguous',
      matched_person_count: 1,
      address_count: 0,
      alternatives_count: 0,
      alternatives: [],
      user_profile_ids: [profile.id],
      person_ids: [],
      agent_ids: [],
    }
  }

  if (selector.ref) {
    const trimmed = selector.ref.trim()
    const kind = trimmed.split(':')[0] ?? ''
    if (kind !== 'user_profile' && kind !== 'person' && kind !== 'agent') {
      invalid(
        'workspace_read task assignee.ref must be user_profile:<uuid>, person:<uuid> or agent:<uuid>.'
      )
    }
    const id = parseRef(trimmed, kind, 'assignee.ref')
    const resolvedPerson = kind === 'person'
      ? await new ContactLifecycleService(trx).resolveContact(input.tenantId, id)
      : null
    return {
      input_kind: 'ref',
      method: 'verbatim_ref',
      outcome: 'unambiguous',
      matched_person_count: kind === 'person' ? 1 : 0,
      address_count: 0,
      alternatives_count: 0,
      alternatives: [],
      user_profile_ids: kind === 'user_profile' ? [id] : [],
      person_ids: kind === 'person' ? [resolvedPerson?.state === 'active' ? resolvedPerson.id : id] : [],
      agent_ids: kind === 'agent' ? [id] : [],
    }
  }

  const tokens = normalizeEmailContactNameTokens(selector.name!)
  if (tokens.length === 0) {
    return emptyResolutionOf(selector, 'unresolved', 'name', 'person_book')
  }

  const candidates = await sql<{
    id: string
    first_name: string
    last_name: string
    nickname: string | null
    contacts: unknown
  }>`
    SELECT p.id, p.first_name, p.last_name, p.nickname, p.contacts
    FROM public.contact p
    WHERE p.tenant_id = ${input.tenantId}::uuid
      AND p.deleted_at IS NULL
      AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}
      AND NOT EXISTS (
        SELECT 1 FROM public.contact_merge_redirect merged_away
        WHERE merged_away.tenant_id = p.tenant_id AND merged_away.source_id = p.id
      )
      AND (
        regexp_split_to_array(lower(btrim(p.first_name)), ${PERSON_NAME_WORD_SPLIT_PATTERN}) && ${textArray(tokens)}
        OR regexp_split_to_array(lower(btrim(p.last_name)), ${PERSON_NAME_WORD_SPLIT_PATTERN}) && ${textArray(tokens)}
        OR regexp_split_to_array(lower(btrim(coalesce(p.nickname, ''))), ${PERSON_NAME_WORD_SPLIT_PATTERN}) && ${textArray(tokens)}
      )
    ORDER BY p.first_name, p.last_name, p.id
  `.execute(trx)

  const matched = candidates.rows.filter((candidate) =>
    contactNameMatchesTokens(
      [candidate.first_name, candidate.last_name, candidate.nickname],
      tokens
    )
  )

  if (matched.length === 0) {
    return emptyResolutionOf(selector, 'unresolved', 'name', 'person_book')
  }
  if (matched.length > 1) {
    return emptyResolutionOf(
      selector,
      'ambiguous',
      'name',
      'person_book',
      matched.map((candidate) => ({
        ref: `person:${candidate.id}`,
        display_name: `${candidate.first_name} ${candidate.last_name}`.trim(),
      }))
    )
  }

  const person = matched[0]!
  /*
   * The person book has no foreign key to `user_profiles`, so the only link between a person and a
   * workspace account that exists in this schema is an exact normalized email equality. It is used
   * as an addition to the `person_id` filter, never as a replacement: a task assigned to the person
   * row and a task assigned to their account are both theirs, and the disclosure says so.
   */
  const linked = await sql<{ id: string }>`
    SELECT up.id
    FROM public.user_profiles up
    WHERE up.tenant_id = ${input.tenantId}::uuid
      AND lower(btrim(up.email)) = ANY(${textArray(personEmails(person.contacts))})
    ORDER BY up.id
  `.execute(trx)

  return {
    input_kind: 'name',
    method: 'person_book',
    outcome: 'unambiguous',
    matched_person_count: 1,
    address_count: 0,
    alternatives_count: 0,
    alternatives: [],
    user_profile_ids: linked.rows.map((row) => row.id),
    person_ids: [person.id],
    agent_ids: [],
  }
}

/**
 * Every address a person carries in the `person.contacts` jsonb, lowercased.
 *
 * Both live element shapes are read — `contacts.email` as a string and `contacts.emails` as an
 * array of strings or of `{value|email|address|raw}` objects — because a person configured with the
 * array shape would otherwise link to no account at all.
 */
function personEmails(contacts: unknown): string[] {
  const record =
    contacts && typeof contacts === 'object' && !Array.isArray(contacts)
      ? (contacts as Record<string, unknown>)
      : {}
  const collected: string[] = []
  const push = (value: unknown): void => {
    if (typeof value !== 'string') return
    const normalized = value.trim().toLowerCase()
    if (normalized.includes('@')) collected.push(normalized)
  }
  const readEntry = (entry: unknown): void => {
    if (typeof entry === 'string') return push(entry)
    if (!entry || typeof entry !== 'object') return
    const entryRecord = entry as Record<string, unknown>
    for (const key of ['value', 'email', 'address', 'raw']) {
      if (typeof entryRecord[key] === 'string') return push(entryRecord[key])
    }
  }
  readEntry(record.email)
  if (Array.isArray(record.email)) record.email.forEach(readEntry)
  if (Array.isArray(record.emails)) record.emails.forEach(readEntry)
  return [...new Set(collected)]
}

/**
 * The status set one read covers: what the caller asked for, or the OPEN set.
 *
 * The default is the design's vocabulary anchor and it is stated on every result rather than
 * assumed, because "no open tasks" and "no tasks" are different answers.
 */
function statusesFor(filters: TaskReadFilters | undefined): readonly string[] {
  const requested = filters?.status ?? []
  return requested.length > 0 ? [...new Set(requested)] : TASK_OPEN_STATUSES
}

export class CanonicalTaskReadGateway implements TaskCanonicalReadGateway {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    /** Injected so a due scan's "now" is a measurable input rather than a hidden clock read. */
    private readonly now: () => Date = () => new Date()
  ) {}

  /**
   * Statement budget for one task read transaction.
   *
   * The plan-cache half is gone from this head. Forcing a custom plan for the whole
   * transaction made every task read statement plan anew; the keyset page opts into plan reuse
   * through its `named_plan:task_due_scan_v1` marker instead (see `NAMED_PLAN_SHAPES` in
   * `config/tenant-context-pool.ts`), so PostgreSQL keeps replanning when a custom plan is the
   * better one. `set_config(..., true)` scopes the timeout to the transaction and lets it be bound
   * as a parameter rather than interpolated, so this must be the first statement.
   */
  private async applyTaskReadTransactionSettings(trx: Transaction<Database>): Promise<void> {
    await sql`
      select
        set_config('statement_timeout', ${String(getWorkspaceTaskReadStatementTimeoutMs())}, true)
    `.execute(trx)
  }

  /**
   * `task.due_scan` — open tasks ordered by the dimension the question asks about.
   *
   * The ORDER BY is the bare `due_date` column and nothing else, so `(tenant_id, due_date) WHERE
   * deleted_at IS NULL` serves it exactly. An expression here — a coalesce, a date_trunc, a
   * timezone cast — would still return the right rows and would silently stop matching the index,
   * which is the email lesson restated: the expression must mirror the spine index exactly.
   *
   * Tasks with no due date are outside this shape by definition. They are counted, not returned, so
   * "nothing is due" can never be read as "there is nothing".
   */
  async dueScan(input: TaskWorkspaceReadInput): Promise<TaskCanonicalReadResult> {
    input.signal?.throwIfAborted()
    const count = readCount(input.count)
    const statuses = statusesFor(input.filters)
    const direction = input.dueRange?.direction ?? 'upcoming'
    const from = input.dueRange?.from ? asDate(input.dueRange.from) : null
    const to = input.dueRange?.to ? asDate(input.dueRange.to) : null
    if (input.dueRange?.from && !from) invalid('due_range.from is not a usable timestamp.')
    if (input.dueRange?.to && !to) invalid('due_range.to is not a usable timestamp.')
    const now = this.now()
    /*
     * The token half of the shape, decoded before anything is read.
     *
     * The cursor was already computed and handed out (`shape()` below); nothing could ever send it
     * back, and the limitation sentence promised it worked. Decoding here — bound to the exact
     * filtered set that minted it — is what makes that sentence true.
     */
    const binding = dueScanBinding(input, statuses)
    const cursorToken = input.cursor?.trim()
    const cursorPosition: ReadCursorPosition | null = cursorToken && !input.createdOrder
      ? decodeReadCursor({
          token: cursorToken,
          field: 'task_cursor',
          scope: { tenantId: input.tenantId, actorId: input.userId },
          adapter: 'task',
          shape: TASK_DUE_SCAN_SHAPE,
          binding,
        })
      : null
    const creationClaims = { scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'task' as const,
      shape: TASK_DUE_SCAN_SHAPE, binding }
    const createdPosition = cursorToken && input.createdOrder
      ? openReadCursor({ ...creationClaims, token: cursorToken, field: 'task_cursor' }) as { at: string | null; id: string } : null
    if (createdPosition && (!UUID_PATTERN.test(createdPosition.id) || !(createdPosition.at === null ||
        (typeof createdPosition.at === 'string' && asDate(createdPosition.at))))) throw readCursorStaleError('task_cursor', 'malformed')
    const cursorDue = cursorPosition ? asDate(cursorPosition.at) : null
    if (cursorPosition && !cursorDue) {
      invalid('workspace_read task_cursor carries a due date that is not a usable timestamp.')
    }

    const stageTimings = newStageTimings()
    const transactionOpenedAt = Date.now()
    const executed = await this.db.transaction().setAccessMode('read only').execute(async (trx) => {
      stageTimings.pool_wait_ms = elapsedMs(transactionOpenedAt)
      await this.applyTaskReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const resolution = await this.resolveIfRequested(trx, input, stageTimings)
      if (resolution && resolution.outcome !== 'unambiguous') {
        return { inbox: undefined, resolution, rows: [] as TaskRow[], undated: 0, matched: 0 }
      }

      let where = this.basePredicate(input, statuses, resolution)
      where = sql`${where} AND t.due_date IS NOT NULL`
      if (direction === 'overdue') where = sql`${where} AND t.due_date < ${now}::timestamptz`
      if (direction === 'upcoming') where = sql`${where} AND t.due_date >= ${now}::timestamptz`
      if (direction === 'window') {
        if (from) where = sql`${where} AND t.due_date ${input.dueRange?.from_exclusive ? sql`>` : sql`>=`} ${from}::timestamptz`
        if (to) where = sql`${where} AND t.due_date ${input.dueRange?.to_exclusive ? sql`<` : sql`<=`} ${to}::timestamptz`
      }
      const scope = await this.taskListScope(trx, input, where)
      where = scope.population
      const descending = direction === 'overdue' || input.dueRange?.descending
      if (createdPosition && input.createdOrder)
        where = sql`${where} AND ${afterCreation(input.createdOrder, createdPosition.at, createdPosition.id)}`
      if (cursorDue && cursorPosition) {
        /*
         * The row-value predicate, written to mirror the ORDER BY three lines below it and nothing
         * else. `overdue` orders `(due_date, id)` DESC so continuing means strictly LESS than the
         * last row; the ascending directions mean strictly GREATER. It is stable only because `id`
         * is the trailing ORDER BY key, so a tie on `due_date` can neither repeat nor skip a row
         * across pages -- the same reason the email sender scan pairs its cursor with `em.id`.
         *
         * Bare `t.due_date`, deliberately: the shape's whole index story is that the ORDER BY is
         * the bare column so `(tenant_id, due_date)` serves it. A cast or a coalesce here would
         * still return the right rows and silently stop matching that index.
         */
        where =
          descending
            ? sql`${where} AND (t.due_date, t.id) < (${cursorPosition.at}::timestamptz, ${cursorPosition.id}::uuid)`
            : sql`${where} AND (t.due_date, t.id) > (${cursorPosition.at}::timestamptz, ${cursorPosition.id}::uuid)`
      }
      const order = input.createdOrder ? sql`ORDER BY ${creationOrder(input.createdOrder)}` :
        descending
          ? sql`ORDER BY t.due_date DESC, t.id DESC`
          : sql`ORDER BY t.due_date ASC, t.id ASC`

      input.signal?.throwIfAborted()
      const queryStartedAt = Date.now()
      const rows = await sql<TaskRow>`
        /* named_plan:task_due_scan_v1 */ SELECT ${TASK_PREVIEW_COLUMNS}${searchedColumns(input.filters?.query)}${input.createdOrder ? createdColumn : sql`, to_char(t.due_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_due_date`}
        ${TASK_PREVIEW_FROM}
        WHERE ${where}
        ${order}
        LIMIT ${count + 1}
      `.execute(trx)
      // The disclosure the shape cannot be honest without. One count(*) over the same predicate
      // minus the due-date half, so the number is about the same population the scan covered.
      const undated = await sql<{ undated: string | number }>`
        SELECT count(*) AS undated
        FROM public.task t
        WHERE ${this.basePredicate(input, statuses, resolution)} AND t.due_date IS NULL AND ${scope.visible}
      `.execute(trx)
      const matched = await this.matchedTotal(trx, where)
      stageTimings.query_ms = elapsedMs(queryStartedAt)
      return {
        resolution,
        rows: rows.rows,
        inbox: await this.leftOutLimitations(trx, input, scope.proposals),
        collapsedCount: scope.collapsedCount,
        undated: Number(undated.rows[0]?.undated ?? 0),
        matched,
      }
    })

    input.signal?.throwIfAborted()
    const last = executed.rows.slice(0, count).at(-1)
    const shaped = this.shape(executed.rows, count, stageTimings, executed.matched, input.filters?.query)
    shaped.records = await applyTestObjectMarkers(this.db, input.tenantId, shaped.records)
    return {
      ...shaped,
      resolution: executed.resolution,
      collapsed_test_count: executed.collapsedCount,
      limitations: [
        ...unresolvedLimitation(executed.resolution),
        ...matchCountLimitations(executed.matched, 'tasks'),
        // Unconditional and counted, including when the count is zero: a shape that discloses its
        // blind spot only when it is non-empty leaves the caller unable to plan around it.
        `Tasks without a due date are outside this scan by definition: ${executed.undated} task(s) in status ${statuses.join(', ')} matching the same filters carry no due date and were not examined here. Use read_mode=open_enumeration to reach them.`,
        ...(executed.inbox ?? []),
        statusLimitation(statuses),
        ...projectionLimitations('preview'),
        ...continuationLimitation(
          shaped.has_more,
          'Further tasks match this predicate beyond the returned window. Continue with the returned continuation token in task_cursor, repeating due_range, assignee and task_filters unchanged, rather than answering as if the set ended here.'
        ),
        // Said only on a continued page, because only there does the number mean something other
        // than what it says. The match count is computed over the same predicate the page ran,
        // cursor included, so from page two onward it counts what is LEFT rather than the whole
        // scan. The email sender scan reports its match total the same way.
        ...(cursorPosition || createdPosition
          ? [
              CONTINUED_PAGE,
            ]
          : []),
      ],
      continuation: {
        supported: true,
        // Opaque and bound. It used to be `JSON.stringify({due_date, id})` -- legible, editable,
        // and accepted by nothing, which is the pair of defects this closes.
        token: input.createdOrder && shaped.has_more && last
          ? sealReadCursor({ ...creationClaims, position: { at: last.created_at, id: last.id } })
          : shaped.cursor
          ? encodeReadCursor({
              scope: { tenantId: input.tenantId, actorId: input.userId },
              adapter: 'task',
              shape: TASK_DUE_SCAN_SHAPE,
              binding,
              position: { ...shaped.cursor, at: last?.cursor_due_date ?? shaped.cursor.at },
            })
          : null,
      },
    }
  }

  /**
   * `task.open_enumeration` — the open set under the caller's filters.
   *
   * Urgent first, then high, medium and low; the cursor follows the same stored rank.
   * The urgent count covers the whole requested predicate, including on continued pages.
   */
  async openEnumeration(input: TaskWorkspaceReadInput): Promise<TaskCanonicalReadResult> {
    input.signal?.throwIfAborted()
    const count = readCount(input.count)
    const statuses = statusesFor(input.filters)
    const overview = !input.createdOrder && !input.cursor && !input.filters?.priority?.length &&
      statuses.every(status => (TASK_OPEN_STATUSES as readonly string[]).includes(status))

    const claims = {
      scope: { tenantId: input.tenantId, actorId: input.userId },
      adapter: 'task' as const,
      shape: 'task.open_enumeration',
      binding: readCursorBinding([dueScanBinding(input, statuses), 'priority-rank-v1', ...(input.filters?.query === undefined ? [] : ['word-start-v1'])]),
    }
    const position = input.cursor ? openReadCursor({ ...claims, token: input.cursor, field: 'task_cursor' }) as { inside?: number; priority_rank: number; due: string | null; at: string | null; id: string } : null
    if (input.cursor && (!position || !(position.at === null || (typeof position.at === 'string' && Number.isFinite(new Date(position.at).getTime()))) || typeof position.id !== 'string' || !UUID_PATTERN.test(position.id) || ![undefined, 0, 1].includes(position.inside) || !Number.isInteger(position.priority_rank) || position.priority_rank < 0 || position.priority_rank > 4 || !(position.due === null || (typeof position.due === 'string' && Number.isFinite(new Date(position.due).getTime()))))) throw readCursorStaleError('task_cursor', 'malformed')
    const stageTimings = newStageTimings()
    const transactionOpenedAt = Date.now()
    const executed = await this.db.transaction().setAccessMode('read only').execute(async (trx) => {
      stageTimings.pool_wait_ms = elapsedMs(transactionOpenedAt)
      await this.applyTaskReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const resolution = await this.resolveIfRequested(trx, input, stageTimings)
      if (resolution && resolution.outcome !== 'unambiguous') {
        return { inbox: undefined, resolution, rows: [] as TaskRow[], matched: 0 }
      }

      const scope = this.basePredicate(input, statuses, resolution)
      const { population, collapsedCount, proposals } = await this.taskListScope(trx, input, scope,
        !input.filters?.query && !input.recordRef && !input.sourceDisclosure)
      let where = population
      // "Nora" also stands inside "eines". Such a match stays findable, behind every task where a word begins with it.
      const query = input.createdOrder ? undefined : input.filters?.query
      const inside = query === undefined ? sql`0` : sql`(CASE WHEN ${this.topicPredicate(query, true)} THEN 0 ELSE 1 END)`
      if (position && input.createdOrder) where = sql`${where} AND ${afterCreation(input.createdOrder, position.at, position.id)}`
      else if (position) where = sql`${where} AND (${inside} > ${position.inside ?? 0} OR ${inside} = ${position.inside ?? 0} AND (
        t.priority_rank > ${position.priority_rank}
        OR (t.priority_rank = ${position.priority_rank} AND (
          t.due_date > ${position.due}::timestamptz OR (${position.due}::timestamptz IS NOT NULL AND t.due_date IS NULL)
          OR (t.due_date IS NOT DISTINCT FROM ${position.due}::timestamptz AND (
            (${position.at}::timestamptz IS NULL AND t.updated_at IS NOT NULL)
            OR t.updated_at < ${position.at}::timestamptz
            OR (t.updated_at IS NOT DISTINCT FROM ${position.at}::timestamptz AND t.id < ${position.id}::uuid)
          ))
        ))
      ))`

      input.signal?.throwIfAborted()
      const queryStartedAt = Date.now()
      // Count the whole scope first so the initial overview never cuts through urgent work.
      const totals = await sql<{ urgent: string; high: string; total: string; inside: string }>`
        SELECT count(*) FILTER (WHERE t.priority = 'urgent') AS urgent,
          count(*) FILTER (WHERE t.priority = 'high') AS high,
          count(*) AS total, count(*) FILTER (WHERE ${inside} = 1) AS inside
        ${TASK_PREVIEW_FROM}
        WHERE ${population}
      `.execute(trx)
      const counts = totals.rows[0]!
      const pageCount = overview
        ? Math.max(count, Number(counts.urgent) + Math.min(count, Number(counts.high)))
        : count
      const rows = await sql<TaskRow>`
        SELECT ${TASK_PREVIEW_COLUMNS}${searchedColumns(input.filters?.query)}${input.createdOrder ? createdColumn : sql``}, ${input.anyOf ? TASK_NAMING_TEXT : sql`NULL::text`} AS naming_text, ${inside} AS cursor_inside, t.priority_rank AS cursor_priority_rank, t.due_date::text AS cursor_due_date, t.updated_at::text AS cursor_updated_at
        ${TASK_PREVIEW_FROM}
        WHERE ${where}
        ORDER BY ${input.createdOrder ? creationOrder(input.createdOrder) : sql`${input.closedSince ? sql`t.status = ANY(${textArray(statuses)}) DESC,` : sql``} ${query === undefined ? sql`` : sql`cursor_inside ASC,`} t.priority_rank ASC, t.due_date ASC NULLS LAST, t.updated_at DESC, t.id DESC`}
        LIMIT ${pageCount + 1}
      `.execute(trx)
      const matched = position
        ? await this.matchedTotal(trx, where)
        : Math.min(Number(counts.total), COVERAGE_MATCH_COUNT_CEILING)
      stageTimings.query_ms = elapsedMs(queryStartedAt)
      return {
        inbox: await this.leftOutLimitations(trx, input, proposals),
        resolution, rows: rows.rows, matched, pageCount, collapsedCount,
        urgentCount: Number(counts.urgent),
        highCount: Number(counts.high),
        totalCount: Number(counts.total),
        insideCount: query === undefined ? undefined : Number(counts.inside),
      }
    })

    input.signal?.throwIfAborted()
    const pageCount = executed.pageCount ?? count
    const shaped = this.shape(executed.rows, pageCount, stageTimings, executed.matched, input.filters?.query)
    if (input.anyOf) shaped.records = shaped.records.map((record, index) => ({ ...record, naming_text: executed.rows[index]!.naming_text }))
    shaped.records = await applyTestObjectMarkers(this.db, input.tenantId, shaped.records)
    const last = executed.rows.slice(0, pageCount).at(-1)
    return {
      ...shaped,
      predicate_exhausted: shaped.predicate_exhausted && !position,
      negative_claims_allowed: shaped.negative_claims_allowed && !position,
      resolution: executed.resolution,
      collapsed_test_count: executed.collapsedCount,
      ...(executed.urgentCount === undefined ? {} : {
        urgent_count: executed.urgentCount, high_count: executed.highCount, total_count: executed.totalCount,
      }),
      limitations: [
        ...unresolvedLimitation(executed.resolution),
        ...matchCountLimitations(executed.matched, 'tasks'),
        ...(executed.inbox ?? []),
        statusLimitation(statuses),
        ...(executed.insideCount ? [`In ${executed.totalCount! - executed.insideCount} of these ${executed.totalCount} tasks a word begins with "${input.filters!.query}"; they come first. The other ${executed.insideCount}: only inside a longer word. Each group is ordered by urgency.`] : []),
        input.createdOrder ? 'Totals cover the full matching population before paging.' : `Ordered by urgency${executed.insideCount ? ' within each of these two groups' : ''} (urgent, high, medium, low), then by due date with undated tasks last, then by most recently updated. coverage.urgent_count, high_count and total_count are exact for the whole requested scope, independent of the page.`,
        ...projectionLimitations('preview'),
        ...continuationLimitation(
          shaped.has_more,
          'Further tasks exist beyond this page; they are not silently included in the shown selection. Continue with task_cursor and unchanged read_mode, assignee and task_filters' +
            (input.createdOrder || narrowedTaskRead(input.filters) ? ' to read them.' : ' ONLY on an explicit request for more/all tasks ("zeig alle").') + ' Match and omitted counts on continued pages describe the remaining tasks.'
        ),
      ],
      // The cursor knows no closed tasks behind the open ones.
      continuation: { supported: !input.closedSince, token: shaped.has_more && last && !input.closedSince ? sealReadCursor({ ...claims, position: { ...(executed.insideCount === undefined ? {} : { inside: Number(last.cursor_inside ?? 0) }), priority_rank: last.cursor_priority_rank!, due: last.cursor_due_date ?? null, at: (input.createdOrder ? last.created_at : last.cursor_updated_at) ?? null, id: last.id } }) : null },
    }
  }

  /**
   * `task.recent_activity` — tasks by when their row last changed.
   *
   * `ORDER BY t.updated_at DESC` on bare columns rides `idx_task_tenant_hat_updated_at` exactly
   * when a hat filter is supplied, and is a bounded ordered scan without one.
   */
  async recentActivity(
    input: TaskWorkspaceReadInput, serverPage?: ServerReadPage, exactChangeWindow = false,
  ): Promise<TaskCanonicalReadResult> {
    if (input.changedRange && (!Number.isFinite(Date.parse(input.changedRange.from)) ||
        !Number.isFinite(Date.parse(input.changedRange.to)) || Date.parse(input.changedRange.from) > Date.parse(input.changedRange.to)))
      invalid('Task changedRange requires an ordered timestamp window.')
    input.signal?.throwIfAborted()
    const count = readCount(input.count)
    const statuses = statusesFor(input.filters)

    const claims = {
      scope: { tenantId: input.tenantId, actorId: input.userId },
      adapter: 'task' as const,
      shape: 'task.recent_activity',
      binding: exactChangeWindow
        ? readCursorBinding({ window: dueScanBinding(input, statuses), end: 'exclusive' })
        : dueScanBinding(input, statuses),
    }
    if (serverPage && (serverPage.kind !== 'durable_source_page' || input.cursor)) invalid('Server task continuation cannot take a public token.')
    const position = (serverPage?.resume ? openServerReadCheckpoint(claims, serverPage.resume, 'task_cursor') : input.cursor ? openReadCursor({ ...claims, token: input.cursor, field: 'task_cursor' }) : null) as { priority: string; due: string | null; at: string | null; id: string } | null
    if ((input.cursor || serverPage?.resume) && (!position || !(position.at === null || (typeof position.at === 'string' && Number.isFinite(new Date(position.at).getTime()))) || typeof position.id !== 'string' || !UUID_PATTERN.test(position.id))) throw readCursorStaleError('task_cursor', 'malformed')
    const stageTimings = newStageTimings()
    const transactionOpenedAt = Date.now()
    const executed = await this.db.transaction().setAccessMode('read only').execute(async (trx) => {
      stageTimings.pool_wait_ms = elapsedMs(transactionOpenedAt)
      await this.applyTaskReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const resolution = await this.resolveIfRequested(trx, input, stageTimings)
      if (resolution && resolution.outcome !== 'unambiguous') {
        return { inbox: undefined, notListed: undefined, resolution, rows: [] as TaskRow[], matched: 0 }
      }

      let where = this.basePredicate(input, statuses, resolution)
      if (input.changedRange) where = sql`${where} AND t.updated_at >= ${input.changedRange.from}::timestamptz
        AND t.updated_at ${exactChangeWindow ? sql`<` : sql`<=`} ${input.changedRange.to}::timestamptz`
      const { population, collapsedCount, proposals } = await this.taskListScope(trx, input, where,
        !input.filters?.query && !input.recordRef && !input.sourceDisclosure && !serverPage)
      where = population
      const windowPredicate = population
      if (position) where = sql`${where} AND (
            (${position.at}::timestamptz IS NULL AND t.updated_at IS NOT NULL)
            OR t.updated_at < ${position.at}::timestamptz
            OR (t.updated_at IS NOT DISTINCT FROM ${position.at}::timestamptz AND t.id < ${position.id}::uuid)
          )`

      input.signal?.throwIfAborted()
      const queryStartedAt = Date.now()
      const rows = await sql<TaskRow>`
        SELECT ${TASK_PREVIEW_COLUMNS}${searchedColumns(input.filters?.query)}, t.due_date::text AS cursor_due_date,
          ${exactChangeWindow
            ? sql`to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
            : sql`t.updated_at::text`} AS cursor_updated_at, ${input.proposals ? sql`NOT ${notInProjectInbox('t')}` : sql`FALSE`} AS in_inbox
        ${TASK_PREVIEW_FROM}
        WHERE ${where}
        ORDER BY t.updated_at DESC, t.id DESC
        LIMIT ${count + 1}
      `.execute(trx)
      const matched = exactChangeWindow
        ? await this.matchedTotal(trx, windowPredicate, true)
        : await this.matchedTotal(trx, where)
      stageTimings.query_ms = elapsedMs(queryStartedAt)
      const notListed = exactChangeWindow && !position ? await this.changesNotListed(trx, input) : undefined
      return { inbox: await this.leftOutLimitations(trx, input, proposals), notListed, resolution, rows: rows.rows, matched, collapsedCount }
    })

    input.signal?.throwIfAborted()
    const shaped = this.shape(executed.rows, count, stageTimings, executed.matched, input.filters?.query)
    if (exactChangeWindow) shaped.records = shaped.records.map((record, index) => ({
      ...record, updated_at: executed.rows[index]!.cursor_updated_at, ...(executed.rows[index]!.in_inbox ? { in_inbox: true } : {}),
    }))
    shaped.records = await applyTestObjectMarkers(this.db, input.tenantId, shaped.records)
    const last = executed.rows.slice(0, count).at(-1)
    return {
      ...shaped,
      ...(exactChangeWindow ? { total_count: executed.matched, ...(executed.notListed ? { not_listed: executed.notListed } : {}) } : {}),
      predicate_exhausted: shaped.predicate_exhausted && !position,
      negative_claims_allowed: shaped.negative_claims_allowed && !position,
      resolution: executed.resolution,
      collapsed_test_count: executed.collapsedCount,
      limitations: [
        ...unresolvedLimitation(executed.resolution),
        ...(exactChangeWindow ? [] : matchCountLimitations(executed.matched, 'tasks')),
        ...(executed.inbox ?? []),
        statusLimitation(statuses),
        'Ordered by when the task row last changed. It reports THAT a task changed, never what changed on it or who changed it: this read carries no field-level history.',
        ...projectionLimitations('preview'),
        ...continuationLimitation(
          shaped.has_more,
          'Further tasks match this predicate beyond the returned window. Continue with task_cursor and unchanged read_mode, assignee and task_filters. Match and omitted counts on continued pages describe the remaining tasks.'
        ),
        ...(position && !exactChangeWindow ? [CONTINUED_PAGE] : []),
      ],
      continuation: { supported: true, token: shaped.has_more && last ? sealReadCursor({ ...claims, position: { priority: last.priority, due: last.cursor_due_date ?? null, at: last.cursor_updated_at ?? null, id: last.id } }) : null },
      ...(serverPage ? {server_checkpoint:shaped.has_more && last ? serverReadCheckpoint(claims,
        {priority:last.priority,due:last.cursor_due_date ?? null,at:last.cursor_updated_at ?? null,id:last.id}) : null} : {}),
    }
  }

  /**
   * `task.direct_lookup` — one task by ref, or a hard failure naming the reason.
   *
   * A missing, deleted or other-tenant id fails rather than returning an empty success. The whole
   * point of a ref lookup is that the population IS that record; reporting "no rows" for one would
   * be indistinguishable from "this task has nothing in it", and the envelope would then carry an
   * authoritative verdict over a task that does not exist.
   */
  async directLookup(input: TaskWorkspaceReadInput): Promise<TaskCanonicalReadResult> {
    input.signal?.throwIfAborted()
    const taskId = parseRef(input.recordRef ?? '', 'task', 'record_ref')

    const stageTimings = newStageTimings()
    const transactionOpenedAt = Date.now()
    const { row, omitted, handover } = await readInDatabaseTransaction(this.db, async (trx, owned) => {
      stageTimings.pool_wait_ms = owned ? elapsedMs(transactionOpenedAt) : 0
      if (owned) await this.applyTaskReadTransactionSettings(trx)
      input.signal?.throwIfAborted()
      const queryStartedAt = Date.now()
      const rows = await sql<TaskRow & {
        delegation_id: string | null
        requester_employee_id: string | null
        returned_versions: { result_id: string; task_version: string | null }[] | null
      }>`
        SELECT ${TASK_PREVIEW_COLUMNS}, t.description, t.definition_of_done,
          d.id AS delegation_id, d.requester_employee_id,
          (SELECT jsonb_agg(jsonb_build_object('result_id', r.id, 'task_version',
            CASE WHEN r.metadata_json #>> '{delegation_handover,delegation_id}' = d.id::text
              AND r.metadata_json #>> '{delegation_handover,delegated_task_id}' = t.id::text
              AND r.metadata_json #>> '{delegation_handover,task_version}' ~ '^[0-9a-f]{64}$'
              THEN r.metadata_json #>> '{delegation_handover,task_version}' END)
            ORDER BY r.created_at, r.id)
           FROM public.task_result r WHERE r.tenant_id = t.tenant_id AND r.task_id = t.id
             AND r.created_by_agent_id = d.responsible_employee_id AND r.deleted_at IS NULL
             AND r.status = 'final') AS returned_versions
        ${TASK_PREVIEW_FROM}
        LEFT JOIN public.agent_work_delegation d ON d.tenant_id = t.tenant_id
          AND d.delegated_work_type = 'task' AND d.delegated_work_id = t.id
          AND d.responsible_employee_id = t.assigned_agent_id AND d.parent_work_id = t.parent_task_id
          AND ${workspaceObjectAiVisibility('task', 't', input.userId)}
        WHERE t.tenant_id = ${input.tenantId}::uuid
          AND t.id = ${taskId}::uuid
          AND t.deleted_at IS NULL
          AND ${this.openToAi(input)}
        LIMIT 1
      `.execute(trx)
      stageTimings.query_ms = elapsedMs(queryStartedAt)
      const row = rows.rows[0] ?? null
      const omitted = row ? await countTaskParts(trx, input.tenantId, taskId) : null
      // This reader exposes identity only. The worker's source text stays on its own-run path.
      const handover = row?.delegation_id && row.requester_employee_id ? {
        ...delegationReceipt(row.delegation_id, row, await readDelegationInstructions(
          trx, input.tenantId, taskId, row.requester_employee_id)),
        returned_versions: row.returned_versions ?? [],
      } : null
      if (!row) return { row, omitted, handover }
      const { delegation_id, requester_employee_id, returned_versions, ...task } = row
      return { row: task, omitted, handover }
    }, 'read committed')

    input.signal?.throwIfAborted()
    if (!row) {
      throw new ReadAdapterRequestError(
        'not_found',
        `No task ${input.recordRef} exists in this workspace, or it has been deleted. Nothing was read, and this is not an empty result set.`
      )
    }

    const ownContext = input.sourceDisclosure ? null : await this.ownTaskContextPage(input, taskId)
    if (ownContext) {
      ownContext.records = await applyTestObjectMarkers(this.db, input.tenantId, ownContext.records)
      return ownContext
    }
    if (input.cursor) invalid('workspace_read task_cursor continues task lists, not ordinary read_mode=detail.')
    const projectionStartedAt = Date.now()
    const record: Record<string, unknown> = { ...taskPreviewRecord(row, 'detail'), omitted,
      ...(handover ? { delegation_handover: handover } : {}), ...(input.sourceDisclosure ? {
      source_revision: createHash('sha256').update(JSON.stringify(handover ? { ...row, handover } : row)).digest('hex'),
    } : {}) }
    const records = await applyTestObjectMarkers(this.db, input.tenantId, [record])
    const operation = getDatabaseTenantContext()?.canonicalAgentOperation
    if (handover && !input.sourceDisclosure && operation?.tenantId === input.tenantId && operation.userId === input.userId) {
      recordChatDelegationRead(operation, handover)
    }
    stageTimings.projection_ms = elapsedMs(projectionStartedAt)

    return {
      records,
      source_refs: [String(record.ref)],
      examined_count: 1,
      returned_count: 1,
      has_more: false,
      // The population of a ref lookup is that one record, so reaching the end of it is reaching
      // the end of the predicate.
      predicate_exhausted: true,
      negative_claims_allowed: true,
      resolution: null,
      limitations: [...projectionLimitations('detail'),
        'This detail read returns the task record only. omitted.subtasks, omitted.comments and omitted.result_bodies count this task\'s subtasks, comments and result bodies that this read did not return; state these counts when the user asks about the task\'s parts and never call them unknown.'],
      continuation: { supported: false, token: null },
      stage_timings: stageTimings,
    }
  }

  /** Internal source text is available only to the currently owning live Task run, not Chat or another Task. */
  private async ownTaskContextPage(input: TaskWorkspaceReadInput, taskId: string): Promise<TaskCanonicalReadResult | null> {
    const operation = getDatabaseTenantContext()?.canonicalAgentOperation
    if (!operation || operation.tenantId !== input.tenantId || operation.userId !== input.userId) return null
    const runtime = { sessionId: operation.sessionId, runId: operation.runId,
      runLeaseOwner: operation.leaseOwner, runLeaseGeneration: operation.leaseGeneration }
    const source = await readTaskSurfaceSource(this.db, { ...input, agentId: operation.agentId, runtime })
    if (source?.task_id !== taskId) return null
    const admitted = await this.db.selectFrom('task as t').select('t.id')
      .where('t.tenant_id', '=', input.tenantId).where('t.id', '=', taskId).where('t.deleted_at', 'is', null)
      .where(this.openToAi(input)).executeTakeFirst()
    if (!admitted) throw new ReadAdapterRequestError('not_found', 'This Task context is unavailable for AI reading.')
    const claims = { scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'task' as const,
      shape: 'task.own_context', binding: readCursorBinding([taskId, operation.agentId, operation.sessionId, operation.runId, operation.leaseOwner, operation.leaseGeneration]) }
    const position = input.cursor ? openReadCursor({ ...claims, token: input.cursor, field: 'task_cursor' }) as
      { key: string; offset: number; hash: string; started: string } : null
    if (position && (typeof position.key !== 'string' || !Number.isSafeInteger(position.offset) || position.offset < 0 ||
        typeof position.hash !== 'string' || !Number.isFinite(Date.parse(position.started))))
      throw readCursorStaleError('task_cursor', 'malformed')
    const started = position?.started ?? new Date().toISOString()
    const { loadCanonicalAgentContext } = await import('../../ai-employees/canonical/sources/task/context')
    const { taskPromptSourceRecords } = await import('../../ai-employees/canonical/sources/task/prompt')
    const context = await loadCanonicalAgentContext({ tenantId: input.tenantId, taskId,
      agentId: operation.agentId, sessionId: operation.sessionId, requestedByUserId: input.userId }, this.db)
    // Exclude newly created records from this continuation's source population; never borrow another run's pin.
    const sections = ['availableAgents','childTasks','subtasks','comments','history','results','sessionRuns','sessionAsks','sessionContextBlocks'] as const
    for (const section of sections) (context as any)[section] = context[section].filter((row: any) =>
      !row.created_at || new Date(row.created_at).getTime() <= Date.parse(started))
    context.loadedAt = new Date(started)
    const owner = await this.db.selectFrom('agent_session_context_block').select('metadata')
      .where('tenant_id', '=', input.tenantId).where('session_id', '=', operation.sessionId)
      .where('block_type', '=', 'run_owner_prompt')
      .where(sql<boolean>`metadata->>'run_id'=${operation.runId} AND metadata->>'agent_id'=${operation.agentId}
        AND metadata->>'source_entity_id'=${taskId}`).executeTakeFirst()
    if (typeof owner?.metadata?.owner_prefix === 'string') context.run_owner_prompt = {
      ownerPrefix: owner.metadata.owner_prefix, profileId: context.agent?.personality_profile_id ?? null }
    const { resolveCanonicalAgentToolSurface } = await import('../../ai-employees/canonical/tools')
    const { getTaskToolCapabilities } = await import('../../ai-employees/canonical/sources/task/adapter')
    const toolDefinitions = resolveCanonicalAgentToolSurface({ sourceType: 'task', tenantId: input.tenantId,
      capabilities: getTaskToolCapabilities(context) }).tools
    const records = taskPromptSourceRecords({ context, toolDefinitions })
    const index = position ? records.findIndex(record => record.key === position.key) : 0
    if (index < 0) throw readCursorStaleError('task_cursor', 'revision_changed')
    const selected = records[index]!, hash = createHash('sha256').update(selected.text).digest('hex')
    if (position?.offset && position.hash !== hash) throw readCursorStaleError('task_cursor', 'revision_changed')
    const offset = position?.offset ?? 0
    if (offset > selected.text.length) throw readCursorStaleError('task_cursor', 'malformed')
    let end = Math.min(selected.text.length, offset + 8000)
    if (end < selected.text.length && selected.text.charCodeAt(end - 1) >= 0xd800 && selected.text.charCodeAt(end - 1) <= 0xdbff) end--
    const next = end < selected.text.length ? { key: selected.key, offset: end, hash, started }
      : records[index + 1] ? { key: records[index + 1]!.key, offset: 0, hash: '', started } : null
    const token = next ? sealReadCursor({ ...claims, position: next }) : null
    const excerpt = selected.text.slice(offset, end)
    return { records: [{ ref: `task:${taskId}`, context_section: selected.section, source_record: selected.key,
      task_context_text: excerpt, context_text_coverage: { included: excerpt.length, total: selected.text.length,
        omitted: selected.text.length - excerpt.length, remaining_after_page: selected.text.length - end, offset, end, unit: 'UTF-16 code units' },
      context_record_coverage: { included: 1, total: records.length, omitted: records.length - 1, remaining_records: records.length - index - 1 },
      read_path: 'Repeat this task detail with page next until has_more=false.' }],
      source_refs: [`task:${taskId}`], examined_count: 1, returned_count: 1, has_more: token !== null,
      predicate_exhausted: token === null, negative_claims_allowed: false, resolution: null,
      limitations: ['Owning Task run source context only; exact active lease, tenant, actor and session rechecked on every page. New records after this read started are outside its population; edited or withdrawn partial records invalidate their cursor.'],
      continuation: { supported: true, token } }
  }

  /** Everything this gateway returns is read by SARA, so a task that is closed to AI is in no list, count, search or detail. */
  private openToAi(input: TaskWorkspaceReadInput) {
    if (input.sdkCollectionRead) return workspaceObjectAiVisibility('task', 't', input.userId)
    return taskOpenToAi('t')
  }

  /** A list of changes names what it leaves out, with the same barriers as the list itself. */
  private async changesNotListed(trx: Kysely<Database>, input: TaskWorkspaceReadInput): Promise<TaskChangesNotListed> {
    const { from, to } = input.changedRange!
    const proposal = input.proposals ? sql`FALSE` : sql`NOT ${notInProjectInbox('t')}`
    const { rows: [counts] } = await sql<Record<keyof TaskChangesNotListed, string>>`
      SELECT count(*) FILTER (WHERE ${taskCategoryPredicate('t')} AND ${proposal}) AS proposals,
        count(*) FILTER (WHERE ${taskCategoryPredicate('t')} AND ${proposal} AND t.created_at >= ${from}::timestamptz) AS new_proposals,
        count(*) FILTER (WHERE ${taskCategoryPredicate('t', 'dev')}) AS development_commitments
      FROM public.task t WHERE t.tenant_id = ${input.tenantId}::uuid AND t.deleted_at IS NULL
        AND t.updated_at >= ${from}::timestamptz AND t.updated_at < ${to}::timestamptz AND ${this.openToAi(input)}`.execute(trx)
    return { proposals: Number(counts!.proposals), new_proposals: Number(counts!.new_proposals), development_commitments: Number(counts!.development_commitments) }
  }

  /** Count matching proposals before the page boundary. An unaccepted test proposal
   * belongs to the proposal count only, so the two disclosed exclusions never overlap. */
  private async taskListScope(trx: Kysely<Database>, input: TaskWorkspaceReadInput, where: RawBuilder<unknown>, excludeTests = false) {
    const matchingProposals = countMatchingProposals(input)
    if (!matchingProposals && !excludeTests)
      return { population: where, visible: sql`TRUE`, collapsedCount: undefined, proposals: undefined }
    // Ordinary lists already exclude the project inbox in basePredicate.
    const ordinary = matchingProposals ? notInProjectInbox('t') : sql`TRUE`
    const visible = sql`${ordinary} AND ${testTaskExclusionSql('t')}`
    const { rows } = await sql<{ excluded: string; proposals: string }>`
      SELECT count(*) AS excluded, count(*) FILTER (WHERE NOT ${ordinary}) AS proposals
      ${TASK_PREVIEW_FROM} WHERE ${where} AND NOT (${visible})`.execute(trx)
    const proposals = Number(rows[0]!.proposals)
    return { population: sql`${where} AND ${visible}`, visible, collapsedCount: Number(rows[0]!.excluded) - proposals,
      proposals: matchingProposals ? proposals : undefined }
  }

  /** What no list contains. Tasks closed to AI are counted for the whole workspace: a count under the filters of
   * this read would tell something about them. */
  private async leftOutLimitations(trx: Kysely<Database>, input: TaskWorkspaceReadInput, proposals?: number): Promise<string[]> {
    const sealed = tasksClosedToAiNote(await countTasksClosedToAi(trx, input.tenantId))
    if (proposals !== undefined) return [...sealed,
      `${proposals} matching proposals in project inboxes are excluded from these task counts and results. Open the project inbox (Eingang) or search by topic with task_filters.query${input.filters?.title ? ' instead of title' : ''}.`]
    if (input.filters?.query !== undefined) return sealed
    const { rows } = await sql<{ count: string }>`SELECT count(*) AS count FROM task t
      WHERE t.tenant_id = ${input.tenantId}::uuid AND t.deleted_at IS NULL AND t.order_no IS NOT NULL
        AND t.review_state = 'not_reviewed' AND NOT ${notInProjectInbox('t')} AND ${this.openToAi(input)}`.execute(trx)
    const count = Number(rows[0]?.count ?? 0)
    return count === 0 ? sealed : [
      ...sealed,
      `${count} proposal(s) waiting in the inbox (Eingang) of a project are not open work and are not in this list or its counts. They are on the project board; task_filters.query finds them by topic.`,
    ]
  }

  /** The literal words of a query in the task's own text and the names around it. */
  private topicPredicate(query: string, atWordStart = false): RawBuilder<unknown> {
    const terms = emailSearchTermVariants([query.trim()])
    // unaccent turns a wide （ into one that opens a group, so a pattern is escaped after it.
    const topicMatch = (field: RawBuilder<unknown>) => sql`(${sql.join(terms.map(term => atWordStart
      ? sql`public.unaccent(${field}) ~* ('(^|[^[:alnum:]])' || regexp_replace(public.unaccent(${term}), '([\\\\^$.*+?()\\[\\]{}|])', '\\\\\\1', 'g'))`
      : sql`public.unaccent(${field}) ILIKE public.unaccent(${`%${term.replace(/[\\%_]/g, '\\$&')}%`})`), sql` OR `)})`
    // The same orthographic variants as Mail (ASMOE/ASMÖ), never inferred vocabulary.
    // These stored names are already exposed by TASK_PREVIEW_FROM; correlated lookups
    // keep the exact same predicate in whole-population counts and ordered page queries.
    return sql`(${topicMatch(sql`t.title`)} OR ${topicMatch(sql`t.description`)}
      OR EXISTS (SELECT 1 FROM public.task_board topic_board WHERE topic_board.tenant_id = t.tenant_id AND topic_board.id = t.board_id AND ${topicMatch(sql`topic_board.name`)})
      OR EXISTS (SELECT 1 FROM public.project topic_project WHERE topic_project.tenant_id = t.tenant_id AND topic_project.id = t.project_id AND ${topicMatch(sql`topic_project.name`)})
      OR EXISTS (SELECT 1 FROM public.initiative topic_initiative WHERE topic_initiative.tenant_id = t.tenant_id AND topic_initiative.id = t.initiative_id AND ${topicMatch(sql`topic_initiative.name`)})
      OR EXISTS (SELECT 1 FROM public.company topic_company WHERE topic_company.tenant_id = t.tenant_id AND topic_company.id = t.company_id AND ${topicMatch(sql`topic_company.name`)}))`
  }

  /**
   * Everything every task shape filters on, in one place.
   *
   * `tenant_id` and `deleted_at IS NULL` are not optional and are not derived from anything the
   * caller supplies. Every other clause is added only when the caller asked for it, by name.
   */
  private basePredicate(
    input: TaskWorkspaceReadInput,
    statuses: readonly string[],
    resolution: TaskAssigneeResolution | null
  ) {
    const filters = input.filters ?? {}
    let where = sql`t.tenant_id = ${input.tenantId}::uuid
      AND t.deleted_at IS NULL
      AND (t.status = ANY(${textArray(statuses)})${input.closedSince ? sql` OR t.updated_at > ${input.closedSince}::timestamptz` : sql``})
      AND ${taskCategoryPredicate('t', filters.category)}`
    // A literal topic query can find unaccepted proposals. Scoped searches exclude them in
    // taskListScope after counting the matching proposals under these same visibility rules.
    if (filters.query === undefined && !countMatchingProposals(input) && !input.proposals) where = sql`${where} AND ${notInProjectInbox('t')}`
    where = sql`${where} AND ${this.openToAi(input)}`

    // The list of patterns is built once, so one scan answers any number of literals.
    if (input.anyOf) where = sql`${where} AND lower(public.unaccent(${TASK_NAMING_TEXT})) LIKE ANY(ARRAY(
      SELECT '%' || replace(replace(replace(lower(public.unaccent(word)), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' FROM unnest(${[...input.anyOf]}::text[]) AS term(word)))`
    if (filters.title) where = sql`${where} AND position(lower(${filters.title}) in lower(t.title)) > 0`
    if (filters.query !== undefined) {
      if (typeof filters.query !== 'string' || !filters.query.trim() || filters.query.length > 200) invalid('task_filters.query requires a nonempty literal topic of at most 200 characters.')
      where = sql`${where} AND ${this.topicPredicate(filters.query)}`
    }
    if (filters.priority && filters.priority.length > 0) {
      where = sql`${where} AND t.priority = ANY(${textArray([...new Set(filters.priority)])})`
    }
    if (filters.project_ref) {
      // The project list shows initiatives; the older project records carry the other reference.
      where = /^initiative:/i.test(filters.project_ref.trim())
        ? sql`${where} AND t.initiative_id = ${parseRef(filters.project_ref, 'initiative', 'filters.project_ref')}::uuid`
        : sql`${where} AND t.project_id = ${parseRef(filters.project_ref, 'project', 'filters.project_ref')}::uuid`
    }
    if (filters.hat_ref) {
      where = sql`${where} AND t.hat_id = ${parseRef(filters.hat_ref, 'hat', 'filters.hat_ref')}::uuid`
    }
    if (filters.company_ref) {
      where = sql`${where} AND t.company_id = ${parseRef(filters.company_ref, 'company', 'filters.company_ref')}::uuid`
    }
    if (filters.blocked_only === true) {
      where = sql`${where} AND t.blocked_reason IS NOT NULL`
    }
    if (filters.waiting_only === true) {
      where = sql`${where} AND (t.waiting_for_object_id IS NOT NULL OR t.waiting_for_person_name IS NOT NULL)`
    }
    if (resolution && resolution.outcome === 'unambiguous') {
      // A task is the resolved identity's whether it is assigned to their account, to the person
      // row, or to the agent that carries it. Reading only one of the three would report "nothing
      // for Martin" while Martin's tasks sit under the other two columns.
      where = sql`${where} AND (
        t.assignee_user_profile_id = ANY(${uuidArray(resolution.user_profile_ids)})
        OR t.person_id = ANY(${uuidArray(resolution.person_ids)})
        OR t.assigned_agent_id = ANY(${uuidArray(resolution.agent_ids)})
      )`
    }
    return where
  }

  /** Runs the seam only when the caller named somebody, and stamps what it cost when it does. */
  private async resolveIfRequested(
    trx: Transaction<Database>,
    input: TaskWorkspaceReadInput,
    stageTimings: TaskStageTimings
  ): Promise<TaskAssigneeResolution | null> {
    if (!input.assignee) return null
    const resolutionStartedAt = Date.now()
    const resolution = await resolveTaskAssignee(trx, {
      tenantId: input.tenantId,
      userId: input.userId,
      selector: input.assignee,
    })
    // Stamped only on the reads that actually resolved a name. A zero here would read as "identity
    // resolution was free", which is a different claim from "no identity was resolved".
    stageTimings.resolution_ms = elapsedMs(resolutionStartedAt)
    return resolution
  }

  /**
   * How many tasks the shape's own predicate actually matches, bounded.
   *
   * Runs in the same transaction and under the same statement timeout as the page, so it describes
   * the same snapshot rather than a second, later one. The inner `LIMIT` is what keeps it bounded:
   * Postgres stops the scan at the ceiling instead of counting a whole table for a read that was
   * only ever going to return five rows.
   */
  private async matchedTotal(
    trx: Transaction<Database>,
    where: ReturnType<typeof sql>,
    exact = false,
  ): Promise<number> {
    const counted = await sql<{ matched: number }>`
      SELECT count(*)::int AS matched
      FROM (
        SELECT 1
        ${TASK_PREVIEW_FROM}
        WHERE ${where}
        ${exact ? sql`` : sql`LIMIT ${COVERAGE_MATCH_COUNT_CEILING}`}
      ) bounded
    `.execute(trx)
    return counted.rows[0]?.matched ?? 0
  }

  /** Page, probe and project. The count+1 probe is what makes `predicate_exhausted` honest. */
  private shape(
    rows: TaskRow[],
    count: number,
    stageTimings: TaskStageTimings,
    matchedTotal: number,
    query?: string
  ): Omit<TaskCanonicalReadResult, 'resolution' | 'limitations' | 'continuation'> & {
    /**
     * The keyset POSITION, not a token. Encoding belongs to the shape that knows what the position
     * is bound to; three shapes share this projector and only one of them issues a cursor at all.
     */
    cursor: ReadCursorPosition | null
  } {
    const hasMore = rows.length > count
    const page = rows.slice(0, count)
    const projectionStartedAt = Date.now()
    const records = page.map((row) => {
      const match = taskMatch(row, query)
      return { ...taskPreviewRecord(row, 'preview'), ...(match ? { match } : {}) }
    })
    stageTimings.projection_ms = elapsedMs(projectionStartedAt)
    const last = page.at(-1)
    const lastDue = last ? safeIso(asDate(last.due_date)) : null

    return {
      records,
      source_refs: records.map((record) => String(record.ref)),
      // The matching POPULATION, not the rows the paging statement fetched. `rows.length` here is
      // `count + 1` whenever anything remains, and the Broker publishes `examined - returned` as
      // `omitted_count` — which is how a backlog of 48 overdue tasks was reported as one omitted
      // record (doc 51 §3). Never below what was returned, so the pair can never read as negative.
      examined_count: Math.max(matchedTotal, records.length),
      returned_count: records.length,
      has_more: hasMore,
      predicate_exhausted: !hasMore,
      negative_claims_allowed: !hasMore,
      stage_timings: stageTimings,
      // Keyset on (due_date, id): stable only because `id` is also the last ORDER BY key, so a tie
      // on due_date cannot repeat or skip a row across pages.
      cursor: hasMore && last && lastDue ? { at: lastDue, id: last.id } : null,
    }
  }
}

/** Said only when the count saturated, because a floor presented as a total is the original bug. */
function matchCountLimitations(matchedTotal: number, noun: string): string[] {
  return matchedTotal >= COVERAGE_MATCH_COUNT_CEILING ? [saturatedMatchCountLimitation(noun)] : []
}
