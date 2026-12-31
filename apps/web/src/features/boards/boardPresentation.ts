import type { ReactNode } from 'react'
import type { BoardFieldScope, BoardQuerySort } from '@sara/contracts'

/** One option of an option-backed field, from the entity schema. */
export interface BoardPresentationOption {
  readonly key: string
  readonly label: string
  /** An archived option still renders where it is set, but is never offered for a new pick. */
  readonly archived: boolean
}

/**
 * A cell's optimistic-concurrency token, exactly as the server issued it (`BoardQueryCellToken`):
 * the value row and its revision, a decimal string. `null` is an observed empty cell.
 */
export interface BoardPresentationCellToken {
  readonly value_id: string
  readonly value_revision: string
}

/** A renderer-ready Board row. Field-reference resolution belongs to the caller. */
export interface BoardPresentationRow {
  readonly object_ref_id: string
  readonly cells: Readonly<Record<string, unknown>>
  /** The backing record's id (for a Task: the task id), when the read carried one. */
  readonly recordId?: string
  /** The row's Board membership, which addresses a cell write. Absent: the row is read-only. */
  readonly membershipId?: string
  /**
   * Per-cell tokens keyed by column key, exactly as the server sent them. A column without a key
   * here has no token and is read-only; `null` is a token for an observed empty cell.
   */
  readonly cellTokens?: Readonly<Record<string, BoardPresentationCellToken | null>>
}

interface BoardPresentationColumnBase {
  readonly key: string
  readonly header: string
  readonly renderCell?: (value: unknown, row: BoardPresentationRow) => ReactNode
  /** The server's editing hint for this column (`writable: true`). Absent: never editable. */
  readonly writable?: true
  /** The runtime field this column shows, when it is one; a cell write addresses it. */
  readonly field?: { readonly scope: BoardFieldScope; readonly field_id: string }
  /**
   * The column's projected value type, when it is a projected field. `relation` is filter-only in
   * Core (never projected, sorted or edited), so it is not a column type.
   */
  readonly fieldType?: BoardQuerySort['field_type'] | 'user' | 'select' | 'status' | 'multi_select'
  /** The options of an option-backed column, in schema order, archived ones included. */
  readonly options?: readonly BoardPresentationOption[]
  /** The field requires a value: an editor offers no way to clear it. */
  readonly fieldConfig?: Record<string, unknown>
  readonly required?: true
  /** Optional display unit for a canonical numeric field; the stored cell remains minor units. */
  readonly numericUnit?: {
    readonly kind: 'minor_units'
    readonly scale: number
    readonly currency: string
  }
}

export type BoardPresentationColumn = BoardPresentationColumnBase &
  (
    | {
        readonly sortable: true
        /** Caller-resolved accessible name for the sort button. */
        readonly sortLabel: string
        readonly sortAscendingLabel: string
        readonly sortDescendingLabel: string
      }
    | {
        readonly sortable?: false
        readonly sortLabel?: never
        readonly sortAscendingLabel?: never
        readonly sortDescendingLabel?: never
      }
  )

/** The optional "Open" action a renderer shows per row or card, opening the record detail. */
export interface BoardOpenRecordConfig {
  /** The accessible name of the action for one row, e.g. "Open Ship it". */
  readonly label: (row: BoardPresentationRow) => string
  /** The visible text of the action. */
  readonly text: string
  readonly onOpen: (row: BoardPresentationRow) => void
  /** The record whose page is on the way; its row says so. */
  readonly opening?: string | null
}

export interface BoardPresentationEmptyState {
  readonly title: string
  readonly description: string
}

/**
 * The one number format every Board surface uses — table and list cells, Kanban cards and the
 * record detail — so the same value never reads differently in two places. Display only: sorting
 * is server-owned and never sees this string.
 */
export function formatBoardNumber(locale: string, value: number): string {
  return new Intl.NumberFormat(locale).format(value)
}

/**
 * Render primitive values without ever passing an arbitrary object to React.
 * Rich field kinds must provide a column renderer after the caller resolves their semantics.
 */
export function formatBoardCellValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }

  return '—'
}
