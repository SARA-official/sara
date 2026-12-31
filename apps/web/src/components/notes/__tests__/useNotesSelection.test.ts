import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { useNotesSelection, useNotesVisibleSelection } from '../hooks/useNotesSelection'
import type { Note, NoteDetail } from '@/lib/api/notes'

const notesApiMock = vi.hoisted(() => ({
  getNote: vi.fn(),
  getContent: vi.fn(),
}))

vi.mock('@/lib/api/notes', () => ({ notesApi: notesApiMock }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const detail = (id: string) => ({ id }) as NoteDetail

describe('useNotesSelection', () => {
  beforeEach(() => {
    notesApiMock.getNote.mockReset()
    notesApiMock.getContent.mockReset()
  })

  it('ignores a stale response after switching from one note to another', async () => {
    const firstDetail = deferred<NoteDetail>()
    const firstContent = deferred<{ markdown: string }>()
    const secondDetail = deferred<NoteDetail>()
    const secondContent = deferred<{ markdown: string }>()
    notesApiMock.getNote.mockImplementation((id: string) =>
      id === 'a' ? firstDetail.promise : secondDetail.promise
    )
    notesApiMock.getContent.mockImplementation((id: string) =>
      id === 'a' ? firstContent.promise : secondContent.promise
    )

    const loaded: string[] = []
    const { result } = renderHook(() => useNotesSelection())
    let firstLoad!: Promise<void>
    let secondLoad!: Promise<void>

    act(() => {
      firstLoad = result.current.loadNote('a', {
        onLoaded: (loadedDetail) => loaded.push(loadedDetail.id),
      })
      secondLoad = result.current.loadNote('b', {
        onLoaded: (loadedDetail) => loaded.push(loadedDetail.id),
      })
    })

    await act(async () => {
      secondDetail.resolve(detail('b'))
      secondContent.resolve({ markdown: 'B' })
      await secondLoad
    })
    expect(result.current.selectedNote?.id).toBe('b')
    expect(loaded).toEqual(['b'])

    await act(async () => {
      firstDetail.resolve(detail('a'))
      firstContent.resolve({ markdown: 'A' })
      await firstLoad
    })

    expect(result.current.selectedNote?.id).toBe('b')
    expect(loaded).toEqual(['b'])
  })

  it('falls back to the first visible note when the current selection disappears', () => {
    const visibleNotes = [{ id: 'visible' }] as Note[]
    const { result } = renderHook(() => {
      const [selectedNoteId, setSelectedNoteId] = useState<string | null>('missing')
      useNotesVisibleSelection(visibleNotes, setSelectedNoteId)
      return selectedNoteId
    })

    expect(result.current).toBe('visible')
  })
})
