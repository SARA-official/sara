import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { TaskBulkCommandResponse } from '@sara/contracts'

const transports = vi.hoisted(() => ({
  assignment: vi.fn(),
  delete: vi.fn(),
  move: vi.fn(),
  priority: vi.fn(),
  status: vi.fn(),
}))

vi.mock('@/lib/api/tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/tasks')>()
  return {
    ...actual,
    bulkTaskAssignment: transports.assignment,
    bulkTaskDelete: transports.delete,
    bulkTaskMove: transports.move,
    bulkTaskPriority: transports.priority,
    bulkTaskStatus: transports.status,
  }
})

import { TaskApiRequestError } from '@/lib/api/tasks'
import { useTaskBulkCommand, type TaskBulkVariables } from '../use-task-bulk'

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function response(): TaskBulkCommandResponse {
  return {
    results: [{ id: TASK_ID, ok: true }],
    summary: { requested: 1, succeeded: 1, failed: 0 },
  }
}

function harness() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, wrapper }
}

beforeEach(() => {
  for (const transport of Object.values(transports)) {
    transport.mockReset()
    transport.mockResolvedValue(response())
  }
})

describe('the generic task bulk command', () => {
  it.each([
    {
      name: 'status',
      variables: { kind: 'status', ids: [TASK_ID], status: 'done' },
      transport: transports.status,
      payload: { ids: [TASK_ID], status: 'done' },
    },
    {
      name: 'priority',
      variables: { kind: 'priority', ids: [TASK_ID], priority: 'urgent' },
      transport: transports.priority,
      payload: { ids: [TASK_ID], priority: 'urgent' },
    },
    {
      name: 'assignment',
      variables: {
        kind: 'assignment',
        ids: [TASK_ID],
        assigneeUserProfileId: null,
        assignedAgentId: null,
      },
      transport: transports.assignment,
      payload: {
        ids: [TASK_ID],
        assignee_user_profile_id: null,
        assigned_agent_id: null,
      },
    },
    {
      name: 'move',
      variables: { kind: 'move', ids: [TASK_ID], boardId: null },
      transport: transports.move,
      payload: { ids: [TASK_ID], board_id: null },
    },
    {
      name: 'delete',
      variables: { kind: 'delete', ids: [TASK_ID] },
      transport: transports.delete,
      payload: { ids: [TASK_ID] },
    },
  ])('keeps $name on its canonical one-request transport', async (example) => {
    const onOutcome = vi.fn()
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskBulkCommand({ onOutcome }), { wrapper })

    await act(() => result.current.mutateAsync(example.variables as TaskBulkVariables))

    expect(example.transport).toHaveBeenCalledOnce()
    expect(example.transport).toHaveBeenCalledWith(example.payload, undefined)
    expect(onOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        issued: true,
        outcome: expect.objectContaining({ kind: 'allSucceeded' }),
      }),
      example.variables
    )
  })

  it('reports a structured whole-request priority failure instead of leaving the UI silent', async () => {
    const error = new TaskApiRequestError('Forbidden', 403, {
      error: { code: 'TASK_UPDATE_FORBIDDEN', message: 'Forbidden', retryable: false },
    })
    transports.priority.mockRejectedValueOnce(error)
    const onFailure = vi.fn()
    const onOutcome = vi.fn()
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskBulkCommand({ onFailure, onOutcome }), { wrapper })
    const variables: TaskBulkVariables = {
      kind: 'priority',
      ids: [TASK_ID],
      priority: 'high',
    }

    await act(async () => {
      await expect(result.current.mutateAsync(variables)).rejects.toBe(error)
    })

    expect(onOutcome).not.toHaveBeenCalled()
    expect(onFailure).toHaveBeenCalledWith(
      {
        code: 'TASK_UPDATE_FORBIDDEN',
        messageKey: 'errors.TASK_UPDATE_FORBIDDEN',
        params: {},
        retryable: false,
      },
      variables
    )
  })
})
