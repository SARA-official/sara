import { useEffect, type Dispatch, type SetStateAction } from 'react'

import type { EditorMode } from './useNoteVisualEditor'

export function useNotesKeyboardShortcuts({
  createNote,
  setEditorMode,
  isMobileViewport,
  mobileContextOpen,
  mobileLinksOpen,
  mobileCheckpointOpen,
  mobileActionNote,
  setMobileContextOpen,
  setMobileLinksOpen,
  setMobileCheckpointOpen,
  setMobileActionNote,
  setMobileVisualMoreOpen,
  searchOpen,
  setSearchOpen,
  showContext,
  setShowContext,
}: {
  createNote: () => void
  setEditorMode: Dispatch<SetStateAction<EditorMode>>
  isMobileViewport: boolean
  mobileContextOpen: boolean
  mobileLinksOpen: boolean
  mobileCheckpointOpen: boolean
  mobileActionNote: unknown
  setMobileContextOpen: (open: boolean) => void
  setMobileLinksOpen: (open: boolean) => void
  setMobileCheckpointOpen: (open: boolean) => void
  setMobileActionNote: (note: null) => void
  setMobileVisualMoreOpen: (open: boolean) => void
  searchOpen: boolean
  setSearchOpen: (open: boolean) => void
  showContext: boolean
  setShowContext: (open: boolean) => void
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey
      if (meta && event.key.toLowerCase() === 'n') {
        event.preventDefault()
        createNote()
        return
      }
      if (meta && (event.key === '/' || event.code === 'Slash')) {
        event.preventDefault()
        setEditorMode((value) => (value === 'text' ? 'visual' : 'text'))
        return
      }
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (
        isMobileViewport &&
        (mobileContextOpen ||
          mobileLinksOpen ||
          mobileCheckpointOpen ||
          mobileActionNote)
      ) {
        event.preventDefault()
        setMobileContextOpen(false)
        setMobileLinksOpen(false)
        setMobileCheckpointOpen(false)
        setMobileActionNote(null)
        setMobileVisualMoreOpen(false)
        return
      }
      if (searchOpen) {
        event.preventDefault()
        setSearchOpen(false)
        return
      }
      if (showContext) {
        event.preventDefault()
        setShowContext(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    createNote,
    isMobileViewport,
    mobileActionNote,
    mobileCheckpointOpen,
    mobileContextOpen,
    mobileLinksOpen,
    searchOpen,
    setEditorMode,
    setMobileActionNote,
    setMobileCheckpointOpen,
    setMobileContextOpen,
    setMobileLinksOpen,
    setMobileVisualMoreOpen,
    setSearchOpen,
    setShowContext,
    showContext,
  ])
}
