/**
 * Toolbar props, defaulted the way the screen defaults them.
 *
 * The lens list is built from `TASKS_LENS_KEYS` so a fourth lens cannot appear in the product and
 * stay absent from every test, and its counts default to null — which is what the screen passes,
 * because no per-lens total is published.
 */

import { vi } from 'vitest'

import { TASKS_LENS_KEYS } from '../../../model/url-state'
import type { TasksLensView, TasksToolbarProps } from '../contract'

export const NO_TASK_FILTERS: TasksToolbarProps['filters'] = {
  status: null,
  priority: null,
  boardId: null,
  projectId: null,
  initiativeId: null,
  assigneeUserProfileId: null,
  assignedAgentId: null,
}

export function lensViews(overrides: Partial<Record<string, Partial<TasksLensView>>> = {}) {
  return TASKS_LENS_KEYS.map<TasksLensView>((key) => ({
    key,
    count: null,
    supported: true,
    ...overrides[key],
  }))
}

export function toolbarProps(overrides: Partial<TasksToolbarProps> = {}): TasksToolbarProps {
  return {
    lenses: lensViews(),
    activeLens: 'everything',
    onLensChange: vi.fn(),
    view: 'board',
    onViewChange: vi.fn(),
    search: '',
    onSearchChange: vi.fn(),
    searchExpanded: false,
    onSearchExpandedChange: vi.fn(),
    filters: NO_TASK_FILTERS,
    onFiltersChange: vi.fn(),
    boardOptions: [],
    statusOptions: ['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'],
    priorityOptions: ['low', 'medium', 'high', 'urgent'],
    sort: 'created_at',
    onSortChange: vi.fn(),
    onCreateTask: vi.fn(),
    onCreateBoard: vi.fn(),
    ...overrides,
  }
}
