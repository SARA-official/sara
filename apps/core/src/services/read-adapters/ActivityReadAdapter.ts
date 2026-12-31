import {
  ACTIVITY_DESTINATION_TYPES,
  DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE,
  isActivityDestinationType,
  type ActivityDestinationType,
} from '@sara/contracts'

import type { ActivityIntelligenceService } from '../ActivityIntelligenceService'
import type { TaskSupportService } from '../TaskSupportService'
import type { AnswerContract } from './answerability'
import {
  buildReadAdapterResult, decodeReadOffsetCursor, encodeReadOffsetCursor, readCursorBinding,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterResult,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const ACTIVITY_READ_DOMAIN = 'activity'

export type ActivityReadMode = 'recents' | 'daily_metrics' | 'object_behavior' | 'task_support'

export interface ActivityWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof ACTIVITY_READ_DOMAIN
  /** Authenticated active workspace scope; currently the tenant is the canonical workspace. */
  workspaceId: string
  readMode: ActivityReadMode
  name?: string
  cursor?: string
  /** Required for read_mode=object_behavior (`<object_type>:<uuid>`) and task_support (`task:<uuid>`). */
  recordRef?: string
  /** Daily metrics require both bounds. A title search filters the last opening of each object. */
  dateRange?: { from?: string; to?: string }
}

/**
 * `ActivityIntelligenceService`, as a port.
 *
 * Deliberately narrow: the adapter reads what the Activity Intelligence dashboard cards already
 * read (`getRecents`, `getDailyMetrics`, `getObjectBehavior`) and none of what recomputes them
 * (`recalculateDailyMetrics`, `recalculateObjectProfile`). A read surface that could trigger a
 * background recalculation would be a write hiding behind a read, and an object whose profile has
 * not been computed yet is a real, disclosable state rather than something this adapter may cause
 * to exist.
 */
export interface ActivityIntelligenceReadPort {
  searchRecents: ActivityIntelligenceService['searchRecents']
  getRecents(input: {
    tenantId: string
    workspaceId: string
    userId: string
    limit: number
  }): ReturnType<ActivityIntelligenceService['getRecents']>
  getDailyMetrics(
    tenantId: string,
    userId: string,
    from: Date,
    to: Date,
    workspaceId?: string
  ): ReturnType<ActivityIntelligenceService['getDailyMetrics']>
  getObjectBehavior(
    tenantId: string,
    objectType: string,
    objectId: string,
    userId: string,
    workspaceId?: string
  ): ReturnType<ActivityIntelligenceService['getObjectBehavior']>
}

/** `TaskSupportService`, as a port. Only the read; `updateTaskFrictionReason` and
 * `updateTaskSupportLevel` are writes and do not belong behind `workspace_read`. */
export interface TaskFrictionReadPort {
  getFrictionStateForTask(
    tenantId: string,
    taskId: string
  ): ReturnType<TaskSupportService['getFrictionStateForTask']>
}

// Exported so callers building a stub port (tests included) can type a fixture against the exact
// shape the real service returns, rather than a hand-authored subset that silently drifts from it.
export type ActivityRecentItem = Awaited<
  ReturnType<ActivityIntelligenceReadPort['getRecents']>
>[number]
export type ActivityDailyMetricsRow = Awaited<
  ReturnType<ActivityIntelligenceReadPort['getDailyMetrics']>
>[number]
export type ActivityObjectBehaviorRow = NonNullable<
  Awaited<ReturnType<ActivityIntelligenceReadPort['getObjectBehavior']>>
>
export type ActivityTaskFrictionState = NonNullable<
  Awaited<ReturnType<TaskFrictionReadPort['getFrictionStateForTask']>>
>

/**
 * Contracts this domain cannot serve, and the shape that discloses each refusal.
 *
 * Recorded counters, not material to interpret and not a relationship graph -- the same gap company
 * declares over its own recorded facts. No counting shape has been reviewed either: `daily_metrics`
 * and `object_behavior` already hand back counters for the window or object asked for, and summing
 * across days or objects is a different, unreviewed shape.
 */
const UNSERVED_SHAPES: Partial<Record<AnswerContract, string>> = {
  explain: 'activity.interpretive_unavailable',
  research: 'activity.interpretive_unavailable',
  relationship: 'activity.interpretive_unavailable',
  aggregate: 'activity.aggregate_unavailable',
}

const UNSERVED_LIMITATIONS: Readonly<Record<string, string>> = Object.freeze({
  'activity.interpretive_unavailable':
    "Activity reads carry no evidence semantics: recents, daily metrics, one object's behavior profile and one task's friction/support state are recorded counters, not material to interpret, and this domain records no relationships between objects. Route explanation, research and relationship questions to evidence research.",
  'activity.aggregate_unavailable':
    'No counting shape has been reviewed for activity data: daily_metrics and object_behavior already return the counters for the window or object asked for, but summing across days or objects is a different, unreviewed shape. Do not state a total computed here.',
})

/** Matches `ActivityIntelligenceService.getRecents`' own clamp: `Math.min(20, input.limit)`. */
const ACTIVITY_RECENTS_CEILING = 20

/**
 * `daily_metrics` reads `ActivityIntelligenceService.getDailyMetrics` unmodified, and that call has
 * no row limit of its own -- it returns every row the date_range predicate matches. This is the
 * bound this adapter puts in front of it, a business quarter, so a caller cannot turn one read into
 * an unbounded table scan; a wider range is refused rather than silently truncated.
 */
const ACTIVITY_DAILY_METRICS_MAX_RANGE_DAYS = 92
const ACTIVITY_DAILY_METRICS_MAX_COUNT = 100

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function authority(): ReadAdapterAuthority {
  return {
    entity: 'activity',
    source_of_truth: 'activity-intelligence-service',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

function invalid(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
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
 * A duration whose recorded-close coverage could not measure it arrives here as `null` --
 * `getDailyMetrics` and `getObjectBehavior` both overlay their duration fields from
 * `metadata.duration_coverage`, which keeps `null` for exactly that case.
 *
 * `Number(null)` is `0`, so serializing these fields through `Number()` restated "the system has
 * no measurement" as "the system measured zero" on the way out of this adapter -- the last place a
 * reader could still tell the two apart, and the reader here is an agent that will treat a zero as
 * a fact. `null` stays `null`; a measured `0` still serializes as `0`, because a measurement of
 * nothing is still a measurement.
 */
function measuredDurationMs(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const milliseconds = Number(value)
  return Number.isFinite(milliseconds) ? milliseconds : null
}

/**
 * `<object_type>:<uuid>` where `object_type` is one of `ACTIVITY_DESTINATION_TYPES` -- the same
 * literal strings `object_behavior_profile.object_type` and `user_object_engagement.object_type`
 * store, so this ref addresses exactly the row the profile query reads.
 */
export function parseActivityRecordRef(value: string): {
  objectType: ActivityDestinationType
  objectId: string
} {
  const trimmed = value.trim()
  const separator = trimmed.indexOf(':')
  const objectType = separator < 0 ? '' : trimmed.slice(0, separator)
  const objectId = (separator < 0 ? '' : trimmed.slice(separator + 1)).toLowerCase()
  if (!isActivityDestinationType(objectType)) {
    throw new Error(
      `record_ref must be <object_type>:<uuid> where object_type is one of ${ACTIVITY_DESTINATION_TYPES.join(', ')}.`
    )
  }
  if (!UUID_PATTERN.test(objectId)) {
    throw new Error('record_ref must end in a uuid.')
  }
  return { objectType, objectId }
}

function parseActivityTaskRecordRef(value: string): string {
  const parsed = parseActivityRecordRef(value)
  if (parsed.objectType !== 'task') {
    throw new Error(
      `record_ref must be task:<uuid> for read_mode=task_support, not ${parsed.objectType}:<uuid>.`
    )
  }
  return parsed.objectId
}

/**
 * Contract plus read mode to executed shape. Deterministic, and it never re-routes.
 */
export function selectActivityReadShape(input: {
  answerContract: AnswerContract
  readMode: ActivityReadMode
}): string {
  const unserved = UNSERVED_SHAPES[input.answerContract]
  if (unserved) return unserved
  return `activity.${input.readMode}`
}

/**
 * The chat-facing read into Activity Intelligence: recents, daily metrics, one object's behavior
 * profile, one task's friction/support state.
 *
 * No new query. Every record below comes from the same two service calls the Activity Intelligence
 * dashboard cards already call (`ActivityIntelligenceService`, `TaskSupportService`), so what SARA
 * says in chat about recent activity or where work is stuck cannot drift from what the dashboard
 * shows. The adapter selects a shape, validates what belongs to it, and packages the result; it
 * runs no query of its own and, critically, no recalculation -- a domain the model can read must
 * never write from inside a read.
 */
export class ActivityReadAdapter implements ReadAdapter<
  ActivityWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = ACTIVITY_READ_DOMAIN

  constructor(
    private readonly activity: ActivityIntelligenceReadPort,
    private readonly tasks: TaskFrictionReadPort,
    /** Of these tasks, the ones that are closed to AI. */
    private readonly closedTasks: (tenantId: string, taskIds: readonly string[]) => Promise<ReadonlySet<string>> = async () => new Set()
  ) {}

  async read(
    input: ActivityWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    this.validate(input)

    const shape = selectActivityReadShape({
      answerContract: input.answerContract,
      readMode: input.readMode,
    })
    if (shape in UNSERVED_LIMITATIONS) return this.unservedRead(input, shape)

    switch (input.readMode) {
      case 'recents':
        return input.name ? this.searchRecents(input, input.name) : this.recents(input)
      case 'daily_metrics':
        return this.dailyMetrics(input)
      case 'object_behavior':
        return this.objectBehavior(input)
      case 'task_support':
        return this.taskSupport(input)
    }
  }

  /**
   * Conditional requiredness, which a discriminated-union member cannot express.
   *
   * A field belonging to another read mode is refused by name rather than accepted and ignored.
   */
  private validate(input: ActivityWorkspaceReadInput): void {
    if ((input.name && input.readMode !== 'recents') || (input.cursor && !input.name))
      invalid('Search opened objects with read_mode="recents" and name, for example name="Meeting".')
    switch (input.readMode) {
      case 'recents':
        if (input.recordRef) {
          invalid('workspace_read activity read_mode=recents does not take record_ref.')
        }
        if (input.dateRange && !input.name) {
          invalid(
            'workspace_read activity read_mode=recents does not take date_range; it always reads the most recently opened objects.'
          )
        }
        break
      case 'daily_metrics': {
        if (input.recordRef) {
          invalid('workspace_read activity read_mode=daily_metrics does not take record_ref.')
        }
        if (!input.dateRange?.from || !input.dateRange?.to) {
          invalid(
            'workspace_read activity read_mode=daily_metrics requires date_range with both from and to.'
          )
        }
        const from = new Date(input.dateRange!.from!)
        const to = new Date(input.dateRange!.to!)
        if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) {
          invalid('workspace_read activity date_range.from and date_range.to must be valid dates.')
        }
        if (from.getTime() > to.getTime()) {
          invalid('workspace_read activity date_range.from must not be after date_range.to.')
        }
        const spanDays = (to.getTime() - from.getTime()) / 86_400_000
        if (spanDays > ACTIVITY_DAILY_METRICS_MAX_RANGE_DAYS) {
          invalid(
            `workspace_read activity date_range spans ${Math.ceil(spanDays)} days; read_mode=daily_metrics serves at most ${ACTIVITY_DAILY_METRICS_MAX_RANGE_DAYS} days in one read. Narrow date_range.`
          )
        }
        break
      }
      case 'object_behavior':
        if (!input.recordRef) {
          invalid(
            'workspace_read activity read_mode=object_behavior requires record_ref (<object_type>:<uuid>).'
          )
        }
        if (input.dateRange) {
          invalid('workspace_read activity read_mode=object_behavior does not take date_range.')
        }
        break
      case 'task_support':
        if (!input.recordRef) {
          invalid(
            'workspace_read activity read_mode=task_support requires record_ref (task:<uuid>).'
          )
        }
        if (input.dateRange) {
          invalid('workspace_read activity read_mode=task_support does not take date_range.')
        }
        break
      default:
        invalid(
          "workspace_read activity read_mode must be one of 'recents', 'daily_metrics', 'object_behavior', 'task_support'."
        )
    }
  }

  /** One indexed statement for the page and its exact counts, including searches with no hits. */
  private async searchRecents(input: ActivityWorkspaceReadInput, name: string) {
    const claims = {
      scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'activity' as const,
      shape: 'activity.recents', binding: readCursorBinding([input.workspaceId, name, input.dateRange, input.count]),
    }
    const offset = input.cursor
      ? decodeReadOffsetCursor({ ...claims, token: input.cursor, field: 'continuation_token' }).offset : 0
    input.signal?.throwIfAborted()
    const { items, examined, withheld, matches, shown, remaining, nextOffset } = await this.activity.searchRecents({
      tenantId: input.tenantId, workspaceId: input.workspaceId, userId: input.userId,
      name, from: input.dateRange?.from, to: input.dateRange?.to, offset, limit: input.count,
    })
    input.signal?.throwIfAborted()
    const exhausted = nextOffset === null
    const result = this.envelope({
      input, executedShape: claims.shape, records: items.map(item => this.recentRecord(item)),
      sourceRefs: items.map(item => `${item.object_type}:${item.object_id}`),
      coverage: { returnedCount: items.length, examinedCount: examined, hasMore: !exhausted,
        predicateExhausted: exhausted, negativeClaimsAllowed: exhausted && !withheld && !shown },
      continuation: { supported: true, token: nextOffset === null ? null
        : encodeReadOffsetCursor({ ...claims, position: { offset: nextOffset, character: 0 } }) },
      limitations: [`${matches} of ${examined} readable opened objects matched by current title, ordered by last opening.`,
        ...(remaining ? [`${remaining} more matches, continue with page "next".`] : []),
        ...(withheld ? [`${withheld} opened ${withheld === 1 ? 'task was' : 'tasks were'} closed to AI and excluded before title matching.`] : [])],
    })
    Object.assign(result.meta.coverage, { total_count: matches, shown_before: shown, omitted_count: remaining })
    return result
  }

  /**
   * The most recently opened objects for the CALLING user only.
   *
   * `ActivityIntelligenceService.getRecents` takes one user id and this adapter passes the
   * authenticated caller's, never a selector for somebody else: the underlying route accepts no
   * such selector today, and adding cross-user name resolution here would be new capability, not
   * exposure of what already exists. "What has this person been working on" is answered for the
   * user asking.
   *
   * The ceiling equals the count cap (both 20), so this read cannot run a true `count + 1` probe
   * once the caller asks for the ceiling itself -- the same situation `CompanyReadGatewayService`
   * names explicitly when its scan ceiling and count cap coincide. Below the ceiling, the probe
   * runs: one extra item is requested from the service and, if it comes back, sliced off and used
   * only to prove more exists.
   */
  private async recents(
    input: ActivityWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const requestedCount = Math.min(
      Math.max(Math.trunc(input.count) || 1, 1),
      ACTIVITY_RECENTS_CEILING
    )
    const probeLimit = Math.min(requestedCount + 1, ACTIVITY_RECENTS_CEILING)
    const items = await this.activity.getRecents({
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      userId: input.userId,
      limit: probeLimit,
    })
    const closed = await this.closedTasks(input.tenantId, items.filter(item => item.object_type === 'task').map(item => item.object_id))
    const withheld = items.slice(0, requestedCount).filter(item => closed.has(item.object_id)).length
    const probedBeyondRequest = items.length > requestedCount
    const saturatedAtCeiling =
      !probedBeyondRequest &&
      probeLimit === requestedCount &&
      items.length === ACTIVITY_RECENTS_CEILING
    const hasMore = probedBeyondRequest || saturatedAtCeiling
    const page = items.slice(0, requestedCount).filter(item => !closed.has(item.object_id))
    const predicateExhausted = !hasMore

    return this.envelope({
      input,
      executedShape: 'activity.recents',
      records: page.map((item) => this.recentRecord(item)),
      sourceRefs: page.map((item) => `${item.object_type}:${item.object_id}`),
      coverage: {
        returnedCount: page.length,
        hasMore,
        predicateExhausted,
        negativeClaimsAllowed: predicateExhausted,
        examinedCount: items.length,
      },
      limitations: [
        ...(withheld ? [`${withheld} of the last opened objects ${withheld === 1 ? 'is a task' : 'are tasks'} closed to AI and not listed. Tell the user this number.`] : []),
        ...(saturatedAtCeiling
          ? [
              `This read cannot tell whether further activity exists beyond the ${ACTIVITY_RECENTS_CEILING} most recently opened objects the underlying service serves; that is also the highest count this read_mode serves, so there is no narrower window to read the rest from.`,
            ]
          : []),
        'Recency is based on when the user last opened an object, recorded per object; it is not a full activity log and does not include objects that changed without being opened.',
      ],
    })
  }

  private recentRecord(item: ActivityRecentItem): Record<string, unknown> {
    return {
      ref: `${item.object_type}:${item.object_id}`,
      object_type: item.object_type,
      title: item.title,
      href: item.href,
      last_opened_at: item.last_opened_at,
    }
  }

  /**
   * Per-day activity counters for the CALLING user over an explicit date_range.
   *
   * `getDailyMetrics` fetches its own complete population for the predicate it is given -- every
   * `daily_user_metrics` row inside [from, to] -- with no row limit, so `predicate_exhausted` is
   * unconditionally true here: the window this read scanned is exactly the date range the caller
   * named, and it was read whole. `count` still bounds what is RETURNED, because the result contract
   * is not the date range's business.
   */
  private async dailyMetrics(
    input: ActivityWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const from = new Date(input.dateRange!.from!)
    const to = new Date(input.dateRange!.to!)
    const rows = await this.activity.getDailyMetrics(
      input.tenantId,
      input.userId,
      from,
      to,
      input.workspaceId
    )
    const requestedCount = Math.min(
      Math.max(Math.trunc(input.count) || 1, 1),
      ACTIVITY_DAILY_METRICS_MAX_COUNT
    )
    const page = rows.slice(0, requestedCount)
    const hasMore = rows.length > page.length

    return this.envelope({
      input,
      executedShape: 'activity.daily_metrics',
      records: page.map((row) => this.dailyMetricsRecord(row)),
      sourceRefs: page.map((row) => `daily_user_metrics:${input.userId}:${row.metric_date}`),
      coverage: {
        returnedCount: page.length,
        hasMore,
        predicateExhausted: true,
        negativeClaimsAllowed: true,
        examinedCount: rows.length,
      },
      limitations: [
        ...(hasMore
          ? [
              `${rows.length} days of metrics matched this date_range; the ${page.length} most recent are returned. Raise count to ${Math.min(rows.length, ACTIVITY_DAILY_METRICS_MAX_COUNT)} to read the rest in one call, or narrow date_range.`,
            ]
          : []),
        'A day with no row here was not measured, not a day with zero activity; only days SARA has calculated appear.',
        'total_active_ms and total_idle_ms are null when the recorded-close coverage could not measure them; null is the absence of a measurement, and 0 is a measurement whose value is zero. Do not read a null as zero.',
        'The numeric backlog columns are retained for wire compatibility but are not materialized historical backlog facts; historical_backlog reports them as unavailable.',
      ],
    })
  }

  private dailyMetricsRecord(row: ActivityDailyMetricsRow): Record<string, unknown> {
    return {
      metric_date: row.metric_date,
      timezone: row.timezone,
      first_active_at: safeIso(row.first_active_at),
      last_active_at: safeIso(row.last_active_at),
      session_count: row.session_count,
      total_duration_ms: Number(row.total_duration_ms),
      total_active_ms: measuredDurationMs(row.total_active_ms),
      total_idle_ms: measuredDurationMs(row.total_idle_ms),
      surfaces_opened_count: row.surfaces_opened_count,
      unique_surfaces_count: row.unique_surfaces_count,
      unique_objects_touched_count: row.unique_objects_touched_count,
      todo_captured_count: row.todo_captured_count,
      todo_converted_count: row.todo_converted_count,
      todo_ignored_count: row.todo_ignored_count,
      task_created_count: row.task_created_count,
      task_started_count: row.task_started_count,
      task_completed_count: row.task_completed_count,
      task_postponed_count: row.task_postponed_count,
      task_blocked_count: row.task_blocked_count,
      task_unblocked_count: row.task_unblocked_count,
      task_reopened_count: row.task_reopened_count,
      sprint_started_count: row.sprint_started_count,
      sprint_completed_count: row.sprint_completed_count,
      sprint_abandoned_count: row.sprint_abandoned_count,
      sprint_total_planned_minutes: row.sprint_total_planned_minutes,
      sprint_total_actual_ms: Number(row.sprint_total_actual_ms),
      sara_suggestion_generated_count: row.sara_suggestion_generated_count,
      sara_suggestion_accepted_count: row.sara_suggestion_accepted_count,
      sara_suggestion_rejected_count: row.sara_suggestion_rejected_count,
      sara_suggestion_ignored_count: row.sara_suggestion_ignored_count,
      permission_requested_count: row.permission_requested_count,
      permission_approved_count: row.permission_approved_count,
      permission_denied_count: row.permission_denied_count,
      tool_execution_started_count: row.tool_execution_started_count,
      tool_execution_completed_count: row.tool_execution_completed_count,
      tool_execution_failed_count: row.tool_execution_failed_count,
      open_task_count: row.open_task_count,
      overdue_task_count: row.overdue_task_count,
      blocked_task_count: row.blocked_task_count,
      stale_task_count: row.stale_task_count,
      historical_backlog: DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE,
    }
  }

  /**
   * One object's computed behavior profile: view/edit counters, friction and the recommended
   * support level -- exactly what `object-behavior` serves the dashboard card.
   *
   * The canonical service returns null when its destination resolver denies access, and undefined
   * when an accessible destination has no projection row. Keep that visibility distinction here;
   * recalculating a profile would be a write behind a read.
   */
  private async objectBehavior(
    input: ActivityWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let parsed: { objectType: ActivityDestinationType; objectId: string }
    try {
      parsed = parseActivityRecordRef(input.recordRef!)
    } catch (error) {
      invalid(
        `workspace_read activity read_mode=object_behavior: ${error instanceof Error ? error.message : 'record_ref is not a usable activity reference.'}`
      )
    }
    const ref = `${parsed.objectType}:${parsed.objectId}`
    const closed = parsed.objectType === 'task' && (await this.closedTasks(input.tenantId, [parsed.objectId])).size > 0
    const profile = closed ? null : await this.activity.getObjectBehavior(
      input.tenantId,
      parsed.objectType,
      parsed.objectId,
      input.userId,
      input.workspaceId
    )

    if (profile === null) {
      throw new ReadAdapterRequestError(
        'not_found',
        'Activity behavior details are unavailable for this request.'
      )
    }

    if (profile === undefined) {
      return this.envelope({
        input,
        executedShape: 'activity.object_behavior',
        records: [],
        sourceRefs: [ref],
        coverage: {
          returnedCount: 0,
          hasMore: false,
          predicateExhausted: true,
          negativeClaimsAllowed: true,
          examinedCount: 0,
        },
        limitations: [
          `No computed activity behavior profile is available for ${ref}. This says nothing about whether the object has activity.`,
        ],
      })
    }

    return this.envelope({
      input,
      executedShape: 'activity.object_behavior',
      records: [this.objectBehaviorRecord(ref, profile)],
      sourceRefs: [ref],
      coverage: {
        returnedCount: 1,
        hasMore: false,
        predicateExhausted: true,
        negativeClaimsAllowed: true,
        examinedCount: 1,
      },
      limitations: [
        'Behavior counters are computed from recorded activity events as of calculated_at; they do not update between recomputations.',
        'total_active_duration_ms and total_idle_duration_ms are null when the recorded-close coverage could not measure them; null is the absence of a measurement, and 0 is a measurement whose value is zero. Do not read a null as zero.',
      ],
    })
  }

  private objectBehaviorRecord(
    ref: string,
    profile: ActivityObjectBehaviorRow
  ): Record<string, unknown> {
    return {
      ref,
      object_type: profile.object_type,
      object_title: profile.object_title,
      parent_object_type: profile.parent_object_type,
      parent_object_id: profile.parent_object_id,
      first_seen_at: safeIso(profile.first_seen_at),
      last_touched_at: safeIso(profile.last_touched_at),
      last_state_change_at: safeIso(profile.last_state_change_at),
      open_count: profile.open_count,
      view_count: profile.view_count,
      update_count: profile.update_count,
      total_view_duration_ms: Number(profile.total_view_duration_ms),
      total_active_duration_ms: measuredDurationMs(profile.total_active_duration_ms),
      total_idle_duration_ms: measuredDurationMs(profile.total_idle_duration_ms),
      completed_count: profile.completed_count,
      postponed_count: profile.postponed_count,
      blocked_count: profile.blocked_count,
      unblocked_count: profile.unblocked_count,
      reopened_count: profile.reopened_count,
      sprint_started_count: profile.sprint_started_count,
      sprint_completed_count: profile.sprint_completed_count,
      sprint_abandoned_count: profile.sprint_abandoned_count,
      sara_suggestion_count: profile.sara_suggestion_count,
      sara_suggestion_accepted_count: profile.sara_suggestion_accepted_count,
      sara_suggestion_rejected_count: profile.sara_suggestion_rejected_count,
      current_status: profile.current_status,
      current_priority: profile.current_priority,
      current_category: profile.current_category,
      known_friction_reason: profile.known_friction_reason,
      recommended_support_level: profile.recommended_support_level,
      recommended_next_action: profile.recommended_next_action,
      current_score_summary: profile.current_score_summary,
      calculated_at: safeIso(profile.calculated_at),
    }
  }

  /**
   * One task's friction/support state -- what `/tasks/:taskId/support` serves the dashboard.
   *
   * Unlike `object_behavior`, a missing row here means the task itself does not exist in this
   * tenant (`TaskSupportService.getFrictionStateForTask` reads the `task` table directly, not a
   * derived projection that can simply not have run yet), so this is the same `not_found` refusal
   * `CompanyReadAdapter.detail` gives a reference that names nothing.
   */
  private async taskSupport(
    input: ActivityWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let taskId: string
    try {
      taskId = parseActivityTaskRecordRef(input.recordRef!)
    } catch (error) {
      invalid(
        `workspace_read activity read_mode=task_support: ${error instanceof Error ? error.message : 'record_ref is not a usable task reference.'}`
      )
    }
    const ref = `task:${taskId}`
    const state = (await this.closedTasks(input.tenantId, [taskId])).size ? undefined : await this.tasks.getFrictionStateForTask(input.tenantId, taskId)
    if (!state) {
      throw new ReadAdapterRequestError('not_found', `No task ${ref} exists in this workspace.`)
    }

    return this.envelope({
      input,
      executedShape: 'activity.task_support',
      records: [this.taskSupportRecord(ref, state)],
      sourceRefs: [ref],
      coverage: {
        returnedCount: 1,
        hasMore: false,
        predicateExhausted: true,
        negativeClaimsAllowed: true,
        examinedCount: 1,
      },
      limitations: [
        'support_options is a ranked suggestion list computed from friction_reason and support_level, not a record of support actually offered or accepted.',
      ],
    })
  }

  private taskSupportRecord(
    ref: string,
    state: ActivityTaskFrictionState
  ): Record<string, unknown> {
    return {
      ref,
      title: state.title,
      status: state.status,
      priority: state.priority,
      energy_required: state.energy_required,
      cognitive_load: state.cognitive_load,
      emotional_friction: state.emotional_friction,
      support_level: state.support_level,
      support_source: state.support_source,
      friction_reason: state.friction_reason,
      friction_source: state.friction_source,
      friction_reason_details: state.friction_reason_details,
      blocked_reason: state.blocked_reason,
      blocked_by_text: state.blocked_by_text,
      waiting_for_object_type: state.waiting_for_object_type,
      waiting_for_object_id: state.waiting_for_object_id,
      waiting_for_person_name: state.waiting_for_person_name,
      waiting_since: safeIso(state.waiting_since),
      follow_up_at: safeIso(state.follow_up_at),
      definition_of_done: state.definition_of_done,
      next_action: state.next_action,
      last_friction_check_at: safeIso(state.last_friction_check_at),
      last_support_offered_at: safeIso(state.last_support_offered_at),
      last_support_accepted_at: safeIso(state.last_support_accepted_at),
      last_support_rejected_at: safeIso(state.last_support_rejected_at),
      support_options: state.support_options,
    }
  }

  /** A read that ran nothing, because no reviewed shape can serve the contract. */
  private unservedRead(
    input: ActivityWorkspaceReadInput,
    executedShape: string
  ): ReadAdapterResult<Record<string, unknown>> {
    return this.envelope({
      input,
      executedShape,
      records: [],
      sourceRefs: [],
      coverage: {
        returnedCount: 0,
        hasMore: false,
        predicateExhausted: false,
        negativeClaimsAllowed: false,
        examinedCount: 0,
      },
      limitations: [UNSERVED_LIMITATIONS[executedShape]!],
    })
  }

  private envelope(args: {
    input: ActivityWorkspaceReadInput
    executedShape: string
    records: Array<Record<string, unknown>>
    sourceRefs: string[]
    coverage: {
      returnedCount: number
      hasMore: boolean
      predicateExhausted: boolean
      negativeClaimsAllowed: boolean
      examinedCount: number
    }
    limitations: string[]
    continuation?: { supported: boolean; token: string | null }
  }): ReadAdapterResult<Record<string, unknown>> {
    return buildReadAdapterResult({
      records: args.records,
      sourceRefs: args.sourceRefs,
      examinedCount: args.coverage.examinedCount,
      hasMore: args.coverage.hasMore,
      predicateExhausted: args.coverage.predicateExhausted,
      negativeClaimsAllowed: args.coverage.negativeClaimsAllowed,
      limitations: args.limitations,
      authority: authority(),
      queryShape: args.executedShape,
      answerContract: args.input.answerContract,
      // Activity addresses no ambiguous identity: recents/daily_metrics are always the caller's
      // own, and object_behavior/task_support address one record by its own stable reference.
      resolution: null,
      continuation: args.continuation ?? { supported: false, token: null },
    })
  }
}
