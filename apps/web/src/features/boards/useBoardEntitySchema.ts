'use client'

import { useCallback, useEffect, useState } from 'react'
import type { BoardEntitySchemaRead } from '@sara/contracts'

import {
  BoardEntitySchemaApiRequestError,
  readBoardEntitySchema,
  type BoardEntitySchemaFailureKind,
} from '@/lib/api/board-entity-schema'

/**
 * One Board entity-schema read, shared by everything on a screen that needs the schema — the
 * field picker, the Kanban group picker and the option labels of projected cells — so a screen
 * reads it once rather than once per consumer.
 */

export type BoardEntitySchemaState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly kind: BoardEntitySchemaFailureKind }
  | { readonly status: 'read'; readonly read: BoardEntitySchemaRead }

export interface BoardEntitySchemaHandle {
  readonly state: BoardEntitySchemaState
  readonly reload: () => void
}

/** Read the entity schema of `boardId`; `null` reads nothing and reports `idle`. */
export function useBoardEntitySchema(boardId: string | null): BoardEntitySchemaHandle {
  const [result, setResult] = useState<{
    readonly boardId: string
    readonly token: number
    readonly state: BoardEntitySchemaState
  } | null>(null)
  const [token, setToken] = useState(0)
  const reload = useCallback(() => setToken((current) => current + 1), [])

  useEffect(() => {
    if (boardId === null) return
    const controller = new AbortController()
    readBoardEntitySchema(boardId, { signal: controller.signal })
      .then((read) => {
        if (!controller.signal.aborted) {
          setResult({ boardId, token, state: { status: 'read', read } })
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setResult({
          boardId,
          token,
          state: {
            status: 'failed',
            kind: error instanceof BoardEntitySchemaApiRequestError ? error.kind : 'server',
          },
        })
      })
    return () => controller.abort()
  }, [boardId, token])

  const state: BoardEntitySchemaState =
    boardId === null
      ? { status: 'idle' }
      : result !== null && result.boardId === boardId && result.token === token
        ? result.state
        : { status: 'loading' }
  return { state, reload }
}
