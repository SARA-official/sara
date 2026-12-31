import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useNotesAutoSave } from '../hooks/useNotesAutoSave'
import type { NoteDetail } from '@/lib/api/notes'

const notesApiMock = vi.hoisted(() => ({
  updateContent: vi.fn(),
  patchNote: vi.fn(),
}))

vi.mock('@/lib/api/notes', () => ({ notesApi: notesApiMock }))

const detail = (id: string) => ({ id }) as NoteDetail

function createHook() {
  const activeNoteIdRef = { current: 'a' }
  const lastSavedMarkdownRef = { current: 'saved' }
  const unmountedRef = { current: false }
  const result = renderHook(() =>
    useNotesAutoSave({
      activeNoteIdRef,
      lastSavedMarkdownRef,
      unmountedRef,
      applyNoteToList: vi.fn(),
      onContentUpdated: vi.fn(),
      onMetadataUpdated: vi.fn(),
    })
  )
  return { ...result, activeNoteIdRef, lastSavedMarkdownRef }
}

describe('useNotesAutoSave', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    notesApiMock.updateContent.mockReset()
    notesApiMock.patchNote.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces content saves and ignores a timer for an inactive note', async () => {
    notesApiMock.updateContent.mockResolvedValue(detail('a'))
    const { result, activeNoteIdRef } = createHook()

    act(() => result.current.scheduleContentSave('a', 'draft', 900))
    act(() => {
      activeNoteIdRef.current = 'b'
      vi.advanceTimersByTime(900)
    })
    expect(notesApiMock.updateContent).not.toHaveBeenCalled()

    act(() => {
      activeNoteIdRef.current = 'a'
      result.current.scheduleContentSave('a', 'draft', 900)
      vi.advanceTimersByTime(900)
    })
    expect(notesApiMock.updateContent).toHaveBeenCalledWith('a', 'draft')
    await act(async () => undefined)
  })

  it('flushes unsaved content before switching notes', async () => {
    notesApiMock.updateContent.mockResolvedValue(detail('a'))
    const { result } = createHook()

    await act(async () => {
      await result.current.flushBeforeSwitch('a', 'new draft')
    })

    expect(notesApiMock.updateContent).toHaveBeenCalledWith('a', 'new draft')
  })
})
