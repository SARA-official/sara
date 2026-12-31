'use client'

import { useCallback, useEffect, useState } from 'react'

import { readBoardLegacyKanbanView } from '@/lib/api/board-legacy-view'
import type { BoardMoveViewKind } from '@/lib/api/board-move'

/**
 * BRD-M07 — the view a Task Board's Kanban moves address: the Board's legacy Task Kanban
 * (`board_view` key `legacy-kanban`).
 *
 * The query has no view context, so the move's `expected_order_version` comes from
 * the view being rendered: this hook reads it, and `reload` re-reads it after every
 * settled move so the next move presents the current token.
 */

/** The grouping a view moves by: the wire field key, and the native column when it is one. */
export interface KanbanMoveViewGrouping {
  readonly fieldKey: string
  readonly nativeColumn: string | null
  /** Present only for a server-authorized Board-local custom select grouping. */
  readonly fieldId?: string
}

export interface KanbanMoveView {
  readonly boardId: string
  readonly viewId: string
  readonly viewKind: BoardMoveViewKind
  /** `board_view.version`: the move's `expected_order_version`. */
  readonly orderVersion: string
  readonly grouping: KanbanMoveViewGrouping
}

export type KanbanMoveViewState =
  | { readonly status: 'loading' }
  /** The Board has no legacy Task Kanban view (membership is not active for it). */
  | { readonly status: 'absent' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly view: KanbanMoveView }

/**
 * The legacy Task Kanban groups by the native Task status; Core fixes this (`status:<status>`
 * group keys in `BoardMembershipService`), so it is a constant, not a guess from the Board.
 */
export const LEGACY_TASK_KANBAN_GROUPING: KanbanMoveViewGrouping = {
  fieldKey: 'status',
  nativeColumn: 'status',
}

export interface BoardLegacyKanbanView {
  readonly state: KanbanMoveViewState
  readonly reload: () => void
}

/** Read the legacy Task Kanban view of `boardId`; `null` reads nothing. */
export function useBoardLegacyKanbanView(boardId: string | null): BoardLegacyKanbanView {
  const [read, setRead] = useState<{
    readonly boardId: string
    readonly state: KanbanMoveViewState
  } | null>(null)
  const [token, setToken] = useState(0)
  const reload = useCallback(() => setToken((current) => current + 1), [])

  useEffect(() => {
    if (boardId === null) return
    const controller = new AbortController()
    readBoardLegacyKanbanView(boardId, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return
        setRead({
          boardId,
          state:
            result.state === 'absent'
              ? { status: 'absent' }
              : {
                  status: 'ready',
                  view: {
                    boardId,
                    viewId: result.view.id,
                    viewKind: 'legacy_manual',
                    orderVersion: result.view.version,
                    grouping: LEGACY_TASK_KANBAN_GROUPING,
                  },
                },
        })
      })
      .catch(() => {
        if (!controller.signal.aborted) setRead({ boardId, state: { status: 'failed' } })
      })
    return () => controller.abort()
  }, [boardId, token])

  // A re-read keeps the last answer for the same Board until the new one arrives, so moving is not
  // switched off between a move and its token refresh; another Board starts from loading.
  const state: KanbanMoveViewState =
    boardId !== null && read !== null && read.boardId === boardId
      ? read.state
      : { status: 'loading' }
  return { state, reload }
}
