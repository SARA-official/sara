'use client'

/**
 * The three commands that change the board list: create, rename, archive.
 *
 * They are one hook rather than three because they share one consequence. A board is navigation
 * *and* a filter on this route — the shell's Boards section, the toolbar's board header and the
 * toolbar filter all read `taskKeys.boards()`, and the read-model page is narrowed by `board_id` —
 * so every one of these commands invalidates both entries. Invalidating only the board list would
 * leave a renamed board correct in the picker and stale in the list it filters.
 *
 * There is no unarchive and no delete, and that is the backend's shape rather than an omission
 * here: `@/lib/api/task-boards` publishes `archiveTaskBoard` and nothing that reverses it. A
 * surface that offered "restore" would be claiming a path the product does not have.
 *
 * Nothing is requested here: `@/lib/api/task-boards` owns the transport.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query'

import {
  archiveTaskBoard,
  createTaskBoard,
  updateTaskBoard,
  type CreateTaskBoardInput,
  type TaskBoard,
  type UpdateTaskBoardInput,
} from '@/lib/api/task-boards'

import { toTaskAppError } from './api-errors'
import { taskKeys } from '../model/query-keys'
import { toTranslationValues, type TranslationValues } from '../model/translation-values'

/** A failed board command, in the reader's language. The same shape the drawer's failures use. */
export interface TaskBoardFailure {
  messageKey: string
  params: TranslationValues
  retryable: boolean
}

/** Converts a transport error into the manager's translated, retry-aware failure contract. */
export function toTaskBoardFailure(error: unknown): TaskBoardFailure {
  const appError = toTaskAppError(error)
  return {
    messageKey: appError.messageKey,
    params: toTranslationValues(appError.params),
    retryable: appError.retryable,
  }
}

export interface TaskBoardUpdateVariables {
  boardId: string
  input: UpdateTaskBoardInput
}

/**
 * The board being archived, named.
 *
 * The name travels with the command because the caller needs it after the answer arrives — to say
 * which board left the lists, and to decide whether the board the URL is pointing at is the one
 * that just went away. Reading it back off the invalidated list is racing the invalidation.
 */
export interface TaskBoardArchiveVariables {
  boardId: string
  name: string
}

export interface UseTaskBoardMutationsOptions {
  onCreated?: (board: TaskBoard) => void
  onUpdated?: (board: TaskBoard) => void
  onArchived?: (board: TaskBoard, variables: TaskBoardArchiveVariables) => void
  onFailure?: (failure: TaskBoardFailure) => void
}

export function useTaskBoardMutations(options: UseTaskBoardMutationsOptions = {}) {
  const queryClient = useQueryClient()

  /* Both entries, after every command. The board list is the picker; the read-model page is what
     `?board=` narrows — a rename that reached only one of them would show two different names. */
  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
    void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
  }

  const create = useMutation<TaskBoard, unknown, CreateTaskBoardInput>({
    mutationFn: (input) => createTaskBoard(input),
    onSuccess: (board) => options.onCreated?.(board),
    onError: (error) => options.onFailure?.(toTaskBoardFailure(error)),
    onSettled: invalidate,
  })

  const update = useMutation<TaskBoard, unknown, TaskBoardUpdateVariables>({
    mutationFn: ({ boardId, input }) => updateTaskBoard(boardId, input),
    onSuccess: (board) => options.onUpdated?.(board),
    onError: (error) => options.onFailure?.(toTaskBoardFailure(error)),
    onSettled: invalidate,
  })

  const archive = useMutation<TaskBoard, unknown, TaskBoardArchiveVariables>({
    mutationFn: ({ boardId }) => archiveTaskBoard(boardId),
    onSuccess: (board, variables) => options.onArchived?.(board, variables),
    onError: (error) => options.onFailure?.(toTaskBoardFailure(error)),
    onSettled: invalidate,
  })

  return {
    create,
    update,
    archive,
    /** True while any of the three is in flight. Reported on the controls, never used to hide one. */
    busy: create.isPending || update.isPending || archive.isPending,
  }
}
