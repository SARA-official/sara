/**
 * The four properties the read model is judged on, asserted rather than reviewed.
 *
 * The first of them is the one this milestone would most easily lose: `control_state` is on every
 * row, it looks like a status, and using it is a one-line change. The test below is written so that
 * change fails — it walks the produced view for the field under both spellings and it renders two
 * items that differ *only* in `control_state` and requires the two views to be identical.
 */

import { describe, expect, it } from 'vitest'

import {
  TASK_RELATION_PLACEHOLDER_KEY,
  findTaskCard,
  taskDetailPosition,
  type TaskDetailPositionPageInfo,
  toTaskCardView,
  toTaskCardViews,
  toTaskDetailView,
  toTaskPageView,
} from '../read-model'
import { taskItem, taskPage } from './fixtures'

function deepKeys(value: unknown, found: string[] = []): string[] {
  if (!value || typeof value !== 'object') return found
  if (Array.isArray(value)) {
    value.forEach((entry) => deepKeys(entry, found))
    return found
  }
  for (const [key, nested] of Object.entries(value)) {
    found.push(key)
    deepKeys(nested, found)
  }
  return found
}

describe('control_state', () => {
  it('never reaches a view under either spelling', () => {
    const view = toTaskDetailView(
      taskItem({ control_state: 'paused', label_keys: ['tasks.labels.paused'] })
    )

    const keys = deepKeys(view)
    expect(keys).not.toContain('control_state')
    expect(keys).not.toContain('controlState')
  })

  it('does not change anything a reader sees', () => {
    const base = taskItem({ id: '00000000-0000-4000-8000-0000000000aa' })

    const active = toTaskDetailView({ ...base, control_state: 'active' })
    const stopped = toTaskDetailView({ ...base, control_state: 'stopped' })

    expect(stopped).toStrictEqual(active)
  })

  it('leaves the paused and stopped facts to the backend label vocabulary', () => {
    const view = toTaskCardView(
      taskItem({ control_state: 'active', label_keys: ['tasks.labels.stopped'] })
    )

    expect(view.labelKeys).toStrictEqual(['tasks.labels.stopped'])
  })
})

describe('progress', () => {
  it('is carried across verbatim, including a percent nothing recomputes', () => {
    const view = toTaskCardView(
      taskItem({
        progress: {
          completed: 1,
          total: 3,
          /* Deliberately not 33.3: whatever the backend published is what is shown. */
          percent: 90,
          label_key: 'tasks.progress.completed',
          label_params: { completed: 1, total: 3, percent: 90 },
        },
      })
    )

    expect(view.progress).toStrictEqual({
      completed: 1,
      total: 3,
      percent: 90,
      labelKey: 'tasks.progress.completed',
      labelParams: { completed: 1, total: 3, percent: 90 },
    })
  })
})

describe('order', () => {
  it('is the server’s, and mapping does not sort', () => {
    const items = [
      taskItem({ id: '00000000-0000-4000-8000-00000000000c', title: 'c' }),
      taskItem({ id: '00000000-0000-4000-8000-00000000000a', title: 'a' }),
      taskItem({ id: '00000000-0000-4000-8000-00000000000b', title: 'b' }),
    ]

    expect(toTaskCardViews(items).map((view) => view.title)).toStrictEqual(['c', 'a', 'b'])
  })
})

describe('null relations', () => {
  it('render a defined placeholder key rather than a raw id (UI-004)', () => {
    const view = toTaskCardView(taskItem())

    expect(view.assignee).toStrictEqual({
      present: false,
      placeholderKey: TASK_RELATION_PLACEHOLDER_KEY.assignee,
    })
    expect(view.board).toStrictEqual({
      present: false,
      placeholderKey: TASK_RELATION_PLACEHOLDER_KEY.board,
    })
    expect(view.project.present).toBe(false)
    expect(view.initiative.present).toBe(false)
    expect(view.company).toBeNull()
  })

  it('carry the label when the backend resolved one', () => {
    const view = toTaskCardView(
      taskItem({
        company: { id: '00000000-0000-4000-8000-0000000000c0', label: 'Acme' },
        board: { id: '00000000-0000-4000-8000-0000000000b0', label: 'Delivery' },
        assignee: {
          kind: 'agent',
          id: '00000000-0000-4000-8000-0000000000a0',
          label: 'Grace',
          avatar_url: null,
        },
      })
    )

    expect(view.board).toStrictEqual({
      present: true,
      id: '00000000-0000-4000-8000-0000000000b0',
      label: 'Delivery',
    })
    expect(view.company).toStrictEqual({
      id: '00000000-0000-4000-8000-0000000000c0',
      label: 'Acme',
    })
    expect(view.assignee).toStrictEqual({
      present: true,
      kind: 'agent',
      id: '00000000-0000-4000-8000-0000000000a0',
      label: 'Grace',
      avatarUrl: null,
    })
  })
})

describe('page_info', () => {
  it('is the real total, not the loaded length (UI-007)', () => {
    const page = toTaskPageView(
      taskPage([taskItem(), taskItem()], { total: 412, total_pages: 9, has_next_page: true })
    )

    expect(page.items).toHaveLength(2)
    expect(page.pageInfo.total).toBe(412)
    expect(page.pageInfo.totalPages).toBe(9)
    expect(page.pageInfo.hasNextPage).toBe(true)
  })

  it('maps a page to detail views, so the drawer needs no second request', () => {
    const page = toTaskPageView(taskPage([taskItem({ description: 'why this matters' })]))

    expect(page.items[0].description).toBe('why this matters')
  })
})

describe('detail position', () => {
  const items = toTaskCardViews([
    taskItem({ id: '00000000-0000-4000-8000-000000000001' }),
    taskItem({ id: '00000000-0000-4000-8000-000000000002' }),
    taskItem({ id: '00000000-0000-4000-8000-000000000003' }),
  ])

  const pageInfo = (page: number): TaskDetailPositionPageInfo => ({
    page,
    pageSize: 50,
    total: 182,
  })

  it('counts the whole result set, not the page that happened to be fetched', () => {
    expect(
      taskDetailPosition(items, '00000000-0000-4000-8000-000000000002', pageInfo(1))
    ).toStrictEqual({
      index: 2,
      total: 182,
      previousTaskId: '00000000-0000-4000-8000-000000000001',
      nextTaskId: '00000000-0000-4000-8000-000000000003',
    })
  })

  it('offsets the index by the pages before this one', () => {
    expect(
      taskDetailPosition(items, '00000000-0000-4000-8000-000000000002', pageInfo(3))
    ).toMatchObject({ index: 102, total: 182 })
  })

  it('still stops previous and next at the edges of the loaded page', () => {
    expect(
      taskDetailPosition(items, '00000000-0000-4000-8000-000000000001', pageInfo(2))
    ).toStrictEqual({
      index: 51,
      total: 182,
      previousTaskId: null,
      nextTaskId: '00000000-0000-4000-8000-000000000002',
    })
    expect(
      taskDetailPosition(items, '00000000-0000-4000-8000-000000000003', pageInfo(2))
    ).toMatchObject({ index: 53, nextTaskId: null })
  })

  it('falls back to the handed-over page when no pagination was published', () => {
    expect(taskDetailPosition(items, '00000000-0000-4000-8000-000000000002')).toStrictEqual({
      index: 2,
      total: 3,
      previousTaskId: '00000000-0000-4000-8000-000000000001',
      nextTaskId: '00000000-0000-4000-8000-000000000003',
    })
    expect(taskDetailPosition(items, '00000000-0000-4000-8000-000000000002', null)).toMatchObject({
      total: 3,
    })
  })

  it('is null for a task that is not on the loaded page', () => {
    expect(
      taskDetailPosition(items, '00000000-0000-4000-8000-00000000ffff', pageInfo(1))
    ).toBeNull()
    expect(findTaskCard(items, null)).toBeNull()
  })
})
