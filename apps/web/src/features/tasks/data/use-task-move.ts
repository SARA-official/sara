'use client'

/**
 * Moving one card between lanes, optimistically, with a rollback that can be trusted.
 *
 * §17.3 lists seven things a mutation owes: an optimistic update, a prior-state snapshot,
 * cancellation of in-flight queries, rollback on failure, success reconciliation, invalidation of
 * affected keys, and localised failure feedback. All seven are below, and three of them are worth
 * explaining because the obvious implementation gets each one wrong.
 *
 * **The command is `POST /api/tasks/bulk/status` with one id.** The older `PATCH /tasks/:id/move`
 * exists and throws an English sentence; the bulk command answers with a per-item `error.code` that
 * the catalogue can translate. A move that fails has to say *why* — "the card returned to its
 * column" with no reason reads as a UI bug (6B.4) — so the endpoint that carries a reason is the
 * one used. One card is a bulk of one; nothing loops.
 *
 * **A rejected item is a failed move even though the request succeeded.** The backend answers 200
 * with `ok: false`, and an implementation that only rolled back in `onError` would leave the card
 * in its new lane forever. `mutationFn` therefore throws `TaskMoveRejectedError`, so there is
 * exactly one rollback path instead of two that have to agree.
 *
 * **Two rapid moves of the same card: the last one issued wins.** Each move takes a sequence number
 * from a per-task counter. A response that is no longer the latest neither rolls back nor
 * invalidates — it has nothing to say about a state it did not produce. Without this, the first
 * response to arrive restores its own snapshot and silently undoes the second move (6B.4).
 *
 * A move issued while a bulk command is in flight is allowed and needs no coordination: bulk
 * commands are never optimistic, so they write nothing to the cache for a rollback to clobber, and
 * both invalidate the same list key when they settle. The later invalidation wins, and the server's
 * state is what both end up showing.
 */

import { useMemo } from 'react'
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'

import { type TaskWorkflowStatusKey } from '@sara/contracts'

import { bulkTaskStatus } from '@/lib/api/tasks'

import { clampBoardPosition, type BoardColumnKey } from '../model/board-model'
import { taskKeys } from '../model/query-keys'
import type { TaskDetailView, TaskPageView } from '../model/read-model'
import { toTranslationValues, type TranslationValues } from '../model/translation-values'
import { toTaskBulkOutcome, type TaskBulkFailureView } from './bulk-commands'
import { taskErrorMessageKey, toTaskAppError } from './api-errors'

export interface TaskMoveVariables {
  taskId: string
  toStatus: BoardColumnKey
  /**
   * Where in the target lane the card was dropped, zero-based. Optimistic only.
   *
   * Neither the read model nor any command carries a rank, so the server has nowhere to store
   * "third in the lane" and the next read returns the server's own sort. The card sits where it was
   * dropped until reconciliation and then takes its ordered place. Blocker against 1B: no rank.
   */
  position?: number
}

/** A move that did not happen, in a form the surface can print. */
export interface TaskMoveFailure {
  code: string
  messageKey: string
  params: TranslationValues
  retryable: boolean
}

/** The backend accepted the request and refused the item. */
export class TaskMoveRejectedError extends Error {
  constructor(readonly failure: TaskBulkFailureView) {
    super(`Task move rejected: ${failure.code}`)
    this.name = 'TaskMoveRejectedError'
  }
}

/* ---------------------------------------------------------------------------------------------- */

/** Hands out per-task sequence numbers and answers whether one is still the latest. */
export interface TaskMoveSequencer {
  issue(taskId: string): number
  isLatest(taskId: string, sequence: number): boolean
}

export function createTaskMoveSequencer(): TaskMoveSequencer {
  const latest = new Map<string, number>()

  return {
    issue(taskId) {
      const next = (latest.get(taskId) ?? 0) + 1
      latest.set(taskId, next)
      return next
    },
    isLatest(taskId, sequence) {
      return (latest.get(taskId) ?? 0) === sequence
    },
  }
}

/* ---------------------------------------------------------------------------------------------- */

/**
 * The optimistic frame: one flat list, re-ordered so that grouping it puts the card where it was
 * dropped.
 *
 * The page is a flat array in server order and the board groups it into lanes, so an optimistic
 * position has to be expressed as a flat index. The card is removed, the target lane's remaining
 * members are located in the flat array, and the card is spliced in front of the member that
 * currently occupies the drop index — or appended when the lane ends there.
 *
 * Pure, and exported so the behaviour is testable without a cache.
 */
export function applyOptimisticMove(
  page: TaskPageView,
  variables: TaskMoveVariables
): TaskPageView {
  const movingIndex = page.items.findIndex((item) => item.id === variables.taskId)
  if (movingIndex < 0) return page

  const moving: TaskDetailView = { ...page.items[movingIndex], status: variables.toStatus }
  const remaining = page.items.filter((item) => item.id !== variables.taskId)

  const laneIndexes: number[] = []
  remaining.forEach((item, index) => {
    if (item.status === variables.toStatus) laneIndexes.push(index)
  })

  const position = clampBoardPosition(variables.position, laneIndexes.length)
  const insertAt = position < laneIndexes.length ? laneIndexes[position] : remaining.length

  const items = [...remaining.slice(0, insertAt), moving, ...remaining.slice(insertAt)]
  return { items, pageInfo: page.pageInfo }
}

interface TaskMoveContext {
  sequence: number
  snapshot: Array<[readonly unknown[], TaskPageView | undefined]>
}

function snapshotLists(queryClient: QueryClient): TaskMoveContext['snapshot'] {
  return queryClient
    .getQueriesData<TaskPageView>({ queryKey: taskKeys.lists() })
    .map(([key, data]) => [key, data] as [readonly unknown[], TaskPageView | undefined])
}

export interface UseTaskMoveOptions {
  /**
   * Reported after the card has returned to its lane. The surface owes the reader a sentence; a
   * silent revert is the failure mode 6B.4 names.
   */
  onFailure?: (failure: TaskMoveFailure, variables: TaskMoveVariables) => void
  /** Reported once the server has accepted the move. Drives the live-region announcement (OD-2). */
  onMoved?: (variables: TaskMoveVariables) => void
}

/**
 * The move mutation. One hook serves drag and the keyboard Move menu — they are two gestures
 * producing the same command, and giving them separate mutations is how their behaviour diverges.
 */
export function useTaskMove(options: UseTaskMoveOptions = {}) {
  const queryClient = useQueryClient()
  const sequencer = useMemo(createTaskMoveSequencer, [])

  return useMutation<void, unknown, TaskMoveVariables, TaskMoveContext>({
    mutationFn: async ({ taskId, toStatus }) => {
      const outcome = toTaskBulkOutcome(
        await bulkTaskStatus({ ids: [taskId], status: toStatus as TaskWorkflowStatusKey }),
        'status'
      )
      const failure = outcome.failures[0]
      if (failure) throw new TaskMoveRejectedError(failure)
    },

    onMutate: async (variables) => {
      const sequence = sequencer.issue(variables.taskId)
      await queryClient.cancelQueries({ queryKey: taskKeys.lists() })
      const snapshot = snapshotLists(queryClient)

      queryClient.setQueriesData<TaskPageView>({ queryKey: taskKeys.lists() }, (current) =>
        current ? applyOptimisticMove(current, variables) : current
      )

      return { sequence, snapshot }
    },

    onError: (error, variables, context) => {
      if (context && sequencer.isLatest(variables.taskId, context.sequence)) {
        for (const [key, data] of context.snapshot) queryClient.setQueryData(key, data)
      }
      options.onFailure?.(toTaskMoveFailure(error), variables)
    },

    onSuccess: (_data, variables) => {
      options.onMoved?.(variables)
    },

    onSettled: (_data, _error, variables, context) => {
      if (context && !sequencer.isLatest(variables.taskId, context.sequence)) return
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
    },
  })
}

/** Both failure paths — a refused item and a broken transport — end as one printable shape. */
export function toTaskMoveFailure(error: unknown): TaskMoveFailure {
  if (error instanceof TaskMoveRejectedError) {
    return {
      code: error.failure.code,
      messageKey: error.failure.messageKey,
      params: error.failure.params,
      retryable: error.failure.retryable,
    }
  }

  const appError = toTaskAppError(error)
  return {
    code: appError.code,
    messageKey: taskErrorMessageKey(appError.code),
    params: toTranslationValues(appError.params),
    retryable: appError.retryable,
  }
}
