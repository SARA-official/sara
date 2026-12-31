import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { NoteDetail, NoteStatus } from '@/lib/api/notes'
import { DEFAULT_LINK_DRAFT } from './useNoteLinks'
import { editableTitleFromLegacyNote, extractAutoTitle } from '../lib/note-formatting'

export const MAX_NOTE_LOAD_ATTEMPTS = 3

type DraftSetter<T> = Dispatch<SetStateAction<T>>

type UseNotesSelectionLifecycleOptions = {
  selectedNoteId: string | null
  selectedNote: NoteDetail | null
  loadingNote: boolean
  markdown: string
  titleManuallyEdited: boolean
  setSelectedNote: DraftSetter<NoteDetail | null>
  setMarkdown: DraftSetter<string>
  setTitleDraft: DraftSetter<string>
  setTitleManuallyEdited: DraftSetter<boolean>
  setStatusDraft: DraftSetter<NoteStatus>
  setPinnedDraft: DraftSetter<boolean>
  setLinkDraft: DraftSetter<typeof DEFAULT_LINK_DRAFT>
  setShowLinkResults: DraftSetter<boolean>
  setSaveError: DraftSetter<string | null>
  setContentSaving: DraftSetter<boolean>
  setMetaSaving: DraftSetter<boolean>
  resetDraft: () => void
  resetHistory: () => void
  parkHistory: (noteId: string) => void
  restoreHistory: (noteId: string) => void
  loadNote: (
    noteId: string,
    callbacks: {
      onBeforeLoad: () => void
      onLoaded: (detail: NoteDetail, markdown: string) => void
      onError: (error: unknown) => void
      onFinally: () => void
    }
  ) => Promise<void>
  flushBeforeSwitch: (noteId: string, markdown: string) => Promise<void>
  scheduleContentSave: (noteId: string, markdown: string) => void
  scheduleMetadataSave: (
    noteId: string,
    patch: { title?: string; status?: NoteStatus; pinned?: boolean }
  ) => void
  contentSaveTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>
  metadataSaveTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>
  markdownRef: MutableRefObject<string>
  lastSavedMarkdownRef: MutableRefObject<string>
  previousNoteIdRef: MutableRefObject<string | null>
  activeNoteIdRef: MutableRefObject<string | null>
  queuedContentRef: MutableRefObject<unknown>
  queuedMetadataRef: MutableRefObject<unknown>
  contentInFlightRef: MutableRefObject<boolean>
  metadataInFlightRef: MutableRefObject<boolean>
  hydratingNoteRef: MutableRefObject<boolean>
  loadedContentNoteIdRef: MutableRefObject<string | null>
  metadataPatch: { title?: string; status?: NoteStatus; pinned?: boolean } | null
  /** Raised by "Retry": loads the selected note again, with a fresh number of attempts. */
  reloadKey?: number
  onLoadError: (error: unknown) => void
}

export function useNotesSelectionLifecycle({
  selectedNoteId,
  selectedNote,
  loadingNote,
  markdown,
  titleManuallyEdited,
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
  loadNote,
  flushBeforeSwitch,
  scheduleContentSave,
  scheduleMetadataSave,
  contentSaveTimerRef,
  metadataSaveTimerRef,
  markdownRef,
  lastSavedMarkdownRef,
  previousNoteIdRef,
  activeNoteIdRef,
  queuedContentRef,
  queuedMetadataRef,
  contentInFlightRef,
  metadataInFlightRef,
  hydratingNoteRef,
  loadedContentNoteIdRef,
  metadataPatch,
  reloadKey = 0,
  onLoadError,
}: UseNotesSelectionLifecycleOptions) {
  const onLoadErrorRef = useRef(onLoadError)
  const reloadKeyRef = useRef(reloadKey)
  const noteLoadAttemptsRef = useRef<{ noteId: string | null; count: number }>({
    noteId: null,
    count: 0,
  })

  useEffect(() => {
    onLoadErrorRef.current = onLoadError
  }, [onLoadError])

  useEffect(() => {
    markdownRef.current = markdown
  }, [markdown, markdownRef])

  useEffect(() => {
    if (!selectedNoteId) {
      const leaving = previousNoteIdRef.current
      previousNoteIdRef.current = null
      if (leaving) parkHistory(leaving)
      setSelectedNote(null)
      markdownRef.current = ''
      resetDraft()
      lastSavedMarkdownRef.current = ''
      resetHistory()
      activeNoteIdRef.current = null
      hydratingNoteRef.current = false
      loadedContentNoteIdRef.current = null
      noteLoadAttemptsRef.current = { noteId: null, count: 0 }
      return
    }

    if (noteLoadAttemptsRef.current.noteId !== selectedNoteId || reloadKeyRef.current !== reloadKey) {
      reloadKeyRef.current = reloadKey
      noteLoadAttemptsRef.current = { noteId: selectedNoteId, count: 0 }
    }

    if (loadedContentNoteIdRef.current === selectedNoteId && !hydratingNoteRef.current) return
    if (noteLoadAttemptsRef.current.count >= MAX_NOTE_LOAD_ATTEMPTS) return
    noteLoadAttemptsRef.current.count += 1

    if (contentSaveTimerRef.current) clearTimeout(contentSaveTimerRef.current)
    if (metadataSaveTimerRef.current) clearTimeout(metadataSaveTimerRef.current)

    const leavingNoteId = previousNoteIdRef.current
    previousNoteIdRef.current = selectedNoteId
    if (leavingNoteId && leavingNoteId !== selectedNoteId) {
      parkHistory(leavingNoteId)
      restoreHistory(selectedNoteId)
      void flushBeforeSwitch(leavingNoteId, markdownRef.current)
    }

    queuedContentRef.current = null
    queuedMetadataRef.current = null
    contentInFlightRef.current = false
    metadataInFlightRef.current = false
    setContentSaving(false)
    setMetaSaving(false)

    void loadNote(selectedNoteId, {
      onBeforeLoad: () => {
        hydratingNoteRef.current = true
        loadedContentNoteIdRef.current = null
        setSaveError(null)
      },
      onLoaded: (detail, nextMarkdown) => {
        const normalizedTitle = editableTitleFromLegacyNote(detail.title)
        setTitleDraft(normalizedTitle)
        setTitleManuallyEdited(Boolean(normalizedTitle.trim()))
        setStatusDraft(detail.status)
        setPinnedDraft(detail.pinned)
        setMarkdown(nextMarkdown)
        markdownRef.current = nextMarkdown
        lastSavedMarkdownRef.current = nextMarkdown
        loadedContentNoteIdRef.current = selectedNoteId
        setLinkDraft((previous) => ({
          ...DEFAULT_LINK_DRAFT,
          entity_type: previous.entity_type,
          link_type: previous.link_type,
        }))
        setShowLinkResults(false)
      },
      onError: (error) => onLoadErrorRef.current(error),
      onFinally: () => {
        hydratingNoteRef.current = false
      },
    })
  }, [
    activeNoteIdRef,
    contentInFlightRef,
    contentSaveTimerRef,
    flushBeforeSwitch,
    hydratingNoteRef,
    lastSavedMarkdownRef,
    loadNote,
    metadataSaveTimerRef,
    metadataInFlightRef,
    markdownRef,
    parkHistory,
    previousNoteIdRef,
    queuedContentRef,
    queuedMetadataRef,
    reloadKey,
    resetDraft,
    resetHistory,
    restoreHistory,
    selectedNoteId,
    setLinkDraft,
    setMarkdown,
    setPinnedDraft,
    setSaveError,
    setContentSaving,
    setMetaSaving,
    setSelectedNote,
    setShowLinkResults,
    setStatusDraft,
    setTitleDraft,
    setTitleManuallyEdited,
  ])

  useEffect(() => {
    if (titleManuallyEdited) return
    setTitleDraft(extractAutoTitle(markdown))
  }, [markdown, setTitleDraft, titleManuallyEdited])

  useEffect(() => {
    if (!selectedNoteId || !selectedNote || loadingNote) return
    if (hydratingNoteRef.current || loadedContentNoteIdRef.current !== selectedNoteId) return
    if (markdown === lastSavedMarkdownRef.current) return
    scheduleContentSave(selectedNoteId, markdown)
    return () => {
      if (contentSaveTimerRef.current) clearTimeout(contentSaveTimerRef.current)
    }
  }, [
    contentSaveTimerRef,
    lastSavedMarkdownRef,
    loadingNote,
    markdown,
    scheduleContentSave,
    selectedNote,
    selectedNoteId,
    hydratingNoteRef,
    loadedContentNoteIdRef,
  ])

  useEffect(() => {
    if (!selectedNoteId || !metadataPatch) return
    scheduleMetadataSave(selectedNoteId, metadataPatch)
    return () => {
      if (metadataSaveTimerRef.current) clearTimeout(metadataSaveTimerRef.current)
    }
  }, [metadataPatch, metadataSaveTimerRef, scheduleMetadataSave, selectedNoteId])
}
