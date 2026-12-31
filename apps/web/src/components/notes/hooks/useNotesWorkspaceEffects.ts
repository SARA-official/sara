import {
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react'
import type { Note } from '@/lib/api/notes'
import type { EditorMode } from './useNoteVisualEditor'
import { visualHtmlToMarkdown } from '../lib/editor/markdown'

type UseNotesWorkspaceEffectsOptions = {
  searchInput: string
  setSearch: (value: string) => void
  searchOpen: boolean
  searchInputRef: RefObject<HTMLInputElement | null>
  editorMode: EditorMode
  previousEditorModeRef: MutableRefObject<EditorMode>
  selectedNoteId: string | null
  hydratingNoteRef: MutableRefObject<boolean>
  loadedContentNoteIdRef: MutableRefObject<string | null>
  visualEditorRef: RefObject<HTMLDivElement | null>
  markdownRef: MutableRefObject<string>
  updateMarkdownValue: (value: string, options?: { recordHistory?: boolean }) => void
  resetVisualToolbarState: () => void
  refreshVisualToolbarState: () => void
  titleInputRef: RefObject<HTMLInputElement | null>
  mobileActionNote: Note | null
  notes: Note[]
  setMobileActionNote: Dispatch<SetStateAction<Note | null>>
  queuedContentRef: MutableRefObject<unknown>
  lastSavedMarkdownRef: MutableRefObject<string>
  unmountedRef: MutableRefObject<boolean>
  contentSaveTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>
  metadataSaveTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>
  isMobileViewport: boolean
  editorRef: RefObject<HTMLTextAreaElement | null>
  markdown: string
  manageMainOverflow?: boolean
  focusTitleOnSelection?: boolean
}

export function useNotesWorkspaceEffects({
  searchInput,
  setSearch,
  searchOpen,
  searchInputRef,
  editorMode,
  previousEditorModeRef,
  selectedNoteId,
  hydratingNoteRef,
  loadedContentNoteIdRef,
  visualEditorRef,
  markdownRef,
  updateMarkdownValue,
  resetVisualToolbarState,
  refreshVisualToolbarState,
  titleInputRef,
  mobileActionNote,
  notes,
  setMobileActionNote,
  queuedContentRef,
  lastSavedMarkdownRef,
  unmountedRef,
  contentSaveTimerRef,
  metadataSaveTimerRef,
  isMobileViewport,
  manageMainOverflow = true,
  focusTitleOnSelection = true,
}: UseNotesWorkspaceEffectsOptions) {
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 220)
    return () => clearTimeout(timer)
  }, [searchInput, setSearch])

  useEffect(() => {
    // Not on a phone: the list page must not open with the keyboard up.
    if (!searchOpen || isMobileViewport) return
    const timer = setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, 40)
    return () => clearTimeout(timer)
  }, [isMobileViewport, searchInputRef, searchOpen])

  useEffect(() => {
    const previousMode = previousEditorModeRef.current
    previousEditorModeRef.current = editorMode
    if (previousMode !== 'visual' || editorMode !== 'text') return
    if (
      !selectedNoteId ||
      hydratingNoteRef.current ||
      loadedContentNoteIdRef.current !== selectedNoteId
    ) {
      return
    }
    const editor = visualEditorRef.current
    if (!editor) return
    const synced = visualHtmlToMarkdown(editor)
    if (synced !== markdownRef.current) {
      updateMarkdownValue(synced, { recordHistory: false })
    }
  }, [
    editorMode,
    hydratingNoteRef,
    loadedContentNoteIdRef,
    markdownRef,
    previousEditorModeRef,
    selectedNoteId,
    updateMarkdownValue,
    visualEditorRef,
  ])

  useEffect(() => {
    if (editorMode !== 'visual') {
      resetVisualToolbarState()
      return
    }
    const handleSelection = () => refreshVisualToolbarState()
    document.addEventListener('selectionchange', handleSelection)
    refreshVisualToolbarState()
    return () => document.removeEventListener('selectionchange', handleSelection)
  }, [editorMode, refreshVisualToolbarState, resetVisualToolbarState])

  useEffect(() => {
    if (!selectedNoteId || !focusTitleOnSelection) return
    const timer = setTimeout(() => {
      titleInputRef.current?.focus()
      titleInputRef.current?.select()
    }, 40)
    return () => clearTimeout(timer)
  }, [focusTitleOnSelection, selectedNoteId, titleInputRef])

  useEffect(() => {
    const warnOnUnsaved = (event: BeforeUnloadEvent) => {
      const hasUnsaved =
        queuedContentRef.current !== null || markdownRef.current !== lastSavedMarkdownRef.current
      if (!hasUnsaved) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnOnUnsaved)
    return () => window.removeEventListener('beforeunload', warnOnUnsaved)
  }, [lastSavedMarkdownRef, markdownRef, queuedContentRef])

  useEffect(() => {
    if (!mobileActionNote) return
    if (!notes.some((note) => note.id === mobileActionNote.id)) setMobileActionNote(null)
  }, [mobileActionNote, notes, setMobileActionNote])

  useEffect(() => {
    return () => {
      unmountedRef.current = true
      if (contentSaveTimerRef.current) clearTimeout(contentSaveTimerRef.current)
      if (metadataSaveTimerRef.current) clearTimeout(metadataSaveTimerRef.current)
    }
  }, [contentSaveTimerRef, metadataSaveTimerRef, unmountedRef])

  useEffect(() => {
    if (isMobileViewport || !manageMainOverflow) return
    const main = document.querySelector('main')
    if (!(main instanceof HTMLElement)) return
    const previousOverflowY = main.style.overflowY
    const previousOverflowX = main.style.overflowX
    const previousOverscrollY = main.style.overscrollBehaviorY
    main.style.overflowY = 'hidden'
    main.style.overflowX = 'hidden'
    main.style.overscrollBehaviorY = 'none'
    return () => {
      main.style.overflowY = previousOverflowY
      main.style.overflowX = previousOverflowX
      main.style.overscrollBehaviorY = previousOverscrollY
    }
  }, [isMobileViewport, manageMainOverflow])
}
