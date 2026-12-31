'use client'

/**
 * The workspace's task boards.
 *
 * A board is a place tasks live, and the read model publishes only the board a task is *on*. The
 * list of boards is its own published answer, `GET /api/task-boards` through the preserved
 * transport, and this hook is the one place it is read — the shell's Boards section and the
 * route's board filter are two renderings of one cache entry (`taskKeys.boards()`), so a board
 * chosen in the sidebar and a board chosen in the toolbar cannot disagree about what exists.
 *
 * Archived boards are not requested. `include_archived` defaults to false at the endpoint, and a
 * link to an archived board would look like a place where work still happens.
 *
 * Nothing is requested here: `@/lib/api/task-boards` owns the transport.
 */

import { useQuery } from '@tanstack/react-query'

import {
  getTaskBoardOwnerOptions,
  getTaskBoards,
  type TaskBoard,
  type TaskBoardOwnerOptions,
} from '@/lib/api/task-boards'

import { taskKeys } from '../model/query-keys'

/**
 * How long the board list stays fresh.
 *
 * Boards are created and renamed rarely, and this list is navigation rather than content —
 * re-reading it on every return to the route would be a request for an answer that has not changed.
 */
export const TASK_BOARDS_STALE_TIME_MS = 300_000

/**
 * The board list, from the one cache entry the route holds.
 *
 * `enabled` exists for the same reason it does on the owner options below: a caller that has
 * already been told it cannot change anything — the drawer's Additional Boards section when Core
 * reports the capability off — has no list to fill, and asking for one is a request for an answer
 * nobody is looking at. It is a statement of need, not a lock: another subscriber on the same key
 * may well be asking for it.
 */
export function useTaskBoards(options: { enabled?: boolean } = {}) {
  return useQuery<TaskBoard[]>({
    queryKey: taskKeys.boards(),
    queryFn: () => getTaskBoards(),
    staleTime: TASK_BOARDS_STALE_TIME_MS,
    enabled: options.enabled ?? true,
  })
}

/**
 * What a board may be owned by.
 *
 * A board can hang off an initiative or off a goal, and the two lists are one published answer
 * from `GET /api/task-boards/owner-options`. It is read only where a board is being created or
 * renamed — the board manager — rather than on every visit to the route, so it is a hook of its
 * own and not a second field on the board list.
 *
 * `enabled` is the whole reason for the option: the manager is a sheet, and a sheet that is shut
 * has no owner picker to fill. Requesting the workspace's initiatives and goals to draw a toolbar
 * would be a request for an answer nobody is looking at.
 */
export function useTaskBoardOwnerOptions(options: { enabled?: boolean } = {}) {
  return useQuery<TaskBoardOwnerOptions>({
    queryKey: taskKeys.boardOwnerOptions(),
    queryFn: () => getTaskBoardOwnerOptions(),
    staleTime: TASK_BOARDS_STALE_TIME_MS,
    enabled: options.enabled ?? true,
  })
}
