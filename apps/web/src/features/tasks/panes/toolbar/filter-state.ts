/**
 * The filter menu's state arithmetic, as pure functions.
 *
 * Three things live here rather than inside the component, because each one is a claim the surface
 * makes to the reader and a claim is worth a test:
 *
 * - **The active-filter count.** The badge next to "Filter" is the reader's only summary of how
 *   narrowed the screen is. Counting the wrong fields — the lens, the search, the sort — would
 *   print a number the menu cannot explain when it opens.
 * - **What "clear" clears.** `CLEARED_TASK_FILTERS` names every field the menu writes and sets each
 *   one to null. A clear built by hand drifts the moment a filter is added: the new control writes
 *   a narrowing that the clear button then cannot remove, and the screen keeps a filter nobody can
 *   see.
 * - **The "any" sentinel.** A radio group needs a value for every choice including "not filtered",
 *   and `null` is not a value a radio group can hold. The sentinel is a machine token that never
 *   reaches the URL: `toFilterValue` turns it back into null on the way out.
 */

import type { TaskPriorityKey, TaskWorkflowStatusKey } from '@sara/contracts'

import type { TasksFilterSelection } from './contract'

/**
 * Every field the filter menu writes, in the order the menu shows them.
 *
 * The four relation filters have no control in this menu yet — the read model takes them and the
 * URL carries them (a link from a project page can arrive with `?project=…`), so they are counted
 * and cleared even though nothing here sets them. A filter the reader cannot see but also cannot
 * clear is the worse of the two failures.
 */
export const TASKS_FILTER_FIELDS = [
  'status',
  'priority',
  'boardId',
  'projectId',
  'initiativeId',
  'assigneeUserProfileId',
  'assignedAgentId',
] as const satisfies readonly (keyof TasksFilterSelection)[]

/** How many of the menu's filters are set. Drives the badge; never counts lens, search or sort. */
export function activeTaskFilterCount(filters: TasksFilterSelection): number {
  return TASKS_FILTER_FIELDS.filter((field) => filters[field] !== null).length
}

/** The change that removes every filter this menu is responsible for. */
export const CLEARED_TASK_FILTERS: Partial<TasksFilterSelection> = {
  status: null,
  priority: null,
  boardId: null,
  projectId: null,
  initiativeId: null,
  assigneeUserProfileId: null,
  assignedAgentId: null,
}

/**
 * The radio value that means "not filtered".
 *
 * Deliberately not a translated word and deliberately not the empty string: an empty radio value
 * is indistinguishable from an unset group, and a translated one would make the German build
 * behave differently from the English one.
 */
export const TASKS_FILTER_ANY = '__any__'

/** A nullable filter as a radio value. */
export function toRadioValue(value: string | null): string {
  return value === null ? TASKS_FILTER_ANY : value
}

/**
 * A radio value back to a filter value, narrowed against the closed list it came from.
 *
 * Unknown input becomes null rather than a filter nobody offered — the same rule the URL parser
 * follows, applied at the second place a value can enter the state.
 */
export function fromRadioValue<T extends string>(value: string, allowed: readonly T[]): T | null {
  return allowed.indexOf(value as T) >= 0 ? (value as T) : null
}

/** Narrows a radio value to a workflow status. */
export function toStatusFilter(
  value: string,
  allowed: readonly TaskWorkflowStatusKey[]
): TaskWorkflowStatusKey | null {
  return fromRadioValue(value, allowed)
}

/** Narrows a radio value to a priority. */
export function toPriorityFilter(
  value: string,
  allowed: readonly TaskPriorityKey[]
): TaskPriorityKey | null {
  return fromRadioValue(value, allowed)
}

/* ------------------------------------------------------------------------------------------------
 * Conditions and chips (boards v7, spec 6)
 *
 * Only what Core's task list query can express is modelled here: a single status (`status`) or a
 * single excluded status (`status_not`), a single priority, one assignee (user or AI employee) and
 * one board. Every other spec condition (dates, text on custom fields, tags, empty / not empty,
 * area, milestone, category) has no query parameter and is deliberately absent, not greyed.
 * ---------------------------------------------------------------------------------------------- */

/** The fields a condition row can address. Machine keys. */
export const TASK_FILTER_CONDITION_FIELDS = ['status', 'priority', 'assignee', 'board'] as const
export type TaskFilterConditionField = (typeof TASK_FILTER_CONDITION_FIELDS)[number]

/** `isNot` is offered for status only: that is the one negation Core's query carries (`status_not`). */
export type TaskFilterOperator = 'is' | 'isNot'

/** One assignable person or AI employee. `label` is user content and never a raw id. */
export interface TasksAssigneeOption {
  id: string
  label: string
  kind: 'user' | 'agent'
}

/** An assignee as one select value. */
export function toAssigneeValue(option: Pick<TasksAssigneeOption, 'id' | 'kind'>): string {
  return `${option.kind}:${option.id}`
}

/** The assignee currently selected in the filters, as a select value, or null. */
export function currentAssigneeValue(filters: TasksFilterSelection): string | null {
  if (filters.assigneeUserProfileId !== null) return `user:${filters.assigneeUserProfileId}`
  if (filters.assignedAgentId !== null) return `agent:${filters.assignedAgentId}`
  return null
}

/** The filter change an assignee select value stands for. Unknown input clears both. */
export function assigneeValueToChange(
  value: string,
  options: readonly TasksAssigneeOption[]
): Partial<TasksFilterSelection> {
  const match = options.find((option) => toAssigneeValue(option) === value)
  if (!match) return { assigneeUserProfileId: null, assignedAgentId: null }
  return match.kind === 'user'
    ? { assigneeUserProfileId: match.id, assignedAgentId: null }
    : { assigneeUserProfileId: null, assignedAgentId: match.id }
}

/** Which condition fields currently hold a value (a condition without a value is not a filter). */
export function activeConditionFields(
  filters: TasksFilterSelection,
  statusNot: TaskWorkflowStatusKey | null
): TaskFilterConditionField[] {
  const fields: TaskFilterConditionField[] = []
  if (filters.status !== null || statusNot !== null) fields.push('status')
  if (filters.priority !== null) fields.push('priority')
  if (filters.assigneeUserProfileId !== null || filters.assignedAgentId !== null) {
    fields.push('assignee')
  }
  if (filters.boardId !== null) fields.push('board')
  return fields
}

/** The change that removes one condition field. */
export function clearConditionField(
  field: TaskFilterConditionField
): Partial<TasksFilterSelection> {
  switch (field) {
    case 'status':
      return { status: null }
    case 'priority':
      return { priority: null }
    case 'assignee':
      return { assigneeUserProfileId: null, assignedAgentId: null }
    case 'board':
      return { boardId: null }
  }
}

/** A removable chip for the toolbar, for example "Assignee is not Grace". */
export interface TaskFilterChip {
  key: string
  field: TaskFilterConditionField
  label: string
  /** Pass to `onFiltersChange`. */
  clear: Partial<TasksFilterSelection>
  /** True when the chip is the status exclusion, which lives outside `TasksFilterSelection`. */
  clearsStatusNot: boolean
}

export interface TaskFilterChipCopy {
  /** "{field} {operator} {value}" in the active locale. */
  chip: (field: TaskFilterConditionField, operator: TaskFilterOperator, value: string) => string
  status: (status: TaskWorkflowStatusKey) => string
  priority: (priority: TaskPriorityKey) => string
  /** Null when the label is unknown: the chip is then dropped, never printed as an id. */
  assignee: (kind: 'user' | 'agent', id: string) => string | null
  board: (id: string) => string | null
}

/** The active conditions as chips, in field order. Unlabelled values are dropped (UI-004). */
export function describeTaskFilters(
  filters: TasksFilterSelection,
  statusNot: TaskWorkflowStatusKey | null,
  copy: TaskFilterChipCopy
): TaskFilterChip[] {
  const chips: TaskFilterChip[] = []
  if (filters.status !== null) {
    chips.push({
      key: 'status',
      field: 'status',
      label: copy.chip('status', 'is', copy.status(filters.status)),
      clear: { status: null },
      clearsStatusNot: false,
    })
  }
  if (statusNot !== null) {
    chips.push({
      key: 'statusNot',
      field: 'status',
      label: copy.chip('status', 'isNot', copy.status(statusNot)),
      clear: {},
      clearsStatusNot: true,
    })
  }
  if (filters.priority !== null) {
    chips.push({
      key: 'priority',
      field: 'priority',
      label: copy.chip('priority', 'is', copy.priority(filters.priority)),
      clear: { priority: null },
      clearsStatusNot: false,
    })
  }
  const assignee =
    filters.assigneeUserProfileId !== null
      ? copy.assignee('user', filters.assigneeUserProfileId)
      : filters.assignedAgentId !== null
        ? copy.assignee('agent', filters.assignedAgentId)
        : null
  if (assignee !== null) {
    chips.push({
      key: 'assignee',
      field: 'assignee',
      label: copy.chip('assignee', 'is', assignee),
      clear: clearConditionField('assignee'),
      clearsStatusNot: false,
    })
  }
  if (filters.boardId !== null) {
    const board = copy.board(filters.boardId)
    if (board !== null) {
      chips.push({
        key: 'board',
        field: 'board',
        label: copy.chip('board', 'is', board),
        clear: { boardId: null },
        clearsStatusNot: false,
      })
    }
  }
  return chips
}
