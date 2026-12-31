import { describe, expect, it } from 'vitest'
import { preferredListState } from './preferences'
import { readContactsListUrl } from './url-state'

const bare = readContactsListUrl(new URLSearchParams()).state

describe('stored list defaults', () => {
  it('changes nothing when nothing was chosen', () => {
    expect(preferredListState(bare, { sort_key: null, group_key: null, page_size: null })).toBe(
      null
    )
  })

  it('applies a chosen order in its natural direction, structure and page size', () => {
    expect(
      preferredListState(bare, { sort_key: 'last_contact', group_key: 'none', page_size: 25 })
    ).toMatchObject({ sort: 'last_contact', order: 'desc', group: 'none', pageSize: 25, page: 1 })
  })

  it('treats the stored favourites structure as the list default, not as a flat list', () => {
    expect(
      preferredListState(bare, { sort_key: null, group_key: 'favourites', page_size: null })
    ).toBe(null)
  })
})
