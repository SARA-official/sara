import { beforeEach, describe, expect, it, vi } from 'vitest'
import { showPhoneNote, showPhoneNoteList } from '../lib/phone-note-route'

const address = () => window.location.pathname + window.location.search

describe('phone notes: list page and note page', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    window.history.replaceState(null, '', '/notes')
  })

  it('opens a note as a history entry and leads back to the list it came from', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
    showPhoneNote('a')
    expect(address()).toBe('/notes?note=a')
    showPhoneNote('b')
    expect(address()).toBe('/notes?note=b')
    showPhoneNoteList()
    expect(back).toHaveBeenCalledOnce()
  })

  it('gives a directly linked note way to the list', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
    window.history.replaceState(null, '', '/notes?note=a')
    showPhoneNoteList()
    expect(address()).toBe('/notes')
    expect(back).not.toHaveBeenCalled()
  })
})
