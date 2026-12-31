import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getTaskResults: vi.fn(),
  getTaskResultValidation: vi.fn(),
}))

vi.mock('@/lib/api/tasks', () => ({
  getTaskResults: api.getTaskResults,
  getTaskResultValidation: api.getTaskResultValidation,
}))

import { taskKeys } from '../../model/query-keys'
import { useTaskResultValidation, useTaskResults } from '../use-task-results'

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
  api.getTaskResults.mockReset()
  api.getTaskResultValidation.mockReset()
  api.getTaskResults.mockResolvedValue([])
  api.getTaskResultValidation.mockResolvedValue({ missing_sections: [] })
})

describe('the results of one task', () => {
  it('reads them through the preserved transport, under the feature key factory', async () => {
    const { queryClient, wrapper } = harness()
    const { result } = renderHook(() => useTaskResults(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(api.getTaskResults).toHaveBeenCalledWith(TASK_ID)
    expect(queryClient.getQueryData(taskKeys.results(TASK_ID))).toEqual([])
  })

  it('asks for nothing while no drawer names a task', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskResults(null), { wrapper })

    await waitFor(() => expect(result.current.fetchStatus).toBe('idle'))
    expect(api.getTaskResults).not.toHaveBeenCalled()
  })
})

describe('the backend judgement on a result', () => {
  it('is a second cache entry, so re-reading one does not force the other', async () => {
    const { queryClient, wrapper } = harness()
    const { result } = renderHook(() => useTaskResultValidation(TASK_ID, true), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(api.getTaskResultValidation).toHaveBeenCalledWith(TASK_ID)
    expect(queryClient.getQueryData(taskKeys.resultValidation(TASK_ID))).toBeDefined()
    expect(taskKeys.resultValidation(TASK_ID)).not.toEqual(taskKeys.results(TASK_ID))
  })

  it('is not asked for while there is no result to judge', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskResultValidation(TASK_ID, false), { wrapper })

    await waitFor(() => expect(result.current.fetchStatus).toBe('idle'))
    expect(api.getTaskResultValidation).not.toHaveBeenCalled()
  })
})
