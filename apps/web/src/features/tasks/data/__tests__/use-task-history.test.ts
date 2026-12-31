import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getTaskHistory: vi.fn() }))

vi.mock('@/lib/api/tasks', () => ({ getTaskHistory: api.getTaskHistory }))

import { taskKeys } from '../../model/query-keys'
import { useTaskHistory } from '../use-task-history'

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function harness() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, wrapper }
}

beforeEach(() => {
  api.getTaskHistory.mockReset()
  api.getTaskHistory.mockResolvedValue([])
})

describe('one task history, read through the preserved transport', () => {
  it('asks the transport for exactly the task it was given', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskHistory(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(api.getTaskHistory).toHaveBeenCalledWith(TASK_ID)
  })

  it('caches under the feature key factory, so one invalidation reaches it', async () => {
    const { queryClient, wrapper } = harness()
    const { result } = renderHook(() => useTaskHistory(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(queryClient.getQueryData(taskKeys.history(TASK_ID))).toEqual([])
    expect(taskKeys.history(TASK_ID)[0]).toBe(taskKeys.all[0])
  })

  it('asks for nothing while no drawer names a task', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskHistory(null), { wrapper })

    await waitFor(() => expect(result.current.fetchStatus).toBe('idle'))
    expect(api.getTaskHistory).not.toHaveBeenCalled()
  })

  it('reports a transport failure rather than an empty history', async () => {
    api.getTaskHistory.mockRejectedValue(new Error('gone'))
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskHistory(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
  })
})
