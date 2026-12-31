'use client'

/**
 * Duplicating one task from the detail drawer.
 *
 * `cloneTask` already exists in the preserved transport and is used unchanged; this hook exists for
 * the same reason `use-task-create` does — to own the cache invalidation, so the copy appears
 * through the one read model every other card comes from rather than being pushed into the list by
 * hand.
 *
 * Not optimistic, and for the same reason: the backend assigns the copy's id, and the drawer's next
 * move is to open that id. A card invented client-side would carry an id the drawer would then
 * navigate to and fail to find.
 *
 * The failure is reported in the drawer's own contract rather than as a raw error, because the
 * drawer has exactly one place a failed action is allowed to appear.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query'

import { cloneTask, type Task } from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'
import type { TaskDetailFailure } from '../panes/detail/contract'
import { toTaskDetailFailure } from './use-task-update'

export interface TaskCloneVariables {
  taskId: string
}

export interface UseTaskCloneOptions {
  /** The copy the backend made. Its id is the one the drawer moves to. */
  onCloned?: (task: Task, variables: TaskCloneVariables) => void
  onFailure?: (failure: TaskDetailFailure, variables: TaskCloneVariables) => void
}

export function useTaskClone(options: UseTaskCloneOptions = {}) {
  const queryClient = useQueryClient()

  return useMutation<Task, unknown, TaskCloneVariables>({
    mutationFn: ({ taskId }) => cloneTask(taskId),
    onSuccess: (task, variables) => options.onCloned?.(task, variables),
    onError: (error, variables) => options.onFailure?.(toTaskDetailFailure(error), variables),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
    },
  })
}
