'use client'

/**
 * Updates the editable properties published by the Tasks detail drawer.
 *
 * The drawer reads from the route's one read-model page, so a successful edit invalidates that
 * page rather than writing a second detail cache. `due_date: null` is preserved as an explicit
 * clear command; omitting the field means "leave it unchanged" and is a different mutation.
 *
 * `title` and `description` travel the same way. `description: ''` is a cleared description rather
 * than a missing one, because the route's update schema types the field as a string with no null:
 * the empty string is the store's own representation of "there is none" and the drawer sends that
 * rather than inventing a second one.
 */

import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'

import { updateTask, type Task, type UpdateTaskInput } from '@/lib/api/tasks'
import type { TaskBoard } from '@/lib/api/task-boards'

import { toTaskAppError } from './api-errors'
import { taskKeys } from '../model/query-keys'
import { TASK_RELATION_PLACEHOLDER_KEY, type TaskPageView } from '../model/read-model'
import { toTranslationValues } from '../model/translation-values'
import type { TaskDetailFailure } from '../panes/detail/contract'

export type TaskPropertyUpdate = Pick<
  UpdateTaskInput,
  'board_id' | 'description' | 'due_date' | 'priority' | 'title' | 'runs_per_day_limit'
>

export interface TaskUpdateVariables {
  taskId: string
  patch: TaskPropertyUpdate
}

/**
 * The optimistic frame for a Board change, and only for a Board change.
 *
 * A Board move is the one property edit whose consequence is structural: the card leaves the
 * filtered page, so waiting for the refetch means the reader watches the old Board's name sit in
 * the row while the request is in flight. The other properties are drawn from the same row the
 * drawer already keeps a draft of, and writing them into the cache as well would give each of them
 * a second source of truth to disagree with.
 *
 * The Board's *name* comes from the boards cache the drawer itself reads (`taskKeys.boards()`), so
 * nothing here invents a label. When the chosen Board is not in that cache the frame is skipped
 * rather than guessed: an unnamed Board would render as an id, which UI-004 forbids.
 */
export function applyOptimisticBoard(
  page: TaskPageView,
  taskId: string,
  boardId: string | null,
  boards: readonly TaskBoard[]
): TaskPageView {
  const index = page.items.findIndex((item) => item.id === taskId)
  if (index < 0) return page

  const board = boardId === null ? null : (boards.find((entry) => entry.id === boardId) ?? null)
  if (boardId !== null && !board) return page

  const items = [...page.items]
  items[index] = {
    ...items[index],
    board: board
      ? { present: true, id: board.id, label: board.name }
      : { present: false, placeholderKey: TASK_RELATION_PLACEHOLDER_KEY.board },
  }
  return { items, pageInfo: page.pageInfo }
}

interface TaskUpdateContext {
  snapshot: Array<[readonly unknown[], TaskPageView | undefined]>
}

function snapshotLists(queryClient: QueryClient): TaskUpdateContext['snapshot'] {
  return queryClient
    .getQueriesData<TaskPageView>({ queryKey: taskKeys.lists() })
    .map(([key, data]) => [key, data] as [readonly unknown[], TaskPageView | undefined])
}

export interface UseTaskUpdateOptions {
  onUpdated?: (task: Task, variables: TaskUpdateVariables) => void
  onFailure?: (failure: TaskDetailFailure, variables: TaskUpdateVariables) => void
}

/** Converts a transport error into the drawer's translated, retry-aware failure contract. */
export function toTaskDetailFailure(error: unknown): TaskDetailFailure {
  const appError = toTaskAppError(error)
  return {
    messageKey: appError.messageKey,
    params: toTranslationValues(appError.params),
    retryable: appError.retryable,
  }
}

export function useTaskUpdate(options: UseTaskUpdateOptions = {}) {
  const queryClient = useQueryClient()

  return useMutation<Task, unknown, TaskUpdateVariables, TaskUpdateContext | undefined>({
    mutationFn: ({ taskId, patch }) => updateTask(taskId, patch),

    onMutate: async ({ taskId, patch }) => {
      const boardId = patch.board_id
      if (boardId === undefined) return undefined

      await queryClient.cancelQueries({ queryKey: taskKeys.lists() })
      const snapshot = snapshotLists(queryClient)
      const boards = queryClient.getQueryData<TaskBoard[]>(taskKeys.boards()) ?? []

      queryClient.setQueriesData<TaskPageView>({ queryKey: taskKeys.lists() }, (current) =>
        current ? applyOptimisticBoard(current, taskId, boardId, boards) : current
      )

      return { snapshot }
    },

    onSuccess: (task, variables) => options.onUpdated?.(task, variables),

    onError: (error, variables, context) => {
      /* The frame is rolled back before the failure is reported, so the sentence the reader is
         handed describes the state they are looking at rather than the one that was undone. */
      if (context) {
        for (const [key, data] of context.snapshot) queryClient.setQueryData(key, data)
      }
      options.onFailure?.(toTaskDetailFailure(error), variables)
    },

    onSettled: (_task, _error, variables) => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      /* And the task's own read-model entry, which the drawer reads while the task is off the
         filtered page. It hangs beside `lists()`, not under it, so `lists()` never reached it and
         an off-page edit had nothing to refresh it. Exact: the step list nests under this key and
         has its own invalidation, and re-reading it after a property edit would be a request for
         an answer that did not change. */
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: taskKeys.detail(variables.taskId),
      })
      /* The edit is also an entry in "What happened", and that section reads its own key. */
      void queryClient.invalidateQueries({ queryKey: taskKeys.history(variables.taskId) })
    },
  })
}
