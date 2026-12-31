import type { BoardPresentationColumn, BoardPresentationRow } from './boardPresentation'
import { assertBoardObjectRefIds } from './boardSelection'

/** The native Task fields returned by a legacy (unprojected) Board query. */
export interface TaskQueryListRow {
  readonly id: string
  readonly title?: string | null
  readonly status?: string | null
  readonly priority?: string | null
  readonly due_date?: string | null
}

export interface TaskQueryListLabels {
  readonly title: string
  readonly status: string
  readonly priority: string
  readonly dueDate: string
  readonly untitled: string
  readonly sort: (column: string) => string
  readonly sortedAscending: (column: string) => string
  readonly sortedDescending: (column: string) => string
}

/**
 * Present legacy query rows to BoardList without changing their query shape or identity.
 * A legacy row has a Task id rather than a projected object_ref_id; List uses that id solely as
 * its render key. Projected rows already use the canonical projection adapter and need no mapping.
 */
export function legacyTaskQueryToListPresentation(
  rows: readonly TaskQueryListRow[],
  labels: TaskQueryListLabels,
  formatDueDate: (value: string) => string
): {
  readonly columns: readonly BoardPresentationColumn[]
  readonly rows: readonly BoardPresentationRow[]
} {
  assertBoardObjectRefIds(rows.map((row) => row.id))

  const column = (key: string, header: string): BoardPresentationColumn => ({
    key,
    header,
    sortable: true,
    sortLabel: labels.sort(header),
    sortAscendingLabel: labels.sortedAscending(header),
    sortDescendingLabel: labels.sortedDescending(header),
  })

  return {
    columns: [
      {
        ...column('title', labels.title),
        renderCell: (value) => (typeof value === 'string' && value ? value : labels.untitled),
      },
      column('status', labels.status),
      column('priority', labels.priority),
      {
        ...column('due_date', labels.dueDate),
        renderCell: (value) => (typeof value === 'string' && value ? formatDueDate(value) : '—'),
      },
    ],
    rows: rows.map((row) => ({
      object_ref_id: row.id,
      cells: {
        title: row.title ?? null,
        status: row.status ?? null,
        priority: row.priority ?? null,
        due_date: row.due_date ?? null,
      },
    })),
  }
}
