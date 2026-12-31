'use client'

/**
 * Rename and archive for the board menu in the toolbar, through the canonical boards endpoints
 * (`/api/boards/:id`), the same ones the settings window uses. Record boards and the query screen
 * use this; `/tasks` uses the task-board mutations it already owns.
 *
 * Rename keeps the description: the settings PATCH replaces both fields, so the current
 * description is read first and sent back unchanged.
 */

import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import { archiveBoard, readBoardSettings, updateBoardSettings } from '@/lib/api/boards'
import { toast } from '@/lib/toast'

import { taskKeys } from '../model/query-keys'

export function useBoardHeaderActions(options: { onArchived: () => void }) {
  const t = useTranslations('tasks')
  const queryClient = useQueryClient()

  const refresh = (boardId: string) => {
    void queryClient.invalidateQueries({ queryKey: ['boards', 'directory'] })
    void queryClient.invalidateQueries({ queryKey: ['record-board-settings', boardId] })
    void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
    void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
  }

  return {
    rename: async (boardId: string, name: string) => {
      try {
        const current = await readBoardSettings(boardId)
        await updateBoardSettings(boardId, { name, description: current.description ?? '' })
        refresh(boardId)
      } catch {
        toast.error({ title: t('toolbar.board.renameFailed') })
      }
    },
    archive: async (boardId: string) => {
      try {
        await archiveBoard(boardId)
        refresh(boardId)
        options.onArchived()
      } catch {
        toast.error({ title: t('toolbar.board.archiveFailed') })
      }
    },
  }
}
