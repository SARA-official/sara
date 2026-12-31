'use client'

/**
 * What has happened to one task.
 *
 * The read model publishes a task's present, not its past, so the drawer's "What happened" section
 * is its own published answer — `GET /api/tasks/:id/history` through the preserved transport. It is
 * read per task rather than per page: the list draws hundreds of tasks and none of them show a
 * history, so fetching one costs exactly one open drawer.
 *
 * Nothing is requested here; `@/lib/api/tasks` owns the transport, and the entries are handed on
 * exactly as the backend published them — `model/history.ts` is where they become renderable.
 */

import { useQuery } from '@tanstack/react-query'

import { getTaskHistory, type TaskHistoryEntry } from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'

/**
 * How long one task's history stays fresh.
 *
 * A history entry is written by an edit, and every edit made in this drawer invalidates this key by
 * name — `use-task-update.ts`, `use-task-subtasks.ts` and `use-task-comments.ts` each do it in their
 * `onSettled`. They used to invalidate `taskKeys.lists()` alone, which this comment mistook for
 * reaching here; it does not, and the section stayed stale until the drawer was reopened. Half a
 * minute is the window in which reopening the same drawer asks again for an answer that only a
 * third party could have changed.
 */
export const TASK_HISTORY_STALE_TIME_MS = 30_000

export function useTaskHistory(taskId: string | null) {
  return useQuery<TaskHistoryEntry[]>({
    queryKey: taskKeys.history(taskId ?? ''),
    queryFn: () => getTaskHistory(taskId as string),
    enabled: Boolean(taskId),
    staleTime: TASK_HISTORY_STALE_TIME_MS,
  })
}
