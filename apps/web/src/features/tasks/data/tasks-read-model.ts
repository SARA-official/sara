'use client'

/**
 * The one query behind the whole screen.
 *
 * Board, table and detail read this and nothing else — that is 6B.1's requirement that switching
 * views does not request a different shape, made structural: there is only one hook, so there is
 * only one shape to switch between.
 *
 * The drawer reads its *task* out of the loaded page — which is why its previous/next walk that
 * page, and why opening a task issues no request for the task itself. It is no longer true that it
 * has no query at all: the ledger decision of 2026-09-05, "the drawer may fetch per-task sections
 * on demand", opened a second door for the sections the list has no business carrying — steps,
 * comments, history, results. Those live in their own hooks under `data/`, one per section, and
 * none of them re-fetches a field this page already published: a second projection of the same
 * fields is exactly what would let the two renderings disagree.
 *
 * One case is left where the drawer does ask for the task: an open task that an edit has moved off
 * the filtered page is on no page at all, so there is nothing left to read it from.
 * `use-task-read-model-item.ts` asks for it by id — through this same read model, mapped by this
 * same `toTaskDetailView`, so it is a re-read of the published answer rather than a second
 * projection of it.
 *
 * Nothing is requested here. `@/lib/api/tasks` owns the transport (§17.1) and this module owns the
 * cache key and the mapping.
 */

import { keepPreviousData, useQuery } from '@tanstack/react-query'

import type { TaskReadModelQuery } from '@sara/contracts'

import { getTaskReadModel } from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'
import { toTaskPageView, type TaskPageView } from '../model/read-model'

/**
 * How long a page stays fresh.
 *
 * Short: a board is a shared surface and a stale lane is a wrong lane. Long enough that switching
 * board → table → board does not issue three requests for one answer.
 */
export const TASK_READ_MODEL_STALE_TIME_MS = 15_000

export interface UseTaskReadModelOptions {
  /** False while the screen has no viewer yet, so a lens is never applied to the wrong user. */
  enabled?: boolean
}

/**
 * Reads one page of the task read model, already mapped to views.
 *
 * `keepPreviousData` is what stops a page change or a filter change from blanking the board for the
 * duration of a request. It has a cost the surface has to carry rather than hide: while
 * `isPlaceholderData` is true the rows on screen answer the *previous* question, so a pane that
 * prints a total or a filtered-empty state must wait for it to be false. That flag is returned
 * unchanged for exactly that reason.
 */
export function useTaskReadModel(query: TaskReadModelQuery, options: UseTaskReadModelOptions = {}) {
  return useQuery<TaskPageView>({
    queryKey: taskKeys.readModel(query),
    queryFn: async ({ signal }) => toTaskPageView(await getTaskReadModel(query, signal)),
    enabled: options.enabled ?? true,
    staleTime: TASK_READ_MODEL_STALE_TIME_MS,
    placeholderData: keepPreviousData,
  })
}
