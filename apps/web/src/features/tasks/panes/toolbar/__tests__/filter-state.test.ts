import { describe, expect, it } from 'vitest'

import {
  CLEARED_TASK_FILTERS,
  TASKS_FILTER_ANY,
  TASKS_FILTER_FIELDS,
  activeTaskFilterCount,
  fromRadioValue,
  toPriorityFilter,
  toRadioValue,
  toStatusFilter,
} from '../filter-state'
import { NO_TASK_FILTERS } from './props'

describe('the filter menu state', () => {
  it('counts nothing when nothing narrows the screen', () => {
    expect(activeTaskFilterCount(NO_TASK_FILTERS)).toBe(0)
  })

  it('counts a filter that arrived in the URL and has no control of its own', () => {
    expect(activeTaskFilterCount({ ...NO_TASK_FILTERS, projectId: 'p-1', status: 'review' })).toBe(
      2
    )
  })

  it('clears every field it counts — the two lists cannot drift', () => {
    expect(Object.keys(CLEARED_TASK_FILTERS).sort()).toEqual([...TASKS_FILTER_FIELDS].sort())
    for (const field of TASKS_FILTER_FIELDS) expect(CLEARED_TASK_FILTERS[field]).toBeNull()
  })

  it('carries "not filtered" as a sentinel a radio group can hold', () => {
    expect(toRadioValue(null)).toBe(TASKS_FILTER_ANY)
    expect(toRadioValue('review')).toBe('review')
  })

  it('turns the sentinel back into no filter at all', () => {
    expect(toStatusFilter(TASKS_FILTER_ANY, ['review'])).toBeNull()
    expect(toStatusFilter('review', ['review'])).toBe('review')
  })

  it('refuses a value nobody offered, rather than filtering by it', () => {
    expect(toPriorityFilter('legendary', ['low', 'high'])).toBeNull()
    expect(fromRadioValue('high', ['low', 'high'])).toBe('high')
  })
})
