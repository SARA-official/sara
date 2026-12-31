import { isTestMarker, collapseTests } from '../lagebild/semantics'
import { assistantReadDisplayLabels } from '../../coreengine/presenter/sanitizeAssistantOutput'
import { TASK_OPEN_STATUSES, type TaskPriority, type TaskStatus } from '../../config/workspaceTaskReadLimits'
import {
  buildReadAdapterResult,
  type ServerReadPage, type ServerReadCheckpoint,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterMeta,
  type ReadAdapterResolution,
  type ReadAdapterResult,
  type ReadAdapterStageTimings,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const TASK_READ_DOMAIN = 'task'

/**
 * The four reviewed task shapes.
 *
 * The mode is declared by the caller rather than inferred from the question, for the same reason
 * the calendar mode is: a shape chosen for the model is a shape the model cannot reason about, and
 * "was ist heute fällig" and "welche Tasks sind offen" are different reads with different coverage
 * stories that no amount of text inspection separates reliably.
 *
 * `detail` rather than `direct_lookup`, because `read_mode` is shared across domains and `detail`
 * is already the cross-domain word for "one record by record_ref". The executed shape it reports is
 * still `task.direct_lookup`, which is what design doc 40 named it and what the answerability rule
 * is keyed on.
 */
export type TaskReadMode = 'due_scan' | 'open_enumeration' | 'recent_activity' | 'detail'

/**
 * Which side of now a due scan walks.
 *
 * `overdue` orders DESC so the first row is the most recently missed; `upcoming` orders ASC so the
 * first row is the next one due. Both are the extremum of the filtered population, which is what
 * makes the shape authoritative for a fact. `window` accepts either or both bounds and defaults to ASC.
 */
export type TaskDueDirection = 'overdue' | 'upcoming' | 'window'

export interface TaskDueRange {
  direction: TaskDueDirection
  /** At least one bound for a window. */
  from?: string
  to?: string
  from_exclusive?: true
  to_exclusive?: true
  descending?: true
}

/**
 * Who the question is about, in the three forms the design accepts.
 *
 * Exactly one of them per selector. `me` is the requesting user; `ref` is an identity that was
 * already established; `name` is a name as the user said it, resolved against the person book by
 * whole-word equality before anything is read. There is no fourth form, and in particular no
 * free-text fallback: a name that does not resolve is reported, never approximated.
 */
export interface TaskAssigneeSelector {
  me?: boolean
  /** `user_profile:<uuid>`, `person:<uuid>` or `agent:<uuid>`. */
  ref?: string
  name?: string
}

/**
 * The task filters the reader actually honours, named one by one.
 *
 * Named rather than an untyped record for the reason the calendar filters were: a model inventing a
 * key must get a schema error, not a successful call that ignored it.
 */
export interface TaskReadFilters {
  title?: string
  category?: 'dev'
  /** Explicit literal topic, never inferred from the question. Applied before counts/paging. */
  query?: string
  /**
   * Status subset. Defaults to the OPEN set on every shape except `direct_lookup`; asking for a
   * closed status is legitimate verify territory and is honoured verbatim when asked for.
   */
  status?: TaskStatus[]
  priority?: TaskPriority[]
  /** `project:<uuid>`, `hat:<uuid>`, `company:<uuid>`. */
  project_ref?: string
  hat_ref?: string
  company_ref?: string
  /** `blocked_reason IS NOT NULL`. */
  blocked_only?: boolean
  /** `waiting_for_object_id IS NOT NULL OR waiting_for_person_name IS NOT NULL`. */
  waiting_only?: boolean
}

export interface TaskWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof TASK_READ_DOMAIN
  readMode: TaskReadMode
  createdOrder?: 'asc' | 'desc'
  /** Required for readMode=due_scan. */
  dueRange?: TaskDueRange
  /** Required for readMode=detail: `task:<uuid>`. */
  recordRef?: string
  assignee?: TaskAssigneeSelector
  filters?: TaskReadFilters
  /** Opaque keyset continuation for the selected list shape. */
  cursor?: string
  /** Internal mechanical change window; never inferred from a model's question. */
  changedRange?: { from: string; to: string }
  /** Server only, with changedRange: also the proposals that wait in the inbox of a project, marked as in_inbox. */
  proposals?: true
  /** Internal: tasks that contain at least one of these literals. Each record then carries the text it was found in. */
  anyOf?: readonly string[]
  /** Internal: an open enumeration also returns closed tasks that changed after this moment, behind all open ones. */
  closedSince?: string
  /** Internal source proof uses the same reader with fresh NoAI admission. */
  sourceDisclosure?: true
  /** SDK collection input keeps marked rows and applies actor visibility before counts and paging. */
  sdkCollectionRead?: true
}

/** Per-selector assignee evidence. Nothing here is inferred; every count is what was read. */
export interface TaskAssigneeResolution extends ReadAdapterResolution {
  input_kind: 'me' | 'ref' | 'name'
  method: 'requesting_user' | 'verbatim_ref' | 'person_book'
  /** Display-name records for an ambiguous match, so the caller can offer a choice, never a pick. */
  alternatives: Array<{ ref: string; display_name: string }>
  /** The three id sets the assignee predicate is built from. Empty sets contribute no predicate. */
  user_profile_ids: string[]
  person_ids: string[]
  agent_ids: string[]
}

/** `new_proposals` of the `proposals` were also created in that time. */
export type TaskChangesNotListed = { proposals: number; new_proposals: number; development_commitments: number }

export interface TaskCanonicalReadResult {
  server_checkpoint?: ServerReadCheckpoint | null
  /** Exact urgent/high/total populations for the requested open-enumeration scope, before paging. */
  collapsed_test_count?: number
  urgent_count?: number
  high_count?: number
  total_count?: number
  /** With changedRange on the first page: what changed in that time and is not among the records. */
  not_listed?: TaskChangesNotListed
  records: Array<Record<string, unknown>>
  source_refs: string[]
  /** Rows the shape looked at, which for a capped scan is not the size of the population. */
  examined_count: number
  returned_count: number
  has_more: boolean
  predicate_exhausted: boolean
  negative_claims_allowed: boolean
  /** Absent when the read resolved no identity, which is not the same as resolving none. */
  resolution: TaskAssigneeResolution | null
  /** What the shaping and the predicate took away, stated by the code that took it away. */
  limitations: string[]
  continuation: ReadAdapterMeta['continuation']
  /** Absent for a shape that reports no stages, which is not the same as a shape that was fast. */
  stage_timings?: ReadAdapterStageTimings
}

/**
 * The canonical task reader, as a port.
 *
 * `CanonicalTaskReadGateway` satisfies this structurally. The adapter selects a shape and packages
 * the result; it runs no query of its own and owns no retrieval logic.
 */
export interface TaskCanonicalReadGateway {
  dueScan(input: TaskWorkspaceReadInput): Promise<TaskCanonicalReadResult>
  openEnumeration(input: TaskWorkspaceReadInput): Promise<TaskCanonicalReadResult>
  recentActivity(input: TaskWorkspaceReadInput, serverPage?: ServerReadPage): Promise<TaskCanonicalReadResult>
  directLookup(input: TaskWorkspaceReadInput): Promise<TaskCanonicalReadResult>
}

function authority(): ReadAdapterAuthority {
  return {
    entity: 'task',
    source_of_truth: 'canonical-task-read-gateway',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

function invalid(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
}

/**
 * Mode to the executed shape name the answerability rule is keyed on.
 *
 * A map rather than a template, because `detail` and `task.direct_lookup` are deliberately spelled
 * differently: the mode word is shared across domains, the shape name is the design's own.
 */
const TASK_EXECUTED_SHAPES: Readonly<Record<TaskReadMode, string>> = Object.freeze({
  due_scan: 'task.due_scan',
  open_enumeration: 'task.open_enumeration',
  recent_activity: 'task.recent_activity',
  detail: 'task.direct_lookup',
})

export function taskExecutedShapeFor(mode: TaskReadMode): string {
  return TASK_EXECUTED_SHAPES[mode]
}

/** A search or the tasks of one object. Its first page is no overview of the open work, so the rest belongs to the answer. */
export const narrowedTaskRead = (filters?: TaskReadFilters): boolean => Boolean(filters && (filters.query !== undefined || filters.title !== undefined ||
  filters.project_ref || filters.hat_ref || filters.company_ref || filters.blocked_only || filters.waiting_only))

/**
 * Task-specific validation and shape selection over the one canonical task reader.
 *
 * Conditional requiredness cannot be expressed inside a discriminated-union member, so it is
 * enforced here and names the exact field. Still a hard failure, never a silent default: a due scan
 * that quietly became an enumeration because `due_range` was missing would answer a different
 * question than the one asked, with an authoritative verdict on it.
 *
 * The adapter does not compute the tri-state; it reports what it ran and what it covered and the
 * shared rule decides.
 */
export class TaskReadAdapter implements ReadAdapter<
  TaskWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = TASK_READ_DOMAIN

  constructor(private readonly gateway: TaskCanonicalReadGateway) {}

  async read(input: TaskWorkspaceReadInput, serverPage?: ServerReadPage): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (input.changedRange && input.readMode !== 'recent_activity')
      throw new ReadAdapterRequestError('invalid_request', 'Task changedRange requires recent_activity.')
    if (serverPage && (input.cursor || input.readMode !== 'recent_activity')) invalid('Server task continuation requires recent_activity without a public token.')
    if (input.createdOrder && input.readMode !== 'open_enumeration' && input.readMode !== 'due_scan')
      invalid('Order a task list by creation time with read_mode=open_enumeration and created_order="desc".')
    let result: TaskCanonicalReadResult


    switch (input.readMode) {
      case 'due_scan':
        if (!input.dueRange) {
          invalid(
            'workspace_read task read_mode=due_scan requires due_range.direction. For open work without a due dimension, use read_mode=open_enumeration.'
          )
        }
        if (input.dueRange.direction === 'window' && (!input.dueRange.from && !input.dueRange.to)) {
          invalid(
            'workspace_read task due_range.direction=window requires due_range.from, due_range.to or both.'
          )
        }
        result = await this.gateway.dueScan(input)
        break
      case 'open_enumeration':
        result = await this.gateway.openEnumeration(input)
        break
      case 'recent_activity':
        result = await this.gateway.recentActivity(input, serverPage)
        break
      case 'detail':
        if (!input.recordRef) {
          invalid('workspace_read task read_mode=detail requires record_ref: task:<uuid>.')
        }
        result = await this.gateway.directLookup(input)
        break
      default:
        invalid(
          "workspace_read task read_mode must be 'due_scan', 'open_enumeration', 'recent_activity', or 'detail'."
        )
    }

    const taskAnswerContract = [
      'TASK-only answer source: task reads cover task questions, including undated tasks via open_enumeration. For task-only questions: Do not read CALENDAR unless the user explicitly asks about calendar events too. This task scope does not establish the complete open-work picture across a person/project/company: for that broader request also read relevant unanswered mail/reply evidence, calendar and CRM through their existing authorized readers, or disclose the unread domain.',
      input.assignee
        ? 'This result has an explicit assignee restriction and excludes other visible unassigned work. For "bei mir" or "meine offenen Aufgaben", read open_enumeration without assignee; retain this restriction only when the user explicitly asked for assignments to this person ("mir zugewiesen").'
        : 'Scope: all visible workspace tasks matching the stated filters, including own and unassigned work; "bei mir" does not mean assignee=me.',
      ...(input.createdOrder
        ? [`Tasks are in creation order, ${input.createdOrder === 'desc' ? 'newest' : 'oldest'} first, with unknown creation times last.`]
        : input.readMode === 'open_enumeration'
        ? [
            'For open/urgent/important task questions, omit task_filters.priority entirely: ranking already puts urgent first. A priority-filtered read cannot establish the whole open-work picture.',
            ...(input.filters?.priority?.length
              ? ['This result is priority-filtered. Read open_enumeration again without a priority filter for an open/urgent/important task question; these totals cover only the filter.']
              : []),
            'TASK answer order: present tasks in exactly the returned order (urgent, high, medium, low). Preserve stored priorities; do not reclassify them from their titles. List ALL urgent tasks, then the high tasks: either all high tasks or explicitly "the first k of m high tasks". For a task-only priority overview, when coverage.priority_overview_complete is true, this ONE page answers an open/urgent/important question completely with all urgent tasks and the first high tasks; disclose the high selection as "the first k of m high tasks". For that task-only overview, further pages ONLY when the user explicitly asks for more/all tasks ("zeig alle"). A broader person/project/company/topic open-work inventory must follow the existing task cursor until its requested scope is covered; priority_overview_complete does not complete that inventory or replace mail, calendar or CRM reads.',
            `Exact task totals in this scope: urgent ${result.urgent_count ?? 'unknown'}, high ${result.high_count ?? 'unknown'}, total ${result.total_count ?? 'unknown'}. State all three counts in the answer; a selection must state its total too. Unknown counts are not established; disclose the gap, never invent a count.`,
          ]
        : [
            'For open/urgent work use TASK open_enumeration, not a due-date scan: it includes undated tasks, ranks urgent first and supplies exact urgent/high/total counts; omit task_filters.priority for open/urgent/important questions.',
          ]),
    ]

    // Explicit searches retain their test records; ordinary lists disclose exclusions separately.
    const records = result.records.map(record => {
      const labels = assistantReadDisplayLabels(record.status, record.priority)
      const labelled = labels && !Object.hasOwn(record, 'display_labels') ? { ...record, display_labels: labels } : record
      return isTestMarker(record.title) && record.is_test !== true ? { ...labelled, is_test: true } : labelled
    })
    const testGroup = collapseTests(records)
    const read = buildReadAdapterResult({
      records,
      sourceRefs: result.source_refs,
      examinedCount: result.examined_count,
      hasMore: result.has_more,
      predicateExhausted: result.predicate_exhausted,
      negativeClaimsAllowed: input.filters?.query ? false : result.negative_claims_allowed,
      limitations: [...taskAnswerContract,
        ...(input.readMode === 'detail' ? [] : [input.filters?.category === 'dev'
          ? 'Development commitments only.'
          : 'Development commitments are separate. Read them with task_filters.category=dev.']),
        ...(input.filters?.query ? ['The explicit topic query matches literal task title/description and stored Board/project/initiative/company names before counts and paging. Counts cover that exact predicate, not every semantic association. A missing literal match does not establish topic absence.'] : []),
        'Task dates alone never establish completion: use persisted status and explicit completion evidence. An unresolved past-due task is overdue; do not silently change it to done or describe its past deadline as an upcoming event.',
        ...(testGroup.collapsed_test_count ? [
          `Testdaten on this returned page: ${testGroup.collapsed_test_count}; other returned tasks: ${testGroup.items.length}. All original records and source references remain present in order; show is_test=true records in a separate disclosed Testdaten group, not as regular owner work. When reporting a count that excludes these test tasks, state the excluded test-task count in the SAME sentence, in the answer language (for example, ${testGroup.items.length} tasks excluding ${testGroup.collapsed_test_count} test tasks on this page). Never present the non-test count as the entire workspace count or count tests as real owner work. These are page counts only. Existing urgent/high/total counts include both groups; unseen pages have not been classified. Continue the unchanged cursor when the requested scope needs them.`,
        ] : []),
        'For German prose use each record\'s display_labels.de.status and display_labels.de.priority. The original status/priority values remain exact machine selectors, not display wording.',
        ...result.limitations],
      authority: authority(),
      queryShape: taskExecutedShapeFor(input.readMode),
      answerContract: input.answerContract,
      resolution: result.resolution,
      continuation: result.continuation,
      stageTimings: result.stage_timings,
    })
    if (result.collapsed_test_count !== undefined) {
      read.meta.test_data = {
        group: 'Testdaten', collapsed_count: result.collapsed_test_count,
        recovery: 'Search explicitly using task_filters.query to include test tasks.',
      }
      if (result.collapsed_test_count > 0) read.meta.limitations.unshift(
        `${result.collapsed_test_count} test tasks were excluded from this scope before paging. State this count; an explicit task_filters.query includes test tasks.`
      )
    }
    if (serverPage) read.meta.server_checkpoint = result.server_checkpoint ?? null
    if (result.urgent_count !== undefined) read.meta.coverage.urgent_count = result.urgent_count
    if (result.high_count !== undefined) read.meta.coverage.high_count = result.high_count
    if (result.total_count !== undefined) read.meta.coverage.total_count = result.total_count
    if (input.readMode === 'open_enumeration' && !input.createdOrder && !input.cursor && !input.filters?.priority?.length &&
      !(result.has_more && narrowedTaskRead(input.filters)) &&
      (!input.filters?.status?.length || input.filters.status.every(status => (TASK_OPEN_STATUSES as readonly string[]).includes(status))) &&
      result.urgent_count !== undefined && result.high_count !== undefined && result.total_count !== undefined &&
      (!result.resolution || result.resolution.outcome === 'unambiguous')) {
      const urgentReturned = result.records.filter(record => record.priority === 'urgent').length
      const highReturned = result.records.filter(record => record.priority === 'high').length
      const overviewComplete = urgentReturned === result.urgent_count &&
        (result.high_count === 0 || highReturned > 0)
      read.meta.coverage.priority_overview_complete = overviewComplete
      read.meta.coverage.high_returned_count = highReturned
      if (overviewComplete) read.meta.limitations.unshift(
        `This ONE page is complete for an open/urgent/important task overview: all ${result.urgent_count} urgent tasks and the first ${highReturned} of ${result.high_count} high tasks, ${result.total_count} total open tasks. Answer now in returned order and state these totals. Do NOT fetch further pages unless the user explicitly asks for more/all tasks ("zeig alle"). has_more and complete_for_request describe the full enumeration, not this complete priority overview.`
      )
    }
    return read
  }
}
