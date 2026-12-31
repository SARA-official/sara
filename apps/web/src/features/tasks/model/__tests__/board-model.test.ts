/**
 * The board's two truths: six lanes, and a count that is either real or absent.
 */

import { describe, expect, it } from 'vitest'

import {
  BOARD_COLUMN_KEYS,
  BOARD_EXCLUDED_STATUS_KEYS,
  clampBoardPosition,
  toBoardView,
} from '../board-model'
import { toTaskCardViews, toTaskPageInfoView } from '../read-model'
import { taskItem, taskPage } from './fixtures'

const pageInfo = (overrides = {}) => toTaskPageInfoView(taskPage([], overrides).page_info)

describe('columns', () => {
  it('draws six lanes and excludes cancelled (OD-4)', () => {
    expect(BOARD_COLUMN_KEYS).toStrictEqual(['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'])
    expect(BOARD_EXCLUDED_STATUS_KEYS).toStrictEqual([])
  })

  it('keeps the server order inside each lane', () => {
    const items = toTaskCardViews([
      taskItem({ id: '00000000-0000-4000-8000-0000000000c1', status: 'todo', title: 'first' }),
      taskItem({ id: '00000000-0000-4000-8000-0000000000c2', status: 'done', title: 'other' }),
      taskItem({ id: '00000000-0000-4000-8000-0000000000c3', status: 'todo', title: 'second' }),
    ])

    const board = toBoardView(items, pageInfo({ total: 3 }))
    const todo = board.columns.find((column) => column.status === 'todo')

    expect(todo?.items.map((item) => item.title)).toStrictEqual(['first', 'second'])
  })

  it('keeps cancelled work reachable in its own lane', () => {
    const items = toTaskCardViews([
      taskItem({ id: '00000000-0000-4000-8000-0000000000d1', status: 'cancelled' }),
      taskItem({ id: '00000000-0000-4000-8000-0000000000d2', status: 'cancelled' }),
      taskItem({ id: '00000000-0000-4000-8000-0000000000d3', status: 'todo' }),
    ])

    const board = toBoardView(items, pageInfo({ total: 3 }))

    expect(board.excludedCount).toBe(0)
    expect(board.columns.flatMap((column) => column.items)).toHaveLength(3)
  })
})

describe('counts', () => {
  it('are real numbers when the loaded page is the whole result', () => {
    const items = toTaskCardViews([
      taskItem({ id: '00000000-0000-4000-8000-0000000000e1', status: 'todo' }),
      taskItem({ id: '00000000-0000-4000-8000-0000000000e2', status: 'todo' }),
    ])

    const board = toBoardView(items, pageInfo({ total: 2 }))

    expect(board.countsAreComplete).toBe(true)
    expect(board.columns.find((column) => column.status === 'todo')?.count).toBe(2)
    expect(board.columns.find((column) => column.status === 'done')?.count).toBe(0)
  })

  it('are null when the page is a sample, rather than the sample’s length (UI-007)', () => {
    const items = toTaskCardViews([
      taskItem({ id: '00000000-0000-4000-8000-0000000000f1', status: 'todo' }),
      taskItem({ id: '00000000-0000-4000-8000-0000000000f2', status: 'todo' }),
    ])

    const board = toBoardView(items, pageInfo({ total: 412, total_pages: 9, has_next_page: true }))

    expect(board.countsAreComplete).toBe(false)
    expect(board.columns.every((column) => column.count === null)).toBe(true)
  })

  it('are null while no page info has arrived at all', () => {
    const board = toBoardView([], null)

    expect(board.columns.every((column) => column.count === null)).toBe(true)
  })
})

describe('clampBoardPosition', () => {
  it('appends when the gesture named no position', () => {
    expect(clampBoardPosition(undefined, 4)).toBe(4)
  })

  it('clamps a position the lane no longer has', () => {
    expect(clampBoardPosition(9, 4)).toBe(4)
    expect(clampBoardPosition(-2, 4)).toBe(0)
    expect(clampBoardPosition(Number.NaN, 4)).toBe(4)
  })

  it('keeps a position the lane does have', () => {
    expect(clampBoardPosition(2, 4)).toBe(2)
    expect(clampBoardPosition(2.7, 4)).toBe(2)
  })
})
