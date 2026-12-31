import { describe, expect, it } from 'vitest'

import { movePendingDrafts, storedDraftInFront } from '../composer-drafts'

describe('drafts from before the workspace was known', () => {
  it('go along to it, each to its own conversation', () => {
    expect(movePendingDrafts({ 'tenant-pending:': 'new', 'tenant-pending:t1': 'one', 'other:t1': 'theirs' }, 'w'))
      .toEqual({ 'w:': 'new', 'w:t1': 'one', 'other:t1': 'theirs' })
  })

  it('are the same object when nothing waits, so nothing renders again', () => {
    const drafts = { 'w:': 'text' }
    expect(movePendingDrafts(drafts, 'w')).toBe(drafts)
  })
})

describe('a stored draft and text typed before it was read', () => {
  it.each([
    ['nothing stored', undefined, 'typed', ''],
    ['nothing typed', 'stored', '', 'stored'],
    ['both', 'stored', 'typed', 'stored\n'],
    ['the stored text is already in the field', 'stored', 'stored and more', ''],
  ])('%s', (_name, stored, typed, inFront) => {
    expect(storedDraftInFront(stored, typed)).toBe(inFront)
  })
})
