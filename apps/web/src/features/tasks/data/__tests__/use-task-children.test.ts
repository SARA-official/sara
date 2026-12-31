import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Task } from '@/lib/api/tasks'

import { taskKeys } from '../../model/query-keys'
import { useTaskChildren, useTaskParent } from '../use-task-children'

const transport = vi.hoisted(() => ({
  createTask: vi.fn(),
  getTaskById: vi.fn(),
  getTaskChildren: vi.fn(),
}))

vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  createTask: transport.createTask,
  getTaskById: transport.getTaskById,
  getTaskChildren: transport.getTaskChildren,
}))

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CHILD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PARENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: CHILD_ID,
    parent_task_id: TASK_ID,
    contact_id: null,
    board_id: null,
    goal_id: null,
    project_id: null,
    initiative_id: null,
    hat_id: null,
    origin_proposal_id: null,
    title: 'Prepare the renewal brief',
    description: null,
    status: 'todo',
    due_date: null,
    priority: 'medium',
    completed_at: null,
    tenant_id: 'tenant-1',
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    deleted_at: null,
    ...overrides,
  }
}

function harness() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false, gcTime: 0 } },
  })
  const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { invalidateQueries, queryClient, wrapper }
}

beforeEach(() => {
  transport.createTask.mockReset()
  transport.getTaskById.mockReset()
  transport.getTaskChildren.mockReset()
  transport.getTaskChildren.mockResolvedValue([])
  transport.getTaskById.mockResolvedValue(task({ id: PARENT_ID, parent_task_id: null }))
  transport.createTask.mockResolvedValue(task())
})

describe('useTaskChildren — normal Task children', () => {
  it('reads the canonical child collection', async () => {
    transport.getTaskChildren.mockResolvedValue([task()])
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskChildren(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(transport.getTaskChildren).toHaveBeenCalledWith(TASK_ID)
    expect(result.current.children).toEqual([task()])
  })

  it('creates a normal Task with parent_task_id and invalidates its published views', async () => {
    const { invalidateQueries, wrapper } = harness()
    const { result } = renderHook(() => useTaskChildren(TASK_ID), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      expect(await result.current.addChild('  Prepare the appendix  ')).toBe(true)
    })

    expect(transport.createTask).toHaveBeenCalledWith({
      parent_task_id: TASK_ID,
      title: 'Prepare the appendix',
    })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: taskKeys.entity(TASK_ID) })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: taskKeys.lists() })
    expect(invalidateQueries).toHaveBeenCalledWith({
      exact: true,
      queryKey: taskKeys.detail(TASK_ID),
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      exact: true,
      queryKey: taskKeys.entity(CHILD_ID),
    })
  })

  it('publishes a refused create and returns false so the composer keeps its draft', async () => {
    transport.createTask.mockRejectedValue(new Error('refused'))
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskChildren(TASK_ID), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      expect(await result.current.addChild('Keep this')).toBe(false)
    })

    expect(result.current.failure).not.toBeNull()
  })

  it('does not read or create another level when disabled', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskChildren(CHILD_ID, { enabled: false }), { wrapper })

    expect(result.current.loading).toBe(false)
    expect(transport.getTaskChildren).not.toHaveBeenCalled()
    await act(async () => {
      expect(await result.current.addChild('Grandchild')).toBe(false)
    })
    expect(transport.createTask).not.toHaveBeenCalled()
  })
})

describe('useTaskParent — named parent', () => {
  it('resolves the parent Task rather than exposing an id as a label', async () => {
    const parent = task({ id: PARENT_ID, parent_task_id: null, title: 'Supplier renewal' })
    transport.getTaskById.mockResolvedValue(parent)
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskParent(PARENT_ID), { wrapper })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(transport.getTaskById).toHaveBeenCalledWith(PARENT_ID)
    expect(result.current.parent).toEqual(parent)
  })
})
