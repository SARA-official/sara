import { describe, expect, it } from 'vitest'
import { editableTitleFromLegacyNote } from '../NotesWorkspace'

describe('NotesWorkspace legacy title compatibility', () => {
  it.each([
    [null, false, ''],
    [undefined, false, ''],
    ['', false, ''],
    ['Untitled note', false, ''],
    ['Quarterly planning', false, 'Quarterly planning'],
    ['Untitled note', true, 'Untitled note'],
  ] as const)(
    'normalizes persisted title %s with explicit-edit=%s',
    (title, explicitlyEdited, expected) => {
      expect(editableTitleFromLegacyNote(title, explicitlyEdited)).toBe(expected)
    }
  )
})
