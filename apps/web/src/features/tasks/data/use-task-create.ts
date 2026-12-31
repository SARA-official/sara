'use client'

/**
 * Creating one task from a lane's inline composer.
 *
 * The composer types a title, presses ⏎, and the lane it sits in is the new task's status — so the
 * whole input is a title and a status. `createTask` already exists in the preserved transport and
 * is used unchanged; this hook exists only to own the cache invalidation, so a new card appears
 * through the same read model as every other card rather than being pushed into the list by hand.
 *
 * Not optimistic. The backend assigns the id, the timestamps and the progress projection, and a
 * card invented client-side would carry a fake id and a progress of zero that the server may
 * disagree with a moment later.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query'

import type { TaskWorkflowStatusKey } from '@sara/contracts'

import { createTask, type Task } from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'

export interface TaskCreateVariables {
  title: string
  status: TaskWorkflowStatusKey
  boardId?: string | null
  companyId?: string | null
  projectId?: string | null
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  /** An instant, as the create route takes it (`YYYY-MM-DDT00:00:00.000Z` for a calendar day). */
  dueDate?: string
  assigneeUserProfileId?: string | null
  assignedAgentId?: string | null
}

export interface UseTaskCreateOptions {
  onCreated?: (task: Task, variables: TaskCreateVariables) => void
  onFailure?: (error: unknown, variables: TaskCreateVariables) => void
}

export function useTaskCreate(options: UseTaskCreateOptions = {}) {
  const queryClient = useQueryClient()

  return useMutation<Task, unknown, TaskCreateVariables>({
    mutationFn: ({ title, status, boardId, companyId, projectId, priority, dueDate, assigneeUserProfileId, assignedAgentId }) =>
      createTask({
        title,
        status,
        ...(boardId === undefined ? {} : { board_id: boardId }),
        ...(companyId === undefined ? {} : { company_id: companyId }),
        ...(projectId == null ? {} : { project_id: projectId }),
        ...(priority === undefined ? {} : { priority }),
        ...(dueDate === undefined ? {} : { due_date: dueDate }),
        ...(assigneeUserProfileId == null ? {} : { assignee_user_profile_id: assigneeUserProfileId }),
        ...(assignedAgentId == null ? {} : { assigned_agent_id: assignedAgentId }),
      }),
    onSuccess: (task, variables) => options.onCreated?.(task, variables),
    onError: (error, variables) => options.onFailure?.(error, variables),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
    },
  })
}
