'use client'

/**
 * The five bulk commands, each one request.
 *
 * Selecting forty tasks and changing their status is one POST (6B.3). There is no loop over ids
 * anywhere in this feature, and one hook rather than five is what keeps that visible: a second hook
 * is where a well-meant "just iterate for this one case" eventually lands.
 *
 * Nothing here is optimistic, and that is a decision rather than an omission. A bulk command's
 * whole value is the per-item outcome it comes back with — some succeeded, some were denied — and
 * an optimistic frame would have to claim success for items the backend then rejects, which 6B.3
 * forbids outright. So the surface waits, and then says exactly what happened to each item.
 *
 * A refusal is not a failure. An empty selection issues no request and reports the empty outcome; a
 * selection above the backend's 200-id ceiling reports the ceiling instead of sending a request
 * that would earn a 400. Both are `issued: false`, which is a different thing from a command that
 * ran and failed.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query'

import type {
  TaskBulkCommandResponse,
  TaskPriorityKey,
  TaskWorkflowStatusKey,
} from '@sara/contracts'

import {
  bulkTaskAssignment,
  bulkTaskDelete,
  bulkTaskMove,
  bulkTaskPriority,
  bulkTaskStatus,
} from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'
import { TASK_BULK_MAX_IDS } from '../model/selection'
import { toTranslationValues, type TranslationValues } from '../model/translation-values'
import { toTaskAppError } from './api-errors'
import { EMPTY_TASK_BULK_OUTCOME, toTaskBulkOutcome, type TaskBulkOutcome } from './bulk-commands'

export type TaskBulkVariables =
  | { kind: 'status'; ids: readonly string[]; status: TaskWorkflowStatusKey }
  | { kind: 'priority'; ids: readonly string[]; priority: TaskPriorityKey }
  | {
      kind: 'assignment'
      ids: readonly string[]
      /** A user id, `null` for explicit unassignment, or absent to leave the user side alone. */
      assigneeUserProfileId?: string | null
      /** An AI employee id, `null` for explicit unassignment, or absent to leave it alone. */
      assignedAgentId?: string | null
    }
  | { kind: 'move'; ids: readonly string[]; boardId: string | null; status?: TaskWorkflowStatusKey }
  | { kind: 'delete'; ids: readonly string[] }

/**
 * What a command attempt produced.
 *
 * `issued: false` means no request left the browser and no state changed. The surface says why,
 * with the ceiling as a number rather than as the word "too many".
 */
export type TaskBulkResult =
  | { issued: true; outcome: TaskBulkOutcome }
  | { issued: false; reason: 'empty'; outcome: TaskBulkOutcome }
  | { issued: false; reason: 'tooMany'; limit: number; selected: number; outcome: TaskBulkOutcome }

/** A whole request that never produced per-item results, in a form the selection bar can print. */
export interface TaskBulkRequestFailure {
  code: string
  messageKey: string
  params: TranslationValues
  retryable: boolean
}

export function toTaskBulkRequestFailure(error: unknown): TaskBulkRequestFailure {
  const appError = toTaskAppError(error)
  return {
    code: appError.code,
    messageKey: appError.messageKey,
    params: toTranslationValues(appError.params),
    retryable: appError.retryable,
  }
}

async function sendBulkCommand(
  variables: TaskBulkVariables,
  signal?: AbortSignal
): Promise<TaskBulkCommandResponse> {
  const ids = [...variables.ids]

  if (variables.kind === 'status') {
    return bulkTaskStatus({ ids, status: variables.status }, signal)
  }
  if (variables.kind === 'priority') {
    return bulkTaskPriority({ ids, priority: variables.priority }, signal)
  }
  if (variables.kind === 'assignment') {
    return bulkTaskAssignment(
      {
        ids,
        ...(variables.assigneeUserProfileId === undefined
          ? {}
          : { assignee_user_profile_id: variables.assigneeUserProfileId }),
        ...(variables.assignedAgentId === undefined
          ? {}
          : { assigned_agent_id: variables.assignedAgentId }),
      },
      signal
    )
  }
  if (variables.kind === 'move') {
    return bulkTaskMove(
      {
        ids,
        board_id: variables.boardId,
        ...(variables.status === undefined ? {} : { status: variables.status }),
      },
      signal
    )
  }
  return bulkTaskDelete({ ids }, signal)
}

export interface UseTaskBulkCommandOptions {
  /** Called with every outcome, issued or refused, so the selection bar can report one thing. */
  onOutcome?: (result: TaskBulkResult, variables: TaskBulkVariables) => void
  /** Called only when no per-item outcome exists because the whole request failed. */
  onFailure?: (failure: TaskBulkRequestFailure, variables: TaskBulkVariables) => void
}

/**
 * Issues one bulk command and reports its per-item outcome.
 *
 * The list keys are invalidated once the command settles, including when items failed — the ones
 * that succeeded changed, and leaving the list showing their old state would be a second untruth on
 * top of the first.
 */
export function useTaskBulkCommand(options: UseTaskBulkCommandOptions = {}) {
  const queryClient = useQueryClient()

  return useMutation<TaskBulkResult, unknown, TaskBulkVariables>({
    mutationFn: async (variables) => {
      if (variables.ids.length === 0) {
        return { issued: false, reason: 'empty', outcome: EMPTY_TASK_BULK_OUTCOME }
      }
      if (variables.ids.length > TASK_BULK_MAX_IDS) {
        return {
          issued: false,
          reason: 'tooMany',
          limit: TASK_BULK_MAX_IDS,
          selected: variables.ids.length,
          outcome: EMPTY_TASK_BULK_OUTCOME,
        }
      }
      /* The command travels with its outcome: the sentence that reports it has a verb in it, and
         the response alone cannot say which. */
      return {
        issued: true,
        outcome: toTaskBulkOutcome(await sendBulkCommand(variables), variables.kind),
      }
    },

    onSuccess: (result, variables) => {
      options.onOutcome?.(result, variables)
    },

    onError: (error, variables) => {
      options.onFailure?.(toTaskBulkRequestFailure(error), variables)
    },

    onSettled: (result, _error, variables) => {
      if (result && !result.issued) return
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      /* Every task the command named, by id. The drawer's status and assignee controls are bulk
         commands over a single id, and the entry the drawer reads while its task is off the
         filtered page hangs beside `lists()` rather than under it. Only the entries something is
         actually reading refetch; the rest are marked stale and cost nothing. */
      for (const taskId of variables.ids) {
        void queryClient.invalidateQueries({ exact: true, queryKey: taskKeys.detail(taskId) })
      }
    },
  })
}
