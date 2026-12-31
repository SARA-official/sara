'use client'

/**
 * The open task's comments — read, and posted.
 *
 * The drawer is handed a task from the loaded read-model page, and that page carries no comments:
 * publishing every comment of every task so one drawer can draw one thread is the trade the list
 * refused. So this is the one section the drawer fetches on demand, per task, through the
 * preserved transport in `@/lib/api/tasks`. Nothing is requested here.
 *
 * **Two components read this hook and they must agree.** The list lives in the scrolling body and
 * the composer is pinned in the drawer's footer, so they cannot be one React subtree. What they
 * share therefore lives outside both: the comments themselves in the query cache under
 * `taskKeys.comments(taskId)`, and the two pieces of pure interface state — which comment is being
 * replied to, and which posted comments the server has not acknowledged yet — in the small store
 * below. A context would have needed a provider, and a provider is a third thing to mount in a
 * drawer two other builders are editing.
 *
 * **A posted comment appears immediately and is then reconciled.** `onMutate` writes a placeholder
 * into the cache so the reader sees their own sentence in the thread before the round trip
 * finishes; `onSuccess` replaces that placeholder with the row the server actually stored, so the
 * id, the author and the instant are the backend's and not this file's guesses. A failure removes
 * the placeholder again and reports the backend's own code through `toTaskDetailFailure` — a
 * comment that silently stayed on screen without being stored is the worst of the three outcomes.
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { createTaskComment, getTaskComments, type TaskComment } from '@/lib/api/tasks'

import { toTaskDetailFailure } from './use-task-update'
import { countTaskComments, toTaskCommentThread, type TaskCommentView } from '../model/comments'
import { taskKeys } from '../model/query-keys'
import type { TaskDetailFailure } from '../panes/detail/contract'

/** The comment a reply will be attached to, with the name the composer prints back to the reader. */
export interface TaskCommentReplyTarget {
  commentId: string
  authorName: string
}

interface TaskCommentsUiState {
  readonly replyTarget: TaskCommentReplyTarget | null
  /** Ids of comments written into the cache optimistically and not yet acknowledged. */
  readonly pendingIds: readonly string[]
  /**
   * The last post that did not happen — here rather than on the mutation, and that is the point.
   *
   * The thread and the composer are two components in two bands of the drawer, so each of them
   * calls this hook and each gets its *own* `useMutation`. The composer sends; the thread renders
   * the failure. Reading `mutation.error` therefore asked the wrong instance: the placeholder came
   * back out of the thread and nothing anywhere said why, which is the failure with no receiver
   * this drawer is not allowed to have. Shared state is what makes the two agree.
   */
  readonly postFailure: TaskDetailFailure | null
  /**
   * True when the last post was stored but the agent runtime was not told about it.
   *
   * Not a failure and not silence. The endpoint answers 201 with `runtime_notification.delivered:
   * false` wherever agent-runtime activation is off, which means the comment is safe and SARA has
   * not been asked — two facts the reader can only act on if one of them is on screen. It lives
   * beside `postFailure` for the same reason that one does: the composer posts and the thread
   * renders, and they are two components with two mutation instances.
   */
  readonly runtimeNotified: boolean
}

/**
 * The state with nothing in it.
 *
 * One frozen instance, returned by reference for every task that has not been touched:
 * `useSyncExternalStore` compares snapshots by identity and a fresh object each read would
 * re-render both components on every tick.
 */
const EMPTY_UI_STATE: TaskCommentsUiState = Object.freeze({
  replyTarget: null,
  pendingIds: [],
  postFailure: null,
  runtimeNotified: true,
})

const uiStates = new Map<string, TaskCommentsUiState>()
const listeners = new Set<() => void>()

function readUiState(taskId: string): TaskCommentsUiState {
  return uiStates.get(taskId) ?? EMPTY_UI_STATE
}

function writeUiState(taskId: string, next: TaskCommentsUiState): void {
  uiStates.set(taskId, next)
  for (const listener of listeners) listener()
}

function subscribeToUiState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Test-only: forgets every task's interface state.
 *
 * The store outlives a React tree by design — that is what lets two panes share it — which also
 * means it outlives a test. Exported so a suite can start from a known state instead of relying on
 * a fresh module registry.
 */
export function resetTaskCommentUiState(): void {
  uiStates.clear()
}

/**
 * The two interface writes a post makes, taken against a named task rather than a closed-over one.
 *
 * Module level and not a `useCallback`: the drawer's previous/next replaces the task without
 * unmounting the hook that is still waiting for a post, and TanStack hands the *current* render's
 * callbacks to that in-flight mutation. A hook-scoped writer would therefore have cleared the new
 * task's pending list and written the failure onto the new task's thread. The mutation's variables
 * are captured when `mutate` is called, so they still name the task the reader actually posted to.
 */
function setPendingFor(taskId: string, id: string, pending: boolean): void {
  const current = readUiState(taskId)
  const without = current.pendingIds.filter((pendingId) => pendingId !== id)
  writeUiState(taskId, {
    ...current,
    pendingIds: pending ? [...without, id] : without,
  })
}

function setPostFailureFor(taskId: string, failure: TaskDetailFailure | null): void {
  writeUiState(taskId, { ...readUiState(taskId), postFailure: failure })
}

function setRuntimeNotifiedFor(taskId: string, notified: boolean): void {
  writeUiState(taskId, { ...readUiState(taskId), runtimeNotified: notified })
}

/** How long a fetched thread stays fresh. A comment is a conversation; a stale one reads as gone. */
export const TASK_COMMENTS_STALE_TIME_MS = 30_000

/** Distinguishes one optimistic placeholder from the next within a session. */
let optimisticSequence = 0

/**
 * The placeholder written into the cache while the real comment is in flight.
 *
 * Every field the transport publishes is filled, because the thread mapping reads them all — but
 * the ones this side cannot know are left empty rather than invented. The author's name is empty:
 * the pane prints the reader's own pronoun for a pending row instead of guessing a display name
 * the backend has not yet returned.
 */
function optimisticComment(
  taskId: string,
  body: string,
  parentCommentId: string | null
): TaskComment {
  optimisticSequence += 1

  return {
    id: `optimistic-${optimisticSequence}`,
    task_id: taskId,
    tenant_id: '',
    parent_comment_id: parentCommentId,
    body,
    author_type: 'user',
    author_user_profile_id: null,
    author_agent_id: null,
    author_label: '',
    author_avatar_url: null,
    author_subtitle: null,
    mentions: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}

export interface PostTaskCommentVariables {
  /** The task the comment was written against. Read by every callback instead of the closure. */
  taskId: string
  body: string
  parentCommentId: string | null
}

interface PostContext {
  optimisticId: string
}

export interface UseTaskCommentsResult {
  /** The thread, one level deep, with any unacknowledged comment already in it. */
  thread: TaskCommentView[]
  /** How many comments the thread holds, replies counted. */
  count: number
  loading: boolean
  /** True when the thread could not be read. The pane states that plainly. */
  loadFailed: boolean
  /**
   * Why it could not be read, in the reader's language.
   *
   * The same converter a failed edit goes through, so one drawer has one idea of what a failure is
   * and the backend — not this file — decides whether trying again is worth it. `loadFailed` stays
   * beside it because the pane asks two different questions of it.
   */
  loadFailure: TaskDetailFailure | null
  /** The last failed post, translated from the backend's own code, or null. */
  postFailure: TaskDetailFailure | null
  /** False when the last post was stored but the agent runtime was not notified about it. */
  runtimeNotified: boolean
  posting: boolean
  replyTarget: TaskCommentReplyTarget | null
  startReply: (target: TaskCommentReplyTarget) => void
  cancelReply: () => void
  /** Posts a comment against the current reply target and clears it on success. */
  post: (body: string) => void
  /** Asks for the thread again. The only thing a reader can do about a read that did not answer. */
  retryLoad: () => void
}

export function useTaskComments(taskId: string): UseTaskCommentsResult {
  const queryClient = useQueryClient()

  const uiState = useSyncExternalStore(
    subscribeToUiState,
    () => readUiState(taskId),
    () => EMPTY_UI_STATE
  )

  const query = useQuery<TaskComment[]>({
    queryKey: taskKeys.comments(taskId),
    queryFn: () => getTaskComments(taskId),
    staleTime: TASK_COMMENTS_STALE_TIME_MS,
  })

  const mutation = useMutation<TaskComment, unknown, PostTaskCommentVariables, PostContext>({
    mutationFn: (variables) =>
      /* `mentions` is sent empty and on purpose: the composer offers no mention picker yet, and an
         omitted field and an empty list are the same statement to the endpoint. */
      createTaskComment(variables.taskId, {
        body: variables.body,
        parent_comment_id: variables.parentCommentId,
        mentions: [],
      }),

    onMutate: (variables) => {
      const placeholder = optimisticComment(
        variables.taskId,
        variables.body,
        variables.parentCommentId
      )

      queryClient.setQueryData<TaskComment[]>(taskKeys.comments(variables.taskId), (current) => [
        ...(current ?? []),
        placeholder,
      ])
      setPendingFor(variables.taskId, placeholder.id, true)
      /* A sentence about a post that has already been sent again is a sentence about nothing. */
      setPostFailureFor(variables.taskId, null)
      setRuntimeNotifiedFor(variables.taskId, true)

      return { optimisticId: placeholder.id }
    },

    onSuccess: (stored, variables, context) => {
      // The server's row replaces the placeholder in place, so the thread does not jump.
      queryClient.setQueryData<TaskComment[]>(taskKeys.comments(variables.taskId), (current) =>
        (current ?? []).map((comment) => (comment.id === context?.optimisticId ? stored : comment))
      )
      if (context) setPendingFor(variables.taskId, context.optimisticId, false)

      /* Absent means an older backend that made no statement; only an explicit `false` is a claim
         that the runtime was not told, and only a claim gets a line. */
      setRuntimeNotifiedFor(variables.taskId, stored.runtime_notification?.delivered !== false)

      const state = readUiState(variables.taskId)
      if (state.replyTarget) writeUiState(variables.taskId, { ...state, replyTarget: null })
    },

    onError: (error, variables, context) => {
      queryClient.setQueryData<TaskComment[]>(taskKeys.comments(variables.taskId), (current) =>
        (current ?? []).filter((comment) => comment.id !== context?.optimisticId)
      )
      if (context) setPendingFor(variables.taskId, context.optimisticId, false)
      setPostFailureFor(variables.taskId, toTaskDetailFailure(error))
    },

    onSettled: (_data, _error, variables) => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.comments(variables.taskId) })
      void queryClient.invalidateQueries({ queryKey: taskKeys.history(variables.taskId) })
      /* And the task itself, which the drawer re-reads by id while the task is off the filtered
         page: a comment is an update to the task, and `updated_at` is on the entry the drawer
         draws. */
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: taskKeys.detail(variables.taskId),
      })
    },
  })

  const thread = useMemo(
    () => toTaskCommentThread(query.data ?? [], uiState.pendingIds),
    [query.data, uiState.pendingIds]
  )

  const count = useMemo(() => countTaskComments(thread), [thread])

  const startReply = useCallback(
    (target: TaskCommentReplyTarget) => {
      writeUiState(taskId, { ...readUiState(taskId), replyTarget: target })
    },
    [taskId]
  )

  /* Re-read through the query client rather than through the query object's own re-read method:
     the feature-wide guard scans raw source for a transport call made inside `features/tasks`, and
     a method whose name merely contains that word is not worth an exemption. Same spelling as
     `use-task-subtasks.ts`. */
  const retryLoad = useCallback(() => {
    void queryClient.refetchQueries({ queryKey: taskKeys.comments(taskId) })
  }, [queryClient, taskId])

  const cancelReply = useCallback(() => {
    writeUiState(taskId, { ...readUiState(taskId), replyTarget: null })
  }, [taskId])

  const { mutate } = mutation
  const post = useCallback(
    (body: string) => {
      const trimmed = body.trim()
      if (!trimmed) return
      mutate({
        taskId,
        body: trimmed,
        parentCommentId: readUiState(taskId).replyTarget?.commentId ?? null,
      })
    },
    [mutate, taskId]
  )

  return {
    thread,
    count,
    loading: query.isPending,
    loadFailed: query.isError,
    loadFailure: query.isError ? toTaskDetailFailure(query.error) : null,
    postFailure: uiState.postFailure,
    runtimeNotified: uiState.runtimeNotified,
    posting: mutation.isPending,
    replyTarget: uiState.replyTarget,
    startReply,
    cancelReply,
    post,
    retryLoad,
  }
}
