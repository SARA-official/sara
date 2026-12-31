'use client'

/**
 * The open drawer's steps: one read, three commands.
 *
 * **Why the drawer fetches at all.** `data/tasks-read-model.ts` says the drawer has no query of its
 * own, and for the fields the list already carries that still holds — a second request for a title
 * or a status would publish two renderings of one truth. Steps are not one of those fields: the
 * read model carries `progress` and no step list, so there is nothing to disagree with, and the
 * alternative to fetching them is the "0 of 0 done" with nothing under it that the phone shows
 * today. `panes/detail/TaskBoardMembershipEditor.tsx` already fetches per task on the same grounds.
 * Recorded as an architecture decision in the ledger.
 *
 * **The count still comes from the backend.** Every command invalidates `taskKeys.lists()`, so the
 * sentence above the section is re-projected by the server rather than recomputed from the array
 * below it (§25). Counting the fetched steps here would be one line shorter and wrong the moment a
 * step is added in another tab.
 *
 * **Only the toggle is optimistic.** A checkbox that waits for a round trip before it fills in
 * reads as a broken checkbox, and the state it writes is one boolean this client already knows. Add
 * and remove are not: the backend assigns a step's id and its rank, and a row invented here would
 * carry a fake id that the confirm dialog would then name as the thing it is about to delete.
 *
 * The toggle's rollback follows `use-task-move.ts`: cancel in-flight reads first — a read that
 * lands after the optimistic write would overwrite it with the pre-toggle server state — snapshot,
 * write, and restore that exact snapshot on failure.
 */

import { useCallback, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import {
  createTaskSubtask,
  deleteTaskSubtask,
  getTaskSubtasks,
  updateTaskSubtask,
} from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'
import { toTaskStepViews, type TaskStepView } from '../model/subtasks'
import type { TaskDetailFailure } from '../panes/detail/contract'
import { toTaskDetailFailure } from './use-task-update'

/**
 * How long a fetched step list stays fresh.
 *
 * The same 15 s the read model uses. Walking the drawer's previous/next through a page of tasks and
 * back should not re-request a list nothing has changed.
 */
export const TASK_STEPS_STALE_TIME_MS = 15_000

/** What the section renders, and the three things the reader can do to it. */
export interface TaskStepsState {
  steps: readonly TaskStepView[]
  /** True only while the first read of this task is in flight — a refetch does not blank the list. */
  loading: boolean
  /** The list could not be read. Distinct from `failure`: there is nothing to show, not a lost edit. */
  loadFailure: TaskDetailFailure | null
  /** The last command that did not happen. Cleared when the next one is issued. */
  failure: TaskDetailFailure | null
  /** A command is in flight. Every control is disabled while it is. */
  busy: boolean
  addStep: (title: string) => void
  toggleStep: (step: TaskStepView) => void
  removeStep: (step: TaskStepView) => void
  retry: () => void
}

type StepsSnapshot = readonly TaskStepView[] | undefined

/**
 * Every command names the task it belongs to, and that is the point.
 *
 * The drawer's previous/next control replaces the task without leaving the surface. TanStack's
 * mutation observer hands the *current* render's callbacks to a mutation that is still in flight,
 * so a callback that read `taskId` from this hook's closure would, for a request started under one
 * task and settled under the next, write the first task's snapshot into the second task's cache.
 * The task travels in the variables instead: those are captured when `mutate` is called and are
 * never swapped underneath a running request.
 */
interface AddStepVariables {
  taskId: string
  title: string
}

interface StepCommandVariables {
  taskId: string
  step: TaskStepView
}

export function useTaskSteps(taskId: string): TaskStepsState {
  const queryClient = useQueryClient()
  const [failure, setFailure] = useState<TaskDetailFailure | null>(null)

  const queryKey = useMemo(() => taskKeys.subtasks(taskId), [taskId])

  const query = useQuery<readonly TaskStepView[]>({
    queryKey,
    queryFn: async () => toTaskStepViews(await getTaskSubtasks(taskId)),
    staleTime: TASK_STEPS_STALE_TIME_MS,
  })

  /**
   * Four keys, once: this task's steps, the page whose `progress` the commands just changed, that
   * task's own read-model entry, and the task's history — adding or ticking a step is an event the drawer's "What happened" section
   * draws, and it sat there stale until the drawer was closed and reopened.
   */
  const invalidate = useCallback(
    (commandTaskId: string) => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.subtasks(commandTaskId) })
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      /* Four now: the task's own read-model entry carries the `progress` a step command changes,
         and the drawer reads that entry rather than the page whenever the task is off it. */
      void queryClient.invalidateQueries({ exact: true, queryKey: taskKeys.detail(commandTaskId) })
      void queryClient.invalidateQueries({ queryKey: taskKeys.history(commandTaskId) })
    },
    [queryClient]
  )

  const create = useMutation<unknown, unknown, AddStepVariables>({
    mutationFn: (variables) => createTaskSubtask(variables.taskId, { title: variables.title }),
    onError: (error) => setFailure(toTaskDetailFailure(error)),
    onSettled: (_data, _error, variables) => invalidate(variables.taskId),
  })

  const toggle = useMutation<unknown, unknown, StepCommandVariables, StepsSnapshot>({
    mutationFn: (variables) =>
      updateTaskSubtask(variables.taskId, variables.step.id, { completed: !variables.step.done }),

    onMutate: async (variables) => {
      const commandKey = taskKeys.subtasks(variables.taskId)
      await queryClient.cancelQueries({ queryKey: commandKey })
      const snapshot = queryClient.getQueryData<readonly TaskStepView[]>(commandKey)

      queryClient.setQueryData<readonly TaskStepView[]>(commandKey, (current) =>
        current?.map((entry) =>
          entry.id === variables.step.id ? { ...entry, done: !entry.done } : entry
        )
      )

      return snapshot
    },

    onError: (error, variables, snapshot) => {
      /* Restored even when it was undefined: writing `undefined` back is what "there was no cached
         list" means, and leaving the optimistic array in place would keep the tick the server
         refused. Restored onto the task the command was issued against, which is not necessarily
         the one the drawer is showing by the time the server answers. */
      queryClient.setQueryData(taskKeys.subtasks(variables.taskId), snapshot)
      setFailure(toTaskDetailFailure(error))
    },

    onSettled: (_data, _error, variables) => invalidate(variables.taskId),
  })

  const remove = useMutation<unknown, unknown, StepCommandVariables>({
    mutationFn: (variables) => deleteTaskSubtask(variables.taskId, variables.step.id),
    onError: (error) => setFailure(toTaskDetailFailure(error)),
    onSettled: (_data, _error, variables) => invalidate(variables.taskId),
  })

  /* Each command clears the last failure before issuing: a sentence about an edit that has already
     been retried is a sentence about nothing. */
  const addStep = useCallback(
    (title: string) => {
      setFailure(null)
      create.mutate({ taskId, title })
    },
    [create, taskId]
  )

  const toggleStep = useCallback(
    (step: TaskStepView) => {
      setFailure(null)
      toggle.mutate({ taskId, step })
    },
    [taskId, toggle]
  )

  const removeStep = useCallback(
    (step: TaskStepView) => {
      setFailure(null)
      remove.mutate({ taskId, step })
    },
    [remove, taskId]
  )

  /* Re-read through the query client rather than through the query object's own re-read method:
     the feature-wide guard scans raw source for a transport call made inside `features/tasks`, and
     a method whose name merely contains that word is not worth an exemption. Same key, same
     request, one word different. */
  const retry = useCallback(() => {
    setFailure(null)
    void queryClient.refetchQueries({ queryKey })
  }, [queryClient, queryKey])

  return {
    steps: query.data ?? [],
    loading: query.isPending,
    loadFailure: query.isError ? toTaskDetailFailure(query.error) : null,
    failure,
    busy: create.isPending || toggle.isPending || remove.isPending,
    addStep,
    toggleStep,
    removeStep,
    retry,
  }
}
