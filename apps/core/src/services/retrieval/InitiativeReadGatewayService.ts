import { countTasksClosedToAi, taskOpenToAi, tasksClosedToAiNote, workspaceObjectAiVisibility } from '../../db/repositories/objectRef'
import { sql, type Kysely, type Transaction } from 'kysely'
import { TASK_WORKFLOW_STATUS_KEYS } from '@sara/contracts'
import { getDatabase, type Database } from '../../config/database'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import { getWorkspaceBookReadStatementTimeoutMs } from '../../config/searchTimeouts'

import {
  openReadCursor,
  sealReadCursor,
  readCursorBinding,
  readCursorStaleError,
  type ReadAdapterMeta,
} from '../read-adapters/ReadAdapter'

export const INITIATIVE_READ_GATEWAY_VERSION = 'sara.read-gateway.initiative.v1'

export type InitiativeReadShape = 'initiative.overview' | 'initiative.detail'

/** Records returned by one initiative read; mirrors the count cap of the typed schema. */
const MAX_INITIATIVE_READ_COUNT = 100
const DEFAULT_INITIATIVE_READ_COUNT = 10

/**
 * Summary lengths for internal gateway callers. The exact workspace reader pages the full text
 * under the tool result budget.
 */
const INITIATIVE_DEFINITION_CHARS = 600
const INITIATIVE_MISSION_STATEMENT_CHARS = 400
/**
 * The mission title on an overview record.
 *
 * The overview budget is ~6 KB for 20 records, and the mission title is the free-text field most
 * likely to blow it: measured 2026-08-29, a record with the owner tenant's actual content is 296 B,
 * so twenty are 5,920 B — inside the budget — while the same record with a maximal title, name and
 * two long labels is 452 B and twenty would be 9,040 B. The title is capped here because it is the
 * one long field the overview does not need whole; the NAME is deliberately never truncated, since
 * it is what a reader recognises the initiative by. The detail shape carries the title untouched.
 */
const INITIATIVE_OVERVIEW_MISSION_TITLE_CHARS = 80

export const INITIATIVE_STATUSES = ['active', 'paused', 'completed', 'archived'] as const
export type InitiativeStatus = (typeof INITIATIVE_STATUSES)[number]

/**
 * What the overview shows when the caller asked for nothing in particular.
 *
 * Live work, which is what "welche Projekte laufen gerade?" asks. Completed and archived
 * initiatives are recorded history and are reachable by naming their status.
 */
export const DEFAULT_INITIATIVE_STATUSES: readonly InitiativeStatus[] = ['active', 'paused']

/**
 * Task statuses that count as open, derived from the canonical workflow vocabulary.
 *
 * Derived rather than restated, so a status added to `TASK_WORKFLOW_STATUS_KEYS` is open by default
 * instead of silently vanishing from a rollup. `done` and `cancelled` are the two terminal states
 * this codebase already treats as closed — `TaskReadModelPresentation` withholds the overdue label
 * from exactly those two, and `AgenticEngineService` scopes its overdue lookup to the complement.
 */
export const OPEN_TASK_STATUSES: readonly string[] = TASK_WORKFLOW_STATUS_KEYS.filter(
  (status) => status !== 'done' && status !== 'cancelled'
)

export interface InitiativeReadCoverage {
  returned_count: number
  requested_count: number
  /** Rows matched the predicate beyond the returned window. */
  has_more: boolean
  /**
   * The scan reached the end of the filtered population rather than the scan ceiling, so the matched
   * set IS that population. An empty result under an exhausted predicate is an honest negative.
   */
  predicate_exhausted: boolean
  negative_claims_allowed: boolean
  /** What the scan looked at, which is not what it returned. */
  examined_count: number
}

/**
 * Wall-clock of an initiative read's stages, in milliseconds.
 *
 * A type alias rather than an interface, deliberately: the broker carries stage timings as the open
 * `ReadAdapterStageTimings` record, and only an alias gets the implicit index signature assignment
 * needs. Zero means "this stage did not run", never "unknown".
 */
export type InitiativeReadStageTimings = {
  /** Opening the transaction until its callback runs: connection acquisition plus BEGIN. */
  pool_wait_ms: number
  /** The initiative statement, including its owner and lead-agent label joins. */
  book_scan_ms: number
  /** The task rollup count over `task(initiative_id)`. Zero on the overview, which runs none. */
  rollup_ms: number
}

/** The bounded preview of one initiative. Identifiers, status and dates; no long text. */
export interface InitiativePreview {
  ref: string
  name: string
  code: string | null
  status: string
  type: string
  priority: number | null
  start_date: string | null
  end_date: string | null
  target_date: string | null
  mission_title: string | null
  owner: string | null
  lead_agent: string | null
}

/**
 * Open tasks linked to one initiative, counted rather than sampled.
 *
 * This is the join "Wie steht Projekt X?" actually needs: the counts are a true count over
 * `task WHERE initiative_id = <this initiative>`, not a bounded scan reported as a number. Deep
 * task lists would be a different read, and doc 48 specifies it as `task.open_enumeration` filtered
 * by `initiative_ref`. That filter does NOT exist yet: #698 landed the task domain with
 * `project_ref` and `hat_ref` only, and `project_ref` does not reach these tasks because the live
 * linkage is `task.initiative_id`. So this rollup reports a count and says plainly that no shape
 * lists them, rather than naming an escalation the schema would reject.
 */
export interface InitiativeTaskRollup {
  /** Zero-filled over every open workflow status, so a missing key is never mistaken for zero. */
  open_by_status: Record<string, number>
  open_total: number
  /** Open tasks whose due date has passed. Closed tasks are never overdue. */
  overdue_count: number
}

export interface InitiativeGoalDetail {
  id: string
  title: string
  status: string
  priority: number | null
  start_date: string | null
  end_date: string | null
  metric_id: string
  target_value: string
  current_value: { value: string; updated_at: string | null } | null
}

export interface InitiativeDeliverableDetail {
  id: string
  title: string
  description: string | null
  status: string
  due_date: string | null
}

type InitiativeChildCoverage = { returned_count: number; has_more: boolean }

export interface InitiativeDetailRecord extends InitiativePreview {
  hat_id: string | null
  definition: string | null
  definition_truncated: boolean
  mission_statement: string | null
  mission_statement_truncated: boolean
  mission_support_mode: string | null
  mission_energy_profile: string | null
  risk_level: string | null
  estimated_weeks: number | null
  /** As recorded by the owner, never computed. Point-in-time; see the limitations. */
  budget_planned: string | null
  budget_external: string | null
  budget_internal: string | null
  /** Whether KPI material exists at all. Its content is not served by this domain. */
  kpi_recorded: boolean
  task_rollup: InitiativeTaskRollup
  goals: InitiativeGoalDetail[]
  goals_coverage: InitiativeChildCoverage
  deliverables: InitiativeDeliverableDetail[]
  deliverables_coverage: InitiativeChildCoverage
  archived_at: string | null
  created_at: string | null
  updated_at: string | null
}

export interface InitiativeOverviewInput {
  /** Workspace actor; internal subject resolution callers serve no continuation. */
  userId?: string
  cursor?: string
  tenantId: string
  /** Defaults to active + paused. Naming `archived` is what makes archived work visible. */
  statuses?: readonly string[]
  /** `hat:<uuid>` or a bare uuid. */
  hatId?: string
  /** Exact equality on the initiative type. Never a fragment. */
  type?: string
  count?: number
  sdkCollectionRead?: { query?: string }
  signal?: AbortSignal
}

export interface InitiativeOverviewResult {
  continuation: ReadAdapterMeta['continuation']
  schema: 'sara.read-gateway.initiative.overview.v1'
  executed_shape: 'initiative.overview'
  status: 'success'
  retrieval: { statuses: readonly string[]; scan_ceiling: number }
  initiatives: InitiativePreview[]
  coverage: InitiativeReadCoverage
  limitations: string[]
  stage_timings: InitiativeReadStageTimings
}

export interface InitiativeDetailInput {
  tenantId: string
  initiativeId: string
  /** Server-owned actor for a complete, access-checked workspace detail. */
  actorId?: string
  /**
   * Whether an archived initiative resolves at all.
   *
   * Doc 48: an archived ref read without asking for archived work is a `not_found` refusal, not a
   * record. So the request has to carry the ask, and the same `status` filter that opens the
   * overview to archived work opens the lookup to it.
   */
  includeArchived?: boolean
  signal?: AbortSignal
}

export interface InitiativeDetailResult {
  schema: 'sara.read-gateway.initiative.detail.v1'
  executed_shape: 'initiative.detail'
  status: 'success' | 'not_found'
  retrieval: { initiative_ref: string; include_archived: boolean }
  initiatives: InitiativeDetailRecord[]
  coverage: InitiativeReadCoverage
  limitations: string[]
  stage_timings: InitiativeReadStageTimings
}

type InitiativeBookRow = {
  updated_at: unknown
  matched_count?: number | string
  id: string
  name: string
  code: string | null
  status: string
  type: string
  priority: number | null
  start_date: unknown
  end_date: unknown
  target_date: unknown
  mission_title: string | null
  owner_label: string | null
  lead_agent_label: string | null
}

type InitiativeDetailRow = InitiativeBookRow & {
  hat_id: string | null
  definition: string | null
  mission_statement: string | null
  mission_support_mode: string | null
  mission_energy_profile: string | null
  risk_level: string | null
  estimated_weeks: number | null
  budget_planned: string | null
  budget_external: string | null
  budget_internal: string | null
  kpi_recorded: boolean
  archived_at: unknown
  created_at: unknown
  updated_at: unknown
}

type InitiativeTaskRollupRow = {
  status: string
  total: number | string
  overdue: number | string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The initiative id behind a record reference.
 *
 * `project:<uuid>` is accepted next to `initiative:<uuid>` because the owner calls these Projects
 * and doc 48 recorded the measurement behind that: the `project` table has zero task links, so a
 * "project" ref in this product means an initiative. A bare uuid is accepted rather than rejected on
 * a technicality. Anything else fails loudly, because a ref that silently resolves to nothing is how
 * a detail read comes back empty and gets read as "this initiative has no data".
 */
export function parseInitiativeRecordRef(value: string): string {
  const trimmed = value.trim()
  const withoutPrefix = trimmed.replace(/^(initiative|project):/i, '')
  if (!UUID_PATTERN.test(withoutPrefix)) {
    throw new Error(
      'record_ref must be initiative:<uuid> (project:<uuid> and a bare uuid are accepted too).'
    )
  }
  return withoutPrefix.toLowerCase()
}

/** `hat:<uuid>` or a bare uuid, to the hat id. */
export function parseHatRef(value: string): string {
  const withoutPrefix = value.trim().replace(/^hat:/i, '')
  if (!UUID_PATTERN.test(withoutPrefix)) {
    throw new Error('hat_ref must be hat:<uuid> (a bare uuid is accepted too).')
  }
  return withoutPrefix.toLowerCase()
}

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

function newStageTimings(): InitiativeReadStageTimings {
  return { pool_wait_ms: 0, book_scan_ms: 0, rollup_ms: 0 }
}

/** Cuts to `maxChars` and reports whether it cut. The caller states the cut on the record. */
function truncate(
  value: string | null,
  maxChars: number
): { text: string | null; truncated: boolean } {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed) return { text: null, truncated: false }
  if (trimmed.length <= maxChars) return { text: trimmed, truncated: false }
  return { text: `${trimmed.slice(0, maxChars)}...`, truncated: true }
}

function safeIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
  }
  return null
}

/**
 * A `date` column as the calendar day it is.
 *
 * `start_date`, `end_date` and `target_date` are SQL `date`, not `timestamptz` — a day with no time
 * and no zone. The statements below select them as `::text` so pg hands back `YYYY-MM-DD` and no
 * instant is ever constructed; this function is the belt for that, and it must not undo it.
 *
 * The `Date` branch is why it exists. `pg` parses OID 1082 into a **local**-midnight `Date`
 * (measured 2026-08-29 on this host, TZ=CEST: `'2026-01-01'` becomes `2025-12-31T23:00:00.000Z`).
 * Reading that back with `toISOString()` returns the PREVIOUS day for every reader east of UTC —
 * which is this product's entire audience. So the local components are read back, exactly the ones
 * pg built the value from, and the round trip is lossless in any zone.
 */
function safeDay(value: unknown): string | null {
  if (typeof value === 'string') {
    const day = value.trim().slice(0, 10)
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    const year = String(value.getFullYear()).padStart(4, '0')
    const month = String(value.getMonth() + 1).padStart(2, '0')
    const day = String(value.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }
  return null
}

/**
 * Bounds an initiative read to the same window the typed schema advertises.
 * An out-of-range count is clamped rather than rejected; the executed value is reported back.
 */
function initiativeReadCount(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_INITIATIVE_READ_COUNT
  return Math.min(Math.max(Math.trunc(value as number), 1), MAX_INITIATIVE_READ_COUNT)
}

function textArray(values: readonly string[]) {
  return values.length > 0
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::text[]`
    : sql`'{}'::text[]`
}

function previewOf(row: InitiativeBookRow): InitiativePreview {
  return {
    ref: `initiative:${row.id}`,
    name: row.name,
    code: row.code,
    status: row.status,
    type: row.type,
    priority: row.priority === null ? null : Number(row.priority),
    start_date: safeDay(row.start_date),
    end_date: safeDay(row.end_date),
    target_date: safeDay(row.target_date),
    mission_title: truncate(row.mission_title, INITIATIVE_OVERVIEW_MISSION_TITLE_CHARS).text,
    owner: row.owner_label,
    lead_agent: row.lead_agent_label,
  }
}

function rollupOf(rows: readonly InitiativeTaskRollupRow[]): InitiativeTaskRollup {
  const openByStatus = Object.fromEntries(
    OPEN_TASK_STATUSES.map((status) => [status, 0])
  ) as Record<string, number>
  let openTotal = 0
  let overdue = 0
  for (const row of rows) {
    const total = Number(row.total ?? 0)
    openTotal += total
    overdue += Number(row.overdue ?? 0)
    // A status outside the canonical vocabulary still counts toward the totals — it is an open task
    // either way — but it does not invent a key on a map whose keys are the declared vocabulary.
    if (Object.hasOwn(openByStatus, row.status)) openByStatus[row.status] = total
  }
  return { open_by_status: openByStatus, open_total: openTotal, overdue_count: overdue }
}

/**
 * The SQL spelling of `contactDisplayName`.
 *
 * Same four parts in the same order, empties dropped, joined by one space. Written here rather than
 * selecting four columns per join because the label is all this domain serves of a person: the
 * initiative book names an owner, it does not carry the person book.
 */
/**
 * The three `date` columns, selected as text.
 *
 * `date` is a calendar day with no time and no zone, and the driver does not keep it that way: `pg`
 * parses OID 1082 into a local-midnight `Date`, so the value that leaves this statement as a
 * timestamp has already acquired a zone it never had. Casting in SQL means one never exists —
 * `YYYY-MM-DD` in, `YYYY-MM-DD` out, identical for a reader in Vienna and a reader in UTC.
 */
const DATE_COLUMNS_SQL = sql`
  i.start_date::text AS start_date,
  i.end_date::text AS end_date,
  i.target_date::text AS target_date
`

const PERSON_LABEL_SQL = sql`
  nullif(btrim(concat_ws(' ',
    nullif(btrim(coalesce(owner_person.title_before, '')), ''),
    nullif(btrim(coalesce(owner_person.first_name, '')), ''),
    nullif(btrim(coalesce(owner_person.last_name, '')), ''),
    nullif(btrim(coalesce(owner_person.title_after, '')), '')
  )), '')
`

/**
 * The canonical initiative reader for `workspace_read`.
 *
 * Two reviewed shapes over the initiative book, each in its own bounded transaction.
 * moved the plan-cache setting out of the transaction head: the overview keyset carries the
 * `named_plan:initiative_overview_v1` marker so its plan is reused, and PostgreSQL keeps choosing a
 * custom plan whenever one is cheaper (the email #0701/#0702 failure mode, 7f9421b44).
 *
 * Every filter is a bare-column predicate against an existing index —
 * `idx_initiative_status_tenant`, `idx_initiative_tenant_hat`, `idx_initiative_updated` — and the
 * ordering is bare columns for the same reason. No expression, no ILIKE, no `%`.
 */
export class InitiativeReadGatewayService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * `initiative.overview` — the initiative book under a status, hat and type predicate.
   *
   * The keyset query probes one row beyond the requested page and counts the matching remainder
   * in the same statement. No fixed book ceiling makes later initiatives unreachable.
   */
  async overview(input: InitiativeOverviewInput): Promise<InitiativeOverviewResult> {
    const actorId = input.userId?.trim()
    if (input.cursor && !actorId) throw readCursorStaleError('initiative_cursor', 'unverified')
    if (input.sdkCollectionRead && !actorId) throw new Error('SDK_COLLECTION_ACTOR_REQUIRED')
    input.signal?.throwIfAborted()
    const count = initiativeReadCount(input.count)
    const statuses = this.resolveStatuses(input.statuses)
    const includeArchived = statuses.includes('archived')
    const hatId = input.hatId ? parseHatRef(input.hatId) : null
    const type = input.type?.trim() || null

    const claims = actorId
      ? { scope: { tenantId: input.tenantId, actorId }, adapter: 'initiative' as const, shape: 'initiative.overview', binding: readCursorBinding([[...statuses].sort(), hatId, type,
          ...(input.sdkCollectionRead ? [{ sdk_collection_read: input.sdkCollectionRead }] : [])]) }
      : null
    const position = input.cursor && claims ? openReadCursor({ ...claims, token: input.cursor, field: 'initiative_cursor' }) as { priority: number | null; at: string; id: string } : null
    if (input.cursor && (!position || !(position.priority === null || (typeof position.priority === 'number' && Number.isSafeInteger(position.priority))) || typeof position.at !== 'string' || !Number.isFinite(new Date(position.at).getTime()) || typeof position.id !== 'string' || !UUID_PATTERN.test(position.id))) throw readCursorStaleError('initiative_cursor', 'malformed')
    const after = position ? sql`AND (
      coalesce(i.priority::float8, 'Infinity'::float8) > coalesce(${position.priority}::float8, 'Infinity'::float8)
      OR (i.priority IS NOT DISTINCT FROM ${position.priority}::integer AND (
        i.updated_at < ${position.at}::timestamptz OR (i.updated_at = ${position.at}::timestamptz AND i.id > ${position.id}::uuid)
      ))
    )` : sql``
    const stageTimings = newStageTimings()
    const transactionOpenedAt = Date.now()
    const rows = await this.db.transaction().setAccessMode('read only').execute(async (trx) => {
      stageTimings.pool_wait_ms = elapsedMs(transactionOpenedAt)
      await this.applyReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const scanStartedAt = Date.now()
      // `archived_at IS NULL` rides next to the status predicate rather than replacing it: the two
      // markers are separate columns and an initiative can carry an archive timestamp while its
      // status still says otherwise. Asking for archived work lifts both.
      const archivedFilter = includeArchived ? sql`` : sql`AND i.archived_at IS NULL`
      const hatFilter = hatId ? sql`AND i.hat_id = ${hatId}::uuid` : sql``
      const typeFilter = type ? sql`AND i.type = ${type}` : sql``
      const visibility = input.sdkCollectionRead && actorId
        ? sql`AND ${workspaceObjectAiVisibility('initiative', 'i', actorId)}` : sql``
      const query = input.sdkCollectionRead?.query
      const queryFilter = query
        ? sql`AND (strpos(lower(i.name), lower(${query})) > 0 OR strpos(lower(i.code), lower(${query})) > 0)`
        : sql``
      const result = await sql<InitiativeBookRow>`
        /* named_plan:initiative_overview_v1 */ SELECT i.id, i.name, i.code, i.status, i.type, i.priority, i.updated_at::text AS updated_at, count(*) OVER () AS matched_count,
               ${DATE_COLUMNS_SQL}, i.mission_title,
               ${PERSON_LABEL_SQL} AS owner_label,
               nullif(btrim(coalesce(lead_agent.display_name, lead_agent.name, '')), '')
                 AS lead_agent_label
        FROM public.initiative i
        LEFT JOIN public.contact owner_person
          ON owner_person.id = i.owner_person_id AND owner_person.tenant_id = i.tenant_id
        LEFT JOIN public.agent lead_agent
          ON lead_agent.id = i.lead_agent_id AND lead_agent.tenant_id = i.tenant_id
        WHERE i.tenant_id = ${input.tenantId}::uuid
          AND i.status = ANY(${textArray(statuses)})
        ${archivedFilter}
        ${hatFilter}
        ${typeFilter}
        ${visibility}
        ${queryFilter}
        ${after}
        ORDER BY i.priority ASC, i.updated_at DESC, i.id
        LIMIT ${count + 1}
      `.execute(trx)
      stageTimings.book_scan_ms = elapsedMs(scanStartedAt)
      return result.rows
    })

    input.signal?.throwIfAborted()

    const page = rows.slice(0, count)
    const hasMore = rows.length > count
    const matchedCount = Number(rows[0]?.matched_count ?? 0)
    const last = page.at(-1)

    return {
      continuation: { supported: !!claims, token: claims && hasMore && last ? sealReadCursor({ ...claims, position: { priority: last.priority, at: String(last.updated_at), id: last.id } }) : null },
      schema: 'sara.read-gateway.initiative.overview.v1',
      executed_shape: 'initiative.overview',
      status: 'success',
      retrieval: { statuses, scan_ceiling: count + 1 },
      initiatives: page.map(previewOf),
      coverage: {
        returned_count: page.length,
        requested_count: count,
        has_more: hasMore,
        predicate_exhausted: !position,
        negative_claims_allowed: !position,
        examined_count: matchedCount,
      },
      limitations: [
        `Initiatives with status ${statuses.join(' or ')} were read.${
          includeArchived ? '' : ' Archived initiatives were not read and are not counted here.'
        }`,
        ...(hasMore ? [`${matchedCount} initiatives remain in this read; ${page.length} are returned. Continue with initiative_cursor and unchanged selectors to read the rest.`] : []),
        ...(position ? ['This continuation covers the remaining initiatives only, not the whole population.'] : []),
        'Overview records carry no definition, notes, mission statement, budget or KPI material. read_mode=detail on one record_ref returns the definition, the mission block, the recorded budgets, the open-task rollup, goals with their current metric values, and deliverables.',
      ],
      stage_timings: stageTimings,
    }
  }

  /**
   * `initiative.detail` — one initiative by reference, with the open-task rollup.
   *
   * The rollup is the point of this shape. "Wie steht Projekt X?" is a question about work, and the
   * initiative row alone answers it with a status word; the counts come from the 37 real task links
   * doc 48 measured, in one grouped count on `idx_task_initiative`.
   */
  async detail(input: InitiativeDetailInput): Promise<InitiativeDetailResult> {
    input.signal?.throwIfAborted()
    const stageTimings = newStageTimings()
    const initiativeRef = `initiative:${input.initiativeId}`
    const includeArchived = input.includeArchived === true

    const transactionOpenedAt = Date.now()
    const executed = await readInDatabaseTransaction(this.db, async (trx, owned) => {
      stageTimings.pool_wait_ms = owned ? elapsedMs(transactionOpenedAt) : 0
      if (owned) await this.applyReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const scanStartedAt = Date.now()
      // The archive predicate sits in the lookup, not in a post-filter: an archived initiative read
      // without asking for archived work must be indistinguishable from one that does not exist, or
      // the lookup becomes an oracle for what the workspace is hiding.
      const archivedFilter = includeArchived
        ? sql``
        : sql`AND i.archived_at IS NULL AND i.status <> 'archived'`
      const found = await sql<InitiativeDetailRow>`
        SELECT i.id, i.hat_id, i.name, i.code, i.status, i.type, i.priority,
               ${DATE_COLUMNS_SQL}, i.mission_title,
               i.definition, i.mission_statement, i.mission_support_mode, i.mission_energy_profile,
               i.risk_level, i.estimated_weeks,
               i.budget_planned::text AS budget_planned,
               i.budget_external::text AS budget_external,
               i.budget_internal::text AS budget_internal,
               (
                 coalesce(i.kpi_json, '{}'::jsonb) <> '{}'::jsonb
                 OR coalesce(i.kpi_snapshot_json, '{}'::jsonb) <> '{}'::jsonb
               ) AS kpi_recorded,
               i.archived_at, i.created_at, i.updated_at,
               ${PERSON_LABEL_SQL} AS owner_label,
               nullif(btrim(coalesce(lead_agent.display_name, lead_agent.name, '')), '')
                 AS lead_agent_label
        FROM public.initiative i
        LEFT JOIN public.contact owner_person
          ON owner_person.id = i.owner_person_id AND owner_person.tenant_id = i.tenant_id
        LEFT JOIN public.agent lead_agent
          ON lead_agent.id = i.lead_agent_id AND lead_agent.tenant_id = i.tenant_id
        WHERE i.tenant_id = ${input.tenantId}::uuid
          AND i.id = ${input.initiativeId}::uuid
        ${archivedFilter}
        ${input.actorId ? sql`AND ${workspaceObjectAiVisibility('initiative', 'i', input.actorId)}` : sql``}
        LIMIT 1
      `.execute(trx)
      stageTimings.book_scan_ms = elapsedMs(scanStartedAt)

      const row = found.rows[0]
      if (!row) return { row: null, rollup: [] as InitiativeTaskRollupRow[], goals: [], deliverables: [], closedTasks: 0 }

      input.signal?.throwIfAborted()
      const rollupStartedAt = Date.now()
      // One statement, two numbers. A grouped count carries the by-status breakdown and the
      // FILTER carries the overdue count off the same scan, so the rollup costs one index range
      // over `idx_task_initiative` rather than two.
      const rollup = await sql<InitiativeTaskRollupRow>`
        SELECT t.status AS status,
               count(*)::bigint AS total,
               count(*) FILTER (
                 WHERE t.due_date IS NOT NULL AND t.due_date < now()
               )::bigint AS overdue
        FROM public.task t
        WHERE t.tenant_id = ${input.tenantId}::uuid
          AND t.initiative_id = ${input.initiativeId}::uuid
          AND t.deleted_at IS NULL
          AND ${taskOpenToAi('t')}
          AND t.status <> ALL(${textArray(['done', 'cancelled'])})
        GROUP BY t.status
      `.execute(trx)
      stageTimings.rollup_ms = elapsedMs(rollupStartedAt)

      input.signal?.throwIfAborted()
      const goals = await trx
        .selectFrom('initiative_goal as goal')
        .leftJoin('initiative_goal_current as current', 'current.goal_id', 'goal.id')
        .select([
          'goal.id', 'goal.title', 'goal.status', 'goal.priority', 'goal.start_date',
          'goal.end_date', 'goal.metric_id', 'goal.target_value',
          'current.current_value', 'current.updated_at as current_updated_at',
        ])
        .where('goal.tenant_id', '=', input.tenantId)
        .where('goal.initiative_id', '=', input.initiativeId)
        .where('goal.archived_at', 'is', null)
        .where('goal.status', '!=', 'archived')
        .orderBy('goal.created_at', 'desc')
        .orderBy('goal.id', 'asc')
        .execute()
      input.signal?.throwIfAborted()
      const deliverables = await trx
        .selectFrom('initiative_deliverable')
        .select(['id', 'title', 'description', 'status', 'due_date'])
        .where('tenant_id', '=', input.tenantId)
        .where('initiative_id', '=', input.initiativeId)
        .orderBy('sort_order', 'asc')
        .orderBy('id', 'asc')
        .execute()

      return { row, rollup: rollup.rows, goals, deliverables, closedTasks: await countTasksClosedToAi(trx, input.tenantId) }
    }, 'read committed')

    input.signal?.throwIfAborted()

    if (!executed.row) {
      return {
        schema: 'sara.read-gateway.initiative.detail.v1',
        executed_shape: 'initiative.detail',
        status: 'not_found',
        retrieval: { initiative_ref: initiativeRef, include_archived: includeArchived },
        initiatives: [],
        coverage: {
          returned_count: 0,
          requested_count: 1,
          has_more: false,
          // The lookup addressed one record by its own key. The population it scanned is complete;
          // it simply has one member and that member is absent.
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 0,
        },
        // One sentence for both causes on purpose. "Unknown" and "archived, and you did not ask for
        // archived work" must read identically, or the refusal becomes a way to enumerate what the
        // workspace archived.
        limitations: [
          `No initiative ${initiativeRef} is readable in this workspace. It does not exist, or it is archived and this read did not ask for archived initiatives.`,
        ],
        stage_timings: stageTimings,
      }
    }

    const row = executed.row
    const definition = input.actorId ? { text: row.definition, truncated: false }
      : truncate(row.definition, INITIATIVE_DEFINITION_CHARS)
    const missionStatement = input.actorId ? { text: row.mission_statement, truncated: false }
      : truncate(row.mission_statement, INITIATIVE_MISSION_STATEMENT_CHARS)
    const record: InitiativeDetailRecord = {
      ...previewOf(row),
      hat_id: row.hat_id,
      // The detail shape carries the title whole; only the overview budget cuts it.
      mission_title: row.mission_title?.trim() || null,
      definition: definition.text,
      definition_truncated: definition.truncated,
      mission_statement: missionStatement.text,
      mission_statement_truncated: missionStatement.truncated,
      mission_support_mode: row.mission_support_mode,
      mission_energy_profile: row.mission_energy_profile,
      risk_level: row.risk_level,
      estimated_weeks: row.estimated_weeks === null ? null : Number(row.estimated_weeks),
      budget_planned: row.budget_planned,
      budget_external: row.budget_external,
      budget_internal: row.budget_internal,
      kpi_recorded: row.kpi_recorded === true,
      task_rollup: rollupOf(executed.rollup),
      goals: executed.goals.map((goal) => ({
        id: goal.id, title: goal.title,
        status: goal.status, priority: goal.priority,
        start_date: goal.start_date, end_date: goal.end_date,
        metric_id: goal.metric_id, target_value: goal.target_value,
        current_value: goal.current_value === null ? null : {
          value: goal.current_value, updated_at: safeIso(goal.current_updated_at),
        },
      })),
      goals_coverage: { returned_count: executed.goals.length, has_more: false },
      deliverables: executed.deliverables.map((item) => ({
        id: item.id, title: item.title, description: item.description,
        status: item.status, due_date: item.due_date,
      })),
      deliverables_coverage: { returned_count: executed.deliverables.length, has_more: false },
      archived_at: safeIso(row.archived_at),
      created_at: safeIso(row.created_at),
      updated_at: safeIso(row.updated_at),
    }

    return {
      schema: 'sara.read-gateway.initiative.detail.v1',
      executed_shape: 'initiative.detail',
      status: 'success',
      retrieval: { initiative_ref: initiativeRef, include_archived: includeArchived },
      initiatives: [record],
      coverage: {
        returned_count: 1,
        requested_count: 1,
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: true,
        examined_count: 1,
      },
      limitations: [
        // Deliberately does NOT name a task filter. Doc 48 anchor 3 wants this line to point at
        // `task.open_enumeration(initiative_ref=…)`, and #698 landed the task domain WITHOUT that
        // amendment — its filters are project_ref and hat_ref only, and `project_ref` does not
        // reach these tasks because the live linkage is `task.initiative_id` (doc 48's doc-40
        // correction). Naming a filter the schema does not accept would be a promise this surface
        // cannot keep, which is the exact failure the facade exists to stop. The escalation is
        // stated as unavailable until the amendment lands, and then this line names it.
        `The task rollup is a true count of the open tasks linked to this initiative: open means any status except done and cancelled, and overdue means an open task whose due date has passed. It is a count, not a list, and no reviewed shape lists the tasks of one initiative yet — the task domain cannot currently be filtered by initiative, so do not substitute a task search by name for this count.`,
        ...tasksClosedToAiNote(executed.closedTasks),
        'Budgets are the figures recorded on the initiative at this moment. Nothing was summed, converted or compared against actual spend.',
        row.kpi_recorded
          ? 'KPI material is recorded on this initiative and was not read: this domain serves no KPI values and no time series.'
          : 'No KPI material is recorded on this initiative.',
        ...(input.actorId ? [] : [
          `The definition and mission statement are limited to ${INITIATIVE_DEFINITION_CHARS} and ${INITIATIVE_MISSION_STATEMENT_CHARS} characters in this summary.`,
        ]),
        'All non-archived goals and all deliverables were read with their complete titles and descriptions. Goal current values are recorded snapshots, not KPI analysis. Internal notes, success criteria, stakeholders and dependencies were not read.',
      ],
      stage_timings: stageTimings,
    }
  }

  /** Requested statuses, or the live-work default. Unknown values fail loudly rather than silently. */
  private resolveStatuses(requested: readonly string[] | undefined): readonly InitiativeStatus[] {
    if (!requested || requested.length === 0) return DEFAULT_INITIATIVE_STATUSES
    const unknown = requested.filter(
      (status) => !(INITIATIVE_STATUSES as readonly string[]).includes(status)
    )
    if (unknown.length > 0) {
      throw new Error(
        `initiative status must be one of: ${INITIATIVE_STATUSES.join(', ')}. Received: ${unknown.join(', ')}.`
      )
    }
    return [...new Set(requested as readonly InitiativeStatus[])]
  }

  /**
   * Statement budget for one initiative read transaction.
   *
   * `force_custom_plan` no longer rides in this head. Forcing it for the whole
   * transaction made every initiative read statement plan anew, and the keyset page is the shape
   * that benefits from reuse; it opts in with its `named_plan:initiative_overview_v1` marker (see
   * `NAMED_PLAN_SHAPES` in `config/tenant-context-pool.ts`), so PostgreSQL still replans whenever a
   * custom plan is the cheaper one. The timeout stays first on the transaction and comes from the
   * config accessor, never from a constant next to it.
   */
  private async applyReadTransactionSettings(trx: Transaction<Database>): Promise<void> {
    await sql`
      select
        set_config('statement_timeout', ${String(getWorkspaceBookReadStatementTimeoutMs())}, true)
    `.execute(trx)
  }
}
