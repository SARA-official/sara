'use client'

/**
 * The one data source of the board switcher, for /tasks and /boards/<id> alike.
 *
 * Both screens read the same two cache entries (task boards, boards directory), split them with one
 * kind rule and open a board through one function, so the picker shows the same rows with the same
 * counts and routes the same way on either screen. Nothing is fetched twice.
 */

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'

import { readBoards } from '@/lib/api/board-directory'

import type { TasksFilterOption } from '../panes/toolbar/contract'
import { useTaskBoards } from './use-task-boards'

export interface BoardSwitcherPreferences {
  readonly favoriteBoardIds: readonly string[]
  readonly getLayout: (boardId: string) => { readonly urlState?: string | null }
}

export function useBoardSwitcher(preferences: BoardSwitcherPreferences) {
  const router = useRouter()
  const taskBoardsQuery = useTaskBoards()
  const directoryQuery = useQuery({
    queryKey: ['boards', 'directory'],
    queryFn: ({ signal }) => readBoards({ signal }),
    staleTime: 30_000,
    retry: false,
  })
  const { favoriteBoardIds, getLayout } = preferences
  const directory = directoryQuery.data

  const taskBoards = useMemo<TasksFilterOption[]>(() => {
    const counts = directory ? new Map(directory.map((entry) => [entry.id, entry.itemCount] as const)) : undefined
    return (taskBoardsQuery.data ?? []).map((board) => ({
      id: board.id,
      label: board.name,
      isTest: board.is_test === true,
      testMarkerReason: board.test_marker_reason,
      isFavorite: favoriteBoardIds.indexOf(board.id) >= 0,
      /* A task board keeps its own task count; only an empty one reads the records count. */
      count: board.task_count > 0 ? board.task_count : (counts?.get(board.id) ?? board.task_count),
    }))
  }, [taskBoardsQuery.data, directory, favoriteBoardIds])

  /* Record boards: directory entries that are not task boards. A board that is also a task board
     appears once, in the task group. */
  const recordBoards = useMemo<TasksFilterOption[]>(() => {
    const taskIds = new Set(taskBoards.map((board) => board.id))
    return (directory ?? [])
      .filter(
        (entry) =>
          entry.isTaskBoard !== true && entry.primaryEntityTypeId !== null && !taskIds.has(entry.id)
      )
      .map((entry) => ({
        id: entry.id,
        label: entry.name,
        isTest: entry.isTest === true,
        isFavorite: favoriteBoardIds.indexOf(entry.id) >= 0,
        count: entry.itemCount ?? null,
      }))
  }, [taskBoards, directory, favoriteBoardIds])

  /* Task boards open on /tasks with their saved layout, record boards on their own route. */
  const openBoard = (id: string) => {
    if (recordBoards.some((board) => board.id === id)) {
      router.push(`/boards/${encodeURIComponent(id)}`)
      return
    }
    const next = new URLSearchParams(getLayout(id).urlState ?? '')
    next.set('board', id)
    router.push(`/tasks?${next}`)
  }

  return { taskBoards, recordBoards, openBoard, directoryPending: directoryQuery.isPending }
}
