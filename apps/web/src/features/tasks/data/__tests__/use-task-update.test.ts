import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test' })),
}))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.test' }))

import { TaskApiRequestError } from '@/lib/api/tasks'
import type { TaskBoard } from '@/lib/api/task-boards'
import { taskKeys, type TaskListFilters } from '../../model/query-keys'
import { toTaskDetailView, type TaskDetailView, type TaskPageView } from '../../model/read-model'
import { taskItem } from '../../model/__tests__/fixtures'
import { useTaskUpdate } from '../use-task-update'

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function harness() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  })
  const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, invalidateQueries, wrapper }
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockResolvedValue(httpResponse(200, { id: TASK_ID }))
})

function httpResponse(status: number, payload: unknown, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: vi.fn(async () => payload),
  } as unknown as Response
}

describe('the task detail update command', () => {
  it('sets priority through the canonical single-task update transport', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })

    await act(() => result.current.mutateAsync({ taskId: TASK_ID, patch: { priority: 'urgent' } }))

    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.test/api/tasks/${TASK_ID}`,
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ priority: 'urgent' }) })
    )
  })

  it('sets a due date without changing any other field', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })
    const dueDate = '2026-09-01T00:00:00.000Z'

    await act(() => result.current.mutateAsync({ taskId: TASK_ID, patch: { due_date: dueDate } }))

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ due_date: dueDate })
  })

  it('preserves null as an explicit due-date clear and refreshes the read model', async () => {
    const { invalidateQueries, wrapper } = harness()
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })

    await act(() => result.current.mutateAsync({ taskId: TASK_ID, patch: { due_date: null } }))

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ due_date: null })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['tasks', 'list'] })
  })

  it.each([
    {
      name: 'authorization denial',
      status: 403,
      payload: {
        error: {
          code: 'TASK_UPDATE_FORBIDDEN',
          message: 'Forbidden',
          retryable: false,
        },
        trace_id: 'trace-forbidden',
      },
      expected: {
        messageKey: 'errors.TASK_UPDATE_FORBIDDEN',
        params: {},
        retryable: false,
      },
    },
    {
      name: 'conflict',
      status: 409,
      payload: {
        error: { code: 'TASK_CONFLICT', message: 'Changed', retryable: true },
      },
      expected: { messageKey: 'errors.TASK_CONFLICT', params: {}, retryable: true },
    },
    {
      name: 'server failure',
      status: 500,
      payload: {
        error: { code: 'TASK_UPDATE_FAILED', message: 'Failed', retryable: true },
      },
      expected: { messageKey: 'errors.TASK_UPDATE_FAILED', params: {}, retryable: true },
    },
  ])('preserves the structured $name response for drawer feedback', async (example) => {
    fetchMock.mockResolvedValueOnce(httpResponse(example.status, example.payload))
    const onFailure = vi.fn()
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskUpdate({ onFailure }), { wrapper })
    const variables = { taskId: TASK_ID, patch: { priority: 'high' as const } }

    await act(async () => {
      await expect(result.current.mutateAsync(variables)).rejects.toBeInstanceOf(
        TaskApiRequestError
      )
    })

    expect(onFailure).toHaveBeenCalledWith(example.expected, variables)
  })

  it('reports a network failure as a retryable request failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const onFailure = vi.fn()
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskUpdate({ onFailure }), { wrapper })
    const variables = { taskId: TASK_ID, patch: { due_date: null } }

    await act(async () => {
      await expect(result.current.mutateAsync(variables)).rejects.toThrow('Failed to fetch')
    })

    expect(onFailure).toHaveBeenCalledWith(
      {
        messageKey: 'errors.TASK_REQUEST_FAILED',
        params: {},
        retryable: true,
      },
      variables
    )
  })
})

describe('the primary Board change', () => {
  const BOARD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  function pageWithBoard(board: TaskDetailView['board']): TaskPageView {
    return {
      items: [{ ...toTaskDetailView(taskItem({ id: TASK_ID })), board }],
      pageInfo: {
        page: 1,
        pageSize: 25,
        total: 1,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    }
  }

  function seed(queryClient: QueryClient, board: TaskDetailView['board']): readonly unknown[] {
    queryClient.setQueryData(taskKeys.boards(), [
      { id: BOARD_ID, name: 'Delivery' } as unknown as TaskBoard,
    ])
    const key = taskKeys.list({ page: 1 } as unknown as TaskListFilters)
    queryClient.setQueryData(key, pageWithBoard(board))
    return key
  }

  const noBoard = { present: false as const, placeholderKey: 'tasks.relations.noBoard' }

  it('sends board_id and nothing else', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })

    await act(() => result.current.mutateAsync({ taskId: TASK_ID, patch: { board_id: BOARD_ID } }))

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ board_id: BOARD_ID })
  })

  it('preserves null as an explicit "take it off every Board"', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })

    await act(() => result.current.mutateAsync({ taskId: TASK_ID, patch: { board_id: null } }))

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ board_id: null })
  })

  it('names the new Board in the cached page before the server has answered', async () => {
    const { queryClient, wrapper } = harness()
    const key = seed(queryClient, noBoard)
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })

    /* Held open: if the assertion below ran only after the request settled, it could not tell an
       optimistic write from a write that never happened at all. */
    let release: (response: Response) => void = () => undefined
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        })
    )

    act(() => {
      result.current.mutate({ taskId: TASK_ID, patch: { board_id: BOARD_ID } })
    })

    await waitFor(() =>
      expect(queryClient.getQueryData<TaskPageView>(key)?.items[0].board).toEqual({
        present: true,
        id: BOARD_ID,
        label: 'Delivery',
      })
    )
    expect(result.current.isPending).toBe(true)

    await act(async () => {
      release(httpResponse(200, { id: TASK_ID }))
      await Promise.resolve()
    })

    await waitFor(() => expect(result.current.isPending).toBe(false))
  })

  it('rolls the page back to the Board it had when the change is refused', async () => {
    const { queryClient, wrapper } = harness()
    const before = { present: true as const, id: BOARD_ID, label: 'Delivery' }
    const key = seed(queryClient, before)
    fetchMock.mockResolvedValue(httpResponse(500, { error: { code: 'TASK_UPDATE_FAILED' } }))
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })

    await act(async () => {
      await result.current
        .mutateAsync({ taskId: TASK_ID, patch: { board_id: null } })
        .catch(() => undefined)
    })

    expect(queryClient.getQueryData<TaskPageView>(key)?.items[0].board).toEqual(before)
  })

  it('leaves the cached page alone for an edit that is not a Board change', async () => {
    const { queryClient, wrapper } = harness()
    const before = { present: true as const, id: BOARD_ID, label: 'Delivery' }
    const key = seed(queryClient, before)
    const page = queryClient.getQueryData<TaskPageView>(key)
    const { result } = renderHook(() => useTaskUpdate(), { wrapper })

    await act(() => result.current.mutateAsync({ taskId: TASK_ID, patch: { title: 'Renamed' } }))

    expect(queryClient.getQueryData<TaskPageView>(key)).toBe(page)
  })
})
