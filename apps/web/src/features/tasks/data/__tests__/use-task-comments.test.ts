/**
 * The comments hook, against a mocked transport.
 *
 * Three properties are worth a test and the rest is TanStack Query's job: the flat list becomes a
 * one-level thread, a posted comment is on screen before the server answers and is then replaced
 * by what the server actually stored, and a post that fails takes its own placeholder back out
 * rather than leaving a sentence on screen that was never recorded.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({
  getTaskComments: vi.fn(),
  createTaskComment: vi.fn(),
}))

vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  getTaskComments: transport.getTaskComments,
  createTaskComment: transport.createTaskComment,
}))

import { TaskApiRequestError, type TaskComment } from '@/lib/api/tasks'

import { taskKeys } from '../../model/query-keys'
import { resetTaskCommentUiState, useTaskComments } from '../use-task-comments'

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_TASK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function comment(overrides: Partial<TaskComment> = {}): TaskComment {
  return {
    id: 'comment-1',
    task_id: TASK_ID,
    tenant_id: 'tenant-1',
    parent_comment_id: null,
    body: 'The supplier has not answered yet.',
    author_type: 'user',
    author_user_profile_id: 'profile-1',
    author_agent_id: null,
    author_label: 'Ada Lovelace',
    author_avatar_url: null,
    author_subtitle: 'Operations',
    mentions: [],
    created_at: '2026-09-05T09:00:00.000Z',
    updated_at: '2026-09-05T09:00:00.000Z',
    ...overrides,
  }
}

function harness() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, wrapper }
}

/** A promise the test resolves by hand, so the in-flight window is observable. */
function deferred<T>() {
  let settle!: (value: T) => void
  let fail!: (reason: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  return { promise, settle, fail }
}

beforeEach(() => {
  resetTaskCommentUiState()
  transport.getTaskComments.mockReset()
  transport.createTaskComment.mockReset()
  transport.getTaskComments.mockResolvedValue([])
})

describe('the task comments read', () => {
  it('asks the preserved transport for one task and nests replies under their parent', async () => {
    transport.getTaskComments.mockResolvedValue([
      comment({ id: 'root-1' }),
      comment({ id: 'reply-1', parent_comment_id: 'root-1', body: 'I chased them this morning.' }),
      comment({ id: 'root-2', body: 'Moving this to next week.' }),
    ])

    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskComments(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(transport.getTaskComments).toHaveBeenCalledWith(TASK_ID)
    expect(result.current.thread.map((entry) => entry.id)).toEqual(['root-1', 'root-2'])
    expect(result.current.thread[0]!.replies.map((entry) => entry.id)).toEqual(['reply-1'])
    expect(result.current.count).toBe(3)
  })

  it('states a failed read rather than an empty thread', async () => {
    transport.getTaskComments.mockRejectedValue(
      new TaskApiRequestError('The comments request failed', 500, null)
    )

    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskComments(TASK_ID), { wrapper })

    await waitFor(() => expect(result.current.loadFailed).toBe(true))
    expect(result.current.thread).toEqual([])
  })
})

describe('posting a comment', () => {
  it('appends the comment before the server answers and replaces it with what was stored', async () => {
    const stored = deferred<TaskComment>()
    transport.createTaskComment.mockReturnValue(stored.promise)

    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskComments(TASK_ID), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => result.current.post('  Chasing the supplier today.  '))

    // On screen immediately, marked as not yet a record, and trimmed as it was sent.
    await waitFor(() => expect(result.current.thread).toHaveLength(1))
    expect(result.current.thread[0]!.body).toBe('Chasing the supplier today.')
    expect(result.current.thread[0]!.pending).toBe(true)
    expect(result.current.posting).toBe(true)

    expect(transport.createTaskComment).toHaveBeenCalledWith(TASK_ID, {
      body: 'Chasing the supplier today.',
      parent_comment_id: null,
      mentions: [],
    })

    // The server's row is the one that survives: its id, its author, its instant.
    transport.getTaskComments.mockResolvedValue([
      comment({ id: 'server-1', body: 'Chasing the supplier today.' }),
    ])
    await act(async () => {
      stored.settle(comment({ id: 'server-1', body: 'Chasing the supplier today.' }))
      await stored.promise
    })

    await waitFor(() => expect(result.current.thread[0]!.pending).toBe(false))
    expect(result.current.thread.map((entry) => entry.id)).toEqual(['server-1'])
    expect(result.current.thread[0]!.authorName).toBe('Ada Lovelace')
  })

  it('takes the comment back out and reports the backend code when the post fails', async () => {
    const stored = deferred<TaskComment>()
    transport.createTaskComment.mockReturnValue(stored.promise)

    const { wrapper, queryClient } = harness()
    const { result } = renderHook(() => useTaskComments(TASK_ID), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => result.current.post('This will not land.'))
    await waitFor(() => expect(result.current.thread).toHaveLength(1))
    expect(result.current.posting).toBe(true)

    /* Held open from here on: `onSettled` re-reads the thread, and if that read were free to answer
       right away it could return the same empty thread a rollback would have produced — proving
       nothing about whether `onError` actually removed the placeholder. */
    const refetch = deferred<TaskComment[]>()
    transport.getTaskComments.mockReturnValue(refetch.promise)

    await act(async () => {
      stored.fail(
        new TaskApiRequestError('Forbidden', 403, {
          error: {
            code: 'TASK_UPDATE_FORBIDDEN',
            message: 'This task belongs to someone else',
            retryable: false,
          },
        })
      )
      await stored.promise.catch(() => undefined)
    })

    // The placeholder is gone from the cache before the refetch can answer: only `onError` did that.
    await waitFor(() => expect(queryClient.getQueryData(taskKeys.comments(TASK_ID))).toEqual([]))
    expect(result.current.postFailure).not.toBeNull()
    expect(result.current.thread).toEqual([])
    expect(result.current.postFailure?.messageKey).toBe('errors.TASK_UPDATE_FORBIDDEN')

    await act(async () => {
      refetch.settle([])
      await refetch.promise
    })

    await waitFor(() => expect(result.current.posting).toBe(false))
  })

  it('sends the reply under the comment the reader answered and clears the target', async () => {
    transport.getTaskComments.mockResolvedValue([comment({ id: 'root-1' })])
    transport.createTaskComment.mockResolvedValue(
      comment({ id: 'reply-1', parent_comment_id: 'root-1', body: 'On it.' })
    )

    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskComments(TASK_ID), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => result.current.startReply({ commentId: 'root-1', authorName: 'Ada Lovelace' }))
    expect(result.current.replyTarget?.commentId).toBe('root-1')

    await act(async () => {
      result.current.post('On it.')
    })

    expect(transport.createTaskComment).toHaveBeenCalledWith(TASK_ID, {
      body: 'On it.',
      parent_comment_id: 'root-1',
      mentions: [],
    })
    await waitFor(() => expect(result.current.replyTarget).toBeNull())
  })

  it('sends nothing at all for a draft that is only whitespace', async () => {
    const { wrapper } = harness()
    const { result } = renderHook(() => useTaskComments(TASK_ID), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => result.current.post('   '))

    expect(transport.createTaskComment).not.toHaveBeenCalled()
    expect(result.current.thread).toEqual([])
  })
})

describe('a post that outlives the task it was written against', () => {
  /**
   * Same shape as the steps rollback: the drawer moves to the next task while the post is open, and
   * a failure callback that read the closure's task id emptied the *new* task's thread and left the
   * old one's placeholder marked pending forever. The task rides in the variables.
   */
  it('removes the placeholder from the task it was posted to and leaves the next thread alone', async () => {
    const stored = deferred<TaskComment>()
    transport.createTaskComment.mockReturnValue(stored.promise)
    transport.getTaskComments.mockImplementation(async (id: string) =>
      id === OTHER_TASK_ID ? [comment({ id: 'other-1', task_id: OTHER_TASK_ID })] : []
    )

    const { wrapper, queryClient } = harness()
    const view = renderHook(({ id }: { id: string }) => useTaskComments(id), {
      wrapper,
      initialProps: { id: TASK_ID },
    })
    await waitFor(() => expect(view.result.current.loading).toBe(false))

    act(() => view.result.current.post('Written against the first task.'))
    await waitFor(() => expect(view.result.current.thread).toHaveLength(1))

    view.rerender({ id: OTHER_TASK_ID })
    await waitFor(() => expect(view.result.current.thread.map((e) => e.id)).toEqual(['other-1']))

    await act(async () => {
      stored.fail(new TaskApiRequestError('Forbidden', 403, null))
      await stored.promise.catch(() => undefined)
    })

    // The thread on screen is untouched: no comment removed, nothing left pending.
    await waitFor(() => expect(view.result.current.thread.map((e) => e.id)).toEqual(['other-1']))
    expect(view.result.current.thread[0]!.pending).toBe(false)
    expect(view.result.current.postFailure).toBeNull()

    // The failure landed on the task the reader actually posted to.
    expect(
      (queryClient.getQueryData(['tasks', 'comments', TASK_ID]) as TaskComment[] | undefined) ?? []
    ).toEqual([])
    const back = renderHook(() => useTaskComments(TASK_ID), { wrapper })
    await waitFor(() => expect(back.result.current.postFailure).not.toBeNull())
  })
})
