'use client'

/**
 * The active filter conditions as removable chip labels ("Assignee is not Grace") for the toolbar.
 *
 * Takes the same inputs as `TasksFilterMenu` and returns `TaskFilterChip[]`. To remove a chip the
 * caller passes `chip.clear` to `onFiltersChange` and, when `chip.clearsStatusNot` is true, calls
 * `onStatusNotChange(null)`.
 */

import { useTranslations } from 'next-intl'

import { STATUS_TRANSLATION_KEY, type TaskPriorityKey, type TaskWorkflowStatusKey } from '@sara/contracts'

import type { TasksFilterOption, TasksFilterSelection } from '../contract'
import {
  describeTaskFilters,
  type TaskFilterChip,
  type TasksAssigneeOption,
} from '../filter-state'

export function useTaskFilterChips(input: {
  filters: TasksFilterSelection
  statusNot?: TaskWorkflowStatusKey | null
  assigneeOptions?: readonly TasksAssigneeOption[]
  boardOptions: readonly TasksFilterOption[]
}): TaskFilterChip[] {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const { filters, statusNot = null, assigneeOptions = [], boardOptions } = input

  return describeTaskFilters(filters, statusNot, {
    chip: (field, operator, value) =>
      t(`toolbar.filters.chip.${operator}`, {
        field: t(`toolbar.filters.fields.${field}`),
        value,
      }),
    status: (status) => root(STATUS_TRANSLATION_KEY[status]),
    priority: (priority: TaskPriorityKey) => t(`priority.${priority}`),
    assignee: (kind, id) => {
      const label = assigneeOptions.find((o) => o.kind === kind && o.id === id)?.label ?? ''
      return label.trim().length > 0 ? label : null
    },
    board: (id) => {
      const label = boardOptions.find((o) => o.id === id)?.label ?? ''
      return label.trim().length > 0 ? label : null
    },
  })
}
