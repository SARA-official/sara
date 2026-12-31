'use client'

/**
 * Reads and creates normal child Tasks for the open Task detail.
 *
 * Child Tasks use `task.parent_task_id`. Checklist rows use `task_subtask` through
 * `use-task-subtasks.ts`; their caches and writes deliberately never meet here.
 */

import { useCallback, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { createTask, getTaskById, getTaskChildren, type Task } from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'
import type { TaskDetailFailure } from '../panes/detail/contract'
import { toTaskDetailFailure } from './use-task-update'

export const TASK_CHILDREN_STALE_TIME_MS = 15_000

export interface TaskChildrenState {
  children: readonly Task[]
  loading: boolean
  loadFailure: TaskDetailFailure | null
  failure: TaskDetailFailure | null
  busy: boolean
  addChild: (title: string) => Promise<boolean>
  retry: () => void
}

export interface UseTaskChildrenOptions {
  /** False for a child Task, because the backend permits one child-Task level. */
  enabled?: boolean
}

interface CreateChildVariables {
  parentTaskId: string
  title: string
}

export function useTaskChildren(
  taskId: string,
  options: UseTaskChildrenOptions = {}
): TaskChildrenState {
  const queryClient = useQueryClient()
  const enabled = options.enabled ?? true
  const [failure, setFailure] = useState<TaskDetailFailure | null>(null)
  const queryKey = useMemo(() => taskKeys.children(taskId), [taskId])

  const query = useQuery<readonly Task[]>({
    queryKey,
    queryFn: () => getTaskChildren(taskId),
    enabled,
    staleTime: TASK_CHILDREN_STALE_TIME_MS,
  })

  const create = useMutation<Task, unknown, CreateChildVariables>({
    mutationFn: ({ parentTaskId, title }) => createTask({ parent_task_id: parentTaskId, title }),
    onError: (error) => setFailure(toTaskDetailFailure(error)),
    onSuccess: (child, variables) => {
      /* `entity(parent)` also reaches `children(parent)`. The parent entity can publish a child
         count, while the list/read-model caches decide which Board page the new normal Task joins. */
      void queryClient.invalidateQueries({ queryKey: taskKeys.entity(variables.parentTaskId) })
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: taskKeys.detail(variables.parentTaskId),
      })
      void queryClient.invalidateQueries({ exact: true, queryKey: taskKeys.entity(child.id) })
    },
  })

  const addChild = useCallback(
    async (title: string): Promise<boolean> => {
      const trimmed = title.trim()
      if (!trimmed || !enabled) return false
      setFailure(null)
      try {
        await create.mutateAsync({ parentTaskId: taskId, title: trimmed })
        return true
      } catch {
        return false
      }
    },
    [create, enabled, taskId]
  )

  const retry = useCallback(() => {
    setFailure(null)
    void queryClient.refetchQueries({ queryKey })
  }, [queryClient, queryKey])

  return {
    children: query.data ?? [],
    loading: enabled && query.isPending,
    loadFailure: enabled && query.isError ? toTaskDetailFailure(query.error) : null,
    failure,
    busy: create.isPending,
    addChild,
    retry,
  }
}

export interface TaskParentState {
  parent: Task | null
  loading: boolean
  loadFailure: TaskDetailFailure | null
  retry: () => void
}

/** Resolves the named parent without ever exposing its id as fallback text. */
export function useTaskParent(parentTaskId: string | null): TaskParentState {
  const queryClient = useQueryClient()
  const queryKey = useMemo(() => taskKeys.entity(parentTaskId ?? ''), [parentTaskId])
  const query = useQuery<Task>({
    queryKey,
    queryFn: () => getTaskById(parentTaskId as string),
    enabled: Boolean(parentTaskId),
    staleTime: TASK_CHILDREN_STALE_TIME_MS,
  })

  const retry = useCallback(() => {
    void queryClient.refetchQueries({ queryKey })
  }, [queryClient, queryKey])

  return {
    parent: query.data ?? null,
    loading: Boolean(parentTaskId) && query.isPending,
    loadFailure: parentTaskId && query.isError ? toTaskDetailFailure(query.error) : null,
    retry,
  }
}
