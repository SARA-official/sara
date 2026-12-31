/**
 * Selection is the loaded page, and that is a property of the state rather than a promise.
 */

import { describe, expect, it } from 'vitest'

import {
  EMPTY_TASK_SELECTION,
  TASK_BULK_MAX_IDS,
  checkSelectionForCommand,
  isPageSelectionPartial,
  isTaskSelected,
  isWholePageSelected,
  retainLoaded,
  selectAllOnPage,
  toggleTaskSelection,
} from '../selection'

const page = ['a', 'b', 'c']

describe('toggling', () => {
  it('adds in the order the reader built', () => {
    const selection = toggleTaskSelection(toggleTaskSelection(EMPTY_TASK_SELECTION, 'c'), 'a')

    expect(selection.ids).toStrictEqual(['c', 'a'])
  })

  it('removes what is already selected', () => {
    const selection = toggleTaskSelection({ ids: ['a', 'b'] }, 'a')

    expect(selection.ids).toStrictEqual(['b'])
    expect(isTaskSelected(selection, 'a')).toBe(false)
  })
})

describe('page scope', () => {
  it('drops ids that left the loaded page', () => {
    expect(retainLoaded({ ids: ['a', 'z'] }, page).ids).toStrictEqual(['a'])
  })

  it('returns the same object when nothing left, so a render is not forced', () => {
    const selection = { ids: ['a', 'b'] }

    expect(retainLoaded(selection, page)).toBe(selection)
  })

  it('selects the page, never "all"', () => {
    expect(selectAllOnPage(page).ids).toStrictEqual(page)
    expect(isWholePageSelected(selectAllOnPage(page), page)).toBe(true)
    expect(isPageSelectionPartial(selectAllOnPage(page), page)).toBe(false)
  })

  it('reports a partial page selection', () => {
    expect(isPageSelectionPartial({ ids: ['a'] }, page)).toBe(true)
    expect(isWholePageSelected({ ids: ['a'] }, page)).toBe(false)
  })

  it('is not "whole page" when there is no page', () => {
    expect(isWholePageSelected({ ids: [] }, [])).toBe(false)
  })
})

describe('command check', () => {
  it('refuses an empty selection before it becomes a 400 the reader did not cause', () => {
    expect(checkSelectionForCommand(EMPTY_TASK_SELECTION)).toStrictEqual({
      ok: false,
      reason: 'empty',
    })
  })

  it('states the backend ceiling instead of sending a request that would be rejected', () => {
    const ids = Array.from({ length: TASK_BULK_MAX_IDS + 1 }, (_, index) => `id-${index}`)

    expect(checkSelectionForCommand({ ids })).toStrictEqual({
      ok: false,
      reason: 'tooMany',
      limit: TASK_BULK_MAX_IDS,
      selected: TASK_BULK_MAX_IDS + 1,
    })
  })

  it('passes a selection at the ceiling', () => {
    const ids = Array.from({ length: TASK_BULK_MAX_IDS }, (_, index) => `id-${index}`)
    const check = checkSelectionForCommand({ ids })

    expect(check.ok).toBe(true)
  })
})
