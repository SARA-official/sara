import { describe, expect, it } from 'vitest'

import { legacyTaskQueryToListPresentation } from '@/features/boards/TaskQueryBoardListAdapter'

const labels = {
  title: 'Title',
  status: 'Status',
  priority: 'Priority',
  dueDate: 'Due date',
  untitled: 'Untitled',
  sort: (column: string) => `Sort ${column}`,
  sortedAscending: (column: string) => `${column}, sorted ascending`,
  sortedDescending: (column: string) => `${column}, sorted descending`,
}

describe('legacyTaskQueryToListPresentation', () => {
  it('keeps the queried Task identity and columns without changing row order', () => {
    const result = legacyTaskQueryToListPresentation(
      [
        { id: 'task-b', title: 'Second', status: 'done', due_date: '2026-09-27' },
        { id: 'task-a', title: null, priority: 'high' },
      ],
      labels,
      (date) => `formatted ${date}`
    )

    expect(result.columns.map((column) => [column.key, column.header])).toEqual([
      ['title', 'Title'],
      ['status', 'Status'],
      ['priority', 'Priority'],
      ['due_date', 'Due date'],
    ])
    expect(result.rows.map((row) => row.object_ref_id)).toEqual(['task-b', 'task-a'])
    expect(result.rows[0].cells).toEqual({
      title: 'Second',
      status: 'done',
      priority: null,
      due_date: '2026-09-27',
    })
    expect(result.columns[3].renderCell?.('2026-09-27', result.rows[0])).toBe(
      'formatted 2026-09-27'
    )
    expect(result.columns[0].renderCell?.(null, result.rows[1])).toBe('Untitled')
  })

  it('refuses missing or duplicate Task identities before BoardList renders', () => {
    expect(() => legacyTaskQueryToListPresentation([{ id: '' }], labels, String)).toThrow()
    expect(() =>
      legacyTaskQueryToListPresentation([{ id: 'same' }, { id: 'same' }], labels, String)
    ).toThrow()
  })
})
