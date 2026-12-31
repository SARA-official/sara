'use client'

/**
 * The project shell's data, shared by every board type and every state of the /tasks screen (native
 * task board, record board, query board, and the frames shown while they load), so the header and
 * the rail are the same everywhere and never wait for the board's content (round 3, owner items 2 and 3).
 *
 * The switcher groups follow the same kind rule the screen routes by (`ConfiguredBoardTasksScreen`):
 * a directory entry that is not a task board and has a primary record type is a record board, even
 * when the task-board list also carries it (Karten, Schritte, Entscheide). Both groups open the same
 * way they always did: `useBoardSwitcher().openBoard`.
 */

import { useMemo, useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import { readBoards } from '@/lib/api/board-directory'
import { loadCode } from '@/lib/load-code'
import { toast } from '@/lib/toast'

import { useBoardSwitcher } from '../../data/use-board-switcher'
import { useTaskBoardPreferences } from '../../data/use-task-board-preferences'
import { taskKeys } from '../../model/query-keys'
import type { ProjectSwitcherProps } from './ProjectSwitcher'

const BoardCreateDialog = dynamic(() => loadCode(() => import('@/features/boards/BoardCreateDialog')).then((module) => module.BoardCreateDialog), { loading: () => null })

/** `knownName`: the project's name where the caller has it already, shown until the lists have answered. */
export function useProjectChrome(boardId: string | null, knownName?: string) {
  const root = useTranslations()
  const t = useTranslations('tasks')
  const router = useRouter()
  const queryClient = useQueryClient()
  const preferences = useTaskBoardPreferences(
    () => toast.error({ title: t('toolbar.board.preferenceError') }),
    boardId
  )
  const switcher = useBoardSwitcher(preferences)
  const directory = useQuery({
    queryKey: ['boards', 'directory'],
    queryFn: ({ signal }) => readBoards({ signal }),
    staleTime: 30_000,
    retry: false,
  })
  /* null: never asked for, so its code is not loaded either. */
  const [createOpen, setCreateOpen] = useState<boolean | null>(null)
  const [railOpen, setRailOpen] = useState(true)

  const groups = useMemo(() => {
    const recordIds = new Set(
      (directory.data ?? [])
        .filter((entry) => entry.isTaskBoard !== true && entry.primaryEntityTypeId !== null)
        .map((entry) => entry.id)
    )
    /* The current project first (with its check), the existing order otherwise. */
    const activeFirst = <T extends { id: string }>(list: T[]) => {
      const index = list.findIndex((board) => board.id === boardId)
      return index <= 0 ? list : [list[index]!, ...list.slice(0, index), ...list.slice(index + 1)]
    }
    /* A record board counts its records (the directory's `object_count`, the set its Kanban
       totals add up to), never the native tasks the task-board list counts for the same board. */
    const recordCounts = new Map((directory.data ?? []).map((entry) => [entry.id, entry.itemCount] as const))
    return {
      recordIds,
      taskBoards: activeFirst(switcher.taskBoards.filter((board) => !recordIds.has(board.id))),
      recordBoards: activeFirst([
        ...switcher.taskBoards
          .filter((board) => recordIds.has(board.id))
          .map((board) => ({ ...board, count: recordCounts.get(board.id) ?? null })),
        ...switcher.recordBoards,
      ]),
    }
  }, [boardId, directory.data, switcher.taskBoards, switcher.recordBoards])

  const active =
    boardId === null
      ? null
      : ([...groups.taskBoards, ...groups.recordBoards].find((board) => board.id === boardId) ??
        null)
  const directoryName = boardId ? directory.data?.find((entry) => entry.id === boardId)?.name : undefined
  const activeName = active?.label.trim() || directoryName?.trim() || knownName || t('rail.allProjects')

  const switcherProps: Omit<ProjectSwitcherProps, 'subline' | 'compact'> = {
    activeId: boardId,
    activeName,
    taskBoards: groups.taskBoards,
    recordBoards: groups.recordBoards,
    onPickTaskBoard: (id) => {
      if (id !== boardId) switcher.openBoard(id)
    },
    onPickRecordBoard: (id) => {
      if (id !== boardId) switcher.openBoard(id)
    },
    onCreateProject: () => setCreateOpen(true),
  }

  const createDialog = createOpen === null ? null : (
    <BoardCreateDialog
      onCreated={(board) => {
        void queryClient.invalidateQueries({ queryKey: ['boards', 'directory'] })
        void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
        void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
        setCreateOpen(false)
        router.push(`/tasks?board=${encodeURIComponent(board.id)}`)
        toast.success({ title: root('boards.directory.boardCreated', { name: board.name }) })
      }}
      onOpenChange={setCreateOpen}
      open={createOpen}
    />
  )

  return {
    switcherProps,
    /* The board's own count: a task board's `task_count`, a record board's item count. */
    taskCount: typeof active?.count === 'number' ? active.count : null,
    /* Records, not tasks: the title and the rail's first entry read "All entries" there. */
    isRecordBoard: boardId !== null && groups.recordIds.has(boardId),
    favorite: active?.isFavorite === true,
    favoriteBusy: preferences.saving || !preferences.ready,
    toggleFavorite:
      boardId === null
        ? undefined
        : () =>
            preferences.save({
              tasks_favorite_board_ids:
                preferences.favoriteBoardIds.indexOf(boardId) >= 0
                  ? preferences.favoriteBoardIds.filter((id) => id !== boardId)
                  : [...preferences.favoriteBoardIds, boardId],
            }),
    createDialog,
    railOpen,
    setRailOpen,
  }
}
