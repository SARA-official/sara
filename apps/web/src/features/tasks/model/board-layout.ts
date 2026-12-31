import { BOARD_COLUMN_KEYS, isBoardColumnKey, type BoardColumnKey } from './board-model'

/** Display choices only; tasks and their workflow values remain owned by Core. */
export type TaskBoardLayoutDensity = 'compact' | 'standard' | 'detailed'

export interface TaskBoardLayout {
  /** Card density from the Display menu. */
  density: TaskBoardLayoutDensity
  /** Whether lanes with no tasks are drawn (Group menu "Show empty groups"). */
  showEmptyColumns: boolean
  columnOrder?: BoardColumnKey[]
  collapsedColumns: BoardColumnKey[]
  expandedTestColumns: BoardColumnKey[]
  expandedQueryTestGroups: string[]
  collapsedQueryGroups: string[]
  useBoardColumns: boolean
  testTableOpen: boolean
  testBoardsOpen: boolean
  helpOpen: boolean
  scrollLeft: number
  urlState: string | null
}

export const DEFAULT_TASK_BOARD_LAYOUT: TaskBoardLayout = {
  density: 'standard',
  showEmptyColumns: true,
  columnOrder: [...BOARD_COLUMN_KEYS],
  collapsedColumns: ['backlog', 'done', 'cancelled'],
  expandedTestColumns: [],
  expandedQueryTestGroups: [],
  collapsedQueryGroups: [],
  useBoardColumns: false,
  testTableOpen: false,
  testBoardsOpen: false,
  helpOpen: false,
  scrollLeft: 0,
  urlState: null,
}

export function readTaskBoardLayout(value: unknown): TaskBoardLayout {
  const record =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const savedOrder = Array.isArray(record.columnOrder)
    ? record.columnOrder.filter(isBoardColumnKey)
    : []
  return {
    density:
      record.density === 'compact' || record.density === 'detailed' || record.density === 'standard'
        ? record.density
        : DEFAULT_TASK_BOARD_LAYOUT.density,
    showEmptyColumns: record.showEmptyColumns !== false,
    columnOrder: [...new Set([...savedOrder, ...BOARD_COLUMN_KEYS])],
    collapsedColumns: Array.isArray(record.collapsedColumns)
      ? record.collapsedColumns.filter(isBoardColumnKey)
      : DEFAULT_TASK_BOARD_LAYOUT.collapsedColumns,
    expandedTestColumns: Array.isArray(record.expandedTestColumns)
      ? record.expandedTestColumns.filter(isBoardColumnKey)
      : [],
    expandedQueryTestGroups: Array.isArray(record.expandedQueryTestGroups)
      ? record.expandedQueryTestGroups.filter((key): key is string => typeof key === 'string')
      : [],
    collapsedQueryGroups: Array.isArray(record.collapsedQueryGroups)
      ? record.collapsedQueryGroups.filter((key): key is string => typeof key === 'string')
      : [],
    useBoardColumns: record.useBoardColumns === true,
    testTableOpen: record.testTableOpen === true,
    testBoardsOpen: record.testBoardsOpen === true,
    helpOpen: record.helpOpen === true,
    scrollLeft:
      typeof record.scrollLeft === 'number' && Number.isFinite(record.scrollLeft)
        ? Math.max(0, record.scrollLeft)
        : 0,
    urlState: typeof record.urlState === 'string' ? record.urlState : null,
  }
}
