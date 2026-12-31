'use client'

import {
  type CellContext,
  type ColumnDef,
  type OnChangeFn,
  type RowSelectionState,
  type SortingState,
  flexRender,
  functionalUpdate,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { createElement, useMemo } from 'react'

import { Button, Checkbox, EmptyState } from '@/design-system'
import {
  BoardEditingAnnouncement,
  BoardPresentationCell,
  BoardPresentationEditingContext,
  type BoardTableEditing,
} from './BoardTable'

import {
  type BoardOpenRecordConfig,
  type BoardPresentationColumn,
  type BoardPresentationEmptyState,
  type BoardPresentationRow,
} from './boardPresentation'
import {
  assertBoardObjectRefIds,
  type BoardSelectionConfig,
  explicitIdsFromRowSelection,
  getBoardPageSelectionState,
} from './boardSelection'
import styles from './BoardViews.module.css'

export interface BoardListProps {
  readonly caption: string
  readonly columns: readonly BoardPresentationColumn[]
  readonly emptyState: BoardPresentationEmptyState
  readonly editing?: BoardTableEditing
  readonly onSortingChange?: OnChangeFn<SortingState>
  readonly rows: readonly BoardPresentationRow[]
  readonly selection?: BoardSelectionConfig
  readonly sorting?: SortingState
  /** An "Open" action per item, opening the record detail. */
  readonly openRecord?: BoardOpenRecordConfig
}

interface BoardListCellMeta {
  readonly presentationColumn: BoardPresentationColumn
}

// flexRender treats a cell template function as a React component type. Keep that type stable
// across sorting and screen-state rerenders; the column meta carries the current presentation data.
function BoardListCellRenderer(context: CellContext<BoardPresentationRow, unknown>) {
  const meta = context.column.columnDef.meta as BoardListCellMeta | undefined
  if (!meta) return null

  return (
    <BoardPresentationCell
      column={meta.presentationColumn}
      row={context.row.original}
      value={context.getValue()}
    />
  )
}

export function BoardList({
  caption,
  columns,
  emptyState,
  editing,
  onSortingChange,
  rows,
  selection,
  sorting = [],
  openRecord,
}: BoardListProps) {
  const selectedIds = selection?.selectedIds ?? []
  const listColumns = useMemo<ColumnDef<BoardPresentationRow, unknown>[]>(
    () =>
      columns.map((column) => ({
        id: column.key,
        accessorFn: (row) => row.cells[column.key],
        header: column.header,
        enableSorting: column.sortable === true && onSortingChange !== undefined,
        meta: { presentationColumn: column },
        cell: BoardListCellRenderer,
      })),
    [columns, onSortingChange]
  )
  const listRows = useMemo(() => [...rows], [rows])
  const visibleObjectRefIds = useMemo(() => listRows.map((row) => row.object_ref_id), [listRows])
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
    data: listRows,
    columns: listColumns,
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

  if (table.getRowModel().rows.length === 0) {
    return (
      <section aria-label={caption}>
        <EmptyState state="empty" title={emptyState.title} description={emptyState.description} />
      </section>
    )
  }

  return createElement(
    BoardPresentationEditingContext.Provider,
    { value: editing },
    <section aria-label={caption} className={styles.list}>
      <BoardEditingAnnouncement editing={editing} />
      {table
        .getHeaderGroups()
        .some((group) => group.headers.some((header) => header.column.getCanSort())) ? (
        <div aria-label={`${caption} sorting`} className={styles.sorting} role="group">
          {table.getHeaderGroups().flatMap((headerGroup) =>
            headerGroup.headers.map((header) => {
              const presentationColumn = columns[header.index]
              if (!header.column.getCanSort() || !presentationColumn?.sortable) return null

              const sorted = header.column.getIsSorted()
              return (
                <Button
                  aria-label={
                    sorted === 'asc'
                      ? presentationColumn.sortAscendingLabel
                      : sorted === 'desc'
                        ? presentationColumn.sortDescendingLabel
                        : presentationColumn.sortLabel
                  }
                  aria-pressed={sorted !== false}
                  data-sort-direction={sorted || undefined}
                  key={header.id}
                  onClick={header.column.getToggleSortingHandler()}
                  size="xs"
                  trailingIcon={
                    sorted === 'asc'
                      ? 'action.moveUp'
                      : sorted === 'desc'
                        ? 'action.moveDown'
                        : undefined
                  }
                  variant="neutral"
                >
                  {flexRender(header.column.columnDef.header, header.getContext())}
                </Button>
              )
            })
          )}
        </div>
      ) : null}

      {selection ? (
        <div>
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
            onCheckedChange={() => table.toggleAllPageRowsSelected(pageSelectionState !== 'all')}
          />
        </div>
      ) : null}

      <ul className={styles.items} role="list">
        {table.getRowModel().rows.map((row) => (
          <li className={styles.item} data-object-ref-id={row.original.object_ref_id} key={row.id}>
            {selection ? (
              <Checkbox
                size="sm"
                aria-label={selection.labels.row(row.original.object_ref_id)}
                checked={row.getIsSelected()}
                onCheckedChange={(checked) => row.toggleSelected(checked === true)}
              />
            ) : null}
            <dl className={styles.facts}>
              {row.getVisibleCells().map((cell) => (
                <div key={cell.id}>
                  <dt>
                    {String(cell.column.columnDef.header)}
                  </dt>
                  <dd>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </dd>
                </div>
              ))}
            </dl>
            {openRecord ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={openRecord.label(row.original)}
                onClick={() => openRecord.onOpen(row.original)}
              >
                {openRecord.text}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  )
}
