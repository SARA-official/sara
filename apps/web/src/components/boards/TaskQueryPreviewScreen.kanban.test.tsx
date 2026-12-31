import { describe, expect, it } from 'vitest'
import { viewParamsFromSearch } from '@/features/boards/TaskQueryPreviewScreen'
import { STATUS } from './__tests__/kanban-fixture'

const STATUS_PARAM = `object:${STATUS.field.field_id}`

describe('viewParamsFromSearch', () => {
  it('round-trips the Kanban mode, group and density through the URL', () => {
    expect(viewParamsFromSearch(new URLSearchParams(''))).toEqual({
      view: 'table',
      group: null,
      density: 'comfortable',
    })
    expect(
      viewParamsFromSearch(new URLSearchParams(`view=kanban&group=${STATUS_PARAM}&density=compact`))
    ).toEqual({ view: 'kanban', group: STATUS_PARAM, density: 'compact' })
    // Calendar is a real view since 55f5404bd (M10); an unknown view still falls back to the table.
    expect(viewParamsFromSearch(new URLSearchParams('view=calendar&density=huge'))).toEqual({
      view: 'calendar',
      group: null,
      density: 'comfortable',
    })
    expect(viewParamsFromSearch(new URLSearchParams('view=gantt&density=huge'))).toEqual({
      view: 'table',
      group: null,
      density: 'comfortable',
    })
  })
})
