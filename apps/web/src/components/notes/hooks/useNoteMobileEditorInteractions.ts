import { useCallback, useEffect, useRef, type RefObject } from 'react'

import type { EditorMode } from './useNoteVisualEditor'

type SelectionTarget = { hasSelection: boolean }

export function useNoteMobileEditorInteractions({
  isMobileViewport,
  editorMode,
  editorRef,
  visualEditorRef,
  getSelectionTarget,
  setMobilePreviewOpen,
  setMobileVisualMoreOpen,
  setMobileHeaderVisible,
}: {
  isMobileViewport: boolean
  editorMode: EditorMode
  editorRef: RefObject<HTMLTextAreaElement | null>
  visualEditorRef: RefObject<HTMLDivElement | null>
  getSelectionTarget: () => SelectionTarget
  setMobilePreviewOpen: (open: boolean) => void
  setMobileVisualMoreOpen: (open: boolean) => void
  setMobileHeaderVisible: (visible: boolean) => void
}) {
  const selectionGestureLockUntilRef = useRef(0)
  const selectionBeforePreviewRef = useRef<{
    mode: EditorMode
    start: number
    end: number
  } | null>(null)

  const lockSelectionGestures = useCallback((durationMs = 550) => {
    const until = Date.now() + durationMs
    if (until > selectionGestureLockUntilRef.current) {
      selectionGestureLockUntilRef.current = until
    }
  }, [])

  const hasNativeEditorSelection = useCallback(() => {
    if (editorRef.current) {
      const start = editorRef.current.selectionStart ?? 0
      const end = editorRef.current.selectionEnd ?? 0
      if (end > start) return true
    }
    const visualEditor = visualEditorRef.current
    const selection = window.getSelection()
    if (!visualEditor || !selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return false
    }
    const range = selection.getRangeAt(0)
    if (
      !visualEditor.contains(range.startContainer) &&
      !visualEditor.contains(range.endContainer)
    ) {
      return false
    }
    return selection.toString().trim().length > 0
  }, [editorRef, visualEditorRef])

  const hasActiveEditorSelection = useCallback(() => {
    if (Date.now() < selectionGestureLockUntilRef.current) return true
    if (hasNativeEditorSelection()) {
      lockSelectionGestures()
      return true
    }
    const target = getSelectionTarget()
    if (target.hasSelection) {
      lockSelectionGestures()
      return true
    }
    return false
  }, [getSelectionTarget, hasNativeEditorSelection, lockSelectionGestures])

  useEffect(() => {
    if (!isMobileViewport) return
    const handleSelectionChange = () => {
      if (hasNativeEditorSelection()) lockSelectionGestures()
    }
    document.addEventListener('selectionchange', handleSelectionChange)
    return () => document.removeEventListener('selectionchange', handleSelectionChange)
  }, [hasNativeEditorSelection, isMobileViewport, lockSelectionGestures])

  const openMobilePreview = useCallback(() => {
    setMobileVisualMoreOpen(false)
    setMobileHeaderVisible(true)
    if (editorMode === 'text' && editorRef.current) {
      selectionBeforePreviewRef.current = {
        mode: 'text',
        start: editorRef.current.selectionStart ?? 0,
        end: editorRef.current.selectionEnd ?? 0,
      }
    } else {
      selectionBeforePreviewRef.current = { mode: editorMode, start: 0, end: 0 }
    }
    setMobilePreviewOpen(true)
  }, [editorMode, editorRef, setMobileHeaderVisible, setMobilePreviewOpen, setMobileVisualMoreOpen])

  const closeMobilePreview = useCallback(() => {
    setMobilePreviewOpen(false)
    setMobileHeaderVisible(true)
    const snapshot = selectionBeforePreviewRef.current
    selectionBeforePreviewRef.current = null
    if (!snapshot) return
    if (snapshot.mode === 'text' && editorRef.current) {
      requestAnimationFrame(() => {
        editorRef.current?.focus()
        editorRef.current?.setSelectionRange(snapshot.start, snapshot.end)
      })
    } else if (snapshot.mode === 'visual' && visualEditorRef.current) {
      requestAnimationFrame(() => visualEditorRef.current?.focus())
    }
  }, [editorRef, setMobileHeaderVisible, setMobilePreviewOpen, visualEditorRef])

  return {
    lockSelectionGestures,
    hasActiveEditorSelection,
    openMobilePreview,
    closeMobilePreview,
  }
}
