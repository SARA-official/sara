import { renderHook, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { NoteDetail } from '@/lib/api/notes'
import {
  MAX_NOTE_LOAD_ATTEMPTS,
  useNotesSelectionLifecycle,
} from '../hooks/useNotesSelectionLifecycle'
import { DEFAULT_LINK_DRAFT } from '../hooks/useNoteLinks'

const note = { id: 'note-id' } as NoteDetail
type LoadCallbacks = {
  onBeforeLoad: () => void
  onLoaded: (detail: NoteDetail, markdown: string) => void
  onError: (error: unknown) => void
  onFinally: () => void
}

describe('useNotesSelectionLifecycle', () => {
  it('stops retrying a failed note after the load attempt limit', async () => {
    const loadNote = vi.fn(async (_id: string, callbacks: LoadCallbacks) => {
      callbacks.onBeforeLoad()
      callbacks.onError(new Error('load failed'))
      callbacks.onFinally()
    })

    const resetDraft = vi.fn()
    const resetHistory = vi.fn()
    const parkHistory = vi.fn()
    const restoreHistory = vi.fn()
    const flushBeforeSwitch = vi.fn(async () => undefined)
    const scheduleContentSave = vi.fn()
    const scheduleMetadataSave = vi.fn()

    const { result } = renderHook(() => {
      const [errorCount, setErrorCount] = useState(0)
      const [, setSelectedNote] = useState<NoteDetail | null>(note)
      const [, setMarkdown] = useState('')
      const [, setTitleDraft] = useState('')
      const [, setTitleManuallyEdited] = useState(false)
      const [, setStatusDraft] = useState<'active' | 'archived' | 'deleted'>('active')
      const [, setPinnedDraft] = useState(false)
      const [, setLinkDraft] = useState(DEFAULT_LINK_DRAFT)
      const [, setShowLinkResults] = useState(false)
      const [, setSaveError] = useState<string | null>(null)
      const [, setContentSaving] = useState(false)
      const [, setMetaSaving] = useState(false)
      const ref = <T>(value: T) => useRef<T>(value)
      const unstableLoadNote = (id: string, callbacks: LoadCallbacks) => loadNote(id, callbacks)

      useNotesSelectionLifecycle({
        selectedNoteId: 'note-id',
        selectedNote: note,
        loadingNote: false,
        markdown: '',
        titleManuallyEdited: false,
        setSelectedNote,
        setMarkdown,
        setTitleDraft,
        setTitleManuallyEdited,
        setStatusDraft,
        setPinnedDraft,
        setLinkDraft,
        setShowLinkResults,
        setSaveError,
        setContentSaving,
        setMetaSaving,
        resetDraft,
        resetHistory,
        parkHistory,
        restoreHistory,
        loadNote: unstableLoadNote,
        flushBeforeSwitch,
        scheduleContentSave,
        scheduleMetadataSave,
        contentSaveTimerRef: ref(null),
        metadataSaveTimerRef: ref(null),
        markdownRef: ref(''),
        lastSavedMarkdownRef: ref(''),
        previousNoteIdRef: ref(null),
        activeNoteIdRef: ref(null),
        queuedContentRef: ref(null),
        queuedMetadataRef: ref(null),
        contentInFlightRef: ref(false),
        metadataInFlightRef: ref(false),
        hydratingNoteRef: ref(false),
        loadedContentNoteIdRef: ref(null),
        metadataPatch: null,
        onLoadError: () => setErrorCount((count) => count + 1),
      })

      return errorCount
    })

    await waitFor(() => expect(result.current).toBe(MAX_NOTE_LOAD_ATTEMPTS))
    await waitFor(() => expect(loadNote).toHaveBeenCalledTimes(MAX_NOTE_LOAD_ATTEMPTS))
  })
})
