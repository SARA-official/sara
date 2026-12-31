import { describe, expect, it } from 'vitest'
import { viewParamsFromSearch } from '@/features/boards/TaskQueryPreviewScreen'

describe('Task query view URL', () => {
  it('recognizes List and defaults an unknown view to Table', () => {
    expect(viewParamsFromSearch(new URLSearchParams('view=list')).view).toBe('list')
    expect(viewParamsFromSearch(new URLSearchParams('view=unknown')).view).toBe('table')
  })

})
