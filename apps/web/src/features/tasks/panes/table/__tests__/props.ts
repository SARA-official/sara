/**
 * Props for the table pane, built from the read model rather than by hand.
 *
 * The rows go through `toTaskPageView`, which is the mapping the screen uses, so a test row and a
 * real row are the same object. A hand-written `TaskCardView` would keep passing after the contract
 * changed underneath it — the stale-fake failure this repository has hit before.
 */

import { vi } from 'vitest'

import type { TaskReadModelItem, TaskReadModelPage } from '@sara/contracts'

import { taskItem, taskPage } from '../../../model/__tests__/fixtures'
import { toTaskPageView } from '../../../model/read-model'
import type { TasksTableProps } from '../contract'

export { taskItem, taskPage }

export function tableProps(
  page: TaskReadModelPage,
  overrides: Partial<TasksTableProps> = {}
): TasksTableProps {
  const view = toTaskPageView(page)

  return {
    items: view.items,
    sort: 'created_at',
    direction: 'desc',
    onSortChange: vi.fn(),
    activeTaskId: null,
    onOpenTask: vi.fn(),
    selectedIds: [],
    onToggleSelected: vi.fn(),
    onToggleLoadedPage: vi.fn(),
    wholePageSelected: false,
    pageSelectionPartial: false,
    pageInfo: view.pageInfo,
    onPageChange: vi.fn(),
    ...overrides,
  }
}

/** Three rows with three different shapes: an agent's, a user's, and an unassigned one. */
export function mixedTaskItems(): TaskReadModelItem[] {
  return [
    taskItem({
      title: 'Draft the launch note',
      status: 'in_progress',
      priority: 'urgent',
      due_date: '2026-08-20T00:00:00.000Z',
      assignee: { kind: 'agent', id: 'agent-1', label: 'Grace', avatar_url: null },
    }),
    taskItem({
      title: 'Review the proof list',
      status: 'review',
      priority: 'high',
      assignee: { kind: 'user', id: 'user-1', label: 'Erika Muster', avatar_url: null },
    }),
    taskItem({ title: 'Archive the old board', status: 'done', priority: 'low' }),
  ]
}
