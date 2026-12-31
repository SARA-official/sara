'use client'

/**
 * One task, read through the same projection the list reads.
 *
 * The drawer normally has no query of its own: it is handed a task out of the loaded page, which is
 * what keeps the card and the drawer from being two renderings that can disagree. That stops
 * working the moment the open task leaves the page — a Board change under `?board=`, a status the
 * filter excludes — because the page it was read from no longer carries it, and the last loaded
 * copy is then the only thing left to draw. A copy does not refresh. A successful edit on an
 * off-page task therefore snapped back to whatever the row said before the edit.
 *
 * Applying the patch locally is not the fix and is not available: `dueTone`, `labelKeys`,
 * `progress.labelKey` and the board, project and initiative labels are backend-classified, and
 * `model/read-model.ts` exists to say that this feature never infers them. `GET /api/tasks/:id`
 * publishes a `Task`, not a `TaskReadModelItem`, so it carries none of them either.
 *
 * So the task is re-read through the read model itself, by id — the `task_ids` filter is there for
 * exactly this — and mapped by the same `toTaskDetailView` the page is mapped by. One request, one
 * classification, one shape. This is the second door the ledger decision of 2026-09-05 opened
 * ("the drawer may fetch per-task sections on demand"), used for the task rather than a section,
 * and it is a re-read of the published answer rather than a second projection of it.
 *
 * Nothing is requested here: `@/lib/api/tasks` owns the transport and this module owns the cache
 * key and the mapping.
 */

import { useQuery } from '@tanstack/react-query'

import { getTaskReadModel } from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'
import { toTaskDetailView, type TaskDetailView } from '../model/read-model'
import { TASK_READ_MODEL_STALE_TIME_MS } from './tasks-read-model'

export interface UseTaskReadModelItemOptions {
  /**
   * False while the open task is still on the loaded page.
   *
   * The page is already the answer then, and asking for the same task a second time would publish
   * two entries for it that a refetch can leave holding different values.
   */
  enabled?: boolean
}

/**
 * Reads one task by id, already mapped to the drawer's view.
 *
 * `null` is a real answer, not an absence: the read model is tenant-scoped and excludes deleted
 * tasks, so an empty page means this tenant has no such task to publish. The caller decides what to
 * draw for it; this hook does not turn it into an error, because nothing failed.
 */
export function useTaskReadModelItem(
  taskId: string | null,
  options: UseTaskReadModelItemOptions = {}
) {
  return useQuery<TaskDetailView | null>({
    queryKey: taskKeys.detail(taskId ?? ''),
    queryFn: async ({ signal }) => {
      /* Ids and nothing else. A board or status filter here would ask "is this task still in the
         scope the reader is looking at", and the answer to that is already on screen — the task
         left it, which is why this hook is running at all. */
      const page = await getTaskReadModel({ task_ids: [taskId as string], page_size: 1 }, signal)
      const item = page.items[0]
      return item ? toTaskDetailView(item) : null
    },
    enabled: Boolean(taskId) && (options.enabled ?? true),
    staleTime: TASK_READ_MODEL_STALE_TIME_MS,
  })
}
