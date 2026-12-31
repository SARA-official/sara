/**
 * Read-model fixtures.
 *
 * Built from `TaskReadModelItem` itself rather than from a hand-written shape, so a contract field
 * that appears or disappears breaks the fixture rather than being quietly absent from every test.
 */

import type { TaskReadModelItem, TaskReadModelPage } from '@sara/contracts'

let sequence = 0

function nextId(): string {
  sequence += 1
  const tail = String(sequence).padStart(12, '0')
  return `00000000-0000-4000-8000-${tail}`
}

export function taskItem(overrides: Partial<TaskReadModelItem> = {}): TaskReadModelItem {
  const id = overrides.id ?? nextId()
  return {
    id,
    parent_task_id: null,
    title: `Task ${id}`,
    description: null,
    status: 'todo',
    priority: 'medium',
    control_state: 'active',
    due_date: null,
    completed_at: null,
    created_at: '2026-08-01T09:00:00.000Z',
    updated_at: '2026-08-02T09:00:00.000Z',
    assignee: null,
    user: null,
    agent: null,
    project: null,
    company: null,
    board: null,
    initiative: null,
    progress: {
      completed: 3,
      total: 7,
      percent: 42.9,
      label_key: 'tasks.progress.completed',
      label_params: { completed: 3, total: 7, percent: 42.9 },
    },
    label_keys: [],
    ...overrides,
  }
}

export function taskPage(
  items: TaskReadModelItem[],
  pageInfo: Partial<TaskReadModelPage['page_info']> = {}
): TaskReadModelPage {
  return {
    items,
    page_info: {
      page: 1,
      page_size: 50,
      total: items.length,
      total_pages: 1,
      has_next_page: false,
      has_previous_page: false,
      ...pageInfo,
    },
  }
}
