import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'

import { notesApi, type Note, type NoteDetail } from '@/lib/api/notes'

type LoadNoteCallbacks = {
  onBeforeLoad?: () => void
  onLoaded?: (detail: NoteDetail, markdown: string) => void
  onError?: (error: unknown) => void
  onFinally?: () => void
}

export function useNotesSelection() {
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null)
  const [selectedNote, setSelectedNote] = useState<NoteDetail | null>(null)
  const [loadingNote, setLoadingNote] = useState(false)
  const activeNoteIdRef = useRef<string | null>(null)

  const loadNote = useCallback(async (noteId: string, callbacks: LoadNoteCallbacks = {}) => {
    activeNoteIdRef.current = noteId
    callbacks.onBeforeLoad?.()
    setLoadingNote(true)
    try {
      const [detail, content] = await Promise.all([
        notesApi.getNote(noteId),
        notesApi.getContent(noteId),
      ])
      if (activeNoteIdRef.current !== noteId) return
      setSelectedNote(detail)
      callbacks.onLoaded?.(detail, content.markdown)
    } catch (error) {
      if (activeNoteIdRef.current === noteId) callbacks.onError?.(error)
    } finally {
      if (activeNoteIdRef.current === noteId) {
        setLoadingNote(false)
        callbacks.onFinally?.()
      }
    }
  }, [])
  return {
    selectedNoteId,
    setSelectedNoteId,
    selectedNote,
    setSelectedNote,
    loadingNote,
    setLoadingNote,
    loadNote,
    // The one ref that says which note is loaded; autosave and the selection lifecycle read the
    // same object, otherwise their "is this still the active note" guard never matches.
    activeNoteIdRef,
  }
}

export function useNotesVisibleSelection(
  visibleNotes: Note[],
  setSelectedNoteId: Dispatch<SetStateAction<string | null>>,
  lockedNoteId?: string
) {
  useEffect(() => {
    if (lockedNoteId) {
      setSelectedNoteId(lockedNoteId)
      return
    }
    setSelectedNoteId((previous) => {
      if (previous && visibleNotes.some((note) => note.id === previous)) return previous
      return visibleNotes[0]?.id || null
    })
  }, [lockedNoteId, setSelectedNoteId, visibleNotes])
}
