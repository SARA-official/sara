import { describe, expect, it } from 'vitest'

import {
  assertBoardObjectRefIds,
  explicitIdsFromRowSelection,
  getBoardPageSelectionState,
} from '@/features/boards/boardSelection'

describe('board selection', () => {
  it('rejects empty and duplicate visible object reference ids', () => {
    expect(() => assertBoardObjectRefIds([''])).toThrow('non-empty object_ref_id')
    expect(() => assertBoardObjectRefIds(['task-a', 'task-a'])).toThrow('unique object_ref_id')
    expect(() => assertBoardObjectRefIds(['task-a', 'task-b'])).not.toThrow()
  })

  it('reports none, partial, and all visible-page states', () => {
    expect(getBoardPageSelectionState(['off-page'], ['task-a', 'task-b'])).toBe('none')
    expect(getBoardPageSelectionState(['task-a', 'off-page'], ['task-a', 'task-b'])).toBe('partial')
    expect(getBoardPageSelectionState(['task-a', 'task-b'], ['task-a', 'task-b'])).toBe('all')
  })

  it('preserves off-page explicit ids through the controlled TanStack bridge', () => {
    expect(
      explicitIdsFromRowSelection(['off-page', 'task-a'], ['task-a', 'task-b'], {
        'off-page': true,
        'task-a': true,
        'task-b': true,
      })
    ).toEqual(['off-page', 'task-a', 'task-b'])
    expect(
      explicitIdsFromRowSelection(['off-page', 'task-a', 'task-b'], ['task-a', 'task-b'], {
        'off-page': true,
        'task-b': true,
      })
    ).toEqual(['off-page', 'task-b'])
  })
})
