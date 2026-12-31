'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import type { BoardFieldValueInput } from '@sara/contracts'

import {
  BoardCellWriteApiRequestError,
  type BoardCellWriteFailureKind,
  writeBoardCell,
} from '@/lib/api/board-cell-write'
import { ObjectApiRequestError, readObjectRecord, writeObjectRecordValue } from '@/lib/api/objects'
import { readBoardRecord } from '@/lib/api/board-records'
import { toast } from '@/lib/toast'

import { boardCellToken } from './boardCellEditing'
import type {
  BoardPresentationCellToken,
  BoardPresentationColumn,
  BoardPresentationRow,
} from './boardPresentation'
import {
  type BoardProjectedFieldType,
  extractProjectedCellValue,
} from './boardQueryProjectionAdapter'

/**
 * BRD6 — the inline cell write controller.
 *
 * It owns what a table shows between a commit and the next read: the optimistic value, the token
 * the 200 answer returned (so the next edit writes against it), and — on a 409 — the server's
 * current value next to the user's recoverable draft. Any other failure puts the old value back and
 * produces exactly one announcement. It computes nothing about which cells are editable.
 */

export interface BoardCellCommit {
  /** The write body's `value`; `null` clears. */
  readonly input: BoardFieldValueInput | null
  /** What the cell shows while the write is in flight. */
  readonly display: string | number | boolean | readonly string[] | null
  /** A loaded Board row may use the same record-value writer as record detail. */
  readonly objectSource?: { readonly recordId: string; readonly schemaVersion: number }
}

/** A refused commit kept after a conflict. */
export interface BoardCellConflictDraft extends BoardCellCommit {
  /**
   * The 409 carried no current value this table can show: the server sends `current: null` both
   * for an empty cell and for a re-read that could not answer, and says nothing to tell them apart.
   * The cell then keeps what it showed before and says it cannot show the current value.
   */
  readonly currentUnreadable?: true
}

export type BoardCellEditStatus = 'saving' | 'saved' | 'conflict'

/** What a failed write is announced as. */
export type BoardCellFailureAnnouncementKind = BoardCellWriteFailureKind | 'conflict_unreadable'

interface CellOverride {
  readonly value: unknown
  /** Show the current read's own value, not `value` (a conflict whose value cannot be shown). */
  readonly keepReadValue?: true
  readonly token: BoardPresentationCellToken | null
  readonly status: BoardCellEditStatus | null
  /** The user's refused commit, kept after a conflict so it can be applied again or discarded. */
  readonly draft?: BoardCellConflictDraft
  /** Identity of the write a `saving` override belongs to. */
  readonly writeId?: number
}

export interface BoardCellEditAnnouncement {
  readonly id: number
  readonly message: string
}

export interface UseBoardCellEditsOptions {
  readonly boardId?: string
  /** Custom record surfaces silently reload a refused value; native Task drafts are preserved. */
  readonly customRecords?: boolean
  /** Boardless records use the same editor controller with their object value CAS route. */
  readonly objectSource?: { readonly recordId: string; readonly schemaVersion: number }
  /**
   * Identity of the rows' read: a new read supersedes every settled local override. A write still
   * in flight keeps its cell until its answer arrives, so the user's value is never dropped silently.
   */
  readonly readKey: unknown
  /** The one sentence announced for a failed write. */
  readonly describeFailure: (
    kind: BoardCellFailureAnnouncementKind,
    column: BoardPresentationColumn
  ) => string
}

export interface BoardCellEdits {
  /** The rows with optimistic values and returned tokens applied. */
  readonly applyTo: (rows: readonly BoardPresentationRow[]) => readonly BoardPresentationRow[]
  readonly statusOf: (objectRefId: string, columnKey: string) => BoardCellEditStatus | null
  /** The refused draft of a cell in conflict, or `null`. */
  readonly conflictDraftOf: (
    objectRefId: string,
    columnKey: string
  ) => BoardCellConflictDraft | null
  readonly commit: (
    row: BoardPresentationRow,
    column: BoardPresentationColumn,
    change: BoardCellCommit
  ) => Promise<void>
  /** Apply the refused draft again (against the current token), or drop it. */
  readonly resolveConflict: (
    row: BoardPresentationRow,
    column: BoardPresentationColumn,
    choice: 'retry' | 'discard'
  ) => Promise<void>
  readonly announcement: BoardCellEditAnnouncement | null
}

function cellKey(objectRefId: string, columnKey: string): string {
  return `${objectRefId}\u0000${columnKey}`
}

export function useBoardCellEdits({
  boardId,
  customRecords = false,
  objectSource,
  readKey,
  describeFailure,
}: UseBoardCellEditsOptions): BoardCellEdits {
  const [overrides, setOverrides] = useState<ReadonlyMap<string, CellOverride>>(() => new Map())
  const [announcement, setAnnouncement] = useState<BoardCellEditAnnouncement | null>(null)
  const announcementId = useRef(0)
  const generation = useRef(0)
  const writeSeq = useRef(0)
  /** The latest write per cell, kept synchronously so an answer knows whether it is still current. */
  const latestWrite = useRef(new Map<string, number>())
  const overridesRef = useRef(overrides)
  overridesRef.current = overrides

  // A fresh read carries fresh values and tokens: settled overrides describe the old one. A write
  // still in flight keeps its optimistic value; its answer settles it against the fresh read.
  const [scope, setScope] = useState<unknown>(readKey)
  if (scope !== readKey) {
    setScope(readKey)
    const inFlight = new Map<string, CellOverride>()
    for (const [key, override] of overrides) {
      if (override.status === 'saving') inFlight.set(key, override)
    }
    setOverrides(inFlight)
    generation.current += 1
  }

  const announce = useCallback((message: string) => {
    announcementId.current += 1
    setAnnouncement({ id: announcementId.current, message })
  }, [])

  const setOverride = (key: string, next: CellOverride | null) =>
    setOverrides((current) => {
      const map = new Map(current)
      if (next === null) map.delete(key)
      else map.set(key, next)
      return map
    })
  /** Settle a write's cell, unless something else took the cell over meanwhile. */
  const settle = (key: string, writeId: number, next: CellOverride | null) =>
    setOverrides((current) => {
      if (current.get(key)?.writeId !== writeId) return current
      const map = new Map(current)
      if (next === null) map.delete(key)
      else map.set(key, next)
      return map
    })

  const write = useCallback(
    async (
      row: BoardPresentationRow,
      column: BoardPresentationColumn,
      change: BoardCellCommit,
      token: BoardPresentationCellToken | null,
      previous: CellOverride | undefined
    ) => {
      // A detail view's fixed binding wins; a Board move binds only its own loaded row.
      const source = objectSource ?? change.objectSource
      if (
        !column.field ||
        !column.fieldType ||
        (source
          ? row.recordId !== source.recordId || column.field.scope !== 'object'
          : !boardId || !row.membershipId)
      )
        return
      const fieldType: BoardProjectedFieldType = column.fieldType
      const key = cellKey(row.object_ref_id, column.key)
      const started = generation.current
      writeSeq.current += 1
      const writeId = writeSeq.current
      latestWrite.current.set(key, writeId)
      setOverride(key, { value: change.display, token, status: 'saving', writeId })
      try {
        const result = source
          ? await (async () => {
              await writeObjectRecordValue(source.recordId, column.field!.field_id, {
                expected_schema_version: source.schemaVersion,
                expected: token,
                value: change.input,
              })
              const detail = await readObjectRecord(source.recordId)
              const cell = detail.editable_cells?.find(
                (entry) => entry.field_id === column.field!.field_id
              )
              if (!cell) throw new ObjectApiRequestError('Updated cell could not be reread', 200)
              return { cell: cell.value === null ? null : { value: cell.value }, token: cell.token }
            })()
          : await writeBoardCell(boardId!, row.membershipId!, {
              field: column.field,
              expected: token,
              value: change.input,
            })
        let value: unknown = change.display
        try {
          value =
            result.cell === null
              ? null
              : extractProjectedCellValue(fieldType, result.cell.value, column.key)
        } catch {
          // A value the renderers cannot read keeps the committed display; the token still moves.
        }
        // After a fresh read too: this answer is at least as new as the value it wrote.
        settle(key, writeId, { value, token: result.token, status: 'saved' })
      } catch (caught) {
        if (latestWrite.current.get(key) !== writeId) return
        if ((customRecords || source) && row.recordId &&
            ((caught instanceof ObjectApiRequestError && caught.status === 409) ||
             (caught instanceof BoardCellWriteApiRequestError && caught.status === 409))) {
          // A custom-record conflict refreshes authority; it never retries the refused write.
          // Tasks retain their existing recoverable-draft conflict behavior below.
          try {
            const detail = source
              ? await readObjectRecord(source.recordId)
              : await readBoardRecord(boardId!, row.recordId)
            if (latestWrite.current.get(key) !== writeId) return
            if (generation.current !== started) {
              settle(key, writeId, null)
              return
            }
            const cell = detail.editable_cells?.find(entry =>
              entry.field_id === column.field!.field_id && entry.scope === column.field!.scope &&
              entry.field_type === fieldType)
            if (detail.record.id !== row.recordId || !cell) throw new Error('Current cell is unavailable')
            const value = cell.value === null ? null
              : extractProjectedCellValue(fieldType, cell.value, column.key)
            settle(key, writeId, { value, token: cell.token, status: null })
          } catch {
            if (latestWrite.current.get(key) !== writeId) return
            settle(key, writeId, generation.current === started ? (previous ?? null) : null)
            toast({ description: describeFailure('conflict_unreadable', column), variant: 'destructive' })
          }
          return
        }
        const error =
          (caught instanceof BoardCellWriteApiRequestError
            ? caught
            : new BoardCellWriteApiRequestError(
                caught instanceof Error ? caught.message : 'The cell write failed.',
                caught instanceof ObjectApiRequestError
                  ? caught.status === 403
                    ? 'forbidden'
                    : caught.status === 409
                      ? 'conflict'
                      : caught.status >= 500
                        ? 'unavailable'
                        : 'invalid'
                  : 'network',
                caught instanceof ObjectApiRequestError ? caught.status : 0,
                caught instanceof ObjectApiRequestError ? caught.code : null,
                null
              ))
        if (error.kind === 'conflict') {
          // Show what the cell holds now, write against its token next, and keep the draft.
          let current: { readonly value: unknown } | null = null
          if (error.current !== null) {
            try {
              current = {
                value: extractProjectedCellValue(fieldType, error.current.value, column.key),
              }
            } catch {
              current = null
            }
          }
          if (current === null) {
            // `current: null` is an empty cell or a failed re-read; nothing tells them apart, so
            // never show it as empty: keep what the cell showed before and say so.
            settle(key, writeId, {
              value: row.cells[column.key],
              ...(generation.current === started ? {} : { keepReadValue: true as const }),
              token: error.current?.token ?? null,
              status: 'conflict',
              draft: { ...change, currentUnreadable: true },
            })
            announce(describeFailure('conflict_unreadable', column))
            return
          }
          settle(key, writeId, {
            value: current.value,
            token: error.current?.token ?? null,
            status: 'conflict',
            draft: change,
          })
          announce(describeFailure('conflict', column))
          return
        }
        // Roll back to what was shown before this commit — or, after a fresh read, to that read.
        settle(key, writeId, generation.current === started ? (previous ?? null) : null)
        announce(describeFailure(error.kind, column))
      }
    },
    [announce, boardId, customRecords, objectSource, describeFailure]
  )

  const commit = useCallback(
    async (row: BoardPresentationRow, column: BoardPresentationColumn, change: BoardCellCommit) => {
      const key = cellKey(row.object_ref_id, column.key)
      const previous = overridesRef.current.get(key)
      if (previous?.status === 'saving') return
      await write(row, column, change, boardCellToken(row, column), previous)
    },
    [write]
  )

  const resolveConflict = useCallback(
    async (
      row: BoardPresentationRow,
      column: BoardPresentationColumn,
      choice: 'retry' | 'discard'
    ) => {
      const key = cellKey(row.object_ref_id, column.key)
      const conflict = overridesRef.current.get(key)
      if (!conflict || conflict.status !== 'conflict' || !conflict.draft) return
      const settled: CellOverride = {
        value: conflict.value,
        ...(conflict.keepReadValue ? { keepReadValue: true as const } : {}),
        token: conflict.token,
        status: 'saved',
      }
      if (choice === 'discard') {
        setOverride(key, settled)
        return
      }
      await write(row, column, conflict.draft, conflict.token, settled)
    },
    [write]
  )

  const applyTo = useCallback(
    (rows: readonly BoardPresentationRow[]) => {
      if (overrides.size === 0) return rows
      return rows.map((row) => {
        let cells: Record<string, unknown> | null = null
        let tokens: Record<string, BoardPresentationCellToken | null> | null = null
        for (const columnKey of Object.keys(row.cells)) {
          const override = overrides.get(cellKey(row.object_ref_id, columnKey))
          if (!override) continue
          cells ??= { ...row.cells }
          tokens ??= { ...(row.cellTokens ?? {}) }
          if (!override.keepReadValue) cells[columnKey] = override.value
          tokens[columnKey] = override.token
        }
        return cells === null ? row : { ...row, cells, cellTokens: tokens ?? row.cellTokens }
      })
    },
    [overrides]
  )

  const statusOf = useCallback(
    (objectRefId: string, columnKey: string) =>
      overrides.get(cellKey(objectRefId, columnKey))?.status ?? null,
    [overrides]
  )
  const conflictDraftOf = useCallback(
    (objectRefId: string, columnKey: string) => {
      const override = overrides.get(cellKey(objectRefId, columnKey))
      return override?.status === 'conflict' ? (override.draft ?? null) : null
    },
    [overrides]
  )

  return useMemo(
    () => ({ applyTo, statusOf, conflictDraftOf, commit, resolveConflict, announcement }),
    [announcement, applyTo, commit, conflictDraftOf, resolveConflict, statusOf]
  )
}
