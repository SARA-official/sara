/**
 * The drawer's step list: what it reads, what it writes, and what it puts back when a write fails.
 *
 * Driven through a stubbed global transport rather than a mocked `@/lib/api/tasks`, following
 * `use-task-update.test.ts`: the request the backend actually receives is part of the contract this
 * hook owes, and a mocked module would let a wrong body pass.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test' })),
}))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.test' }))

import type { TaskSubtask } from '@/lib/api/tasks'

import { taskKeys } from '../../model/query-keys'
import { useTaskSteps } from '../use-task-subtasks'

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_TASK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const STEP_ONE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const STEP_TWO = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function subtask(overrides: Partial<TaskSubtask> = {}): TaskSubtask {
  return {
    id: STEP_ONE,
    task_id: TASK_ID,
    tenant_id: 'tenant-1',
    title: 'Call the supplier',
    completed: false,
    status: 'pending',
    control_state: 'active',
    blocked_reason: null,
    sort_order: 0,
    assignee_user_profile_id: null,
    due_date: null,
    started_at: null,
    completed_at: null,
    created_at: '2026-09-01T09:00:00.000Z',
    updated_at: '2026-09-01T09:00:00.000Z',
    ...overrides,
  }
}

function httpResponse(status: number, payload: unknown, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: vi.fn(async () => payload),
  } as unknown as Response
}

function harness() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false, gcTime: 0 } },
  })
  const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, invalidateQueries, wrapper }
}

/** The list the transport answers with, for every request until the test says otherwise. */
function answerList(list: TaskSubtask[]) {
  fetchMock.mockResolvedValue(httpResponse(200, list))
}

/**
 * A transport that tells reads and commands apart.
 *
 * Every command here is followed by an invalidation, so a mock that answered every call with the
 * command's own response would hand the refetch a single object where the list belongs. The reads
 * carry no `method`; the commands do.
 */
function answerCommandThenList(commandResponse: Response, list: TaskSubtask[]) {
  let served = false
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method && !served) {
      served = true
      return commandResponse
    }
    return httpResponse(200, list)
  })
}

/** The same, with the command left in flight until the test releases it. */
function answerCommandLater(list: TaskSubtask[]) {
  let release: (response: Response) => void = () => undefined
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (!init?.method) return httpResponse(200, list)
    return new Promise<Response>((resolve) => {
      release = resolve
    })
  })
  return (response: Response) => release(response)
}

/**
 * As `answerCommandLater`, but the read `onSettled` fires afterwards is held open too, released
 * separately.
 *
 * A command's `onSettled` re-reads the list. If that refetch is free to answer as soon as the
 * command does, it can produce the exact array a rollback would have written — the test could not
 * then tell a genuine `onError` restore from no restore at all, only a refetch that happened to
 * agree with it. Holding both open makes the window between them observable: whatever the cache
 * holds after the command settles but before the refetch answers came from `onError`, nowhere else.
 */
function answerCommandAndListReadLater(): {
  releaseCommand: (response: Response) => void
  releaseListRead: (list: TaskSubtask[]) => void
} {
  let releaseCommand: (response: Response) => void = () => undefined
  let releaseListRead: (list: TaskSubtask[]) => void = () => undefined
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (!init?.method) {
      return new Promise<Response>((resolve) => {
        releaseListRead = (list) => resolve(httpResponse(200, list))
      })
    }
    return new Promise<Response>((resolve) => {
      releaseCommand = resolve
    })
  })
  return {
    releaseCommand: (response) => releaseCommand(response),
    releaseListRead: (list) => releaseListRead(list),
  }
}

async function loadedSteps(list: TaskSubtask[]) {
  answerList(list)
  const { wrapper, invalidateQueries, queryClient } = harness()
  const view = renderHook(() => useTaskSteps(TASK_ID), { wrapper })
  await waitFor(() => expect(view.result.current.loading).toBe(false))
  return { ...view, invalidateQueries, queryClient }
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

describe('useTaskSteps — reading', () => {
  it('reads the task’s steps and publishes only id, title and done', async () => {
    const { result } = await loadedSteps([subtask()])

    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.test/api/tasks/${TASK_ID}/subtasks`,
      expect.anything()
    )
    expect(result.current.steps).toStrictEqual([
      { id: STEP_ONE, title: 'Call the supplier', done: false },
    ])
  })

  it('renders the backend’s rank, not the array’s arrival order', async () => {
    const { result } = await loadedSteps([
      subtask({ id: STEP_TWO, title: 'Second', sort_order: 2 }),
      subtask({ id: STEP_ONE, title: 'First', sort_order: 1 }),
    ])

    expect(result.current.steps.map((step) => step.title)).toStrictEqual(['First', 'Second'])
  })

  it('reports a read that failed as a load failure, with nothing to show', async () => {
    fetchMock.mockResolvedValue(httpResponse(500, { error: 'boom' }, 'Server Error'))
    const { wrapper } = harness()

    const { result } = renderHook(() => useTaskSteps(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.loadFailure).not.toBeNull())
    expect(result.current.steps).toStrictEqual([])
    expect(result.current.loadFailure?.messageKey).toBeTruthy()
  })
})

describe('useTaskSteps — toggling', () => {
  it('ticks the step while the command is still in flight, and keeps the tick', async () => {
    const { result } = await loadedSteps([subtask()])

    const release = answerCommandLater([subtask({ completed: true })])
    act(() => result.current.toggleStep(result.current.steps[0]!))

    /* The tick lands before the server has answered — that is the whole point of the optimistic
       write, and it is asserted while the request is provably still open. */
    await waitFor(() => expect(result.current.steps[0]?.done).toBe(true))
    expect(result.current.busy).toBe(true)

    await act(async () => release(httpResponse(200, subtask({ completed: true }))))

    await waitFor(() => expect(result.current.busy).toBe(false))
    expect(result.current.steps[0]?.done).toBe(true)
  })

  it('sends the opposite of what it shows', async () => {
    const { result } = await loadedSteps([subtask({ completed: true })])

    answerCommandThenList(httpResponse(200, subtask()), [subtask()])
    act(() => result.current.toggleStep(result.current.steps[0]!))
    await waitFor(() => expect(result.current.busy).toBe(false))

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe(`https://api.test/api/tasks/${TASK_ID}/subtasks/${STEP_ONE}`)
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(String(init.body))).toMatchObject({ completed: false })
  })

  it('puts the tick back and states the failure when the server refuses', async () => {
    const { result, queryClient } = await loadedSteps([subtask()])

    const commands = answerCommandAndListReadLater()
    act(() => result.current.toggleStep(result.current.steps[0]!))

    await waitFor(() => expect(result.current.steps[0]?.done).toBe(true))
    expect(result.current.busy).toBe(true)

    await act(async () => {
      commands.releaseCommand(httpResponse(403, { error: { code: 'FORBIDDEN' } }, 'Forbidden'))
      await Promise.resolve()
    })

    /* The rollback must be visible before the follow-up read can answer: nothing has released it
       yet, so this can only be `onError` restoring the pre-toggle snapshot, not the refetch. */
    await waitFor(() =>
      expect(queryClient.getQueryData(taskKeys.subtasks(TASK_ID))).toStrictEqual([
        { id: STEP_ONE, title: 'Call the supplier', done: false },
      ])
    )
    expect(result.current.failure?.messageKey).toBeTruthy()

    await act(async () => {
      commands.releaseListRead([subtask()])
      await Promise.resolve()
    })

    await waitFor(() => expect(result.current.busy).toBe(false))
    expect(result.current.steps[0]?.done).toBe(false)
  })
})

describe('useTaskSteps — adding and removing', () => {
  it('posts the title alone and re-reads the page whose progress it changed', async () => {
    const { result, invalidateQueries } = await loadedSteps([])

    answerCommandThenList(httpResponse(201, subtask({ title: 'Draft the reply' })), [
      subtask({ title: 'Draft the reply' }),
    ])
    act(() => result.current.addStep('Draft the reply'))
    await waitFor(() => expect(result.current.busy).toBe(false))

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe(`https://api.test/api/tasks/${TASK_ID}/subtasks`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toMatchObject({ title: 'Draft the reply' })

    /* Three keys: the step list this section draws, the read-model page that owns the count above
       it, and the history — adding a step is an event "What happened" draws, and invalidating
       `lists()` alone never reached it. The count is the backend's; nothing here recomputes it. */
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: taskKeys.subtasks(TASK_ID) })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: taskKeys.lists() })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: taskKeys.history(TASK_ID) })
  })

  it('deletes one step and re-reads both keys', async () => {
    const { result, invalidateQueries } = await loadedSteps([subtask()])

    answerCommandThenList(httpResponse(204, null), [])
    act(() => result.current.removeStep(result.current.steps[0]!))
    await waitFor(() => expect(result.current.busy).toBe(false))

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe(`https://api.test/api/tasks/${TASK_ID}/subtasks/${STEP_ONE}`)
    expect(init.method).toBe('DELETE')
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: taskKeys.lists() })
  })

  it('states a create that did not happen', async () => {
    const { result } = await loadedSteps([])

    answerCommandThenList(httpResponse(500, { error: 'boom' }, 'Server Error'), [])
    act(() => result.current.addStep('Draft the reply'))

    await waitFor(() => expect(result.current.failure).not.toBeNull())
  })

  it('clears the last failure when the next command is issued', async () => {
    const { result } = await loadedSteps([])

    answerCommandThenList(httpResponse(500, { error: 'boom' }, 'Server Error'), [])
    act(() => result.current.addStep('One'))
    await waitFor(() => expect(result.current.failure).not.toBeNull())

    answerCommandThenList(httpResponse(201, subtask({ title: 'Two' })), [subtask({ title: 'Two' })])
    act(() => result.current.addStep('Two'))

    expect(result.current.failure).toBeNull()
  })
})

describe('useTaskSteps — a command that outlives the task it was issued against', () => {
  /**
   * The drawer's previous/next replaces the task in place, so a toggle can be in flight against one
   * task while the hook is already reading the next one. TanStack hands the *current* render's
   * callbacks to that running mutation, so a rollback that read `taskId` from the closure wrote the
   * first task's pre-toggle snapshot into the second task's step list — a task's steps replaced by
   * another task's, with no failure anywhere near it. The task travels in the variables now.
   */
  it('rolls back onto the task it was issued against, not the one now on screen', async () => {
    const stepA = subtask({ id: STEP_ONE, title: 'A step' })
    const stepB = subtask({ id: STEP_TWO, title: 'B step', task_id: OTHER_TASK_ID })

    let releaseCommand: (response: Response) => void = () => undefined
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method) {
        return new Promise<Response>((resolve) => {
          releaseCommand = resolve
        })
      }
      return httpResponse(200, url.includes(OTHER_TASK_ID) ? [stepB] : [stepA])
    })

    /* gcTime is generous here and nowhere else: the assertion is about what is left in *both*
       caches after the drawer has moved on, and a zero gcTime collects the first one on unmount. */
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false }, queries: { retry: false, gcTime: Infinity } },
    })
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: queryClient }, children)

    const view = renderHook(({ id }: { id: string }) => useTaskSteps(id), {
      wrapper,
      initialProps: { id: TASK_ID },
    })
    await waitFor(() => expect(view.result.current.loading).toBe(false))

    act(() => view.result.current.toggleStep(view.result.current.steps[0]!))
    await waitFor(() =>
      expect(queryClient.getQueryData(taskKeys.subtasks(TASK_ID))).toStrictEqual([
        { id: STEP_ONE, title: 'A step', done: true },
      ])
    )

    // The reader presses "next" while the toggle is still open.
    view.rerender({ id: OTHER_TASK_ID })
    await waitFor(() =>
      expect(queryClient.getQueryData(taskKeys.subtasks(OTHER_TASK_ID))).toStrictEqual([
        { id: STEP_TWO, title: 'B step', done: false },
      ])
    )

    await act(async () => {
      releaseCommand(httpResponse(403, { error: { code: 'FORBIDDEN' } }, 'Forbidden'))
      await Promise.resolve()
    })

    // The task now on screen never held the other task's steps.
    await waitFor(() =>
      expect(queryClient.getQueryData(taskKeys.subtasks(TASK_ID))).toStrictEqual([
        { id: STEP_ONE, title: 'A step', done: false },
      ])
    )
    expect(queryClient.getQueryData(taskKeys.subtasks(OTHER_TASK_ID))).toStrictEqual([
      { id: STEP_TWO, title: 'B step', done: false },
    ])
  })
})
