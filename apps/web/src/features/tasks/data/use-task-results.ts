'use client'

/**
 * What a task produced, and what the backend still finds missing in it.
 *
 * Two published answers rather than one: `GET /api/tasks/:id/results` is the work itself, and
 * `GET /api/tasks/:id/result-validation` is the backend's judgement on it. The drawer draws both —
 * the card and the gap count on it — and keeps them as two cache entries because a re-validation
 * must not force the result to be read again.
 *
 * Both are read only while a drawer is open. Nothing is requested here: `@/lib/api/tasks` owns the
 * transport.
 */

import { useQuery } from '@tanstack/react-query'

import {
  getTaskResultValidation,
  getTaskResults,
  type TaskResult,
  type TaskResultValidation,
} from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'

/** A result changes when an agent finishes a run, not while someone reads it. */
export const TASK_RESULTS_STALE_TIME_MS = 30_000

export function useTaskResults(taskId: string | null) {
  return useQuery<TaskResult[]>({
    queryKey: taskKeys.results(taskId ?? ''),
    queryFn: () => getTaskResults(taskId as string),
    enabled: Boolean(taskId),
    staleTime: TASK_RESULTS_STALE_TIME_MS,
  })
}

/**
 * The gap count the card carries.
 *
 * Asked for only once there is a result to judge: a validation of nothing is a request whose answer
 * the drawer would not draw.
 */
export function useTaskResultValidation(taskId: string | null, hasResult: boolean) {
  return useQuery<TaskResultValidation>({
    queryKey: taskKeys.resultValidation(taskId ?? ''),
    queryFn: () => getTaskResultValidation(taskId as string),
    enabled: Boolean(taskId) && hasResult,
    staleTime: TASK_RESULTS_STALE_TIME_MS,
  })
}
