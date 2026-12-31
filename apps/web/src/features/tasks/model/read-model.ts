/**
 * Tasks feature read model.
 *
 * Pure types and pure functions. Nothing here requests anything, and — the rule this whole
 * milestone rests on — nothing here computes anything the backend already published.
 *
 * Four properties are load-bearing and each one is asserted by a test rather than trusted:
 *
 * - **Execution control state is detail-only.** Pause, resume, stop and manual-run controls use
 *   the server's state directly; cards and workflow labels keep their existing projection.
 * - **`progress` is carried verbatim.** `completed`, `total`, `percent`, the label key and its
 *   params are copied across untouched. Nothing divides, nothing rounds, nothing recomputes a
 *   percent from a ratio it also holds.
 * - **Order is the server's.** `toTaskCardViews` maps; it never sorts. The sort belongs to the
 *   query parameters, and re-sorting a paginated page client-side produces a result that is wrong
 *   and looks right.
 * - **A deleted relation renders a defined placeholder, never a raw id** (UI-004). The view carries
 *   a catalogue key for the absent case, so the pane has something to print that is not a UUID.
 */

import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import type {
  TaskAssigneeReference,
  TaskLabelKey,
  TaskNamedReference,
  TaskPriorityKey,
  TaskProgressReadModel,
  TaskReadModelItem,
  TaskReadModelPage,
  TaskWorkflowStatusKey,
} from '@sara/contracts'

import { taskDueTone, orderTaskLabels, type TaskDueTone } from './due'
import { taskPriorityMark, type TaskPriorityMark } from './priority'

/**
 * A relation as a view: either the thing the backend resolved, or the reason there is nothing.
 *
 * Two shapes rather than a nullable one, because the null case still has to render something and
 * `label: null` gives a pane nowhere to look. `placeholderKey` is a catalogue key; the id stays on
 * the view for a link target and is never the text.
 */
export type TaskRelationView =
  | { present: true; id: string; label: string }
  | { present: false; placeholderKey: string }

/** Catalogue keys for the absent case of each relation the surface renders. Fully qualified. */
export const TASK_RELATION_PLACEHOLDER_KEY = {
  assignee: 'tasks.relations.noAssignee',
  board: 'tasks.relations.noBoard',
  project: 'tasks.relations.noProject',
  initiative: 'tasks.relations.noInitiative',
  parent: 'tasks.relations.noParent',
} as const

export type TaskRelationKind = keyof typeof TASK_RELATION_PLACEHOLDER_KEY

/** The assignee, with the kind kept: a user and an AI employee are not interchangeable. */
export type TaskAssigneeView =
  | {
      present: true
      kind: 'user' | 'agent'
      id: string
      label: string
      avatarUrl: string | null
      /** Core's stable agent key when it publishes one (not yet on the task read model, see assigneeAvatarSrc). */
      agentKey: string | null
    }
  | { present: false; placeholderKey: string }

/**
 * Progress, exactly as published.
 *
 * `labelKey` and `labelParams` are the backend-addressed pair — the surface resolves the key with
 * the params and prints the result. It does not build "3/7" out of the two numbers, because the
 * grammar of that sentence differs by locale and the catalogue owns it.
 */
export interface TaskProgressView {
  completed: number
  total: number
  percent: number
  labelKey: TaskProgressReadModel['label_key']
  labelParams: TaskProgressReadModel['label_params']
}

/**
 * One task, ready for a card or a row.
 *
 * The same view serves board and table: 6B.1 requires that switching views does not fetch a
 * different shape, and the cheapest way to keep that true is for there to be only one shape.
 */
export interface TaskCardView {
  /** Canonical human reference; absent until the task owns one. Never a UUID. */
  displayId?: string | null
  /** Explicit milestone relation, without board/project fallbacks. */
  milestoneLabel?: string | null
  /** Card recipient label: viewer-relative “dich”, otherwise the resolved person name. */
  waitingForName?: string | null
  openQuestions?: TaskReadModelItem['open_questions']
  /** Canonical Core acceptance marker; never inferred by the client. */
  isTest?: boolean
  testMarkerReason?: string
  id: string
  title: string
  status: TaskWorkflowStatusKey
  priority: TaskPriorityKey
  /** Shape of the priority dot. `none` for medium and low. */
  priorityMark: TaskPriorityMark
  /** ISO 8601 or null. Formatted only through `@/i18n/formats`, by the pane. */
  dueDate: string | null
  /** Actual resolved human name; viewer-relative copy belongs only to waitingForName. */
  waitingForPersonName: string | null
  /** Backend-classified. Null when there is no due date to colour. */
  dueTone: TaskDueTone | null
  /** Backend-owned labels, in the contract's order. Never inferred, never extended. */
  labelKeys: TaskLabelKey[]
  progress: TaskProgressView
  assignee: TaskAssigneeView
  board: TaskRelationView
  project: TaskRelationView
  hat?: { id: string; label: string; is_system: boolean } | null
  /** Resolved task.company_id; null remains null for surfaces that leave it blank. */
  company: TaskNamedReference | null
  initiative: TaskRelationView
  /** Present only for a subtask. Carries the parent's id and no name — 1B publishes none. */
  parentTaskId: string | null
  /** Published count of direct child tasks; independent of checklist progress. */
  childTaskCount: number
  /** Resolved task.person_id, carried unchanged from Core. */
  person: TaskNamedReference | null
  /** Stored prose as Core sent it; the card shows a two-line plain-text excerpt, never a translation. */
  description?: string | null
  /** The assigned AI employee's role, when the assignee is an agent and Core published one. */
  assigneeRole?: string | null
  /** ISO 8601. Carried because the table sorts and shows it; formatted only by the pane. */
  updatedAt: string
  /**
   * The opt-in Flow projection exactly as Core sent it (`flow_projection=true`), or `null` when
   * the request did not ask for it or Core does not send it. Work reads it tolerantly.
   */
  flow?: unknown
}

/**
 * One task in the detail drawer.
 *
 * Extends the card with the fields only the drawer shows. It carries nothing the read model does
 * not: there are no subtasks, no comments and no history here, because 1B publishes none of the
 * three to this query. See the gap register in the parity document — the drawer renders less.
 */
export interface TaskDetailView extends TaskCardView {
  runsPerDayLimit?: number
  runsTodayCount?: number
  runsPerDayLimitActive?: boolean
  /** Stored prose, in the language it was written in. Never translated, never summarised. */
  description: string | null
  createdAt: string
  completedAt: string | null
  controlState: TaskReadModelItem['control_state']
}

/** Truthful pagination, from `page_info` and nothing else (UI-007). */
export interface TaskPageInfoView {
  page: number
  pageSize: number
  /** The real total across all pages — never the length of the loaded page. */
  total: number
  totalPages: number
  hasNextPage: boolean
  hasPreviousPage: boolean
}

/**
 * One page of the read model, mapped.
 *
 * The items are detail views rather than card views, and they are the same objects: a detail view
 * is a card view plus three fields the same row already carried. Mapping once means the drawer
 * reads the task the board is showing, instead of a second projection that can disagree with it —
 * and it is why opening a task issues no request.
 */
export interface TaskPageView {
  unassignedCount?: number | null
  items: TaskDetailView[]
  pageInfo: TaskPageInfoView
}

function toRelationView(
  reference: TaskNamedReference | null,
  kind: TaskRelationKind
): TaskRelationView {
  if (!reference) return { present: false, placeholderKey: TASK_RELATION_PLACEHOLDER_KEY[kind] }
  return { present: true, id: reference.id, label: reference.label }
}

function toAssigneeView(reference: TaskAssigneeReference | null): TaskAssigneeView {
  if (!reference) {
    return { present: false, placeholderKey: TASK_RELATION_PLACEHOLDER_KEY.assignee }
  }
  return {
    present: true,
    kind: reference.kind,
    id: reference.id,
    label: reference.label,
    avatarUrl: reference.avatar_url,
    agentKey: (reference as { agent_key?: string | null }).agent_key ?? null,
  }
}

/** The agent_key Core gives the SARA chief-of-staff agent. */
export const SARA_AGENT_KEY = 'sara_chief_of_staff'

/**
 * One avatar source for an assignee on every task surface. An uploaded avatar always wins; SARA
 * herself falls back to her portrait, recognised by agent key and never by label text. Without a
 * key (the task read model does not publish one yet) this returns the stored url unchanged.
 */
export function assigneeAvatarSrc(assignee: {
  kind: 'user' | 'agent'
  avatarUrl: string | null
  agentKey?: string | null
}): string | undefined {
  if (assignee.avatarUrl) return assignee.avatarUrl
  if (assignee.kind === 'agent' && assignee.agentKey === SARA_AGENT_KEY) return SARA_PORTRAIT_SRC ?? undefined
  return undefined
}

function toProgressView(progress: TaskProgressReadModel): TaskProgressView {
  return {
    completed: progress.completed,
    total: progress.total,
    percent: progress.percent,
    labelKey: progress.label_key,
    labelParams: progress.label_params,
  }
}

/** Maps one read-model item to the view both the board and the table render. */
export function toTaskCardView(item: TaskReadModelItem): TaskCardView {
  const labelKeys = orderTaskLabels(item.label_keys)

  return {
    id: item.id,
    title: item.title,
    displayId: item.display_id?.trim() || null,
    milestoneLabel: item.milestone_label?.trim() || null,
    waitingForName: item.waiting_for_recipient_is_viewer
      ? 'dich'
      : item.waiting_for_person_name?.trim() || null,
    openQuestions: item.open_questions ?? [],
    isTest: item.is_test === true,
    testMarkerReason: item.test_marker_reason,
    status: item.status,
    priority: item.priority,
    priorityMark: taskPriorityMark(item.priority),
    dueDate: item.due_date,
    waitingForPersonName: item.waiting_for_person_name?.trim() || null,
    dueTone: taskDueTone(item.due_date, labelKeys),
    labelKeys,
    progress: toProgressView(item.progress),
    assignee: toAssigneeView(item.assignee),
    board: toRelationView(item.board, 'board'),
    project: toRelationView(item.project, 'project'),
    hat: item.hat ?? null,
    company: item.company,
    initiative: toRelationView(item.initiative, 'initiative'),
    parentTaskId: item.parent_task_id,
    childTaskCount: item.child_task_count,
    person: item.person,
    description: item.description ?? null,
    assigneeRole: item.assignee?.kind === 'agent' ? item.agent?.role?.trim() || null : null,
    updatedAt: item.updated_at,
    flow: (item as { flow?: unknown }).flow ?? null,
  }
}

/** Maps a list. The order is the argument's order; this function does not sort. */
export function toTaskCardViews(items: readonly TaskReadModelItem[]): TaskCardView[] {
  return items.map(toTaskCardView)
}

/** Maps one item to the drawer's view. */
export function toTaskDetailView(item: TaskReadModelItem): TaskDetailView {
  return {
    ...toTaskCardView(item),
    description: item.description,
    createdAt: item.created_at,
    completedAt: item.completed_at,
    controlState: item.control_state,
    runsPerDayLimit: item.runs_per_day_limit ?? 10,
    runsTodayCount: item.runs_today_count ?? 0,
    runsPerDayLimitActive: item.runs_per_day_limit_active === true,
  }
}

/** Maps `page_info` without touching a number. */
export function toTaskPageInfoView(pageInfo: TaskReadModelPage['page_info']): TaskPageInfoView {
  return {
    page: pageInfo.page,
    pageSize: pageInfo.page_size,
    total: pageInfo.total,
    totalPages: pageInfo.total_pages,
    hasNextPage: pageInfo.has_next_page,
    hasPreviousPage: pageInfo.has_previous_page,
  }
}

/** Maps a whole page. The one mapping the three views share. */
export function toTaskPageView(page: TaskReadModelPage): TaskPageView {
  return {
    unassignedCount: page.unassigned_count,
    items: page.items.map(toTaskDetailView),
    pageInfo: toTaskPageInfoView(page.page_info),
  }
}

/** Finds one task in a loaded page. Selection by id, never by index or title. */
export function findTaskCard<T extends { id: string }>(
  items: readonly T[],
  taskId: string | null
): T | null {
  if (!taskId) return null
  return items.find((item) => item.id === taskId) ?? null
}

/**
 * The reader's position in the result set, for the drawer's "N of M" header.
 *
 * Both numbers describe the whole narrowing, not the request that happened to fetch it: `index` is
 * the page's offset plus the task's place on it, and `total` is `page_info.total`. Counting the
 * loaded page instead printed "1 of 50" over a lens holding 182 tasks — a number no reader can
 * act on, because it changes with a page size they never chose and never see. UI-007 forbids
 * inventing a total; it does not ask the surface to publish a smaller one than the backend does.
 *
 * `previousTaskId` and `nextTaskId` still walk the loaded page and stop at its edges, so the last
 * task of page one has no next until the reader pages the list themselves. That is the honest
 * shape of the pair: the header states where the reader is in the answer, and the arrows offer
 * only the movement the drawer can actually make without issuing a query the list did not.
 */
export interface TaskDetailPosition {
  index: number
  total: number
  previousTaskId: string | null
  nextTaskId: string | null
}

/** The published pagination the position is counted against. `page` is 1-based, as `page_info` is. */
export type TaskDetailPositionPageInfo = Pick<TaskPageInfoView, 'page' | 'pageSize' | 'total'>

export function taskDetailPosition(
  items: readonly { id: string }[],
  taskId: string | null,
  pageInfo?: TaskDetailPositionPageInfo | null
): TaskDetailPosition | null {
  if (!taskId) return null
  const index = items.findIndex((item) => item.id === taskId)
  if (index < 0) return null

  /* Without `page_info` there is nothing to count against — the first page of exactly what was
     handed over is the only reading left, and it is the one this function used to give always. */
  const offset = pageInfo ? (pageInfo.page - 1) * pageInfo.pageSize : 0

  return {
    index: offset + index + 1,
    total: pageInfo ? pageInfo.total : items.length,
    previousTaskId: index > 0 ? items[index - 1].id : null,
    nextTaskId: index + 1 < items.length ? items[index + 1].id : null,
  }
}
