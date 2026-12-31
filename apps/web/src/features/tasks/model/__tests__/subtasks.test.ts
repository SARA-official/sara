/**
 * The narrowing that keeps the transport's execution machinery out of the drawer.
 *
 * The assertion that matters is the negative one: a step that leaves this module has three keys and
 * no fourth, so a component cannot draw a lifecycle the canon does not draw even by accident.
 */

import { describe, expect, it } from 'vitest'

import type { TaskSubtask } from '@/lib/api/tasks'

import { toTaskStepViews } from '../subtasks'

function subtask(overrides: Partial<TaskSubtask> = {}): TaskSubtask {
  return {
    id: 'step-1',
    task_id: 'task-1',
    tenant_id: 'tenant-1',
    title: 'Call the supplier',
    completed: false,
    status: 'in_progress',
    control_state: 'paused',
    paused_at: '2026-09-01T09:00:00.000Z',
    stopped_at: null,
    blocked_reason: 'Waiting on the supplier',
    sort_order: 0,
    assignee_user_profile_id: 'user-1',
    due_date: '2026-09-09T00:00:00.000Z',
    started_at: '2026-09-01T08:00:00.000Z',
    completed_at: null,
    created_at: '2026-09-01T08:00:00.000Z',
    updated_at: '2026-09-01T09:00:00.000Z',
    ...overrides,
  }
}

describe('toTaskStepViews', () => {
  it('publishes an identity, a sentence and a boolean — and nothing else', () => {
    const [step] = toTaskStepViews([subtask()])

    expect(step).toStrictEqual({ id: 'step-1', title: 'Call the supplier', done: false })
    expect(Object.keys(step!).sort()).toStrictEqual(['done', 'id', 'title'])
  })

  it('carries the backend’s completion, not its execution status', () => {
    const [step] = toTaskStepViews([subtask({ completed: true, status: 'in_progress' })])

    expect(step?.done).toBe(true)
  })

  it('orders by the rank the backend stores', () => {
    const ordered = toTaskStepViews([
      subtask({ id: 'c', title: 'third', sort_order: 30 }),
      subtask({ id: 'a', title: 'first', sort_order: 10 }),
      subtask({ id: 'b', title: 'second', sort_order: 20 }),
    ])

    expect(ordered.map((step) => step.title)).toStrictEqual(['first', 'second', 'third'])
  })

  it('leaves equal ranks in the order they arrived', () => {
    const ordered = toTaskStepViews([
      subtask({ id: 'a', title: 'first', sort_order: 0 }),
      subtask({ id: 'b', title: 'second', sort_order: 0 }),
    ])

    expect(ordered.map((step) => step.id)).toStrictEqual(['a', 'b'])
  })

  it('answers an empty list with an empty list', () => {
    expect(toTaskStepViews([])).toStrictEqual([])
  })
})
