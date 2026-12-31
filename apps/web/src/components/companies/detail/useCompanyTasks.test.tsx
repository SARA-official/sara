import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getTaskReadModel } from '@/lib/api/tasks'
import { useCompanyTasks } from './useCompanyTasks'

vi.mock('@/lib/api/tasks', () => ({ getTaskReadModel: vi.fn() }))

function task(id: string) {
  return {
    id,
    parent_task_id: null,
    title: `Task ${id}`,
    description: null,
    status: 'todo' as const,
    priority: 'medium' as const,
    control_state: 'active',
    due_date: null,
    completed_at: null,
    created_at: '2026-10-01T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
    assignee: null,
    user: null,
    agent: null,
    project: { id: 'project-1', label: 'Website relaunch' },
    board: null,
    initiative: null,
    progress: {
      completed: 0,
      total: 0,
      percent: 0,
      label_key: 'tasks.progress.completed' as const,
      label_params: { completed: 0, total: 0, percent: 0 },
    },
    label_keys: [],
  }
}

describe('useCompanyTasks', () => {
  beforeEach(() => vi.mocked(getTaskReadModel).mockReset())

  it('loads every canonical page before exposing company tasks', async () => {
    vi.mocked(getTaskReadModel)
      .mockResolvedValueOnce({
        items: [task('one')],
        page_info: {
          page: 1,
          page_size: 1,
          total: 2,
          total_pages: 2,
          has_next_page: true,
          has_previous_page: false,
        },
      })
      .mockResolvedValueOnce({
        items: [task('two')],
        page_info: {
          page: 2,
          page_size: 1,
          total: 2,
          total_pages: 2,
          has_next_page: false,
          has_previous_page: true,
        },
      })

    const { result } = renderHook(() => useCompanyTasks('company-1'))

    await waitFor(() => expect(result.current.status).toBe('loaded'))
    expect(result.current).toMatchObject({
      status: 'loaded',
      tasks: [
        { id: 'one', company_id: 'company-1', project_id: 'project-1' },
        { id: 'two', company_id: 'company-1', project_id: 'project-1' },
      ],
    })
    expect(getTaskReadModel).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ company_id: 'company-1', page: 2, page_size: 100 }),
      expect.any(AbortSignal)
    )
  })

  it('keeps a short or inconsistent read unknown instead of presenting a partial result', async () => {
    vi.mocked(getTaskReadModel).mockResolvedValueOnce({
      items: [task('one')],
      page_info: {
        page: 1,
        page_size: 100,
        total: 2,
        total_pages: 1,
        has_next_page: false,
        has_previous_page: false,
      },
    })

    const { result } = renderHook(() => useCompanyTasks('company-1'))
    await waitFor(() => expect(result.current.status).toBe('error'))
  })
})
