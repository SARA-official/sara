/**
 * The drawer's by-id re-read.
 *
 * Two properties are the whole point of the hook and both are asserted rather than trusted: it asks
 * the read model — the same projection the page comes from, so `dueTone`, `labelKeys` and the
 * relation labels stay the backend's classification — and it asks for nothing while the open task
 * is still on the loaded page, because the page is already the answer then.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getTaskReadModel: vi.fn() }))

vi.mock('@/lib/api/tasks', () => ({ getTaskReadModel: api.getTaskReadModel }))

import { taskItem, taskPage } from '../../model/__tests__/fixtures'
import { taskKeys } from '../../model/query-keys'
import { useTaskReadModelItem } from '../use-task-read-model-item'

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
  api.getTaskReadModel.mockReset()
  api.getTaskReadModel.mockResolvedValue(taskPage([taskItem({ id: TASK_ID })]))
})

describe('one task, re-read through the read model by id', () => {
  it('asks for exactly that id and for no other narrowing', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskReadModelItem(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(api.getTaskReadModel).toHaveBeenCalledTimes(1)
    const [query] = api.getTaskReadModel.mock.calls[0]
    expect(query).toEqual({ task_ids: [TASK_ID], page_size: 1 })
  })

  it('hands over the backend-classified view rather than a locally built one', async () => {
    const item = taskItem({
      id: TASK_ID,
      priority: 'urgent',
      due_date: '2026-08-01T09:00:00.000Z',
      label_keys: ['tasks.labels.overdue'],
      board: { id: '11111111-1111-4111-8111-111111111111', label: 'Launch' },
    })
    api.getTaskReadModel.mockResolvedValue(taskPage([item]))

    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskReadModelItem(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toMatchObject({
      id: TASK_ID,
      priority: 'urgent',
      labelKeys: ['tasks.labels.overdue'],
      board: { present: true, id: '11111111-1111-4111-8111-111111111111', label: 'Launch' },
    })
    /* The tone is derived from the published label, not from comparing the date to today. */
    expect(result.current.data?.dueTone).toBe('overdue')
  })

  it('caches under the reserved detail key, which every drawer mutation invalidates', async () => {
    const { queryClient, wrapper } = harness()
    const { result } = renderHook(() => useTaskReadModelItem(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(queryClient.getQueryData(taskKeys.detail(TASK_ID))).toMatchObject({ id: TASK_ID })
    expect(taskKeys.detail(TASK_ID)[0]).toBe(taskKeys.all[0])
  })

  it('asks for nothing while the open task is still on the loaded page', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskReadModelItem(null), { wrapper })

    await waitFor(() => expect(result.current.fetchStatus).toBe('idle'))
    expect(api.getTaskReadModel).not.toHaveBeenCalled()
  })

  it('stays idle when a caller disables it even though it has an id', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskReadModelItem(TASK_ID, { enabled: false }), {
      wrapper,
    })

    await waitFor(() => expect(result.current.fetchStatus).toBe('idle'))
    expect(api.getTaskReadModel).not.toHaveBeenCalled()
  })

  it('publishes null for a task this tenant has none of, rather than an error', async () => {
    api.getTaskReadModel.mockResolvedValue(taskPage([]))
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskReadModelItem(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toBeNull()
  })

  it('reports a transport failure rather than an empty task', async () => {
    api.getTaskReadModel.mockRejectedValue(new Error('gone'))
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskReadModelItem(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
  })
})
