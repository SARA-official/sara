'use client'

import {
  type ColumnDef,
  type OnChangeFn,
  type RowSelectionState,
  type SortingState,
  flexRender,
  functionalUpdate,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { createContext, useContext, useMemo } from 'react'
import type { BoardViewColumn } from '@sara/contracts'

import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableSortButton,
  Button,
  Checkbox,
  Field,
  Input,
} from '@/design-system'

import type {
  BoardCellCommit,
  BoardCellConflictDraft,
  BoardCellEditStatus,
} from './useBoardCellEdits'
import {
  type BoardOpenRecordConfig,
  type BoardPresentationColumn,
  type BoardPresentationEmptyState,
  type BoardPresentationRow,
  formatBoardCellValue,
} from './boardPresentation'
import { BoardEditableCell } from './BoardEditableCell'
import { isBoardCellEditable } from './boardCellEditing'
import { OptionSelect } from './OptionSelect'
import styles from './BoardViews.module.css'
import {
  assertBoardObjectRefIds,
  type BoardSelectionConfig,
  explicitIdsFromRowSelection,
  getBoardPageSelectionState,
} from './boardSelection'

/**
 * BRD6 — the optional inline-editing seam. Without it the table is exactly as before. With it, a
 * cell becomes editable only where `isBoardCellEditable` finds the server's own writable hint,
 * membership and cell token; everything else stays read-only.
 */
export interface BoardTableEditing {
  readonly statusOf: (objectRefId: string, columnKey: string) => BoardCellEditStatus | null
  readonly conflictDraftOf: (
    objectRefId: string,
    columnKey: string
  ) => BoardCellConflictDraft | null
  readonly onCommit: (
    row: BoardPresentationRow,
    column: BoardPresentationColumn,
    change: BoardCellCommit
  ) => void
  readonly onResolveConflict: (
    row: BoardPresentationRow,
    column: BoardPresentationColumn,
    choice: 'retry' | 'discard'
  ) => void
  /** The one live announcement of a failed write. */
  readonly announcement: { readonly id: number; readonly message: string } | null
  /**
   * The IANA time zone a `datetime` editor shows and reads wall-clock time in — the same zone the
   * column's own renderer formats with. Absent: the device's zone.
   */
  readonly timeZone?: string
}

/**
 * The editing seam reaches the cells through context, not through the column definitions: TanStack
 * renders a column's `cell` function as a component, so a new function after every edit-state change
 * would be a new component type and would remount every cell — dropping an open editor's draft and
 * sending focus to the page body.
 */
export const BoardPresentationEditingContext = createContext<BoardTableEditing | undefined>(
  undefined
)

interface BoardTableBodyCellProps {
  readonly column: BoardPresentationColumn
  readonly row: BoardPresentationRow
  readonly value: unknown
}

export function BoardPresentationCell({ column, row, value }: BoardTableBodyCellProps) {
  const editing = useContext(BoardPresentationEditingContext)
  const renderValue = (next: unknown) =>
    column.renderCell ? column.renderCell(next, row) : formatBoardCellValue(next)
  const display = renderValue(value)
  if (!editing || !isBoardCellEditable(row, column) || column.fieldType === undefined) {
    return <>{display}</>
  }
  return (
    <BoardEditableCell
      column={{ ...column, fieldType: column.fieldType }}
      conflictDraft={editing.conflictDraftOf(row.object_ref_id, column.key)}
      display={display}
      onCommit={(change) => editing.onCommit(row, column, change)}
      onResolveConflict={(choice) => editing.onResolveConflict(row, column, choice)}
      renderValue={renderValue}
      row={row}
      status={editing.statusOf(row.object_ref_id, column.key)}
      timeZone={editing.timeZone}
    />
  )
}

export function BoardEditingAnnouncement({ editing }: { readonly editing?: BoardTableEditing }) {
  return editing ? (
    <p className={styles.announcement} role="status" aria-live="polite">
      {editing.announcement ? (
        <span key={editing.announcement.id}>{editing.announcement.message}</span>
      ) : null}
    </p>
  ) : null
}

export interface BoardTableProps {
  readonly caption: string
  readonly columns: readonly BoardPresentationColumn[]
  readonly columnLayout?: readonly BoardTableColumnLayout[]
  readonly onColumnLayoutChange?: (layout: readonly BoardTableColumnLayout[]) => void
  readonly columnLayoutLabels?: BoardTableColumnLayoutLabels
  /** A record list in the task list's quiet look: layout form collapsed, row opens on click, no "open" text. */
  readonly quiet?: boolean
  readonly editing?: BoardTableEditing
  /** An "Open" action per row, opening the record detail. Absent: no action column. */
  readonly openRecord?: BoardOpenRecordConfig
  readonly emptyState: BoardPresentationEmptyState
  readonly onSortingChange?: OnChangeFn<SortingState>
  readonly rows: readonly BoardPresentationRow[]
  readonly selection?: BoardSelectionConfig
  readonly sorting?: SortingState
}

export interface BoardTableColumnLayout {
  readonly key: string
  readonly order: number
  readonly widthPx: number
  readonly pinned: BoardViewColumn['pinned']
  readonly visible: boolean
}

export interface BoardTableColumnLayoutLabels {
  readonly title: string
  readonly show: (column: string) => string
  readonly hide: (column: string) => string
  readonly moveEarlier: (column: string) => string
  readonly moveLater: (column: string) => string
  readonly moveEarlierButton: string
  readonly moveLaterButton: string
  readonly width: (column: string) => string
  readonly pin: (column: string) => string
  readonly pinNone: string
  readonly pinLeft: string
  readonly pinRight: string
}

const pinnedSide = (pinned: BoardViewColumn['pinned'] | undefined) =>
  pinned === 'left' ? 'start' : pinned === 'right' ? 'end' : undefined

export function BoardTable({
  caption,
  columns,
  columnLayout,
  onColumnLayoutChange,
  columnLayoutLabels,
  quiet = false,
  editing,
  emptyState,
  openRecord,
  onSortingChange,
  rows,
  selection,
  sorting = [],
}: BoardTableProps) {
  const selectedIds = selection?.selectedIds ?? []
  const sortingEnabled = onSortingChange !== undefined
  const layoutByKey = useMemo(
    () => new Map((columnLayout ?? []).map((column) => [column.key, column])),
    [columnLayout]
  )
  // Memoised so `tableColumns` below keeps its identity: each column's `cell` renderer is a
  // component to flexRender, and a new renderer per render remounts every cell, dropping focus and
  // any open editor (the layout work in 9dee621ab recomputed this on every render).
  const orderedColumns = useMemo(
    () =>
      [...columns].sort((left, right) => {
        const leftOrder = layoutByKey.get(left.key)?.order ?? columns.indexOf(left)
        const rightOrder = layoutByKey.get(right.key)?.order ?? columns.indexOf(right)
        return leftOrder - rightOrder || columns.indexOf(left) - columns.indexOf(right)
      }),
    [columns, layoutByKey]
  )
  const visibleColumns = useMemo(
    () => orderedColumns.filter((column) => layoutByKey.get(column.key)?.visible !== false),
    [orderedColumns, layoutByKey]
  )
  const pinOffsets = new Map<string, { left?: number; right?: number }>()
  let leftOffset = 0
  for (const column of visibleColumns) {
    const layout = layoutByKey.get(column.key)
    if (layout?.pinned === 'left') {
      pinOffsets.set(column.key, { left: leftOffset })
      leftOffset += layout.widthPx
    }
  }
  let rightOffset = 0
  for (const column of [...visibleColumns].reverse()) {
    const layout = layoutByKey.get(column.key)
    if (layout?.pinned === 'right') {
      pinOffsets.set(column.key, { ...pinOffsets.get(column.key), right: rightOffset })
      rightOffset += layout.widthPx
    }
  }
  // Stable across edit-state changes (see `BoardTableEditingContext`): only the columns themselves
  // and whether sorting is offered at all shape the definitions.
  const tableColumns = useMemo<ColumnDef<BoardPresentationRow, unknown>[]>(
    () =>
      visibleColumns.map((column) => ({
        id: column.key,
        accessorFn: (row) => row.cells[column.key],
        header: column.header,
        enableSorting: column.sortable === true && sortingEnabled,
        cell: (context) => (
          <BoardPresentationCell
            column={column}
            row={context.row.original}
            value={context.getValue()}
          />
        ),
      })),
    [visibleColumns, sortingEnabled]
  )
  const tableRows = useMemo(() => [...rows], [rows])
  const visibleObjectRefIds = useMemo(() => tableRows.map((row) => row.object_ref_id), [tableRows])
  assertBoardObjectRefIds(visibleObjectRefIds)
  const pageSelectionState = getBoardPageSelectionState(selectedIds, visibleObjectRefIds)
  const rowSelection = useMemo<RowSelectionState>(
    () => Object.fromEntries(selectedIds.map((objectRefId) => [objectRefId, true])),
    [selectedIds]
  )
  const handleRowSelectionChange: OnChangeFn<RowSelectionState> = (updater) => {
    if (!selection) return
    const nextRowSelection = functionalUpdate(updater, rowSelection)
    selection.onChange(
      explicitIdsFromRowSelection(selectedIds, visibleObjectRefIds, nextRowSelection)
    )
  }

  const table = useReactTable({
    data: tableRows,
    columns: tableColumns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.object_ref_id,
    manualFiltering: true,
    manualGrouping: true,
    manualPagination: true,
    manualSorting: true,
    onSortingChange,
    onRowSelectionChange: handleRowSelectionChange,
    enableRowSelection: selection !== undefined,
    state: { rowSelection, sorting },
  })

  return (
    <BoardPresentationEditingContext.Provider value={editing}>
      <BoardEditingAnnouncement editing={editing} />
      {columnLayout && onColumnLayoutChange && columnLayoutLabels ? (
        <fieldset
          className={styles.layout}
          hidden={quiet}
        >
          <legend>{columnLayoutLabels.title}</legend>
          {orderedColumns.map((column, index) => {
            const layout = layoutByKey.get(column.key) ?? {
              key: column.key,
              order: index,
              widthPx: 240,
              pinned: 'none' as const,
              visible: true,
            }
            const move = (offset: -1 | 1) => {
              const target = index + offset
              if (target < 0 || target >= orderedColumns.length) return
              const next = orderedColumns.map((entry, order) => ({
                key: entry.key,
                order,
                widthPx: layoutByKey.get(entry.key)?.widthPx ?? 240,
                pinned: layoutByKey.get(entry.key)?.pinned ?? 'none',
                visible: layoutByKey.get(entry.key)?.visible ?? true,
              }))
              ;[next[index], next[target]] = [next[target]!, next[index]!]
              onColumnLayoutChange(next.map((entry, order) => ({ ...entry, order })))
            }
            const change = (value: Partial<BoardTableColumnLayout>) => {
              const next = orderedColumns.map((entry, order) => ({
                key: entry.key,
                order,
                widthPx: layoutByKey.get(entry.key)?.widthPx ?? 240,
                pinned: layoutByKey.get(entry.key)?.pinned ?? 'none',
                visible: layoutByKey.get(entry.key)?.visible ?? true,
              }))
              onColumnLayoutChange(
                next.map((entry) => (entry.key === column.key ? { ...entry, ...value } : entry))
              )
            }
            return (
              <div className={styles.layoutRow} key={column.key}>
                <Checkbox
                  size="sm"
                  aria-label={
                    layout.visible
                      ? columnLayoutLabels.hide(column.header)
                      : columnLayoutLabels.show(column.header)
                  }
                  checked={layout.visible}
                  onCheckedChange={(checked) => change({ visible: checked === true })}
                />
                <span className={styles.layoutName}>{column.header}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={index === 0}
                  aria-label={columnLayoutLabels.moveEarlier(column.header)}
                  onClick={() => move(-1)}
                >
                  {columnLayoutLabels.moveEarlierButton}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={index === orderedColumns.length - 1}
                  aria-label={columnLayoutLabels.moveLater(column.header)}
                  onClick={() => move(1)}
                >
                  {columnLayoutLabels.moveLaterButton}
                </Button>
                <Field className={styles.layoutField} label={columnLayoutLabels.width(column.header)}>
                  <Input
                    size="sm"
                    type="number"
                    min={40}
                    max={1600}
                    step={10}
                    value={layout.widthPx}
                    onChange={(event) => {
                      const widthPx = Number(event.target.value)
                      if (Number.isInteger(widthPx) && widthPx >= 40 && widthPx <= 1600)
                        change({ widthPx })
                    }}
                  />
                </Field>
                <div className={styles.layoutField}>
                  <OptionSelect<BoardViewColumn['pinned']>
                    label={columnLayoutLabels.pin(column.header)}
                    value={layout.pinned}
                    onChange={(pinned) => change({ pinned })}
                    options={[
                      { value: 'none', label: columnLayoutLabels.pinNone },
                      { value: 'left', label: columnLayoutLabels.pinLeft },
                      { value: 'right', label: columnLayoutLabels.pinRight },
                    ]}
                  />
                </div>
              </div>
            )
          })}
        </fieldset>
      ) : null}
      <div
        aria-label={caption}
        className={styles.frame}
        role="region"
        tabIndex={0}
      >
        <Table appearance="quiet" density="compact" containerClassName={styles.frameTable}>
          <TableCaption visuallyHidden>{caption}</TableCaption>
          <TableHeader>
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id}>
                {selection ? (
                  <TableHead>
                    <Checkbox
                      size="sm"
                      aria-label={
                        pageSelectionState === 'all'
                          ? selection.labels.clearPage
                          : selection.labels.selectPage
                      }
                      checked={
                        pageSelectionState === 'all'
                          ? true
                          : pageSelectionState === 'partial'
                            ? 'indeterminate'
                            : false
                      }
                      disabled={visibleObjectRefIds.length === 0}
                      onCheckedChange={() =>
                        table.toggleAllPageRowsSelected(pageSelectionState !== 'all')
                      }
                    />
                  </TableHead>
                ) : null}
                {headerGroup.headers.map((header) => {
                  const presentationColumn = visibleColumns[header.index]
                  const layout = layoutByKey.get(presentationColumn?.key ?? '')
                  const sorted = header.column.getIsSorted()
                  const canSort = header.column.getCanSort()

                  return (
                    <TableHead
                      key={header.id}
                      pinned={pinnedSide(layout?.pinned)}
                      style={
                        layout
                          ? {
                              width: layout.widthPx,
                              minWidth: layout.widthPx,
                              maxWidth: layout.widthPx,
                              ...pinOffsets.get(presentationColumn.key),
                            }
                          : undefined
                      }
                      sortDirection={
                        canSort
                          ? sorted === 'asc'
                            ? 'ascending'
                            : sorted === 'desc'
                              ? 'descending'
                              : 'none'
                          : undefined
                      }
                    >
                      {canSort && presentationColumn?.sortable ? (
                        <TableSortButton
                          aria-label={
                            sorted === 'asc'
                              ? presentationColumn.sortAscendingLabel
                              : sorted === 'desc'
                                ? presentationColumn.sortDescendingLabel
                                : presentationColumn.sortLabel
                          }
                          data-sort-direction={sorted || undefined}
                          onClick={header.column.getToggleSortingHandler()}
                          sortDirection={
                            sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none'
                          }
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                        </TableSortButton>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </TableHead>
                  )
                })}
                {openRecord ? (
                  <TableHead>
                    <span className="sr-only">{openRecord.text}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody
            emptyColumnCount={Math.max(
              visibleColumns.length + (selection ? 1 : 0) + (openRecord ? 1 : 0),
              1
            )}
            emptyState={{
              state: 'empty',
              title: emptyState.title,
              description: emptyState.description,
            }}
          >
            {table.getRowModel().rows.map((row) => (
              <TableRow
                data-object-ref-id={row.original.object_ref_id}
                key={row.id}
                interactive={quiet && openRecord !== undefined}
                aria-busy={(openRecord?.opening != null && openRecord.opening === row.original.recordId) || undefined}
                onClick={
                  quiet && openRecord
                    ? (event) => {
                        if (
                          (event.target as HTMLElement).closest(
                            'button, a, input, select, textarea, [role="checkbox"]'
                          )
                        )
                          return
                        openRecord.onOpen(row.original)
                      }
                    : undefined
                }
              >
                {selection ? (
                  <TableCell>
                    <Checkbox
                      size="sm"
                      aria-label={selection.labels.row(row.original.object_ref_id)}
                      checked={row.getIsSelected()}
                      onCheckedChange={(checked) => row.toggleSelected(checked === true)}
                    />
                  </TableCell>
                ) : null}
                {row.getVisibleCells().map((cell) => {
                  const layout = layoutByKey.get(cell.column.id)
                  return (
                    <TableCell
                      key={cell.id}
                      pinned={pinnedSide(layout?.pinned)}
                      style={
                        layout
                          ? {
                              width: layout.widthPx,
                              minWidth: layout.widthPx,
                              maxWidth: layout.widthPx,
                              ...pinOffsets.get(cell.column.id),
                            }
                          : undefined
                      }
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  )
                })}
                {openRecord ? (
                  <TableCell>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className={quiet ? 'sr-only' : undefined}
                      aria-label={openRecord.label(row.original)}
                      loading={openRecord.opening != null && openRecord.opening === row.original.recordId}
                      onClick={() => openRecord.onOpen(row.original)}
                    >
                      {openRecord.text}
                    </Button>
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </BoardPresentationEditingContext.Provider>
  )
}
